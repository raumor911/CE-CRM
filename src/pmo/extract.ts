/**
 * Lectura de estimaciones de obra a partir del texto posicionado de cada página. No conoce pdf.js ni la red: recibe
 * fragmentos con coordenadas y devuelve las filas de origen que se guardan por página. Todo es determinista para que
 * otra sesión pueda rehacer el borrador desde lo guardado sin el archivo original.
 */
import { decimalToCents, moneyConventions, parseNumberToken, type NumberConvention } from './money';
import {
  EXTRACTOR_VERSION, type ColumnBand, type ColumnId, type Evidence, type ExtractContext, type Incident, type PageClass,
  type PageInput, type PageLine, type PageResult, type Rect, type SourceRow, type Token,
} from './types';

export const initialContext = (): ExtractContext => ({
  columns: null, chapter: null, convention: null, openItem: false, notesStarted: false, version: EXTRACTOR_VERSION,
});

const stripAccents = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const upper = (s: string) => stripAccents(s).toUpperCase();
const compact = (s: string) => upper(s).replace(/[\s.:()]/g, '');
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

const LABELS: Array<[ColumnId, RegExp]> = [
  ['key', /^(CLAVE|CVE|CODIGO|NO|NUM|PARTIDA)$/],
  ['description', /^(DESCRIPCION|CONCEPTO|DESCRIPCIONDELCONCEPTO)$/],
  ['unit', /^(UNIDAD|UND|UM|UNID)$/],
  ['quantity', /^(CANTIDAD|CANT)$/],
  ['unit_price', /^(COSTO|PU|PRECIOUNITARIO|PRECIO|COSTOUNITARIO|PUNITARIO|COSTOUNIT)$/],
  ['amount', /^(IMPORTE|MONTO|TOTAL|IMPORTETOTAL)$/],
];

interface Line { tokens: Token[]; top: number; bottom: number; yc: number; h: number; text: string }

const yc = (t: Token) => t.y + t.h / 2;

export function groupLines(tokens: Token[]): Line[] {
  const sorted = [...tokens].sort((a, b) => yc(a) - yc(b) || a.x - b.x);
  const lines: Line[] = [];
  for (const t of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(yc(t) - last.yc) <= Math.max(2, 0.4 * Math.max(t.h, last.h))) {
      last.tokens.push(t);
      last.top = Math.min(last.top, t.y);
      last.bottom = Math.max(last.bottom, t.y + t.h);
      last.h = Math.max(last.h, t.h);
      last.yc = (last.top + last.bottom) / 2;
    } else lines.push({ tokens: [t], top: t.y, bottom: t.y + t.h, yc: yc(t), h: t.h, text: '' });
  }
  for (const l of lines) {
    l.tokens.sort((a, b) => a.x - b.x);
    l.text = clean(l.tokens.map(t => t.s).join(' '));
  }
  return lines;
}

const labelOf = (t: Token): ColumnId | null => {
  const c = compact(t.s);
  for (const [id, re] of LABELS) if (re.test(c)) return id;
  return null;
};

function headerColumns(line: Line, all: Token[]): ColumnBand[] | null {
  const found = new Map<ColumnId, Token>();
  for (const t of line.tokens) {
    const id = labelOf(t);
    if (id && !found.has(id)) found.set(id, t);
  }
  if (found.size < 3 || !found.has('amount') || !(found.has('description') || found.has('quantity'))) return null;
  const bands: ColumnBand[] = [...found.entries()]
    .map(([id, t]) => ({ id, center: t.x + t.w / 2, left: -Infinity, right: Infinity }))
    .sort((a, b) => a.center - b.center);
  for (let i = 0; i < bands.length - 1; i++) {
    const mid = (bands[i].center + bands[i + 1].center) / 2;
    bands[i].right = mid;
    bands[i + 1].left = mid;
  }
  // Regla del borde izquierdo: la descripción empieza a la izquierda de su título centrado. La frontera entre clave y
  // descripción se toma entre el final del título CLAVE y el borde izquierdo más frecuente del texto de la tabla.
  const key = found.get('key');
  const k = bands.findIndex(b => b.id === 'key');
  if (key && k >= 0 && bands[k + 1]?.id === 'description') {
    const keyRight = key.x + key.w;
    const lefts = new Map<number, number>();
    for (const t of all) if (t.y > line.bottom && t.x > keyRight + 1) {
      const r = Math.round(t.x);
      lefts.set(r, (lefts.get(r) ?? 0) + 1);
    }
    const descLeft = [...lefts.entries()].filter(([x]) => x < bands[k + 1].center)
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
    if (descLeft != null) {
      bands[k].right = (keyRight + descLeft) / 2;
      bands[k + 1].left = bands[k].right;
      bands[k].center = -1; // marca: se asigna por borde izquierdo
    }
  }
  return bands;
}

const columnOf = (t: Token, bands: ColumnBand[]): ColumnId => {
  const keyBand = bands.find(b => b.id === 'key' && b.center === -1);
  if (keyBand) {
    if (t.x < keyBand.right) return 'key';
    const cx = t.x + t.w / 2;
    const b = bands.find(bb => bb.id !== 'key' && cx >= bb.left && cx < bb.right);
    return b ? b.id : 'description';
  }
  const cx = t.x + t.w / 2;
  return (bands.find(b => cx >= b.left && cx < b.right) ?? bands[bands.length - 1]).id;
};

// Etiquetas del membrete en mayúsculas (sensible a mayúsculas: «cliente» dentro de una descripción no cuenta).
const LETTERHEAD = /FECHA:|VENDEDOR|CLIENTE:|E-?MAIL|ELABOR[OÓ]|C O T I Z A C I|COTIZACI[OÓ]N|TEL[:.]|PROYECTO:|Descripci[oó]n:|DESCRIPCI[OÓ]N:/;
// Resumen: la etiqueta va fuera de la columna de descripción, o la descripción es solo la etiqueta.
const SUMMARY_SIDE = /\b(SUB\s*TOTAL|I\.?\s?V\.?\s?A\.?|TOTAL)\b/i;
const SUMMARY_DESC = /^(SUB\s?TOTAL|TOTAL|COSTO TOTAL|GRAN TOTAL|I\.?V\.?A\.?)\b[A-ZÁÉÍÓÚÑ0-9 .,:%()$-]{0,60}$/;
const CARRY = /^(VAN|VIENEN|A LA VUELTA|ACUMULADO|ARRASTRE|SUMA ANTERIOR|PASA A LA HOJA|DE LA HOJA)\b[A-ZÁÉÍÓÚÑ0-9 .,:%()$-]{0,60}$/;
const NOTES = /^(NOTAS?|OBSERVACIONES|CONDICIONES GENERALES)\b/i;
const WORDS = /\/100\b.*M\.?\s?N/i;
const ANNEX = /^ANEXO\b/i;

const isSymbol = (s: string) => /^[^\p{L}\p{N}]+$/u.test(s.trim());

function garbled(tokens: Token[]): boolean {
  const text = tokens.map(t => t.s).join('');
  if (text.length < 20) return false;
  const bad = (text.match(/[\uFFFD\u0000-\u0008\u000E-\u001F\uE000-\uF8FF]/g) ?? []).length;
  return bad / text.length > 0.3;
}

function detectConvention(tokens: Token[], prev: NumberConvention | null): NumberConvention | null {
  if (prev) return prev;
  let mx = 0, eu = 0;
  for (const t of tokens) {
    const c = moneyConventions(t.s);
    if (c.length === 1) c[0] === 'mx' ? mx++ : eu++;
  }
  if (mx && !eu) return 'mx';
  if (eu && !mx) return 'eu';
  return mx > eu * 3 ? 'mx' : eu > mx * 3 ? 'eu' : null;
}

interface LetterValue { field: string; value: string; tokens: Token[] }

function parseLetterhead(lines: Line[], width: number, tableTop: number): LetterValue[] {
  const out: LetterValue[] = [];
  const labelRe: Array<[RegExp, string]> = [
    // Etiquetas en mayúsculas y como palabra completa (frontera Unicode: \b no reconoce «Ó»). «Vendedora» o «Cliente Uno» son valores.
    [/^FECHA(?![\p{L}]):?/u, 'source_date'], [/^VENDEDOR(?![\p{L}]):?/u, 'seller'], [/^TEL(?![\p{L}])[:.]?/u, 'seller_phone'],
    [/^E-?MAIL(?![\p{L}]):?/u, 'email'], [/^ELABOR[OÓ](?![\p{L}])/u, 'architect'], [/^CLIENTE(?![\p{L}]):?/u, 'client'],
    [/^PROYECTO(?![\p{L}]):?/u, 'project'], [/^(DESCRIPCI[OÓ]N|Descripci[oó]n)(?![\p{L}]):?/u, 'scope'],
  ];
  let architectLine = -1, clientLine = -1, clientX = Infinity;
  lines.forEach((line, li) => {
    if (line.top >= tableTop) return;
    const labels: Array<{ t: Token; field: string; rest: string }> = [];
    for (const t of line.tokens) {
      for (const [re, field] of labelRe) {
        const m = t.s.trim().match(re);
        if (m && (field !== 'scope' || /:/.test(t.s))) { labels.push({ t, field, rest: t.s.trim().slice(m[0].length) }); break; }
      }
    }
    labels.forEach((lab, i) => {
      const next = labels[i + 1]?.t.x ?? Infinity;
      // Tolerante a anchos de fuente distintos: basta con que el valor empiece después de la mitad de la etiqueta.
      const right = line.tokens.filter(t => t !== lab.t && t.x >= lab.t.x + lab.t.w * 0.5 && t.x < next && !labels.some(l => l.t === t));
      let value = clean([lab.rest, ...right.map(t => t.s)].join(' ')).replace(/^[:\-–\s]+/, '');
      const tokens = [lab.t, ...right];
      let field = lab.field;
      if (field === 'architect') architectLine = li;
      if (field === 'client') { clientLine = li; clientX = lab.t.x; }
      if (field === 'email') {
        field = clientLine >= 0 && li - clientLine <= 1 && lab.t.x >= clientX - 60 ? 'client_email'
          : architectLine >= 0 && li - architectLine <= 1 && lab.t.x < width * 0.4 ? 'architect_email' : 'seller_email';
      }
      if (field === 'scope') {
        for (let j = li + 1; j < lines.length && lines[j].top < tableTop; j++) {
          const more = lines[j].tokens.filter(t => t.x >= lab.t.x + lab.t.w - 2);
          if (!more.length || lines[j].tokens.some(t => labelRe.some(([re]) => re.test(t.s.trim())))) break;
          value = clean(`${value} ${more.map(t => t.s).join(' ')}`);
          tokens.push(...more);
        }
      }
      if (value) out.push({ field, value, tokens });
    });
  });
  return out;
}

const rectOf = (tokens: Token[], width: number, height: number): Rect => {
  const x0 = Math.min(...tokens.map(t => t.x)), y0 = Math.min(...tokens.map(t => t.y));
  const x1 = Math.max(...tokens.map(t => t.x + t.w)), y1 = Math.max(...tokens.map(t => t.y + t.h));
  const r = (v: number) => Math.round(v * 10000) / 10000;
  return [r(x0 / width), r(y0 / height), r((x1 - x0) / width), r((y1 - y0) / height)];
};

interface Anchor { token: Token; yc: number; lines: Line[]; keys: Token[]; fields: Partial<Record<ColumnId, Token[]>>; top: number; bottom: number }

/** Reparte líneas contiguas entre varias partidas minimizando la distancia de cada grupo a la altura de su importe. */
function splitBlock(lines: Line[], anchors: Anchor[]): Line[][] {
  const n = lines.length, k = anchors.length;
  const cost = (i: number, j: number, a: Anchor) => {
    const top = lines[i].top, bottom = lines[j].bottom;
    return Math.min(Math.abs((top + bottom) / 2 - a.yc), Math.abs(lines[i].yc - a.yc));
  };
  const memo = new Map<string, { c: number; cut: number[] }>();
  const best = (start: number, ai: number): { c: number; cut: number[] } => {
    const key = `${start}:${ai}`;
    const hit = memo.get(key);
    if (hit) return hit;
    let res: { c: number; cut: number[] };
    if (ai === k - 1) res = { c: cost(start, n - 1, anchors[ai]), cut: [] };
    else {
      res = { c: Infinity, cut: [] };
      for (let end = start; end <= n - (k - ai); end++) {
        const rest = best(end + 1, ai + 1);
        const c = cost(start, end, anchors[ai]) + rest.c;
        if (c < res.c) res = { c, cut: [end, ...rest.cut] };
      }
    }
    memo.set(key, res);
    return res;
  };
  if (n < k) return anchors.map((_, i) => (i < n ? [lines[i]] : []));
  const { cut } = best(0, 0);
  const groups: Line[][] = [];
  let s = 0;
  for (const c of cut) { groups.push(lines.slice(s, c + 1)); s = c + 1; }
  groups.push(lines.slice(s));
  return groups;
}

export function analyzePage(input: PageInput, ctxIn: ExtractContext): PageResult {
  const { pageNumber: page, width, height } = input;
  const ctx: ExtractContext = { ...ctxIn, columns: ctxIn.columns ? ctxIn.columns.map(b => ({ ...b })) : null };
  const warnings: string[] = [];
  if (input.rotatedTokens) warnings.push(`${input.rotatedTokens} fragmento(s) de texto girado(s) no se interpretaron.`);
  const tokens = input.tokens.filter(t => t.s.trim() !== '');
  const base = {
    page_number: page, width, height, rotation: input.rotation, warnings, rows: [] as SourceRow[],
  };

  if (tokens.length === 0) {
    const scan = !!input.hasImages;
    return {
      ...base, text: '', blocks: [], method: 'sin_lectura', status: scan ? 'pendiente_captura' : 'guardada',
      classification: scan ? 'escaneo' : 'vacia',
      classification_reason: scan ? 'La página es una imagen sin texto: requiere captura asistida.' : 'Página sin contenido.',
      checkpoint: ctx,
    };
  }
  if (garbled(tokens)) {
    return {
      ...base, text: '', blocks: [], method: 'sin_lectura', status: 'pendiente_captura', classification: 'ilegible',
      classification_reason: 'El texto de la página no se puede leer (codificación dañada).', checkpoint: ctx,
    };
  }

  const lines = groupLines(tokens);
  const r = (ts: Token[]) => rectOf(ts, width, height);
  ctx.convention = detectConvention(tokens, ctx.convention);

  // Zonas: membrete, encabezado de columnas, tabla, resumen y notas.
  let headerLine: Line | null = null;
  for (const l of lines) {
    const cols = headerColumns(l, tokens);
    if (cols) { headerLine = l; ctx.columns = cols; ctx.notesStarted = false; break; }
  }
  const letterLines = lines.filter(l => l.top < height * 0.35 && LETTERHEAD.test(l.text) && (!headerLine || l.top < headerLine.top));
  const letterBottom = letterLines.length ? Math.max(...letterLines.map(l => l.bottom)) : 0;
  const tableTop = headerLine ? headerLine.bottom : letterBottom;
  const notesLine = lines.find(l => l.top >= tableTop && NOTES.test(l.text));
  const notesTop = notesLine ? notesLine.top : Infinity;
  const annex = lines.slice(0, 4).some(l => ANNEX.test(l.text)) && !headerLine;

  const blocks: PageLine[] = lines.map(l => ({ t: l.text, r: r(l.tokens), ...(l === headerLine ? { k: 'h' as const } : {}) }));
  const rows: SourceRow[] = [];
  const add = (row: Omit<SourceRow, 'source_key' | 'position'>, top: number) => rows.push({ ...row, source_key: '', position: top });

  // Membrete: cliente, proyecto, alcance, fechas.
  for (const v of parseLetterhead(lines, width, headerLine ? headerLine.top : letterBottom + 0.5)) {
    add({ kind: 'encabezado', columns: { [v.field]: v.value }, normalized: { field: v.field, value: v.value },
      evidence: [{ field: v.field, page, text: v.value.slice(0, 200), rect: r(v.tokens) }], incidents: [] }, Math.min(...v.tokens.map(t => t.y)));
  }
  if (headerLine) {
    add({ kind: 'encabezado', columns: { columns: headerLine.text }, normalized: { field: 'table_header', value: headerLine.text },
      evidence: [{ field: 'table_header', page, text: headerLine.text, rect: r(headerLine.tokens) }], incidents: [] }, headerLine.top);
  }

  const bands = ctx.columns;
  const canExtract = !!bands && !annex && !(ctx.notesStarted && !headerLine);
  let anchors: Anchor[] = [];

  // Resumen, arrastres, importe con letra y notas.
  const summaryLines = new Set<Line>();
  for (const l of lines) {
    if (l.top < tableTop || l === headerLine) continue;
    const money = l.tokens.filter(t => moneyConventions(t.s).length > 0);
    if (WORDS.test(l.text)) {
      summaryLines.add(l);
      add({ kind: 'nota', columns: { text: l.text }, normalized: { field: 'words', value: l.text },
        evidence: [{ field: 'words', page, text: l.text, rect: r(l.tokens) }], incidents: [] }, l.top);
      continue;
    }
    if (l.top >= notesTop) continue;
    const nonMoney = l.tokens.filter(t => !money.includes(t) && t.s.trim() !== '$');
    const inDesc = (t: Token) => !!bands && ['description', 'key'].includes(columnOf(t, bands));
    const descText = clean(nonMoney.filter(inDesc).map(t => t.s).join(' '));
    const sideText = clean(nonMoney.filter(t => !inDesc(t)).map(t => t.s).join(' '));
    const labelText = clean(`${descText} ${sideText}`);
    const isCarry = CARRY.test(descText) || CARRY.test(sideText);
    if (money.length && (isCarry || SUMMARY_SIDE.test(sideText) || SUMMARY_DESC.test(descText))) {
      summaryLines.add(l);
      const amountTok = (bands ? money.filter(t => columnOf(t, bands) === 'amount') : []).pop() ?? money[money.length - 1];
      const parsed = parseNumberToken(amountTok.s, ctx.convention);
      const carry = isCarry;
      const label = carry ? 'arrastre' : /SUB\s*TOTAL/i.test(labelText) ? 'subtotal' : /I\.?\s?V\.?\s?A/i.test(labelText) ? 'iva' : 'total';
      const rate = label === 'iva' ? labelText.match(/(\d{1,2}(?:[.,]\d+)?)\s*%/)?.[1]?.replace(',', '.') : undefined;
      const incidents: Incident[] = parsed?.ambiguous ? [{ id: 'num', type: 'numero_ambiguo', severity: 'aviso', status: 'abierta',
        detail: `El importe «${amountTok.s}» admite dos lecturas.`, page }] : [];
      add({
        kind: carry ? 'arrastre' : label === 'subtotal' ? 'subtotal' : 'total',
        columns: { label: clean(labelText), amount: amountTok.s },
        normalized: { label, amount_cents: parsed ? decimalToCents(parsed.value).toString() : null,
          ...(rate ? { tax_rate: (Number(rate) / 100).toString() } : {}) },
        evidence: [{ field: label, page, text: l.text, rect: r(l.tokens) }], incidents,
      }, l.top);
    }
  }
  if (notesLine) {
    ctx.notesStarted = true;
    let current: { text: string; tokens: Token[]; top: number } | null = null;
    const flush = () => {
      if (current && current.text) add({ kind: 'nota', columns: { text: current.text }, normalized: { field: 'note', value: current.text },
        evidence: [{ field: 'note', page, text: current.text.slice(0, 200), rect: r(current.tokens) }], incidents: [] }, current.top);
      current = null;
    };
    for (const l of lines) {
      if (l.top < notesTop || l === notesLine || summaryLines.has(l)) continue;
      const toks = l.tokens.filter(t => !isSymbol(t.s));
      if (!toks.length) continue;
      const text = clean(toks.map(t => t.s).join(' '));
      if (/^\d{1,3}$/.test(text) && l.top > height * 0.9) continue; // número de página
      if (current && /^[a-záéíóúñ(]/.test(text)) {
        const c: { text: string; tokens: Token[]; top: number } = current;
        c.text = `${c.text} ${text}`;
        c.tokens.push(...toks);
      } else { flush(); current = { text, tokens: [...toks], top: l.top }; }
    }
    flush();
  }

  if (canExtract && bands) {
    const zone = lines.filter(l => l.top >= tableTop - 0.5 && l.top < notesTop && l !== headerLine && !summaryLines.has(l)
      && !(l.top < height * 0.35 && LETTERHEAD.test(l.text)));
    // Anclas: importes en la columna de importe.
    for (const l of zone) for (const t of l.tokens) {
      if (columnOf(t, bands) === 'amount' && moneyConventions(t.s).length) {
        anchors.push({ token: t, yc: yc(t), lines: [], keys: [], fields: {}, top: t.y, bottom: t.y + t.h });
      }
    }
    anchors.sort((a, b) => a.yc - b.yc);
    const tolFor = (a: Anchor) => Math.max(2.5, 0.5 * a.token.h);
    const descLines: Array<Line & { chapter: boolean }> = [];
    const keyTokens: Token[] = [];
    for (const l of zone) {
      const desc: Token[] = [];
      for (const t of l.tokens) {
        if (t.s.trim() === '$') continue;
        const col = columnOf(t, bands);
        if (col === 'description') desc.push(t);
        else if (col === 'key') keyTokens.push(t);
        else if (col !== 'amount') {
          const a = anchors.find(an => Math.abs(yc(t) - an.yc) <= tolFor(an));
          if (a) (a.fields[col] ??= []).push(t);
        }
      }
      if (!desc.length) continue;
      const text = clean(desc.map(t => t.s).join(' '));
      const dl = { tokens: desc, top: Math.min(...desc.map(t => t.y)), bottom: Math.max(...desc.map(t => t.y + t.h)), h: Math.max(...desc.map(t => t.h)), yc: 0, text, chapter: false };
      dl.yc = (dl.top + dl.bottom) / 2;
      const letters = stripAccents(text).replace(/[^A-Za-z]/g, '');
      const overlaps = anchors.some(a => Math.abs(dl.yc - a.yc) <= tolFor(a));
      dl.chapter = letters.length >= 3 && letters === letters.toUpperCase() && !overlaps;
      descLines.push(dl);
    }
    // Un capítulo abre bloque visual: un renglón en mayúsculas pegado al renglón anterior es parte de una descripción.
    descLines.sort((a, b) => a.top - b.top);
    descLines.forEach((l, i) => {
      const prev = descLines[i - 1];
      if (l.chapter && prev && !prev.chapter && l.top - prev.bottom <= Math.max(3, 0.6 * l.h)) l.chapter = false;
    });
    const chapters = descLines.filter(l => l.chapter);
    for (const c of chapters) {
      blocks.forEach(b => { if (b.t === c.text) b.k = 'c'; });
      add({ kind: 'capitulo', columns: { description: c.text }, normalized: { chapter: c.text.replace(/\s*\(CONT(\.|INÚA|INUA)\)\s*$/i, '') },
        evidence: [{ field: 'chapter', page, text: c.text, rect: r(c.tokens) }], incidents: [] }, c.top);
    }

    // Bloques de descripción: renglones contiguos sin capítulo de por medio.
    const textLines = descLines.filter(l => !l.chapter).sort((a, b) => a.top - b.top);
    const blocksOf: Line[][] = [];
    for (const l of textLines) {
      const last = blocksOf[blocksOf.length - 1];
      const prev = last?.[last.length - 1];
      const chapterBetween = prev && chapters.some(c => c.top >= prev.bottom - 0.5 && c.bottom <= l.top + 0.5);
      if (prev && !chapterBetween && l.top - prev.bottom <= Math.max(3, 0.6 * l.h)) last.push(l);
      else blocksOf.push([l]);
    }
    const orphansTop: Line[][] = [], orphansBottom: Line[][] = [];
    for (const blk of blocksOf) {
      const top = blk[0].top, bottom = blk[blk.length - 1].bottom;
      const inside = anchors.filter(a => a.yc >= top - Math.max(2.5, 0.6 * a.token.h) && a.yc <= bottom + Math.max(2.5, 0.6 * a.token.h));
      if (inside.length === 1) inside[0].lines.push(...blk);
      else if (inside.length > 1) splitBlock(blk, inside).forEach((g, i) => inside[i].lines.push(...g));
      else if (!anchors.length || bottom < anchors[0].top - 0.5) {
        const chapterAbove = chapters.some(c => c.bottom <= top + 0.5);
        if (!chapterAbove && anchors.length) orphansTop.push(blk);
        else if (!anchors.length) (ctx.openItem && !chapterAbove ? orphansTop : orphansBottom).push(blk);
        else orphansBottom.push(blk); // tras un capítulo y antes de su primer importe: parte de la siguiente partida
      } else if (top > anchors[anchors.length - 1].bottom + 0.5 && !anchors.some(a => a.yc > top)) {
        const lastA = anchors[anchors.length - 1];
        const chapterBetween = chapters.some(c => c.top >= lastA.bottom && c.bottom <= top + 0.5);
        const lastBottom = Math.max(lastA.bottom, ...lastA.lines.map(x => x.bottom));
        if (!chapterBetween && top - lastBottom <= Math.max(3, 0.6 * blk[0].h)) lastA.lines.push(...blk);
        else orphansBottom.push(blk);
      } else {
        // Entre dos importes: a la partida más cercana sin cruzar un capítulo.
        const mid = (top + bottom) / 2;
        const sameChapter = anchors.filter(a => !chapters.some(c => (c.yc - a.yc) * (c.yc - mid) < 0));
        const pool = sameChapter.length ? sameChapter : anchors;
        pool.reduce((b, a) => (Math.abs(a.yc - mid) < Math.abs(b.yc - mid) ? a : b)).lines.push(...blk);
      }
    }
    // Claves.
    for (const k of keyTokens) {
      const kyc = yc(k);
      const holder = anchors.filter(a => {
        const top = Math.min(a.top, ...a.lines.map(l => l.top)), bottom = Math.max(a.bottom, ...a.lines.map(l => l.bottom));
        return kyc >= top - 3 && kyc <= bottom + 3;
      });
      const near = (holder.length ? holder : anchors.filter(a => Math.abs(a.yc - kyc) <= 10))
        .sort((a, b) => Math.abs(a.yc - kyc) - Math.abs(b.yc - kyc))[0];
      if (near) near.keys.push(k);
      else if (!isSymbol(k.s)) add({ kind: 'rechazada', columns: { key: k.s }, normalized: {}, evidence: [{ field: 'key', page, text: k.s, rect: r([k]) }],
        incidents: [], rejected_reason: 'Clave sin importe asociado en la página' }, k.y);
    }

    const chapterAt = (y: number) => {
      const above = chapters.filter(c => c.yc < y).sort((a, b) => b.yc - a.yc)[0];
      return above ? above.text.replace(/\s*\(CONT(\.|INÚA|INUA)\)\s*$/i, '') : ctx.chapter;
    };
    for (const a of anchors) {
      a.lines.sort((x, y) => x.top - y.top);
      const top = Math.min(a.top, ...a.lines.map(l => l.top));
      const incidents: Incident[] = [];
      const evidence: Evidence[] = [];
      const num = (col: ColumnId, label: string): string | null => {
        const ts = a.fields[col];
        if (!ts?.length) return null;
        const raw = ts.map(t => t.s).join(' ');
        evidence.push({ field: col, page, text: raw, rect: r(ts) });
        if (ts.length > 1) {
          incidents.push({ id: `col:${col}`, type: 'columna_dudosa', severity: 'bloqueante', status: 'abierta', field: col, page,
            detail: `Hay más de un valor en la columna ${label}: «${raw}». Elige el correcto.` });
          return null;
        }
        const p = parseNumberToken(raw, ctx.convention);
        if (!p) {
          incidents.push({ id: `col:${col}`, type: 'columna_dudosa', severity: 'bloqueante', status: 'abierta', field: col, page,
            detail: `«${raw}» en la columna ${label} no es un número.` });
          return null;
        }
        if (p.ambiguous) incidents.push({ id: `num:${col}`, type: 'numero_ambiguo', severity: 'bloqueante', status: 'abierta', field: col, page,
          detail: `«${raw}» en ${label} admite dos lecturas (miles o decimales). Confirma el valor.` });
        return p.value;
      };
      const amountP = parseNumberToken(a.token.s, ctx.convention);
      evidence.push({ field: 'amount', page, text: a.token.s, rect: r([a.token]) });
      if (amountP?.ambiguous) incidents.push({ id: 'num:amount', type: 'numero_ambiguo', severity: 'bloqueante', status: 'abierta', field: 'amount', page,
        detail: `El importe «${a.token.s}» admite dos lecturas. Confirma el valor.` });
      const quantity = num('quantity', 'cantidad');
      const unitPrice = num('unit_price', 'precio unitario');
      const unitTs = a.fields.unit;
      const unit = unitTs?.length ? clean(unitTs.map(t => t.s).join(' ')) : null;
      if (unitTs?.length) evidence.push({ field: 'unit', page, text: unit ?? '', rect: r(unitTs) });
      const description = clean(a.lines.map(l => l.text).join(' '));
      if (a.lines.length) evidence.push({ field: 'description', page, text: description.slice(0, 200), rect: r(a.lines.flatMap(l => l.tokens)) });
      else incidents.push({ id: 'desc', type: 'campo_ausente', severity: 'aviso', status: 'abierta', field: 'description', page,
        detail: 'La partida no tiene descripción legible junto al importe.' });
      const key = a.keys.length ? clean(a.keys.sort((x, y) => x.y - y.y || x.x - y.x).map(t => t.s).join(' ')) : null;
      if (a.keys.length) evidence.push({ field: 'item_key', page, text: key ?? '', rect: r(a.keys) });
      const amountCents = amountP ? decimalToCents(amountP.value).toString() : null;
      const globalCandidate = quantity == null && amountCents != null && !a.fields.quantity?.length;
      add({
        kind: 'partida',
        columns: { key: key ?? '', description, unit: unit ?? '', quantity: a.fields.quantity?.map(t => t.s).join(' ') ?? '',
          unit_price: a.fields.unit_price?.map(t => t.s).join(' ') ?? '', amount: a.token.s },
        normalized: { chapter: chapterAt(top), item_key: key, description, unit, quantity, unit_price: unitPrice, amount_cents: amountCents,
          global_candidate: globalCandidate },
        evidence, incidents,
      }, top);
    }
    for (const blk of orphansTop) {
      const text = clean(blk.map(l => l.text).join(' '));
      add({ kind: 'continuacion', columns: { description: text }, normalized: { continues: 'anterior', description: text },
        evidence: [{ field: 'description', page, text: text.slice(0, 200), rect: r(blk.flatMap(l => l.tokens)) }], incidents: [] }, blk[0].top);
    }
    for (const blk of orphansBottom) {
      const text = clean(blk.map(l => l.text).join(' '));
      add({ kind: 'continuacion', columns: { description: text }, normalized: { continues: 'siguiente', description: text },
        evidence: [{ field: 'description', page, text: text.slice(0, 200), rect: r(blk.flatMap(l => l.tokens)) }], incidents: [] }, blk[0].top);
    }
    if (chapters.length) ctx.chapter = chapters[chapters.length - 1].text.replace(/\s*\(CONT(\.|INÚA|INUA)\)\s*$/i, '');
    ctx.openItem = anchors.length > 0 || (ctx.openItem && orphansTop.length > 0);
  } else if (!bands && tokens.some(t => moneyConventions(t.s).length)) {
    warnings.push('Hay importes pero no se encontró el encabezado de columnas: la página requiere revisión manual.');
  }

  rows.sort((a, b) => a.position - b.position);
  rows.forEach((row, i) => { row.source_key = `p${page}:${i + 1}`; row.position = page * 100000 + i + 1; });

  const partidas = rows.filter(x => x.kind === 'partida').length;
  const summary = rows.some(x => x.kind === 'subtotal' || x.kind === 'total');
  let classification: PageClass;
  let reason: string;
  if (annex) { classification = 'anexo'; reason = 'Página de anexo: no se toman partidas.'; }
  else if (partidas && summary) { classification = 'mixta'; reason = `${partidas} partida(s) y resumen de importes.`; }
  else if (partidas) { classification = 'tabla'; reason = `${partidas} partida(s).`; }
  else if (summary || notesLine) { classification = 'resumen'; reason = 'Resumen, importe con letra o notas.'; }
  else if (page === 1 && letterLines.length) { classification = 'portada'; reason = 'Membrete sin tabla de partidas.'; }
  else { classification = 'anexo'; reason = bands ? 'Sin importes en la columna de importe.' : 'Sin encabezado de columnas reconocible.'; }

  return {
    ...base, rows, text: lines.map(l => l.text).join('\n'), blocks, method: 'texto', status: 'guardada', classification,
    classification_reason: reason, checkpoint: ctx,
  };
}

/* ───────────────────────── Ensamblado del borrador desde lo guardado ───────────────────────── */

export interface AssembleInputPage { page_number: number; status: string; classification: string }
export interface AssembleInputRow extends SourceRow { page_number?: number; id?: string }

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
export function parseSpanishDate(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const m = stripAccents(s.toLowerCase()).match(/(\d{1,2})\s+de\s+([a-z]+)\s+(?:de|del)\s+(\d{4})/);
  if (!m) return undefined;
  const mi = MONTHS.indexOf(m[2]);
  return mi < 0 ? undefined : `${m[3]}-${String(mi + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

export function parsePayments(note: string): Array<{ label: string; pct: string }> {
  if (!/pago|anticipo|finiquito/i.test(note)) return [];
  const out: Array<{ label: string; pct: string }> = [];
  const re = /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:de\s+|del\s+|para\s+|como\s+)?([^,;.%]+?)(?=,|;|\.|\s+y\s+(?:el\s+)?\d|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(note))) {
    const label = clean(m[2].replace(/^(el|la|los|las)\s+/i, '').replace(/^(de|para|contra)\s+(?=anticipo|finiquito)/i, ''));
    if (label) out.push({ label, pct: m[1] });
  }
  return out;
}

export interface AssembleResult {
  header: import('./types').DraftHeader;
  items: import('./types').DraftItem[];
  detected: { client?: string; project?: string };
  stats: { pages: number; partidas: number; continuaciones: number; rechazadas: number; pendientes_captura: number };
}

export function assembleDraft(
  pages: AssembleInputPage[], rows: AssembleInputRow[], opts: { newId: () => string; issuer: Record<string, string> },
): AssembleResult {
  const sorted = [...rows].sort((a, b) => a.position - b.position);
  const head = new Map<string, string>();
  for (const r of sorted) if (r.kind === 'encabezado' && typeof r.normalized.field === 'string' && !head.has(r.normalized.field)) {
    head.set(r.normalized.field, String(r.normalized.value ?? ''));
  }
  const items: import('./types').DraftItem[] = [];
  const versionIncidents: Incident[] = [];
  let prefix: { text: string[]; sources: AssembleInputRow[] } | null = null;
  const notes: string[] = [];
  let subtotal: AssembleInputRow | null = null, iva: AssembleInputRow | null = null, total: AssembleInputRow | null = null;
  let words: string | undefined;
  let running = 0n;
  let continuations = 0, rejected = 0;
  const srcRef = (r: AssembleInputRow, role: 'principal' | 'continuacion' | 'union') => (r.id ? { source_row_id: r.id, role } : { source_key: r.source_key, role });
  const pageOf = (r: AssembleInputRow) => r.page_number ?? Math.floor(r.position / 100000);

  for (const r of sorted) {
    const n = r.normalized;
    switch (r.kind) {
      case 'partida': {
        const desc = [...(prefix?.text ?? []), String(n.description ?? '')].filter(Boolean).join(' ');
        const quantity = (n.quantity as string | null) ?? null;
        const unitPrice = (n.unit_price as string | null) ?? null;
        const amount = (n.amount_cents as string | null) ?? null;
        const isGlobal = !!n.global_candidate && amount != null;
        const incidents: Incident[] = [...r.incidents];
        const evidence = [...(prefix?.sources.flatMap(s => s.evidence) ?? []), ...r.evidence];
        if (prefix) incidents.push({ id: 'union', type: 'union_pendiente', severity: 'aviso', status: 'abierta', page: pageOf(r),
          detail: `La descripción empieza en la página ${pageOf(prefix.sources[0])} y su importe está en la ${pageOf(r)}. Verifica la unión.` });
        const extracted = {
          chapter: (n.chapter as string | null) ?? null, item_key: (n.item_key as string | null) ?? null, description: desc,
          unit: (n.unit as string | null) ?? null, quantity, unit_price: unitPrice, source_amount_cents: amount, is_global: isGlobal,
          global_amount_cents: isGlobal ? amount : null,
        };
        items.push({
          id: opts.newId(), position: items.length + 1, chapter: extracted.chapter, item_key: extracted.item_key, description: desc,
          unit: extracted.unit, quantity, unit_price: unitPrice, source_amount_cents: amount, is_global: isGlobal,
          global_amount_cents: isGlobal ? amount : null, page: pageOf(r), evidence, incidents, extracted,
          sources: [...(prefix?.sources.map(s => srcRef(s, 'continuacion')) ?? []), srcRef(r, 'principal')],
        });
        if (amount) running += BigInt(amount);
        prefix = null;
        break;
      }
      case 'continuacion': {
        continuations++;
        const text = String(n.description ?? '');
        const last = items[items.length - 1];
        if (n.continues === 'anterior' && last && !prefix) {
          last.description = clean(`${last.description} ${text}`);
          last.extracted.description = last.description;
          last.evidence.push(...r.evidence);
          last.sources.push(srcRef(r, 'continuacion'));
          if (!last.incidents.some(i => i.id === 'union')) last.incidents.push({ id: 'union', type: 'union_pendiente', severity: 'aviso',
            status: 'abierta', page: pageOf(r), detail: `La descripción continúa en la página ${pageOf(r)}. Verifica la unión.` });
        } else {
          prefix ??= { text: [], sources: [] };
          prefix.text.push(text);
          prefix.sources.push(r);
        }
        break;
      }
      case 'subtotal': subtotal = r; break;
      case 'total': if (n.label === 'iva') iva = r; else total = r; break;
      case 'arrastre': {
        const amt = n.amount_cents ? BigInt(String(n.amount_cents)) : null;
        if (amt != null && amt !== running) versionIncidents.push({ id: `carry:${r.source_key}`, type: 'arrastre', severity: 'aviso',
          status: 'abierta', page: pageOf(r),
          detail: `El arrastre impreso en la página ${pageOf(r)} no coincide con la suma de las partidas anteriores. Revisa si falta o sobra una partida.` });
        break;
      }
      case 'nota':
        if (n.field === 'words') words = String(n.value ?? '');
        else if (n.field === 'note') notes.push(String(n.value ?? ''));
        break;
      case 'rechazada': rejected++; break;
      default: break;
    }
  }
  if (prefix) {
    const last = items[items.length - 1];
    if (last) {
      last.description = clean(`${last.description} ${prefix.text.join(' ')}`);
      last.extracted.description = last.description;
      last.sources.push(...prefix.sources.map(s => srcRef(s, 'continuacion')));
      last.incidents.push({ id: 'union', type: 'union_pendiente', severity: 'aviso', status: 'abierta',
        detail: 'Hay texto al final del documento sin importe; se agregó a la última partida. Verifica.' });
    }
  }

  const payments = notes.flatMap(parsePayments);
  // La validación de pagos (suma 100 %, > 0, dos decimales) la recalcula el servidor en cada guardado.
  if (!subtotal) versionIncidents.push({ id: 'resumen', type: 'resumen_ausente', severity: 'aviso', status: 'abierta',
    detail: 'No se encontró un subtotal impreso: el total se calculará solo con las partidas.' });
  const validityNote = notes.find(t => /v[aá]lida por|vigencia/i.test(t));
  const deliveryNote = notes.find(t => /tiempo de entrega/i.test(t));
  const exclusions = notes.filter(t => /pendiente|no incluye|excluye|por aparte|no considera/i.test(t));
  const priceNote = notes.find(t => /sujetos a cambio/i.test(t));
  const clientRaw = head.get('client');
  const [clientName, clientCompany] = clientRaw ? clientRaw.split(/\s*\|\|\s*/) : [];
  const failed = pages.filter(p => p.status === 'pendiente_captura').length;

  return {
    header: {
      issuer: { ...opts.issuer, ...(head.get('seller') ? { seller: head.get('seller')! } : {}),
        ...(head.get('seller_phone') ? { seller_phone: head.get('seller_phone')!.replace(/^TEL[:.]?\s*/i, '') } : {}),
        ...(head.get('seller_email') ? { seller_email: head.get('seller_email')! } : {}) },
      client: { ...(clientName ? { name: clientName } : {}), ...(clientCompany ? { company: clientCompany } : {}),
        ...(head.get('client_email') ? { email: head.get('client_email')! } : {}), ...(clientRaw ? { raw: clientRaw } : {}) },
      project: head.get('project') ? { name: head.get('project')! } : {},
      architect: { ...(head.get('architect') ? { name: head.get('architect')! } : {}),
        ...(head.get('architect_email') ? { email: head.get('architect_email')! } : {}) },
      scope: head.get('scope') ?? '',
      notes,
      payments,
      conditions: {
        ...(validityNote ? { validity: validityNote.replace(/^.*?(v[aá]lida por|vigencia de)\s*/i, '').replace(/\.$/, '') } : {}),
        ...(deliveryNote ? { delivery: deliveryNote.replace(/^.*?tiempo de entrega:?\s*/i, '').replace(/\.$/, '') } : {}),
        ...(exclusions.length ? { exclusions } : {}),
        ...(priceNote ? { price_note: priceNote } : {}),
      },
      printed: {
        ...(subtotal?.normalized.amount_cents ? { subtotal_cents: String(subtotal.normalized.amount_cents) } : {}),
        ...(iva?.normalized.amount_cents ? { tax_cents: String(iva.normalized.amount_cents) } : {}),
        ...(iva?.normalized.tax_rate ? { tax_rate: String(iva.normalized.tax_rate) } : {}),
        ...(total?.normalized.amount_cents ? { total_cents: String(total.normalized.amount_cents) } : {}),
        ...(words ? { words } : {}),
        ...(parseSpanishDate(head.get('source_date')) ? { source_date: parseSpanishDate(head.get('source_date')) } : {}),
      },
      incidents: versionIncidents,
    },
    items,
    detected: { client: clientRaw, project: head.get('project') },
    stats: { pages: pages.length, partidas: items.length, continuaciones: continuations, rechazadas: rejected, pendientes_captura: failed },
  };
}

/** ¿El documento parece de otro cliente o proyecto que el expediente? Comparación tolerante a acentos y mayúsculas. */
export function associationMismatch(detected: { client?: string; project?: string }, lead: { lead_name?: string | null; project_name?: string | null }): boolean {
  const words = (s?: string | null) => new Set(upper(s ?? '').split(/[^A-Z0-9]+/).filter(w => w.length > 3));
  const overlap = (a?: string | null, b?: string | null) => {
    const A = words(a), B = words(b);
    if (!A.size || !B.size) return true;
    for (const w of A) if (B.has(w)) return true;
    return false;
  };
  const docText = `${detected.client ?? ''} ${detected.project ?? ''}`;
  if (!docText.trim()) return false;
  return !overlap(docText, `${lead.lead_name ?? ''} ${lead.project_name ?? ''}`);
}
