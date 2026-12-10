import { budgetActivityText } from './quoteBudget';
import { supabase } from './supabase';
import type {
  ContainerPrice, CreateQuoteInput, ExchangeRate, FolioSeries, Quote, QuoteStatus, QuoteTransitionResult, QuoteType, ServicePrice,
} from '../types';

export type ContainerPriceInput = Omit<ContainerPrice, 'id' | 'updated_at' | 'updated_by'> & { id?: string };
export type ServicePriceInput = Omit<ServicePrice, 'id' | 'updated_at'> & { id?: string };

/**
 * Acceso a datos de cotizaciones. Hay dos implementaciones: Supabase (producción) y una en memoria
 * con datos sintéticos (vista previa de desarrollo). La interfaz es lo único que conocen los hooks.
 */
export interface QuotesRepo {
  listQuotesByLead(leadId: string): Promise<Quote[]>;
  /** Histórico de todas las cotizaciones, de la más reciente a la más antigua. */
  listAllQuotes(limit?: number): Promise<Quote[]>;
  createQuote(input: CreateQuoteInput): Promise<Quote>;
  /** Cambia el estado. Al pasar a 'sent' el servidor puede completar el presupuesto del lead y lo informa. */
  transitionQuote(id: string, expectedUpdatedAt: string, to: QuoteStatus): Promise<QuoteTransitionResult>;
  /** Corrige una cotización (borrador o enviada) conservando su folio. Falla si alguien la cambió antes. */
  updateQuote(id: string, expectedUpdatedAt: string, input: CreateQuoteInput): Promise<Quote>;

  listContainerPrices(): Promise<ContainerPrice[]>;
  saveContainerPrice(input: ContainerPriceInput): Promise<ContainerPrice>;
  listServicePrices(): Promise<ServicePrice[]>;
  saveServicePrice(input: ServicePriceInput): Promise<ServicePrice>;
  /** Baja de un servicio del catálogo. Las cotizaciones ya emitidas no cambian (guardan su propia copia). */
  deleteServicePrice(id: string): Promise<void>;
  listExchangeRates(): Promise<ExchangeRate[]>;
  addExchangeRate(rate: number, note: string | null): Promise<ExchangeRate>;
  listFolioSeries(): Promise<FolioSeries[]>;
  setNextFolioNumber(type: QuoteType, nextNumber: number): Promise<FolioSeries>;
}

const sortItems = (q: Quote): Quote => ({ ...q, items: [...(q.items ?? [])].sort((a, b) => a.position - b.position) });

/**
 * Una base sin la migración de renta por plazo ignora el campo y guarda la cotización como mensual. Se avisa en lugar de
 * dejar que el PDF salga con un total que no es el del plazo.
 */
function assertTermSaved(input: CreateQuoteInput, saved: Quote): void {
  const asked = input.quote_type === 'rental' ? input.rental_term_months ?? null : null;
  if (asked !== null && saved.rental_term_months !== asked) {
    throw new Error(`La cotización ${saved.folio} se guardó como renta mensual: falta aplicar en Supabase la migración de renta por plazo `
      + '(20261210000000_quotes_rental_term.sql). Aplícala y vuelve a editarla.');
  }
}

/**
 * Deja rastro en el expediente del lead. Es "al mejor esfuerzo": el esquema de lead_activities no está en las
 * migraciones del repo, así que un fallo aquí nunca debe impedir guardar o actualizar la cotización.
 */
async function logLeadActivity(leadId: string, description: string): Promise<void> {
  try {
    const { data: auth } = await supabase.auth.getUser();
    if (!auth.user) return;
    await supabase.from('lead_activities').insert({ lead_id: leadId, user_id: auth.user.id, type: 'Presupuesto', description });
  } catch {
    console.warn('No se pudo registrar la actividad de cotización en el lead.');
  }
}

const STATUS_ACTIVITY: Partial<Record<QuoteStatus, string>> = {
  sent: 'enviada al cliente',
  accepted: 'aceptada por el cliente',
  rejected: 'rechazada por el cliente',
  cancelled: 'cancelada',
};

async function fetchQuote(id: string): Promise<Quote> {
  const { data, error } = await supabase.from('quotes').select('*, items:quote_items(*)').eq('id', id).single();
  if (error) throw error;
  return sortItems(data as Quote);
}

export const supabaseQuotesRepo: QuotesRepo = {
  async listQuotesByLead(leadId) {
    const { data, error } = await supabase
      .from('quotes').select('*, items:quote_items(*)').eq('lead_id', leadId).order('created_at', { ascending: false });
    if (error) throw error;
    return (data as Quote[]).map(sortItems);
  },

  async listAllQuotes(limit = 500) {
    const { data, error } = await supabase
      .from('quotes').select('*, items:quote_items(*)').order('created_at', { ascending: false }).limit(limit);
    if (error) throw error;
    return (data as Quote[]).map(sortItems);
  },

  async createQuote(input) {
    const { items, ...quote } = input;
    // Los totales NO se envían: el servidor los calcula a partir de renglones, IVA y depósito.
    const { data, error } = await supabase.rpc('create_quote', { p_quote: quote, p_items: items });
    if (error) throw error;
    const created = await fetchQuote(data as string);
    assertTermSaved(input, created);
    await logLeadActivity(created.lead_id, `Cotización ${created.folio} creada (${created.quote_type === 'sale' ? 'venta' : 'renta'}).`);
    return created;
  },

  async updateQuote(id, expectedUpdatedAt, input) {
    const { items, ...quote } = input;
    const { error } = await supabase.rpc('update_quote', {
      p_id: id, p_expected_updated_at: expectedUpdatedAt, p_quote: quote, p_items: items,
    });
    if (error) throw error;
    const updated = await fetchQuote(id);
    assertTermSaved(input, updated);
    await logLeadActivity(updated.lead_id, `Cotización ${updated.folio} editada (revisión ${updated.revision}).`);
    return updated;
  },

  async transitionQuote(id, expectedUpdatedAt, to) {
    // No se manda ningún importe: el servidor toma el total guardado de la cotización.
    const { data, error } = await supabase.rpc('transition_quote_with_budget', {
      p_id: id, p_expected_updated_at: expectedUpdatedAt, p_to_status: to,
    });
    if (error?.code === 'PGRST202') throw new Error('Falta aplicar la migración de captura de presupuesto en Supabase (ver docs/cotizaciones.md).');
    if (error) throw error;
    const result = data as QuoteTransitionResult | null;
    if (result?.quote_id !== id || !result.budget_capture) throw new Error('Supabase no confirmó el cambio de estado. Recarga para revisarlo.');

    // El cambio ya está confirmado: de aquí en adelante nada puede presentarlo como fallido.
    try {
      const updated = await fetchQuote(id);
      const what = STATUS_ACTIVITY[to];
      if (what) await logLeadActivity(updated.lead_id, `Cotización ${updated.folio} ${what}.`);
      if (result.budget_capture.state === 'captured') {
        await logLeadActivity(updated.lead_id, budgetActivityText(updated.folio, Number(result.budget_capture.amount)));
      }
    } catch {
      console.warn('La cotización cambió de estado, pero no se pudo registrar la actividad en el lead.');
    }
    return result;
  },

  async listContainerPrices() {
    const { data, error } = await supabase.from('quote_container_prices').select('*').order('mode').order('name');
    if (error) throw error;
    return data as ContainerPrice[];
  },
  async saveContainerPrice(input) {
    const { data: auth } = await supabase.auth.getUser();
    const row = { ...input, updated_at: new Date().toISOString(), updated_by: auth.user?.id ?? null };
    const { data, error } = await supabase.from('quote_container_prices').upsert(row).select().single();
    if (error) throw error;
    return data as ContainerPrice;
  },

  async listServicePrices() {
    const { data, error } = await supabase.from('quote_service_prices').select('*').order('sort_order').order('name');
    if (error) throw error;
    return data as ServicePrice[];
  },
  async deleteServicePrice(id) {
    const { data, error } = await supabase.from('quote_service_prices').delete().eq('id', id).select('id');
    if (error) throw error;
    // Sin permiso, la base no marca error: simplemente no borra nada. Se avisa en vez de aparentar éxito.
    if (!data || data.length === 0) throw new Error('No se pudo eliminar el servicio. Es posible que ya no exista o que falte aplicar la migración de bajas.');
  },
  async saveServicePrice(input) {
    const row = { ...input, updated_at: new Date().toISOString() };
    const { data, error } = await supabase.from('quote_service_prices').upsert(row).select().single();
    if (error) throw error;
    return data as ServicePrice;
  },

  async listExchangeRates() {
    const { data, error } = await supabase.from('quote_exchange_rates').select('*').order('created_at', { ascending: false }).limit(50);
    if (error) throw error;
    return data as ExchangeRate[];
  },
  async addExchangeRate(rate, note) {
    const { data: auth } = await supabase.auth.getUser();
    const { data, error } = await supabase
      .from('quote_exchange_rates').insert({ rate, note, created_by: auth.user?.id ?? null }).select().single();
    if (error) throw error;
    return data as ExchangeRate;
  },

  async listFolioSeries() {
    const { data, error } = await supabase.from('quote_folio_series').select('*');
    if (error) throw error;
    return data as FolioSeries[];
  },
  async setNextFolioNumber(type, nextNumber) {
    const { data, error } = await supabase.rpc('set_quote_folio_next', { p_quote_type: type, p_next_number: nextNumber });
    if (error) throw error;
    return data as FolioSeries;
  },
};
