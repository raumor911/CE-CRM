// Pruebas SQL de la captura de presupuesto en un PostgreSQL DESECHABLE con datos sintéticos.
// No se conecta a Supabase ni a ninguna base existente.
// Dependencias (no van en package.json por el tamaño del binario):
//   npm install --no-save embedded-postgres pg && npm run test:db
// o, si ya están instaladas en otra carpeta: PG_DEPS_DIR=/ruta npm run test:db
import assert from 'node:assert/strict';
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

const PORT = Number(process.env.PG_TEST_PORT ?? 54343);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-budget-'));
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
const USER = '00000000-0000-0000-0000-0000000000a1';
const asUser = async c => { await c.query(`SET request.uid = '${USER}'`); await c.query('SET ROLE authenticated'); };

let passed = 0, failed = 0, admin, user;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log('ok  ', name); }
  catch (e) { failed++; console.log('FAIL', name, '\n     ', e.message); await user?.query('ROLLBACK').catch(() => {}); await admin?.query('ROLLBACK').catch(() => {}); }
};

try {
  admin = await connect();
  // Las tablas sin CREATE TABLE en el repo se simulan. En producción leads.budget es numeric NOT NULL;
  // aquí admite NULL para cubrir también ese caso de la regla.
  await admin.query(`
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
INSERT INTO auth.users VALUES ('${USER}');
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('request.uid', true), '')::uuid $$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"email":"prueba@example.test"}'::jsonb $$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO authenticated;
CREATE TABLE public.leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_name text NOT NULL, stage text NOT NULL DEFAULT 'Ingreso',
  budget numeric DEFAULT 0, last_activity timestamptz DEFAULT now(), sentiment_label text, main_image_url text,
  lead_name text NOT NULL, phone text NOT NULL, category text NOT NULL, contact_info text, checklist_briefing jsonb,
  ai_notes text, created_at timestamptz DEFAULT now(), email text, user_id uuid REFERENCES auth.users(id),
  is_archived boolean DEFAULT false, monto_anticipo_real numeric DEFAULT 0, payment_confirmed boolean DEFAULT false,
  contract_signed_at timestamptz,
  pmo_stage text CHECK (pmo_stage IN ('Brief','Necesidad','Diseño','Propuesta','Manufactura','Entrega')));
CREATE TYPE inventory_product_type AS ENUM ('Oficina','20 DC','40 DC','40 HC');
CREATE TYPE inventory_product_condition AS ENUM ('Nuevo','Usado');
CREATE TYPE inventory_product_location AS ENUM ('Patio principal','Taller','Instalaciones del cliente','Otra ubicación');
CREATE TYPE inventory_product_operational_status AS ENUM ('Disponible','Reservada','Rentada','En modificación','Vendido','Mantenimiento','Fuera de servicio','En retorno','Inspección');
CREATE TABLE public.inventory_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_type inventory_product_type NOT NULL, internal_id text NOT NULL UNIQUE,
  physical_number text, condition inventory_product_condition NOT NULL, location inventory_product_location NOT NULL,
  location_detail text, operational_status inventory_product_operational_status NOT NULL DEFAULT 'Disponible',
  available_for_sale boolean NOT NULL DEFAULT false, available_for_rent boolean NOT NULL DEFAULT false,
  available_for_modification boolean NOT NULL DEFAULT false, notes text,
  created_by uuid REFERENCES auth.users(id), updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.inventory_activities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES public.inventory_products(id), activity_type text NOT NULL, description text NOT NULL,
  previous_data jsonb, created_by uuid REFERENCES auth.users(id), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.lead_activities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id uuid REFERENCES public.leads(id) ON DELETE CASCADE, user_id uuid REFERENCES auth.users(id),
  type text CHECK (type IN ('Llamada','WhatsApp','Cita','Diseño','Presupuesto','Nota')), description text NOT NULL,
  created_at timestamptz DEFAULT now());
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated;
ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Public Access" ON public.leads FOR ALL USING (true) WITH CHECK (true);
`);
  for (const f of ['20260811000000_create_rentals_module.sql', '20260814112050_create_rental_payments.sql',
    '20260814150000_inventory_assignments_and_rpc.sql', '20261112000000_lead_stage_timeline.sql',
    '20261123000000_create_quotes_module.sql', '20261123010000_quotes_edit.sql', '20261123020000_quotes_service_delete.sql',
    '20261123030000_quotes_40dc_photo.sql', '20261202000000_close_lead_with_inventory.sql',
    '20261202010000_add_container_to_active_rental.sql']) await admin.query(read('migrations/' + f));

  const MIGRATION = read('migrations/20261202020000_capture_missing_lead_budget_on_quote_sent.sql');
  const ROLLBACK = read('rollbacks/20261202020000_drop_capture_missing_lead_budget_on_quote_sent.sql');
  const definitions = async () => (await admin.query(
    `SELECT proname, pg_get_functiondef(oid) AS def FROM pg_proc WHERE proname IN ('transition_quote','quotes_guard_update') ORDER BY proname`)).rows;

  user = await connect();
  await asUser(user);

  const one = async (sql, args = []) => (await admin.query(sql, args)).rows[0];
  const mkLead = async (budget = 0) => (await one(
    `INSERT INTO public.leads (project_name, lead_name, phone, budget, category, stage) VALUES ('Proyecto', 'Cliente Prueba', '5500000000', $1, 'Renta Contenedor', 'Propuesta') RETURNING id`,
    [budget])).id;
  const mkQuote = async (lead, type = 'sale', price = 1000, deposit = 0, c = user) => {
    const data = { quote_type: type, lead_id: lead, customer_name: 'Cliente Prueba', issued_on: '2026-12-02', validity_days: 3,
      tax_rate: 0.16, seller_name: 'Vendedor Demo', security_deposit: type === 'rental' ? deposit : null, terms: [] };
    const items = [{ kind: 'container', description: '20 DC', quantity: 1, unit_price: price }];
    const { rows } = await c.query('SELECT public.create_quote($1,$2) AS id', [JSON.stringify(data), JSON.stringify(items)]);
    return quote(rows[0].id);
  };
  // updated_at como texto: un Date de JavaScript pierde los microsegundos y simularía un conflicto.
  const quote = id => one('SELECT *, updated_at::text AS version FROM public.quotes WHERE id=$1', [id]);
  const lead = id => one('SELECT * FROM public.leads WHERE id=$1', [id]);
  const budget = async id => { const v = (await lead(id)).budget; return v === null ? null : Number(v); };
  const events = async id => Number((await one('SELECT count(*) FROM public.quote_events WHERE quote_id=$1', [id])).count);
  const move = async (q, to = 'sent', c = user) => (await c.query(
    'SELECT public.transition_quote_with_budget($1,$2,$3) AS r', [q.id, q.version, to])).rows[0].r;
  const unchanged = async (q, expectedBudget = 0) => {
    assert.equal((await quote(q.id)).status, 'draft');
    assert.equal((await quote(q.id)).version, q.version);
    assert.equal(await budget(q.lead_id), expectedBudget);
    assert.equal(await events(q.id), 1);
  };

  // Cotización enviada ANTES de la migración: no debe completarse retroactivamente.
  const oldLead = await mkLead(0);
  const oldQuote = await mkQuote(oldLead);
  await user.query('SELECT public.transition_quote($1,$2,$3)', [oldQuote.id, oldQuote.version, 'sent']);
  const before = await definitions();

  await admin.query(MIGRATION);

  await test('sin backfill y la migración es repetible', async () => {
    await admin.query(MIGRATION);
    assert.equal(await budget(oldLead), 0);
  });

  await test('venta: presupuesto NULL, cero o negativo captura quotes.total y registra el evento', async () => {
    for (const initial of [null, 0, -10]) {
      const l = await mkLead(initial); const q = await mkQuote(l, 'sale', 1000.55);
      const r = await move(q);
      assert.deepEqual(r.budget_capture, { state: 'captured', amount: 1160.64, budget: 1160.64, currency: 'MXN', source: 'total' });
      assert.deepEqual([r.from_status, r.to_status, r.quote_id], ['draft', 'sent', q.id]);
      assert.equal(await budget(l), 1160.64);
      assert.equal((await quote(q.id)).status, 'sent');
      assert.ok((await quote(q.id)).sent_at);
      assert.equal(await events(q.id), 2);
    }
  });

  await test('renta: captura total_with_deposit (17,284 + 4,500 = 21,784)', async () => {
    const l = await mkLead(); const q = await mkQuote(l, 'rental', 14900, 4500);
    assert.equal(Number(q.total), 17284);
    const r = await move(q);
    assert.deepEqual([r.budget_capture.amount, r.budget_capture.source], [21784, 'total_with_deposit']);
    assert.equal(await budget(l), 21784);
  });

  await test('renta sin total_with_deposit usa total', async () => {
    const l = await mkLead(); const q = await mkQuote(l, 'rental', 1000, 500);
    await admin.query('UPDATE public.quotes SET security_deposit=NULL, total_with_deposit=NULL WHERE id=$1', [q.id]);
    const r = await move(await quote(q.id));
    assert.deepEqual([r.budget_capture.amount, r.budget_capture.source], [1160, 'total']);
  });

  await test('presupuesto positivo se conserva exactamente', async () => {
    const l = await mkLead(0.5); const r = await move(await mkQuote(l));
    assert.deepEqual(r.budget_capture, { state: 'preserved_existing', amount: null, budget: 0.5, currency: 'MXN', source: null });
    assert.equal(await budget(l), 0.5);
  });

  await test('total cero: se envía y el presupuesto vacío queda como estaba', async () => {
    for (const initial of [null, 0, -3]) {
      const l = await mkLead(initial); const q = await mkQuote(l, 'sale', 0);
      assert.equal((await move(q)).budget_capture.state, 'zero_quote_total');
      assert.equal(await budget(l), initial);
      assert.equal((await quote(q.id)).status, 'sent');
    }
  });

  await test('transiciones posteriores y cancelación de borrador no capturan', async () => {
    for (const to of ['accepted', 'rejected', 'cancelled']) {
      const l = await mkLead(); const q = await mkQuote(l);
      await move(q);
      await admin.query('UPDATE public.leads SET budget=0 WHERE id=$1', [l]);
      assert.equal((await move(await quote(q.id), to)).budget_capture.state, 'not_applicable');
      assert.equal(await budget(l), 0);
    }
    const l = await mkLead(); assert.equal((await move(await mkQuote(l), 'cancelled')).budget_capture.state, 'not_applicable');
    assert.equal(await budget(l), 0);
  });

  await test('si se borra el presupuesto, una cotización nueva enviada vuelve a completarlo', async () => {
    const l = await mkLead(); await move(await mkQuote(l, 'sale', 100)); await move(await mkQuote(l, 'sale', 200));
    assert.equal(await budget(l), 116);
    await admin.query('UPDATE public.leads SET budget=0 WHERE id=$1', [l]);
    await move(await mkQuote(l, 'sale', 200));
    assert.equal(await budget(l), 232);
  });

  await test('conflicto, transición inválida, cotización inexistente y llamada repetida no cambian nada', async () => {
    const l = await mkLead(); const q = await mkQuote(l);
    await assert.rejects(move({ ...q, version: '2020-01-01T00:00:00Z' }), /cambió mientras/);
    await assert.rejects(move({ ...q, version: null }), /cambió mientras/);
    for (const to of ['accepted', 'draft', 'otro', null]) await assert.rejects(move(q, to), /No se puede pasar/);
    await assert.rejects(move({ ...q, id: '00000000-0000-0000-0000-000000000000' }), /no encontrada/);
    await unchanged(q);
    await move(q);
    await assert.rejects(move(q), /cambió mientras/);
    assert.equal(await events(q.id), 2);
  });

  await test('un error obligatorio (evento o lead) revierte estado y presupuesto', async () => {
    await admin.query(`CREATE FUNCTION public.test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falla forzada'; END $$`);
    for (const table of ['quote_events', 'leads']) {
      const q = await mkQuote(await mkLead());
      await admin.query(`CREATE TRIGGER test_fail BEFORE ${table === 'leads' ? 'UPDATE' : 'INSERT'} ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.test_fail()`);
      await assert.rejects(move(q), /falla forzada/);
      await admin.query(`DROP TRIGGER test_fail ON public.${table}`);
      await unchanged(q);
    }
    await admin.query('DROP FUNCTION public.test_fail()');
  });

  await test('RLS: sin permiso de actualizar o de leer el lead, falla completo', async () => {
    const q = await mkQuote(await mkLead());
    const kept = await mkQuote(await mkLead(700));
    await admin.query('DROP POLICY "Public Access" ON public.leads');
    try {
      await admin.query('CREATE POLICY test_read ON public.leads FOR SELECT TO authenticated USING (true)');
      await assert.rejects(move(q), /No se puede leer o actualizar el lead/);
      await assert.rejects(move(kept), /No se puede leer o actualizar el lead/);
      await admin.query('DROP POLICY test_read ON public.leads');
      await assert.rejects(move(q), /No se puede leer o actualizar el lead/);
    } finally {
      await admin.query('DROP POLICY IF EXISTS test_read ON public.leads');
      await admin.query('CREATE POLICY "Public Access" ON public.leads FOR ALL USING (true) WITH CHECK (true)');
    }
    await unchanged(q); await unchanged(kept, 700);
  });

  await test('grants: anon y sesión sin uid rechazados; funciones INVOKER con search_path vacío', async () => {
    const q = await mkQuote(await mkLead());
    const anon = await connect(); await anon.query('SET ROLE anon');
    for (const fn of ['transition_quote_with_budget', 'transition_quote']) {
      await assert.rejects(anon.query(`SELECT public.${fn}($1,$2,'sent')`, [q.id, q.version]), /permission denied/);
    }
    const noSession = await connect(); await noSession.query('SET ROLE authenticated');
    await assert.rejects(move(q, 'sent', noSession), /iniciar sesión/);
    await unchanged(q);
    const { rows } = await admin.query(`SELECT p.proname, p.prosecdef, p.proconfig, pg_get_function_result(p.oid) AS result,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
        EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public
      FROM pg_proc p WHERE p.proname IN ('transition_quote','transition_quote_with_budget') ORDER BY 1`);
    console.table(rows);
    assert.deepEqual(rows.map(r => [r.prosecdef, r.proconfig, r.result, r.anon, r.auth, r.public]),
      [[false, ['search_path=""'], 'void', false, true, false], [false, ['search_path=""'], 'jsonb', false, true, false]]);
  });

  await test('UPDATE directo de status bloqueado, también después de usar las funciones en la misma transacción', async () => {
    const l = await mkLead(); const q = await mkQuote(l);
    const direct = (id, status) => user.query('UPDATE public.quotes SET status=$2 WHERE id=$1', [id, status]);
    for (const status of ['sent', 'accepted', 'cancelled']) await assert.rejects(direct(q.id, status), /solo se cambia desde sus acciones/);
    await unchanged(q);
    const other = await mkQuote(l);
    await user.query('BEGIN');
    await move(other);
    await assert.rejects(direct(q.id, 'sent'), /solo se cambia desde sus acciones/);
    await user.query('ROLLBACK');
    await move(q);
    await assert.rejects(direct(q.id, 'accepted'), /solo se cambia desde sus acciones/);
    await assert.rejects(user.query('UPDATE public.quotes SET total_with_deposit=1, total=1 WHERE id=$1', [q.id]), /ya no se puede modificar/);
  });

  await test('editar una cotización enviada sigue funcionando y no captura', async () => {
    const l = await mkLead(); const q = await mkQuote(l, 'sale', 100); await move(q);
    await admin.query('UPDATE public.leads SET budget=0 WHERE id=$1', [l]);
    const sent = await quote(q.id);
    const data = { ...sent, security_deposit: null, issued_on: '2026-12-02', terms: [] };
    await user.query('BEGIN');
    await user.query('SELECT public.update_quote($1,$2,$3,$4)', [q.id, sent.version, JSON.stringify(data),
      JSON.stringify([{ kind: 'container', description: '20 DC', quantity: 2, unit_price: 100 }])]);
    await assert.rejects(user.query(`UPDATE public.quotes SET status='accepted' WHERE id=$1`, [q.id]), /solo se cambia desde sus acciones/);
    await user.query('ROLLBACK');
    await user.query('SELECT public.update_quote($1,$2,$3,$4)', [q.id, sent.version, JSON.stringify(data),
      JSON.stringify([{ kind: 'container', description: '20 DC', quantity: 2, unit_price: 100 }])]);
    assert.equal(Number((await quote(q.id)).total), 232);
    assert.equal((await quote(q.id)).status, 'sent');
    assert.equal(await budget(l), 0);
  });

  await test('función anterior (clientes viejos) también captura y devuelve void', async () => {
    const l = await mkLead(); const q = await mkQuote(l);
    const { rows } = await user.query('SELECT public.transition_quote($1,$2,$3)', [q.id, q.version, 'sent']);
    assert.equal(rows[0].transition_quote, '');
    assert.equal(await budget(l), 1160);
  });

  await test('no cambia otras columnas del lead, importes de la cotización, inventario ni rentas', async () => {
    const l = await mkLead(); const q = await mkQuote(l, 'rental', 1000, 500);
    const leadBefore = await lead(l);
    const counts = () => one(`SELECT (SELECT count(*) FROM public.rentals) r, (SELECT count(*) FROM public.rental_payments) p,
      (SELECT count(*) FROM public.inventory_products) i, (SELECT count(*) FROM public.lead_stage_events) s`);
    const countsBefore = await counts();
    await move(q);
    assert.deepEqual({ ...(await lead(l)), budget: leadBefore.budget }, leadBefore);
    const after = await quote(q.id);
    for (const k of ['subtotal', 'tax_total', 'total', 'security_deposit', 'total_with_deposit', 'revision', 'folio']) assert.deepEqual(after[k], q[k]);
    assert.deepEqual(await counts(), countsBefore);
  });

  const waits = async promise => {
    let done = false; const watched = promise.finally(() => { done = true; });
    watched.catch(() => {});
    await new Promise(r => setTimeout(r, 400));
    assert.equal(done, false, 'la segunda operación debía esperar el bloqueo');
    return { watched };
  };

  await test('concurrencia: dos cotizaciones del mismo lead; solo la primera fija el presupuesto', async () => {
    const l = await mkLead(); const a = await mkQuote(l, 'sale', 100); const b = await mkQuote(l, 'sale', 200);
    const second = await connect(); await asUser(second);
    await user.query('BEGIN');
    assert.equal((await move(a)).budget_capture.state, 'captured');
    const { watched } = await waits(move(b, 'sent', second));
    await user.query('COMMIT');
    assert.deepEqual([(await watched).budget_capture.state, await budget(l)], ['preserved_existing', 116]);
    assert.equal((await quote(b.id)).status, 'sent');
  });

  await test('concurrencia: la misma cotización dos veces; la segunda es conflicto', async () => {
    const l = await mkLead(); const q = await mkQuote(l);
    const second = await connect(); await asUser(second);
    await user.query('BEGIN');
    await move(q);
    const { watched } = await waits(move(q, 'sent', second));
    await user.query('COMMIT');
    await assert.rejects(watched, /cambió mientras/);
    assert.equal(await events(q.id), 2);
  });

  await test('concurrencia: un presupuesto manual guardado justo antes se conserva', async () => {
    const l = await mkLead(); const q = await mkQuote(l);
    const second = await connect(); await asUser(second);
    await second.query('BEGIN');
    await second.query('UPDATE public.leads SET budget=5000 WHERE id=$1', [l]);
    const { watched } = await waits(move(q));
    await second.query('COMMIT');
    assert.equal((await watched).budget_capture.state, 'preserved_existing');
    assert.equal(await budget(l), 5000);
  });

  await test('rollback restaura función y guardia, sin tocar datos; la migración se puede reaplicar', async () => {
    const l = await mkLead(); await move(await mkQuote(l));
    await admin.query(`INSERT INTO public.lead_activities (lead_id, type, description) VALUES ($1, 'Presupuesto', 'captura')`, [l]);
    await admin.query(ROLLBACK);
    assert.deepEqual(await definitions(), before);
    assert.equal((await one(`SELECT to_regprocedure('public.transition_quote_with_budget(uuid,timestamptz,text)') AS f`)).f, null);
    assert.equal(await budget(l), 1160);
    assert.equal(Number((await one('SELECT count(*) FROM public.lead_activities WHERE lead_id=$1', [l])).count), 1);
    const l2 = await mkLead(); const q = await mkQuote(l2);
    await user.query('SELECT public.transition_quote($1,$2,$3)', [q.id, q.version, 'sent']);
    assert.equal(await budget(l2), 0);
    await admin.query(MIGRATION);
    const l3 = await mkLead(); await move(await mkQuote(l3));
    assert.equal(await budget(l3), 1160);
  });

  await test('la migración aborta sin cambios si budget no admite decimales o falta el permiso', async () => {
    await admin.query(ROLLBACK);
    for (const [breakIt, restore, message] of [
      ['ALTER TABLE public.leads ALTER COLUMN budget TYPE integer', 'ALTER TABLE public.leads ALTER COLUMN budget TYPE numeric', /no es numérico/],
      ['REVOKE UPDATE ON public.leads FROM authenticated', 'GRANT UPDATE ON public.leads TO authenticated', /no puede leer o actualizar/],
    ]) {
      await admin.query(breakIt);
      await assert.rejects(admin.query(MIGRATION), message);
      await admin.query('ROLLBACK');
      assert.deepEqual(await definitions(), before);
      await admin.query(restore);
    }
  });
} finally {
  await Promise.all(clients.map(c => c.end().catch(() => {})));
  await server.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${passed} correctas, ${failed} con fallo`);
process.exit(failed ? 1 : 0);
