-- PMO: asignar a un cliente los contenedores que se modifican para su proyecto.
-- ADITIVA y repetible. No modifica registros existentes: los contenedores que hoy están «En modificación» se asignan a mano.
-- Requiere 20261202000000 (cierre con inventario) y 20261229000000 (adelanto desde PMO).
-- Reversión: supabase/rollbacks/20261229010000_drop_modification_inventory_assignments.sql
--
-- Reglas:
--   * Se asigna después de confirmar el anticipo. No aplica a rentas ni a oficinas.
--   * Un contenedor se modifica para un solo proyecto a la vez.
--   * Al llegar el proyecto a Entrega de PMO, sus contenedores pasan a Vendido; si se regresa de etapa, a En modificación.
--   * Registro propio: no crea ventas, rentas ni ingresos.
--   * Mientras está asignado no se renta, no se vende a otro cliente y no vuelve a Disponible.
--   * Si la oportunidad es Compra Contenedor, su cierre acepta el contenedor que ya tiene asignado.

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.close_lead_with_inventory(uuid,text,uuid[],jsonb,jsonb,text,boolean)') IS NULL
     OR to_regprocedure('catalyst_private.product_has_active_sale(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Aplica primero 20261202000000_close_lead_with_inventory.sql';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'paid_at') THEN
    RAISE EXCEPTION 'Aplica primero 20261204000000_rental_cash_date_and_backfill.sql';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid AND t.typtype = 'e'
             WHERE a.attrelid = 'public.inventory_products'::regclass AND a.attname = 'operational_status'
               AND NOT EXISTS (SELECT 1 FROM pg_enum e WHERE e.enumtypid = t.oid AND e.enumlabel = 'En modificación')) THEN
    RAISE EXCEPTION 'Esquema incompatible. Inventario no admite el estado En modificación';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.modification_inventory_assignments (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id              uuid NOT NULL REFERENCES public.leads(id) ON DELETE RESTRICT,
  inventory_product_id uuid NOT NULL REFERENCES public.inventory_products(id) ON DELETE RESTRICT,
  previous_status      text NOT NULL,  -- estado al que vuelve si se quita del proyecto
  assigned_at          timestamptz NOT NULL DEFAULT now(),
  created_by           uuid NOT NULL,
  released_at          timestamptz,
  released_by          uuid,
  release_reason       text,
  CONSTRAINT modification_release_shape CHECK (
    (released_at IS NULL AND released_by IS NULL AND release_reason IS NULL)
    OR (released_at IS NOT NULL AND released_by IS NOT NULL AND length(btrim(release_reason)) > 0)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS modification_inventory_one_active
  ON public.modification_inventory_assignments (inventory_product_id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS modification_inventory_lead_idx ON public.modification_inventory_assignments (lead_id);

-- Lectura: quien puede ver el lead. Escritura directa: ninguna.
ALTER TABLE public.modification_inventory_assignments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.modification_inventory_assignments FROM anon, authenticated;
GRANT SELECT ON public.modification_inventory_assignments TO authenticated;
DROP POLICY IF EXISTS modification_inventory_read ON public.modification_inventory_assignments;
CREATE POLICY modification_inventory_read ON public.modification_inventory_assignments FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.leads l WHERE l.id = lead_id));

/* ───────── Auxiliares con privilegios, fuera de la API ───────── */

CREATE OR REPLACE FUNCTION catalyst_private.modification_lead(p_product_id uuid)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT m.lead_id FROM public.modification_inventory_assignments m
  WHERE m.inventory_product_id = p_product_id AND m.released_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION catalyst_private.sale_lead(p_product_id uuid)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT s.lead_id FROM public.sale_inventory_assignments s
  WHERE s.inventory_product_id = p_product_id AND s.voided_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION catalyst_private.record_modification(p_lead_id uuid, p_product_id uuid, p_previous_status text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  INSERT INTO public.modification_inventory_assignments (lead_id, inventory_product_id, previous_status, created_by)
  VALUES (p_lead_id, p_product_id, p_previous_status, auth.uid()) RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION catalyst_private.end_modification(p_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  UPDATE public.modification_inventory_assignments
  SET released_at = now(), released_by = auth.uid(), release_reason = p_reason
  WHERE id = p_id AND released_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'El contenedor ya no está asignado a este proyecto'; END IF;
END $$;

REVOKE ALL ON FUNCTION catalyst_private.modification_lead(uuid), catalyst_private.sale_lead(uuid),
  catalyst_private.record_modification(uuid, uuid, text), catalyst_private.end_modification(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalyst_private.modification_lead(uuid), catalyst_private.sale_lead(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION catalyst_private.record_modification(uuid, uuid, text),
  catalyst_private.end_modification(uuid, text) TO authenticated;

/* ───────── Asignar y quitar ─────────
   SECURITY INVOKER: aplican los permisos actuales sobre leads e inventario. */

CREATE OR REPLACE FUNCTION public.assign_container_to_modification(p_lead_id uuid, p_product_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_actor   uuid := auth.uid();
  v_lead    public.leads%ROWTYPE;
  v_product public.inventory_products%ROWTYPE;
  v_current uuid;
  v_sale    uuid;
  v_id      uuid;
  v_status  public.inventory_products.operational_status%TYPE;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  -- Mismo orden de bloqueo que el cierre: primero la oportunidad, después el producto.
  SELECT * INTO v_lead FROM public.leads WHERE id = p_lead_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'El proyecto no existe o no tienes acceso a él'; END IF;
  IF v_lead.is_archived THEN RAISE EXCEPTION 'El proyecto está archivado'; END IF;
  IF v_lead.pmo_stage IS NULL THEN RAISE EXCEPTION 'El proyecto no está en el Pipeline PMO'; END IF;
  IF v_lead.payment_confirmed IS NOT TRUE THEN
    RAISE EXCEPTION 'Confirma el anticipo del proyecto antes de asignar contenedores';
  END IF;
  IF v_lead.category::text IN ('Renta Contenedor', 'Renta Oficina 20 ft') THEN
    RAISE EXCEPTION 'Las oportunidades de renta asignan su contenedor en el contrato de renta';
  END IF;

  SELECT * INTO v_product FROM public.inventory_products WHERE id = p_product_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'El contenedor no existe o no tienes acceso a él'; END IF;

  v_current := catalyst_private.modification_lead(p_product_id);
  IF v_current = p_lead_id THEN  -- Reintento: devuelve lo ya guardado.
    SELECT m.id INTO v_id FROM public.modification_inventory_assignments m
    WHERE m.inventory_product_id = p_product_id AND m.released_at IS NULL;
    RETURN v_id;
  ELSIF v_current IS NOT NULL THEN
    RAISE EXCEPTION 'El contenedor % ya se modifica para otro proyecto', v_product.internal_id;
  END IF;

  IF v_product.product_type::text NOT IN ('20 DC', '40 DC', '40 HC') THEN
    RAISE EXCEPTION 'Solo se asignan contenedores a modificación';
  END IF;
  IF EXISTS (SELECT 1 FROM public.rental_inventory_assignments a
             WHERE a.inventory_product_id = p_product_id AND a.released_at IS NULL) THEN
    RAISE EXCEPTION 'El contenedor % tiene una renta asignada', v_product.internal_id;
  END IF;
  v_sale := catalyst_private.sale_lead(p_product_id);
  IF v_sale IS NOT NULL AND v_sale <> p_lead_id THEN
    RAISE EXCEPTION 'El contenedor % está vendido a otro cliente', v_product.internal_id;
  END IF;
  IF NOT (v_product.operational_status::text = 'En modificación'
          OR (v_product.operational_status::text = 'Disponible' AND v_product.available_for_modification IS TRUE)
          OR (v_product.operational_status::text = 'Vendido' AND v_sale IS NOT NULL)) THEN
    RAISE EXCEPTION 'El contenedor % no se puede asignar a modificación (estado: %)', v_product.internal_id, v_product.operational_status;
  END IF;

  -- Un proyecto que ya está en Entrega terminó la modificación.
  v_status := CASE WHEN v_lead.pmo_stage::text = 'Entrega' THEN 'Vendido' ELSE 'En modificación' END;
  IF v_product.operational_status <> v_status THEN
    UPDATE public.inventory_products SET operational_status = v_status, updated_at = now() WHERE id = p_product_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'No fue posible actualizar el inventario. Revisa tus permisos'; END IF;
  END IF;
  v_id := catalyst_private.record_modification(p_lead_id, p_product_id, v_product.operational_status::text);

  INSERT INTO public.inventory_activities (product_id, activity_type, description, created_by)
  VALUES (p_product_id, 'modification_assigned',
    'Asignado a ' || v_lead.lead_name || ' · ' || v_lead.project_name || ' (Pipeline PMO). Estado: ' || v_status::text || '.', v_actor);
  INSERT INTO public.lead_activities (lead_id, user_id, type, description)
  VALUES (p_lead_id, v_actor, 'Nota', 'Contenedor asignado a modificación: ' || v_product.internal_id || '.');
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.release_container_from_modification(p_assignment_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_actor   uuid := auth.uid();
  v_reason  text := nullif(btrim(coalesce(p_reason, '')), '');
  v_row     public.modification_inventory_assignments%ROWTYPE;
  v_product public.inventory_products%ROWTYPE;
  v_status  public.inventory_products.operational_status%TYPE;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  IF v_reason IS NULL THEN RAISE EXCEPTION 'Escribe el motivo para quitar el contenedor'; END IF;
  SELECT * INTO v_row FROM public.modification_inventory_assignments WHERE id = p_assignment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'La asignación no existe o no tienes acceso a ella'; END IF;
  PERFORM 1 FROM public.leads WHERE id = v_row.lead_id FOR UPDATE;
  SELECT * INTO v_product FROM public.inventory_products WHERE id = v_row.inventory_product_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'El contenedor no existe o no tienes acceso a él'; END IF;

  -- Primero se libera: el candado de estado impide volver a Disponible con una asignación vigente.
  PERFORM catalyst_private.end_modification(p_assignment_id, v_reason);
  v_status := v_product.operational_status;
  IF v_product.operational_status::text IN ('En modificación', 'Vendido') THEN
    -- Con una venta vigente sigue siendo del cliente: nunca regresa a Disponible.
    IF catalyst_private.product_has_active_sale(v_product.id) THEN v_status := 'Vendido';
    ELSE v_status := v_row.previous_status; END IF;
    UPDATE public.inventory_products SET operational_status = v_status, updated_at = now() WHERE id = v_product.id;
    IF NOT FOUND THEN RAISE EXCEPTION 'No fue posible actualizar el inventario. Revisa tus permisos'; END IF;
  END IF;

  INSERT INTO public.inventory_activities (product_id, activity_type, description, created_by)
  VALUES (v_product.id, 'modification_released',
    'Se quitó del proyecto en modificación. Estado: ' || v_status::text || '. Motivo: ' || v_reason, v_actor);
  INSERT INTO public.lead_activities (lead_id, user_id, type, description)
  VALUES (v_row.lead_id, v_actor, 'Nota', 'Contenedor quitado de modificación: ' || v_product.internal_id || '. Motivo: ' || v_reason);
END $$;

REVOKE ALL ON FUNCTION public.assign_container_to_modification(uuid, uuid),
  public.release_container_from_modification(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_container_to_modification(uuid, uuid),
  public.release_container_from_modification(uuid, text) TO authenticated;

/* ───────── Candados: valen para cualquier ruta ───────── */

CREATE OR REPLACE FUNCTION public.assignment_reject_in_modification()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_lead uuid;
BEGIN
  PERFORM 1 FROM public.inventory_products WHERE id = NEW.inventory_product_id FOR UPDATE;
  v_lead := catalyst_private.modification_lead(NEW.inventory_product_id);
  IF v_lead IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'rental_inventory_assignments' THEN
    RAISE EXCEPTION 'El contenedor se está modificando para un cliente y no puede rentarse';
  ELSIF v_lead <> NEW.lead_id THEN
    RAISE EXCEPTION 'El contenedor se está modificando para otro cliente y no puede venderse';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS rental_assignment_reject_in_modification ON public.rental_inventory_assignments;
CREATE TRIGGER rental_assignment_reject_in_modification BEFORE INSERT ON public.rental_inventory_assignments
  FOR EACH ROW EXECUTE FUNCTION public.assignment_reject_in_modification();
DROP TRIGGER IF EXISTS sale_assignment_reject_in_modification ON public.sale_inventory_assignments;
CREATE TRIGGER sale_assignment_reject_in_modification BEFORE INSERT ON public.sale_inventory_assignments
  FOR EACH ROW EXECUTE FUNCTION public.assignment_reject_in_modification();

CREATE OR REPLACE FUNCTION public.inventory_keep_in_modification()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF catalyst_private.modification_lead(NEW.id) IS NOT NULL THEN
    RAISE EXCEPTION 'El contenedor % está asignado a un proyecto de PMO. Quítalo del proyecto antes de cambiarlo a %',
      NEW.internal_id, NEW.operational_status;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS inventory_keep_in_modification ON public.inventory_products;
CREATE TRIGGER inventory_keep_in_modification BEFORE UPDATE OF operational_status ON public.inventory_products
  FOR EACH ROW WHEN (NEW.operational_status IS DISTINCT FROM OLD.operational_status
    AND NEW.operational_status::text IN ('Disponible', 'Reservada', 'Rentada'))
  EXECUTE FUNCTION public.inventory_keep_in_modification();

-- La etapa PMO define el estado: Entrega = Vendido. Regresar de Entrega por error lo devuelve a En modificación.
CREATE OR REPLACE FUNCTION public.leads_sync_modification_status()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_status public.inventory_products.operational_status%TYPE;
BEGIN
  v_status := CASE WHEN NEW.pmo_stage::text = 'Entrega' THEN 'Vendido' ELSE 'En modificación' END;
  WITH moved AS (
    UPDATE public.inventory_products p SET operational_status = v_status, updated_at = now()
    WHERE p.id IN (SELECT m.inventory_product_id FROM public.modification_inventory_assignments m
                   WHERE m.lead_id = NEW.id AND m.released_at IS NULL)
      AND p.operational_status <> v_status
    RETURNING p.id
  )
  INSERT INTO public.inventory_activities (product_id, activity_type, description, created_by)
  SELECT moved.id, 'modification_stage',
    'Estado actualizado a ' || v_status::text || ' por la etapa PMO: ' || coalesce(NEW.pmo_stage::text, 'fuera de PMO') || '.', auth.uid()
  FROM moved;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS leads_sync_modification_status ON public.leads;
CREATE TRIGGER leads_sync_modification_status AFTER UPDATE OF pmo_stage ON public.leads
  FOR EACH ROW WHEN (OLD.pmo_stage IS DISTINCT FROM NEW.pmo_stage
    AND (NEW.pmo_stage::text = 'Entrega' OR OLD.pmo_stage::text = 'Entrega'))
  EXECUTE FUNCTION public.leads_sync_modification_status();

/* ───────── Cierre de venta ─────────
   Igual que 20261229000000, salvo que acepta el contenedor ya asignado a este mismo cliente (v_mod_ids). */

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
  v_mod_ids      uuid[] := ARRAY[]::uuid[];  -- ya asignados a este mismo cliente en PMO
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
    -- En PMO manda la etapa PMO: mover la tarjeta no cambia la etapa comercial.
    IF v_lead.stage::text <> 'Propuesta'
       AND coalesce(v_lead.pmo_stage::text, '') NOT IN ('Propuesta', 'Manufactura', 'Entrega') THEN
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
        IF p_operation = 'sale' AND v_product.operational_status::text IN ('En modificación', 'Vendido')
           AND catalyst_private.modification_lead(v_pid) = p_lead_id THEN
          v_mod_ids := v_mod_ids || v_pid;
        ELSIF v_product.operational_status::text <> 'Disponible' THEN
          RAISE EXCEPTION 'El producto % ya no está disponible (estado: %)', v_product.internal_id, v_product.operational_status;
        END IF;
        IF (p_operation = 'sale' AND v_product.available_for_sale IS NOT TRUE AND NOT (v_pid = ANY (v_mod_ids)))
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
      -- El que ya está asignado en PMO conserva su estado y ubicación: los define el avance del proyecto.
      UPDATE public.inventory_products SET
        operational_status = v_status,
        location = 'Instalaciones del cliente',
        updated_at = now()
      WHERE id = ANY (v_ids) AND NOT (id = ANY (v_mod_ids));
      IF (SELECT count(*) FROM public.inventory_products WHERE id = ANY (v_ids) AND NOT (id = ANY (v_mod_ids))
            AND operational_status = v_status
         ) <> cardinality(v_ids) - cardinality(v_mod_ids) THEN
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

COMMIT;

NOTIFY pgrst, 'reload schema';
