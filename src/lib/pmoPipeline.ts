import { Lead, PMOStage, PMO_STAGES } from '../types';
import { getClosureOperation } from './closeOpportunity';

export function getCommercialLeads(leads: Lead[]): Lead[] {
  return leads.filter(lead => !lead.is_archived && !lead.pmo_stage);
}

// The same UUID remains the identity for the card, documents and activities.
export async function transferLeadToPMO(
  lead: Lead,
  updateLead: (id: string, updates: Partial<Lead>) => Promise<Lead | null> | void,
): Promise<Lead> {
  if (lead.is_archived) throw new Error('El proyecto está archivado.');
  if (lead.pmo_stage) return lead; // Never reset a project already in PMO.
  const updated = await updateLead(lead.id, { pmo_stage: 'Necesidad' });
  if (!updated || updated.id !== lead.id || updated.pmo_stage !== 'Necesidad') {
    throw new Error('No se confirmó el traslado a PMO.');
  }
  return updated;
}

// Corrige un traslado por error: solo mientras el proyecto sigue en Necesidad (la primera columna) y sin cierre comercial.
// Conserva el UUID, la etapa comercial, los documentos y las actividades; la línea de tiempo registra PMO → Comercial.
export function canReturnToCommercial(lead: Lead): boolean {
  return !lead.is_archived && getPMOStage(lead.pmo_stage) === 'Necesidad' && lead.stage !== 'Cierre'
    && !isPMOAdvanceConfirmed(lead);
}

export async function returnLeadToCommercial(
  lead: Lead,
  updateLead: (id: string, updates: Partial<Lead>) => Promise<Lead | null | undefined> | void,
): Promise<Lead> {
  if (!canReturnToCommercial(lead)) throw new Error('Solo se regresa un proyecto que sigue en Necesidad y sin cierre.');
  const updated = await updateLead(lead.id, { pmo_stage: null });
  if (!updated || updated.id !== lead.id || updated.pmo_stage) throw new Error('No se confirmó el regreso al pipeline comercial.');
  return updated;
}

// Keep pre-migration Brief cards visible in the first PMO column.
export function getPMOStage(stage: string | null | undefined): PMOStage | null {
  if (stage === 'Brief') return 'Necesidad';
  return PMO_STAGES.includes(stage as PMOStage) ? stage as PMOStage : null;
}

// El pago se confirma desde Propuesta. En PMO manda la etapa PMO, porque mover la tarjeta no cambia la etapa comercial.
// La base repite esta regla en close_lead_with_inventory (ventas y rentas con inventario).
const PMO_PAYMENT_STAGES: readonly PMOStage[] = ['Propuesta', 'Manufactura', 'Entrega'];

// Los proyectos de PMO se cobran en tres momentos (ver projectPayments.ts), sin cerrar la venta ni mover etapas.
// Las rentas conservan su cierre, donde se captura el contrato.
export function usesProjectPayments(lead: Pick<Lead, 'pmo_stage' | 'category'>): boolean {
  return Boolean(lead.pmo_stage) && getClosureOperation(lead.category) !== 'rental';
}

/** Proyecto de PMO con el adelanto recibido: ya no es una oportunidad abierta, aunque su etapa comercial no haya cambiado. */
export function isPMOAdvanceConfirmed(lead: Pick<Lead, 'pmo_stage' | 'category' | 'payment_confirmed'>): boolean {
  return usesProjectPayments(lead) && lead.payment_confirmed === true;
}

/** Sin adelanto confirmado no se entra a Manufactura ni a Entrega. La base repite la regla. */
export function needsAdvanceToEnter(lead: Pick<Lead, 'pmo_stage' | 'payment_confirmed'>, stage: PMOStage): boolean {
  const started = (value: PMOStage | null) => value === 'Manufactura' || value === 'Entrega';
  return started(stage) && !started(getPMOStage(lead.pmo_stage)) && !lead.payment_confirmed;
}

export function canConfirmPayment(lead: Pick<Lead, 'stage' | 'pmo_stage' | 'is_archived'>): boolean {
  if (lead.is_archived || lead.stage === 'Cierre') return false;
  const pmoStage = getPMOStage(lead.pmo_stage);
  return lead.stage === 'Propuesta' || (pmoStage !== null && PMO_PAYMENT_STAGES.includes(pmoStage));
}
