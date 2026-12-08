/**
 * PmoRepo sobre una conexión PostgreSQL ya autenticada como un usuario (SET ROLE authenticated + request.uid).
 * Solo para pruebas y la vista previa local con PostgreSQL desechable: ejerce las MISMAS funciones y políticas RLS que
 * Supabase, sin credenciales ni red externa.
 */
import { PmoError, type PmoRepo } from '../../src/pmo/repo';

export interface SqlClient { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> }

const wrap = async <T>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code === 'PT409') throw new PmoError('conflict', err.message ?? '', err.code);
    if (err.code === '42501') throw new PmoError('forbidden', err.message ?? '', err.code);
    throw new PmoError('invalid', err.message ?? String(e), err.code);
  }
};

const one = async (c: SqlClient, sql: string, params: unknown[]) => wrap(c.query(sql, params).then(r => r.rows[0]?.r));
const j = (v: unknown) => JSON.stringify(v);

export function createPgPmoRepo(c: SqlClient, storage?: { read(path: string): Promise<Uint8Array | null> }): PmoRepo {
  return {
    registerImport: (id, leadId, name, size, parser) => one(c, 'SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5) AS r', [id, leadId, name, size, parser]),
    startRun: (importId, runId, sha, pages, ext) => one(c, 'SELECT public.pmo_quote_start_run($1,$2,$3,$4,$5) AS r', [importId, runId, sha, pages, ext]),
    savePages: (runId, batchId, pages) => one(c, 'SELECT public.pmo_quote_save_pages($1,$2,$3) AS r', [runId, batchId, j(pages)]),
    setImportStatus: (id, status, code, detail) => one(c, 'SELECT public.pmo_quote_set_import_status($1,$2,$3,$4) AS r', [id, status, code ?? null, detail ?? null]),
    confirmAssociation: async (id, detected) => { await wrap(c.query('SELECT public.pmo_quote_confirm_association($1,$2)', [id, j(detected)])); },
    publishDraft: (runId, op, quoteId, versionId, draft, items) =>
      one(c, 'SELECT public.pmo_quote_publish_draft($1,$2,$3,$4,$5,$6) AS r', [runId, op, quoteId, versionId, j(draft), j(items)]),
    listImports: leadId => wrap(c.query('SELECT * FROM public.pmo_quote_import_overview WHERE lead_id = $1 ORDER BY created_at DESC', [leadId]).then(r => r.rows)),
    getImport: id => wrap(c.query('SELECT * FROM public.pmo_quote_import_overview WHERE id = $1', [id]).then(r => r.rows[0] ?? null)),
    listPages: runId => wrap(c.query('SELECT * FROM public.pmo_quote_pages WHERE run_id = $1 ORDER BY page_number', [runId]).then(r => r.rows)),
    listSourceRows: runId => wrap(c.query('SELECT * FROM public.pmo_quote_source_rows WHERE run_id = $1 ORDER BY position', [runId]).then(r => r.rows)),
    listQuotes: leadId => wrap(c.query(`
      SELECT q.id, q.lead_id, q.folio, q.created_at,
        coalesce((SELECT jsonb_agg(jsonb_build_object('id', v.id, 'seq', v.seq, 'revision', v.revision, 'status', v.status,
          'total_cents', v.total_cents, 'issued_at', v.issued_at, 'pdf_sha256', v.pdf_sha256, 'pdf_path', v.pdf_path,
          'created_at', v.created_at, 'import_id', v.import_id,
          'job', (SELECT to_jsonb(jb) - 'locked_by' FROM public.pmo_quote_jobs jb WHERE jb.version_id = v.id)) ORDER BY v.seq DESC)
          FROM public.pmo_quote_versions v WHERE v.quote_id = q.id), '[]'::jsonb) AS versions
      FROM public.pmo_quotes q WHERE q.lead_id = $1 ORDER BY q.created_at DESC`, [leadId]).then(r => r.rows)),
    getVersion: id => one(c, 'SELECT public.pmo_quote_version_json($1) AS r', [id]).then(v => {
      if (!v) throw new PmoError('forbidden', 'La propuesta no existe o no tienes acceso a ella');
      return v;
    }),
    saveDraft: (id, lock, patch) => one(c, 'SELECT public.pmo_quote_save_draft($1,$2,$3) AS r', [id, lock, j(patch)]),
    acceptCandidate: (id, lock) => one(c, 'SELECT public.pmo_quote_accept_candidate($1,$2) AS r', [id, lock]),
    discardCandidate: async (id, reason) => { await wrap(c.query('SELECT public.pmo_quote_discard_candidate($1,$2)', [id, reason])); },
    issue: (id, op, lock) => one(c, 'SELECT public.pmo_quote_issue($1,$2,$3) AS r', [id, op, lock]),
    startRevision: (quoteId, op, versionId) => one(c, 'SELECT public.pmo_quote_start_revision($1,$2,$3) AS r', [quoteId, op, versionId]),
    duplicate: (versionId, quoteId, newVersionId, op) => one(c, 'SELECT public.pmo_quote_duplicate($1,$2,$3,$4) AS r', [versionId, quoteId, newVersionId, op]),
    retryJob: versionId => one(c, 'SELECT public.pmo_quote_retry_job($1) AS r', [versionId]),
    getJob: versionId => wrap(c.query(`SELECT id, version_id, status, attempts, max_attempts, last_error, next_attempt_at, output_path, completed_at
      FROM public.pmo_quote_jobs WHERE version_id = $1`, [versionId]).then(r => r.rows[0] ?? null)),
    async downloadPdf(path) {
      // Igual que Storage: la política de storage.objects decide si este usuario puede leer el objeto.
      const visible = await wrap(c.query(`SELECT 1 FROM storage.objects WHERE bucket_id = 'pmo-quote-pdfs' AND name = $1`, [path]));
      if (!visible.rows.length || !storage) throw new PmoError('forbidden', 'No se pudo descargar el PDF (sin acceso o aún no existe).');
      const bytes = await storage.read(path);
      if (!bytes) throw new PmoError('forbidden', 'El PDF no está en el almacenamiento.');
      return bytes;
    },
    listAudit: versionId => wrap(c.query('SELECT * FROM public.pmo_quote_audit WHERE version_id = $1 ORDER BY id', [versionId]).then(r => r.rows)),
  };
}

/** Envoltura que simula cortes de red en llamadas elegidas (pruebas de interrupción). */
export function flakyRepo(repo: PmoRepo, shouldFail: (method: string, callNo: number) => boolean): PmoRepo & { calls: string[] } {
  const calls: string[] = [];
  const counters = new Map<string, number>();
  const proxy = new Proxy(repo, {
    get(target, prop: string) {
      if (prop === 'calls') return calls;
      const fn = (target as any)[prop];
      if (typeof fn !== 'function') return fn;
      return async (...args: unknown[]) => {
        const n = (counters.get(prop) ?? 0) + 1;
        counters.set(prop, n);
        calls.push(prop);
        if (shouldFail(prop, n)) throw new PmoError('network', 'Sin conexión (simulada)');
        return fn.apply(target, args);
      };
    },
  });
  return proxy as PmoRepo & { calls: string[] };
}
