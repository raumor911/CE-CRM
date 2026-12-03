import { supabase } from '../../lib/supabase';
import { businessRangeUtc } from '../../lib/businessTime';
import { FinanceCollectedIncomeItem, FinanceCollectedIncomeResult } from '../types';
import { LEAD_PAYMENT_COLUMNS, leadLabel, loadConfirmedLeads, realAdvance } from './confirmedLeadPayments';

const PAYMENT_COLUMNS = 'id, rental_id, payment_period, payment_due_date, expected_amount, status, confirmed_at';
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

const money = (amount: number) => `$${amount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}`;

/**
 * Ingreso de rentas = efectivo confirmado: mensualidades 'confirmed' por confirmed_at y anticipos reales
 * ligados al lead. Los pendientes viven en Seguimiento; el valor del contrato nunca se cuenta como cobro.
 */
export const rentalIncomeAdapter = {
  async getCollectedRentalIncome(startDate: string, endDate: string): Promise<FinanceCollectedIncomeResult> {
    const range = businessRangeUtc(startDate, endDate);
    const [confirmed, undated, startingRentals, confirmedLeads] = await Promise.all([
      select(supabase.from('rental_payments').select(PAYMENT_COLUMNS)
        .eq('status', 'confirmed').gte('confirmed_at', range.from).lt('confirmed_at', range.before)),
      select(supabase.from('rental_payments').select(PAYMENT_COLUMNS).eq('status', 'confirmed').is('confirmed_at', null)),
      select(supabase.from('rentals').select(RENTAL_COLUMNS).gte('start_date', startDate).lte('start_date', endDate)),
      loadConfirmedLeads(startDate, endDate),
    ]);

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
      .map((p): FinanceCollectedIncomeItem => ({
        source_id: String(p.id),
        source_type: 'RENTAL',
        label: rentalLabel(rentalsById.get(String(p.rental_id)), String(p.rental_id)),
        amount: Number(p.expected_amount ?? 0),
        collected_at: String(p.confirmed_at),
        payment_period: String(p.payment_period),
        payment_status: 'confirmed',
        rental_id: String(p.rental_id),
        notes: 'Mensualidad confirmada',
      }));

    const initial: FinanceCollectedIncomeItem[] = confirmedLeads.rentals.map((lead: any): FinanceCollectedIncomeItem => ({
      source_id: `initial:${lead.id}`,
      source_type: 'RENTAL',
      concept: 'INITIAL_PAYMENT',
      label: `${leadLabel(lead)} · Anticipo/pago inicial de renta`,
      amount: realAdvance(lead),
      collected_at: String(lead.contract_signed_at),
      payment_status: 'confirmed',
      notes: 'Anticipo/pago inicial de renta',
    }));

    const items = [...initial, ...monthly]
      .filter(item => Number.isFinite(item.amount) && item.amount > 0)
      .sort((a, b) => a.collected_at.localeCompare(b.collected_at) || a.source_id.localeCompare(b.source_id));

    /* Brechas: se informan con conteo e importe, nunca se rellenan. */
    const month = startDate.slice(0, 7);
    const initialItems = items.filter(item => item.concept === 'INITIAL_PAYMENT');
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
        'Rentas: solo se suma efectivo confirmado, en el mes local de confirmación en el CRM. Los pagos pendientes están en Seguimiento.',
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
          ? [`Rentas ${month}: ${duplicated.length} pago(s) del primer periodo por ${money(sum(duplicated.map(p => Number(p.expected_amount))))} no se suman porque el anticipo del lead representa el mismo pago.`]
          : []),
        ...(undated.length > 0
          ? [`Rentas: ${undated.length} pago(s) confirmado(s) sin fecha de confirmación por ${money(sum(undated.map(p => Number(p.expected_amount))))}; excluidos hasta conciliarlos.`]
          : []),
      ],
    };
  },
};

export type RentalIncomeAdapter = typeof rentalIncomeAdapter;
