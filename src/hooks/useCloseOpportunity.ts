import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import type { Lead, LeadClosure, Quote, Rental } from '../types';
import { getClosureOperation } from '../lib/closeOpportunity';
import { useInventory } from './useInventory';

export interface ClosureState {
  closure: LeadClosure | null;
  /** El cierre registrado sigue respaldando la oportunidad (excepción, venta vigente o renta activa). */
  isCurrent: boolean;
  /** Identificadores internos de los productos del cierre registrado. */
  productLabels: string[];
}

export async function fetchClosureState(leadId: string): Promise<ClosureState> {
  const { data, error } = await supabase.from('lead_closures').select('*').eq('lead_id', leadId).maybeSingle();
  if (error) throw error;
  const closure = data as LeadClosure | null;
  if (!closure) return { closure: null, isCurrent: false, productLabels: [] };
  if (closure.no_inventory_reason) return { closure, isCurrent: true, productLabels: [] };

  const products = await supabase.from('inventory_products').select('id, internal_id').in('id', closure.product_ids);
  if (products.error) throw products.error;
  const productLabels = (products.data ?? []).map(p => p.internal_id as string);

  if (closure.operation === 'sale') {
    const sales = await supabase.from('sale_inventory_assignments').select('id').eq('lead_id', leadId).is('voided_at', null);
    if (sales.error) throw sales.error;
    return { closure, productLabels, isCurrent: (sales.data ?? []).length > 0 };
  }
  const [rental, assignments] = await Promise.all([
    supabase.from('rentals').select('status').eq('id', closure.rental_id).maybeSingle(),
    supabase.from('rental_inventory_assignments').select('inventory_product_id')
      .eq('rental_id', closure.rental_id).is('released_at', null),
  ]);
  if (rental.error) throw rental.error;
  if (assignments.error) throw assignments.error;
  const stillAssigned = (assignments.data ?? []).some(a => closure.product_ids.includes(a.inventory_product_id));
  return { closure, productLabels, isCurrent: rental.data?.status === 'active' && stillAssigned };
}

/** Todo lo que el modal de cierre necesita consultar antes de confirmar. */
export function useCloseOpportunity(lead: Lead) {
  const { products, error: inventoryError, fetchProducts } = useInventory();
  const [assignedIds, setAssignedIds] = useState<ReadonlySet<string>>(new Set());
  const [activeRentals, setActiveRentals] = useState<Rental[]>([]);
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [closureState, setClosureState] = useState<ClosureState>({ closure: null, isCurrent: false, productLabels: [] });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const operation = getClosureOperation(lead.category);
      const [, assignments, sales, rentals, accepted, state] = await Promise.all([
        fetchProducts(),
        supabase.from('rental_inventory_assignments').select('inventory_product_id').is('released_at', null),
        supabase.from('sale_inventory_assignments').select('inventory_product_id').is('voided_at', null),
        operation === 'rental'
          ? supabase.from('rentals').select('*').eq('lead_id', lead.id).eq('status', 'active')
          : Promise.resolve({ data: [], error: null }),
        // Las cotizaciones son un módulo aparte: si no está activo, el cierre se captura a mano.
        supabase.from('quotes').select('*, items:quote_items(*)').eq('lead_id', lead.id)
          .eq('quote_type', operation).eq('status', 'accepted').order('accepted_at', { ascending: false }),
        fetchClosureState(lead.id),
      ]);
      if (assignments.error) throw assignments.error;
      if (sales.error) throw sales.error;
      if (rentals.error) throw rentals.error;
      setAssignedIds(new Set([...(assignments.data ?? []), ...(sales.data ?? [])].map(a => a.inventory_product_id as string)));
      setActiveRentals((rentals.data ?? []) as Rental[]);
      setQuotes(accepted.error ? [] : (accepted.data ?? []) as Quote[]);
      setClosureState(state);
    } catch (error: any) {
      console.error('Error al preparar el cierre:', error);
      setLoadError(error?.message || 'No fue posible consultar los datos del cierre.');
    } finally {
      setLoading(false);
    }
  }, [lead.id, lead.category, fetchProducts]);

  useEffect(() => { void reload(); }, [reload]);

  return { products, assignedIds, activeRentals, quotes, closureState, loading, error: loadError ?? inventoryError, reload };
}
