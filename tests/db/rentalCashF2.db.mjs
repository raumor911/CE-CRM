// Pruebas SQL de la Fase 2 de Rentas y Finanzas en un PostgreSQL DESECHABLE con datos sintéticos.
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

const PORT = Number(process.env.PG_TEST_PORT ?? 54345);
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
    '20261203000000_homologate_rental_payments.sql']) await admin.query(read('migrations/' + f));
  await admin.query('GRANT ALL ON public.rentals, public.rental_items, public.rental_payments, public.rental_activities TO authenticated');

  const MIGRATION = read('migrations/20261204000000_rental_cash_date_and_backfill.sql');
  const ROLLBACK = read('rollbacks/20261204000000_revert_rental_cash_date_and_backfill.sql');
  const AUDIT = read('audits/20261204_rental_cash_audit_f2.sql');
  const OLD = 'public.confirm_rental_payment(uuid,uuid,numeric,text,text,uuid,text,text)';
  const NEW = 'public.confirm_rental_payment(uuid,uuid,numeric,date,numeric,text,numeric,numeric,text,text,text)';
  const one = async (sql, args = [], c = admin) => (await c.query(sql, args)).rows[0];
  const all = async (sql, args = [], c = admin) => (await c.query(sql, args)).rows;
  const exists = async signature => (await one('SELECT to_regprocedure($1) IS NOT NULL AS x', [signature])).x;
  const policies = () => all(`SELECT tablename, policyname, cmd, roles::text FROM pg_policies WHERE schemaname='public' ORDER BY 1,2`);

  const today = (await one(`SELECT (now() AT TIME ZONE 'America/Mexico_City')::date::text AS d`)).d;
  const period = (await one('SELECT public.rental_current_period()::text AS p')).p;
  const month = async offset => (await one(`SELECT ($1::date + make_interval(months => $2))::date::text AS d`, [period, offset])).d;
  const day = async (offset, from = today) => (await one('SELECT ($1::date + $2::int)::text AS d', [from, offset])).d;

  const legacy = (await one(`INSERT INTO public.rentals (customer_name, start_date, status, payment_status, monthly_amount_total)
    VALUES ('Heredada', '2025-01-10', 'completed', 'current', 10) RETURNING id`)).id;
  await admin.query(`INSERT INTO public.rental_payments (rental_id, payment_period, payment_due_date, expected_amount, status, confirmed_at)
    VALUES ($1, '2025-02-01', '2025-02-10', 10, 'confirmed', '2025-02-11T18:00:00Z')`, [legacy]);

  await test('la auditoría corre en solo lectura antes de migrar', async () => { await admin.query(AUDIT); });
  const beforePolicies = await policies();
  await admin.query(MIGRATION);
  user = await connect(); await asUser(user);
  other = await connect(); await asUser(other);

  const mkRental = async (extra = {}) => {
    const r = { start_date: await month(-6), contractual_end_date: await month(6), status: 'active', monthly_amount_total: 1160, payment_status: 'current', ...extra };
    return (await one(`INSERT INTO public.rentals (customer_name, start_date, contractual_end_date, status, payment_status, monthly_amount_total)
      VALUES ('Prueba', $1, $2, $3, $4, $5) RETURNING id`, [r.start_date, r.contractual_end_date, r.status, r.payment_status, r.monthly_amount_total])).id;
  };
  const mkPayment = async (rentalId, offset = -2, amount = 1160) => (await one(
    `INSERT INTO public.rental_payments (rental_id, payment_period, payment_due_date, expected_amount) VALUES ($1, $2, $2, $3) RETURNING id`,
    [rentalId, await month(offset), amount])).id;
  const pending = async (offset = -2, extra = {}, amount = 1160) => {
    const rentalId = await mkRental(extra);
    return { rentalId, paymentId: await mkPayment(rentalId, offset, amount) };
  };
  const row = id => one(`SELECT *, paid_at::text AS paid_day, payment_period::text AS period FROM public.rental_payments WHERE id=$1`, [id]);
  const rentalRow = id => one('SELECT * FROM public.rentals WHERE id=$1', [id]);
  const confirm = (p, args = {}, c = user) => {
    const a = { expected: 1160, paidAt: today, paid: 1160, basis: 'ESTIMATED_GROSS_16', subtotal: null, tax: null, reason: null, receipt: null, ...args };
    return c.query('SELECT public.confirm_rental_payment($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL)',
      [p.paymentId, p.rentalId, a.expected, a.paidAt, a.paid, a.basis, a.subtotal, a.tax, a.reason, a.receipt]);
  };

  await test('migración repetible, sin backfill y sin políticas nuevas', async () => {
    await admin.query(MIGRATION);
    const [old] = await all('SELECT paid_at, paid_amount, tax_basis, confirmed_at FROM public.rental_payments WHERE rental_id=$1', [legacy]);
    assert.deepEqual([old.paid_at, old.paid_amount, old.tax_basis], [null, null, null]);
    assert.ok(old.confirmed_at);
    assert.deepEqual(await policies(), beforePolicies);
    console.log('      políticas de rental_payments:', beforePolicies.filter(p => p.tablename === 'rental_payments').map(p => `${p.cmd} ${p.roles}`).join(', '));
  });

  await test('permisos: sin firma anterior, SECURITY INVOKER, sin anon y con sesión obligatoria', async () => {
    assert.equal(await exists(OLD), false);
    const functions = await all(`SELECT proname, prosecdef, has_function_privilege('anon', oid, 'EXECUTE') AS anon FROM pg_proc
      WHERE pronamespace='public'::regnamespace AND proname IN ('confirm_rental_payment','preview_rental_backfill','create_rental_backfill','close_lead_with_inventory','move_lead_with_timeline') ORDER BY 1`);
    assert.equal(functions.length, 5);
    for (const f of functions) assert.deepEqual([f.proname, f.prosecdef, f.anon], [f.proname, false, false]);
    const p = await pending();
    const anon = await connect(); await anon.query('SET ROLE anon');
    await assert.rejects(confirm(p, {}, anon), /permission denied/);
    await assert.rejects(anon.query('SELECT public.preview_rental_backfill($1, $2, $2)', [p.rentalId, await month(-1)]), /permission denied/);
    const noSession = await connect(); await noSession.query('SET ROLE authenticated');
    await assert.rejects(confirm(p, {}, noSession), /sesión autenticada/);
    await assert.rejects(noSession.query('SELECT public.preview_rental_backfill($1, $2, $2)', [p.rentalId, await month(-1)]), /sesión autenticada/);
  });

  await test('confirmación: congela fecha, importe y desglose; el actor y la conciliación los pone el servidor', async () => {
    const p = await pending();
    const paidAt = await day(-40);
    await confirm(p, { paidAt });
    const r = await row(p.paymentId);
    assert.deepEqual([r.status, r.paid_day, Number(r.paid_amount), Number(r.subtotal_amount), Number(r.tax_amount), r.tax_basis, r.confirmed_by],
      ['confirmed', paidAt, 1160, 1000, 160, 'ESTIMATED_GROSS_16', USER]);
    assert.equal(Number(r.expected_amount), 1160);
    assert.ok(r.confirmed_at.toISOString().slice(0, 10) > paidAt);
    await user.query('UPDATE public.rentals SET monthly_amount_total=5000 WHERE id=$1', [p.rentalId]);
    assert.deepEqual([Number((await row(p.paymentId)).paid_amount), (await row(p.paymentId)).paid_day], [1160, paidAt]);
    const activities = await all(`SELECT previous_data AS d, created_by FROM public.rental_activities WHERE rental_id=$1 AND activity_type='monthly_payment_confirmed'`, [p.rentalId]);
    assert.equal(activities.length, 1);
    assert.deepEqual([activities[0].d.payment_period, activities[0].d.paid_at, Number(activities[0].d.paid_amount), activities[0].created_by], [r.period, paidAt, 1160, USER]);
  });

  await test('rechazos del servidor: montos, fechas, desglose, pertenencia, versión y estado', async () => {
    const p = await pending(); const foreign = await pending();
    const cases = [
      [{ paid: 0 }, /mayor a \$0/], [{ paid: -1 }, /mayor a \$0/], [{ paid: 'NaN' }, /mayor a \$0/], [{ paid: 'Infinity' }, /mayor a \$0/],
      [{ paid: null }, /mayor a \$0/], [{ paid: 10.001, reason: 'x' }, /dos decimales/], [{ paid: 1160.01 }, /Sobrepagos|sobrepagos/],
      [{ paidAt: null }, /fecha real/], [{ paidAt: await day(1) }, /futura/],
      [{ paid: 1000 }, /liquidación final/], [{ paid: 1000, reason: '   ' }, /liquidación final/],
      [{ basis: null }, /procedencia/], [{ basis: 'OTRA' }, /procedencia/],
      [{ subtotal: 1, tax: 1159 }, /16%/], [{ basis: 'UNCLASSIFIED', subtotal: 1000, tax: 160 }, /no clasificado/],
      [{ basis: 'EXACT_FROM_SOURCE', subtotal: 1000, tax: 160 }, /comprobante/],
      [{ basis: 'EXACT_FROM_SOURCE', subtotal: 1000, tax: 159, receipt: 'https://x.test' }, /sumar/],
      [{ basis: 'EXACT_FROM_SOURCE', subtotal: -1, tax: 1161, receipt: 'https://x.test' }, /tax_snapshot_check/],
      [{ expected: 1 }, /importe del pago cambió/],
    ];
    for (const [args, message] of cases) await assert.rejects(confirm(p, args), message, JSON.stringify(args));
    await assert.rejects(confirm({ paymentId: p.paymentId, rentalId: foreign.rentalId }), /no corresponde/);
    assert.equal((await row(p.paymentId)).status, 'pending_confirmation');
    await assert.rejects(user.query(`UPDATE public.rental_payments SET status='confirmed' WHERE id=$1`, [p.paymentId]), /fecha real/);
    await assert.rejects(user.query(`UPDATE public.rental_payments SET paid_amount=1160, paid_at=$2, tax_basis='UNCLASSIFIED' WHERE id=$1`, [p.paymentId, today]), /cash_only_confirmed/);
    await admin.query(`UPDATE public.rental_payments SET status='cancelled' WHERE id=$1`, [p.paymentId]);
    await assert.rejects(confirm(p), /cancelado/);
  });

  await test('liquidación final y desgloses exacto y no clasificado', async () => {
    const a = await pending();
    await confirm(a, { paid: 1000, reason: ' Condonación acordada ', basis: 'UNCLASSIFIED' });
    const r = await row(a.paymentId);
    assert.deepEqual([Number(r.expected_amount), Number(r.paid_amount), r.subtotal_amount, r.tax_basis, r.settlement_adjustment_reason], [1160, 1000, null, 'UNCLASSIFIED', 'Condonación acordada']);
    const b = await pending();
    await confirm(b, { basis: 'EXACT_FROM_SOURCE', subtotal: 1100, tax: 60, receipt: 'https://x.test/r', reason: 'sobra' });
    const s = await row(b.paymentId);
    assert.deepEqual([Number(s.subtotal_amount), Number(s.tax_amount), s.settlement_adjustment_reason], [1100, 60, null]);
  });

  await test('inmutabilidad: sin segunda confirmación ni cambios posteriores, ni borrado', async () => {
    const p = await pending(); await confirm(p);
    await assert.rejects(confirm(p), /ya fue confirmado/);
    for (const change of ['paid_amount=1', "paid_at='2020-01-01'", 'subtotal_amount=0', "status='pending_confirmation'", 'expected_amount=1']) {
      await assert.rejects(user.query(`UPDATE public.rental_payments SET ${change} WHERE id=$1`, [p.paymentId]), /confirmado no se puede modificar/);
    }
    assert.equal((await user.query('DELETE FROM public.rental_payments WHERE id=$1', [p.paymentId])).rowCount, 0);
  });

  await test('estado de la renta: un cobro anterior no pone al corriente el mes actual', async () => {
    const withCurrent = await pending(-2, { payment_status: 'pending_confirmation' });
    const current = { rentalId: withCurrent.rentalId, paymentId: await mkPayment(withCurrent.rentalId, 0) };
    await confirm(withCurrent);
    assert.equal((await rentalRow(withCurrent.rentalId)).payment_status, 'pending_confirmation');
    await confirm(current);
    assert.equal((await rentalRow(withCurrent.rentalId)).payment_status, 'current');
    const alone = await pending(-2, { payment_status: 'pending_confirmation' }, 900); // Obligación distinta de la mensualidad de hoy.
    await confirm(alone, { expected: 900, paid: 900 });
    assert.equal((await rentalRow(alone.rentalId)).payment_status, 'pending_confirmation');
    const stale = await pending(0, {}, 900);
    await assert.rejects(confirm(stale, { expected: 900, paid: 900 }), /desactualizado/);
  });

  await test('transacción: si falla la actividad, no queda pago ni cambio de renta', async () => {
    const p = await pending(0, { payment_status: 'pending_confirmation' });
    await admin.query(`CREATE FUNCTION public.test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falla simulada'; END $$;
      CREATE TRIGGER test_fail BEFORE INSERT ON public.rental_activities FOR EACH ROW EXECUTE FUNCTION public.test_fail()`);
    try { await assert.rejects(confirm(p), /falla simulada/); }
    finally { await admin.query('DROP TRIGGER test_fail ON public.rental_activities; DROP FUNCTION public.test_fail()'); }
    assert.equal((await row(p.paymentId)).status, 'pending_confirmation');
    assert.equal((await rentalRow(p.rentalId)).payment_status, 'pending_confirmation');
  });

  const waitsForLock = async () => {
    for (let i = 0; i < 200; i++) {
      if (Number((await one("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock'")).count) > 0) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('La segunda transacción no quedó esperando');
  };

  await test('concurrencia: dos confirmaciones producen un solo cobro y una sola actividad', async () => {
    const p = await pending();
    await user.query('BEGIN'); await confirm(p);
    const late = assert.rejects(confirm(p, {}, other), /ya fue confirmado/);
    await waitsForLock(); await user.query('COMMIT'); await late;
    assert.equal(Number((await one(`SELECT count(*) FROM public.rental_activities WHERE rental_id=$1`, [p.rentalId])).count), 1);
  });

  const preview = async (rentalId, from, to, c = user) => (await one('SELECT public.preview_rental_backfill($1,$2,$3) AS r', [rentalId, from, to], c)).r;
  const create = async (v, periods, reason = 'Renovación tardía', c = user) => (await one(
    'SELECT public.create_rental_backfill($1,$2,$3,$4,$5,$6) AS r', [v.rental_id, v.from, v.to, v.version, JSON.stringify(periods), reason], c)).r;
  const choice = (p, amount = p.suggested_amount) => ({ payment_period: p.payment_period, amount, coverage_confirmed: true });
  const count = async rentalId => Number((await one('SELECT count(*) FROM public.rental_payments WHERE rental_id=$1', [rentalId])).count);

  await test('vista previa: explica cada mes, respeta primer mes y fin contractual, y no escribe', async () => {
    const start = await day(14, await month(-6));
    const end = await day(13, await month(-1)); // La fecha límite del mes -1 (día 15) queda después.
    const id = await mkRental({ start_date: start, contractual_end_date: end });
    await mkPayment(id, -4);
    const cancelled = await mkPayment(id, -3);
    await admin.query(`UPDATE public.rental_payments SET status='cancelled' WHERE id=$1`, [cancelled]);
    const v = await preview(id, await month(-7), await month(-1));
    assert.deepEqual(v.periods.map(p => [p.state, p.excluded_reason]), [
      ['missing', 'before_start'], ['missing', 'first_month'], ['missing', null], ['pending_confirmation', 'existing'],
      ['cancelled', 'existing'], ['missing', null], ['missing', 'after_contract_end']]);
    assert.equal(v.periods[2].payment_due_date, await day(14, v.periods[2].payment_period));
    assert.equal(v.periods[2].amount_source, 'current_price');
    assert.ok(v.periods[2].warnings.length > 0);
    assert.equal(await count(id), 2);
    await assert.rejects(preview(id, period, period), /anteriores al mes actual/);
    const closed = await mkRental({ status: 'completed' });
    await assert.rejects(preview(closed, await month(-2), await month(-1)), /renta activa/);
  });

  await test('vista previa: propone el precio probado por el historial y avisa de la ampliación tardía', async () => {
    const id = await mkRental({ contractual_end_date: await month(6) });
    await admin.query(`INSERT INTO public.rental_activities (rental_id, activity_type, description, previous_data)
      VALUES ($1, 'contract_updated', 'x', $2)`, [id, JSON.stringify({
        before: { rental: { monthly_amount_total: 800, contractual_end_date: await month(-4) } },
        after: { rental: { monthly_amount_total: 1160, contractual_end_date: await month(6) } } })]);
    const v = await preview(id, await month(-2), await month(-2));
    assert.deepEqual([v.periods[0].suggested_amount, v.periods[0].amount_source], [800, 'rental_activities']);
    assert.match(v.periods[0].warnings.join(' '), /ampliación capturada/);
  });

  await test('alta retroactiva: aceptación por periodo, atómica y solo pendientes', async () => {
    const id = await mkRental({ payment_status: 'current' });
    const v = await preview(id, await month(-3), await month(-1));
    const [a, b] = v.periods;
    await assert.rejects(create(v, [choice(a)], '  '), /motivo/);
    await assert.rejects(create(v, []), /al menos un periodo/);
    await assert.rejects(create(v, [choice(a), choice(b, 0)]), /Confirma el importe del periodo/);
    await assert.rejects(create(v, [choice(a), { payment_period: b.payment_period }]), /Confirma el importe/);
    await assert.rejects(create(v, [choice(a), { ...choice(b), coverage_confirmed: false }]), /cubría el periodo/);
    await assert.rejects(create(v, [choice(a), choice(a)]), /ya existe o está repetido/);
    await assert.rejects(create(v, [choice(a), { payment_period: period, amount: 1, coverage_confirmed: true }]), /fuera del rango/);
    assert.equal(await count(id), 0);
    assert.equal((await create(v, [choice(a, 950.5), choice(b)])).created, 2);
    const rows = await all('SELECT status, expected_amount::float8 AS amount, confirmed_at, paid_at, created_by FROM public.rental_payments WHERE rental_id=$1 ORDER BY payment_period', [id]);
    assert.deepEqual(rows.map(r => [r.status, r.amount, r.confirmed_at, r.paid_at, r.created_by]), [
      ['pending_confirmation', 950.5, null, null, USER], ['pending_confirmation', 1160, null, null, USER]]);
    const activity = await one(`SELECT previous_data AS d, created_by FROM public.rental_activities WHERE rental_id=$1 AND activity_type='retroactive_payments_created'`, [id]);
    assert.deepEqual([activity.d.periods.length, activity.d.reason, activity.created_by], [2, 'Renovación tardía', USER]);
    await assert.rejects(create(v, [choice(v.periods[2])]), /desactualizada/);
    const again = await preview(id, await month(-3), await month(-1));
    assert.deepEqual(again.periods.map(p => p.eligible), [false, false, true]);
    await assert.rejects(create(again, [choice(a)]), /no es elegible/);
  });

  await test('alta retroactiva: una vista previa obsoleta y dos operadores a la vez no duplican', async () => {
    const id = await mkRental();
    const v = await preview(id, await month(-2), await month(-1));
    await user.query('UPDATE public.rentals SET monthly_amount_total=2000 WHERE id=$1', [id]);
    await assert.rejects(create(v, [choice(v.periods[0])]), /desactualizada/);
    const fresh = await preview(id, await month(-2), await month(-1));
    const before = await count(id);
    await user.query('BEGIN'); await create(fresh, [choice(fresh.periods[0])]);
    const late = assert.rejects(create(fresh, [choice(fresh.periods[0])], 'otro', other), /desactualizada/);
    await waitsForLock(); await user.query('COMMIT'); await late;
    assert.equal(await count(id), before + 1);
  });

  const mkLead = async (extra = {}) => {
    const l = { category: 'Proyecto', stage: 'Propuesta', budget: 1000, ...extra };
    return (await one(`INSERT INTO public.leads (project_name, lead_name, phone, budget, category, stage) VALUES ('P','L','5500000000',$1,$2,$3) RETURNING id`,
      [l.budget, l.category, l.stage])).id;
  };

  await test('leads: la fecha real exige monto y no puede ser futura; las rutas de cierre la admiten', async () => {
    const id = await mkLead();
    await assert.rejects(user.query('UPDATE public.leads SET paid_at=$2 WHERE id=$1', [id, today]), /requiere un monto/);
    await assert.rejects(user.query('UPDATE public.leads SET paid_at=$2, monto_anticipo_real=1 WHERE id=$1', [id, await day(1)]), /futura/);
    await user.query('UPDATE public.leads SET payment_confirmed=true WHERE id=$1', [id]); // Casilla sin monto ni fecha: se guarda sin inventar nada.
    assert.equal((await one('SELECT paid_at FROM public.leads WHERE id=$1', [id])).paid_at, null);
    const moved = await mkLead();
    await user.query('SELECT public.move_lead_with_timeline($1,$2)', [moved, JSON.stringify({ stage: 'Cierre', payment_confirmed: true, monto_anticipo_real: 500, paid_at: await day(-5), contract_signed_at: new Date().toISOString() })]);
    assert.equal((await one('SELECT paid_at::text AS d FROM public.leads WHERE id=$1', [moved])).d, await day(-5));

    const rentalLead = await mkLead({ category: 'Renta Contenedor' });
    const product = (await one(`INSERT INTO public.inventory_products (product_type, internal_id, condition, location, available_for_rent)
      VALUES ('20 DC', 'F2-1', 'Usado', 'Patio principal', true) RETURNING id`)).id;
    const contractEnd = await month(6);
    const close = paidAt => user.query('SELECT public.close_lead_with_inventory($1,$2,$3,$4,$5)', [rentalLead, 'rental', [product],
      JSON.stringify({ payment_confirmed: true, monto_anticipo_real: 700, paid_at: paidAt, contract_signed_at: new Date().toISOString() }),
      JSON.stringify({ customer_name: 'L', start_date: today, contractual_end_date: contractEnd, items: [{ inventory_product_id: product, subtotal_monthly: 1000 }] })]);
    await assert.rejects(close(await day(1)), /futura/);
    assert.equal((await one('SELECT stage FROM public.leads WHERE id=$1', [rentalLead])).stage, 'Propuesta');
    await close(await day(-3));
    const closed = await one('SELECT stage, paid_at::text AS d, monto_anticipo_real::float8 AS m FROM public.leads WHERE id=$1', [rentalLead]);
    assert.deepEqual([closed.stage, closed.d, closed.m], ['Cierre', await day(-3), 700]);
  });

  await test('PMO: el cierre acepta Propuesta, Manufactura y Entrega de PMO aunque la etapa comercial siga en Ingreso', async () => {
    const definition = () => one(`SELECT prosrc, prosecdef, proacl::text FROM pg_proc
      WHERE oid = 'public.close_lead_with_inventory(uuid,text,uuid[],jsonb,jsonb,text,boolean)'::regprocedure`);
    const close = id => user.query('SELECT public.close_lead_with_inventory($1,$2,$3,$4,NULL,$5)', [id, 'sale', [],
      JSON.stringify({ payment_confirmed: true, contract_signed_at: new Date().toISOString() }), 'Fabricación a la medida']);
    const mk = async (pmo, stage = 'Ingreso', budget = 1000) => {
      const id = await mkLead({ category: 'Compra Contenedor', stage, budget });
      await admin.query('UPDATE public.leads SET pmo_stage=$2 WHERE id=$1', [id, pmo]);
      return id;
    };
    const before = await definition();
    const stuck = await mk('Propuesta');
    await assert.rejects(close(stuck), /debe estar en Propuesta/); // Reproduce la falla reportada.

    const pmoMigration = read('migrations/20261229000000_confirm_payment_from_pmo_stage.sql');
    await admin.query(pmoMigration);
    await admin.query(pmoMigration);
    const after = await definition();
    assert.deepEqual([after.prosecdef, after.proacl], [before.prosecdef, before.proacl]);

    for (const [id, pmo] of [[stuck, 'Propuesta'], [await mk('Manufactura'), 'Manufactura'], [await mk('Entrega', 'Briefing'), 'Entrega']]) {
      await close(id);
      assert.deepEqual(await one('SELECT stage, pmo_stage, payment_confirmed FROM public.leads WHERE id=$1', [id]),
        { stage: 'Cierre', pmo_stage: pmo, payment_confirmed: true });
    }
    for (const pmo of [null, 'Necesidad', 'Diseño']) await assert.rejects(close(await mk(pmo)), /debe estar en Propuesta/);
    await assert.rejects(close(await mk('Manufactura', 'Ingreso', 0)), /presupuesto/);
    await close(await mk(null, 'Propuesta'));

    // Proyectos sin inventario: la ruta que usa la pantalla para guardar el cierre.
    const project = await mkLead({ stage: 'Ingreso' });
    await admin.query(`UPDATE public.leads SET pmo_stage='Manufactura' WHERE id=$1`, [project]);
    await user.query('SELECT public.move_lead_with_timeline($1,$2)', [project,
      JSON.stringify({ stage: 'Cierre', payment_confirmed: true, contract_signed_at: new Date().toISOString() })]);
    assert.deepEqual(await one('SELECT stage, pmo_stage FROM public.leads WHERE id=$1', [project]), { stage: 'Cierre', pmo_stage: 'Manufactura' });

    await admin.query(read('rollbacks/20261229000000_revert_confirm_payment_from_pmo_stage.sql'));
    assert.deepEqual(await definition(), before);
  });

  await test('la auditoría corre completa en solo lectura después de migrar', async () => {
    const snapshot = () => one('SELECT count(*), max(updated_at)::text AS u FROM public.rental_payments');
    const before = await snapshot();
    await admin.query(AUDIT);
    assert.deepEqual(await snapshot(), before);
  });

  await test('reversión no destructiva: conserva datos, restaura Fase 1 y permite reaplicar', async () => {
    const snapshot = () => one(`SELECT count(*), count(paid_at) AS dated, sum(paid_amount)::text AS paid,
      (SELECT count(paid_at) FROM public.leads) AS leads, (SELECT count(*) FROM public.rental_activities) AS activities FROM public.rental_payments`);
    const before = await snapshot();
    await admin.query(ROLLBACK);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual([await exists(OLD), await exists(NEW)], [true, false]);
    const p = await pending();
    await user.query('SELECT public.confirm_rental_payment($1,$2,1160,NULL,NULL,NULL,NULL,NULL)', [p.paymentId, p.rentalId]);
    assert.equal((await row(p.paymentId)).paid_amount, null);
    await admin.query(MIGRATION);
    assert.deepEqual([await exists(OLD), await exists(NEW)], [false, true]);
  });

  await test('corte histórico: conserva las filas, impide crearlas o confirmarlas y es reversible', async () => {
    const { rentalId } = await pending();
    const insert = (c, period) => c.query(`INSERT INTO public.rental_payments (rental_id, payment_period, payment_due_date, expected_amount, status)
      VALUES ($1,$2,$2,1160,'pending_confirmation') RETURNING id`, [rentalId, period]);
    const old = (await insert(admin, '2022-12-01')).rows[0].id;
    const before = await row(old);
    const history = read('migrations/20261204010000_rental_tracking_start.sql');
    await admin.query(history);
    await admin.query(history);
    assert.deepEqual(await row(old), before);
    const confirm = () => user.query(`SELECT public.confirm_rental_payment($1,$2,1160,public.rental_business_today(),1160,'UNCLASSIFIED')`, [old, rentalId]);
    await assert.rejects(confirm(), /anterior a diciembre de 2026/);
    await assert.rejects(insert(user, '2026-11-01'), /inicia en diciembre de 2026/);
    assert.equal((await row(old)).status, 'pending_confirmation');
    await user.query(`UPDATE public.rental_payments SET status='cancelled' WHERE id=$1`, [old]);
    await admin.query(read('audits/20261204_rental_history_audit.sql'));
    await admin.query(read('rollbacks/20261204010000_revert_rental_tracking_start.sql'));
    await insert(user, '2026-11-01');
  });
} finally {
  for (const c of clients) await c.end().catch(() => {});
  await server.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n${passed} ok, ${failed} fallas`);
process.exit(failed ? 1 : 0);
