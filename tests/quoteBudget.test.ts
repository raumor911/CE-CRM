import assert from 'node:assert/strict';
import test from 'node:test';
import { budgetActivityText, budgetNotice } from '../src/lib/quoteBudget';
import { supabaseQuotesRepo } from '../src/lib/quotesRepo';
import { createMemoryQuotesRepo } from '../src/lib/quotesRepoMemory';
import { supabase } from '../src/lib/supabase';
import type { CreateQuoteInput, QuoteBudgetCapture, QuoteType } from '../src/types';

const capture = (updates: Partial<QuoteBudgetCapture>): QuoteBudgetCapture =>
  ({ state: 'captured', amount: 21784, budget: 21784, currency: 'MXN', source: 'total_with_deposit', ...updates });

const input = (lead_id: string, quote_type: QuoteType, price: number, deposit = 0): CreateQuoteInput => ({
  lead_id, quote_type, customer_name: 'Cliente Sintético', issued_on: '2026-12-02', validity_days: 3, tax_rate: 0.16, terms: [],
  seller_name: 'Vendedor Demo', security_deposit: quote_type === 'rental' ? deposit : null,
  items: [{ kind: 'container', description: '20 DC usado', detail: null, quantity: 1, unit_price: price, unit_price_usd: null, specs: null, photo_url: null }],
});

test('presupuesto: un mensaje por cada resultado del servidor', () => {
  assert.deepEqual(budgetNotice(capture({})), { tone: 'success', text: 'Cotización marcada enviada. Presupuesto del lead actualizado a $21,784.00 MXN.' });
  const kept = budgetNotice(capture({ state: 'preserved_existing', amount: null, budget: 5000 }))!;
  assert.equal(kept.tone, 'info');
  assert.match(kept.text, /Se conservó el presupuesto vigente del lead \(\$5,000\.00 MXN\)/);
  assert.equal(budgetNotice(capture({ state: 'zero_quote_total', amount: null, budget: 0 }))!.tone, 'warning');
  assert.equal(budgetNotice(capture({ state: 'not_applicable', amount: null })), null);
  assert.equal(budgetActivityText('ED0080', 21784), 'Cotización ED0080 enviada; presupuesto actualizado automáticamente a $21,784.00 MXN.');
});

test('presupuesto en vista previa: renta con depósito, venta, presupuesto existente, cero y transiciones posteriores', async () => {
  const originalRpc = supabase.rpc;
  const originalFrom = supabase.from;
  const forbidden = () => { throw new Error('La vista previa no debe llamar a Supabase.'); };
  supabase.rpc = forbidden as never;
  supabase.from = forbidden as never;
  try {
    const repo = createMemoryQuotesRepo({ conPresupuesto: 999, negativo: -5 });
    const send = async (lead: string, type: QuoteType, price: number, deposit = 0) => {
      const q = await repo.createQuote(input(lead, type, price, deposit));
      return repo.transitionQuote(q.id, q.updated_at, 'sent');
    };
    const rental = await send('renta', 'rental', 14900, 4500);
    assert.deepEqual(rental.budget_capture, capture({}));
    assert.equal(repo.getLeadBudget('renta'), 21784);
    assert.equal((await send('renta', 'sale', 100)).budget_capture.state, 'preserved_existing');
    assert.equal(repo.getLeadBudget('renta'), 21784);

    const sale = await send('venta', 'sale', 1000);
    assert.deepEqual([sale.budget_capture.state, sale.budget_capture.amount, sale.budget_capture.source], ['captured', 1160, 'total']);
    assert.equal((await send('negativo', 'sale', 100)).budget_capture.state, 'captured');
    assert.equal((await send('conPresupuesto', 'sale', 100)).budget_capture.budget, 999);
    assert.equal((await send('cero', 'sale', 0)).budget_capture.state, 'zero_quote_total');
    assert.equal(repo.getLeadBudget('cero'), 0);

    const [zero] = await repo.listQuotesByLead('cero');
    assert.equal((await repo.transitionQuote(zero.id, zero.updated_at, 'accepted')).budget_capture.state, 'not_applicable');
    const draft = await repo.createQuote(input('otro', 'sale', 100));
    assert.equal((await repo.transitionQuote(draft.id, draft.updated_at, 'cancelled')).budget_capture.state, 'not_applicable');
    assert.equal(repo.getLeadBudget('otro'), 0);
  } finally {
    supabase.rpc = originalRpc;
    supabase.from = originalFrom;
  }
});

interface Stub { rpcError?: object; state?: QuoteBudgetCapture['state']; activityFails?: boolean; fetchFails?: boolean }

/** Sustituye el cliente de Supabase para observar qué pide el repositorio, sin red. */
const withSupabase = async (stub: Stub, run: (calls: { rpc: unknown[][]; activities: string[] }) => Promise<void>) => {
  const original = { rpc: supabase.rpc, from: supabase.from, getUser: supabase.auth.getUser };
  const calls = { rpc: [] as unknown[][], activities: [] as string[] };
  supabase.rpc = (async (...args: unknown[]) => {
    calls.rpc.push(args);
    if (stub.rpcError) return { data: null, error: stub.rpcError };
    return { data: { quote_id: 'q1', from_status: 'draft', to_status: 'sent', budget_capture: capture({ state: stub.state ?? 'captured' }) }, error: null };
  }) as never;
  supabase.from = ((table: string) => table === 'quotes'
    ? { select: () => ({ eq: () => ({ single: async () => stub.fetchFails
        ? { data: null, error: new Error('sin red') }
        : { data: { id: 'q1', lead_id: 'l1', folio: 'ED0080', items: [] }, error: null } }) }) }
    : { insert: async (row: { description: string }) => {
        if (stub.activityFails) throw new Error('bitácora caída');
        calls.activities.push(row.description);
        return { error: null };
      } }) as never;
  supabase.auth.getUser = (async () => ({ data: { user: { id: 'u1' } }, error: null })) as never;
  try {
    await run(calls);
  } finally {
    supabase.rpc = original.rpc;
    supabase.from = original.from;
    supabase.auth.getUser = original.getUser;
  }
};

test('repositorio: usa la función nueva, no manda importes y registra la captura', () => withSupabase({}, async calls => {
  const result = await supabaseQuotesRepo.transitionQuote('q1', 't0', 'sent');
  assert.equal(result.budget_capture.state, 'captured');
  assert.deepEqual(calls.rpc, [['transition_quote_with_budget', { p_id: 'q1', p_expected_updated_at: 't0', p_to_status: 'sent' }]]);
  assert.deepEqual(calls.activities, [
    'Cotización ED0080 enviada al cliente.',
    'Cotización ED0080 enviada; presupuesto actualizado automáticamente a $21,784.00 MXN.',
  ]);
}));

test('repositorio: sin captura no se escribe la actividad de presupuesto', async () => {
  for (const state of ['preserved_existing', 'zero_quote_total'] as const) {
    await withSupabase({ state }, async calls => {
      await supabaseQuotesRepo.transitionQuote('q1', 't0', 'sent');
      assert.deepEqual(calls.activities, ['Cotización ED0080 enviada al cliente.']);
    });
  }
});

test('repositorio: un fallo de bitácora o de relectura no deshace ni reintenta el cambio', async () => {
  for (const stub of [{ activityFails: true }, { fetchFails: true }]) {
    await withSupabase(stub, async calls => {
      assert.equal((await supabaseQuotesRepo.transitionQuote('q1', 't0', 'sent')).budget_capture.state, 'captured');
      assert.equal(calls.rpc.length, 1);
    });
  }
});

test('repositorio: si la función falla no hay actividad ni éxito', async () => {
  await withSupabase({ rpcError: new Error('La cotización cambió') }, async calls => {
    await assert.rejects(supabaseQuotesRepo.transitionQuote('q1', 't0', 'sent'), /cambió/);
    assert.deepEqual(calls.activities, []);
  });
  await withSupabase({ rpcError: { code: 'PGRST202' } }, async () => {
    await assert.rejects(supabaseQuotesRepo.transitionQuote('q1', 't0', 'sent'), /Falta aplicar la migración/);
  });
});
