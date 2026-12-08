import { randomUUID } from 'node:crypto';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { analyzePage, assembleDraft, initialContext } from '../../src/pmo/extract';
import { openLocalPdf, type PdfjsLike } from '../../src/pmo/pdfSource';
import type { PageResult } from '../../src/pmo/types';

export const nodePdfjs = pdfjs as unknown as PdfjsLike;

/** Extrae un PDF completo en memoria (sin servidor) y ensambla el borrador. */
export async function extractAll(bytes: Uint8Array) {
  const pdf = await openLocalPdf(nodePdfjs, bytes);
  let ctx = initialContext();
  const pages: PageResult[] = [];
  const t0 = performance.now();
  for (let n = 1; n <= pdf.numPages; n++) {
    const t = performance.now();
    const r = analyzePage(await pdf.readPage(n), ctx);
    r.ms = performance.now() - t;
    ctx = r.checkpoint;
    pages.push(r);
  }
  const totalMs = performance.now() - t0;
  await pdf.destroy();
  const rows = pages.flatMap(p => p.rows.map(r => ({ ...r, page_number: p.page_number })));
  const draft = assembleDraft(pages, rows, { newId: randomUUID, issuer: { companyName: 'Creativos Espacios' } });
  return { pages, draft, totalMs };
}
