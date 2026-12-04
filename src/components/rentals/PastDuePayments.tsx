import React from 'react';
import type { RentalActivity, RentalPayment } from '../../types';
import { daysPastDue } from '../../lib/rentalSettlement';
import { formatCurrency, formatLocalDate, formatShortDate } from '../../lib/utils';

export type PastDueRow = RentalPayment & { client: string; project?: string | null; phone?: string | null };

interface Props {
  rows: PastDueRow[];
  followUps: Record<string, RentalActivity>;
  today: string;
  onSelect: (rentalId: string) => void;
  onValidate: (payment: PastDueRow) => void;
  onFollowUp: (payment: PastDueRow) => void;
  onWhatsApp: (payment: PastDueRow) => void;
}

const button = 'text-[10px] font-bold px-3 py-1.5 rounded-lg transition-all active:scale-95';

export const PastDuePayments: React.FC<Props> = ({ rows, followUps, today, onSelect, onValidate, onFollowUp, onWhatsApp }) => {
  if (rows.length === 0) {
    return <p className="p-10 text-center text-zinc-500 text-xs italic">No hay pendientes de periodos anteriores. El seguimiento inicia en diciembre de 2026.</p>;
  }
  return (
    <ul className="divide-y divide-zinc-100 max-h-[460px] overflow-y-auto custom-scrollbar">
      {rows.map(row => {
        const overdue = row.payment_due_date < today;
        const followUp = followUps[row.id];
        return (
          <li key={row.id} className="px-4 md:px-6 py-4 space-y-2 cursor-pointer hover:bg-zinc-50" onClick={() => onSelect(row.rental_id)}>
            <div className="flex justify-between items-start gap-3">
              <div className="min-w-0">
                <p className="text-sm font-black text-zinc-900 truncate">{row.client}{row.project ? ` · ${row.project}` : ''}</p>
                <p className="text-[11px] text-zinc-500">
                  Periodo {row.payment_period.slice(0, 7)} · fecha límite {formatLocalDate(row.payment_due_date)}
                  {overdue ? ` · ${daysPastDue(row.payment_due_date, today)} día(s) de antigüedad` : ''}
                </p>
              </div>
              <div className="text-right shrink-0">
                <p className="text-sm font-black text-zinc-900">{formatCurrency(row.expected_amount)}</p>
                <span className="inline-block px-1.5 py-0.5 rounded-lg text-[9px] font-black uppercase bg-amber-50 text-amber-700">Periodo anterior</span>
                {overdue && <span className="inline-block ml-1 px-1.5 py-0.5 rounded-lg text-[9px] font-black uppercase bg-rose-50 text-rose-600">Vencido</span>}
              </div>
            </div>
            <p className="text-[11px] text-zinc-500">
              {followUp ? `Último seguimiento ${formatShortDate(followUp.created_at)}: ${followUp.description}` : 'Sin seguimiento registrado'}
            </p>
            <div className="flex flex-wrap gap-2" onClick={event => event.stopPropagation()}>
              <button type="button" className={`${button} text-indigo-600 bg-indigo-50 hover:bg-indigo-100`} onClick={() => onValidate(row)}>Validar pago</button>
              <button type="button" className={`${button} text-zinc-600 bg-zinc-100 hover:bg-zinc-200`} onClick={() => onFollowUp(row)}>Registrar seguimiento</button>
              {row.phone && <button type="button" className={`${button} text-emerald-700 bg-emerald-50 hover:bg-emerald-100`} onClick={() => onWhatsApp(row)}>WhatsApp</button>}
            </div>
          </li>
        );
      })}
    </ul>
  );
};
