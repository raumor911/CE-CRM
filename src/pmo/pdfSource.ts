/**
 * Lectura local del PDF original con pdf.js. Los bytes viven solo en memoria del navegador (o del proceso de prueba):
 * no se suben, no se guardan en Storage, IndexedDB, caché ni registros. Al terminar se llama destroy().
 */
import type { PageInput, Token } from './types';

/* Tipos mínimos de pdf.js que usa el adaptador (sirven para la compilación del navegador y para Node). */
interface PdfTextItem { str: string; transform: number[]; width: number; height: number }
interface PdfViewport { width: number; height: number; transform: number[] }
interface PdfPage {
  rotate: number;
  getViewport(o: { scale: number; rotation?: number }): PdfViewport;
  getTextContent(): Promise<{ items: Array<PdfTextItem | { type: string }> }>;
  getOperatorList(): Promise<{ fnArray: number[] }>;
  render(o: { canvasContext: CanvasRenderingContext2D; canvas: HTMLCanvasElement; viewport: PdfViewport }): { promise: Promise<void>; cancel(): void };
  cleanup(): void;
}
interface PdfDocumentProxy { numPages: number; getPage(n: number): Promise<PdfPage> }
export interface PdfjsLike {
  getDocument(src: Record<string, unknown>): { promise: Promise<PdfDocumentProxy>; destroy?: () => Promise<void> };
  OPS: Record<string, number>;
  Util: { transform(a: number[], b: number[]): number[] };
}

export type PdfOpenError = 'pdf_protegido' | 'pdf_corrupto' | 'no_es_pdf';
export class PdfOpenFailure extends Error {
  constructor(public code: PdfOpenError, message: string) { super(message); }
}

export interface LocalPdf {
  numPages: number;
  readPage(n: number): Promise<PageInput>;
  /** Pinta la página en un canvas para la revisión. Solo navegador. */
  renderPage(n: number, canvas: HTMLCanvasElement, scale: number): Promise<{ width: number; height: number }>;
  destroy(): Promise<void>;
}

export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', view as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function looksLikePdf(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.subarray(0, Math.min(1024, bytes.length)));
  return head.includes('%PDF-');
}

const snap = (deg: number) => ((Math.round(deg / 90) * 90) % 360 + 360) % 360;

export async function openLocalPdf(lib: PdfjsLike, bytes: Uint8Array): Promise<LocalPdf> {
  if (!looksLikePdf(bytes)) throw new PdfOpenFailure('no_es_pdf', 'El archivo no es un PDF.');
  // Copia: pdf.js transfiere el búfer a su worker y lo vaciaría para la huella o la revisión.
  const task = lib.getDocument({
    data: bytes.slice(), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, stopAtErrors: false,
    disableAutoFetch: true, disableStream: true, enableXfa: false,
  });
  let doc: PdfDocumentProxy;
  try {
    doc = await task.promise;
  } catch (e) {
    const name = (e as { name?: string })?.name ?? '';
    if (name === 'PasswordException') throw new PdfOpenFailure('pdf_protegido', 'El PDF está protegido con contraseña.');
    throw new PdfOpenFailure('pdf_corrupto', 'El PDF está dañado o no se puede abrir.');
  }
  const imageOps = new Set([lib.OPS.paintImageXObject, lib.OPS.paintInlineImageXObject, lib.OPS.paintImageMaskXObject].filter(v => v != null));

  return {
    numPages: doc.numPages,
    async readPage(n) {
      const page = await doc.getPage(n);
      try {
        const vp = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        const raw: Array<{ s: string; x: number; y: number; w: number; h: number; angle: number }> = [];
        for (const it of content.items) {
          if (!('str' in it) || !it.str || !it.str.trim()) continue;
          const m = lib.Util.transform(vp.transform, it.transform);
          const fh = Math.hypot(m[2], m[3]) || it.height || 1;
          const angle = snap((Math.atan2(m[1], m[0]) * 180) / Math.PI);
          raw.push({ s: it.str, x: m[4], y: m[5], w: Math.abs(it.width), h: fh, angle });
        }
        // Lectura dominante: si casi todo el texto corre girado (página escaneada de lado sin /Rotate), se gira el marco.
        const counts = new Map<number, number>();
        for (const t of raw) counts.set(t.angle, (counts.get(t.angle) ?? 0) + t.s.length);
        const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
        let W = vp.width, H = vp.height;
        if (dominant === 90 || dominant === 270) [W, H] = [H, W];
        const tokens: Token[] = [];
        let rotated = 0;
        for (const t of raw) {
          if (t.angle !== dominant) { rotated++; continue; }
          let x = t.x, base = t.y;
          if (dominant === 90) { x = t.y; base = vp.width - t.x; }
          else if (dominant === 180) { x = vp.width - t.x; base = vp.height - t.y; }
          else if (dominant === 270) { x = vp.height - t.y; base = t.x; }
          tokens.push({ s: t.s, x: round1(x), y: round1(base - t.h), w: round1(t.w), h: round1(t.h) });
        }
        let hasImages = false;
        if (!tokens.length) {
          const ops = await page.getOperatorList();
          hasImages = ops.fnArray.some(f => imageOps.has(f));
        }
        return { pageNumber: n, width: round1(W), height: round1(H), rotation: snap(page.rotate + dominant), tokens, hasImages, rotatedTokens: rotated };
      } finally {
        page.cleanup();
      }
    },
    async renderPage(n, canvas, scale) {
      const page = await doc.getPage(n);
      const vp = page.getViewport({ scale });
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas no disponible');
      await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
      return { width: vp.width, height: vp.height };
    },
    async destroy() {
      // pdf.js 6 cierra el documento desde su tarea de carga.
      await (task.destroy ? task.destroy() : (doc as unknown as { cleanup?: () => Promise<void> }).cleanup?.())?.catch?.(() => {});
    },
  };
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/** Carga pdf.js en el navegador con su worker empaquetado (sin CDN ni recursos externos). */
export async function loadBrowserPdfjs(): Promise<PdfjsLike> {
  const [lib, worker] = await Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]);
  (lib as unknown as { GlobalWorkerOptions: { workerSrc: string } }).GlobalWorkerOptions.workerSrc = (worker as { default: string }).default;
  return lib as unknown as PdfjsLike;
}
