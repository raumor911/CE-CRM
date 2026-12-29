import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Loader2, RefreshCw, X } from 'lucide-react';
import type { Lead } from '../../types';
import { useCloseOpportunity } from '../../hooks/useCloseOpportunity';
import {
  buildCloseRequest, getClosureOperation, isEligibleProduct, parseAmount, quotedUnits, rentalTotals,
  quoteMonthlyRent, quoteNonMonthlyConcepts, uniformMonthlyPrice, validateCloseDraft, type CloseDraft, type CloseLeadRequest, type RentalDraft,
} from '../../lib/closeOpportunity';
import { formatMoney } from '../../lib/quoteMath';
import { TAX_RATE } from '../../config/quoteDefaults';
import { cn } from '../../lib/utils';
import { businessDate } from '../../lib/businessTime';

interface Props {
  lead: Lead;
  mode: 'close' | 'regularize';
  /** Cambios que la vista pedía guardar junto con el cierre (hito financiero). */
  pendingUpdates: Partial<Lead>;
  onCancel: () => void;
  /** Lanza un error legible si el servidor rechaza; en ese caso nada cambió. */
  onSubmit: (request: CloseLeadRequest, productLabels: string[]) => Promise<void>;
}

const field = 'w-full px-4 py-3 rounded-xl border border-zinc-200 bg-zinc-50 text-base md:text-sm text-zinc-900 focus:ring-2 focus:ring-indigo-500 outline-none';
const label = 'text-[10px] font-bold uppercase tracking-widest text-zinc-500';
const heading = 'text-sm font-bold text-zinc-900 border-b border-zinc-100 pb-2';

export const CloseOpportunityModal: React.FC<Props> = ({ lead, mode, pendingUpdates, onCancel, onSubmit }) => {
  const operation = getClosureOperation(lead.category)!;
  const regularize = mode === 'regularize';
  const { products, assignedIds, activeRentals, quotes, closureState, loading, error: loadError, reload } = useCloseOpportunity(lead);

  const [selected, setSelected] = useState<string[]>([]);
  const [withoutInventory, setWithoutInventory] = useState(false);
  const [reason, setReason] = useState('');
  const [financialConfirmed, setFinancialConfirmed] = useState(false);
  const [advanceAmount, setAdvanceAmount] = useState(Number(lead.monto_anticipo_real) > 0 ? String(lead.monto_anticipo_real) : '');
  const [paidAt, setPaidAt] = useState('');
  const [rental, setRental] = useState<RentalDraft>({
    customerName: lead.lead_name || '', startDate: '', endDate: '', location: '', quoteId: '', amounts: {},
  });
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const { closure, isCurrent } = closureState;
  const keepAssignment = !regularize && isCurrent && closure !== null && !closure.no_inventory_reason;
  const activeRental = activeRentals.length === 1 ? activeRentals[0] : null;
  const quote = quotes.find(q => q.id === rental.quoteId) ?? null;
  const taxRate = quote ? Number(quote.tax_rate) : TAX_RATE;
  // Para comparar cantidades: la elegida, o la única aceptada.
  const reference = quote ?? (quotes.length === 1 ? quotes[0] : null);

  const applyQuote = (id: string) => {
    const chosen = quotes.find(q => q.id === id);
    setRental(previous => {
      const price = chosen ? uniformMonthlyPrice(chosen) : null;
      return {
        ...previous,
        quoteId: id,
        customerName: chosen?.customer_name || lead.lead_name || '',
        location: chosen?.delivery_location || previous.location,
        amounts: price === null ? previous.amounts : Object.fromEntries(selected.map(pid => [pid, String(price)])),
      };
    });
  };

  // Con una sola cotización aceptada no hay ambigüedad: se usa como prellenado, editable.
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current || operation !== 'rental' || quotes.length !== 1) return;
    prefilled.current = true; // Una sola vez: una recarga no pisa lo que la persona haya cambiado.
    applyQuote(quotes[0].id);
  }, [quotes]);

  // Reapertura de un cierre sin inventario: se conserva su motivo como punto de partida.
  useEffect(() => {
    if (!regularize && closure?.no_inventory_reason) {
      setWithoutInventory(true);
      setReason(closure.no_inventory_reason);
    }
  }, [closure?.no_inventory_reason, regularize]);

  const rows = useMemo(
    () => products
      .map(product => ({ product, eligible: isEligibleProduct(product, lead.category, assignedIds, lead.id) }))
      // Lo ya seleccionado no desaparece si dejó de estar disponible: se señala para que se corrija.
      .filter(row => row.eligible || selected.includes(row.product.id)),
    [products, assignedIds, selected, lead.category, lead.id],
  );
  const selectedProducts = products.filter(p => selected.includes(p.id));

  const toggle = (id: string) => {
    setError(null);
    setSelected(previous => previous.includes(id) ? previous.filter(x => x !== id) : [...previous, id]);
    const price = quote ? uniformMonthlyPrice(quote) : null;
    if (price !== null) {
      setRental(previous => previous.amounts[id] ? previous : { ...previous, amounts: { ...previous.amounts, [id]: String(price) } });
    }
  };

  const draft: CloseDraft = {
    operation, regularize, keepAssignment, productIds: selected, withoutInventory, reason,
    needsFinancialConfirmation: !regularize && !(lead.payment_confirmed === true && Boolean(lead.contract_signed_at)),
    financialConfirmed, advanceAmount, paidAt, hasActiveRental: activeRental !== null, rental,
  };
  const capturesRental = operation === 'rental' && !keepAssignment && !activeRental;
  const totals = rentalTotals(selected.map(id => parseAmount(rental.amounts[id] ?? '') || 0), taxRate);
  const blocked = loading || Boolean(loadError) || activeRentals.length > 1;

  const monthlyLabel = (q: (typeof quotes)[number]) => {
    const monthly = quoteMonthlyRent(q);
    if (monthly.units === 0) return `${q.folio} · sin concepto de contenedor`;
    return `${q.folio} · ${formatMoney(monthly.total)} al mes con IVA${monthly.units > 1 ? ` (${monthly.units} equipos)` : ''}`;
  };
  const excluded = quote ? quoteNonMonthlyConcepts(quote) : [];

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (inFlight.current || blocked) return;
    const invalid = validateCloseDraft(draft);
    if (invalid) { setError(invalid); return; }
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const labels = keepAssignment ? closureState.productLabels
        : withoutInventory ? [] : selectedProducts.map(p => p.internal_id);
      await onSubmit(buildCloseRequest(lead.id, draft, pendingUpdates), labels);
    } catch (submitError: any) {
      setError(submitError?.message
        ? `${submitError.message}. Puedes corregir y reintentar: un reintento no duplica registros.`
        : 'No hubo respuesta del servidor. Puedes reintentar: un reintento no duplica registros.');
      void reload();
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const cancel = () => { if (!inFlight.current) onCancel(); };
  const title = regularize ? 'Asignar inventario' : 'Completar cierre';

  return (
    <div className="fixed inset-0 z-[150] flex items-center justify-center p-0 md:p-6" role="dialog" aria-modal="true" aria-label={title}>
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={cancel} />
      <form onSubmit={handleSubmit} noValidate className="relative w-full max-w-3xl h-full md:h-auto md:max-h-[92vh] bg-white md:rounded-3xl shadow-2xl flex flex-col overflow-hidden">
        <div className="p-5 md:p-6 border-b border-zinc-100 flex items-start justify-between gap-4 shrink-0">
          <div>
            <h2 className="text-xl font-bold text-zinc-900">{title}</h2>
            <p className="text-xs font-black uppercase tracking-widest text-indigo-600 mt-1">
              {operation === 'sale' ? 'Venta' : 'Renta'} · {lead.category}
            </p>
          </div>
          <button type="button" onClick={cancel} disabled={submitting} aria-label="Cerrar" className="p-2 hover:bg-zinc-100 rounded-full text-zinc-500 disabled:opacity-40">
            <X size={20} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-5 md:p-6">
        <fieldset disabled={submitting} className="space-y-6 min-w-0">
          <dl className="grid grid-cols-2 md:grid-cols-3 gap-3 bg-zinc-50 rounded-2xl p-4">
            {[
              ['Cliente', lead.lead_name], ['Proyecto', lead.project_name], ['Presupuesto', formatMoney(lead.budget || 0)],
              ['Teléfono', lead.phone], ['Correo', lead.email],
              ['Cotización aceptada', quotes.length
                ? quotes.map(q => operation === 'rental' ? monthlyLabel(q) : `${q.folio} · ${formatMoney(q.total)}`).join(', ')
                : 'Sin cotización aceptada'],
            ].map(([term, value]) => (
              <div key={term as string} className="min-w-0">
                <dt className={label}>{term}</dt>
                <dd className="text-sm font-semibold text-zinc-900 break-words">{value || 'Sin registrar'}</dd>
              </div>
            ))}
          </dl>

          {loadError && (
            <div role="alert" className="bg-rose-50 border border-rose-200 rounded-xl p-3 text-xs text-rose-700 font-medium flex items-center justify-between gap-3">
              <span>No fue posible consultar los datos del cierre: {loadError}</span>
              <button type="button" onClick={() => void reload()} className="font-bold flex items-center gap-1 shrink-0"><RefreshCw size={12} /> Reintentar</button>
            </div>
          )}
          {activeRentals.length > 1 && (
            <p role="alert" className="bg-rose-50 border border-rose-200 rounded-xl p-3 text-xs text-rose-700 font-medium">
              Esta oportunidad tiene {activeRentals.length} rentas activas. Corrige el módulo de Rentas antes de cerrar.
            </p>
          )}

          {keepAssignment ? (
            <p className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 text-sm text-emerald-800 font-medium">
              Esta oportunidad conserva su inventario asignado ({closureState.productLabels.join(', ')}). Volverá a Cierre sin cambios en inventario ni rentas.
            </p>
          ) : (
            <section className="space-y-3">
              <div className="flex items-center justify-between border-b border-zinc-100 pb-2">
                <h3 className="text-sm font-bold text-zinc-900">Productos que se entregan al cliente</h3>
                <span className="text-xs font-bold text-zinc-500">{withoutInventory ? 0 : selected.length} seleccionados</span>
              </div>
              {!withoutInventory && (loading && products.length === 0 ? (
                <div className="py-8 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-zinc-400" /></div>
              ) : rows.length === 0 ? (
                <p className="text-xs text-zinc-500 bg-zinc-50 rounded-xl p-4">
                  No hay productos elegibles. Deben ser compatibles, estar «Disponible», tener activada la alternativa «{operation === 'sale' ? 'Venta' : 'Renta'}» y no tener una renta asignada. Revísalo en Inventario.
                </p>
              ) : (
                <div className="border border-zinc-200 rounded-xl overflow-auto max-h-64">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-zinc-50 sticky top-0">
                      <tr className={label}>{['', 'Interno', 'No. físico', 'Tipo', 'Condición', 'Ubicación', 'Estado'].map((h, i) => <th key={i} className="px-3 py-2">{h}</th>)}</tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-100">
                      {rows.map(({ product, eligible }) => (
                        <tr key={product.id} onClick={() => toggle(product.id)} className={cn('cursor-pointer hover:bg-indigo-50/50', !eligible && 'bg-rose-50')}>
                          <td className="px-3 py-3">
                            <input type="checkbox" aria-label={`Seleccionar ${product.internal_id}`} checked={selected.includes(product.id)}
                              onClick={e => e.stopPropagation()} onChange={() => toggle(product.id)} />
                          </td>
                          <td className="px-3 py-3 font-black text-zinc-900 whitespace-nowrap">{product.internal_id}</td>
                          <td className="px-3 py-3">{product.physical_number || '—'}</td>
                          <td className="px-3 py-3 whitespace-nowrap">{product.product_type}</td>
                          <td className="px-3 py-3">{product.condition}</td>
                          <td className="px-3 py-3">{product.location}</td>
                          <td className={cn('px-3 py-3 font-semibold', eligible ? 'text-emerald-700' : 'text-rose-700')}>
                            {eligible ? product.operational_status : `Ya no disponible (${product.operational_status})`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
              {!withoutInventory && reference && selected.length > 0 && selected.length !== quotedUnits(reference) && (
                <p className="text-xs text-amber-700 font-medium">La cotización {reference.folio} indica {quotedUnits(reference)} equipo(s) y seleccionaste {selected.length}.</p>
              )}
              {operation === 'sale' && !regularize && (
                <div className="space-y-2">
                  <label className="flex items-center gap-2 text-xs font-semibold text-zinc-600">
                    <input type="checkbox" checked={withoutInventory} onChange={e => { setWithoutInventory(e.target.checked); setError(null); }} />
                    Excepción: cerrar sin asignar inventario (fabricación a la medida o equipo aún no dado de alta)
                  </label>
                  {withoutInventory && (
                    <textarea aria-label="Motivo para cerrar sin inventario" className={field} rows={2} placeholder="Motivo (queda registrado en el historial)"
                      value={reason} onChange={e => setReason(e.target.value)} />
                  )}
                </div>
              )}
            </section>
          )}

          {operation === 'rental' && !keepAssignment && activeRental && (
            <p className="bg-blue-50 border border-blue-200 rounded-xl p-4 text-sm text-blue-800">
              Se usará la renta activa ya ligada a esta oportunidad ({activeRental.customer_name}, inicio {activeRental.start_date},
              {' '}mensualidad {activeRental.monthly_amount_total == null ? 'sin registrar' : formatMoney(activeRental.monthly_amount_total)}).
              No se crean renglones ni cambian importes; revísalos en Rentas.
            </p>
          )}

          {capturesRental && (
            <section className="space-y-4">
              <h3 className={heading}>Datos de la renta</h3>
              {regularize && (
                <p className="text-xs text-amber-700 font-medium">
                  Si esta renta ya se registró a mano en Rentas sin ligarla a la oportunidad, aquí se crearía un segundo contrato. Verifícalo antes de continuar.
                </p>
              )}
              {quotes.length > 0 && (
                <label className="block space-y-1">
                  <span className={label}>Prellenar desde cotización aceptada</span>
                  <select className={field} value={rental.quoteId} onChange={e => applyQuote(e.target.value)}>
                    <option value="">No usar cotización</option>
                    {quotes.map(q => <option key={q.id} value={q.id}>{monthlyLabel(q)}</option>)}
                  </select>
                </label>
              )}
              {excluded.length > 0 && (
                <p className="text-xs text-zinc-600">
                  El cobro mensual toma solo el contenedor más IVA. No incluye: {excluded.join(', ')}.
                </p>
              )}
              {quote && uniformMonthlyPrice(quote) === null && (
                <p className="text-xs text-zinc-600">
                  La cotización tiene precios distintos por equipo; captúralos a mano:{' '}
                  {quote.items.filter(i => i.kind === 'container').map(i => `${i.quantity} × ${i.description} ${formatMoney(i.unit_price)}`).join('; ')}.
                </p>
              )}
              <div className="grid md:grid-cols-2 gap-4">
                <label className="block space-y-1"><span className={label}>Cliente *</span>
                  <input className={field} value={rental.customerName} onChange={e => setRental({ ...rental, customerName: e.target.value })} /></label>
                <label className="block space-y-1"><span className={label}>Ubicación de entrega</span>
                  <input className={field} value={rental.location} onChange={e => setRental({ ...rental, location: e.target.value })} /></label>
                <label className="block space-y-1"><span className={label}>Fecha de inicio *</span>
                  <input type="date" className={field} value={rental.startDate} onChange={e => setRental({ ...rental, startDate: e.target.value })} /></label>
                <label className="block space-y-1"><span className={label}>Vencimiento contractual *</span>
                  <input type="date" className={field} min={rental.startDate || undefined} value={rental.endDate} onChange={e => setRental({ ...rental, endDate: e.target.value })} /></label>
              </div>
              {selectedProducts.map(product => (
                <label key={product.id} className="flex items-center justify-between gap-3">
                  <span className="text-sm font-semibold text-zinc-900">{product.internal_id} · {product.product_type} <span className="text-zinc-500 font-medium">— renta mensual sin IVA *</span></span>
                  <input inputMode="decimal" className={cn(field, 'max-w-40 text-right')} placeholder="0.00" value={rental.amounts[product.id] ?? ''}
                    onChange={e => setRental({ ...rental, amounts: { ...rental.amounts, [product.id]: e.target.value } })} />
                </label>
              ))}
            </section>
          )}

          <section className="space-y-2 bg-zinc-50 rounded-2xl p-4">
            <h3 className={label}>Resumen antes de confirmar</h3>
            <p className="text-sm text-zinc-900">
              <strong>{operation === 'sale' ? 'Venta' : 'Renta'}</strong> a <strong>{(capturesRental ? rental.customerName : lead.lead_name) || 'Sin nombre'}</strong>:{' '}
              {keepAssignment ? closureState.productLabels.join(', ')
                : withoutInventory ? 'sin asignar inventario'
                : selectedProducts.map(p => p.internal_id).join(', ') || 'sin productos seleccionados'}
            </p>
            {capturesRental && (
              <p className="text-sm text-zinc-900">
                Del {rental.startDate || '—'} al {rental.endDate || '—'} · Subtotal {formatMoney(totals.subtotal)} + IVA {Math.round(taxRate * 100)} % {formatMoney(totals.tax)} = <strong>{formatMoney(totals.total)} al mes</strong>
              </p>
            )}
            {!keepAssignment && !withoutInventory && selected.length > 0 && (
              <p className="text-xs text-zinc-500">Los productos quedarán como «{operation === 'sale' ? 'Vendido' : 'Rentada'}», en «Instalaciones del cliente», y no podrán elegirse en otro cierre.</p>
            )}
            {draft.needsFinancialConfirmation && (
              <label className="flex items-center gap-2 text-sm font-bold text-zinc-900 pt-2">
                <input type="checkbox" checked={financialConfirmed} onChange={e => { setFinancialConfirmed(e.target.checked); setError(null); }} />
                Confirmo que el pago o adelanto fue recibido
              </label>
            )}
            {draft.needsFinancialConfirmation && operation === 'rental' && financialConfirmed && (
              <div className="grid md:grid-cols-2 gap-4 pt-2">
                <label className="block space-y-1"><span className={label}>Monto recibido (MXN)</span>
                  <input inputMode="decimal" className={field} placeholder="0.00" value={advanceAmount}
                    onChange={e => { setAdvanceAmount(e.target.value); setError(null); }} /></label>
                <label className="block space-y-1"><span className={label}>Fecha real de pago</span>
                  <input type="date" className={field} max={businessDate(new Date())} value={paidAt}
                    onChange={e => { setPaidAt(e.target.value); setError(null); }} /></label>
                <p className="text-xs text-zinc-500 md:col-span-2">
                  Sin monto recibido, el cierre se guarda pero Finanzas no registra ningún ingreso por este anticipo.
                </p>
              </div>
            )}
          </section>
        </fieldset>
        </div>

        <div className="p-5 md:p-6 border-t border-zinc-100 shrink-0 space-y-3">
          {error && (
            <p role="alert" className="bg-rose-50 border border-rose-200 rounded-xl p-3 text-xs text-rose-700 font-medium flex gap-2">
              <AlertCircle size={14} className="shrink-0" /> {error}
            </p>
          )}
          <div className="flex justify-end gap-3">
            <button type="button" onClick={cancel} disabled={submitting} className="px-5 py-3 rounded-xl text-sm font-bold text-zinc-600 hover:bg-zinc-100 disabled:opacity-40">Cancelar</button>
            <button type="submit" disabled={submitting || blocked} className="px-6 py-3 rounded-xl text-sm font-bold bg-emerald-600 hover:bg-emerald-700 text-white flex items-center gap-2 disabled:opacity-50">
              {submitting && <Loader2 size={16} className="animate-spin" />}
              {submitting ? 'Guardando…' : regularize ? 'Confirmar asignación' : 'Confirmar cierre'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
