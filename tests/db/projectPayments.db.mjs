// Cobros de proyectos PMO (docs/et-cobros-de-proyecto-pmo.md) en un PostgreSQL DESECHABLE con datos sintéticos.
// No se conecta a Supabase. Uso: npm run test:db o PG_DEPS_DIR=/ruta node tests/db/projectPayments.db.mjs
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

const PORT = Number(process.env.PG_TEST_PORT ?? 54349);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-payments-'));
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

let passed = 0, failed = 0, admin, user, other;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log('ok  ', name); }
  catch (e) {
    failed++; console.log('FAIL', name, '\n     ', e.message);
    for (const c of [user, other, admin]) await c?.query('ROLLBACK').catch(() => {});
  }
};

try {
  admin = await connect();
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
    '20260814120000_add_payment_due_date.sql', '20260814130000_confirm_rental_payment_rpc.sql',
    '20260814150000_inventory_assignments_and_rpc.sql', '20261015000000_update_rental_contract_with_items.sql',
    '20261112000000_lead_stage_timeline.sql', '20261123000000_create_quotes_module.sql', '20261123010000_quotes_edit.sql',
    '20261123020000_quotes_service_delete.sql', '20261123030000_quotes_40dc_photo.sql',
    '20261202000000_close_lead_with_inventory.sql', '20261202010000_add_container_to_active_rental.sql',
    '20261203000000_homologate_rental_payments.sql', '20261204000000_rental_cash_date_and_backfill.sql',
    '20261229000000_confirm_payment_from_pmo_stage.sql', '20261229010000_modification_inventory_assignments.sql']) await admin.query(read('migrations/' + f));
  await admin.query('GRANT ALL ON public.rentals, public.rental_items, public.rental_payments, public.rental_activities TO authenticated');

  const MIGRATION = read('migrations/20261229020000_project_payments.sql');
  const ROLLBACK = read('rollbacks/20261229020000_drop_project_payments.sql');
  const one = async (sql, args = [], c = admin) => (await c.query(sql, args)).rows[0];
  const exists = async () => (await one(`SELECT to_regclass('public.project_payments') IS NOT NULL AS t`)).t;

  await test('migración repetible; reversión sin datos la elimina', async () => {
    await admin.query(MIGRATION); await admin.query(MIGRATION);
    await admin.query(ROLLBACK); await admin.query(ROLLBACK);
    assert.equal(await exists(), false);
    await admin.query(MIGRATION);
  });
  user = await connect(); await asUser(user);
  other = await connect(); await asUser(other);

  const today = (await one('SELECT public.rental_business_today()::text AS d')).d;
  const mkLead = async (extra = {}) => {
    const l = { category: 'Proyecto', stage: 'Ingreso', pmo: 'Propuesta', paid: false, archived: false, advance: 0, budget: 1000, ...extra };
    return (await one(`INSERT INTO public.leads (project_name, lead_name, phone, budget, category, stage, pmo_stage, payment_confirmed, contract_signed_at, is_archived, monto_anticipo_real)
      VALUES ('Obra','Cliente','5500000000',$7,$1,$2,$3,$4,CASE WHEN $4 THEN now() END,$5,$6) RETURNING id`,
      [l.category, l.stage, l.pmo, l.paid, l.archived, l.advance, l.budget])).id;
  };
  const pay = async (lead, n, amount = 100, date = today, c = user) =>
    (await one('SELECT public.register_project_payment($1,$2,$3,$4) AS id', [lead, n, amount, date], c)).id;
  const annul = (id, reason = 'Error de captura') => user.query('SELECT public.void_project_payment($1,$2)', [id, reason]);
  const move = (lead, pmo) => user.query('SELECT public.move_lead_with_timeline($1,$2)', [lead, JSON.stringify({ pmo_stage: pmo })]);
  const leadOf = id => one('SELECT stage, pmo_stage, payment_confirmed AS paid, contract_signed_at IS NOT NULL AS signed, monto_anticipo_real::int AS legacy FROM public.leads WHERE id=$1', [id]);
  const total = async id => (await one('SELECT coalesce(sum(amount),0)::text AS t FROM public.project_payments WHERE lead_id=$1 AND voided_at IS NULL', [id])).t;

  await test('recorrido completo: tres cobros en su etapa; el adelanto no cierra la venta ni mueve el proyecto', async () => {
    const lead = await mkLead();
    await assert.rejects(pay(lead, 2), /Primero confirma el adelanto/);
    await pay(lead, 1, 300.5, '2026-11-30');
    assert.deepEqual(await leadOf(lead), { stage: 'Ingreso', pmo_stage: 'Propuesta', paid: true, signed: true, legacy: 0 });
    await assert.rejects(pay(lead, 2), /desde Manufactura/);
    await move(lead, 'Manufactura');
    await assert.rejects(pay(lead, 3), /en Entrega/);
    await pay(lead, 2, 400);
    await move(lead, 'Entrega');
    await pay(lead, 3, 299.5);
    assert.equal(await total(lead), '1000.00');
    assert.equal((await leadOf(lead)).stage, 'Ingreso');
    assert.equal((await one(`SELECT count(*)::int AS c FROM public.lead_activities WHERE lead_id=$1`, [lead])).c, 3);
  });

  await test('condiciones distintas: la entrega no exige el pago por avance y el precio final no limita', async () => {
    const lead = await mkLead({ budget: 0, pmo: 'Entrega' });
    await pay(lead, 1, 5000); await pay(lead, 3, 7000);
    assert.equal(await total(lead), '12000.00');
  });

  await test('sin adelanto no entra a Manufactura ni a Entrega; con adelanto sí; lo ya iniciado se mueve', async () => {
    const lead = await mkLead();
    for (const s of ['Manufactura', 'Entrega']) await assert.rejects(move(lead, s), /Confirma el adelanto/);
    await assert.rejects(user.query(`UPDATE public.leads SET pmo_stage='Manufactura' WHERE id=$1`, [lead]), /Confirma el adelanto/);
    await move(lead, 'Diseño'); await move(lead, 'Propuesta');
    await pay(lead, 1); await move(lead, 'Manufactura');
    const legacy = await mkLead({ pmo: 'Manufactura' });
    await move(legacy, 'Entrega'); await move(legacy, 'Manufactura');
  });

  await test('rechazos: montos, fechas, cobro inválido, renta, archivado, fuera de PMO y antes de Propuesta', async () => {
    const lead = await mkLead();
    for (const bad of [0, -1, 1.234, 'NaN', null]) await assert.rejects(pay(lead, 1, bad), /monto/);
    await assert.rejects(pay(lead, 1, 100, null), /fecha/);
    await assert.rejects(user.query('SELECT public.register_project_payment($1,1,100,public.rental_business_today()+1)', [lead]), /futura/);
    await assert.rejects(pay(lead, 4), /inválido/);
    await assert.rejects(pay(await mkLead({ category: 'Renta Contenedor' }), 1), /módulo de Rentas/);
    await assert.rejects(pay(await mkLead({ archived: true }), 1), /archivado/);
    await assert.rejects(pay(await mkLead({ pmo: null }), 1), /Pipeline PMO/);
    await assert.rejects(pay(await mkLead({ pmo: 'Diseño' }), 1), /desde la etapa Propuesta/);
    await pay(await mkLead({ pmo: 'Diseño', stage: 'Propuesta' }), 1);
    assert.equal((await leadOf(lead)).paid, false);
  });

  await test('adelantos anteriores: sin monto se completa una vez; con monto no se duplica', async () => {
    const lead = await mkLead({ paid: true, stage: 'Cierre', pmo: 'Diseño' });
    const before = (await one('SELECT contract_signed_at AS d FROM public.leads WHERE id=$1', [lead])).d;
    const id = await pay(lead, 1, 250);
    assert.deepEqual((await one('SELECT contract_signed_at AS d FROM public.leads WHERE id=$1', [lead])).d, before);
    await assert.rejects(pay(lead, 1, 250), /ya está registrado/);
    await annul(id);
    assert.deepEqual(await leadOf(lead), { stage: 'Cierre', pmo_stage: 'Diseño', paid: true, signed: true, legacy: 0 });
    await assert.rejects(pay(await mkLead({ paid: true, advance: 700 }), 1), /ya tiene un monto/);
  });

  await test('anular: exige motivo, conserva historial y retira la confirmación solo si nada depende del adelanto', async () => {
    const lead = await mkLead(); const id = await pay(lead, 1);
    await assert.rejects(annul(id, '  '), /motivo/);
    await annul(id);
    await assert.rejects(annul(id), /ya estaba anulado/);
    assert.deepEqual(await leadOf(lead), { stage: 'Ingreso', pmo_stage: 'Propuesta', paid: false, signed: false, legacy: 0 });
    assert.deepEqual(await one('SELECT void_reason AS r, voided_by AS u FROM public.project_payments WHERE id=$1', [id]), { r: 'Error de captura', u: USER });

    const again = await pay(lead, 1, 120); await move(lead, 'Manufactura');
    await annul(again);
    assert.equal((await leadOf(lead)).paid, true, 'en Manufactura sigue confirmado, por corregir');
    await pay(lead, 1, 150);
    assert.equal(await total(lead), '150.00');
  });

  await test('contenedor: se asigna con el adelanto, queda Vendido en Entrega y no estorba al corregir el monto', async () => {
    const lead = await mkLead({ category: 'Compra Contenedor' });
    const product = (await one(`INSERT INTO public.inventory_products (product_type, internal_id, condition, location, available_for_modification)
      VALUES ('20 DC','P-1','Usado','Taller',true) RETURNING id`)).id;
    const assign = () => user.query('SELECT public.assign_container_to_modification($1,$2)', [lead, product]);
    await assert.rejects(assign(), /anticipo/);
    const id = await pay(lead, 1); await assign();
    await annul(id);
    assert.equal((await leadOf(lead)).paid, true);
    await pay(lead, 1, 90); await move(lead, 'Entrega');
    assert.equal((await one('SELECT operational_status::text AS s FROM public.inventory_products WHERE id=$1', [product])).s, 'Vendido');
  });

  await test('concurrencia: dos capturas simultáneas guardan un solo cobro', async () => {
    const lead = await mkLead();
    await user.query('BEGIN'); await pay(lead, 1);
    const late = assert.rejects(pay(lead, 1, 100, today, other), /ya está registrado/);
    await new Promise(r => setTimeout(r, 200));
    await user.query('COMMIT'); await late;
    assert.equal(await total(lead), '100.00');
  });

  await test('permisos: sin escritura directa, sin acceso anónimo y con sesión obligatoria', async () => {
    const lead = await mkLead();
    await assert.rejects(user.query(`INSERT INTO public.project_payments (lead_id, installment, amount, paid_at, created_by) VALUES ($1,1,1,current_date,$2)`, [lead, USER]), /permission denied/);
    await assert.rejects(user.query('UPDATE public.project_payments SET amount=1'), /permission denied/);
    assert.deepEqual(await one(`SELECT has_function_privilege('anon','public.register_project_payment(uuid,integer,numeric,date)','EXECUTE') AS a,
      has_function_privilege('anon','public.void_project_payment(uuid,text)','EXECUTE') AS v,
      has_table_privilege('anon','public.project_payments','SELECT') AS t`), { a: false, v: false, t: false });
    await other.query('RESET request.uid');
    await assert.rejects(pay(lead, 1, 100, today, other), /sesión autenticada/);
  });

  await test('reversión con datos: conserva los cobros y se puede reaplicar', async () => {
    const count = () => one('SELECT count(*)::int AS c FROM public.project_payments');
    const before = await count();
    await admin.query(ROLLBACK);
    assert.deepEqual(await count(), before);
    await admin.query(MIGRATION);
    assert.deepEqual(await count(), before);
  });
} finally {
  for (const c of clients) await c.end().catch(() => {});
  await server.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n${passed} ok, ${failed} fallas`);
process.exit(failed ? 1 : 0);
