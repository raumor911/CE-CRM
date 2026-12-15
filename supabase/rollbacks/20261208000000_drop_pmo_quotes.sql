-- Reversión de 20261208000000_pmo_quotes.sql.
-- La reversión normal es DESACTIVAR la bandera VITE_PMO_QUOTES y publicar: los expedientes se conservan.
-- Este script BORRA el módulo y solo procede si no hay ninguna propuesta emitida (datos de prueba).
-- Los PDFs del bucket pmo-quote-pdfs se borran aparte desde el panel de Storage.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.pmo_quote_versions') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.pmo_quote_versions WHERE status IN ('pdf_pendiente', 'emitida')) THEN
    RAISE EXCEPTION 'Hay propuestas PMO emitidas: no se borra nada. Desactiva la bandera VITE_PMO_QUOTES en su lugar';
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('storage.objects') IS NOT NULL THEN
    DROP POLICY IF EXISTS pmo_quote_pdfs_read ON storage.objects;
  END IF;
END $$;

DROP VIEW IF EXISTS public.pmo_quote_import_overview;
DROP TABLE IF EXISTS public.pmo_quote_jobs, public.pmo_quote_audit, public.pmo_quote_item_sources, public.pmo_quote_items,
  public.pmo_quote_versions, public.pmo_quotes, public.pmo_quote_source_rows, public.pmo_quote_pages, public.pmo_quote_runs,
  public.pmo_quote_imports, public.pmo_quote_series CASCADE;

DROP FUNCTION IF EXISTS public.pmo_quote_limits(), public.pmo_quote_require_lead(uuid, boolean), public.pmo_quote_decimal(text, text),
  public.pmo_quote_cents(text, text), public.pmo_quote_item_amount(numeric, numeric, boolean, bigint), public.pmo_quote_money(bigint),
  public.pmo_quote_audit_add(uuid, uuid, uuid, uuid, text, text, text, text, jsonb, jsonb, text),
  public.pmo_quote_item_incidents(jsonb, numeric, numeric, bigint, boolean, bigint, text), public.pmo_quote_refresh(uuid),
  public.pmo_quote_payments_norm(jsonb), public.pmo_quote_keep_resolution(jsonb, jsonb),
  public.pmo_quote_open_blockers(uuid), public.pmo_quote_version_json(uuid),
  public.pmo_quote_register_import(uuid, uuid, text, bigint, text), public.pmo_quote_start_run(uuid, uuid, text, integer, text),
  public.pmo_quote_save_pages(uuid, uuid, jsonb), public.pmo_quote_set_import_status(uuid, text, text, text),
  public.pmo_quote_confirm_association(uuid, jsonb), public.pmo_quote_publish_draft(uuid, uuid, uuid, uuid, jsonb, jsonb),
  public.pmo_quote_save_draft(uuid, integer, jsonb), public.pmo_quote_accept_candidate(uuid, integer),
  public.pmo_quote_discard_candidate(uuid, text), public.pmo_quote_issue(uuid, uuid, integer),
  public.pmo_quote_start_revision(uuid, uuid, uuid), public.pmo_quote_duplicate(uuid, uuid, uuid, uuid),
  public.pmo_quote_retry_job(uuid), public.pmo_quote_claim_job(text, integer),
  public.pmo_quote_record_job_output(uuid, text, text, bigint), public.pmo_quote_complete_job(uuid, text, text, bigint),
  public.pmo_quote_fail_job(uuid, text, text), public.pmo_quote_orphan_objects(integer),
  public.pmo_quote_guard_direct_write(), public.pmo_quote_guard_rules() CASCADE;

COMMIT;

NOTIFY pgrst, 'reload schema';
