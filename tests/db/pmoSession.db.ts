// Cotizaciones PMO de extremo a extremo en un PostgreSQL DESECHABLE: carga real con pdf.js, guardado por lotes,
// corte e interrupción, consulta desde otra sesión sin el original, reanudación con verificación de huella,
// conciliación, emisión con folio, renderizado real del PDF y descarga verificada. Datos sintéticos.
//   PG_DEPS_DIR=/ruta/con/embedded-postgres+pg npx tsx tests/db/pmoSession.db.ts
// Con PMO_EVIDENCE_DIR=/ruta se guardan los PDF emitidos y las mediciones.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPgPmoRepo, flakyRepo, type SqlClient } from '../helpers/pmoPgRepo';
import { nodePdfjs } from '../helpers/pmoExtractAll';
import { exampleAulas, exampleSalaEspera, longEstimate } from '../fixtures/pmo/fixtures';
import { buildPdf, corruptPdf } from '../fixtures/pmo/pdfWriter';
import { ImportSession, type FileLike, type SessionDeps } from '../../src/pmo/importSession';
import { processNextJob, type WorkerPort } from '../../src/pmo/worker';
import { renderPmoPdf } from '../../src/pmo/pdf/renderPmo';
import { handleRenderRequest, type RenderEndpointDeps } from '../../src/pmo/renderEndpoint';
import { sha256Hex } from '../../src/pmo/pdfSource';
import type { PmoRepo } from '../../src/pmo/repo';
import type { VersionJson } from '../../src/pmo/types';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const req = createRequire(path.join(process.env.PG_DEPS_DIR ?? ROOT, 'package.json'));
const { default: EmbeddedPostgres } = await import(pathToFileURL(req.resolve('embedded-postgres')).href);
const pg = req('pg');
const { setupPmoBase, ROLES_SQL, OWNER, READER, OUTSIDER } = await import(pathToFileURL(path.join(ROOT, 'tests/helpers/pmoDb.mjs')).href);
const read = (f: string) => fs.readFileSync(path.join(ROOT, 'supabase', f), 'utf8');
const EVIDENCE = process.env.PMO_EVIDENCE_DIR;
if (EVIDENCE) fs.mkdirSync(EVIDENCE, { recursive: true });

const PORT = Number(process.env.PG_TEST_PORT ?? 54347);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmo-session-'));
const storageDir = path.join(dataDir, 'storage');
const server = new EmbeddedPostgres({ databaseDir: path.join(dataDir, 'db'), user: 'postgres', password: 'postgres', port: PORT, persistent: false, onLog: () => {} });
await server.initialise();
await server.start();
const clients: any[] = [];
const connect = async () => {
  const c = new pg.Client({ host: '127.0.0.1', port: PORT, user: 'postgres', password: 'postgres', database: 'postgres' });
  await c.connect();
  clients.push(c);
  return c;
};
const as = async (uid: string) => {
  const c = await connect();
  await c.query(`SET request.uid = '${uid}'`);
  await c.query('SET ROLE authenticated');
  return c;
};
const storage = { read: async (p: string) => (fs.existsSync(path.join(storageDir, p)) ? new Uint8Array(fs.readFileSync(path.join(storageDir, p))) : null) };
const measurements: Record<string, unknown> = {};
const results: Array<[string, string]> = [];
let failed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  try { await fn(); results.push(['ok', name]); console.log('ok  ', name); }
  catch (e) { failed++; results.push(['FAIL', name]); console.log('FAIL', name, '\n     ', (e as Error).stack?.split('\n').slice(0, 4).join('\n      ')); }
};
const fileOf = (bytes: Uint8Array, name = 'estimacion.pdf'): FileLike => ({ name, size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer });
const PUBLIC = path.join(ROOT, 'public');
const render = (v: VersionJson) => renderPmoPdf(v, { resolveAsset: p => path.join(PUBLIC, p) });

try {
  const admin = await connect();
  await admin.query(ROLES_SQL);
  await setupPmoBase(admin, read);
  await admin.query(read('migrations/20261208000000_pmo_quotes.sql'));
  const lead = (await admin.query(`INSERT INTO public.leads (lead_name, project_name, user_id, readers, pmo_stage, budget, stage)
    VALUES ('Escuela Ejemplo', 'Módulos para aulas', $1, $2, 'Propuesta', 12345, 'Ganado') RETURNING id`, [OWNER, [READER]])).rows[0].id;
  const lead2 = (await admin.query(`INSERT INTO public.leads (lead_name, project_name, user_id, readers, pmo_stage)
    VALUES ('Comercial Norte', 'Bodega y sala de espera', $1, '{}', 'Propuesta') RETURNING id`, [OWNER])).rows[0].id;
  const workerConn = await connect();
  await workerConn.query('SET ROLE service_role');
  const port: WorkerPort = {
    claim: async (w, lease) => (await workerConn.query('SELECT public.pmo_quote_claim_job($1,$2) AS r', [w, lease])).rows[0].r,
    recordOutput: async (id, w, sha, bytes) => { await workerConn.query('SELECT public.pmo_quote_record_job_output($1,$2,$3,$4)', [id, w, sha, bytes]); },
    async upload(p, pdf) {
      fs.mkdirSync(path.dirname(path.join(storageDir, p)), { recursive: true });
      fs.writeFileSync(path.join(storageDir, p), pdf);
      await workerConn.query(`INSERT INTO storage.objects (bucket_id, name, metadata) VALUES ('pmo-quote-pdfs', $1, '{}')
        ON CONFLICT (bucket_id, name) DO NOTHING`, [p]);
    },
    complete: async (id, w, sha, bytes) => { await workerConn.query('SELECT public.pmo_quote_complete_job($1,$2,$3,$4)', [id, w, sha, bytes]); },
    fail: async (id, w, err) => { await workerConn.query('SELECT public.pmo_quote_fail_job($1,$2,$3)', [id, w, err]); },
  };
  const ownerConn = await as(OWNER);
  const sent: string[] = [];
  const spy = (repo: PmoRepo): PmoRepo => new Proxy(repo, {
    get(t, prop: string) {
      const fn = (t as any)[prop];
      return typeof fn !== 'function' ? fn : (...args: unknown[]) => { sent.push(JSON.stringify(args)); return fn.apply(t, args); };
    },
  });
  const ownerRepo = spy(createPgPmoRepo(ownerConn as SqlClient, storage));
  const readerRepo = createPgPmoRepo(await as(READER) as SqlClient, storage);
  const outsiderRepo = createPgPmoRepo(await as(OUTSIDER) as SqlClient, storage);
  const deps = (repo: PmoRepo, leadId = lead, extra: Partial<SessionDeps> = {}): SessionDeps => ({
    repo, pdfjs: nodePdfjs, leadId, lead: leadId === lead ? { lead_name: 'Escuela Ejemplo', project_name: 'Módulos para aulas' } : { lead_name: 'Comercial Norte', project_name: 'Bodega y sala de espera' },
    issuer: { companyName: 'Creativos Espacios' }, sleep: async () => {}, ...extra,
  });
  const commercial = async () => ({
    series: (await admin.query('SELECT quote_type, last_number::text FROM public.quote_folio_series ORDER BY 1')).rows,
    lead: (await admin.query('SELECT stage, budget::text, pmo_stage, payment_confirmed FROM public.leads WHERE id = $1', [lead])).rows[0],
    quotes: (await admin.query('SELECT count(*)::int AS n FROM public.quotes')).rows[0].n,
  });
  const before = await commercial();

  const pdfText = async (bytes: Uint8Array) => {
    const doc = await (nodePdfjs as any).getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
    const pages: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const tc = await (await doc.getPage(n)).getTextContent();
      pages.push(tc.items.map((i: any) => i.str).join(' '));
    }
    return pages;
  };

  const emitExample = async (fx: ReturnType<typeof exampleAulas>, leadId: string, adjustment: string, label: string) => {
    const s = new ImportSession(deps(ownerRepo, leadId));
    const st = await s.start(fileOf(fx.pdf, `${label}.pdf`));
    assert.equal(st.phase, 'completada', st.message ?? '');
    let v = await ownerRepo.getVersion(st.versionId!);
    assert.equal(v.items.length, fx.expected.items);
    assert.equal(BigInt(v.items_subtotal_cents!), fx.expected.sumCents);
    assert.ok(v.incidents.some(i => i.id === 'reconcile' && i.difference_cents === adjustment), 'diferencia de un centavo detectada');
    assert.ok(v.incidents.some(i => i.id === 'tax_rate'), 'la tasa no se supone');
    await assert.rejects(ownerRepo.issue(v.id, crypto.randomUUID(), v.lock_version), /incidencia/);
    const globals = v.items.filter(i => i.incidents.some(x => x.id === 'global'));
    v = await ownerRepo.saveDraft(v.id, v.lock_version, {
      fields: { tax_rate: '0.16', adjustment_cents: adjustment, adjustment_reason: 'Redondeo del documento fuente: el subtotal impreso difiere un centavo de la suma visible' },
      resolutions: globals.map(i => ({ item_id: i.id, incident_id: 'global', resolution: 'Aprobada como partida global por el arquitecto' })),
    });
    assert.equal(v.open_blockers, 0, JSON.stringify(v.incidents));
    assert.deepEqual([BigInt(v.approved_subtotal_cents!), BigInt(v.tax_cents!), BigInt(v.total_cents!)],
      [fx.expected.subtotalCents, fx.expected.ivaCents, fx.expected.totalCents]);
    // Vista previa local con marca de borrador (no se sube).
    const preview = await renderPmoPdf(v, { draft: true, resolveAsset: p => path.join(PUBLIC, p) });
    assert.ok((await pdfText(preview)).join(' ').includes('BORRADOR'));
    const op = crypto.randomUUID();
    const [a, b] = await Promise.all([ownerRepo.issue(v.id, op, v.lock_version), ownerRepo.issue(v.id, op, v.lock_version)]);
    assert.equal(a.folio, b.folio, 'doble clic: un solo folio');
    const t0 = Date.now();
    const out = await processNextJob(port, render, 'w-test');
    assert.equal(out.kind, 'done');
    const issued = await ownerRepo.getVersion(v.id);
    assert.deepEqual([issued.status, issued.folio, issued.revision], ['emitida', a.folio, 1]);
    const downloaded = await (leadId === lead ? readerRepo : ownerRepo).downloadPdf(issued.pdf_path!); // el lector solo tiene el expediente 1
    assert.equal(await sha256Hex(downloaded), issued.pdf_sha256, 'el PDF descargado tiene la huella registrada');
    await assert.rejects(outsiderRepo.downloadPdf(issued.pdf_path!), /sin acceso/);
    const text = (await pdfText(downloaded)).join(' ');
    for (const needle of [a.folio, 'Propuesta de proyecto',
      `$${(fx.expected.totalCents / 100n).toLocaleString('en-US')}.${(fx.expected.totalCents % 100n).toString().padStart(2, '0')}`, 'IVA 16 %', 'RFC']) {
      assert.ok(text.includes(needle), `el PDF contiene «${needle}»`);
    }
    // Decisión de Raúl (2026-12-08): el ajuste de conciliación, «Suma de partidas» y «Atención a clientes» no se imprimen.
    for (const absent of ['Ajuste de conciliación', 'Suma de partidas', 'Atención a clientes']) assert.ok(!text.includes(absent), `el PDF no contiene «${absent}»`);
    assert.ok(!text.includes('BORRADOR'), 'el PDF emitido no lleva marca de borrador');
    if (EVIDENCE) fs.writeFileSync(path.join(EVIDENCE, `${label}-${a.folio}-R1.pdf`), downloaded);
    measurements[`render_${label}_ms`] = Date.now() - t0;
    return { version: issued, folio: a.folio, quoteId: st.quoteId! };
  };

  let aulas: Awaited<ReturnType<typeof emitExample>>;
  await test('ET ejemplo 1: carga, revisión con ajuste −0.01, emisión PMO-000001, PDF con identidad y huella verificada', async () => {
    aulas = await emitExample(exampleAulas(), lead, '-1', 'aulas');
    assert.equal(aulas.folio, 'PMO-000001');
  });

  await test('ET ejemplo 2: carga, ajuste +0.01, total 556,970.82, folio independiente PMO-000002', async () => {
    const r = await emitExample(exampleSalaEspera(), lead2, '1', 'sala-espera');
    assert.equal(r.folio, 'PMO-000002');
    assert.ok(r.version.conditions.exclusions?.some(e => /transporte/.test(e)));
  });

  await test('historial: revisión 2 conserva folio y la 1 su PDF y huella; independiente recibe folio nuevo', async () => {
    const rev = await ownerRepo.startRevision(aulas.quoteId, crypto.randomUUID(), crypto.randomUUID());
    const v2 = await ownerRepo.saveDraft(rev.id, rev.lock_version, { fields: { scope: 'Alcance actualizado por el cliente' }, reason: 'Cambio solicitado' });
    const r2 = await ownerRepo.issue(v2.id, crypto.randomUUID(), v2.lock_version);
    assert.deepEqual([r2.folio, r2.revision], ['PMO-000001', 2]);
    assert.equal((await processNextJob(port, render, 'w-test')).kind, 'done');
    const r1Again = await readerRepo.downloadPdf(aulas.version.pdf_path!);
    assert.equal(await sha256Hex(r1Again), aulas.version.pdf_sha256, 'la revisión 1 se descarga con la misma huella');
    const v2Issued = await ownerRepo.getVersion(v2.id);
    const text2 = (await pdfText(await readerRepo.downloadPdf(v2Issued.pdf_path!))).join(' ');
    assert.ok(text2.includes('Rev. 2'));
    if (EVIDENCE) fs.writeFileSync(path.join(EVIDENCE, `aulas-PMO-000001-R2.pdf`), await readerRepo.downloadPdf(v2Issued.pdf_path!));
    const dup = await ownerRepo.duplicate(aulas.version.id, crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID());
    const r3 = await ownerRepo.issue(dup.id, crypto.randomUUID(), dup.lock_version);
    assert.equal(r3.folio, 'PMO-000003');
    assert.equal((await processNextJob(port, render, 'w-test')).kind, 'done');
  });

  await test('/api/pmo-render: al emitir, la función genera el PDF al momento; sin sesión o sin acceso no lo dispara', async () => {
    const rev = await ownerRepo.startRevision(aulas.quoteId, crypto.randomUUID(), crypto.randomUUID());
    const r = await ownerRepo.issue(rev.id, crypto.randomUUID(), rev.lock_version);
    assert.deepEqual([r.folio, r.revision], ['PMO-000001', 3]);
    const conns: Record<string, any> = { owner: ownerConn, outsider: await as(OUTSIDER) };
    const deps: RenderEndpointDeps = {
      port, render, workerId: 'vercel-test',
      // Igual que en producción: el token identifica al usuario y la RLS decide si ve el trabajo de esa versión.
      authorize: async (token, id) => {
        const c = conns[token];
        if (!c) return 'unauthenticated';
        return (await c.query('SELECT 1 FROM public.pmo_quote_jobs WHERE version_id = $1', [id])).rowCount ? 'ok' : 'not_found';
      },
      jobStatus: async id => (await workerConn.query('SELECT status FROM public.pmo_quote_jobs WHERE version_id = $1', [id])).rows[0]?.status ?? null,
    };
    const call = (token: string) => handleRenderRequest(new Request('http://x/api/pmo-render', {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ versionId: rev.id }),
    }), deps);
    assert.equal((await call('caducado')).status, 401);
    assert.equal((await call('outsider')).status, 404);
    assert.equal(await deps.jobStatus(rev.id), 'pendiente', 'sin acceso no se procesa nada');
    const t0 = Date.now();
    const res = await call('owner');
    measurements.api_render_ms = Date.now() - t0;
    assert.deepEqual(await res.json(), { status: 'completado', processed: 1 });
    const issued = await ownerRepo.getVersion(rev.id);
    assert.equal(issued.status, 'emitida');
    assert.equal(await sha256Hex(await readerRepo.downloadPdf(issued.pdf_path!)), issued.pdf_sha256);
    assert.deepEqual(await (await call('owner')).json(), { status: 'completado', processed: 0 }, 'repetir la llamada no vuelve a generar');
  });

  let foreignVersion = '';
  await test('documento de otro cliente: se pide confirmar la asociación y queda en bitácora', async () => {
    const s = new ImportSession(deps(ownerRepo, lead));
    const asked = new Promise<void>(res => s.subscribe(st => { if (st.phase === 'confirmar_asociacion') res(); }));
    const done = s.start(fileOf(exampleSalaEspera().pdf, 'otra.pdf'));
    await asked;
    assert.match(s.state.detected?.client ?? '', /Cliente Dos/);
    s.confirmAssociation(true);
    const st = await done;
    assert.equal(st.phase, 'completada');
    foreignVersion = st.versionId!;
    const a = await admin.query(`SELECT count(*)::int AS n FROM public.pmo_quote_audit WHERE import_id = $1 AND field = 'association'`, [st.importId]);
    assert.equal(a.rows[0].n, 1);
  });

  await test('edición desactualizada: la segunda sesión recibe conflicto y no pisa cambios', async () => {
    const other = createPgPmoRepo(await as(OWNER) as SqlClient, storage);
    const mine = await ownerRepo.getVersion(foreignVersion);
    const theirs = await other.getVersion(foreignVersion);
    await ownerRepo.saveDraft(mine.id, mine.lock_version, { fields: { scope: 'Cambio de la primera sesión' } });
    await assert.rejects(other.saveDraft(theirs.id, theirs.lock_version, { fields: { scope: 'Cambio viejo' } }),
      (e: unknown) => (e as { kind?: string }).kind === 'conflict');
    assert.equal((await other.getVersion(foreignVersion)).scope, 'Cambio de la primera sesión');
  });

  const long = longEstimate({ pages: 200, seed: 11, rotateEvery: 23, scanEvery: 37, annexAt: [120], altHeaderFrom: 150, carry: true });
  let longImport = '';
  await test('estimación larga (200 págs., ≥2000 partidas) interrumpida tras la página 73: queda «interrumpida» con lo confirmado', async () => {
    assert.ok(long.expected.items >= 2000);
    const s = new ImportSession(deps(ownerRepo, lead, { stopAfterPage: 73 }));
    const t0 = Date.now();
    const st = await s.start(fileOf(long.pdf, 'estimacion-larga.pdf'));
    measurements.long_session_a_ms = Date.now() - t0;
    measurements.long_session_a_pages = st.saved;
    longImport = st.importId;
    assert.equal(st.phase, 'pausada');
    assert.equal(st.saved, 73);
    // Nadie avisó al servidor (pestaña cerrada). Al vencer el bloqueo, la carga aparece interrumpida.
    await admin.query('SET session_replication_role = replica');
    await admin.query(`UPDATE public.pmo_quote_imports SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`, [longImport]);
    await admin.query('SET session_replication_role = origin');
    const ov = await readerRepo.getImport(longImport);
    assert.equal(ov?.effective_status, 'interrumpida');
  });

  await test('otra sesión consulta la carga interrumpida sin el original: páginas, texto, filas extraídas y evidencia', async () => {
    const other = createPgPmoRepo(await as(OWNER) as SqlClient, storage);
    const ov = (await other.getImport(longImport))!;
    const pages = await other.listPages(ov.current_run_id!);
    assert.equal(pages.length, 73);
    assert.ok(pages.every(p => p.status === 'guardada' || p.status === 'pendiente_captura'));
    assert.ok(pages[0].blocks.length > 10 && pages[0].text.includes('IMPORTE'));
    const rows = await other.listSourceRows(ov.current_run_id!);
    const partidas = rows.filter(r => r.kind === 'partida');
    assert.ok(partidas.length > 700, `${partidas.length} partidas guardadas`);
    assert.ok(partidas.every(r => r.evidence.some(e => e.field === 'amount' && e.rect.length === 4)));
    const readerView = await readerRepo.listSourceRows(ov.current_run_id!);
    assert.equal(readerView.length, rows.length, 'el lector del expediente también consulta');
    assert.equal((await outsiderRepo.listSourceRows(ov.current_run_id!)).length, 0, 'sin acceso no ve nada');
  });

  await test('reanudar exige el mismo archivo: otra huella se rechaza sin tocar el servidor', async () => {
    const other = flakyRepo(createPgPmoRepo(await as(OWNER) as SqlClient, storage), () => false);
    const ov = (await other.getImport(longImport))!;
    const s = new ImportSession(deps(other, lead), ov);
    const st = await s.resume(fileOf(exampleAulas().pdf, 'otro.pdf'));
    assert.equal(st.phase, 'fallida');
    assert.match(st.message ?? '', /huella SHA-256 no coincide/);
    assert.ok(!other.calls.includes('startRun') && !other.calls.includes('savePages'));
  });

  await test('reanudar con el original desde otra sesión: continúa en la página 74, sin duplicados, y el borrador cuadra', async () => {
    const other = createPgPmoRepo(await as(OWNER) as SqlClient, storage);
    const ov = (await other.getImport(longImport))!;
    const s = new ImportSession(deps(other, lead), ov);
    const t0 = Date.now();
    const st = await s.resume(fileOf(long.pdf, 'estimacion-larga.pdf'));
    measurements.long_session_b_ms = Date.now() - t0;
    assert.equal(st.phase, 'completada', st.message ?? '');
    assert.equal(st.analyzed, 200 - 73, 'solo se analizaron las páginas faltantes');
    const dupes = await admin.query(`SELECT count(*)::int AS n FROM (SELECT page_number FROM public.pmo_quote_pages WHERE run_id = $1
      GROUP BY page_number HAVING count(*) > 1) x`, [ov.current_run_id]);
    assert.equal(dupes.rows[0].n, 0);
    const v = await other.getVersion(st.versionId!);
    assert.equal(v.items.length, long.expected.items);
    assert.equal(BigInt(v.items_subtotal_cents!), long.expected.sumCents);
    const scanIncidents = v.incidents.filter(i => i.type === 'pagina_sin_leer');
    assert.equal(scanIncidents.length, long.expected.scans, 'cada escaneo bloquea hasta capturarlo o justificarlo');
    measurements.long_items = v.items.length;
    measurements.long_pdf_bytes = long.pdf.byteLength;
    // Se resuelven los escaneos y se emite: mide el renderizado de un PDF con más de 2000 partidas.
    const resolved = await other.saveDraft(v.id, v.lock_version, {
      fields: { tax_rate: '0.16' },
      resolutions: scanIncidents.map(i => ({ incident_id: i.id, resolution: 'Página escaneada revisada: anexo fotográfico sin partidas' })),
    });
    assert.equal(resolved.open_blockers, 0, JSON.stringify(resolved.incidents.filter(i => i.status === 'abierta')).slice(0, 400));
    const r = await other.issue(resolved.id, crypto.randomUUID(), resolved.lock_version);
    const t1 = Date.now();
    const out = await processNextJob(port, render, 'w-test', 600);
    measurements.long_render_ms = Date.now() - t1;
    assert.equal(out.kind, 'done', JSON.stringify(out));
    if (out.kind === 'done') measurements.long_render_bytes = out.bytes;
    const issued = await other.getVersion(resolved.id);
    const pdf = await readerRepo.downloadPdf(issued.pdf_path!);
    const pages = await pdfText(pdf);
    measurements.long_render_pages = pages.length;
    assert.ok(pages.slice(1).every(p => p.includes('Importe') && p.includes(r.folio)), 'folio y columnas repetidos en cada página');
    if (EVIDENCE) fs.writeFileSync(path.join(EVIDENCE, `larga-${r.folio}-R1.pdf`), pdf);
  });

  await test('corte de red al guardar: pausa con lo analizado en memoria y continúa con el mismo lote, sin duplicados', async () => {
    const fx = longEstimate({ pages: 51, rotateEvery: 17, scanEvery: 25, annexAt: [40], altHeaderFrom: 30, carry: true });
    const conn = await as(OWNER);
    const repo = flakyRepo(createPgPmoRepo(conn as SqlClient, storage), (m, n) => m === 'savePages' && n >= 3 && n <= 5);
    const s = new ImportSession(deps(repo, lead));
    let st = await s.start(fileOf(fx.pdf, 'corte.pdf'));
    assert.equal(st.phase, 'pausada');
    assert.match(st.message ?? '', /Sin conexión/);
    assert.equal(st.saved, 10);
    assert.equal((await repo.getImport(st.importId))!.status, 'parcial');
    st = await s.continue();
    assert.equal(st.phase, 'completada', st.message ?? '');
    const v = await repo.getVersion(st.versionId!);
    assert.equal(v.items.length, fx.expected.items);
    assert.equal(BigInt(v.items_subtotal_cents!), fx.expected.sumCents);
  });

  await test('«Carga sin registrar»: sin red al seleccionar, se reintenta con el mismo identificador', async () => {
    const conn = await as(OWNER);
    const repo = flakyRepo(createPgPmoRepo(conn as SqlClient, storage), (m, n) => m === 'registerImport' && n === 1);
    const s = new ImportSession(deps(repo, lead));
    let st = await s.start(fileOf(exampleAulas().pdf, 'aulas.pdf'));
    assert.equal(st.phase, 'sin_registrar');
    const id = st.importId;
    st = await s.retryRegister();
    assert.equal(st.phase, 'completada');
    assert.equal(st.importId, id);
    const n = await admin.query(`SELECT count(*)::int AS n FROM public.pmo_quote_audit WHERE import_id = $1 AND action = 'registrada'`, [id]);
    assert.equal(n.rows[0].n, 1);
  });

  await test('archivos inválidos quedan registrados como fallidos o rechazados antes de analizarse', async () => {
    const cases: Array<[Uint8Array, string]> = [
      [buildPdf([{ texts: [{ x: 50, y: 50, size: 10, text: 'protegido' }] }], { encrypt: true }), 'pdf_protegido'],
      [corruptPdf(), 'pdf_corrupto'],
      [new TextEncoder().encode('no soy un pdf'), 'no_es_pdf'],
    ];
    for (const [bytes, code] of cases) {
      const s = new ImportSession(deps(ownerRepo, lead));
      const st = await s.start(fileOf(bytes, `${code}.pdf`));
      assert.equal(st.phase, 'fallida');
      const ov = await ownerRepo.getImport(st.importId);
      assert.deepEqual([ov?.status, ov?.error_code], ['fallida', code]);
    }
    // Excede el tamaño: se registra y rechaza sin leer el archivo.
    const huge: FileLike = { name: 'enorme.pdf', size: 60 * 1024 * 1024, arrayBuffer: async () => { throw new Error('no debía leerse'); } };
    const st = await new ImportSession(deps(ownerRepo, lead)).start(huge);
    assert.equal(st.phase, 'rechazada');
    assert.equal((await ownerRepo.getImport(st.importId))?.error_code, 'excede_tamano');
    // Excede páginas.
    const big = longEstimate({ pages: 201, seed: 3 });
    const st2 = await new ImportSession(deps(ownerRepo, lead)).start(fileOf(big.pdf, '201.pdf'));
    assert.equal(st2.phase, 'rechazada');
    assert.equal((await ownerRepo.getImport(st2.importId))?.error_code, 'excede_paginas');
  });

  await test('privacidad: el binario original no viaja ni se guarda; Storage solo tiene PDFs emitidos', async () => {
    const all = sent.join('\n');
    assert.ok(!all.includes('%PDF'), 'ningún envío contiene el binario');
    const b64 = Buffer.from(exampleAulas().pdf.subarray(0, 48)).toString('base64');
    assert.ok(!all.includes(b64.slice(0, 40)), 'ni en base64');
    const bytea = await admin.query(`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name LIKE 'pmo_quote%' AND data_type = 'bytea'`);
    assert.deepEqual(bytea.rows, []);
    const objs = await admin.query(`SELECT name FROM storage.objects`);
    assert.ok(objs.rows.length > 0 && objs.rows.every((o: { name: string }) => /^[0-9a-f-]{36}\/PMO-\d{6}\/R\d+\.pdf$/.test(o.name)));
  });

  await test('regresión comercial: series, presupuesto, etapa y cotizaciones de venta/renta sin cambios tras emitir PMO', async () => {
    assert.deepEqual(await commercial(), before);
  });
} finally {
  for (const c of clients) await c.end().catch(() => {});
  await server.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log('\nMediciones:', JSON.stringify(measurements, null, 1));
if (EVIDENCE) fs.writeFileSync(path.join(EVIDENCE, 'mediciones.json'), JSON.stringify({ measurements, results }, null, 1));
console.log(`\n${results.filter(r => r[0] === 'ok').length} ok, ${failed} fallas`);
process.exit(failed ? 1 : 0);
