import React, { useRef, useState } from 'react';
import { businessPeriod } from '../../lib/businessTime';
import {
  buildBackfillPeriods, createBackfill, initialChoice, previewBackfill, type BackfillChoice, type BackfillPeriod, type BackfillPreview,
} from '../../lib/rentalBackfill';
import { backfillRange } from '../../lib/rentalHistory';
import { formatCurrency, formatLocalDate } from '../../lib/utils';

interface Props {
  rental: { id: string; customer_name: string; start_date: string };
  onClose: () => void;
  onCreated: () => Promise<void> | void;
}

const field = 'border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-500 outline-none';

export const STATE_LABELS: Record<BackfillPeriod['state'], string> = {
  missing: 'Inexistente', pending_confirmation: 'Pendiente', confirmed: 'Confirmado', cancelled: 'Cancelado',
};
export const EXCLUSION_LABELS: Record<NonNullable<BackfillPeriod['excluded_reason']>, string> = {
  existing: 'Ya existe: no se modifica',
  before_start: 'Anterior al inicio del contrato',
  first_month: 'Primer mes: no se programa mensualidad',
  after_contract_end: 'La fecha límite queda después del fin contractual',
};
export const SOURCE_LABELS = { rental_activities: 'Historial de la renta', current_price: 'Precio contractual de hoy (sugerencia)' } as const;

export const RentalBackfillModal: React.FC<Props> = ({ rental, onClose, onCreated }) => {
  const { min, last, available } = backfillRange(rental.start_date, businessPeriod());
  const [from, setFrom] = useState(min);
  const [to, setTo] = useState(last);
  const [preview, setPreview] = useState<BackfillPreview | null>(null);
  const [choices, setChoices] = useState<Record<string, BackfillChoice>>({});
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  const run = async (action: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try { await action(); }
    catch (err: any) { setError(err?.message || 'No fue posible completar la operación.'); }
    finally { inFlight.current = false; setBusy(false); }
  };

  const review = () => run(async () => {
    setPreview(null);
    if (!from || !to) throw new Error('Indica el rango de periodos.');
    if (from < min) throw new Error(`El rango no puede iniciar antes de ${min}.`);
    const result = await previewBackfill(rental.id, `${from}-01`, `${to}-01`);
    setPreview(result);
    setChoices(Object.fromEntries(result.periods.filter(p => p.eligible).map(p => [p.payment_period, initialChoice(p)])));
  });

  const selection = preview ? buildBackfillPeriods(preview, choices) : null;
  const create = () => run(async () => {
    if (!preview || !selection?.periods) return;
    if (!reason.trim()) throw new Error('Escribe el motivo de la generación retroactiva.');
    try {
      await createBackfill(preview, selection.periods, reason.trim());
    } catch (err) {
      setPreview(null); // Puede haber cambiado algo: se exige revisar de nuevo.
      throw err;
    }
    await onCreated();
    onClose();
  });

  const update = (period: string, changes: Partial<BackfillChoice>) =>
    setChoices(previous => ({ ...previous, [period]: { ...previous[period], ...changes } }));

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Periodos anteriores">
      <div className="absolute inset-0 bg-black/50" onClick={() => !busy && onClose()} />
      <div className="relative bg-white rounded-xl shadow-xl w-full max-w-2xl p-6 max-h-[92vh] flex flex-col gap-4">
        <div>
          <h3 className="text-lg font-bold">Revisar/generar periodos anteriores</h3>
          <p className="text-xs text-gray-600">{rental.customer_name}. Las cuotas se crean como pendientes; no se confirman ni cuentan en Finanzas.</p>
        </div>
        {!available && (
          <p className="text-xs text-gray-700 bg-zinc-50 border border-zinc-200 rounded-lg p-3">
            No hay periodos anteriores por revisar. El seguimiento inicia en diciembre de 2026: lo anterior ya se cobró y no se genera.
          </p>
        )}
        {available && <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs font-medium text-gray-700">Desde<input type="month" className={`${field} block mt-1`} min={min} max={last} value={from} onChange={e => { setFrom(e.target.value); setPreview(null); }} /></label>
          <label className="text-xs font-medium text-gray-700">Hasta<input type="month" className={`${field} block mt-1`} min={min} max={last} value={to} onChange={e => { setTo(e.target.value); setPreview(null); }} /></label>
          <button type="button" onClick={review} disabled={busy} className="px-4 py-2 text-sm font-bold rounded-lg bg-zinc-900 text-white disabled:opacity-50">Ver vista previa</button>
        </div>}
        {preview && (
          <ul className="flex-1 min-h-0 overflow-y-auto divide-y divide-zinc-100 border border-zinc-200 rounded-lg">
            {preview.periods.map(period => {
              const choice = choices[period.payment_period];
              const month = period.payment_period.slice(0, 7);
              return (
                <li key={period.payment_period} className="p-3 space-y-2">
                  <div className="flex justify-between gap-3 text-xs">
                    <p><span className="font-bold">{month}</span> · fecha límite {formatLocalDate(period.payment_due_date)} · {STATE_LABELS[period.state]}</p>
                    <p className="text-zinc-500 text-right">
                      {period.excluded_reason
                        ? `${EXCLUSION_LABELS[period.excluded_reason]}${period.existing_amount != null ? ` (${formatCurrency(period.existing_amount)})` : ''}`
                        : `${SOURCE_LABELS[period.amount_source!]}: ${period.suggested_amount == null ? 'sin importe' : formatCurrency(period.suggested_amount)}`}
                    </p>
                  </div>
                  {period.warnings.map(warning => <p key={warning} className="text-[11px] text-amber-700">⚠ {warning}</p>)}
                  {period.eligible && choice && (
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      <label className="flex items-center gap-1.5 font-semibold">
                        <input type="checkbox" checked={choice.accepted} onChange={e => update(period.payment_period, { accepted: e.target.checked })} />
                        Crear con este importe
                      </label>
                      <input aria-label={`Importe ${month}`} inputMode="decimal" className={`${field} w-32 text-right`} value={choice.amount}
                        onChange={e => update(period.payment_period, { amount: e.target.value, accepted: false })} />
                      {period.warnings.length > 0 && (
                        <label className="flex items-center gap-1.5">
                          <input type="checkbox" checked={choice.coverageConfirmed} onChange={e => update(period.payment_period, { coverageConfirmed: e.target.checked })} />
                          Confirmo que el contrato cubría el periodo
                        </label>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {preview && (
          <label className="text-xs font-medium text-gray-700">Motivo
            <textarea className={`${field} block w-full mt-1 h-16`} value={reason} onChange={e => setReason(e.target.value)} placeholder="Renovación capturada tarde..." />
          </label>
        )}
        {(error || (preview && selection?.error)) && <p role="alert" className="text-xs font-medium text-rose-700">{error || selection?.error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm text-gray-600 hover:bg-gray-50 rounded-lg">Cerrar</button>
          <button type="button" onClick={create} disabled={busy || !selection?.periods || !reason.trim()} className="px-4 py-2 text-sm text-white rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-50">
            Crear {selection?.periods?.length || 0} pendiente(s)
          </button>
        </div>
      </div>
    </div>
  );
};
