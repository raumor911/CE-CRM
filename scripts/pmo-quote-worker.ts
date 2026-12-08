/**
 * Renderizador de Cotizaciones PMO para un entorno con Supabase. Lee la URL y la llave de servicio del entorno del
 * proceso (no se guardan en el repositorio) y procesa la cola hasta vaciarla, o en ciclo con --watch.
 *   SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… npx tsx scripts/pmo-quote-worker.ts [--watch]
 * Activarlo en un entorno es una decisión de operación pendiente (ver docs/cotizaciones-pmo.md).
 */
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { processNextJob, type WorkerPort } from '../src/pmo/worker';
import { renderPmoPdf } from '../src/pmo/pdf/renderPmo';

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en el entorno del proceso.');
  process.exit(2);
}
const sb = createClient(url, key, { auth: { persistSession: false } });
const BUCKET = 'pmo-quote-pdfs';
const PUBLIC = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../public');
const worker = `pmo-worker-${process.pid}`;

const call = async (fn: string, args: Record<string, unknown>) => {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return data;
};
const port: WorkerPort = {
  claim: (w, lease) => call('pmo_quote_claim_job', { p_worker: w, p_lease_seconds: lease }),
  recordOutput: async (id, w, sha, bytes) => { await call('pmo_quote_record_job_output', { p_job_id: id, p_worker: w, p_sha256: sha, p_bytes: bytes }); },
  async upload(p, pdf) {
    const { error } = await sb.storage.from(BUCKET).upload(p, pdf, { contentType: 'application/pdf', upsert: true });
    if (error) throw new Error(`Storage: ${error.message}`);
  },
  complete: async (id, w, sha, bytes) => { await call('pmo_quote_complete_job', { p_job_id: id, p_worker: w, p_sha256: sha, p_bytes: bytes }); },
  fail: async (id, w, err) => { await call('pmo_quote_fail_job', { p_job_id: id, p_worker: w, p_error: err }); },
};
const render = (v: Parameters<typeof renderPmoPdf>[0]) => renderPmoPdf(v, { resolveAsset: p => path.join(PUBLIC, p) });

const watch = process.argv.includes('--watch');
for (;;) {
  const r = await processNextJob(port, render, worker);
  if (r.kind === 'done') console.log(`PDF ${r.folio} confirmado (${r.bytes} bytes, ${r.ms} ms) sha256=${r.sha256}`);
  if (r.kind === 'failed') console.error(`Falló la versión ${r.versionId}: ${r.error}`);
  if (r.kind === 'none') {
    if (!watch) break;
    await new Promise(res => setTimeout(res, 5000));
  }
}
