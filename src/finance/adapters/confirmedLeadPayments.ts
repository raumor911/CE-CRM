import { supabase } from '../../lib/supabase';
import { businessRangeUtc } from '../../lib/businessTime';
import { fetchAll } from '../../lib/fetchAll';

const RENTAL_CATEGORIES = ['Renta Contenedor', 'Renta Oficina 20 ft'];
export const LEAD_PAYMENT_COLUMNS = 'id, lead_name, project_name, category, monto_anticipo_real, payment_confirmed, contract_signed_at, paid_at';

/** Solo un anticipo real y positivo es efectivo. El presupuesto y el valor del contrato nunca lo sustituyen. */
export const realAdvance = (lead: any): number => {
  const amount = Number(lead?.monto_anticipo_real ?? 0);
  return lead?.payment_confirmed === true && lead.contract_signed_at && Number.isFinite(amount) && amount > 0 ? amount : 0;
};

export const leadLabel = (lead: any): string =>
  lead.project_name ? `${lead.lead_name} · ${lead.project_name}` : String(lead.lead_name);

/** Fecha de efectivo de un anticipo de renta: la real si se capturó; en registros heredados, la de confirmación. */
export const leadCashDate = (lead: any): string => String(lead.paid_at || lead.contract_signed_at);

/**
 * Leads con pago confirmado del periodo local, separados en venta o renta.
 * Es renta por categoría o por tener una renta ligada; así un mismo anticipo no cuenta en los dos lados.
 * Las rentas se fechan por paid_at (o contract_signed_at si falta); las ventas siguen por contract_signed_at.
 */
export const loadConfirmedLeads = async (startDate: string, endDate: string) => {
  const range = businessRangeUtc(startDate, endDate);
  const confirmed = () => supabase.from('leads').select(LEAD_PAYMENT_COLUMNS).eq('payment_confirmed', true);
  const [bySigned, byPaid] = await Promise.all([
    fetchAll(() => confirmed().gte('contract_signed_at', range.from).lt('contract_signed_at', range.before)
      .order('contract_signed_at', { ascending: false }).order('id')),
    fetchAll(() => confirmed().gte('paid_at', startDate).lte('paid_at', endDate).order('paid_at').order('id')),
  ]);
  const leads: any[] = [...new Map<string, any>([...bySigned, ...byPaid].map(lead => [String(lead.id), lead])).values()];

  const linked = new Set<string>();
  if (leads.length > 0) {
    const { data: rentals, error: rentalsError } = await supabase
      .from('rentals')
      .select('id, lead_id')
      .in('lead_id', leads.map(lead => lead.id));
    if (rentalsError) throw rentalsError;
    (rentals || []).forEach((rental: any) => linked.add(String(rental.lead_id)));
  }

  const isRental = (lead: any) => RENTAL_CATEGORIES.includes(lead.category) || linked.has(String(lead.id));
  const signedInRange = new Set(bySigned.map((lead: any) => String(lead.id)));
  const paidInRange = (lead: any) => lead.paid_at
    ? lead.paid_at >= startDate && lead.paid_at <= endDate
    : signedInRange.has(String(lead.id));
  return {
    sales: leads.filter(lead => !isRental(lead) && signedInRange.has(String(lead.id))),
    rentals: leads.filter(lead => isRental(lead) && paidInRange(lead)),
    hasRental: (lead: any) => linked.has(String(lead.id)),
  };
};
