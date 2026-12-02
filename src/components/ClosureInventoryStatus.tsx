import React, { useEffect, useState } from 'react';
import type { Lead } from '../types';
import { fetchClosureState, type ClosureState } from '../hooks/useCloseOpportunity';

/** En la ficha de una venta o renta ya cerrada: qué se asignó, o la acción explícita para regularizar. */
export const ClosureInventoryStatus: React.FC<{ lead: Lead; onRegularize: () => Promise<boolean> }> = ({ lead, onRegularize }) => {
  const [state, setState] = useState<ClosureState | null>(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let alive = true;
    setFailed(false);
    fetchClosureState(lead.id)
      .then(result => { if (alive) setState(result); })
      .catch(error => { console.error('Error al consultar el inventario del cierre:', error); if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [lead.id, version]);

  if (failed) return <p className="text-[11px] text-rose-600 font-medium">No fue posible consultar el inventario asignado.</p>;
  if (!state) return null;
  const { closure, productLabels } = state;
  const pending = !closure || Boolean(closure.no_inventory_reason);

  return (
    <div className="space-y-2 bg-white border border-zinc-100 rounded-2xl p-4 shadow-sm">
      <p className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest">Inventario del cierre</p>
      {!pending ? (
        <p className="text-xs font-bold text-zinc-900">{productLabels.join(', ')}</p>
      ) : (
        <>
          <p className="text-xs text-amber-700 font-medium">
            {closure ? `Pendiente de asignar. Motivo: ${closure.no_inventory_reason}` : 'Este cierre no tiene inventario asignado.'}
          </p>
          <button type="button" onClick={async () => { if (await onRegularize()) setVersion(v => v + 1); }}
            className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold">
            Asignar inventario
          </button>
        </>
      )}
    </div>
  );
};
