import React, { useRef, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import type { RentalPayment, RentalTaxBasis } from '../../types';
import { businessDate } from '../../lib/businessTime';
import { estimateSplit, initialSettlement, TAX_BASIS_LABELS, validateSettlement, type Settlement } from '../../lib/rentalSettlement';
import { parseAmount } from '../../lib/closeOpportunity';
import { formatMoney } from '../../lib/quoteMath';
import { formatLocalDate } from '../../lib/utils';

interface Props {
  payment: RentalPayment;
  client: string;
  /** La fila cambió o dejó de estar pendiente desde que se abrió el formulario. */
  stale: boolean;
  onClose: () => void;
  onConfirm: (settlement: Settlement) => Promise<void>;
}

const field = 'w-full border border-gray-300 rounded-lg px-3 py-3 md:py-2 text-base md:text-sm focus:ring-2 focus:ring-blue-500 outline-none';
const label = 'block text-xs font-medium text-gray-700 mb-1';

export const ConfirmPaymentModal: React.FC<Props> = ({ payment, client, stale, onClose, onConfirm }) => {
  const today = businessDate(new Date());
  const [draft, setDraft] = useState(() => initialSettlement(payment.expected_amount, today));
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);

  const set = (changes: Partial<typeof draft>) => { setError(null); setDraft(previous => ({ ...previous, ...changes })); };
  const result = validateSettlement(draft, Number(payment.expected_amount), today);
  const amount = parseAmount(draft.amount);
  const difference = amount > 0 ? Math.round(Number(payment.expected_amount) * 100 - amount * 100) / 100 : 0;
  const estimate = amount > 0 ? estimateSplit(amount) : null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (inFlight.current || stale || !result.value) return;
    inFlight.current = true;
    setSubmitting(true);
    try {
      await onConfirm(result.value);
    } catch (err: any) {
      setError(err?.message || 'No fue posible confirmar el pago.');
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Validar pago">
      <div className="absolute inset-0 bg-black/50" onClick={() => !submitting && onClose()} />
      <form onSubmit={submit} noValidate className="relative bg-white rounded-xl shadow-xl w-full max-w-md p-6 max-h-[92vh] overflow-y-auto space-y-4">
        <h3 className="text-lg font-bold flex items-center gap-2 text-green-700"><CheckCircle2 className="w-5 h-5" /> Validar pago</h3>
        <div className="bg-gray-50 p-3 rounded-lg text-sm">
          <p><span className="font-medium">Cliente:</span> {client}</p>
          <p><span className="font-medium">Periodo de obligación:</span> {payment.payment_period.slice(0, 7)}</p>
          <p><span className="font-medium">Fecha límite:</span> {formatLocalDate(payment.payment_due_date)}</p>
          <p><span className="font-medium">Importe esperado:</span> {formatMoney(payment.expected_amount)}</p>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label><span className={label}>Fecha real de pago</span>
            <input type="date" className={field} max={today} value={draft.paidAt} onChange={e => set({ paidAt: e.target.value })} /></label>
          <label><span className={label}>Monto efectivamente recibido</span>
            <input inputMode="decimal" className={field} value={draft.amount} onChange={e => set({ amount: e.target.value })} /></label>
        </div>
        {difference > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-2">
            <p className="text-xs font-semibold text-amber-800">
              Diferencia de {formatMoney(difference)}: se registra como ajuste o condonación, no como dinero cobrado.
              Si el cliente todavía la debe, no confirmes el pago.
            </p>
            <label><span className={label}>Motivo de la liquidación final</span>
              <textarea className={`${field} h-16`} value={draft.reason} onChange={e => set({ reason: e.target.value })} /></label>
          </div>
        )}
        <label className="block"><span className={label}>Desglose fiscal</span>
          <select className={field} value={draft.taxBasis} onChange={e => set({ taxBasis: e.target.value as RentalTaxBasis })}>
            {(Object.keys(TAX_BASIS_LABELS) as RentalTaxBasis[]).map(key => <option key={key} value={key}>{TAX_BASIS_LABELS[key]}</option>)}
          </select>
        </label>
        {draft.taxBasis === 'EXACT_FROM_SOURCE' && (
          <div className="grid grid-cols-2 gap-3">
            <label><span className={label}>Base según comprobante</span>
              <input inputMode="decimal" className={field} value={draft.subtotal} onChange={e => set({ subtotal: e.target.value })} /></label>
            <label><span className={label}>IVA según comprobante</span>
              <input inputMode="decimal" className={field} value={draft.tax} onChange={e => set({ tax: e.target.value })} /></label>
          </div>
        )}
        {draft.taxBasis === 'ESTIMATED_GROSS_16' && estimate && (
          <p className="text-xs text-gray-600">Estimado: base {formatMoney(estimate.subtotal)} · IVA {formatMoney(estimate.tax)}. No es un CFDI.</p>
        )}
        {draft.taxBasis === 'UNCLASSIFIED' && <p className="text-xs text-gray-600">Se guarda solo el total, sin base ni IVA.</p>}
        <label className="block"><span className={label}>URL del comprobante{draft.taxBasis === 'EXACT_FROM_SOURCE' ? '' : ' (opcional)'}</span>
          <input type="url" className={field} placeholder="https://..." value={draft.receiptUrl} onChange={e => set({ receiptUrl: e.target.value })} /></label>
        <label className="block"><span className={label}>Notas (opcional)</span>
          <textarea className={`${field} h-16`} placeholder="Referencia o comentario..." value={draft.notes} onChange={e => set({ notes: e.target.value })} /></label>
        {stale && <p role="alert" className="text-xs font-bold text-rose-700">Este pago cambió. Cierra y vuelve a abrirlo antes de confirmar.</p>}
        {(error || result.error) && <p role="alert" className="text-xs font-medium text-rose-700">{error || result.error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={submitting} className="px-4 py-2 text-sm text-gray-600 hover:bg-gray-50 rounded-lg">Cancelar</button>
          <button type="submit" disabled={submitting || stale || !result.value} className="px-4 py-2 text-sm text-white rounded-lg shadow-sm bg-green-600 hover:bg-green-700 disabled:opacity-50">
            {submitting ? 'Guardando…' : 'Confirmar pago'}
          </button>
        </div>
      </form>
    </div>
  );
};
