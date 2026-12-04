import { supabase } from '../../lib/supabase';
import { businessMidnightUtc, businessRangeUtc } from '../../lib/businessTime';
import { fetchAll } from '../../lib/fetchAll';
import { FinanceCollectedIncomeItem, FinanceCollectedIncomeResult } from '../types';
import { LEAD_PAYMENT_COLUMNS, leadCashDate, leadLabel, loadConfirmedLeads, realAdvance } from './confirmedLeadPayments';

const PAYMENT_COLUMNS = 'id, rental_id, payment_period, payment_due_date, expected_amount, status, confirmed_at, ' +
  'paid_at, paid_amount, subtotal_amount, tax_amount, tax_basis, settlement_adjustment_reason';
const RENTAL_COLUMNS = 'id, lead_id, customer_name, project_name, start_date, status';

const select = async (query: PromiseLike<{ data: any; error: any }>): Promise<any[]> => {
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
};

const selectIn = (table: string, columns: string, column: string, values: unknown[]) =>
  values.length === 0 ? Promise.resolve([]) : select(supabase.from(table).select(columns).in(column, values as string[]));

const rentalLabel = (rental: any, rentalId: string) => {
  const name = rental?.customer_name ? String(rental.customer_name) : `Renta ${rentalId}`;
  return rental?.project_name ? `${name} · ${String(rental.project_name)}` : name;
};

const isFirstPeriod = (payment: any, rental: any) =>
  !!rental?.start_date && String(payment.payment_period).slice(0, 7) === String(rental.start_date).slice(0, 7);

const sum = (amounts: number[]) => amounts.reduce((total, amount) => total + Math.round(amount * 100), 0) / 100;

/** Efectivo de una mensualidad. Sin monto guardado, el esperado es solo un proxy histórico. */
const received = (payment: any): number => Number(payment.paid_amount ?? payment.expected_amount ?? 0);

const cashInstant = (item: FinanceCollectedIncomeItem) =>
  new Date(item.paid_at ? businessMidnightUtc(item.paid_at) : item.collected_at).toISOString();

const optionalNumber = (value: unknown) => (value == null ? null : Number(value));

const money = (amount: number) => `$${amount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}`;

/**
 * Única autoridad del ingreso cobrado por renta: mensualidades 'confirmed' y anticipos reales ligados al lead,
 * fechados por paid_at y, en registros heredados, por la confirmación. El importe es el monto recibido congelado.
 * Los pendientes viven en Seguimiento; el valor del contrato nunca se cuenta como cobro.
 */
export const rentalIncomeAdapter = {
  async getCollectedRentalIncome(startDate: string, endDate: string): Promise<FinanceCollectedIncomeResult> {
    const range = businessRangeUtc(startDate, endDate);
    const confirmedPayments = () => supabase.from('rental_payments').select(PAYMENT_COLUMNS).eq('status', 'confirmed');
    // Dos ramas indexables que equivalen a filtrar por COALESCE(paid_at, confirmed_at) en el calendario local.
    const [byPaidDate, byConfirmation, undated, startingRentals, confirmedLeads] = await Promise.all([
      fetchAll(() => confirmedPayments().gte('paid_at', startDate).lte('paid_at', endDate).order('id')),
      fetchAll(() => confirmedPayments().is('paid_at', null)
        .gte('confirmed_at', range.from).lt('confirmed_at', range.before).order('id')),
      fetchAll(() => confirmedPayments().is('paid_at', null).is('confirmed_at', null).order('id')),
      select(supabase.from('rentals').select(RENTAL_COLUMNS).gte('start_date', startDate).lte('start_date', endDate)),
      loadConfirmedLeads(startDate, endDate),
    ]);
    const confirmed: any[] = [...byPaidDate, ...byConfirmation];

    // Contexto sin filtrar por estado: finalizar una renta no borra lo que ya se cobró.
    const paidRentals = await selectIn('rentals', RENTAL_COLUMNS, 'id', [...new Set(confirmed.map(p => p.rental_id))]);
    const rentalsById = new Map<string, any>(paidRentals.map(r => [String(r.id), r]));

    // Deduplicación: el anticipo del lead y el primer periodo en el ledger son el mismo pago.
    const involved = [...paidRentals, ...startingRentals];
    const leadIds = [...new Set(involved.map(r => r.lead_id).filter(Boolean))];
    const [leads, siblings] = await Promise.all([
      selectIn('leads', LEAD_PAYMENT_COLUMNS, 'id', leadIds),
      selectIn('rentals', RENTAL_COLUMNS, 'lead_id', leadIds),
    ]);
    const advanceByLead = new Map<string, number>(leads.map(l => [String(l.id), realAdvance(l)]));
    // Un anticipo cubre una sola renta del lead: la primera por fecha de inicio.
    const coveredRentals = new Set<string>();
    leadIds.forEach(leadId => {
      if (!advanceByLead.get(String(leadId))) return;
      const [first] = siblings.filter(r => r.lead_id === leadId && r.status !== 'cancelled')
        .concat(siblings.filter(r => r.lead_id === leadId && r.status === 'cancelled'))
        .sort((a, b) => Number(a.status === 'cancelled') - Number(b.status === 'cancelled') ||
          String(a.start_date).localeCompare(String(b.start_date)) || String(a.id).localeCompare(String(b.id)));
      if (first) coveredRentals.add(String(first.id));
    });

    const duplicated = confirmed.filter(p => {
      const rental = rentalsById.get(String(p.rental_id));
      return coveredRentals.has(String(p.rental_id)) && isFirstPeriod(p, rental);
    });
    const duplicatedIds = new Set(duplicated.map(p => p.id));

    const monthly: FinanceCollectedIncomeItem[] = confirmed
      .filter(p => !duplicatedIds.has(p.id))
      .map((p): FinanceCollectedIncomeItem => {
        const legacy = p.paid_amount == null;
        const adjustment = legacy ? 0 : (Math.round(Number(p.expected_amount) * 100) - Math.round(Number(p.paid_amount) * 100)) / 100;
        return {
          source_id: String(p.id),
          source_type: 'RENTAL',
          label: rentalLabel(rentalsById.get(String(p.rental_id)), String(p.rental_id)),
          amount: received(p),
          collected_at: String(p.paid_at || p.confirmed_at),
          paid_at: p.paid_at || null,
          confirmed_at: p.confirmed_at || null,
          payment_period: String(p.payment_period),
          payment_status: 'confirmed',
          rental_id: String(p.rental_id),
          expected_amount: Number(p.expected_amount),
          subtotal_amount: optionalNumber(p.subtotal_amount),
          tax_amount: optionalNumber(p.tax_amount),
          tax_basis: p.tax_basis || null,
          adjustment_amount: adjustment,
          adjustment_reason: p.settlement_adjustment_reason || null,
          legacy_amount: legacy,
          date_fallback: !p.paid_at,
          notes: 'Mensualidad confirmada',
        };
      });

    const initial: FinanceCollectedIncomeItem[] = confirmedLeads.rentals.map((lead: any): FinanceCollectedIncomeItem => ({
      source_id: `initial:${lead.id}`,
      source_type: 'RENTAL',
      concept: 'INITIAL_PAYMENT',
      label: `${leadLabel(lead)} · Anticipo/pago inicial de renta`,
      amount: realAdvance(lead),
      collected_at: leadCashDate(lead),
      paid_at: lead.paid_at || null,
      confirmed_at: lead.contract_signed_at || null,
      date_fallback: !lead.paid_at,
      payment_status: 'confirmed',
      notes: 'Anticipo/pago inicial de renta',
    }));

    const items = [...initial, ...monthly]
      .filter(item => Number.isFinite(item.amount) && item.amount > 0)
      .sort((a, b) => cashInstant(a).localeCompare(cashInstant(b)) || a.source_id.localeCompare(b.source_id));

    /* Brechas: se informan con conteo e importe, nunca se rellenan. */
    const month = startDate.slice(0, 7);
    const initialItems = items.filter(item => item.concept === 'INITIAL_PAYMENT');
    const undatedAdvances = initialItems.filter(item => item.date_fallback);
    const legacyItems = items.filter(item => item.legacy_amount);
    const adjusted = items.filter(item => (item.adjustment_amount || 0) > 0);
    const withoutAdvance = confirmedLeads.rentals.filter((lead: any) => !realAdvance(lead));
    const withoutRental = confirmedLeads.rentals.filter((lead: any) => realAdvance(lead) && !confirmedLeads.hasRental(lead));

    const starting = startingRentals.filter(r => r.status !== 'cancelled');
    const firstPeriodPayments = (await selectIn('rental_payments', PAYMENT_COLUMNS, 'rental_id', starting.map(r => r.id)))
      .filter(p => p.status === 'confirmed');
    const unproven = starting.filter(r => !coveredRentals.has(String(r.id)) &&
      !firstPeriodPayments.some(p => p.rental_id === r.id && isFirstPeriod(p, r)));

    return {
      items,
      total: sum(items.map(item => item.amount)),
      dataGapNotes: [
        'Rentas: solo se suma efectivo confirmado, en el mes de la fecha real de pago; sin ella, en el mes local de confirmación en el CRM. Los pagos pendientes están en Seguimiento.',
        ...(legacyItems.length > 0
          ? [`Rentas ${month}: ${legacyItems.length} pago(s) heredado(s) por ${money(sum(legacyItems.map(i => i.amount)))} sin monto recibido guardado; se usa el esperado como proxy histórico de pago completo, no verificado contra el banco.`]
          : []),
        ...(undatedAdvances.length > 0
          ? [`Rentas ${month}: ${undatedAdvances.length} anticipo(s) por ${money(sum(undatedAdvances.map(i => i.amount)))} sin fecha real; fechados por la confirmación del cierre (compatibilidad).`]
          : []),
        ...(adjusted.length > 0
          ? [`Rentas ${month}: ${adjusted.length} liquidación(es) final(es) con ajuste/condonación por ${money(sum(adjusted.map(i => i.adjustment_amount!)))}; no es dinero cobrado.`]
          : []),
        ...(initialItems.length > 0
          ? [`Rentas ${month}: incluye ${initialItems.length} anticipo(s)/pago(s) inicial(es) por ${money(sum(initialItems.map(i => i.amount)))}; pueden incluir depósito en garantía, que no se distingue en la base.`]
          : []),
        ...(unproven.length > 0
          ? [`Rentas ${month}: ${unproven.length} renta(s) iniciada(s) sin pago inicial comprobado; no se suma ningún importe por ellas.`]
          : []),
        ...(withoutAdvance.length > 0
          ? [`Rentas ${month}: ${withoutAdvance.length} oportunidad(es) de renta con pago confirmado sin anticipo real; no se suman.`]
          : []),
        ...(withoutRental.length > 0
          ? [`Rentas ${month}: ${withoutRental.length} anticipo(s) de renta todavía sin renta ligada.`]
          : []),
        ...(duplicated.length > 0
          ? [`Rentas ${month}: ${duplicated.length} pago(s) del primer periodo por ${money(sum(duplicated.map(received)))} no se suman porque el anticipo del lead representa el mismo pago.`]
          : []),
        ...(undated.length > 0
          ? [`Rentas: ${undated.length} pago(s) confirmado(s) sin fecha de pago ni de confirmación por ${money(sum(undated.map(received)))}; excluidos hasta conciliarlos.`]
          : []),
      ],
    };
  },
};

export type RentalIncomeAdapter = typeof rentalIncomeAdapter;
