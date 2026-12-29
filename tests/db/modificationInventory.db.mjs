// Contenedores en modificación (docs/et-contenedores-en-modificacion.md) en un PostgreSQL DESECHABLE con datos sintéticos.
// No se conecta a Supabase. Uso: npm run test:db o PG_DEPS_DIR=/ruta node tests/db/modificationInventory.db.mjs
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

const PORT = Number(process.env.PG_TEST_PORT ?? 54348);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rental-f2-'));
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
    '20261229000000_confirm_payment_from_pmo_stage.sql']) await admin.query(read('migrations/' + f));
  await admin.query('GRANT ALL ON public.rentals, public.rental_items, public.rental_payments, public.rental_activities TO authenticated');

  const MIGRATION = read('migrations/20261229010000_modification_inventory_assignments.sql');
  const ROLLBACK = read('rollbacks/20261229010000_drop_modification_inventory_assignments.sql');
  const one = async (sql, args = [], c = admin) => (await c.query(sql, args)).rows[0];
  const closeDefinition = () => one(`SELECT prosrc, prosecdef, proacl::text FROM pg_proc
    WHERE oid = 'public.close_lead_with_inventory(uuid,text,uuid[],jsonb,jsonb,text,boolean)'::regprocedure`);
  const original = await closeDefinition();

  await test('migración repetible; reversión sin datos deja todo como estaba', async () => {
    await admin.query(MIGRATION); await admin.query(MIGRATION);
    await admin.query(ROLLBACK);
    assert.deepEqual(await closeDefinition(), original);
    assert.equal((await one(`SELECT to_regclass('public.modification_inventory_assignments') AS t`)).t, null);
    await admin.query(MIGRATION);
  });
  user = await connect(); await asUser(user);
  other = await connect(); await asUser(other);

  let n = 0;
  const mkLead = async (extra = {}) => {
    const l = { category: 'Proyecto', stage: 'Cierre', pmo: 'Manufactura', paid: true, archived: false, ...extra };
    return (await one(`INSERT INTO public.leads (project_name, lead_name, phone, budget, category, stage, pmo_stage, payment_confirmed, contract_signed_at, is_archived)
      VALUES ('Obra','Cliente','5500000000',1000,$1,$2,$3,$4,now(),$5) RETURNING id`, [l.category, l.stage, l.pmo, l.paid, l.archived])).id;
  };
  const mkProduct = async (status = 'Disponible', extra = {}) => {
    const p = { type: '20 DC', mod: true, ...extra };
    return (await one(`INSERT INTO public.inventory_products (product_type, internal_id, condition, location, operational_status, available_for_sale, available_for_rent, available_for_modification)
      VALUES ($1,$2,'Usado','Taller',$3,true,true,$4) RETURNING id`, [p.type, `C-${++n}`, status, p.mod])).id;
  };
  const assign = async (lead, product, c = user) => (await one('SELECT public.assign_container_to_modification($1,$2) AS id', [lead, product], c)).id;
  const release = (id, reason = 'Error de captura') => user.query('SELECT public.release_container_from_modification($1,$2)', [id, reason]);
  const status = async id => (await one('SELECT operational_status::text AS s FROM public.inventory_products WHERE id=$1', [id])).s;
  const move = (lead, pmo) => user.query('SELECT public.move_lead_with_timeline($1,$2)', [lead, JSON.stringify({ pmo_stage: pmo })]);
  const close = (lead, ids, { regularize = false, reason = null } = {}) => user.query('SELECT public.close_lead_with_inventory($1,$2,$3,$4,NULL,$5,$6)',
    [lead, 'sale', ids, JSON.stringify(regularize ? {} : { payment_confirmed: true, contract_signed_at: new Date().toISOString() }), reason, regularize]);
  const active = async id => Number((await one('SELECT count(*) AS c FROM public.modification_inventory_assignments WHERE inventory_product_id=$1 AND released_at IS NULL', [id])).c);

  await test('asignar: exige PMO y anticipo; rechaza rentas, archivados y oficinas', async () => {
    const p = await mkProduct();
    await assert.rejects(assign(await mkLead({ paid: false }), p), /anticipo/);
    await assert.rejects(assign(await mkLead({ pmo: null }), p), /Pipeline PMO/);
    await assert.rejects(assign(await mkLead({ category: 'Renta Contenedor' }), p), /renta/);
    await assert.rejects(assign(await mkLead({ archived: true }), p), /archivado/);
    await assert.rejects(assign(await mkLead(), await mkProduct('Disponible', { type: 'Oficina' })), /Solo se asignan contenedores/);
    await assert.rejects(assign(await mkLead(), await mkProduct('Disponible', { mod: false })), /no se puede asignar/);
    for (const s of ['Reservada', 'Vendido', 'Mantenimiento']) await assert.rejects(assign(await mkLead(), await mkProduct(s)), /no se puede asignar/);
    assert.equal(await status(p), 'Disponible');
  });

  await test('asignar: varios por proyecto, sin duplicar, sin ventas ni rentas y con bitácora', async () => {
    const lead = await mkLead(); const a = await mkProduct(); const b = await mkProduct('En modificación');
    const id = await assign(lead, a);
    assert.equal(await assign(lead, a), id);
    await assign(lead, b);
    assert.deepEqual([await status(a), await status(b), await active(a)], ['En modificación', 'En modificación', 1]);
    await assert.rejects(assign(await mkLead(), a), /otro proyecto/);
    const counts = await one(`SELECT (SELECT count(*) FROM public.sale_inventory_assignments)::int AS s, (SELECT count(*) FROM public.rentals)::int AS r,
      (SELECT count(*) FROM public.lead_activities WHERE lead_id=$1)::int AS notes, (SELECT count(*) FROM public.inventory_activities WHERE product_id=$2)::int AS log`, [lead, a]);
    assert.deepEqual(counts, { s: 0, r: 0, notes: 2, log: 1 });
  });

  await test('candados: no se renta, no se vende a otro y no vuelve a Disponible por ninguna ruta', async () => {
    const p = await mkProduct(); await assign(await mkLead(), p);
    for (const s of ['Disponible', 'Reservada', 'Rentada']) {
      await assert.rejects(user.query('UPDATE public.inventory_products SET operational_status=$2 WHERE id=$1', [p, s]), /proyecto de PMO/);
    }
    const rental = (await one(`INSERT INTO public.rentals (customer_name, start_date, status, payment_status, monthly_amount_total) VALUES ('R', current_date, 'active', 'current', 1) RETURNING id`)).id;
    await assert.rejects(user.query('INSERT INTO public.rental_inventory_assignments (rental_id, inventory_product_id) VALUES ($1,$2)', [rental, p]), /no puede rentarse/);
    const buyer = await mkLead({ category: 'Compra Contenedor', stage: 'Propuesta', pmo: null });
    await assert.rejects(close(buyer, [p]), /ya no está disponible/);
    await assert.rejects(admin.query('INSERT INTO public.sale_inventory_assignments (lead_id, inventory_product_id) VALUES ($1,$2)', [buyer, p]), /otro cliente/);
    await user.query(`UPDATE public.inventory_products SET location='Patio principal', notes='x' WHERE id=$1`, [p]);
  });

  await test('Entrega marca Vendido todos los contenedores; regresar los devuelve a modificación', async () => {
    const lead = await mkLead(); const a = await mkProduct(); const b = await mkProduct(); const loose = await mkProduct('En modificación');
    await assign(lead, a); await assign(lead, b);
    await move(lead, 'Entrega');
    assert.deepEqual([await status(a), await status(b), await status(loose), await active(a)], ['Vendido', 'Vendido', 'En modificación', 1]);
    await move(lead, 'Manufactura');
    assert.deepEqual([await status(a), await status(b)], ['En modificación', 'En modificación']);
    const delivered = await mkLead({ pmo: 'Entrega' }); const c = await mkProduct();
    await assign(delivered, c);
    assert.equal(await status(c), 'Vendido');
  });

  await test('quitar: pide motivo, restaura el estado previo y conserva el historial', async () => {
    const lead = await mkLead(); const a = await mkProduct(); const b = await mkProduct('En modificación');
    const ia = await assign(lead, a); const ib = await assign(lead, b);
    await assert.rejects(release(ia, '  '), /motivo/);
    await move(lead, 'Entrega');
    await release(ia); await release(ib);
    assert.deepEqual([await status(a), await status(b), await active(a)], ['Disponible', 'En modificación', 0]);
    await assert.rejects(release(ia), /ya no está asignado/);
    const row = await one('SELECT release_reason, released_by FROM public.modification_inventory_assignments WHERE id=$1', [ia]);
    assert.deepEqual(row, { release_reason: 'Error de captura', released_by: USER });
    await assign(await mkLead(), a);
  });

  await test('Compra Contenedor: vender, modificar, entregar y quitar sin perder la venta', async () => {
    const lead = await mkLead({ category: 'Compra Contenedor', stage: 'Ingreso', pmo: 'Propuesta', paid: false }); const p = await mkProduct();
    await close(lead, [p]);
    assert.equal(await status(p), 'Vendido');
    await assert.rejects(assign(await mkLead(), p), /vendido a otro cliente/);
    const id = await assign(lead, p);
    assert.equal(await status(p), 'En modificación');
    await move(lead, 'Entrega');
    assert.equal(await status(p), 'Vendido');
    await release(id);
    assert.equal(await status(p), 'Vendido');
  });

  await test('Compra Contenedor cerrada sin inventario: se asigna en PMO y luego se regulariza', async () => {
    const lead = await mkLead({ category: 'Compra Contenedor', stage: 'Propuesta', pmo: 'Manufactura' });
    const p = await mkProduct('En modificación'); const extra = await mkProduct();
    await close(lead, [], { reason: 'Ya estaba en taller' });
    await assign(lead, p);
    await close(lead, [p, extra], { regularize: true });
    const row = await one('SELECT operational_status::text AS s, location::text AS l FROM public.inventory_products WHERE id=$1', [p]);
    assert.deepEqual([row, await status(extra)], [{ s: 'En modificación', l: 'Taller' }, 'Vendido']);
    assert.equal((await one('SELECT count(*)::int AS c FROM public.sale_inventory_assignments WHERE lead_id=$1', [lead])).c, 2);
  });

  await test('Compra Contenedor: también se regulariza cuando el proyecto ya está en Entrega', async () => {
    const lead = await mkLead({ category: 'Compra Contenedor', stage: 'Propuesta', pmo: 'Manufactura' });
    const p = await mkProduct('En modificación'); const extra = await mkProduct();
    await close(lead, [], { reason: 'Ya estaba en taller' });
    await assign(lead, p);
    await move(lead, 'Entrega');
    await close(lead, [p, extra], { regularize: true });
    assert.deepEqual([await status(p), await status(extra)], ['Vendido', 'Vendido']);
  });

  await test('concurrencia: dos proyectos piden el mismo contenedor y solo uno lo obtiene', async () => {
    const [l1, l2, p] = [await mkLead(), await mkLead(), await mkProduct()];
    await user.query('BEGIN'); await assign(l1, p);
    const late = assert.rejects(assign(l2, p, other), /otro proyecto/);
    await new Promise(r => setTimeout(r, 200));
    await user.query('COMMIT'); await late;
    assert.equal(await active(p), 1);
  });

  await test('permisos: sin escritura directa, sin acceso anónimo y con sesión obligatoria', async () => {
    const [lead, p] = [await mkLead(), await mkProduct()];
    await assert.rejects(user.query(`INSERT INTO public.modification_inventory_assignments (lead_id, inventory_product_id, previous_status, created_by) VALUES ($1,$2,'x',$3)`, [lead, p, USER]), /permission denied/);
    const grants = await one(`SELECT has_function_privilege('anon','public.assign_container_to_modification(uuid,uuid)','EXECUTE') AS a,
      has_function_privilege('anon','public.release_container_from_modification(uuid,text)','EXECUTE') AS r,
      has_table_privilege('anon','public.modification_inventory_assignments','SELECT') AS t`);
    assert.deepEqual(grants, { a: false, r: false, t: false });
    await other.query('RESET request.uid');
    await assert.rejects(assign(lead, p, other), /sesión autenticada/);
  });

  await test('reversión con datos: conserva las asignaciones y restaura el cierre; se puede reaplicar', async () => {
    const count = () => one('SELECT count(*)::int AS c FROM public.modification_inventory_assignments');
    const before = await count();
    await admin.query(ROLLBACK);
    assert.deepEqual([await count(), await closeDefinition()], [before, original]);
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
