/**
 * Aritmética exacta de Cotizaciones PMO. Cantidades y precios viajan como texto decimal (máx. 6 decimales) y los
 * importes como centavos enteros, igual que en PostgreSQL: importe = round(cantidad × precio × 100), mitad hacia
 * arriba. Nunca se usa punto flotante para un importe.
 */

export type NumberConvention = 'mx' | 'eu';

const DEC_RE = /^[0-9]{1,13}(\.[0-9]{1,6})?$/;

export function isDecimalString(v: string | null | undefined): v is string {
  return typeof v === 'string' && DEC_RE.test(v);
}

/** Normaliza lo que escribe una persona («1,234.5», «3») a texto decimal; null si no es válido. */
export function normalizeDecimalInput(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const s = String(raw).replace(/[\s$]/g, '').replace(/,/g, '');
  if (s === '') return null;
  return DEC_RE.test(s) ? s : null;
}

const scaled = (v: string): { n: bigint; scale: number } => {
  const [i, f = ''] = v.split('.');
  return { n: BigInt(i + f), scale: f.length };
};

/** División entera con redondeo a la mitad lejos de cero, como round(numeric) de PostgreSQL. */
export function divRound(num: bigint, den: bigint): bigint {
  const neg = (num < 0n) !== (den < 0n);
  const a = num < 0n ? -num : num;
  const b = den < 0n ? -den : den;
  const q = (a * 2n + b) / (b * 2n);
  return neg ? -q : q;
}

/** cantidad × precio unitario en centavos. */
export function lineCents(quantity: string, unitPrice: string): bigint {
  const q = scaled(quantity);
  const p = scaled(unitPrice);
  return divRound(q.n * p.n * 100n, 10n ** BigInt(q.scale + p.scale));
}

/** centavos × tasa (texto decimal) redondeado al centavo. */
export function taxCents(subtotalCents: bigint, rate: string): bigint {
  const r = scaled(rate);
  return divRound(subtotalCents * r.n, 10n ** BigInt(r.scale));
}

export function formatCents(c: bigint | number | string | null | undefined, opts: { sign?: boolean } = {}): string {
  if (c == null || c === '') return '—';
  const v = BigInt(c);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const int = (a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const body = `$${int}.${(a % 100n).toString().padStart(2, '0')}`;
  return neg ? `−${body}` : opts.sign && v > 0n ? `+${body}` : body;
}

export function formatDecimal(v: string | number | null | undefined): string {
  if (v == null || v === '') return '—';
  const s = String(v);
  const [i, f] = s.split('.');
  const int = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (f ?? '').replace(/0+$/, '');
  return frac.length ? `${int}.${frac.length < 2 ? frac.padEnd(2, '0') : frac}` : `${int}.00`;
}

const MX_RE = /^\d{1,3}(,\d{3})+(\.\d{1,6})?$|^\d+\.\d{1,6}$/;
const EU_RE = /^\d{1,3}(\.\d{3})+(,\d{1,6})?$|^\d+,\d{1,6}$/;
const MONEY_MX = /^\d{1,3}(,\d{3})*\.\d{2}$|^\d+\.\d{2}$/;
const MONEY_EU = /^\d{1,3}(\.\d{3})*,\d{2}$|^\d+,\d{2}$/;

const cleanNumber = (raw: string): string => raw.replace(/^\$\s*/, '').replace(/\s*(MXN|M\.N\.)$/i, '').trim();

/** ¿Parece importe monetario con dos decimales? Devuelve qué convenciones lo admiten. */
export function moneyConventions(raw: string): NumberConvention[] {
  const s = cleanNumber(raw);
  const out: NumberConvention[] = [];
  if (MONEY_MX.test(s)) out.push('mx');
  if (MONEY_EU.test(s)) out.push('eu');
  return out;
}

export interface ParsedNumber { value: string; ambiguous: boolean }

/**
 * Lee un número impreso. Con «1,000» o «1.000» sin convención conocida el resultado es ambiguo: la persona decide.
 */
export function parseNumberToken(raw: string, convention: NumberConvention | null): ParsedNumber | null {
  const s = cleanNumber(raw);
  if (!/^\d[\d.,]*$/.test(s)) return null;
  const mx = MX_RE.test(s) || /^\d+$/.test(s);
  const eu = EU_RE.test(s) || /^\d+$/.test(s);
  if (!mx && !eu) return null;
  const toMx = (t: string) => t.replace(/,/g, '');
  const toEu = (t: string) => t.replace(/\./g, '').replace(',', '.');
  const pick = (c: NumberConvention) => (c === 'mx' ? toMx(s) : toEu(s));
  let value: string;
  let ambiguous = false;
  if (mx && eu) {
    // «1,234» o «1.234»: sin convención del documento no se sabe si son miles o decimales.
    const c = convention ?? 'mx';
    value = pick(c);
    ambiguous = convention == null && /[.,]/.test(s) && !/^\d+$/.test(s);
  } else value = pick(mx ? 'mx' : 'eu');
  if (!mx && convention === 'mx') ambiguous = true;
  if (!eu && convention === 'eu') ambiguous = true;
  const trimmed = value.replace(/^0+(?=\d)/, '');
  return DEC_RE.test(trimmed) ? { value: trimmed, ambiguous } : null;
}

export function decimalToCents(v: string): bigint {
  return lineCents(v, '1');
}

/** Reparte el total por porcentajes; el último absorbe el redondeo para que la suma sea exacta. */
export function splitByPercent(totalCents: bigint, pcts: string[]): bigint[] {
  let rest = totalCents;
  return pcts.map((p, i) => {
    if (i === pcts.length - 1) return rest;
    const part = divRound(totalCents * scaled(p).n, 100n * 10n ** BigInt(scaled(p).scale));
    rest -= part;
    return part;
  });
}

/** «0.16» → «16 %». */
export const formatRate = (rate: string | number | null | undefined): string => {
  if (rate == null || rate === '') return '—';
  const pct = Number(rate) * 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(2)} %`;
};
