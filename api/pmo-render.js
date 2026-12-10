// @ts-nocheck
// GENERADO por scripts/build-api.mjs desde server/pmo-render.ts. No editar a mano: npm run build:api

var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/config/quoteDefaults.ts
var QuoteIssuer;
var init_quoteDefaults = __esm({
  "src/config/quoteDefaults.ts"() {
    QuoteIssuer = {
      companyName: "Creativos Espacios",
      rfc: "ICE130415IUA",
      address: "Av. del \xC1rbol 104, Col. Lomas de San Lorenzo, C.P. 09780, Iztapalapa, CDMX",
      phone: "55 54 26 99 41",
      hours: "Lunes a viernes, 9:00 a 18:00 h",
      /** Para cambiar el logo, reemplaza este archivo (o apunta la ruta a otro) sin tocar el diseño del PDF. */
      logoPath: "/media/branding/creativos-espacios-logo.jpg"
    };
  }
});

// src/lib/quoteMath.ts
function formatIsoDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("T")[0].split("-");
  return `${d}/${m}/${y}`;
}
function below100(n) {
  if (n < 30) return UNITS[n];
  const t = Math.floor(n / 10);
  const u = n % 10;
  return u === 0 ? TENS[t] : `${TENS[t]} y ${UNITS[u]}`;
}
function below1000(n) {
  if (n === 100) return "cien";
  const h = Math.floor(n / 100);
  const rest = n % 100;
  const parts = [];
  if (h > 0) parts.push(HUNDREDS[h]);
  if (rest > 0) parts.push(below100(rest));
  return parts.join(" ");
}
function apocope(words) {
  return words.replace(/veintiuno$/, "veinti\xFAn").replace(/uno$/, "un");
}
function integerToSpanish(n) {
  if (!Number.isInteger(n) || n < 0 || n >= 1e9) throw new RangeError("Importe fuera de rango");
  if (n === 0) return "cero";
  const millions = Math.floor(n / 1e6);
  const thousands = Math.floor(n % 1e6 / 1e3);
  const rest = n % 1e3;
  const parts = [];
  if (millions > 0) parts.push(millions === 1 ? "un mill\xF3n" : `${apocope(below1000(millions))} millones`);
  if (thousands > 0) parts.push(thousands === 1 ? "mil" : `${apocope(below1000(thousands))} mil`);
  if (rest > 0) parts.push(below1000(rest));
  return parts.join(" ");
}
function amountToSpanishWords(amount) {
  const cents = toCents(amount);
  const pesos = Math.floor(cents / 100);
  const centavos = String(cents % 100).padStart(2, "0");
  const body = integerToSpanish(pesos);
  const exactMillion = pesos > 0 && pesos % 1e6 === 0;
  const words = pesos === 1 ? "un peso" : `${exactMillion ? body : apocope(body)}${exactMillion ? " de" : ""} pesos`;
  const sentence = words.charAt(0).toUpperCase() + words.slice(1);
  return `${sentence} ${centavos}/100 M.N.`;
}
var toCents, UNITS, TENS, HUNDREDS;
var init_quoteMath = __esm({
  "src/lib/quoteMath.ts"() {
    toCents = (amount) => Math.round((amount + Number.EPSILON) * 100);
    UNITS = [
      "cero",
      "uno",
      "dos",
      "tres",
      "cuatro",
      "cinco",
      "seis",
      "siete",
      "ocho",
      "nueve",
      "diez",
      "once",
      "doce",
      "trece",
      "catorce",
      "quince",
      "diecis\xE9is",
      "diecisiete",
      "dieciocho",
      "diecinueve",
      "veinte",
      "veintiuno",
      "veintid\xF3s",
      "veintitr\xE9s",
      "veinticuatro",
      "veinticinco",
      "veintis\xE9is",
      "veintisiete",
      "veintiocho",
      "veintinueve"
    ];
    TENS = ["", "", "", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"];
    HUNDREDS = [
      "",
      "ciento",
      "doscientos",
      "trescientos",
      "cuatrocientos",
      "quinientos",
      "seiscientos",
      "setecientos",
      "ochocientos",
      "novecientos"
    ];
  }
});

// src/pmo/money.ts
function divRound(num, den) {
  const neg = num < 0n !== den < 0n;
  const a = num < 0n ? -num : num;
  const b = den < 0n ? -den : den;
  const q = (a * 2n + b) / (b * 2n);
  return neg ? -q : q;
}
function taxCents(subtotalCents, rate) {
  const r = scaled(rate);
  return divRound(subtotalCents * r.n, 10n ** BigInt(r.scale));
}
function formatCents(c, opts2 = {}) {
  if (c == null || c === "") return "\u2014";
  const v = BigInt(c);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const int = (a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const body = `$${int}.${(a % 100n).toString().padStart(2, "0")}`;
  return neg ? `\u2212${body}` : opts2.sign && v > 0n ? `+${body}` : body;
}
function formatDecimal(v) {
  if (v == null || v === "") return "\u2014";
  const s2 = String(v);
  const [i, f] = s2.split(".");
  const int = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (f ?? "").replace(/0+$/, "");
  return frac.length ? `${int}.${frac.length < 2 ? frac.padEnd(2, "0") : frac}` : `${int}.00`;
}
function splitByPercent(totalCents, pcts) {
  let rest = totalCents;
  return pcts.map((p, i) => {
    if (i === pcts.length - 1) return rest;
    const part = divRound(totalCents * scaled(p).n, 100n * 10n ** BigInt(scaled(p).scale));
    rest -= part;
    return part;
  });
}
var scaled, formatRate;
var init_money = __esm({
  "src/pmo/money.ts"() {
    scaled = (v) => {
      const [i, f = ""] = v.split(".");
      return { n: BigInt(i + f), scale: f.length };
    };
    formatRate = (rate) => {
      if (rate == null || rate === "") return "\u2014";
      const pct = Number(rate) * 100;
      return `${Number.isInteger(pct) ? pct : pct.toFixed(2)} %`;
    };
  }
});

// src/pmo/pdf/PmoQuoteDocument.tsx
var PmoQuoteDocument_exports = {};
__export(PmoQuoteDocument_exports, {
  PmoQuoteDocument: () => PmoQuoteDocument,
  registerPmoFonts: () => registerPmoFonts
});
import { Document, Font, Image, Page, Rect, StyleSheet, Svg, Text, View } from "@react-pdf/renderer";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
function registerPmoFonts(resolve) {
  const key = resolve("/fonts/Barlow-Regular.ttf");
  if (fontsFor === key) return;
  fontsFor = key;
  Font.register({ family: "PmoBarlow", fonts: [
    { src: resolve("/fonts/Barlow-Regular.ttf"), fontWeight: 400 },
    { src: resolve("/fonts/Barlow-Medium.ttf"), fontWeight: 500 },
    { src: resolve("/fonts/Barlow-SemiBold.ttf"), fontWeight: 600 }
  ] });
  Font.register({ family: "PmoBarlowCondensed", fonts: [
    { src: resolve("/fonts/BarlowCondensed-SemiBold.ttf"), fontWeight: 600 },
    { src: resolve("/fonts/BarlowCondensed-Bold.ttf"), fontWeight: 700 }
  ] });
  Font.registerHyphenationCallback((word) => [word]);
}
var fontsFor, C, TOP, s, Rib, big, COLS, Cols, ItemRow, PmoQuoteDocument;
var init_PmoQuoteDocument = __esm({
  "src/pmo/pdf/PmoQuoteDocument.tsx"() {
    init_quoteDefaults();
    init_quoteMath();
    init_money();
    fontsFor = null;
    C = { steel: "#16222d", steel2: "#2b3c4a", cyan: "#0095d9", mist: "#eef2f5", line: "#d3dae0", text: "#1a2530", muted: "#5a6875", onDark: "#c4d0da" };
    TOP = 66;
    s = StyleSheet.create({
      page: { fontFamily: "PmoBarlow", fontSize: 8.6, color: C.text, paddingTop: TOP, paddingBottom: 66, paddingHorizontal: 40, lineHeight: 1.35 },
      muted: { color: C.muted },
      small: { fontSize: 7.6, color: C.muted },
      semi: { fontWeight: 600 },
      running: { position: "absolute", top: 24, left: 40, right: 40, flexDirection: "row", justifyContent: "space-between", fontSize: 7.6, color: C.muted },
      colsFixed: { position: "absolute", top: 46, left: 40, right: 40, flexDirection: "row" },
      head: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start" },
      plate: { flexDirection: "row", borderWidth: 1.2, borderColor: C.steel },
      plateCell: { paddingHorizontal: 9, paddingTop: 3, paddingBottom: 4 },
      plateValue: { fontFamily: "PmoBarlowCondensed", fontWeight: 700, fontSize: 19, letterSpacing: 1.4, color: C.steel, lineHeight: 1.05 },
      titleRow: { marginTop: 12, flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end", borderBottomWidth: 0.75, borderBottomColor: C.line, paddingBottom: 7 },
      h1: { fontFamily: "PmoBarlowCondensed", fontWeight: 600, fontSize: 28, lineHeight: 1, color: C.steel },
      dateBox: { marginLeft: 18, alignItems: "flex-end" },
      dateValue: { fontWeight: 600, fontSize: 9.5 },
      parties: { flexDirection: "row", marginTop: 9 },
      party: { flex: 1, paddingRight: 10 },
      sectionTitle: { fontFamily: "PmoBarlowCondensed", fontWeight: 600, fontSize: 10.5, letterSpacing: 0.4, color: C.cyan, marginBottom: 2 },
      who: { fontWeight: 600, fontSize: 10 },
      scope: { marginTop: 9, padding: 8, backgroundColor: C.mist, fontSize: 8, color: "#35424e", lineHeight: 1.45 },
      th: { flexDirection: "row", marginTop: 12, borderBottomWidth: 1.2, borderBottomColor: C.steel, paddingBottom: 3 },
      chapter: { flexDirection: "row", marginTop: 7, paddingTop: 4, paddingBottom: 2, borderBottomWidth: 0.75, borderBottomColor: C.cyan },
      chapterText: { fontFamily: "PmoBarlowCondensed", fontWeight: 600, fontSize: 10, letterSpacing: 0.5, color: C.cyan },
      tr: { flexDirection: "row", paddingVertical: 4, borderBottomWidth: 0.5, borderBottomColor: C.line },
      cKey: { width: 44 },
      cDesc: { flex: 1, paddingRight: 8 },
      cUnit: { width: 50 },
      cQty: { width: 36, textAlign: "right" },
      cPrice: { width: 74, textAlign: "right" },
      cAmt: { width: 78, textAlign: "right" },
      sumRow: { flexDirection: "row", marginTop: 12 },
      sumLeft: { flex: 1, paddingRight: 18 },
      words: { fontWeight: 500, fontSize: 9.5, marginTop: 1, lineHeight: 1.3 },
      payRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 2, borderBottomWidth: 0.5, borderBottomColor: C.line },
      panel: { width: 214, backgroundColor: C.steel, paddingHorizontal: 12, paddingTop: 9, paddingBottom: 10 },
      panelRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 2 },
      panelLabel: { color: C.onDark },
      panelValue: { color: "#ffffff" },
      panelNote: { color: "#93a5b4", fontSize: 6.8, marginTop: -1, marginBottom: 2 },
      panelTotal: { marginTop: 5, paddingTop: 6, borderTopWidth: 1.2, borderTopColor: C.cyan, flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end" },
      panelBig: { fontFamily: "PmoBarlowCondensed", fontWeight: 700, fontSize: 22, color: "#ffffff", lineHeight: 1 },
      term: { flexDirection: "row", marginBottom: 2.5, fontSize: 7.9, color: "#35424e", lineHeight: 1.4 },
      bullet: { width: 9, color: C.cyan },
      footer: { position: "absolute", left: 40, right: 40, bottom: 18, flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end", borderTopWidth: 0.75, borderTopColor: C.line, paddingTop: 7, fontSize: 7.6, color: C.muted, lineHeight: 1.4 }
    });
    Rib = ({ bottom }) => {
      const W = 612;
      const h = bottom ? 8 : 14;
      const ribs = Array.from({ length: Math.ceil(W / 6.75) }, (_, i) => i);
      return /* @__PURE__ */ jsxs(Svg, { width: W, height: h + 2, fixed: true, style: bottom ? { position: "absolute", bottom: 0, left: 0 } : { position: "absolute", top: 0, left: 0 }, children: [
        /* @__PURE__ */ jsx(Rect, { x: 0, y: bottom ? 2 : 0, width: W, height: h, fill: C.steel }),
        ribs.map((i) => /* @__PURE__ */ jsx(Rect, { x: i * 6.75 + 3.75, y: bottom ? 2 : 0, width: 1.5, height: h, fill: C.steel2 }, i)),
        /* @__PURE__ */ jsx(Rect, { x: 0, y: bottom ? 0 : h, width: W, height: 2, fill: C.cyan })
      ] });
    };
    big = (v) => v == null || v === "" ? null : BigInt(String(v));
    COLS = [
      ["Clave", s.cKey],
      ["Descripci\xF3n", s.cDesc],
      ["Unidad", s.cUnit],
      ["Cant.", s.cQty],
      ["P. unitario", s.cPrice],
      ["Importe", s.cAmt]
    ];
    Cols = () => /* @__PURE__ */ jsx(Fragment, { children: COLS.map(([label, style]) => /* @__PURE__ */ jsx(Text, { style: [s.small, style], children: label }, label)) });
    ItemRow = ({ it }) => /* @__PURE__ */ jsxs(View, { style: s.tr, children: [
      /* @__PURE__ */ jsx(Text, { style: [s.cKey, s.small, { color: C.text }], children: it.item_key ?? "" }),
      /* @__PURE__ */ jsx(Text, { style: s.cDesc, children: it.description }),
      /* @__PURE__ */ jsx(Text, { style: s.cUnit, children: it.is_global ? "Global" : it.unit ?? "" }),
      /* @__PURE__ */ jsx(Text, { style: s.cQty, children: it.is_global ? "\u2014" : formatDecimal(it.quantity) }),
      /* @__PURE__ */ jsx(Text, { style: s.cPrice, children: it.is_global || it.unit_price == null ? "\u2014" : `$${formatDecimal(String(it.unit_price))}` }),
      /* @__PURE__ */ jsx(Text, { style: [s.cAmt, s.semi], children: formatCents(big(it.approved_amount_cents)) })
    ] });
    PmoQuoteDocument = ({ version: v, draft, resolveAsset }) => {
      const items = v.items.filter((i) => i.status === "incluida").sort((a, b) => a.position - b.position);
      const folio = v.folio ?? "por asignar al emitir";
      const rev = v.revision ?? null;
      const subtotal = big(v.approved_subtotal_cents);
      const printedRate = v.printed?.tax_rate ? String(v.printed.tax_rate) : null;
      const provisional = big(v.total_cents) == null && draft && subtotal != null && printedRate ? (() => {
        const tax2 = taxCents(subtotal, printedRate);
        return { tax: tax2, total: subtotal + tax2, rate: printedRate };
      })() : null;
      const total = big(v.total_cents) ?? provisional?.total ?? null;
      const tax = big(v.tax_cents) ?? provisional?.tax ?? null;
      const PENDING = "Pendiente";
      const payments = (v.payments ?? []).filter((p) => p.pct);
      const parts = payments.length && total != null ? splitByPercent(total, payments.map((p) => String(p.pct))) : [];
      const date = v.issue_date ? formatIsoDate(v.issue_date) : "";
      const stamp = v.issued_at ? new Date(v.issued_at) : new Date(v.updated_at);
      const rows = [];
      let chapter;
      for (const it of items) {
        if (it.chapter !== chapter) {
          chapter = it.chapter;
          if (chapter) {
            rows.push(
              /* @__PURE__ */ jsxs(View, { wrap: false, children: [
                /* @__PURE__ */ jsx(View, { style: s.chapter, children: /* @__PURE__ */ jsx(Text, { style: s.chapterText, children: chapter }) }),
                /* @__PURE__ */ jsx(ItemRow, { it })
              ] }, `c${it.id}`)
            );
            continue;
          }
        }
        rows.push(/* @__PURE__ */ jsx(ItemRow, { it }, it.id));
      }
      const exclusions = v.conditions?.exclusions ?? [];
      const notes = (v.notes ?? []).filter((n) => !exclusions.includes(n) && !/condiciones de pago|v[aá]lida por|tiempo de entrega/i.test(n));
      return /* @__PURE__ */ jsx(
        Document,
        {
          title: `Propuesta de proyecto ${folio}${rev ? ` R${rev}` : ""}`,
          author: QuoteIssuer.companyName,
          subject: "Propuesta de proyecto",
          creator: "Catalyst \xB7 Cotizaciones PMO",
          producer: "Catalyst",
          creationDate: stamp,
          modificationDate: stamp,
          children: /* @__PURE__ */ jsxs(Page, { size: "LETTER", style: s.page, children: [
            /* @__PURE__ */ jsx(Rib, {}),
            /* @__PURE__ */ jsxs(View, { style: s.running, fixed: true, children: [
              /* @__PURE__ */ jsxs(Text, { children: [
                QuoteIssuer.companyName,
                " \xB7 Propuesta de proyecto",
                v.project?.name ? ` \xB7 ${v.project.name}` : ""
              ] }),
              /* @__PURE__ */ jsx(Text, { render: ({ pageNumber, totalPages }) => `${draft ? "BORRADOR \xB7 " : ""}Folio ${folio}${rev ? ` \xB7 Rev. ${rev}` : ""} \xB7 P\xE1gina ${pageNumber} de ${totalPages}` })
            ] }),
            /* @__PURE__ */ jsx(View, { style: s.colsFixed, fixed: true, children: COLS.map(([label, style]) => /* @__PURE__ */ jsx(Text, { style: [s.small, style], render: ({ pageNumber }) => pageNumber > 1 ? label : "" }, label)) }),
            /* @__PURE__ */ jsxs(View, { style: s.head, children: [
              /* @__PURE__ */ jsx(Image, { src: resolveAsset(QuoteIssuer.logoPath), style: { width: 122, height: 44, objectFit: "contain" } }),
              /* @__PURE__ */ jsxs(View, { style: s.plate, children: [
                /* @__PURE__ */ jsxs(View, { style: s.plateCell, children: [
                  /* @__PURE__ */ jsx(Text, { style: s.small, children: rev && rev > 1 ? `Folio \xB7 Rev. ${rev}` : "Folio" }),
                  /* @__PURE__ */ jsx(Text, { style: s.plateValue, children: draft ? "BORRADOR" : folio })
                ] }),
                /* @__PURE__ */ jsxs(View, { style: [s.plateCell, { backgroundColor: C.steel }], children: [
                  /* @__PURE__ */ jsx(Text, { style: [s.small, { color: "#b9c7d2" }], children: "Tipo" }),
                  /* @__PURE__ */ jsx(Text, { style: [s.plateValue, { color: "#ffffff", letterSpacing: 0.6 }], children: "Proyecto" })
                ] })
              ] })
            ] }),
            /* @__PURE__ */ jsxs(View, { style: s.titleRow, children: [
              /* @__PURE__ */ jsx(Text, { style: s.h1, children: "Propuesta de proyecto" }),
              /* @__PURE__ */ jsxs(View, { style: { flexDirection: "row" }, children: [
                /* @__PURE__ */ jsxs(View, { style: s.dateBox, children: [
                  /* @__PURE__ */ jsx(Text, { style: s.small, children: "Fecha" }),
                  /* @__PURE__ */ jsx(Text, { style: s.dateValue, children: date })
                ] }),
                v.conditions?.validity ? /* @__PURE__ */ jsxs(View, { style: s.dateBox, children: [
                  /* @__PURE__ */ jsx(Text, { style: s.small, children: "Vigencia" }),
                  /* @__PURE__ */ jsx(Text, { style: s.dateValue, children: v.conditions.validity.replace(/ a partir.*$/, "") })
                ] }) : null
              ] })
            ] }),
            /* @__PURE__ */ jsxs(View, { style: s.parties, children: [
              /* @__PURE__ */ jsxs(View, { style: s.party, children: [
                /* @__PURE__ */ jsx(Text, { style: s.sectionTitle, children: "Cliente" }),
                /* @__PURE__ */ jsx(Text, { style: s.who, children: v.client?.name ?? "" }),
                v.client?.company ? /* @__PURE__ */ jsx(Text, { children: v.client.company }) : null,
                v.client?.email ? /* @__PURE__ */ jsx(Text, { style: s.muted, children: v.client.email }) : null
              ] }),
              /* @__PURE__ */ jsxs(View, { style: s.party, children: [
                /* @__PURE__ */ jsx(Text, { style: s.sectionTitle, children: "Proyecto" }),
                /* @__PURE__ */ jsx(Text, { style: s.who, children: v.project?.name ?? "" })
              ] }),
              /* @__PURE__ */ jsxs(View, { style: s.party, children: [
                /* @__PURE__ */ jsx(Text, { style: s.sectionTitle, children: "Elabor\xF3" }),
                /* @__PURE__ */ jsx(Text, { style: s.who, children: v.architect?.name ?? "" }),
                v.architect?.email ? /* @__PURE__ */ jsx(Text, { style: s.muted, children: v.architect.email }) : null
              ] })
            ] }),
            v.scope ? /* @__PURE__ */ jsxs(Text, { style: s.scope, children: [
              /* @__PURE__ */ jsx(Text, { style: [s.semi, { color: C.text }], children: "Alcance. " }),
              v.scope
            ] }) : null,
            /* @__PURE__ */ jsx(View, { style: s.th, children: /* @__PURE__ */ jsx(Cols, {}) }),
            rows,
            /* @__PURE__ */ jsxs(View, { style: s.sumRow, wrap: false, children: [
              /* @__PURE__ */ jsxs(View, { style: s.sumLeft, children: [
                /* @__PURE__ */ jsx(Text, { style: s.small, children: "Importe con letra" }),
                /* @__PURE__ */ jsx(Text, { style: s.words, children: total != null ? amountToSpanishWords(Number(total) / 100) : "Pendiente: falta confirmar la tasa de IVA." }),
                payments.length ? /* @__PURE__ */ jsxs(View, { style: { marginTop: 8 }, children: [
                  /* @__PURE__ */ jsx(Text, { style: s.sectionTitle, children: "Condiciones de pago" }),
                  payments.map((p, i) => /* @__PURE__ */ jsxs(View, { style: s.payRow, children: [
                    /* @__PURE__ */ jsxs(Text, { children: [
                      p.pct,
                      " % ",
                      p.label
                    ] }),
                    /* @__PURE__ */ jsx(Text, { style: s.semi, children: total != null ? formatCents(parts[i]) : PENDING })
                  ] }, i))
                ] }) : null
              ] }),
              /* @__PURE__ */ jsxs(View, { style: s.panel, children: [
                /* @__PURE__ */ jsxs(View, { style: s.panelRow, children: [
                  /* @__PURE__ */ jsx(Text, { style: s.panelLabel, children: "Subtotal" }),
                  /* @__PURE__ */ jsx(Text, { style: s.panelValue, children: formatCents(big(v.approved_subtotal_cents)) })
                ] }),
                /* @__PURE__ */ jsxs(View, { style: s.panelRow, children: [
                  /* @__PURE__ */ jsx(Text, { style: s.panelLabel, children: provisional ? `IVA ${formatRate(provisional.rate)} \xB7 sin confirmar` : `IVA ${formatRate(v.tax_rate)}` }),
                  /* @__PURE__ */ jsx(Text, { style: s.panelValue, children: tax != null ? formatCents(tax) : PENDING })
                ] }),
                /* @__PURE__ */ jsxs(View, { style: s.panelTotal, children: [
                  /* @__PURE__ */ jsx(Text, { style: s.panelLabel, children: provisional ? "Total provisional MXN" : "Total MXN" }),
                  /* @__PURE__ */ jsx(Text, { style: s.panelBig, children: total != null ? formatCents(total) : PENDING })
                ] }),
                provisional ? /* @__PURE__ */ jsx(Text, { style: s.panelNote, children: "Calculado con la tasa impresa en la estimaci\xF3n. Se confirma en la revisi\xF3n antes de emitir." }) : null
              ] })
            ] }),
            /* @__PURE__ */ jsxs(View, { style: { marginTop: 12 }, wrap: false, children: [
              /* @__PURE__ */ jsx(Text, { style: s.sectionTitle, children: "Condiciones" }),
              v.conditions?.delivery ? /* @__PURE__ */ jsxs(View, { style: s.term, children: [
                /* @__PURE__ */ jsx(Text, { style: s.bullet, children: "\u2022" }),
                /* @__PURE__ */ jsxs(Text, { style: { flex: 1 }, children: [
                  "Tiempo de entrega: ",
                  v.conditions.delivery,
                  "."
                ] })
              ] }) : null,
              v.conditions?.validity ? /* @__PURE__ */ jsxs(View, { style: s.term, children: [
                /* @__PURE__ */ jsx(Text, { style: s.bullet, children: "\u2022" }),
                /* @__PURE__ */ jsxs(Text, { style: { flex: 1 }, children: [
                  "Vigencia: ",
                  v.conditions.validity,
                  "."
                ] })
              ] }) : null,
              exclusions.map((e, i) => /* @__PURE__ */ jsxs(View, { style: s.term, children: [
                /* @__PURE__ */ jsx(Text, { style: s.bullet, children: "\u2022" }),
                /* @__PURE__ */ jsx(Text, { style: { flex: 1 }, children: e })
              ] }, `e${i}`)),
              notes.map((n, i) => /* @__PURE__ */ jsxs(View, { style: s.term, children: [
                /* @__PURE__ */ jsx(Text, { style: s.bullet, children: "\u2022" }),
                /* @__PURE__ */ jsx(Text, { style: { flex: 1 }, children: n })
              ] }, `n${i}`))
            ] }),
            /* @__PURE__ */ jsxs(View, { style: s.footer, fixed: true, children: [
              /* @__PURE__ */ jsx(View, { children: /* @__PURE__ */ jsx(Text, { children: QuoteIssuer.address }) }),
              /* @__PURE__ */ jsxs(View, { style: { alignItems: "flex-end" }, children: [
                /* @__PURE__ */ jsxs(Text, { children: [
                  "Tel. ",
                  QuoteIssuer.phone
                ] }),
                /* @__PURE__ */ jsx(Text, { children: QuoteIssuer.hours }),
                /* @__PURE__ */ jsxs(Text, { children: [
                  "RFC ",
                  QuoteIssuer.rfc
                ] })
              ] })
            ] }),
            /* @__PURE__ */ jsx(Rib, { bottom: true })
          ] })
        }
      );
    };
  }
});

// server/pmo-render.ts
import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

// src/pmo/pdfSource.ts
async function sha256Hex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", view);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// src/pmo/worker.ts
async function processNextJob(port, render, workerId, leaseSeconds = 600) {
  const claimed = await port.claim(workerId, leaseSeconds);
  if (!claimed) return { kind: "none" };
  const t0 = Date.now();
  const { job, version } = claimed;
  try {
    if (version.status !== "pdf_pendiente") throw new Error(`La versi\xF3n est\xE1 ${version.status}`);
    const pdf = await render(version);
    const sha = await sha256Hex(pdf);
    await port.recordOutput(job.id, workerId, sha, pdf.byteLength);
    await port.upload(job.output_path, pdf);
    await port.complete(job.id, workerId, sha, pdf.byteLength);
    return { kind: "done", versionId: version.id, folio: version.folio, sha256: sha, bytes: pdf.byteLength, ms: Date.now() - t0 };
  } catch (e) {
    const error = e.message ?? String(e);
    await port.fail(job.id, workerId, error).catch(() => {
    });
    return { kind: "failed", versionId: version.id, error };
  }
}

// src/pmo/renderEndpoint.ts
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
var NOT_CONFIGURED = "El generador de PDF no est\xE1 configurado en el servidor (falta SUPABASE_SERVICE_ROLE_KEY).";
async function handleRenderRequest(request, deps) {
  if (request.method !== "POST") return json(405, { error: "M\xE9todo no permitido." });
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return json(401, { error: "Inicia sesi\xF3n para generar el PDF." });
  let versionId;
  try {
    versionId = (await request.json())?.versionId;
  } catch {
    versionId = null;
  }
  if (typeof versionId !== "string" || !UUID.test(versionId)) return json(400, { error: "Versi\xF3n inv\xE1lida." });
  if (!deps.port) return json(503, { error: NOT_CONFIGURED });
  const access = await deps.authorize(token, versionId);
  if (access === "unauthenticated") return json(401, { error: "La sesi\xF3n expir\xF3. Vuelve a iniciar sesi\xF3n." });
  if (access === "not_found") return json(404, { error: "No hay emisi\xF3n pendiente para esta versi\xF3n." });
  const now = deps.now ?? Date.now;
  const budget = deps.budgetMs ?? 45e3;
  const maxJobs = deps.maxJobs ?? 10;
  const t0 = now();
  let processed = 0;
  while (processed < maxJobs && now() - t0 < budget) {
    const st = await deps.jobStatus(versionId);
    if (st !== "pendiente" && st !== "procesando") break;
    const r = await processNextJob(deps.port, deps.render, deps.workerId, deps.leaseSeconds ?? 330);
    if (r.kind === "none") break;
    processed += 1;
  }
  return json(200, { status: await deps.jobStatus(versionId), processed });
}

// src/pmo/workerSupabase.ts
var PMO_PDF_BUCKET = "pmo-quote-pdfs";
function supabaseWorkerPort(sb, bucket = PMO_PDF_BUCKET) {
  const call = async (fn, args) => {
    const { data, error } = await sb.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message}`);
    return data;
  };
  return {
    claim: async (w, lease) => await call("pmo_quote_claim_job", { p_worker: w, p_lease_seconds: lease }),
    recordOutput: async (id, w, sha, bytes) => {
      await call("pmo_quote_record_job_output", { p_job_id: id, p_worker: w, p_sha256: sha, p_bytes: bytes });
    },
    async upload(p, pdf) {
      const { error } = await sb.storage.from(bucket).upload(p, pdf, { contentType: "application/pdf", upsert: true });
      if (error) throw new Error(`Storage: ${error.message}`);
    },
    complete: async (id, w, sha, bytes) => {
      await call("pmo_quote_complete_job", { p_job_id: id, p_worker: w, p_sha256: sha, p_bytes: bytes });
    },
    fail: async (id, w, err) => {
      await call("pmo_quote_fail_job", { p_job_id: id, p_worker: w, p_error: err });
    }
  };
}

// src/pmo/pdf/renderPmo.ts
import { createElement } from "react";
async function renderPmoPdf(version, opts2) {
  const [rp, { PmoQuoteDocument: PmoQuoteDocument2, registerPmoFonts: registerPmoFonts2 }] = await Promise.all([
    import("@react-pdf/renderer"),
    Promise.resolve().then(() => (init_PmoQuoteDocument(), PmoQuoteDocument_exports))
  ]);
  registerPmoFonts2(opts2.resolveAsset);
  const el = createElement(PmoQuoteDocument2, { version, draft: opts2.draft, resolveAsset: opts2.resolveAsset });
  if (typeof window === "undefined") {
    const buf = await rp.renderToBuffer(el);
    return new Uint8Array(buf);
  }
  const blob = await rp.pdf(el).toBlob();
  return new Uint8Array(await blob.arrayBuffer());
}

// server/pmo-render.ts
var env = process.env;
var url = env.SUPABASE_URL || env.VITE_SUPABASE_URL;
var anon = env.SUPABASE_ANON_KEY || env.VITE_SUPABASE_ANON_KEY;
var serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
var opts = { auth: { persistSession: false, autoRefreshToken: false } };
var service = url && serviceKey ? createClient(url, serviceKey, opts) : null;
var PUBLIC = path.join(env.PMO_PUBLIC_DIR || process.cwd(), env.PMO_PUBLIC_DIR ? "" : "public");
async function authorize(token, versionId) {
  const { data, error } = await service.auth.getUser(token);
  if (error || !data?.user) return "unauthenticated";
  if (!anon) return "not_found";
  const asUser = createClient(url, anon, { ...opts, global: { headers: { Authorization: `Bearer ${token}` } } });
  const res = await asUser.from("pmo_quote_jobs").select("id").eq("version_id", versionId).maybeSingle();
  return !res.error && res.data ? "ok" : "not_found";
}
async function jobStatus(versionId) {
  const { data, error } = await service.from("pmo_quote_jobs").select("status").eq("version_id", versionId).maybeSingle();
  if (error) throw new Error(`pmo_quote_jobs: ${error.message}`);
  return data?.status ?? null;
}
async function GET() {
  const exists = (p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  };
  const checks = {
    node: process.version,
    serviceKey: Boolean(serviceKey),
    supabaseUrl: Boolean(url),
    anonKey: Boolean(anon),
    fonts: exists(path.join(PUBLIC, "fonts/Barlow-Regular.ttf")),
    logo: exists(path.join(PUBLIC, "media/branding/creativos-espacios-logo.jpg")),
    pdfkitStandardFonts: exists(path.join(process.cwd(), "node_modules/pdfkit/js/standard-fonts/Helvetica.cjs"))
  };
  try {
    const rp = await import("@react-pdf/renderer");
    const { createElement: h } = await import("react");
    const buf = await rp.renderToBuffer(h(rp.Document, null, h(rp.Page, null, h(rp.Text, null, "diagn\xF3stico"))));
    checks.render = buf.byteLength > 500;
  } catch (e) {
    checks.render = false;
    checks.renderError = String(e.message ?? e).slice(0, 200);
  }
  const ok = checks.render === true && checks.fonts === true && checks.pdfkitStandardFonts === true;
  return new Response(JSON.stringify({ ok, ...checks }), {
    status: ok ? 200 : 500,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}
async function POST(request) {
  try {
    return await handleRenderRequest(request, {
      port: service && anon ? supabaseWorkerPort(service) : null,
      render: (v) => renderPmoPdf(v, { resolveAsset: (p) => path.join(PUBLIC, p) }),
      authorize,
      jobStatus,
      workerId: `vercel-${env.VERCEL_REGION ?? "local"}-${Math.random().toString(36).slice(2, 8)}`
    });
  } catch (e) {
    console.error("pmo-render", e);
    return new Response(
      JSON.stringify({ error: "No se pudo generar el PDF. Se reintentar\xE1." }),
      { status: 500, headers: { "content-type": "application/json; charset=utf-8" } }
    );
  }
}
export {
  GET,
  POST
};
