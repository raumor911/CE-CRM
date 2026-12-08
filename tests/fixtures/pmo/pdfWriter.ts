/**
 * Escritor mínimo de PDF para fixtures sintéticos: texto en coordenadas (origen arriba a la izquierda, como se lee),
 * Helvetica estándar con WinAnsi (acentos), páginas con /Rotate, páginas de solo imagen (escaneo), cifrado y dañado.
 * No usa datos reales: cada fixture se genera en la prueba.
 */
export interface TextOp { x: number; y: number; size: number; text: string; bold?: boolean }
export interface PageSpec {
  texts?: TextOp[];
  /** Página apaisada: se guarda vertical con /Rotate 90 y el texto se dibuja girado para leerse derecho. */
  rotate90?: boolean;
  /** Solo una imagen, sin texto (escaneo). */
  scan?: boolean;
}

const W = 612, H = 792;

const winAnsi = (s: string): string => {
  let out = '';
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    let b: number;
    if (code < 128) b = code;
    else if (code >= 160 && code <= 255) b = code;
    else if (ch === '•') b = 149;
    else if (ch === '–') b = 150;
    else if (ch === '—') b = 151;
    else b = 63; // ?
    const c = String.fromCharCode(b);
    out += c === '(' || c === ')' || c === '\\' ? `\\${c}` : b >= 128 ? `\\${b.toString(8).padStart(3, '0')}` : c;
  }
  return out;
};

export function buildPdf(pages: PageSpec[], opts: { encrypt?: boolean } = {}): Uint8Array {
  const objs: string[] = [];
  const add = (body: string) => { objs.push(body); return objs.length; };
  const fontR = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fontB = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const imgData = 'ffeeddccbbaa99887766554433221100';
  const img = add(`<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${imgData.length + 1} >>\nstream\n${imgData}>\nendstream`);
  const pagesId = objs.length + 1 + pages.length * 2; // se reserva después
  const pageIds: number[] = [];
  for (const p of pages) {
    let content = '';
    if (p.scan) content = 'q 512 0 0 692 50 50 cm /Im1 Do Q\n';
    for (const t of p.texts ?? []) {
      const font = t.bold ? '/F2' : '/F1';
      if (p.rotate90) {
        // Pantalla (X, Y desde arriba) en página girada 90°: X = uy, Y = ux. Texto derecho: matriz [0 1 -1 0 ux uy].
        const baseY = t.y + t.size * 0.8;
        content += `BT ${font} ${t.size} Tf 0 1 -1 0 ${baseY.toFixed(2)} ${t.x.toFixed(2)} Tm (${winAnsi(t.text)}) Tj ET\n`;
      } else {
        const baseline = H - (t.y + t.size * 0.8);
        content += `BT ${font} ${t.size} Tf 1 0 0 1 ${t.x.toFixed(2)} ${baseline.toFixed(2)} Tm (${winAnsi(t.text)}) Tj ET\n`;
      }
    }
    const contentId = add(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`);
    const pageId = add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${W} ${H}]${p.rotate90 ? ' /Rotate 90' : ''} /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontR} 0 R /F2 ${fontB} 0 R >> /XObject << /Im1 ${img} 0 R >> >> >>`);
    pageIds.push(pageId);
  }
  const realPages = add(`<< /Type /Pages /Kids [${pageIds.map(i => `${i} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  if (realPages !== pagesId) throw new Error('referencia de /Pages desalineada');
  const catalog = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  let encryptRef = '';
  if (opts.encrypt) {
    const hex = 'a1'.repeat(32);
    const enc = add(`<< /Filter /Standard /V 1 /R 2 /O <${hex}> /U <${'b2'.repeat(32)}> /P -4 >>`);
    encryptRef = ` /Encrypt ${enc} 0 R /ID [<${'c3'.repeat(16)}> <${'c3'.repeat(16)}>]`;
  }
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R${encryptRef} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

export function corruptPdf(): Uint8Array {
  const junk = Buffer.alloc(4096);
  for (let i = 0; i < junk.length; i++) junk[i] = (i * 7919) % 251;
  return new Uint8Array(Buffer.concat([Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 9 0 R'), junk]));
}
