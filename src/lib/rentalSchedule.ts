import type { Rental, RentalItem } from '../types';
import { monthEndDate } from './businessTime';
import { summarizeRentalPayments, type RentalPaymentSummaryInput } from './rentalPaymentTotals';

export type PortfolioRental = Pick<Rental, 'status' | 'start_date' | 'contractual_end_date' | 'monthly_amount_total'> & {
  items?: Pick<RentalItem, 'monthly_total'>[];
};

/** Valor mensual contratado: el total de la renta; en registros heredados sin total, la suma de renglones. */
export const rentalMonthlyTotal = (rental: PortfolioRental): number => {
  const total = Number(rental.monthly_amount_total);
  if (Number.isFinite(total) && total > 0) return total;
  const items = (rental.items || []).reduce((sum, item) => sum + (Number(item.monthly_total) || 0), 0);
  return items > 0 ? items : 0;
};

/** Día de inicio de la renta, topado al último día del mes. Misma regla que rental_payment_due_date en SQL. */
export const paymentDueDate = (startDate: string, period: string): string => {
  const day = Math.min(Number(startDate.slice(8, 10)), Number(monthEndDate(period).slice(8, 10)));
  return `${period.slice(0, 7)}-${String(day).padStart(2, '0')}`;
};

const toCents = (value: number) => Math.round(value * 100);

export interface RentalGroupTotal { count: number; amount: number }

const total = (rentals: PortfolioRental[]): RentalGroupTotal => ({
  count: rentals.length,
  amount: rentals.reduce((sum, rental) => sum + toCents(rentalMonthlyTotal(rental)), 0) / 100,
});

/** Cartera activa mensual: capacidad contratada según el estado guardado. No es ingreso ni cobranza. */
export const activePortfolio = (rentals: PortfolioRental[], today: string) => {
  const active = rentals.filter(rental => rental.status === 'active');
  return {
    ...total(active),
    pendingDecision: total(active.filter(r => !!r.contractual_end_date && r.contractual_end_date.slice(0, 10) < today)),
  };
};

/** Puente entre la cartera contratada y el seguimiento de pagos del periodo. No fuerza que coincidan. */
export const buildRentalBridge = (
  rentals: PortfolioRental[],
  payments: readonly RentalPaymentSummaryInput[],
  period: string,
  today: string,
) => {
  const active = rentals.filter(rental => rental.status === 'active');
  const periodEnd = monthEndDate(period);
  const byStart = active.filter(r => r.start_date.slice(0, 10) >= period);
  const byEnd = active.filter(r => r.start_date.slice(0, 10) < period && !!r.contractual_end_date &&
    paymentDueDate(r.start_date, period) > r.contractual_end_date.slice(0, 10));
  const portfolio = activePortfolio(rentals, today);
  const excludedByStart = total(byStart);
  const excludedByEnd = total(byEnd);
  const theoretical = (toCents(portfolio.amount) - toCents(excludedByStart.amount) - toCents(excludedByEnd.amount)) / 100;
  const ledger = summarizeRentalPayments(payments);

  return {
    portfolio,
    excludedByStart,
    startingInPeriod: total(byStart.filter(r => r.start_date.slice(0, 10) <= periodEnd)),
    futureStart: total(byStart.filter(r => r.start_date.slice(0, 10) > periodEnd)),
    excludedByEnd,
    theoretical,
    ledger,
    difference: (toCents(ledger.expected) - toCents(theoretical)) / 100,
  };
};
