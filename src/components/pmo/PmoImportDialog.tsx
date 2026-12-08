import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, FileUp, Loader2, Pause, Play, RotateCcw, ShieldCheck, X } from 'lucide-react';
import { QuoteIssuer } from '../../config/quoteDefaults';
import { ImportSession, type SessionState } from '../../pmo/importSession';
import type { LocalPdf } from '../../pmo/pdfSource';
import { usePmo } from '../../pmo/context';
import type { ImportOverview } from '../../pmo/types';
import { cn } from '../../lib/utils';

const PHASE_LABEL: Record<SessionState['phase'], string> = {
  registrando: 'Registrando la carga…', sin_registrar: 'Carga sin registrar', validando: 'Validando el archivo en este navegador…',
  analizando: 'Analizando y guardando por lotes…', pausada: 'Carga en pausa', confirmar_asociacion: 'Confirma el expediente',
  publicando: 'Armando el borrador desde lo guardado…', completada: 'Borrador listo', fallida: 'La carga no se completó',
  cancelada: 'Carga cancelada', rechazada: 'Archivo fuera de los límites comprobados',
};

interface Props {
  lead: { id: string; lead_name?: string | null; project_name?: string | null };
  /** Reanudar una carga parcial o interrumpida (pide volver a elegir el original). */
  resume?: ImportOverview | null;
  /** Reanálisis de una propuesta existente: el resultado queda como versión candidata. */
  targetQuoteId?: string | null;
  onClose: () => void;
  /** Al terminar: abre la revisión. Entrega el documento en memoria para resaltar evidencia en esta sesión. */
  onDone: (r: { versionId: string; localPdf: LocalPdf | null; session: ImportSession }) => void;
}

export const PmoImportDialog: React.FC<Props> = ({ lead, resume, targetQuoteId, onClose, onDone }) => {
  const { repo, loadPdfjs } = usePmo();
  const [session, setSession] = useState<ImportSession | null>(null);
  const [state, setState] = useState<SessionState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const handedOff = useRef(false);

  useEffect(() => () => { if (!handedOff.current) void session?.dispose(); }, [session]);
  // Aviso al cerrar la pestaña mientras hay trabajo sin confirmar (lo confirmado no se pierde).
  useEffect(() => {
    const busy = state && ['registrando', 'validando', 'analizando', 'publicando'].includes(state.phase);
    if (!busy) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [state?.phase]);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    try {
      const pdfjs = await loadPdfjs();
      const s = new ImportSession({ repo, pdfjs, leadId: lead.id, lead, issuer: { companyName: QuoteIssuer.companyName }, targetQuoteId }, resume ?? undefined);
      setSession(s);
      s.subscribe(setState);
      const st = resume ? await s.resume(file) : await s.start(file);
      if (st.phase === 'completada' && st.versionId) { handedOff.current = true; onDone({ versionId: st.versionId, localPdf: s.localPdf, session: s }); }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const act = async (fn: () => Promise<SessionState>) => {
    try {
      const st = await fn();
      if (st.phase === 'completada' && st.versionId && session) { handedOff.current = true; onDone({ versionId: st.versionId, localPdf: session.localPdf, session }); }
    } catch (e) { setError((e as Error).message); }
  };

  const total = state?.pageCount ?? 0;
  const pct = (n: number) => (total ? Math.round((n / total) * 100) : 0);
  const running = state && ['registrando', 'validando', 'analizando', 'publicando'].includes(state.phase);

  return (
    <div className="fixed inset-0 z-[80] bg-zinc-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Incorporar estimación">
      <div className="bg-white rounded-3xl shadow-xl w-full max-w-lg p-6 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-lg font-black text-zinc-900">{resume ? 'Continuar carga' : targetQuoteId ? 'Reanalizar estimación' : 'Incorporar estimación'}</h3>
            <p className="text-xs text-zinc-500">{resume ? `Selecciona de nuevo el original: ${resume.file_name}` : 'PDF de la estimación de obra.'}</p>
          </div>
          <button type="button" aria-label="Cerrar" onClick={onClose} disabled={!!running} className="p-1.5 rounded-lg hover:bg-zinc-100 disabled:opacity-30"><X size={18} /></button>
        </div>

        <div className="flex items-start gap-2 rounded-xl bg-emerald-50 border border-emerald-200 p-3 text-[11px] text-emerald-800">
          <ShieldCheck size={16} className="shrink-0 mt-0.5" />
          <p>El PDF se lee solo en este navegador y no se sube. Se guardan el registro de la carga, su huella y los datos extraídos por página para consultarlos después sin el archivo.</p>
        </div>

        {!state || state.phase === 'fallida' && !session?.state.runId ? (
          <label className="block border-2 border-dashed border-zinc-300 rounded-2xl p-6 text-center cursor-pointer hover:border-indigo-400">
            <FileUp className="mx-auto text-zinc-400 mb-2" />
            <span className="text-sm font-bold text-zinc-700">{state ? 'Elegir otro archivo' : 'Elegir PDF'}</span>
            <input ref={inputRef} type="file" accept="application/pdf,.pdf" className="sr-only" data-testid="pmo-file"
              onChange={e => { void pick(e.target.files?.[0]); e.target.value = ''; }} />
          </label>
        ) : null}

        {state ? (
          <div className="space-y-3" aria-live="polite">
            <div className="flex items-center gap-2">
              {running ? <Loader2 size={16} className="animate-spin text-indigo-600" /> : state.phase === 'completada' ? <CheckCircle2 size={16} className="text-emerald-600" />
                : <AlertCircle size={16} className={state.phase === 'pausada' || state.phase === 'confirmar_asociacion' ? 'text-amber-600' : 'text-rose-600'} />}
              <p className="text-sm font-bold text-zinc-800" data-testid="pmo-phase">{PHASE_LABEL[state.phase]}</p>
            </div>
            {state.fileName ? <p className="text-xs text-zinc-500 truncate">{state.fileName}{total ? ` · ${total} página(s)` : ''}</p> : null}
            {total ? (
              <div className="space-y-2">
                <Bar label="Analizadas en este navegador" value={Math.min(total, state.analyzed + (resume?.pages_saved ? Number(resume.pages_saved) : 0))} total={total} tone="sky" />
                <Bar label="Confirmadas en el servidor" value={state.saved} total={total} tone="emerald" />
                <p className="text-[11px] text-zinc-500">{pct(state.saved)} % confirmado. Si se corta la conexión o cierras la pestaña, lo confirmado se conserva.</p>
              </div>
            ) : null}
            {state.pendingCapture ? <p className="text-[11px] text-amber-700">{state.pendingCapture} página(s) sin texto (escaneo) quedarán como incidencia para capturar o justificar.</p> : null}
            {state.message ? <p className={cn('text-xs rounded-xl p-3', state.phase === 'completada' ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800')}>{state.message}</p> : null}
            {state.phase === 'confirmar_asociacion' ? (
              <div className="rounded-xl border border-amber-200 p-3 space-y-2 text-xs">
                <p>Documento: <b>{state.detected?.client ?? '—'}</b> · {state.detected?.project ?? '—'}</p>
                <p>Expediente: <b>{lead.lead_name ?? '—'}</b> · {lead.project_name ?? '—'}</p>
                <div className="flex gap-2">
                  <button type="button" onClick={() => session?.confirmAssociation(true)} className="px-3 py-2 rounded-lg bg-amber-600 text-white font-bold">Sí, corresponde a este expediente</button>
                  <button type="button" onClick={() => session?.confirmAssociation(false)} className="px-3 py-2 rounded-lg bg-zinc-100 font-bold">No, cancelar</button>
                </div>
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {state.phase === 'analizando' ? <Btn onClick={() => session?.pause()} icon={<Pause size={14} />}>Pausar</Btn> : null}
              {state.phase === 'pausada' && session?.localPdf ? <Btn primary onClick={() => act(() => session.continue())} icon={<Play size={14} />}>Continuar</Btn> : null}
              {state.phase === 'sin_registrar' ? <Btn primary onClick={() => act(() => session!.retryRegister())} icon={<RotateCcw size={14} />}>Reintentar registro</Btn> : null}
              {running || state.phase === 'pausada' || state.phase === 'sin_registrar' ? (
                <Btn onClick={() => { if (window.confirm('¿Cancelar la carga? Lo confirmado queda en el historial.')) void session?.cancel(); }} icon={<X size={14} />}>Cancelar carga</Btn>
              ) : null}
            </div>
          </div>
        ) : null}
        {error ? <p role="alert" className="text-xs text-rose-700 bg-rose-50 rounded-xl p-3">{error}</p> : null}
      </div>
    </div>
  );
};

const Bar: React.FC<{ label: string; value: number; total: number; tone: 'sky' | 'emerald' }> = ({ label, value, total, tone }) => (
  <div>
    <div className="flex justify-between text-[11px] font-bold text-zinc-600"><span>{label}</span><span>{value} / {total}</span></div>
    <div className="h-2 rounded-full bg-zinc-100 overflow-hidden" role="progressbar" aria-label={label} aria-valuenow={value} aria-valuemax={total}>
      <div className={cn('h-full transition-all', tone === 'sky' ? 'bg-sky-500' : 'bg-emerald-500')} style={{ width: `${total ? (value / total) * 100 : 0}%` }} />
    </div>
  </div>
);

const Btn: React.FC<{ onClick: () => void; icon: React.ReactNode; primary?: boolean; children: React.ReactNode }> = ({ onClick, icon, primary, children }) => (
  <button type="button" onClick={onClick}
    className={cn('px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5', primary ? 'bg-indigo-600 text-white hover:bg-indigo-700' : 'bg-zinc-100 text-zinc-700 hover:bg-zinc-200')}>
    {icon}{children}
  </button>
);
