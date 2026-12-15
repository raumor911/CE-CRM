/** Contrato de datos de Cotizaciones PMO entre el navegador, PostgreSQL y el renderizador. */

export const PARSER_VERSION = 'pmo-etl/1.0';
export const EXTRACTOR_VERSION = 'pmo-etl/1.0';

/** Fragmento de texto de una página, en puntos y con origen arriba a la izquierda (ya girada a lectura normal). */
export interface Token { s: string; x: number; y: number; w: number; h: number }

export interface PageInput {
  pageNumber: number;
  width: number;
  height: number;
  rotation: number;
  tokens: Token[];
  /** La página pinta imágenes (un escaneo sin texto). */
  hasImages?: boolean;
  /** Fragmentos girados respecto a la lectura dominante: no se interpretan. */
  rotatedTokens?: number;
}

export type Severity = 'bloqueante' | 'aviso';
export type IncidentType =
  | 'columna_dudosa' | 'campo_ausente' | 'numero_ambiguo' | 'pagina_sin_leer' | 'union_pendiente'
  | 'diferencia_aritmetica' | 'partida_global' | 'resumen_ausente' | 'arrastre' | 'pagos';

export interface Incident {
  id: string;
  type: IncidentType;
  severity: Severity;
  status: 'abierta' | 'resuelta';
  detail: string;
  page?: number;
  field?: string;
  signature?: string;
  resolution?: string;
  resolved_by?: string;
  resolved_at?: string;
  difference_cents?: string;
}

/** Rectángulo normalizado 0–1: [x, y, ancho, alto] respecto a la página leída. */
export type Rect = [number, number, number, number];
export interface Evidence { field: string; page: number; text: string; rect: Rect }

export type SourceKind = 'capitulo' | 'partida' | 'continuacion' | 'subtotal' | 'arrastre' | 'total' | 'nota' | 'encabezado' | 'rechazada';

export interface SourceRow {
  source_key: string;
  kind: SourceKind;
  position: number;
  columns: Record<string, string>;
  normalized: Record<string, string | boolean | null>;
  evidence: Evidence[];
  incidents: Incident[];
  rejected_reason?: string | null;
}

export type ColumnId = 'key' | 'description' | 'unit' | 'quantity' | 'unit_price' | 'amount';
export interface ColumnBand { id: ColumnId; center: number; left: number; right: number }

/** Estado que pasa de una página a la siguiente; se guarda como punto de recuperación de cada página. */
export interface ExtractContext {
  columns: ColumnBand[] | null;
  chapter: string | null;
  convention: 'mx' | 'eu' | null;
  /** La última partida de la página anterior puede continuar en esta. */
  openItem: boolean;
  /** Ya apareció la sección de notas: lo que sigue no son partidas salvo una tabla nueva. */
  notesStarted: boolean;
  version: string;
}

export type PageStatus = 'guardada' | 'fallida' | 'pendiente_captura';
export type PageClass = 'tabla' | 'resumen' | 'mixta' | 'anexo' | 'portada' | 'vacia' | 'escaneo' | 'ilegible';

export interface PageLine { t: string; r: Rect; k?: 'h' | 'c' }

export interface PageResult {
  page_number: number;
  width: number;
  height: number;
  rotation: number;
  text: string;
  blocks: PageLine[];
  method: 'texto' | 'captura_manual' | 'sin_lectura';
  status: PageStatus;
  classification: PageClass;
  classification_reason?: string;
  warnings: string[];
  checkpoint: ExtractContext;
  error?: string;
  rows: SourceRow[];
  /** Solo en memoria: milisegundos de análisis. No se envía. */
  ms?: number;
}

export interface DraftItem {
  id: string;
  position: number;
  chapter: string | null;
  item_key: string | null;
  description: string;
  unit: string | null;
  quantity: string | null;
  unit_price: string | null;
  source_amount_cents: string | null;
  is_global: boolean;
  global_amount_cents: string | null;
  page: number | null;
  evidence: Evidence[];
  incidents: Incident[];
  extracted: Record<string, string | boolean | null>;
  sources: Array<{ source_key?: string; source_row_id?: string; role: 'principal' | 'continuacion' | 'union' | 'division' }>;
  status?: 'incluida' | 'excluida';
  origin?: 'extraida' | 'manual' | 'division';
  manual_reason?: string | null;
  reason?: string | null;
}

export interface Payment { label: string; pct: string }

export interface DraftHeader {
  issuer: Record<string, string>;
  client: { name?: string; company?: string; email?: string; raw?: string };
  project: { name?: string };
  architect: { name?: string; email?: string };
  scope: string;
  notes: string[];
  payments: Payment[];
  conditions: { validity?: string; delivery?: string; exclusions?: string[]; price_note?: string };
  printed: { subtotal_cents?: string; tax_rate?: string; tax_cents?: string; total_cents?: string; words?: string; source_date?: string;
    /** Condiciones de pago de la estimación (las fija el servidor al publicar). */
    payments?: Array<{ label: string; pct: string | number }> };
  incidents: Incident[];
}

/* ───────── Filas del servidor ───────── */

export type ImportStatus = 'iniciada' | 'en_proceso' | 'parcial' | 'fallida' | 'cancelada' | 'completada';
export interface ImportRow {
  id: string; lead_id: string; file_name: string; file_size: number; file_sha256: string | null; page_count: number | null;
  status: ImportStatus; error_code: string | null; error_detail: string | null; parser_version: string; current_run_id: string | null;
  created_by: string; created_at: string; updated_at: string; last_progress_at: string;
}
export interface ImportOverview extends ImportRow {
  effective_status: ImportStatus | 'interrumpida';
  pages_saved: number; pages_failed: number; pages_pending_capture: number;
  versions: Array<{ id: string; quote_id: string; status: VersionStatus; seq: number }>;
  open_incidents?: number;
}
export interface Limits {
  max_bytes: number; max_pages: number; max_items: number; max_rows_per_page: number; max_page_text: number;
  batch_pages: number; lease_seconds: number; max_page_ms: number; template_id: string;
  /** Diferencia con lo impreso que no bloquea la emisión (centavos). */
  reconcile_tolerance_cents?: number;
}
export interface RunRow { id: string; import_id: string; status: string; page_count: number; extractor_version: string }
export interface SavedPageRef { page_number: number; status: PageStatus; batch_id: string; checkpoint: ExtractContext | Record<string, never> }
export interface PageRow {
  run_id: string; page_number: number; width: number | null; height: number | null; rotation: number; text: string; blocks: PageLine[];
  method: string; status: PageStatus; classification: PageClass; classification_reason: string | null; warnings: string[];
  checkpoint: ExtractContext; error: string | null; saved_at: string;
}
export interface SourceRowDb extends SourceRow { id: string; run_id: string; page_number: number }

export type VersionStatus = 'borrador' | 'candidata' | 'descartada' | 'pdf_pendiente' | 'emitida';
export interface VersionItem {
  id: string; position: number; chapter: string | null; item_key: string | null; description: string; unit: string | null;
  quantity: string | number | null; unit_price: string | number | null; source_amount_cents: number | string | null;
  is_global: boolean; global_amount_cents: number | string | null; approved_amount_cents: number | string | null;
  status: 'incluida' | 'excluida'; origin: 'extraida' | 'manual' | 'division'; page: number | null;
  evidence: Evidence[]; incidents: Incident[]; extracted: Record<string, string | boolean | null>; manual_reason: string | null; additional: boolean;
  sources: Array<{ source_row_id: string; role: string; source_key: string }>;
}
export interface VersionJson {
  id: string; quote_id: string; lead_id: string; seq: number; revision: number | null; status: VersionStatus; folio: string | null;
  import_id: string | null; run_id: string | null; based_on_version_id: string | null; lock_version: number;
  issuer: Record<string, string>; client: DraftHeader['client']; project: DraftHeader['project']; architect: DraftHeader['architect'];
  scope: string; notes: string[]; payments: Payment[]; conditions: DraftHeader['conditions']; issue_date: string | null;
  printed: DraftHeader['printed']; tax_rate: string | number | null; adjustment_cents: number | string; adjustment_reason: string | null;
  items_subtotal_cents: number | string | null; approved_subtotal_cents: number | string | null; tax_cents: number | string | null;
  total_cents: number | string | null; incidents: Incident[]; open_blockers: number; template_id: string | null;
  pdf_path: string | null; pdf_sha256: string | null; pdf_bytes: number | null; issued_at: string | null; completed_at: string | null;
  created_at: string; updated_at: string; items: VersionItem[];
}
export interface QuoteSummary {
  id: string; lead_id: string; folio: string | null; created_at: string;
  versions: Array<Pick<VersionJson, 'id' | 'seq' | 'revision' | 'status' | 'total_cents' | 'issued_at' | 'pdf_sha256' | 'pdf_path' | 'created_at' | 'import_id'>
    & { job?: JobRow | null }>;
}
export interface JobRow {
  id: string; version_id: string; status: 'pendiente' | 'procesando' | 'completado' | 'fallido'; attempts: number; max_attempts: number;
  last_error: string | null; next_attempt_at: string; output_path: string; completed_at: string | null;
}
export interface AuditRow {
  id: number; entity: string; entity_id: string | null; field: string | null; action: string; before: unknown; after: unknown;
  reason: string | null; actor: string | null; created_at: string;
}

export interface SaveDraftPatch {
  fields?: Partial<Record<'issuer' | 'client' | 'project' | 'architect' | 'scope' | 'notes' | 'payments' | 'conditions' | 'issue_date'
    | 'tax_rate' | 'adjustment_cents' | 'adjustment_reason', unknown>>;
  items?: Array<Record<string, unknown>>;
  resolutions?: Array<{ item_id?: string; incident_id: string; resolution: string }>;
  reason?: string;
  /** Motivo cuando las condiciones de pago difieren de las de la estimación. */
  payments_reason?: string;
}

export const VERSION_STATUS_LABEL: Record<VersionStatus, string> = {
  borrador: 'Borrador', candidata: 'Reanálisis por revisar', descartada: 'Descartada', pdf_pendiente: 'PDF en proceso', emitida: 'Emitida',
};
export const IMPORT_STATUS_LABEL: Record<ImportOverview['effective_status'], string> = {
  iniciada: 'Iniciada', en_proceso: 'En proceso', parcial: 'Parcial', fallida: 'Fallida', cancelada: 'Cancelada',
  completada: 'Completada', interrumpida: 'Interrumpida',
};
