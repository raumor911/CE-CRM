import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Loader2 } from 'lucide-react';
import type { Lead } from '../../types';
import { businessDate } from '../../lib/businessTime';
import { parseAmount } from '../../lib/closeOpportunity';
import {
  differenceWarning, fetchProjectPayments, INSTALLMENTS, legacyAdvance, money, paymentBlocker, paymentSummary,
  registerProjectPayment, voidProjectPayment, type Installment, type ProjectPayment,
} from '../../lib/projectPayments';
import { cn, formatLocalDate } from '../../lib/utils';

interface Props {
  lead: Lead;
  /** Relee el lead: el adelanto cambia su confirmación. */
  onChanged?: (leadId: string) => unknown;
}

/** Confirmación financiera de un proyecto de PMO: adelanto, avance y entrega. */
export const ProjectPayments: React.FC<Props> = ({ lead, onChanged }) => {
  const [payments, setPayments] = useState<ProjectPayment[]>([]);
  const [open, setOpen] = useState<Installment | null>(null);
  const [amount, setAmount] = useState('');
  const [paidAt, setPaidAt] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => setPayments(await fetchProjectPayments(lead.id)), [lead.id]);

  useEffect(() => {
    let alive = true;
    reload()
      .then(() => { if (alive) setLoadFailed(false); })
      .catch(e => {
        console.error('Error al consultar los cobros del proyecto:', e);
        if (alive) setLoadFailed(true);
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [reload, lead.pmo_stage, lead.payment_confirmed]);

  const summary = paymentSummary(lead, payments);
  const legacy = legacyAdvance(lead);
  const voided = payments.filter(p => p.voided_at);

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      setOpen(null);
      await reload();
      await onChanged?.(lead.id);
    } catch (e: any) {
      setError(e?.message || 'No fue posible guardar el cobro.');
    } finally {
      setBusy(false);
    }
  };

  const save = (installment: Installment) => {
    const value = parseAmount(amount);
    if (!(value > 0)) return setError('El monto debe ser mayor a $0, con máximo dos decimales.');
    if (!paidAt) return setError('Captura la fecha en que se recibió el pago.');
    if (paidAt > businessDate(new Date())) return setError('La fecha del pago no puede ser futura.');
    const warning = differenceWarning(summary, installment, value);
    if (warning && !window.confirm(`${warning}\n\nRevisa el monto y el precio final. ¿Guardar de todos modos?`)) return;
    void run(() => registerProjectPayment(lead.id, installment, value, paidAt));
  };

  const cancelPayment = (payment: ProjectPayment, label: string) => {
    const reason = window.prompt(`¿Por qué se anula el cobro «${label}» de ${money(Number(payment.amount))}? El motivo queda en el historial.`);
    if (reason === null) return;
    if (!reason.trim()) return setError('Escribe el motivo para anular el cobro.');
    void run(() => voidProjectPayment(payment.id, reason.trim()));
  };

  if (loading) return <Loader2 size={16} className="animate-spin text-zinc-400" />;
  if (loadFailed) {
    return (
      <p role="alert" className="text-[11px] text-rose-600 font-medium">
        No fue posible consultar los cobros. Confirma que la migración de cobros esté aplicada.
      </p>
    );
  }

  return (
    <div className="space-y-3" aria-busy={busy}>
      {INSTALLMENTS.map(({ id, label, hint }) => {
        const payment = payments.find(p => p.installment === id && !p.voided_at);
        const received = payment ? Number(payment.amount) : id === 1 ? legacy : 0;
        const withoutAmount = id === 1 && !received && lead.payment_confirmed === true;
        const blocker = paymentBlocker(lead, id);
        const percent = received ? summary.percentOf(received) : null;
        return (
          <div key={id} className={cn('p-4 rounded-2xl border-2 shadow-sm', received ? 'bg-emerald-50 border-emerald-200' : 'bg-white border-zinc-200')}>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className={cn('text-sm font-black', received ? 'text-emerald-800' : blocker ? 'text-zinc-400' : 'text-zinc-700')}>{id}. {label}</p>
                {received ? (
                  <p className="text-[11px] text-emerald-700 break-words">
                    {money(received)}{percent !== null && ` · ${percent} % del total`}
                    {payment && ` · recibido el ${formatLocalDate(payment.paid_at)}`}
                  </p>
                ) : (
                  <p className="text-[11px] text-zinc-500">{withoutAmount ? 'Confirmado, falta capturar el monto.' : blocker ?? hint}</p>
                )}
              </div>
              {received > 0 && <CheckCircle2 size={18} className="shrink-0 text-emerald-500" />}
            </div>
            {payment && (
              <button type="button" disabled={busy} onClick={() => cancelPayment(payment, label)}
                className="mt-2 text-[11px] font-bold text-zinc-500 hover:text-rose-600 hover:underline disabled:opacity-50">
                Anular
              </button>
            )}
            {!received && !blocker && open !== id && (
              <button type="button" disabled={busy}
                onClick={() => { setOpen(id); setAmount(''); setPaidAt(businessDate(new Date())); setError(null); }}
                className="mt-3 w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-50">
                {withoutAmount ? 'Capturar monto' : id === 1 ? 'Confirmar adelanto' : 'Registrar cobro'}
              </button>
            )}
            {!received && open === id && (
              <form className="mt-3 space-y-2" onSubmit={e => { e.preventDefault(); save(id); }}>
                <label className="block text-[11px] font-bold text-zinc-600">Monto recibido (MXN)
                  <input autoFocus inputMode="decimal" value={amount} disabled={busy} onChange={e => setAmount(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-zinc-200 bg-zinc-50 p-3 text-sm font-normal text-zinc-900" />
                </label>
                <label className="block text-[11px] font-bold text-zinc-600">Fecha en que se recibió
                  <input type="date" value={paidAt} max={businessDate(new Date())} disabled={busy} onChange={e => setPaidAt(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-zinc-200 bg-zinc-50 p-3 text-sm font-normal text-zinc-900" />
                </label>
                <div className="flex gap-2">
                  <button type="submit" disabled={busy} className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-50">
                    {busy ? 'Guardando...' : 'Guardar'}
                  </button>
                  <button type="button" disabled={busy} onClick={() => { setOpen(null); setError(null); }}
                    className="px-4 py-2.5 rounded-xl border border-zinc-200 text-xs font-bold text-zinc-600 disabled:opacity-50">
                    Cancelar
                  </button>
                </div>
              </form>
            )}
          </div>
        );
      })}

      <dl className="p-4 bg-white border border-zinc-100 rounded-2xl shadow-sm text-xs space-y-1">
        <div className="flex justify-between gap-2"><dt className="text-zinc-500">Precio final</dt><dd className="font-bold text-zinc-900">{summary.price ? money(summary.price) : 'Sin capturar'}</dd></div>
        <div className="flex justify-between gap-2"><dt className="text-zinc-500">Cobrado</dt><dd className="font-bold text-emerald-700">{money(summary.collected)}</dd></div>
        {summary.remaining !== null && (
          <div className="flex justify-between gap-2">
            <dt className="text-zinc-500">{summary.remaining < 0 ? 'Cobrado de más' : 'Falta por liquidar'}</dt>
            <dd className={cn('font-bold', summary.remaining < 0 ? 'text-rose-600' : 'text-zinc-900')}>{money(Math.abs(summary.remaining))}</dd>
          </div>
        )}
        {summary.remaining === null && <p className="text-[11px] text-zinc-500">Captura el precio final arriba, en Presupuesto, para calcular lo que falta.</p>}
      </dl>

      {voided.length > 0 && (
        <details className="text-[11px] text-zinc-500">
          <summary className="cursor-pointer font-bold">Cobros anulados ({voided.length})</summary>
          {voided.map(p => (
            <p key={p.id} className="mt-2 break-words">
              {INSTALLMENTS.find(i => i.id === p.installment)?.label}: {money(Number(p.amount))}, {formatLocalDate(p.paid_at)}. {p.void_reason}
            </p>
          ))}
        </details>
      )}
      {error && <p role="alert" className="text-[11px] text-rose-600 font-medium">{error}</p>}
    </div>
  );
};
