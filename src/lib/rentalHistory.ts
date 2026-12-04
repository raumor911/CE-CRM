import type { RentalPayment } from '../types';
import { fetchAll } from './fetchAll';
import { supabase } from './supabase';

/**
 * Primer periodo que se opera. Lo anterior ya se cobró fuera del CRM: las filas se conservan,
 * pero no se listan, no se generan ni se confirman. Misma fecha que rental_tracking_start() en SQL.
 */
export const RENTAL_TRACKING_START = '2026-12-01';

/** Pendientes de periodos anteriores al actual, desde el inicio del seguimiento. */
export const fetchPastDue = (currentPeriod: string) =>
  fetchAll<RentalPayment>(() => supabase.from('rental_payments').select('*')
    .eq('status', 'pending_confirmation').gte('payment_period', RENTAL_TRACKING_START).lt('payment_period', currentPeriod)
    .order('payment_period').order('payment_due_date').order('rental_id').order('id'));

/** Meses (yyyy-mm) que se pueden revisar para generar periodos anteriores. */
export const backfillRange = (startDate: string, currentPeriod: string) => {
  const [year, month] = currentPeriod.split('-').map(Number);
  const last = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
  const trackingStart = RENTAL_TRACKING_START.slice(0, 7);
  const start = startDate.slice(0, 7);
  const min = start > trackingStart ? start : trackingStart;
  return { min, last, available: min <= last };
};
