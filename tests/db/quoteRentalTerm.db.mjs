// Pruebas SQL de la renta por plazo (20261210000000) en un PostgreSQL DESECHABLE con datos sintéticos.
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

const PORT = Number(process.env.PG_TEST_PORT_TERM ?? 54347);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-term-'));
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

  await admin.query(read('migrations/20261202020000_capture_missing_lead_budget_on_quote_sent.sql'));
  const MIGRATION = read('migrations/20261210000000_quotes_rental_term.sql');
  const ROLLBACK = read('rollbacks/20261210000000_drop_quotes_rental_term.sql');
  const definitions = async () => (await admin.query(
    `SELECT proname, pg_get_functiondef(oid) AS def FROM pg_proc WHERE proname IN ('create_quote','update_quote') ORDER BY proname`)).rows;

  user = await connect();
  await asUser(user);

  const one = async (sql, args = []) => (await admin.query(sql, args)).rows[0];
  const mkLead = async () => (await one(
    `INSERT INTO public.leads (project_name, lead_name, phone, budget, category, stage) VALUES ('Proyecto', 'Cliente Prueba', '5500000000', 0, 'Renta Contenedor', 'Propuesta') RETURNING id`)).id;
  // 2 × 20 DC a $3,500 por mes + flete de ida y regreso (4 × $2,000); depósito de un mes.
  const ITEMS = [{ kind: 'container', description: '20 DC', quantity: 2, unit_price: 3500 },
    { kind: 'delivery', description: 'Flete ida y regreso', quantity: 4, unit_price: 2000 }];
  const data = (lead, patch = {}) => ({ quote_type: 'rental', lead_id: lead, customer_name: 'Cliente Prueba', issued_on: '2026-12-10',
    validity_days: 5, tax_rate: 0.16, seller_name: 'Vendedor Demo', security_deposit: 7000, terms: [], ...patch });
  const create = async (lead, patch = {}, items = ITEMS) => {
    const { rows } = await user.query('SELECT public.create_quote($1,$2) AS id', [JSON.stringify(data(lead, patch)), JSON.stringify(items)]);
    return quote(rows[0].id);
  };
  const quote = id => one('SELECT *, updated_at::text AS version FROM public.quotes WHERE id=$1', [id]);
  const money = q => [q.subtotal, q.tax_total, q.total, q.security_deposit, q.total_with_deposit].map(Number);
  const lastNumber = async () => Number((await one(`SELECT last_number FROM public.quote_folio_series WHERE quote_type='rental'`)).last_number);

  // Referencia previa a la migración: la renta mensual debe calcular exactamente igual después.
  const before = await definitions();
  const refLead = await mkLead();
  const reference = money(await create(refLead));

  await admin.query(MIGRATION);

  await test('la migración es repetible y la renta mensual calcula igual que antes', async () => {
    await admin.query(MIGRATION);
    const q = await create(await mkLead());
    assert.deepEqual(money(q), reference);
    assert.deepEqual(reference, [15000, 2400, 17400, 7000, 24400]);
    assert.equal(q.rental_term_months, null);
  });

  await test('plazo de 6 meses: contenedores × 6, flete una vez, IVA y depósito aparte; renglones con el precio mensual', async () => {
    const q = await create(await mkLead(), { rental_term_months: 6 });
    assert.equal(q.rental_term_months, 6);
    assert.deepEqual(money(q), [50000, 8000, 58000, 7000, 65000]);
    const lines = (await admin.query('SELECT kind, line_subtotal FROM public.quote_items WHERE quote_id=$1 ORDER BY position', [q.id])).rows;
    assert.deepEqual(lines.map(l => [l.kind, Number(l.line_subtotal)]), [['container', 7000], ['delivery', 8000]]);
  });

  await test('el plazo puede llegar como texto o número y el redondeo es por renglón, como en el navegador', async () => {
    const q = await create(await mkLead(), { rental_term_months: '7', security_deposit: 0 },
      [{ kind: 'container', description: '40 HC', quantity: 3, unit_price: 3333.33 }, { kind: 'unloading', description: 'Maniobra', quantity: 1, unit_price: 1234.57 }]);
    // (9,999.99 × 7 + 1,234.57) = 71,234.50; IVA 11,397.52; total 82,632.02
    assert.deepEqual(money(q), [71234.5, 11397.52, 82632.02, 0, 82632.02]);
  });

  await test('al enviar, el presupuesto vacío del lead toma el total del plazo más el depósito', async () => {
    const lead = await mkLead();
    const q = await create(lead, { rental_term_months: 12 });
    const r = (await user.query('SELECT public.transition_quote_with_budget($1,$2,$3) AS r', [q.id, q.version, 'sent'])).rows[0].r;
    assert.deepEqual([r.budget_capture.state, r.budget_capture.amount, r.budget_capture.source], ['captured', 113720, 'total_with_deposit']);
    assert.equal(Number((await one('SELECT budget FROM public.leads WHERE id=$1', [lead])).budget), 113720); // 106,720 + 7,000
  });

  await test('editar cambia el plazo o lo quita; la versión anterior queda con su plazo', async () => {
    const q = await create(await mkLead(), { rental_term_months: 6 });
    await user.query('SELECT public.update_quote($1,$2,$3,$4)', [q.id, q.version, JSON.stringify(data(q.lead_id, { rental_term_months: 12 })), JSON.stringify(ITEMS)]);
    const q12 = await quote(q.id);
    assert.deepEqual([q12.folio, q12.revision, q12.rental_term_months, Number(q12.total)], [q.folio, 2, 12, 106720]);
    await user.query('SELECT public.update_quote($1,$2,$3,$4)', [q.id, q12.version, JSON.stringify(data(q.lead_id, { rental_term_months: null })), JSON.stringify(ITEMS)]);
    const qm = await quote(q.id);
    assert.deepEqual([qm.rental_term_months, Number(qm.total)], [null, 17400]);
    const snaps = (await admin.query(`SELECT revision, snapshot->>'rental_term_months' AS m FROM public.quote_revisions WHERE quote_id=$1 ORDER BY revision`, [q.id])).rows;
    assert.deepEqual(snaps.map(s => [s.revision, s.m]), [[1, '6'], [2, '12']]);
  });

  await test('plazo inválido o en venta: se rechaza sin consumir folio', async () => {
    const lead = await mkLead();
    const n = await lastNumber();
    for (const bad of [0, 121, 1.5, '1.5', 'abc', -2]) {
      await assert.rejects(create(lead, { rental_term_months: bad }), /entre 1 y 120/, String(bad));
    }
    await assert.rejects(create(lead, { quote_type: 'sale', security_deposit: null, rental_term_months: 6 }), /solo aplica a cotizaciones de renta/);
    assert.equal(await lastNumber(), n);
    await assert.rejects(admin.query(`UPDATE public.quotes SET rental_term_months = 500 WHERE lead_id = $1`, [refLead]), /quotes_rental_term_months/);
  });

  await test('una cotización aceptada no cambia de plazo por fuera de las funciones', async () => {
    const q = await create(await mkLead(), { rental_term_months: 6 });
    await user.query('SELECT public.transition_quote_with_budget($1,$2,$3)', [q.id, q.version, 'sent']);
    const sent = await quote(q.id);
    await user.query('SELECT public.transition_quote_with_budget($1,$2,$3)', [q.id, sent.version, 'accepted']);
    await assert.rejects(user.query('UPDATE public.quotes SET rental_term_months = 3 WHERE id=$1', [q.id]), /ya no se puede modificar/);
    await assert.rejects(user.query('SELECT public.update_quote($1,$2,$3,$4)', [q.id, (await quote(q.id)).version,
      JSON.stringify(data(q.lead_id, { rental_term_months: 3 })), JSON.stringify(ITEMS)]), /ya no se puede editar/);
    assert.equal((await quote(q.id)).rental_term_months, 6);
  });

  await test('reversión: se niega con cotizaciones por plazo; sin ellas restaura las funciones y se puede reaplicar', async () => {
    await assert.rejects(admin.query(ROLLBACK), /renta por plazo\. No se revirtió nada/);
    await admin.query('ROLLBACK');
    assert.ok((await one(`SELECT to_regprocedure('public.quote_rental_term(text,jsonb)') AS f`)).f);
    // Quita las cotizaciones de prueba con plazo (solo en esta base desechable) y revierte.
    await admin.query('ALTER TABLE public.quotes DISABLE TRIGGER quotes_guard_update');
    await admin.query('DELETE FROM public.quotes WHERE rental_term_months IS NOT NULL');
    await admin.query('ALTER TABLE public.quotes ENABLE TRIGGER quotes_guard_update');
    await admin.query(ROLLBACK);
    assert.deepEqual(await definitions(), before);
    assert.equal((await one(`SELECT count(*) AS n FROM information_schema.columns WHERE table_name='quotes' AND column_name='rental_term_months'`)).n, '0');
    assert.deepEqual(money(await create(await mkLead())), reference);
    await admin.query(MIGRATION);
    assert.deepEqual(money(await create(await mkLead(), { rental_term_months: 6 })), [50000, 8000, 58000, 7000, 65000]);
  });
} finally {
  await Promise.all(clients.map(c => c.end().catch(() => {})));
  await server.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${passed} correctas, ${failed} con fallo`);
process.exit(failed ? 1 : 0);
