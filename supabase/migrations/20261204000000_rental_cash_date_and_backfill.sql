-- Homologación de Rentas y Finanzas, Fase 2: fecha real de pago, importe congelado, cuotas retroactivas.
-- Repetible. No crea tablas, no borra filas y no rellena paid_at ni paid_amount (sin backfill).
-- Requiere: Fase 1 (20261203000000) y el cierre con inventario (20261112000000, 20261202000000, 20261202010000).
-- Aplicar ANTES de publicar el cliente de Fase 2: reemplaza la firma de confirm_rental_payment.
-- Reversión: supabase/rollbacks/20261204000000_revert_rental_cash_date_and_backfill.sql
-- Activación y limitaciones: docs/homologacion-rentas-finanzas-f2.md

BEGIN;

/* ───────────────────────── Verificación previa ───────────────────────── */
DO $$
BEGIN
  IF to_regprocedure('public.sync_current_rental_payments(uuid)') IS NULL
     OR to_regprocedure('public.rental_payments_guard()') IS NULL THEN
    RAISE EXCEPTION 'Falta la Fase 1. Aplica primero 20261203000000_homologate_rental_payments.sql';
  END IF;
  IF to_regprocedure('public.move_lead_with_timeline(uuid,jsonb)') IS NULL
     OR to_regprocedure('public.close_lead_with_inventory(uuid,text,uuid[],jsonb,jsonb,text,boolean)') IS NULL THEN
    RAISE EXCEPTION 'Falta el cierre con inventario. Aplica primero 20261112000000, 20261202000000 y 20261202010000';
  END IF;
END $$;

/* ───────────────────────── Columnas ───────────────────────── */
ALTER TABLE public.rental_payments
  ADD COLUMN IF NOT EXISTS paid_at date,
  ADD COLUMN IF NOT EXISTS paid_amount numeric,
  ADD COLUMN IF NOT EXISTS subtotal_amount numeric,
  ADD COLUMN IF NOT EXISTS tax_amount numeric,
  ADD COLUMN IF NOT EXISTS tax_basis text,
  ADD COLUMN IF NOT EXISTS settlement_adjustment_reason text;
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS paid_at date;

COMMENT ON COLUMN public.rental_payments.paid_at IS 'Día calendario (America/Mexico_City) en que se recibió el dinero. Nulo en filas heredadas.';
COMMENT ON COLUMN public.rental_payments.confirmed_at IS 'Instante de conciliación en el CRM, asignado por el servidor.';
COMMENT ON COLUMN public.leads.paid_at IS 'Día real de recepción de monto_anticipo_real. Solo fecha anticipos de renta en Finanzas.';

/* ───────────────────────── Restricciones ─────────────────────────
   Las filas heredadas tienen todo en NULL y las cumplen. NaN e Infinity fallan la comparación con 'Infinity'. */
ALTER TABLE public.rental_payments
  DROP CONSTRAINT IF EXISTS rental_payments_cash_only_confirmed,
  DROP CONSTRAINT IF EXISTS rental_payments_cash_complete,
  DROP CONSTRAINT IF EXISTS rental_payments_paid_amount_check,
  DROP CONSTRAINT IF EXISTS rental_payments_tax_snapshot_check,
  DROP CONSTRAINT IF EXISTS rental_payments_adjustment_check;
ALTER TABLE public.rental_payments
  ADD CONSTRAINT rental_payments_cash_only_confirmed CHECK (
    status = 'confirmed' OR (paid_at IS NULL AND paid_amount IS NULL AND subtotal_amount IS NULL
      AND tax_amount IS NULL AND tax_basis IS NULL AND settlement_adjustment_reason IS NULL)),
  ADD CONSTRAINT rental_payments_cash_complete CHECK (
    (paid_at IS NULL) = (paid_amount IS NULL) AND (tax_basis IS NULL) = (paid_amount IS NULL)),
  ADD CONSTRAINT rental_payments_paid_amount_check CHECK (
    paid_amount IS NULL OR (paid_amount > 0 AND paid_amount < 'Infinity'::numeric
      AND paid_amount = round(paid_amount, 2) AND paid_amount <= expected_amount)),
  ADD CONSTRAINT rental_payments_tax_snapshot_check CHECK (
    CASE
      WHEN tax_basis IS NULL OR tax_basis = 'UNCLASSIFIED' THEN subtotal_amount IS NULL AND tax_amount IS NULL
      WHEN tax_basis IN ('EXACT_FROM_SOURCE', 'ESTIMATED_GROSS_16') THEN
        subtotal_amount IS NOT NULL AND tax_amount IS NOT NULL
        AND subtotal_amount >= 0 AND tax_amount >= 0
        AND subtotal_amount < 'Infinity'::numeric AND tax_amount < 'Infinity'::numeric
        AND subtotal_amount = round(subtotal_amount, 2) AND tax_amount = round(tax_amount, 2)
        AND subtotal_amount + tax_amount = paid_amount
      ELSE false
    END),
  ADD CONSTRAINT rental_payments_adjustment_check CHECK (
    paid_amount IS NULL
    OR (paid_amount < expected_amount) = (coalesce(btrim(settlement_adjustment_reason), '') <> ''));

CREATE OR REPLACE FUNCTION public.rental_business_today()
RETURNS date LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT (now() AT TIME ZONE 'America/Mexico_City')::date
$$;

/* ───────────────────────── Candado de los pagos (reemplaza el de Fase 1) ─────────────────────────
   Las validaciones de confirmación viven aquí para que ninguna ruta con sesión las evite. */
CREATE OR REPLACE FUNCTION public.rental_payments_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_rental public.rentals%ROWTYPE;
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
  IF NEW.status <> 'confirmed' THEN
    NEW.confirmed_at := NULL;
    NEW.confirmed_by := NULL;
    RETURN NEW;
  END IF;

  IF NEW.expected_amount IS DISTINCT FROM OLD.expected_amount THEN
    RAISE EXCEPTION 'El importe no puede cambiar al confirmar el pago';
  END IF;
  IF NEW.paid_at IS NULL THEN RAISE EXCEPTION 'Captura la fecha real de pago'; END IF;
  IF NEW.paid_at > public.rental_business_today() THEN RAISE EXCEPTION 'La fecha real de pago no puede ser futura'; END IF;
  IF NEW.paid_amount IS NULL OR NEW.paid_amount::text IN ('NaN', 'Infinity', '-Infinity') OR NEW.paid_amount <= 0 THEN
    RAISE EXCEPTION 'El monto recibido debe ser mayor a $0';
  END IF;
  IF NEW.paid_amount <> round(NEW.paid_amount, 2) THEN RAISE EXCEPTION 'El monto recibido admite máximo dos decimales'; END IF;
  IF NEW.paid_amount > OLD.expected_amount THEN
    RAISE EXCEPTION 'El monto recibido no puede ser mayor que la obligación. Los sobrepagos no se admiten';
  END IF;

  NEW.settlement_adjustment_reason := nullif(btrim(NEW.settlement_adjustment_reason), '');
  IF NEW.paid_amount < OLD.expected_amount AND NEW.settlement_adjustment_reason IS NULL THEN
    RAISE EXCEPTION 'Explica la liquidación final: el monto recibido es menor que el esperado. Si queda saldo, no confirmes';
  END IF;
  IF NEW.paid_amount = OLD.expected_amount THEN NEW.settlement_adjustment_reason := NULL; END IF;

  IF NEW.tax_basis = 'ESTIMATED_GROSS_16' THEN
    IF NEW.subtotal_amount IS NULL AND NEW.tax_amount IS NULL THEN
      NEW.subtotal_amount := round(NEW.paid_amount / 1.16, 2);
      NEW.tax_amount := NEW.paid_amount - NEW.subtotal_amount;
    ELSIF NEW.subtotal_amount IS DISTINCT FROM round(NEW.paid_amount / 1.16, 2)
       OR NEW.tax_amount IS DISTINCT FROM NEW.paid_amount - round(NEW.paid_amount / 1.16, 2) THEN
      RAISE EXCEPTION 'El desglose estimado no corresponde al 16%% incluido en el monto recibido';
    END IF;
  ELSIF NEW.tax_basis = 'EXACT_FROM_SOURCE' THEN
    IF nullif(btrim(NEW.receipt_url), '') IS NULL THEN
      RAISE EXCEPTION 'Un desglose exacto requiere el comprobante que lo respalda';
    END IF;
    IF NEW.subtotal_amount IS NULL OR NEW.tax_amount IS NULL
       OR NEW.subtotal_amount + NEW.tax_amount IS DISTINCT FROM NEW.paid_amount THEN
      RAISE EXCEPTION 'La base más el IVA deben sumar el monto recibido';
    END IF;
  ELSIF NEW.tax_basis = 'UNCLASSIFIED' THEN
    IF NEW.subtotal_amount IS NOT NULL OR NEW.tax_amount IS NOT NULL THEN
      RAISE EXCEPTION 'Un pago no clasificado no lleva base ni IVA';
    END IF;
  ELSE
    RAISE EXCEPTION 'Indica la procedencia del desglose fiscal';
  END IF;

  -- Una fila pendiente del periodo actual debe reflejar el contrato vigente. Las anteriores conservan su obligación.
  SELECT * INTO v_rental FROM public.rentals WHERE id = OLD.rental_id;
  IF v_rental.status = 'active' AND OLD.payment_period = public.rental_current_period()
     AND v_rental.monthly_amount_total > 0
     AND round(v_rental.monthly_amount_total, 2) <> round(OLD.expected_amount, 2) THEN
    RAISE EXCEPTION 'El importe del pago está desactualizado frente al contrato. Actualiza la página y vuelve a validar';
  END IF;

  NEW.confirmed_at := now(); -- La conciliación la fecha el servidor; la recepción es paid_at.
  NEW.confirmed_by := auth.uid();
  RETURN NEW;
END $$;

/* ───────────────────────── Efectos de confirmar ─────────────────────────
   Estado de la renta y actividad auditada, en la misma transacción y por cualquier ruta con sesión. */
CREATE OR REPLACE FUNCTION public.rental_payments_after_confirm()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_current text;
  v_months  text[] := ARRAY['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
BEGIN
  IF auth.uid() IS NULL THEN RETURN NULL; END IF;

  -- El estado de la renta describe el periodo actual. Sin fila vigente, un cobro anterior no lo cambia.
  SELECT p.status INTO v_current FROM public.rental_payments p
  WHERE p.rental_id = NEW.rental_id AND p.payment_period = public.rental_current_period() AND p.status <> 'cancelled';
  IF v_current IS NOT NULL THEN
    UPDATE public.rentals
    SET payment_status = CASE v_current WHEN 'confirmed' THEN 'current' ELSE 'pending_confirmation' END,
        updated_by = auth.uid(), updated_at = now()
    WHERE id = NEW.rental_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'No fue posible actualizar la renta. Revisa tus permisos'; END IF;
  END IF;

  INSERT INTO public.rental_activities (rental_id, activity_type, description, previous_data, created_by)
  VALUES (NEW.rental_id, 'monthly_payment_confirmed',
    'Pago de ' || v_months[extract(month FROM NEW.payment_period)::int] || ' de '
      || extract(year FROM NEW.payment_period)::int || ' confirmado',
    jsonb_build_object('payment_id', NEW.id, 'payment_period', NEW.payment_period,
      'expected_amount', NEW.expected_amount, 'paid_amount', NEW.paid_amount, 'paid_at', NEW.paid_at,
      'adjustment_amount', NEW.expected_amount - NEW.paid_amount,
      'settlement_adjustment_reason', NEW.settlement_adjustment_reason,
      'subtotal_amount', NEW.subtotal_amount, 'tax_amount', NEW.tax_amount, 'tax_basis', NEW.tax_basis,
      'receipt_url', NEW.receipt_url, 'confirmed_by', NEW.confirmed_by,
      'before', jsonb_build_object('status', OLD.status),
      'after', jsonb_build_object('status', NEW.status)),
    auth.uid());
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS rental_payments_after_confirm ON public.rental_payments;
CREATE TRIGGER rental_payments_after_confirm AFTER UPDATE OF status ON public.rental_payments
  FOR EACH ROW WHEN (OLD.status = 'pending_confirmation' AND NEW.status = 'confirmed')
  EXECUTE FUNCTION public.rental_payments_after_confirm();

/* ───────────────────────── Confirmación ─────────────────────────
   Se retira la firma anterior: no queda ninguna ruta que confirme sin fecha ni importe. */
DROP FUNCTION IF EXISTS public.confirm_rental_payment(uuid, uuid, numeric, text, text, uuid, text, text);

CREATE OR REPLACE FUNCTION public.confirm_rental_payment(
  p_payment_id        uuid,
  p_rental_id         uuid,
  p_expected_amount   numeric,
  p_paid_at           date,
  p_paid_amount       numeric,
  p_tax_basis         text,
  p_subtotal_amount   numeric DEFAULT NULL,
  p_tax_amount        numeric DEFAULT NULL,
  p_adjustment_reason text    DEFAULT NULL,
  p_receipt_url       text    DEFAULT NULL,
  p_notes             text    DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_payment public.rental_payments%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;

  -- Mismo orden de bloqueo que Fase 1: primero la renta, después el pago.
  PERFORM 1 FROM public.rentals WHERE id = p_rental_id FOR NO KEY UPDATE;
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

  UPDATE public.rental_payments
  SET status = 'confirmed', paid_at = p_paid_at, paid_amount = p_paid_amount, tax_basis = p_tax_basis,
      subtotal_amount = p_subtotal_amount, tax_amount = p_tax_amount,
      settlement_adjustment_reason = p_adjustment_reason,
      receipt_url = nullif(btrim(p_receipt_url), ''), notes = nullif(btrim(p_notes), ''), updated_at = now()
  WHERE id = p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'No fue posible confirmar el pago. Revisa tus permisos'; END IF;
END $$;

/* ───────────────────────── Periodos anteriores: vista previa ─────────────────────────
   Solo lectura. Explica cada mes del rango; elegible solo si falta la fila y el calendario de Fase 1 lo permite. */
CREATE OR REPLACE FUNCTION public.preview_rental_backfill(p_rental_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_rental   public.rentals%ROWTYPE;
  v_current  date := public.rental_current_period();
  v_from     date;
  v_to       date;
  v_period   date;
  v_due      date;
  v_payment  public.rental_payments%ROWTYPE;
  v_state    text;
  v_excluded text;
  v_amount   numeric;
  v_source   text;
  v_history  numeric;
  v_history_at timestamptz;
  v_renewal  record;
  v_warnings jsonb;
  v_rows     jsonb := '[]'::jsonb;
  v_price    numeric;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  SELECT * INTO v_rental FROM public.rentals WHERE id = p_rental_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'La renta no existe o no tienes permiso para consultarla'; END IF;
  IF v_rental.status <> 'active' THEN RAISE EXCEPTION 'Solo se generan periodos anteriores en una renta activa'; END IF;
  IF p_from IS NULL OR p_to IS NULL THEN RAISE EXCEPTION 'Indica el rango de periodos'; END IF;
  v_from := date_trunc('month', p_from::timestamp)::date;
  v_to := date_trunc('month', p_to::timestamp)::date;
  IF v_to < v_from THEN RAISE EXCEPTION 'El periodo final no puede ser anterior al inicial'; END IF;
  IF v_to >= v_current THEN RAISE EXCEPTION 'Solo se revisan periodos anteriores al mes actual'; END IF;
  IF v_to > v_from + interval '119 months' THEN RAISE EXCEPTION 'Revisa como máximo 120 periodos a la vez'; END IF;

  v_price := v_rental.monthly_amount_total;
  IF v_price IS NULL OR v_price::text IN ('NaN', 'Infinity', '-Infinity') OR v_price <= 0 THEN
    SELECT sum(i.monthly_total) INTO v_price FROM public.rental_items i WHERE i.rental_id = v_rental.id;
  END IF;

  FOR v_period IN SELECT g::date FROM generate_series(v_from::timestamp, v_to::timestamp, interval '1 month') AS g LOOP
    v_due := public.rental_payment_due_date(v_rental.start_date, v_period);
    SELECT * INTO v_payment FROM public.rental_payments p WHERE p.rental_id = v_rental.id AND p.payment_period = v_period;
    v_state := CASE WHEN FOUND THEN v_payment.status ELSE 'missing' END;
    v_excluded := CASE
      WHEN v_state <> 'missing' THEN 'existing'
      WHEN v_period < date_trunc('month', v_rental.start_date::timestamp)::date THEN 'before_start'
      WHEN v_period = date_trunc('month', v_rental.start_date::timestamp)::date THEN 'first_month'
      WHEN v_rental.contractual_end_date IS NOT NULL AND v_due > v_rental.contractual_end_date THEN 'after_contract_end'
    END;

    -- Precio probado por el historial: el valor anterior del primer cambio posterior a la fecha límite,
    -- o el valor nuevo del último cambio anterior. Nunca sustituye la aceptación por periodo.
    v_history := NULL; v_history_at := NULL;
    SELECT h.amount, h.created_at INTO v_history, v_history_at FROM (
      SELECT a.created_at,
        coalesce(a.previous_data->'before'->'rental'->>'monthly_amount_total',
                 a.previous_data->'before'->>'monthly_amount_total')::numeric AS amount,
        1 AS priority, extract(epoch FROM a.created_at) AS position
      FROM public.rental_activities a
      WHERE a.rental_id = v_rental.id AND (a.created_at AT TIME ZONE 'America/Mexico_City')::date > v_due
        AND a.activity_type IN ('contract_updated', 'inventory_assigned')
      UNION ALL
      SELECT a.created_at,
        coalesce(a.previous_data->'after'->'rental'->>'monthly_amount_total',
                 a.previous_data->'after'->>'monthly_amount_total')::numeric,
        2, -extract(epoch FROM a.created_at)
      FROM public.rental_activities a
      WHERE a.rental_id = v_rental.id AND (a.created_at AT TIME ZONE 'America/Mexico_City')::date <= v_due
        AND a.activity_type IN ('contract_updated', 'inventory_assigned')
    ) h
    WHERE h.amount > 0
    ORDER BY h.priority, h.position
    LIMIT 1;

    IF v_history IS NOT NULL THEN v_amount := v_history; v_source := 'rental_activities';
    ELSE v_amount := v_price; v_source := 'current_price';
    END IF;

    v_warnings := '[]'::jsonb;
    IF v_excluded IS NULL THEN
      IF v_history IS NULL THEN
        v_warnings := v_warnings || to_jsonb('Sin historial de precio: el importe sugerido es el contractual de hoy.'::text);
      END IF;
      IF v_rental.contractual_end_date IS NULL THEN
        v_warnings := v_warnings || to_jsonb('Sin vencimiento contractual registrado: la cobertura no está acreditada.'::text);
      END IF;
      SELECT a.created_at, coalesce(a.previous_data->'before'->'rental'->>'contractual_end_date',
                                    a.previous_data->'before'->>'contractual_end_date')::date AS old_end
      INTO v_renewal
      FROM public.rental_activities a
      WHERE a.rental_id = v_rental.id AND a.activity_type IN ('renewed', 'contract_updated')
        AND coalesce(a.previous_data->'before'->'rental'->>'contractual_end_date',
                     a.previous_data->'before'->>'contractual_end_date')::date < v_due
        AND coalesce(a.previous_data->'after'->'rental'->>'contractual_end_date',
                     a.previous_data->'after'->>'contractual_end_date')::date >= v_due
      ORDER BY a.created_at LIMIT 1;
      IF FOUND THEN
        v_warnings := v_warnings || to_jsonb('Posterior al vencimiento anterior (' || v_renewal.old_end
          || '): solo lo cubre una ampliación capturada el '
          || (v_renewal.created_at AT TIME ZONE 'America/Mexico_City')::date || '.');
      ELSIF v_rental.contractual_end_date IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.rental_activities a
        WHERE a.rental_id = v_rental.id AND a.activity_type IN ('created', 'renewed', 'contract_updated')) THEN
        v_warnings := v_warnings || to_jsonb('Sin actividades que acrediten la vigencia: solo consta el contrato actual.'::text);
      END IF;
    END IF;

    v_rows := v_rows || jsonb_build_object(
      'payment_period', v_period, 'payment_due_date', v_due, 'state', v_state,
      'eligible', v_excluded IS NULL, 'excluded_reason', v_excluded,
      'existing_amount', CASE WHEN v_state <> 'missing' THEN v_payment.expected_amount END,
      'suggested_amount', CASE WHEN v_excluded IS NULL THEN v_amount END,
      'amount_source', CASE WHEN v_excluded IS NULL THEN v_source END,
      'history_recorded_at', CASE WHEN v_excluded IS NULL THEN v_history_at END,
      'warnings', v_warnings);
  END LOOP;

  RETURN jsonb_build_object('rental_id', v_rental.id, 'from', v_from, 'to', v_to, 'periods', v_rows,
    'version', md5(jsonb_build_object('status', v_rental.status, 'start', v_rental.start_date,
      'end', v_rental.contractual_end_date, 'amount', v_price, 'updated_at', v_rental.updated_at,
      'periods', v_rows)::text));
END $$;

/* ───────────────────────── Periodos anteriores: alta atómica ─────────────────────────
   p_periods: [{"payment_period":"yyyy-mm-01","amount":123.45,"coverage_confirmed":true}]
   Crea pendientes. No confirma, no suma a Finanzas y no toca filas existentes. */
CREATE OR REPLACE FUNCTION public.create_rental_backfill(
  p_rental_id uuid, p_from date, p_to date, p_version text, p_periods jsonb, p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_actor   uuid := auth.uid();
  v_preview jsonb;
  v_item    jsonb;
  v_row     jsonb;
  v_period  date;
  v_amount  numeric;
  v_rows    integer;
  v_created jsonb := '[]'::jsonb;
  v_reason  text := nullif(btrim(p_reason), '');
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  IF v_reason IS NULL THEN RAISE EXCEPTION 'Escribe el motivo de la generación retroactiva'; END IF;
  IF jsonb_typeof(p_periods) IS DISTINCT FROM 'array' OR jsonb_array_length(p_periods) = 0 THEN
    RAISE EXCEPTION 'Selecciona al menos un periodo';
  END IF;

  PERFORM 1 FROM public.rentals WHERE id = p_rental_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La renta no existe o no tienes permiso para modificarla'; END IF;

  v_preview := public.preview_rental_backfill(p_rental_id, p_from, p_to);
  IF v_preview->>'version' IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'La vista previa quedó desactualizada. Vuelve a generarla';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_periods) LOOP
    v_period := (v_item->>'payment_period')::date;
    SELECT value INTO v_row FROM jsonb_array_elements(v_preview->'periods')
    WHERE (value->>'payment_period')::date = v_period;
    IF v_row IS NULL THEN RAISE EXCEPTION 'El periodo % está fuera del rango revisado', v_period; END IF;
    IF (v_row->>'eligible')::boolean IS NOT TRUE THEN
      RAISE EXCEPTION 'El periodo % no es elegible (%)', v_period, v_row->>'excluded_reason';
    END IF;
    v_amount := (v_item->>'amount')::numeric;
    IF v_amount IS NULL OR v_amount::text IN ('NaN', 'Infinity', '-Infinity') OR v_amount <= 0
       OR v_amount <> round(v_amount, 2) THEN
      RAISE EXCEPTION 'Confirma el importe del periodo %: mayor a $0 y máximo dos decimales', v_period;
    END IF;
    IF jsonb_array_length(v_row->'warnings') > 0 AND (v_item->>'coverage_confirmed')::boolean IS NOT TRUE THEN
      RAISE EXCEPTION 'Confirma que el contrato cubría el periodo %', v_period;
    END IF;

    INSERT INTO public.rental_payments (rental_id, payment_period, payment_due_date, expected_amount, status, created_by)
    VALUES (p_rental_id, v_period, (v_row->>'payment_due_date')::date, v_amount, 'pending_confirmation', v_actor)
    ON CONFLICT (rental_id, payment_period) DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'El periodo % ya existe o está repetido en la selección. Vuelve a generar la vista previa', v_period;
    END IF;
    v_created := v_created || jsonb_build_object('payment_period', v_period, 'amount', v_amount,
      'suggested_amount', v_row->'suggested_amount', 'amount_source', v_row->>'amount_source',
      'warnings', v_row->'warnings');
  END LOOP;

  INSERT INTO public.rental_activities (rental_id, activity_type, description, previous_data, created_by)
  VALUES (p_rental_id, 'retroactive_payments_created',
    'Periodos anteriores generados como pendientes: ' || jsonb_array_length(v_created) || '. Motivo: ' || v_reason,
    jsonb_build_object('periods', v_created, 'reason', v_reason, 'result', 'pending_confirmation'),
    v_actor);

  RETURN jsonb_build_object('created', jsonb_array_length(v_created), 'periods', v_created);
END $$;

/* ───────────────────────── Fecha real de anticipos en leads ─────────────────────────
   No inventa fecha ni importe: solo valida lo que se capture. */
CREATE OR REPLACE FUNCTION public.leads_paid_at_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
  IF NEW.paid_at IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.paid_at IS NOT DISTINCT FROM OLD.paid_at
     AND NEW.monto_anticipo_real IS NOT DISTINCT FROM OLD.monto_anticipo_real THEN
    RETURN NEW;
  END IF;
  IF NEW.paid_at > public.rental_business_today() THEN RAISE EXCEPTION 'La fecha real de pago no puede ser futura'; END IF;
  IF NEW.monto_anticipo_real IS NULL OR NEW.monto_anticipo_real::text IN ('NaN', 'Infinity', '-Infinity')
     OR NEW.monto_anticipo_real <= 0 THEN
    RAISE EXCEPTION 'La fecha real de pago requiere un monto recibido mayor a $0';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS leads_paid_at_guard ON public.leads;
CREATE TRIGGER leads_paid_at_guard BEFORE INSERT OR UPDATE ON public.leads
  FOR EACH ROW EXECUTE FUNCTION public.leads_paid_at_guard();

/* ───────────────────────── Rutas de cierre ─────────────────────────
   Copias de las funciones vigentes (20261112000000 y 20261202010000). Único cambio: admiten paid_at,
   y el cierre no reemplaza una fecha real ya registrada. */
CREATE OR REPLACE FUNCTION public.move_lead_with_timeline(p_id uuid, p_updates jsonb)
RETURNS public.leads LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_before public.leads%ROWTYPE;
  v_after public.leads%ROWTYPE;
  v_next public.leads%ROWTYPE;
  v_actor uuid := auth.uid();
  v_name text := coalesce(nullif(btrim(auth.jwt()->'user_metadata'->>'full_name'), ''),
    nullif(split_part(auth.jwt()->>'email', '@', 1), ''), 'Usuario');
  v_from_pipeline text;
  v_to_pipeline text;
  v_from_stage text;
  v_to_stage text;
  v_assignments text;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_object_keys(p_updates) AS k(key)
    WHERE k.key NOT IN ('stage', 'pmo_stage', 'payment_confirmed', 'contract_signed_at',
      'monto_anticipo_real', 'paid_at', 'last_activity')
  ) THEN RAISE EXCEPTION 'El movimiento contiene campos no permitidos'; END IF;

  SELECT * INTO STRICT v_before FROM public.leads WHERE id = p_id FOR UPDATE;
  v_next := jsonb_populate_record(v_before, p_updates);
  IF v_next.stage IS NULL OR v_next.stage NOT IN ('Ingreso', 'Briefing', 'Propuesta', 'Cierre')
  THEN RAISE EXCEPTION 'Etapa comercial inválida'; END IF;

  IF to_jsonb(v_next) = to_jsonb(v_before) THEN RETURN v_before; END IF;

  SELECT string_agg(format('%I = ($1).%I', k.key, k.key), ', ' ORDER BY k.key)
  INTO v_assignments FROM jsonb_object_keys(p_updates) AS k(key)
  WHERE (to_jsonb(v_next)->k.key) IS DISTINCT FROM (to_jsonb(v_before)->k.key);

  EXECUTE format('UPDATE public.leads SET %s WHERE id = $2 RETURNING *', v_assignments)
  INTO STRICT v_after USING v_next, p_id;

  v_from_pipeline := CASE WHEN v_before.pmo_stage IS NULL THEN 'Comercial' ELSE 'PMO' END;
  v_to_pipeline := CASE WHEN v_after.pmo_stage IS NULL THEN 'Comercial' ELSE 'PMO' END;
  v_from_stage := coalesce(v_before.pmo_stage, v_before.stage::text);
  v_to_stage := coalesce(v_after.pmo_stage, v_after.stage::text);
  IF (v_from_pipeline, v_from_stage) IS DISTINCT FROM (v_to_pipeline, v_to_stage) THEN
    INSERT INTO public.lead_stage_events
      (lead_id, kind, from_pipeline, from_stage, to_pipeline, to_stage, actor_id, actor_name)
    VALUES (p_id, 'transition', v_from_pipeline, v_from_stage, v_to_pipeline, v_to_stage, v_actor, v_name);
  END IF;
  -- A financial close from PMO can advance the commercial stage independently.
  IF v_before.pmo_stage IS NOT NULL AND v_after.pmo_stage IS NOT NULL
     AND v_before.stage IS DISTINCT FROM v_after.stage THEN
    INSERT INTO public.lead_stage_events
      (lead_id, kind, from_pipeline, from_stage, to_pipeline, to_stage, actor_id, actor_name)
    VALUES (p_id, 'transition', 'Comercial', v_before.stage, 'Comercial', v_after.stage, v_actor, v_name);
  END IF;
  RETURN v_after;
END;
$$;

CREATE OR REPLACE FUNCTION public.close_lead_with_inventory(
  p_lead_id             uuid,
  p_operation           text,
  p_product_ids         uuid[],
  p_lead_updates        jsonb   DEFAULT '{}'::jsonb,
  p_rental              jsonb   DEFAULT NULL,
  p_no_inventory_reason text    DEFAULT NULL,
  p_regularize          boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_actor        uuid := auth.uid();
  v_lead         public.leads%ROWTYPE;
  v_next         public.leads%ROWTYPE;
  v_closure      public.lead_closures%ROWTYPE;
  v_product      public.inventory_products%ROWTYPE;
  v_has_closure  boolean;
  v_was_closed   boolean;
  v_move_only    boolean := false;
  v_replayed     boolean := false;
  v_reused       boolean := false;
  v_expected     text;
  v_types        text[];
  v_ids          uuid[];
  v_pid          uuid;
  v_reason       text := nullif(btrim(coalesce(p_no_inventory_reason, '')), '');
  v_updates      jsonb := coalesce(p_lead_updates, '{}'::jsonb);
  v_labels       text[] := ARRAY[]::text[];
  v_descriptions jsonb := '{}'::jsonb;
  v_rental_id    uuid;
  v_rental_count int;
  v_quote_id     uuid;
  v_tax_rate     numeric := 0.16;
  v_name         text;
  v_phone        text;
  v_location     text;
  v_start        date;
  v_end          date;
  v_items        jsonb;
  v_amount       numeric;
  v_tax          numeric;
  v_item_id      uuid;
  v_item_ids     jsonb := '{}'::jsonb;  -- producto -> renglón creado por este cierre
  v_subtotal     numeric := 0;
  v_total_tax    numeric := 0;
  v_summary      text;
  -- %TYPE: si en la base real estas columnas son ENUM, la asignación convierte el texto.
  v_status       public.inventory_products.operational_status%TYPE;
  v_activity     public.inventory_activities.activity_type%TYPE;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  IF jsonb_typeof(v_updates) IS DISTINCT FROM 'object' OR EXISTS (
    SELECT 1 FROM jsonb_object_keys(v_updates) AS k(key)
    WHERE k.key NOT IN ('payment_confirmed', 'contract_signed_at', 'monto_anticipo_real', 'paid_at', 'last_activity')
  ) THEN RAISE EXCEPTION 'El cierre contiene campos no permitidos'; END IF;

  -- 1. Bloquear la oportunidad: serializa dobles envíos y cierres concurrentes del mismo lead.
  SELECT * INTO v_lead FROM public.leads WHERE id = p_lead_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La oportunidad no existe o no tienes permiso para cerrarla'; END IF;

  v_expected := CASE v_lead.category::text
    WHEN 'Compra Contenedor' THEN 'sale'
    WHEN 'Renta Contenedor' THEN 'rental'
    WHEN 'Renta Oficina 20 ft' THEN 'rental'
  END;
  IF v_expected IS NULL THEN
    RAISE EXCEPTION 'La categoría "%" no asigna inventario al cerrar', v_lead.category;
  END IF;
  IF p_operation IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'La operación no corresponde a la categoría de la oportunidad. Vuelve a abrir el cierre';
  END IF;
  v_types := CASE WHEN v_lead.category::text = 'Renta Oficina 20 ft'
    THEN ARRAY['Oficina'] ELSE ARRAY['20 DC', '40 DC', '40 HC'] END;

  IF array_position(p_product_ids, NULL) IS NOT NULL THEN RAISE EXCEPTION 'La selección contiene un producto inválido'; END IF;
  SELECT coalesce(array_agg(DISTINCT x ORDER BY x), ARRAY[]::uuid[]) INTO v_ids
  FROM unnest(coalesce(p_product_ids, ARRAY[]::uuid[])) AS x;
  IF cardinality(v_ids) <> coalesce(cardinality(p_product_ids), 0) THEN
    RAISE EXCEPTION 'Un producto aparece repetido en la selección';
  END IF;

  v_was_closed := v_lead.stage::text = 'Cierre';
  SELECT * INTO v_closure FROM public.lead_closures WHERE lead_id = p_lead_id;
  v_has_closure := FOUND;

  -- 2. Reintentos, reaperturas y regularizaciones.
  IF v_has_closure THEN
    IF v_was_closed THEN
      IF v_closure.operation = p_operation AND (
           (v_closure.product_ids = v_ids AND (cardinality(v_ids) > 0 OR v_closure.no_inventory_reason = v_reason))
           -- Reintento tras perder la respuesta: la pantalla ya ve el cierre y solo pide completarlo.
           OR (NOT p_regularize AND cardinality(v_ids) = 0 AND v_reason IS NULL AND v_closure.no_inventory_reason IS NULL)
         ) THEN
        v_replayed := true;
      ELSIF NOT (p_regularize AND v_closure.no_inventory_reason IS NOT NULL AND cardinality(v_ids) > 0) THEN
        RAISE EXCEPTION 'Esta oportunidad ya se cerró con otra asignación de inventario';
      END IF;
    ELSIF catalyst_private.lead_closure_is_current(p_lead_id, v_closure.operation) THEN
      -- Reabierta con su asignación todavía vigente: solo vuelve a Cierre.
      IF v_closure.operation = p_operation AND (cardinality(v_ids) = 0 OR v_closure.product_ids = v_ids) THEN
        v_move_only := true;
        v_ids := v_closure.product_ids;
      ELSIF v_closure.no_inventory_reason IS NULL THEN
        RAISE EXCEPTION 'Esta oportunidad conserva una asignación vigente. Ciérrala sin cambiar los productos';
      END IF;
    END IF;
  ELSIF v_was_closed AND NOT p_regularize THEN
    RAISE EXCEPTION 'La oportunidad ya está en Cierre. Usa "Asignar inventario" en su ficha';
  END IF;

  IF v_replayed THEN
    RETURN jsonb_build_object('lead', to_jsonb(v_lead), 'operation', v_closure.operation,
      'rental_id', v_closure.rental_id, 'product_ids', to_jsonb(v_closure.product_ids),
      'replayed', true, 'rental_reused', false);
  END IF;

  IF p_regularize AND NOT v_was_closed THEN
    RAISE EXCEPTION 'Solo se regulariza una oportunidad que ya está en Cierre';
  END IF;

  -- 3. Requisitos financieros vigentes (solo cuando la etapa va a cambiar).
  IF NOT v_was_closed THEN
    IF v_lead.is_archived THEN RAISE EXCEPTION 'La oportunidad está archivada'; END IF;
    IF v_lead.stage::text <> 'Propuesta' THEN
      RAISE EXCEPTION 'La oportunidad debe estar en Propuesta antes de avanzar a Cierre';
    END IF;
    -- La fecha financiera ya sellada no se reemplaza.
    IF v_lead.contract_signed_at IS NOT NULL THEN v_updates := v_updates - 'contract_signed_at'; END IF;
    IF v_lead.paid_at IS NOT NULL THEN v_updates := v_updates - 'paid_at'; END IF;
    v_next := jsonb_populate_record(v_lead, v_updates);
    IF coalesce(v_next.budget, 0) <= 0 THEN RAISE EXCEPTION 'Falta un presupuesto mayor a $0'; END IF;
    IF v_next.payment_confirmed IS NOT TRUE THEN RAISE EXCEPTION 'Falta confirmar el pago o adelanto'; END IF;
    IF v_next.contract_signed_at IS NULL THEN RAISE EXCEPTION 'Falta la fecha de confirmación financiera'; END IF;
  ELSE
    v_updates := '{}'::jsonb;
  END IF;

  IF NOT v_move_only THEN
    IF cardinality(v_ids) = 0 THEN
      -- 4a. Excepción explícita: venta sin equipo de inventario (por ejemplo, fabricación a la medida).
      IF p_operation <> 'sale' OR v_reason IS NULL OR v_was_closed THEN
        RAISE EXCEPTION 'Selecciona al menos un producto del inventario';
      END IF;
    ELSE
      IF v_reason IS NOT NULL THEN RAISE EXCEPTION 'Quita el motivo de excepción si vas a asignar productos'; END IF;
      IF cardinality(v_ids) > 100 THEN RAISE EXCEPTION 'Demasiados productos en un solo cierre'; END IF;

      -- 4b. Bloquear y validar cada producto, siempre en el mismo orden para evitar interbloqueos.
      FOREACH v_pid IN ARRAY v_ids LOOP
        SELECT * INTO v_product FROM public.inventory_products WHERE id = v_pid FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Un producto seleccionado ya no existe o no tienes acceso a él'; END IF;
        IF NOT (v_product.product_type::text = ANY (v_types)) THEN
          RAISE EXCEPTION 'El producto % (%) no es compatible con esta oportunidad', v_product.internal_id, v_product.product_type;
        END IF;
        IF v_product.operational_status::text <> 'Disponible' THEN
          RAISE EXCEPTION 'El producto % ya no está disponible (estado: %)', v_product.internal_id, v_product.operational_status;
        END IF;
        IF (p_operation = 'sale' AND v_product.available_for_sale IS NOT TRUE)
           OR (p_operation = 'rental' AND v_product.available_for_rent IS NOT TRUE) THEN
          RAISE EXCEPTION 'El producto % no está habilitado para %', v_product.internal_id,
            CASE p_operation WHEN 'sale' THEN 'venta' ELSE 'renta' END;
        END IF;
        IF EXISTS (SELECT 1 FROM public.rental_inventory_assignments a
                   WHERE a.inventory_product_id = v_pid AND a.released_at IS NULL) THEN
          RAISE EXCEPTION 'El producto % ya tiene una renta asignada', v_product.internal_id;
        END IF;
        IF catalyst_private.product_has_active_sale(v_pid) THEN
          RAISE EXCEPTION 'El producto % ya está vendido', v_product.internal_id;
        END IF;
        v_labels := v_labels || v_product.internal_id::text;
        v_descriptions := v_descriptions || jsonb_build_object(v_pid::text,
          concat_ws(' · ', v_product.product_type::text || ' ' || lower(v_product.condition::text),
            v_product.internal_id::text,
            'No. físico ' || nullif(btrim(v_product.physical_number::text), '')));
      END LOOP;
    END IF;

    -- 5. Renta: reutilizar la activa del lead o crearla con los datos capturados.
    IF p_operation = 'rental' THEN
      SELECT count(*) INTO v_rental_count FROM public.rentals WHERE lead_id = p_lead_id AND status = 'active';
      IF v_rental_count > 1 THEN
        RAISE EXCEPTION 'La oportunidad tiene más de una renta activa. Corrige el módulo de Rentas antes de cerrar';
      END IF;

      IF v_rental_count = 1 THEN
        IF p_rental IS NOT NULL THEN
          RAISE EXCEPTION 'La oportunidad ya tiene una renta activa. Vuelve a abrir el cierre para reutilizarla';
        END IF;
        SELECT id INTO v_rental_id FROM public.rentals WHERE lead_id = p_lead_id AND status = 'active' FOR UPDATE;
        v_reused := true;
      ELSE
        IF jsonb_typeof(p_rental) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Faltan los datos de la renta'; END IF;
        v_name := regexp_replace(btrim(coalesce(p_rental->>'customer_name', '')), '\s+', ' ', 'g');
        v_location := nullif(btrim(coalesce(p_rental->>'location', '')), '');
        v_start := nullif(p_rental->>'start_date', '')::date;
        v_end := nullif(p_rental->>'contractual_end_date', '')::date;
        v_items := p_rental->'items';
        v_quote_id := nullif(p_rental->>'quote_id', '')::uuid;
        IF v_name = '' THEN RAISE EXCEPTION 'Falta el nombre del cliente de la renta'; END IF;
        IF v_start IS NULL THEN RAISE EXCEPTION 'Falta la fecha de inicio de la renta'; END IF;
        IF v_end IS NULL OR v_end < v_start THEN
          RAISE EXCEPTION 'Captura un vencimiento contractual igual o posterior al inicio';
        END IF;
        IF jsonb_typeof(v_items) IS DISTINCT FROM 'array' OR jsonb_array_length(v_items) <> cardinality(v_ids)
           OR (SELECT coalesce(array_agg(DISTINCT (i->>'inventory_product_id')::uuid
                 ORDER BY (i->>'inventory_product_id')::uuid), ARRAY[]::uuid[])
               FROM jsonb_array_elements(v_items) AS i) IS DISTINCT FROM v_ids THEN
          RAISE EXCEPTION 'Captura la renta mensual de cada producto seleccionado';
        END IF;

        IF v_quote_id IS NOT NULL THEN
          IF to_regclass('public.quotes') IS NULL THEN RAISE EXCEPTION 'El módulo de cotizaciones no está activo'; END IF;
          SELECT q.tax_rate INTO v_tax_rate FROM public.quotes q
          WHERE q.id = v_quote_id AND q.lead_id = p_lead_id AND q.quote_type = 'rental' AND q.status = 'accepted';
          IF NOT FOUND THEN RAISE EXCEPTION 'La cotización indicada no es una cotización de renta aceptada de esta oportunidad'; END IF;
        END IF;

        v_phone := regexp_replace(coalesce(v_lead.phone::text, ''), '\D', '', 'g');
        IF length(v_phone) > 10 THEN v_phone := right(v_phone, 10); END IF;

        INSERT INTO public.rentals (
          lead_id, customer_name, customer_phone, contact_email, project_name, location,
          start_date, contractual_end_date, currency, status, payment_status,
          short_term_exception, historical_missing_end_date, created_by, updated_by
        ) VALUES (
          p_lead_id, v_name, nullif(v_phone, ''), nullif(btrim(v_lead.email::text), ''),
          nullif(btrim(v_lead.project_name::text), ''), v_location,
          v_start, v_end, 'MXN', 'active', 'current', false, false, v_actor, v_actor
        ) RETURNING id INTO v_rental_id;

        FOREACH v_pid IN ARRAY v_ids LOOP
          SELECT round(nullif(i->>'subtotal_monthly', '')::numeric, 2) INTO v_amount
          FROM jsonb_array_elements(v_items) AS i WHERE (i->>'inventory_product_id')::uuid = v_pid;
          IF v_amount IS NULL OR v_amount <= 0 THEN
            RAISE EXCEPTION 'La renta mensual de cada producto debe ser mayor a $0';
          END IF;
          v_tax := round(v_amount * v_tax_rate, 2);
          INSERT INTO public.rental_items
            (rental_id, equipment_description, quantity, subtotal_monthly, tax_monthly, monthly_total)
          VALUES (v_rental_id, v_descriptions->>(v_pid::text), 1, v_amount, v_tax, v_amount + v_tax)
          RETURNING id INTO v_item_id;
          v_item_ids := v_item_ids || jsonb_build_object(v_pid::text, v_item_id);
          v_subtotal := v_subtotal + v_amount;
          v_total_tax := v_total_tax + v_tax;
        END LOOP;

        UPDATE public.rentals SET subtotal_monthly = v_subtotal, tax_monthly = v_total_tax,
          monthly_amount_total = v_subtotal + v_total_tax
        WHERE id = v_rental_id;

        INSERT INTO public.rental_activities (rental_id, activity_type, description, created_by)
        VALUES (v_rental_id, 'created', 'Renta creada al cerrar la oportunidad.', v_actor);
      END IF;

      -- En una renta reutilizada no hay renglón nuevo: el vínculo queda en NULL.
      INSERT INTO public.rental_inventory_assignments (rental_id, inventory_product_id, rental_item_id, created_by)
      SELECT v_rental_id, pid, (v_item_ids->>(pid::text))::uuid, v_actor FROM unnest(v_ids) AS pid;

      INSERT INTO public.rental_activities (rental_id, activity_type, description, created_by)
      VALUES (v_rental_id, 'inventory_assigned',
        'Inventario asignado al cierre: ' || array_to_string(v_labels, ', ') || '.', v_actor);
    END IF;

    -- 6. Estado del inventario e historial por producto.
    IF cardinality(v_ids) > 0 THEN
      IF p_operation = 'sale' THEN
        v_status := 'Vendido'; v_activity := 'sale_assigned';
      ELSE
        v_status := 'Rentada'; v_activity := 'rental_assigned';
      END IF;
      -- Las alternativas comerciales se conservan: la base exige al menos una activa.
      -- El producto deja de ser elegible por su estado, su asignación o su venta vigente.
      UPDATE public.inventory_products SET
        operational_status = v_status,
        location = 'Instalaciones del cliente',
        updated_at = now()
      WHERE id = ANY (v_ids);
      IF (SELECT count(*) FROM public.inventory_products WHERE id = ANY (v_ids)
            AND operational_status = v_status
         ) <> cardinality(v_ids) THEN
        RAISE EXCEPTION 'No fue posible actualizar el inventario. Revisa tus permisos';
      END IF;

      INSERT INTO public.inventory_activities (product_id, activity_type, description, created_by)
      SELECT pid, v_activity,
        CASE WHEN p_operation = 'sale' THEN 'Producto vendido al cerrar la oportunidad '
             ELSE 'Producto asignado a renta al cerrar la oportunidad ' END || p_lead_id || '.',
        v_actor
      FROM unnest(v_ids) AS pid;
    END IF;

    PERFORM catalyst_private.record_lead_closure(
      p_lead_id, p_operation, v_ids, v_rental_id, v_quote_id,
      CASE WHEN cardinality(v_ids) = 0 THEN v_reason END);

    v_summary := CASE
      WHEN cardinality(v_ids) = 0 THEN 'Venta cerrada sin asignar inventario. Motivo: ' || v_reason
      ELSE CASE WHEN v_was_closed THEN 'Regularización de cierre: ' ELSE 'Cierre de ' ||
             CASE p_operation WHEN 'sale' THEN 'venta' ELSE 'renta' END || ': ' END
           || 'inventario asignado ' || array_to_string(v_labels, ', ') || '.'
    END;
    INSERT INTO public.lead_activities (lead_id, user_id, type, description)
    VALUES (p_lead_id, v_actor, 'Nota', v_summary);
  ELSE
    v_rental_id := v_closure.rental_id;
  END IF;

  -- 7. Etapa y timeline con la función vigente, dentro de esta misma transacción.
  IF NOT v_was_closed THEN
    v_lead := public.move_lead_with_timeline(p_lead_id, v_updates || jsonb_build_object('stage', 'Cierre'));
  END IF;

  RETURN jsonb_build_object('lead', to_jsonb(v_lead), 'operation', p_operation, 'rental_id', v_rental_id,
    'product_ids', to_jsonb(v_ids), 'replayed', false, 'rental_reused', v_reused);
END $$;

/* ───────────────────────── Permisos mínimos ───────────────────────── */
REVOKE ALL ON FUNCTION public.confirm_rental_payment(uuid, uuid, numeric, date, numeric, text, numeric, numeric, text, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.preview_rental_backfill(uuid, date, date) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.create_rental_backfill(uuid, date, date, text, jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rental_business_today() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_rental_payment(uuid, uuid, numeric, date, numeric, text, numeric, numeric, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.preview_rental_backfill(uuid, date, date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_rental_backfill(uuid, date, date, text, jsonb, text) TO authenticated;
-- La fecha del negocio la usa también el candado de leads, cuya tabla conserva sus permisos actuales.
GRANT EXECUTE ON FUNCTION public.rental_business_today() TO anon, authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
