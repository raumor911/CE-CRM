-- Reversión de 20261202020000_capture_missing_lead_budget_on_quote_sent.sql
-- Restaura transition_quote y quotes_guard_update como estaban y retira la función nueva.
-- NO toca datos: los presupuestos ya capturados, las cotizaciones, sus eventos y las actividades se conservan.
-- Publicar antes la versión anterior de la app: la nueva llama a transition_quote_with_budget.

BEGIN;

CREATE OR REPLACE FUNCTION public.transition_quote(p_id UUID, p_expected_updated_at TIMESTAMPTZ, p_to_status TEXT)
RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  q public.quotes;
  v_ok BOOLEAN;
BEGIN
  SELECT * INTO q FROM public.quotes WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cotización no encontrada.';
  END IF;
  IF q.updated_at <> p_expected_updated_at THEN
    RAISE EXCEPTION 'La cotización cambió mientras la editabas. Recarga e intenta de nuevo.';
  END IF;
  v_ok := CASE q.status
            WHEN 'draft' THEN p_to_status IN ('sent', 'cancelled')
            WHEN 'sent'  THEN p_to_status IN ('accepted', 'rejected', 'cancelled')
            ELSE FALSE
          END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'No se puede pasar una cotización de % a %.', q.status, p_to_status;
  END IF;

  UPDATE public.quotes SET
    status = p_to_status,
    updated_at = NOW(),
    sent_at     = CASE WHEN p_to_status = 'sent'     THEN NOW() ELSE sent_at END,
    accepted_at = CASE WHEN p_to_status = 'accepted' THEN NOW() ELSE accepted_at END,
    rejected_at = CASE WHEN p_to_status = 'rejected' THEN NOW() ELSE rejected_at END
  WHERE id = p_id;

  INSERT INTO public.quote_events (quote_id, from_status, to_status) VALUES (p_id, q.status, p_to_status);
END $$;

CREATE OR REPLACE FUNCTION public.quotes_guard_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF OLD.status <> 'draft'
     AND NOT (COALESCE(current_setting('app.quote_edit', true), '') = 'on' AND OLD.status = 'sent' AND NEW.status = 'sent')
     AND (to_jsonb(NEW) - 'status' - 'updated_at' - 'sent_at' - 'accepted_at' - 'rejected_at')
           IS DISTINCT FROM
         (to_jsonb(OLD) - 'status' - 'updated_at' - 'sent_at' - 'accepted_at' - 'rejected_at') THEN
    RAISE EXCEPTION 'La cotización % ya no se puede modificar (estado: %). Duplícala para crear una nueva.', OLD.folio, OLD.status;
  END IF;
  RETURN NEW;
END $$;

DROP FUNCTION IF EXISTS public.transition_quote_with_budget(UUID, TIMESTAMPTZ, TEXT);

REVOKE ALL ON FUNCTION public.transition_quote(UUID, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transition_quote(UUID, TIMESTAMPTZ, TEXT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
