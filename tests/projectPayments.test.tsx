import React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProjectPayments } from '../src/components/pmo/ProjectPayments';
import { salesIncomeAdapter } from '../src/finance/adapters/salesIncomeAdapter';
import {
  closedSaleEntries, differenceWarning, paymentBlocker, paymentSummary, type ClosedLeadRow, type ProjectPayment,
} from '../src/lib/projectPayments';
import type { Lead } from '../src/types';
import { mockDb } from './helpers/mockDb';

const payment = (id: string, installment: 1 | 2 | 3, amount: number, paid_at: string, extra: Partial<ProjectPayment> = {}): ProjectPayment =>
  ({ id, lead_id: 'p', installment, amount, paid_at, voided_at: null, void_reason: null, ...extra });
const dbLead = (id: string, extra: Record<string, unknown> = {}) => ({
  id, lead_name: `Cliente ${id}`, project_name: 'Obra', category: 'Proyecto', pmo_stage: 'Manufactura', payment_confirmed: true,
  monto_anticipo_real: 0, budget: 99999, contract_signed_at: '2026-12-05T18:00:00Z', ...extra,
});

test('cada cobro se habilita en su etapa; avance y entrega requieren el adelanto', () => {
  const at = (pmo_stage: Lead['pmo_stage'], payment_confirmed = true) => ({ stage: 'Ingreso' as const, pmo_stage, payment_confirmed });
  assert.equal(paymentBlocker(at('Propuesta', false), 1), null);
  assert.match(paymentBlocker(at('Diseño', false), 1)!, /Propuesta/);
  assert.match(paymentBlocker(at('Manufactura', false), 2)!, /adelanto/);
  assert.match(paymentBlocker(at('Propuesta'), 2)!, /Manufactura/);
  assert.equal(paymentBlocker(at('Manufactura'), 2), null);
  assert.match(paymentBlocker(at('Manufactura'), 3)!, /Entrega/);
  assert.equal(paymentBlocker(at('Entrega'), 3), null);
});

test('lo que falta sale del precio final, sin anulados; sin precio no se inventa', () => {
  const payments = [payment('a', 1, 300.1, '2026-12-01'), payment('b', 2, 400.2, '2027-01-10'), payment('x', 2, 999, '2027-01-09', { voided_at: 'x' })];
  const summary = paymentSummary({ budget: 1000, payment_confirmed: true }, payments);
  assert.deepEqual([summary.collected, summary.remaining, summary.percentOf(300)], [700.3, 299.7, 30]);
  assert.equal(paymentSummary({ budget: 0, payment_confirmed: true }, payments).remaining, null);
  assert.equal(paymentSummary({ budget: 1000, payment_confirmed: true, monto_anticipo_real: 250 }, []).remaining, 750, 'adelanto anterior con monto');
  assert.equal(differenceWarning(summary, 2, 100), null);
  assert.match(differenceWarning(summary, 2, 300)!, /superan/);
  assert.match(differenceWarning(summary, 3, 200)!, /faltan/);
  assert.equal(differenceWarning(summary, 3, 299.7), null);
});

test('venta cerrada: PMO suma solo lo cobrado en la fecha de cada cobro; el pipeline comercial no cambia', () => {
  const row = (id: string, extra: Partial<ClosedLeadRow>): ClosedLeadRow => ({
    id, category: 'Proyecto', pmo_stage: null, budget: 5000, monto_anticipo_real: null, created_at: '2026-11-01T00:00:00Z', signed_at: '2026-12-05T18:00:00Z', ...extra,
  });
  const entries = closedSaleEntries(
    [row('p', { pmo_stage: 'Manufactura' }), row('pmo-previo', { pmo_stage: 'Entrega', monto_anticipo_real: 80 }), row('comercial', {})],
    [payment('a', 1, 300, '2026-12-31'), payment('b', 2, 400, '2027-01-01')],
  );
  assert.deepEqual(entries.map(e => [e.id, e.amount, e.is_closing]), [['pmo-previo', 80, true], ['comercial', 5000, true], ['a', 300, true], ['b', 400, false]]);
  assert.equal(new Date(entries[3].signed_at).getMonth(), 0, 'el 1 de enero no cae en diciembre');
});

test('Finanzas: cada cobro cuenta una vez, en el mes en que se recibió', async t => {
  mockDb(t, {
    leads: [dbLead('p'), dbLead('previo', { monto_anticipo_real: 80 }), dbLead('sin-monto')],
    project_payments: [
      payment('a', 1, 300, '2026-11-30'), payment('b', 2, 400, '2026-12-01'), payment('c', 3, 500, '2027-01-01'),
      payment('anulado', 2, 999, '2026-12-10', { voided_at: '2026-12-11T00:00:00Z' }),
    ],
  });
  const december = await salesIncomeAdapter.getCollectedSalesIncome('2026-12-01', '2026-12-31');
  assert.deepEqual(december.items.map(i => [i.source_id, i.amount]), [['previo', 80], ['b', 400]]);
  assert.equal(december.total, 480);
  assert.ok(december.dataGapNotes.some(note => note.includes('1 oportunidad(es) con pago confirmado sin anticipo real')), 'solo falta el que no tiene monto');
  assert.equal((await salesIncomeAdapter.getCollectedSalesIncome('2026-11-01', '2026-11-30')).total, 300);
  assert.equal((await salesIncomeAdapter.getCollectedSalesIncome('2027-01-01', '2027-01-31')).total, 500);
});

test('la ficha se puede dibujar antes de tener datos', () => {
  assert.doesNotThrow(() => renderToStaticMarkup(<ProjectPayments lead={{ id: 'p', pmo_stage: 'Propuesta' } as Lead} />));
});
