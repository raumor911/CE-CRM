import { FinanceCollectedIncomeResult } from '../types';
import { supabase } from '../../lib/supabase';
import { fetchActivePayments, INSTALLMENTS } from '../../lib/projectPayments';
import { leadLabel, loadConfirmedLeads, realAdvance } from './confirmedLeadPayments';

const selectByIds = async (table: string, columns: string, column: string, ids: string[]): Promise<any[]> => {
  if (ids.length === 0) return [];
  const { data, error } = await supabase.from(table).select(columns).in(column, ids);
  if (error) throw error;
  return data || [];
};

export const salesIncomeAdapter = {
  async getCollectedSalesIncome(startDate: string, endDate: string): Promise<FinanceCollectedIncomeResult> {
    const [{ sales }, payments] = await Promise.all([
      loadConfirmedLeads(startDate, endDate),
      fetchActivePayments({ from: startDate, to: endDate }),
    ]);

    const advances = sales.filter(lead => realAdvance(lead) > 0).map((lead: any) => ({
      source_id: lead.id,
      source_type: 'SALE' as const,
      label: leadLabel(lead),
      amount: realAdvance(lead),
      collected_at: lead.contract_signed_at,
      notes: 'Anticipo real cobrado',
    }));
    // Cobros de proyectos de PMO, cada uno en el mes en que se recibió.
    const projects = new Map((await selectByIds('leads', 'id, lead_name, project_name', 'id', [...new Set(payments.map(p => p.lead_id))]))
      .map(lead => [String(lead.id), lead]));
    const collected = payments.map(payment => {
      const project = projects.get(String(payment.lead_id));
      return {
        source_id: payment.id,
        source_type: 'SALE' as const,
        label: project ? leadLabel(project) : 'Proyecto PMO',
        amount: Number(payment.amount),
        collected_at: payment.paid_at,
        notes: `Proyecto PMO · ${INSTALLMENTS.find(i => i.id === payment.installment)?.label}`,
      };
    });
    const items = [...advances, ...collected];

    // Un adelanto cuyo monto se capturó en los cobros del proyecto no es un dato faltante, aunque sea de otro mes.
    const withoutAmount = sales.filter(lead => !(realAdvance(lead) > 0));
    const registered = withoutAmount.length === 0 ? [] : await fetchActivePayments();
    const withAdvance = new Set(registered.filter(p => p.installment === 1).map(p => String(p.lead_id)));
    const missing = withoutAmount.filter(lead => !withAdvance.has(String(lead.id))).length;

    return {
      items,
      total: items.reduce((sum, item) => sum + item.amount, 0),
      dataGapNotes: [
        'Ventas: solo se suman anticipos reales confirmados, en el mes local de su confirmación, y los cobros de proyectos de PMO, en el mes en que se recibieron. El presupuesto no cuenta como efectivo.',
        ...(missing > 0
          ? [`Ventas ${startDate.slice(0, 7)}: ${missing} oportunidad(es) con pago confirmado sin anticipo real; no se suman.`]
          : []),
      ],
    };
  },
};

export type SalesIncomeAdapter = typeof salesIncomeAdapter;
