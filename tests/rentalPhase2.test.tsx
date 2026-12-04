/// <reference types="node" />

import React from 'react';
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConfirmPaymentModal } from '../src/components/rentals/ConfirmPaymentModal';
import { PastDuePayments } from '../src/components/rentals/PastDuePayments';
import { RentalBackfillModal } from '../src/components/rentals/RentalBackfillModal';
import { loadConfirmedLeads } from '../src/finance/adapters/confirmedLeadPayments';
import { rentalIncomeAdapter } from '../src/finance/adapters/rentalIncomeAdapter';
import { salesIncomeAdapter } from '../src/finance/adapters/salesIncomeAdapter';
import { buildReportLayout } from '../src/finance/services/financeReportLayout';
import { createFinanceReportService, UNCLASSIFIED_VAT_NOTE } from '../src/finance/services/financeReportService';
import { createFinanceService } from '../src/finance/services/financeService';
import { buildCloseRequest, validateCloseDraft, type CloseDraft } from '../src/lib/closeOpportunity';
import { fetchAll } from '../src/lib/fetchAll';
import { backfillRange, fetchPastDue, RENTAL_TRACKING_START } from '../src/lib/rentalHistory';
import { buildBackfillPeriods, initialChoice, type BackfillPeriod, type BackfillPreview } from '../src/lib/rentalBackfill';
import { daysPastDue, estimateSplit, initialSettlement, pendingTotal, sortPastDue, validateSettlement } from '../src/lib/rentalSettlement';
import { mockDb } from './helpers/mockDb';

const rental = (id: string, extra: Record<string, unknown> = {}) => ({
  id, lead_id: null, customer_name: `Cliente ${id}`, project_name: null, start_date: '2026-05-10', status: 'active', ...extra,
});
const payment = (id: string, extra: Record<string, unknown> = {}) => ({
  id, rental_id: 'r1', payment_period: '2026-11-01', payment_due_date: '2026-11-10', expected_amount: 1160, status: 'confirmed',
  confirmed_at: '2026-12-08T18:00:00Z', paid_at: '2026-11-30', paid_amount: 1160, subtotal_amount: 1000, tax_amount: 160,
  tax_basis: 'ESTIMATED_GROSS_16', settlement_adjustment_reason: null, ...extra,
});
const legacy = { paid_at: null, paid_amount: null, subtotal_amount: null, tax_amount: null, tax_basis: null };
const lead = (id: string, extra: Record<string, unknown> = {}) => ({
  id, lead_name: `Lead ${id}`, project_name: null, category: 'Renta Contenedor', payment_confirmed: true,
  monto_anticipo_real: 500, contract_signed_at: '2026-12-05T18:00:00Z', paid_at: null, ...extra,
});
const november = () => rentalIncomeAdapter.getCollectedRentalIncome('2026-11-01', '2026-11-30');
const december = () => rentalIncomeAdapter.getCollectedRentalIncome('2026-12-01', '2026-12-31');
const hasNote = (notes: string[], text: string) => assert.ok(notes.some(note => note.includes(text)), `${text} ← ${notes.join(' | ')}`);

test('caja: manda paid_at y paid_amount; sin ellos, confirmación y esperado como proxy etiquetado', async t => {
  mockDb(t, {
    rentals: [rental('r1', { status: 'cancelled', monthly_amount_total: 99999 })],
    rental_payments: [
      payment('late-reconciled'),
      payment('short', { paid_at: '2026-12-01', paid_amount: 1000, subtotal_amount: null, tax_amount: null, tax_basis: 'UNCLASSIFIED', settlement_adjustment_reason: 'Acuerdo' }),
      payment('legacy', { ...legacy, expected_amount: 300 }),
      payment('undated', { ...legacy, confirmed_at: null, expected_amount: 40 }),
    ],
  });
  const nov = await november();
  assert.deepEqual(nov.items.map(i => [i.source_id, i.amount, i.collected_at]), [['late-reconciled', 1160, '2026-11-30']]);
  assert.equal(nov.items[0].confirmed_at, '2026-12-08T18:00:00Z');
  const dec = await december();
  assert.deepEqual(dec.items.map(i => [i.source_id, i.amount, i.legacy_amount]), [['short', 1000, false], ['legacy', 300, true]]);
  assert.equal(dec.total, 1300);
  hasNote(dec.dataGapNotes, '1 pago(s) heredado(s) por $300.00');
  hasNote(dec.dataGapNotes, 'ajuste/condonación por $160.00');
  hasNote(dec.dataGapNotes, 'sin fecha de pago ni de confirmación por $40.00');
});

test('anticipos: paid_at mueve la renta de mes sin mover ventas; sin fecha real se marca compatibilidad', async t => {
  mockDb(t, {
    leads: [
      lead('antes', { paid_at: '2026-11-28' }),
      lead('legado'),
      lead('sin-monto', { monto_anticipo_real: 0, paid_at: '2026-11-15' }),
      lead('venta', { category: 'Compra Contenedor', paid_at: '2026-11-20', monto_anticipo_real: 700 }),
    ],
    rentals: [rental('r1', { lead_id: 'antes', start_date: '2026-11-28' })],
    rental_payments: [payment('first', { paid_amount: 500, expected_amount: 500, subtotal_amount: 431.03, tax_amount: 68.97, paid_at: '2026-12-02' })],
  });
  const nov = await november();
  assert.deepEqual(nov.items.map(i => [i.source_id, i.amount, i.date_fallback]), [['initial:antes', 500, false]]);
  hasNote(nov.dataGapNotes, 'sin anticipo real; no se suman');
  const dec = await december();
  // El primer periodo del ledger es el mismo anticipo, aunque se haya fechado en otro mes.
  assert.deepEqual(dec.items.map(i => [i.source_id, i.date_fallback]), [['initial:legado', true]]);
  hasNote(dec.dataGapNotes, 'sin fecha real');
  assert.deepEqual((await salesIncomeAdapter.getCollectedSalesIncome('2026-11-01', '2026-11-30')).items, []);
  assert.deepEqual((await salesIncomeAdapter.getCollectedSalesIncome('2026-12-01', '2026-12-31')).items.map(i => i.source_id), ['venta']);
  assert.deepEqual((await loadConfirmedLeads('2026-11-01', '2026-11-30')).sales, []);
});

test('mensual, anual y reporte: mismo importe congelado y mismo desglose guardado', async t => {
  mockDb(t, {
    rentals: [rental('r1', { monthly_amount_total: 99999 })],
    rental_payments: [
      payment('estimated', { paid_at: '2025-11-30', confirmed_at: '2025-12-08T18:00:00Z' }),
      payment('exact', { paid_at: '2025-11-02', expected_amount: 500, paid_amount: 500, subtotal_amount: 450, tax_amount: 50, tax_basis: 'EXACT_FROM_SOURCE' }),
      payment('unclassified', { paid_at: '2025-11-03', expected_amount: 90, paid_amount: 90, subtotal_amount: null, tax_amount: null, tax_basis: 'UNCLASSIFIED' }),
      payment('pending', { ...legacy, status: 'pending_confirmation', confirmed_at: null }),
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
  assert.equal((await service.getMonthlyFinancialSummary(2025, 11)).rentalCollected, 1750);
  assert.equal(annual.months[10].rentalIncome, 1750);
  assert.equal(annual.rentalIncome, 1750);
  const dataset = await createFinanceReportService({ service }).buildMonthlyFinanceReportDataset({
    year: 2025, month: 11, reportType: 'RENTALS',
    include: { detailRows: true, categoryBreakdown: false, partyNames: false, paymentStatusAndOrigin: true, traceabilityNotes: true },
  }, annual.months[10]);
  const rows = dataset.sections[0].rows;
  assert.deepEqual(rows.map(r => [r.date, r.costCents, r.vatCents, r.totalCents, r.vatBasis]), [
    ['2025-11-02', 45000, 5000, 50000, 'EXACT_FROM_SOURCE'],
    ['2025-11-03', 9000, 0, 9000, 'UNCLASSIFIED'],
    ['2025-11-30', 100000, 16000, 116000, 'ESTIMATED_GROSS_16'],
  ]);
  assert.match(rows[2].origin!, /periodo 2026-11 · ref estimate · conciliado 2025-12-08/);
  assert.ok(dataset.notes.includes(UNCLASSIFIED_VAT_NOTE));
  const layout = buildReportLayout(dataset);
  assert.equal(layout.sections[0].basisNote, 'IVA mixto: 1 exactos, 1 estimados, 1 no clasificados');
});

test('liquidación: fecha, monto, ajuste y desglose se validan antes de enviar', () => {
  const base = initialSettlement(1160, '2026-12-03');
  const check = (changes: Partial<typeof base>) => validateSettlement({ ...base, ...changes }, 1160, '2026-12-03');
  assert.deepEqual([check({}).value!.paidAmount, check({}).value!.subtotal, check({}).value!.tax], [1160, 1000, 160]);
  assert.deepEqual(estimateSplit(100), { subtotal: 86.21, tax: 13.79 });
  assert.match(check({ paidAt: '2026-12-04' }).error!, /futura/);
  assert.match(check({ paidAt: '' }).error!, /fecha real/);
  for (const amount of ['0', '-1', 'abc', '1.234', '']) assert.match(check({ amount }).error!, /mayor a \$0/);
  assert.match(check({ amount: '1160.01' }).error!, /mayor que el esperado/);
  assert.match(check({ amount: '1000' }).error!, /liquidación final/);
  assert.equal(check({ amount: '1000', reason: ' Acuerdo ' }).value!.adjustmentReason, 'Acuerdo');
  assert.equal(check({ reason: 'sobra' }).value!.adjustmentReason, null);
  assert.match(check({ taxBasis: 'EXACT_FROM_SOURCE' }).error!, /comprobante/);
  const exact = { taxBasis: 'EXACT_FROM_SOURCE' as const, receiptUrl: 'https://example.test/r', subtotal: '1000' };
  assert.match(check({ ...exact, tax: '159.99' }).error!, /deben sumar/);
  assert.equal(check({ ...exact, tax: '160' }).error, null);
  assert.deepEqual([check({ taxBasis: 'UNCLASSIFIED' }).value!.subtotal, check({ taxBasis: 'UNCLASSIFIED' }).value!.tax], [null, null]);
});

test('atrasados: orden determinista, saldo separado y paginación sin truncar', async () => {
  const rows = [
    { rental_id: 'b', payment_period: '2026-10-01', payment_due_date: '2026-10-05', status: 'pending_confirmation' as const, expected_amount: 0.1 },
    { rental_id: 'a', payment_period: '2026-10-01', payment_due_date: '2026-10-05', status: 'pending_confirmation' as const, expected_amount: 0.2 },
    { rental_id: 'z', payment_period: '2026-09-01', payment_due_date: '2026-09-30', status: 'pending_confirmation' as const, expected_amount: 1 },
  ];
  assert.deepEqual(sortPastDue(rows).map(r => r.rental_id), ['z', 'a', 'b']);
  assert.equal(pendingTotal(rows), 1.3);
  assert.equal(daysPastDue('2026-11-30', '2026-12-03'), 3);
  const all = Array.from({ length: 2350 }, (_, index) => index);
  const capped = () => ({ range: async (from: number, to: number) => ({ data: all.slice(from, Math.min(to + 1, from + 500)), error: null }) });
  assert.equal((await fetchAll(capped)).length, 2350); // Aunque el servidor recorte por debajo de la página pedida.
});

const period = (month: string, extra: Partial<BackfillPeriod> = {}): BackfillPeriod => ({
  payment_period: `${month}-01`, payment_due_date: `${month}-10`, state: 'missing', eligible: true, excluded_reason: null,
  existing_amount: null, suggested_amount: 1160, amount_source: 'current_price', history_recorded_at: null, warnings: [], ...extra,
});

test('retroactivos: nada se crea sin aceptación explícita por periodo', () => {
  const preview: BackfillPreview = {
    rental_id: 'r1', from: '2026-08-01', to: '2026-10-01', version: 'v',
    periods: [period('2026-08', { eligible: false, state: 'confirmed', excluded_reason: 'existing' }), period('2026-09', { warnings: ['sin historial'] }), period('2026-10')],
  };
  const choices = Object.fromEntries(preview.periods.map(p => [p.payment_period, initialChoice(p)]));
  assert.match(buildBackfillPeriods(preview, choices).error!, /al menos un periodo/);
  choices['2026-08-01'].accepted = true;
  choices['2026-09-01'].accepted = true;
  assert.match(buildBackfillPeriods(preview, choices).error!, /cubría 2026-09/);
  choices['2026-09-01'].coverageConfirmed = true;
  choices['2026-09-01'].amount = '900.50';
  assert.deepEqual(buildBackfillPeriods(preview, choices).periods, [{ payment_period: '2026-09-01', amount: 900.5, coverage_confirmed: true }]);
});

test('cierre de renta: el monto es opcional y, si se captura, exige fecha real; no se inventa nada', () => {
  const draft = (changes: Partial<CloseDraft>): CloseDraft => ({
    operation: 'rental', regularize: false, keepAssignment: true, productIds: [], withoutInventory: false, reason: '',
    needsFinancialConfirmation: true, financialConfirmed: true, advanceAmount: '', paidAt: '', hasActiveRental: true,
    rental: { customerName: '', startDate: '', endDate: '', location: '', quoteId: '', amounts: {} }, ...changes,
  });
  const updates = { payment_confirmed: true, contract_signed_at: 'x' };
  assert.equal(validateCloseDraft(draft({}), '2026-12-03'), null);
  assert.deepEqual(buildCloseRequest('l', draft({}), updates).p_lead_updates, updates);
  assert.match(validateCloseDraft(draft({ advanceAmount: '500' }), '2026-12-03')!, /fecha real/);
  assert.match(validateCloseDraft(draft({ advanceAmount: '0', paidAt: '2026-12-01' }), '2026-12-03')!, /mayor a \$0/);
  assert.match(validateCloseDraft(draft({ advanceAmount: '500', paidAt: '2026-12-04' }), '2026-12-03')!, /futura/);
  assert.deepEqual(buildCloseRequest('l', draft({ advanceAmount: '500', paidAt: '2026-11-28' }), updates).p_lead_updates,
    { ...updates, monto_anticipo_real: 500, paid_at: '2026-11-28' });
  assert.deepEqual(buildCloseRequest('l', draft({ operation: 'sale', advanceAmount: '500', paidAt: '2026-11-28' }), updates).p_lead_updates, updates);
});

test('interfaz: formulario de pago, lista de atrasados y vista previa', () => {
  const row = { ...payment('p', { ...legacy, status: 'pending_confirmation', confirmed_at: null }), client: 'Obra Uno', project: null, phone: null,
    receipt_url: null, notes: null, created_by: null, confirmed_by: null, created_at: '', updated_at: '' } as any;
  const modal = renderToStaticMarkup(<ConfirmPaymentModal payment={row} client="Obra Uno" stale={false} onClose={() => {}} onConfirm={async () => {}} />);
  for (const text of ['Fecha real de pago', 'Monto efectivamente recibido', 'Desglose fiscal', 'value="1160.00"']) assert.ok(modal.includes(text), text);
  const stale = renderToStaticMarkup(<ConfirmPaymentModal payment={row} client="x" stale onClose={() => {}} onConfirm={async () => {}} />);
  assert.match(stale, /Este pago cambió/);
  assert.match(stale, /<button type="submit" disabled=""/);
  const actions = { onSelect: () => {}, onValidate: () => {}, onFollowUp: () => {}, onWhatsApp: () => {} };
  const list = renderToStaticMarkup(<PastDuePayments rows={[row, { ...row, id: 'q', payment_due_date: '2026-12-30' }]} followUps={{}} today="2026-12-03" {...actions} />);
  assert.equal(list.match(/Periodo anterior/g)!.length, 2);
  assert.equal(list.match(/>Vencido</g)!.length, 1);
  assert.match(list, /Sin seguimiento registrado/);
  const backfill = renderToStaticMarkup(<RentalBackfillModal rental={{ id: 'r1', customer_name: 'Obra Uno', start_date: '2026-05-10' }} onClose={() => {}} onCreated={() => {}} />);
  assert.match(backfill, /no se confirman ni cuentan en Finanzas/);
});

test('corte histórico: antes de diciembre 2026 no se lista ni se puede revisar', async t => {
  const pendingRow = (id: string, payment_period: string) =>
    ({ id, rental_id: 'r1', payment_period, payment_due_date: payment_period, status: 'pending_confirmation', expected_amount: 100 });
  mockDb(t, { rental_payments: [pendingRow('old', '2022-12-01'), pendingRow('nov', '2026-11-01'), pendingRow('dec', '2026-12-01'), pendingRow('jan', '2027-01-01')] });
  assert.equal(RENTAL_TRACKING_START, '2026-12-01');
  assert.deepEqual(await fetchPastDue('2026-12-01'), []);
  assert.deepEqual((await fetchPastDue('2027-01-01')).map(row => row.id), ['dec']);
  assert.equal(backfillRange('2022-05-10', '2026-12-01').available, false);
  assert.deepEqual(backfillRange('2022-05-10', '2027-01-01'), { min: '2026-12', last: '2026-12', available: true });
  assert.equal(backfillRange('2027-02-10', '2027-04-01').min, '2027-02');
});
