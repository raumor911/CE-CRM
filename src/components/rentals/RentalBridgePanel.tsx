import React from 'react';
import type { buildRentalBridge, RentalGroupTotal } from '../../lib/rentalSchedule';
import { formatCurrency } from '../../lib/utils';

interface Props {
  bridge: ReturnType<typeof buildRentalBridge>;
  /** null: no se pudo consultar. */
  initialPayments: RentalGroupTotal | null;
}

const Line: React.FC<{ label: string; value: string; detail?: string; strong?: boolean }> = ({ label, value, detail, strong }) => (
  <div className="flex items-baseline justify-between gap-4 py-1.5">
    <span className={strong ? 'font-black text-zinc-900' : 'text-zinc-600'}>
      {label}
      {detail && <span className="block text-[10px] font-medium text-zinc-400">{detail}</span>}
    </span>
    <span className={strong ? 'font-black text-zinc-900' : 'font-bold text-zinc-700'}>{value}</span>
  </div>
);

export const RentalBridgePanel: React.FC<Props> = ({ bridge, initialPayments }) => (
  <section aria-label="Conciliación de cartera y seguimiento" className="bg-white border border-zinc-200 rounded-2xl shadow-sm p-4 text-xs">
    <h2 className="text-sm font-black text-zinc-900 uppercase tracking-tight mb-2">De la cartera al seguimiento del mes</h2>
    <div className="divide-y divide-zinc-100">
      <Line label="Contratos en estado activo" detail={`${bridge.portfolio.contracted.count} contratos`} value={formatCurrency(bridge.portfolio.contracted.amount)} />
      <Line label="Sin mensualidad por fin contractual" detail={`${bridge.excludedByEnd.count} con fecha de pago posterior al vencimiento`} value={`− ${formatCurrency(bridge.excludedByEnd.amount)}`} />
      <Line label="Cartera activa mensual" detail={`${bridge.portfolio.count} contratos · no es dinero cobrado`} value={formatCurrency(bridge.portfolio.amount)} strong />
      <Line label="Sin mensualidad por inicio" detail={`${bridge.startingInPeriod.count} inician este mes · ${bridge.futureStart.count} inician después`} value={`− ${formatCurrency(bridge.excludedByStart.amount)}`} />
      <Line label="Cartera teórica recurrente" value={formatCurrency(bridge.theoretical)} strong />
      <Line label="Seguimiento de pagos del mes" detail="Pendiente + confirmado" value={formatCurrency(bridge.ledger.expected)} strong />
      <Line label="Diferencia (seguimiento − teórica)" detail="Si no es cero, revisar precios, filas faltantes o confirmados con importe anterior" value={formatCurrency(bridge.difference)} />
      <Line
        label="Anticipos/pagos iniciales confirmados este mes"
        detail="Fuera del seguimiento; pueden incluir depósito"
        value={initialPayments ? `${formatCurrency(initialPayments.amount)} (${initialPayments.count})` : 'No disponible'}
      />
      <Line label="Activas con vencimiento pasado" detail="Por renovar, finalizar o cancelar" value={`${formatCurrency(bridge.portfolio.pendingDecision.amount)} (${bridge.portfolio.pendingDecision.count})`} />
    </div>
  </section>
);
