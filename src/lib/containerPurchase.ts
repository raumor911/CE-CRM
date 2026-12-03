import { parseAmount } from './closeOpportunity';

export interface PurchaseDraft {
  amount: string;
  date: string;
  supplier: string;
  freight: string;
}

export const emptyPurchaseDraft = (today: string): PurchaseDraft => ({ amount: '', date: today, supplier: '', freight: '' });

export const hasPurchaseData = (draft: PurchaseDraft) =>
  [draft.amount, draft.supplier, draft.freight].some(value => value.trim() !== '');

export const validatePurchaseDraft = (draft: PurchaseDraft): string | null => {
  if (!(parseAmount(draft.amount) > 0)) return 'Captura un costo de compra mayor a cero.';
  if (!draft.date) return 'La fecha de compra es obligatoria.';
  if (draft.freight.trim() && !(parseAmount(draft.freight) > 0)) return 'El flete debe ser mayor a cero o quedar vacío.';
  return null;
};

export const toPurchaseCost = (draft: PurchaseDraft) => ({
  acquisition_amount: parseAmount(draft.amount),
  acquisition_date: draft.date,
  supplier_name: draft.supplier.trim() || undefined,
  freight_amount: draft.freight.trim() ? parseAmount(draft.freight) : undefined,
});
