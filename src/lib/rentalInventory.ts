import type { Lead, Product, ProductType, Quote, RentalItem, RentalItemInventoryLink } from '../types';
import { compatibleProductTypes, parseAmount, quoteNonMonthlyConcepts, rentalTotals, uniformMonthlyPrice } from './closeOpportunity';

/**
 * Reglas de presentación para agregar un contenedor a una renta activa. La base de datos
 * (add_inventory_container_to_active_rental) vuelve a validar todo: nada de esto es la protección real.
 */
export const RENTAL_TAX_RATE = 0.16;

/** null: la renta no tiene oportunidad ligada o su categoría no restringe el tipo de producto. */
export const rentalProductTypes = (category: Lead['category'] | null): ProductType[] | null => {
  const types = category ? compatibleProductTypes(category) : [];
  return types.length > 0 ? types : null;
};

export const isEligibleForActiveRental = (
  product: Product,
  category: Lead['category'] | null,
  unavailableIds: ReadonlySet<string>,
): boolean => {
  const types = rentalProductTypes(category);
  return product.operational_status === 'Disponible'
    && product.available_for_rent
    && !unavailableIds.has(product.id)
    && (types === null || types.includes(product.product_type));
};

const searchable = (text: string) => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export const searchProducts = (products: Product[], query: string): Product[] => {
  const terms = searchable(query).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return products;
  return products.filter(product => {
    const text = searchable([product.internal_id, product.physical_number, product.product_type, product.condition, product.location]
      .filter(Boolean).join(' '));
    return terms.every(term => text.includes(term));
  });
};

/** Misma descripción que genera el servidor para el renglón. */
export const productLineDescription = (product: Product): string => [
  `${product.product_type} ${product.condition.toLowerCase()}`,
  product.internal_id,
  product.physical_number?.trim() ? `No. físico ${product.physical_number.trim()}` : null,
].filter(Boolean).join(' · ');

export interface QuotePrefill {
  /** Precio del contenedor sin IVA. */
  amount: number;
  folios: string[];
  /** Conceptos de la cotización que no entran en el cobro mensual. */
  excluded: string[];
}

/** Solo hay prellenado si todas las cotizaciones de renta aceptadas coinciden en un único precio por equipo. */
export const quotePrefill = (acceptedQuotes: Quote[]): QuotePrefill | null => {
  if (acceptedQuotes.length === 0) return null;
  const prices = acceptedQuotes.map(uniformMonthlyPrice);
  const [amount] = prices;
  if (amount === null || prices.some(price => price !== amount)) return null;
  return {
    amount,
    folios: acceptedQuotes.map(quote => quote.folio),
    excluded: [...new Set(acceptedQuotes.flatMap(quoteNonMonthlyConcepts))],
  };
};

export const validateContainerDraft = (draft: {
  productId: string | null;
  amount: string;
  fromQuote: boolean;
  quoteConfirmed: boolean;
}): string | null => {
  if (!draft.productId) return 'Selecciona un producto del inventario.';
  if (!(parseAmount(draft.amount) > 0)) return 'Captura la renta mensual sin IVA (mayor a $0, máximo 2 decimales).';
  if (draft.fromQuote && !draft.quoteConfirmed) return 'Confirma el subtotal tomado de la cotización.';
  return null;
};

/** Vista previa del efecto en la renta; el servidor recalcula desde todos los renglones. */
export const containerTotals = (currentMonthly: number | null, items: RentalItem[], amount: number) => {
  const line = rentalTotals([amount], RENTAL_TAX_RATE);
  const itemsMonthly = items.reduce((sum, item) => sum + Math.round(Number(item.monthly_total || 0) * 100), 0) / 100;
  const current = Number(currentMonthly || 0);
  return {
    line,
    current,
    next: Math.round((itemsMonthly + line.total) * 100) / 100,
    headerMismatch: Math.abs(current - itemsMonthly) > 0.005,
  };
};

export interface InventoryLinkRow {
  id: string;
  rental_item_id: string;
  inventory_product_id: string;
  released_at: string | null;
  product: { internal_id: string } | null;
}

export const toInventoryLink = (row: InventoryLinkRow): RentalItemInventoryLink => ({
  assignment_id: row.id,
  inventory_product_id: row.inventory_product_id,
  internal_id: row.product?.internal_id ?? 'sin acceso',
  released_at: row.released_at,
});

export const attachInventoryLinks = (items: RentalItem[], rows: InventoryLinkRow[]): RentalItem[] => {
  const byItem = new Map(rows.map(row => [row.rental_item_id, toInventoryLink(row)]));
  return items.map(item => ({ ...item, inventory_link: byItem.get(item.id) ?? null }));
};

/** Conserva el vínculo conocido cuando el servidor devuelve renglones sin él. */
export const keepInventoryLinks = (next: RentalItem[], previous: RentalItem[]): RentalItem[] => {
  const links = new Map(previous.map(item => [item.id, item.inventory_link ?? null]));
  return next.map(item => ({ ...item, inventory_link: item.inventory_link ?? links.get(item.id) ?? null }));
};

type ServerError = { code?: string; message?: string } | null | undefined;

export const UNVERIFIED_MESSAGE = 'No se pudo verificar la confirmación. Revisa la renta e Inventario antes de volver a intentar.';

export const containerErrorMessage = (error: ServerError): string => {
  const code = error?.code ?? '';
  if (code === 'P0001') return error?.message || 'No se guardó ningún cambio.'; // Regla de negocio del servidor.
  if (code === 'PGRST202') return 'Agregar contenedores aún no está activado en la base de datos.';
  if (code === '42501') return `No tienes permiso para una operación requerida. No se guardó ningún cambio. (${error?.message})`;
  if (code === '23505') return 'El producto ya tiene una asignación activa. No se guardó ningún cambio.';
  if (code === '40P01' || code === '40001') return 'Otra operación usaba la misma renta o unidad. No se guardó ningún cambio; vuelve a intentar.';
  // Un código SQLSTATE implica que PostgreSQL revirtió la transacción. Sin él (red, tiempo agotado) no se sabe.
  if (/^[0-9A-Z]{5}$/.test(code)) return `No se guardó ningún cambio: ${error?.message}`;
  return UNVERIFIED_MESSAGE;
};

export const itemDeleteErrorMessage = (error: ServerError): string => {
  if (error?.code === '23503') return 'El renglón tiene un contenedor de Inventario asignado y no se puede eliminar.';
  return error?.message || 'No fue posible eliminar el renglón.';
};
