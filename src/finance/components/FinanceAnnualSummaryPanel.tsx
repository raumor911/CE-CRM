import React from 'react';
import { Loader2, RefreshCcw } from 'lucide-react';
import { format } from 'date-fns';
import { es } from 'date-fns/locale';
import { formatCurrency } from '../../lib/utils';
import { FinanceAnnualAmounts, FinanceAnnualSummary } from '../types';
import { FinanceReportBuilder } from './FinanceReportBuilder';
import { EmptyState, FinanceCard, FinancialMetricCard } from './shared';

const columns: Array<{ key: keyof FinanceAnnualAmounts; label: string; strong?: boolean }> = [
  { key: 'salesIncome', label: 'Ventas' },
  { key: 'rentalIncome', label: 'Rentas' },
  { key: 'totalIncome', label: 'Ingresos', strong: true },
  { key: 'containerPurchaseTotal', label: 'Compra de container' },
  { key: 'inventoryPurchaseTotal', label: 'Compra de inventario' },
  { key: 'directFreightTotal', label: 'Flete directo' },
  { key: 'otherRecordedExpensesTotal', label: 'Otros egresos registrados' },
  { key: 'recurringExpenseEstimate', label: 'Recurrentes estimados' },
  { key: 'payrollEstimate', label: 'Nómina estimada' },
  { key: 'totalExpenses', label: 'Egresos', strong: true },
];

const balanceClass = (amount: number) =>
  amount < 0 ? 'text-rose-700' : amount > 0 ? 'text-emerald-700' : 'text-slate-700';

export const annualScopeLabel = (summary: FinanceAnnualSummary) => {
  if (!summary.isYearToDate) return `Año completo ${summary.year}`;
  const through = format(new Date(summary.year, summary.throughMonth - 1, 1), 'MMMM', { locale: es });
  return summary.throughMonth === 1
    ? `Acumulado enero ${summary.year}`
    : `Acumulado enero–${through} ${summary.year}`;
};

const AmountCells: React.FC<{ amounts: FinanceAnnualAmounts; balance: number }> = ({ amounts, balance }) => (
  <>
    {columns.map(column => (
      <td key={column.key} className={`px-3 py-3 text-right ${column.strong ? 'font-bold text-slate-900' : ''}`}>
        {formatCurrency(amounts[column.key])}
      </td>
    ))}
    <td className={`px-3 py-3 text-right font-black ${balanceClass(balance)}`}>{formatCurrency(balance)}</td>
  </>
);

export const FinanceAnnualSummaryPanel: React.FC<{
  summary: FinanceAnnualSummary | null;
  loading: boolean;
  error: string | null;
  onReload: () => void;
}> = ({ summary, loading, error, onReload }) => {
  if (loading) {
    return (
      <div className="flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-3xl border border-slate-200 bg-white">
        <Loader2 size={28} className="animate-spin text-slate-400" />
        <p className="text-sm font-semibold text-slate-500">Consolidando el balance anual...</p>
      </div>
    );
  }

  if (error || !summary) {
    return (
      <FinanceCard title="Balance anual incompleto" subtitle="No se muestran totales parciales.">
        <div className="space-y-4">
          <p role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
            {error || 'No fue posible consolidar el balance anual.'}
          </p>
          <button
            type="button"
            onClick={onReload}
            className="inline-flex items-center gap-2 rounded-2xl border border-slate-200 px-4 py-2.5 text-sm font-bold text-slate-700"
          >
            <RefreshCcw size={16} />
            Recargar
          </button>
        </div>
      </FinanceCard>
    );
  }

  const isEmpty = summary.months.every(row => row.totalIncome === 0 && row.totalExpenses === 0);

  return (
    <div className="space-y-6">
      <FinanceCard title={annualScopeLabel(summary)} subtitle="Consolidado financiero administrativo del año.">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <FinancialMetricCard label="Ingresos acumulados" value={formatCurrency(summary.totalIncome)} tone="positive" />
          <FinancialMetricCard label="Egresos acumulados" value={formatCurrency(summary.totalExpenses)} />
          <FinancialMetricCard
            label="Saldo final anual"
            value={formatCurrency(summary.finalBalance)}
            tone={summary.finalBalance < 0 ? 'danger' : summary.finalBalance > 0 ? 'positive' : 'default'}
          />
        </div>
      </FinanceCard>

      <FinanceCard title="Detalle mensual" subtitle="Saldo del mes = ingresos − egresos, sin saldos de apertura ni cierre.">
        {isEmpty ? (
          <EmptyState message={`Sin operaciones registradas en ${summary.year}.`} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[60rem] whitespace-nowrap text-sm text-slate-600">
              <thead>
                <tr className="border-b border-slate-200 text-[10px] uppercase tracking-[0.14em] text-slate-500">
                  <th scope="col" className="px-3 py-3 text-left">Mes</th>
                  {columns.map(column => (
                    <th key={column.key} scope="col" className="px-3 py-3 text-right">{column.label}</th>
                  ))}
                  <th scope="col" className="px-3 py-3 text-right">Saldo del mes</th>
                </tr>
              </thead>
              <tbody>
                {summary.months.map(row => (
                  <tr key={row.month} className="border-b border-slate-100">
                    <th scope="row" className="px-3 py-3 text-left font-semibold capitalize text-slate-700">{row.label}</th>
                    <AmountCells amounts={row} balance={row.netBalance} />
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="bg-slate-50">
                  <th scope="row" className="px-3 py-3 text-left font-black text-slate-900">Total</th>
                  <AmountCells amounts={summary} balance={summary.finalBalance} />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </FinanceCard>

      <FinanceReportBuilder key={summary.year} summary={summary} onReload={onReload} />

      <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
        <p className="text-xs font-black uppercase tracking-[0.18em] text-amber-700">Notas de trazabilidad</p>
        <ul className="mt-3 space-y-2 text-sm text-amber-800">
          {summary.dataGapNotes.map(note => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      </div>
    </div>
  );
};
