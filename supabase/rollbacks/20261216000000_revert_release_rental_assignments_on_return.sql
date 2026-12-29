-- Quita los triggers de la liberación automática. La regularización de asignaciones ya liberadas no se deshace:
-- esas asignaciones pertenecían a rentas finalizadas o canceladas.
DROP TRIGGER IF EXISTS rentals_release_assignments_on_end ON public.rentals;
DROP TRIGGER IF EXISTS inventory_release_ended_assignments ON public.inventory_products;
DROP FUNCTION IF EXISTS public.rentals_release_assignments_on_end();
DROP FUNCTION IF EXISTS public.inventory_release_ended_assignments();
