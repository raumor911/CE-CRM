/// <reference types="node" />

import React from 'react';
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { FinanceAnnualSummaryPanel } from '../src/finance/components/FinanceAnnualSummaryPanel';
import { FinanceYearSelector } from '../src/finance/components/FinanceYearSelector';
import { rentalIncomeAdapter } from '../src/finance/adapters/rentalIncomeAdapter';
import { salesIncomeAdapter } from '../src/finance/adapters/salesIncomeAdapter';
import { ANNUAL_PROJECTION_NOTE, createFinanceService } from '../src/finance/services/financeService';
import { supabase } from '../src/lib/supabase';

type Options = {
  now?: Date;
  sales?: Record<number, number>;
  rentals?: Record<number, number>;
  expenses?: Record<number, any[]>;
  recurring?: any[];
  payroll?: any[];
  openingBalance?: number;
  failMonth?: number;
};

const monthOf = (date: string) => Number(date.slice(5, 7));

// Solo expone lecturas: cualquier intento de escritura falla porque el método no existe.
const buildService = (options: Options = {}) => {
  const queried: string[] = [];
  const rentalRanges: string[] = [];
  const repository = {
    getMonthPeriod: async (year: number, month: number) =>
      options.openingBalance
        ? { period_year: year, period_month: month, status: 'CLOSED', opening_balance: options.openingBalance }
        : null,
    getLatestClosedMonthPeriodBefore: async () => null,
    listExpenses: async ({ year, month }: { year: number; month: number }) => {
      queried.push(`${year}-${month}`);
      if (month === options.failMonth) throw new Error(`Fallo en el mes ${month}`);
      return options.expenses?.[month] || [];
    },
    listRecurringExpenses: async () => options.recurring || [],
    listPayrollProfiles: async () => options.payroll || [],
  };
  const income = (byMonth: Record<number, number> | undefined, note: string, ranges?: string[]) =>
    async (start: string, end: string) => {
      ranges?.push(`${start}:${end}`);
      return { items: [], total: byMonth?.[monthOf(start)] || 0, dataGapNotes: [note] };
    };
  const service = createFinanceService({
    repository: repository as any,
    salesAdapter: { getCollectedSalesIncome: income(options.sales, 'Nota ventas') } as any,
    rentalAdapter: { getCollectedRentalIncome: income(options.rentals, 'Nota rentas', rentalRanges) } as any,
    now: () => options.now || new Date(2026, 11, 3),
  });
  return { service, queried, rentalRanges };
};

const expense = (amount: number, status: string, sourceType = 'MANUAL', paidAmount?: number) => ({
  amount, status, sourceType, paidAmount, isOperatingCost: true,
});

test('balance anual: año histórico consulta 12 meses y el actual corta en el mes vigente', async () => {
  const past = buildService();
  const history = await past.service.getAnnualFinancialSummary(2025);
  assert.equal(past.queried.length, 12);
  assert.deepEqual([history.startDate, history.endDate, history.throughMonth, history.isYearToDate],
    ['2025-01-01', '2025-12-31', 12, false]);

  const present = buildService({ now: new Date(2026, 3, 1) });
  const current = await present.service.getAnnualFinancialSummary(2026);
  assert.deepEqual(present.queried, ['2026-1', '2026-2', '2026-3', '2026-4']);
  assert.deepEqual([current.endDate, current.throughMonth, current.isYearToDate], ['2026-04-30', 4, true]);
});

test('balance anual: bloquea años futuros o no válidos sin consultar', async () => {
  const { service, queried } = buildService();
  await assert.rejects(service.getAnnualFinancialSummary(2027), /año futuro/);
  await assert.rejects(service.getAnnualFinancialSummary(2025.5), /no es valido/);
  await assert.rejects(service.getAnnualFinancialSummary(Number.NaN), /no es valido/);
  assert.equal(queried.length, 0);
});

test('balance anual: consulta rentas mes por mes y suma el valor devuelto por el adaptador', async () => {
  const { service, rentalRanges } = buildService({ now: new Date(2026, 2, 15), rentals: { 1: 5000, 2: 5000, 3: 5000 } });
  const annual = await service.getAnnualFinancialSummary(2026);
  assert.deepEqual(rentalRanges, ['2026-01-01:2026-01-31', '2026-02-01:2026-02-28', '2026-03-01:2026-03-31']);
  assert.equal(annual.rentalIncome, 15000);
});

test('balance anual: egresos, duplicados, recurrentes y nómina por mes; openingBalance no altera el saldo', async () => {
  const options: Options = {
    now: new Date(2026, 1, 10),
    sales: { 1: 1000 },
    rentals: { 1: 400, 2: 400 },
    expenses: {
      1: [
        expense(200, 'PAID', 'MANUAL', 180),
        expense(90, 'PENDING'),
        expense(999, 'CANCELLED'),
        expense(700, 'PAID', 'RECURRING', 700),
        expense(800, 'PENDING', 'PAYROLL'),
      ],
      2: [expense(30, 'PAID', 'INVENTORY_PURCHASE')],
    },
    recurring: [
      { expected_amount: 50, status: 'ACTIVE', frequency: 'ANNUAL' },
      { expected_amount: 5000, status: 'PAUSED' },
    ],
    payroll: [{ estimated_monthly_cost: 120, active: true }, { estimated_monthly_cost: 5000, active: false }],
  };
  const annual = await buildService({ ...options, openingBalance: 1_000_000 }).service.getAnnualFinancialSummary(2026);

  assert.equal(annual.salesIncome, 1000);
  assert.equal(annual.rentalIncome, 800);
  assert.equal(annual.totalIncome, 1800);
  assert.equal(annual.recordedExpensesTotal, 300);
  assert.equal(annual.recurringExpenseEstimate, 100);
  assert.equal(annual.payrollEstimate, 240);
  assert.equal(annual.totalExpenses, 640);
  assert.equal(annual.finalBalance, 1160);
  assert.deepEqual(annual.months.map(row => [row.salesIncome, row.netBalance]), [[1000, 960], [0, 200]]);
  assert.deepEqual(annual.months.map(row => row.periodStatus), ['CLOSED', 'CLOSED']);
  assert.deepEqual(annual.dataGapNotes, ['Nota ventas', 'Nota rentas', ANNUAL_PROJECTION_NOTE]);

  const monthly = await buildService({ ...options, openingBalance: 1_000_000 }).service.getMonthlyFinancialSummary(2026, 1);
  assert.deepEqual([monthly.recordedExpensesTotal, monthly.recurringExpenseEstimate, monthly.payrollEstimate, monthly.totalExpenses],
    [270, 50, 120, 440]);
  assert.equal(monthly.closingBalance, 1_000_960);
  assert.equal((await buildService(options).service.getAnnualFinancialSummary(2026)).finalBalance, 1160);
});

test('balance anual: los renglones suman exactamente los totales a centavos', async () => {
  const everyMonth = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, 0.1]));
  const annual = await buildService({
    sales: everyMonth,
    rentals: Object.fromEntries(Object.keys(everyMonth).map(month => [month, 0.2])),
    payroll: [{ estimated_monthly_cost: 0.07, active: true }],
  }).service.getAnnualFinancialSummary(2025);
  assert.deepEqual([annual.salesIncome, annual.rentalIncome, annual.totalIncome, annual.totalExpenses, annual.finalBalance],
    [1.2, 2.4, 3.6, 0.84, 2.76]);
  const cents = (key: 'totalIncome' | 'totalExpenses' | 'netBalance') =>
    annual.months.reduce((sum, row) => sum + Math.round(row[key] * 100), 0) / 100;
  assert.deepEqual([cents('totalIncome'), cents('totalExpenses'), cents('netBalance')], [3.6, 0.84, 2.76]);
});

test('balance anual: un error en cualquier mes o un importe inválido rechaza el año completo', async () => {
  for (const failMonth of [1, 7, 12]) {
    await assert.rejects(buildService({ failMonth }).service.getAnnualFinancialSummary(2025), /Fallo en el mes/);
  }
  await assert.rejects(
    buildService({ payroll: [{ estimated_monthly_cost: 'x', active: true }] }).service.getAnnualFinancialSummary(2025),
    /no cuadran/,
  );
});

// Ejecuta los adaptadores reales sobre un Supabase simulado en memoria.
test('balance anual: ventas usan fecha contractual y rentas el importe del seguimiento de pagos por periodo', async t => {
  const leads = [
    { id: 'a', lead_name: 'A', payment_confirmed: true, contract_signed_at: '2025-03-15T12:00:00', monto_anticipo_real: 300, budget: 1000 },
    { id: 'b', lead_name: 'B', payment_confirmed: true, contract_signed_at: '2025-05-31T23:00:00', monto_anticipo_real: 0, budget: 700 },
  ];
  const rentals = [
    { id: 'r', customer_name: 'C', start_date: '2025-10-20', status: 'active', monthly_amount_total: 999 },
    { id: 's', customer_name: 'D', start_date: '2025-01-10', effective_end_date: '2025-02-05', status: 'closed', monthly_amount_total: 999 },
  ];
  const rentalPayments = [
    { id: 'jan-s', rental_id: 's', payment_period: '2025-01-01', payment_due_date: '2025-01-10', expected_amount: 10, status: 'confirmed' },
    { id: 'feb-s', rental_id: 's', payment_period: '2025-02-01', payment_due_date: '2025-02-10', expected_amount: 10, status: 'pending_confirmation' },
    { id: 'oct-r', rental_id: 'r', payment_period: '2025-10-01', payment_due_date: '2025-10-20', expected_amount: 100, status: 'confirmed' },
    { id: 'nov-r', rental_id: 'r', payment_period: '2025-11-01', payment_due_date: '2025-11-20', expected_amount: 100, status: 'pending_confirmation' },
    { id: 'dec-r', rental_id: 'r', payment_period: '2025-12-01', payment_due_date: '2025-12-20', expected_amount: 100, status: 'confirmed' },
  ];
  t.mock.method(supabase, 'from', (table: string) => {
    let from = '';
    let to = '\uffff';
    let period = '';
    let ids: string[] = [];
    const query: any = {
      select: () => query,
      eq: (column: string, value: string) => { if (column === 'payment_period') period = value; return query; },
      in: (_: string, values: string[]) => { ids = values; return query; },
      not: () => query, order: () => query,
      gte: (_: string, value: string) => { from = value; return query; },
      lte: (_: string, value: string) => { to = value; return query; },
      then: (resolve: (value: unknown) => void) => resolve({
        data: table === 'rental_payments'
          ? rentalPayments.filter(payment => payment.payment_period === period)
          : table === 'rentals'
            ? rentals.filter(rental => ids.length ? ids.includes(rental.id) : rental.start_date >= from && rental.start_date <= to)
            : leads.filter(l => l.contract_signed_at >= from && l.contract_signed_at <= to),
        error: null,
      }),
    };
    return query;
  });

  const service = createFinanceService({
    repository: {
      getMonthPeriod: async () => null,
      getLatestClosedMonthPeriodBefore: async () => null,
      listExpenses: async () => [],
      listRecurringExpenses: async () => [],
      listPayrollProfiles: async () => [],
    } as any,
    salesAdapter: salesIncomeAdapter,
    rentalAdapter: rentalIncomeAdapter,
    now: () => new Date(2026, 11, 3),
  });
  const annual = await service.getAnnualFinancialSummary(2025);
  assert.deepEqual(annual.months.map(row => row.salesIncome), [0, 0, 300, 0, 700, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(annual.months.map(row => row.rentalIncome), [10, 10, 0, 0, 0, 0, 0, 0, 0, 100, 100, 100]);
  assert.equal(annual.totalIncome, 1320);
});

const render = (props: Partial<React.ComponentProps<typeof FinanceAnnualSummaryPanel>>) =>
  renderToStaticMarkup(
    <FinanceAnnualSummaryPanel summary={null} loading={false} error={null} onReload={() => {}} {...props} />,
  );

test('vista anual: tarjetas, tabla, saldo negativo, trazabilidad y sin cierre de periodo', async () => {
  const summary = await buildService({ sales: { 1: 100 }, payroll: [{ estimated_monthly_cost: 50, active: true }] })
    .service.getAnnualFinancialSummary(2025);
  const html = render({ summary });
  for (const text of ['Año completo 2025', 'Ingresos acumulados', 'Egresos acumulados', 'Saldo final anual', 'Ventas', 'Rentas',
    'Compra de container', 'Compra de inventario', 'Flete directo', 'Otros egresos registrados', 'Recurrentes estimados', 'Nómina estimada', 'Saldo del mes', 'proyecciones', '-$500', 'text-rose-700']) {
    assert.ok(html.includes(text), text);
  }
  assert.doesNotMatch(html, /Cerrar periodo|Cierre operativo/);
  const current = await buildService().service.getAnnualFinancialSummary(2026);
  assert.match(render({ summary: current }), /Acumulado enero–diciembre 2026/);
});

test('vista anual: año vacío, carga y error sin totales parciales', async () => {
  const summary = await buildService().service.getAnnualFinancialSummary(2025);
  const empty = render({ summary });
  assert.match(empty, /Sin operaciones registradas en 2025/);
  assert.match(empty, /\$0/);
  assert.doesNotMatch(empty, /<table/);

  const failed = render({ summary, error: 'Fallo en el mes 7' });
  assert.match(failed, /Fallo en el mes 7/);
  assert.match(failed, /Recargar/);
  assert.doesNotMatch(failed, /Ingresos acumulados|<table/);
  assert.match(render({ loading: true }), /Consolidando el balance anual/);
});

test('selector de año: ofrece el actual y anteriores, nunca futuros', () => {
  const current = new Date().getFullYear();
  const html = renderToStaticMarkup(<FinanceYearSelector value={current} onChange={() => {}} />);
  const years = [...html.matchAll(/<option value="(\d+)"/g)].map(match => Number(match[1]));
  assert.equal(years[0], current);
  assert.ok(years.every(year => year <= current));
});
