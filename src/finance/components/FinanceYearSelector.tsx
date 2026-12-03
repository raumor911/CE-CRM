import { businessPeriod } from '../../lib/businessTime';
import React from 'react';

const YEARS_LISTED = 6;

export const FinanceYearSelector: React.FC<{
  value: number;
  onChange: (next: number) => void;
}> = ({ value, onChange }) => {
  // Solo año actual y anteriores: los años futuros no son seleccionables.
  const currentYear = Number(businessPeriod().slice(0, 4));

  return (
    <select
      aria-label="Año del balance"
      value={value}
      onChange={event => onChange(Number(event.target.value))}
      className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-2.5 text-sm font-semibold text-slate-700 outline-none"
    >
      {Array.from({ length: YEARS_LISTED }, (_, index) => currentYear - index).map(year => (
        <option key={year} value={year}>
          {year}
        </option>
      ))}
    </select>
  );
};
