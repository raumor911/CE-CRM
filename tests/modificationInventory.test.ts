import test from 'node:test';
import assert from 'node:assert/strict';
import { isEligibleForModification, modificationBlocker } from '../src/lib/modificationInventory';
import { isEligibleProduct } from '../src/lib/closeOpportunity';
import type { Product } from '../src/types';

const product = (extra: Partial<Product> = {}): Product => ({
  id: 'p1', product_type: '20 DC', internal_id: 'CON-001', condition: 'Usado', location: 'Taller', operational_status: 'Disponible',
  available_for_sale: true, available_for_rent: true, available_for_modification: true, created_at: '', updated_at: '', ...extra,
});
const mine = { id: 'm1', lead_id: 'lead', assigned_at: '', lead: null };
const none = new Set<string>();

test('modificación: requiere anticipo confirmado; no admite rentas ni archivados', () => {
  assert.equal(modificationBlocker({ category: 'Proyecto', payment_confirmed: true }), null);
  assert.equal(modificationBlocker({ category: 'Compra Contenedor', payment_confirmed: true }), null);
  assert.match(modificationBlocker({ category: 'Proyecto', payment_confirmed: false })!, /anticipo/);
  assert.match(modificationBlocker({ category: 'Renta Contenedor', payment_confirmed: true })!, /renta/);
  assert.match(modificationBlocker({ category: 'Proyecto', payment_confirmed: true, is_archived: true })!, /archivado/);
});

test('modificación: elegibilidad por tipo, estado y otros vínculos', () => {
  const ok = (extra: Partial<Product>, sold: ReadonlySet<string> = none) => isEligibleForModification(product(extra), sold);
  assert.equal(ok({}), true);
  assert.equal(ok({ available_for_modification: false }), false);
  assert.equal(ok({ operational_status: 'En modificación', available_for_modification: false }), true);
  assert.equal(ok({ operational_status: 'Vendido' }), false);
  assert.equal(ok({ operational_status: 'Vendido' }, new Set(['p1'])), true);
  assert.equal(ok({ product_type: 'Oficina' }), false);
  assert.equal(ok({ operational_status: 'En modificación', active_modification: mine }), false);
  for (const operational_status of ['Reservada', 'Rentada', 'Mantenimiento'] as const) assert.equal(ok({ operational_status }), false);
});

test('cierre de venta: acepta el contenedor asignado a ese cliente, no el de otro ni en una renta', () => {
  const assigned = product({ operational_status: 'En modificación', active_modification: mine });
  assert.equal(isEligibleProduct(assigned, 'Compra Contenedor', none, 'lead'), true);
  assert.equal(isEligibleProduct(assigned, 'Compra Contenedor', none, 'otro'), false);
  assert.equal(isEligibleProduct(assigned, 'Renta Contenedor', none, 'lead'), false);
  assert.equal(isEligibleProduct(assigned, 'Compra Contenedor', new Set(['p1']), 'lead'), false);
});
