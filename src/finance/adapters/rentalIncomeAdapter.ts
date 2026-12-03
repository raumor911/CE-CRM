import { supabase } from '../../lib/supabase';
import { summarizeRentalPayments } from '../../lib/rentalPaymentTotals';
import { FinanceCollectedIncomeItem, FinanceCollectedIncomeResult } from '../types';

const monthStart = (date: string) => `${date.slice(0, 7)}-01`;

const RENTAL_COLUMNS = 'id, customer_name, project_name, start_date, status, subtotal_monthly, tax_monthly, monthly_amount_total, items:rental_items(id, equipment_description, quantity, subtotal_monthly, tax_monthly, monthly_total)';

const rentalLabelOf = (rental: any, rentalId: string) => {
  const customerName = rental?.customer_name ? String(rental.customer_name) : `Renta ${rentalId}`;
  return rental?.project_name ? `${customerName} · ${String(rental.project_name)}` : customerName;
};

const rentalFiscal = (rental: any) => ({
  subtotal: rental.subtotal_monthly ?? null,
  tax: rental.tax_monthly ?? null,
  parentTotal: rental.monthly_amount_total ?? null,
  lines: (rental.items || []).map((line: any) => ({
    id: line.id,
    description: line.equipment_description,
    quantity: line.quantity ?? 1,
    subtotal: line.subtotal_monthly ?? null,
    tax: line.tax_monthly ?? null,
    total: line.monthly_total ?? null,
  })),
});

/**
 * El primer mes no genera renglón en rental_payments (no aparece en Seguimiento de pagos);
 * Finanzas lo registra en el mes de inicio a partir de la propia renta.
 */
const firstPaymentItem = (rental: any, paymentPeriod: string): FinanceCollectedIncomeItem => ({
  source_id: `first-payment:${String(rental.id)}`,
  source_type: 'RENTAL',
  concept: 'FIRST_PAYMENT',
  label: `${rentalLabelOf(rental, String(rental.id))} · Primer pago de renta`,
  amount: Number(rental.monthly_amount_total ||
    (rental.items || []).reduce((sum: number, line: any) => sum + (Number(line.monthly_total) || 0), 0)),
  collected_at: String(rental.start_date),
  payment_period: paymentPeriod,
  rental_id: String(rental.id),
  notes: 'Primer pago de renta',
  fiscal: rentalFiscal(rental),
});

export const rentalIncomeAdapter = {
  async getCollectedRentalIncome(startDate: string, endDate: string): Promise<FinanceCollectedIncomeResult> {
    const paymentPeriod = monthStart(startDate);
    const { data: payments, error: paymentError } = await supabase
      .from('rental_payments')
      .select('id, rental_id, payment_period, payment_due_date, expected_amount, status, confirmed_at')
      .eq('payment_period', paymentPeriod);

    if (paymentError) throw paymentError;

    const paymentRows = (payments || []).slice().sort((a: any, b: any) =>
      String(a.payment_due_date || '').localeCompare(String(b.payment_due_date || '')) ||
      String(a.id).localeCompare(String(b.id))
    );
    const rentalIds = [...new Set(paymentRows.map((payment: any) => String(payment.rental_id)).filter(Boolean))];
    const rentalsById = new Map<string, any>();

    if (rentalIds.length > 0) {
      const { data: rentals, error: rentalsError } = await supabase
        .from('rentals')
        .select(RENTAL_COLUMNS)
        .in('id', rentalIds);

      if (rentalsError) throw rentalsError;
      (rentals || []).forEach((rental: any) => rentalsById.set(String(rental.id), rental));
    }

    const items: FinanceCollectedIncomeItem[] = paymentRows.map((payment: any): FinanceCollectedIncomeItem => {
      const rental = rentalsById.get(String(payment.rental_id));
      const paymentStatus: 'confirmed' | 'pending_confirmation' = payment.status === 'confirmed' ? 'confirmed' : 'pending_confirmation';
      const rowPaymentPeriod = String(payment.payment_period || monthStart(startDate));
      const paymentDueDate = payment.payment_due_date ? String(payment.payment_due_date) : null;
      const rentalLabel = rentalLabelOf(rental, String(payment.rental_id));
      const expectedAmount = Number(payment.expected_amount ?? 0);

      return {
        source_id: String(payment.id),
        source_type: 'RENTAL',
        label: rentalLabel,
        amount: expectedAmount,
        collected_at: paymentDueDate || rowPaymentPeriod,
        payment_period: rowPaymentPeriod,
        payment_due_date: paymentDueDate,
        payment_status: paymentStatus,
        rental_id: String(payment.rental_id),
        notes: paymentStatus === 'confirmed'
          ? 'Pago esperado del periodo confirmado'
          : 'Pago esperado del periodo pendiente de confirmación',
        ...(rental ? { fiscal: rentalFiscal(rental) } : {}),
      };
    }).filter(item => Number.isFinite(item.amount) && item.amount > 0);

    const { data: startingRentals, error: startingError } = await supabase
      .from('rentals')
      .select(RENTAL_COLUMNS)
      .gte('start_date', startDate)
      .lte('start_date', endDate);

    if (startingError) throw startingError;

    const rentalsWithPayment = new Set(items.map(item => item.rental_id));
    const firstPayments = (startingRentals || [])
      .filter((rental: any) => rental.status !== 'cancelled' && !rentalsWithPayment.has(String(rental.id)))
      .map((rental: any) => firstPaymentItem(rental, paymentPeriod))
      .filter(item => Number.isFinite(item.amount) && item.amount > 0)
      .sort((a, b) => a.collected_at.localeCompare(b.collected_at) || a.source_id.localeCompare(b.source_id));
    const allItems = [...firstPayments, ...items];
    const totalOf = (list: FinanceCollectedIncomeItem[]) => summarizeRentalPayments(list.map(item => ({
      expected_amount: item.amount,
      status: item.payment_status || '',
    }))).expected;

    return {
      items: allItems,
      total: totalOf(allItems),
      dataGapNotes: [
        'Rentas: el valor del periodo suma los pagos de rental_payments (confirmados y pendientes) y el primer pago de las rentas que inician en el periodo.',
        ...(firstPayments.length > 0
          ? [`Rentas: incluye ${firstPayments.length} primer(os) pago(s) de renta de ${startDate.slice(0, 7)} por $${totalOf(firstPayments).toLocaleString('es-MX', { minimumFractionDigits: 2 })}.`]
          : []),
        ...(paymentRows.length === 0
          ? ['No hay registros de rental_payments para el periodo; no se infiere renta mensual desde contratos activos.']
          : []),
      ],
    };
  },
};

export type RentalIncomeAdapter = typeof rentalIncomeAdapter;
