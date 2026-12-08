-- Cotizaciones de proyectos PMO (ET v1.2): cargas, extracción por página, revisión, conciliación, folio PMO y emisión.
-- ADITIVA y repetible. No modifica leads, quotes, quote_folio_series, rentals ni inventario.
-- No invoca create_quote, next_quote_folio ni transition_quote_with_budget.
-- El PDF original NUNCA llega aquí: solo texto, coordenadas y datos estructurados. Storage guarda solo el PDF emitido.
-- Reversión: supabase/rollbacks/20261208000000_drop_pmo_quotes.sql
-- Activación, permisos y decisiones abiertas: docs/cotizaciones-pmo.md
--
-- Modelo de escritura: las funciones son SECURITY INVOKER (aplican la RLS del expediente del usuario).
-- Las tablas tienen políticas de escritura por expediente, pero un candado rechaza cualquier escritura de
-- authenticated/anon que no venga de una función pmo_quote_* (bandera local de transacción pmo_quote.rpc).
-- PostgREST no expone set_config, así que un cliente no puede activar la bandera por su cuenta.

BEGIN;

/* ───────────────────────── Verificación previa ───────────────────────── */
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(c, ', ') INTO v_missing
  FROM unnest(ARRAY['id', 'pmo_stage', 'is_archived']) AS c
  WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns i
                    WHERE i.table_schema = 'public' AND i.table_name = 'leads' AND i.column_name = c);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'Esquema incompatible: faltan columnas en public.leads: %. Aplica primero las migraciones de PMO', v_missing;
  END IF;
  IF to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION 'Falta auth.uid(): esta migración es para Supabase';
  END IF;
END $$;

/* ───────────────────────── Configuración ───────────────────────── */

-- Capacidad publicada. Valores provisionales hasta medir en staging (docs/cotizaciones-pmo.md §Límites).
CREATE OR REPLACE FUNCTION public.pmo_quote_limits()
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'max_bytes', 52428800,        -- 50 MiB
    'max_pages', 200,
    'max_items', 5000,
    'max_rows_per_page', 600,
    'max_page_text', 200000,
    'batch_pages', 5,
    'lease_seconds', 120,
    'max_page_ms', 15000,
    -- Diferencia con lo impreso (subtotal, IVA, total) que no bloquea la emisión: decisión de Raúl del 2026-12-08.
    'reconcile_tolerance_cents', 10,
    'template_id', 'pmo-quote-v1'
  )
$$;

/* ───────────────────────── Tablas ───────────────────────── */

CREATE TABLE IF NOT EXISTS public.pmo_quote_series (
  id          text PRIMARY KEY DEFAULT 'pmo' CHECK (id = 'pmo'),
  prefix      text NOT NULL DEFAULT 'PMO-' CHECK (prefix ~ '^[A-Z0-9-]{1,12}$'),
  padding     int  NOT NULL DEFAULT 6 CHECK (padding BETWEEN 1 AND 12),
  next_number bigint NOT NULL DEFAULT 1 CHECK (next_number >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.pmo_quote_series (id) VALUES ('pmo') ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.pmo_quote_imports (
  id               uuid PRIMARY KEY,
  lead_id          uuid NOT NULL REFERENCES public.leads(id),
  file_name        text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  file_size        bigint NOT NULL CHECK (file_size >= 0),
  file_sha256      text CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  page_count       int CHECK (page_count >= 0),
  status           text NOT NULL DEFAULT 'iniciada'
                   CHECK (status IN ('iniciada', 'en_proceso', 'parcial', 'fallida', 'cancelada', 'completada')),
  error_code       text,
  error_detail     text CHECK (length(error_detail) <= 2000),
  parser_version   text NOT NULL CHECK (length(parser_version) <= 80),
  detected         jsonb NOT NULL DEFAULT '{}'::jsonb,
  association_confirmed_by uuid,
  association_confirmed_at timestamptz,
  current_run_id   uuid,
  created_by       uuid NOT NULL DEFAULT auth.uid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_progress_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  UNIQUE (id, lead_id)
);
CREATE INDEX IF NOT EXISTS pmo_quote_imports_lead_created ON public.pmo_quote_imports (lead_id, created_at DESC);
-- No única: dos cargas intencionales del mismo archivo quedan distinguibles.
CREATE INDEX IF NOT EXISTS pmo_quote_imports_lead_hash ON public.pmo_quote_imports (lead_id, file_sha256);

CREATE TABLE IF NOT EXISTS public.pmo_quote_runs (
  id                uuid PRIMARY KEY,
  import_id         uuid NOT NULL,
  lead_id           uuid NOT NULL,
  extractor_version text NOT NULL CHECK (length(extractor_version) <= 80),
  status            text NOT NULL DEFAULT 'en_proceso'
                    CHECK (status IN ('en_proceso', 'parcial', 'completada', 'fallida', 'cancelada')),
  page_count        int NOT NULL CHECK (page_count >= 1),
  error             text CHECK (length(error) <= 2000),
  created_by        uuid NOT NULL DEFAULT auth.uid(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  lease_expires_at  timestamptz,
  closed_at         timestamptz,
  UNIQUE (id, lead_id),
  FOREIGN KEY (import_id, lead_id) REFERENCES public.pmo_quote_imports (id, lead_id)
);
CREATE INDEX IF NOT EXISTS pmo_quote_runs_import ON public.pmo_quote_runs (import_id, created_at);

CREATE TABLE IF NOT EXISTS public.pmo_quote_pages (
  run_id         uuid NOT NULL,
  lead_id        uuid NOT NULL,
  page_number    int NOT NULL CHECK (page_number >= 1),
  width          numeric CHECK (width > 0),
  height         numeric CHECK (height > 0),
  rotation       int NOT NULL DEFAULT 0 CHECK (rotation IN (0, 90, 180, 270)),
  text           text NOT NULL DEFAULT '',
  blocks         jsonb NOT NULL DEFAULT '[]'::jsonb,
  method         text NOT NULL CHECK (method IN ('texto', 'captura_manual', 'sin_lectura')),
  status         text NOT NULL CHECK (status IN ('guardada', 'fallida', 'pendiente_captura')),
  classification text NOT NULL
                 CHECK (classification IN ('tabla', 'resumen', 'mixta', 'anexo', 'portada', 'vacia', 'escaneo', 'ilegible')),
  classification_reason text,
  warnings       jsonb NOT NULL DEFAULT '[]'::jsonb,
  checkpoint     jsonb NOT NULL DEFAULT '{}'::jsonb,
  batch_id       uuid NOT NULL,
  error          text CHECK (length(error) <= 2000),
  saved_by       uuid DEFAULT auth.uid(),
  saved_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, page_number),
  FOREIGN KEY (run_id, lead_id) REFERENCES public.pmo_quote_runs (id, lead_id)
);
CREATE INDEX IF NOT EXISTS pmo_quote_pages_batch ON public.pmo_quote_pages (run_id, batch_id);

CREATE TABLE IF NOT EXISTS public.pmo_quote_source_rows (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          uuid NOT NULL,
  lead_id         uuid NOT NULL,
  page_number     int NOT NULL,
  source_key      text NOT NULL CHECK (length(source_key) <= 80),
  kind            text NOT NULL CHECK (kind IN ('capitulo', 'partida', 'continuacion', 'subtotal', 'arrastre',
                                               'total', 'nota', 'encabezado', 'rechazada')),
  position        bigint NOT NULL,
  columns         jsonb NOT NULL DEFAULT '{}'::jsonb,
  normalized      jsonb NOT NULL DEFAULT '{}'::jsonb,
  evidence        jsonb NOT NULL DEFAULT '[]'::jsonb,
  incidents       jsonb NOT NULL DEFAULT '[]'::jsonb,
  rejected_reason text,
  UNIQUE (run_id, source_key),
  UNIQUE (id, lead_id),
  FOREIGN KEY (run_id, page_number) REFERENCES public.pmo_quote_pages (run_id, page_number),
  FOREIGN KEY (run_id, lead_id) REFERENCES public.pmo_quote_runs (id, lead_id)
);
CREATE INDEX IF NOT EXISTS pmo_quote_source_rows_order ON public.pmo_quote_source_rows (run_id, position);

CREATE TABLE IF NOT EXISTS public.pmo_quotes (
  id               uuid PRIMARY KEY,
  lead_id          uuid NOT NULL REFERENCES public.leads(id),
  folio            text UNIQUE,
  origin_import_id uuid,
  created_by       uuid NOT NULL DEFAULT auth.uid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, lead_id),
  FOREIGN KEY (origin_import_id, lead_id) REFERENCES public.pmo_quote_imports (id, lead_id)
);
CREATE INDEX IF NOT EXISTS pmo_quotes_lead ON public.pmo_quotes (lead_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.pmo_quote_versions (
  id                  uuid PRIMARY KEY,
  quote_id            uuid NOT NULL,
  lead_id             uuid NOT NULL,
  seq                 int NOT NULL CHECK (seq >= 1),
  revision            int CHECK (revision >= 1),
  status              text NOT NULL CHECK (status IN ('borrador', 'candidata', 'descartada', 'pdf_pendiente', 'emitida')),
  import_id           uuid,
  run_id              uuid,
  based_on_version_id uuid REFERENCES public.pmo_quote_versions(id),
  lock_version        int NOT NULL DEFAULT 1,
  currency            text NOT NULL DEFAULT 'MXN' CHECK (currency = 'MXN'),
  issuer              jsonb NOT NULL DEFAULT '{}'::jsonb,
  client              jsonb NOT NULL DEFAULT '{}'::jsonb,
  project             jsonb NOT NULL DEFAULT '{}'::jsonb,
  architect           jsonb NOT NULL DEFAULT '{}'::jsonb,
  scope               text NOT NULL DEFAULT '' CHECK (length(scope) <= 50000),
  notes               jsonb NOT NULL DEFAULT '[]'::jsonb,
  payments            jsonb NOT NULL DEFAULT '[]'::jsonb,
  conditions          jsonb NOT NULL DEFAULT '{}'::jsonb,
  issue_date          date,
  printed             jsonb NOT NULL DEFAULT '{}'::jsonb,
  tax_rate            numeric CHECK (tax_rate >= 0 AND tax_rate < 0.5),
  adjustment_cents    bigint NOT NULL DEFAULT 0 CHECK (adjustment_cents BETWEEN -1 AND 1),
  adjustment_reason   text,
  items_subtotal_cents    bigint,
  approved_subtotal_cents bigint,
  tax_cents           bigint,
  total_cents         bigint,
  incidents           jsonb NOT NULL DEFAULT '[]'::jsonb,
  operation_id        uuid UNIQUE,
  issue_operation_id  uuid UNIQUE,
  template_id         text,
  pdf_path            text UNIQUE,
  pdf_sha256          text CHECK (pdf_sha256 ~ '^[0-9a-f]{64}$'),
  pdf_bytes           bigint,
  issued_at           timestamptz,
  issued_by           uuid,
  completed_at        timestamptz,
  created_by          uuid NOT NULL DEFAULT auth.uid(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, lead_id),
  UNIQUE (quote_id, seq),
  FOREIGN KEY (quote_id, lead_id) REFERENCES public.pmo_quotes (id, lead_id),
  FOREIGN KEY (import_id, lead_id) REFERENCES public.pmo_quote_imports (id, lead_id),
  FOREIGN KEY (run_id, lead_id) REFERENCES public.pmo_quote_runs (id, lead_id),
  CHECK (adjustment_cents = 0 OR coalesce(btrim(adjustment_reason), '') <> '' OR status IN ('borrador', 'candidata', 'descartada')),
  CHECK ((revision IS NULL) = (status IN ('borrador', 'candidata', 'descartada'))),
  CHECK (status <> 'emitida' OR (pdf_path IS NOT NULL AND pdf_sha256 IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS pmo_quote_versions_revision ON public.pmo_quote_versions (quote_id, revision) WHERE revision IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pmo_quote_versions_one_draft ON public.pmo_quote_versions (quote_id) WHERE status = 'borrador';
CREATE UNIQUE INDEX IF NOT EXISTS pmo_quote_versions_one_candidate ON public.pmo_quote_versions (quote_id) WHERE status = 'candidata';
CREATE UNIQUE INDEX IF NOT EXISTS pmo_quote_versions_one_pending ON public.pmo_quote_versions (quote_id) WHERE status = 'pdf_pendiente';
CREATE INDEX IF NOT EXISTS pmo_quote_versions_lead ON public.pmo_quote_versions (lead_id, created_at DESC);
CREATE INDEX IF NOT EXISTS pmo_quote_versions_run ON public.pmo_quote_versions (run_id);

CREATE TABLE IF NOT EXISTS public.pmo_quote_items (
  id                   uuid PRIMARY KEY,
  version_id           uuid NOT NULL,
  lead_id              uuid NOT NULL,
  position             int NOT NULL CHECK (position >= 1),
  chapter              text CHECK (length(chapter) <= 500),
  item_key             text CHECK (length(item_key) <= 80),
  description          text NOT NULL DEFAULT '' CHECK (length(description) <= 50000),
  unit                 text CHECK (length(unit) <= 80),
  quantity             numeric CHECK (quantity > 0),
  unit_price           numeric CHECK (unit_price >= 0),
  source_amount_cents  bigint,
  is_global            boolean NOT NULL DEFAULT false,
  global_amount_cents  bigint CHECK (global_amount_cents >= 0),
  approved_amount_cents bigint,
  status               text NOT NULL DEFAULT 'incluida' CHECK (status IN ('incluida', 'excluida')),
  origin               text NOT NULL CHECK (origin IN ('extraida', 'manual', 'division')),
  page                 int,
  evidence             jsonb NOT NULL DEFAULT '[]'::jsonb,
  incidents            jsonb NOT NULL DEFAULT '[]'::jsonb,
  extracted            jsonb NOT NULL DEFAULT '{}'::jsonb,
  manual_reason        text,
  created_by           uuid NOT NULL DEFAULT auth.uid(),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, lead_id),
  CONSTRAINT pmo_quote_items_position UNIQUE (version_id, position) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (version_id, lead_id) REFERENCES public.pmo_quote_versions (id, lead_id),
  CHECK (NOT is_global OR global_amount_cents IS NOT NULL),
  CHECK (origin <> 'manual' OR page IS NOT NULL OR coalesce(btrim(manual_reason), '') <> '')
);

CREATE TABLE IF NOT EXISTS public.pmo_quote_item_sources (
  item_id       uuid NOT NULL,
  source_row_id uuid NOT NULL,
  lead_id       uuid NOT NULL,
  role          text NOT NULL CHECK (role IN ('principal', 'continuacion', 'union', 'division')),
  PRIMARY KEY (item_id, source_row_id),
  FOREIGN KEY (item_id, lead_id) REFERENCES public.pmo_quote_items (id, lead_id) ON DELETE CASCADE,
  FOREIGN KEY (source_row_id, lead_id) REFERENCES public.pmo_quote_source_rows (id, lead_id)
);
CREATE INDEX IF NOT EXISTS pmo_quote_item_sources_row ON public.pmo_quote_item_sources (source_row_id);

CREATE TABLE IF NOT EXISTS public.pmo_quote_audit (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lead_id    uuid NOT NULL REFERENCES public.leads(id),
  quote_id   uuid,
  version_id uuid,
  import_id  uuid,
  entity     text NOT NULL,
  entity_id  text,
  field      text,
  action     text NOT NULL,
  before     jsonb,
  after      jsonb,
  reason     text,
  actor      uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pmo_quote_audit_version ON public.pmo_quote_audit (version_id, id);
CREATE INDEX IF NOT EXISTS pmo_quote_audit_lead ON public.pmo_quote_audit (lead_id, id);

CREATE TABLE IF NOT EXISTS public.pmo_quote_jobs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id       uuid NOT NULL UNIQUE,
  lead_id          uuid NOT NULL,
  status           text NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'procesando', 'completado', 'fallido')),
  attempts         int NOT NULL DEFAULT 0,
  max_attempts     int NOT NULL DEFAULT 8,
  locked_by        text,
  lease_expires_at timestamptz,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_error       text,
  template_id      text NOT NULL,
  output_path      text NOT NULL UNIQUE,
  output_sha256    text CHECK (output_sha256 ~ '^[0-9a-f]{64}$'),
  output_bytes     bigint,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  FOREIGN KEY (version_id, lead_id) REFERENCES public.pmo_quote_versions (id, lead_id)
);
CREATE INDEX IF NOT EXISTS pmo_quote_jobs_queue ON public.pmo_quote_jobs (status, next_attempt_at);

/* ───────────────────────── Candados ───────────────────────── */

CREATE OR REPLACE FUNCTION public.pmo_quote_guard_direct_write()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') AND current_setting('pmo_quote.rpc', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'Las propuestas de proyecto solo se modifican con sus funciones' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END $$;

-- Por sentencia: rechaza aunque la RLS oculte todas las filas (una escritura directa nunca pasa en silencio).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pmo_quote_series', 'pmo_quote_imports', 'pmo_quote_runs', 'pmo_quote_pages',
    'pmo_quote_source_rows', 'pmo_quotes', 'pmo_quote_versions', 'pmo_quote_items', 'pmo_quote_item_sources',
    'pmo_quote_audit', 'pmo_quote_jobs'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_direct_write', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON public.%I
      FOR EACH STATEMENT EXECUTE FUNCTION public.pmo_quote_guard_direct_write()', t || '_direct_write', t);
  END LOOP;
END $$;

-- Reglas que valen para cualquier ruta, incluidas las funciones y el editor SQL.
CREATE OR REPLACE FUNCTION public.pmo_quote_guard_rules()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_status text;
  v_frozen text[] := ARRAY['status', 'pdf_path', 'pdf_sha256', 'pdf_bytes', 'completed_at', 'template_id', 'updated_at'];
BEGIN
  CASE TG_TABLE_NAME
  WHEN 'pmo_quote_audit' THEN
    RAISE EXCEPTION 'La bitácora de propuestas solo admite anexar';
  WHEN 'pmo_quote_series' THEN
    IF TG_OP = 'DELETE' OR NEW.next_number < OLD.next_number OR NEW.prefix IS DISTINCT FROM OLD.prefix AND OLD.next_number > 1 THEN
      RAISE EXCEPTION 'La serie PMO solo avanza; un folio reservado nunca vuelve a asignarse';
    END IF;
  WHEN 'pmo_quotes' THEN
    IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Las propuestas no se eliminan'; END IF;
    IF OLD.folio IS NOT NULL AND NEW.folio IS DISTINCT FROM OLD.folio OR NEW.lead_id IS DISTINCT FROM OLD.lead_id THEN
      RAISE EXCEPTION 'El folio y el proyecto de una propuesta no cambian';
    END IF;
  WHEN 'pmo_quote_versions' THEN
    IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Las versiones no se eliminan'; END IF;
    IF OLD.status IN ('emitida', 'descartada') THEN
      RAISE EXCEPTION 'Una versión % no se modifica', OLD.status;
    END IF;
    IF OLD.status = 'pdf_pendiente' THEN
      IF NEW.status NOT IN ('pdf_pendiente', 'emitida') OR (to_jsonb(OLD) - v_frozen) IS DISTINCT FROM (to_jsonb(NEW) - v_frozen) THEN
        RAISE EXCEPTION 'La versión emitida está congelada; para cambiarla abre una revisión';
      END IF;
    END IF;
  WHEN 'pmo_quote_items' THEN
    SELECT v.status INTO v_status FROM public.pmo_quote_versions v
    WHERE v.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.version_id ELSE NEW.version_id END;
    IF v_status NOT IN ('borrador', 'candidata') THEN
      RAISE EXCEPTION 'Las partidas de una versión % no se modifican', v_status;
    END IF;
    IF TG_OP = 'UPDATE' AND (NEW.version_id IS DISTINCT FROM OLD.version_id OR NEW.extracted IS DISTINCT FROM OLD.extracted
        OR NEW.origin IS DISTINCT FROM OLD.origin) THEN
      RAISE EXCEPTION 'El valor extraído y el origen de una partida no se reescriben';
    END IF;
  WHEN 'pmo_quote_item_sources' THEN
    SELECT v.status INTO v_status FROM public.pmo_quote_items i JOIN public.pmo_quote_versions v ON v.id = i.version_id
    WHERE i.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.item_id ELSE NEW.item_id END;
    IF v_status IS NOT NULL AND v_status NOT IN ('borrador', 'candidata') THEN
      RAISE EXCEPTION 'El origen de las partidas emitidas no se modifica';
    END IF;
  WHEN 'pmo_quote_source_rows' THEN
    RAISE EXCEPTION 'El contenido extraído de una página no se reescribe ni se borra';
  WHEN 'pmo_quote_pages' THEN
    IF TG_OP = 'DELETE' OR OLD.status <> 'fallida' THEN
      RAISE EXCEPTION 'Una página guardada no se reescribe; solo se reintenta una página fallida';
    END IF;
  WHEN 'pmo_quote_imports', 'pmo_quote_runs', 'pmo_quote_jobs' THEN
    IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'El historial de cargas y emisiones no se elimina'; END IF;
  END CASE;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pmo_quote_series', 'pmo_quote_imports', 'pmo_quote_runs', 'pmo_quote_jobs', 'pmo_quotes',
    'pmo_quote_versions', 'pmo_quote_items', 'pmo_quote_item_sources'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_rules', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON public.%I
      FOR EACH ROW EXECUTE FUNCTION public.pmo_quote_guard_rules()', t || '_rules', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['pmo_quote_audit', 'pmo_quote_source_rows', 'pmo_quote_pages'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_rules', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON public.%I
      FOR EACH ROW EXECUTE FUNCTION public.pmo_quote_guard_rules()', t || '_rules', t);
  END LOOP;
  -- Las partidas también se validan al insertar (versión abierta).
  DROP TRIGGER IF EXISTS pmo_quote_items_rules_insert ON public.pmo_quote_items;
  CREATE TRIGGER pmo_quote_items_rules_insert BEFORE INSERT ON public.pmo_quote_items
    FOR EACH ROW EXECUTE FUNCTION public.pmo_quote_guard_rules();
  DROP TRIGGER IF EXISTS pmo_quote_item_sources_rules_insert ON public.pmo_quote_item_sources;
  CREATE TRIGGER pmo_quote_item_sources_rules_insert BEFORE INSERT ON public.pmo_quote_item_sources
    FOR EACH ROW EXECUTE FUNCTION public.pmo_quote_guard_rules();
END $$;

/* ───────────────────────── RLS: heredan el alcance del expediente ───────────────────────── */

DO $$
DECLARE
  t text;
  v_lead text := 'EXISTS (SELECT 1 FROM public.leads l WHERE l.id = lead_id)';
BEGIN
  FOREACH t IN ARRAY ARRAY['pmo_quote_imports', 'pmo_quote_runs', 'pmo_quote_pages', 'pmo_quote_source_rows', 'pmo_quotes',
    'pmo_quote_versions', 'pmo_quote_items', 'pmo_quote_item_sources', 'pmo_quote_audit', 'pmo_quote_jobs'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_select', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_insert', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_update', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_delete', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (%s)', t || '_select', t, v_lead);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK (%s)', t || '_insert', t, v_lead);
    IF t <> 'pmo_quote_audit' THEN
      EXECUTE format('CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated USING (%s) WITH CHECK (%s)', t || '_update', t, v_lead, v_lead);
    END IF;
    IF t IN ('pmo_quote_items', 'pmo_quote_item_sources') THEN
      EXECUTE format('CREATE POLICY %I ON public.%I FOR DELETE TO authenticated USING (%s)', t || '_delete', t, v_lead);
    END IF;
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.%I TO authenticated', t);
  END LOOP;
  ALTER TABLE public.pmo_quote_series ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS pmo_quote_series_select ON public.pmo_quote_series;
  DROP POLICY IF EXISTS pmo_quote_series_update ON public.pmo_quote_series;
  CREATE POLICY pmo_quote_series_select ON public.pmo_quote_series FOR SELECT TO authenticated USING (true);
  CREATE POLICY pmo_quote_series_update ON public.pmo_quote_series FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
  REVOKE ALL ON public.pmo_quote_series FROM PUBLIC, anon;
  GRANT SELECT, UPDATE ON public.pmo_quote_series TO authenticated;
  GRANT DELETE ON public.pmo_quote_items, public.pmo_quote_item_sources TO authenticated;
  REVOKE UPDATE ON public.pmo_quote_audit FROM authenticated;
END $$;

/* ───────────────────────── Utilidades ───────────────────────── */

-- Acceso al expediente evaluado con la RLS de quien llama. Escribir exige poder editar el lead
-- (FOR KEY SHARE aplica la política UPDATE) y que el proyecto esté activo en PMO.
CREATE OR REPLACE FUNCTION public.pmo_quote_require_lead(p_lead_id uuid, p_write boolean)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_stage text;
  v_archived boolean;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada' USING ERRCODE = '42501'; END IF;
  IF p_write THEN
    SELECT l.pmo_stage::text, l.is_archived INTO v_stage, v_archived FROM public.leads l WHERE l.id = p_lead_id FOR KEY SHARE;
  ELSE
    SELECT l.pmo_stage::text, l.is_archived INTO v_stage, v_archived FROM public.leads l WHERE l.id = p_lead_id;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'El proyecto no existe o no tienes acceso a él' USING ERRCODE = '42501'; END IF;
  IF p_write AND (v_stage IS NULL OR coalesce(v_archived, false)) THEN
    RAISE EXCEPTION 'El proyecto debe estar activo en PMO para incorporar o emitir propuestas';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_decimal(p_value text, p_label text)
RETURNS numeric LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
BEGIN
  IF p_value IS NULL OR btrim(p_value) = '' OR p_value = 'null' THEN RETURN NULL; END IF;
  IF p_value !~ '^[0-9]{1,13}(\.[0-9]{1,6})?$' THEN
    RAISE EXCEPTION '% inválido: «%». Usa un número positivo con máximo 6 decimales', p_label, left(p_value, 40);
  END IF;
  RETURN p_value::numeric;
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_cents(p_value text, p_label text)
RETURNS bigint LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
BEGIN
  IF p_value IS NULL OR btrim(p_value) = '' OR p_value = 'null' THEN RETURN NULL; END IF;
  IF p_value !~ '^-?[0-9]{1,15}$' THEN RAISE EXCEPTION '% inválido: «%»', p_label, left(p_value, 40); END IF;
  RETURN p_value::bigint;
END $$;

-- Importe de una partida en centavos: cantidad × unitario redondeado al centavo, mitad hacia arriba.
CREATE OR REPLACE FUNCTION public.pmo_quote_item_amount(p_quantity numeric, p_unit_price numeric, p_is_global boolean, p_global_cents bigint)
RETURNS bigint LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN p_is_global THEN p_global_cents
    WHEN p_quantity IS NULL OR p_unit_price IS NULL THEN NULL
    ELSE round(p_quantity * p_unit_price * 100)::bigint
  END
$$;

CREATE OR REPLACE FUNCTION public.pmo_quote_money(p_cents bigint)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN p_cents IS NULL THEN '—' ELSE
    CASE WHEN p_cents < 0 THEN '-' ELSE '' END || '$' || to_char(abs(p_cents) / 100, 'FM999,999,999,999,990')
    || '.' || lpad((abs(p_cents) % 100)::text, 2, '0') END
$$;

CREATE OR REPLACE FUNCTION public.pmo_quote_audit_add(
  p_lead uuid, p_quote uuid, p_version uuid, p_import uuid, p_entity text, p_entity_id text, p_field text,
  p_action text, p_before jsonb, p_after jsonb, p_reason text
) RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  INSERT INTO public.pmo_quote_audit (lead_id, quote_id, version_id, import_id, entity, entity_id, field, action, before, after, reason)
  VALUES (p_lead, p_quote, p_version, p_import, p_entity, p_entity_id, p_field, p_action, p_before, p_after, nullif(btrim(p_reason), ''))
$$;

-- Incidencias que calcula el servidor en cada partida. Conserva las resoluciones mientras no cambien los valores.
CREATE OR REPLACE FUNCTION public.pmo_quote_item_incidents(
  p_existing jsonb, p_quantity numeric, p_unit_price numeric, p_source_cents bigint,
  p_is_global boolean, p_global_cents bigint, p_status text
) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  v_base jsonb := '[]'::jsonb;
  v_prev jsonb;
  v_computed bigint;
  v_sig text;
  e jsonb;
BEGIN
  FOR e IN SELECT value FROM jsonb_array_elements(coalesce(p_existing, '[]'::jsonb)) LOOP
    IF e->>'id' NOT IN ('arith', 'amount', 'global') THEN v_base := v_base || jsonb_build_array(e); END IF;
  END LOOP;
  IF p_status = 'excluida' THEN RETURN v_base; END IF;

  IF NOT p_is_global AND p_quantity IS NOT NULL AND p_unit_price IS NOT NULL AND p_source_cents IS NOT NULL THEN
    v_computed := round(p_quantity * p_unit_price * 100)::bigint;
    IF v_computed <> p_source_cents THEN
      v_sig := v_computed || ':' || p_source_cents;
      SELECT value INTO v_prev FROM jsonb_array_elements(p_existing) WHERE value->>'id' = 'arith';
      IF v_prev->>'status' = 'resuelta' AND v_prev->>'signature' = v_sig THEN
        v_base := v_base || jsonb_build_array(v_prev);
      ELSE
        v_base := v_base || jsonb_build_array(jsonb_build_object('id', 'arith', 'type', 'diferencia_aritmetica',
          'severity', 'bloqueante', 'status', 'abierta', 'signature', v_sig,
          'detail', 'Cantidad × precio unitario = ' || public.pmo_quote_money(v_computed)
            || '; importe del documento = ' || public.pmo_quote_money(p_source_cents)
            || '. Corrige la partida o documenta la decisión.'));
      END IF;
    END IF;
  END IF;

  IF public.pmo_quote_item_amount(p_quantity, p_unit_price, p_is_global, p_global_cents) IS NULL THEN
    v_base := v_base || jsonb_build_array(jsonb_build_object('id', 'amount', 'type', 'campo_ausente', 'severity', 'bloqueante',
      'status', 'abierta', 'detail', 'Falta cantidad o precio unitario. Corrígela o, si el documento da solo un importe, apruébala como partida global.'));
  END IF;

  IF p_is_global THEN
    v_sig := p_global_cents::text;
    SELECT value INTO v_prev FROM jsonb_array_elements(p_existing) WHERE value->>'id' = 'global';
    IF v_prev->>'status' = 'resuelta' AND v_prev->>'signature' = v_sig THEN
      v_base := v_base || jsonb_build_array(v_prev);
    ELSE
      v_base := v_base || jsonb_build_array(jsonb_build_object('id', 'global', 'type', 'partida_global', 'severity', 'bloqueante',
        'status', 'abierta', 'signature', v_sig,
        'detail', 'Partida global por ' || public.pmo_quote_money(p_global_cents) || ': requiere aprobación del arquitecto.'));
    END IF;
  END IF;
  RETURN v_base;
END $$;

-- Recalcula importes, totales e incidencias de una versión abierta. Llamar solo desde funciones pmo_quote_*.
-- Condiciones de pago normalizadas para comparar (porcentaje numérico y concepto sin espacios sobrantes).
-- Rechaza estructuras inválidas; las reglas de negocio (suma 100 %, mayor que 0, dos decimales) son incidencias.
CREATE OR REPLACE FUNCTION public.pmo_quote_payments_norm(p_payments jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  e jsonb;
  v_out jsonb := '[]'::jsonb;
  v_pct text;
BEGIN
  IF p_payments IS NULL OR jsonb_typeof(p_payments) = 'null' THEN RETURN '[]'::jsonb; END IF;
  IF jsonb_typeof(p_payments) <> 'array' THEN RAISE EXCEPTION 'Las condiciones de pago deben ser una lista'; END IF;
  IF jsonb_array_length(p_payments) > 12 THEN RAISE EXCEPTION 'Máximo 12 pagos en las condiciones de pago'; END IF;
  FOR e IN SELECT value FROM jsonb_array_elements(p_payments) LOOP
    IF jsonb_typeof(e) <> 'object' THEN RAISE EXCEPTION 'Cada pago debe tener porcentaje y concepto'; END IF;
    v_pct := btrim(coalesce(e->>'pct', ''));
    IF v_pct !~ '^-?[0-9]{1,3}(\.[0-9]+)?$' THEN
      RAISE EXCEPTION 'Porcentaje de pago inválido: «%». Usa un número como 40 o 12.5', left(v_pct, 20);
    END IF;
    IF length(coalesce(e->>'label', '')) > 120 THEN RAISE EXCEPTION 'El concepto de un pago admite máximo 120 caracteres'; END IF;
    v_out := v_out || jsonb_build_array(jsonb_build_object('pct', v_pct::numeric, 'label', btrim(coalesce(e->>'label', ''))));
  END LOOP;
  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_refresh(p_version_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v public.pmo_quote_versions%ROWTYPE;
  v_items bigint;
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
  v_approved := v_items + v.adjustment_cents;
  v_tax := CASE WHEN v.tax_rate IS NULL THEN NULL ELSE round(v_approved * v.tax_rate)::bigint END;
  v_total := CASE WHEN v_tax IS NULL THEN NULL ELSE v_approved + v_tax END;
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
    v_diff := v_printed_sub - v_items;
    v_gap := v_diff - v.adjustment_cents;  -- lo que queda sin conciliar después del ajuste opcional
    IF v_gap <> 0 THEN
      v_inc := v_inc || jsonb_build_array(jsonb_build_object('id', 'reconcile', 'type', 'diferencia_aritmetica',
        'severity', CASE WHEN abs(v_gap) <= v_tol THEN 'aviso' ELSE 'bloqueante' END, 'status', 'abierta', 'difference_cents', v_gap::text,
        'detail', CASE WHEN abs(v_gap) <= v_tol
          THEN 'El subtotal calculado (' || public.pmo_quote_money(v_approved) || ') difiere del impreso ('
               || public.pmo_quote_money(v_printed_sub) || ') en ' || public.pmo_quote_money(v_gap)
               || '. Dentro de la tolerancia de ' || public.pmo_quote_money(v_tol) || ': se puede emitir con el cálculo de las partidas.'
          ELSE 'El subtotal calculado (' || public.pmo_quote_money(v_approved) || ') difiere del impreso ('
               || public.pmo_quote_money(v_printed_sub) || ') en ' || public.pmo_quote_money(v_gap)
               || '. Supera la tolerancia de ' || public.pmo_quote_money(v_tol) || ': corrige las partidas o la captura antes de emitir.' END));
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
  IF v_tax IS NOT NULL AND v_printed_tax IS NOT NULL AND v_tax <> v_printed_tax THEN
    v_inc := v_inc || jsonb_build_array(jsonb_build_object('id', 'fiscal_tax', 'type', 'diferencia_aritmetica',
      'severity', CASE WHEN abs(v_tax - v_printed_tax) <= v_tol THEN 'aviso' ELSE 'bloqueante' END,
      'status', 'abierta', 'detail', 'El IVA calculado (' || public.pmo_quote_money(v_tax) || ') no coincide con el impreso ('
        || public.pmo_quote_money(v_printed_tax) || '). Revisa la tasa o la captura.'));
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
  IF v_total IS NOT NULL AND v_printed_total IS NOT NULL AND v_total <> v_printed_total THEN
    v_inc := v_inc || jsonb_build_array(jsonb_build_object('id', 'fiscal_total', 'type', 'diferencia_aritmetica',
      'severity', CASE WHEN abs(v_total - v_printed_total) <= v_tol THEN 'aviso' ELSE 'bloqueante' END,
      'status', 'abierta', 'detail', 'El total calculado (' || public.pmo_quote_money(v_total) || ') no coincide con el impreso ('
        || public.pmo_quote_money(v_printed_total) || ').'));
  END IF;

  UPDATE public.pmo_quote_versions SET
    items_subtotal_cents = v_items, approved_subtotal_cents = v_approved, tax_cents = v_tax, total_cents = v_total,
    incidents = v_inc, updated_at = now()
  WHERE id = p_version_id;
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_open_blockers(p_version_id uuid)
RETURNS int LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT (SELECT count(*) FROM public.pmo_quote_versions v, jsonb_array_elements(v.incidents) e
          WHERE v.id = p_version_id AND e->>'status' = 'abierta' AND e->>'severity' = 'bloqueante')::int
       + (SELECT count(*) FROM public.pmo_quote_items i, jsonb_array_elements(i.incidents) e
          WHERE i.version_id = p_version_id AND i.status = 'incluida'
            AND e->>'status' = 'abierta' AND e->>'severity' = 'bloqueante')::int
$$;

-- Versión completa para la interfaz y el renderizador.
CREATE OR REPLACE FUNCTION public.pmo_quote_version_json(p_version_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT to_jsonb(v) || jsonb_build_object(
    'folio', q.folio,
    'open_blockers', public.pmo_quote_open_blockers(v.id),
    'items', coalesce((SELECT jsonb_agg(to_jsonb(i) || jsonb_build_object('sources',
        coalesce((SELECT jsonb_agg(jsonb_build_object('source_row_id', s.source_row_id, 'role', s.role, 'source_key', r.source_key)
                                   ORDER BY r.position)
                  FROM public.pmo_quote_item_sources s JOIN public.pmo_quote_source_rows r ON r.id = s.source_row_id
                  WHERE s.item_id = i.id), '[]'::jsonb)) ORDER BY i.position)
      FROM public.pmo_quote_items i WHERE i.version_id = v.id), '[]'::jsonb))
  FROM public.pmo_quote_versions v JOIN public.pmo_quotes q ON q.id = v.quote_id
  WHERE v.id = p_version_id
$$;

/* ───────────────────────── Registro de cargas y páginas ───────────────────────── */

-- Se llama al seleccionar el archivo, ANTES de validarlo o extraerlo. Idempotente por UUID de operación.
CREATE OR REPLACE FUNCTION public.pmo_quote_register_import(
  p_import_id uuid, p_lead_id uuid, p_file_name text, p_file_size bigint, p_parser_version text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v public.pmo_quote_imports%ROWTYPE;
  v_limits jsonb := public.pmo_quote_limits();
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  PERFORM public.pmo_quote_require_lead(p_lead_id, true);
  SELECT * INTO v FROM public.pmo_quote_imports WHERE id = p_import_id;
  IF FOUND THEN
    IF v.lead_id <> p_lead_id OR v.created_by <> auth.uid() THEN
      RAISE EXCEPTION 'El identificador de carga ya se usó en otro proyecto';
    END IF;
    RETURN jsonb_build_object('import', to_jsonb(v), 'limits', v_limits, 'replayed', true);
  END IF;
  INSERT INTO public.pmo_quote_imports (id, lead_id, file_name, file_size, parser_version, status, error_code, error_detail)
  VALUES (p_import_id, p_lead_id, left(coalesce(nullif(btrim(p_file_name), ''), 'sin nombre'), 255), greatest(coalesce(p_file_size, 0), 0),
    left(p_parser_version, 80),
    CASE WHEN p_file_size > (v_limits->>'max_bytes')::bigint THEN 'fallida' ELSE 'iniciada' END,
    CASE WHEN p_file_size > (v_limits->>'max_bytes')::bigint THEN 'excede_tamano' END,
    CASE WHEN p_file_size > (v_limits->>'max_bytes')::bigint
      THEN 'El archivo pesa ' || p_file_size || ' bytes; el máximo comprobado es ' || (v_limits->>'max_bytes') || ' bytes.' END)
  RETURNING * INTO v;
  PERFORM public.pmo_quote_audit_add(v.lead_id, NULL, NULL, v.id, 'import', v.id::text, NULL, 'registrada', NULL,
    jsonb_build_object('file_name', v.file_name, 'file_size', v.file_size, 'status', v.status), NULL);
  RETURN jsonb_build_object('import', to_jsonb(v), 'limits', v_limits, 'replayed', false);
END $$;

-- Fija la huella y el número de páginas e inicia (o reanuda) un análisis. Reanudar exige la misma huella.
CREATE OR REPLACE FUNCTION public.pmo_quote_start_run(
  p_import_id uuid, p_run_id uuid, p_file_sha256 text, p_page_count int, p_extractor_version text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v public.pmo_quote_imports%ROWTYPE;
  r public.pmo_quote_runs%ROWTYPE;
  v_limits jsonb := public.pmo_quote_limits();
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO v FROM public.pmo_quote_imports WHERE id = p_import_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La carga no existe o no tienes acceso a ella' USING ERRCODE = '42501'; END IF;
  PERFORM public.pmo_quote_require_lead(v.lead_id, true);
  IF p_file_sha256 IS NULL OR p_file_sha256 !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'Huella SHA-256 inválida'; END IF;
  IF v.file_sha256 IS NOT NULL AND v.file_sha256 <> p_file_sha256 THEN
    RAISE EXCEPTION 'El archivo seleccionado no es el mismo de esta carga (la huella difiere). Inicia otra carga' USING ERRCODE = 'PT409';
  END IF;
  IF v.status IN ('fallida', 'cancelada') THEN RAISE EXCEPTION 'La carga está %: inicia otra', v.status; END IF;
  IF p_page_count IS NULL OR p_page_count < 1 THEN RAISE EXCEPTION 'El documento no tiene páginas'; END IF;
  IF v.page_count IS NOT NULL AND v.page_count <> p_page_count THEN
    RAISE EXCEPTION 'El número de páginas no coincide con el registrado' USING ERRCODE = 'PT409';
  END IF;
  IF p_page_count > (v_limits->>'max_pages')::int THEN
    UPDATE public.pmo_quote_imports SET file_sha256 = p_file_sha256, page_count = p_page_count, status = 'fallida',
      error_code = 'excede_paginas', error_detail = 'El documento tiene ' || p_page_count || ' páginas; el máximo comprobado es '
      || (v_limits->>'max_pages') || '.', updated_at = now()
    WHERE id = v.id;
    RETURN jsonb_build_object('rejected', true, 'error_code', 'excede_paginas', 'limits', v_limits);
  END IF;

  SELECT * INTO r FROM public.pmo_quote_runs WHERE id = p_run_id;
  IF FOUND THEN
    IF r.import_id <> v.id THEN RAISE EXCEPTION 'El análisis pertenece a otra carga'; END IF;
  ELSE
    IF v.current_run_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.pmo_quote_runs x WHERE x.id = v.current_run_id
        AND x.status = 'en_proceso' AND x.lease_expires_at > now()) THEN
      RAISE EXCEPTION 'Esta carga se está procesando en otra sesión' USING ERRCODE = 'PT409';
    END IF;
    INSERT INTO public.pmo_quote_runs (id, import_id, lead_id, extractor_version, page_count, lease_expires_at)
    VALUES (p_run_id, v.id, v.lead_id, left(p_extractor_version, 80), p_page_count,
      now() + make_interval(secs => (v_limits->>'lease_seconds')::int))
    RETURNING * INTO r;
  END IF;
  UPDATE public.pmo_quote_runs SET status = CASE WHEN status IN ('parcial', 'en_proceso') THEN 'en_proceso' ELSE status END,
    lease_expires_at = now() + make_interval(secs => (v_limits->>'lease_seconds')::int), updated_at = now()
  WHERE id = r.id RETURNING * INTO r;
  UPDATE public.pmo_quote_imports SET file_sha256 = p_file_sha256, page_count = p_page_count, current_run_id = r.id,
    status = CASE WHEN status = 'completada' THEN status ELSE 'en_proceso' END, updated_at = now(), last_progress_at = now(),
    lease_expires_at = r.lease_expires_at
  WHERE id = v.id;
  RETURN jsonb_build_object('run', to_jsonb(r), 'limits', v_limits,
    'pages', coalesce((SELECT jsonb_agg(jsonb_build_object('page_number', p.page_number, 'status', p.status, 'batch_id', p.batch_id,
      'checkpoint', p.checkpoint) ORDER BY p.page_number) FROM public.pmo_quote_pages p WHERE p.run_id = r.id), '[]'::jsonb));
END $$;

-- Guarda un lote de páginas y su punto de recuperación en una transacción. Idempotente por p_batch_id.
CREATE OR REPLACE FUNCTION public.pmo_quote_save_pages(p_run_id uuid, p_batch_id uuid, p_pages jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  r public.pmo_quote_runs%ROWTYPE;
  v_limits jsonb := public.pmo_quote_limits();
  p jsonb;
  row jsonb;
  v_page int;
  v_existing public.pmo_quote_pages%ROWTYPE;
  v_saved int;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO r FROM public.pmo_quote_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'El análisis no existe o no tienes acceso a él' USING ERRCODE = '42501'; END IF;
  PERFORM public.pmo_quote_require_lead(r.lead_id, true);
  IF r.status NOT IN ('en_proceso', 'parcial') THEN RAISE EXCEPTION 'El análisis está % y ya no admite páginas', r.status; END IF;

  IF NOT EXISTS (SELECT 1 FROM public.pmo_quote_pages x WHERE x.run_id = r.id AND x.batch_id = p_batch_id) THEN
    IF jsonb_typeof(p_pages) IS DISTINCT FROM 'array' OR jsonb_array_length(p_pages) = 0
       OR jsonb_array_length(p_pages) > (v_limits->>'batch_pages')::int * 4 THEN
      RAISE EXCEPTION 'Lote de páginas inválido';
    END IF;
    FOR p IN SELECT value FROM jsonb_array_elements(p_pages) LOOP
      v_page := (p->>'page_number')::int;
      IF v_page IS NULL OR v_page < 1 OR v_page > r.page_count THEN RAISE EXCEPTION 'Página fuera del documento: %', p->>'page_number'; END IF;
      IF length(coalesce(p->>'text', '')) > (v_limits->>'max_page_text')::int THEN RAISE EXCEPTION 'La página % excede el texto permitido', v_page; END IF;
      IF jsonb_typeof(coalesce(p->'rows', '[]'::jsonb)) <> 'array'
         OR jsonb_array_length(coalesce(p->'rows', '[]'::jsonb)) > (v_limits->>'max_rows_per_page')::int THEN
        RAISE EXCEPTION 'La página % excede los renglones permitidos', v_page;
      END IF;
      SELECT * INTO v_existing FROM public.pmo_quote_pages WHERE run_id = r.id AND page_number = v_page;
      IF FOUND AND v_existing.status <> 'fallida' THEN
        RAISE EXCEPTION 'La página % ya está guardada en este análisis', v_page USING ERRCODE = 'PT409';
      END IF;
      IF FOUND THEN
        UPDATE public.pmo_quote_pages SET width = (p->>'width')::numeric, height = (p->>'height')::numeric,
          rotation = coalesce((p->>'rotation')::int, 0), text = coalesce(p->>'text', ''), blocks = coalesce(p->'blocks', '[]'::jsonb),
          method = p->>'method', status = p->>'status', classification = p->>'classification',
          classification_reason = p->>'classification_reason', warnings = coalesce(p->'warnings', '[]'::jsonb),
          checkpoint = coalesce(p->'checkpoint', '{}'::jsonb), batch_id = p_batch_id, error = p->>'error',
          saved_by = auth.uid(), saved_at = now()
        WHERE run_id = r.id AND page_number = v_page;
      ELSE
        INSERT INTO public.pmo_quote_pages (run_id, lead_id, page_number, width, height, rotation, text, blocks, method, status,
          classification, classification_reason, warnings, checkpoint, batch_id, error)
        VALUES (r.id, r.lead_id, v_page, (p->>'width')::numeric, (p->>'height')::numeric, coalesce((p->>'rotation')::int, 0),
          coalesce(p->>'text', ''), coalesce(p->'blocks', '[]'::jsonb), p->>'method', p->>'status', p->>'classification',
          p->>'classification_reason', coalesce(p->'warnings', '[]'::jsonb), coalesce(p->'checkpoint', '{}'::jsonb), p_batch_id, p->>'error');
      END IF;
      FOR row IN SELECT value FROM jsonb_array_elements(coalesce(p->'rows', '[]'::jsonb)) LOOP
        INSERT INTO public.pmo_quote_source_rows (run_id, lead_id, page_number, source_key, kind, position, columns, normalized,
          evidence, incidents, rejected_reason)
        VALUES (r.id, r.lead_id, v_page, row->>'source_key', row->>'kind', (row->>'position')::bigint,
          coalesce(row->'columns', '{}'::jsonb), coalesce(row->'normalized', '{}'::jsonb), coalesce(row->'evidence', '[]'::jsonb),
          coalesce(row->'incidents', '[]'::jsonb), row->>'rejected_reason');
      END LOOP;
    END LOOP;
  END IF;

  SELECT count(*) INTO v_saved FROM public.pmo_quote_pages WHERE run_id = r.id AND status <> 'fallida';
  UPDATE public.pmo_quote_runs SET status = 'en_proceso', updated_at = now(),
    lease_expires_at = now() + make_interval(secs => (v_limits->>'lease_seconds')::int)
  WHERE id = r.id;
  UPDATE public.pmo_quote_imports SET status = 'en_proceso', last_progress_at = now(), updated_at = now(),
    lease_expires_at = now() + make_interval(secs => (v_limits->>'lease_seconds')::int)
  WHERE id = r.import_id AND status NOT IN ('completada', 'cancelada', 'fallida');
  RETURN jsonb_build_object('run_id', r.id, 'pages_saved', v_saved, 'page_count', r.page_count);
END $$;

-- Pausa (parcial), cancelación o fallo de una carga. El contenido confirmado se conserva.
CREATE OR REPLACE FUNCTION public.pmo_quote_set_import_status(
  p_import_id uuid, p_status text, p_error_code text DEFAULT NULL, p_error_detail text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v public.pmo_quote_imports%ROWTYPE;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO v FROM public.pmo_quote_imports WHERE id = p_import_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La carga no existe o no tienes acceso a ella' USING ERRCODE = '42501'; END IF;
  -- Cancelar o registrar un fallo no exige que el proyecto siga activo: es parte de cerrar el intento.
  PERFORM public.pmo_quote_require_lead(v.lead_id, false);
  IF p_status NOT IN ('parcial', 'cancelada', 'fallida') THEN RAISE EXCEPTION 'Estado de carga no permitido: %', p_status; END IF;
  IF v.status = 'completada' THEN RAISE EXCEPTION 'La carga ya está completada'; END IF;
  IF v.status IN ('cancelada', 'fallida') AND v.status = p_status THEN RETURN to_jsonb(v); END IF;
  UPDATE public.pmo_quote_imports SET status = p_status, error_code = coalesce(left(p_error_code, 80), error_code),
    error_detail = coalesce(left(p_error_detail, 2000), error_detail), updated_at = now(), lease_expires_at = NULL
  WHERE id = v.id RETURNING * INTO v;
  UPDATE public.pmo_quote_runs SET status = CASE p_status WHEN 'parcial' THEN 'parcial' WHEN 'cancelada' THEN 'cancelada' ELSE 'fallida' END,
    lease_expires_at = NULL, updated_at = now(), error = coalesce(left(p_error_detail, 2000), error)
  WHERE id = v.current_run_id AND status IN ('en_proceso', 'parcial');
  PERFORM public.pmo_quote_audit_add(v.lead_id, NULL, NULL, v.id, 'import', v.id::text, 'status', p_status, NULL,
    jsonb_build_object('status', p_status, 'error_code', p_error_code), p_error_detail);
  RETURN to_jsonb(v);
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_confirm_association(p_import_id uuid, p_detected jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v public.pmo_quote_imports%ROWTYPE;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO v FROM public.pmo_quote_imports WHERE id = p_import_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La carga no existe o no tienes acceso a ella' USING ERRCODE = '42501'; END IF;
  PERFORM public.pmo_quote_require_lead(v.lead_id, true);
  UPDATE public.pmo_quote_imports SET detected = coalesce(p_detected, '{}'::jsonb), association_confirmed_by = auth.uid(),
    association_confirmed_at = now(), updated_at = now() WHERE id = v.id;
  PERFORM public.pmo_quote_audit_add(v.lead_id, NULL, NULL, v.id, 'import', v.id::text, 'association', 'confirmada', NULL, p_detected,
    'Cliente o proyecto del documento distintos al expediente');
END $$;

/* ───────────────────────── Borrador ───────────────────────── */

-- Inserta las partidas de una versión abierta desde el contrato JSON del cliente.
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
      source_amount_cents, is_global, global_amount_cents, status, origin, page, evidence, incidents, extracted, manual_reason)
    VALUES (v_id, p_version.id, p_version.lead_id, (it->>'position')::int, nullif(it->>'chapter', ''), nullif(it->>'item_key', ''),
      coalesce(it->>'description', ''), nullif(it->>'unit', ''),
      public.pmo_quote_decimal(it->>'quantity', 'Cantidad'), public.pmo_quote_decimal(it->>'unit_price', 'Precio unitario'),
      public.pmo_quote_cents(it->>'source_amount_cents', 'Importe del documento'), coalesce((it->>'is_global')::boolean, false),
      public.pmo_quote_cents(it->>'global_amount_cents', 'Importe global'), coalesce(it->>'status', 'incluida'),
      coalesce(it->>'origin', p_origin_default), (it->>'page')::int, coalesce(it->'evidence', '[]'::jsonb),
      coalesce(it->'incidents', '[]'::jsonb), coalesce(it->'extracted', '{}'::jsonb), nullif(btrim(it->>'manual_reason'), ''));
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

-- Cierra la importación (cobertura 1…N verificada) y publica el borrador completo. Idempotente por p_operation_id.
-- p_quote_id nuevo: crea la propuesta. Existente con borrador abierto: crea una versión candidata.
CREATE OR REPLACE FUNCTION public.pmo_quote_publish_draft(
  p_run_id uuid, p_operation_id uuid, p_quote_id uuid, p_version_id uuid, p_draft jsonb, p_items jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  r public.pmo_quote_runs%ROWTYPE;
  q public.pmo_quotes%ROWTYPE;
  v public.pmo_quote_versions%ROWTYPE;
  v_limits jsonb := public.pmo_quote_limits();
  v_covered int;
  v_failed int;
  v_status text;
  v_page int;
  v_inc jsonb;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO v FROM public.pmo_quote_versions WHERE operation_id = p_operation_id;
  IF FOUND THEN RETURN jsonb_build_object('quote_id', v.quote_id, 'version_id', v.id, 'status', v.status, 'replayed', true); END IF;

  SELECT * INTO r FROM public.pmo_quote_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'El análisis no existe o no tienes acceso a él' USING ERRCODE = '42501'; END IF;
  PERFORM public.pmo_quote_require_lead(r.lead_id, true);
  -- Otra sesión que termina el mismo análisis recibe la versión ya publicada, no una propuesta duplicada.
  IF r.status = 'completada' THEN
    SELECT * INTO v FROM public.pmo_quote_versions WHERE run_id = r.id ORDER BY seq DESC LIMIT 1;
    IF FOUND THEN RETURN jsonb_build_object('quote_id', v.quote_id, 'version_id', v.id, 'status', v.status, 'replayed', true); END IF;
  END IF;
  IF r.status NOT IN ('en_proceso', 'parcial', 'completada') THEN RAISE EXCEPTION 'El análisis está %', r.status; END IF;
  SELECT count(*) FILTER (WHERE status IN ('guardada', 'pendiente_captura')), count(*) FILTER (WHERE status = 'fallida')
  INTO v_covered, v_failed FROM public.pmo_quote_pages WHERE run_id = r.id;
  IF v_failed > 0 OR v_covered <> r.page_count THEN
    RAISE EXCEPTION 'Faltan páginas por guardar: % de % confirmadas, % fallidas. Reintenta antes de publicar', v_covered, r.page_count, v_failed;
  END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) > (v_limits->>'max_items')::int THEN
    RAISE EXCEPTION 'Lista de partidas inválida o mayor al máximo comprobado';
  END IF;

  SELECT * INTO q FROM public.pmo_quotes WHERE id = p_quote_id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.pmo_quotes (id, lead_id, origin_import_id) VALUES (p_quote_id, r.lead_id, r.import_id) RETURNING * INTO q;
    v_status := 'borrador';
  ELSE
    IF q.lead_id <> r.lead_id THEN RAISE EXCEPTION 'La propuesta pertenece a otro proyecto'; END IF;
    v_status := CASE WHEN EXISTS (SELECT 1 FROM public.pmo_quote_versions x WHERE x.quote_id = q.id AND x.status = 'borrador')
      THEN 'candidata' ELSE 'borrador' END;
    IF v_status = 'candidata' AND EXISTS (SELECT 1 FROM public.pmo_quote_versions x WHERE x.quote_id = q.id AND x.status = 'candidata') THEN
      RAISE EXCEPTION 'Ya hay una versión candidata pendiente de aceptar o descartar';
    END IF;
  END IF;

  v_inc := coalesce(p_draft->'incidents', '[]'::jsonb);
  FOR v_page IN SELECT page_number FROM public.pmo_quote_pages WHERE run_id = r.id AND status = 'pendiente_captura' LOOP
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_inc) e WHERE e->>'id' = 'page:' || v_page) THEN
      v_inc := v_inc || jsonb_build_array(jsonb_build_object('id', 'page:' || v_page, 'type', 'pagina_sin_leer', 'severity', 'bloqueante',
        'status', 'abierta', 'page', v_page, 'detail', 'La página ' || v_page || ' no tiene lectura suficiente: captura sus partidas o justifica que no tiene conceptos.'));
    END IF;
  END LOOP;

  INSERT INTO public.pmo_quote_versions (id, quote_id, lead_id, seq, status, import_id, run_id, issuer, client, project, architect,
    scope, notes, payments, conditions, issue_date, printed, incidents, operation_id)
  VALUES (p_version_id, q.id, q.lead_id,
    coalesce((SELECT max(seq) FROM public.pmo_quote_versions WHERE quote_id = q.id), 0) + 1, v_status, r.import_id, r.id,
    coalesce(p_draft->'issuer', '{}'::jsonb), coalesce(p_draft->'client', '{}'::jsonb), coalesce(p_draft->'project', '{}'::jsonb),
    coalesce(p_draft->'architect', '{}'::jsonb), coalesce(p_draft->>'scope', ''), coalesce(p_draft->'notes', '[]'::jsonb),
    coalesce(p_draft->'payments', '[]'::jsonb), coalesce(p_draft->'conditions', '{}'::jsonb),
    coalesce((p_draft->>'issue_date')::date, (now() AT TIME ZONE 'America/Mexico_City')::date),
    coalesce(p_draft->'printed', '{}'::jsonb) || jsonb_build_object('payments', public.pmo_quote_payments_norm(p_draft->'payments')),
    v_inc, p_operation_id)
  RETURNING * INTO v;
  PERFORM public.pmo_quote_insert_items(v, p_items, 'extraida');
  PERFORM public.pmo_quote_refresh(v.id);

  UPDATE public.pmo_quote_runs SET status = 'completada', closed_at = now(), lease_expires_at = NULL, updated_at = now() WHERE id = r.id;
  UPDATE public.pmo_quote_imports SET status = 'completada', lease_expires_at = NULL, updated_at = now(), last_progress_at = now()
  WHERE id = r.import_id;
  PERFORM public.pmo_quote_audit_add(v.lead_id, q.id, v.id, r.import_id, 'version', v.id::text, NULL,
    CASE v_status WHEN 'candidata' THEN 'candidata_publicada' ELSE 'borrador_publicado' END, NULL,
    jsonb_build_object('items', jsonb_array_length(p_items), 'run_id', r.id), NULL);
  RETURN jsonb_build_object('quote_id', q.id, 'version_id', v.id, 'status', v.status, 'replayed', false);
END $$;

-- Guarda cambios del arquitecto con versión esperada. El servidor recalcula importes, totales e incidencias.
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
          'manual_reason', nullif(btrim(it->>'manual_reason'), ''));
        IF cur.status = 'incluida' AND v_new->>'status' = 'excluida' AND v_reason IS NULL THEN
          RAISE EXCEPTION 'Escribe el motivo para descartar la partida %', coalesce(cur.item_key, cur.position::text);
        END IF;
        FOREACH f IN ARRAY v_val_fields || ARRAY['position', 'status', 'page', 'manual_reason'] LOOP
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
        IF coalesce(it->>'origin', 'manual') = 'manual' AND (it->>'page') IS NULL AND coalesce(btrim(it->>'manual_reason'), '') = '' THEN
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
      -- Las incidencias calculadas de totales se resuelven corrigiendo los datos, no con una nota.
      IF v_target IS NOT NULL AND v_target->>'id' NOT IN ('reconcile', 'adj_reason', 'tax_rate', 'fiscal_tax', 'fiscal_total', 'no_items', 'pagos') THEN
        v_found := true;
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

CREATE OR REPLACE FUNCTION public.pmo_quote_accept_candidate(p_candidate_id uuid, p_expected_draft_lock int)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  c public.pmo_quote_versions%ROWTYPE;
  d public.pmo_quote_versions%ROWTYPE;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO c FROM public.pmo_quote_versions WHERE id = p_candidate_id FOR UPDATE;
  IF NOT FOUND OR c.status <> 'candidata' THEN RAISE EXCEPTION 'No hay una versión candidata con ese identificador'; END IF;
  PERFORM public.pmo_quote_require_lead(c.lead_id, true);
  SELECT * INTO d FROM public.pmo_quote_versions WHERE quote_id = c.quote_id AND status = 'borrador' FOR UPDATE;
  IF FOUND THEN
    IF d.lock_version IS DISTINCT FROM p_expected_draft_lock THEN
      RAISE EXCEPTION 'El borrador cambió mientras revisabas la candidata. Recarga' USING ERRCODE = 'PT409';
    END IF;
    UPDATE public.pmo_quote_versions SET status = 'descartada', updated_at = now() WHERE id = d.id;
  END IF;
  UPDATE public.pmo_quote_versions SET status = 'borrador', lock_version = lock_version + 1, updated_at = now() WHERE id = c.id;
  PERFORM public.pmo_quote_audit_add(c.lead_id, c.quote_id, c.id, c.import_id, 'version', c.id::text, 'status', 'candidata_aceptada',
    jsonb_build_object('replaced', d.id), NULL, 'El usuario confirmó reemplazar el borrador con el reanálisis');
  RETURN public.pmo_quote_version_json(c.id);
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_discard_candidate(p_candidate_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  c public.pmo_quote_versions%ROWTYPE;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO c FROM public.pmo_quote_versions WHERE id = p_candidate_id FOR UPDATE;
  IF NOT FOUND OR c.status <> 'candidata' THEN RAISE EXCEPTION 'No hay una versión candidata con ese identificador'; END IF;
  PERFORM public.pmo_quote_require_lead(c.lead_id, true);
  UPDATE public.pmo_quote_versions SET status = 'descartada', updated_at = now() WHERE id = c.id;
  PERFORM public.pmo_quote_audit_add(c.lead_id, c.quote_id, c.id, c.import_id, 'version', c.id::text, 'status', 'candidata_descartada',
    NULL, NULL, p_reason);
END $$;

/* ───────────────────────── Emisión ───────────────────────── */

-- Reserva el folio (solo en la primera emisión), congela la versión y encola el PDF. Idempotente por p_operation_id.
CREATE OR REPLACE FUNCTION public.pmo_quote_issue(p_version_id uuid, p_operation_id uuid, p_expected_lock int)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v public.pmo_quote_versions%ROWTYPE;
  q public.pmo_quotes%ROWTYPE;
  s public.pmo_quote_series%ROWTYPE;
  v_revision int;
  v_path text;
  v_job uuid;
  v_blockers int;
  v_template text := public.pmo_quote_limits()->>'template_id';
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  IF p_operation_id IS NULL THEN RAISE EXCEPTION 'Falta el identificador de la operación de emisión'; END IF;
  SELECT * INTO v FROM public.pmo_quote_versions WHERE id = p_version_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tienes acceso a ella' USING ERRCODE = '42501'; END IF;
  PERFORM public.pmo_quote_require_lead(v.lead_id, true);
  -- Orden de bloqueo: propuesta, versión, serie.
  SELECT * INTO q FROM public.pmo_quotes WHERE id = v.quote_id FOR UPDATE;
  SELECT * INTO v FROM public.pmo_quote_versions WHERE id = p_version_id FOR UPDATE;
  IF v.issue_operation_id = p_operation_id THEN
    RETURN jsonb_build_object('version_id', v.id, 'folio', q.folio, 'revision', v.revision, 'status', v.status,
      'job_id', (SELECT id FROM public.pmo_quote_jobs WHERE version_id = v.id), 'replayed', true);
  END IF;
  IF v.status <> 'borrador' THEN RAISE EXCEPTION 'Solo se emite un borrador; esta versión está %', v.status USING ERRCODE = 'PT409'; END IF;
  IF v.lock_version IS DISTINCT FROM p_expected_lock THEN
    RAISE EXCEPTION 'La propuesta cambió después de tu revisión. Recarga antes de emitir' USING ERRCODE = 'PT409';
  END IF;
  IF EXISTS (SELECT 1 FROM public.pmo_quote_versions x WHERE x.quote_id = q.id AND x.status = 'pdf_pendiente') THEN
    RAISE EXCEPTION 'Hay una emisión anterior de esta propuesta con PDF pendiente' USING ERRCODE = 'PT409';
  END IF;

  PERFORM public.pmo_quote_refresh(v.id);
  SELECT * INTO v FROM public.pmo_quote_versions WHERE id = p_version_id;
  v_blockers := public.pmo_quote_open_blockers(v.id);
  IF v_blockers > 0 THEN
    RAISE EXCEPTION 'Hay % incidencia(s) obligatoria(s) sin resolver', v_blockers;
  END IF;
  IF v.tax_rate IS NULL OR v.total_cents IS NULL OR v.total_cents <= 0 THEN RAISE EXCEPTION 'Faltan la tasa de IVA o el total'; END IF;
  IF EXISTS (SELECT 1 FROM public.pmo_quote_items WHERE version_id = v.id AND status = 'incluida' AND approved_amount_cents IS NULL) THEN
    RAISE EXCEPTION 'Hay partidas incluidas sin importe aprobado';
  END IF;

  IF q.folio IS NULL THEN
    SELECT * INTO s FROM public.pmo_quote_series WHERE id = 'pmo' FOR UPDATE;
    UPDATE public.pmo_quote_series SET next_number = next_number + 1, updated_at = now() WHERE id = 'pmo';
    -- padding es un ancho mínimo de presentación: lpad recorta si el número es más largo (1000000 → «100000»).
    UPDATE public.pmo_quotes
       SET folio = s.prefix || lpad(s.next_number::text, greatest(s.padding, length(s.next_number::text)), '0'), updated_at = now()
    WHERE id = q.id RETURNING * INTO q;
  END IF;
  v_revision := coalesce((SELECT max(revision) FROM public.pmo_quote_versions WHERE quote_id = q.id), 0) + 1;
  v_path := v.lead_id || '/' || q.folio || '/R' || v_revision || '.pdf';

  UPDATE public.pmo_quote_versions SET status = 'pdf_pendiente', revision = v_revision, issue_operation_id = p_operation_id,
    issued_at = now(), issued_by = auth.uid(), template_id = v_template, updated_at = now()
  WHERE id = v.id;
  INSERT INTO public.pmo_quote_jobs (version_id, lead_id, template_id, output_path)
  VALUES (v.id, v.lead_id, v_template, v_path) RETURNING id INTO v_job;
  PERFORM public.pmo_quote_audit_add(v.lead_id, q.id, v.id, v.import_id, 'version', v.id::text, 'status', 'emitida',
    jsonb_build_object('status', 'borrador'),
    jsonb_build_object('folio', q.folio, 'revision', v_revision, 'total_cents', v.total_cents::text, 'operation_id', p_operation_id), NULL);
  RETURN jsonb_build_object('version_id', v.id, 'folio', q.folio, 'revision', v_revision, 'status', 'pdf_pendiente',
    'job_id', v_job, 'replayed', false);
END $$;

-- Nueva revisión del mismo folio desde la última emitida. Idempotente por p_operation_id.
CREATE OR REPLACE FUNCTION public.pmo_quote_start_revision(p_quote_id uuid, p_operation_id uuid, p_version_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  q public.pmo_quotes%ROWTYPE;
  src public.pmo_quote_versions%ROWTYPE;
  v public.pmo_quote_versions%ROWTYPE;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO v FROM public.pmo_quote_versions WHERE operation_id = p_operation_id;
  IF FOUND THEN RETURN public.pmo_quote_version_json(v.id); END IF;
  SELECT * INTO q FROM public.pmo_quotes WHERE id = p_quote_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tienes acceso a ella' USING ERRCODE = '42501'; END IF;
  PERFORM public.pmo_quote_require_lead(q.lead_id, true);
  SELECT * INTO v FROM public.pmo_quote_versions WHERE quote_id = q.id AND status = 'borrador';
  IF FOUND THEN RETURN public.pmo_quote_version_json(v.id); END IF;
  SELECT * INTO src FROM public.pmo_quote_versions WHERE quote_id = q.id AND status = 'emitida' ORDER BY revision DESC LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no tiene una revisión emitida'; END IF;
  RETURN public.pmo_quote_copy_version(src, q.id, p_version_id, p_operation_id);
END $$;

-- Propuesta independiente (folio nuevo) a partir de cualquier versión. Idempotente por p_operation_id.
CREATE OR REPLACE FUNCTION public.pmo_quote_duplicate(p_version_id uuid, p_new_quote_id uuid, p_new_version_id uuid, p_operation_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  src public.pmo_quote_versions%ROWTYPE;
  v public.pmo_quote_versions%ROWTYPE;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO v FROM public.pmo_quote_versions WHERE operation_id = p_operation_id;
  IF FOUND THEN RETURN public.pmo_quote_version_json(v.id); END IF;
  SELECT * INTO src FROM public.pmo_quote_versions WHERE id = p_version_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'La versión no existe o no tienes acceso a ella' USING ERRCODE = '42501'; END IF;
  PERFORM public.pmo_quote_require_lead(src.lead_id, true);
  INSERT INTO public.pmo_quotes (id, lead_id, origin_import_id) VALUES (p_new_quote_id, src.lead_id, src.import_id);
  RETURN public.pmo_quote_copy_version(src, p_new_quote_id, p_new_version_id, p_operation_id);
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
      source_amount_cents, is_global, global_amount_cents, status, origin, page, evidence, incidents, extracted, manual_reason)
    VALUES (v_new, v.id, v.lead_id, it.position, it.chapter, it.item_key, it.description, it.unit, it.quantity, it.unit_price,
      it.source_amount_cents, it.is_global, it.global_amount_cents, it.status, it.origin, it.page, it.evidence, it.incidents,
      it.extracted, it.manual_reason);
    INSERT INTO public.pmo_quote_item_sources (item_id, source_row_id, lead_id, role)
    SELECT v_new, s.source_row_id, s.lead_id, s.role FROM public.pmo_quote_item_sources s WHERE s.item_id = it.id;
  END LOOP;
  PERFORM public.pmo_quote_refresh(v.id);
  PERFORM public.pmo_quote_audit_add(v.lead_id, p_quote_id, v.id, v.import_id, 'version', v.id::text, NULL,
    CASE WHEN p_quote_id = p_src.quote_id THEN 'revision_abierta' ELSE 'propuesta_duplicada' END,
    jsonb_build_object('from_version', p_src.id), NULL, NULL);
  RETURN public.pmo_quote_version_json(v.id);
END $$;

-- El usuario reencola un PDF que agotó sus intentos. No asigna folio ni revisión nuevos.
CREATE OR REPLACE FUNCTION public.pmo_quote_retry_job(p_version_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  j public.pmo_quote_jobs%ROWTYPE;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO j FROM public.pmo_quote_jobs WHERE version_id = p_version_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La versión no tiene emisión pendiente' USING ERRCODE = '42501'; END IF;
  PERFORM public.pmo_quote_require_lead(j.lead_id, false);
  IF j.status = 'fallido' THEN
    UPDATE public.pmo_quote_jobs SET status = 'pendiente', max_attempts = attempts + 3, next_attempt_at = now(), updated_at = now()
    WHERE id = j.id RETURNING * INTO j;
  END IF;
  RETURN to_jsonb(j) - 'locked_by';
END $$;

/* ───────────────────────── Renderizador de confianza (solo service_role) ───────────────────────── */

CREATE OR REPLACE FUNCTION public.pmo_quote_claim_job(p_worker text, p_lease_seconds int DEFAULT 120)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  j public.pmo_quote_jobs%ROWTYPE;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO j FROM public.pmo_quote_jobs
  WHERE next_attempt_at <= now()
    AND (status = 'pendiente' OR (status = 'procesando' AND lease_expires_at < now()))
  ORDER BY next_attempt_at, created_at
  FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.pmo_quote_jobs SET status = 'procesando', attempts = attempts + 1, locked_by = p_worker,
    lease_expires_at = now() + make_interval(secs => greatest(p_lease_seconds, 10)), updated_at = now()
  WHERE id = j.id RETURNING * INTO j;
  RETURN jsonb_build_object('job', to_jsonb(j), 'version', public.pmo_quote_version_json(j.version_id));
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_record_job_output(p_job_id uuid, p_worker text, p_sha256 text, p_bytes bigint)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  IF p_sha256 !~ '^[0-9a-f]{64}$' OR p_bytes <= 0 THEN RAISE EXCEPTION 'Huella o tamaño del PDF inválidos'; END IF;
  UPDATE public.pmo_quote_jobs SET output_sha256 = p_sha256, output_bytes = p_bytes, updated_at = now()
  WHERE id = p_job_id AND status = 'procesando' AND locked_by = p_worker AND lease_expires_at > now();
  IF NOT FOUND THEN RAISE EXCEPTION 'El trabajo ya no pertenece a este renderizador' USING ERRCODE = 'PT409'; END IF;
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_complete_job(p_job_id uuid, p_worker text, p_sha256 text, p_bytes bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  j public.pmo_quote_jobs%ROWTYPE;
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  SELECT * INTO j FROM public.pmo_quote_jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND OR j.status <> 'procesando' OR j.locked_by IS DISTINCT FROM p_worker OR j.lease_expires_at <= now() THEN
    RAISE EXCEPTION 'El trabajo ya no pertenece a este renderizador' USING ERRCODE = 'PT409';
  END IF;
  IF j.output_sha256 IS DISTINCT FROM p_sha256 OR j.output_bytes IS DISTINCT FROM p_bytes THEN
    RAISE EXCEPTION 'La huella del archivo subido no coincide con la registrada';
  END IF;
  UPDATE public.pmo_quote_jobs SET status = 'completado', completed_at = now(), lease_expires_at = NULL, updated_at = now()
  WHERE id = j.id;
  UPDATE public.pmo_quote_versions SET status = 'emitida', pdf_path = j.output_path, pdf_sha256 = p_sha256, pdf_bytes = p_bytes,
    completed_at = now(), template_id = j.template_id, updated_at = now()
  WHERE id = j.version_id AND status = 'pdf_pendiente';
  IF NOT FOUND THEN RAISE EXCEPTION 'La versión no estaba esperando su PDF'; END IF;
  INSERT INTO public.pmo_quote_audit (lead_id, version_id, entity, entity_id, field, action, after, actor)
  VALUES (j.lead_id, j.version_id, 'version', j.version_id::text, 'pdf', 'pdf_confirmado',
    jsonb_build_object('path', j.output_path, 'sha256', p_sha256, 'bytes', p_bytes, 'attempts', j.attempts), NULL);
  RETURN jsonb_build_object('version_id', j.version_id, 'path', j.output_path, 'sha256', p_sha256);
END $$;

CREATE OR REPLACE FUNCTION public.pmo_quote_fail_job(p_job_id uuid, p_worker text, p_error text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  PERFORM set_config('pmo_quote.rpc', 'on', true);
  UPDATE public.pmo_quote_jobs SET
    status = CASE WHEN attempts >= max_attempts THEN 'fallido' ELSE 'pendiente' END,
    locked_by = NULL, lease_expires_at = NULL, last_error = left(p_error, 2000),
    next_attempt_at = now() + make_interval(secs => least(600, 5 * attempts * attempts)), updated_at = now()
  WHERE id = p_job_id AND status = 'procesando' AND locked_by = p_worker;
END $$;

-- Objetos del bucket sin referencia tras un periodo de gracia. El renderizador los borra con la API de Storage.
CREATE OR REPLACE FUNCTION public.pmo_quote_orphan_objects(p_grace_minutes int DEFAULT 1440)
RETURNS SETOF text LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF to_regclass('storage.objects') IS NULL THEN RETURN; END IF;
  RETURN QUERY EXECUTE
    'SELECT o.name FROM storage.objects o
     WHERE o.bucket_id = ''pmo-quote-pdfs'' AND o.created_at < now() - make_interval(mins => $1)
       AND NOT EXISTS (SELECT 1 FROM public.pmo_quote_versions v WHERE v.pdf_path = o.name)
       AND NOT EXISTS (SELECT 1 FROM public.pmo_quote_jobs j WHERE j.output_path = o.name)'
    USING greatest(p_grace_minutes, 60);
END $$;

/* ───────────────────────── Historial de cargas ───────────────────────── */

CREATE OR REPLACE VIEW public.pmo_quote_import_overview WITH (security_invoker = true) AS
SELECT i.id, i.lead_id, i.file_name, i.file_size, i.file_sha256, i.page_count, i.status,
  CASE WHEN i.status IN ('iniciada', 'en_proceso')
        AND coalesce(i.lease_expires_at, i.last_progress_at + interval '2 minutes') < now() THEN 'interrumpida'
       ELSE i.status END AS effective_status,
  i.error_code, i.error_detail, i.parser_version, i.created_by, i.created_at, i.updated_at, i.last_progress_at,
  i.current_run_id, i.association_confirmed_at,
  coalesce(p.saved, 0) AS pages_saved, coalesce(p.failed, 0) AS pages_failed, coalesce(p.pending_capture, 0) AS pages_pending_capture,
  coalesce(vv.versions, '[]'::jsonb) AS versions,
  coalesce(vv.open_incidents, 0) AS open_incidents
FROM public.pmo_quote_imports i
LEFT JOIN LATERAL (
  SELECT count(*) FILTER (WHERE pg.status <> 'fallida') AS saved, count(*) FILTER (WHERE pg.status = 'fallida') AS failed,
         count(*) FILTER (WHERE pg.status = 'pendiente_captura') AS pending_capture
  FROM public.pmo_quote_pages pg WHERE pg.run_id = i.current_run_id
) p ON true
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object('quote_id', v.quote_id, 'version_id', v.id, 'status', v.status, 'revision', v.revision,
           'folio', q.folio) ORDER BY v.created_at) AS versions,
         sum(public.pmo_quote_open_blockers(v.id)) FILTER (WHERE v.status IN ('borrador', 'candidata'))::int AS open_incidents
  FROM public.pmo_quote_versions v JOIN public.pmo_quotes q ON q.id = v.quote_id WHERE v.import_id = i.id
) vv ON true;

REVOKE ALL ON public.pmo_quote_import_overview FROM PUBLIC, anon;
GRANT SELECT ON public.pmo_quote_import_overview TO authenticated;

/* ───────────────────────── Storage privado: solo el PDF emitido ───────────────────────── */

DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE NOTICE 'Sin esquema storage: el bucket pmo-quote-pdfs se crea al aplicar en Supabase';
    RETURN;
  END IF;
  INSERT INTO storage.buckets (id, name, public) VALUES ('pmo-quote-pdfs', 'pmo-quote-pdfs', false)
  ON CONFLICT (id) DO UPDATE SET public = false;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'allowed_mime_types') THEN
    EXECUTE 'UPDATE storage.buckets SET allowed_mime_types = ARRAY[''application/pdf''], file_size_limit = 52428800 WHERE id = ''pmo-quote-pdfs''';
  END IF;
  DROP POLICY IF EXISTS pmo_quote_pdfs_read ON storage.objects;
  -- Lectura solo de PDFs emitidos de proyectos visibles para quien pide la URL firmada. Sin escritura para usuarios.
  CREATE POLICY pmo_quote_pdfs_read ON storage.objects FOR SELECT TO authenticated
    USING (bucket_id = 'pmo-quote-pdfs' AND EXISTS (
      SELECT 1 FROM public.pmo_quote_versions v WHERE v.pdf_path = storage.objects.name AND v.status = 'emitida'));
END $$;

/* ───────────────────────── Permisos de las funciones ───────────────────────── */

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.pmo_quote_limits()', 'public.pmo_quote_require_lead(uuid,boolean)', 'public.pmo_quote_decimal(text,text)',
    'public.pmo_quote_cents(text,text)', 'public.pmo_quote_item_amount(numeric,numeric,boolean,bigint)', 'public.pmo_quote_money(bigint)',
    'public.pmo_quote_audit_add(uuid,uuid,uuid,uuid,text,text,text,text,jsonb,jsonb,text)',
    'public.pmo_quote_item_incidents(jsonb,numeric,numeric,bigint,boolean,bigint,text)', 'public.pmo_quote_refresh(uuid)',
    'public.pmo_quote_payments_norm(jsonb)',
    'public.pmo_quote_open_blockers(uuid)', 'public.pmo_quote_version_json(uuid)',
    'public.pmo_quote_register_import(uuid,uuid,text,bigint,text)', 'public.pmo_quote_start_run(uuid,uuid,text,integer,text)',
    'public.pmo_quote_save_pages(uuid,uuid,jsonb)', 'public.pmo_quote_set_import_status(uuid,text,text,text)',
    'public.pmo_quote_confirm_association(uuid,jsonb)', 'public.pmo_quote_insert_items(public.pmo_quote_versions,jsonb,text)',
    'public.pmo_quote_publish_draft(uuid,uuid,uuid,uuid,jsonb,jsonb)', 'public.pmo_quote_save_draft(uuid,integer,jsonb)',
    'public.pmo_quote_accept_candidate(uuid,integer)', 'public.pmo_quote_discard_candidate(uuid,text)',
    'public.pmo_quote_issue(uuid,uuid,integer)', 'public.pmo_quote_start_revision(uuid,uuid,uuid)',
    'public.pmo_quote_duplicate(uuid,uuid,uuid,uuid)', 'public.pmo_quote_copy_version(public.pmo_quote_versions,uuid,uuid,uuid)',
    'public.pmo_quote_retry_job(uuid)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['public.pmo_quote_claim_job(text,integer)', 'public.pmo_quote_record_job_output(uuid,text,text,bigint)',
    'public.pmo_quote_complete_job(uuid,text,text,bigint)', 'public.pmo_quote_fail_job(uuid,text,text)',
    'public.pmo_quote_orphan_objects(integer)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
  REVOKE ALL ON FUNCTION public.pmo_quote_guard_direct_write() FROM PUBLIC, anon;
  REVOKE ALL ON FUNCTION public.pmo_quote_guard_rules() FROM PUBLIC, anon;
END $$;

GRANT ALL ON public.pmo_quote_series, public.pmo_quote_imports, public.pmo_quote_runs, public.pmo_quote_pages,
  public.pmo_quote_source_rows, public.pmo_quotes, public.pmo_quote_versions, public.pmo_quote_items,
  public.pmo_quote_item_sources, public.pmo_quote_audit, public.pmo_quote_jobs, public.pmo_quote_import_overview TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
