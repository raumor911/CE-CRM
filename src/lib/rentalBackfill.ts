import { supabase } from './supabase';
import { parseAmount } from './closeOpportunity';

export interface BackfillPeriod {
  payment_period: string;
  payment_due_date: string;
  state: 'missing' | 'pending_confirmation' | 'confirmed' | 'cancelled';
  eligible: boolean;
  excluded_reason: 'existing' | 'before_start' | 'first_month' | 'after_contract_end' | null;
  existing_amount: number | null;
  suggested_amount: number | null;
  amount_source: 'rental_activities' | 'current_price' | null;
  history_recorded_at: string | null;
  warnings: string[];
}

export interface BackfillPreview {
  rental_id: string;
  from: string;
  to: string;
  version: string;
  periods: BackfillPeriod[];
}

/** Aceptación explícita de un periodo: sin marcarlo, no se crea. */
export interface BackfillChoice { accepted: boolean; amount: string; coverageConfirmed: boolean }

export const initialChoice = (period: BackfillPeriod): BackfillChoice => ({
  accepted: false, amount: period.suggested_amount == null ? '' : Number(period.suggested_amount).toFixed(2), coverageConfirmed: false,
});

export const buildBackfillPeriods = (preview: BackfillPreview, choices: Record<string, BackfillChoice>) => {
  const periods: { payment_period: string; amount: number; coverage_confirmed: boolean }[] = [];
  for (const period of preview.periods) {
    const choice = choices[period.payment_period];
    if (!period.eligible || !choice?.accepted) continue;
    const month = period.payment_period.slice(0, 7);
    const amount = parseAmount(choice.amount);
    if (!(amount > 0)) return { error: `Captura el importe de ${month}: mayor a $0, máximo dos decimales.`, periods: null };
    if (period.warnings.length > 0 && !choice.coverageConfirmed) {
      return { error: `Confirma que el contrato cubría ${month}.`, periods: null };
    }
    periods.push({ payment_period: period.payment_period, amount, coverage_confirmed: choice.coverageConfirmed });
  }
  return periods.length ? { error: null, periods } : { error: 'Selecciona al menos un periodo.', periods: null };
};

export const previewBackfill = async (rentalId: string, from: string, to: string): Promise<BackfillPreview> => {
  const { data, error } = await supabase.rpc('preview_rental_backfill', { p_rental_id: rentalId, p_from: from, p_to: to });
  if (error) throw error;
  return data as BackfillPreview;
};

export const createBackfill = async (
  preview: BackfillPreview, periods: NonNullable<ReturnType<typeof buildBackfillPeriods>['periods']>, reason: string,
) => {
  const { error } = await supabase.rpc('create_rental_backfill', {
    p_rental_id: preview.rental_id, p_from: preview.from, p_to: preview.to,
    p_version: preview.version, p_periods: periods, p_reason: reason,
  });
  if (error) throw error;
};
