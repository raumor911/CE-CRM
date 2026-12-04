-- Reversión de 20261204000000_rental_cash_date_and_backfill.sql. NO destructiva.
-- Conserva columnas, restricciones, snapshots, actividades y periodos retroactivos ya escritos.
-- Restaura la confirmación y el candado de Fase 1. Publicar antes el cliente de Fase 1.
-- Las funciones de cierre quedan como están: aceptan paid_at pero no lo exigen.
-- Atención: con el cliente de Fase 1, Finanzas vuelve a usar expected_amount y confirmed_at.

BEGIN;

DROP TRIGGER IF EXISTS rental_payments_after_confirm ON public.rental_payments;
DROP FUNCTION IF EXISTS public.rental_payments_after_confirm();
DROP FUNCTION IF EXISTS public.confirm_rental_payment(uuid, uuid, numeric, date, numeric, text, numeric, numeric, text, text, text);
DROP FUNCTION IF EXISTS public.create_rental_backfill(uuid, date, date, text, jsonb, text);
DROP FUNCTION IF EXISTS public.preview_rental_backfill(uuid, date, date);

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

REVOKE ALL ON FUNCTION public.confirm_rental_payment(uuid, uuid, numeric, text, text, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_rental_payment(uuid, uuid, numeric, text, text, uuid, text, text) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
