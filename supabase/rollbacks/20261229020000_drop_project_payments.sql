-- Reversión de 20261229020000_project_payments.sql
-- 1) Volver primero a la versión anterior de la app. 2) Ejecutar este script.
-- Los adelantos confirmados siguen confirmados. La tabla solo se elimina si está vacía: con datos es el único registro de los montos.

BEGIN;

DROP TRIGGER IF EXISTS leads_require_advance_for_manufacturing ON public.leads;
DROP FUNCTION IF EXISTS public.leads_require_advance_for_manufacturing();
DROP FUNCTION IF EXISTS public.register_project_payment(uuid, integer, numeric, date);
DROP FUNCTION IF EXISTS public.void_project_payment(uuid, text);
DROP FUNCTION IF EXISTS catalyst_private.record_project_payment(uuid, smallint, numeric, date, boolean);
DROP FUNCTION IF EXISTS catalyst_private.end_project_payment(uuid, text);

DO $$
DECLARE v_empty boolean;
BEGIN
  IF to_regclass('public.project_payments') IS NULL THEN RETURN; END IF;
  EXECUTE 'SELECT NOT EXISTS (SELECT 1 FROM public.project_payments)' INTO v_empty;
  IF v_empty THEN DROP TABLE public.project_payments;
  ELSE RAISE NOTICE 'project_payments conserva cobros y no se elimina'; END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
