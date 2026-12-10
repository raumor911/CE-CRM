// /api/pmo-render: la función de Vercel que genera el PDF oficial al emitir. Lógica con dobles y el renderizador real;
// el flujo con PostgreSQL y RLS está en tests/db/pmoSession.db.ts. También verifica que api/pmo-render.js esté al día.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleRenderRequest, NOT_CONFIGURED, type JobStatus, type RenderEndpointDeps } from '../src/pmo/renderEndpoint';
import { renderPmoPdf } from '../src/pmo/pdf/renderPmo';
import type { ClaimedJob, WorkerPort } from '../src/pmo/worker';
import type { VersionJson } from '../src/pmo/types';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const V1 = '11111111-1111-4111-8111-111111111111';
const V2 = '22222222-2222-4222-8222-222222222222';

const version = (id: string, folio: string): VersionJson => ({
  id, quote_id: 'q', lead_id: 'l', seq: 1, revision: 1, status: 'pdf_pendiente', folio, import_id: null, run_id: null,
  based_on_version_id: null, lock_version: 1, issuer: {}, client: { name: 'Cliente Uno' }, project: { name: 'Módulos para aulas' },
  architect: { name: 'Arquitecto Ejemplo' }, scope: '', notes: [], payments: [{ pct: '100', label: 'Contra entrega' }],
  conditions: {}, issue_date: '2026-12-10', printed: {}, tax_rate: '0.16', adjustment_cents: '0', adjustment_reason: null,
  items_subtotal_cents: '100000', approved_subtotal_cents: '100000', tax_cents: '16000', total_cents: '116000', incidents: [],
  open_blockers: 0, template_id: 'pmo-quote-v1', pdf_path: null, pdf_sha256: null, pdf_bytes: null, issued_at: '2026-12-10T18:00:00Z',
  completed_at: null, created_at: '2026-12-10T18:00:00Z', updated_at: '2026-12-10T18:00:00Z',
  items: [{ id: 'i', position: 1, chapter: 'OBRA', item_key: 'A.01', description: 'Partida', unit: 'lote', quantity: '1', unit_price: '1000.00',
    source_amount_cents: '100000', is_global: false, global_amount_cents: null, approved_amount_cents: '100000', status: 'incluida',
    origin: 'extraida', page: 1, evidence: [], incidents: [], extracted: {}, manual_reason: null, sources: [] }],
} as unknown as VersionJson);

/** Cola en memoria con la misma semántica que la de PostgreSQL (FIFO, un intento por toma, fallo regresa a pendiente). */
function fakeQueue(ids: string[]) {
  const jobs = ids.map((id, i) => ({ id: `job-${i}`, versionId: id, status: 'pendiente' as JobStatus, attempts: 0, sha: '' }));
  const uploads: string[] = [];
  const port: WorkerPort = {
    async claim() {
      const j = jobs.find(x => x.status === 'pendiente');
      if (!j) return null;
      j.status = 'procesando'; j.attempts += 1;
      return { job: { id: j.id, output_path: `l/q/${j.versionId}.pdf`, template_id: 'pmo-quote-v1', attempts: j.attempts },
        version: version(j.versionId, `PMO-00000${jobs.indexOf(j) + 1}`) } as ClaimedJob;
    },
    async recordOutput(id, _w, sha) { jobs.find(x => x.id === id)!.sha = sha; },
    async upload(p, pdf) { assert.ok(pdf.byteLength > 1000); uploads.push(p); },
    async complete(id) { jobs.find(x => x.id === id)!.status = 'completado'; },
    async fail(id) { jobs.find(x => x.id === id)!.status = 'pendiente'; },
  };
  return { jobs, uploads, port, jobStatus: async (v: string) => jobs.find(x => x.versionId === v)?.status ?? null };
}

const realRender = (v: VersionJson) => renderPmoPdf(v, { resolveAsset: p => path.join(PUBLIC, p) });
const post = (body: unknown, token: string | null = 'tok') => new Request('http://x/api/pmo-render', {
  method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
});
const depsFor = (q: ReturnType<typeof fakeQueue>, extra: Partial<RenderEndpointDeps> = {}): RenderEndpointDeps => ({
  port: q.port, render: realRender, authorize: async t => (t === 'tok' ? 'ok' : 'unauthenticated'), jobStatus: q.jobStatus, workerId: 'w', ...extra,
});

test('pmo-render: rechaza método, sesión, versión inválida y servidor sin configurar sin tocar la cola', async () => {
  const q = fakeQueue([V1]);
  assert.equal((await handleRenderRequest(new Request('http://x', { method: 'GET' }), depsFor(q))).status, 405);
  assert.equal((await handleRenderRequest(post({ versionId: V1 }, null), depsFor(q))).status, 401);
  assert.equal((await handleRenderRequest(post({ versionId: 'x' }), depsFor(q))).status, 400);
  assert.equal((await handleRenderRequest(post({ versionId: V1 }, 'otro'), depsFor(q))).status, 401);
  assert.equal((await handleRenderRequest(post({ versionId: V1 }), depsFor(q, { authorize: async () => 'not_found' }))).status, 404);
  const r = await handleRenderRequest(post({ versionId: V1 }), depsFor(q, { port: null }));
  assert.equal(r.status, 503);
  assert.equal(((await r.json()) as { error: string }).error, NOT_CONFIGURED);
  assert.deepEqual(q.jobs.map(j => j.attempts), [0]);
});

test('pmo-render: genera el PDF real al momento y procesa antes los trabajos que esperaban en la cola', async () => {
  const q = fakeQueue([V2, V1]);
  const t0 = Date.now();
  const r = await handleRenderRequest(post({ versionId: V1 }), depsFor(q));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { status: 'completado', processed: 2 });
  assert.deepEqual(q.jobs.map(j => j.status), ['completado', 'completado']);
  assert.ok(q.jobs.every(j => /^[0-9a-f]{64}$/.test(j.sha)));
  assert.ok(Date.now() - t0 < 10_000, 'segundos, no espera de un worker');
});

test('pmo-render: si el render falla, el trabajo vuelve a la cola y responde sin lanzar', async () => {
  const q = fakeQueue([V1]);
  let calls = 0;
  const r = await handleRenderRequest(post({ versionId: V1 }), depsFor(q, { maxJobs: 1, render: async () => { calls++; throw new Error('fuente'); } }));
  assert.deepEqual(await r.json(), { status: 'pendiente', processed: 1 });
  assert.equal(calls, 1);
  assert.equal(q.uploads.length, 0);
});

test('pmo-render: no empieza otro trabajo después del presupuesto de tiempo', async () => {
  const q = fakeQueue([V2, V1]);
  let t = 0;
  const r = await handleRenderRequest(post({ versionId: V1 }), depsFor(q, { budgetMs: 1000, now: () => t, render: async v => { t += 1500; return realRender(v); } }));
  assert.deepEqual(await r.json(), { status: 'pendiente', processed: 1 });
});

test('api/pmo-render.js está al día con server/pmo-render.ts', async () => {
  const { bundle } = await import(pathToFileURL(path.join(ROOT, 'scripts/build-api.mjs')).href);
  assert.equal(readFileSync(path.join(ROOT, 'api/pmo-render.js'), 'utf8'), await bundle('pmo-render'), 'corre npm run build:api');
});

test('api/pmo-render.js GET: diagnóstico del generador (carga react-pdf con la fuente estándar) sin exponer secretos', async () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { SUPABASE_URL: 'http://x', SUPABASE_SERVICE_ROLE_KEY: 'llave-secreta-123', SUPABASE_ANON_KEY: 'anon-secreta', PMO_PUBLIC_DIR: PUBLIC });
    const mod = await import(`${pathToFileURL(path.join(ROOT, 'api/pmo-render.js')).href}?diagnostico`);
    const r: Response = await mod.GET();
    const text = await r.text();
    const body = JSON.parse(text);
    assert.equal(r.status, 200, text);
    assert.deepEqual([body.ok, body.render, body.fonts, body.logo, body.pdfkitStandardFonts, body.serviceKey], [true, true, true, true, true, true]);
    assert.ok(!text.includes('secreta'), 'no devuelve valores de variables');
  } finally { process.env = saved; }
});

test('vercel.json incluye en la función los archivos que Vercel no detecta (fuentes de pdfkit, fuentes y logotipo)', () => {
  const cfg = JSON.parse(readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const inc: string = cfg.functions['api/pmo-render.js'].includeFiles;
  for (const g of ['node_modules/pdfkit/js/**', 'public/fonts/**', 'public/media/branding/**']) assert.ok(inc.includes(g), g);
  assert.ok(cfg.rewrites[0].source.includes('api/'), 'las rutas /api no se reescriben a index.html');
});

/** Supabase simulado por HTTP: lo justo para que el archivo desplegado hable con él como con el real. */
async function fakeSupabase() {
  const q = fakeQueue([V1]);
  const calls: string[] = [];
  const stored: Record<string, number> = {};
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url!, 'http://x');
    const auth = req.headers.authorization ?? '';
    const send = (status: number, data: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    calls.push(`${req.method} ${u.pathname}`);
    if (u.pathname === '/auth/v1/user') {
      return auth === 'Bearer user-token' ? send(200, { id: 'u1', aud: 'authenticated', role: 'authenticated' }) : send(401, { msg: 'invalid JWT' });
    }
    if (u.pathname === '/rest/v1/pmo_quote_jobs') {
      const v = u.searchParams.get('version_id')?.replace('eq.', '') ?? '';
      const asUser = auth === 'Bearer user-token';
      const st = await q.jobStatus(v);
      // RLS: el usuario solo ve su trabajo; service_role lo ve todo.
      const row = st && (asUser || auth === 'Bearer service-key') ? { id: 'job', status: st } : null;
      return (req.headers.accept ?? '').includes('vnd.pgrst.object')
        ? (row ? send(200, row) : send(406, { code: 'PGRST116', message: 'no rows' })) : send(200, row ? [row] : []);
    }
    const rpc = /^\/rest\/v1\/rpc\/(\w+)$/.exec(u.pathname)?.[1];
    if (rpc) {
      if (auth !== 'Bearer service-key') return send(403, { message: 'solo service_role' });
      const a = JSON.parse(body.toString() || '{}');
      if (rpc === 'pmo_quote_claim_job') return send(200, await q.port.claim(a.p_worker, a.p_lease_seconds));
      if (rpc === 'pmo_quote_record_job_output') { await q.port.recordOutput(a.p_job_id, a.p_worker, a.p_sha256, a.p_bytes); return send(200, null); }
      if (rpc === 'pmo_quote_complete_job') {
        assert.ok(stored[q.jobs[0].versionId] > 1000, 'se subió antes de confirmar');
        await q.port.complete(a.p_job_id, a.p_worker, a.p_sha256, a.p_bytes); return send(200, null);
      }
      if (rpc === 'pmo_quote_fail_job') { await q.port.fail(a.p_job_id, a.p_worker, a.p_error); return send(200, null); }
    }
    const up = /^\/storage\/v1\/object\/pmo-quote-pdfs\/l\/q\/(.+)\.pdf$/.exec(u.pathname);
    if (up && req.method === 'POST' && auth === 'Bearer service-key') {
      assert.equal(body.subarray(0, 5).toString(), '%PDF-');
      stored[up[1]] = body.byteLength;
      return send(200, { Key: u.pathname });
    }
    send(404, { message: `no simulado: ${req.method} ${u.pathname}` });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { q, calls, stored, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test('api/pmo-render.js (el archivo que despliega Vercel): con supabase-js real genera, sube y confirma el PDF', async () => {
  const sb = await fakeSupabase();
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: 'service-key', SUPABASE_ANON_KEY: 'anon-key', PMO_PUBLIC_DIR: PUBLIC });
    const mod = await import(`${pathToFileURL(path.join(ROOT, 'api/pmo-render.js')).href}?con-llave`);
    assert.equal((await mod.POST(post({ versionId: V1 }, 'caducado'))).status, 401);
    assert.equal(sb.q.jobs[0].attempts, 0);
    const r: Response = await mod.POST(post({ versionId: V1 }, 'user-token'));
    assert.deepEqual(await r.json(), { status: 'completado', processed: 1 });
    assert.ok(sb.stored[V1] > 1000);
    assert.ok(sb.calls.includes('POST /rest/v1/rpc/pmo_quote_complete_job'));

    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const bare = await import(`${pathToFileURL(path.join(ROOT, 'api/pmo-render.js')).href}?sin-llave`);
    const r2: Response = await bare.POST(post({ versionId: V1 }, 'user-token'));
    assert.equal(r2.status, 503);
  } finally {
    process.env = saved;
    sb.close();
  }
});
