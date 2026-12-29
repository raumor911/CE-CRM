import type { Lead, Product, ProductType, Quote, QuoteItem } from '../types';
import { businessDate } from './businessTime';

/**
 * Reglas de presentación del cierre con inventario. La base de datos (close_lead_with_inventory)
 * vuelve a validar todo: nada de lo que hay aquí es la protección real.
 */
export type ClosureOperation = 'sale' | 'rental';

export const getClosureOperation = (category: Lead['category']): ClosureOperation | null => {
  if (category === 'Compra Contenedor') return 'sale';
  if (category === 'Renta Contenedor' || category === 'Renta Oficina 20 ft') return 'rental';
  return null; // Las demás categorías conservan el flujo vigente: no se infiere la operación.
};

export const compatibleProductTypes = (category: Lead['category']): ProductType[] => {
  if (!getClosureOperation(category)) return [];
  return category === 'Renta Oficina 20 ft' ? ['Oficina'] : ['20 DC', '40 DC', '40 HC'];
};

export const requiresInventoryClose = (lead: Lead, updates: Partial<Lead>): boolean =>
  updates.stage === 'Cierre' && lead.stage !== 'Cierre' && getClosureOperation(lead.category) !== null;

export const isEligibleProduct = (
  product: Product,
  category: Lead['category'],
  assignedProductIds: ReadonlySet<string>,
  leadId?: string,
): boolean => {
  const operation = getClosureOperation(category);
  if (!operation) return false;
  // El contenedor ya asignado a este mismo cliente en PMO se puede registrar en su venta.
  if (operation === 'sale' && leadId && product.active_modification?.lead_id === leadId) {
    return compatibleProductTypes(category).includes(product.product_type)
      && ['En modificación', 'Vendido'].includes(product.operational_status) && !assignedProductIds.has(product.id);
  }
  return compatibleProductTypes(category).includes(product.product_type)
    && product.operational_status === 'Disponible'
    && (operation === 'sale' ? product.available_for_sale : product.available_for_rent)
    && !assignedProductIds.has(product.id);
};

const containerLines = (quote: Quote): QuoteItem[] => quote.items.filter(item => item.kind === 'container');

export const quotedUnits = (quote: Quote): number =>
  containerLines(quote).reduce((total, item) => total + item.quantity, 0);

/** Renta mensual por equipo tomada de la cotización, solo si todos sus equipos tienen el mismo precio. */
export const uniformMonthlyPrice = (quote: Quote): number | null => {
  const prices = new Set(containerLines(quote).map(item => Number(item.unit_price)));
  const [price] = prices;
  return prices.size === 1 && price > 0 ? price : null;
};

const cents = (value: number) => Math.round((value + Number.EPSILON) * 100);

/** Mismo redondeo que el servidor: el IVA se calcula por renglón. */
export const rentalTotals = (amounts: number[], taxRate: number) => {
  let subtotal = 0;
  let tax = 0;
  for (const amount of amounts) {
    const line = cents(amount);
    subtotal += line;
    tax += Math.round(line * taxRate + 1e-6);
  }
  return { subtotal: subtotal / 100, tax: tax / 100, total: (subtotal + tax) / 100 };
};

/**
 * Cobro mensual que sale de una cotización de renta: solo los contenedores más IVA.
 * Logística de entrega y regreso, maniobras y demás servicios no se cobran cada mes.
 */
export const quoteMonthlyRent = (quote: Quote) => {
  const units = containerLines(quote).flatMap(line => Array<number>(line.quantity).fill(Number(line.unit_price)));
  return { units: units.length, ...rentalTotals(units, Number(quote.tax_rate)) };
};

/** Conceptos cotizados que quedan fuera del cobro mensual. */
export const quoteNonMonthlyConcepts = (quote: Quote): string[] =>
  quote.items.filter(item => item.kind !== 'container').map(item => item.description);

export const parseAmount = (value: string): number => {
  const clean = value.replace(/[$,\s]/g, '');
  return /^\d+(\.\d{1,2})?$/.test(clean) ? Number(clean) : NaN;
};

export interface RentalDraft {
  customerName: string;
  startDate: string;
  endDate: string;
  location: string;
  quoteId: string;
  /** Renta mensual sin IVA por producto, tal como se escribe. */
  amounts: Record<string, string>;
}

export interface CloseDraft {
  operation: ClosureOperation;
  regularize: boolean;
  /** La oportunidad reabierta conserva su asignación vigente: solo vuelve a Cierre. */
  keepAssignment: boolean;
  productIds: string[];
  withoutInventory: boolean;
  reason: string;
  needsFinancialConfirmation: boolean;
  financialConfirmed: boolean;
  /** Solo renta: monto recibido (opcional) y su día real. Sin monto no se registra ingreso. */
  advanceAmount: string;
  paidAt: string;
  /** Renta activa ya ligada a la oportunidad; si existe no se capturan datos de contrato. */
  hasActiveRental: boolean;
  rental: RentalDraft;
}

const capturesAdvance = (draft: CloseDraft) =>
  draft.operation === 'rental' && !draft.regularize && draft.needsFinancialConfirmation && draft.advanceAmount.trim() !== '';

export const validateCloseDraft = (draft: CloseDraft, today: string = businessDate(new Date())): string | null => {
  if (draft.needsFinancialConfirmation && !draft.financialConfirmed) return 'Confirma que el pago o adelanto fue recibido.';
  if (capturesAdvance(draft)) {
    if (!(parseAmount(draft.advanceAmount) > 0)) return 'El monto recibido debe ser mayor a $0, con máximo dos decimales.';
    if (!draft.paidAt) return 'Captura la fecha real en que se recibió el pago.';
    if (draft.paidAt > today) return 'La fecha real de pago no puede ser futura.';
  }
  if (draft.keepAssignment) return null;
  if (draft.withoutInventory) {
    if (draft.operation !== 'sale') return 'Una renta requiere al menos un producto.';
    return draft.reason.trim() ? null : 'Escribe el motivo para cerrar sin asignar inventario.';
  }
  if (draft.productIds.length === 0) return 'Selecciona al menos un producto del inventario.';
  if (draft.operation !== 'rental' || draft.hasActiveRental) return null;

  const { rental } = draft;
  if (!rental.customerName.trim()) return 'Escribe el nombre del cliente de la renta.';
  if (!rental.startDate) return 'Captura la fecha de inicio de la renta.';
  if (!rental.endDate) return 'Captura el vencimiento contractual.';
  if (rental.endDate < rental.startDate) return 'El vencimiento contractual no puede ser anterior al inicio.';
  if (draft.productIds.some(id => !(parseAmount(rental.amounts[id] ?? '') > 0))) {
    return 'Captura la renta mensual sin IVA de cada producto (mayor a $0, máximo 2 decimales).';
  }
  return null;
};

export interface CloseLeadRequest {
  p_lead_id: string;
  p_operation: ClosureOperation;
  p_product_ids: string[];
  p_lead_updates: Partial<Lead>;
  p_rental: Record<string, unknown> | null;
  p_no_inventory_reason: string | null;
  p_regularize: boolean;
}

const LEAD_UPDATE_KEYS = ['payment_confirmed', 'contract_signed_at', 'monto_anticipo_real', 'paid_at', 'last_activity'] as const;

export const buildCloseRequest = (leadId: string, draft: CloseDraft, pendingUpdates: Partial<Lead>): CloseLeadRequest => {
  const noProducts = draft.keepAssignment || draft.withoutInventory;
  const productIds = noProducts ? [] : draft.productIds;
  const capturesRental = draft.operation === 'rental' && !noProducts && !draft.hasActiveRental;
  const updates: Partial<Lead> = capturesAdvance(draft)
    ? { ...pendingUpdates, monto_anticipo_real: parseAmount(draft.advanceAmount), paid_at: draft.paidAt }
    : pendingUpdates;
  return {
    p_lead_id: leadId,
    p_operation: draft.operation,
    p_product_ids: productIds,
    p_lead_updates: draft.regularize ? {} : Object.fromEntries(
      LEAD_UPDATE_KEYS.filter(key => updates[key] !== undefined).map(key => [key, updates[key]]),
    ),
    p_rental: capturesRental ? {
      customer_name: draft.rental.customerName.trim().replace(/\s+/g, ' '),
      start_date: draft.rental.startDate,
      contractual_end_date: draft.rental.endDate,
      location: draft.rental.location.trim() || null,
      quote_id: draft.rental.quoteId || null,
      items: productIds.map(id => ({ inventory_product_id: id, subtotal_monthly: parseAmount(draft.rental.amounts[id] ?? '') })),
    } : null,
    p_no_inventory_reason: draft.withoutInventory && !draft.keepAssignment ? draft.reason.trim() : null,
    p_regularize: draft.regularize,
  };
};
