import React, { useRef, useState } from 'react';
import { FileSpreadsheet, FileText, Loader2, RefreshCcw } from 'lucide-react';
import { downloadBlob } from '../../lib/quotePdf';
import { formatReportMoney } from '../services/financeReportLayout';
import { generateFinanceReportPdf } from '../services/financeReportPdf';
import {
  EXPENSE_CATEGORY_LABELS, financeReportService, FinanceReportReconciliationError, REPORT_TYPE_LABELS,
  reportFileName, reportSectionKeys,
} from '../services/financeReportService';
import { generateFinanceReportXlsx } from '../services/financeReportXlsx';
import {
  FinanceAnnualSummary, FinanceMonthlyReportDataset, FinanceReportExpenseCategory, FinanceReportInclude, FinanceReportType,
} from '../types';
import { Field, FinanceCard, inputClass } from './shared';

export const defaultReportMonth = (summary: FinanceAnnualSummary) =>
  ([...summary.months].reverse().find(row => row.totalIncome !== 0 || row.totalExpenses !== 0) ||
    summary.months[summary.months.length - 1])?.month;

const INCLUDE_OPTIONS: Array<{ key: keyof FinanceReportInclude; label: string; expensesOnly?: boolean }> = [
  { key: 'detailRows', label: 'Detalle de renglones' },
  { key: 'categoryBreakdown', label: 'Desglose por categoría', expensesOnly: true },
  { key: 'partyNames', label: 'Nombres de cliente, proveedor o persona' },
  { key: 'paymentStatusAndOrigin', label: 'Fecha, estado de pago y origen' },
  { key: 'traceabilityNotes', label: 'Notas de trazabilidad y marca Exacto/Estimado' },
];

type Format = 'pdf' | 'xlsx';
type Status = { kind: 'idle' | 'busy' | 'done' | 'empty' | 'error' | 'stale'; message?: string };

export const FinanceReportBuilder: React.FC<{
  summary: FinanceAnnualSummary;
  onReload: () => void;
}> = ({ summary, onReload }) => {
  const [month, setMonth] = useState(() => defaultReportMonth(summary));
  const [reportType, setReportType] = useState<FinanceReportType>('MONTH_TOTAL');
  const [category, setCategory] = useState<FinanceReportExpenseCategory>('ALL');
  const [include, setInclude] = useState<FinanceReportInclude>({
    detailRows: true, categoryBreakdown: true, partyNames: true, paymentStatusAndOrigin: true, traceabilityNotes: true,
  });
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [takenAt, setTakenAt] = useState<string | null>(null);
  // PDF y Excel de una misma selección salen del mismo objeto.
  const cache = useRef<{ key: string; summary: FinanceAnnualSummary; dataset: FinanceMonthlyReportDataset } | null>(null);
  const inFlight = useRef(false);

  const row = summary.months.find(item => item.month === month);
  const hasExpenses = reportSectionKeys(reportType).some(key => key !== 'SALES' && key !== 'RENTALS');
  const busy = status.kind === 'busy';
  const disabled = busy || !row || status.kind === 'stale';

  const change = (apply: () => void) => {
    apply();
    cache.current = null;
    setTakenAt(null);
    setStatus({ kind: 'idle' });
  };

  const generate = async (extension: Format) => {
    if (!row || inFlight.current) return;
    inFlight.current = true;
    setStatus({ kind: 'busy', message: `Generando ${extension === 'pdf' ? 'PDF' : 'Excel'}…` });
    try {
      const request = { year: summary.year, month: row.month, reportType, expenseCategory: category, include };
      const key = JSON.stringify(request);
      if (cache.current?.key !== key || cache.current.summary !== summary) {
        cache.current = { key, summary, dataset: await financeReportService.buildMonthlyFinanceReportDataset(request, row) };
      }
      const { dataset } = cache.current;
      setTakenAt(new Date(dataset.generatedAt).toLocaleTimeString('es-MX'));
      if (dataset.sections.every(section => section.rows.length === 0)) {
        setStatus({ kind: 'empty', message: 'Sin movimientos para este alcance; no se generó ningún archivo.' });
        return;
      }
      const blob = extension === 'pdf' ? await generateFinanceReportPdf(dataset) : await generateFinanceReportXlsx(dataset);
      const fileName = reportFileName(dataset, extension);
      downloadBlob(blob, fileName);
      const total = dataset.monthlyBalanceCents ?? dataset.scopeTotals?.totalCents ?? 0;
      setStatus({
        kind: 'done',
        message: `Descargado ${fileName}. ${dataset.monthlyBalanceCents !== undefined ? 'Saldo' : 'Total'}: ${formatReportMoney(total)}.`,
      });
    } catch (error) {
      cache.current = null;
      setStatus({
        kind: error instanceof FinanceReportReconciliationError ? 'stale' : 'error',
        message: error instanceof Error ? error.message : (error as any)?.message || 'No fue posible generar el reporte.',
      });
    } finally {
      inFlight.current = false;
    }
  };

  const select = <T extends string>(label: string, value: T, options: Record<T, string>, apply: (next: T) => void) => (
    <Field label={label}>
      <select className={inputClass} value={value} disabled={busy} onChange={event => change(() => apply(event.target.value as T))}>
        {(Object.entries(options) as Array<[T, string]>).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </select>
    </Field>
  );

  return (
    <FinanceCard title="Generar reporte mensual" subtitle="Descarga local en PDF o Excel. Importes con IVA 16% incluido.">
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field label="Mes">
            <select className={`${inputClass} capitalize`} value={month} disabled={busy}
              onChange={event => change(() => setMonth(Number(event.target.value)))}>
              {summary.months.map(item => <option key={item.month} value={item.month}>{item.label}</option>)}
            </select>
          </Field>
          {select('Tipo / columna', reportType, REPORT_TYPE_LABELS, setReportType)}
          {reportType === 'RECORDED_EXPENSES' ? select('Filtro de egresos', category, EXPENSE_CATEGORY_LABELS, setCategory) : null}
        </div>

        <fieldset className="space-y-2">
          <legend className="text-[11px] font-black uppercase tracking-[0.18em] text-slate-500">Información adicional</legend>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            {INCLUDE_OPTIONS.filter(option => !option.expensesOnly || hasExpenses).map(option => (
              <label key={option.key} className="flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" checked={include[option.key]} disabled={busy}
                  onChange={event => change(() => setInclude(current => ({ ...current, [option.key]: event.target.checked })))} />
                {option.label}
              </label>
            ))}
          </div>
          <p className="text-xs text-slate-500">Estas casillas cambian el detalle, nunca los importes del total.</p>
        </fieldset>

        <div className="flex flex-wrap items-center gap-3">
          <button type="button" disabled={disabled} onClick={() => void generate('pdf')}
            className="inline-flex items-center gap-2 rounded-2xl bg-slate-900 px-4 py-3 text-sm font-black uppercase tracking-[0.14em] text-white disabled:bg-slate-300">
            <FileText size={16} /> Generar PDF
          </button>
          <button type="button" disabled={disabled} onClick={() => void generate('xlsx')}
            className="inline-flex items-center gap-2 rounded-2xl border border-slate-200 px-4 py-3 text-sm font-black uppercase tracking-[0.14em] text-slate-700 disabled:text-slate-300">
            <FileSpreadsheet size={16} /> Exportar Excel
          </button>
          {busy ? <Loader2 size={18} className="animate-spin text-slate-400" /> : null}
          {takenAt ? (
            <button type="button" disabled={busy} onClick={() => change(() => undefined)} className="text-xs font-bold text-slate-500 underline">
              Datos consultados a las {takenAt}. Volver a consultar
            </button>
          ) : null}
        </div>

        {status.message ? (
          <div role={status.kind === 'error' || status.kind === 'stale' ? 'alert' : 'status'}
            className={`rounded-2xl border px-4 py-3 text-sm ${
              status.kind === 'error' || status.kind === 'stale'
                ? 'border-rose-200 bg-rose-50 text-rose-700'
                : status.kind === 'done' ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-slate-200 bg-slate-50 text-slate-600'
            }`}>
            <p>{status.message}</p>
            {status.kind === 'stale' ? (
              <button type="button" onClick={onReload} className="mt-2 inline-flex items-center gap-2 font-bold underline">
                <RefreshCcw size={14} /> Refrescar balance
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </FinanceCard>
  );
};
