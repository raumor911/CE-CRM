import React from 'react';
import { Document, Font, Image, Page, Rect, StyleSheet, Svg, Text, View } from '@react-pdf/renderer';
import { QuoteIssuer } from '../../config/quoteDefaults';
import { amountToSpanishWords, formatIsoDate } from '../../lib/quoteMath';
import { formatCents, formatDecimal, formatRate, splitByPercent, taxCents } from '../money';
import type { VersionItem, VersionJson } from '../types';

/**
 * Propuesta de proyecto PMO. Misma identidad que la cotización comercial (QuoteDocument): Barlow, acero y cian, franja
 * corrugada y placa de folio. Las fuentes se registran con otro nombre para no interferir con el documento comercial.
 */
let fontsFor: string | null = null;
export function registerPmoFonts(resolve: (path: string) => string) {
  const key = resolve('/fonts/Barlow-Regular.ttf');
  if (fontsFor === key) return;
  fontsFor = key;
  Font.register({ family: 'PmoBarlow', fonts: [
    { src: resolve('/fonts/Barlow-Regular.ttf'), fontWeight: 400 },
    { src: resolve('/fonts/Barlow-Medium.ttf'), fontWeight: 500 },
    { src: resolve('/fonts/Barlow-SemiBold.ttf'), fontWeight: 600 },
  ] });
  Font.register({ family: 'PmoBarlowCondensed', fonts: [
    { src: resolve('/fonts/BarlowCondensed-SemiBold.ttf'), fontWeight: 600 },
    { src: resolve('/fonts/BarlowCondensed-Bold.ttf'), fontWeight: 700 },
  ] });
  Font.registerHyphenationCallback(word => [word]);
}

const C = { steel: '#16222d', steel2: '#2b3c4a', cyan: '#0095d9', mist: '#eef2f5', line: '#d3dae0', text: '#1a2530', muted: '#5a6875', onDark: '#c4d0da' };
const TOP = 66;

const s = StyleSheet.create({
  page: { fontFamily: 'PmoBarlow', fontSize: 8.6, color: C.text, paddingTop: TOP, paddingBottom: 66, paddingHorizontal: 40, lineHeight: 1.35 },
  muted: { color: C.muted },
  small: { fontSize: 7.6, color: C.muted },
  semi: { fontWeight: 600 },
  running: { position: 'absolute', top: 24, left: 40, right: 40, flexDirection: 'row', justifyContent: 'space-between', fontSize: 7.6, color: C.muted },
  colsFixed: { position: 'absolute', top: 46, left: 40, right: 40, flexDirection: 'row' },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  plate: { flexDirection: 'row', borderWidth: 1.2, borderColor: C.steel },
  plateCell: { paddingHorizontal: 9, paddingTop: 3, paddingBottom: 4 },
  plateValue: { fontFamily: 'PmoBarlowCondensed', fontWeight: 700, fontSize: 19, letterSpacing: 1.4, color: C.steel, lineHeight: 1.05 },
  titleRow: { marginTop: 12, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', borderBottomWidth: 0.75, borderBottomColor: C.line, paddingBottom: 7 },
  h1: { fontFamily: 'PmoBarlowCondensed', fontWeight: 600, fontSize: 28, lineHeight: 1, color: C.steel },
  dateBox: { marginLeft: 18, alignItems: 'flex-end' },
  dateValue: { fontWeight: 600, fontSize: 9.5 },
  parties: { flexDirection: 'row', marginTop: 9 },
  party: { flex: 1, paddingRight: 10 },
  sectionTitle: { fontFamily: 'PmoBarlowCondensed', fontWeight: 600, fontSize: 10.5, letterSpacing: 0.4, color: C.cyan, marginBottom: 2 },
  who: { fontWeight: 600, fontSize: 10 },
  scope: { marginTop: 9, padding: 8, backgroundColor: C.mist, fontSize: 8, color: '#35424e', lineHeight: 1.45 },
  th: { flexDirection: 'row', marginTop: 12, borderBottomWidth: 1.2, borderBottomColor: C.steel, paddingBottom: 3 },
  chapter: { flexDirection: 'row', marginTop: 7, paddingTop: 4, paddingBottom: 2, borderBottomWidth: 0.75, borderBottomColor: C.cyan },
  chapterText: { fontFamily: 'PmoBarlowCondensed', fontWeight: 600, fontSize: 10, letterSpacing: 0.5, color: C.cyan },
  tr: { flexDirection: 'row', paddingVertical: 4, borderBottomWidth: 0.5, borderBottomColor: C.line },
  cKey: { width: 44 },
  cDesc: { flex: 1, paddingRight: 8 },
  cUnit: { width: 50 },
  cQty: { width: 36, textAlign: 'right' },
  cPrice: { width: 74, textAlign: 'right' },
  cAmt: { width: 78, textAlign: 'right' },
  sumRow: { flexDirection: 'row', marginTop: 12 },
  sumLeft: { flex: 1, paddingRight: 18 },
  words: { fontWeight: 500, fontSize: 9.5, marginTop: 1, lineHeight: 1.3 },
  payRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 2, borderBottomWidth: 0.5, borderBottomColor: C.line },
  panel: { width: 214, backgroundColor: C.steel, paddingHorizontal: 12, paddingTop: 9, paddingBottom: 10 },
  panelRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 2 },
  panelLabel: { color: C.onDark },
  panelValue: { color: '#ffffff' },
  panelNote: { color: '#93a5b4', fontSize: 6.8, marginTop: -1, marginBottom: 2 },
  panelTotal: { marginTop: 5, paddingTop: 6, borderTopWidth: 1.2, borderTopColor: C.cyan, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end' },
  panelBig: { fontFamily: 'PmoBarlowCondensed', fontWeight: 700, fontSize: 22, color: '#ffffff', lineHeight: 1 },
  term: { flexDirection: 'row', marginBottom: 2.5, fontSize: 7.9, color: '#35424e', lineHeight: 1.4 },
  bullet: { width: 9, color: C.cyan },
  footer: { position: 'absolute', left: 40, right: 40, bottom: 18, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', borderTopWidth: 0.75, borderTopColor: C.line, paddingTop: 7, fontSize: 7.6, color: C.muted, lineHeight: 1.4 },
});

const Rib: React.FC<{ bottom?: boolean }> = ({ bottom }) => {
  const W = 612;
  const h = bottom ? 8 : 14;
  const ribs = Array.from({ length: Math.ceil(W / 6.75) }, (_, i) => i);
  return (
    <Svg width={W} height={h + 2} fixed style={bottom ? { position: 'absolute', bottom: 0, left: 0 } : { position: 'absolute', top: 0, left: 0 }}>
      <Rect x={0} y={bottom ? 2 : 0} width={W} height={h} fill={C.steel} />
      {ribs.map(i => <Rect key={i} x={i * 6.75 + 3.75} y={bottom ? 2 : 0} width={1.5} height={h} fill={C.steel2} />)}
      <Rect x={0} y={bottom ? 0 : h} width={W} height={2} fill={C.cyan} />
    </Svg>
  );
};

const big = (v: unknown) => (v == null || v === '' ? null : BigInt(String(v)));
const COLS: Array<[string, (typeof s)[keyof typeof s]]> = [
  ['Clave', s.cKey], ['Descripción', s.cDesc], ['Unidad', s.cUnit], ['Cant.', s.cQty], ['P. unitario', s.cPrice], ['Importe', s.cAmt],
];
const Cols: React.FC = () => <>{COLS.map(([label, style]) => <Text key={label} style={[s.small, style]}>{label}</Text>)}</>;

const ItemRow: React.FC<{ it: VersionItem }> = ({ it }) => (
  <View style={s.tr}>
    <Text style={[s.cKey, s.small, { color: C.text }]}>{it.item_key ?? ''}</Text>
    <Text style={s.cDesc}>{it.description}</Text>
    <Text style={s.cUnit}>{it.is_global ? 'Global' : it.unit ?? ''}</Text>
    <Text style={s.cQty}>{it.is_global ? '—' : formatDecimal(it.quantity as string)}</Text>
    <Text style={s.cPrice}>{it.is_global || it.unit_price == null ? '—' : `$${formatDecimal(String(it.unit_price))}`}</Text>
    <Text style={[s.cAmt, s.semi]}>{formatCents(big(it.approved_amount_cents))}</Text>
  </View>
);

export interface PmoDocProps { version: VersionJson; draft?: boolean; resolveAsset: (path: string) => string }

export const PmoQuoteDocument: React.FC<PmoDocProps> = ({ version: v, draft, resolveAsset }) => {
  const items = v.items.filter(i => i.status === 'incluida').sort((a, b) => a.position - b.position);
  const folio = v.folio ?? 'por asignar al emitir';
  const rev = v.revision ?? null;
  // Sin tasa de IVA confirmada el servidor no calcula IVA ni total (no se aplica 16 % por omisión). En la vista previa
  // del borrador se muestra un total provisional con la tasa impresa en la estimación, marcado como sin confirmar;
  // si no hay tasa impresa, «Pendiente». Nunca se imprime un total en cero que no existe.
  const subtotal = big(v.approved_subtotal_cents);
  const printedRate = v.printed?.tax_rate ? String(v.printed.tax_rate) : null;
  const provisional = big(v.total_cents) == null && draft && subtotal != null && printedRate
    ? (() => { const tax = taxCents(subtotal, printedRate); return { tax, total: subtotal + tax, rate: printedRate }; })()
    : null;
  const total = big(v.total_cents) ?? provisional?.total ?? null;
  const tax = big(v.tax_cents) ?? provisional?.tax ?? null;
  const PENDING = 'Pendiente';
  const payments = (v.payments ?? []).filter(p => p.pct);
  const parts = payments.length && total != null ? splitByPercent(total, payments.map(p => String(p.pct))) : [];
  const date = v.issue_date ? formatIsoDate(v.issue_date) : '';
  const stamp = v.issued_at ? new Date(v.issued_at) : new Date(v.updated_at);
  const rows: React.ReactNode[] = [];
  let chapter: string | null | undefined;
  for (const it of items) {
    if (it.chapter !== chapter) {
      chapter = it.chapter;
      if (chapter) {
        // El capítulo nunca queda solo al pie: viaja junto con su primera partida.
        rows.push(
          <View key={`c${it.id}`} wrap={false}>
            <View style={s.chapter}><Text style={s.chapterText}>{chapter}</Text></View>
            <ItemRow it={it} />
          </View>,
        );
        continue;
      }
    }
    rows.push(<ItemRow key={it.id} it={it} />);
  }
  const exclusions = v.conditions?.exclusions ?? [];
  const notes = (v.notes ?? []).filter(n => !exclusions.includes(n) && !/condiciones de pago|v[aá]lida por|tiempo de entrega/i.test(n));

  return (
    <Document title={`Propuesta de proyecto ${folio}${rev ? ` R${rev}` : ''}`} author={QuoteIssuer.companyName}
      subject="Propuesta de proyecto" creator="Catalyst · Cotizaciones PMO" producer="Catalyst" creationDate={stamp} modificationDate={stamp}>
      <Page size="LETTER" style={s.page}>
        <Rib />
        <View style={s.running} fixed>
          <Text>{QuoteIssuer.companyName} · Propuesta de proyecto{v.project?.name ? ` · ${v.project.name}` : ''}</Text>
          <Text render={({ pageNumber, totalPages }) => `${draft ? 'BORRADOR · ' : ''}Folio ${folio}${rev ? ` · Rev. ${rev}` : ''} · Página ${pageNumber} de ${totalPages}`} />
        </View>
        {/* Columnas repetidas desde la página 2. Textos fijos con render de cadena: un View fijo con render de elementos
            rompe la maquetación de react-pdf en documentos largos (medido con 400 partidas). */}
        <View style={s.colsFixed} fixed>
          {COLS.map(([label, style]) => (
            <Text key={label} style={[s.small, style]} render={({ pageNumber }) => (pageNumber > 1 ? label : '')} />
          ))}
        </View>

        <View style={s.head}>
          <Image src={resolveAsset(QuoteIssuer.logoPath)} style={{ width: 122, height: 44, objectFit: 'contain' }} />
          <View style={s.plate}>
            <View style={s.plateCell}>
              <Text style={s.small}>{rev && rev > 1 ? `Folio · Rev. ${rev}` : 'Folio'}</Text>
              <Text style={s.plateValue}>{draft ? 'BORRADOR' : folio}</Text>
            </View>
            <View style={[s.plateCell, { backgroundColor: C.steel }]}>
              <Text style={[s.small, { color: '#b9c7d2' }]}>Tipo</Text>
              <Text style={[s.plateValue, { color: '#ffffff', letterSpacing: 0.6 }]}>Proyecto</Text>
            </View>
          </View>
        </View>
        <View style={s.titleRow}>
          <Text style={s.h1}>Propuesta de proyecto</Text>
          <View style={{ flexDirection: 'row' }}>
            <View style={s.dateBox}><Text style={s.small}>Fecha</Text><Text style={s.dateValue}>{date}</Text></View>
            {v.conditions?.validity ? <View style={s.dateBox}><Text style={s.small}>Vigencia</Text><Text style={s.dateValue}>{v.conditions.validity.replace(/ a partir.*$/, '')}</Text></View> : null}
          </View>
        </View>
        <View style={s.parties}>
          <View style={s.party}>
            <Text style={s.sectionTitle}>Cliente</Text>
            <Text style={s.who}>{v.client?.name ?? ''}</Text>
            {v.client?.company ? <Text>{v.client.company}</Text> : null}
            {v.client?.email ? <Text style={s.muted}>{v.client.email}</Text> : null}
          </View>
          <View style={s.party}>
            <Text style={s.sectionTitle}>Proyecto</Text>
            <Text style={s.who}>{v.project?.name ?? ''}</Text>
          </View>
          <View style={s.party}>
            <Text style={s.sectionTitle}>Elaboró</Text>
            <Text style={s.who}>{v.architect?.name ?? ''}</Text>
            {v.architect?.email ? <Text style={s.muted}>{v.architect.email}</Text> : null}
          </View>
        </View>
        {v.scope ? <Text style={s.scope}><Text style={[s.semi, { color: C.text }]}>Alcance. </Text>{v.scope}</Text> : null}

        <View style={s.th}><Cols /></View>
        {rows}

        <View style={s.sumRow} wrap={false}>
          <View style={s.sumLeft}>
            <Text style={s.small}>Importe con letra</Text>
            <Text style={s.words}>{total != null ? amountToSpanishWords(Number(total) / 100) : 'Pendiente: falta confirmar la tasa de IVA.'}</Text>
            {payments.length ? (
              <View style={{ marginTop: 8 }}>
                <Text style={s.sectionTitle}>Condiciones de pago</Text>
                {payments.map((p, i) => (
                  <View key={i} style={s.payRow}>
                    <Text>{p.pct} % {p.label}</Text>
                    <Text style={s.semi}>{total != null ? formatCents(parts[i]) : PENDING}</Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
          <View style={s.panel}>
            {/* Solo subtotal, IVA y total: ni «Suma de partidas» ni el ajuste de conciliación (±0.01) se imprimen
                (decisiones de Raúl del 2026-12-08). Quedan en la versión, la bitácora y la revisión del arquitecto. */}
            <View style={s.panelRow}><Text style={s.panelLabel}>Subtotal</Text><Text style={s.panelValue}>{formatCents(big(v.approved_subtotal_cents))}</Text></View>
            <View style={s.panelRow}>
              <Text style={s.panelLabel}>{provisional ? `IVA ${formatRate(provisional.rate)} · sin confirmar` : `IVA ${formatRate(v.tax_rate)}`}</Text>
              <Text style={s.panelValue}>{tax != null ? formatCents(tax) : PENDING}</Text>
            </View>
            <View style={s.panelTotal}>
              <Text style={s.panelLabel}>{provisional ? 'Total provisional MXN' : 'Total MXN'}</Text>
              <Text style={s.panelBig}>{total != null ? formatCents(total) : PENDING}</Text>
            </View>
            {provisional ? <Text style={s.panelNote}>Calculado con la tasa impresa en la estimación. Se confirma en la revisión antes de emitir.</Text> : null}
          </View>
        </View>

        <View style={{ marginTop: 12 }} wrap={false}>
          <Text style={s.sectionTitle}>Condiciones</Text>
          {v.conditions?.delivery ? <View style={s.term}><Text style={s.bullet}>•</Text><Text style={{ flex: 1 }}>Tiempo de entrega: {v.conditions.delivery}.</Text></View> : null}
          {v.conditions?.validity ? <View style={s.term}><Text style={s.bullet}>•</Text><Text style={{ flex: 1 }}>Vigencia: {v.conditions.validity}.</Text></View> : null}
          {exclusions.map((e, i) => <View key={`e${i}`} style={s.term}><Text style={s.bullet}>•</Text><Text style={{ flex: 1 }}>{e}</Text></View>)}
          {notes.map((n, i) => <View key={`n${i}`} style={s.term}><Text style={s.bullet}>•</Text><Text style={{ flex: 1 }}>{n}</Text></View>)}
        </View>

        <View style={s.footer} fixed>
          <View>
            <Text>{QuoteIssuer.address}</Text>
          </View>
          <View style={{ alignItems: 'flex-end' }}>
            <Text>Tel. {QuoteIssuer.phone}</Text>
            <Text>{QuoteIssuer.hours}</Text>
            <Text>RFC {QuoteIssuer.rfc}</Text>
          </View>
        </View>
        <Rib bottom />
      </Page>
    </Document>
  );
};
