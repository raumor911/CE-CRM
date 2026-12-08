import assert from 'node:assert/strict';
import test from 'node:test';
import { exampleAulas, exampleSalaEspera, longEstimate } from './fixtures/pmo/fixtures';
import { buildPdf, corruptPdf } from './fixtures/pmo/pdfWriter';
import { extractAll, nodePdfjs } from './helpers/pmoExtractAll';
import { associationMismatch, parsePayments, parseSpanishDate } from '../src/pmo/extract';
import { divRound, formatCents, lineCents, normalizeDecimalInput, parseNumberToken, splitByPercent, taxCents } from '../src/pmo/money';
import { openLocalPdf, PdfOpenFailure, sha256Hex } from '../src/pmo/pdfSource';

const sum = (items: Array<{ source_amount_cents: string | null }>) => items.reduce((s, i) => s + BigInt(i.source_amount_cents ?? 0), 0n);

test('ET ejemplo 1 (aulas): 15 partidas en orden, contenedores separados, logística global, conciliación −0.01', async () => {
  const fx = exampleAulas();
  const { pages, draft } = await extractAll(fx.pdf);
  assert.equal(pages.length, 2);
  assert.equal(draft.items.length, 15);
  assert.deepEqual(draft.items.map(i => i.item_key), [null, null, 'CIM. 01', 'H. 01', 'H. 02', 'H. 03', 'MP. 01', 'MP. 02', 'IS. 01', 'IE. 01',
    'AA. 01', 'AC. 01', 'CAN. 01', 'AL. 01', null]);
  assert.match(draft.items[0].description, /USADO/);
  assert.match(draft.items[1].description, /One Trip/);
  assert.deepEqual([draft.items[0].quantity, draft.items[1].quantity], ['8.00', '8.00']);
  const logistics = draft.items[14];
  assert.equal(logistics.chapter, 'LOGÍSTICA');
  assert.deepEqual([logistics.is_global, logistics.global_amount_cents, logistics.quantity], [true, '34160000', null]);
  assert.equal(draft.items[5].quantity, '2.00');
  assert.equal(lineCents('2.00', '105094.02'), 21018804n);
  assert.equal(sum(draft.items), 926492086n); // suma visible 9,264,920.86
  assert.deepEqual(draft.header.printed, { subtotal_cents: '926492085', tax_cents: '148238734', tax_rate: '0.16', total_cents: '1074730819',
    words: 'Diez millones, setecientos cuarenta y siete mil trescientos ocho pesos 19/100 M.N.', source_date: '2026-11-17' });
  assert.deepEqual(draft.header.payments.map(p => p.pct), ['50', '30', '20']);
  // Con ajuste −0.01 el subtotal aprobado reproduce el impreso y el IVA y total también.
  const approved = sum(draft.items) - 1n;
  assert.equal(approved, 926492085n);
  assert.equal(taxCents(approved, '0.16'), 148238734n);
  assert.equal(approved + taxCents(approved, '0.16'), 1074730819n);
  assert.equal(draft.header.client.name, 'Cliente Uno');
  assert.equal(draft.header.client.company, 'Escuela Ejemplo');
  assert.equal(draft.header.project.name, 'ESCUELA EJEMPLO - MODULOS PARA AULAS');
  assert.equal(draft.header.architect.name, 'Arquitecto Ejemplo');
});

test('ET ejemplo 2 (sala de espera): 9 partidas, 3 × 57,000, acabados en dos renglones, logística pendiente en notas, +0.01', async () => {
  const { draft } = await extractAll(exampleSalaEspera().pdf);
  assert.equal(draft.items.length, 9);
  assert.deepEqual([draft.items[0].quantity, draft.items[0].unit_price, draft.items[0].source_amount_cents], ['3.00', '57000.00', '17100000']);
  assert.deepEqual(draft.items.filter(i => i.chapter === 'ACABADOS').map(i => i.item_key), ['AC. 01', 'AC. 02']);
  assert.ok(!draft.items.some(i => /LOG[IÍ]STICA/i.test(i.chapter ?? '')), 'la logística no es partida');
  assert.ok(draft.header.conditions.exclusions?.some(e => /pendiente el costo por transporte/.test(e)));
  assert.equal(sum(draft.items), 48014725n);
  const approved = sum(draft.items) + 1n;
  assert.deepEqual([approved, taxCents(approved, '0.16'), approved + taxCents(approved, '0.16')], [48014726n, 7682356n, 55697082n]);
  assert.match(draft.items[1].description, /elementos de carga\.$/, 'la descripción de H. 01 no se mezcla con H. 02');
  assert.match(draft.items[2].description, /^Trabajos adicionales/);
});

test('51 páginas: giradas, encabezado distinto, anexo, escaneos intercalados, arrastres, capítulos repetidos y continuaciones', async () => {
  const fx = longEstimate({ pages: 51, rotateEvery: 17, scanEvery: 25, annexAt: [40], altHeaderFrom: 30, carry: true });
  const { pages, draft } = await extractAll(fx.pdf);
  assert.equal(pages.length, 51);
  assert.deepEqual(pages.filter(p => p.classification === 'escaneo').map(p => [p.page_number, p.status]), [[25, 'pendiente_captura'], [50, 'pendiente_captura']]);
  assert.deepEqual(pages.filter(p => p.classification === 'anexo').map(p => p.page_number), [40]);
  assert.equal(pages[16].rotation, 90);
  assert.ok(pages[16].rows.filter(r => r.kind === 'partida').length > 0, 'la página girada se lee');
  assert.equal(draft.items.length, fx.expected.items);
  assert.equal(sum(draft.items), fx.expected.sumCents);
  assert.equal(draft.header.incidents.filter(i => i.type === 'arrastre').length, 0, 'los arrastres impresos cuadran');
  const joined = draft.items.filter(i => /en la página siguiente$/.test(i.description));
  assert.equal(joined.length, fx.expected.continued);
  assert.ok(joined.every(i => i.sources.length === 2 && i.incidents.some(x => x.id === 'union')));
  assert.ok(!draft.items.some(i => /\(CONT\.\)/.test(i.chapter ?? '')), 'el capítulo repetido se normaliza');
});

test('200 páginas y más de 2000 partidas: mismo resultado y tiempo medido', async () => {
  const fx = longEstimate({ pages: 200, seed: 11, rotateEvery: 23, scanEvery: 37, annexAt: [120], altHeaderFrom: 150, carry: true });
  const { pages, draft, totalMs } = await extractAll(fx.pdf);
  assert.equal(pages.length, 200);
  assert.ok(fx.expected.items >= 2000, `fixture con ${fx.expected.items} partidas`);
  assert.equal(draft.items.length, fx.expected.items);
  assert.equal(sum(draft.items), fx.expected.sumCents);
  const worst = Math.max(...pages.map(p => p.ms ?? 0));
  console.log(`  medición 200 págs: ${totalMs.toFixed(0)} ms totales, peor página ${worst.toFixed(1)} ms, ${fx.pdf.byteLength} bytes`);
  assert.ok(worst < 15000);
});

test('archivos inválidos: cifrado, dañado y no PDF', async () => {
  await assert.rejects(openLocalPdf(nodePdfjs, buildPdf([{ texts: [{ x: 50, y: 50, size: 10, text: 'x' }] }], { encrypt: true })),
    (e: unknown) => e instanceof PdfOpenFailure && e.code === 'pdf_protegido');
  await assert.rejects(openLocalPdf(nodePdfjs, corruptPdf()), (e: unknown) => e instanceof PdfOpenFailure && e.code === 'pdf_corrupto');
  await assert.rejects(openLocalPdf(nodePdfjs, new TextEncoder().encode('hola, no soy un PDF')), (e: unknown) => e instanceof PdfOpenFailure && e.code === 'no_es_pdf');
});

test('huella SHA-256 local', async () => {
  assert.equal(await sha256Hex(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('dinero: redondeo a la mitad como PostgreSQL, IVA, reparto exacto y números ambiguos', () => {
  assert.equal(lineCents('3', '0.005'), 2n); // 1.5 centavos → 2
  assert.equal(lineCents('1', '0.004999'), 0n);
  assert.equal(divRound(-15n, 10n), -2n);
  assert.equal(taxCents(48014726n, '0.16'), 7682356n);
  const parts = splitByPercent(1074730819n, ['50', '30', '20']);
  assert.equal(parts.reduce((a, b) => a + b, 0n), 1074730819n);
  assert.deepEqual(parts, [537365410n, 322419246n, 214946163n]);
  assert.deepEqual(parseNumberToken('1,880,273.70', 'mx'), { value: '1880273.70', ambiguous: false });
  assert.deepEqual(parseNumberToken('1.880.273,70', 'eu'), { value: '1880273.70', ambiguous: false });
  assert.equal(parseNumberToken('1,250', null)?.ambiguous, true);
  assert.equal(parseNumberToken('TEL', 'mx'), null);
  assert.equal(normalizeDecimalInput('$ 1,234.5'), '1234.5');
  assert.equal(normalizeDecimalInput('1.2345678'), null);
  assert.equal(formatCents(-1n), '−$0.01');
});

test('pagos, fecha y asociación con el expediente', () => {
  assert.deepEqual(parsePayments('Condiciones de pago: se cubrirá el 50% de anticipo, el 30% contra avance y el 20% para finiquito.'),
    [{ label: 'anticipo', pct: '50' }, { label: 'contra avance', pct: '30' }, { label: 'finiquito', pct: '20' }]);
  assert.equal(parseSpanishDate('17 de Noviembre de 2026'), '2026-11-17');
  assert.equal(associationMismatch({ client: 'Cliente Uno || Escuela Ejemplo', project: 'ESCUELA EJEMPLO - AULAS' }, { lead_name: 'Escuela Ejemplo', project_name: 'Aulas' }), false);
  assert.equal(associationMismatch({ client: 'Otra Empresa', project: 'BODEGA NORTE' }, { lead_name: 'Escuela Ejemplo', project_name: 'Aulas' }), true);
});
