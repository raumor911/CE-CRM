import { format } from 'date-fns';
import { FinanceMonthlyReportDataset, FinanceReportAmount, FinanceReportTotals } from '../types';

/**
 * Presentación común de PDF y Excel: ambos exportadores leen esta estructura,
 * derivada solo del dataset, sin volver a consultar ni recalcular reglas.
 */
export type ReportTextColumnKey = 'label' | 'party' | 'date' | 'category' | 'status' | 'origin' | 'basis';

export const formatReportMoney = (cents: number) =>
  `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const AMOUNT_HEADERS = ['Costo/Base', 'IVA 16%', 'Total'] as const;

const BASIS_LABELS = { EXACT_FROM_SOURCE: 'Exacto', ESTIMATED_GROSS_16: 'Estimado', UNCLASSIFIED: 'No clasificado' } as const;
const basisLabel = (row: FinanceReportAmount) => BASIS_LABELS[row.vatBasis];

export const buildReportLayout = (dataset: FinanceMonthlyReportDataset) => {
  const { include } = dataset;
  const allRows = dataset.sections.flatMap(section => section.rows);
  const has = (key: 'party' | 'date' | 'category' | 'status' | 'origin') => allRows.some(row => row[key]);

  const columns = ([
    { key: 'label', label: 'Concepto', show: true },
    { key: 'party', label: 'Cliente / proveedor', show: include.partyNames && has('party') },
    { key: 'date', label: 'Fecha', show: has('date') },
    { key: 'category', label: 'Categoría', show: has('category') },
    { key: 'status', label: 'Estado', show: has('status') },
    { key: 'origin', label: 'Origen', show: has('origin') },
    { key: 'basis', label: 'Desglose', show: include.traceabilityNotes },
  ] as Array<{ key: ReportTextColumnKey; label: string; show: boolean }>).filter(column => column.show);

  const text = (row: FinanceReportAmount, key: ReportTextColumnKey) =>
    key === 'basis' ? basisLabel(row) : String(row[key] || '');

  const sections = dataset.sections.map(section => {
    const estimated = section.rows.filter(row => row.vatBasis === 'ESTIMATED_GROSS_16').length;
    const unclassified = section.rows.filter(row => row.vatBasis === 'UNCLASSIFIED').length;
    return {
      label: section.label,
      totals: section.totals,
      basisNote: section.rows.length === 0
        ? 'Sin movimientos'
        : estimated === section.rows.length
          ? 'IVA estimado (regla 16%)'
          : estimated + unclassified === 0
            ? 'IVA exacto de la fuente'
            : `IVA mixto: ${section.rows.length - estimated - unclassified} exactos, ${estimated} estimados` +
              (unclassified ? `, ${unclassified} no clasificados` : ''),
      rows: include.detailRows
        ? section.rows.map(row => ({
            cells: columns.map(column => text(row, column.key)),
            totals: row as FinanceReportTotals,
          }))
        : [],
      omitted: !include.detailRows && section.rows.length > 0,
      categories: include.categoryBreakdown ? section.categories : [],
    };
  });

  const summary: Array<{ label: string; totals: FinanceReportTotals; strong?: boolean }> =
    dataset.sections.map(section => ({ label: section.label, totals: section.totals }));
  if (dataset.incomeTotals && dataset.expenseTotals) {
    const incomeCount = dataset.sections.filter(section => section.kind === 'INCOME').length;
    summary.splice(incomeCount, 0, { label: 'Total ingresos', totals: dataset.incomeTotals, strong: true });
    summary.push({ label: 'Total egresos', totals: dataset.expenseTotals, strong: true });
  } else if (dataset.scopeTotals && dataset.sections.length > 1) {
    summary.push({ label: `Total ${dataset.title.toLowerCase()}`, totals: dataset.scopeTotals, strong: true });
  }

  return {
    title: dataset.title,
    period: dataset.periodLabel.charAt(0).toUpperCase() + dataset.periodLabel.slice(1),
    generatedAt: format(new Date(dataset.generatedAt), 'dd/MM/yyyy HH:mm'),
    currency: dataset.currency,
    columns,
    sections,
    summary,
    scopeTotals: dataset.scopeTotals,
    balanceCents: dataset.monthlyBalanceCents,
    isEmpty: allRows.length === 0,
    notes: dataset.notes,
  };
};

export type FinanceReportLayout = ReturnType<typeof buildReportLayout>;
