import { useEffect } from 'react';
import { useRentalPayments } from './useRentalPayments';

/**
 * Sincroniza los pagos del mes al entrar a la app y al cambiar de mes, sin depender de que alguien
 * abra Rentas. Los cambios de contrato y los cierres los sincroniza la base en la misma transacción.
 */
export const useEnsureMonthlyPayments = (enabled: boolean) => {
  const { currentPeriod, ensureCurrentMonthPayments } = useRentalPayments();

  useEffect(() => {
    if (enabled) ensureCurrentMonthPayments(currentPeriod);
  }, [enabled, currentPeriod, ensureCurrentMonthPayments]);
};
