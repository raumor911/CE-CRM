-- Homologación de Rentas y Finanzas, Fase 1.
-- Repetible. No crea tablas, no borra filas y no rellena confirmed_at (sin backfill).
-- Requiere: 20260811000000, 20260814112050, 20260814120000 y 20260814130000.
-- Reversión: supabase/rollbacks/20261203000000_revert_homologate_rental_payments.sql
-- Activación y limitaciones: docs/homologacion-rentas-finanzas-f1.md

BEGIN;

/* ───────────────────────── Verificación previa ───────────────────────── */
DO $$
DECLARE
  v_missing text;
BEGIN
  IF to_regprocedure('public.confirm_rental_payment(uuid,uuid,numeric,text,text,uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'Falta confirm_rental_payment. Aplica primero 20260814130000_confirm_rental_payment_rpc.sql';
  END IF;
  SELECT string_agg(r.t || '.' || r.c, ', ' ORDER BY r.t, r.c) INTO v_missing
  FROM (
    SELECT t, unnest(cols) AS c FROM (VALUES
      ('rentals', ARRAY['id','status','start_date','contractual_end_date','effective_end_date','monthly_amount_total',
                        'payment_status','updated_by','updated_at']),
      ('rental_items', ARRAY['rental_id','monthly_total']),
      ('rental_payments', ARRAY['id','rental_id','payment_period','payment_due_date','expected_amount','status',
                                'confirmed_at','confirmed_by','receipt_url','notes','created_by','updated_at']),
      ('rental_activities', ARRAY['rental_id','activity_type','description','previous_data','created_by'])
    ) AS v(t, cols)
  ) r
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns i
    WHERE i.table_schema = 'public' AND i.table_name = r.t AND i.column_name = r.c
  );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'Esquema incompatible. Faltan columnas: %', v_missing;
  END IF;
END $$;

/* ───────────────────────── Estado cancelled ───────────────────────── */
DO $$
DECLARE
  v_name text;
BEGIN
  FOR v_name IN
    SELECT c.conname FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'public.rental_payments'::regclass AND c.contype = 'c' AND a.attname = 'status'
  LOOP
    EXECUTE format('ALTER TABLE public.rental_payments DROP CONSTRAINT %I', v_name);
  END LOOP;
  ALTER TABLE public.rental_payments ADD CONSTRAINT rental_payments_status_check
    CHECK (status IN ('pending_confirmation', 'confirmed', 'cancelled'));
END $$;

/* ───────────────────────── Reglas compartidas ───────────────────────── */

-- Día de inicio de la renta, topado al último día del mes. Misma regla que src/lib/rentalSchedule.ts.
CREATE OR REPLACE FUNCTION public.rental_payment_due_date(p_start date, p_period date)
RETURNS date LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT date_trunc('month', p_period::timestamp)::date + (least(
    extract(day FROM p_start),
    extract(day FROM date_trunc('month', p_period::timestamp) + interval '1 month - 1 day')
  )::int - 1)
$$;

-- Primer día del mes en el calendario del negocio.
CREATE OR REPLACE FUNCTION public.rental_current_period()
RETURNS date LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT date_trunc('month', now() AT TIME ZONE 'America/Mexico_City')::date
$$;

/* ───────────────────────── Sincronización de pendientes ─────────────────────────
   SECURITY INVOKER: aplican los permisos y políticas actuales.
   Solo el periodo actual. Nunca modifica filas confirmed ni cancelled.
   Orden de bloqueo en todas las rutas: primero la renta, después el pago. */
CREATE OR REPLACE FUNCTION public.sync_current_rental_payments(p_rental_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_actor    uuid := auth.uid();
  v_period   date := public.rental_current_period();
  v_rental   public.rentals%ROWTYPE;
  v_amount   numeric;
  v_due      date;
  v_rows     int;
  v_inserted int := 0;
  v_updated  int := 0;
  v_skipped  int := 0;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;

  FOR v_rental IN
    SELECT * FROM public.rentals r
    WHERE r.status = 'active' AND (p_rental_id IS NULL OR r.id = p_rental_id)
    ORDER BY r.id
    FOR NO KEY UPDATE
  LOOP
    v_amount := v_rental.monthly_amount_total;
    IF v_amount IS NULL OR v_amount::text IN ('NaN', 'Infinity', '-Infinity') OR v_amount <= 0 THEN
      SELECT sum(i.monthly_total) INTO v_amount FROM public.rental_items i WHERE i.rental_id = v_rental.id;
    END IF;
    IF v_amount IS NULL OR v_amount::text IN ('NaN', 'Infinity', '-Infinity') OR v_amount <= 0 THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;
    v_due := public.rental_payment_due_date(v_rental.start_date, v_period);

    UPDATE public.rental_payments p
    SET expected_amount = v_amount, payment_due_date = v_due, updated_at = now()
    WHERE p.rental_id = v_rental.id AND p.payment_period = v_period AND p.status = 'pending_confirmation'
      AND (p.expected_amount IS DISTINCT FROM v_amount OR p.payment_due_date IS DISTINCT FROM v_due);
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_updated := v_updated + v_rows;

    -- La primera mensualidad no se programa y no hay prorrateo después del vencimiento contractual.
    IF v_rental.start_date < v_period
       AND (v_rental.contractual_end_date IS NULL OR v_due <= v_rental.contractual_end_date) THEN
      INSERT INTO public.rental_payments (rental_id, payment_period, payment_due_date, expected_amount, status, created_by)
      VALUES (v_rental.id, v_period, v_due, v_amount, 'pending_confirmation', v_actor)
      ON CONFLICT (rental_id, payment_period) DO NOTHING;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      v_inserted := v_inserted + v_rows;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('period', v_period, 'inserted', v_inserted, 'updated', v_updated,
                            'skipped_without_amount', v_skipped);
END $$;

/* ───────────────────────── Cambios del contrato y cierre ─────────────────────────
   Triggers: cubren cualquier ruta (editor, alta de contenedor, renovación, finalizar o cancelar)
   y quedan en la misma transacción que el cambio de la renta. */
CREATE OR REPLACE FUNCTION public.rentals_apply_payment_rules()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NULL; END IF; -- Mantenimiento administrativo: sin efectos automáticos.

  IF NEW.status = 'active' THEN
    PERFORM public.sync_current_rental_payments(NEW.id);
  ELSIF OLD.status = 'active' AND NEW.status IN ('completed', 'cancelled') THEN
    IF NEW.effective_end_date IS NULL THEN
      RAISE EXCEPTION 'Captura la fecha efectiva para finalizar o cancelar la renta';
    END IF;
    UPDATE public.rental_payments p
    SET status = 'cancelled', updated_at = now()
    WHERE p.rental_id = NEW.id AND p.status = 'pending_confirmation'
      AND p.payment_period = public.rental_current_period()
      AND p.payment_due_date > NEW.effective_end_date;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS rentals_apply_payment_rules ON public.rentals;
CREATE TRIGGER rentals_apply_payment_rules
  AFTER UPDATE OF status, monthly_amount_total, start_date, contractual_end_date ON public.rentals
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status
     OR OLD.monthly_amount_total IS DISTINCT FROM NEW.monthly_amount_total
     OR OLD.start_date IS DISTINCT FROM NEW.start_date
     OR OLD.contractual_end_date IS DISTINCT FROM NEW.contractual_end_date)
  EXECUTE FUNCTION public.rentals_apply_payment_rules();

/* ───────────────────────── Candado de los pagos ─────────────────────────
   La política UPDATE existente es amplia; este candado la acota para sesiones de la app sin abrir permisos. */
CREATE OR REPLACE FUNCTION public.rental_payments_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF; -- Conciliación administrativa desde el editor SQL.

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending_confirmation' OR NEW.confirmed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Un pago nuevo solo puede registrarse como pendiente';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status <> 'pending_confirmation' THEN
    RAISE EXCEPTION 'Un pago % no se puede modificar', CASE OLD.status WHEN 'confirmed' THEN 'confirmado' ELSE 'cancelado' END;
  END IF;
  IF NEW.rental_id IS DISTINCT FROM OLD.rental_id OR NEW.payment_period IS DISTINCT FROM OLD.payment_period THEN
    RAISE EXCEPTION 'No se puede mover un pago a otra renta o periodo';
  END IF;
  IF NEW.status = 'confirmed' THEN
    IF NEW.expected_amount IS DISTINCT FROM OLD.expected_amount THEN
      RAISE EXCEPTION 'El importe no puede cambiar al confirmar el pago';
    END IF;
    NEW.confirmed_at := now(); -- La fecha de confirmación la asigna el servidor.
    NEW.confirmed_by := auth.uid();
  ELSE
    NEW.confirmed_at := NULL;
    NEW.confirmed_by := NULL;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS rental_payments_guard ON public.rental_payments;
CREATE TRIGGER rental_payments_guard BEFORE INSERT OR UPDATE ON public.rental_payments
  FOR EACH ROW EXECUTE FUNCTION public.rental_payments_guard();

/* ───────────────────────── Confirmación ─────────────────────────
   Misma firma para no romper clientes. Deja de ser SECURITY DEFINER y de estar abierta a PUBLIC.
   p_user_id, p_period_label y p_payment_period se ignoran: mandan la sesión y la fila bloqueada. */
CREATE OR REPLACE FUNCTION public.confirm_rental_payment(
  p_payment_id UUID,
  p_rental_id UUID,
  p_expected_amount NUMERIC,
  p_receipt_url TEXT,
  p_notes TEXT,
  p_user_id UUID,
  p_period_label TEXT,
  p_payment_period TEXT
) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_actor   uuid := auth.uid();
  v_rental  public.rentals%ROWTYPE;
  v_payment public.rental_payments%ROWTYPE;
  v_current numeric;
  v_months  text[] := ARRAY['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;

  SELECT * INTO v_rental FROM public.rentals WHERE id = p_rental_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La renta no existe o no tienes permiso para modificarla'; END IF;

  SELECT * INTO v_payment FROM public.rental_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.rental_id <> p_rental_id THEN
    RAISE EXCEPTION 'El pago no existe o no corresponde a esta renta';
  END IF;
  IF v_payment.status = 'confirmed' THEN RAISE EXCEPTION 'El pago ya fue confirmado'; END IF;
  IF v_payment.status <> 'pending_confirmation' THEN RAISE EXCEPTION 'El pago está cancelado y no se puede confirmar'; END IF;

  IF p_expected_amount IS NULL OR round(p_expected_amount, 2) <> round(v_payment.expected_amount, 2) THEN
    RAISE EXCEPTION 'El importe del pago cambió. Actualiza la página y vuelve a validar';
  END IF;
  -- Una fila pendiente del periodo actual debe reflejar el contrato vigente antes de confirmarse.
  v_current := v_rental.monthly_amount_total;
  IF v_rental.status = 'active' AND v_payment.payment_period = public.rental_current_period()
     AND v_current > 0 AND round(v_current, 2) <> round(v_payment.expected_amount, 2) THEN
    RAISE EXCEPTION 'El importe del pago está desactualizado frente al contrato. Actualiza la página y vuelve a validar';
  END IF;

  UPDATE public.rental_payments
  SET status = 'confirmed', confirmed_at = now(), confirmed_by = v_actor,
      receipt_url = nullif(p_receipt_url, ''), notes = nullif(p_notes, ''), updated_at = now()
  WHERE id = p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'No fue posible confirmar el pago. Revisa tus permisos'; END IF;

  UPDATE public.rentals
  SET payment_status = 'current', updated_by = v_actor, updated_at = now()
  WHERE id = p_rental_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'No fue posible actualizar la renta. Revisa tus permisos'; END IF;

  INSERT INTO public.rental_activities (rental_id, activity_type, description, previous_data, created_by)
  VALUES (p_rental_id, 'monthly_payment_confirmed',
    'Pago de ' || v_months[extract(month FROM v_payment.payment_period)::int] || ' de '
      || extract(year FROM v_payment.payment_period)::int || ' confirmado',
    jsonb_build_object('payment_id', p_payment_id, 'payment_period', v_payment.payment_period,
      'expected_amount', v_payment.expected_amount,
      'before', jsonb_build_object('status', 'pending_confirmation'),
      'after', jsonb_build_object('status', 'confirmed'),
      'receipt_url', nullif(p_receipt_url, '')),
    v_actor);
END $$;

/* ───────────────────────── Permisos mínimos ───────────────────────── */
REVOKE ALL ON FUNCTION public.confirm_rental_payment(uuid, uuid, numeric, text, text, uuid, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_current_rental_payments(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rental_current_period() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rental_payment_due_date(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_rental_payment(uuid, uuid, numeric, text, text, uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_current_rental_payments(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rental_current_period() TO authenticated;
GRANT EXECUTE ON FUNCTION public.rental_payment_due_date(date, date) TO authenticated;

COMMIT;
