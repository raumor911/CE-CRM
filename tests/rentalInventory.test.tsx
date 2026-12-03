import React from 'react';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  attachInventoryLinks, containerErrorMessage, containerTotals, isEligibleForActiveRental, itemDeleteErrorMessage,
  keepInventoryLinks, productLineDescription, quotePrefill, rentalProductTypes, searchProducts, UNVERIFIED_MESSAGE,
  validateContainerDraft,
} from '../src/lib/rentalInventory';
import { RentalFormModal } from '../src/components/modals/RentalFormModal';
import type { Product, Quote, Rental, RentalItem } from '../src/types';

const product = (updates: Partial<Product> = {}): Product => ({
  id: 'p1', product_type: '20 DC', internal_id: 'CE-1', condition: 'Usado', location: 'Patio principal',
  operational_status: 'Disponible', available_for_sale: true, available_for_rent: true, available_for_modification: false,
  created_at: '', updated_at: '', ...updates,
});
const item = (updates: Partial<RentalItem> = {}): RentalItem => ({
  id: 'i1', rental_id: 'r1', equipment_description: '20 DC usado · CE-1', quantity: 1, subtotal_monthly: 4500,
  tax_monthly: 720, monthly_total: 5220, return_freight_cost: 0, notes: null, source_row_number: null,
  created_at: '', updated_at: '', ...updates,
});
const quote = (folio: string, ...prices: number[]): Quote => ({
  folio, items: prices.map(unit_price => ({ kind: 'container', unit_price, quantity: 1 })),
} as unknown as Quote);

test('contenedor en renta: elegibilidad por estado, alternativa de renta, asignación y compatibilidad', () => {
  const none = new Set<string>();
  assert.equal(isEligibleForActiveRental(product(), null, none), true);
  // Sin oportunidad ligada no se restringe el tipo.
  assert.equal(isEligibleForActiveRental(product({ product_type: 'Oficina' }), null, none), true);
  assert.equal(isEligibleForActiveRental(product({ product_type: 'Oficina' }), 'Renta Contenedor', none), false);
  assert.equal(isEligibleForActiveRental(product({ product_type: 'Oficina' }), 'Renta Oficina 20 ft', none), true);
  assert.equal(isEligibleForActiveRental(product(), 'Renta Oficina 20 ft', none), false);
  assert.equal(rentalProductTypes('Proyecto'), null);
  for (const operational_status of ['Reservada', 'Rentada', 'Vendido', 'En retorno'] as const) {
    assert.equal(isEligibleForActiveRental(product({ operational_status }), null, none), false);
  }
  assert.equal(isEligibleForActiveRental(product({ available_for_rent: false }), null, none), false);
  assert.equal(isEligibleForActiveRental(product(), null, new Set(['p1'])), false);
});

test('contenedor en renta: búsqueda y descripción derivada del inventario', () => {
  const list = [product({ physical_number: 'MSKU 123' }), product({ id: 'p2', internal_id: 'CE-2', product_type: '40 HC' })];
  assert.deepEqual(searchProducts(list, 'msku').map(p => p.id), ['p1']);
  assert.deepEqual(searchProducts(list, '40 hc patio').map(p => p.id), ['p2']);
  assert.equal(searchProducts(list, '').length, 2);
  assert.equal(productLineDescription(list[0]), '20 DC usado · CE-1 · No. físico MSKU 123');
  assert.equal(productLineDescription(list[1]), '40 HC usado · CE-2');
});

test('contenedor en renta: solo prellena un precio único y exige confirmarlo', () => {
  assert.deepEqual(quotePrefill([quote('A', 4500, 4500), quote('B', 4500)]), { amount: 4500, folios: ['A', 'B'], excluded: [] });
  const withServices = { folio: 'C', items: [
    { kind: 'container', unit_price: 4500, quantity: 1 },
    { kind: 'delivery', unit_price: 4500, quantity: 2, description: 'Logística de entrega y regreso' },
    { kind: 'loading', unit_price: 1400, quantity: 1, description: 'Maniobras de carga al camión' },
  ] } as unknown as Quote;
  assert.deepEqual(quotePrefill([withServices]),
    { amount: 4500, folios: ['C'], excluded: ['Logística de entrega y regreso', 'Maniobras de carga al camión'] });
  assert.equal(quotePrefill([]), null);
  assert.equal(quotePrefill([quote('A', 4500, 6000)]), null);
  assert.equal(quotePrefill([quote('A', 4500), quote('B', 4800)]), null);
  assert.equal(quotePrefill([quote('A', 4500), quote('B')]), null);

  const draft = { productId: 'p1', amount: '4500', fromQuote: true, quoteConfirmed: false };
  assert.match(validateContainerDraft(draft)!, /Confirma/);
  assert.equal(validateContainerDraft({ ...draft, quoteConfirmed: true }), null);
  assert.equal(validateContainerDraft({ ...draft, fromQuote: false }), null);
  assert.match(validateContainerDraft({ ...draft, productId: null })!, /Selecciona/);
  for (const amount of ['', '0', '-5', 'abc', '10.005']) {
    assert.match(validateContainerDraft({ ...draft, fromQuote: false, amount })!, /renta mensual/);
  }
});

test('contenedor en renta: IVA por renglón y aviso si el total guardado no cuadra', () => {
  const totals = containerTotals(5220, [item()], 1000.03);
  assert.deepEqual(totals.line, { subtotal: 1000.03, tax: 160, total: 1160.03 });
  assert.equal(totals.next, 6380.03);
  assert.equal(totals.headerMismatch, false);
  assert.equal(containerTotals(9000, [], 100).headerMismatch, true);
});

test('contenedor en renta: el vínculo se adjunta por renglón y se conserva al guardar', () => {
  const linked = attachInventoryLinks([item(), item({ id: 'i2' })],
    [{ id: 'a1', rental_item_id: 'i1', inventory_product_id: 'p1', released_at: null, product: { internal_id: 'CE-1' } }]);
  assert.equal(linked[0].inventory_link?.internal_id, 'CE-1');
  assert.equal(linked[1].inventory_link, null);
  assert.equal(keepInventoryLinks([item(), item({ id: 'i3' })], linked)[0].inventory_link?.assignment_id, 'a1');
});

test('contenedor en renta: mensajes distinguen reglas, permisos y resultado sin verificar', () => {
  assert.equal(containerErrorMessage({ code: 'P0001', message: 'La renta no está disponible' }), 'La renta no está disponible');
  assert.match(containerErrorMessage({ code: '42501', message: 'permission denied' }), /permiso/);
  assert.match(containerErrorMessage({ code: '23505' }), /asignación activa/);
  assert.match(containerErrorMessage({ code: 'PGRST202' }), /activado/);
  assert.match(containerErrorMessage({ code: '23514', message: 'check' }), /No se guardó/);
  assert.equal(containerErrorMessage({ code: '', message: 'TypeError: Failed to fetch' }), UNVERIFIED_MESSAGE);
  assert.match(itemDeleteErrorMessage({ code: '23503', message: 'violates foreign key' }), /Inventario/);
});

test('editor de contrato: el renglón ligado bloquea descripción, cantidad y eliminación', () => {
  const rental = { id: 'r1', customer_name: 'Cliente', start_date: '2026-12-01', contractual_end_date: '2027-06-01' } as Rental;
  const render = (items: RentalItem[]) => renderToStaticMarkup(
    <RentalFormModal isOpen onClose={() => {}} onSubmit={async () => {}} existingRentals={[rental]} initialData={rental} initialItems={items} />,
  );
  const link = { assignment_id: 'a1', inventory_product_id: 'p1', internal_id: 'CE-1', released_at: null };
  const html = render([item({ inventory_link: link }), item({ id: 'i2', equipment_description: 'Flete' })]);
  assert.match(html, /Inventario: (<!-- -->)?CE-1/);
  assert.equal((html.match(/disabled=""/g) || []).length, 3); // descripción, cantidad y bote del renglón ligado
  assert.equal((render([item(), item({ id: 'i2' })]).match(/disabled=""/g) || []).length, 0);
});

test('migración: el cierre redefinido solo añade el vínculo y la reversión restaura el original', () => {
  const read = (file: string) => fs.readFileSync(new URL(`../supabase/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const closeFunction = (sql: string) => {
    const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.close_lead_with_inventory(');
    return sql.slice(start, sql.indexOf('END $$;', start));
  };
  const original = closeFunction(read('migrations/20261202000000_close_lead_with_inventory.sql'));
  const linked = closeFunction(read('migrations/20261202010000_add_container_to_active_rental.sql'));
  assert.equal(closeFunction(read('rollbacks/20261202010000_drop_add_container_to_active_rental.sql')), original);

  const before = new Set(original.split('\n'));
  const after = new Set(linked.split('\n'));
  const removed = original.split('\n').filter(line => !after.has(line)).map(line => line.trim());
  const added = linked.split('\n').filter(line => !before.has(line)).map(line => line.trim());
  assert.equal(removed.length, 3);
  assert.ok(added.every(line => /v_item_id|v_item_ids|rental_item_id|el vínculo queda en NULL|v_amount \+ v_tax\)$/.test(line)), added.join('\n'));
});
