import { useState, useCallback, useEffect } from 'react';
import { supabase } from '../lib/supabase';
import { RentalPayment, RentalActivity } from '../types';
import { useAuth } from '../context/AuthContext';
import { fetchAll } from '../lib/fetchAll';
import { sortPastDue, type Settlement } from '../lib/rentalSettlement';
import { useCurrentBillingPeriod } from './useCurrentBillingPeriod';

export const useRentalPayments = () => {
  const { user } = useAuth();
  const [payments, setPayments] = useState<RentalPayment[]>([]);
  /** Pendientes de periodos anteriores: cartera aparte, nunca parte del mes actual. */
  const [pastDue, setPastDue] = useState<RentalPayment[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  
  const { currentPeriod, hasPeriodChanged, acknowledgePeriodChange } = useCurrentBillingPeriod();

  /**
   * Sincroniza en el servidor el periodo actual (crea faltantes y actualiza solo pendientes) y recarga.
   * Recarga siempre, aunque no haya rentas activas o la sincronización falle.
   */
  const ensureCurrentMonthPayments = useCallback(async (period: string) => {
    setLoading(true);
    setError(null);
    let syncError: string | null = null;
    try {
      const { error: rpcError } = await supabase.rpc('sync_current_rental_payments', { p_rental_id: null });
      if (rpcError) throw rpcError;
    } catch (err: any) {
      syncError = `No fue posible sincronizar los pagos del mes: ${err?.message || String(err)}`;
      console.error('Error syncing rental payments:', err);
    }
    await getCurrentMonthPayments(period);
    if (syncError) setError(syncError);
  }, []);

  const getCurrentMonthPayments = useCallback(async (period: string) => {
    setLoading(true);
    setError(null);
    try {
      const [current, past] = await Promise.all([
        fetchAll<RentalPayment>(() => supabase.from('rental_payments').select('*')
          .eq('payment_period', period).order('id')),
        fetchAll<RentalPayment>(() => supabase.from('rental_payments').select('*')
          .eq('status', 'pending_confirmation').lt('payment_period', period)
          .order('payment_period').order('payment_due_date').order('rental_id').order('id')),
      ]);
      setPayments(current);
      setPastDue(sortPastDue(past));
      return current;
    } catch (err: any) {
      const msg = err?.message || String(err);
      setError(msg);
      console.error('Error fetching payments:', err);
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  const confirmPayment = async (payment: RentalPayment, settlement: Settlement) => {
    setLoading(true);
    setError(null);
    try {
      // Antes de confirmar el mes actual, el pendiente debe reflejar el contrato vigente.
      const { error: syncError } = await supabase.rpc('sync_current_rental_payments', { p_rental_id: payment.rental_id });
      if (syncError) throw syncError;

      const { error: rpcError } = await supabase.rpc('confirm_rental_payment', {
        p_payment_id: payment.id,
        p_rental_id: payment.rental_id,
        p_expected_amount: payment.expected_amount,
        p_paid_at: settlement.paidAt,
        p_paid_amount: settlement.paidAmount,
        p_tax_basis: settlement.taxBasis,
        p_subtotal_amount: settlement.subtotal,
        p_tax_amount: settlement.tax,
        p_adjustment_reason: settlement.adjustmentReason,
        p_receipt_url: settlement.receiptUrl,
        p_notes: settlement.notes
      });
      if (rpcError) throw rpcError;

      await getCurrentMonthPayments(currentPeriod);
    } catch (err: any) {
      const msg = err?.message || String(err);
      await getCurrentMonthPayments(currentPeriod);
      setError(msg);
      console.error('Error confirming payment:', err);
      throw new Error(msg);
    } finally {
      setLoading(false);
    }
  };

  const registerPaymentFollowUp = async (
    payment: RentalPayment,
    followUpType: string,
    description: string
  ) => {
    setLoading(true);
    setError(null);
    try {
      const { error: activityError } = await supabase
        .from('rental_activities')
        .insert([{
          rental_id: payment.rental_id,
          activity_type: 'payment_follow_up',
          description,
          previous_data: {
            payment_id: payment.id,
            payment_period: payment.payment_period,
            follow_up_type: followUpType
          },
          created_by: user?.id
        }]);

      if (activityError) throw activityError;
    } catch (err: any) {
      setError(err?.message || String(err));
      console.error('Error registering follow up:', err);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  /** Último seguimiento de cada pago. */
  const getPaymentFollowUps = useCallback(async (rows: Pick<RentalPayment, 'id' | 'rental_id'>[]) => {
    const latest: Record<string, RentalActivity> = {};
    const paymentIds = new Set(rows.map(row => row.id));
    const rentalIds = [...new Set(rows.map(row => row.rental_id))];
    try {
      for (let index = 0; index < rentalIds.length; index += 100) {
        const chunk = rentalIds.slice(index, index + 100);
        const activities = await fetchAll<RentalActivity>(() => supabase.from('rental_activities').select('*')
          .eq('activity_type', 'payment_follow_up').in('rental_id', chunk)
          .order('created_at', { ascending: false }).order('id'));
        activities.forEach(activity => {
          const paymentId = activity.previous_data?.payment_id;
          if (paymentId && paymentIds.has(paymentId) && !latest[paymentId]) latest[paymentId] = activity;
        });
      }
    } catch (err) {
      console.error('Error fetching follow ups:', err);
    }
    return latest;
  }, []);

  const getPaymentDetail = useCallback(async (paymentId: string) => {
    try {
      const { data, error } = await supabase
        .from('rental_payments')
        .select('*, confirmed_by_user:confirmed_by(email)')
        .eq('id', paymentId)
        .single();

      if (error) throw error;
      return data;
    } catch (err) {
      console.error('Error fetching payment detail:', err);
      return null;
    }
  }, []);

  return {
    payments,
    pastDue,
    loading,
    error,
    currentPeriod,
    hasPeriodChanged,
    acknowledgePeriodChange,
    ensureCurrentMonthPayments,
    getCurrentMonthPayments,
    confirmPayment,
    registerPaymentFollowUp,
    getPaymentFollowUps,
    getPaymentDetail
  };
};