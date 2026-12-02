-- Asignación de contenedores al cerrar una oportunidad (venta o renta).
-- ADITIVA y repetible. No modifica ni migra registros existentes.
-- Requiere: 20260811000000 (rentas), 20260814150000 (asignaciones) y 20261112000000 (timeline).
-- Reversión: supabase/rollbacks/20261202000000_drop_close_lead_with_inventory.sql
-- Activación y limitaciones: docs/cierre-con-inventario.md

BEGIN;

/* ───────────────────────── Verificación previa ─────────────────────────
   leads, inventory_products, inventory_activities y lead_activities no tienen CREATE TABLE en el repo.
   Si falta algo de lo que usa esta migración, se aborta completa sin dejar cambios. */
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(r.t || '.' || r.c, ', ' ORDER BY r.t, r.c) INTO v_missing
  FROM (
    SELECT t, unnest(cols) AS c FROM (VALUES
      ('leads', ARRAY['id','stage','pmo_stage','category','budget','payment_confirmed','contract_signed_at',
                      'monto_anticipo_real','last_activity','lead_name','project_name','phone','email','is_archived']),
      ('inventory_products', ARRAY['id','internal_id','physical_number','product_type','condition','location',
                      'operational_status','available_for_sale','available_for_rent','available_for_modification','updated_at']),
      ('inventory_activities', ARRAY['product_id','activity_type','description','created_by']),
      ('lead_activities', ARRAY['lead_id','user_id','type','description']),
      ('rentals', ARRAY['id','lead_id','status']),
      ('rental_inventory_assignments', ARRAY['rental_id','inventory_product_id','released_at','created_by'])
    ) AS v(t, cols)
  ) r
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns i
    WHERE i.table_schema = 'public' AND i.table_name = r.t AND i.column_name = r.c
  );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'Esquema incompatible. Faltan columnas: %', v_missing;
  END IF;
  -- Si estado o ubicación son enum, deben admitir los valores que escribe el cierre.
  SELECT string_agg(v.col || ' = ' || v.val, ', ') INTO v_missing
  FROM (VALUES ('operational_status', 'Disponible'), ('operational_status', 'Vendido'),
               ('operational_status', 'Rentada'), ('location', 'Instalaciones del cliente')) AS v(col, val)
  JOIN pg_attribute a ON a.attrelid = 'public.inventory_products'::regclass AND a.attname = v.col
  JOIN pg_type t ON t.oid = a.atttypid AND t.typtype = 'e'
  WHERE NOT EXISTS (SELECT 1 FROM pg_enum e WHERE e.enumtypid = t.oid AND e.enumlabel = v.val);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'Esquema incompatible. Inventario no admite: %', v_missing;
  END IF;
  IF to_regprocedure('public.move_lead_with_timeline(uuid,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'Falta public.move_lead_with_timeline. Aplica primero 20261112000000_lead_stage_timeline.sql';
  END IF;
END $$;

/* ───────────────────────── Tablas ───────────────────────── */

-- Una fila por oportunidad cerrada con este flujo. Su llave primaria hace idempotente el cierre.
CREATE TABLE IF NOT EXISTS public.lead_closures (
  lead_id             uuid PRIMARY KEY REFERENCES public.leads(id) ON DELETE RESTRICT,
  operation           text NOT NULL CHECK (operation IN ('sale', 'rental')),
  product_ids         uuid[] NOT NULL DEFAULT '{}',
  rental_id           uuid REFERENCES public.rentals(id) ON DELETE RESTRICT,
  quote_id            uuid,  -- sin FK: el módulo de cotizaciones se activa por separado
  no_inventory_reason text,
  closed_by           uuid NOT NULL,
  closed_at           timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lead_closures_shape CHECK (
    (cardinality(product_ids) > 0 AND no_inventory_reason IS NULL
      AND ((operation = 'rental') = (rental_id IS NOT NULL)))
    OR (cardinality(product_ids) = 0 AND operation = 'sale' AND rental_id IS NULL
      AND length(btrim(no_inventory_reason)) > 0)
  )
);

-- Trazabilidad de ventas. No se borra: una reversa controlada llenaría voided_at.
CREATE TABLE IF NOT EXISTS public.sale_inventory_assignments (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id              uuid NOT NULL REFERENCES public.leads(id) ON DELETE RESTRICT,
  inventory_product_id uuid NOT NULL REFERENCES public.inventory_products(id) ON DELETE RESTRICT,
  assigned_at          timestamptz NOT NULL DEFAULT now(),
  created_by           uuid REFERENCES auth.users(id),
  notes                text,
  voided_at            timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS sale_inventory_one_active_sale
  ON public.sale_inventory_assignments (inventory_product_id) WHERE voided_at IS NULL;
CREATE INDEX IF NOT EXISTS sale_inventory_assignments_lead_idx
  ON public.sale_inventory_assignments (lead_id);
CREATE INDEX IF NOT EXISTS rentals_lead_id_idx ON public.rentals (lead_id) WHERE lead_id IS NOT NULL;

/* ───────────────────────── Seguridad ─────────────────────────
   Lectura: quien puede ver el lead. Escritura directa: ninguna; solo a través de la RPC. */

ALTER TABLE public.lead_closures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sale_inventory_assignments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.lead_closures FROM anon, authenticated;
REVOKE ALL ON public.sale_inventory_assignments FROM anon, authenticated;
GRANT SELECT ON public.lead_closures TO authenticated;
GRANT SELECT ON public.sale_inventory_assignments TO authenticated;

DROP POLICY IF EXISTS lead_closures_read ON public.lead_closures;
CREATE POLICY lead_closures_read ON public.lead_closures FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.leads l WHERE l.id = lead_id));
DROP POLICY IF EXISTS sale_inventory_assignments_read ON public.sale_inventory_assignments;
CREATE POLICY sale_inventory_assignments_read ON public.sale_inventory_assignments FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.leads l WHERE l.id = lead_id));

-- Esquema que la API de Supabase no expone: sus funciones no se pueden llamar desde el navegador.
CREATE SCHEMA IF NOT EXISTS catalyst_private;
REVOKE ALL ON SCHEMA catalyst_private FROM PUBLIC;
GRANT USAGE ON SCHEMA catalyst_private TO authenticated, service_role;

CREATE OR REPLACE FUNCTION catalyst_private.product_has_active_sale(p_product_id uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.sale_inventory_assignments s
                 WHERE s.inventory_product_id = p_product_id AND s.voided_at IS NULL);
$$;

-- ¿El cierre registrado sigue respaldando a la oportunidad?
-- (excepción con motivo, venta vigente, o renta activa con al menos un equipo asignado)
CREATE OR REPLACE FUNCTION catalyst_private.lead_closure_is_current(p_lead_id uuid, p_operation text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.lead_closures c
    WHERE c.lead_id = p_lead_id AND c.operation = p_operation AND (
      c.no_inventory_reason IS NOT NULL
      OR (c.operation = 'sale' AND EXISTS (
            SELECT 1 FROM public.sale_inventory_assignments s
            WHERE s.lead_id = c.lead_id AND s.voided_at IS NULL))
      OR (c.operation = 'rental' AND EXISTS (
            SELECT 1 FROM public.rentals r
            JOIN public.rental_inventory_assignments a ON a.rental_id = r.id AND a.released_at IS NULL
            WHERE r.id = c.rental_id AND r.status = 'active' AND a.inventory_product_id = ANY (c.product_ids)))
    )
  );
$$;

-- Único punto de escritura de lead_closures y sale_inventory_assignments.
CREATE OR REPLACE FUNCTION catalyst_private.record_lead_closure(
  p_lead_id uuid, p_operation text, p_product_ids uuid[], p_rental_id uuid, p_quote_id uuid, p_reason text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;

  INSERT INTO public.lead_closures AS c
    (lead_id, operation, product_ids, rental_id, quote_id, no_inventory_reason, closed_by)
  VALUES (p_lead_id, p_operation, p_product_ids, p_rental_id, p_quote_id, p_reason, auth.uid())
  ON CONFLICT (lead_id) DO UPDATE SET
    operation = excluded.operation, product_ids = excluded.product_ids, rental_id = excluded.rental_id,
    quote_id = excluded.quote_id, no_inventory_reason = excluded.no_inventory_reason,
    closed_by = excluded.closed_by, updated_at = now();

  IF p_operation = 'sale' THEN
    INSERT INTO public.sale_inventory_assignments (lead_id, inventory_product_id, created_by)
    SELECT p_lead_id, pid, auth.uid() FROM unnest(p_product_ids) AS pid;
  END IF;
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA catalyst_private FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalyst_private.product_has_active_sale(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION catalyst_private.lead_closure_is_current(uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION catalyst_private.record_lead_closure(uuid, text, uuid[], uuid, uuid, text) TO authenticated;

/* ───────────────────────── Cierre atómico ─────────────────────────
   SECURITY INVOKER: aplican los permisos y políticas actuales sobre leads, rentas e inventario. */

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
          VALUES (v_rental_id, v_descriptions->>(v_pid::text), 1, v_amount, v_tax, v_amount + v_tax);
          v_subtotal := v_subtotal + v_amount;
          v_total_tax := v_total_tax + v_tax;
        END LOOP;

        UPDATE public.rentals SET subtotal_monthly = v_subtotal, tax_monthly = v_total_tax,
          monthly_amount_total = v_subtotal + v_total_tax
        WHERE id = v_rental_id;

        INSERT INTO public.rental_activities (rental_id, activity_type, description, created_by)
        VALUES (v_rental_id, 'created', 'Renta creada al cerrar la oportunidad.', v_actor);
      END IF;

      INSERT INTO public.rental_inventory_assignments (rental_id, inventory_product_id, created_by)
      SELECT v_rental_id, pid, v_actor FROM unnest(v_ids) AS pid;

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

REVOKE ALL ON FUNCTION public.close_lead_with_inventory(uuid, text, uuid[], jsonb, jsonb, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_lead_with_inventory(uuid, text, uuid[], jsonb, jsonb, text, boolean) TO authenticated;

/* ───────────────────────── Candados en la base ───────────────────────── */

-- Ninguna ruta (cliente antiguo, update directo, move_lead_with_timeline) cierra venta/renta sin asignación.
CREATE OR REPLACE FUNCTION public.leads_require_inventory_closure()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_operation text := CASE
    WHEN NEW.category::text = 'Compra Contenedor' OR OLD.category::text = 'Compra Contenedor' THEN 'sale'
    WHEN NEW.category::text IN ('Renta Contenedor', 'Renta Oficina 20 ft')
      OR OLD.category::text IN ('Renta Contenedor', 'Renta Oficina 20 ft') THEN 'rental'
  END;
BEGIN
  IF v_operation IS NOT NULL AND NOT catalyst_private.lead_closure_is_current(NEW.id, v_operation) THEN
    RAISE EXCEPTION 'Esta oportunidad requiere asignar inventario para cerrarse. Actualiza la página y usa "Completar cierre"';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS leads_require_inventory_closure ON public.leads;
CREATE TRIGGER leads_require_inventory_closure BEFORE UPDATE ON public.leads
  FOR EACH ROW WHEN (NEW.stage::text = 'Cierre' AND OLD.stage::text IS DISTINCT FROM 'Cierre')
  EXECUTE FUNCTION public.leads_require_inventory_closure();

-- Un producto vendido no puede asignarse a una renta por ninguna ruta.
CREATE OR REPLACE FUNCTION public.rental_assignment_reject_sold()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.inventory_products WHERE id = NEW.inventory_product_id FOR UPDATE;
  IF catalyst_private.product_has_active_sale(NEW.inventory_product_id) THEN
    RAISE EXCEPTION 'El producto está vendido y no puede asignarse a una renta';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS rental_assignment_reject_sold ON public.rental_inventory_assignments;
CREATE TRIGGER rental_assignment_reject_sold BEFORE INSERT ON public.rental_inventory_assignments
  FOR EACH ROW EXECUTE FUNCTION public.rental_assignment_reject_sold();

COMMIT;

NOTIFY pgrst, 'reload schema';
