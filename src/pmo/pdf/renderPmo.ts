import { createElement } from 'react';
import type { VersionJson } from '../types';

/**
 * Genera el PDF de una versión. En el navegador sirve para la vista previa con marca «BORRADOR» (no se sube a ningún
 * lado); el PDF oficial lo produce el renderizador de confianza con la versión congelada en el servidor.
 */
export async function renderPmoPdf(version: VersionJson, opts: { draft?: boolean; resolveAsset: (p: string) => string }): Promise<Uint8Array> {
  const [rp, { PmoQuoteDocument, registerPmoFonts }] = await Promise.all([
    import('@react-pdf/renderer'),
    import('./PmoQuoteDocument'),
  ]);
  registerPmoFonts(opts.resolveAsset);
  const el = createElement(PmoQuoteDocument, { version, draft: opts.draft, resolveAsset: opts.resolveAsset });
  if (typeof window === 'undefined') {
    const buf = await (rp as unknown as { renderToBuffer(e: unknown): Promise<Uint8Array> }).renderToBuffer(el);
    return new Uint8Array(buf);
  }
  const blob = await rp.pdf(el as Parameters<typeof rp.pdf>[0]).toBlob();
  return new Uint8Array(await blob.arrayBuffer());
}

/** Rutas de /public servidas por la app en el navegador. */
export const browserAsset = (p: string) => (/^(https?:|data:|blob:)/.test(p) ? p : `${window.location.origin}${p}`);
