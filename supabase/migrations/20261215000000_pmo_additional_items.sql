-- PMO: conceptos adicionales (fianzas, financiamiento) y resolución con nota de las diferencias de conciliación.
-- Un concepto adicional no sale del documento de origen: suma al subtotal, IVA y total de la propuesta, pero no se concilia
-- con el subtotal, IVA y total impresos. Las diferencias de conciliación (reconcile, fiscal_tax, fiscal_total) se pueden
-- resolver con una nota que queda en la bitácora; si los importes cambian, la incidencia se reabre.

ALTER TABLE public.pmo_quote_items ADD COLUMN IF NOT EXISTS additional boolean NOT NULL DEFAULT false;
ALTER TABLE public.pmo_quote_items DROP CONSTRAINT IF EXISTS pmo_quote_items_additional_manual;
ALTER TABLE public.pmo_quote_items ADD CONSTRAINT pmo_quote_items_additional_manual
  CHECK (NOT additional OR (origin = 'manual' AND coalesce(btrim(manual_reason), '') <> ''));

-- Conserva la resolución de una incidencia mientras no cambien los importes que la originaron (misma firma).
CREATE OR REPLACE FUNCTION public.pmo_quote_keep_resolution(p_prev jsonb, p_new jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT coalesce((
    SELECT p_new || jsonb_build_object('status', 'resuelta', 'resolution', e->'resolution',
                                       'resolved_by', e->'resolved_by', 'resolved_at', e->'resolved_at')
    FROM jsonb_array_elements(coalesce(p_prev, '[]'::jsonb)) e
    WHERE e->>'id' = p_new->>'id' AND e->>'status' = 'resuelta' AND e->>'signature' = p_new->>'signature'
    LIMIT 1), p_new)
$$;

CREATE OR REPLACE FUNCTION public.pmo_quote_refresh(p_version_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v public.pmo_quote_versions%ROWTYPE;
  v_items bigint;
  v_items_src bigint;
  v_base_src bigint;
  v_tax_src bigint;
  v_total_src bigint;
  v_included int;
  v_approved bigint;
  v_tax bigint;
  v_total bigint;
  v_printed_sub bigint;
  v_printed_tax bigint;
  v_printed_total bigint;
  v_diff bigint;
  v_inc jsonb := '[]'::jsonb;
  e jsonb;
  v_pay jsonb;
  v_pay_sum numeric;
  v_pay_bad int;
  v_tol bigint := (public.pmo_quote_limits()->>'reconcile_tolerance_cents')::bigint;
  v_gap bigint;
BEGIN
  SELECT * INTO v FROM public.pmo_quote_versions WHERE id = p_version_id;

  UPDATE public.pmo_quote_items i SET
    approved_amount_cents = public.pmo_quote_item_amount(i.quantity, i.unit_price, i.is_global, i.global_amount_cents),
    incidents = public.pmo_quote_item_incidents(i.incidents, i.quantity, i.unit_price, i.source_amount_cents,
      i.is_global, i.global_amount_cents, i.status)
  WHERE i.version_id = p_version_id
    AND (i.approved_amount_cents IS DISTINCT FROM public.pmo_quote_item_amount(i.quantity, i.unit_price, i.is_global, i.global_amount_cents)
      OR i.incidents IS DISTINCT FROM public.pmo_quote_item_incidents(i.incidents, i.quantity, i.unit_price, i.source_amount_cents,
        i.is_global, i.global_amount_cents, i.status));

  SELECT coalesce(sum(approved_amount_cents), 0), count(*) INTO v_items, v_included
  FROM public.pmo_quote_items WHERE version_id = p_version_id AND status = 'incluida';
  -- Lo que sale del documento de origen: los conceptos adicionales (fianzas, financiamiento) no se concilian con lo impreso.
  SELECT coalesce(sum(approved_amount_cents), 0) INTO v_items_src
  FROM public.pmo_quote_items WHERE version_id = p_version_id AND status = 'incluida' AND NOT additional;
  v_approved := v_items + v.adjustment_cents;
  v_tax := CASE WHEN v.tax_rate IS NULL THEN NULL ELSE round(v_approved * v.tax_rate)::bigint END;
  v_total := CASE WHEN v_tax IS NULL THEN NULL ELSE v_approved + v_tax END;
  v_base_src := v_items_src + v.adjustment_cents;
  v_tax_src := CASE WHEN v.tax_rate IS NULL THEN NULL ELSE round(v_base_src * v.tax_rate)::bigint END;
  v_total_src := CASE WHEN v_tax_src IS NULL THEN NULL ELSE v_base_src + v_tax_src END;
  v_printed_sub := public.pmo_quote_cents(v.printed->>'subtotal_cents', 'Subtotal impreso');
  v_printed_tax := public.pmo_quote_cents(v.printed->>'tax_cents', 'IVA impreso');
  v_printed_total := public.pmo_quote_cents(v.printed->>'total_cents', 'Total impreso');

  -- Conserva las incidencias de la extracción (páginas, columnas) y recalcula las del servidor.
  FOR e IN SELECT value FROM jsonb_array_elements(v.incidents) LOOP
    IF e->>'id' NOT IN ('reconcile', 'adj_reason', 'tax_rate', 'fiscal_tax', 'fiscal_total', 'no_items', 'pagos') THEN
      v_inc := v_inc || jsonb_build_array(e);
    END IF;
  END LOOP;
  IF v_included = 0 THEN
    v_inc := v_inc || jsonb_build_array(jsonb_build_object('id', 'no_items', 'type', 'campo_ausente', 'severity', 'bloqueante',
      'status', 'abierta', 'detail', 'La propuesta no tiene partidas incluidas.'));
  END IF;
  IF v_printed_sub IS NOT NULL THEN
    v_diff := v_printed_sub - v_items_src;
    v_gap := v_diff - v.adjustment_cents;  -- lo que queda sin conciliar después del ajuste opcional
    IF v_gap <> 0 THEN
      v_inc := v_inc || jsonb_build_array(public.pmo_quote_keep_resolution(v.incidents, jsonb_build_object('id', 'reconcile', 'type', 'diferencia_aritmetica',
        'signature', v_gap::text || '|' || v_printed_sub::text,
        'severity', CASE WHEN abs(v_gap) <= v_tol THEN 'aviso' ELSE 'bloqueante' END, 'status', 'abierta', 'difference_cents', v_gap::text,
        'detail', CASE WHEN abs(v_gap) <= v_tol
          THEN 'El subtotal calculado (' || public.pmo_quote_money(v_base_src) || ') difiere del impreso ('
               || public.pmo_quote_money(v_printed_sub) || ') en ' || public.pmo_quote_money(v_gap)
               || '. Dentro de la tolerancia de ' || public.pmo_quote_money(v_tol) || ': se puede emitir con el cálculo de las partidas.'
          ELSE 'El subtotal calculado (' || public.pmo_quote_money(v_base_src) || ') difiere del impreso ('
               || public.pmo_quote_money(v_printed_sub) || ') en ' || public.pmo_quote_money(v_gap)
               || '. Supera la tolerancia de ' || public.pmo_quote_money(v_tol) || ': corrige las partidas o la captura antes de emitir.' END)));
    END IF;
  ELSIF v.adjustment_cents <> 0 THEN
    v_inc := v_inc || jsonb_build_array(jsonb_build_object('id', 'reconcile', 'type', 'diferencia_aritmetica',
      'severity', 'bloqueante', 'status', 'abierta', 'detail', 'Hay un ajuste de conciliación sin subtotal impreso que lo justifique.'));
  END IF;
  IF v.adjustment_cents <> 0 AND coalesce(btrim(v.adjustment_reason), '') = '' THEN
    v_inc := v_inc || jsonb_build_array(jsonb_build_object('id', 'adj_reason', 'type', 'campo_ausente', 'severity', 'bloqueante',
      'status', 'abierta', 'detail', 'Escribe el motivo del ajuste de conciliación.'));
  END IF;
  IF v.tax_rate IS NULL THEN
    v_inc := v_inc || jsonb_build_array(jsonb_build_object('id', 'tax_rate', 'type', 'campo_ausente', 'severity', 'bloqueante',
      'status', 'abierta', 'detail', 'Confirma la tasa de IVA. No se aplica 16 % por omisión.'));
  END IF;
  IF v_tax_src IS NOT NULL AND v_printed_tax IS NOT NULL AND v_tax_src <> v_printed_tax THEN
    v_inc := v_inc || jsonb_build_array(public.pmo_quote_keep_resolution(v.incidents, jsonb_build_object('id', 'fiscal_tax', 'type', 'diferencia_aritmetica',
      'signature', v_tax_src::text || '|' || v_printed_tax::text,
      'severity', CASE WHEN abs(v_tax_src - v_printed_tax) <= v_tol THEN 'aviso' ELSE 'bloqueante' END,
      'status', 'abierta', 'detail', 'El IVA calculado (' || public.pmo_quote_money(v_tax_src) || ') no coincide con el impreso ('
        || public.pmo_quote_money(v_printed_tax) || '). Revisa la tasa o la captura.')));
  END IF;
  -- Condiciones de pago: cada porcentaje > 0 con máximo dos decimales, concepto y suma exacta de 100 %.
  v_pay := public.pmo_quote_payments_norm(v.payments);
  IF jsonb_array_length(v_pay) > 0 THEN
    SELECT coalesce(sum((p->>'pct')::numeric), 0),
           count(*) FILTER (WHERE (p->>'pct')::numeric <= 0 OR scale((p->>'pct')::numeric) > 2 OR p->>'label' = '')
      INTO v_pay_sum, v_pay_bad FROM jsonb_array_elements(v_pay) p;
    IF v_pay_bad > 0 OR v_pay_sum <> 100 THEN
      v_inc := v_inc || jsonb_build_array(jsonb_build_object('id', 'pagos', 'type', 'pagos', 'severity', 'bloqueante', 'status', 'abierta',
        'detail', CASE WHEN v_pay_bad > 0
          THEN 'Cada pago necesita concepto y un porcentaje mayor que 0 con máximo dos decimales.'
          ELSE 'Las condiciones de pago suman ' || trim_scale(v_pay_sum) || ' %; deben sumar exactamente 100 %.' END));
    END IF;
  END IF;
  IF v_total_src IS NOT NULL AND v_printed_total IS NOT NULL AND v_total_src <> v_printed_total THEN
    v_inc := v_inc || jsonb_build_array(public.pmo_quote_keep_resolution(v.incidents, jsonb_build_object('id', 'fiscal_total', 'type', 'diferencia_aritmetica',
      'signature', v_total_src::text || '|' || v_printed_total::text,
      'severity', CASE WHEN abs(v_total_src - v_printed_total) <= v_tol THEN 'aviso' ELSE 'bloqueante' END,
      'status', 'abierta', 'detail', 'El total calculado (' || public.pmo_quote_money(v_total_src) || ') no coincide con el impreso ('
        || public.pmo_quote_money(v_printed_total) || ').')));
  END IF;

  UPDATE public.pmo_quote_versions SET
    items_subtotal_cents = v_items, approved_subtotal_cents = v_approved, tax_cents = v_tax, total_cents = v_total,
    incidents = v_inc, updated_at = now()
  WHERE id = p_version_id;
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_insert_items(p_version public.pmo_quote_versions, p_items jsonb, p_origin_default text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  it jsonb;
  src jsonb;
  v_row uuid;
  v_id uuid;
BEGIN
  FOR it IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    v_id := (it->>'id')::uuid;
    INSERT INTO public.pmo_quote_items (id, version_id, lead_id, position, chapter, item_key, description, unit, quantity, unit_price,
      source_amount_cents, is_global, global_amount_cents, status, origin, page, evidence, incidents, extracted, manual_reason, additional)
    VALUES (v_id, p_version.id, p_version.lead_id, (it->>'position')::int, nullif(it->>'chapter', ''), nullif(it->>'item_key', ''),
      coalesce(it->>'description', ''), nullif(it->>'unit', ''),
      public.pmo_quote_decimal(it->>'quantity', 'Cantidad'), public.pmo_quote_decimal(it->>'unit_price', 'Precio unitario'),
      public.pmo_quote_cents(it->>'source_amount_cents', 'Importe del documento'), coalesce((it->>'is_global')::boolean, false),
      public.pmo_quote_cents(it->>'global_amount_cents', 'Importe global'), coalesce(it->>'status', 'incluida'),
      coalesce(it->>'origin', p_origin_default), (it->>'page')::int, coalesce(it->'evidence', '[]'::jsonb),
      coalesce(it->'incidents', '[]'::jsonb), coalesce(it->'extracted', '{}'::jsonb), nullif(btrim(it->>'manual_reason'), ''),
      coalesce((it->>'additional')::boolean, false));
    FOR src IN SELECT value FROM jsonb_array_elements(coalesce(it->'sources', '[]'::jsonb)) LOOP
      SELECT s.id INTO v_row FROM public.pmo_quote_source_rows s
      WHERE s.lead_id = p_version.lead_id
        AND ((src ? 'source_row_id' AND s.id = (src->>'source_row_id')::uuid)
          OR (NOT src ? 'source_row_id' AND s.run_id = p_version.run_id AND s.source_key = src->>'source_key'));
      IF v_row IS NULL THEN RAISE EXCEPTION 'La fila de origen % no pertenece a este proyecto', coalesce(src->>'source_key', src->>'source_row_id'); END IF;
      INSERT INTO public.pmo_quote_item_sources (item_id, source_row_id, lead_id, role)
      VALUES (v_id, v_row, p_version.lead_id, coalesce(src->>'role', 'principal'));
    END LOOP;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_copy_version(p_src public.pmo_quote_versions, p_quote_id uuid, p_version_id uuid, p_operation_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v public.pmo_quote_versions%ROWTYPE;
  it public.pmo_quote_items%ROWTYPE;
  v_new uuid;
BEGIN
  INSERT INTO public.pmo_quote_versions (id, quote_id, lead_id, seq, status, import_id, run_id, based_on_version_id, issuer, client,
    project, architect, scope, notes, payments, conditions, issue_date, printed, tax_rate, adjustment_cents, adjustment_reason,
    incidents, operation_id)
  VALUES (p_version_id, p_quote_id, p_src.lead_id,
    coalesce((SELECT max(seq) FROM public.pmo_quote_versions WHERE quote_id = p_quote_id), 0) + 1, 'borrador',
    p_src.import_id, p_src.run_id, p_src.id, p_src.issuer, p_src.client, p_src.project, p_src.architect, p_src.scope, p_src.notes,
    p_src.payments, p_src.conditions, (now() AT TIME ZONE 'America/Mexico_City')::date, p_src.printed, p_src.tax_rate,
    p_src.adjustment_cents, p_src.adjustment_reason, p_src.incidents, p_operation_id)
  RETURNING * INTO v;
  FOR it IN SELECT * FROM public.pmo_quote_items WHERE version_id = p_src.id ORDER BY position LOOP
    v_new := gen_random_uuid();
    INSERT INTO public.pmo_quote_items (id, version_id, lead_id, position, chapter, item_key, description, unit, quantity, unit_price,
      source_amount_cents, is_global, global_amount_cents, status, origin, page, evidence, incidents, extracted, manual_reason, additional)
    VALUES (v_new, v.id, v.lead_id, it.position, it.chapter, it.item_key, it.description, it.unit, it.quantity, it.unit_price,
      it.source_amount_cents, it.is_global, it.global_amount_cents, it.status, it.origin, it.page, it.evidence, it.incidents,
      it.extracted, it.manual_reason, it.additional);
    INSERT INTO public.pmo_quote_item_sources (item_id, source_row_id, lead_id, role)
    SELECT v_new, s.source_row_id, s.lead_id, s.role FROM public.pmo_quote_item_sources s WHERE s.item_id = it.id;
  END LOOP;
  PERFORM public.pmo_quote_refresh(v.id);
  PERFORM public.pmo_quote_audit_add(v.lead_id, p_quote_id, v.id, v.import_id, 'version', v.id::text, NULL,
    CASE WHEN p_quote_id = p_src.quote_id THEN 'revision_abierta' ELSE 'propuesta_duplicada' END,
    jsonb_build_object('from_version', p_src.id), NULL, NULL);
  RETURN public.pmo_quote_version_json(v.id);
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_save_draft(p_version_id uuid, p_expected_lock int, p_patch jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v public.pmo_quote_versions%ROWTYPE;
  v_fields jsonb := coalesce(p_patch->'fields', '{}'::jsonb);
  v_general text := nullif(btrim(p_patch->>'reason'), '');
  v_pay_reason text := coalesce(nullif(btrim(p_patch->>'payments_reason'), ''), nullif(btrim(p_patch->>'reason'), ''));
  v_key text;
  v_before jsonb;
  v_after jsonb;
  it jsonb;
  cur public.pmo_quote_items%ROWTYPE;
  v_ids uuid[] := ARRAY[]::uuid[];
  v_id uuid;
  v_reason text;
  v_new jsonb;
  v_old jsonb;
  f text;
  src jsonb;
  v_row uuid;
  res jsonb;
  v_target jsonb;
  v_found boolean;
  v_val_fields text[] := ARRAY['chapter', 'item_key', 'description', 'unit', 'quantity', 'unit_price', 'is_global', 'global_amount_cents'];
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO v FROM public.pmo_quote_versions WHERE id = p_version_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tienes acceso a ella' USING ERRCODE = '42501'; END IF;
  PERFORM public.pmo_quote_require_lead(v.lead_id, true);
  IF v.status NOT IN ('borrador', 'candidata') THEN RAISE EXCEPTION 'Solo se edita un borrador; esta versión está %', v.status; END IF;
  IF v.lock_version IS DISTINCT FROM p_expected_lock THEN
    RAISE EXCEPTION 'Otra persona guardó cambios en esta propuesta (versión % del borrador). Recarga para verlos', v.lock_version
      USING ERRCODE = 'PT409';
  END IF;

  -- Encabezado, condiciones e impuestos.
  FOR v_key IN SELECT jsonb_object_keys(v_fields) LOOP
    IF v_key NOT IN ('issuer', 'client', 'project', 'architect', 'scope', 'notes', 'payments', 'conditions', 'issue_date',
                     'tax_rate', 'adjustment_cents', 'adjustment_reason') THEN
      RAISE EXCEPTION 'Campo no permitido: %', v_key;
    END IF;
    v_after := v_fields->v_key;
    IF v_key = 'tax_rate' THEN
      v_after := to_jsonb(public.pmo_quote_decimal(v_after #>> '{}', 'Tasa de IVA'));
    ELSIF v_key = 'adjustment_cents' THEN
      v_after := to_jsonb(coalesce(public.pmo_quote_cents(v_after #>> '{}', 'Ajuste'), 0));
      IF abs((v_after #>> '{}')::bigint) > 1 THEN RAISE EXCEPTION 'El ajuste de conciliación admite máximo un centavo'; END IF;
    ELSIF v_key = 'payments' THEN
      v_after := public.pmo_quote_payments_norm(v_after);
      -- Distinto de lo que dice la estimación: exige motivo (volver a lo original no lo exige).
      IF v_after IS DISTINCT FROM public.pmo_quote_payments_norm(v.payments)
         AND v_after IS DISTINCT FROM coalesce(v.printed->'payments', '[]'::jsonb) AND v_pay_reason IS NULL THEN
        RAISE EXCEPTION 'Indica el motivo del cambio en las condiciones de pago: difieren de las de la estimación';
      END IF;
    ELSIF v_key = 'notes' AND jsonb_typeof(v_after) <> 'array' THEN
      RAISE EXCEPTION 'El campo % debe ser una lista', v_key;
    ELSIF v_key IN ('issuer', 'client', 'project', 'architect', 'conditions') AND jsonb_typeof(v_after) <> 'object' THEN
      RAISE EXCEPTION 'El campo % debe ser un objeto', v_key;
    END IF;
    v_before := to_jsonb(v)->v_key;
    IF v_key = 'payments' THEN v_before := public.pmo_quote_payments_norm(v_before); END IF;
    IF v_before IS DISTINCT FROM v_after THEN
      v := jsonb_populate_record(v, jsonb_build_object(v_key, v_after));
      PERFORM public.pmo_quote_audit_add(v.lead_id, v.quote_id, v.id, NULL, 'version', v.id::text, v_key, 'editado',
        v_before, v_after, CASE WHEN v_key = 'payments' THEN v_pay_reason
                                ELSE coalesce(nullif(btrim(v_fields->>'adjustment_reason'), ''), v_general) END);
    END IF;
  END LOOP;
  UPDATE public.pmo_quote_versions SET issuer = v.issuer, client = v.client, project = v.project, architect = v.architect,
    scope = v.scope, notes = v.notes, payments = v.payments, conditions = v.conditions, issue_date = v.issue_date,
    tax_rate = v.tax_rate, adjustment_cents = v.adjustment_cents, adjustment_reason = nullif(btrim(v.adjustment_reason), '')
  WHERE id = v.id;

  -- Partidas: lista completa en el orden final.
  IF p_patch ? 'items' THEN
    IF jsonb_typeof(p_patch->'items') <> 'array' THEN RAISE EXCEPTION 'Lista de partidas inválida'; END IF;
    IF jsonb_array_length(p_patch->'items') > (public.pmo_quote_limits()->>'max_items')::int THEN
      RAISE EXCEPTION 'La propuesta excede el máximo de partidas comprobado';
    END IF;
    FOR it IN SELECT value FROM jsonb_array_elements(p_patch->'items') LOOP
      v_id := (it->>'id')::uuid;
      IF v_id IS NULL OR v_id = ANY (v_ids) THEN RAISE EXCEPTION 'Partida sin identificador o repetida'; END IF;
      v_ids := v_ids || v_id;
      v_reason := coalesce(nullif(btrim(it->>'reason'), ''), v_general);
      SELECT * INTO cur FROM public.pmo_quote_items WHERE id = v_id AND version_id = v.id;
      IF FOUND THEN
        v_old := to_jsonb(cur);
        v_new := v_old || jsonb_build_object(
          'position', (it->>'position')::int, 'chapter', nullif(it->>'chapter', ''), 'item_key', nullif(it->>'item_key', ''),
          'description', coalesce(it->>'description', ''), 'unit', nullif(it->>'unit', ''),
          'quantity', public.pmo_quote_decimal(it->>'quantity', 'Cantidad'),
          'unit_price', public.pmo_quote_decimal(it->>'unit_price', 'Precio unitario'),
          'is_global', coalesce((it->>'is_global')::boolean, false),
          'global_amount_cents', public.pmo_quote_cents(it->>'global_amount_cents', 'Importe global'),
          'status', coalesce(it->>'status', cur.status), 'page', (it->>'page')::int,
          'manual_reason', nullif(btrim(it->>'manual_reason'), ''),
          'additional', CASE WHEN it ? 'additional' THEN coalesce((it->>'additional')::boolean, false) ELSE cur.additional END);
        IF (v_new->>'additional')::boolean AND cur.origin <> 'manual' THEN
          RAISE EXCEPTION 'Solo una partida manual puede ser un concepto adicional';
        END IF;
        IF (v_new->>'additional')::boolean AND coalesce(btrim(v_new->>'manual_reason'), '') = '' THEN
          RAISE EXCEPTION 'Escribe la justificación del concepto adicional (partida %)', cur.position;
        END IF;
        IF cur.status = 'incluida' AND v_new->>'status' = 'excluida' AND v_reason IS NULL THEN
          RAISE EXCEPTION 'Escribe el motivo para descartar la partida %', coalesce(cur.item_key, cur.position::text);
        END IF;
        FOREACH f IN ARRAY v_val_fields || ARRAY['position', 'status', 'page', 'manual_reason', 'additional'] LOOP
          IF v_old->f IS DISTINCT FROM v_new->f
             AND NOT (f IN ('quantity', 'unit_price') AND (v_old->>f)::numeric IS NOT DISTINCT FROM (v_new->>f)::numeric) THEN
            -- Ajustar un valor leído del documento exige motivo; reordenar no.
            IF f = ANY (v_val_fields) AND cur.origin = 'extraida' AND v_reason IS NULL
               AND (cur.extracted ? f) AND (cur.extracted->>f) IS DISTINCT FROM (v_new->>f)
               AND NOT (f IN ('quantity', 'unit_price') AND (cur.extracted->>f)::numeric IS NOT DISTINCT FROM (v_new->>f)::numeric) THEN
              RAISE EXCEPTION 'Escribe el motivo para ajustar «%» de la partida %', f, coalesce(cur.item_key, cur.position::text);
            END IF;
            PERFORM public.pmo_quote_audit_add(v.lead_id, v.quote_id, v.id, NULL, 'item', v_id::text, f, 'editado',
              v_old->f, v_new->f, v_reason);
          END IF;
        END LOOP;
        UPDATE public.pmo_quote_items SET position = (v_new->>'position')::int, chapter = v_new->>'chapter',
          item_key = v_new->>'item_key', description = v_new->>'description', unit = v_new->>'unit',
          quantity = (v_new->>'quantity')::numeric, unit_price = (v_new->>'unit_price')::numeric,
          is_global = (v_new->>'is_global')::boolean, global_amount_cents = (v_new->>'global_amount_cents')::bigint,
          status = v_new->>'status', page = (v_new->>'page')::int, manual_reason = v_new->>'manual_reason',
          additional = (v_new->>'additional')::boolean,
          evidence = CASE WHEN cur.origin = 'extraida' THEN cur.evidence ELSE coalesce(it->'evidence', cur.evidence) END,
          updated_at = now()
        WHERE id = v_id;
      ELSE
        IF coalesce(it->>'origin', 'manual') NOT IN ('manual', 'division') THEN
          RAISE EXCEPTION 'Una partida nueva solo puede ser manual o resultado de una división';
        END IF;
        IF it->>'origin' = 'division' AND jsonb_array_length(coalesce(it->'sources', '[]'::jsonb)) = 0 THEN
          RAISE EXCEPTION 'Una partida dividida conserva la referencia a su fila de origen';
        END IF;
        IF coalesce((it->>'additional')::boolean, false) AND (coalesce(it->>'origin', 'manual') <> 'manual' OR coalesce(btrim(it->>'manual_reason'), '') = '') THEN
          RAISE EXCEPTION 'Un concepto adicional es una partida manual y requiere su justificación';
        END IF;
        IF coalesce(it->>'origin', 'manual') = 'manual' AND NOT coalesce((it->>'additional')::boolean, false) AND (it->>'page') IS NULL AND coalesce(btrim(it->>'manual_reason'), '') = '' THEN
          RAISE EXCEPTION 'Una partida manual requiere la página del documento o una justificación';
        END IF;
        PERFORM public.pmo_quote_insert_items(v, jsonb_build_array(it - 'sources' - 'extracted' - 'incidents'
          || jsonb_build_object('origin', coalesce(it->>'origin', 'manual'), 'source_amount_cents', NULL)), 'manual');
        PERFORM public.pmo_quote_audit_add(v.lead_id, v.quote_id, v.id, NULL, 'item', v_id::text, NULL, 'agregada', NULL,
          it - 'evidence', coalesce(nullif(btrim(it->>'manual_reason'), ''), v_reason));
      END IF;
      -- Origen: se reemplaza el conjunto cuando viene en el cambio (uniones y divisiones).
      IF it ? 'sources' THEN
        DELETE FROM public.pmo_quote_item_sources WHERE item_id = v_id;
        FOR src IN SELECT value FROM jsonb_array_elements(it->'sources') LOOP
          SELECT s.id INTO v_row FROM public.pmo_quote_source_rows s
          WHERE s.id = (src->>'source_row_id')::uuid AND s.lead_id = v.lead_id;
          IF v_row IS NULL THEN RAISE EXCEPTION 'La fila de origen no pertenece a este proyecto'; END IF;
          INSERT INTO public.pmo_quote_item_sources (item_id, source_row_id, lead_id, role)
          VALUES (v_id, v_row, v.lead_id, coalesce(src->>'role', 'principal'))
          ON CONFLICT (item_id, source_row_id) DO UPDATE SET role = EXCLUDED.role;
        END LOOP;
      END IF;
    END LOOP;

    FOR cur IN SELECT * FROM public.pmo_quote_items WHERE version_id = v.id AND NOT (id = ANY (v_ids)) LOOP
      IF cur.origin = 'extraida' AND EXISTS (
        SELECT 1 FROM public.pmo_quote_item_sources s WHERE s.item_id = cur.id
          AND NOT EXISTS (SELECT 1 FROM public.pmo_quote_item_sources s2
                          WHERE s2.source_row_id = s.source_row_id AND s2.item_id <> cur.id AND s2.item_id = ANY (v_ids))) THEN
        RAISE EXCEPTION 'La partida % viene del documento: exclúyela con motivo o únela a otra en lugar de borrarla',
          coalesce(cur.item_key, cur.position::text);
      END IF;
      PERFORM public.pmo_quote_audit_add(v.lead_id, v.quote_id, v.id, NULL, 'item', cur.id::text, NULL,
        CASE WHEN cur.origin = 'extraida' THEN 'unida' ELSE 'eliminada' END, to_jsonb(cur) - 'evidence', NULL, v_general);
      DELETE FROM public.pmo_quote_items WHERE id = cur.id;
    END LOOP;
  END IF;

  -- Recalcula antes: las incidencias guardadas antes de esta versión no traen firma y la nota se reabriría.
  PERFORM public.pmo_quote_refresh(v.id);

  -- Resoluciones de incidencias, con texto verificable.
  FOR res IN SELECT value FROM jsonb_array_elements(coalesce(p_patch->'resolutions', '[]'::jsonb)) LOOP
    IF length(coalesce(btrim(res->>'resolution'), '')) < 3 THEN RAISE EXCEPTION 'Describe cómo se resolvió la incidencia'; END IF;
    v_found := false;
    IF res->>'item_id' IS NOT NULL THEN
      SELECT * INTO cur FROM public.pmo_quote_items WHERE id = (res->>'item_id')::uuid AND version_id = v.id;
      IF FOUND THEN
        SELECT value INTO v_target FROM jsonb_array_elements(cur.incidents) WHERE value->>'id' = res->>'incident_id';
        IF v_target IS NOT NULL AND v_target->>'id' <> 'amount' THEN
          v_found := true;
          UPDATE public.pmo_quote_items SET incidents = (
            SELECT jsonb_agg(CASE WHEN e->>'id' = res->>'incident_id' THEN e || jsonb_build_object('status', 'resuelta',
              'resolution', btrim(res->>'resolution'), 'resolved_by', auth.uid(), 'resolved_at', now()) ELSE e END)
            FROM jsonb_array_elements(cur.incidents) e) WHERE id = cur.id;
        END IF;
      END IF;
    ELSE
      SELECT value INTO v_target FROM jsonb_array_elements((SELECT incidents FROM public.pmo_quote_versions WHERE id = v.id))
      WHERE value->>'id' = res->>'incident_id';
      -- La conciliación con lo impreso se puede resolver con una nota; el resto de las calculadas se corrige en los datos.
      IF v_target IS NOT NULL AND v_target->>'id' NOT IN ('adj_reason', 'tax_rate', 'no_items', 'pagos') THEN
        v_found := true;
        IF v_target->>'id' IN ('reconcile', 'fiscal_tax', 'fiscal_total') AND length(btrim(res->>'resolution')) < 10 THEN
          RAISE EXCEPTION 'Explica por qué la diferencia es correcta (mínimo 10 caracteres)';
        END IF;
        UPDATE public.pmo_quote_versions SET incidents = (
          SELECT jsonb_agg(CASE WHEN e->>'id' = res->>'incident_id' THEN e || jsonb_build_object('status', 'resuelta',
            'resolution', btrim(res->>'resolution'), 'resolved_by', auth.uid(), 'resolved_at', now()) ELSE e END)
          FROM jsonb_array_elements(incidents) e) WHERE id = v.id;
      END IF;
    END IF;
    IF NOT v_found THEN RAISE EXCEPTION 'La incidencia % no existe o se resuelve corrigiendo los datos', res->>'incident_id'; END IF;
    PERFORM public.pmo_quote_audit_add(v.lead_id, v.quote_id, v.id, NULL, 'incident', coalesce(res->>'item_id', '') || ':' || (res->>'incident_id'),
      'status', 'resuelta', v_target, NULL, res->>'resolution');
  END LOOP;

  PERFORM public.pmo_quote_refresh(v.id);
  UPDATE public.pmo_quote_versions SET lock_version = lock_version + 1, updated_at = now() WHERE id = v.id;
  RETURN public.pmo_quote_version_json(v.id);
END $$;
