import { createElement } from 'react';
import { FinanceMonthlyReportDataset } from '../types';
import { buildReportLayout } from './financeReportLayout';

/** Mismo patrón que el cotizador: renderer y diseño se cargan solo al pedir el PDF. */
export async function generateFinanceReportPdf(dataset: FinanceMonthlyReportDataset): Promise<Blob> {
  const [{ pdf }, { FinanceReportDocument }] = await Promise.all([
    import('@react-pdf/renderer'),
    import('../components/reports/FinanceReportDocument'),
  ]);
  const element = createElement(FinanceReportDocument, { layout: buildReportLayout(dataset) });
  return pdf(element as Parameters<typeof pdf>[0]).toBlob();
}
