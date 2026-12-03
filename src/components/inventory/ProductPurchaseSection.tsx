import React, { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { financeService, isPurchaseExpense } from '../../finance/services/financeService';
import type { FinanceExpense } from '../../finance/types';
import { emptyPurchaseDraft, toPurchaseCost, validatePurchaseDraft } from '../../lib/containerPurchase';
import { formatCurrency, formatLocalDate } from '../../lib/utils';
import { ContainerPurchaseFields } from './ContainerPurchaseFields';

const today = () => new Date().toLocaleDateString('en-CA');
const message = (error: any) => error?.message || 'No fue posible procesar la compra.';

/** Compra del activo: se guarda como egreso en Finanzas. Montar con key={productId}. */
export const ProductPurchaseSection: React.FC<{
  productId: string;
  internalId: string;
  userId?: string | null;
}> = ({ productId, internalId, userId }) => {
  const [expenses, setExpenses] = useState<FinanceExpense[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState(() => emptyPurchaseDraft(today()));
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setExpenses(await financeService.listContainerPurchaseExpenses(productId));
    } catch (nextError) {
      setExpenses(null);
      setLoadError(message(nextError));
    }
  }, [productId]);

  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    const problem = validatePurchaseDraft(draft);
    if (problem) { setError(problem); return; }
    setSaving(true);
    setError(null);
    try {
      await financeService.registerContainerPurchaseCost({
        ...toPurchaseCost(draft), inventoryItemId: productId, internalId, userId: userId || null,
      });
    } catch (nextError) {
      setError(message(nextError));
    }
    // Se vuelve a consultar también tras un error: la compra pudo quedar guardada en parte.
    await load();
    setSaving(false);
  };

  return (
    <div className="space-y-4">
      <h3 className="text-[11px] font-black text-zinc-400 uppercase tracking-[0.2em] border-b border-zinc-100 pb-3">
        Costo de compra
      </h3>
      {error && <p role="alert" className="rounded-xl border border-rose-100 bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
      {loadError ? (
        <p role="alert" className="text-sm text-rose-700">
          No se pudo consultar la compra: {loadError}{' '}
          <button type="button" onClick={() => void load()} className="font-bold underline">Reintentar</button>
        </p>
      ) : expenses === null ? (
        <Loader2 className="h-5 w-5 animate-spin text-zinc-400" />
      ) : (
        <>
        <ul className="space-y-2">
          {expenses.map(expense => (
            <li key={expense.id} className="flex items-center justify-between gap-3 rounded-2xl border border-zinc-100 bg-zinc-50 px-4 py-3">
              <span className="text-sm font-semibold text-zinc-900">
                {expense.concept}
                <span className="block text-xs font-medium text-zinc-500">{formatLocalDate(expense.expenseDate)}</span>
              </span>
              <span className="text-sm font-black text-zinc-900">{formatCurrency(Number(expense.paidAmount ?? expense.amount))}</span>
            </li>
          ))}
        </ul>
        {!expenses.some(isPurchaseExpense) && (
        <div className="space-y-4">
          <p className="text-sm text-zinc-500">
            Sin compra ligada a este activo. Si ya la capturaste en Finanzas → Egresos sin ligarla al contenedor, no la repitas.
          </p>
          <ContainerPurchaseFields value={draft} onChange={setDraft} />
          <button type="button" onClick={() => void save()} disabled={saving}
            className="flex w-full items-center justify-center gap-2 rounded-2xl bg-zinc-900 py-4 text-xs font-black uppercase tracking-widest text-white disabled:opacity-50">
            {saving && <Loader2 size={14} className="animate-spin" />}
            {saving ? 'Guardando…' : 'Registrar compra'}
          </button>
        </div>
        )}
        </>
      )}
    </div>
  );
};
