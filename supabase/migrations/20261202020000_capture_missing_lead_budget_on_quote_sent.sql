-- Capturar el presupuesto del lead al marcar enviada una cotización.
-- Migración SOLO ADITIVA: requiere 20261123000000_create_quotes_module.sql y 20261123010000_quotes_edit.sql.
-- Reversión: supabase/rollbacks/20261202020000_drop_capture_missing_lead_budget_on_quote_sent.sql
-- Regla: al pasar de 'draft' a 'sent', si leads.budget es NULL o <= 0 y el total final guardado es > 0, se copia.
--   Venta: quotes.total. Renta: quotes.total_with_deposit si existe; si no, quotes.total. Sin backfill.
-- Las dos funciones son SECURITY INVOKER: valen los permisos y las políticas RLS que ya existen. No se amplía ninguno.

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.transition_quote(uuid, timestamptz, text)') IS NULL
     OR to_regprocedure('public.update_quote(uuid, timestamptz, jsonb, jsonb)') IS NULL THEN
    RAISE EXCEPTION 'Faltan las migraciones de cotizaciones (creación y edición). No se aplicó ningún cambio.';
  END IF;
  -- Sin decimales exactos el importe se redondearía en silencio.
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'budget'
                    AND data_type = 'numeric' AND (numeric_scale IS NULL OR numeric_scale >= 2)) THEN
    RAISE EXCEPTION 'leads.budget no existe o no es numérico con al menos dos decimales. No se aplicó ningún cambio.';
  END IF;
  IF NOT has_column_privilege('authenticated', 'public.leads', 'budget', 'SELECT')
     OR NOT has_column_privilege('authenticated', 'public.leads', 'budget', 'UPDATE') THEN
    RAISE EXCEPTION 'El rol authenticated no puede leer o actualizar leads.budget. No se aplicó ningún cambio.';
  END IF;
END $$;

/* ───────────── Cambiar estado y capturar presupuesto ───────────── */

CREATE OR REPLACE FUNCTION public.transition_quote_with_budget(
  p_id UUID, p_expected_updated_at TIMESTAMPTZ, p_to_status TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  q         public.quotes;
  v_ok      BOOLEAN;
  v_budget  public.leads.budget%TYPE;
  v_amount  public.quotes.total%TYPE;
  v_source  TEXT;
  v_state   TEXT := 'not_applicable';
  v_rows    INT;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Necesitas iniciar sesión para cambiar el estado de una cotización.';
  END IF;

  -- Orden de bloqueo fijo: primero la cotización, después el lead.
  SELECT * INTO q FROM public.quotes WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cotización no encontrada.';
  END IF;
  IF q.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'La cotización cambió mientras la editabas. Recarga e intenta de nuevo.';
  END IF;
  v_ok := CASE q.status
            WHEN 'draft' THEN p_to_status IN ('sent', 'cancelled')
            WHEN 'sent'  THEN p_to_status IN ('accepted', 'rejected', 'cancelled')
            ELSE FALSE
          END;
  IF v_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'No se puede pasar una cotización de % a %.', q.status, p_to_status;
  END IF;

  IF q.status = 'draft' AND p_to_status = 'sent' THEN
    -- El importe sale de las columnas guardadas por el servidor; el navegador no manda ningún monto.
    IF q.quote_type = 'rental' AND q.total_with_deposit IS NOT NULL THEN
      v_amount := q.total_with_deposit;  v_source := 'total_with_deposit';
    ELSE
      v_amount := q.total;               v_source := 'total';
    END IF;

    IF v_amount > 0 THEN
      SELECT l.budget INTO v_budget FROM public.leads l WHERE l.id = q.lead_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'No se puede leer o actualizar el lead de esta cotización. No se cambió nada.';
      END IF;
      IF COALESCE(v_budget, 0) <= 0 THEN
        UPDATE public.leads SET budget = v_amount WHERE id = q.lead_id RETURNING budget INTO v_budget;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows <> 1 OR v_budget IS DISTINCT FROM v_amount THEN
          RAISE EXCEPTION 'No se pudo guardar el presupuesto del lead. No se cambió nada.';
        END IF;
        v_state := 'captured';
      ELSE
        v_state := 'preserved_existing';
      END IF;
    ELSE
      v_state := 'zero_quote_total';
    END IF;
  END IF;

  IF v_state IN ('not_applicable', 'zero_quote_total') THEN
    SELECT l.budget INTO v_budget FROM public.leads l WHERE l.id = q.lead_id;
  END IF;

  PERFORM set_config('app.quote_transition', 'on', true);   -- abre el trigger solo para este cambio de estado

  UPDATE public.quotes SET
    status = p_to_status,
    updated_at = NOW(),
    sent_at     = CASE WHEN p_to_status = 'sent'     THEN NOW() ELSE sent_at END,
    accepted_at = CASE WHEN p_to_status = 'accepted' THEN NOW() ELSE accepted_at END,
    rejected_at = CASE WHEN p_to_status = 'rejected' THEN NOW() ELSE rejected_at END
  WHERE id = p_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  PERFORM set_config('app.quote_transition', 'off', true);

  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'No se pudo actualizar la cotización. No se cambió nada.';
  END IF;

  INSERT INTO public.quote_events (quote_id, from_status, to_status) VALUES (p_id, q.status, p_to_status);

  RETURN jsonb_build_object(
    'quote_id', p_id,
    'from_status', q.status,
    'to_status', p_to_status,
    'budget_capture', jsonb_build_object(
      'state', v_state,
      'amount', CASE WHEN v_state = 'captured' THEN v_amount END,
      'budget', v_budget,
      'currency', 'MXN',
      'source', CASE WHEN v_state = 'captured' THEN v_source END
    )
  );
END $$;

/* ───────────── Compatibilidad: la función anterior delega en la nueva ───────────── */

CREATE OR REPLACE FUNCTION public.transition_quote(p_id UUID, p_expected_updated_at TIMESTAMPTZ, p_to_status TEXT)
RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  PERFORM public.transition_quote_with_budget(p_id, p_expected_updated_at, p_to_status);
END $$;

/* ───────────── Guardia: el estado solo cambia por la función ─────────────
   Conserva la regla anterior de contenido (app.quote_edit) y agrega la de estado (app.quote_transition). Un cliente de
   la API no puede activar estas marcas: set_config no está expuesto y la marca muere con la transacción. */

CREATE OR REPLACE FUNCTION public.quotes_guard_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND COALESCE(current_setting('app.quote_transition', true), '') <> 'on' THEN
    RAISE EXCEPTION 'El estado de la cotización % solo se cambia desde sus acciones (enviada, aceptada, rechazada o cancelada).', OLD.folio;
  END IF;
  IF OLD.status <> 'draft'
     AND NOT (COALESCE(current_setting('app.quote_edit', true), '') = 'on' AND OLD.status = 'sent' AND NEW.status = 'sent')
     AND (to_jsonb(NEW) - 'status' - 'updated_at' - 'sent_at' - 'accepted_at' - 'rejected_at')
           IS DISTINCT FROM
         (to_jsonb(OLD) - 'status' - 'updated_at' - 'sent_at' - 'accepted_at' - 'rejected_at') THEN
    RAISE EXCEPTION 'La cotización % ya no se puede modificar (estado: %). Duplícala para crear una nueva.', OLD.folio, OLD.status;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.transition_quote_with_budget(UUID, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.transition_quote(UUID, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transition_quote_with_budget(UUID, TIMESTAMPTZ, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.transition_quote(UUID, TIMESTAMPTZ, TEXT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
