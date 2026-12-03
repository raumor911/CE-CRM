import React from 'react';
import { Chip } from './shared';

export type FinanceSummaryMode = 'monthly' | 'annual';

export const FinanceSummaryModeToggle: React.FC<{
  value: FinanceSummaryMode;
  onChange: (next: FinanceSummaryMode) => void;
}> = ({ value, onChange }) => (
  <div role="group" aria-label="Modo del resumen" className="flex gap-2">
    <Chip label="Mensual" active={value === 'monthly'} onClick={() => onChange('monthly')} />
    <Chip label="Anual" active={value === 'annual'} onClick={() => onChange('annual')} />
  </div>
);
