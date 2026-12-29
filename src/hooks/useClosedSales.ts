import { useState, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { closedSaleEntries, fetchActivePayments, type ClosedLeadRow, type ClosedSale } from '../lib/projectPayments';

export function useClosedSales() {
  const [closedSales, setClosedSales] = useState<ClosedSale[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchClosedSales = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      const [leads, payments] = await Promise.all([
        supabase
          .from('leads')
          .select('id, category, pmo_stage, budget, monto_anticipo_real, created_at, signed_at:contract_signed_at')
          .eq('payment_confirmed', true)
          .not('contract_signed_at', 'is', null)
          .order('contract_signed_at', { ascending: false }),
        fetchActivePayments(),
      ]);

      if (leads.error) throw leads.error;

      setClosedSales(closedSaleEntries((leads.data || []) as ClosedLeadRow[], payments));
      setLoaded(true);
    } catch (error) {
      console.error("Error fetching closed sales:", error);
      setError(
        error instanceof Error
          ? error.message
          : 'No fue posible consultar los cierres'
      );
    } finally {
      setLoading(false);
    }
  }, []);

  return {
    closedSales,
    loading,
    loaded,
    error,
    fetchClosedSales
  };
}
