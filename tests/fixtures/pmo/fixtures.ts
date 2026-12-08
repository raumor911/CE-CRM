/**
 * Estimaciones sintéticas y anonimizadas con la estructura de las que recibe CE (membrete, encabezado de columnas,
 * capítulos, claves, importes con «$», resumen y notas). Las cifras de los dos ejemplos son las de la ET v1.2; nombres,
 * correos y descripciones son ficticios.
 */
import { buildPdf, type PageSpec, type TextOp } from './pdfWriter';

const DIG = 556, PUNCT = 278;
/** Ancho aproximado en Helvetica para alinear números a la derecha. */
const width = (s: string, size: number) => [...s].reduce((w, ch) => w + (/[0-9$]/.test(ch) ? DIG : /[.,]/.test(ch) ? PUNCT : 600), 0) * size / 1000;
const money = (cents: bigint) => {
  const int = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${int}.${(cents % 100n).toString().padStart(2, '0')}`;
};

export interface FixtureItem { key?: string; lines: string[]; unit?: string; qty?: string; price?: string; amountCents: bigint; chapter: string }
export interface Layout {
  pageW: number; pageH: number; bottom: number;
  key?: number; desc: number; unit: number; qtyRight: number; priceRight: number; amountRight: number; dollarPrice: number; dollarAmount: number;
  header: Array<[string, number]>;
}
export const LAYOUT_CE: Layout = {
  pageW: 612, pageH: 792, bottom: 690, key: 63, desc: 89, unit: 364, qtyRight: 434.5, priceRight: 500.6, amountRight: 551.4,
  dollarPrice: 457.5, dollarAmount: 508.5,
  header: [['CLAVE', 63.2], ['D E S C R I P C I Ó N', 192.7], ['UNIDAD', 365.4], ['CANTIDAD', 412], ['COSTO', 468.4], ['IMPORTE', 516.5]],
};
/** Otro formato de tabla (sin clave, columnas en otra posición): para «encabezados diferentes». */
export const LAYOUT_ALT: Layout = {
  pageW: 612, pageH: 792, bottom: 700, desc: 60, unit: 330, qtyRight: 400, priceRight: 480, amountRight: 562, dollarPrice: 420, dollarAmount: 500,
  header: [['CONCEPTO', 150], ['U.M.', 330], ['CANT.', 378], ['P.U.', 446], ['IMPORTE', 526]],
};
/** Página apaisada (girada 90°): 792 × 612 leídos. */
export const LAYOUT_LANDSCAPE: Layout = {
  pageW: 792, pageH: 612, bottom: 540, key: 70, desc: 110, unit: 520, qtyRight: 600, priceRight: 680, amountRight: 750, dollarPrice: 630, dollarAmount: 700,
  header: [['CLAVE', 70], ['DESCRIPCIÓN', 250], ['UNIDAD', 520], ['CANTIDAD', 565], ['COSTO', 650], ['IMPORTE', 715]],
};

export interface Letterhead { date: string; seller: string; architect: string; client: string; clientEmail: string; project: string; scope: string[] }

export class EstimateBuilder {
  pages: PageSpec[] = [];
  items: FixtureItem[] = [];
  private cur: TextOp[] = [];
  private y = 0;
  private layout: Layout = LAYOUT_CE;
  private rotate = false;
  private carry = false;
  private running = 0n;
  private lastChapter: string | null = null;
  constructor(private lh: Letterhead, private opts: { carry?: boolean; repeatLetterhead?: boolean } = {}) {
    this.carry = !!opts.carry;
  }

  private t(x: number, y: number, size: number, text: string, bold = false) { this.cur.push({ x, y, size, text, bold }); }
  private right(xr: number, y: number, size: number, text: string) { this.t(xr - width(text, size), y, size, text); }

  private letterhead(full: boolean) {
    this.t(278.4, 67, 8.4, 'C O T I Z A C I Ó N', true);
    this.t(472.3, 54.8, 6, 'FECHA:'); this.t(491.5, 54.8, 6, this.lh.date);
    this.t(488.2, 62.9, 6, 'VENDEDOR:'); this.t(519.6, 62.9, 6, this.lh.seller);
    this.t(512.6, 70.9, 6, 'TEL: 5500000000');
    this.t(439.2, 79, 6, 'EMAIL:'); this.t(458, 79, 6, 'ventas@ejemplo.test');
    this.t(57.5, 88.7, 6, 'ELABORÓ'); this.t(81.4, 88.7, 6, `: ${this.lh.architect}`);
    this.t(57.5, 96.7, 6, 'EMAIL:'); this.t(76.3, 96.7, 6, 'arquitectura@ejemplo.test');
    this.t(430, 88.7, 6, 'CLIENTE:'); this.t(452.9, 88.7, 6, this.lh.client);
    this.t(461.8, 96.7, 6, 'EMAIL:'); this.t(480.6, 96.7, 6, this.lh.clientEmail);
    if (full) {
      this.t(58.1, 131.3, 6, 'PROYECTO:'); this.t(260.9, 130.9, 6, this.lh.project);
      this.t(57.5, 140.8, 6, 'Descripción:');
      this.lh.scope.forEach((l, i) => this.t(89, 140.8 + i * 8, 6, l));
    }
  }

  private headerRow(y: number) {
    for (const [label, x] of this.layout.header) this.t(x, y, 6.9, label, true);
  }

  private kind: 'tabla' | 'anexo' | 'escaneo' = 'tabla';
  private pendingRest: string[] = [];

  /** Abre página. header: fila de encabezado de columnas; layout: formato de la tabla. */
  newPage(o: { header?: boolean; layout?: Layout; rotate?: boolean; first?: boolean } = {}) {
    if (this.cur.length || this.pages.length) this.closePage();
    this.kind = 'tabla';
    this.layout = o.layout ?? LAYOUT_CE;
    this.rotate = !!o.rotate;
    if (o.first) {
      this.letterhead(true);
      const scopeBottom = 140.8 + this.lh.scope.length * 8;
      this.y = Math.max(scopeBottom + 14, 227);
      this.headerRow(this.y);
      this.y += 20;
      return;
    }
    let top = 40;
    if (this.opts.repeatLetterhead && !this.rotate) { this.letterhead(false); top = 130; }
    if (o.header) { this.headerRow(top); top += 18; }
    this.y = top;
    if (this.carry && this.running > 0n) this.carryLine('VIENEN');
    if (this.pendingRest.length) {
      // Continuación de la última partida de la página anterior, antes de cualquier otra cosa.
      this.pendingRest.forEach((l, i) => this.t(this.layout.desc, this.y + i * 8, 6, l));
      this.y += this.pendingRest.length * 8 + 8;
      this.pendingRest = [];
    }
  }

  private carryLine(label: 'VAN' | 'VIENEN') {
    const L = this.layout;
    this.t(L.desc, this.y, 6.9, label, true);
    this.t(L.dollarAmount, this.y, 6.9, '$');
    this.right(L.amountRight, this.y, 6.9, money(this.running));
    this.y += 14;
  }

  private closePage() {
    if (this.kind === 'tabla' && this.carry && this.running > 0n && !this.closingLast) { this.y += 4; this.carryLine('VAN'); }
    if (this.kind !== 'escaneo') this.pages.push({ texts: this.cur, rotate90: this.rotate });
    this.cur = [];
  }
  private closingLast = false;

  chapter(name: string, repeatLabel = false) {
    if (this.y + 30 > this.layout.bottom) this.newPage({ header: false, layout: this.layout, rotate: this.rotate });
    this.y += 6;
    this.t(this.layout.desc + 0.2, this.y, 6.9, repeatLabel ? `${name} (CONT.)` : name, true);
    this.lastChapter = name;
    this.y += 12;
  }

  /** Partida. splitAfter: escribe ese número de renglones aquí y el resto al inicio de la página siguiente. */
  item(it: Omit<FixtureItem, 'chapter'>, o: { splitAfter?: number } = {}) {
    const L = this.layout;
    let lines = it.lines;
    if (o.splitAfter && o.splitAfter < lines.length) { this.pendingRest = lines.slice(o.splitAfter); lines = lines.slice(0, o.splitAfter); }
    if (this.y + lines.length * 8 > L.bottom) this.newPage({ header: false, layout: L, rotate: this.rotate });
    const top = this.y;
    lines.forEach((l, i) => this.t(L.desc, top + i * 8, 6, l));
    const center = top + (lines.length * 8 - 2) / 2;
    const rowY = center - 3.45;
    if (it.key && L.key != null) this.t(L.key, center - 3, 6, it.key);
    if (it.unit) this.t(L.unit, rowY, 6.9, it.unit);
    if (it.qty) this.right(L.qtyRight, rowY, 6.9, it.qty);
    if (it.price) { this.t(L.dollarPrice, rowY, 6.9, '$'); this.right(L.priceRight, rowY, 6.9, money(BigInt(Math.round(Number(it.price) * 100)))); }
    this.t(L.dollarAmount, rowY, 6.9, '$');
    this.right(L.amountRight, rowY, 6.9, money(it.amountCents));
    this.y = top + lines.length * 8 + 6;
    this.items.push({ ...it, chapter: this.lastChapter ?? '' });
    this.running += it.amountCents;
  }

  annexPage(lines: string[]) {
    this.closePage();
    this.kind = 'anexo';
    this.layout = LAYOUT_CE;
    this.rotate = false;
    this.t(60, 40, 9, 'ANEXO A. ESPECIFICACIONES TÉCNICAS', true);
    lines.forEach((l, i) => this.t(60, 70 + i * 12, 7, l));
    this.t(520, 70, 7, '1,250.00'); // número suelto en la zona de importes: no es partida
    this.y = 700;
  }

  scanPage() {
    this.closePage();
    this.pages.push({ scan: true });
    this.kind = 'escaneo';
    this.y = 700;
  }

  get sumCents() { return this.items.reduce((s, i) => s + i.amountCents, 0n); }

  finish(o: { subtotalCents?: bigint; rate?: string; ivaCents?: bigint; totalCents?: bigint; words?: string; notes?: string[] } = {}): Uint8Array {
    const L = this.layout;
    if (this.y + 120 > L.bottom) this.newPage({ header: false, layout: L, rotate: this.rotate });
    const sub = o.subtotalCents ?? this.sumCents;
    const rate = o.rate ?? '0.16';
    const iva = o.ivaCents ?? (sub * BigInt(Math.round(Number(rate) * 10000)) + 5000n) / 10000n;
    const total = o.totalCents ?? sub + iva;
    let y = this.y + 10;
    this.t(451.1, y, 6.9, 'SUBTOTAL'); this.t(508.4, y, 6.9, '$'); this.right(551.4, y, 6.9, money(sub)); y += 20.5;
    this.t(469.1, y, 6.9, `IVA (${Math.round(Number(rate) * 100)}%):`); this.t(508.4, y, 6.9, '$'); this.right(551.4, y, 6.9, money(iva)); y += 10.6;
    this.t(446.3, y, 6.9, 'COSTO TOTAL'); this.t(508.2, y, 6.6, '$'); this.right(551.6, y, 6.6, money(total)); y += 21;
    if (o.words) { this.t(320.3, y, 6.9, o.words); y += 30; }
    if (o.notes?.length) {
      this.t(102.8, y, 6, 'NOTAS'); y += 10;
      for (const n of o.notes) { this.t(71.4, y, 6, '°'); this.t(89, y, 6, n); y += 10.2; }
    }
    this.closingLast = true;
    this.closePage();
    return buildPdf(this.pages);
  }
}

const LH = (o: Partial<Letterhead>): Letterhead => ({
  date: '17 de Noviembre de 2026', seller: 'Vendedora Ejemplo', architect: 'Arquitecto Ejemplo', client: 'Cliente Uno || Escuela Ejemplo',
  clientEmail: 'cliente@ejemplo.test', project: 'ESCUELA EJEMPLO - MODULOS PARA AULAS',
  scope: ['2 módulos de 8 contenedores para aulas; programa arquitectónico ficticio para pruebas.', 'Superficie total a construir: 490 m²'], ...o,
});

/** Ejemplo 1 de la ET (cifras de la propuesta de aulas): 15 partidas en 2 páginas, logística global. */
export function exampleAulas(): { pdf: Uint8Array; expected: { items: number; sumCents: bigint; subtotalCents: bigint; ivaCents: bigint; totalCents: bigint } } {
  const b = new EstimateBuilder(LH({}), { repeatLetterhead: true });
  b.newPage({ first: true });
  b.chapter('CONTENEDORES');
  b.item({ lines: ["Contenedor Dry . Van 40' USADO High Cube"], unit: 'pza.', qty: '8.00', price: '59850.00', amountCents: 47880000n });
  b.item({ lines: ["Contenedor Dry. Van 40' One Trip, High Cube"], unit: 'pza.', qty: '8.00', price: '110200.00', amountCents: 88160000n });
  b.chapter('CIMENTACIÓN');
  b.item({ key: 'CIM. 01', lines: ['Despalme, nivelación, trazo y excavación, zapatas aisladas de concreto armado,', 'trabes de liga, registros y relleno compactado.'], unit: 'lote', qty: '1.00', price: '1880273.70', amountCents: 188027370n });
  b.chapter('HERRERÍA');
  b.item({ key: 'H. 01', lines: ['Recorte de muros de lámina, refuerzos estructurales y armadura.', 'Contramarcos, puertas y botaguas de herrería.', 'Unión estructural de contenedores en sitio.'], unit: 'mod.', qty: '1.00', price: '1516934.74', amountCents: 151693474n });
  b.item({ key: 'H. 02', lines: ['Escalera principal. || Estructura portante y escalera de herrería,', 'peldaños antiderrapantes y cuarto de instalaciones.'], unit: 'pza.', qty: '1.00', price: '127241.48', amountCents: 12724148n });
  b.item({ key: 'H. 03', lines: ['Escalera de emergencia. || Zapatas con cadena de liga y estructura', 'portante con pasamanos.'], unit: 'pza.', qty: '2.00', price: '105094.02', amountCents: 21018804n });
  b.chapter('MUROS Y PLAFONES');
  b.item({ key: 'MP. 01', lines: ['Lambrines y muros divisorios de tablaroca con aislamiento.', 'Bastidor de herrería y aislante termoacústico.'], unit: 'mod.', qty: '1.00', price: '523025.77', amountCents: 52302577n });
  b.item({ key: 'MP. 02', lines: ['Falso plafón de tablaroca con aislamiento en techos de aulas.'], unit: 'mod.', qty: '1.00', price: '534411.31', amountCents: 53441131n });
  b.chapter('INSTALACIÓN SANITARIA');
  b.item({ key: 'IS. 01', lines: ['Tubería de desagüe de azotea y de condensadoras.'], unit: 'Instalación', qty: '1.00', price: '15000.00', amountCents: 1500000n });
  b.chapter('INSTALACIÓN ELÉCTRICA');
  b.item({ key: 'IE. 01', lines: ['Instalación eléctrica a 220 V y 110 V para luminarias, apagadores', 'y contactos. Canalización con tubería galvanizada.'], unit: 'Instalación', qty: '1.00', price: '468793.07', amountCents: 46879307n });
  b.chapter('AIRE ACONDICIONADO Y EXTRACCIÓN DE AIRE.');
  b.item({ key: 'AA. 01', lines: ['Suministro e instalación de 14 minisplits de 1.5 TR.'], unit: 'lote.', qty: '1.00', price: '385522.09', amountCents: 38552209n });
  b.chapter('ACABADOS');
  b.item({ key: 'AC. 01', lines: ['Loseta cerámica y zoclo, pintura vinílica y esmalte.'], unit: 'lote.', qty: '1.00', price: '1242261.91', amountCents: 124226191n });
  b.chapter('CANCELERÍA');
  b.item({ key: 'CAN. 01', lines: ['48 ventanas de aluminio con mosquitero y sellado de juntas.'], unit: 'lote.', qty: '1.00', price: '497268.75', amountCents: 49726875n });
  b.newPage({ header: false });
  b.chapter('ALBAÑILERÍA');
  b.item({ key: 'AL. 01', lines: ['Guarniciones de concreto y piso de adoquín en andadores.'], unit: 'lote.', qty: '1.00', price: '162000.00', amountCents: 16200000n });
  b.chapter('LOGÍSTICA');
  b.item({ lines: ['Maniobras de carga, transporte e izaje con grúa en sitio,', 'para 16 contenedores.'], price: '341600.00', amountCents: 34160000n });
  const pdf = b.finish({
    subtotalCents: 926492085n, ivaCents: 148238734n, totalCents: 1074730819n,
    words: 'Diez millones, setecientos cuarenta y siete mil trescientos ocho pesos 19/100 M.N.',
    notes: ['Condiciones de pago: se cubrirá el 50% de anticipo, el 30% contra avance y el 20% para finiquito.',
      'Los precios estarán sujetos a cambios sin previo aviso.',
      'Esta cotización será válida por 10 días hábiles a partir de la fecha de emisión.'],
  });
  return { pdf, expected: { items: 15, sumCents: b.sumCents, subtotalCents: 926492085n, ivaCents: 148238734n, totalCents: 1074730819n } };
}

/** Ejemplo 2 de la ET (sala de espera y bodega): 9 partidas en 1 página, logística pendiente en notas. */
export function exampleSalaEspera() {
  const b = new EstimateBuilder(LH({ date: '19 de agosto de 2026', client: 'Cliente Dos', project: 'COMERCIAL NORTE || BODEGA Y SALA DE ESPERA.',
    scope: ['3 contenedores 40\' DC modificados para bodega y sala de espera (descripción ficticia).'] }));
  b.newPage({ first: true });
  b.chapter('CONTENEDORES');
  b.item({ key: '0.04', lines: ["Contenedor Dry . Van 40' USADO"], unit: 'pza.', qty: '3.00', price: '57000.00', amountCents: 17100000n });
  b.chapter('HERRERÍA');
  b.item({ key: 'H. 01', lines: ['Escalera de herrería con barandal y piso antiderrapante; vanos en', 'techo y piso con refuerzos estructurales y', 'elementos de carga.'], unit: 'mod.', qty: '1.00', price: '40608.92', amountCents: 4060892n });
  b.item({ key: 'H. 02', lines: ['Trabajos adicionales de herrería (contramarco y soporte de condensadora).'], unit: 'mod.', qty: '1.00', price: '7883.46', amountCents: 788346n });
  b.chapter('MUROS Y PLAFONES');
  b.item({ key: 'MP. 01', lines: ['Plafón y lambrín de tablaroca; wall panel decorativo; aislamiento térmico.'], unit: 'contenedor', qty: '1.00', price: '81107.32', amountCents: 8110732n });
  b.chapter('INSTALACIÓN ELÉCTRICA');
  b.item({ key: 'IE. 01', lines: ['Iluminación, contactos, preparación para minisplit y centro de carga.'], unit: 'instalación', qty: '1.00', price: '29915.89', amountCents: 2991589n });
  b.chapter('AIRE ACONDICIONADO Y EXTRACCIÓN DE AIRE.');
  b.item({ key: 'AA. 01', lines: ['Suministro e instalación de minisplit de 1 TR.'], unit: 'pza.', qty: '1.00', price: '12971.79', amountCents: 1297179n });
  b.chapter('ACABADOS');
  b.item({ key: 'AC. 01', lines: ['Piso vinílico SPC sobre triplay y pinturas.'], unit: 'contenedor', qty: '1.00', price: '58083.60', amountCents: 5808360n });
  b.item({ key: 'AC. 02', lines: ['Mejoramiento de piso con triplay de 9 mm y primario anticorrosivo.'], unit: 'contenedor', qty: '2.00', price: '30798.08', amountCents: 6159616n });
  b.chapter('CANCELERÍA');
  b.item({ key: 'CAN. 01', lines: ['Cancel de acceso de aluminio y vidrio claro con cerradura.'], unit: 'pza.', qty: '1.00', price: '16980.11', amountCents: 1698011n });
  const pdf = b.finish({
    subtotalCents: 48014726n, ivaCents: 7682356n, totalCents: 55697082n,
    words: 'Quinientos cincuenta y seis mil novecientos setenta pesos 82/100 M.N.',
    notes: ['Queda pendiente el costo por transporte y maniobras de carga y descarga.',
      'Condiciones de pago: se cubrirá el 40% de anticipo, el 30% contra avance y el 30% para finiquito.',
      'Tiempo de entrega: 30 días hábiles a partir del pago del anticipo.',
      'Esta cotización será válida por 10 días hábiles a partir de la fecha de emisión.'],
  });
  return { pdf, expected: { items: 9, sumCents: b.sumCents, subtotalCents: 48014726n, ivaCents: 7682356n, totalCents: 55697082n } };
}

/** Generador determinista (sin Math.random) para documentos largos. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

const CHAPTERS = ['CONTENEDORES', 'CIMENTACIÓN', 'HERRERÍA', 'MUROS Y PLAFONES', 'INSTALACIÓN ELÉCTRICA', 'ACABADOS', 'CANCELERÍA', 'ALBAÑILERÍA'];
const WORDS = ['suministro', 'instalación', 'fabricación', 'montaje', 'refuerzo', 'estructura', 'acabado', 'pintura', 'tablaroca', 'aislamiento',
  'herrería', 'aluminio', 'canalización', 'concreto', 'nivelación', 'sellado', 'impermeabilización', 'contramarco', 'lámina', 'soporte'];

export interface LongOptions {
  pages: number;
  seed?: number;
  /** Cada cuántas páginas va una apaisada (girada). */
  rotateEvery?: number;
  scanEvery?: number;
  annexAt?: number[];
  altHeaderFrom?: number;
  carry?: boolean;
}

/** Documento largo con todas las variaciones de §12: giradas, encabezados distintos, anexos, escaneos intercalados,
 *  arrastre de subtotal, capítulos repetidos y partida que continúa en la página siguiente. */
export function longEstimate(o: LongOptions) {
  const rand = rng(o.seed ?? 7);
  const kinds: string[] = ['tabla'];
  for (let p = 2; p <= o.pages; p++) {
    if (o.annexAt?.includes(p)) kinds.push('anexo');
    else if (o.scanEvery && p % o.scanEvery === 0) kinds.push('escaneo');
    else kinds.push('tabla');
  }
  const b = new EstimateBuilder(LH({ project: 'ESCUELA EJEMPLO - CAMPUS', client: 'Cliente Uno || Escuela Ejemplo' }), { carry: o.carry });
  b.newPage({ first: true });
  let chapterIdx = 0;
  b.chapter(CHAPTERS[0]);
  let keyN = 1;
  let continued = 0;
  for (let p = 1; p <= o.pages; p++) {
    const kind = kinds[p - 1];
    if (p > 1) {
      if (kind === 'anexo') { b.annexPage(['Especificación de materiales ficticia para pruebas.', 'Resistencia del concreto 250 kg/cm².']); continue; }
      if (kind === 'escaneo') { b.scanPage(); continue; }
      const rotate = !!o.rotateEvery && p % o.rotateEvery === 0;
      const layout = rotate ? LAYOUT_LANDSCAPE : o.altHeaderFrom && p >= o.altHeaderFrom ? LAYOUT_ALT : LAYOUT_CE;
      b.newPage({ header: true, layout, rotate });
      if (rand() < 0.3) b.chapter(CHAPTERS[chapterIdx % CHAPTERS.length], true); // capítulo repetido al iniciar página
    }
    const perPage = p === 1 ? 6 : 11;
    // La última partida continúa en la página siguiente cuando esta también es de tabla.
    const nextIsTable = p < o.pages && kinds[p] === 'tabla';
    for (let i = 0; i < perPage; i++) {
      if (rand() < 0.12) { chapterIdx++; b.chapter(CHAPTERS[chapterIdx % CHAPTERS.length]); }
      const nLines = 1 + Math.floor(rand() * 3);
      const lines = Array.from({ length: nLines }, (_, li) => {
        const ws = Array.from({ length: 6 + Math.floor(rand() * 6) }, () => WORDS[Math.floor(rand() * WORDS.length)]);
        const t = ws.join(' ');
        return li === 0 ? t.charAt(0).toUpperCase() + t.slice(1) : t;
      });
      const qty = String(1 + Math.floor(rand() * 9)) + '.00';
      const priceCents = BigInt(1000 + Math.floor(rand() * 9_000_000));
      const price = `${priceCents / 100n}.${(priceCents % 100n).toString().padStart(2, '0')}`;
      const amount = (BigInt(qty.replace('.', '')) * priceCents + 50n) / 100n;
      const split = i === perPage - 1 && nextIsTable && p % 3 === 0;
      if (split) continued++;
      b.item({ key: `P. ${String(keyN++).padStart(4, '0')}`, lines: split ? [...lines, 'renglón que continúa', 'en la página siguiente'] : lines,
        unit: 'pza.', qty, price, amountCents: amount }, split ? { splitAfter: lines.length } : {});
    }
  }
  const pdf = b.finish({ notes: ['Condiciones de pago: se cubrirá el 50% de anticipo, el 30% contra avance y el 20% para finiquito.'] });
  return {
    pdf, pageCount: b.pages.length, kinds,
    expected: { items: b.items.length, sumCents: b.sumCents, scans: kinds.filter(k => k === 'escaneo').length, continued },
  };
}
