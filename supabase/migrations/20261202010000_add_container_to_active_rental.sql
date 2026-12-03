-- Agregar un contenedor de inventario a una renta activa.
-- ADITIVA y repetible. No modifica ni enlaza registros existentes (sin backfill).
-- Requiere: 20260811000000 (rentas), 20260814150000 (asignaciones) y 20261202000000 (cierre con inventario).
-- Reversión: supabase/rollbacks/20261202010000_drop_add_container_to_active_rental.sql
-- Activación y limitaciones: docs/contenedor-en-renta-activa.md

BEGIN;

/* ───────────────────────── Verificación previa ───────────────────────── */
DO $$
DECLARE
  v_missing text;
BEGIN
  IF to_regprocedure('public.close_lead_with_inventory(uuid,text,uuid[],jsonb,jsonb,text,boolean)') IS NULL
     OR to_regprocedure('catalyst_private.product_has_active_sale(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Falta el cierre con inventario. Aplica primero 20261202000000_close_lead_with_inventory.sql';
  END IF;
  SELECT string_agg(r.t || '.' || r.c, ', ' ORDER BY r.t, r.c) INTO v_missing
  FROM (
    SELECT t, unnest(cols) AS c FROM (VALUES
      ('leads', ARRAY['id','category']),
      ('inventory_products', ARRAY['id','internal_id','physical_number','product_type','condition','location',
                      'operational_status','available_for_rent','updated_at']),
      ('inventory_activities', ARRAY['product_id','activity_type','description','created_by']),
      ('rentals', ARRAY['id','lead_id','status','subtotal_monthly','tax_monthly','monthly_amount_total',
                      'return_freight_total','updated_by','updated_at']),
      ('rental_items', ARRAY['id','rental_id','equipment_description','quantity','subtotal_monthly','tax_monthly',
                      'monthly_total','return_freight_cost']),
      ('rental_inventory_assignments', ARRAY['id','rental_id','inventory_product_id','released_at','created_by']),
      ('rental_activities', ARRAY['rental_id','activity_type','description','previous_data','created_by'])
    ) AS v(t, cols)
  ) r
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns i
    WHERE i.table_schema = 'public' AND i.table_name = r.t AND i.column_name = r.c
  );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'Esquema incompatible. Faltan columnas: %', v_missing;
  END IF;
END $$;

/* ───────────────────────── Vínculo renglón ↔ asignación ───────────────────────── */

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.rental_items'::regclass AND conname = 'rental_items_id_rental_key') THEN
    ALTER TABLE public.rental_items ADD CONSTRAINT rental_items_id_rental_key UNIQUE (id, rental_id);
  END IF;
END $$;

ALTER TABLE public.rental_inventory_assignments ADD COLUMN IF NOT EXISTS rental_item_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.rental_inventory_assignments'::regclass
                   AND conname = 'rental_inventory_assignments_item_fkey') THEN
    -- Llave compuesta: el renglón debe pertenecer a la misma renta que la asignación.
    ALTER TABLE public.rental_inventory_assignments
      ADD CONSTRAINT rental_inventory_assignments_item_fkey
      FOREIGN KEY (rental_item_id, rental_id) REFERENCES public.rental_items (id, rental_id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS rental_inventory_one_assignment_per_item
  ON public.rental_inventory_assignments (rental_item_id) WHERE rental_item_id IS NOT NULL;

/* ───────────────────────── Candados de los renglones inventariados ─────────────────────────
   Aplican a cualquier ruta: editor genérico, update_rental_contract_with_items o escritura directa. */

CREATE OR REPLACE FUNCTION public.rental_items_protect_inventory_link()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.rental_inventory_assignments a WHERE a.rental_item_id = OLD.id) THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'El renglón "%" tiene un contenedor de Inventario asignado y no se puede eliminar', OLD.equipment_description;
    END IF;
    -- btrim: el editor de contrato recorta espacios al guardar y eso no es un cambio.
    IF btrim(NEW.equipment_description) IS DISTINCT FROM btrim(OLD.equipment_description)
       OR NEW.quantity IS DISTINCT FROM OLD.quantity
       OR NEW.rental_id IS DISTINCT FROM OLD.rental_id
       OR NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'El renglón "%" está ligado a Inventario: no se puede cambiar su descripción, cantidad ni renta', OLD.equipment_description;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS rental_items_protect_inventory_link ON public.rental_items;
CREATE TRIGGER rental_items_protect_inventory_link BEFORE UPDATE OR DELETE ON public.rental_items
  FOR EACH ROW EXECUTE FUNCTION public.rental_items_protect_inventory_link();

CREATE OR REPLACE FUNCTION public.rental_assignment_protect_item_link()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_quantity integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF OLD.rental_item_id IS NOT NULL THEN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'La asignación de un contenedor a un renglón de renta no se puede eliminar';
      END IF;
      IF NEW.rental_item_id IS DISTINCT FROM OLD.rental_item_id
         OR NEW.rental_id IS DISTINCT FROM OLD.rental_id
         OR NEW.inventory_product_id IS DISTINCT FROM OLD.inventory_product_id THEN
        RAISE EXCEPTION 'El vínculo entre el contenedor y su renglón de renta no se puede cambiar';
      END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF NEW.rental_item_id IS NOT DISTINCT FROM OLD.rental_item_id THEN RETURN NEW; END IF;
  END IF;

  IF NEW.rental_item_id IS NOT NULL THEN
    -- FOR SHARE: nadie cambia la cantidad del renglón mientras se enlaza.
    SELECT i.quantity INTO v_quantity FROM public.rental_items i
    WHERE i.id = NEW.rental_item_id AND i.rental_id = NEW.rental_id FOR SHARE;
    IF FOUND AND v_quantity <> 1 THEN
      RAISE EXCEPTION 'Un renglón ligado a un contenedor físico debe tener cantidad 1';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS rental_assignment_protect_item_link ON public.rental_inventory_assignments;
CREATE TRIGGER rental_assignment_protect_item_link BEFORE INSERT OR UPDATE OR DELETE ON public.rental_inventory_assignments
  FOR EACH ROW EXECUTE FUNCTION public.rental_assignment_protect_item_link();

/* ───────────────────────── Alta atómica ─────────────────────────
   SECURITY INVOKER: aplican los permisos y políticas actuales. */

CREATE OR REPLACE FUNCTION public.add_inventory_container_to_active_rental(
  p_rental_id            uuid,
  p_inventory_product_id uuid,
  p_expected_updated_at  timestamptz,
  p_subtotal_monthly     numeric
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_actor       uuid := auth.uid();
  v_rental      public.rentals%ROWTYPE;
  v_after       public.rentals%ROWTYPE;
  v_product     public.inventory_products%ROWTYPE;
  v_item        public.rental_items%ROWTYPE;
  v_assignment  public.rental_inventory_assignments%ROWTYPE;
  v_category    text;
  v_types       text[];
  v_amount      numeric;
  v_tax         numeric;
  v_description text;
  v_subtotal    numeric;
  v_total_tax   numeric;
  v_total       numeric;
  v_freight     numeric;
  v_rows        integer;
  -- %TYPE: si en la base real estas columnas son ENUM, la asignación convierte el texto.
  v_status      public.inventory_products.operational_status%TYPE;
  v_activity    public.inventory_activities.activity_type%TYPE;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  -- NaN e Infinity son valores numéricos válidos en PostgreSQL: se rechazan por texto.
  IF p_subtotal_monthly IS NULL OR p_subtotal_monthly::text IN ('NaN', 'Infinity', '-Infinity')
     OR round(p_subtotal_monthly, 2) <= 0 THEN
    RAISE EXCEPTION 'Importe mensual inválido: captura un subtotal mayor a $0';
  END IF;
  v_amount := round(p_subtotal_monthly, 2);
  v_tax := round(v_amount * 0.16, 2);

  -- 1. Renta: bloqueo y versión.
  SELECT * INTO v_rental FROM public.rentals WHERE id = p_rental_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La renta no está disponible: no existe o no tienes permiso para modificarla'; END IF;
  IF v_rental.status::text <> 'active' THEN RAISE EXCEPTION 'La renta no está disponible: ya no está activa'; END IF;
  IF p_expected_updated_at IS NULL OR v_rental.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'La renta cambió después de abrir el formulario. Actualiza y vuelve a intentar';
  END IF;

  -- 2. Producto: bloqueo y elegibilidad.
  SELECT * INTO v_product FROM public.inventory_products WHERE id = p_inventory_product_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'El producto no existe o no tienes permiso para modificarlo'; END IF;

  IF v_rental.lead_id IS NOT NULL THEN
    SELECT l.category::text INTO v_category FROM public.leads l WHERE l.id = v_rental.lead_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'No se puede consultar la oportunidad ligada a esta renta para validar la compatibilidad';
    END IF;
    -- Misma compatibilidad que close_lead_with_inventory. Las categorías que no asignan inventario no restringen.
    v_types := CASE
      WHEN v_category = 'Renta Oficina 20 ft' THEN ARRAY['Oficina']
      WHEN v_category IN ('Renta Contenedor', 'Compra Contenedor') THEN ARRAY['20 DC', '40 DC', '40 HC']
    END;
    IF v_types IS NOT NULL AND NOT (v_product.product_type::text = ANY (v_types)) THEN
      RAISE EXCEPTION 'El producto % (%) no es compatible con la categoría de la oportunidad', v_product.internal_id, v_product.product_type;
    END IF;
  END IF;

  IF v_product.operational_status::text <> 'Disponible' THEN
    RAISE EXCEPTION 'El producto % ya no está disponible (estado: %)', v_product.internal_id, v_product.operational_status;
  END IF;
  IF v_product.available_for_rent IS NOT TRUE THEN
    RAISE EXCEPTION 'El producto % no está habilitado para renta', v_product.internal_id;
  END IF;
  IF EXISTS (SELECT 1 FROM public.rental_inventory_assignments a
             WHERE a.inventory_product_id = v_product.id AND a.released_at IS NULL) THEN
    RAISE EXCEPTION 'El producto % ya tiene una asignación de renta activa', v_product.internal_id;
  END IF;
  IF catalyst_private.product_has_active_sale(v_product.id) THEN
    RAISE EXCEPTION 'El producto % tiene una venta vigente', v_product.internal_id;
  END IF;

  -- 3. Renglón (una unidad) y asignación vinculada.
  v_description := btrim(concat_ws(' · ', v_product.product_type::text || ' ' || lower(v_product.condition::text),
    v_product.internal_id::text, 'No. físico ' || nullif(btrim(v_product.physical_number::text), '')));

  INSERT INTO public.rental_items
    (rental_id, equipment_description, quantity, subtotal_monthly, tax_monthly, monthly_total, return_freight_cost)
  VALUES (v_rental.id, v_description, 1, v_amount, v_tax, v_amount + v_tax, 0)
  RETURNING * INTO v_item;

  INSERT INTO public.rental_inventory_assignments (rental_id, inventory_product_id, rental_item_id, created_by)
  VALUES (v_rental.id, v_product.id, v_item.id, v_actor)
  RETURNING * INTO v_assignment;

  -- 4. Solo este producto. Las alternativas comerciales no se tocan.
  v_status := 'Rentada';
  UPDATE public.inventory_products
  SET operational_status = v_status, location = 'Instalaciones del cliente', updated_at = now()
  WHERE id = v_product.id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  SELECT * INTO v_product FROM public.inventory_products WHERE id = p_inventory_product_id;
  IF v_rows <> 1 OR v_product.operational_status::text <> 'Rentada'
     OR v_product.location::text <> 'Instalaciones del cliente' THEN
    RAISE EXCEPTION 'No fue posible actualizar el inventario. Revisa tus permisos';
  END IF;

  -- 5. Agregados de la renta, con el mismo cálculo que update_rental_contract_with_items.
  SELECT coalesce(sum(i.subtotal_monthly * i.quantity), 0), coalesce(sum(i.tax_monthly), 0),
         coalesce(sum(i.monthly_total), 0), coalesce(sum(i.return_freight_cost), 0)
  INTO v_subtotal, v_total_tax, v_total, v_freight
  FROM public.rental_items i WHERE i.rental_id = v_rental.id;

  UPDATE public.rentals
  SET subtotal_monthly = v_subtotal, tax_monthly = v_total_tax, monthly_amount_total = v_total,
      return_freight_total = v_freight, updated_by = v_actor, updated_at = clock_timestamp()
  WHERE id = v_rental.id
  RETURNING * INTO v_after;
  IF NOT FOUND THEN RAISE EXCEPTION 'No fue posible actualizar la renta. Revisa tus permisos'; END IF;

  -- 6. Historial. rental_payments no se toca.
  INSERT INTO public.rental_activities (rental_id, activity_type, description, previous_data, created_by)
  VALUES (v_rental.id, 'inventory_assigned',
    'Contenedor agregado desde Inventario: ' || v_product.internal_id || '.',
    jsonb_build_object('rental_item_id', v_item.id,
      'before', jsonb_build_object('subtotal_monthly', v_rental.subtotal_monthly, 'tax_monthly', v_rental.tax_monthly,
                                   'monthly_amount_total', v_rental.monthly_amount_total),
      'after', jsonb_build_object('subtotal_monthly', v_after.subtotal_monthly, 'tax_monthly', v_after.tax_monthly,
                                  'monthly_amount_total', v_after.monthly_amount_total)),
    v_actor);

  v_activity := 'rental_assigned';
  INSERT INTO public.inventory_activities (product_id, activity_type, description, created_by)
  VALUES (v_product.id, v_activity,
    'Producto ' || v_product.internal_id || ' agregado a una renta activa desde Rentas.', v_actor);

  RETURN jsonb_build_object('rental', to_jsonb(v_after), 'item', to_jsonb(v_item),
    'assignment', to_jsonb(v_assignment), 'product', to_jsonb(v_product));
END $$;

REVOKE ALL ON FUNCTION public.add_inventory_container_to_active_rental(uuid, uuid, timestamptz, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_inventory_container_to_active_rental(uuid, uuid, timestamptz, numeric) TO authenticated;

/* ───────────────────────── Cierre con inventario ─────────────────────────
   Misma función de 20261202000000; el único cambio es guardar rental_item_id en las asignaciones
   cuyo renglón crea el propio cierre. */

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
    WHERE k.key NOT IN ('payment_confirmed', 'contract_signed_at', 'monto_anticipo_real', 'last_activity')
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

COMMIT;

NOTIFY pgrst, 'reload schema';
