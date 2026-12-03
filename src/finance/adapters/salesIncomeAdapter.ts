import { FinanceCollectedIncomeResult } from '../types';
import { leadLabel, loadConfirmedLeads, realAdvance } from './confirmedLeadPayments';

export const salesIncomeAdapter = {
  async getCollectedSalesIncome(startDate: string, endDate: string): Promise<FinanceCollectedIncomeResult> {
    const { sales } = await loadConfirmedLeads(startDate, endDate);

    const items = sales.filter(lead => realAdvance(lead) > 0).map((lead: any) => ({
      source_id: lead.id,
      source_type: 'SALE' as const,
      label: leadLabel(lead),
      amount: realAdvance(lead),
      collected_at: lead.contract_signed_at,
      notes: 'Anticipo real cobrado',
    }));
    const missing = sales.length - items.length;

    return {
      items,
      total: items.reduce((sum, item) => sum + item.amount, 0),
      dataGapNotes: [
        'Ventas: solo se suman anticipos reales confirmados, en el mes local de su confirmación. El presupuesto no cuenta como efectivo.',
        ...(missing > 0
          ? [`Ventas ${startDate.slice(0, 7)}: ${missing} oportunidad(es) con pago confirmado sin anticipo real; no se suman.`]
          : []),
      ],
    };
  },
};

export type SalesIncomeAdapter = typeof salesIncomeAdapter;
