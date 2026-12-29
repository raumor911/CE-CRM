import { useEffect, useState } from 'react';
import { MODIFICATION_CHANGED } from '../lib/modificationInventory';
import { supabase } from '../lib/supabase';

/** Identificadores de los contenedores asignados a cada proyecto, para las tarjetas de PMO. */
export function useModificationLabels(enabled: boolean): ReadonlyMap<string, string[]> {
  const [labels, setLabels] = useState<ReadonlyMap<string, string[]>>(new Map());

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const load = async () => {
      const { data, error } = await supabase.from('modification_inventory_assignments')
        .select('lead_id, product:inventory_products(internal_id)').is('released_at', null).order('assigned_at');
      if (!alive) return;
      if (error) { console.warn('No se consultaron los contenedores de PMO:', error.message); return; }
      const next = new Map<string, string[]>();
      for (const row of (data ?? []) as any[]) {
        if (row.product?.internal_id) next.set(row.lead_id, [...(next.get(row.lead_id) ?? []), row.product.internal_id]);
      }
      setLabels(next);
    };
    void load();
    window.addEventListener(MODIFICATION_CHANGED, load);
    return () => { alive = false; window.removeEventListener(MODIFICATION_CHANGED, load); };
  }, [enabled]);

  return labels;
}
