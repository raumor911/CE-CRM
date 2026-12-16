-- Rentas: un contenedor que regresa vuelve a poder asignarse en nuevas ventas o rentas.
--
-- Causa: la asignación contenedor-renta (rental_inventory_assignments.released_at IS NULL) es lo que Inventario y el cierre de
-- oportunidades usan para decir «este contenedor está ocupado». Al finalizar o cancelar una renta nada la liberaba, y pasar el
-- contenedor a Disponible solo la liberaba desde el botón «Liberar a Disponible», no desde el formulario de edición. El contenedor
-- quedaba en estado Disponible pero con una asignación vigente: no aparecía al agregar un contenedor a una renta ni al cerrar
-- una oportunidad, y las funciones del servidor lo rechazaban («ya tiene una asignación de renta activa»).
--
-- Corrección en la base de datos, para que valga por cualquier ruta:
--   1. Al finalizar o cancelar una renta: sus contenedores pasan de Rentada a En retorno y las asignaciones se liberan.
--   2. Al pasar un contenedor a Disponible: se liberan las asignaciones que queden de rentas que ya no están activas.
--   3. Regularización: libera las asignaciones vigentes de rentas ya finalizadas o canceladas.
-- No se tocan las rentas activas, los estados distintos de Rentada ni los pagos.

CREATE OR REPLACE FUNCTION public.rentals_release_assignments_on_end()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_status   public.inventory_products.operational_status%TYPE := 'En retorno';
  v_activity public.inventory_activities.activity_type%TYPE := 'rental_sync';
BEGIN
  -- Primero el inventario (necesita las asignaciones vigentes) y después la liberación.
  WITH moved AS (
    UPDATE public.inventory_products p
    SET operational_status = v_status, updated_at = now()
    WHERE p.operational_status::text = 'Rentada'
      AND p.id IN (SELECT a.inventory_product_id FROM public.rental_inventory_assignments a
                   WHERE a.rental_id = NEW.id AND a.released_at IS NULL)
    RETURNING p.id
  )
  INSERT INTO public.inventory_activities (product_id, activity_type, description, created_by)
  SELECT m.id, v_activity, 'Sincronización automática por estado de renta: En retorno', auth.uid() FROM moved m;

  UPDATE public.rental_inventory_assignments a
  SET released_at = now()
  WHERE a.rental_id = NEW.id AND a.released_at IS NULL;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS rentals_release_assignments_on_end ON public.rentals;
CREATE TRIGGER rentals_release_assignments_on_end
  AFTER UPDATE OF status ON public.rentals
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('completed', 'cancelled'))
  EXECUTE FUNCTION public.rentals_release_assignments_on_end();

CREATE OR REPLACE FUNCTION public.inventory_release_ended_assignments()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  UPDATE public.rental_inventory_assignments a
  SET released_at = now()
  FROM public.rentals r
  WHERE a.inventory_product_id = NEW.id AND a.released_at IS NULL
    AND r.id = a.rental_id AND r.status <> 'active';
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS inventory_release_ended_assignments ON public.inventory_products;
CREATE TRIGGER inventory_release_ended_assignments
  AFTER UPDATE OF operational_status ON public.inventory_products
  FOR EACH ROW
  WHEN (NEW.operational_status::text = 'Disponible' AND OLD.operational_status IS DISTINCT FROM NEW.operational_status)
  EXECUTE FUNCTION public.inventory_release_ended_assignments();

-- Regularización de lo ya ocurrido: contenedores de rentas finalizadas o canceladas que siguen «ocupados».
UPDATE public.rental_inventory_assignments a
SET released_at = now()
FROM public.rentals r
WHERE r.id = a.rental_id AND r.status IN ('completed', 'cancelled') AND a.released_at IS NULL;
