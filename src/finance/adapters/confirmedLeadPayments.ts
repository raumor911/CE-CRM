import { supabase } from '../../lib/supabase';
import { businessRangeUtc } from '../../lib/businessTime';

const RENTAL_CATEGORIES = ['Renta Contenedor', 'Renta Oficina 20 ft'];
export const LEAD_PAYMENT_COLUMNS = 'id, lead_name, project_name, category, monto_anticipo_real, payment_confirmed, contract_signed_at';

/** Solo un anticipo real y positivo es efectivo. El presupuesto y el valor del contrato nunca lo sustituyen. */
export const realAdvance = (lead: any): number => {
  const amount = Number(lead?.monto_anticipo_real ?? 0);
  return lead?.payment_confirmed === true && lead.contract_signed_at && Number.isFinite(amount) && amount > 0 ? amount : 0;
};

export const leadLabel = (lead: any): string =>
  lead.project_name ? `${lead.lead_name} · ${lead.project_name}` : String(lead.lead_name);

/**
 * Leads con pago confirmado cuya fecha de confirmación cae en el periodo local, separados en venta o renta.
 * Es renta por categoría o por tener una renta ligada; así un mismo anticipo no cuenta en los dos lados.
 */
export const loadConfirmedLeads = async (startDate: string, endDate: string) => {
  const range = businessRangeUtc(startDate, endDate);
  const { data, error } = await supabase
    .from('leads')
    .select(LEAD_PAYMENT_COLUMNS)
    .eq('payment_confirmed', true)
    .gte('contract_signed_at', range.from)
    .lt('contract_signed_at', range.before)
    .order('contract_signed_at', { ascending: false });
  if (error) throw error;
  const leads: any[] = data || [];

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
  return {
    sales: leads.filter(lead => !isRental(lead)),
    rentals: leads.filter(isRental),
    hasRental: (lead: any) => linked.has(String(lead.id)),
  };
};
