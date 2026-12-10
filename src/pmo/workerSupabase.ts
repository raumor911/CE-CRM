/**
 * Puerto del renderizador de confianza sobre Supabase con service_role. Lo comparten el worker de línea de comandos
 * (scripts/pmo-quote-worker.ts) y la función de Vercel (server/pmo-render.ts). Nunca se importa desde el navegador.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ClaimedJob, WorkerPort } from './worker';

export const PMO_PDF_BUCKET = 'pmo-quote-pdfs';

export function supabaseWorkerPort(sb: SupabaseClient, bucket = PMO_PDF_BUCKET): WorkerPort {
  const call = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await sb.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message}`);
    return data;
  };
  return {
    claim: async (w, lease) => (await call('pmo_quote_claim_job', { p_worker: w, p_lease_seconds: lease })) as ClaimedJob | null,
    recordOutput: async (id, w, sha, bytes) => { await call('pmo_quote_record_job_output', { p_job_id: id, p_worker: w, p_sha256: sha, p_bytes: bytes }); },
    async upload(p, pdf) {
      const { error } = await sb.storage.from(bucket).upload(p, pdf, { contentType: 'application/pdf', upsert: true });
      if (error) throw new Error(`Storage: ${error.message}`);
    },
    complete: async (id, w, sha, bytes) => { await call('pmo_quote_complete_job', { p_job_id: id, p_worker: w, p_sha256: sha, p_bytes: bytes }); },
    fail: async (id, w, err) => { await call('pmo_quote_fail_job', { p_job_id: id, p_worker: w, p_error: err }); },
  };
}
