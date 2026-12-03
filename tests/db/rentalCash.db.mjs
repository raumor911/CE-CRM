// Pruebas SQL de la Fase 1 de Rentas y Finanzas en un PostgreSQL DESECHABLE con datos sintéticos.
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

const PORT = Number(process.env.PG_TEST_PORT ?? 54344);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rental-cash-'));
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
  budget numeric DEFAULT 0, last_activity timestamptz DEFAULT now(), lead_name text NOT NULL, phone text NOT NULL,
  category text NOT NULL, monto_anticipo_real numeric DEFAULT 0, payment_confirmed boolean DEFAULT false,
  contract_signed_at timestamptz);
ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Public Access" ON public.leads FOR ALL USING (true) WITH CHECK (true);
`);
  for (const f of ['20260811000000_create_rentals_module.sql', '20260814112050_create_rental_payments.sql',
    '20260814120000_add_payment_due_date.sql', '20260814130000_confirm_rental_payment_rpc.sql',
    '20261015000000_update_rental_contract_with_items.sql']) await admin.query(read('migrations/' + f));
  await admin.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated');

  const MIGRATION = read('migrations/20261203000000_homologate_rental_payments.sql');
  const ROLLBACK = read('rollbacks/20261203000000_revert_homologate_rental_payments.sql');
  const one = async (sql, args = [], c = admin) => (await c.query(sql, args)).rows[0];
  const SIGNATURE = 'public.confirm_rental_payment(uuid,uuid,numeric,text,text,uuid,text,text)';
  const privileges = () => one(`SELECT prosecdef, has_function_privilege('anon', oid, 'EXECUTE') AS anon FROM pg_proc WHERE oid = '${SIGNATURE}'::regprocedure`);
  const policies = async () => (await admin.query(
    `SELECT tablename, policyname, cmd, roles::text FROM pg_policies WHERE schemaname='public' ORDER BY 1,2`)).rows;

  const beforePrivileges = await privileges();
  const beforePolicies = await policies();

  // Dato heredado: confirmado sin fecha. La migración no debe rellenarlo.
  const legacy = (await one(`INSERT INTO public.rentals (customer_name, start_date, status, payment_status, monthly_amount_total)
    VALUES ('Heredada', '2025-01-10', 'completed', 'current', 10) RETURNING id`)).id;
  await admin.query(`INSERT INTO public.rental_payments (rental_id, payment_period, payment_due_date, expected_amount, status)
    VALUES ($1, '2025-02-01', '2025-02-10', 10, 'confirmed')`, [legacy]);

  await admin.query(MIGRATION);
  user = await connect(); await asUser(user);
  other = await connect(); await asUser(other);

  const period = (await one('SELECT public.rental_current_period()::text AS p')).p;
  const day = async (offset, from = period) => (await one('SELECT ($1::date + $2::int)::text AS d', [from, offset])).d;
  const previousStart = (await one(`SELECT ($1::date - interval '1 month' + interval '14 days')::date::text AS d`, [period])).d;
  const due = await day(14);

  const mkRental = async (extra = {}) => {
    const r = { start_date: previousStart, contractual_end_date: null, status: 'active', monthly_amount_total: 1000, ...extra };
    return (await one(`INSERT INTO public.rentals (customer_name, start_date, contractual_end_date, status, payment_status, monthly_amount_total)
      VALUES ('Prueba', $1, $2, $3, 'current', $4) RETURNING id`, [r.start_date, r.contractual_end_date, r.status, r.monthly_amount_total])).id;
  };
  const payments = async rentalId => (await admin.query(
    `SELECT id, status, expected_amount::float8 AS amount, payment_period::text AS period, payment_due_date::text AS due, confirmed_at
     FROM public.rental_payments WHERE rental_id=$1 ORDER BY payment_period`, [rentalId])).rows;
  const sync = async (c = user, rentalId = null) => (await one('SELECT public.sync_current_rental_payments($1) AS r', [rentalId], c)).r;
  const confirm = (paymentId, rentalId, amount, c = user) => c.query(
    'SELECT public.confirm_rental_payment($1,$2,$3,NULL,NULL,$4,NULL,NULL)', [paymentId, rentalId, amount, USER]);
  const pending = async (extra = {}) => {
    const rentalId = await mkRental(extra);
    await sync(user, rentalId);
    const [row] = await payments(rentalId);
    return { rentalId, paymentId: row.id, row };
  };

  await test('migración repetible, sin backfill y sin políticas nuevas', async () => {
    await admin.query(MIGRATION);
    assert.equal((await payments(legacy))[0].confirmed_at, null);
    assert.deepEqual(await policies(), beforePolicies);
    console.log('      políticas de rental_payments:', beforePolicies.filter(p => p.tablename === 'rental_payments').map(p => `${p.cmd} ${p.roles}`).join(', '));
  });

  await test('permisos: antes confirmar era SECURITY DEFINER y ejecutable por anon; después no', async () => {
    assert.deepEqual(beforePrivileges, { prosecdef: true, anon: true });
    assert.deepEqual(await privileges(), { prosecdef: false, anon: false });
    const anon = await connect(); await anon.query('SET ROLE anon');
    await assert.rejects(anon.query('SELECT public.sync_current_rental_payments(NULL)'), /permission denied/);
    await assert.rejects(confirm(USER, USER, 1, anon), /permission denied/);
    const noSession = await connect(); await noSession.query('SET ROLE authenticated');
    await assert.rejects(sync(noSession), /sesión autenticada/);
    await assert.rejects(confirm(USER, USER, 1, noSession), /sesión autenticada/);
  });

  await test('sincronización: solo elegibles, idempotente, sin primer mes ni prorrateo', async () => {
    const eligible = await mkRental();
    const startsNow = await mkRental({ start_date: await day(1) });
    const endsBeforeDue = await mkRental({ contractual_end_date: await day(13) });
    const endsOnDue = await mkRental({ contractual_end_date: due });
    const closed = await mkRental({ status: 'completed' });
    const noAmount = await mkRental({ monthly_amount_total: null });
    const first = await sync();
    assert.equal(first.period, period);
    assert.ok(first.skipped_without_amount >= 1);
    assert.deepEqual((await payments(eligible)).map(p => [p.status, p.amount, p.period, p.due]), [['pending_confirmation', 1000, period, due]]);
    assert.equal((await payments(endsOnDue)).length, 1);
    for (const id of [startsNow, endsBeforeDue, closed, noAmount]) assert.equal((await payments(id)).length, 0);
    const second = await sync();
    assert.deepEqual([second.inserted, second.updated], [0, 0]);
  });

  await test('cambio de contrato actualiza el pendiente; confirmado y cancelado quedan intactos', async () => {
    const a = await pending();
    await user.query('UPDATE public.rentals SET monthly_amount_total=1500 WHERE id=$1', [a.rentalId]);
    assert.equal((await payments(a.rentalId))[0].amount, 1500);
    await confirm(a.paymentId, a.rentalId, 1500);
    await user.query('UPDATE public.rentals SET monthly_amount_total=2000 WHERE id=$1', [a.rentalId]);
    await sync();
    assert.deepEqual((await payments(a.rentalId)).map(p => [p.status, p.amount]), [['confirmed', 1500]]);
    const b = await pending();
    await admin.query(`UPDATE public.rental_payments SET status='cancelled' WHERE id=$1`, [b.paymentId]);
    await user.query('UPDATE public.rentals SET monthly_amount_total=2000 WHERE id=$1', [b.rentalId]);
    await sync();
    assert.deepEqual((await payments(b.rentalId)).map(p => [p.status, p.amount]), [['cancelled', 1000]]);
  });

  await test('el editor de contrato existente sincroniza en la misma transacción', async () => {
    const a = await pending({ contractual_end_date: await day(300) });
    const version = (await one('SELECT updated_at::text AS v FROM public.rentals WHERE id=$1', [a.rentalId])).v;
    await user.query('SELECT public.update_rental_contract_with_items($1,$2,$3,$4)', [a.rentalId, version,
      JSON.stringify({ customer_name: 'Prueba', start_date: previousStart, contractual_end_date: await day(300) }),
      JSON.stringify([{ equipment_description: '20 DC', quantity: 1, subtotal_monthly: 2000, tax_monthly: 320, monthly_total: 2320 }])]);
    assert.equal((await payments(a.rentalId))[0].amount, 2320);
  });

  await test('candado: la app no toca confirmados ni inserta confirmados; la fecha la pone el servidor', async () => {
    const a = await pending();
    await user.query(`UPDATE public.rental_payments SET status='confirmed', confirmed_at='2001-01-01' WHERE id=$1`, [a.paymentId]);
    assert.ok((await payments(a.rentalId))[0].confirmed_at.getUTCFullYear() > 2020);
    for (const change of ['expected_amount=1', "status='cancelled'", "status='pending_confirmation'", "confirmed_at='2001-01-01'"]) {
      await assert.rejects(user.query(`UPDATE public.rental_payments SET ${change} WHERE id=$1`, [a.paymentId]), /confirmado no se puede modificar/);
    }
    await assert.rejects(user.query(`INSERT INTO public.rental_payments (rental_id, payment_period, payment_due_date, expected_amount, status, confirmed_at)
      VALUES ($1, '2020-01-01', '2020-01-10', 1, 'confirmed', now())`, [a.rentalId]), /solo puede registrarse como pendiente/);
    const deleted = await user.query('DELETE FROM public.rental_payments WHERE id=$1', [a.paymentId]);
    assert.equal(deleted.rowCount, 0); // Sin política DELETE.
  });

  await test('confirmación: manda la fila bloqueada', async () => {
    const a = await pending(); const b = await pending();
    await assert.rejects(confirm(a.paymentId, b.rentalId, 1000), /no corresponde/);
    await assert.rejects(confirm(a.paymentId, a.rentalId, 999), /importe del pago cambió/);
    await admin.query('UPDATE public.rentals SET monthly_amount_total=1200 WHERE id=$1', [a.rentalId]); // sin sesión: no sincroniza
    await assert.rejects(confirm(a.paymentId, a.rentalId, 1000), /desactualizado/);
    await sync(user, a.rentalId);
    await confirm(a.paymentId, a.rentalId, 1200);
    const [row] = await payments(a.rentalId);
    assert.equal(row.status, 'confirmed'); assert.ok(row.confirmed_at);
    await assert.rejects(confirm(a.paymentId, a.rentalId, 1200), /ya fue confirmado/);
    const activity = await one(`SELECT previous_data->>'expected_amount' AS amount FROM public.rental_activities WHERE rental_id=$1`, [a.rentalId]);
    assert.equal(Number(activity.amount), 1200);
  });

  await test('cierre y cancelación: solo cancelan pendientes del periodo con pago posterior a la fecha efectiva', async () => {
    for (const status of ['completed', 'cancelled']) {
      const a = await pending();
      await admin.query(`INSERT INTO public.rental_payments (rental_id, payment_period, payment_due_date, expected_amount)
        VALUES ($1, '2020-01-01', '2020-01-10', 5)`, [a.rentalId]);
      await user.query('UPDATE public.rentals SET status=$2, effective_end_date=$3 WHERE id=$1', [a.rentalId, status, await day(13)]);
      assert.deepEqual((await payments(a.rentalId)).map(p => p.status), ['pending_confirmation', 'cancelled']);
      await assert.rejects(confirm(a.paymentId, a.rentalId, 1000), /cancelado/);
    }
    const onDue = await pending();
    await user.query(`UPDATE public.rentals SET status='completed', effective_end_date=$2 WHERE id=$1`, [onDue.rentalId, due]);
    assert.equal((await payments(onDue.rentalId))[0].status, 'pending_confirmation');
    const paid = await pending();
    await confirm(paid.paymentId, paid.rentalId, 1000);
    await user.query(`UPDATE public.rentals SET status='completed', effective_end_date=$2 WHERE id=$1`, [paid.rentalId, await day(0)]);
    assert.equal((await payments(paid.rentalId))[0].status, 'confirmed');
  });

  await test('cierre sin fecha efectiva se revierte completo; el vencimiento contractual no cierra nada', async () => {
    const a = await pending();
    await assert.rejects(user.query(`UPDATE public.rentals SET status='completed' WHERE id=$1`, [a.rentalId]), /fecha efectiva/);
    assert.equal((await one('SELECT status FROM public.rentals WHERE id=$1', [a.rentalId])).status, 'active');
    const expired = await mkRental({ contractual_end_date: '2020-01-01' });
    await sync();
    assert.equal((await one('SELECT status FROM public.rentals WHERE id=$1', [expired])).status, 'active');
    assert.equal((await payments(expired)).length, 0);
  });

  const waitsForLock = async () => {
    for (let i = 0; i < 200; i++) {
      if (Number((await one("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock'")).count) > 0) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('La segunda transacción no quedó esperando');
  };

  await test('concurrencia: confirmar y cambiar precio a la vez nunca reescribe el confirmado ni se bloquea mutuamente', async () => {
    const a = await pending();
    await user.query('BEGIN');
    await confirm(a.paymentId, a.rentalId, 1000);
    const edit = other.query('UPDATE public.rentals SET monthly_amount_total=3000 WHERE id=$1', [a.rentalId]);
    await waitsForLock();
    await user.query('COMMIT');
    await edit;
    assert.deepEqual((await payments(a.rentalId)).map(p => [p.status, p.amount]), [['confirmed', 1000]]);

    const b = await pending();
    await other.query('BEGIN');
    await other.query('UPDATE public.rentals SET monthly_amount_total=3000 WHERE id=$1', [b.rentalId]);
    const late = assert.rejects(confirm(b.paymentId, b.rentalId, 1000), /importe del pago cambió/);
    await waitsForLock();
    await other.query('COMMIT');
    await late;
    assert.deepEqual((await payments(b.rentalId)).map(p => [p.status, p.amount]), [['pending_confirmation', 3000]]);
  });

  await test('la auditoría corre completa en modo de solo lectura', async () => {
    const count = async () => (await one('SELECT count(*), max(updated_at)::text AS u FROM public.rental_payments'));
    const before = await count();
    await admin.query(read('audits/20261203_rental_cash_audit.sql'));
    assert.deepEqual(await count(), before);
  });

  await test('reversión: se detiene con cancelados y no borra filas', async () => {
    await assert.rejects(admin.query(ROLLBACK), /pagos cancelados/);
    await admin.query('ROLLBACK');
    await admin.query(`UPDATE public.rental_payments SET status='pending_confirmation' WHERE status='cancelled'`);
    const before = (await one('SELECT count(*) FROM public.rental_payments')).count;
    await admin.query(ROLLBACK);
    assert.equal((await one('SELECT count(*) FROM public.rental_payments')).count, before);
    await admin.query(MIGRATION);
  });
} finally {
  for (const c of clients) await c.end().catch(() => {});
  await server.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n${passed} ok, ${failed} fallas`);
process.exit(failed ? 1 : 0);
