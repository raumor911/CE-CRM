import { formatMoney } from './quoteMath';
import type { QuoteBudgetCapture } from '../types';

/** Textos del resultado de la captura de presupuesto. La regla vive en la base (transition_quote_with_budget). */
export interface BudgetNotice {
  tone: 'success' | 'info' | 'warning';
  text: string;
}

export const budgetNotice = (capture: QuoteBudgetCapture): BudgetNotice | null => {
  switch (capture.state) {
    case 'captured':
      return { tone: 'success', text: `Cotización marcada enviada. Presupuesto del lead actualizado a ${formatMoney(Number(capture.amount))} MXN.` };
    case 'preserved_existing':
      return {
        tone: 'info',
        text: capture.budget === null
          ? 'Cotización marcada enviada. Se conservó el presupuesto vigente del lead.'
          : `Cotización marcada enviada. Se conservó el presupuesto vigente del lead (${formatMoney(Number(capture.budget))} MXN).`,
      };
    case 'zero_quote_total':
      return { tone: 'warning', text: 'Cotización marcada enviada. El presupuesto no se completó automáticamente porque el total de la cotización es cero.' };
    default:
      return null;
  }
};

export const budgetActivityText = (folio: string, amount: number): string =>
  `Cotización ${folio} enviada; presupuesto actualizado automáticamente a ${formatMoney(amount)} MXN.`;
