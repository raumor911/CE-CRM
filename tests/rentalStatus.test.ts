import assert from 'node:assert/strict';
import test from 'node:test';
import { countsInMonthlyValue, rentalDisplayStatus, rentalGroupStatusLabel } from '../src/lib/rentalStatus';

const today = new Date(2026, 11, 3, 15, 0);
const rental = (contractual_end_date: string | null, status: 'active' | 'completed' | 'cancelled' = 'active') =>
  ({ status, contractual_end_date });

test('vencimiento pasado se muestra finalizada: solo las activas con vencimiento anterior a hoy', () => {
  assert.equal(rentalDisplayStatus(rental('2026-10-12'), today), 'completed');
  assert.equal(rentalDisplayStatus(rental('2026-12-02'), today), 'completed');
  assert.equal(rentalDisplayStatus(rental('2026-12-03'), today), 'active');
  assert.equal(rentalDisplayStatus(rental('2027-01-04'), today), 'active');
  assert.equal(rentalDisplayStatus(rental(null), today), 'active');
  assert.equal(rentalDisplayStatus(rental('2026-10-12', 'completed'), today), 'completed');
  assert.equal(rentalDisplayStatus(rental('2026-10-12', 'cancelled'), today), 'cancelled');
});

test('estado de grupo por cliente', () => {
  assert.equal(rentalGroupStatusLabel([rental('2026-10-12'), rental('2026-11-23')], today), 'Finalizada');
  assert.equal(rentalGroupStatusLabel([rental('2026-10-12'), rental('2027-01-04')], today), 'Mixto');
  assert.equal(rentalGroupStatusLabel([rental('2027-01-04')], today), 'Activa');
  assert.equal(rentalGroupStatusLabel([rental(null, 'completed')], today), 'Finalizada');
});

test('valor mensual del dashboard: excluye vencidas y las que vencen este mes, salvo las que inician en él', () => {
  const value = (start_date: string, end: string | null, status: 'active' | 'completed' = 'active') =>
    countsInMonthlyValue({ status, start_date, contractual_end_date: end }, today);
  assert.equal(value('2026-03-05', '2027-01-04'), true);
  assert.equal(value('2026-03-05', null), true);
  assert.equal(value('2026-03-05', '2026-12-28'), false);
  assert.equal(value('2026-03-05', '2026-10-30'), false);
  assert.equal(value('2026-12-01', '2026-12-28'), true);
  assert.equal(value('2026-12-01', '2027-02-01', 'completed'), false);
});
