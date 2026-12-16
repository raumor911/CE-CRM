// Pruebas SQL de la liberación de contenedores al finalizar o cancelar una renta en un PostgreSQL DESECHABLE con datos sintéticos.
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

const PORT = Number(process.env.PG_TEST_PORT ?? 54347);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rental-return-'));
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
    '20261203000000_homologate_rental_payments.sql', '20261204000000_rental_cash_date_and_backfill.sql']) await admin.query(read('migrations/' + f));
  await admin.query('GRANT ALL ON public.rentals, public.rental_items, public.rental_payments, public.rental_activities TO authenticated');
  user = await connect(); await asUser(user);

  const MIGRATION = read('migrations/20261216000000_release_rental_assignments_on_return.sql');
  const ROLLBACK = read('rollbacks/20261216000000_revert_release_rental_assignments_on_return.sql');
  const one = async (sql, args = [], c = admin) => (await c.query(sql, args)).rows[0];
  const all = async (sql, args = [], c = admin) => (await c.query(sql, args)).rows;
  const product = async (label, status = 'Rentada') => (await one(`INSERT INTO public.inventory_products
    (product_type, internal_id, condition, location, operational_status, available_for_rent, available_for_sale)
    VALUES ('40 HC', $1, 'Usado', 'Instalaciones del cliente', $2, true, true) RETURNING id`, [label, status])).id;
  const rental = async (status = 'active') => (await one(`INSERT INTO public.rentals (customer_name, start_date, contractual_end_date, status, payment_status, monthly_amount_total)
    VALUES ('Prueba', '2026-01-01', '2027-01-01', $1, 'current', 0) RETURNING id`, [status])).id;
  const assign = async (rentalId, productId) => admin.query(
    'INSERT INTO public.rental_inventory_assignments (rental_id, inventory_product_id) VALUES ($1,$2)', [rentalId, productId]);
  const active = id => one('SELECT count(*)::int AS n FROM public.rental_inventory_assignments WHERE inventory_product_id=$1 AND released_at IS NULL', [id]).then(r => r.n);
  const status = id => one('SELECT operational_status::text AS s FROM public.inventory_products WHERE id=$1', [id]).then(r => r.s);
  const end = (rentalId, to, c = user) => c.query(`UPDATE public.rentals SET status=$2, effective_end_date=CURRENT_DATE WHERE id=$1`, [rentalId, to]);

  // Estado heredado: renta finalizada con asignación vigente (como dejaba el flujo anterior) y contenedor ya Disponible.
  const staleRental = await rental('completed');
  const staleProduct = await product('STALE-1', 'Disponible');
  await assign(staleRental, staleProduct);
  const withActiveRental = await rental('active');
  const busyProduct = await product('BUSY-1', 'Rentada');
  await assign(withActiveRental, busyProduct);

  await test('antes de la corrección: el contenedor Disponible sigue ocupado y el servidor lo rechaza', async () => {
    assert.equal(await active(staleProduct), 1);
    const target = await rental('active');
    const { updated_at } = await one('SELECT updated_at::text AS updated_at FROM public.rentals WHERE id=$1', [target]);
    await assert.rejects(user.query('SELECT public.add_inventory_container_to_active_rental($1,$2,$3::timestamptz,$4)', [target, staleProduct, updated_at, 1000]), /asignación de renta activa/);
  });

  await admin.query(MIGRATION);
  await admin.query(MIGRATION);

  await test('regularización: libera lo de rentas finalizadas y deja intacta la renta activa', async () => {
    assert.equal(await active(staleProduct), 0);
    assert.equal(await active(busyProduct), 1);
    assert.equal(await status(busyProduct), 'Rentada');
  });

  await test('el contenedor liberado se puede agregar a una renta activa', async () => {
    const target = await rental('active');
    const { updated_at } = await one('SELECT updated_at::text AS updated_at FROM public.rentals WHERE id=$1', [target]);
    await user.query('SELECT public.add_inventory_container_to_active_rental($1,$2,$3::timestamptz,$4)', [target, staleProduct, updated_at, 1000]);
    assert.equal(await status(staleProduct), 'Rentada');
    assert.equal(await active(staleProduct), 1);
  });

  for (const to of ['completed', 'cancelled']) {
    await test(`flujo completo (${to}): Rentada → En retorno → Disponible y vuelve a poder asignarse`, async () => {
      const r = await rental('active'), p = await product(`FLOW-${to}`, 'Rentada');
      await assign(r, p);
      await end(r, to);
      assert.equal(await status(p), 'En retorno');
      assert.equal(await active(p), 0, 'la asignación se libera al terminar la renta');
      const acts = await all(`SELECT description FROM public.inventory_activities WHERE product_id=$1`, [p]);
      assert.equal(acts.length, 1);
      await user.query(`UPDATE public.inventory_products SET operational_status='Inspección' WHERE id=$1`, [p]);
      await user.query(`UPDATE public.inventory_products SET operational_status='Disponible' WHERE id=$1`, [p]);
      const next = await rental('active');
      const { updated_at } = await one('SELECT updated_at::text AS updated_at FROM public.rentals WHERE id=$1', [next]);
      await user.query('SELECT public.add_inventory_container_to_active_rental($1,$2,$3::timestamptz,$4)', [next, p, updated_at, 1000]);
      assert.equal(await status(p), 'Rentada');
      assert.equal(await active(p), 1);
    });
  }

  await test('un contenedor ya movido a otro estado no se cambia a En retorno', async () => {
    const r = await rental('active'), p = await product('MOVED-1', 'Mantenimiento');
    await assign(r, p);
    await end(r, 'completed');
    assert.equal(await status(p), 'Mantenimiento');
    assert.equal(await active(p), 0);
  });

  await test('pasar a Disponible desde el formulario libera una asignación vieja, pero no la de una renta activa', async () => {
    const done = await rental('completed'), p = await product('FORM-1', 'En retorno');
    await assign(done, p);
    await user.query(`UPDATE public.inventory_products SET operational_status='Disponible' WHERE id=$1`, [p]);
    assert.equal(await active(p), 0);
    const live = await rental('active'), q = await product('FORM-2', 'En retorno');
    await assign(live, q);
    await user.query(`UPDATE public.inventory_products SET operational_status='Disponible' WHERE id=$1`, [q]);
    assert.equal(await active(q), 1, 'una renta activa conserva su asignación');
  });

  await test('reversión: quita los triggers y las funciones, y permite reaplicar', async () => {
    await admin.query(ROLLBACK);
    assert.equal((await one(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname IN ('rentals_release_assignments_on_end','inventory_release_ended_assignments')`)).n, 0);
    await admin.query(MIGRATION);
    assert.equal((await one(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname IN ('rentals_release_assignments_on_end','inventory_release_ended_assignments')`)).n, 2);
  });
} finally {
  for (const c of clients) await c.end().catch(() => {});
  await server.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n${passed} ok, ${failed} fallas`);
process.exit(failed ? 1 : 0);
