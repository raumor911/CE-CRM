-- Inicio del seguimiento de pagos de renta: diciembre de 2026.
-- Los periodos anteriores ya se cobraron fuera del CRM. Sus filas se conservan sin cambios.
-- Repetible. No crea tablas, no modifica ni borra filas y no cambia políticas.
-- Reversión: supabase/rollbacks/20261204010000_revert_rental_tracking_start.sql

BEGIN;

CREATE OR REPLACE FUNCTION public.rental_tracking_start()
RETURNS date LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT DATE '2026-12-01'
$$;

-- Con sesión no se crean ni confirman periodos históricos: sumarían efectivo que no es de ahora.
CREATE OR REPLACE FUNCTION public.rental_payments_history_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL OR NEW.payment_period >= public.rental_tracking_start() THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'El seguimiento inicia en diciembre de 2026: no se generan periodos anteriores';
  END IF;
  IF NEW.status = 'confirmed' AND OLD.status IS DISTINCT FROM 'confirmed' THEN
    RAISE EXCEPTION 'El periodo es anterior a diciembre de 2026: ya fue cobrado y no se puede confirmar';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS rental_payments_history_guard ON public.rental_payments;
CREATE TRIGGER rental_payments_history_guard BEFORE INSERT OR UPDATE ON public.rental_payments
  FOR EACH ROW EXECUTE FUNCTION public.rental_payments_history_guard();

COMMIT;

NOTIFY pgrst, 'reload schema';
