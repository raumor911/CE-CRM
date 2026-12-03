import { useEffect } from 'react';
import { useRentals } from './useRentals';
import { useRentalPayments } from './useRentalPayments';

/**
 * Genera los pagos del mes en curso al entrar a la app (y al cambiar de mes), sin depender de que
 * alguien abra Rentas. Repetirlo es seguro: un pago ya existente no se modifica.
 */
export const useEnsureMonthlyPayments = (enabled: boolean) => {
  const { rentals, fetchRentals } = useRentals();
  const { currentPeriod, ensureCurrentMonthPayments } = useRentalPayments();

  useEffect(() => {
    if (enabled) fetchRentals();
  }, [enabled, currentPeriod, fetchRentals]);

  useEffect(() => {
    if (!enabled) return;
    ensureCurrentMonthPayments(currentPeriod, rentals.filter(rental => rental.status === 'active'));
  }, [enabled, currentPeriod, rentals, ensureCurrentMonthPayments]);
};
