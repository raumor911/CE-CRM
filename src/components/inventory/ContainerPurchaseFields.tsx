import React from 'react';
import type { PurchaseDraft } from '../../lib/containerPurchase';

const inputClass = 'w-full rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-base md:text-sm font-medium text-slate-900 outline-none focus:ring-2 focus:ring-indigo-500/20';
const labelClass = 'block space-y-1.5 text-[11px] font-black uppercase tracking-wider text-slate-500';

export const ContainerPurchaseFields: React.FC<{
  value: PurchaseDraft;
  onChange: (next: PurchaseDraft) => void;
}> = ({ value, onChange }) => {
  const set = (field: keyof PurchaseDraft) => (event: React.ChangeEvent<HTMLInputElement>) =>
    onChange({ ...value, [field]: event.target.value });

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <label className={labelClass}>
        Costo de compra (MXN)
        <input className={inputClass} inputMode="decimal" placeholder="0.00" value={value.amount} onChange={set('amount')} />
      </label>
      <label className={labelClass}>
        Fecha de pago
        <input className={inputClass} type="date" value={value.date} onChange={set('date')} />
      </label>
      <label className={labelClass}>
        Proveedor
        <input className={inputClass} value={value.supplier} onChange={set('supplier')} />
      </label>
      <label className={labelClass}>
        Flete (opcional)
        <input className={inputClass} inputMode="decimal" placeholder="0.00" value={value.freight} onChange={set('freight')} />
      </label>
    </div>
  );
};
