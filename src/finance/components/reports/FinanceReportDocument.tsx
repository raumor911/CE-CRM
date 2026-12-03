import React from 'react';
import { Document, Image, Page, StyleSheet, Text, View } from '@react-pdf/renderer';
// Importar assetUrl desde el cotizador registra también sus fuentes Barlow; su documento no se modifica.
import { assetUrl } from '../../../components/quotes/QuoteDocument';
import { QuoteIssuer } from '../../../config/quoteDefaults';
import { AMOUNT_HEADERS, formatReportMoney, FinanceReportLayout, ReportTextColumnKey } from '../../services/financeReportLayout';
import { FinanceReportTotals } from '../../types';

const C = {
  steel: '#16222d', cyan: '#0095d9', mist: '#eef2f5', line: '#d3dae0', text: '#1a2530', muted: '#5a6875', onDark: '#c4d0da',
};

const WIDTHS: Record<ReportTextColumnKey, number> = {
  label: 2.6, party: 2, date: 0.95, category: 1.4, status: 1.15, origin: 1.5, basis: 0.9,
};

const s = StyleSheet.create({
  page: { fontFamily: 'Barlow', fontSize: 8.5, color: C.text, paddingTop: 30, paddingBottom: 52, paddingHorizontal: 34 },
  band: { position: 'absolute', top: 0, left: 0, right: 0, height: 14, backgroundColor: C.steel, borderBottomWidth: 2.5, borderBottomColor: C.cyan },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', borderBottomWidth: 1.5, borderBottomColor: C.steel, paddingBottom: 8 },
  kicker: { fontFamily: 'BarlowCondensed', fontWeight: 600, fontSize: 11, letterSpacing: 1.4, color: C.cyan },
  h1: { fontFamily: 'BarlowCondensed', fontWeight: 700, fontSize: 25, lineHeight: 1.05, color: C.steel },
  meta: { color: C.muted, marginTop: 4 },
  logo: { width: 112, height: 40, objectFit: 'contain' },
  section: { marginTop: 13 },
  sectionHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 5 },
  sectionTitle: { fontFamily: 'BarlowCondensed', fontWeight: 600, fontSize: 14, lineHeight: 1.2, color: C.steel },
  small: { fontSize: 7.5, color: C.muted },
  th: { flexDirection: 'row', backgroundColor: C.steel, color: '#ffffff', paddingVertical: 4, paddingHorizontal: 4, fontSize: 7.5, fontWeight: 600 },
  tr: { flexDirection: 'row', paddingVertical: 3.5, paddingHorizontal: 4, borderBottomWidth: 0.6, borderBottomColor: C.line },
  total: { flexDirection: 'row', paddingVertical: 4, paddingHorizontal: 4, backgroundColor: C.mist, fontWeight: 600 },
  cell: { paddingRight: 5 },
  money: { width: 74, textAlign: 'right' },
  panel: { marginTop: 15, backgroundColor: C.steel, color: '#ffffff', padding: 10 },
  panelRow: { flexDirection: 'row', paddingVertical: 2 },
  panelHead: { flexDirection: 'row', color: C.onDark, fontSize: 7.5, paddingBottom: 3 },
  panelStrong: { borderTopWidth: 0.75, borderTopColor: '#3b4d5c', fontWeight: 600 },
  balance: { marginTop: 8, marginHorizontal: -10, marginBottom: -10, paddingHorizontal: 10, paddingVertical: 8, backgroundColor: C.cyan, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end' },
  balanceValue: { fontFamily: 'BarlowCondensed', fontWeight: 700, fontSize: 21, lineHeight: 1 },
  notes: { marginTop: 11, padding: 8, backgroundColor: C.mist, fontSize: 7.8 },
  footer: { position: 'absolute', left: 34, right: 34, bottom: 18, borderTopWidth: 0.75, borderTopColor: C.line, paddingTop: 6, flexDirection: 'row', justifyContent: 'space-between', fontSize: 7.5, color: C.muted },
});

const Amounts: React.FC<{ totals: FinanceReportTotals }> = ({ totals }) => (
  <>
    <Text style={s.money}>{formatReportMoney(totals.costCents)}</Text>
    <Text style={s.money}>{formatReportMoney(totals.vatCents)}</Text>
    <Text style={s.money}>{formatReportMoney(totals.totalCents)}</Text>
  </>
);

const Section: React.FC<{ section: FinanceReportLayout['sections'][number]; columns: FinanceReportLayout['columns'] }> = ({ section, columns }) => {
  const flex = (key: ReportTextColumnKey) => ({ flex: WIDTHS[key] });
  return (
    <View style={s.section}>
      <View style={s.sectionHead} wrap={false} minPresenceAhead={60}>
        <Text style={s.sectionTitle}>{section.label}</Text>
        <Text style={s.small}>{section.basisNote}</Text>
      </View>
      {/* La tabla va en su propio contenedor para que el encabezado fijo no se repita sobre las categorías. */}
      <View>
        {/* fixed: el encabezado se repite si la tabla continúa en otra página. */}
        <View style={s.th} fixed>
          {section.rows.length > 0
            ? columns.map(column => <Text key={column.key} style={[s.cell, flex(column.key)]}>{column.label}</Text>)
            : <Text style={{ flex: 1 }}>{section.label}</Text>}
          {AMOUNT_HEADERS.map(header => <Text key={header} style={s.money}>{header}</Text>)}
        </View>
        {section.rows.map((row, index) => (
          <View key={index} style={s.tr} wrap={false}>
            {row.cells.map((cell, i) => <Text key={columns[i].key} style={[s.cell, flex(columns[i].key)]}>{cell}</Text>)}
            <Amounts totals={row.totals} />
          </View>
        ))}
        {section.omitted ? (
          <View style={s.tr}><Text style={[s.small, { flex: 1 }]}>Detalle omitido; el importe se incluye en el total.</Text></View>
        ) : null}
        <View style={s.total} wrap={false}>
          <Text style={{ flex: 1 }}>Total {section.label.toLowerCase()}</Text>
          <Amounts totals={section.totals} />
        </View>
      </View>
      {section.categories.length > 0 ? (
        <View style={{ marginTop: 5 }} wrap={section.categories.length > 12}>
          <Text style={s.small}>Desglose por categoría</Text>
          {section.categories.map(category => (
            <View key={category.label} style={s.tr} wrap={false}>
              <Text style={{ flex: 1 }}>{category.label}</Text>
              <Amounts totals={category.totals} />
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
};

export const FinanceReportDocument: React.FC<{ layout: FinanceReportLayout }> = ({ layout }) => (
  <Document title={`Reporte financiero · ${layout.title} · ${layout.period}`} author={QuoteIssuer.companyName} subject="Reporte financiero administrativo">
    <Page size="LETTER" orientation="landscape" style={s.page}>
      <View style={s.band} fixed />
      <View style={s.head}>
        <View>
          <Text style={s.kicker}>REPORTE FINANCIERO</Text>
          <Text style={s.h1}>{layout.title}</Text>
          <Text style={s.meta}>{layout.period} · {layout.currency} · Generado {layout.generatedAt}</Text>
        </View>
        <Image src={assetUrl(QuoteIssuer.logoPath)} style={s.logo} />
      </View>

      {layout.sections.map(section => <Section key={section.label} section={section} columns={layout.columns} />)}

      <View style={s.panel} wrap={false}>
        <View style={s.panelHead}>
          <Text style={{ flex: 1 }}>Resumen</Text>
          {AMOUNT_HEADERS.map(header => <Text key={header} style={s.money}>{header}</Text>)}
        </View>
        {layout.summary.map(line => (
          <View key={line.label} style={line.strong ? [s.panelRow, s.panelStrong] : s.panelRow}>
            <Text style={{ flex: 1 }}>{line.label}</Text>
            <Amounts totals={line.totals} />
          </View>
        ))}
        {layout.balanceCents !== undefined ? (
          <View style={s.balance}>
            <Text style={{ fontWeight: 600 }}>Saldo del mes (ingresos − egresos; sin IVA propio)</Text>
            <Text style={s.balanceValue}>{formatReportMoney(layout.balanceCents)}</Text>
          </View>
        ) : null}
      </View>

      <View style={s.notes} wrap={false}>
        {layout.notes.map(note => <Text key={note}>• {note}</Text>)}
      </View>

      <View style={s.footer} fixed>
        <Text>{QuoteIssuer.companyName} · IVA exacto solo donde la fuente lo guarda; el resto es estimado. No es CFDI.</Text>
        <Text render={({ pageNumber, totalPages }) => `Página ${pageNumber} de ${totalPages}`} />
      </View>
    </Page>
  </Document>
);
