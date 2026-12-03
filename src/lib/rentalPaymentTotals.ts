export interface RentalPaymentSummaryInput {
  expected_amount: number | string | null;
  status: string;
}

export interface RentalPaymentSummary {
  expected: number;
  confirmed: number;
  pending: number;
  progress: number;
}

/** Totales del periodo que usa tanto la tarjeta de Rentas como Seguimiento de pagos. */
export const summarizeRentalPayments = (payments: readonly RentalPaymentSummaryInput[]): RentalPaymentSummary => {
  let expected = 0;
  let confirmed = 0;
  let pending = 0;

  payments.forEach(payment => {
    const amount = Number(payment.expected_amount ?? 0);
    expected += amount;
    if (payment.status === 'confirmed') confirmed += amount;
    if (payment.status === 'pending_confirmation') pending += amount;
  });

  return {
    expected,
    confirmed,
    pending,
    progress: expected > 0 ? (confirmed / expected) * 100 : 0,
  };
};
