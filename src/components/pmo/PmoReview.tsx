import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, ArrowDown, ArrowUp, CheckCircle2, Download, Eye, FileText, Loader2, Merge, Plus, Save, Scissors, Send, ShieldCheck, X,
} from 'lucide-react';
import { usePmo } from '../../pmo/context';
import { formatCents, formatRate, lineCents, normalizeDecimalInput, splitByPercent } from '../../pmo/money';
import { browserAsset, renderPmoPdf } from '../../pmo/pdf/renderPmo';
import type { LocalPdf } from '../../pmo/pdfSource';
import { sha256Hex } from '../../pmo/pdfSource';
import { PmoError } from '../../pmo/repo';
import type { Evidence, Incident, PageRow, VersionItem, VersionJson } from '../../pmo/types';
import { VERSION_STATUS_LABEL } from '../../pmo/types';
import { cn } from '../../lib/utils';
import { PmoSourceViewer } from './PmoSourceViewer';

/** Incidencias que se resuelven corrigiendo los datos, no con una nota. Las diferencias de conciliación sí admiten nota (reconcile, fiscal_tax, fiscal_total). */
/** Tolerancia de conciliación; la regla vigente la aplica el servidor (pmo_quote_limits.reconcile_tolerance_cents). */
const TOLERANCE_CENTS = 10n;
const DERIVED = new Set(['adj_reason', 'tax_rate', 'no_items', 'amount', 'pagos']);
const RECONCILIATION = new Set(['reconcile', 'fiscal_tax', 'fiscal_total']);
const EDITABLE = ['chapter', 'item_key', 'description', 'unit', 'quantity', 'unit_price', 'is_global', 'global_amount_cents'] as const;

interface EditItem {
  id: string; position: number; chapter: string; item_key: string; description: string; unit: string; quantity: string; unit_price: string;
  is_global: boolean; global_amount: string; status: 'incluida' | 'excluida'; origin: 'extraida' | 'manual' | 'division'; page: string;
  manual_reason: string; additional: boolean; reason: string; extracted: VersionItem['extracted']; evidence: Evidence[]; incidents: Incident[];
  sources: Array<{ source_row_id: string; role: string }> | null; sourcesChanged: boolean; server: VersionItem | null;
}

const str = (v: unknown) => (v == null ? '' : String(v));
const centsToInput = (c: unknown) => (c == null || c === '' ? '' : (() => { const b = BigInt(String(c)); return `${b / 100n}.${(b % 100n).toString().padStart(2, '0')}`; })());
const toEdit = (it: VersionItem): EditItem => ({
  id: it.id, position: it.position, chapter: str(it.chapter), item_key: str(it.item_key), description: it.description, unit: str(it.unit),
  quantity: str(it.quantity), unit_price: str(it.unit_price), is_global: it.is_global, global_amount: centsToInput(it.global_amount_cents),
  status: it.status, origin: it.origin, page: str(it.page), manual_reason: str(it.manual_reason), additional: !!it.additional, reason: '', extracted: it.extracted,
  evidence: it.evidence, incidents: it.incidents, sources: it.sources.map(s => ({ source_row_id: s.source_row_id, role: s.role })), sourcesChanged: false, server: it,
});

/** ¿El valor difiere de lo leído del documento? Entonces el cambio exige motivo (lo valida también el servidor). */
function differsFromExtracted(e: EditItem): boolean {
  if (e.origin !== 'extraida') return false;
  const x = e.extracted ?? {};
  const cur: Record<string, unknown> = {
    chapter: e.chapter || null, item_key: e.item_key || null, description: e.description, unit: e.unit || null,
    quantity: normalizeDecimalInput(e.quantity), unit_price: normalizeDecimalInput(e.unit_price), is_global: e.is_global,
    global_amount_cents: e.is_global && normalizeDecimalInput(e.global_amount) ? lineCents(normalizeDecimalInput(e.global_amount)!, '1').toString() : null,
  };
  return EDITABLE.some(f => {
    if (!(f in x)) return false;
    const a = x[f], b = cur[f];
    if (f === 'quantity' || f === 'unit_price') return (a == null ? null : Number(a)) !== (b == null ? null : Number(b));
    return String(a ?? '') !== String(b ?? '');
  }) || e.status === 'excluida';
}

const amountOf = (e: EditItem): bigint | null => {
  if (e.is_global) { const g = normalizeDecimalInput(e.global_amount); return g ? lineCents(g, '1') : null; }
  const q = normalizeDecimalInput(e.quantity), p = normalizeDecimalInput(e.unit_price);
  return q && p ? lineCents(q, p) : null;
};

interface Props {
  versionId: string;
  localPdf?: LocalPdf | null;
  onClose: () => void;
  onChanged?: () => void;
}

export const PmoReview: React.FC<Props> = ({ versionId, localPdf, onClose, onChanged }) => {
  const { repo } = usePmo();
  const [v, setV] = useState<VersionJson | null>(null);
  const [items, setItems] = useState<EditItem[]>([]);
  const [fields, setFields] = useState<Record<string, unknown>>({});
  const [resolutions, setResolutions] = useState<Record<string, string>>({});
  const [generalReason, setGeneralReason] = useState('');
  const [paymentsReason, setPaymentsReason] = useState('');
  const [pages, setPages] = useState<PageRow[]>([]);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // PDF listo en este navegador: enlaces reales para abrir o guardar. El intento automático (ventana o descarga
  // programática) puede bloquearse si llega después de esperar al servidor o en visores integrados.
  const [file, setFile] = useState<{ url: string; name: string; label: string } | null>(null);
  useEffect(() => () => { if (file) URL.revokeObjectURL(file.url); }, [file]);
  const offer = (bytes: Uint8Array, name: string, label: string, mode: 'open' | 'save') => {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
    setFile({ url, name, label });
    if (mode === 'open') { window.open(url, '_blank'); return; }
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  const [confirmIssue, setConfirmIssue] = useState<string | null>(null);
  const issueOp = useRef<string | null>(null);

  const load = useCallback(async (id = versionId) => {
    const ver = await repo.getVersion(id);
    setV(ver);
    setItems(ver.items.map(toEdit));
    setFields({});
    setResolutions({});
    setGeneralReason('');
    setPaymentsReason('');
    if (ver.run_id) setPages(await repo.listPages(ver.run_id));
    return ver;
  }, [repo, versionId]);

  useEffect(() => { load().catch(e => setError((e as Error).message)); }, [load]);

  // Al quedar la versión en «PDF pendiente» (recién emitida o abierta así), se pide al servidor que lo genere ya
  // (/api/pmo-render) y se consulta el estado mientras tanto. Si no hay generador en este entorno, se dice en vez de
  // girar sin fin; el trabajo sigue en la cola y lo toma el worker cuando exista.
  const [renderNote, setRenderNote] = useState<string | null>(null);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  useEffect(() => {
    if (v?.status !== 'pdf_pendiente') { setRenderNote(null); return; }
    const id = v.id;
    let alive = true;
    let kicking = false;
    let unavailable = false;
    const finish = (ver: VersionJson) => {
      if (!alive) return;
      setV(ver);
      if (ver.status === 'emitida') setNotice(`PDF de ${ver.folio ?? 'la propuesta'}, revisión ${ver.revision}, listo para descargar.`);
      onChangedRef.current?.();
    };
    const check = async () => {
      const ver = await repo.getVersion(id).catch(() => null);
      if (!alive) return true;
      if (ver && ver.status !== 'pdf_pendiente') { finish(ver); return true; }
      const job = await repo.getJob(id).catch(() => null);
      if (alive && job?.status === 'fallido') setError(`El PDF no se pudo generar tras ${job.attempts} intentos: ${job.last_error ?? ''}. El folio se conserva; puedes reintentar.`);
      return false;
    };
    const kick = async () => {
      if (!repo.requestRender || kicking || unavailable) return;
      kicking = true;
      const r = await repo.requestRender(id)
        .catch((e: unknown) => ({ kind: 'error' as const, message: (e as Error)?.message || 'sin respuesta' }))
        .finally(() => { kicking = false; });
      if (!alive) return;
      if (r.kind === 'unavailable') {
        unavailable = true;
        setRenderNote(`${r.message} El folio ya quedó asignado; el PDF se generará en cuanto el generador esté disponible.`);
      } else if (r.kind === 'error') setRenderNote(`Todavía no se genera el PDF (${r.message}). Se reintentará.`);
      else { setRenderNote(null); if (r.status === 'completado' || r.status === 'fallido') await check(); }
    };
    void kick();
    let ticks = 0;
    const t = setInterval(async () => {
      if (await check()) return;
      // Reintento de la petición cada ~30 s: cubre esperas por reintento con espera creciente o un corte de la función.
      if (++ticks % 12 === 0) void kick();
    }, 2500);
    return () => { alive = false; clearInterval(t); };
  }, [v?.status, v?.id, repo]);

  const editable = v?.status === 'borrador' || v?.status === 'candidata';
  const dirty = useMemo(() => {
    if (!v) return false;
    if (Object.keys(fields).length || Object.keys(resolutions).length) return true;
    if (items.length !== v.items.length) return true;
    return items.some((e, i) => {
      const s = e.server;
      if (!s || s.id !== v.items[i]?.id || e.sourcesChanged) return true;
      const t = toEdit(s);
      return (['chapter', 'item_key', 'description', 'unit', 'quantity', 'unit_price', 'is_global', 'global_amount', 'status', 'page', 'manual_reason', 'additional'] as const)
        .some(k => String(t[k]) !== String(e[k])) || e.position !== s.position;
    });
  }, [items, fields, resolutions, v]);

  // Estimación local en vivo; el servidor recalcula y manda al guardar.
  const live = useMemo(() => {
    const included = items.filter(i => i.status === 'incluida');
    const sum = included.reduce<bigint>((s, i) => s + (amountOf(i) ?? 0n), 0n);
    const extra = included.filter(i => i.additional).reduce<bigint>((s, i) => s + (amountOf(i) ?? 0n), 0n);
    const adj = BigInt(str(fields.adjustment_cents ?? v?.adjustment_cents ?? 0) || '0');
    // `base` es lo que sale del documento: los conceptos adicionales no se concilian con lo impreso.
    return { sum, extra, approved: sum + adj, base: sum + adj - extra, missing: included.filter(i => amountOf(i) == null).length };
  }, [items, fields, v]);

  const set = (id: string, patch: Partial<EditItem>) => setItems(xs => xs.map(x => (x.id === id ? { ...x, ...patch } : x)));
  const renumber = (xs: EditItem[]) => xs.map((x, i) => ({ ...x, position: i + 1 }));
  const move = (idx: number, d: -1 | 1) => setItems(xs => {
    const j = idx + d;
    if (j < 0 || j >= xs.length) return xs;
    const c = [...xs];
    [c[idx], c[j]] = [c[j], c[idx]];
    return renumber(c);
  });
  const split = (idx: number) => setItems(xs => {
    const base = xs[idx];
    const part: EditItem = { ...base, id: crypto.randomUUID(), origin: 'division', description: '', quantity: '', unit_price: '', is_global: false,
      global_amount: '', reason: '', incidents: [], server: null, sourcesChanged: true,
      sources: (base.sources ?? []).map(s => ({ source_row_id: s.source_row_id, role: 'division' })) };
    const c = [...xs];
    c.splice(idx + 1, 0, part);
    return renumber(c);
  });
  const mergeNext = (idx: number) => setItems(xs => {
    if (idx >= xs.length - 1) return xs;
    const a = xs[idx], b = xs[idx + 1];
    const merged: EditItem = { ...a, description: `${a.description} ${b.description}`.trim(), sourcesChanged: true,
      sources: [...(a.sources ?? []), ...(b.sources ?? []).map(s => ({ source_row_id: s.source_row_id, role: 'union' }))],
      evidence: [...a.evidence, ...b.evidence] };
    const c = [...xs];
    c.splice(idx, 2, merged);
    return renumber(c);
  });
  const addManual = () => setItems(xs => renumber([...xs, {
    id: crypto.randomUUID(), position: xs.length + 1, chapter: xs[xs.length - 1]?.chapter ?? '', item_key: '', description: '', unit: '', quantity: '',
    unit_price: '', is_global: false, global_amount: '', status: 'incluida', origin: 'manual', page: String(page), manual_reason: '', additional: false, reason: '',
    extracted: {}, evidence: [], incidents: [], sources: null, sourcesChanged: false, server: null,
  }]));

  const addAdditional = () => setItems(xs => renumber([...xs, {
    id: crypto.randomUUID(), position: xs.length + 1, chapter: 'CONCEPTOS ADICIONALES', item_key: '', description: '', unit: '', quantity: '',
    unit_price: '', is_global: true, global_amount: '', status: 'incluida', origin: 'manual', page: '', manual_reason: '', additional: true, reason: '',
    extracted: {}, evidence: [], incidents: [], sources: null, sourcesChanged: false, server: null,
  }]));

  const buildPatch = () => {
    const out: Record<string, unknown>[] = items.map(e => ({
      id: e.id, position: e.position, chapter: e.chapter || null, item_key: e.item_key || null, description: e.description, unit: e.unit || null,
      quantity: normalizeDecimalInput(e.quantity), unit_price: normalizeDecimalInput(e.unit_price), is_global: e.is_global,
      global_amount_cents: e.is_global && normalizeDecimalInput(e.global_amount) ? lineCents(normalizeDecimalInput(e.global_amount)!, '1').toString() : null,
      status: e.status, page: e.page ? Number(e.page) : null, manual_reason: e.manual_reason || null, reason: e.reason || null,
      ...(e.origin === 'manual' ? { additional: e.additional } : {}),
      ...(e.server ? {} : { origin: e.origin }),
      ...(e.sourcesChanged && e.sources ? { sources: e.sources } : {}),
    }));
    const res = (Object.entries(resolutions) as Array<[string, string]>).filter(([, t]) => t.trim()).map(([key, resolution]) => {
      const [itemId, incidentId] = key.split('|');
      return itemId ? { item_id: itemId, incident_id: incidentId, resolution } : { incident_id: incidentId, resolution };
    });
    return { fields, items: out, resolutions: res, ...(generalReason.trim() ? { reason: generalReason.trim() } : {}),
      ...(fields.payments && paymentsReason.trim() ? { payments_reason: paymentsReason.trim() } : {}) };
  };

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try { await fn(); } catch (e) {
      if (e instanceof PmoError && e.kind === 'conflict') setError(`${e.message}. Tus cambios no se guardaron; recarga para ver la versión vigente.`);
      else setError((e as Error).message);
    } finally { setBusy(null); }
  };

  const save = () => run('save', async () => {
    const ver = await repo.saveDraft(v!.id, v!.lock_version, buildPatch());
    setV(ver);
    setItems(ver.items.map(toEdit));
    setFields({});
    setResolutions({});
    setGeneralReason('');
    setPaymentsReason('');
    setNotice('Cambios guardados. El servidor recalculó importes, totales e incidencias.');
    onChanged?.();
  });

  const preview = () => run('preview', async () => {
    const bytes = await renderPmoPdf(v!, { draft: true, resolveAsset: browserAsset });
    offer(bytes, `Borrador-propuesta-${v!.folio ?? 'sin-folio'}.pdf`, 'Vista previa (borrador)', 'open');
  });

  const issue = () => run('issue', async () => {
    issueOp.current ??= crypto.randomUUID();
    const r = await repo.issue(v!.id, issueOp.current, v!.lock_version);
    setConfirmIssue(null);
    setNotice(`Folio ${r.folio}, revisión ${r.revision}. El PDF se está generando con la versión congelada.`);
    await load(v!.id);
    onChanged?.();
  });

  const download = () => run('download', async () => {
    const bytes = await repo.downloadPdf(v!.pdf_path!);
    const sha = await sha256Hex(bytes);
    if (sha !== v!.pdf_sha256) throw new Error('El PDF descargado no coincide con la huella registrada. No se abrió.');
    offer(bytes, `Propuesta-${v!.folio}-R${v!.revision}.pdf`, `Propuesta ${v!.folio} R${v!.revision}`, 'save');
    setNotice(`Huella verificada (${sha.slice(0, 12)}…).`);
  });

  if (!v) {
    return <Shell onClose={onClose} title="Propuesta de proyecto">{error ? <ErrorBox msg={error} /> : <div className="py-16 flex justify-center"><Loader2 className="animate-spin text-zinc-400" /></div>}</Shell>;
  }

  const sel = items.find(i => i.id === selected);
  const highlight = sel?.evidence ?? [];
  const printed = v.printed ?? {};
  const printedSub = printed.subtotal_cents ? BigInt(printed.subtotal_cents) : null;
  const diff = printedSub != null ? printedSub - live.base : null; // lo que queda sin conciliar tras el ajuste opcional
  const overTolerance = diff != null && (diff < 0n ? -diff : diff) > TOLERANCE_CENTS;
  const taxRate = str(fields.tax_rate ?? v.tax_rate ?? '');
  const adjCents = str(fields.adjustment_cents ?? v.adjustment_cents ?? '0');
  const adjReason = str(fields.adjustment_reason ?? v.adjustment_reason ?? '');
  const openIncidents = [
    ...v.incidents.filter(i => i.status === 'abierta').map(i => ({ item: null as EditItem | null, inc: i })),
    ...items.filter(i => i.status === 'incluida').flatMap(it => it.incidents.filter(x => x.status === 'abierta').map(inc => ({ item: it, inc }))),
  ];
  let lastChapter: string | null = null;

  return (
    <Shell onClose={onClose} title={`Propuesta de proyecto${v.folio ? ` · ${v.folio}${v.revision ? ` R${v.revision}` : ''}` : ''}`}
      badge={VERSION_STATUS_LABEL[v.status]}>
      {v.status === 'candidata' ? <CandidateBar v={v} onDone={async () => { await load(v.id); onChanged?.(); }} /> : null}
      <div className="grid grid-cols-1 xl:grid-cols-[540px_1fr] gap-5">
        <div className="space-y-2 xl:sticky xl:top-0 self-start">
          <h4 className="text-[11px] font-black uppercase tracking-widest text-zinc-500">Documento fuente</h4>
          {pages.length ? <PmoSourceViewer pages={pages} page={page} onPage={setPage} highlight={highlight} localPdf={localPdf} />
            : <p className="text-xs text-zinc-500">Esta versión no tiene páginas de origen asociadas.</p>}
          {sel ? <p className="text-[11px] text-zinc-500">Resaltado: partida {sel.position}{sel.item_key ? ` (${sel.item_key})` : ''}.</p> : <p className="text-[11px] text-zinc-500">Elige una partida para ver su evidencia.</p>}
        </div>

        <div className="space-y-4 min-w-0">
          {error ? <ErrorBox msg={error} /> : null}
          {notice ? <div role="status" className="text-xs rounded-xl p-3 bg-emerald-50 text-emerald-800 flex gap-2"><CheckCircle2 size={14} className="shrink-0 mt-0.5" />{notice}</div> : null}
          {file ? (
            <div className="text-xs rounded-xl p-3 bg-sky-50 text-sky-900 flex flex-wrap items-center gap-2" data-testid="pmo-file-ready">
              <FileText size={14} className="shrink-0" /><span className="flex-1 min-w-[160px]">{file.label} lista. Si no se abrió o no se descargó sola:</span>
              <a href={file.url} target="_blank" rel="noreferrer" className="px-3 py-1.5 rounded-lg bg-white border border-sky-200 font-bold flex items-center gap-1"><Eye size={12} />Abrir PDF</a>
              <a href={file.url} download={file.name} className="px-3 py-1.5 rounded-lg bg-sky-600 text-white font-bold flex items-center gap-1"><Download size={12} />Guardar PDF</a>
            </div>
          ) : null}

          <HeaderFields v={v} fields={fields} setFields={setFields} editable={editable} />
          <PaymentsEditor v={v} fields={fields} setFields={setFields} editable={editable} reason={paymentsReason} setReason={setPaymentsReason} />

          <section>
            <div className="flex items-center justify-between mb-2">
              <h4 className="text-[11px] font-black uppercase tracking-widest text-zinc-500">Partidas ({items.filter(i => i.status === 'incluida').length})</h4>
              {editable ? (
                <div className="flex items-center gap-3">
                  <button type="button" onClick={addAdditional} title="Fianzas, financiamiento y otros conceptos que no salen del documento de origen"
                    className="text-xs font-bold text-violet-600 flex items-center gap-1"><Plus size={14} />Concepto adicional</button>
                  <button type="button" onClick={addManual} className="text-xs font-bold text-indigo-600 flex items-center gap-1"><Plus size={14} />Partida manual</button>
                </div>
              ) : null}
            </div>
            <div className="overflow-x-auto border border-zinc-200 rounded-2xl">
              <table className="w-full text-xs" data-testid="pmo-items">
                <thead className="bg-zinc-50 text-zinc-500">
                  <tr>
                    <th className="p-2 text-left w-8">#</th><th className="p-2 text-left w-16">Clave</th><th className="p-2 text-left">Descripción</th>
                    <th className="p-2 text-left w-20">Unidad</th><th className="p-2 text-right w-20">Cant.</th><th className="p-2 text-right w-28">P. unitario</th>
                    <th className="p-2 text-right w-28">Importe</th><th className="p-2 w-24" />
                  </tr>
                </thead>
                <tbody>
                  {items.map((e, idx) => {
                    const showChapter = e.chapter !== lastChapter;
                    lastChapter = e.chapter;
                    const amt = amountOf(e);
                    const src = e.server?.source_amount_cents != null ? BigInt(String(e.server.source_amount_cents)) : null;
                    const needsReason = fieldChanged(e) && differsFromExtracted(e);
                    return (
                      <React.Fragment key={e.id}>
                        {showChapter && e.chapter ? <tr><td colSpan={8} className="px-2 pt-3 pb-1 text-[11px] font-black text-sky-700 uppercase tracking-wide">{e.chapter}</td></tr> : null}
                        <tr onClick={() => { setSelected(e.id); if (e.evidence[0]) setPage(e.evidence[0].page); else if (e.page) setPage(Number(e.page)); }}
                          className={cn('border-t border-zinc-100 align-top cursor-pointer', selected === e.id && 'bg-amber-50', e.status === 'excluida' && 'opacity-50')}>
                          <td className="p-2 text-zinc-400">{e.position}</td>
                          <td className="p-1"><Cell v={e.item_key} on={x => set(e.id, { item_key: x })} disabled={!editable} /></td>
                          <td className="p-1">
                            <textarea aria-label={`Descripción de la partida ${e.position}`} value={e.description} disabled={!editable}
                              onChange={ev => set(e.id, { description: ev.target.value })} rows={Math.min(4, Math.ceil(e.description.length / 70) || 1)}
                              className="w-full bg-transparent border border-transparent hover:border-zinc-200 focus:border-indigo-400 rounded p-1 resize-y" />
                            {e.origin !== 'extraida' ? <span className="text-[10px] font-bold text-violet-600">{e.additional ? 'Adicional · fuera del documento' : e.origin === 'manual' ? 'Manual' : 'División'}</span> : null}
                            {e.origin === 'manual' && editable && (e.additional || !e.page) ? <Cell v={e.manual_reason} on={x => set(e.id, { manual_reason: x })}
                              placeholder={e.additional ? 'Justificación del concepto (obligatoria)' : 'Justificación (sin página)'} /> : null}
                            {needsReason && editable ? (
                              <input aria-label={`Motivo del ajuste de la partida ${e.position}`} value={e.reason} onChange={ev => set(e.id, { reason: ev.target.value })}
                                placeholder="Motivo del ajuste (obligatorio)" className="mt-1 w-full text-[11px] border border-amber-300 bg-amber-50 rounded px-2 py-1" />
                            ) : null}
                            {e.incidents.filter(i => i.status === 'abierta').map(i => (
                              <p key={i.id} className={cn('text-[10px] mt-0.5', i.severity === 'bloqueante' ? 'text-rose-600' : 'text-amber-700')}>⚠ {i.detail}</p>
                            ))}
                          </td>
                          <td className="p-1"><Cell v={e.unit} on={x => set(e.id, { unit: x })} disabled={!editable || e.is_global} /></td>
                          <td className="p-1"><Cell v={e.quantity} on={x => set(e.id, { quantity: x })} right disabled={!editable || e.is_global} invalid={!!e.quantity && !normalizeDecimalInput(e.quantity)} /></td>
                          <td className="p-1"><Cell v={e.unit_price} on={x => set(e.id, { unit_price: x })} right disabled={!editable || e.is_global} invalid={!!e.unit_price && !normalizeDecimalInput(e.unit_price)} /></td>
                          <td className="p-2 text-right">
                            {e.is_global ? <Cell v={e.global_amount} on={x => set(e.id, { global_amount: x })} right disabled={!editable} /> : <span className="font-bold">{formatCents(amt)}</span>}
                            {src != null && amt != null && src !== amt ? <p className="text-[10px] text-rose-600">Documento: {formatCents(src)}</p> : null}
                            {editable ? (
                              <label className="flex items-center justify-end gap-1 text-[10px] text-zinc-500 mt-1">
                                <input type="checkbox" checked={e.is_global} onChange={ev => set(e.id, { is_global: ev.target.checked, global_amount: ev.target.checked ? (e.global_amount || centsToInput(e.server?.source_amount_cents)) : '' })} />Global
                              </label>
                            ) : e.is_global ? <p className="text-[10px] text-zinc-500">Global</p> : null}
                          </td>
                          <td className="p-1">
                            {editable ? (
                              <div className="flex flex-wrap gap-0.5 justify-end" onClick={ev => ev.stopPropagation()}>
                                <Icon label="Subir" onClick={() => move(idx, -1)}><ArrowUp size={12} /></Icon>
                                <Icon label="Bajar" onClick={() => move(idx, 1)}><ArrowDown size={12} /></Icon>
                                <Icon label="Dividir" onClick={() => split(idx)}><Scissors size={12} /></Icon>
                                <Icon label="Unir con la siguiente" onClick={() => mergeNext(idx)}><Merge size={12} /></Icon>
                                <Icon label={e.status === 'incluida' ? 'Excluir' : 'Incluir'} onClick={() => set(e.id, { status: e.status === 'incluida' ? 'excluida' : 'incluida' })}><X size={12} /></Icon>
                              </div>
                            ) : null}
                          </td>
                        </tr>
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="grid md:grid-cols-2 gap-4">
            <div className="rounded-2xl border border-zinc-200 p-4 space-y-2 text-xs" data-testid="pmo-reconcile">
              <h4 className="text-[11px] font-black uppercase tracking-widest text-zinc-500">Conciliación</h4>
              <Row k="Suma de partidas" val={formatCents(live.sum)} />
              <Row k="Subtotal impreso" val={printedSub != null ? formatCents(printedSub) : 'No impreso'} />
              <div className="flex justify-between">
                <span className="text-zinc-600">Diferencia con lo impreso</span>
                <span className={cn('font-black', diff == null || diff === 0n ? 'text-zinc-900' : overTolerance ? 'text-rose-600' : 'text-amber-700')} data-testid="pmo-diff">
                  {diff != null ? formatCents(diff, { sign: true }) : '—'}
                </span>
              </div>
              <label className="flex items-center justify-between gap-2">
                <span>Ajuste de conciliación</span>
                <select aria-label="Ajuste de conciliación" value={adjCents} disabled={!editable} onChange={e => setFields(f => ({ ...f, adjustment_cents: e.target.value }))}
                  className="border border-zinc-200 rounded-lg px-2 py-1 font-bold">
                  <option value="-1">−$0.01</option><option value="0">Sin ajuste</option><option value="1">+$0.01</option>
                </select>
              </label>
              {adjCents !== '0' ? (
                <input aria-label="Motivo del ajuste de conciliación" value={adjReason} disabled={!editable} onChange={e => setFields(f => ({ ...f, adjustment_reason: e.target.value }))}
                  placeholder="Motivo del ajuste (obligatorio)" className="w-full border border-amber-300 bg-amber-50 rounded-lg px-2 py-1" />
              ) : null}
              <p className="text-[10px] text-zinc-500">
                Hasta {formatCents(TOLERANCE_CENTS)} de diferencia con lo impreso se puede emitir con el cálculo de las partidas. Más de {formatCents(TOLERANCE_CENTS)}
                {' '}bloquea la emisión y no se asigna folio: corrige las partidas o la captura. El ajuste de un centavo es opcional, para igualar el subtotal impreso.
              </p>
            </div>
            <div className="rounded-2xl border border-zinc-200 p-4 space-y-2 text-xs">
              <h4 className="text-[11px] font-black uppercase tracking-widest text-zinc-500">Impuestos y total</h4>
              <label className="flex items-center justify-between gap-2">
                <span>Tasa de IVA</span>
                <input aria-label="Tasa de IVA" value={taxRate} disabled={!editable} onChange={e => setFields(f => ({ ...f, tax_rate: e.target.value }))}
                  placeholder="Sin confirmar" className="w-24 text-right border border-zinc-200 rounded-lg px-2 py-1 font-bold" />
              </label>
              {editable && !taxRate && printed.tax_rate ? (
                <button type="button" onClick={() => setFields(f => ({ ...f, tax_rate: printed.tax_rate }))} className="w-full px-3 py-1.5 rounded-lg bg-sky-50 text-sky-700 font-bold">
                  Confirmar {formatRate(printed.tax_rate)} (impreso en el documento)
                </button>
              ) : null}
              {live.extra !== 0n ? <Row k="Incluye conceptos adicionales" val={formatCents(live.extra)} /> : null}
              <Row k="Subtotal aprobado" val={formatCents(live.approved)} />
              <Row k={`IVA ${formatRate(v.tax_rate)}`} val={formatCents(v.tax_cents == null ? null : BigInt(v.tax_cents))} />
              <Row k="Total (servidor)" val={formatCents(v.total_cents == null ? null : BigInt(v.total_cents))} strong />
              {printed.total_cents ? <Row k="Total impreso" val={formatCents(BigInt(printed.total_cents))} /> : null}
              {dirty ? <p className="text-[10px] text-amber-700">Hay cambios sin guardar: IVA y total se recalculan en el servidor al guardar.</p> : null}
            </div>
          </section>

          <section className="rounded-2xl border border-zinc-200 p-4 space-y-2" data-testid="pmo-incidents">
            <h4 className="text-[11px] font-black uppercase tracking-widest text-zinc-500">
              Incidencias abiertas ({openIncidents.length}) · bloquean la emisión: {v.open_blockers}
            </h4>
            {openIncidents.length === 0 ? <p className="text-xs text-emerald-700">Sin incidencias abiertas.</p> : null}
            {openIncidents.map(({ item, inc }) => {
              const key = `${item?.id ?? ''}|${inc.id}`;
              return (
                <div key={key} className={cn('rounded-xl p-2 text-xs', inc.severity === 'bloqueante' ? 'bg-rose-50' : 'bg-amber-50')}>
                  <p><b>{item ? `Partida ${item.position}${item.item_key ? ` (${item.item_key})` : ''}: ` : ''}</b>{inc.detail}</p>
                  {editable && !DERIVED.has(inc.id) ? (
                    <input aria-label={`Resolución de ${inc.id}`} value={resolutions[key] ?? ''} onChange={e => setResolutions(r => ({ ...r, [key]: e.target.value }))}
                      placeholder={RECONCILIATION.has(inc.id) ? 'Explica por qué la diferencia es correcta y guarda para continuar (mín. 10 caracteres, queda en la bitácora)'
                        : 'Describe cómo se resolvió (se guarda en la bitácora)'} className="mt-1 w-full border border-zinc-200 rounded-lg px-2 py-1 bg-white" />
                  ) : DERIVED.has(inc.id) ? (
                    <p className="text-[10px] text-zinc-500 mt-0.5">{inc.severity === 'bloqueante' ? 'Se resuelve corrigiendo los datos.' : 'No bloquea la emisión.'}</p>
                  ) : null}
                </div>
              );
            })}
          </section>

          {editable ? (
            <div className="flex flex-wrap items-center gap-2 sticky bottom-0 bg-white py-3 border-t border-zinc-100">
              <input aria-label="Motivo general de los cambios" value={generalReason} onChange={e => setGeneralReason(e.target.value)}
                placeholder="Motivo general de los cambios (opcional)" className="flex-1 min-w-[200px] text-xs border border-zinc-200 rounded-xl px-3 py-2" />
              <Action onClick={save} busy={busy === 'save'} disabled={!dirty || !!busy} icon={<Save size={14} />} primary>Guardar borrador</Action>
              <Action onClick={preview} busy={busy === 'preview'} disabled={!!busy || dirty} icon={<Eye size={14} />}>Vista previa</Action>
              {v.status === 'borrador' ? (
                <Action onClick={() => setConfirmIssue(v.id)} disabled={!!busy || dirty || v.open_blockers > 0} icon={<Send size={14} />}>Emitir</Action>
              ) : null}
              {v.status === 'borrador' ? (
                <p className="w-full text-[11px] text-zinc-500" data-testid="pmo-issue-hint">
                  {dirty ? 'Guarda los cambios para poder emitir. '
                    : v.open_blockers > 0 ? `Para emitir, resuelve ${v.open_blockers} incidencia(s) bloqueante(s) de la lista. `
                    : 'Listo para emitir. '}
                  {v.folio ? `Al emitir se conserva el folio ${v.folio} y se crea la revisión siguiente.`
                    : 'El folio PMO se asigna al emitir; la vista previa sale como BORRADOR, sin folio.'}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {v.status === 'emitida' ? <Action onClick={download} busy={busy === 'download'} icon={<Download size={14} />} primary>Descargar PDF</Action> : null}
              {v.status === 'pdf_pendiente' ? (renderNote
                ? <p className="text-xs text-amber-700 flex items-center gap-2" data-testid="pmo-render-note"><AlertCircle size={14} />{renderNote}</p>
                : <p className="text-xs text-zinc-600 flex items-center gap-2"><Loader2 size={14} className="animate-spin" />Generando el PDF con la versión congelada…</p>) : null}
              {v.status === 'emitida' && v.pdf_sha256 ? <p className="text-[11px] text-zinc-500 flex items-center gap-1"><ShieldCheck size={12} />SHA-256 {v.pdf_sha256.slice(0, 16)}…</p> : null}
            </div>
          )}
        </div>
      </div>

      {confirmIssue ? (
        <div className="fixed inset-0 z-[95] bg-zinc-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Confirmar emisión">
          <div className="bg-white rounded-2xl p-5 max-w-md space-y-3">
            <h4 className="font-black text-zinc-900">¿Emitir la propuesta?</h4>
            <p className="text-sm text-zinc-600">
              {v.folio ? `Se emitirá la revisión siguiente del folio ${v.folio}.` : 'Se asignará el siguiente folio de la serie PMO, independiente de las series de venta y renta.'}
              {' '}La versión quedará congelada y el PDF se generará con ella. Total: <b>{formatCents(v.total_cents == null ? null : BigInt(v.total_cents))}</b>.
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setConfirmIssue(null)} className="px-3 py-2 rounded-xl bg-zinc-100 text-xs font-bold">Volver</button>
              <Action onClick={issue} busy={busy === 'issue'} disabled={!!busy} icon={<Send size={14} />} primary>Emitir</Action>
            </div>
          </div>
        </div>
      ) : null}
    </Shell>
  );
};

function fieldChanged(e: EditItem): boolean {
  if (!e.server) return false;
  const t = toEdit(e.server);
  return (['chapter', 'item_key', 'description', 'unit', 'quantity', 'unit_price', 'is_global', 'global_amount', 'status'] as const).some(k => String(t[k]) !== String(e[k]));
}

const CandidateBar: React.FC<{ v: VersionJson; onDone: () => Promise<void> }> = ({ v, onDone }) => {
  const { repo } = usePmo();
  const [err, setErr] = useState<string | null>(null);
  const accept = async () => {
    try {
      const quotes = await repo.listQuotes(v.lead_id);
      const draft = quotes.find(q => q.id === v.quote_id)?.versions.find(x => x.status === 'borrador');
      const lock = draft ? (await repo.getVersion(draft.id)).lock_version : 0;
      if (!window.confirm('El reanálisis reemplazará al borrador actual (que queda como descartado, con su historial). ¿Continuar?')) return;
      await repo.acceptCandidate(v.id, lock);
      await onDone();
    } catch (e) { setErr((e as Error).message); }
  };
  const discard = async () => {
    const reason = window.prompt('Motivo para descartar el reanálisis');
    if (!reason) return;
    try { await repo.discardCandidate(v.id, reason); await onDone(); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <div className="mb-4 rounded-2xl bg-violet-50 border border-violet-200 p-3 text-xs flex flex-wrap items-center gap-2">
      <p className="flex-1">Reanálisis del documento. El borrador vigente conserva sus correcciones hasta que decidas.</p>
      <button type="button" onClick={accept} className="px-3 py-1.5 rounded-lg bg-violet-600 text-white font-bold">Usar este reanálisis</button>
      <button type="button" onClick={discard} className="px-3 py-1.5 rounded-lg bg-white border border-violet-200 font-bold">Descartar</button>
      {err ? <p className="w-full text-rose-700">{err}</p> : null}
    </div>
  );
};

type PayRow = { pct: string; label: string };
const normPay = (xs: Array<{ pct: string | number; label: string }> | undefined) =>
  JSON.stringify((xs ?? []).map(p => [Number(String(p.pct).trim()), String(p.label ?? '').trim()]));

/** Condiciones de pago editables. Los importes se calculan sobre el total del servidor; el servidor valida al guardar. */
const PaymentsEditor: React.FC<{
  v: VersionJson; fields: Record<string, unknown>; setFields: React.Dispatch<React.SetStateAction<Record<string, unknown>>>;
  editable: boolean; reason: string; setReason: (r: string) => void;
}> = ({ v, fields, setFields, editable, reason, setReason }) => {
  const rows: PayRow[] = ((fields.payments as PayRow[] | undefined) ?? (v.payments ?? []).map(p => ({ pct: String(p.pct), label: p.label })));
  const setRows = (next: PayRow[]) => setFields(f => ({ ...f, payments: next }));
  const pcts = rows.map(r => normalizeDecimalInput(r.pct));
  const valid = rows.every((r, i) => pcts[i] != null && Number(pcts[i]) > 0 && /^\d+(\.\d{1,2})?$/.test(pcts[i]!) && r.label.trim());
  const sum = pcts.reduce((s, p) => s + (p ? Math.round(Number(p) * 100) : 0), 0) / 100;
  const total = v.total_cents == null ? null : BigInt(String(v.total_cents));
  const parts = valid && sum === 100 && total != null ? splitByPercent(total, pcts as string[]) : null;
  const differs = normPay(rows) !== normPay(v.printed?.payments);
  const changed = fields.payments !== undefined && normPay(rows) !== normPay(v.payments);
  return (
    <section className="rounded-2xl border border-zinc-200 p-4 space-y-2 text-xs" data-testid="pmo-payments">
      <div className="flex items-center justify-between">
        <h4 className="text-[11px] font-black uppercase tracking-widest text-zinc-500">Condiciones de pago</h4>
        {editable ? <button type="button" onClick={() => setRows([...rows, { pct: '', label: '' }])} className="text-xs font-bold text-indigo-600 flex items-center gap-1"><Plus size={14} />Agregar pago</button> : null}
      </div>
      {rows.length === 0 ? <p className="text-zinc-500">La estimación no trae condiciones de pago.</p> : null}
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-2">
          <input aria-label={`Porcentaje del pago ${i + 1}`} value={r.pct} disabled={!editable} inputMode="decimal"
            onChange={e => setRows(rows.map((x, j) => (j === i ? { ...x, pct: e.target.value } : x)))}
            className={cn('w-16 text-right border rounded-lg px-2 py-1 font-bold', pcts[i] == null || Number(pcts[i]) <= 0 ? 'border-rose-300 bg-rose-50' : 'border-zinc-200')} />
          <span className="text-zinc-500">%</span>
          <input aria-label={`Concepto del pago ${i + 1}`} value={r.label} disabled={!editable} placeholder="anticipo, contra avance, finiquito…"
            onChange={e => setRows(rows.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))}
            className={cn('flex-1 border rounded-lg px-2 py-1', r.label.trim() ? 'border-zinc-200' : 'border-rose-300 bg-rose-50')} />
          <span className="w-32 text-right font-bold">{parts ? formatCents(parts[i]) : '—'}</span>
          {editable ? <Icon label={`Quitar el pago ${i + 1}`} onClick={() => setRows(rows.filter((_, j) => j !== i))}><X size={12} /></Icon> : null}
        </div>
      ))}
      {rows.length ? (
        <p className={cn('font-bold', sum === 100 && valid ? 'text-emerald-700' : 'text-rose-600')}>
          Suma: {sum} %{sum !== 100 ? ' · debe sumar exactamente 100 %' : ''}{!valid ? ' · cada pago necesita concepto y un porcentaje mayor que 0 con máximo dos decimales' : ''}
          {total == null ? <span className="text-zinc-500 font-normal"> · Los importes aparecen cuando el servidor tiene el total (confirma el IVA y guarda).</span> : null}
        </p>
      ) : null}
      {changed ? <p className="text-[10px] text-amber-700">Cambios sin guardar: los importes se muestran con el total guardado.</p> : null}
      {editable && changed && differs ? (
        <input aria-label="Motivo del cambio en las condiciones de pago" value={reason} onChange={e => setReason(e.target.value)}
          placeholder="Motivo del cambio: difieren de la estimación (obligatorio)" className="w-full border border-amber-300 bg-amber-50 rounded-lg px-2 py-1" />
      ) : null}
    </section>
  );
};

const HeaderFields: React.FC<{ v: VersionJson; fields: Record<string, unknown>; setFields: React.Dispatch<React.SetStateAction<Record<string, unknown>>>; editable: boolean }> =
  ({ v, fields, setFields, editable }) => {
    const obj = (k: 'client' | 'project' | 'architect') => (fields[k] ?? v[k] ?? {}) as Record<string, string>;
    const setObj = (k: 'client' | 'project' | 'architect', key: string, val: string) => setFields(f => ({ ...f, [k]: { ...obj(k), [key]: val } }));
    const cond = (fields.conditions ?? v.conditions ?? {}) as Record<string, unknown>;
    return (
      <section className="grid md:grid-cols-3 gap-3 text-xs">
        <Field label="Cliente" value={obj('client').name ?? ''} on={x => setObj('client', 'name', x)} disabled={!editable} />
        <Field label="Empresa" value={obj('client').company ?? ''} on={x => setObj('client', 'company', x)} disabled={!editable} />
        <Field label="Proyecto" value={obj('project').name ?? ''} on={x => setObj('project', 'name', x)} disabled={!editable} />
        <Field label="Elaboró" value={obj('architect').name ?? ''} on={x => setObj('architect', 'name', x)} disabled={!editable} />
        <Field label="Vigencia" value={String(cond.validity ?? '')} on={x => setFields(f => ({ ...f, conditions: { ...cond, validity: x } }))} disabled={!editable} />
        <Field label="Tiempo de entrega" value={String(cond.delivery ?? '')} on={x => setFields(f => ({ ...f, conditions: { ...cond, delivery: x } }))} disabled={!editable} />
        <label className="md:col-span-3 space-y-1">
          <span className="font-bold text-zinc-500">Alcance</span>
          <textarea value={String(fields.scope ?? v.scope ?? '')} disabled={!editable} onChange={e => setFields(f => ({ ...f, scope: e.target.value }))} rows={3}
            className="w-full border border-zinc-200 rounded-xl p-2" />
        </label>
        {(v.conditions?.exclusions ?? []).length ? (
          <div className="md:col-span-3 flex flex-wrap gap-2 items-center">
            <span className="font-bold text-zinc-500">Exclusiones:</span>
            {(v.conditions?.exclusions ?? []).map((x, i) => <span key={`x${i}`} className="px-2 py-0.5 rounded bg-amber-50 text-amber-800">{x}</span>)}
          </div>
        ) : null}
      </section>
    );
  };

const Shell: React.FC<{ title: string; badge?: string; onClose: () => void; children: React.ReactNode }> = ({ title, badge, onClose, children }) => (
  <div className="fixed inset-0 z-[90] bg-zinc-900/50 flex items-stretch justify-center p-2 md:p-4" role="dialog" aria-modal="true" aria-label={title}>
    <div className="bg-white rounded-3xl shadow-xl w-full max-w-[1500px] flex flex-col overflow-hidden">
      <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-100">
        <div className="flex items-center gap-3"><FileText size={18} className="text-indigo-600" /><h3 className="font-black text-zinc-900">{title}</h3>
          {badge ? <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-zinc-100 text-zinc-600" data-testid="pmo-status">{badge}</span> : null}</div>
        <button type="button" aria-label="Cerrar revisión" onClick={onClose} className="p-1.5 rounded-lg hover:bg-zinc-100"><X size={18} /></button>
      </div>
      <div className="flex-1 overflow-auto p-5">{children}</div>
    </div>
  </div>
);

const ErrorBox: React.FC<{ msg: string }> = ({ msg }) => (
  <div role="alert" className="text-xs rounded-xl p-3 bg-rose-50 text-rose-700 flex gap-2"><AlertCircle size={14} className="shrink-0 mt-0.5" />{msg}</div>
);
const Row: React.FC<{ k: string; val: string; strong?: boolean }> = ({ k, val, strong }) => (
  <div className="flex justify-between"><span className="text-zinc-600">{k}</span><span className={cn(strong ? 'font-black text-zinc-900' : 'font-bold')}>{val}</span></div>
);
const Field: React.FC<{ label: string; value: string; on: (v: string) => void; disabled?: boolean }> = ({ label, value, on, disabled }) => (
  <label className="space-y-1"><span className="font-bold text-zinc-500">{label}</span>
    <input value={value} disabled={disabled} onChange={e => on(e.target.value)} className="w-full border border-zinc-200 rounded-xl px-2 py-1.5" /></label>
);
const Cell: React.FC<{ v: string; on: (v: string) => void; right?: boolean; disabled?: boolean; invalid?: boolean; placeholder?: string }> = ({ v, on, right, disabled, invalid, placeholder }) => (
  <input value={v} disabled={disabled} placeholder={placeholder} onChange={e => on(e.target.value)}
    className={cn('w-full bg-transparent border border-transparent hover:border-zinc-200 focus:border-indigo-400 rounded px-1 py-1', right && 'text-right', invalid && 'border-rose-400 bg-rose-50')} />
);
const Icon: React.FC<{ label: string; onClick: () => void; children: React.ReactNode }> = ({ label, onClick, children }) => (
  <button type="button" aria-label={label} title={label} onClick={onClick} className="p-1 rounded hover:bg-zinc-100 text-zinc-500">{children}</button>
);
const Action: React.FC<{ onClick: () => void; busy?: boolean; disabled?: boolean; icon: React.ReactNode; primary?: boolean; children: React.ReactNode }> =
  ({ onClick, busy, disabled, icon, primary, children }) => (
    <button type="button" onClick={onClick} disabled={disabled}
      className={cn('px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 disabled:opacity-40', primary ? 'bg-indigo-600 text-white hover:bg-indigo-700' : 'bg-zinc-100 text-zinc-700 hover:bg-zinc-200')}>
      {busy ? <Loader2 size={14} className="animate-spin" /> : icon}{children}
    </button>
  );
