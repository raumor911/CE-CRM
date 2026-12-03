import { useCallback, useEffect, useRef, useState } from 'react';
import { financeService } from '../services/financeService';
import { FinanceAnnualSummary } from '../types';

const getErrorMessage = (error: unknown) => {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return 'No fue posible consolidar el balance anual.';
};

// Estado separado de useFinanceModule: el año no altera el periodo mensual de las demás pestañas.
export const useAnnualFinancialSummary = (year: number, enabled: boolean) => {
  const [state, setState] = useState<{
    summary: FinanceAnnualSummary | null;
    loading: boolean;
    error: string | null;
  }>({ summary: null, loading: false, error: null });
  const latestRequest = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latestRequest.current;
    setState({ summary: null, loading: true, error: null });

    try {
      const summary = await financeService.getAnnualFinancialSummary(year);
      if (request === latestRequest.current) setState({ summary, loading: false, error: null });
    } catch (error) {
      if (request === latestRequest.current) {
        setState({ summary: null, loading: false, error: getErrorMessage(error) });
      }
    }
  }, [year]);

  useEffect(() => {
    if (enabled) void refresh();
  }, [enabled, refresh]);

  // Evita mostrar el año anterior en el render previo a la nueva consulta.
  const isStale = state.summary !== null && state.summary.year !== year;

  return {
    summary: isStale ? null : state.summary,
    loading: state.loading || isStale,
    error: state.error,
    refresh,
  };
};
