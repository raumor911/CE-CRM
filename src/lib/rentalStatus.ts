import { differenceInDays, startOfDay } from 'date-fns';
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
