import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import type { Lead, Quote } from '../types';
import { useInventory } from './useInventory';

/** Lo que el modal necesita consultar antes de agregar un contenedor a una renta. */
export function useAddInventoryContainer(leadId: string | null) {
  const { products, error: inventoryError, fetchProducts } = useInventory();
  const [unavailableIds, setUnavailableIds] = useState<ReadonlySet<string>>(new Set());
  const [category, setCategory] = useState<Lead['category'] | null>(null);
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const none = Promise.resolve({ data: null, error: null });
      const [, assignments, sales, lead, accepted] = await Promise.all([
        fetchProducts(),
        supabase.from('rental_inventory_assignments').select('inventory_product_id').is('released_at', null),
        supabase.from('sale_inventory_assignments').select('inventory_product_id').is('voided_at', null),
        leadId ? supabase.from('leads').select('category').eq('id', leadId).maybeSingle() : none,
        // Las cotizaciones son un módulo aparte: si no está activo, el importe se captura a mano.
        leadId
          ? supabase.from('quotes').select('*, items:quote_items(*)').eq('lead_id', leadId)
              .eq('quote_type', 'rental').eq('status', 'accepted').order('accepted_at', { ascending: false })
          : none,
      ]);
      if (assignments.error) throw assignments.error;
      if (sales.error) throw sales.error;
      if (lead.error) throw lead.error;
      if (leadId && !lead.data) {
        throw new Error('No se puede consultar la oportunidad ligada a esta renta para validar la compatibilidad.');
      }
      setUnavailableIds(new Set([...(assignments.data ?? []), ...(sales.data ?? [])].map(row => row.inventory_product_id as string)));
      setCategory((lead.data as { category: Lead['category'] } | null)?.category ?? null);
      setQuotes(accepted.error ? [] : (accepted.data ?? []) as Quote[]);
    } catch (error: any) {
      console.error('Error al consultar el inventario para la renta:', error);
      setLoadError(error?.message || 'No fue posible consultar el inventario.');
    } finally {
      setLoading(false);
    }
  }, [leadId, fetchProducts]);

  useEffect(() => { void reload(); }, [reload]);

  return { products, unavailableIds, category, quotes, loading, error: loadError ?? inventoryError, reload };
}
