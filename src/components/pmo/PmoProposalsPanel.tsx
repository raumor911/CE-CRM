import React, { useCallback, useEffect, useState } from 'react';
import { Copy, Eye, FilePlus2, FileSearch, GitBranch, Loader2, Play, RefreshCw, RotateCcw, Upload, XCircle } from 'lucide-react';
import { usePmo } from '../../pmo/context';
import { formatCents } from '../../pmo/money';
import type { LocalPdf } from '../../pmo/pdfSource';
import type { ImportOverview, PageRow, QuoteSummary, SourceRowDb } from '../../pmo/types';
import { IMPORT_STATUS_LABEL, VERSION_STATUS_LABEL } from '../../pmo/types';
import { cn } from '../../lib/utils';
import { PmoImportDialog } from './PmoImportDialog';
import { PmoReview } from './PmoReview';
import { PmoSourceViewer } from './PmoSourceViewer';

interface Props {
  lead: { id: string; lead_name?: string | null; project_name?: string | null };
}

const when = (s: string | null | undefined) => (s ? new Date(s).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const toCents = (v: unknown) => (v == null ? null : BigInt(String(v)));
const RESUMABLE = new Set(['parcial', 'interrumpida', 'iniciada', 'en_proceso']);

/**
 * Propuestas de proyecto PMO del expediente: propuestas con sus versiones y el historial de cargas.
 * Todo se consulta desde la base: el PDF original solo existe en el navegador que lo cargó.
 */
export const PmoProposalsPanel: React.FC<Props> = ({ lead }) => {
  const { repo } = usePmo();
  const [quotes, setQuotes] = useState<QuoteSummary[] | null>(null);
  const [imports, setImports] = useState<ImportOverview[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [importer, setImporter] = useState<{ resume?: ImportOverview | null; targetQuoteId?: string | null } | null>(null);
  const [review, setReview] = useState<{ versionId: string; localPdf?: LocalPdf | null } | null>(null);
  const [detail, setDetail] = useState<ImportOverview | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [q, i] = await Promise.all([repo.listQuotes(lead.id), repo.listImports(lead.id)]);
      setQuotes(q);
      setImports(i);
      setError(null);
    } catch (e) { setError((e as Error).message); }
  }, [repo, lead.id]);

  useEffect(() => { void refresh(); }, [refresh]);

  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try { await fn(); await refresh(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };

  return (
    <div className="space-y-6" data-testid="pmo-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-black text-zinc-900">Propuestas de proyecto</h3>
          <p className="text-xs text-zinc-500">Serie de folios PMO, independiente de las cotizaciones de venta y renta.</p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => void refresh()} aria-label="Actualizar" className="p-2 rounded-xl bg-zinc-100 text-zinc-600"><RefreshCw size={14} /></button>
          <button type="button" onClick={() => setImporter({})} className="px-3 py-2 rounded-xl bg-indigo-600 text-white text-xs font-bold flex items-center gap-1.5">
            <Upload size={14} />Cargar estimación PDF
          </button>
        </div>
      </div>

      {error ? <div role="alert" className="text-xs rounded-xl p-3 bg-rose-50 text-rose-700">{error}</div> : null}

      <section className="space-y-3">
        {quotes === null ? <div className="py-8 flex justify-center"><Loader2 className="animate-spin text-zinc-400" /></div> : null}
        {quotes?.length === 0 ? <p className="text-xs text-zinc-500">Aún no hay propuestas. Carga la estimación del arquitecto para crear el borrador.</p> : null}
        {quotes?.map(q => {
          const versions = [...q.versions].sort((a, b) => b.seq - a.seq);
          const draft = versions.find(v => v.status === 'borrador');
          const lastIssued = versions.find(v => v.status === 'emitida' || v.status === 'pdf_pendiente');
          return (
            <div key={q.id} className="rounded-2xl border border-zinc-200 p-4" data-testid="pmo-quote">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div>
                  <p className="font-black text-zinc-900">{q.folio ?? 'Sin folio (borrador)'}</p>
                  <p className="text-[11px] text-zinc-500">Creada {when(q.created_at)}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {draft ? (
                    <button type="button" onClick={() => setImporter({ targetQuoteId: q.id })} className="px-3 py-1.5 rounded-lg bg-zinc-100 text-xs font-bold flex items-center gap-1">
                      <FileSearch size={12} />Reanalizar documento
                    </button>
                  ) : null}
                  {lastIssued && !draft ? (
                    <button type="button" disabled={!!busy} onClick={() => act(`rev-${q.id}`, async () => {
                      const v = await repo.startRevision(q.id, crypto.randomUUID(), crypto.randomUUID());
                      setReview({ versionId: v.id });
                    })} className="px-3 py-1.5 rounded-lg bg-zinc-100 text-xs font-bold flex items-center gap-1 disabled:opacity-40">
                      {busy === `rev-${q.id}` ? <Loader2 size={12} className="animate-spin" /> : <GitBranch size={12} />}Nueva revisión
                    </button>
                  ) : null}
                  {versions[0] ? (
                    <button type="button" disabled={!!busy} onClick={() => act(`dup-${q.id}`, async () => {
                      const v = await repo.duplicate(versions[0].id, crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID());
                      setReview({ versionId: v.id });
                    })} className="px-3 py-1.5 rounded-lg bg-zinc-100 text-xs font-bold flex items-center gap-1 disabled:opacity-40">
                      <Copy size={12} />Duplicar como propuesta nueva
                    </button>
                  ) : null}
                </div>
              </div>
              <table className="w-full text-xs">
                <thead className="text-zinc-400 text-left"><tr><th className="py-1">Versión</th><th>Estado</th><th className="text-right pr-6">Total</th><th>Emitida</th><th /></tr></thead>
                <tbody>
                  {versions.map(v => (
                    <tr key={v.id} className="border-t border-zinc-100">
                      <td className="py-2 font-bold">{v.revision ? `R${v.revision}` : `Borrador ${v.seq}`}</td>
                      <td>
                        <span className={cn('px-2 py-0.5 rounded text-[10px] font-black uppercase',
                          v.status === 'emitida' ? 'bg-emerald-50 text-emerald-700' : v.status === 'borrador' ? 'bg-sky-50 text-sky-700'
                            : v.status === 'candidata' ? 'bg-violet-50 text-violet-700' : v.status === 'pdf_pendiente' ? 'bg-amber-50 text-amber-700' : 'bg-zinc-100 text-zinc-500')}>
                          {VERSION_STATUS_LABEL[v.status]}
                        </span>
                        {v.job?.status === 'fallido' ? <span className="ml-2 text-[10px] text-rose-600">PDF fallido ({v.job.attempts})</span> : null}
                      </td>
                      <td className="text-right font-bold pr-6">{formatCents(toCents(v.total_cents))}</td>
                      <td>{when(v.issued_at)}</td>
                      <td className="text-right">
                        <div className="flex justify-end gap-1">
                          {v.job?.status === 'fallido' ? (
                            <button type="button" onClick={() => act(`job-${v.id}`, async () => { await repo.retryJob(v.id); await repo.requestRender?.(v.id); })}
                              className="px-2 py-1 rounded bg-rose-50 text-rose-700 font-bold flex items-center gap-1"><RotateCcw size={12} />Reintentar PDF</button>
                          ) : null}
                          <button type="button" onClick={() => setReview({ versionId: v.id })} className="px-2 py-1 rounded bg-zinc-100 font-bold flex items-center gap-1">
                            <Eye size={12} />{v.status === 'borrador' || v.status === 'candidata' ? 'Revisar' : 'Ver'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        })}
      </section>

      <section className="space-y-2">
        <h4 className="text-[11px] font-black uppercase tracking-widest text-zinc-500">Historial de cargas</h4>
        {imports.length === 0 ? <p className="text-xs text-zinc-500">Sin cargas registradas.</p> : null}
        <div className="overflow-x-auto">
          <table className="w-full text-xs" data-testid="pmo-imports">
            <thead className="text-zinc-400 text-left"><tr><th className="py-1">Archivo</th><th>Estado</th><th>Páginas</th><th>Última actividad</th><th /></tr></thead>
            <tbody>
              {imports.map(i => (
                <tr key={i.id} className="border-t border-zinc-100 align-top">
                  <td className="py-2">
                    <p className="font-bold text-zinc-800 break-all">{i.file_name}</p>
                    <p className="text-[10px] text-zinc-400">{(i.file_size / 1024 / 1024).toFixed(2)} MB{i.file_sha256 ? ` · SHA-256 ${i.file_sha256.slice(0, 10)}…` : ''}</p>
                    {i.error_detail ? <p className="text-[10px] text-rose-600">{i.error_detail}</p> : null}
                  </td>
                  <td><span className="font-bold">{IMPORT_STATUS_LABEL[i.effective_status]}</span></td>
                  <td>{i.pages_saved}/{i.page_count ?? '—'}{Number(i.pages_pending_capture) > 0 ? <span className="text-amber-700"> · {i.pages_pending_capture} por capturar</span> : null}</td>
                  <td>{when(i.last_progress_at)}</td>
                  <td>
                    <div className="flex justify-end gap-1 flex-wrap">
                      {i.current_run_id && i.pages_saved > 0 ? (
                        <button type="button" onClick={() => setDetail(i)} className="px-2 py-1 rounded bg-zinc-100 font-bold flex items-center gap-1"><FileSearch size={12} />Consultar</button>
                      ) : null}
                      {RESUMABLE.has(i.effective_status) ? (
                        <>
                          <button type="button" onClick={() => setImporter({ resume: i })} className="px-2 py-1 rounded bg-indigo-50 text-indigo-700 font-bold flex items-center gap-1"><Play size={12} />Continuar</button>
                          <button type="button" disabled={!!busy} onClick={() => {
                            if (window.confirm('¿Cancelar la carga? Las páginas ya guardadas se conservan para consulta.')) {
                              void act(`cancel-${i.id}`, async () => { await repo.setImportStatus(i.id, 'cancelada', 'cancelada_usuario', 'Cancelada desde el historial'); });
                            }
                          }} className="px-2 py-1 rounded bg-zinc-100 font-bold flex items-center gap-1 disabled:opacity-40"><XCircle size={12} />Cancelar</button>
                        </>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {importer ? (
        <PmoImportDialog lead={lead} resume={importer.resume} targetQuoteId={importer.targetQuoteId}
          onClose={() => { setImporter(null); void refresh(); }}
          onDone={({ versionId, localPdf }) => { setImporter(null); setReview({ versionId, localPdf }); void refresh(); }} />
      ) : null}
      {review ? (
        <PmoReview versionId={review.versionId} localPdf={review.localPdf}
          onClose={() => { void review.localPdf?.destroy(); setReview(null); void refresh(); }} onChanged={() => void refresh()} />
      ) : null}
      {detail ? <PmoImportDetail imp={detail} onClose={() => setDetail(null)} /> : null}
    </div>
  );
};

/** Consulta de una carga desde la base, sin el PDF original: páginas reconstruidas y renglones extraídos. */
const PmoImportDetail: React.FC<{ imp: ImportOverview; onClose: () => void }> = ({ imp, onClose }) => {
  const { repo } = usePmo();
  const [pages, setPages] = useState<PageRow[]>([]);
  const [rows, setRows] = useState<SourceRowDb[] | null>(null);
  const [page, setPage] = useState(1);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!imp.current_run_id) return;
    Promise.all([repo.listPages(imp.current_run_id), repo.listSourceRows(imp.current_run_id)])
      .then(([p, r]) => { setPages(p); setRows(r); if (p[0]) setPage(p[0].page_number); })
      .catch(e => setError((e as Error).message));
  }, [repo, imp.current_run_id]);

  const pageRows = (rows ?? []).filter(r => r.page_number === page);
  return (
    <div className="fixed inset-0 z-[90] bg-zinc-900/50 flex items-stretch justify-center p-2 md:p-4" role="dialog" aria-modal="true" aria-label="Consulta de la carga">
      <div className="bg-white rounded-3xl w-full max-w-[1300px] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-100">
          <div>
            <h3 className="font-black text-zinc-900 flex items-center gap-2"><FilePlus2 size={16} />{imp.file_name}</h3>
            <p className="text-[11px] text-zinc-500">{IMPORT_STATUS_LABEL[imp.effective_status]} · {imp.pages_saved}/{imp.page_count ?? '—'} páginas guardadas · {rows?.length ?? '…'} renglones. Consulta desde la base; el original no se almacena.</p>
          </div>
          <button type="button" aria-label="Cerrar consulta" onClick={onClose} className="p-1.5 rounded-lg hover:bg-zinc-100"><XCircle size={18} /></button>
        </div>
        <div className="flex-1 overflow-auto p-5 grid grid-cols-1 lg:grid-cols-[540px_1fr] gap-5">
          {error ? <div role="alert" className="text-xs text-rose-700">{error}</div> : null}
          <div>{pages.length ? <PmoSourceViewer pages={pages} page={page} onPage={setPage} highlight={pageRows.flatMap(r => r.evidence ?? [])} /> : <Loader2 className="animate-spin text-zinc-400" />}</div>
          <div className="min-w-0">
            <h4 className="text-[11px] font-black uppercase tracking-widest text-zinc-500 mb-2">Renglones de la página {page} ({pageRows.length})</h4>
            <table className="w-full text-xs" data-testid="pmo-source-rows">
              <thead className="text-zinc-400 text-left"><tr><th className="py-1">Tipo</th><th>Clave</th><th>Descripción</th><th className="text-right">Cant.</th><th className="text-right">P. U.</th><th className="text-right">Importe</th></tr></thead>
              <tbody>
                {pageRows.map(r => {
                  const n = r.normalized;
                  const text = String(n.description ?? n.chapter ?? n.label ?? n.value ?? Object.values(r.columns).join(' '));
                  return (
                    <tr key={r.id} className={cn('border-t border-zinc-100 align-top', r.kind === 'rechazada' && 'text-rose-600')}>
                      <td className="py-1.5 text-zinc-500">{r.kind}</td>
                      <td>{String(n.item_key ?? '')}</td>
                      <td className="pr-2">{text}{r.rejected_reason ? <span className="block text-[10px]">{r.rejected_reason}</span> : null}</td>
                      <td className="text-right">{String(n.quantity ?? '')}</td>
                      <td className="text-right">{String(n.unit_price ?? '')}</td>
                      <td className="text-right font-bold">{n.amount_cents != null ? formatCents(BigInt(String(n.amount_cents))) : ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
