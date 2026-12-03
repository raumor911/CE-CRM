import React, { useMemo, useRef, useState } from 'react';
import { AlertCircle, Loader2, Search, X } from 'lucide-react';
import { useAddInventoryContainer } from '../../hooks/useAddInventoryContainer';
import type { RentalWithItems } from '../../hooks/useRentals';
import { cn } from '../../lib/utils';
import { parseAmount } from '../../lib/closeOpportunity';
import {
  containerTotals, isEligibleForActiveRental, productLineDescription, quotePrefill, rentalProductTypes,
  searchProducts, validateContainerDraft,
} from '../../lib/rentalInventory';

interface Props {
  rental: RentalWithItems;
  onClose: () => void;
  onSubmit: (productId: string, subtotalMonthly: number) => Promise<void>;
}

const money = (value: number) => new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(value);
const inputClass = 'w-full rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-base md:text-sm text-zinc-900 outline-none focus:ring-2 focus:ring-indigo-500 disabled:text-zinc-500';

export const AddInventoryContainerModal: React.FC<Props> = ({ rental, onClose, onSubmit }) => {
  const { products, unavailableIds, category, quotes, loading, error: loadError, reload } = useAddInventoryContainer(rental.lead_id);
  const [query, setQuery] = useState('');
  const [productId, setProductId] = useState<string | null>(null);
  const [typedAmount, setTypedAmount] = useState<string | null>(null);
  const [quoteConfirmed, setQuoteConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);

  const eligible = useMemo(
    () => products.filter(product => isEligibleForActiveRental(product, category, unavailableIds)),
    [products, category, unavailableIds],
  );
  const visible = searchProducts(eligible, query);
  // Si tras recargar el producto dejó de ser elegible, la selección desaparece.
  const selected = eligible.find(product => product.id === productId) ?? null;
  const prefill = useMemo(() => quotePrefill(quotes), [quotes]);
  const fromQuote = typedAmount === null && selected !== null && prefill !== null;
  const amount = typedAmount ?? (fromQuote ? String(prefill!.amount) : '');
  const parsed = parseAmount(amount);
  const totals = parsed > 0 ? containerTotals(rental.monthly_amount_total, rental.items, parsed) : null;
  const active = rental.status === 'active';
  const problem = validateContainerDraft({ productId: selected?.id ?? null, amount, fromQuote, quoteConfirmed });
  const types = rentalProductTypes(category);

  const close = () => { if (!inFlight.current) onClose(); };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (inFlight.current || !active) return;
    if (problem) { setError(problem); return; }
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(selected!.id, parsed);
      onClose();
    } catch (err: any) {
      // No se reintenta solo: se muestra el motivo y se vuelve a consultar el inventario.
      setError(err?.message || 'No fue posible agregar el contenedor.');
      setQuoteConfirmed(false);
      await reload();
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={close} />
      <form onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="add-container-title"
        className="relative flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-3xl bg-white shadow-2xl">
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-zinc-100 p-5">
          <div className="min-w-0">
            <h2 id="add-container-title" className="text-lg font-bold text-zinc-900">Agregar contenedor desde Inventario</h2>
            <p className="truncate text-xs font-medium text-zinc-500">{rental.customer_name}</p>
          </div>
          <button type="button" onClick={close} disabled={submitting} aria-label="Cerrar" className="rounded-full p-2 text-zinc-500 hover:bg-zinc-100">
            <X size={20} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {(error || loadError || !active) && (
            <div role="alert" className="flex items-start gap-3 rounded-xl border border-rose-500/20 bg-rose-500/10 p-3">
              <AlertCircle size={16} className="mt-0.5 shrink-0 text-rose-500" />
              <div className="space-y-1 text-xs font-medium text-rose-700">
                {!active && <p>La renta ya no está activa.</p>}
                {error && <p>{error}</p>}
                {loadError && (
                  <p>{loadError} <button type="button" onClick={() => void reload()} className="font-bold underline">Reintentar consulta</button></p>
                )}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <label htmlFor="container-search" className="text-xs font-bold uppercase tracking-wider text-zinc-500">Producto disponible</label>
            <div className="relative">
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
              <input id="container-search" className={cn(inputClass, 'pl-9')} placeholder="Buscar por ID, número físico, tipo o ubicación"
                value={query} onChange={event => setQuery(event.target.value)} disabled={submitting} />
            </div>
            {types && <p className="text-[11px] text-zinc-500">La oportunidad ligada ({category}) admite: {types.join(', ')}.</p>}
          </div>

          <div role="radiogroup" aria-label="Productos elegibles" className="max-h-52 space-y-2 overflow-y-auto">
            {loading && products.length === 0 ? (
              <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-zinc-400" /></div>
            ) : visible.length === 0 ? (
              <p className="rounded-xl border border-dashed border-zinc-200 bg-zinc-50 p-4 text-center text-xs text-zinc-500">
                {eligible.length === 0
                  ? 'No hay productos elegibles: deben estar Disponibles, habilitados para renta, sin asignación ni venta.'
                  : 'Ningún producto elegible coincide con la búsqueda.'}
              </p>
            ) : visible.map(product => (
              <label key={product.id} className={cn('flex cursor-pointer items-center gap-3 rounded-xl border p-3',
                selected?.id === product.id ? 'border-indigo-500 bg-indigo-50' : 'border-zinc-200 bg-white hover:bg-zinc-50')}>
                <input type="radio" name="container-product" value={product.id} checked={selected?.id === product.id} disabled={submitting}
                  onChange={() => { setProductId(product.id); setQuoteConfirmed(false); setError(null); }} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-bold text-zinc-900">
                    {product.internal_id}{product.physical_number ? ` · No. físico ${product.physical_number}` : ''}
                  </span>
                  <span className="block text-xs text-zinc-500">{product.product_type} · {product.condition} · {product.location}</span>
                </span>
                <span className="rounded-lg border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-700">
                  {product.operational_status}
                </span>
              </label>
            ))}
          </div>

          {selected && (
            <div className="space-y-3 rounded-2xl border border-zinc-200 p-4">
              <div className="grid grid-cols-[1fr_5rem] gap-3">
                <label className="space-y-1 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                  Descripción (de Inventario)
                  <input className={inputClass} value={productLineDescription(selected)} readOnly disabled />
                </label>
                <label className="space-y-1 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                  Cant.
                  <input className={inputClass} value="1" readOnly disabled />
                </label>
              </div>
              <label className="block space-y-1 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                Renta mensual sin IVA por unidad (MXN)
                <input className={inputClass} inputMode="decimal" value={amount} disabled={submitting} placeholder="0.00"
                  onChange={event => { setTypedAmount(event.target.value); setError(null); }} />
              </label>
              {fromQuote && (
                <label className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                  <input type="checkbox" className="mt-0.5" checked={quoteConfirmed} disabled={submitting}
                    onChange={event => { setQuoteConfirmed(event.target.checked); setError(null); }} />
                  <span>
                    Precio del contenedor en la cotización aceptada {prefill!.folios.join(', ')}. Confirmo que {money(prefill!.amount)} es la renta mensual sin IVA de este contenedor.
                    {prefill!.excluded.length > 0 && <span className="mt-1 block">No se cobra cada mes: {prefill!.excluded.join(', ')}.</span>}
                  </span>
                </label>
              )}
              {totals && (
                <dl className="space-y-1 text-xs text-zinc-600">
                  <div className="flex justify-between"><dt>IVA 16%</dt><dd>{money(totals.line.tax)}</dd></div>
                  <div className="flex justify-between"><dt>Total mensual del contenedor</dt><dd className="font-bold text-zinc-900">{money(totals.line.total)}</dd></div>
                  <div className="flex justify-between border-t border-zinc-100 pt-1">
                    <dt>Total mensual de la renta</dt><dd className="font-bold text-zinc-900">{money(totals.current)} → {money(totals.next)}</dd>
                  </div>
                </dl>
              )}
              {totals?.headerMismatch && (
                <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                  El total actual de la renta no coincide con la suma de sus renglones. Al guardar se recalcula desde los renglones; revisa que el nuevo total sea correcto.
                </p>
              )}
            </div>
          )}

          <p className="text-xs text-zinc-600">
            Se agrega el contenedor a la renta y pasa a Rentada. Se actualiza el total mensual de la renta; los pagos ya generados no cambian.
          </p>
        </div>

        <div className="flex shrink-0 justify-end gap-2 border-t border-zinc-100 bg-zinc-50 p-4">
          <button type="button" onClick={close} disabled={submitting} className="rounded-xl px-4 py-3 text-sm font-bold text-zinc-600 hover:bg-zinc-100">Cancelar</button>
          <button type="submit" disabled={submitting || loading || !active || !selected || !!loadError}
            className="flex items-center gap-2 rounded-xl bg-zinc-900 px-5 py-3 text-sm font-bold text-white hover:bg-zinc-800 disabled:opacity-50">
            {submitting && <Loader2 size={16} className="animate-spin" />}
            {submitting ? 'Guardando…' : 'Agregar a la renta'}
          </button>
        </div>
      </form>
    </div>
  );
};
