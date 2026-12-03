/// <reference types="node" />

import React from 'react';
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { rentalIncomeAdapter } from '../src/finance/adapters/rentalIncomeAdapter';
import { FinanceAnnualSummaryPanel } from '../src/finance/components/FinanceAnnualSummaryPanel';
import { buildReportLayout } from '../src/finance/services/financeReportLayout';
import { generateFinanceReportPdf } from '../src/finance/services/financeReportPdf';
import {
  createFinanceReportService, FinanceReportReconciliationError, FISCAL_DISCLAIMER, REPORT_TYPE_LABELS,
  reportFileName, splitGrossCents,
} from '../src/finance/services/financeReportService';
import { buildFinanceReportWorkbook, generateFinanceReportXlsx, XLSX_MIME } from '../src/finance/services/financeReportXlsx';
import { createFinanceService } from '../src/finance/services/financeService';
import { FinanceMonthlyReportRequest, FinanceReportExpenseCategory, FinanceReportType } from '../src/finance/types';
import { supabase } from '../src/lib/supabase';

// En Node las fuentes y el logo se leen de public/ (el diseño se importa bajo demanda, después de esto).
(globalThis as any).window = { location: { origin: `${process.cwd()}/public` } };

const include = {
  detailRows: true, categoryBreakdown: true, partyNames: true, paymentStatusAndOrigin: true, traceabilityNotes: true,
};

const expense = (id: string, amount: number, extra: Record<string, unknown> = {}) => ({
  id, concept: `Gasto ${id}`, amount, expenseDate: '2025-03-10', status: 'PAID', sourceType: 'MANUAL',
  categoryId: 'OFFICE', categoryNameSnapshot: 'Oficina', supplierName: 'Proveedor Reservado', isOperatingCost: true, ...extra,
});

const baseExpenses = () => [
  expense('a', 200, { paidAmount: 180 }),
  expense('b', 90, { status: 'PENDING' }),
  expense('c', 999, { status: 'CANCELLED' }),
  expense('d', 700, { sourceType: 'RECURRING' }),
  expense('e', 800, { sourceType: 'PAYROLL' }),
  expense('f', 1160, { categoryId: 'CONTAINER_PURCHASE', categoryNameSnapshot: 'Compra de container' }),
  expense('g', 580, { categoryId: 'INVENTORY_PURCHASE', categoryNameSnapshot: 'Compra de inventario' }),
  expense('h', 116, { categoryId: 'DIRECT_FREIGHT', categoryNameSnapshot: 'Flete directo' }),
];

const rental = (id: string, amount: number, fiscal?: any) => ({
  source_id: id, source_type: 'RENTAL', label: `Arrendatario Reservado ${id}`, amount, collected_at: '2025-01-05', fiscal,
});
const line = (id: string, quantity: number, subtotal: number | null, tax: number | null, total: number) =>
  ({ id, description: `Equipo ${id}`, quantity, subtotal, tax, total });

type World = { sales?: any[]; rentals?: any[]; expenses?: any[]; recurring?: any[]; payroll?: any[]; fail?: boolean };

const world = (options: World = {}) => {
  const state = {
    sales: options.sales ?? [
      { source_id: 's1', source_type: 'SALE', label: 'Comprador Reservado', amount: 100, collected_at: '2025-03-02T10:00:00', notes: 'Anticipo real cobrado' },
    ],
    rentals: options.rentals ?? [
      rental('r1', 232, { subtotal: 200, tax: 32, parentTotal: 232, lines: [line('l1', 2, 100, 32, 232)] }),
    ],
    expenses: options.expenses ?? baseExpenses(),
    recurring: options.recurring ?? [
      { id: 'rc', concept: 'Renta patio', expected_amount: 58, status: 'ACTIVE', provider_name: 'Arrendador Reservado' },
      { id: 'rx', concept: 'Pausado', expected_amount: 5000, status: 'PAUSED' },
    ],
    payroll: options.payroll ?? [
      { id: 'p1', person_name: 'Persona Reservada', area: 'Taller', estimated_monthly_cost: 116, active: true },
      { id: 'p2', person_name: 'Baja', estimated_monthly_cost: 9000, active: false },
    ],
  };
  const reads: string[] = [];
  // Solo expone lecturas: cualquier escritura falla porque el método no existe.
  const read = <T,>(name: string, value: () => T) => async () => {
    reads.push(name);
    if (options.fail && name === 'expenses') throw new Error('sin conexión');
    return value();
  };
  const total = (items: any[]) => items.reduce((sum, item) => sum + item.amount, 0);
  const service = createFinanceService({
    repository: {
      getMonthPeriod: async () => null,
      getLatestClosedMonthPeriodBefore: async () => null,
      listExpenses: read('expenses', () => state.expenses),
      listRecurringExpenses: read('recurring', () => state.recurring),
      listPayrollProfiles: read('payroll', () => state.payroll),
    } as any,
    salesAdapter: { getCollectedSalesIncome: read('sales', () => ({ items: state.sales, total: total(state.sales), dataGapNotes: ['Nota ventas'] })) } as any,
    rentalAdapter: { getCollectedRentalIncome: read('rentals', () => ({ items: state.rentals, total: total(state.rentals), dataGapNotes: ['Nota rentas'] })) } as any,
    now: () => new Date(2026, 11, 3),
  });
  const reports = createFinanceReportService({ service, now: () => new Date(2026, 11, 3, 12, 30) });
  const tableRow = async (month = 3) => (await service.getAnnualFinancialSummary(2025)).months[month - 1];
  const build = async (reportType: FinanceReportType, extra: Partial<FinanceMonthlyReportRequest> = {}) =>
    reports.buildMonthlyFinanceReportDataset({ year: 2025, month: 3, reportType, include, ...extra }, await tableRow());
  return { state, reads, service, reports, tableRow, build };
};

const amountsOf = (row: { costCents: number; vatCents: number; totalCents: number }) => [row.costCents, row.vatCents, row.totalCents];

test('IVA incluido: desglose inverso a centavos, con cero y negativos', () => {
  assert.deepEqual(amountsOf(splitGrossCents(11600)), [10000, 1600, 11600]);
  assert.deepEqual(amountsOf(splitGrossCents(10000)), [8621, 1379, 10000]);
  assert.deepEqual(amountsOf(splitGrossCents(-10000)), [-8621, -1379, -10000]);
  assert.deepEqual(amountsOf(splitGrossCents(0)), [0, 0, 0]);
  for (let gross = -3000; gross <= 3000; gross++) {
    const split = splitGrossCents(gross);
    assert.equal(split.costCents + split.vatCents, gross);
  }
});

test('rentas: usa base e IVA guardados solo cuando cuadran; si no, una línea estimada con el total padre', async () => {
  const run = async (fiscal: any, amount = 232) => {
    const data = await world({ rentals: [rental('r1', amount, fiscal)] }).build('RENTALS');
    return { data, rows: data.sections[0].rows.map(row => [row.costCents, row.vatCents, row.totalCents, row.vatBasis]) };
  };
  // Precio unitario × cantidad, con IVA distinto de la regla inversa: se respeta la fuente.
  const lines = await run({ subtotal: 210, tax: 22, parentTotal: 232, lines: [line('a', 2, 50, 16, 116), line('b', 1, 110, 6, 116)] });
  assert.deepEqual(lines.rows, [[10000, 1600, 11600, 'EXACT_FROM_SOURCE'], [11000, 600, 11600, 'EXACT_FROM_SOURCE']]);
  assert.ok(lines.data.notes.some(note => note.includes('no equivale a 16%')));

  assert.deepEqual((await run({ subtotal: 200, tax: 32, parentTotal: 232, lines: [] })).rows, [[20000, 3200, 23200, 'EXACT_FROM_SOURCE']]);
  // Renglones suman el total pero sin desglose: manda el encabezado si cuadra.
  assert.deepEqual((await run({ subtotal: 200, tax: 32, parentTotal: 232, lines: [line('a', 1, null, null, 232)] })).rows,
    [[20000, 3200, 23200, 'EXACT_FROM_SOURCE']]);
  // Renglones que no suman el total: no se suman padre e hijos.
  const mismatch = await run({ subtotal: 200, tax: 32, parentTotal: 232, lines: [line('a', 1, 100, 16, 116)] });
  assert.deepEqual(mismatch.rows, [[20000, 3200, 23200, 'ESTIMATED_GROSS_16']]);
  assert.ok(mismatch.data.notes.some(note => note.includes('no suman el total')));
  for (const fiscal of [undefined, { subtotal: null, tax: null, parentTotal: 232, lines: [] }, { subtotal: 200, tax: 31, parentTotal: 232, lines: [] }]) {
    assert.deepEqual((await run(fiscal)).rows, [[20000, 3200, 23200, 'ESTIMATED_GROSS_16']]);
  }
});

test('rentas: el reporte muestra fecha límite, estado y origen del seguimiento de pagos', async () => {
  const data = await world({ rentals: [{
    ...rental('r1', 232, { subtotal: 200, tax: 32, parentTotal: 232, lines: [] }),
    payment_period: '2025-03-01', payment_due_date: '2025-03-15', payment_status: 'pending_confirmation',
  }] }).build('RENTALS');
  const row = data.sections[0].rows[0];
  assert.equal(row.date, '2025-03-15');
  assert.equal(row.status, 'Pendiente de confirmación');
  assert.equal(row.origin, 'Seguimiento de pagos');
});

test('rentas: el adaptador lee los campos fiscales sin cambiar el importe mensual', async t => {
  const selections: Record<string, string> = {};
  const mockQuery = (table: string) => {
    const query: any = {
      select: (columns: string) => { selections[table] = columns; return query; },
      eq: () => query,
      in: () => query,
      gte: () => query,
      lte: () => query,
      then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => Promise.resolve({
        data: table === 'rental_payments'
          ? [{ id: 'p', rental_id: 'r', payment_period: '2025-03-01', payment_due_date: '2025-03-10', expected_amount: 116, status: 'confirmed' }]
          : [{ id: 'r', customer_name: 'C', project_name: 'P', subtotal_monthly: 100, tax_monthly: 16,
            monthly_amount_total: 116, items: [{ id: 'i', equipment_description: '20 DC', quantity: 1, subtotal_monthly: 100, tax_monthly: 16, monthly_total: 116 }] }],
        error: null,
      }).then(resolve, reject),
    };
    return query;
  };
  t.mock.method(supabase, 'from', (table: string) => mockQuery(table));
  const result = await rentalIncomeAdapter.getCollectedRentalIncome('2025-03-01', '2025-03-31');
  assert.equal(result.total, 116);
  assert.match(selections.rentals, /subtotal_monthly, tax_monthly, monthly_amount_total, items:rental_items\(/);
  assert.deepEqual(result.items[0].fiscal?.lines[0], { id: 'i', description: '20 DC', quantity: 1, subtotal: 100, tax: 16, total: 116 });
});

test('rentas: ingreso del periodo usa pagos esperados confirmados y pendientes, no todos los contratos activos', async t => {
  const payments = [
    { id: 'pay-confirmed', rental_id: 'r1', payment_period: '2026-12-01', payment_due_date: '2026-12-11', expected_amount: 20880, status: 'confirmed', confirmed_at: '2026-12-01T10:00:00Z' },
    { id: 'pay-pending', rental_id: 'r2', payment_period: '2026-12-01', payment_due_date: '2026-12-12', expected_amount: 11600, status: 'pending_confirmation', confirmed_at: null },
    { id: 'pay-other-month', rental_id: 'r3', payment_period: '2026-11-01', payment_due_date: '2026-11-11', expected_amount: 9999, status: 'confirmed', confirmed_at: '2026-11-11T10:00:00Z' },
  ];
  const rentals = [
    { id: 'r1', customer_name: 'Cliente A', project_name: 'Proyecto A', start_date: '2026-01-01', status: 'active', monthly_amount_total: 80000 },
    { id: 'r2', customer_name: 'Cliente B', project_name: 'Proyecto B', start_date: '2026-02-01', status: 'active', monthly_amount_total: 49340 },
    { id: 'r3', customer_name: 'Cliente C', project_name: 'Proyecto C', start_date: '2026-01-01', status: 'active', monthly_amount_total: 90000 },
  ];
  const queried: string[] = [];
  const mockQuery = (table: string) => {
    const filters = new Map<string, unknown>();
    const query: any = {
      select: () => query,
      eq: (column: string, value: unknown) => { filters.set(column, value); return query; },
      in: (column: string, values: unknown[]) => { filters.set(column, values); return query; },
      gte: (column: string, value: unknown) => { filters.set(`${column}>=`, value); return query; },
      lte: (column: string, value: unknown) => { filters.set(`${column}<=`, value); return query; },
      then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => {
        let rows: any[] = table === 'rental_payments' ? payments : table === 'rentals' ? rentals : [];
        const period = filters.get('payment_period');
        if (period) rows = rows.filter(row => row.payment_period === period);
        const ids = filters.get('id');
        if (Array.isArray(ids)) rows = rows.filter(row => ids.includes(row.id));
        const from = filters.get('start_date>=') as string | undefined;
        const to = filters.get('start_date<=') as string | undefined;
        if (from && to) rows = rows.filter(row => row.start_date >= from && row.start_date <= to);
        return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
      },
    };
    return query;
  };
  t.mock.method(supabase, 'from', (table: string) => { queried.push(table); return mockQuery(table); });

  const result = await rentalIncomeAdapter.getCollectedRentalIncome('2026-12-01', '2026-12-31');
  assert.equal(result.total, 32480);
  assert.deepEqual(result.items.map(item => [item.amount, (item as any).payment_status, (item as any).payment_period]), [
    [20880, 'confirmed', '2026-12-01'],
    [11600, 'pending_confirmation', '2026-12-01'],
  ]);
  assert.ok(queried.includes('rental_payments'));
});

test('egresos registrados: estados, origen, paidAmount y filtros de categoría concilian con su columna', async () => {
  const w = world();
  const row = await w.tableRow();
  const expected: Array<[FinanceReportExpenseCategory, string[], number]> = [
    ['ALL', ['a', 'b', 'f', 'g', 'h'], row.recordedExpensesTotal],
    ['CONTAINER', ['f'], row.containerPurchaseTotal],
    ['INVENTORY', ['g'], row.inventoryPurchaseTotal],
    ['FREIGHT', ['h'], row.directFreightTotal],
    ['OTHER', ['a', 'b'], row.otherRecordedExpensesTotal],
  ];
  for (const [expenseCategory, ids, column] of expected) {
    const data = await w.build('RECORDED_EXPENSES', { expenseCategory });
    assert.deepEqual(data.sections[0].rows.map(item => item.sourceId), ids, expenseCategory);
    assert.equal(data.scopeTotals?.totalCents, Math.round(column * 100), expenseCategory);
    assert.ok(data.sections[0].rows.every(item => item.vatBasis === 'ESTIMATED_GROSS_16'));
  }
  const all = await w.build('RECORDED_EXPENSES');
  assert.equal(all.sections[0].rows[0].origin, 'Captura manual');
  assert.deepEqual(all.sections[0].rows.slice(0, 2).map(item => [item.totalCents, item.status]), [[18000, 'Pagado'], [9000, 'Pendiente']]);
  assert.equal(all.sections[0].categories.reduce((sum, item) => sum + item.totals.totalCents, 0), all.scopeTotals?.totalCents);
  assert.match(reportFileName(await w.build('RECORDED_EXPENSES', { expenseCategory: 'CONTAINER' }), 'xlsx'),
    /^RAUVIA-Finanzas-Egresos-registrados-Compra-de-container-2025-03\.xlsx$/);
});

test('cada tipo de reporte concilia; total del mes suma las proyecciones una vez y el saldo no lleva IVA', async () => {
  const w = world();
  const row = await w.tableRow();
  const column: Partial<Record<FinanceReportType, number>> = {
    SALES: row.salesIncome, RENTALS: row.rentalIncome, MONTH_INCOME: row.totalIncome, RECORDED_EXPENSES: row.recordedExpensesTotal,
    RECURRING_ESTIMATE: row.recurringExpenseEstimate, PAYROLL_ESTIMATE: row.payrollEstimate, MONTH_EXPENSES: row.totalExpenses,
  };
  for (const type of Object.keys(REPORT_TYPE_LABELS) as FinanceReportType[]) {
    const data = await w.build(type);
    if (column[type] !== undefined) {
      assert.equal(data.scopeTotals?.totalCents, Math.round(column[type]! * 100), type);
      assert.equal(data.monthlyBalanceCents, undefined);
    }
    assert.ok(data.notes.includes(FISCAL_DISCLAIMER));
  }
  const total = await w.build('MONTH_TOTAL');
  assert.deepEqual(total.sections.map(section => [section.key, section.totals.totalCents]),
    [['SALES', 10000], ['RENTALS', 23200], ['RECORDED_EXPENSES', 212600], ['RECURRING', 5800], ['PAYROLL', 11600]]);
  assert.equal(total.incomeTotals?.totalCents, 33200);
  assert.equal(total.expenseTotals?.totalCents, 230000);
  assert.equal(total.monthlyBalanceCents, -196800);
  assert.equal(total.scopeTotals, undefined);
  assert.equal(total.sections[0].rows[0].origin, 'Anticipo real cobrado');
  assert.deepEqual(total.sections.slice(3).flatMap(section => section.rows.map(item => item.status)), ['ESTIMADO', 'ESTIMADO']);
  assert.ok(Object.isFrozen(total.sections[0].rows[0]));
});

test('casillas de detalle: no cambian importes y los nombres omitidos no salen del dataset', async () => {
  const w = world();
  const full = await w.build('MONTH_TOTAL');
  const bare = await w.build('MONTH_TOTAL', {
    include: { detailRows: false, categoryBreakdown: false, partyNames: false, paymentStatusAndOrigin: false, traceabilityNotes: false },
  });
  assert.deepEqual(bare.sections.map(section => section.totals), full.sections.map(section => section.totals));
  assert.equal(bare.monthlyBalanceCents, full.monthlyBalanceCents);
  assert.match(JSON.stringify(full), /Reservad/);
  assert.doesNotMatch(JSON.stringify(bare), /Reservad/);
  const layout = buildReportLayout(bare);
  assert.ok(layout.sections.every(section => section.rows.length === 0 && section.omitted && section.categories.length === 0));
  const workbook = await buildFinanceReportWorkbook(bare);
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['Resumen']);
});

test('conciliación: un centavo se muestra como ajuste; más diferencia bloquea la descarga', async () => {
  const w = world();
  const row = await w.tableRow();
  const request = { year: 2025, month: 3, reportType: 'SALES' as const, include };
  const adjusted = await w.reports.buildMonthlyFinanceReportDataset(request, { ...row, salesIncome: row.salesIncome + 0.01 });
  assert.deepEqual(adjusted.sections[0].rows.at(-1)?.label, 'Ajuste de redondeo');
  assert.equal(adjusted.scopeTotals?.totalCents, 10001);

  w.state.sales = [{ ...w.state.sales[0], amount: 150 }];
  await assert.rejects(w.reports.buildMonthlyFinanceReportDataset(request, row), FinanceReportReconciliationError);
  await assert.rejects(w.reports.buildMonthlyFinanceReportDataset({ ...request, reportType: 'MONTH_BALANCE' }, row), /no concilia/);
  // Un cambio fuera del alcance no bloquea el reporte.
  await w.reports.buildMonthlyFinanceReportDataset({ ...request, reportType: 'PAYROLL_ESTIMATE' }, row);
  await assert.rejects(w.reports.buildMonthlyFinanceReportDataset({ ...request, month: 4 }, row), /no coincide/);
});

test('reporte: una lectura por fuente, sin escrituras; errores e importes inválidos se propagan', async () => {
  const w = world();
  const row = await w.tableRow();
  w.reads.length = 0;
  await w.reports.buildMonthlyFinanceReportDataset({ year: 2025, month: 3, reportType: 'MONTH_TOTAL', include }, row);
  assert.deepEqual([...w.reads].sort(), ['expenses', 'payroll', 'recurring', 'rentals', 'sales']);
  const failing = world({ fail: true });
  await assert.rejects(failing.reports.buildMonthlyFinanceReportDataset({ year: 2025, month: 3, reportType: 'SALES', include }, row), /sin conexión/);
  w.state.payroll = [{ id: 'x', person_name: 'X', estimated_monthly_cost: 'abc', active: true }];
  await assert.rejects(w.reports.buildMonthlyFinanceReportDataset({ year: 2025, month: 3, reportType: 'PAYROLL_ESTIMATE', include }, row), /no válido/);
});

const cellsToCents = (sheet: any, firstText: string, from: number) => {
  let found: number[] | null = null;
  sheet.eachRow((row: any) => {
    if (row.getCell(1).value === firstText && !found) found = [0, 1, 2].map(i => Math.round(Number(row.getCell(from + i).value) * 100));
  });
  return found;
};

test('XLSX: archivo real, hojas, formato MXN, filtro, encabezado congelado e importes iguales al dataset del PDF', async () => {
  const data = await world().build('MONTH_TOTAL');
  const blob = await generateFinanceReportXlsx(data);
  assert.equal(blob.type, XLSX_MIME);
  const bytes = Buffer.from(await blob.arrayBuffer());
  assert.equal(bytes.subarray(0, 2).toString(), 'PK');

  const ExcelJS = (await import('exceljs')).default;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as any);
  const [summary, detail] = workbook.worksheets;
  assert.deepEqual([summary.name, detail.name], ['Resumen', 'Detalle']);

  const layout = buildReportLayout(data);
  for (const item of layout.summary) assert.deepEqual(cellsToCents(summary, item.label, 2), amountsOf(item.totals), item.label);
  assert.equal(Math.round(Number(cellsToCents(summary, 'Saldo del mes (sin IVA propio)', 2)![2])), -196800);

  assert.equal((detail.views[0] as any).state, 'frozen');
  assert.ok(detail.autoFilter);
  const first = layout.columns.length + 2;
  assert.match(detail.getRow(2).getCell(first + 2).numFmt, /\$.*#,##0\.00/);
  const exported: number[][] = [];
  detail.eachRow((row, number) => {
    if (number > 1) exported.push([0, 1, 2].map(i => Math.round(Number(row.getCell(first + i).value) * 100)));
  });
  assert.deepEqual(exported, layout.sections.flatMap(section => section.rows.map(item => amountsOf(item.totals))));
});

test('PDF: se genera desde el mismo dataset y los detalles largos paginan', async () => {
  const pages = async (data: any) => {
    const blob = await generateFinanceReportPdf(data);
    const text = Buffer.from(await blob.arrayBuffer()).toString('latin1');
    assert.ok(text.startsWith('%PDF-'));
    return (text.match(/\/Type \/Page\b/g) || []).length;
  };
  assert.equal(await pages(await world().build('SALES')), 1);
  const many = Array.from({ length: 180 }, (_, i) => expense(`x${String(i).padStart(3, '0')}`, 116));
  const long = await world({ expenses: many }).build('RECORDED_EXPENSES');
  assert.ok((await pages(long)) >= 4);
  assert.equal(long.scopeTotals?.totalCents, 180 * 11600);
});

test('datos vacíos: totales en cero y sin renglones', async () => {
  const data = await world({ sales: [], rentals: [], expenses: [], recurring: [], payroll: [] }).build('MONTH_TOTAL');
  assert.equal(data.monthlyBalanceCents, 0);
  assert.ok(data.sections.every(section => section.rows.length === 0));
  const layout = buildReportLayout(data);
  assert.equal(layout.isEmpty, true);
  assert.ok(layout.sections.every(section => section.basisNote === 'Sin movimientos'));
});

test('interfaz: el generador aparece debajo del detalle mensual y antes de las notas', async () => {
  const summary = await world().service.getAnnualFinancialSummary(2025);
  const html = renderToStaticMarkup(<FinanceAnnualSummaryPanel summary={summary} loading={false} error={null} onReload={() => {}} />);
  const at = (text: string) => html.indexOf(text);
  assert.ok(at('Detalle mensual') < at('Generar reporte mensual') && at('Generar reporte mensual') < at('Notas de trazabilidad'));
  for (const text of [...Object.values(REPORT_TYPE_LABELS), 'Generar PDF', 'Exportar Excel', 'Información adicional']) {
    assert.ok(html.includes(text), text);
  }
});

test('rentas: el mes de inicio registra el primer pago sin renglón en seguimiento y sin duplicar', async t => {
  const rentals = [
    { id: 'new', customer_name: 'N', start_date: '2026-12-01', status: 'active', monthly_amount_total: 5800 },
    { id: 'paid', customer_name: 'P', start_date: '2026-12-05', status: 'active', monthly_amount_total: 100 },
    { id: 'void', customer_name: 'V', start_date: '2026-12-06', status: 'cancelled', monthly_amount_total: 700 },
    { id: 'old', customer_name: 'O', start_date: '2026-05-01', status: 'active', monthly_amount_total: 900 },
  ];
  const payments = [{ id: 'p', rental_id: 'paid', payment_period: '2026-12-01', payment_due_date: '2026-12-05', expected_amount: 100, status: 'confirmed' }];
  t.mock.method(supabase, 'from', (table: string) => {
    const filters: ((row: any) => boolean)[] = [];
    const query: any = {
      select: () => query,
      eq: (column: string, value: unknown) => { filters.push(row => row[column] === value); return query; },
      in: (column: string, values: unknown[]) => { filters.push(row => values.includes(row[column])); return query; },
      gte: (column: string, value: string) => { filters.push(row => row[column] >= value); return query; },
      lte: (column: string, value: string) => { filters.push(row => row[column] <= value); return query; },
      then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => Promise.resolve({
        data: ((table === 'rentals' ? rentals : payments) as any[]).filter(row => filters.every(filter => filter(row))),
        error: null,
      }).then(resolve, reject),
    };
    return query;
  });

  const result = await rentalIncomeAdapter.getCollectedRentalIncome('2026-12-01', '2026-12-31');
  assert.equal(result.total, 5900);
  assert.deepEqual(result.items.map(item => [item.rental_id, item.concept, item.amount]),
    [['new', 'FIRST_PAYMENT', 5800], ['paid', undefined, 100]]);
});
