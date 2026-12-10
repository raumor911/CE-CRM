-- Revierte 20261210000000_quotes_rental_term.sql.
-- Se NIEGA si alguna cotización usa plazo: al quitar la columna, su subtotal (renta × meses) ya no se explicaría con
-- sus renglones y el PDF la mostraría como renta mensual. En ese caso, cancela o corrige esas cotizaciones antes.
-- Restaura create_quote y update_quote tal como quedaron en 20261123000000 y 20261123010000.

BEGIN;

DO $$
DECLARE
  v_n INT;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'quotes' AND column_name = 'rental_term_months') THEN
    EXECUTE 'SELECT count(*) FROM public.quotes WHERE rental_term_months IS NOT NULL' INTO v_n;
    IF v_n > 0 THEN
      RAISE EXCEPTION 'Hay % cotización(es) de renta por plazo. No se revirtió nada.', v_n;
    END IF;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.create_quote(p_quote JSONB, p_items JSONB) RETURNS UUID
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_type      TEXT := p_quote->>'quote_type';
  v_rate      NUMERIC := (p_quote->>'tax_rate')::NUMERIC;
  v_issued    DATE := (p_quote->>'issued_on')::DATE;
  v_days      INT := (p_quote->>'validity_days')::INT;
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

  SELECT COALESCE(SUM(ROUND((i->>'quantity')::INT * (i->>'unit_price')::NUMERIC, 2)), 0)
    INTO v_subtotal FROM jsonb_array_elements(p_items) i;
  v_tax   := ROUND(v_subtotal * v_rate, 2);
  v_total := v_subtotal + v_tax;
  v_deposit := CASE WHEN v_type = 'rental' THEN COALESCE((p_quote->>'security_deposit')::NUMERIC, 0) END;

  INSERT INTO public.quotes (
    folio, quote_type, lead_id, customer_name, customer_company, customer_rfc, customer_phone, customer_email,
    delivery_location, issued_on, validity_days, valid_until, exchange_rate, tax_rate,
    subtotal, tax_total, total, security_deposit, total_with_deposit, down_payment_pct,
    terms, required_documents, seller_name, seller_phone, seller_whatsapp, seller_email, notes
  ) VALUES (
    public.next_quote_folio(v_type), v_type, (p_quote->>'lead_id')::UUID,
    p_quote->>'customer_name', p_quote->>'customer_company', p_quote->>'customer_rfc',
    p_quote->>'customer_phone', p_quote->>'customer_email', p_quote->>'delivery_location',
    v_issued, v_days, v_issued + v_days, (p_quote->>'exchange_rate')::NUMERIC, v_rate,
    v_subtotal, v_tax, v_total, v_deposit, CASE WHEN v_deposit IS NOT NULL THEN v_total + v_deposit END,
    CASE WHEN v_type = 'sale' THEN (p_quote->>'down_payment_pct')::NUMERIC END,
    COALESCE(ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_quote->'terms', '[]'::JSONB))), '{}'),
    p_quote->>'required_documents', p_quote->>'seller_name', p_quote->>'seller_phone',
    p_quote->>'seller_whatsapp', p_quote->>'seller_email', p_quote->>'notes'
  ) RETURNING id INTO v_id;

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

CREATE OR REPLACE FUNCTION public.update_quote(
  p_id UUID, p_expected_updated_at TIMESTAMPTZ, p_quote JSONB, p_items JSONB
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  q           public.quotes;
  v_rate      NUMERIC := (p_quote->>'tax_rate')::NUMERIC;
  v_issued    DATE    := (p_quote->>'issued_on')::DATE;
  v_days      INT     := (p_quote->>'validity_days')::INT;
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

  -- Guarda la versión anterior completa antes de tocar nada.
  INSERT INTO public.quote_revisions (quote_id, revision, snapshot)
  SELECT p_id, q.revision,
         to_jsonb(q) || jsonb_build_object('items', COALESCE(
           (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.position) FROM public.quote_items i WHERE i.quote_id = p_id), '[]'::JSONB));

  -- Los totales los calcula el servidor; el dinero que mande el navegador se ignora.
  SELECT COALESCE(SUM(ROUND((i->>'quantity')::INT * (i->>'unit_price')::NUMERIC, 2)), 0)
    INTO v_subtotal FROM jsonb_array_elements(p_items) i;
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

DROP FUNCTION IF EXISTS public.quote_items_subtotal(JSONB, INT);
DROP FUNCTION IF EXISTS public.quote_rental_term(TEXT, JSONB);
ALTER TABLE public.quotes DROP CONSTRAINT IF EXISTS quotes_rental_term_months;
ALTER TABLE public.quotes DROP COLUMN IF EXISTS rental_term_months;

REVOKE ALL ON FUNCTION public.create_quote(JSONB, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_quote(UUID, TIMESTAMPTZ, JSONB, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_quote(JSONB, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_quote(UUID, TIMESTAMPTZ, JSONB, JSONB) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
