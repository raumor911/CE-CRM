import { differenceInDays, isSameMonth, startOfDay } from 'date-fns';
import type { Rental } from '../types';
import { parseLocalDate } from './utils';

/**
 * Estado que se muestra. Una renta activa cuyo vencimiento ya pasó se presenta como finalizada;
 * en la base sigue 'active' hasta que alguien la renueve, finalice o cancele.
 */
export const rentalDisplayStatus = (
  rental: Pick<Rental, 'status' | 'contractual_end_date'>,
  today: Date = new Date(),
): Rental['status'] => {
  if (rental.status !== 'active' || !rental.contractual_end_date) return rental.status;
  const endDate = parseLocalDate(rental.contractual_end_date);
  return endDate && differenceInDays(endDate, startOfDay(today)) < 0 ? 'completed' : 'active';
};

const GROUP_LABELS: Record<Rental['status'], string> = {
  active: 'Activa',
  completed: 'Finalizada',
  cancelled: 'Cancelada',
};

export const rentalGroupStatusLabel = (
  rentals: Pick<Rental, 'status' | 'contractual_end_date'>[],
  today: Date = new Date(),
): string => {
  const statuses = new Set(rentals.map(rental => rentalDisplayStatus(rental, today)));
  return statuses.size === 1 ? GROUP_LABELS[[...statuses][0]] : 'Mixto';
};

/**
 * Rentas que suman al "Valor Mensual Rentas" del Dashboard: las vigentes que no vencen en el mes
 * en curso. Las que inician este mes suman siempre, para no perder su primer ingreso.
 */
export const countsInMonthlyValue = (
  rental: Pick<Rental, 'status' | 'start_date' | 'contractual_end_date'>,
  today: Date = new Date(),
): boolean => {
  if (rental.status !== 'active') return false;
  const startDate = parseLocalDate(rental.start_date);
  if (startDate && isSameMonth(startDate, today)) return true;
  if (rentalDisplayStatus(rental, today) !== 'active') return false;
  const endDate = rental.contractual_end_date ? parseLocalDate(rental.contractual_end_date) : null;
  return !endDate || !isSameMonth(endDate, today);
};
