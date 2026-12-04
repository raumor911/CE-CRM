import type { RentalPayment, RentalTaxBasis } from '../types';
import { parseAmount } from './closeOpportunity';

export const TAX_BASIS_LABELS: Record<RentalTaxBasis, string> = {
  ESTIMATED_GROSS_16: 'Estimado (IVA 16% incluido)',
  EXACT_FROM_SOURCE: 'Exacto (según comprobante)',
  UNCLASSIFIED: 'No clasificado',
};

const toCents = (value: number) => Math.round(value * 100);

/** Misma regla que el servidor: base = total / 1.16, IVA = diferencia. */
export const estimateSplit = (amount: number) => {
  const cents = toCents(amount);
  const base = Math.round((cents * 100) / 116);
  return { subtotal: base / 100, tax: (cents - base) / 100 };
};

export interface SettlementDraft {
  paidAt: string;
  amount: string;
  taxBasis: RentalTaxBasis;
  subtotal: string;
  tax: string;
  reason: string;
  receiptUrl: string;
  notes: string;
}

export interface Settlement {
  paidAt: string;
  paidAmount: number;
  taxBasis: RentalTaxBasis;
  subtotal: number | null;
  tax: number | null;
  adjustmentReason: string | null;
  receiptUrl: string | null;
  notes: string | null;
}

export const initialSettlement = (expected: number, today: string): SettlementDraft => ({
  paidAt: today, amount: Number(expected).toFixed(2), taxBasis: 'ESTIMATED_GROSS_16',
  subtotal: '', tax: '', reason: '', receiptUrl: '', notes: '',
});

/** Validación de captura. La base de datos vuelve a validar todo. */
export const validateSettlement = (
  draft: SettlementDraft, expected: number, today: string,
): { error: string; value: null } | { error: null; value: Settlement } => {
  const fail = (error: string) => ({ error, value: null });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.paidAt)) return fail('Captura la fecha real de pago.');
  if (draft.paidAt > today) return fail('La fecha real de pago no puede ser futura.');
  const amount = parseAmount(draft.amount);
  if (!(amount > 0)) return fail('El monto recibido debe ser mayor a $0, con máximo dos decimales.');
  if (toCents(amount) > toCents(expected)) return fail('El monto recibido no puede ser mayor que el esperado.');
  const adjusted = toCents(amount) < toCents(expected);
  if (adjusted && !draft.reason.trim()) {
    return fail('Explica la liquidación final. Si el cliente todavía debe saldo, no confirmes el pago.');
  }
  const receiptUrl = draft.receiptUrl.trim() || null;
  let subtotal: number | null = null;
  let tax: number | null = null;
  if (draft.taxBasis === 'EXACT_FROM_SOURCE') {
    if (!receiptUrl) return fail('Un desglose exacto requiere la URL del comprobante que lo respalda.');
    subtotal = parseAmount(draft.subtotal);
    tax = parseAmount(draft.tax);
    if (Number.isNaN(subtotal) || Number.isNaN(tax)) return fail('Captura la base y el IVA del comprobante.');
    if (toCents(subtotal) + toCents(tax) !== toCents(amount)) return fail('La base más el IVA deben sumar el monto recibido.');
  } else if (draft.taxBasis === 'ESTIMATED_GROSS_16') {
    ({ subtotal, tax } = estimateSplit(amount));
  }
  return {
    error: null,
    value: {
      paidAt: draft.paidAt, paidAmount: amount, taxBasis: draft.taxBasis, subtotal, tax,
      adjustmentReason: adjusted ? draft.reason.trim() : null, receiptUrl, notes: draft.notes.trim() || null,
    },
  };
};

/** Deuda antigua primero: periodo, fecha límite y renta. */
export const sortPastDue = <T extends Pick<RentalPayment, 'payment_period' | 'payment_due_date' | 'rental_id'>>(rows: T[]): T[] =>
  [...rows].sort((a, b) => a.payment_period.localeCompare(b.payment_period) ||
    a.payment_due_date.localeCompare(b.payment_due_date) || a.rental_id.localeCompare(b.rental_id));

export const daysPastDue = (dueDate: string, today: string): number =>
  Math.max(0, Math.round((Date.parse(today) - Date.parse(dueDate.slice(0, 10))) / 86_400_000));

export const pendingTotal = (rows: Pick<RentalPayment, 'status' | 'expected_amount'>[]): number =>
  rows.filter(row => row.status === 'pending_confirmation')
    .reduce((total, row) => total + toCents(Number(row.expected_amount)), 0) / 100;
