import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import type { Lead, Product } from '../../types';
import { useInventory } from '../../hooks/useInventory';
import {
  assignToModification, isEligibleForModification, modificationBlocker, promptModificationRelease, type ModificationAssignment,
} from '../../lib/modificationInventory';
import { supabase } from '../../lib/supabase';
import { formatLocalDate } from '../../lib/utils';

/** En la ficha de un proyecto de PMO: qué contenedores se modifican para este cliente. */
export const ModificationContainers: React.FC<{ lead: Lead }> = ({ lead }) => {
  const { products, error: inventoryError, fetchProducts } = useInventory();
  const [history, setHistory] = useState<ModificationAssignment[]>([]);
  const [soldToLead, setSoldToLead] = useState<ReadonlySet<string>>(new Set());
  const [productId, setProductId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const [, assignments, sales] = await Promise.all([
      fetchProducts(),
      supabase.from('modification_inventory_assignments').select('*').eq('lead_id', lead.id).order('assigned_at', { ascending: false }),
      supabase.from('sale_inventory_assignments').select('inventory_product_id').eq('lead_id', lead.id).is('voided_at', null),
    ]);
    if (assignments.error) throw assignments.error;
    if (sales.error) throw sales.error;
    setHistory((assignments.data ?? []) as ModificationAssignment[]);
    setSoldToLead(new Set((sales.data ?? []).map(s => s.inventory_product_id as string)));
  }, [lead.id, fetchProducts]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    reload()
      .then(() => { if (alive) setError(null); })
      .catch(e => {
        console.error('Error al consultar contenedores en modificación:', e);
        if (alive) setError('No fue posible consultar los contenedores en modificación. Confirma que la migración esté aplicada.');
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [reload, lead.stage, lead.pmo_stage, lead.payment_confirmed]);

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (await action() === false) return;
      setProductId('');
      await reload();
    } catch (e: any) {
      setError(e?.message || 'No fue posible guardar el cambio.');
    } finally {
      setBusy(false);
    }
  };

  const byId = new Map<string, Product>(products.map(p => [p.id, p]));
  const labelOf = (id: string) => byId.get(id)?.internal_id ?? 'Contenedor';
  const active = history.filter(a => !a.released_at);
  const released = history.filter(a => a.released_at);
  const eligible = products.filter(p => isEligibleForModification(p, soldToLead));
  const blocker = modificationBlocker(lead);

  return (
    <div className="space-y-4">
      <h3 className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest">Contenedores en modificación</h3>
      <div className="space-y-3 bg-white border border-zinc-100 rounded-2xl p-4 shadow-sm" aria-busy={busy || loading}>
        {loading ? <Loader2 size={16} className="animate-spin text-zinc-400" /> : (
          <>
            {active.length === 0 && <p className="text-xs text-zinc-500">Sin contenedores asignados.</p>}
            {active.map(a => {
              const product = byId.get(a.inventory_product_id);
              return (
                <div key={a.id} className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-zinc-900">{labelOf(a.inventory_product_id)}{product && ` · ${product.product_type}`}</p>
                    <p className="text-[11px] text-zinc-500 break-words">
                      {product && `${product.operational_status} · ${product.location} · `}desde {formatLocalDate(a.assigned_at)}
                    </p>
                  </div>
                  <button type="button" disabled={busy} aria-label={`Quitar ${labelOf(a.inventory_product_id)} del proyecto`}
                    onClick={() => run(() => promptModificationRelease(a.id, labelOf(a.inventory_product_id)))}
                    className="p-2 rounded-lg text-zinc-400 hover:text-rose-600 hover:bg-rose-50 disabled:opacity-50">
                    <X size={14} />
                  </button>
                </div>
              );
            })}
            {blocker ? <p className="text-[11px] text-zinc-500">{blocker}</p> : (
              <div className="space-y-2">
                <select aria-label="Contenedor por asignar" value={productId} disabled={busy} onChange={e => setProductId(e.target.value)}
                  className="w-full rounded-xl border border-zinc-200 bg-zinc-50 p-3 text-xs text-zinc-900">
                  <option value="">{eligible.length ? 'Selecciona un contenedor' : 'No hay contenedores elegibles'}</option>
                  {eligible.map(p => (
                    <option key={p.id} value={p.id}>
                      {[p.internal_id, p.product_type, p.physical_number, p.operational_status].filter(Boolean).join(' · ')}
                    </option>
                  ))}
                </select>
                <button type="button" disabled={busy || !productId} onClick={() => run(() => assignToModification(lead.id, productId))}
                  className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold disabled:opacity-50">
                  {busy ? 'Guardando...' : 'Asignar a este cliente'}
                </button>
              </div>
            )}
            {released.length > 0 && (
              <details className="text-[11px] text-zinc-500">
                <summary className="cursor-pointer font-bold">Asignaciones anteriores ({released.length})</summary>
                {released.map(a => (
                  <p key={a.id} className="mt-2 break-words">
                    {labelOf(a.inventory_product_id)}: {formatLocalDate(a.assigned_at)} a {formatLocalDate(a.released_at!)}. {a.release_reason}
                  </p>
                ))}
              </details>
            )}
          </>
        )}
        {(error ?? inventoryError) && <p role="alert" className="text-[11px] text-rose-600 font-medium">{error ?? inventoryError}</p>}
      </div>
    </div>
  );
};
