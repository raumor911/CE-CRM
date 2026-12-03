-- Reversión de 20261203000000_homologate_rental_payments.sql.
-- No borra ni reescribe filas. Si ya existen pagos 'cancelled', se detiene: decidir su destino es humano.
-- Después de aplicarla, volver a ejecutar 20260814130000_confirm_rental_payment_rpc.sql restaura la función
-- anterior, que es SECURITY DEFINER sin comprobación de sesión: hacerlo reabre ese hueco.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.rental_payments WHERE status = 'cancelled') THEN
    RAISE EXCEPTION 'Hay pagos cancelados. No se revierte la restricción sin una decisión sobre esas filas.';
  END IF;
END $$;

DROP TRIGGER IF EXISTS rentals_apply_payment_rules ON public.rentals;
DROP TRIGGER IF EXISTS rental_payments_guard ON public.rental_payments;
DROP FUNCTION IF EXISTS public.rentals_apply_payment_rules();
DROP FUNCTION IF EXISTS public.rental_payments_guard();
DROP FUNCTION IF EXISTS public.sync_current_rental_payments(uuid);

ALTER TABLE public.rental_payments DROP CONSTRAINT IF EXISTS rental_payments_status_check;
ALTER TABLE public.rental_payments ADD CONSTRAINT rental_payments_status_check
  CHECK (status IN ('pending_confirmation', 'confirmed'));

COMMIT;
