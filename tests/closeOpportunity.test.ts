import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCloseRequest, getClosureOperation, isEligibleProduct, parseAmount, rentalTotals, requiresInventoryClose,
  uniformMonthlyPrice, validateCloseDraft, type CloseDraft,
} from '../src/lib/closeOpportunity';
import type { Lead, Product, Quote } from '../src/types';

const lead = (updates: Partial<Lead> = {}): Lead => ({
  id: 'lead', project_name: 'Obra', lead_name: 'Cliente', stage: 'Propuesta', phone: '', category: 'Compra Contenedor',
  last_activity: '2026-12-01T00:00:00Z', sentiment_label: 'Dudoso', main_image_url: '', ...updates,
});
const product = (updates: Partial<Product> = {}): Product => ({
  id: 'p1', product_type: '20 DC', internal_id: 'CE-1', condition: 'Usado', location: 'Patio principal',
  operational_status: 'Disponible', available_for_sale: true, available_for_rent: true, available_for_modification: false,
  created_at: '', updated_at: '', ...updates,
});
const draft = (updates: Partial<CloseDraft> = {}): CloseDraft => ({
  operation: 'rental', regularize: false, keepAssignment: false, productIds: ['p1'], withoutInventory: false, reason: '',
  needsFinancialConfirmation: false, financialConfirmed: false, hasActiveRental: false,
  rental: { customerName: ' Cliente  Uno ', startDate: '2026-12-05', endDate: '2027-06-04', location: '', quoteId: '', amounts: { p1: '4,500' } },
  ...updates,
});

test('cierre: solo venta y renta de contenedor interceptan el paso a Cierre', () => {
  assert.equal(getClosureOperation('Compra Contenedor'), 'sale');
  assert.equal(getClosureOperation('Renta Contenedor'), 'rental');
  assert.equal(getClosureOperation('Renta Oficina 20 ft'), 'rental');
  for (const category of ['Proyecto', '10 ft Modificado', 'Cliente convertido'] as const) {
    assert.equal(getClosureOperation(category), null);
    assert.equal(requiresInventoryClose(lead({ category }), { stage: 'Cierre' }), false);
  }
  assert.equal(requiresInventoryClose(lead(), { stage: 'Cierre' }), true);
  assert.equal(requiresInventoryClose(lead({ stage: 'Cierre' }), { stage: 'Cierre' }), false);
  assert.equal(requiresInventoryClose(lead(), { budget: 10 }), false);
});

test('cierre: elegibilidad por tipo, estado, alternativa comercial y asignación activa', () => {
  const none = new Set<string>();
  assert.equal(isEligibleProduct(product(), 'Compra Contenedor', none), true);
  assert.equal(isEligibleProduct(product({ product_type: 'Oficina' }), 'Compra Contenedor', none), false);
  assert.equal(isEligibleProduct(product({ product_type: 'Oficina' }), 'Renta Oficina 20 ft', none), true);
  assert.equal(isEligibleProduct(product(), 'Renta Oficina 20 ft', none), false);
  for (const operational_status of ['Reservada', 'Rentada', 'Vendido', 'Mantenimiento', 'En retorno'] as const) {
    assert.equal(isEligibleProduct(product({ operational_status }), 'Compra Contenedor', none), false);
  }
  assert.equal(isEligibleProduct(product({ available_for_sale: false }), 'Compra Contenedor', none), false);
  assert.equal(isEligibleProduct(product({ available_for_rent: false }), 'Renta Contenedor', none), false);
  assert.equal(isEligibleProduct(product(), 'Renta Contenedor', new Set(['p1'])), false);
});

test('cierre: no inventa fechas ni importes y exige selección, motivo o pago', () => {
  const base = draft();
  assert.equal(validateCloseDraft(base), null);
  assert.match(validateCloseDraft(draft({ productIds: [] }))!, /al menos un producto/);
  assert.match(validateCloseDraft(draft({ rental: { ...base.rental, startDate: '' } }))!, /fecha de inicio/);
  assert.match(validateCloseDraft(draft({ rental: { ...base.rental, endDate: '' } }))!, /vencimiento/);
  assert.match(validateCloseDraft(draft({ rental: { ...base.rental, endDate: '2026-01-01' } }))!, /anterior/);
  assert.match(validateCloseDraft(draft({ rental: { ...base.rental, amounts: {} } }))!, /renta mensual/);
  assert.equal(validateCloseDraft(draft({ hasActiveRental: true, rental: { ...base.rental, startDate: '' } })), null);
  assert.match(validateCloseDraft(draft({ withoutInventory: true }))!, /requiere al menos un producto/);
  assert.match(validateCloseDraft(draft({ operation: 'sale', withoutInventory: true }))!, /motivo/);
  assert.match(validateCloseDraft(draft({ needsFinancialConfirmation: true }))!, /pago o adelanto/);
});

test('cierre: la solicitud única lleva solo lo que corresponde', () => {
  const request = buildCloseRequest('lead', draft(), { stage: 'Cierre', payment_confirmed: true, last_activity: 'x' });
  assert.deepEqual(request.p_lead_updates, { payment_confirmed: true, last_activity: 'x' });
  assert.equal(request.p_rental!.customer_name, 'Cliente Uno');
  assert.deepEqual(request.p_rental!.items, [{ inventory_product_id: 'p1', subtotal_monthly: 4500 }]);
  assert.equal(buildCloseRequest('lead', draft({ hasActiveRental: true }), {}).p_rental, null);
  const exception = buildCloseRequest('lead', draft({ operation: 'sale', withoutInventory: true, reason: ' A la medida ' }), {});
  assert.deepEqual([exception.p_product_ids, exception.p_rental, exception.p_no_inventory_reason], [[], null, 'A la medida']);
  const keep = buildCloseRequest('lead', draft({ keepAssignment: true }), {});
  assert.deepEqual([keep.p_product_ids, keep.p_rental, keep.p_no_inventory_reason], [[], null, null]);
});

test('cierre: importes, IVA por renglón y prellenado sin ambigüedad', () => {
  assert.equal(parseAmount('$4,500.50'), 4500.5);
  for (const bad of ['', 'abc', '-1', '1.234']) assert.ok(Number.isNaN(parseAmount(bad)));
  assert.deepEqual(rentalTotals([4500, 4500], 0.16), { subtotal: 9000, tax: 1440, total: 10440 });
  assert.deepEqual(rentalTotals([0.1, 0.2], 0.16), { subtotal: 0.3, tax: 0.05, total: 0.35 });
  const quote = (prices: number[]) => ({ items: prices.map(unit_price => ({ kind: 'container', quantity: 1, unit_price })) }) as unknown as Quote;
  assert.equal(uniformMonthlyPrice(quote([4500, 4500])), 4500);
  assert.equal(uniformMonthlyPrice(quote([4500, 5500])), null);
  assert.equal(uniformMonthlyPrice(quote([])), null);
});
