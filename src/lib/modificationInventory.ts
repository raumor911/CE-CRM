import type { Lead, Product, ProductType } from '../types';
import { getClosureOperation } from './closeOpportunity';
import { supabase } from './supabase';

/**
 * Contenedores que se modifican para un proyecto de PMO. Registro propio, separado de ventas y rentas.
 * Las reglas de aquí son de presentación: assign_container_to_modification las vuelve a validar en la base.
 */
export interface ModificationAssignment {
  id: string;
  lead_id: string;
  inventory_product_id: string;
  previous_status: string;
  assigned_at: string;
  released_at: string | null;
  release_reason: string | null;
}

const CONTAINER_TYPES: readonly ProductType[] = ['20 DC', '40 DC', '40 HC'];

/** Motivo por el que el proyecto no puede recibir contenedores, o null si puede. */
export const modificationBlocker = (lead: Pick<Lead, 'category' | 'payment_confirmed' | 'is_archived'>): string | null => {
  if (lead.is_archived) return 'El proyecto está archivado.';
  if (getClosureOperation(lead.category) === 'rental') return 'Las oportunidades de renta asignan su contenedor en el contrato de renta.';
  if (!lead.payment_confirmed) return 'Confirma el anticipo para poder asignar contenedores.';
  return null;
};

/** soldToLead: contenedores con venta vigente registrada a este mismo cliente. */
export const isEligibleForModification = (product: Product, soldToLead: ReadonlySet<string>): boolean => {
  if (!CONTAINER_TYPES.includes(product.product_type) || product.active_assignment || product.active_modification) return false;
  if (product.operational_status === 'En modificación') return true;
  if (product.operational_status === 'Disponible') return product.available_for_modification;
  return product.operational_status === 'Vendido' && soldToLead.has(product.id);
};

/** Avisa al tablero PMO para que actualice las tarjetas. */
export const MODIFICATION_CHANGED = 'catalyst:modification-changed';
const notifyChange = () => window.dispatchEvent(new Event(MODIFICATION_CHANGED));

export async function assignToModification(leadId: string, productId: string): Promise<void> {
  const { error } = await supabase.rpc('assign_container_to_modification', { p_lead_id: leadId, p_product_id: productId });
  if (error) throw error;
  notifyChange();
}

/** Pide el motivo y libera. Devuelve false si la persona cancela. */
export async function promptModificationRelease(assignmentId: string, label: string): Promise<boolean> {
  const reason = window.prompt(`¿Por qué se quita ${label} del proyecto? El motivo queda en el historial.`);
  if (reason === null) return false;
  if (!reason.trim()) throw new Error('Escribe el motivo para quitar el contenedor.');
  const { error } = await supabase.rpc('release_container_from_modification', { p_assignment_id: assignmentId, p_reason: reason.trim() });
  if (error) throw error;
  notifyChange();
  return true;
}
