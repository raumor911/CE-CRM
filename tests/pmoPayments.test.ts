// Condiciones de pago en el PDF: los importes salen del total vigente y de los porcentajes, repartidos al centavo.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderPmoPdf } from '../src/pmo/pdf/renderPmo';
import { splitByPercent } from '../src/pmo/money';
import type { VersionJson } from '../src/pmo/types';
import { nodePdfjs } from './helpers/pmoExtractAll';

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const TOTAL = '1074730819'; // ET ejemplo 1: $10,747,308.19

const version = (payments: Array<[string, string]>): VersionJson => ({
  id: 'v', quote_id: 'q', lead_id: 'l', seq: 1, revision: 1, status: 'emitida', folio: 'PMO-000001', import_id: null, run_id: null,
  based_on_version_id: null, lock_version: 1, issuer: {}, client: { name: 'Cliente Uno' }, project: { name: 'Módulos para aulas' },
  architect: { name: 'Arquitecto Ejemplo' }, scope: '', notes: [], payments: payments.map(([pct, label]) => ({ pct, label })),
  conditions: {}, issue_date: '2026-12-08', printed: {}, tax_rate: '0.16', adjustment_cents: '-1', adjustment_reason: 'Redondeo',
  items_subtotal_cents: '926492086', approved_subtotal_cents: '926492085', tax_cents: '148238734', total_cents: TOTAL, incidents: [],
  open_blockers: 0, template_id: 'pmo-quote-v1', pdf_path: null, pdf_sha256: null, pdf_bytes: null, issued_at: '2026-12-08T18:00:00Z',
  completed_at: null, created_at: '2026-12-08T18:00:00Z', updated_at: '2026-12-08T18:00:00Z',
  items: [{ id: 'i', position: 1, chapter: 'OBRA', item_key: 'A.01', description: 'Partida', unit: 'lote', quantity: '1', unit_price: '9264920.86',
    source_amount_cents: '926492086', is_global: false, global_amount_cents: null, approved_amount_cents: '926492086', status: 'incluida',
    origin: 'extraida', page: 1, evidence: [], incidents: [], extracted: {}, manual_reason: null, sources: [] }],
} as unknown as VersionJson);

async function pdfText(v: VersionJson): Promise<string> {
  const bytes = await renderPmoPdf(v, { resolveAsset: p => path.join(PUBLIC, p) });
  const doc = await nodePdfjs.getDocument({ data: bytes.slice() }).promise;
  const out: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) out.push(((await (await doc.getPage(n)).getTextContent()).items as Array<{ str: string }>).map(i => i.str).join(' '));
  return out.join(' ').replace(/\s+/g, ' ');
}

test('reparto exacto: la suma de los pagos es el total y cada pago queda a un centavo de su porcentaje', () => {
  for (const pcts of [['50', '30', '20'], ['40', '30', '30'], ['33.33', '33.33', '33.34'], ['12.5', '87.5']]) {
    const parts = splitByPercent(BigInt(TOTAL), pcts);
    assert.equal(parts.reduce((a, b) => a + b, 0n), BigInt(TOTAL), pcts.join('/'));
    parts.forEach((p, i) => assert.ok(Math.abs(Number(p) - Number(TOTAL) * Number(pcts[i]) / 100) <= 1, `${pcts.join('/')} pago ${i + 1}`));
  }
});

test('PDF: de 50/30/20 a 40/30/30 los importes de pago se recalculan desde el total', async () => {
  const a = await pdfText(version([['50', 'anticipo'], ['30', 'contra avance'], ['20', 'finiquito']]));
  for (const s of ['50 % anticipo $5,373,654.10', '30 % contra avance $3,224,192.46', '20 % finiquito $2,149,461.63', '$10,747,308.19']) {
    assert.ok(a.includes(s), `50/30/20 contiene «${s}»`);
  }
  const b = await pdfText(version([['40', 'anticipo'], ['30', 'contra avance'], ['30', 'finiquito']]));
  for (const s of ['40 % anticipo $4,298,923.28', '30 % contra avance $3,224,192.46', '30 % finiquito $3,224,192.45', '$10,747,308.19']) {
    assert.ok(b.includes(s), `40/30/30 contiene «${s}»`);
  }
  for (const t of [a, b]) {
    assert.ok(!t.includes('Ajuste de conciliación') && !t.includes('Atención a clientes') && !t.includes('Suma de partidas') && !t.includes('BORRADOR'), 'sin líneas retiradas ni marca');
  }
});
