import { businessDate } from '../../lib/businessTime';
import {
  CONTAINER_PURCHASE_CATEGORY, FinanceMonthData, financeService, FinanceService, FREIGHT_CATEGORY,
  INVENTORY_PURCHASE_CATEGORY, isProjectedPayroll, isProjectedRecurring, isRecordedExpense, recordedExpenseAmount,
} from './financeService';
import {
  FinanceAnnualMonthRow, FinanceCollectedIncomeItem, FinanceExpense, FinanceExpenseSourceType, FinanceMonthlyReportDataset,
  FinanceMonthlyReportRequest, FinanceReportAmount, FinanceReportExpenseCategory, FinanceReportSection,
  FinanceReportSectionKey, FinanceReportTotals, FinanceReportType,
} from '../types';

/** Margen de redondeo permitido por grupo frente a la tabla anual. */
const TOLERANCE_CENTS = 1;

export const REPORT_TYPE_LABELS: Record<FinanceReportType, string> = {
  SALES: 'Ventas',
  RENTALS: 'Rentas',
  MONTH_INCOME: 'Ingresos del mes',
  RECORDED_EXPENSES: 'Egresos registrados',
  RECURRING_ESTIMATE: 'Recurrentes estimados',
  PAYROLL_ESTIMATE: 'Nómina estimada',
  MONTH_EXPENSES: 'Egresos del mes',
  MONTH_TOTAL: 'Total del mes',
  MONTH_BALANCE: 'Saldo del mes',
};

export const EXPENSE_CATEGORY_LABELS: Record<FinanceReportExpenseCategory, string> = {
  ALL: 'Todos',
  CONTAINER: 'Compra de container',
  INVENTORY: 'Compra de inventario',
  FREIGHT: 'Flete directo',
  OTHER: 'Otros egresos registrados',
};

const SECTIONS_BY_TYPE: Record<FinanceReportType, FinanceReportSectionKey[]> = {
  SALES: ['SALES'],
  RENTALS: ['RENTALS'],
  MONTH_INCOME: ['SALES', 'RENTALS'],
  RECORDED_EXPENSES: ['RECORDED_EXPENSES'],
  RECURRING_ESTIMATE: ['RECURRING'],
  PAYROLL_ESTIMATE: ['PAYROLL'],
  MONTH_EXPENSES: ['RECORDED_EXPENSES', 'RECURRING', 'PAYROLL'],
  MONTH_TOTAL: ['SALES', 'RENTALS', 'RECORDED_EXPENSES', 'RECURRING', 'PAYROLL'],
  MONTH_BALANCE: ['SALES', 'RENTALS', 'RECORDED_EXPENSES', 'RECURRING', 'PAYROLL'],
};

export const reportSectionKeys = (type: FinanceReportType) => SECTIONS_BY_TYPE[type];

export const FISCAL_DISCLAIMER =
  'Reporte financiero administrativo. No es un CFDI, comprobante fiscal ni declaración de IVA.';
export const ESTIMATED_VAT_NOTE =
  'IVA estimado: el importe mostrado se trata como total con IVA 16% incluido (base = total / 1.16).';
export const UNCLASSIFIED_VAT_NOTE =
  'Importes no clasificados: se muestran íntegros en Costo/Base, sin IVA separado; no es una base fiscal.';
export const PROJECTION_NOTE =
  'Recurrentes y nómina son proyecciones de los perfiles activos hoy, no pagos reales; el recurrente no aplica la frecuencia del perfil.';

export class FinanceReportReconciliationError extends Error {
  constructor(label: string, differenceCents: number) {
    super(
      `${label} no concilia con la tabla anual (diferencia de $${(differenceCents / 100).toFixed(2)}). ` +
      'Refresca el balance y vuelve a generar el reporte.'
    );
    this.name = 'FinanceReportReconciliationError';
  }
}

export const toReportCents = (amount: number) => {
  const cents = Math.sign(amount) * Math.round(Math.abs(Number(amount)) * 100);
  if (!Number.isFinite(cents)) throw new Error('Hay un importe no válido en las fuentes del mes.');
  return cents || 0;
};

/** Extrae el IVA 16% incluido en un total bruto; nunca lo suma por encima. */
export const splitGrossCents = (grossCents: number): FinanceReportTotals => {
  const costCents = Math.sign(grossCents) * Math.round((Math.abs(grossCents) * 100) / 116) || 0;
  return { costCents, vatCents: grossCents - costCents, totalCents: grossCents };
};

export const sumTotals = (items: FinanceReportTotals[]): FinanceReportTotals =>
  items.reduce<FinanceReportTotals>(
    (sum, item) => ({
      costCents: sum.costCents + item.costCents,
      vatCents: sum.vatCents + item.vatCents,
      totalCents: sum.totalCents + item.totalCents,
    }),
    { costCents: 0, vatCents: 0, totalCents: 0 }
  );

const estimatedRow = (
  row: Omit<FinanceReportAmount, 'costCents' | 'vatCents' | 'totalCents' | 'vatBasis'>,
  grossCents: number
): FinanceReportAmount => ({ ...row, ...splitGrossCents(grossCents), vatBasis: 'ESTIMATED_GROSS_16' });

type Names = { partyNames: boolean };

const salesRows = (items: FinanceCollectedIncomeItem[], { partyNames }: Names) =>
  items.map((item, index) =>
    estimatedRow(
      {
        sourceId: item.source_id,
        sourceType: 'SALE',
        label: `Venta ${index + 1}`,
        party: partyNames ? item.label : null,
        date: item.collected_at ? businessDate(item.collected_at) : null,
        status: 'Pago confirmado',
        origin: item.notes || null,
      },
      toReportCents(item.amount)
    )
  );

const money = (amount: number) => `$${amount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}`;

const rentalOrigin = (item: FinanceCollectedIncomeItem, { partyNames }: Names) => {
  if (item.concept === 'INITIAL_PAYMENT') {
    return `Anticipo/pago inicial de renta · ref ${item.source_id.replace('initial:', '').slice(0, 8)}` +
      (item.date_fallback ? ' · fecha de cierre (sin fecha real)' : '');
  }
  return [
    'Seguimiento de pagos',
    item.payment_period ? `periodo ${item.payment_period.slice(0, 7)}` : null,
    `ref ${item.source_id.slice(0, 8)}`,
    item.paid_at && item.confirmed_at ? `conciliado ${businessDate(item.confirmed_at)}` : null,
    item.legacy_amount ? 'heredado: importe esperado como proxy' : null,
    (item.adjustment_amount || 0) > 0
      ? `ajuste no cobrado ${money(item.adjustment_amount!)}${partyNames && item.adjustment_reason ? ` (${item.adjustment_reason})` : ''}`
      : null,
  ].filter(Boolean).join(' · ');
};

// Con desglose guardado en el pago se usa tal cual; anticipos y filas heredadas se estiman a partir del bruto.
const rentalRows = (items: FinanceCollectedIncomeItem[], names: Names) =>
  items.map((item, index): FinanceReportAmount => {
    const row = {
      sourceId: item.source_id,
      sourceType: 'RENTAL' as const,
      label: `Renta ${index + 1}`,
      party: names.partyNames ? item.label : null,
      date: item.collected_at ? businessDate(item.collected_at) : null,
      status: 'Pago confirmado',
      origin: rentalOrigin(item, names),
    };
    const totalCents = toReportCents(item.amount);
    if (item.tax_basis === 'UNCLASSIFIED') return { ...row, costCents: totalCents, vatCents: 0, totalCents, vatBasis: 'UNCLASSIFIED' };
    if (item.tax_basis && item.subtotal_amount != null && item.tax_amount != null) {
      return {
        ...row, costCents: toReportCents(item.subtotal_amount), vatCents: toReportCents(item.tax_amount),
        totalCents, vatBasis: item.tax_basis,
      };
    }
    return estimatedRow(row, totalCents);
  });

const matchesCategory = (expense: FinanceExpense, category: FinanceReportExpenseCategory) => {
  const specific: Record<string, FinanceReportExpenseCategory> = {
    [CONTAINER_PURCHASE_CATEGORY]: 'CONTAINER',
    [INVENTORY_PURCHASE_CATEGORY]: 'INVENTORY',
    [FREIGHT_CATEGORY]: 'FREIGHT',
  };
  return category === 'ALL' || (specific[expense.categoryId || ''] || 'OTHER') === category;
};

const EXPENSE_ORIGIN_LABELS: Record<FinanceExpenseSourceType, string> = {
  MANUAL: 'Captura manual',
  RECURRING: 'Gasto recurrente',
  PAYROLL: 'Nómina',
  INVENTORY_PURCHASE: 'Compra de inventario',
  MODIFICATION: 'Modificación',
};

const expenseRows = (expenses: FinanceExpense[], category: FinanceReportExpenseCategory, { partyNames }: Names) =>
  expenses
    .filter(expense => isRecordedExpense(expense) && matchesCategory(expense, category))
    .sort((a, b) => a.expenseDate.localeCompare(b.expenseDate) || a.id.localeCompare(b.id))
    .map(expense =>
      estimatedRow(
        {
          sourceId: expense.id,
          sourceType: 'RECORDED_EXPENSE',
          label: expense.concept,
          party: partyNames ? expense.supplierName || null : null,
          date: expense.expenseDate,
          category: expense.categoryNameSnapshot || 'Sin categoría',
          status: expense.status === 'PAID' ? 'Pagado' : 'Pendiente',
          origin: EXPENSE_ORIGIN_LABELS[expense.sourceType] || expense.sourceType,
        },
        toReportCents(recordedExpenseAmount(expense))
      )
    );

const recurringRows = (data: FinanceMonthData, { partyNames }: Names) =>
  data.recurringExpenses.filter(isProjectedRecurring).map(item =>
    estimatedRow(
      {
        sourceId: item.id,
        sourceType: 'RECURRING_ESTIMATE',
        label: item.concept,
        party: partyNames ? item.provider_name || null : null,
        category: item.category_code || 'Sin categoría',
        status: 'ESTIMADO',
        origin: 'Perfil recurrente activo',
      },
      toReportCents(Number(item.expected_amount))
    )
  );

const payrollRows = (data: FinanceMonthData, { partyNames }: Names) =>
  data.payrollProfiles.filter(isProjectedPayroll).map((item, index) =>
    estimatedRow(
      {
        sourceId: item.id,
        sourceType: 'PAYROLL_ESTIMATE',
        label: `Perfil de nómina ${index + 1}`,
        party: partyNames ? item.person_name : null,
        category: item.area || 'Sin área',
        status: 'ESTIMADO',
        origin: 'Perfil de nómina activo',
      },
      toReportCents(Number(item.estimated_monthly_cost))
    )
  );

const expenseColumn: Record<FinanceReportExpenseCategory, keyof FinanceAnnualMonthRow> = {
  ALL: 'recordedExpensesTotal',
  CONTAINER: 'containerPurchaseTotal',
  INVENTORY: 'inventoryPurchaseTotal',
  FREIGHT: 'directFreightTotal',
  OTHER: 'otherRecordedExpensesTotal',
};

const buildSection = (
  key: FinanceReportSectionKey,
  rows: FinanceReportAmount[],
  tableAmount: number,
  label: string
): FinanceReportSection => {
  const kind = key === 'SALES' || key === 'RENTALS' ? 'INCOME' : 'EXPENSE';
  const difference = toReportCents(tableAmount) - sumTotals(rows).totalCents;
  if (Math.abs(difference) > TOLERANCE_CENTS) throw new FinanceReportReconciliationError(label, difference);
  if (difference !== 0) {
    const sourceType = ({
      SALES: 'SALE', RENTALS: 'RENTAL', RECORDED_EXPENSES: 'RECORDED_EXPENSE',
      RECURRING: 'RECURRING_ESTIMATE', PAYROLL: 'PAYROLL_ESTIMATE',
    } as const)[key];
    rows = [...rows, estimatedRow(
      { sourceId: `rounding:${key}`, sourceType, label: 'Ajuste de redondeo', isRoundingAdjustment: true },
      difference
    )];
  }

  const byCategory = new Map<string, FinanceReportAmount[]>();
  rows.forEach(row => {
    if (row.category) byCategory.set(row.category, [...(byCategory.get(row.category) || []), row]);
  });

  return {
    key,
    label,
    kind,
    rows,
    totals: sumTotals(rows),
    categories: [...byCategory].map(([name, items]) => ({ label: name, totals: sumTotals(items) })),
  };
};

const deepFreeze = <T,>(value: T): T => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

/** Construye el dataset desde una sola instantánea y lo concilia contra la fila de la tabla anual. */
export const buildReportDataset = (
  request: FinanceMonthlyReportRequest,
  data: FinanceMonthData,
  tableRow: FinanceAnnualMonthRow,
  generatedAt: Date
): FinanceMonthlyReportDataset => {
  const { reportType, year, month } = request;
  if (data.year !== year || data.month !== month || tableRow.year !== year || tableRow.month !== month) {
    throw new Error('El mes del reporte no coincide con la fila de la tabla anual.');
  }
  const category = reportType === 'RECORDED_EXPENSES' ? request.expenseCategory || 'ALL' : 'ALL';
  const include = { ...request.include };

  const builders: Record<FinanceReportSectionKey, () => FinanceReportSection> = {
    SALES: () => buildSection('SALES', salesRows(data.salesIncome.items, include), tableRow.salesIncome, 'Ventas'),
    RENTALS: () => buildSection('RENTALS', rentalRows(data.rentalIncome.items, include), tableRow.rentalIncome, 'Rentas'),
    RECORDED_EXPENSES: () => buildSection(
      'RECORDED_EXPENSES',
      expenseRows(data.expenses, category, include),
      tableRow[expenseColumn[category]] as number,
      category === 'ALL' ? 'Egresos registrados' : EXPENSE_CATEGORY_LABELS[category]
    ),
    RECURRING: () => buildSection('RECURRING', recurringRows(data, include), tableRow.recurringExpenseEstimate, 'Recurrentes estimados'),
    PAYROLL: () => buildSection('PAYROLL', payrollRows(data, include), tableRow.payrollEstimate, 'Nómina estimada'),
  };

  // Las casillas de detalle recortan datos de los renglones, nunca importes.
  const sections = SECTIONS_BY_TYPE[reportType].map(key => {
    const section = builders[key]();
    if (include.paymentStatusAndOrigin) return section;
    return {
      ...section,
      rows: section.rows.map(row => ({
        ...row, date: null, origin: null,
        status: row.sourceType === 'RECURRING_ESTIMATE' || row.sourceType === 'PAYROLL_ESTIMATE' ? row.status : null,
      })),
    };
  });

  const income = sections.filter(section => section.kind === 'INCOME');
  const expense = sections.filter(section => section.kind === 'EXPENSE');
  const isFullMonth = reportType === 'MONTH_TOTAL' || reportType === 'MONTH_BALANCE';
  const incomeTotals = sumTotals(income.map(section => section.totals));
  const expenseTotals = sumTotals(expense.map(section => section.totals));
  const monthlyBalanceCents = incomeTotals.totalCents - expenseTotals.totalCents;
  if (isFullMonth) {
    const difference = toReportCents(tableRow.netBalance) - monthlyBalanceCents;
    if (Math.abs(difference) > TOLERANCE_CENTS) throw new FinanceReportReconciliationError('Saldo del mes', difference);
  }

  const rows = sections.flatMap(section => section.rows);
  const notes = [FISCAL_DISCLAIMER];
  if (rows.some(row => row.vatBasis === 'ESTIMATED_GROSS_16')) notes.push(ESTIMATED_VAT_NOTE);
  if (rows.some(row => row.vatBasis === 'UNCLASSIFIED')) notes.push(UNCLASSIFIED_VAT_NOTE);
  if (sections.some(section => section.key === 'RECURRING' || section.key === 'PAYROLL')) notes.push(PROJECTION_NOTE);
  if (include.traceabilityNotes) {
    if (income.some(section => section.key === 'SALES')) notes.push(...data.salesIncome.dataGapNotes);
    if (income.some(section => section.key === 'RENTALS')) notes.push(...data.rentalIncome.dataGapNotes);
  }

  const scope = category === 'ALL' ? REPORT_TYPE_LABELS[reportType] : `Egresos registrados · ${EXPENSE_CATEGORY_LABELS[category]}`;

  return deepFreeze({
    reportType,
    expenseCategory: category,
    include,
    year,
    month,
    periodLabel: tableRow.label,
    title: scope,
    generatedAt: generatedAt.toISOString(),
    currency: 'MXN' as const,
    taxRate: 0.16 as const,
    sections,
    ...(isFullMonth
      ? { incomeTotals, expenseTotals, monthlyBalanceCents }
      : { scopeTotals: sumTotals(sections.map(section => section.totals)) }),
    notes: [...new Set(notes)],
  });
};

export const createFinanceReportService = (
  deps: { service?: Pick<FinanceService, 'loadMonthlyFinanceData'>; now?: () => Date } = {}
) => ({
  async buildMonthlyFinanceReportDataset(request: FinanceMonthlyReportRequest, tableRow: FinanceAnnualMonthRow) {
    const data = await (deps.service || financeService).loadMonthlyFinanceData(request.year, request.month);
    return buildReportDataset(request, data, tableRow, (deps.now || (() => new Date()))());
  },
});

export const financeReportService = createFinanceReportService();

export const reportFileName = (dataset: FinanceMonthlyReportDataset, extension: 'pdf' | 'xlsx') => {
  const scope = dataset.title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `RAUVIA-Finanzas-${scope}-${dataset.year}-${String(dataset.month).padStart(2, '0')}.${extension}`;
};
