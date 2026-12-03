import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeRentalPayments } from '../src/lib/rentalPaymentTotals';

test('total mensual de Rentas usa el esperado de los pagos del periodo, confirmados y pendientes', () => {
  const summary = summarizeRentalPayments([
    { expected_amount: 20880, status: 'confirmed' },
    { expected_amount: 11600, status: 'pending_confirmation' },
  ]);

  assert.deepEqual(summary, {
    expected: 32480,
    confirmed: 20880,
    pending: 11600,
    progress: (20880 / 32480) * 100,
  });
});

test('total mensual de Rentas queda en cero cuando no hay pagos esperados', () => {
  assert.deepEqual(summarizeRentalPayments([]), {
    expected: 0,
    confirmed: 0,
    pending: 0,
    progress: 0,
  });
});
