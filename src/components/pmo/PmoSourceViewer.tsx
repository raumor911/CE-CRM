import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, FileWarning } from 'lucide-react';
import type { LocalPdf } from '../../pmo/pdfSource';
import type { Evidence, PageRow } from '../../pmo/types';
import { cn } from '../../lib/utils';

const CLASS_LABEL: Record<string, string> = {
  tabla: 'Tabla', resumen: 'Resumen', mixta: 'Tabla y resumen', anexo: 'Anexo', portada: 'Portada', vacia: 'Vacía', escaneo: 'Escaneo', ilegible: 'Ilegible',
};

/**
 * Página del documento fuente con la evidencia resaltada. Con el original en memoria (misma sesión) se pinta la
 * página; sin él, se reconstruye desde el texto y las posiciones guardados en la base (consulta posterior).
 */
export const PmoSourceViewer: React.FC<{
  pages: PageRow[];
  page: number;
  onPage: (n: number) => void;
  highlight?: Evidence[];
  localPdf?: LocalPdf | null;
}> = ({ pages, page, onPage, highlight = [], localPdf }) => {
  const row = pages.find(p => p.page_number === page);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [rendered, setRendered] = useState(false);
  const width = 520;
  const ratio = row?.width && row?.height ? Number(row.height) / Number(row.width) : 792 / 612;
  const height = width * ratio;

  useEffect(() => {
    let alive = true;
    setRendered(false);
    if (!localPdf || !canvasRef.current || !row) return;
    const scale = width / Number(row.width ?? 612);
    localPdf.renderPage(page, canvasRef.current, scale * (window.devicePixelRatio || 1))
      .then(() => { if (alive) setRendered(true); })
      .catch(() => { if (alive) setRendered(false); });
    return () => { alive = false; };
  }, [localPdf, page, row?.width]);

  const marks = highlight.filter(e => e.page === page && Array.isArray(e.rect));
  const total = pages.length;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button type="button" aria-label="Página anterior" disabled={page <= 1} onClick={() => onPage(page - 1)}
            className="p-1.5 rounded-lg hover:bg-zinc-100 disabled:opacity-30"><ChevronLeft size={16} /></button>
          <select aria-label="Página" value={page} onChange={e => onPage(Number(e.target.value))}
            className="text-xs font-bold border border-zinc-200 rounded-lg px-2 py-1">
            {pages.map(p => <option key={p.page_number} value={p.page_number}>Página {p.page_number} · {CLASS_LABEL[p.classification] ?? p.classification}</option>)}
          </select>
          <button type="button" aria-label="Página siguiente" disabled={page >= total} onClick={() => onPage(page + 1)}
            className="p-1.5 rounded-lg hover:bg-zinc-100 disabled:opacity-30"><ChevronRight size={16} /></button>
        </div>
        <span className={cn('text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded',
          localPdf && rendered ? 'bg-emerald-100 text-emerald-700' : 'bg-zinc-100 text-zinc-600')}>
          {localPdf && rendered ? 'Original en memoria' : 'Reconstruida desde lo guardado'}
        </span>
      </div>
      <div className="relative border border-zinc-200 bg-white shadow-sm overflow-hidden" style={{ width, height }} data-testid="pmo-page">
        {localPdf ? <canvas ref={canvasRef} style={{ width, height, display: rendered ? 'block' : 'none' }} /> : null}
        {(!localPdf || !rendered) && row ? (
          row.status === 'pendiente_captura' || row.status === 'fallida' ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-6 text-zinc-500">
              <FileWarning size={28} className="mb-2" />
              <p className="text-xs font-bold">{row.status === 'fallida' ? 'Página no leída' : 'Página sin texto (escaneo)'}</p>
              <p className="text-[11px] mt-1">{row.classification_reason ?? row.error}</p>
            </div>
          ) : (
            row.blocks.map((b, i) => (
              <div key={i} className={cn('absolute whitespace-nowrap leading-none text-zinc-800', b.k === 'c' && 'font-bold', b.k === 'h' && 'font-bold text-zinc-500')}
                style={{ left: b.r[0] * width, top: b.r[1] * height, fontSize: Math.max(6, b.r[3] * height * 0.95) }}>{b.t}</div>
            ))
          )
        ) : null}
        {marks.map((m, i) => (
          <div key={i} className="absolute border-2 border-amber-500 bg-amber-300/25 rounded-sm pointer-events-none"
            style={{ left: m.rect[0] * width - 2, top: m.rect[1] * height - 2, width: m.rect[2] * width + 4, height: m.rect[3] * height + 4 }}
            title={`${m.field}: ${m.text}`} />
        ))}
      </div>
      {row?.warnings?.length ? <p className="text-[11px] text-amber-700">{row.warnings.join(' ')}</p> : null}
    </div>
  );
};
