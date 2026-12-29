import type { Lead } from '../types';
import { fetchAll } from './fetchAll';
import { getPMOStage } from './pmoPipeline';
import { supabase } from './supabase';

/**
 * Cobros de un proyecto de PMO. Las reglas de aquí son de presentación: register_project_payment las vuelve a validar.
 * Solo estos montos cuentan como ingreso. El precio final (leads.budget) sirve para calcular lo que falta.
 */
export type Installment = 1 | 2 | 3;

export interface ProjectPayment {
  id: string;
  lead_id: string;
  installment: Installment;
  amount: number;
  paid_at: string;
  voided_at: string | null;
  void_reason: string | null;
}

export const INSTALLMENTS: readonly { id: Installment; label: string; hint: string }[] = [
  { id: 1, label: 'Adelanto', hint: 'Se confirma en Propuesta.' },
  { id: 2, label: 'Avance de manufactura', hint: 'Al 60 % de avance, según el reporte de avance.' },
  { id: 3, label: 'Entrega', hint: 'Al finalizar, el restante.' },
];

/** Motivo por el que el cobro aún no se puede registrar, o null si se puede. */
export const paymentBlocker = (
  lead: Pick<Lead, 'stage' | 'pmo_stage' | 'is_archived' | 'payment_confirmed'>, installment: Installment,
): string | null => {
  const stage = getPMOStage(lead.pmo_stage);
  if (lead.is_archived) return 'El proyecto está archivado.';
  if (installment === 1) {
    return lead.payment_confirmed || lead.stage === 'Propuesta' || stage === 'Propuesta' || stage === 'Manufactura' || stage === 'Entrega'
      ? null : 'Disponible desde la etapa Propuesta.';
  }
  if (!lead.payment_confirmed) return 'Primero confirma el adelanto.';
  if (installment === 2) return stage === 'Manufactura' || stage === 'Entrega' ? null : 'Disponible desde Manufactura.';
  return stage === 'Entrega' ? null : 'Disponible en Entrega.';
};

const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);

/** Adelanto con monto guardado antes de existir los tres cobros. */
export const legacyAdvance = (lead: Pick<Lead, 'payment_confirmed' | 'monto_anticipo_real'>): number =>
  lead.payment_confirmed && cents(lead.monto_anticipo_real) > 0 ? cents(lead.monto_anticipo_real) / 100 : 0;

/** remaining es null cuando el proyecto no tiene precio final. Negativo: se cobró de más. */
export const paymentSummary = (
  lead: Pick<Lead, 'budget' | 'payment_confirmed' | 'monto_anticipo_real'>, payments: readonly ProjectPayment[],
) => {
  const collected = payments.filter(p => !p.voided_at).reduce((sum, p) => sum + cents(p.amount), cents(legacyAdvance(lead)));
  const price = Math.max(0, cents(lead.budget));
  return {
    collected: collected / 100,
    price: price / 100,
    remaining: price > 0 ? (price - collected) / 100 : null,
    percentOf: (amount: number): number | null => (price > 0 ? Math.round((cents(amount) / price) * 100) : null),
  };
};

/** Con centavos: los cobros se muestran completos, sin redondear. */
export const money = (value: number) => value.toLocaleString('es-MX', { style: 'currency', currency: 'MXN' });

/** Diferencia con el precio final que conviene revisar antes de guardar. Avisa, no bloquea. */
export const differenceWarning = (
  summary: { price: number; remaining: number | null }, installment: Installment, amount: number,
): string | null => {
  if (summary.remaining === null) return null;
  const after = (cents(summary.remaining) - cents(amount)) / 100;
  if (after < 0) return `Con este cobro se superan por ${money(-after)} los ${money(summary.price)} del precio final.`;
  if (installment === 3 && after > 0) return `Con el pago de entrega todavía faltan ${money(after)} para liquidar el precio final.`;
  return null;
};

const COLUMNS = 'id, lead_id, installment, amount, paid_at, voided_at, void_reason';

export async function fetchProjectPayments(leadId: string): Promise<ProjectPayment[]> {
  const { data, error } = await supabase.from('project_payments').select(COLUMNS).eq('lead_id', leadId).order('created_at');
  if (error) throw error;
  return (data ?? []) as ProjectPayment[];
}

/** Sin la migración no existe la tabla ni, por tanto, ningún cobro: Finanzas y Dashboard siguen funcionando. */
const isMissingTable = (error: any) => error?.code === '42P01' || error?.code === 'PGRST205';

/** Cobros vigentes de todos los proyectos o, con rango, los recibidos en esas fechas (inclusive). */
export async function fetchActivePayments(range?: { from: string; to: string }): Promise<ProjectPayment[]> {
  try {
    return await fetchAll<ProjectPayment>(() => {
      const query = supabase.from('project_payments').select(COLUMNS).is('voided_at', null);
      return (range ? query.gte('paid_at', range.from).lte('paid_at', range.to) : query).order('id');
    });
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

export async function registerProjectPayment(leadId: string, installment: Installment, amount: number, paidAt: string): Promise<void> {
  const { error } = await supabase.rpc('register_project_payment', {
    p_lead_id: leadId, p_installment: installment, p_amount: amount, p_paid_at: paidAt,
  });
  if (error) throw error;
}

export async function voidProjectPayment(paymentId: string, reason: string): Promise<void> {
  const { error } = await supabase.rpc('void_project_payment', { p_payment_id: paymentId, p_reason: reason });
  if (error) throw error;
}

/* ───────── «Venta cerrada» del Dashboard ───────── */

export interface ClosedLeadRow {
  id: string;
  category: Lead['category'];
  pmo_stage: Lead['pmo_stage'];
  budget: number | null;
  monto_anticipo_real: number | null;
  created_at: string | null;
  signed_at: string;
}

export interface ClosedSale {
  id: string;
  lead_id: string;
  amount: number;
  signed_at: string;
  created_at: string | null;
  /** El primer cobro o el cierre: define el ciclo de venta. Los cobros siguientes no son otra venta. */
  is_closing: boolean;
}

/**
 * PMO: solo lo cobrado, en la fecha de cada cobro; el presupuesto nunca lo sustituye.
 * Pipeline comercial: conserva su regla (monto real y, si falta, presupuesto).
 */
export const closedSaleEntries = (leads: readonly ClosedLeadRow[], payments: readonly ProjectPayment[]): ClosedSale[] => {
  const createdAt = new Map(leads.map(lead => [lead.id, lead.created_at]));
  const fromLeads = leads.map((lead): ClosedSale => {
    const real = Number(lead.monto_anticipo_real ?? 0);
    const budget = lead.pmo_stage ? 0 : Number(lead.budget ?? 0);
    return {
      id: lead.id, lead_id: lead.id, signed_at: lead.signed_at, created_at: lead.created_at, is_closing: true,
      amount: real > 0 ? real : budget > 0 ? budget : 0,
    };
  }).filter((sale, i) => sale.amount > 0 || !leads[i].pmo_stage);
  const fromPayments = payments.map((payment): ClosedSale => ({
    id: payment.id, lead_id: payment.lead_id, amount: Number(payment.amount), created_at: createdAt.get(payment.lead_id) ?? null,
    signed_at: `${payment.paid_at}T12:00:00`, // Mediodía local: una fecha sola se leería en UTC y caería en el día anterior.
    is_closing: payment.installment === 1,
  }));
  return [...fromLeads, ...fromPayments];
};

