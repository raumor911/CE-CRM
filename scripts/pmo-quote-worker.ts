/**
 * Renderizador de Cotizaciones PMO para un entorno con Supabase, como proceso aparte. Lee la URL y la llave de servicio del
 * entorno del proceso (no se guardan en el repositorio) y procesa la cola hasta vaciarla, o en ciclo con --watch.
 *   SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… npx tsx scripts/pmo-quote-worker.ts [--watch]
 * En producción el PDF lo genera la función de Vercel /api/pmo-render al emitir; este script queda como respaldo para
 * vaciar la cola a mano o para propuestas que excedan el tiempo de la función (ver docs/cotizaciones-pmo.md).
 */
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { processNextJob } from '../src/pmo/worker';
import { supabaseWorkerPort } from '../src/pmo/workerSupabase';
import { renderPmoPdf } from '../src/pmo/pdf/renderPmo';

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en el entorno del proceso.');
  process.exit(2);
}
const sb = createClient(url, key, { auth: { persistSession: false } });
const PUBLIC = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../public');
const worker = `pmo-worker-${process.pid}`;
const port = supabaseWorkerPort(sb);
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
