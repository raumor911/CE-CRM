import assert from 'node:assert/strict';
import test from 'node:test';
import { rentalDisplayStatus, rentalGroupStatusLabel } from '../src/lib/rentalStatus';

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
