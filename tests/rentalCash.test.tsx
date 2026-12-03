/// <reference types="node" />

import React from 'react';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { RentalBridgePanel } from '../src/components/rentals/RentalBridgePanel';
import { rentalIncomeAdapter } from '../src/finance/adapters/rentalIncomeAdapter';
import { salesIncomeAdapter } from '../src/finance/adapters/salesIncomeAdapter';
import { createFinanceReportService } from '../src/finance/services/financeReportService';
import { createFinanceService } from '../src/finance/services/financeService';
import { businessDate, businessPeriod, businessRangeUtc } from '../src/lib/businessTime';
import { summarizeRentalPayments } from '../src/lib/rentalPaymentTotals';
import { activePortfolio, buildRentalBridge, paymentDueDate } from '../src/lib/rentalSchedule';
import { supabase } from '../src/lib/supabase';

type Db = { rentals?: any[]; rental_payments?: any[]; leads?: any[] };

const comparable = (value: any) => (typeof value === 'string' && value.includes('T') ? Date.parse(value) : value);

/** Supabase de solo lectura en memoria: aplica los filtros que usan los adaptadores. */
const mockDb = (t: TestContext, db: Db) => {
  t.mock.method(supabase, 'from', (table: string) => {
    const filters: ((row: any) => boolean)[] = [];
    const compare = (column: string, value: any, test: (a: any, b: any) => boolean) => {
      filters.push(row => row[column] != null && test(comparable(row[column]), comparable(value)));
      return query;
    };
    const query: any = {
      select: () => query,
      order: () => query,
      eq: (c: string, v: any) => { filters.push(row => row[c] === v); return query; },
      is: (c: string, v: null) => { filters.push(row => (row[c] ?? null) === v); return query; },
      in: (c: string, v: any[]) => { filters.push(row => v.includes(row[c])); return query; },
      gte: (c: string, v: any) => compare(c, v, (a, b) => a >= b),
      lte: (c: string, v: any) => compare(c, v, (a, b) => a <= b),
      lt: (c: string, v: any) => compare(c, v, (a, b) => a < b),
      then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => Promise.resolve({
        data: ((db as any)[table] || []).filter((row: any) => filters.every(filter => filter(row))), error: null,
      }).then(resolve, reject),
    };
    return query;
  });
};

const rental = (id: string, extra: Record<string, unknown> = {}) => ({
  id, lead_id: null, customer_name: `Cliente ${id}`, project_name: null, start_date: '2026-05-10', status: 'active',
  contractual_end_date: '2027-05-09', monthly_amount_total: 1000, items: [], ...extra,
});
const payment = (id: string, rental_id: string, extra: Record<string, unknown> = {}) => ({
  id, rental_id, payment_period: '2026-12-01', payment_due_date: '2026-12-10', expected_amount: 100,
  status: 'confirmed', confirmed_at: '2026-12-15T18:00:00Z', ...extra,
});
const lead = (id: string, extra: Record<string, unknown> = {}) => ({
  id, lead_name: `Lead ${id}`, project_name: null, category: 'Renta Contenedor', payment_confirmed: true,
  monto_anticipo_real: 500, budget: 99999, contract_signed_at: '2026-12-05T18:00:00Z', ...extra,
});
const december = () => rentalIncomeAdapter.getCollectedRentalIncome('2026-12-01', '2026-12-31');
const hasNote = (notes: string[], text: string) => assert.ok(notes.some(note => note.includes(text)), `${text} ← ${notes.join(' | ')}`);

test('zona horaria: límites semiabiertos de Ciudad de México sin desfase fijo', () => {
  assert.deepEqual(businessRangeUtc('2026-12-01', '2026-12-31'), { from: '2026-12-01T06:00:00.000Z', before: '2027-01-01T06:00:00.000Z' });
  // En 2022 había horario de verano: el desfase cambia dentro del mismo cálculo.
  assert.deepEqual(businessRangeUtc('2022-04-01', '2022-04-30'), { from: '2022-04-01T06:00:00.000Z', before: '2022-05-01T05:00:00.000Z' });
  assert.equal(businessDate('2027-01-01T05:59:59.999Z'), '2026-12-31');
  assert.equal(businessDate('2027-01-01T06:00:00.000Z'), '2027-01-01');
  assert.equal(businessPeriod(new Date('2026-12-01T03:00:00Z')), '2026-11-01');
});

test('caja de rentas: solo confirmados por confirmed_at, con límites locales y cobros tardíos', async t => {
  mockDb(t, {
    rentals: [rental('r1', { status: 'completed' })],
    rental_payments: [
      payment('first-instant', 'r1', { confirmed_at: '2026-12-01T06:00:00.000Z', expected_amount: 1 }),
      payment('last-instant', 'r1', { confirmed_at: '2027-01-01T05:59:59.999Z', expected_amount: 2 }),
      payment('previous-month', 'r1', { confirmed_at: '2026-12-01T05:59:59.999Z', expected_amount: 4 }),
      payment('next-month', 'r1', { confirmed_at: '2027-01-01T06:00:00.000Z', expected_amount: 8 }),
      payment('late', 'r1', { payment_period: '2026-09-01', expected_amount: 16 }),
      payment('pending', 'r1', { status: 'pending_confirmation', confirmed_at: null, expected_amount: 32 }),
      payment('cancelled', 'r1', { status: 'cancelled', confirmed_at: null, expected_amount: 64 }),
      payment('undated', 'r1', { confirmed_at: null, expected_amount: 128 }),
    ],
  });
  const result = await december();
  assert.equal(result.total, 19);
  assert.deepEqual(result.items.map(item => item.source_id).sort(), ['first-instant', 'last-instant', 'late']);
  assert.equal(result.items[0].label, 'Cliente r1');
  hasNote(result.dataGapNotes, '1 pago(s) confirmado(s) sin fecha de confirmación por $128.00');
});

test('anticipo de renta: cuenta una vez como renta, nunca como venta; el presupuesto no es efectivo', async t => {
  mockDb(t, {
    leads: [
      lead('renta'),
      lead('solo-budget', { monto_anticipo_real: 0 }),
      lead('sin-confirmar', { payment_confirmed: false }),
      lead('venta', { category: 'Compra Contenedor', monto_anticipo_real: 700 }),
      lead('venta-sin-monto', { category: 'Proyecto', monto_anticipo_real: null }),
      lead('convertido', { category: 'Cliente convertido', monto_anticipo_real: 300 }),
    ],
    rentals: [
      rental('r1', { lead_id: 'renta', start_date: '2026-12-05' }),
      rental('r2', { lead_id: 'convertido', start_date: '2026-12-06' }),
      rental('r3', { lead_id: 'solo-budget', start_date: '2026-12-07' }),
      rental('r4', { start_date: '2026-12-08', monthly_amount_total: 5800 }),
    ],
  });
  const rentals = await december();
  assert.deepEqual(rentals.items.map(item => [item.source_id, item.concept, item.amount]).sort(),
    [['initial:convertido', 'INITIAL_PAYMENT', 300], ['initial:renta', 'INITIAL_PAYMENT', 500]]);
  assert.equal(rentals.total, 800);
  hasNote(rentals.dataGapNotes, '2 renta(s) iniciada(s) sin pago inicial comprobado');
  hasNote(rentals.dataGapNotes, '1 oportunidad(es) de renta con pago confirmado sin anticipo real');

  const sales = await salesIncomeAdapter.getCollectedSalesIncome('2026-12-01', '2026-12-31');
  assert.deepEqual(sales.items.map(item => [item.source_id, item.amount]), [['venta', 700]]);
  hasNote(sales.dataGapNotes, '1 oportunidad(es) con pago confirmado sin anticipo real');
});

test('deduplicación: anticipo del lead y primer periodo del ledger producen una sola entrada, aun en meses distintos', async t => {
  mockDb(t, {
    leads: [lead('l1', { contract_signed_at: '2026-11-28T18:00:00Z' })],
    rentals: [rental('r1', { lead_id: 'l1', start_date: '2026-11-28' })],
    rental_payments: [
      payment('first', 'r1', { payment_period: '2026-11-01', expected_amount: 500 }),
      payment('second', 'r1', { payment_period: '2026-12-01', expected_amount: 900 }),
    ],
  });
  const november = await rentalIncomeAdapter.getCollectedRentalIncome('2026-11-01', '2026-11-30');
  assert.deepEqual(november.items.map(item => item.source_id), ['initial:l1']);
  const result = await december();
  assert.deepEqual(result.items.map(item => item.source_id), ['second']);
  hasNote(result.dataGapNotes, 'el anticipo del lead representa el mismo pago');
});

test('sin anticipo real, el primer periodo confirmado en el ledger sí cuenta', async t => {
  mockDb(t, {
    leads: [lead('l1', { monto_anticipo_real: 0 })],
    rentals: [rental('r1', { lead_id: 'l1', start_date: '2026-12-02' })],
    rental_payments: [payment('first', 'r1', { expected_amount: 500 })],
  });
  const result = await december();
  assert.deepEqual(result.items.map(item => item.source_id), ['first']);
  assert.ok(!result.dataGapNotes.some(note => note.includes('sin pago inicial comprobado')));
});

test('balance anual y reporte: usan el mismo efectivo confirmado, con fecha local e IVA estimado', async t => {
  mockDb(t, {
    rentals: [rental('r1')],
    rental_payments: [
      payment('nov', 'r1', { payment_period: '2025-11-01', confirmed_at: '2025-12-01T05:00:00Z', expected_amount: 232 }),
      payment('dec', 'r1', { payment_period: '2025-11-01', confirmed_at: '2025-12-20T18:00:00Z', expected_amount: 116 }),
      payment('pending', 'r1', { payment_period: '2025-12-01', status: 'pending_confirmation', confirmed_at: null, expected_amount: 9999 }),
    ],
  });
  const service = createFinanceService({
    repository: {
      getMonthPeriod: async () => null, getLatestClosedMonthPeriodBefore: async () => null,
      listExpenses: async () => [], listRecurringExpenses: async () => [], listPayrollProfiles: async () => [],
    } as any,
    now: () => new Date(2026, 11, 3),
  });
  const annual = await service.getAnnualFinancialSummary(2025);
  assert.equal(annual.rentalIncome, 348);
  assert.deepEqual(annual.months.slice(10).map(month => month.rentalIncome), [232, 116]);
  assert.equal(annual.salesIncome, 0);

  const reports = createFinanceReportService({ service });
  const dataset = await reports.buildMonthlyFinanceReportDataset({
    year: 2025, month: 11, reportType: 'RENTALS',
    include: { detailRows: true, categoryBreakdown: false, partyNames: false, paymentStatusAndOrigin: true, traceabilityNotes: true },
  }, annual.months[10]);
  assert.deepEqual(dataset.sections[0].rows.map(row => [row.date, row.status, row.origin, row.vatBasis, row.totalCents]),
    [['2025-11-30', 'Pago confirmado', 'Seguimiento de pagos · periodo 2025-11 · ref nov', 'ESTIMATED_GROSS_16', 23200]]);
});

test('cartera y puente: exclusiones sin solaparse, vencidas activas en cartera y cancelados fuera', () => {
  assert.equal(paymentDueDate('2026-01-31', '2026-02-01'), '2026-02-28');
  const rentals = [
    rental('vigente'),
    rental('vencida', { contractual_end_date: '2026-10-30', monthly_amount_total: 200 }),
    rental('fin-antes-del-cobro', { start_date: '2026-05-20', contractual_end_date: '2026-12-19', monthly_amount_total: 30 }),
    rental('inicia-este-mes-y-corta', { start_date: '2026-12-02', contractual_end_date: '2026-12-02', monthly_amount_total: 40 }),
    rental('futura', { start_date: '2027-01-15', monthly_amount_total: 5 }),
    rental('heredada', { monthly_amount_total: null, items: [{ monthly_total: 7 }] }),
    rental('cerrada', { status: 'completed', monthly_amount_total: 100000 }),
  ];
  assert.deepEqual(activePortfolio(rentals as any, '2026-12-03'), { count: 6, amount: 1282, pendingDecision: { count: 2, amount: 240 } });
  const payments = [
    { expected_amount: 1000, status: 'confirmed' },
    { expected_amount: 7, status: 'pending_confirmation' },
    { expected_amount: 500, status: 'cancelled' },
  ];
  const bridge = buildRentalBridge(rentals as any, payments, '2026-12-01', '2026-12-03');
  assert.deepEqual([bridge.excludedByStart.amount, bridge.startingInPeriod.amount, bridge.futureStart.amount, bridge.excludedByEnd.amount],
    [45, 40, 5, 230]);
  assert.equal(bridge.theoretical, 1007);
  assert.equal(bridge.difference, 0);
  assert.deepEqual(summarizeRentalPayments(payments), { expected: 1007, confirmed: 1000, pending: 7, progress: (1000 / 1007) * 100 });
  assert.equal(buildRentalBridge([], [], '2027-01-01', '2027-01-01').portfolio.amount, 0);
  const html = renderToStaticMarkup(<RentalBridgePanel bridge={bridge} initialPayments={null} />);
  assert.match(html, /Cartera activa mensual/);
  assert.match(html, /No disponible/);
});
