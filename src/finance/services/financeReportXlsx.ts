import type { Row, Worksheet } from 'exceljs';
import { FinanceMonthlyReportDataset, FinanceReportTotals } from '../types';
import { AMOUNT_HEADERS, buildReportLayout } from './financeReportLayout';

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MONEY_FORMAT = '"$"#,##0.00;[Red]-"$"#,##0.00';
const STEEL = 'FF16222D';
const CYAN = 'FF0095D9';
const MIST = 'FFEEF2F5';

const paint = (row: Row, columns: number, argb: string, white = false) => {
  for (let index = 1; index <= columns; index++) {
    const cell = row.getCell(index);
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
    cell.font = { bold: true, ...(white ? { color: { argb: 'FFFFFFFF' } } : {}) };
  }
};

// Valores estáticos del dataset: los totales no dependen de que Excel recalcule.
const amounts = (totals: FinanceReportTotals) => [totals.costCents / 100, totals.vatCents / 100, totals.totalCents / 100];

const formatMoneyColumns = (sheet: Worksheet, first: number) => {
  for (let index = first; index < first + 3; index++) {
    sheet.getColumn(index).numFmt = MONEY_FORMAT;
    sheet.getColumn(index).width = 18;
  }
};

export async function buildFinanceReportWorkbook(dataset: FinanceMonthlyReportDataset) {
  const module = await import('exceljs');
  const ExcelJS = (module as any).default || module;
  const layout = buildReportLayout(dataset);
  const workbook = new ExcelJS.Workbook() as import('exceljs').Workbook;
  workbook.created = new Date(dataset.generatedAt);

  const summary = workbook.addWorksheet('Resumen', { pageSetup: { orientation: 'landscape', fitToPage: true, fitToHeight: 0 } });
  summary.getColumn(1).width = 46;
  formatMoneyColumns(summary, 2);
  const title = summary.addRow(['REPORTE FINANCIERO']);
  paint(title, 4, STEEL, true);
  [
    ['Alcance', layout.title],
    ['Periodo', layout.period],
    ['Generado', layout.generatedAt],
    ['Moneda', layout.currency],
  ].forEach(values => summary.addRow(values));
  summary.addRow([]);
  paint(summary.addRow(['Concepto', ...AMOUNT_HEADERS]), 4, CYAN, true);
  layout.summary.forEach(line => {
    const row = summary.addRow([line.label, ...amounts(line.totals)]);
    if (line.strong) paint(row, 4, MIST);
  });
  if (layout.balanceCents !== undefined) {
    paint(summary.addRow(['Saldo del mes (sin IVA propio)', null, null, layout.balanceCents / 100]), 4, STEEL, true);
  }
  layout.sections.forEach(section => {
    if (section.categories.length === 0) return;
    summary.addRow([]);
    paint(summary.addRow([`Categorías · ${section.label}`, ...AMOUNT_HEADERS]), 4, CYAN, true);
    section.categories.forEach(category => summary.addRow([category.label, ...amounts(category.totals)]));
  });
  summary.addRow([]);
  paint(summary.addRow(['Desglose de IVA y notas']), 4, MIST);
  const noteLines = [
    ...layout.sections.map(section =>
      `${section.label}: ${section.basisNote}${section.omitted ? '. Detalle omitido' : ''}`),
    ...layout.notes,
  ];
  noteLines.forEach(note => {
    const row = summary.addRow([note]);
    summary.mergeCells(row.number, 1, row.number, 4);
    row.getCell(1).alignment = { wrapText: true, vertical: 'top' };
    row.height = Math.max(15, Math.ceil(note.length / 95) * 15);
  });

  if (dataset.include.detailRows) {
    const detail = workbook.addWorksheet('Detalle', { views: [{ state: 'frozen', ySplit: 1 }] });
    const headers = ['Fuente', ...layout.columns.map(column => column.label), ...AMOUNT_HEADERS];
    paint(detail.addRow(headers), headers.length, STEEL, true);
    layout.columns.forEach((column, index) => {
      detail.getColumn(index + 2).width = column.key === 'label' || column.key === 'party' ? 38 : 20;
    });
    detail.getColumn(1).width = 24;
    formatMoneyColumns(detail, layout.columns.length + 2);
    layout.sections.forEach(section => section.rows.forEach(row => {
      detail.addRow([section.label, ...row.cells, ...amounts(row.totals)]);
    }));
    detail.autoFilter = { from: { row: 1, column: 1 }, to: { row: detail.rowCount, column: headers.length } };
  }

  return workbook;
}

export async function generateFinanceReportXlsx(dataset: FinanceMonthlyReportDataset): Promise<Blob> {
  const workbook = await buildFinanceReportWorkbook(dataset);
  return new Blob([await workbook.xlsx.writeBuffer()], { type: XLSX_MIME });
}
