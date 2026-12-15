// Pruebas SQL de Cotizaciones PMO (ET v1.2) en un PostgreSQL DESECHABLE con datos sintéticos.
// No se conecta a Supabase ni a ninguna base existente.
//   npm install --no-save embedded-postgres pg && npm run test:db
// o, si ya están instaladas en otra carpeta: PG_DEPS_DIR=/ruta npm run test:db
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(process.env.PG_DEPS_DIR ?? ROOT, 'package.json'));
const { default: EmbeddedPostgres } = await import(pathToFileURL(require.resolve('embedded-postgres')).href);
const pg = require('pg');
const read = f => fs.readFileSync(path.join(ROOT, 'supabase', f), 'utf8');
const { setupPmoBase, ROLES_SQL, OWNER, READER, OUTSIDER } = await import(pathToFileURL(path.join(ROOT, 'tests/helpers/pmoDb.mjs')).href);

const PORT = Number(process.env.PG_TEST_PORT ?? 54346);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmo-quotes-'));
const server = new EmbeddedPostgres({ databaseDir: path.join(dataDir, 'db'), user: 'postgres', password: 'postgres', port: PORT, persistent: false, onLog: () => {} });
await server.initialise();
await server.start();

const clients = [];
const connect = async () => {
  const c = new pg.Client({ host: '127.0.0.1', port: PORT, user: 'postgres', password: 'postgres', database: 'postgres' });
  await c.connect();
  clients.push(c);
  return c;
};
const as = async (c, uid) => { await c.query('RESET ROLE'); await c.query(`SET request.uid = '${uid}'`); await c.query('SET ROLE authenticated'); };
const asWorker = async c => { await c.query('RESET ROLE'); await c.query(`SET request.uid = ''`); await c.query('SET ROLE service_role'); };
const uuid = () => crypto.randomUUID();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

let passed = 0, failed = 0;
const results = [];
const test = async (name, fn) => {
  try { await fn(); passed++; results.push(['ok', name]); console.log('ok  ', name); }
  catch (e) {
    failed++; results.push(['FAIL', name]); console.log('FAIL', name, '\n     ', e.message);
    for (const c of clients) await c.query('ROLLBACK').catch(() => {});
  }
};

try {
  const admin = await connect();
  await admin.query(ROLES_SQL);
  const setup = c => setupPmoBase(c, read);
  await setup(admin);

  const MIGRATION = read('migrations/20261208000000_pmo_quotes.sql') + '\n' + read('migrations/20261215000000_pmo_additional_items.sql');
  const ROLLBACK = read('rollbacks/20261208000000_drop_pmo_quotes.sql');
  const one = async (sql, args = [], c = admin) => (await c.query(sql, args)).rows[0];
  const all = async (sql, args = [], c = admin) => (await c.query(sql, args)).rows;

  await test('migración: aplica dos veces, solo agrega y no cambia el módulo comercial', async () => {
    const before = await all(`SELECT p.proname, md5(p.prosrc) AS h FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname NOT LIKE 'pmo_quote%' ORDER BY 1, 2`);
    await admin.query(MIGRATION);
    await admin.query(MIGRATION);
    const after = await all(`SELECT p.proname, md5(p.prosrc) AS h FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname NOT LIKE 'pmo_quote%' ORDER BY 1, 2`);
    assert.deepEqual(after, before);
    assert.equal((await one(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'pmo_quote%' AND p.prosecdef`)).n, 0, 'ninguna función SECURITY DEFINER');
    assert.equal((await one(`SELECT next_number::int AS n, prefix FROM public.pmo_quote_series`)).n, 1);
    assert.equal((await one(`SELECT public::text FROM storage.buckets WHERE id = 'pmo-quote-pdfs'`)).public, 'false');
  });

  const leadRow = async (extra = {}) => (await one(`INSERT INTO public.leads (lead_name, project_name, user_id, readers, pmo_stage, is_archived)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [extra.lead_name ?? 'Cliente Uno', extra.project_name ?? 'Módulos para aulas',
    extra.user_id ?? OWNER, extra.readers ?? [READER], 'pmo_stage' in extra ? extra.pmo_stage : 'Propuesta', extra.is_archived ?? false])).id;
  const owner = await connect(); await as(owner, OWNER);
  const reader = await connect(); await as(reader, READER);
  const outsider = await connect(); await as(outsider, OUTSIDER);
  const worker = await connect(); await asWorker(worker);
  const lead = await leadRow();

  // Partidas sintéticas con las cifras de la ET (Super Vía, 9 partidas).
  const SUPERVIA = [
    ['CONTENEDORES', '0.04', "Contenedor Dry. Van 40' USADO", 'pza.', '3.00', '57000.00', 17100000],
    ['HERRERÍA', 'H. 01', 'Escalera de herrería con barandal', 'mod.', '1.00', '40608.92', 4060892],
    ['HERRERÍA', 'H. 02', 'Trabajos adicionales de herrería', 'mod.', '1.00', '7883.46', 788346],
    ['MUROS Y PLAFONES', 'MP. 01', 'Plafón y lambrín de tablaroca', 'contenedor', '1.00', '81107.32', 8110732],
    ['INSTALACIÓN ELÉCTRICA', 'IE. 01', 'Instalación eléctrica', 'instalación', '1.00', '29915.89', 2991589],
    ['AIRE ACONDICIONADO Y EXTRACCIÓN DE AIRE.', 'AA. 01', 'Minisplit de 1 TR', 'pza.', '1.00', '12971.79', 1297179],
    ['ACABADOS', 'AC. 01', 'Piso vinílico SPC', 'contenedor', '1.00', '58083.60', 5808360],
    ['ACABADOS', 'AC. 02', 'Mejoramiento de piso con triplay', 'contenedor', '2.00', '30798.08', 6159616],
    ['CANCELERÍA', 'CAN. 01', 'Cancel de acceso', 'pza.', '1.00', '16980.11', 1698011],
  ];
  const pageRows = (page, rows) => rows.map((r, i) => ({
    source_key: `p${page}:${i + 1}`, kind: 'partida', position: page * 100000 + i + 1,
    columns: { key: r[1], description: r[2], unit: r[3], quantity: r[4], unit_price: r[5], amount: String(r[6] / 100) },
    normalized: { chapter: r[0], item_key: r[1], description: r[2], unit: r[3], quantity: r[4], unit_price: r[5], amount_cents: String(r[6]) },
    evidence: [{ field: 'amount', page, text: String(r[6] / 100), rect: [0.85, 0.1 + i * 0.05, 0.05, 0.01] }],
  }));
  const page = (n, rows, extra = {}) => ({ page_number: n, width: 612, height: 792, rotation: 0, text: `Página ${n}`, blocks: [],
    method: 'texto', status: 'guardada', classification: 'tabla', warnings: [], checkpoint: { page: n }, rows, ...extra });
  const items = rows => rows.map((r, i) => ({ id: uuid(), position: i + 1, chapter: r[0], item_key: r[1], description: r[2], unit: r[3],
    quantity: r[4], unit_price: r[5], source_amount_cents: String(r[6]), page: 1, evidence: [], incidents: [],
    extracted: { chapter: r[0], item_key: r[1], description: r[2], unit: r[3], quantity: r[4], unit_price: r[5], source_amount_cents: String(r[6]) },
    sources: [{ source_key: `p1:${i + 1}`, role: 'principal' }] }));
  const draft = (printed = { subtotal_cents: '48014726', tax_rate: '0.16', tax_cents: '7682356', total_cents: '55697082' }) => ({
    issuer: { companyName: 'Creativos Espacios' }, client: { name: 'Cliente Uno' }, project: { name: 'Sala de espera' },
    architect: { name: 'Arquitecto' }, scope: '3 contenedores', notes: ['Queda pendiente el costo por transporte'],
    payments: [{ label: 'anticipo', pct: '40' }, { label: 'contra avance', pct: '30' }, { label: 'finiquito', pct: '30' }],
    conditions: { validity: '10 días hábiles' }, printed });

  const importFlow = async (c = owner, leadId = lead, opts = {}) => {
    const importId = uuid(), runId = uuid(), quoteId = uuid(), versionId = uuid();
    await c.query('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5)', [importId, leadId, 'estimacion.pdf', 1000, 'pmo-etl/1']);
    await c.query('SELECT public.pmo_quote_start_run($1,$2,$3,$4,$5)', [importId, runId, opts.hash ?? sha(importId), 1, 'pmo-etl/1']);
    await c.query('SELECT public.pmo_quote_save_pages($1,$2,$3)', [runId, uuid(), JSON.stringify([page(1, pageRows(1, opts.rows ?? SUPERVIA))])]);
    const pub = await one('SELECT public.pmo_quote_publish_draft($1,$2,$3,$4,$5,$6) AS r',
      [runId, uuid(), quoteId, versionId, JSON.stringify(draft(opts.printed)), JSON.stringify(items(opts.rows ?? SUPERVIA))], c);
    return { importId, runId, quoteId, versionId, pub: pub.r };
  };
  const version = (id, c = owner) => one('SELECT public.pmo_quote_version_json($1) AS v', [id], c).then(r => r.v);
  const save = async (id, patch, c = owner) => {
    const v = await version(id, c);
    return (await one('SELECT public.pmo_quote_save_draft($1,$2,$3) AS v', [id, v.lock_version, JSON.stringify(patch)], c)).v;
  };
  const issue = async (id, op = uuid(), c = owner) => {
    const v = await version(id, c);
    return (await one('SELECT public.pmo_quote_issue($1,$2,$3) AS r', [id, op, v.lock_version], c)).r;
  };
  const reconcile = (id, c = owner) => save(id, { fields: { tax_rate: '0.16', adjustment_cents: '1', adjustment_reason: 'Redondeo del documento fuente' } }, c);
  const runWorker = async (pdfBytes = Buffer.from('%PDF-1.7 sintético ' + uuid())) => {
    const claimed = (await one(`SELECT public.pmo_quote_claim_job('w1', 60) AS j`, [], worker)).j;
    if (!claimed) return null;
    const hash = crypto.createHash('sha256').update(pdfBytes).digest('hex');
    await worker.query('SELECT public.pmo_quote_record_job_output($1,$2,$3,$4)', [claimed.job.id, 'w1', hash, pdfBytes.length]);
    await worker.query(`INSERT INTO storage.objects (bucket_id, name, metadata) VALUES ('pmo-quote-pdfs', $1, $2)
      ON CONFLICT (bucket_id, name) DO NOTHING`, [claimed.job.output_path, JSON.stringify({ sha256: hash })]);
    await worker.query('SELECT public.pmo_quote_complete_job($1,$2,$3,$4)', [claimed.job.id, 'w1', hash, pdfBytes.length]);
    return { claimed, hash };
  };

  await test('registro: cada selección queda en BD antes de validar; mismo UUID no duplica; dos cargas del mismo archivo sí', async () => {
    const id = uuid();
    const first = (await one('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5) AS r', [id, lead, 'a.pdf', 10, 'pmo-etl/1'], owner)).r;
    const again = (await one('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5) AS r', [id, lead, 'a.pdf', 10, 'pmo-etl/1'], owner)).r;
    assert.equal(first.import.status, 'iniciada');
    assert.equal(again.replayed, true);
    const second = uuid();
    await owner.query('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5)', [second, lead, 'a.pdf', 10, 'pmo-etl/1']);
    const h = sha('mismo archivo');
    await owner.query('SELECT public.pmo_quote_start_run($1,$2,$3,1,$4)', [id, uuid(), h, 'pmo-etl/1']);
    await owner.query('SELECT public.pmo_quote_start_run($1,$2,$3,1,$4)', [second, uuid(), h, 'pmo-etl/1']);
    assert.equal((await one('SELECT count(*)::int AS n FROM public.pmo_quote_imports WHERE file_sha256 = $1', [h], owner)).n, 2);
    const big = (await one('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5) AS r', [uuid(), lead, 'g.pdf', 60 * 1024 * 1024, 'pmo-etl/1'], owner)).r;
    assert.deepEqual([big.import.status, big.import.error_code], ['fallida', 'excede_tamano']);
    const corrupt = uuid();
    await owner.query('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5)', [corrupt, lead, 'roto.pdf', 50, 'pmo-etl/1']);
    await owner.query(`SELECT public.pmo_quote_set_import_status($1,'fallida','pdf_corrupto','El archivo no es un PDF legible')`, [corrupt]);
    assert.equal((await one('SELECT effective_status FROM public.pmo_quote_import_overview WHERE id = $1', [corrupt], owner)).effective_status, 'fallida');
  });

  await test('candado: sin escrituras directas de folio, totales, series, auditoría ni contenido extraído', async () => {
    const f = await importFlow();
    for (const sql of [
      [`INSERT INTO public.pmo_quote_imports (id, lead_id, file_name, file_size, parser_version) VALUES ($1, $2, 'x', 1, 'x')`, [uuid(), lead]],
      [`UPDATE public.pmo_quotes SET folio = 'PMO-999999' WHERE id = $1`, [f.quoteId]],
      [`UPDATE public.pmo_quote_versions SET total_cents = 1 WHERE id = $1`, [f.versionId]],
      [`UPDATE public.pmo_quote_series SET next_number = 500`, []],
      [`UPDATE public.pmo_quote_items SET quantity = 99 WHERE version_id = $1`, [f.versionId]],
      [`INSERT INTO public.pmo_quote_audit (lead_id, entity, action) VALUES ($1, 'x', 'x')`, [lead]],
    ]) await assert.rejects(owner.query(...sql), /solo se modifican con sus funciones|permission denied/);
    await assert.rejects(admin.query('UPDATE public.pmo_quote_audit SET reason = $1', ['x']), /solo admite anexar/);
    await assert.rejects(admin.query('DELETE FROM public.pmo_quote_source_rows'), /no se reescribe ni se borra/);
    await assert.rejects(outsider.query(`UPDATE public.pmo_quote_versions SET total_cents = 1`), /solo se modifican con sus funciones/);
    await assert.rejects(outsider.query(`DELETE FROM public.pmo_quote_pages`), /solo se modifican con sus funciones|permission denied/);
  });

  await test('páginas: lote idempotente, reanudación por huella, página fallida reintentable y cobertura antes de publicar', async () => {
    const importId = uuid(), runId = uuid();
    await owner.query('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5)', [importId, lead, 'larga.pdf', 5000, 'pmo-etl/1']);
    const h = sha('larga');
    await owner.query('SELECT public.pmo_quote_start_run($1,$2,$3,3,$4)', [importId, runId, h, 'pmo-etl/1']);
    const batch = uuid();
    const p1 = JSON.stringify([page(1, pageRows(1, SUPERVIA.slice(0, 3)))]);
    await owner.query('SELECT public.pmo_quote_save_pages($1,$2,$3)', [runId, batch, p1]);
    await owner.query('SELECT public.pmo_quote_save_pages($1,$2,$3)', [runId, batch, p1]); // reintento de red
    assert.equal((await one('SELECT count(*)::int AS n FROM public.pmo_quote_source_rows WHERE run_id = $1', [runId], owner)).n, 3);
    await assert.rejects(owner.query('SELECT public.pmo_quote_save_pages($1,$2,$3)', [runId, uuid(), p1]), /ya está guardada/);
    await assert.rejects(owner.query('SELECT public.pmo_quote_save_pages($1,$2,$3)', [runId, uuid(), JSON.stringify([page(4, [])])]), /fuera del documento/);
    await owner.query('SELECT public.pmo_quote_save_pages($1,$2,$3)', [runId, uuid(),
      JSON.stringify([page(2, [], { status: 'fallida', classification: 'ilegible', method: 'sin_lectura', error: 'timeout' })])]);
    // Corte: la pestaña se cierra. Otra sesión del mismo usuario reanuda con la misma huella.
    await owner.query(`SELECT public.pmo_quote_set_import_status($1, 'parcial')`, [importId]);
    await assert.rejects(owner.query('SELECT public.pmo_quote_start_run($1,$2,$3,3,$4)', [importId, runId, sha('otro'), 'pmo-etl/1']), /huella difiere/);
    const resumed = (await one('SELECT public.pmo_quote_start_run($1,$2,$3,3,$4) AS r', [importId, runId, h, 'pmo-etl/1'], owner)).r;
    assert.deepEqual(resumed.pages.map(p => [p.page_number, p.status]), [[1, 'guardada'], [2, 'fallida']]);
    await assert.rejects(owner.query('SELECT public.pmo_quote_publish_draft($1,$2,$3,$4,$5,$6)',
      [runId, uuid(), uuid(), uuid(), JSON.stringify(draft()), '[]']), /Faltan páginas/);
    await owner.query('SELECT public.pmo_quote_save_pages($1,$2,$3)', [runId, uuid(), JSON.stringify([page(2, pageRows(2, SUPERVIA.slice(3, 6)))])]);
    await owner.query('SELECT public.pmo_quote_save_pages($1,$2,$3)', [runId, uuid(),
      JSON.stringify([page(3, [], { status: 'pendiente_captura', classification: 'escaneo', method: 'sin_lectura' })])]);
    const overview = await one('SELECT pages_saved::int, pages_failed::int, pages_pending_capture::int FROM public.pmo_quote_import_overview WHERE id = $1', [importId], owner);
    assert.deepEqual([overview.pages_saved, overview.pages_failed, overview.pages_pending_capture], [3, 0, 1]);
    const its = items(SUPERVIA.slice(0, 6)).map((it, i) => ({ ...it, sources: [{ source_key: `p${i < 3 ? 1 : 2}:${(i % 3) + 1}`, role: 'principal' }] }));
    const op = uuid(), quoteId = uuid(), versionId = uuid();
    const pub = (await one('SELECT public.pmo_quote_publish_draft($1,$2,$3,$4,$5,$6) AS r', [runId, op, quoteId, versionId, JSON.stringify(draft({})), JSON.stringify(its)], owner)).r;
    const again = (await one('SELECT public.pmo_quote_publish_draft($1,$2,$3,$4,$5,$6) AS r', [runId, op, quoteId, versionId, JSON.stringify(draft({})), JSON.stringify(its)], owner)).r;
    assert.equal(again.replayed, true);
    const v = await version(pub.version_id);
    assert.equal(v.items.length, 6);
    assert.ok(v.incidents.some(i => i.id === 'page:3' && i.status === 'abierta'), 'página escaneada bloquea hasta capturarla');
    assert.equal((await one('SELECT status FROM public.pmo_quote_imports WHERE id = $1', [importId], owner)).status, 'completada');
  });

  await test('interrupción: sin avance y con bloqueo vencido la carga aparece interrumpida y conserva lo confirmado', async () => {
    const importId = uuid(), runId = uuid();
    await owner.query('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5)', [importId, lead, 'cortada.pdf', 5000, 'pmo-etl/1']);
    await owner.query('SELECT public.pmo_quote_start_run($1,$2,$3,2,$4)', [importId, runId, sha('cortada'), 'pmo-etl/1']);
    await owner.query('SELECT public.pmo_quote_save_pages($1,$2,$3)', [runId, uuid(), JSON.stringify([page(1, pageRows(1, SUPERVIA.slice(0, 2)))])]);
    await admin.query(`SET session_replication_role = replica`);
    await admin.query(`UPDATE public.pmo_quote_imports SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`, [importId]);
    await admin.query(`SET session_replication_role = origin`);
    const o = await one('SELECT effective_status, pages_saved::int FROM public.pmo_quote_import_overview WHERE id = $1', [importId], reader);
    assert.deepEqual([o.effective_status, o.pages_saved], ['interrumpida', 1]);
    // Interrumpida antes de registrar huella: no se puede reanudar, se inicia otra.
    const early = uuid();
    await owner.query('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5)', [early, lead, 'sin-huella.pdf', 5000, 'pmo-etl/1']);
    assert.equal((await one('SELECT file_sha256 FROM public.pmo_quote_imports WHERE id = $1', [early], owner)).file_sha256, null);
  });

  let issued;
  await test('borrador: conflicto de edición, motivo para ajustar o descartar, bitácora y partidas del documento no se borran', async () => {
    const f = await importFlow();
    const v = await version(f.versionId);
    assert.equal(v.items.length, 9);
    assert.equal(v.items_subtotal_cents, 48014725);
    assert.ok(v.incidents.some(i => i.id === 'reconcile'), 'diferencia de +0.01 detectada');
    assert.ok(v.incidents.some(i => i.id === 'tax_rate'), 'la tasa se confirma explícitamente');
    await assert.rejects(owner.query('SELECT public.pmo_quote_save_draft($1,$2,$3)', [f.versionId, v.lock_version + 7, '{}']), /Recarga/);
    const list = v.items.map(i => ({ ...i, quantity: i.quantity == null ? null : String(i.quantity), unit_price: i.unit_price == null ? null : String(i.unit_price),
      global_amount_cents: i.global_amount_cents == null ? null : String(i.global_amount_cents), sources: undefined }));
    const withoutSources = list.map(({ sources, ...rest }) => rest);
    const edited = withoutSources.map((i, k) => (k === 0 ? { ...i, quantity: '4.00' } : i));
    await assert.rejects(owner.query('SELECT public.pmo_quote_save_draft($1,$2,$3)', [f.versionId, v.lock_version, JSON.stringify({ items: edited })]), /motivo para ajustar/);
    const excluded = withoutSources.map((i, k) => (k === 1 ? { ...i, status: 'excluida' } : i));
    await assert.rejects(owner.query('SELECT public.pmo_quote_save_draft($1,$2,$3)', [f.versionId, v.lock_version, JSON.stringify({ items: excluded })]), /motivo para descartar/);
    await assert.rejects(owner.query('SELECT public.pmo_quote_save_draft($1,$2,$3)', [f.versionId, v.lock_version, JSON.stringify({ items: withoutSources.slice(1) })]), /viene del documento/);
    const reordered = withoutSources.map(i => ({ ...i, position: i.position === 1 ? 2 : i.position === 2 ? 1 : i.position }));
    const afterReorder = await save(f.versionId, { items: reordered });
    assert.equal(afterReorder.items[0].item_key, 'H. 01');
    const adjusted = await save(f.versionId, { items: afterReorder.items.map(({ sources, ...i }) => (i.item_key === 'H. 02'
      ? { ...i, quantity: '2', reason: 'El arquitecto confirma dos piezas' } : i)) });
    const h02 = adjusted.items.find(i => i.item_key === 'H. 02');
    assert.equal(h02.approved_amount_cents, 1576692);
    assert.equal(h02.extracted.quantity, '1.00', 'el valor extraído se conserva');
    assert.ok(h02.incidents.some(i => i.id === 'arith' && i.status === 'abierta'), 'la discrepancia contra el importe fuente queda abierta');
    const audit = await all(`SELECT field, reason FROM public.pmo_quote_audit WHERE version_id = $1 AND entity = 'item' AND field = 'quantity'`, [f.versionId], owner);
    assert.deepEqual(audit.map(a => a.reason), ['El arquitecto confirma dos piezas']);
    issued = f;
  });

  await test('concepto adicional (fianzas, financiamiento): suma al total y no se concilia con lo impreso', async () => {
    const f = await importFlow();
    const base = await save(f.versionId, { fields: { tax_rate: '0.16' } });
    const rows = base.items.map(i => ({ id: i.id, position: i.position, chapter: i.chapter, item_key: i.item_key, description: i.description,
      unit: i.unit, quantity: i.quantity, unit_price: i.unit_price, status: i.status, page: i.page }));
    const extra = { id: uuid(), position: rows.length + 1, chapter: 'FINANCIAMIENTO', description: 'Fianza de cumplimiento', is_global: true,
      global_amount_cents: '996000', status: 'incluida', origin: 'manual', additional: true, manual_reason: 'Pedida por el cliente, no está en la estimación' };
    await assert.rejects(save(f.versionId, { items: [...rows, { ...extra, manual_reason: '' }] }), /justificación|requiere/);
    const v = await save(f.versionId, { items: [...rows, extra] });
    assert.equal(BigInt(v.approved_subtotal_cents), BigInt(base.approved_subtotal_cents) + 996000n, 'suma al subtotal');
    assert.ok(!v.incidents.some(i => ['reconcile', 'fiscal_tax', 'fiscal_total'].includes(i.id) && i.severity === 'bloqueante'),
      'no genera diferencias contra lo impreso');
    assert.equal(v.items.find(i => i.id === extra.id).additional, true);
    await assert.rejects(save(f.versionId, { items: v.items.map(i => ({ ...i, additional: i.origin === 'extraida' })) }), /manual/);
    // Una partida extraída que difiere sí sigue bloqueando.
    const big = await save(f.versionId, { items: v.items.map(i => i.id === extra.id ? { ...i, additional: false, page: 1 }
      : i).map(i => ({ ...i, reason: 'prueba' })) });
    assert.equal(big.incidents.find(i => i.id === 'reconcile')?.severity, 'bloqueante', 'sin la marca, la diferencia vuelve a bloquear');
  });

  await test('conciliación: una diferencia se resuelve con una nota y la nota se conserva hasta que cambien los importes', async () => {
    const over = await importFlow(owner, lead, { printed: { subtotal_cents: '48014737', tax_rate: '0.16' } });
    const o = await save(over.versionId, { fields: { tax_rate: '0.16' } });
    assert.equal(o.incidents.find(i => i.id === 'reconcile')?.severity, 'bloqueante');
    await assert.rejects(save(over.versionId, { resolutions: [{ incident_id: 'reconcile', resolution: 'corta' }] }), /mínimo 10/);
    await assert.rejects(save(over.versionId, { resolutions: [{ incident_id: 'tax_rate', resolution: 'no se puede resolver con nota' }] }), /corrigiendo los datos/);
    const r = await save(over.versionId, { resolutions: [{ incident_id: 'reconcile', resolution: 'El arquitecto confirmó el importe impreso' }] });
    assert.equal(r.incidents.find(i => i.id === 'reconcile').status, 'resuelta');
    assert.equal(r.open_blockers, 0);
    const again = await save(over.versionId, { fields: { notes: ['otra nota'] } });
    assert.equal(again.incidents.find(i => i.id === 'reconcile').status, 'resuelta', 'la resolución se conserva al recalcular');
    const audit = await all(`SELECT reason FROM public.pmo_quote_audit WHERE version_id = $1 AND entity = 'incident'`, [over.versionId], owner);
    assert.ok(audit.some(a => /arquitecto confirmó/.test(a.reason)));
    const changed = await save(over.versionId, { fields: { adjustment_cents: '1', adjustment_reason: 'Redondeo' } });
    assert.notEqual(changed.incidents.find(i => i.id === 'reconcile')?.status, 'resuelta', 'si cambia el importe, se reabre');
  });

  await test('conciliación: hasta $0.10 de diferencia con lo impreso se emite; más de $0.10 bloquea sin folio; ajuste opcional de un centavo', async () => {
    const f = await importFlow();
    await assert.rejects(issue(f.versionId), /incidencia/);
    await assert.rejects(save(f.versionId, { fields: { adjustment_cents: '2', adjustment_reason: 'x' } }), /máximo un centavo/);
    // Un centavo sin ajuste (suma 480,147.25 contra 480,147.26 impreso): aviso, no bloquea.
    const cent = await save(f.versionId, { fields: { tax_rate: '0.16' } });
    const sev = id => cent.incidents.find(i => i.id === id)?.severity;
    assert.deepEqual([sev('reconcile'), sev('fiscal_total'), cent.open_blockers, cent.total_cents], ['aviso', 'aviso', 0, 55697081]);
    // Límite exacto de $0.10: aviso. Más de $0.10 ($0.12): bloquea y no consume folio.
    const tenth = await importFlow(owner, lead, { printed: { subtotal_cents: '48014735', tax_rate: '0.16' } });
    const t = await save(tenth.versionId, { fields: { tax_rate: '0.16' } });
    assert.deepEqual([t.incidents.find(i => i.id === 'reconcile')?.severity, t.open_blockers], ['aviso', 0]);
    const over = await importFlow(owner, lead, { printed: { subtotal_cents: '48014737', tax_rate: '0.16' } });
    const o = await save(over.versionId, { fields: { tax_rate: '0.16' } });
    assert.equal(o.incidents.find(i => i.id === 'reconcile')?.severity, 'bloqueante');
    assert.match(o.incidents.find(i => i.id === 'reconcile').detail, /Supera la tolerancia de \$0\.10/);
    const seriesBefore = (await one('SELECT next_number::int AS n FROM public.pmo_quote_series')).n;
    await assert.rejects(issue(over.versionId), /incidencia/);
    assert.equal((await one('SELECT next_number::int AS n FROM public.pmo_quote_series')).n, seriesBefore, 'no se consumió folio');
    const noReason = await save(f.versionId, { fields: { tax_rate: '0.16', adjustment_cents: '1' } });
    assert.ok(noReason.incidents.some(i => i.id === 'adj_reason'));
    const ok = await reconcile(f.versionId);
    assert.deepEqual([ok.approved_subtotal_cents, ok.tax_cents, ok.total_cents, ok.open_blockers], [48014726, 7682356, 55697082, 0]);
    const wrongRate = await save(f.versionId, { fields: { tax_rate: '0.08' } });
    assert.ok(wrongRate.incidents.some(i => i.id === 'fiscal_tax'), 'IVA distinto al impreso bloquea');
    await reconcile(f.versionId);
    const r = await issue(f.versionId);
    assert.deepEqual([r.folio, r.revision, r.status], ['PMO-000001', 1, 'pdf_pendiente']);
    issued = f;
  });

  await test('emisión: doble clic y reintento consumen un folio; dos emisiones simultáneas reciben folios distintos', async () => {
    const before = (await one('SELECT next_number::int AS n FROM public.pmo_quote_series')).n;
    const a = await importFlow(), b = await importFlow();
    await reconcile(a.versionId); await reconcile(b.versionId);
    const op = uuid();
    const va = await version(a.versionId), vb = await version(b.versionId);
    const c1 = await connect(); await as(c1, OWNER);
    const c2 = await connect(); await as(c2, OWNER);
    const c3 = await connect(); await as(c3, OWNER);
    const [r1, r2, r3] = await Promise.all([
      c1.query('SELECT public.pmo_quote_issue($1,$2,$3) AS r', [a.versionId, op, va.lock_version]),
      c2.query('SELECT public.pmo_quote_issue($1,$2,$3) AS r', [a.versionId, op, va.lock_version]),
      c3.query('SELECT public.pmo_quote_issue($1,$2,$3) AS r', [b.versionId, uuid(), vb.lock_version]),
    ]);
    assert.equal(r1.rows[0].r.folio, r2.rows[0].r.folio);
    assert.notEqual(r1.rows[0].r.folio, r3.rows[0].r.folio);
    assert.equal((await one('SELECT next_number::int AS n FROM public.pmo_quote_series')).n, before + 2);
    await assert.rejects(issue(a.versionId), /Solo se emite un borrador/);
    await assert.rejects(admin.query('UPDATE public.pmo_quote_series SET next_number = 1'), /solo avanza|nunca vuelve/);
  });

  await test('renderizador: solo service_role; fallo de render no cambia folio; PDF confirmado por huella; versión congelada', async () => {
    await assert.rejects(owner.query(`SELECT public.pmo_quote_claim_job('x', 60)`), /permission denied/);
    let claimed = (await one(`SELECT public.pmo_quote_claim_job('w1', 60) AS j`, [], worker)).j;
    const folio = claimed.version.folio;
    await worker.query('SELECT public.pmo_quote_fail_job($1,$2,$3)', [claimed.job.id, 'w1', 'corte de red al subir']);
    await admin.query(`UPDATE public.pmo_quote_jobs SET next_attempt_at = now()`);
    // Mientras tanto, el arquitecto consulta: sigue viendo PDF pendiente.
    assert.equal((await version(claimed.version.id, reader)).status, 'pdf_pendiente');
    let done;
    while ((done = await runWorker())) if (done.claimed.version.id === claimed.version.id) break;
    const v = await version(claimed.version.id);
    assert.deepEqual([v.status, v.folio, v.pdf_sha256], ['emitida', folio, done.hash]);
    await assert.rejects(admin.query(`UPDATE public.pmo_quote_versions SET scope = 'otro' WHERE id = $1`, [v.id]), /no se modifica/);
    await assert.rejects(admin.query(`UPDATE public.pmo_quote_items SET description = 'x' WHERE version_id = $1`, [v.id]), /no se modifican/);
    while (await runWorker());
  });

  await test('historial: la revisión 2 conserva folio y la 1 su huella; una propuesta independiente recibe folio nuevo', async () => {
    const v1 = await version(issued.versionId);
    assert.equal(v1.status, 'emitida');
    const opRev = uuid(), revId = uuid();
    const rev = (await one('SELECT public.pmo_quote_start_revision($1,$2,$3) AS v', [issued.quoteId, opRev, revId], owner)).v;
    const revAgain = (await one('SELECT public.pmo_quote_start_revision($1,$2,$3) AS v', [issued.quoteId, opRev, revId], owner)).v;
    assert.equal(rev.id, revAgain.id);
    assert.equal(rev.items.length, v1.items.length);
    await save(rev.id, { fields: { scope: 'Alcance corregido en revisión 2' }, reason: 'Cambio solicitado por el cliente' });
    const r2 = await issue(rev.id);
    assert.deepEqual([r2.folio, r2.revision], [v1.folio, 2]);
    await runWorker();
    const v1Again = await version(issued.versionId);
    assert.equal(v1Again.pdf_sha256, v1.pdf_sha256);
    const dupId = uuid();
    const dup = (await one('SELECT public.pmo_quote_duplicate($1,$2,$3,$4) AS v', [issued.versionId, dupId, uuid(), uuid()], owner)).v;
    await reconcile(dup.id);
    const r3 = await issue(dup.id);
    assert.notEqual(r3.folio, v1.folio);
    await runWorker();
    const objects = await all(`SELECT name FROM storage.objects WHERE bucket_id = 'pmo-quote-pdfs' AND name LIKE $1 ORDER BY name`, [`%/${v1.folio}/%`]);
    assert.deepEqual(objects.map(o => o.name.split('/').pop()), ['R1.pdf', 'R2.pdf']);
  });

  await test('permisos: sin acceso no se lee origen, páginas, trabajos ni PDF, ni se emite; lectura sin edición; archivado consultable', async () => {
    const v = await version(issued.versionId);
    for (const t of ['pmo_quote_imports', 'pmo_quote_pages', 'pmo_quote_source_rows', 'pmo_quote_versions', 'pmo_quote_items', 'pmo_quote_jobs', 'pmo_quote_audit']) {
      assert.equal((await one(`SELECT count(*)::int AS n FROM public.${t}`, [], outsider)).n, 0, t);
    }
    assert.equal((await one(`SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'pmo-quote-pdfs'`, [], outsider)).n, 0);
    assert.ok((await one(`SELECT count(*)::int AS n FROM storage.objects WHERE name = $1`, [v.pdf_path], reader)).n === 1, 'el lector autorizado sí obtiene el PDF');
    await assert.rejects(outsider.query('SELECT public.pmo_quote_issue($1,$2,$3)', [v.id, uuid(), 1]), /no tienes acceso/);
    await assert.rejects(outsider.query('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5)', [uuid(), lead, 'x.pdf', 1, 'x']), /no tienes acceso/);
    await assert.rejects(reader.query('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5)', [uuid(), lead, 'x.pdf', 1, 'x']), /no tienes acceso/);
    assert.equal((await version(v.id, reader)).folio, v.folio);
    const pending = await importFlow();
    await admin.query(`UPDATE public.leads SET is_archived = true WHERE id = $1`, [lead]);
    assert.ok((await version(v.id)).folio, 'el histórico sigue consultable');
    await assert.rejects(issue(pending.versionId), /activo en PMO/);
    await admin.query(`UPDATE public.leads SET is_archived = false, pmo_stage = NULL WHERE id = $1`, [lead]);
    await assert.rejects(owner.query('SELECT public.pmo_quote_register_import($1,$2,$3,$4,$5)', [uuid(), lead, 'x.pdf', 1, 'x']), /activo en PMO/);
    await admin.query(`UPDATE public.leads SET pmo_stage = 'Propuesta' WHERE id = $1`, [lead]);
  });

  await test('reanálisis: versión candidata; el borrador conserva sus correcciones hasta aceptar el reemplazo', async () => {
    const f = await importFlow();
    const corrected = await save(f.versionId, { fields: { scope: 'Corrección previa del arquitecto' } });
    const runId = uuid();
    await owner.query('SELECT public.pmo_quote_start_run($1,$2,$3,1,$4)', [f.importId, runId, sha(f.importId), 'pmo-etl/2']);
    await owner.query('SELECT public.pmo_quote_save_pages($1,$2,$3)', [runId, uuid(), JSON.stringify([page(1, pageRows(1, SUPERVIA))])]);
    const candId = uuid();
    const pub = (await one('SELECT public.pmo_quote_publish_draft($1,$2,$3,$4,$5,$6) AS r', [runId, uuid(), f.quoteId, candId,
      JSON.stringify(draft()), JSON.stringify(items(SUPERVIA))], owner)).r;
    assert.equal(pub.status, 'candidata');
    assert.equal((await version(f.versionId)).scope, 'Corrección previa del arquitecto');
    await assert.rejects(owner.query('SELECT public.pmo_quote_accept_candidate($1,$2)', [candId, corrected.lock_version - 1]), /Recarga/);
    await owner.query('SELECT public.pmo_quote_accept_candidate($1,$2)', [candId, corrected.lock_version]);
    assert.deepEqual([(await version(f.versionId)).status, (await version(candId)).status], ['descartada', 'borrador']);
  });

  await test('partida global: un importe aislado no es cantidad uno; requiere aprobación explícita del arquitecto', async () => {
    const rows = [['LOGÍSTICA', null, 'Maniobras y transporte de 16 contenedores', null, null, '341600.00', 34160000]];
    const f = await importFlow(owner, lead, { rows, printed: { subtotal_cents: '34160000', tax_rate: '0.16' } });
    let v = await version(f.versionId);
    assert.equal(v.items[0].approved_amount_cents, null);
    assert.ok(v.items[0].incidents.some(i => i.id === 'amount'));
    const base = ({ sources, ...i }) => ({ ...i, unit_price: i.unit_price == null ? null : String(i.unit_price) });
    v = await save(f.versionId, { fields: { tax_rate: '0.16' }, items: v.items.map(i => ({ ...base(i), is_global: true, global_amount_cents: '34160000' })) });
    assert.ok(v.items[0].incidents.some(i => i.id === 'global' && i.status === 'abierta'));
    await assert.rejects(issue(f.versionId), /incidencia/);
    v = await save(f.versionId, { resolutions: [{ item_id: v.items[0].id, incident_id: 'global', resolution: 'Aprobada como partida global por el arquitecto' }] });
    assert.equal(v.open_blockers, 0);
    assert.equal(v.total_cents, 39625600);
  });

  await test('regresión comercial: emitir PMO no mueve series, presupuesto, etapa, pagos ni cotizaciones de venta y renta', async () => {
    const snap = async () => ({
      series: await all('SELECT quote_type, last_number::text FROM public.quote_folio_series ORDER BY 1'),
      lead: await one('SELECT stage, budget::text, pmo_stage, payment_confirmed, monto_anticipo_real::text FROM public.leads WHERE id = $1', [lead]),
      quotes: (await one('SELECT count(*)::int AS n FROM public.quotes')).n,
    });
    const before = await snap();
    const f = await importFlow();
    await reconcile(f.versionId);
    await issue(f.versionId);
    await runWorker();
    assert.deepEqual(await snap(), before);
    const fn = await all(`SELECT proname FROM pg_proc WHERE prosrc ~ '(create_quote|next_quote_folio|transition_quote_with_budget)'
      AND proname LIKE 'pmo_quote%'`);
    assert.deepEqual(fn, [], 'ninguna función PMO invoca la serie comercial');
  });

  await test('folio: seis dígitos son un mínimo; después de PMO-999999 sigue PMO-1000000 sin recortar ni repetir', async () => {
    await admin.query('UPDATE public.pmo_quote_series SET next_number = 999999');
    const folios = [];
    for (let i = 0; i < 3; i++) {
      const f = await importFlow();
      await reconcile(f.versionId);
      folios.push((await issue(f.versionId)).folio);
      await runWorker();
    }
    assert.deepEqual(folios, ['PMO-999999', 'PMO-1000000', 'PMO-1000001']);
    assert.equal((await one('SELECT next_number::int AS n FROM public.pmo_quote_series')).n, 1000002);
    const dup = await one('SELECT count(*)::int AS n FROM (SELECT folio FROM public.pmo_quotes WHERE folio IS NOT NULL GROUP BY folio HAVING count(*) > 1) d');
    assert.equal(dup.n, 0, 'sin folios repetidos');
  });

  await test('pagos: cambiar condiciones exige motivo y queda en bitácora; si no suman 100 % se bloquea la emisión', async () => {
    const f = await importFlow();
    await reconcile(f.versionId);
    const pay = (...xs) => xs.map(([pct, label]) => ({ pct, label }));
    const est = (await version(f.versionId)).printed.payments;
    assert.deepEqual(est.map(p => [Number(p.pct), p.label]), [[40, 'anticipo'], [30, 'contra avance'], [30, 'finiquito']], 'la estimación queda registrada');
    // Distinto de la estimación sin motivo: rechazado.
    await assert.rejects(save(f.versionId, { fields: { payments: pay(['50', 'anticipo'], ['30', 'contra avance'], ['20', 'finiquito']) } }), /motivo del cambio en las condiciones de pago/);
    let v = await save(f.versionId, { fields: { payments: pay(['50', 'anticipo'], ['30', 'contra avance'], ['20', 'finiquito']) }, payments_reason: 'Acordado con el cliente' });
    assert.ok(!v.incidents.some(i => i.id === 'pagos'), '50/30/20 suma 100 %');
    const audit = await one(`SELECT reason, after FROM public.pmo_quote_audit WHERE version_id = $1 AND field = 'payments' ORDER BY id DESC LIMIT 1`, [f.versionId]);
    assert.equal(audit.reason, 'Acordado con el cliente');
    assert.deepEqual(audit.after.map(p => Number(p.pct)), [50, 30, 20]);
    // 90 %: se guarda, pero queda bloqueante y no se emite; no se resuelve con una nota.
    v = await save(f.versionId, { fields: { payments: pay(['40', 'anticipo'], ['30', 'contra avance'], ['20', 'finiquito']) }, payments_reason: 'Prueba' });
    const inc = v.incidents.find(i => i.id === 'pagos');
    assert.equal(inc?.severity, 'bloqueante');
    assert.match(inc.detail, /suman 90 %/);
    await assert.rejects(issue(f.versionId), /incidencia\(s\) obligatoria/);
    await assert.rejects(save(f.versionId, { resolutions: [{ incident_id: 'pagos', resolution: 'Lo reviso después' }] }), /se resuelve corrigiendo los datos/);
    // Porcentaje en cero o con tres decimales, o sin concepto: bloqueante.
    v = await save(f.versionId, { fields: { payments: pay(['0', 'anticipo'], ['100', 'finiquito']) }, payments_reason: 'Prueba' });
    assert.ok(v.incidents.some(i => i.id === 'pagos'));
    v = await save(f.versionId, { fields: { payments: pay(['33.333', 'anticipo'], ['66.667', 'finiquito']) }, payments_reason: 'Prueba' });
    assert.ok(v.incidents.some(i => i.id === 'pagos'));
    await assert.rejects(save(f.versionId, { fields: { payments: pay(['abc', 'anticipo']) }, payments_reason: 'Prueba' }), /Porcentaje de pago inválido/);
    // Volver a lo de la estimación no exige motivo; se emite.
    v = await save(f.versionId, { fields: { payments: pay(['40', 'anticipo'], ['30', 'contra avance'], ['30', ' finiquito ']) } });
    assert.ok(!v.incidents.some(i => i.id === 'pagos'));
    assert.equal((await issue(f.versionId)).status, 'pdf_pendiente');
  });

  await test('reversión: se niega con propuestas emitidas', async () => {
    await assert.rejects(admin.query(ROLLBACK), /Hay propuestas PMO emitidas/);
    await admin.query('ROLLBACK');
    assert.ok((await one(`SELECT to_regclass('public.pmo_quote_versions') IS NOT NULL AS x`)).x);
  });

  await test('reversión: en una base sin emisiones borra el módulo y deja intacto el comercial', async () => {
    await admin.query('CREATE DATABASE pmo_rollback');
    const c = new pg.Client({ host: '127.0.0.1', port: PORT, user: 'postgres', password: 'postgres', database: 'pmo_rollback' });
    await c.connect(); clients.push(c);
    await setup(c);
    const fns = async () => (await c.query(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname NOT LIKE 'pmo_quote%'`)).rows[0].n;
    const before = await fns();
    await c.query(MIGRATION);
    await c.query(ROLLBACK);
    const left = (await c.query(`SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'pmo_quote%'`)).rows[0].n
      + (await c.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE 'pmo_quote%'`)).rows[0].n;
    assert.equal(left, 0);
    assert.equal(await fns(), before);
    assert.ok((await c.query(`SELECT to_regclass('public.quote_folio_series') IS NOT NULL AS x`)).rows[0].x);
  });
} finally {
  for (const c of clients) await c.end().catch(() => {});
  await server.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n${passed} ok, ${failed} fallas`);
process.exit(failed ? 1 : 0);
