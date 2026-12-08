/**
 * Controlador de una carga de estimación. Orden de la ET §11.1:
 *   registrar intento (antes de validar) → validar en memoria → huella SHA-256 → iniciar/reanudar análisis →
 *   analizar y guardar por lotes con punto de recuperación → ensamblar desde lo guardado → publicar borrador.
 * El PDF original solo existe en memoria del navegador; al servidor viajan texto, coordenadas y valores extraídos.
 */
import { analyzePage, assembleDraft, associationMismatch, initialContext } from './extract';
import { openLocalPdf, PdfOpenFailure, sha256Hex, type LocalPdf, type PdfjsLike } from './pdfSource';
import { PmoError, type PagePayload, type PmoRepo } from './repo';
import { EXTRACTOR_VERSION, PARSER_VERSION, type ExtractContext, type ImportOverview, type Limits, type PageResult } from './types';

export type Phase =
  | 'registrando' | 'sin_registrar' | 'validando' | 'analizando' | 'pausada' | 'confirmar_asociacion' | 'publicando'
  | 'completada' | 'fallida' | 'cancelada' | 'rechazada';

export interface SessionState {
  importId: string;
  runId: string | null;
  phase: Phase;
  fileName: string;
  pageCount: number | null;
  analyzed: number;
  saved: number;
  failedPages: number[];
  pendingCapture: number;
  message: string | null;
  quoteId: string | null;
  versionId: string | null;
  detected: { client?: string; project?: string } | null;
  metrics: { startedAt: number; pageMs: number[]; batches: number; retries: number; finishedAt?: number };
}

export interface FileLike { name: string; size: number; arrayBuffer(): Promise<ArrayBuffer> }

export interface SessionDeps {
  repo: PmoRepo;
  pdfjs: PdfjsLike;
  leadId: string;
  lead: { lead_name?: string | null; project_name?: string | null };
  issuer: Record<string, string>;
  newId?: () => string;
  /** Espera entre reintentos; inyectable en pruebas. */
  sleep?: (ms: number) => Promise<void>;
  /** Reanálisis: la versión resultante queda como candidata de esta propuesta. */
  targetQuoteId?: string | null;
  /** Prueba de corte: se detiene (como si se cerrara la pestaña) tras guardar esta página. */
  stopAfterPage?: number;
}

const uuid = () => globalThis.crypto.randomUUID();
const defaultSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export class ImportSession {
  state: SessionState;
  private listeners = new Set<(s: SessionState) => void>();
  private pdf: LocalPdf | null = null;
  private bytes: Uint8Array | null = null;
  private limits: Limits | null = null;
  private stopRequested: 'pausa' | 'cancelar' | null = null;
  private unsent: PagePayload[] = [];
  private pendingBatchId: string | null = null;
  private publishOp = uuid();
  private quoteId: string;
  private versionId = uuid();
  private assembled: ReturnType<typeof assembleDraft> | null = null;
  private associationResolver: ((ok: boolean) => void) | null = null;
  private file: FileLike | null = null;
  private resumeFrom: ImportOverview | null = null;
  private deps: SessionDeps;

  constructor(deps: SessionDeps, resume?: ImportOverview) {
    this.deps = deps;
    this.quoteId = deps.targetQuoteId ?? uuid();
    this.resumeFrom = resume ?? null;
    this.state = {
      importId: resume?.id ?? (deps.newId ?? uuid)(), runId: null, phase: 'registrando', fileName: resume?.file_name ?? '',
      pageCount: resume?.page_count ?? null, analyzed: 0, saved: resume?.pages_saved ?? 0, failedPages: [], pendingCapture: 0,
      message: null, quoteId: null, versionId: null, detected: null, metrics: { startedAt: Date.now(), pageMs: [], batches: 0, retries: 0 },
    };
  }

  subscribe(fn: (s: SessionState) => void): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<SessionState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn(this.state);
  }

  /** Documento en memoria para resaltar la evidencia durante la revisión de esta sesión. */
  get localPdf(): LocalPdf | null { return this.pdf; }

  /** Inicia una carga nueva. Lo primero es registrar el intento, antes de leer el archivo. */
  async start(file: FileLike): Promise<SessionState> {
    this.file = file;
    this.set({ fileName: file.name, phase: 'registrando', message: null });
    if (!(await this.register())) return this.state;
    return this.process();
  }

  /** Reintenta el registro con el MISMO identificador («Carga sin registrar»). */
  async retryRegister(): Promise<SessionState> {
    if (!this.file) throw new Error('No hay archivo seleccionado');
    if (!(await this.register())) return this.state;
    return this.process();
  }

  /** Reanuda una carga parcial o interrumpida: exige volver a seleccionar el original (misma huella). */
  async resume(file: FileLike): Promise<SessionState> {
    if (!this.resumeFrom) throw new Error('No hay carga para reanudar');
    this.file = file;
    this.set({ fileName: this.resumeFrom.file_name, phase: 'validando', message: null });
    return this.process();
  }

  /** Continúa tras una pausa o un corte de red, con los resultados aún en memoria. */
  async continue(): Promise<SessionState> {
    this.stopRequested = null;
    return this.process();
  }

  pause() { this.stopRequested = 'pausa'; }

  async cancel(): Promise<SessionState> {
    this.stopRequested = 'cancelar';
    if (['pausada', 'sin_registrar', 'fallida', 'confirmar_asociacion'].includes(this.state.phase)) await this.doCancel();
    return this.state;
  }

  confirmAssociation(ok: boolean) {
    this.associationResolver?.(ok);
  }

  async dispose() {
    await this.pdf?.destroy();
    this.pdf = null;
    this.bytes = null;
    this.unsent = [];
  }

  private async register(): Promise<boolean> {
    const f = this.file!;
    try {
      const r = await this.deps.repo.registerImport(this.state.importId, this.deps.leadId, f.name, f.size, PARSER_VERSION);
      this.limits = r.limits;
      if (r.import.status === 'fallida') {
        this.set({ phase: 'rechazada', message: r.import.error_detail ?? 'El archivo excede el límite comprobado.' });
        return false;
      }
      return true;
    } catch (e) {
      if (e instanceof PmoError && e.kind !== 'network') {
        this.set({ phase: 'fallida', message: e.message });
        return false;
      }
      this.set({ phase: 'sin_registrar', message: 'Carga sin registrar: no hubo conexión con el servidor. Reintenta; se usará el mismo identificador.' });
      return false;
    }
  }

  private async failImport(code: string, detail: string) {
    await this.deps.repo.setImportStatus(this.state.importId, 'fallida', code, detail).catch(() => {});
    this.set({ phase: 'fallida', message: detail });
    await this.dispose();
  }

  private async doCancel() {
    await this.deps.repo.setImportStatus(this.state.importId, 'cancelada', 'cancelada_por_usuario', 'La persona canceló la carga.').catch(() => {});
    this.set({ phase: 'cancelada', message: 'Carga cancelada. Lo confirmado queda en el historial.' });
    await this.dispose();
  }

  private async process(): Promise<SessionState> {
    const { repo } = this.deps;
    try {
      // 1. Validar y leer en memoria.
      if (!this.pdf) {
        this.set({ phase: 'validando' });
        const buf = await this.file!.arrayBuffer();
        this.bytes = new Uint8Array(buf);
        const sha = await sha256Hex(this.bytes);
        if (this.resumeFrom?.file_sha256 && this.resumeFrom.file_sha256 !== sha) {
          this.bytes = null;
          this.set({ phase: 'fallida', message: 'Ese archivo no es el original de esta carga: la huella SHA-256 no coincide. Selecciona el mismo PDF o inicia otra carga.' });
          return this.state;
        }
        try {
          this.pdf = await openLocalPdf(this.deps.pdfjs, this.bytes);
        } catch (e) {
          const f = e instanceof PdfOpenFailure ? e : new PdfOpenFailure('pdf_corrupto', 'El PDF está dañado o no se puede abrir.');
          await this.failImport(f.code, f.message);
          return this.state;
        }
        // 2. Huella y análisis (nuevo o reanudado).
        const resumeRun = this.resumeFrom?.current_run_id ?? null;
        const runId = this.state.runId ?? resumeRun ?? uuid();
        const started = await repo.startRun(this.state.importId, runId, sha, this.pdf.numPages, EXTRACTOR_VERSION);
        this.limits = started.limits;
        if (started.rejected) {
          this.set({ phase: 'rechazada', pageCount: this.pdf.numPages,
            message: `El documento tiene ${this.pdf.numPages} páginas; el máximo comprobado es ${started.limits.max_pages}.` });
          await this.dispose();
          return this.state;
        }
        this.savedPages = new Map((started.pages ?? []).map(p => [p.page_number, p]));
        this.set({ runId: started.run!.id, pageCount: this.pdf.numPages, saved: [...this.savedPages.values()].filter(p => p.status !== 'fallida').length });
      }
      return await this.runPages();
    } catch (e) {
      return this.handleError(e);
    }
  }

  private savedPages = new Map<number, { page_number: number; status: string; checkpoint: unknown }>();
  private contexts = new Map<number, ExtractContext>();

  private ctxBefore(page: number): ExtractContext {
    if (page === 1) return initialContext();
    const local = this.contexts.get(page - 1);
    if (local) return local;
    const saved = this.savedPages.get(page - 1)?.checkpoint as ExtractContext | undefined;
    if (saved && 'version' in saved) return saved;
    return initialContext();
  }

  private async runPages(): Promise<SessionState> {
    const { repo } = this.deps;
    const pdf = this.pdf!;
    const limits = this.limits!;
    const batchSize = Math.max(1, limits.batch_pages);
    this.set({ phase: 'analizando', message: null });
    // Primero lo que quedó en memoria sin confirmar (corte de red).
    if (this.unsent.length && !(await this.flush())) return this.state;
    for (let n = 1; n <= pdf.numPages; n++) {
      const saved = this.savedPages.get(n);
      if (saved && saved.status !== 'fallida') continue;
      if (this.unsent.some(p => p.page_number === n)) continue;
      if (this.stopRequested) return this.stop();
      const result = await this.analyze(n, limits.max_page_ms);
      this.contexts.set(n, result.checkpoint);
      const { ms, ...payload } = result;
      if (ms != null) this.state.metrics.pageMs.push(ms);
      this.unsent.push(payload);
      this.set({ analyzed: this.state.analyzed + 1 });
      if (this.unsent.length >= batchSize || n === pdf.numPages || this.deps.stopAfterPage === n) {
        if (!(await this.flush())) return this.state;
      }
      if (this.deps.stopAfterPage === n) {
        // Simula el cierre de la pestaña: no se avisa al servidor; la carga quedará «interrumpida».
        await this.dispose();
        this.set({ phase: 'pausada', message: `Sesión cerrada tras la página ${n}.` });
        return this.state;
      }
    }
    if (this.unsent.length && !(await this.flush())) return this.state;
    return this.publish();
  }

  private async analyze(n: number, maxMs: number): Promise<PageResult> {
    const t0 = Date.now();
    const ctx = this.ctxBefore(n);
    try {
      const input = await withTimeout(this.pdf!.readPage(n), maxMs);
      const r = analyzePage(input, ctx);
      const limits = this.limits!;
      if (r.text.length > limits.max_page_text) r.text = r.text.slice(0, limits.max_page_text);
      if (r.rows.length > limits.max_rows_per_page) {
        return { ...failedPage(n, ctx, `La página tiene ${r.rows.length} renglones; el máximo comprobado es ${limits.max_rows_per_page}.`), ms: Date.now() - t0 };
      }
      return { ...r, ms: Date.now() - t0 };
    } catch (e) {
      return { ...failedPage(n, ctx, (e as Error).message === 'timeout' ? `La página tardó más de ${maxMs} ms.` : 'No se pudo leer la página.'), ms: Date.now() - t0 };
    }
  }

  /** Envía el lote en memoria; reintenta con el mismo identificador de lote. */
  private async flush(): Promise<boolean> {
    if (!this.unsent.length) return true;
    const { repo } = this.deps;
    const sleep = this.deps.sleep ?? defaultSleep;
    this.pendingBatchId ??= uuid();
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await repo.savePages(this.state.runId!, this.pendingBatchId, this.unsent);
        for (const p of this.unsent) this.savedPages.set(p.page_number, { page_number: p.page_number, status: p.status, checkpoint: p.checkpoint });
        const failed = [...this.savedPages.values()].filter(p => p.status === 'fallida').map(p => p.page_number);
        const pending = [...this.savedPages.values()].filter(p => p.status === 'pendiente_captura').length;
        this.unsent = [];
        this.pendingBatchId = null;
        this.state.metrics.batches++;
        this.set({ saved: res.pages_saved, failedPages: failed, pendingCapture: pending });
        return true;
      } catch (e) {
        if (e instanceof PmoError && e.kind !== 'network') throw e;
        this.state.metrics.retries++;
        await sleep(500 * 2 ** attempt);
      }
    }
    await repo.setImportStatus(this.state.importId, 'parcial', 'sin_conexion', 'Corte de conexión durante la carga.').catch(() => {});
    this.set({ phase: 'pausada', message: `Sin conexión. Hay ${this.state.saved} página(s) confirmadas; ${this.unsent.length} analizada(s) esperan en este navegador. Continúa cuando vuelva la red.` });
    return false;
  }

  private async stop(): Promise<SessionState> {
    if (this.stopRequested === 'cancelar') { await this.doCancel(); return this.state; }
    if (!(await this.flush())) return this.state;
    await this.deps.repo.setImportStatus(this.state.importId, 'parcial', 'pausada', 'La persona pausó la carga.').catch(() => {});
    this.set({ phase: 'pausada', message: `Carga pausada con ${this.state.saved} de ${this.state.pageCount} página(s) confirmadas.` });
    return this.state;
  }

  private async publish(): Promise<SessionState> {
    const { repo } = this.deps;
    const failed = [...this.savedPages.values()].filter(p => p.status === 'fallida').map(p => p.page_number);
    if (failed.length) {
      this.set({ phase: 'pausada', failedPages: failed,
        message: `No se pudieron leer las páginas ${failed.join(', ')}. Reintenta antes de crear el borrador.` });
      return this.state;
    }
    this.set({ phase: 'publicando' });
    // El borrador se arma con lo GUARDADO en el servidor: otra sesión obtendría exactamente lo mismo.
    if (!this.assembled) {
      const [pages, rows] = await Promise.all([repo.listPages(this.state.runId!), repo.listSourceRows(this.state.runId!)]);
      this.assembled = assembleDraft(pages, rows, { newId: uuid, issuer: this.deps.issuer });
    }
    const a = this.assembled;
    if (!this.associationChecked && associationMismatch(a.detected, this.deps.lead)) {
      this.set({ phase: 'confirmar_asociacion', detected: a.detected,
        message: 'El cliente o proyecto del documento no coincide con este expediente. Confirma que corresponde antes de continuar.' });
      const ok = await new Promise<boolean>(res => { this.associationResolver = res; });
      this.associationResolver = null;
      if (!ok) { await this.doCancel(); return this.state; }
      await repo.confirmAssociation(this.state.importId, a.detected);
      this.associationChecked = true;
      this.set({ phase: 'publicando' });
    }
    const pub = await repo.publishDraft(this.state.runId!, this.publishOp, this.quoteId, this.versionId, a.header, a.items);
    this.state.metrics.finishedAt = Date.now();
    this.set({ phase: 'completada', quoteId: pub.quote_id, versionId: pub.version_id,
      message: pub.status === 'candidata' ? 'Reanálisis listo: revísalo y decide si reemplaza al borrador.' : 'Borrador listo para revisión.' });
    return this.state;
  }

  private associationChecked = false;

  private async handleError(e: unknown): Promise<SessionState> {
    if (e instanceof PmoError && e.kind === 'network') {
      this.set({ phase: 'pausada', message: 'Sin conexión con el servidor. Lo confirmado está a salvo; continúa cuando vuelva la red.' });
      return this.state;
    }
    const msg = e instanceof Error ? e.message : String(e);
    this.set({ phase: 'fallida', message: msg });
    return this.state;
  }
}

function failedPage(n: number, ctx: ExtractContext, error: string): PageResult {
  return {
    page_number: n, width: 612, height: 792, rotation: 0, text: '', blocks: [], method: 'sin_lectura', status: 'fallida',
    classification: 'ilegible', classification_reason: error, warnings: [], checkpoint: ctx, error, rows: [],
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}
