import React from 'react';
import type { buildRentalBridge, RentalGroupTotal } from '../../lib/rentalSchedule';
import { formatCurrency } from '../../lib/utils';

interface Props {
  bridge: ReturnType<typeof buildRentalBridge>;
  /** null: no se pudo consultar. */
  initialPayments: RentalGroupTotal | null;
}

const Line: React.FC<{ label: string; value: string; detail?: string; strong?: boolean; indent?: boolean }> = ({ label, value, detail, strong, indent }) => (
  <div className={`flex items-baseline justify-between gap-4 py-1.5 ${indent ? 'pl-4' : ''}`}>
    <span className={strong ? 'font-black text-zinc-900' : 'text-zinc-600'}>
      {label}
      {detail && <span className="block text-[10px] font-medium text-zinc-400">{detail}</span>}
    </span>
    <span className={strong ? 'font-black text-zinc-900' : 'font-bold text-zinc-700'}>{value}</span>
  </div>
);

/** Solo lo vigente: de la cartera activa a lo cobrado y pendiente del mes. */
export const RentalBridgePanel: React.FC<Props> = ({ bridge, initialPayments }) => {
  const { portfolio, excludedByStart, startingInPeriod, futureStart, ledger, difference } = bridge;
  return (
    <section aria-label="Conciliación de cartera y seguimiento" className="bg-white border border-zinc-200 rounded-2xl shadow-sm p-4 text-xs">
      <h2 className="text-sm font-black text-zinc-900 uppercase tracking-tight mb-2">De la cartera al seguimiento del mes</h2>
      <div className="divide-y divide-zinc-100">
        <Line label="Cartera activa mensual" detail={`${portfolio.count} contratos · no es dinero cobrado`} value={formatCurrency(portfolio.amount)} strong />
        {excludedByStart.count > 0 && (
          <Line
            label={futureStart.count > 0 ? 'Sin mensualidad por inicio' : 'Inicia este mes · primer pago aparte'}
            detail={futureStart.count > 0 ? `${startingInPeriod.count} inician este mes · ${futureStart.count} inician después` : `${startingInPeriod.count} contrato(s)`}
            value={`− ${formatCurrency(excludedByStart.amount)}`}
          />
        )}
        <Line label="Seguimiento de pagos del mes" value={formatCurrency(ledger.expected)} strong />
        <Line label="Confirmado" value={formatCurrency(ledger.confirmed)} indent />
        <Line label="Pendiente" value={formatCurrency(ledger.pending)} indent />
        {difference !== 0 && (
          <div role="alert" className="text-amber-700">
            <Line label="Diferencia por revisar" detail="Precios, filas faltantes o confirmados con importe anterior" value={formatCurrency(difference)} />
          </div>
        )}
        <Line
          label="Anticipos/pagos iniciales confirmados este mes"
          detail="Fuera del seguimiento; cuentan en Finanzas y pueden incluir depósito"
          value={initialPayments ? `${formatCurrency(initialPayments.amount)} (${initialPayments.count})` : 'No disponible'}
        />
      </div>
    </section>
  );
};
