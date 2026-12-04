-- Retira el corte de periodos históricos. No modifica filas.
BEGIN;
DROP TRIGGER IF EXISTS rental_payments_history_guard ON public.rental_payments;
DROP FUNCTION IF EXISTS public.rental_payments_history_guard();
DROP FUNCTION IF EXISTS public.rental_tracking_start();
COMMIT;
NOTIFY pgrst, 'reload schema';
