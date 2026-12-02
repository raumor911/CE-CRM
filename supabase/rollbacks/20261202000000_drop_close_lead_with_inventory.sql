-- Reversión de 20261202000000_close_lead_with_inventory.sql
-- 1) Volver primero a la versión anterior de la app. 2) Ejecutar este script.
-- Quita la RPC y los candados. Las tablas de trazabilidad solo se eliminan si están vacías:
-- con cierres reales se conservan (son el único registro de qué equipo se vendió a quién).
-- No revierte estados de inventario, rentas ni etapas ya guardadas.

BEGIN;

DROP TRIGGER IF EXISTS leads_require_inventory_closure ON public.leads;
DROP TRIGGER IF EXISTS rental_assignment_reject_sold ON public.rental_inventory_assignments;
DROP FUNCTION IF EXISTS public.leads_require_inventory_closure();
DROP FUNCTION IF EXISTS public.rental_assignment_reject_sold();
DROP FUNCTION IF EXISTS public.close_lead_with_inventory(uuid, text, uuid[], jsonb, jsonb, text, boolean);
DROP FUNCTION IF EXISTS catalyst_private.record_lead_closure(uuid, text, uuid[], uuid, uuid, text);
DROP FUNCTION IF EXISTS catalyst_private.lead_closure_is_current(uuid, text);

DO $$
BEGIN
  IF to_regclass('public.lead_closures') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.lead_closures)
     AND NOT EXISTS (SELECT 1 FROM public.sale_inventory_assignments) THEN
    DROP TABLE public.sale_inventory_assignments;
    DROP TABLE public.lead_closures;
    DROP FUNCTION IF EXISTS catalyst_private.product_has_active_sale(uuid);
    DROP SCHEMA IF EXISTS catalyst_private;
  ELSE
    RAISE NOTICE 'Hay cierres registrados: se conservan lead_closures y sale_inventory_assignments.';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
