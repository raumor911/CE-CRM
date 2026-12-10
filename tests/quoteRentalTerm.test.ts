// Renta por plazo: el cliente da los meses y quiere el costo total (decisión de Raúl del 2026-12-10).
// Contenedores × meses, servicios una sola vez, IVA sobre el subtotal, depósito sin IVA; mensualidades por adelantado.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultTerms } from '../src/config/quoteDefaults';
import { calculateTotals, isValidRentalTerm, rentalTermPlan, toCents, validateQuoteInput } from '../src/lib/quoteMath';
import { buildShareMessage } from '../src/lib/quoteShare';
import { createMemoryQuotesRepo } from '../src/lib/quotesRepoMemory';
import type { CreateQuoteInput, Quote } from '../src/types';
import { nodePdfjs } from './helpers/pmoExtractAll';

// 2 × 20 DC a $3,500 por mes + flete de ida y regreso (4 viajes a $2,000). Depósito: un mes de renta.
const ITEMS = [
  { kind: 'container' as const, quantity: 2, unit_price: 3500 },
  { kind: 'delivery' as const, quantity: 4, unit_price: 2000 },
];

test('plazo: renta × meses, flete una vez, IVA sobre el subtotal y depósito aparte', () => {
  const t = calculateTotals(ITEMS, 0.16, 7000, 6);
  assert.deepEqual(t.lines, [7000, 8000], 'cada renglón conserva cantidad × precio de un mes');
  assert.equal(t.subtotal, 50000); // 7,000 × 6 + 8,000
  assert.equal(t.tax_total, 8000);
  assert.equal(t.total, 58000);
  assert.equal(t.total_with_deposit, 65000);
});

test('sin plazo, la renta mensual calcula igual que antes', () => {
  assert.deepEqual(calculateTotals(ITEMS, 0.16, 7000), calculateTotals(ITEMS.map(({ quantity, unit_price }) => ({ quantity, unit_price })), 0.16, 7000));
  assert.equal(calculateTotals(ITEMS, 0.16, 7000, null).total, 17400);
});

test('calendario: primer pago con logística y depósito, después mensualidades iguales con IVA', () => {
  const t = calculateTotals(ITEMS, 0.16, 7000, 6);
  const plan = rentalTermPlan({ rental_term_months: 6, tax_rate: 0.16, ...t, items: ITEMS })!;
  assert.equal(plan.monthly_rent, 7000);
  assert.equal(plan.monthly_payment, 8120);
  assert.equal(plan.term_rent, 42000);
  assert.equal(plan.first_payment, 24400); // 8,120 del mes 1 + 9,280 de flete con IVA + 7,000 de depósito
  assert.equal(plan.later_payments, 5);
});

test('los pagos suman al centavo el total con depósito aunque el IVA redondee', () => {
  for (const [price, months, deposit] of [[3333.33, 7, 3333.33], [4517.77, 11, 0], [1999.99, 120, 2500], [0.01, 13, 0]] as const) {
    const items = [{ kind: 'container' as const, quantity: 3, unit_price: price }, { kind: 'unloading' as const, quantity: 1, unit_price: 1234.57 }];
    const t = calculateTotals(items, 0.16, deposit, months);
    const plan = rentalTermPlan({ rental_term_months: months, tax_rate: 0.16, ...t, items })!;
    assert.equal(toCents(plan.first_payment) + toCents(plan.monthly_payment) * plan.later_payments, toCents(t.total_with_deposit), `${price} × ${months}`);
    assert.ok(Math.abs(toCents(plan.first_payment) - (toCents(plan.monthly_payment) + toCents(1234.57 * 1.16) + toCents(deposit))) <= months, 'el redondeo absorbido es de centavos');
  }
});

test('plazo de un mes: un solo pago por el total con depósito; renta mensual: sin calendario', () => {
  const t = calculateTotals(ITEMS, 0.16, 7000, 1);
  const plan = rentalTermPlan({ rental_term_months: 1, tax_rate: 0.16, ...t, items: ITEMS })!;
  assert.deepEqual([plan.first_payment, plan.later_payments], [t.total_with_deposit, 0]);
  assert.equal(rentalTermPlan({ rental_term_months: null, tax_rate: 0.16, ...t, items: ITEMS }), null);
});

const input = (patch: Partial<CreateQuoteInput> = {}): CreateQuoteInput => ({
  lead_id: 'lead-1', quote_type: 'rental', customer_name: 'Cliente Prueba', issued_on: '2026-12-10', validity_days: 5, tax_rate: 0.16,
  security_deposit: 7000, terms: [], seller_name: 'Vendedor Demo', rental_term_months: 6,
  items: [
    { kind: 'container', description: '20 DC usado', detail: null, quantity: 2, unit_price: 3500, unit_price_usd: null, specs: null, photo_url: null },
    { kind: 'delivery', description: 'Flete ida y regreso', detail: null, quantity: 4, unit_price: 2000, unit_price_usd: null, specs: null, photo_url: null },
  ],
  ...patch,
});

test('validación del plazo: meses enteros de 1 a 120 y solo en renta', () => {
  for (const ok of [1, 6, 120]) assert.deepEqual(validateQuoteInput(input({ rental_term_months: ok })), [], String(ok));
  for (const bad of [0, 121, 1.5, -3, Number.NaN]) {
    assert.ok(validateQuoteInput(input({ rental_term_months: bad })).some(e => e.includes('entre 1 y 120')), String(bad));
    assert.equal(isValidRentalTerm(bad), false);
  }
  assert.ok(validateQuoteInput(input({ quote_type: 'sale', security_deposit: null })).some(e => e.includes('solo aplica a cotizaciones de renta')));
  assert.deepEqual(validateQuoteInput(input({ rental_term_months: null })), []);
});

test('términos por defecto: con plazo, mensualidades por adelantado; sin plazo, el texto de siempre', () => {
  const withTerm = defaultTerms('rental', 5, null, 6);
  assert.ok(withTerm.some(t => t.startsWith('Plazo de renta de 6 meses. Cada mensualidad se paga por adelantado')));
  assert.ok(!withTerm.includes('Pago por adelantado del 100 %.'));
  assert.ok(defaultTerms('rental', 5, null, 1).some(t => t.startsWith('Plazo de renta de 1 mes.')));
  assert.deepEqual(defaultTerms('rental', 5, null), defaultTerms('rental', 5, null, null));
  assert.ok(defaultTerms('rental', 5, null).includes('Pago por adelantado del 100 %.'));
});

test('repositorio de prueba: guarda el plazo, calcula como el servidor y lo conserva al editar', async () => {
  const repo = createMemoryQuotesRepo();
  const q = await repo.createQuote(input());
  assert.deepEqual([q.rental_term_months, q.subtotal, q.total, q.total_with_deposit], [6, 50000, 58000, 65000]);
  assert.deepEqual(q.items.map(i => i.line_subtotal), [7000, 8000]);
  const edited = await repo.updateQuote(q.id, q.updated_at, input({ rental_term_months: 12 }));
  assert.deepEqual([edited.folio, edited.rental_term_months, edited.total], [q.folio, 12, 106720]); // (7,000 × 12 + 8,000) × 1.16
  const monthly = await repo.updateQuote(edited.id, edited.updated_at, input({ rental_term_months: null }));
  assert.deepEqual([monthly.rental_term_months, monthly.total], [null, 17400]);
  const sale = await repo.createQuote(input({ quote_type: 'sale', security_deposit: null, rental_term_months: 6 }));
  assert.equal(sale.rental_term_months, null, 'una venta nunca guarda plazo');
});

test('mensaje para compartir: plazo, total del plazo y pagos', async () => {
  const repo = createMemoryQuotesRepo();
  const msg = buildShareMessage(await repo.createQuote(input()));
  assert.match(msg, /Plazo de renta: 6 meses\./);
  assert.match(msg, /Total con depósito en garantía por el plazo: \$65,000\.00 MXN/);
  assert.match(msg, /Primer pago: \$24,400\.00 MXN; después, \$8,120\.00 MXN por mes con IVA\./);
  const monthly = buildShareMessage(await repo.createQuote(input({ rental_term_months: null })));
  assert.doesNotMatch(monthly, /Plazo|Primer pago/);
});

test('PDF de renta por plazo: plazo, renta × meses, total del plazo y calendario; la mensual no cambia', async () => {
  // QuoteDocument arma las rutas de fuentes y logo con window.location.origin: en Node apuntan a public/.
  (globalThis as { window?: unknown }).window = { location: { origin: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public') } };
  const [{ renderToBuffer }, { createElement }, { QuoteDocument }] = await Promise.all([
    import('@react-pdf/renderer'), import('react'), import('../src/components/quotes/QuoteDocument'),
  ]);
  const text = async (quote: Quote) => {
    const bytes = new Uint8Array(await renderToBuffer(createElement(QuoteDocument, { quote }) as never));
    const doc = await nodePdfjs.getDocument({ data: bytes }).promise;
    const parts: string[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const c = await (await doc.getPage(p)).getTextContent();
      parts.push(c.items.map(i => ('str' in i ? i.str : '')).join(' '));
    }
    return parts.join('\n').replace(/\s+/g, ' ');
  };
  const repo = createMemoryQuotesRepo();
  const term = await text(await repo.createQuote(input({ terms: defaultTerms('rental', 5, null, 6) })));
  for (const s of ['Plazo de renta', '6 meses', 'Renta de los equipos por el plazo', '$7,000.00 por mes × 6 meses', '$42,000.00',
    'Total del plazo MXN', '$58,000.00', 'Total con depósito', '$65,000.00', 'Primer pago (mes 1, logística y depósito)', '$24,400.00',
    'Meses 2 a 6, cada uno con IVA', '$8,120.00', 'total del plazo con depósito', 'Sesenta y cinco mil pesos 00/100 M.N.']) {
    assert.ok(term.includes(s), `falta «${s}» en el PDF`);
  }
  const monthly = await text(await repo.createQuote(input({ rental_term_months: null })));
  for (const s of ['Total MXN', '$17,400.00', 'Total con depósito', '$24,400.00']) assert.ok(monthly.includes(s), `falta «${s}» en el PDF mensual`);
  for (const s of ['Plazo de renta', 'Total del plazo', 'Primer pago']) assert.ok(!monthly.includes(s), `sobra «${s}» en el PDF mensual`);
});
