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

/** Rentas ya iniciadas antes del periodo cuya fecha de cobro cae después del fin contractual: no generan mensualidad. */
const endsBeforeCharge = (rental: PortfolioRental, period: string) =>
  rental.start_date.slice(0, 10) < period && !!rental.contractual_end_date &&
  paymentDueDate(rental.start_date, period) > rental.contractual_end_date.slice(0, 10);

/**
 * Cartera activa mensual: rentas activas con contrato vigente a la fecha de cobro del periodo.
 * Incluye las que inician en el periodo (su primer pago se registra aparte). No es ingreso ni cobranza.
 */
export const activePortfolio = (rentals: PortfolioRental[], today: string, period = `${today.slice(0, 7)}-01`) => {
  const active = rentals.filter(rental => rental.status === 'active');
  return {
    ...total(active.filter(r => !endsBeforeCharge(r, period))),
    contracted: total(active),
    excludedByEnd: total(active.filter(r => endsBeforeCharge(r, period))),
    pendingDecision: total(active.filter(r => !!r.contractual_end_date && r.contractual_end_date.slice(0, 10) < today)),
  };
};

/** Puente entre los contratos activos, la cartera y el seguimiento de pagos del periodo. */
export const buildRentalBridge = (
  rentals: PortfolioRental[],
  payments: readonly RentalPaymentSummaryInput[],
  period: string,
  today: string,
) => {
  const periodEnd = monthEndDate(period);
  const byStart = rentals.filter(r => r.status === 'active' && r.start_date.slice(0, 10) >= period);
  const portfolio = activePortfolio(rentals, today, period);
  const excludedByStart = total(byStart);
  const theoretical = (toCents(portfolio.amount) - toCents(excludedByStart.amount)) / 100;
  const ledger = summarizeRentalPayments(payments);

  return {
    portfolio,
    excludedByStart,
    startingInPeriod: total(byStart.filter(r => r.start_date.slice(0, 10) <= periodEnd)),
    futureStart: total(byStart.filter(r => r.start_date.slice(0, 10) > periodEnd)),
    excludedByEnd: portfolio.excludedByEnd,
    theoretical,
    ledger,
    difference: (toCents(ledger.expected) - toCents(theoretical)) / 100,
  };
};
