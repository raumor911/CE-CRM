export type Sentiment = 'Entusiasta' | 'Dudoso' | 'Preocupado' | string;

export const PMO_STAGES = ['Necesidad', 'Diseño', 'Propuesta', 'Manufactura', 'Entrega'] as const;
export type PMOStage = typeof PMO_STAGES[number];

export interface Lead {
  id: string; // UUID
  project_name: string;
  stage: 'Ingreso' | 'Briefing' | 'Propuesta' | 'Cierre';
  pmo_stage?: PMOStage | null;
  budget?: number;
  last_activity: string;
  sentiment_label: Sentiment;
  main_image_url: string;
  lead_name: string;
  email?: string;
  phone: string;
  category: 'Compra Contenedor' | 'Proyecto' | '10 ft Modificado' | 'Renta Contenedor' | 'Renta Oficina 20 ft' | 'Cliente convertido';
  contact_info?: string;
  calendar_event_id?: string;
  ai_suggested_questions?: string[];
  whatsapp_interaction_count?: number;
  stage_entry_timestamp?: string;
  checklist_briefing?: {
    m2: boolean;
    deadlines: boolean;
  };
  ai_notes?: string;
  price_history?: { date: string; amount: number }[];
  is_priority?: boolean;
  is_archived?: boolean;
  archive_reason?: string;
  archived_at?: string;
  created_at?: string;
  assigned_to?: string;
  user_id?: string;
  payment_confirmed?: boolean;      // TRUE cuando se confirma el adelanto
  monto_anticipo_real?: number;     // Monto real depositado
  contract_signed_at?: string;      // Timestamp real en base de datos
  paid_at?: string | null;          // Día real de recepción del anticipo (yyyy-MM-dd)
}

export interface LeadDocument {
  id: string;
  lead_id: string;
  file_name: string;
  file_path: string;
  file_size: number;
  file_type: string;
  created_at: string;
}

export type ProductType = 'Oficina' | '20 DC' | '40 DC' | '40 HC';
export type ProductCondition = 'Nuevo' | 'Usado';
export type ProductLocation = 'Patio principal' | 'Taller' | 'Instalaciones del cliente' | 'Otra ubicación';
export type ProductOperationalStatus = 'Disponible' | 'Reservada' | 'Rentada' | 'En modificación' | 'Vendido' | 'Mantenimiento' | 'Fuera de servicio' | 'En retorno' | 'Inspección';

export interface Product {
  id: string;
  product_type: ProductType;
  internal_id: string;
  physical_number?: string;
  condition: ProductCondition;
  location: ProductLocation;
  location_detail?: string;
  operational_status: ProductOperationalStatus;
  available_for_sale: boolean;
  available_for_rent: boolean;
  available_for_modification: boolean;
  notes?: string;
  created_by?: string;
  created_at: string;
  updated_at: string;
  active_assignment?: {
    rental_id: string;
    assigned_at: string;
    rental: {
      customer_name: string;
      project_name: string | null;
    };
  };
  /** Proyecto de PMO para el que se modifica. No es columna: sale de modification_inventory_assignments. */
  active_modification?: {
    id: string;
    lead_id: string;
    assigned_at: string;
    lead: { lead_name: string; project_name: string } | null;
  } | null;
}

export interface InventoryAssignment {
  id: string;
  rental_id: string;
  inventory_product_id: string;
  /** Renglón económico de la renta. Nulo en asignaciones históricas o sin renglón propio. */
  rental_item_id?: string | null;
  assigned_at: string;
  released_at?: string;
  notes?: string;
  created_by?: string;
  created_at: string;
}

export interface ProductRegistrationData {
  product_type: ProductType;
  physical_number?: string;
  condition: ProductCondition;
  location: ProductLocation;
  location_detail?: string;
  operational_status: ProductOperationalStatus;
  available_for_sale: boolean;
  available_for_rent: boolean;
  available_for_modification: boolean;
  notes?: string;
  rental_id?: string | null;
}

/** Cierre con inventario registrado por close_lead_with_inventory (una fila por oportunidad). */
export interface LeadClosure {
  lead_id: string;
  operation: 'sale' | 'rental';
  product_ids: string[];
  rental_id: string | null;
  quote_id: string | null;
  no_inventory_reason: string | null;
  closed_by: string;
  closed_at: string;
  updated_at: string;
}

export interface CloseLeadResult {
  lead: Lead;
  operation: 'sale' | 'rental';
  rental_id: string | null;
  product_ids: string[];
  replayed: boolean;
  rental_reused: boolean;
}

export interface InventoryActivity {
  id: string;
  product_id: string;
  activity_type: string;
  description: string;
  previous_data?: any;
  created_by?: string;
  created_at: string;
}

export interface Rental {
  id: string;
  lead_id: string | null;
  customer_name: string;
  customer_phone: string | null;
  contact_name: string | null;
  contact_email: string | null;
  project_name: string | null;
  location: string | null;
  start_date: string;
  contractual_end_date: string | null;
  effective_end_date: string | null;
  legacy_current_period: string | null;
  subtotal_monthly: number | null;
  tax_monthly: number | null;
  monthly_amount_total: number | null;
  return_freight_total: number | null;
  currency: string | null;
  short_term_exception: boolean | null;
  short_term_reason: string | null;
  historical_missing_end_date: boolean | null;
  status: 'active' | 'completed' | 'cancelled';
  payment_status: 'current' | 'pending_confirmation';
  completion_reason: string | null;
  cancellation_reason: string | null;
  contract_reference_url: string | null;
  contract_reference_type: string | null;
  receipts_folder_url: string | null;
  notes: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface RentalItem {
  id: string;
  rental_id: string;
  equipment_description: string;
  quantity: number;
  subtotal_monthly: number;
  tax_monthly: number;
  monthly_total: number;
  return_freight_cost: number | null;
  notes: string | null;
  source_row_number: number | null;
  created_at: string;
  updated_at: string;
  /** No es columna de rental_items: se arma desde rental_inventory_assignments. */
  inventory_link?: RentalItemInventoryLink | null;
}

export interface RentalItemInventoryLink {
  assignment_id: string;
  inventory_product_id: string;
  internal_id: string;
  released_at: string | null;
}

export interface RentalActivity {
  id: string;
  rental_id: string;
  activity_type: string;
  description: string;
  previous_data: any | null;
  created_by: string | null;
  created_at: string;
}

export type RentalTaxBasis = 'EXACT_FROM_SOURCE' | 'ESTIMATED_GROSS_16' | 'UNCLASSIFIED';

export interface RentalPayment {
  id: string;
  rental_id: string;
  payment_period: string;
  payment_due_date: string;
  expected_amount: number;
  status: 'pending_confirmation' | 'confirmed' | 'cancelled';
  /** Hora de conciliación en el CRM; la asigna el servidor. */
  confirmed_at: string | null;
  /** Día real de recepción del dinero. Nulo en filas heredadas. */
  paid_at?: string | null;
  /** Monto realmente recibido, congelado al confirmar. */
  paid_amount?: number | null;
  subtotal_amount?: number | null;
  tax_amount?: number | null;
  tax_basis?: RentalTaxBasis | null;
  settlement_adjustment_reason?: string | null;
  receipt_url: string | null;
  notes: string | null;
  created_by: string | null;
  confirmed_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface LeadActivity {
  id: string;
  lead_id: string;
  user_id: string;
  type: 'Llamada' | 'WhatsApp' | 'Cita' | 'Diseño' | 'Presupuesto' | 'Nota';
  description: string;
  created_at: string;
}

export interface ExistingRentalCustomer {
  key: string;
  normalizedName: string;
  customerName: string;
  primaryPhone: string | null;
  phones: string[];
  rentalCount: number;
  activeRentalCount: number;
  lastRentalAt: string;
}

/* ───────────────────────── Cotizaciones ───────────────────────── */

export type QuoteType = 'sale' | 'rental';
/** "Vencida" no es un estado guardado: se deriva de `valid_until` (ver quoteMath.isQuoteExpired). */
export type QuoteStatus = 'draft' | 'sent' | 'accepted' | 'rejected' | 'cancelled';

export type BudgetCaptureState = 'captured' | 'preserved_existing' | 'zero_quote_total' | 'not_applicable';

/** Qué pasó con el presupuesto del lead al cambiar el estado de una cotización. Lo decide el servidor. */
export interface QuoteBudgetCapture {
  state: BudgetCaptureState;
  /** Importe copiado; solo cuando `state` es 'captured'. */
  amount: number | null;
  /** Presupuesto del lead después del cambio, si la sesión puede verlo. */
  budget: number | null;
  currency: 'MXN';
  source: 'total' | 'total_with_deposit' | null;
}

export interface QuoteTransitionResult {
  quote_id: string;
  from_status: QuoteStatus;
  to_status: QuoteStatus;
  budget_capture: QuoteBudgetCapture;
}
export type QuoteLineKind = 'container' | 'delivery' | 'loading' | 'unloading' | 'other';
export type PriceCurrency = 'USD' | 'MXN';

export interface ContainerSpecs {
  length_m: number | null;
  width_m: number | null;
  height_m: number | null;
  capacity_m3: number | null;
  weight_kg: number | null;
  max_weight_kg: number | null;
}

/** Ficha de precio de un equipo. La venta se cotiza normalmente en USD y la renta en MXN por mes. */
export interface ContainerPrice extends ContainerSpecs {
  id: string;
  name: string;
  mode: QuoteType;
  product_type: ProductType;
  condition: ProductCondition;
  price: number;
  currency: PriceCurrency;
  description: string | null;
  photo_url: string | null;
  is_active: boolean;
  updated_at: string;
  updated_by: string | null;
}

export interface ServicePrice {
  id: string;
  kind: QuoteLineKind;
  name: string;
  detail: string | null;
  default_unit_price: number; // MXN, sin IVA
  applies_to: QuoteType | 'both';
  sort_order: number;
  is_active: boolean;
  updated_at: string;
}

export interface ExchangeRate {
  id: string;
  rate: number; // MXN por 1 USD
  note: string | null;
  created_by: string | null;
  created_at: string;
}

export interface FolioSeries {
  quote_type: QuoteType;
  prefix: string;
  pad: number;
  last_number: number;
}

export interface QuoteItem {
  id?: string;
  quote_id?: string;
  position: number;
  kind: QuoteLineKind;
  description: string;
  detail: string | null;
  quantity: number;
  unit_price: number;            // MXN sin IVA (precio efectivo de la cotización)
  unit_price_usd: number | null; // referencia cuando el precio de lista estaba en USD
  line_subtotal: number;
  specs: ContainerSpecs | null;
  photo_url: string | null;
}

export interface Quote {
  id: string;
  folio: string;
  quote_type: QuoteType;
  status: QuoteStatus;
  lead_id: string;
  customer_name: string;
  customer_company: string | null;
  customer_rfc: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  delivery_location: string | null;
  issued_on: string;     // YYYY-MM-DD
  validity_days: number;
  valid_until: string;   // YYYY-MM-DD
  currency: 'MXN';
  exchange_rate: number | null;
  tax_rate: number;
  subtotal: number;
  tax_total: number;
  total: number;
  security_deposit: number | null;
  total_with_deposit: number | null;
  down_payment_pct: number | null; // venta: % de anticipo
  /** Renta por plazo: meses contratados. Null = renta mensual (o venta). Los contenedores guardan su precio por mes. */
  rental_term_months: number | null;
  terms: string[];
  required_documents: string | null;
  seller_name: string;
  seller_phone: string | null;
  seller_whatsapp: string | null;
  seller_email: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
  accepted_at: string | null;
  rejected_at: string | null;
  /** Empieza en 1 y sube con cada edición; las versiones anteriores quedan guardadas en la base. */
  revision: number;
  items: QuoteItem[];
}

export interface CreateQuoteInput {
  lead_id: string;
  quote_type: QuoteType;
  customer_name: string;
  customer_company?: string | null;
  customer_rfc?: string | null;
  customer_phone?: string | null;
  customer_email?: string | null;
  delivery_location?: string | null;
  issued_on: string;
  validity_days: number;
  exchange_rate?: number | null;
  tax_rate: number;
  security_deposit?: number | null;
  down_payment_pct?: number | null;
  rental_term_months?: number | null;
  terms: string[];
  required_documents?: string | null;
  seller_name: string;
  seller_phone?: string | null;
  seller_whatsapp?: string | null;
  seller_email?: string | null;
  notes?: string | null;
  items: Array<Omit<QuoteItem, 'id' | 'quote_id' | 'line_subtotal' | 'position'>>;
}
