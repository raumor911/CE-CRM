/**
 * Acceso a datos de Cotizaciones PMO. La interfaz es lo único que conocen la interfaz de usuario y el controlador de
 * cargas. Implementaciones: Supabase (este archivo) y PostgreSQL directo para pruebas y vista previa de desarrollo.
 * Ninguna recibe nunca el binario del PDF original: solo texto, coordenadas y valores extraídos.
 */
import { supabase } from '../lib/supabase';
import type {
  AuditRow, DraftHeader, DraftItem, ImportOverview, ImportRow, JobRow, Limits, PageResult, PageRow, QuoteSummary, RunRow,
  SaveDraftPatch, SavedPageRef, SourceRowDb, VersionJson,
} from './types';

export type PmoErrorKind = 'conflict' | 'forbidden' | 'network' | 'invalid';
export class PmoError extends Error {
  constructor(public kind: PmoErrorKind, message: string, public code?: string) { super(message); }
}

export interface RegisterResult { import: ImportRow; limits: Limits; replayed: boolean }
export interface StartRunResult { rejected?: boolean; error_code?: string; run?: RunRow; pages?: SavedPageRef[]; limits: Limits }
export interface PublishResult { quote_id: string; version_id: string; status: string; replayed: boolean }
export interface IssueResult { version_id: string; folio: string; revision: number; status: string; job_id: string; replayed: boolean }

/** Página tal como viaja al servidor: sin tiempos locales. */
export type PagePayload = Omit<PageResult, 'ms'>;

export interface PmoRepo {
  registerImport(id: string, leadId: string, fileName: string, fileSize: number, parserVersion: string): Promise<RegisterResult>;
  startRun(importId: string, runId: string, sha256: string, pageCount: number, extractorVersion: string): Promise<StartRunResult>;
  savePages(runId: string, batchId: string, pages: PagePayload[]): Promise<{ pages_saved: number; page_count: number }>;
  setImportStatus(importId: string, status: 'parcial' | 'cancelada' | 'fallida', code?: string, detail?: string): Promise<ImportRow>;
  confirmAssociation(importId: string, detected: Record<string, unknown>): Promise<void>;
  publishDraft(runId: string, operationId: string, quoteId: string, versionId: string, draft: Omit<DraftHeader, never>, items: DraftItem[]): Promise<PublishResult>;
  listImports(leadId: string): Promise<ImportOverview[]>;
  getImport(importId: string): Promise<ImportOverview | null>;
  listPages(runId: string): Promise<PageRow[]>;
  listSourceRows(runId: string): Promise<SourceRowDb[]>;
  listQuotes(leadId: string): Promise<QuoteSummary[]>;
  getVersion(versionId: string): Promise<VersionJson>;
  saveDraft(versionId: string, expectedLock: number, patch: SaveDraftPatch): Promise<VersionJson>;
  acceptCandidate(candidateId: string, expectedDraftLock: number): Promise<VersionJson>;
  discardCandidate(candidateId: string, reason: string): Promise<void>;
  issue(versionId: string, operationId: string, expectedLock: number): Promise<IssueResult>;
  startRevision(quoteId: string, operationId: string, versionId: string): Promise<VersionJson>;
  duplicate(versionId: string, newQuoteId: string, newVersionId: string, operationId: string): Promise<VersionJson>;
  retryJob(versionId: string): Promise<JobRow>;
  getJob(versionId: string): Promise<JobRow | null>;
  downloadPdf(path: string): Promise<Uint8Array>;
  listAudit(versionId: string): Promise<AuditRow[]>;
  /** Pide al servidor (/api/pmo-render) que genere ya el PDF de una versión emitida. Opcional: sin él, espera la cola. */
  requestRender?(versionId: string): Promise<RenderRequestResult>;
}

/** ok: el servidor atendió (status del trabajo); unavailable: no hay generador en este entorno (404/503); error: otro fallo. */
export type RenderRequestResult =
  | { kind: 'ok'; status: JobRow['status'] | null }
  | { kind: 'unavailable'; message: string }
  | { kind: 'error'; message: string };

const mapError = (e: { code?: string; message?: string } | null | undefined): PmoError => {
  const msg = e?.message ?? 'Error desconocido';
  if (e?.code === 'PT409') return new PmoError('conflict', msg, e.code);
  if (e?.code === '42501' || /permission denied|no tienes acceso/i.test(msg)) return new PmoError('forbidden', msg, e?.code);
  if (!e?.code && /fetch|network|Failed to fetch|NetworkError|timeout/i.test(msg)) return new PmoError('network', 'Sin conexión con el servidor.');
  return new PmoError('invalid', msg, e?.code);
};

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  let res;
  try {
    res = await supabase.rpc(fn, args);
  } catch (e) {
    throw new PmoError('network', (e as Error).message || 'Sin conexión con el servidor.');
  }
  if (res.error) throw mapError(res.error);
  return res.data as T;
}

const BUCKET = 'pmo-quote-pdfs';

export const supabasePmoRepo: PmoRepo = {
  registerImport: (id, leadId, fileName, fileSize, parserVersion) =>
    rpc('pmo_quote_register_import', { p_import_id: id, p_lead_id: leadId, p_file_name: fileName, p_file_size: fileSize, p_parser_version: parserVersion }),
  startRun: (importId, runId, sha256, pageCount, extractorVersion) =>
    rpc('pmo_quote_start_run', { p_import_id: importId, p_run_id: runId, p_file_sha256: sha256, p_page_count: pageCount, p_extractor_version: extractorVersion }),
  savePages: (runId, batchId, pages) => rpc('pmo_quote_save_pages', { p_run_id: runId, p_batch_id: batchId, p_pages: pages }),
  setImportStatus: (importId, status, code, detail) =>
    rpc('pmo_quote_set_import_status', { p_import_id: importId, p_status: status, p_error_code: code ?? null, p_error_detail: detail ?? null }),
  confirmAssociation: (importId, detected) => rpc('pmo_quote_confirm_association', { p_import_id: importId, p_detected: detected }),
  publishDraft: (runId, operationId, quoteId, versionId, draft, items) =>
    rpc('pmo_quote_publish_draft', { p_run_id: runId, p_operation_id: operationId, p_quote_id: quoteId, p_version_id: versionId, p_draft: draft, p_items: items }),
  async listImports(leadId) {
    const { data, error } = await supabase.from('pmo_quote_import_overview').select('*').eq('lead_id', leadId).order('created_at', { ascending: false });
    if (error) throw mapError(error);
    return data as ImportOverview[];
  },
  async getImport(importId) {
    const { data, error } = await supabase.from('pmo_quote_import_overview').select('*').eq('id', importId).maybeSingle();
    if (error) throw mapError(error);
    return (data as ImportOverview) ?? null;
  },
  async listPages(runId) {
    const { data, error } = await supabase.from('pmo_quote_pages').select('*').eq('run_id', runId).order('page_number');
    if (error) throw mapError(error);
    return data as PageRow[];
  },
  async listSourceRows(runId) {
    // Paginado: un documento de 200 páginas puede superar el límite de filas por respuesta.
    const out: SourceRowDb[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase.from('pmo_quote_source_rows').select('*').eq('run_id', runId)
        .order('position').range(from, from + 999);
      if (error) throw mapError(error);
      out.push(...(data as SourceRowDb[]));
      if (!data || data.length < 1000) break;
    }
    return out;
  },
  async listQuotes(leadId) {
    const { data, error } = await supabase.from('pmo_quotes')
      .select('id, lead_id, folio, created_at, versions:pmo_quote_versions(id, seq, revision, status, total_cents, issued_at, pdf_sha256, pdf_path, created_at, import_id, job:pmo_quote_jobs(*))')
      .eq('lead_id', leadId).order('created_at', { ascending: false });
    if (error) throw mapError(error);
    return (data as unknown as QuoteSummary[]).map(q => ({
      ...q, versions: [...q.versions].map(v => ({ ...v, job: Array.isArray(v.job) ? v.job[0] ?? null : v.job ?? null })).sort((a, b) => b.seq - a.seq),
    }));
  },
  getVersion: versionId => rpc('pmo_quote_version_json', { p_version_id: versionId }),
  saveDraft: (versionId, expectedLock, patch) => rpc('pmo_quote_save_draft', { p_version_id: versionId, p_expected_lock: expectedLock, p_patch: patch }),
  acceptCandidate: (candidateId, lock) => rpc('pmo_quote_accept_candidate', { p_candidate_id: candidateId, p_expected_draft_lock: lock }),
  discardCandidate: (candidateId, reason) => rpc('pmo_quote_discard_candidate', { p_candidate_id: candidateId, p_reason: reason }),
  issue: (versionId, operationId, lock) => rpc('pmo_quote_issue', { p_version_id: versionId, p_operation_id: operationId, p_expected_lock: lock }),
  startRevision: (quoteId, operationId, versionId) => rpc('pmo_quote_start_revision', { p_quote_id: quoteId, p_operation_id: operationId, p_version_id: versionId }),
  duplicate: (versionId, newQuoteId, newVersionId, operationId) =>
    rpc('pmo_quote_duplicate', { p_version_id: versionId, p_new_quote_id: newQuoteId, p_new_version_id: newVersionId, p_operation_id: operationId }),
  retryJob: versionId => rpc('pmo_quote_retry_job', { p_version_id: versionId }),
  async requestRender(versionId) {
    const token = (await supabase.auth.getSession()).data.session?.access_token;
    if (!token) return { kind: 'error', message: 'Inicia sesión para generar el PDF.' };
    let res: Response;
    try {
      res = await fetch('/api/pmo-render', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ versionId }),
      });
    } catch (e) {
      return { kind: 'error', message: (e as Error).message || 'Sin conexión con el servidor.' };
    }
    const body = (res.headers.get('content-type') ?? '').includes('json') ? await res.json().catch(() => ({})) : {};
    if (res.ok && 'status' in body) return { kind: 'ok', status: body.status ?? null };
    // 404 sin JSON: la función no existe en este entorno (p. ej. vite dev). 503: falta la llave de servicio.
    if (res.status === 503 || (res.status === 404 && !('error' in body)) || (res.ok && !('status' in body))) {
      return { kind: 'unavailable', message: body.error ?? 'El generador de PDF no está disponible en este entorno.' };
    }
    return { kind: 'error', message: body.error ?? `El servidor respondió ${res.status}.` };
  },
  async getJob(versionId) {
    const { data, error } = await supabase.from('pmo_quote_jobs')
      .select('id, version_id, status, attempts, max_attempts, last_error, next_attempt_at, output_path, completed_at')
      .eq('version_id', versionId).maybeSingle();
    if (error) throw mapError(error);
    return (data as JobRow) ?? null;
  },
  async downloadPdf(path) {
    const { data, error } = await supabase.storage.from(BUCKET).download(path);
    if (error || !data) throw new PmoError('forbidden', 'No se pudo descargar el PDF (sin acceso o aún no existe).');
    return new Uint8Array(await data.arrayBuffer());
  },
  async listAudit(versionId) {
    const { data, error } = await supabase.from('pmo_quote_audit').select('*').eq('version_id', versionId).order('id');
    if (error) throw mapError(error);
    return data as AuditRow[];
  },
};
