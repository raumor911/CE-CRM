-- Cotización de renta por plazo: el cliente da el número de meses y quiere el costo total.
-- Migración SOLO ADITIVA: requiere 20261123000000_create_quotes_module.sql y 20261123010000_quotes_edit.sql.
-- Reversión: supabase/rollbacks/20261210000000_drop_quotes_rental_term.sql
--
-- Reglas (decisión de Raúl del 2026-12-10):
--   * rental_term_months NULL = renta mensual (como hasta hoy). Con valor = plazo en meses enteros, de 1 a 120.
--   * Subtotal = renta mensual de los contenedores × meses + servicios (flete de ida y regreso, maniobras) una sola vez.
--   * IVA sobre el subtotal; el depósito en garantía no causa IVA y se suma después (total_with_deposit).
--   * El precio de cada contenedor sigue siendo su renta MENSUAL: el cierre de la oportunidad lo usa así.
--   * Presupuesto al enviar: no cambia la función; toma total_with_deposit, que ahora es el total del plazo + depósito.
-- No toca leads, rentals, inventario ni la serie de folios.

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.create_quote(jsonb, jsonb)') IS NULL
     OR to_regprocedure('public.update_quote(uuid, timestamptz, jsonb, jsonb)') IS NULL THEN
    RAISE EXCEPTION 'Faltan las migraciones de cotizaciones (creación y edición). No se aplicó ningún cambio.';
  END IF;
END $$;

ALTER TABLE public.quotes ADD COLUMN IF NOT EXISTS rental_term_months INT;

DO $$
BEGIN
  ALTER TABLE public.quotes ADD CONSTRAINT quotes_rental_term_months CHECK (
    rental_term_months IS NULL OR (quote_type = 'rental' AND rental_term_months BETWEEN 1 AND 120));
EXCEPTION WHEN duplicate_object THEN
  NULL; -- migración repetible
END $$;

COMMENT ON COLUMN public.quotes.rental_term_months IS
  'Renta por plazo: meses contratados. NULL = cotización de renta mensual. El subtotal multiplica solo los contenedores.';

/* ───────────── Plazo y subtotal (comparten create_quote y update_quote) ───────────── */

-- Lee y valida el plazo. Solo la renta lo admite; vacío o null = renta mensual.
CREATE OR REPLACE FUNCTION public.quote_rental_term(p_type TEXT, p_quote JSONB) RETURNS INT
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  v_raw TEXT := btrim(COALESCE(p_quote->>'rental_term_months', ''));
BEGIN
  IF v_raw = '' THEN RETURN NULL; END IF;
  IF p_type <> 'rental' THEN
    RAISE EXCEPTION 'El plazo en meses solo aplica a cotizaciones de renta.';
  END IF;
  IF v_raw !~ '^[0-9]{1,3}$' OR v_raw::INT NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'El plazo debe ser un número entero de meses entre 1 y 120.';
  END IF;
  RETURN v_raw::INT;
END $$;

-- Subtotal del servidor: contenedores × meses (1 si es mensual) + servicios una sola vez. Cada renglón redondeado al centavo.
CREATE OR REPLACE FUNCTION public.quote_items_subtotal(p_items JSONB, p_term INT) RETURNS NUMERIC
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT COALESCE(SUM(ROUND((i->>'quantity')::INT * (i->>'unit_price')::NUMERIC, 2)
                      * CASE WHEN i->>'kind' = 'container' THEN COALESCE(p_term, 1) ELSE 1 END), 0)
    FROM jsonb_array_elements(p_items) i
$$;

/* ───────────── Crear cotización (igual que antes, más el plazo) ───────────── */

CREATE OR REPLACE FUNCTION public.create_quote(p_quote JSONB, p_items JSONB) RETURNS UUID
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_type      TEXT := p_quote->>'quote_type';
  v_rate      NUMERIC := (p_quote->>'tax_rate')::NUMERIC;
  v_issued    DATE := (p_quote->>'issued_on')::DATE;
  v_days      INT := (p_quote->>'validity_days')::INT;
  v_term      INT;
  v_subtotal  NUMERIC;
  v_tax       NUMERIC;
  v_total     NUMERIC;
  v_deposit   NUMERIC;
  v_id        UUID;
BEGIN
  IF v_type NOT IN ('sale', 'rental') THEN
    RAISE EXCEPTION 'Tipo de cotización inválido.';
  END IF;
  IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'La cotización necesita al menos un renglón.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) i WHERE i->>'kind' = 'container') THEN
    RAISE EXCEPTION 'La cotización necesita al menos un contenedor.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) i
              WHERE COALESCE((i->>'quantity')::INT, 0) <= 0 OR COALESCE((i->>'unit_price')::NUMERIC, -1) < 0) THEN
    RAISE EXCEPTION 'Hay renglones con cantidad o precio inválidos.';
  END IF;
  IF v_days IS NULL OR v_days <= 0 THEN
    RAISE EXCEPTION 'La vigencia debe ser de al menos un día.';
  END IF;
  v_term := public.quote_rental_term(v_type, p_quote);

  v_subtotal := public.quote_items_subtotal(p_items, v_term);
  v_tax   := ROUND(v_subtotal * v_rate, 2);
  v_total := v_subtotal + v_tax;
  v_deposit := CASE WHEN v_type = 'rental' THEN COALESCE((p_quote->>'security_deposit')::NUMERIC, 0) END;

  INSERT INTO public.quotes (
    folio, quote_type, lead_id, customer_name, customer_company, customer_rfc, customer_phone, customer_email,
    delivery_location, issued_on, validity_days, valid_until, exchange_rate, tax_rate,
    subtotal, tax_total, total, security_deposit, total_with_deposit, down_payment_pct, rental_term_months,
    terms, required_documents, seller_name, seller_phone, seller_whatsapp, seller_email, notes
  ) VALUES (
    public.next_quote_folio(v_type), v_type, (p_quote->>'lead_id')::UUID,
    p_quote->>'customer_name', p_quote->>'customer_company', p_quote->>'customer_rfc',
    p_quote->>'customer_phone', p_quote->>'customer_email', p_quote->>'delivery_location',
    v_issued, v_days, v_issued + v_days, (p_quote->>'exchange_rate')::NUMERIC, v_rate,
    v_subtotal, v_tax, v_total, v_deposit, CASE WHEN v_deposit IS NOT NULL THEN v_total + v_deposit END,
    CASE WHEN v_type = 'sale' THEN (p_quote->>'down_payment_pct')::NUMERIC END, v_term,
    COALESCE(ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_quote->'terms', '[]'::JSONB))), '{}'),
    p_quote->>'required_documents', p_quote->>'seller_name', p_quote->>'seller_phone',
    p_quote->>'seller_whatsapp', p_quote->>'seller_email', p_quote->>'notes'
  ) RETURNING id INTO v_id;

  -- line_subtotal sigue siendo cantidad × precio (renta de UN mes en los contenedores).
  INSERT INTO public.quote_items (
    quote_id, position, kind, description, detail, quantity, unit_price, unit_price_usd, line_subtotal, specs, photo_url
  )
  SELECT v_id, ord, i->>'kind', i->>'description', NULLIF(i->>'detail', ''),
         (i->>'quantity')::INT, (i->>'unit_price')::NUMERIC, (i->>'unit_price_usd')::NUMERIC,
         ROUND((i->>'quantity')::INT * (i->>'unit_price')::NUMERIC, 2),
         CASE WHEN jsonb_typeof(i->'specs') = 'object' THEN i->'specs' END, NULLIF(i->>'photo_url', '')
    FROM jsonb_array_elements(p_items) WITH ORDINALITY AS t(i, ord);

  INSERT INTO public.quote_events (quote_id, from_status, to_status) VALUES (v_id, NULL, 'draft');
  RETURN v_id;
END $$;

/* ───────────── Editar cotización (igual que antes, más el plazo) ───────────── */

CREATE OR REPLACE FUNCTION public.update_quote(
  p_id UUID, p_expected_updated_at TIMESTAMPTZ, p_quote JSONB, p_items JSONB
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  q           public.quotes;
  v_rate      NUMERIC := (p_quote->>'tax_rate')::NUMERIC;
  v_issued    DATE    := (p_quote->>'issued_on')::DATE;
  v_days      INT     := (p_quote->>'validity_days')::INT;
  v_term      INT;
  v_subtotal  NUMERIC;
  v_tax       NUMERIC;
  v_total     NUMERIC;
  v_deposit   NUMERIC;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Necesitas iniciar sesión para editar cotizaciones.';
  END IF;

  SELECT * INTO q FROM public.quotes WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cotización no encontrada.';
  END IF;
  IF q.updated_at <> p_expected_updated_at THEN
    RAISE EXCEPTION 'La cotización cambió mientras la editabas. Recarga e intenta de nuevo.';
  END IF;
  IF q.status NOT IN ('draft', 'sent') THEN
    RAISE EXCEPTION 'La cotización % está % y ya no se puede editar. Duplícala para crear una nueva.', q.folio, q.status;
  END IF;
  IF p_quote->>'quote_type' IS DISTINCT FROM q.quote_type THEN
    RAISE EXCEPTION 'El tipo de cotización no se puede cambiar. Crea una cotización nueva.';
  END IF;
  IF (p_quote->>'lead_id')::UUID IS DISTINCT FROM q.lead_id THEN
    RAISE EXCEPTION 'La cotización pertenece a otro lead.';
  END IF;

  IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'La cotización necesita al menos un renglón.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) i WHERE i->>'kind' = 'container') THEN
    RAISE EXCEPTION 'La cotización necesita al menos un contenedor.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) i
              WHERE COALESCE((i->>'quantity')::INT, 0) <= 0 OR COALESCE((i->>'unit_price')::NUMERIC, -1) < 0) THEN
    RAISE EXCEPTION 'Hay renglones con cantidad o precio inválidos.';
  END IF;
  IF v_days IS NULL OR v_days <= 0 THEN
    RAISE EXCEPTION 'La vigencia debe ser de al menos un día.';
  END IF;
  IF v_issued IS NULL THEN
    RAISE EXCEPTION 'Falta la fecha de la cotización.';
  END IF;
  v_term := public.quote_rental_term(q.quote_type, p_quote);

  -- Guarda la versión anterior completa antes de tocar nada.
  INSERT INTO public.quote_revisions (quote_id, revision, snapshot)
  SELECT p_id, q.revision,
         to_jsonb(q) || jsonb_build_object('items', COALESCE(
           (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.position) FROM public.quote_items i WHERE i.quote_id = p_id), '[]'::JSONB));

  -- Los totales los calcula el servidor; el dinero que mande el navegador se ignora.
  v_subtotal := public.quote_items_subtotal(p_items, v_term);
  v_tax     := ROUND(v_subtotal * v_rate, 2);
  v_total   := v_subtotal + v_tax;
  v_deposit := CASE WHEN q.quote_type = 'rental' THEN COALESCE((p_quote->>'security_deposit')::NUMERIC, 0) END;

  PERFORM set_config('app.quote_edit', 'on', true);   -- abre el trigger solo durante esta transacción

  UPDATE public.quotes SET
    customer_name = p_quote->>'customer_name', customer_company = p_quote->>'customer_company',
    customer_rfc = p_quote->>'customer_rfc', customer_phone = p_quote->>'customer_phone',
    customer_email = p_quote->>'customer_email', delivery_location = p_quote->>'delivery_location',
    issued_on = v_issued, validity_days = v_days, valid_until = v_issued + v_days,
    exchange_rate = (p_quote->>'exchange_rate')::NUMERIC, tax_rate = v_rate,
    subtotal = v_subtotal, tax_total = v_tax, total = v_total,
    security_deposit = v_deposit,
    total_with_deposit = CASE WHEN v_deposit IS NOT NULL THEN v_total + v_deposit END,
    down_payment_pct = CASE WHEN q.quote_type = 'sale' THEN (p_quote->>'down_payment_pct')::NUMERIC END,
    rental_term_months = v_term,
    terms = COALESCE(ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_quote->'terms', '[]'::JSONB))), '{}'),
    required_documents = p_quote->>'required_documents', seller_name = p_quote->>'seller_name',
    seller_phone = p_quote->>'seller_phone', seller_whatsapp = p_quote->>'seller_whatsapp',
    seller_email = p_quote->>'seller_email', notes = p_quote->>'notes',
    revision = q.revision + 1, updated_at = NOW()
  WHERE id = p_id;

  DELETE FROM public.quote_items WHERE quote_id = p_id;
  INSERT INTO public.quote_items (
    quote_id, position, kind, description, detail, quantity, unit_price, unit_price_usd, line_subtotal, specs, photo_url
  )
  SELECT p_id, ord, i->>'kind', i->>'description', NULLIF(i->>'detail', ''),
         (i->>'quantity')::INT, (i->>'unit_price')::NUMERIC, (i->>'unit_price_usd')::NUMERIC,
         ROUND((i->>'quantity')::INT * (i->>'unit_price')::NUMERIC, 2),
         CASE WHEN jsonb_typeof(i->'specs') = 'object' THEN i->'specs' END, NULLIF(i->>'photo_url', '')
    FROM jsonb_array_elements(p_items) WITH ORDINALITY AS t(i, ord);

  PERFORM set_config('app.quote_edit', 'off', true);
  RETURN p_id;
END $$;

REVOKE ALL ON FUNCTION public.quote_rental_term(TEXT, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.quote_items_subtotal(JSONB, INT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.create_quote(JSONB, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_quote(UUID, TIMESTAMPTZ, JSONB, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.quote_rental_term(TEXT, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quote_items_subtotal(JSONB, INT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_quote(JSONB, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_quote(UUID, TIMESTAMPTZ, JSONB, JSONB) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
