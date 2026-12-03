import { useState, useCallback, useEffect } from 'react';
import { supabase } from '../lib/supabase';
import { RentalPayment, RentalActivity } from '../types';
import { useAuth } from '../context/AuthContext';
import { format } from 'date-fns';
import { es } from 'date-fns/locale';
import { useCurrentBillingPeriod } from './useCurrentBillingPeriod';

// Helper to safely parse local date string YYYY-MM-DD or ISO string
const parseLocalDate = (dateStr: string) => {
  const datePart = dateStr.split('T')[0];
  const [year, month, day] = datePart.split('-').map(Number);
  return new Date(year, month - 1, day);
};

export const useRentalPayments = () => {
  const { user } = useAuth();
  const [payments, setPayments] = useState<RentalPayment[]>([]);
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
      const { data, error: fetchError } = await supabase
        .from('rental_payments')
        .select('*')
        .eq('payment_period', period);

      if (fetchError) throw fetchError;
      
      setPayments(data || []);
      return data || [];
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      console.error('Error fetching payments:', err);
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  const confirmMonthlyPayment = async (
    paymentId: string,
    rentalId: string,
    expectedAmount: number,
    optionalReceiptUrl: string = '',
    optionalNotes: string = ''
  ) => {
    setLoading(true);
    setError(null);
    try {
      // Antes de confirmar, el pendiente debe reflejar el contrato vigente.
      const { error: syncError } = await supabase.rpc('sync_current_rental_payments', { p_rental_id: rentalId });
      if (syncError) throw syncError;

      const { error: rpcError } = await supabase.rpc('confirm_rental_payment', {
        p_payment_id: paymentId,
        p_rental_id: rentalId,
        p_expected_amount: expectedAmount,
        p_receipt_url: optionalReceiptUrl || null,
        p_notes: optionalNotes || null,
        p_user_id: user?.id,
        p_period_label: format(parseLocalDate(currentPeriod), 'MMMM \'de\' yyyy', { locale: es }),
        p_payment_period: currentPeriod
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
    paymentId: string,
    rentalId: string,
    followUpType: string,
    description: string
  ) => {
    setLoading(true);
    setError(null);
    try {
      const activityData = {
        rental_id: rentalId,
        activity_type: 'payment_follow_up',
        description: description,
        previous_data: {
          payment_id: paymentId,
          payment_period: currentPeriod,
          follow_up_type: followUpType
        },
        created_by: user?.id
      };

      const { error: activityError } = await supabase
        .from('rental_activities')
        .insert([activityData]);

      if (activityError) throw activityError;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      console.error('Error registering follow up:', err);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  const getPaymentFollowUps = useCallback(async (paymentIds: string[]) => {
    if (!paymentIds.length) return {};
    
    try {
      const { data, error } = await supabase
        .from('rental_activities')
        .select('*')
        .eq('activity_type', 'payment_follow_up')
        .order('created_at', { ascending: false });

      if (error) throw error;

      const latestFollowUps: Record<string, RentalActivity> = {};
      
      if (data) {
        data.forEach(activity => {
          const pId = activity.previous_data?.payment_id;
          if (pId && paymentIds.includes(pId) && !latestFollowUps[pId]) {
            latestFollowUps[pId] = activity;
          }
        });
      }

      return latestFollowUps;
    } catch (err) {
      console.error('Error fetching follow ups:', err);
      return {};
    }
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
    loading,
    error,
    currentPeriod,
    hasPeriodChanged,
    acknowledgePeriodChange,
    ensureCurrentMonthPayments,
    getCurrentMonthPayments,
    confirmMonthlyPayment,
    registerPaymentFollowUp,
    getPaymentFollowUps,
    getPaymentDetail
  };
};