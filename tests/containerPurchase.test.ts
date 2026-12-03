/// <reference types="node" />

import assert from 'node:assert/strict';
import test from 'node:test';
import { createFinanceService } from '../src/finance/services/financeService';
import { hasPurchaseData, toPurchaseCost, validatePurchaseDraft } from '../src/lib/containerPurchase';

const buildService = (options: { missingCategory?: string; failAllocation?: boolean; failProductCost?: boolean } = {}) => {
  const expenses: any[] = [];
  const allocations: any[] = [];
  let products = 0;
  const repository = {
    getExpenseCategoryByCode: async (code: string) =>
      code === options.missingCategory ? null : { code, name: code, nature: 'CAPEX',
        summaryBucket: code === 'CONTAINER_PURCHASE' ? 'INVENTORY' : 'LOGISTICS', isOperatingCost: false },
    getExpenseCategory: async (code: string) => ({ code, name: code, nature: 'CAPEX',
      summaryBucket: code === 'CONTAINER_PURCHASE' ? 'INVENTORY' : 'LOGISTICS', isOperatingCost: false }),
    listExpenses: async () => expenses,
    createExpense: async (expense: any) => {
      if (options.failProductCost) throw new Error('sin permiso');
      expenses.push(expense);
      return expense;
    },
    createExpenseLinks: async () => [],
    getExpenseById: async (id: string) => expenses.find(item => item.id === id),
    listExpenseAllocations: async (id: string) => allocations.filter(item => item.expense_id === id),
    createExpenseAllocation: async (row: any) => {
      if (options.failAllocation) throw new Error('sin tabla');
      allocations.push({ id: `a${allocations.length}`, ...row });
      return allocations.at(-1);
    },
    createEvent: async () => ({}),
    registerInventoryProduct: async () => ({ id: `p${++products}`, internal_id: `CE-${products}`, product_type: '20 DC' }),
    getMonthPeriod: async () => null,
    getLatestClosedMonthPeriodBefore: async () => null,
    listRecurringExpenses: async () => [],
    listPayrollProfiles: async () => [],
  };
  const income = async () => ({ items: [], total: 0, dataGapNotes: [] });
  const service = createFinanceService({
    repository: repository as any,
    salesAdapter: { getCollectedSalesIncome: income } as any,
    rentalAdapter: { getCollectedRentalIncome: income } as any,
    now: () => new Date(2026, 11, 3),
  });
  return { service, expenses, allocations, productCount: () => products };
};

const cost = { inventoryItemId: 'p9', internalId: 'CE-9', acquisition_amount: 40000, acquisition_date: '2026-03-10' };

test('compra de contenedor existente: crea compra y flete pagados y se reflejan en mensual y anual', async () => {
  const { service, expenses, allocations, productCount } = buildService();
  await service.registerContainerPurchaseCost({ ...cost, freight_amount: 3000 });
  assert.equal(productCount(), 0);
  assert.deepEqual(expenses.map(e => [e.concept, e.amount, e.status, e.sourceType, e.relatedInventoryItemId]), [
    ['Compra de CE-9', 40000, 'PAID', 'INVENTORY_PURCHASE', 'p9'],
    ['Flete de CE-9', 3000, 'PAID', 'INVENTORY_PURCHASE', 'p9'],
  ]);
  assert.equal(allocations.length, 2);

  expenses.push({ amount: 500, status: 'PAID', sourceType: 'MANUAL', summaryBucketSnapshot: 'OPERATING' });
  expenses.push({ amount: 700, status: 'PENDING', sourceType: 'MANUAL', categoryId: 'INVENTORY_PURCHASE', summaryBucketSnapshot: 'INVENTORY' });
  expenses.push({ amount: 999, status: 'CANCELLED', sourceType: 'INVENTORY_PURCHASE', categoryId: 'CONTAINER_PURCHASE' });
  const monthly = await service.getMonthlyFinancialSummary(2025, 1);
  assert.deepEqual(
    [monthly.containerPurchaseTotal, monthly.inventoryPurchaseTotal, monthly.directFreightTotal, monthly.recordedExpensesTotal, monthly.totalExpenses],
    [40000, 700, 3000, 44200, 44200],
  );
  const annual = await service.getAnnualFinancialSummary(2025);
  assert.deepEqual(
    [annual.containerPurchaseTotal, annual.inventoryPurchaseTotal, annual.directFreightTotal, annual.otherRecordedExpensesTotal, annual.totalExpenses],
    [40000 * 12, 700 * 12, 3000 * 12, 500 * 12, 44200 * 12],
  );
});

test('compra de contenedor: la compra capturada como egreso manual también cuenta como contenedor y no se duplica', async () => {
  const { service, expenses } = buildService();
  expenses.push({ id: 'm', amount: 100, status: 'PENDING', sourceType: 'MANUAL', categoryId: 'CONTAINER_PURCHASE', relatedInventoryItemId: 'p9' });
  assert.equal((await service.getMonthlyFinancialSummary(2026, 3)).containerPurchaseTotal, 100);
  await assert.rejects(service.registerContainerPurchaseCost(cost), /ya tiene una compra/);
  assert.equal(expenses.length, 1);
  expenses[0].status = 'CANCELLED';
  await service.registerContainerPurchaseCost(cost);
  assert.equal(expenses.length, 2);
});

test('compra de contenedor: reconoce compra de inventario y flete ya ligados al activo', async () => {
  const bought = buildService();
  bought.expenses.push({ id: 'i', amount: 100, status: 'PAID', sourceType: 'MANUAL', categoryId: 'INVENTORY_PURCHASE', relatedInventoryItemId: 'p9' });
  await assert.rejects(bought.service.registerContainerPurchaseCost(cost), /ya tiene una compra/);

  const shipped = buildService();
  shipped.expenses.push({ id: 'f', amount: 50, status: 'PAID', sourceType: 'MANUAL', categoryId: 'DIRECT_FREIGHT', relatedInventoryItemId: 'p9' });
  assert.equal((await shipped.service.listContainerPurchaseExpenses('p9')).length, 1);
  await assert.rejects(shipped.service.registerContainerPurchaseCost({ ...cost, freight_amount: 10 }), /ya tiene un flete/);
  await shipped.service.registerContainerPurchaseCost(cost);
  assert.equal(shipped.expenses.length, 2);
});

test('compra de contenedor: datos o categorías inválidas no escriben nada', async () => {
  const missing = buildService({ missingCategory: 'DIRECT_FREIGHT' });
  await assert.rejects(missing.service.registerContainerPurchase({ product_type: '20 DC', condition: 'Usado', ...cost, freight_amount: 10 }), /DIRECT_FREIGHT/);
  await assert.rejects(missing.service.registerContainerPurchaseCost({ ...cost, acquisition_amount: Number.NaN }), /mayor a cero/);
  await assert.rejects(missing.service.registerContainerPurchaseCost({ ...cost, freight_amount: -1 }), /negativo/);
  assert.equal(missing.productCount(), 0);
  assert.equal(missing.expenses.length, 0);
});

test('compra de contenedor: las fallas parciales dicen qué quedó guardado', async () => {
  await assert.rejects(buildService({ failAllocation: true }).service.registerContainerPurchaseCost(cost), /sí quedó registrado/);
  const failed = buildService({ failProductCost: true });
  await assert.rejects(failed.service.registerContainerPurchase({ product_type: '20 DC', condition: 'Usado', ...cost }), /CE-1 ya quedó dado de alta/);
  assert.equal(failed.productCount(), 1);
});

test('captura de compra en Inventario: opcional, validada y convertida a importes', () => {
  const empty = { amount: '', date: '2026-12-03', supplier: ' ', freight: '' };
  assert.equal(hasPurchaseData(empty), false);
  assert.match(validatePurchaseDraft({ ...empty, freight: '100' })!, /costo de compra/);
  assert.match(validatePurchaseDraft({ ...empty, amount: '100', freight: 'abc' })!, /flete/);
  assert.equal(validatePurchaseDraft({ ...empty, amount: '45000' }), null);
  assert.deepEqual(toPurchaseCost({ ...empty, amount: '45000.50' }),
    { acquisition_amount: 45000.5, acquisition_date: '2026-12-03', supplier_name: undefined, freight_amount: undefined });
});
