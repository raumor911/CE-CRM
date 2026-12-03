import { useState, useCallback, useEffect } from 'react';
import { supabase } from '../lib/supabase';
import { CloseLeadResult, Lead } from '../types';
import type { CloseLeadRequest } from '../lib/closeOpportunity';
import { useAuth } from '../context/AuthContext';

export function useSupabaseLeads() {
  const { user } = useAuth();
  const [leads, setLeads] = useState<Lead[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchLeads = useCallback(async () => {
    if (!user) return;
    try {
      setLoading(true);
      const { data, error } = await supabase
        .from('leads')
        .select('*')
        .eq('is_archived', false)
        .order('last_activity', { ascending: false });

      if (error) throw error;
      setLeads(data || []);
    } catch (err: any) {
      setError(err.message);
      console.error('Error fetching leads:', err);
    } finally {
      setLoading(false);
    }
  }, [user]);

  const createLead = async (lead: Omit<Lead, 'id'>) => {
    try {
      const { data, error } = await supabase
        .rpc('create_leads_with_timeline', { p_leads: [lead] });

      if (error) throw error;
      
      if (data && data[0]) {
        setLeads(prev => {
          const exists = prev.some(l => l.id === data[0].id);
          return exists ? prev : [data[0], ...prev];
        });
      }
      
      return data?.[0];
    } catch (err: any) {
      setError(err.message);
      throw err;
    }
  };

  const applyLead = (updated: Lead) => {
    setLeads(prev => {
      const isNowActive = !updated.is_archived;
      const wasAlreadyActive = prev.some(l => l.id === updated.id);

      if (isNowActive && !wasAlreadyActive) {
        // El lead vuelve a la vida: se inserta en la lista y 
        // el Kanban lo filtra por su 'stage' original. 
        return [updated, ...prev];
      } else if (!isNowActive) {
        // El lead se va al archivo 
        return prev.filter(l => l.id !== updated.id);
      }
      // Actualización normal de datos 
      return prev.map(l => l.id === updated.id ? updated : l);
    });
  };

  /** Relee un solo lead. Respaldo de la suscripción en tiempo real; no escribe nada. */
  const refreshLead = async (id: string) => {
    const { data, error } = await supabase.from('leads').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    if (data) applyLead(data as Lead);
  };

  /** Cierre de venta o renta: etapa, timeline, inventario y renta en una sola transacción del servidor. */
  const closeLeadWithInventory = async (request: CloseLeadRequest): Promise<CloseLeadResult> => {
    const { data, error } = await supabase.rpc('close_lead_with_inventory', request);
    if (error) {
      console.error('Error de Supabase al cerrar la oportunidad:', error);
      throw error;
    }
    const result = data as CloseLeadResult | null;
    if (!result?.lead || result.lead.id !== request.p_lead_id || result.lead.stage !== 'Cierre') {
      throw new Error('Supabase no confirmó el cierre');
    }
    applyLead(result.lead);
    return result;
  };

  const updateLead = async (id: string, updates: Partial<Lead>) => {
    try {
      const changesStage = updates.stage !== undefined || updates.pmo_stage !== undefined;
      const { data, error } = changesStage
        ? await supabase.rpc('move_lead_with_timeline', { p_id: id, p_updates: updates }).single()
        : await supabase.from('leads').update(updates).eq('id', id).select().maybeSingle();

      if (error) {
        console.error('Error de Supabase al actualizar:', error);
        throw error;
      }
      
      if (data) applyLead(data as Lead);
      return data;
    } catch (err: any) {
      setError(err.message);
      throw err;
    }
  };

  const fetchArchivedLeads = useCallback(async () => {
    if (!user) return [];
    try {
      const { data, error } = await supabase
        .from('leads')
        .select('*')
        .eq('is_archived', true)
        .order('archived_at', { ascending: false });

      if (error) throw error;
      return data || [];
    } catch (err: any) {
      console.error('Error fetching archived leads:', err);
      return [];
    }
  }, [user]);

  useEffect(() => {
    if (!user) {
      setLeads([]);
      setLoading(false);
      return;
    }

    fetchLeads();

    // Suscribirse a cambios en tiempo real
    const channel = supabase
      .channel('leads_changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'leads' }, (payload) => {
        if (payload.eventType === 'INSERT') {
          const newLead = payload.new as Lead;
          setLeads(prev => {
            const exists = prev.some(l => l.id === newLead.id);
            if (exists) return prev;
            return [newLead, ...prev];
          });
        } else if (payload.eventType === 'UPDATE') {
          const updatedLead = payload.new as Lead;
          if (updatedLead.is_archived) {
            setLeads(prev => prev.filter(l => l.id !== updatedLead.id));
          } else {
            setLeads(prev => {
              const exists = prev.some(l => l.id === updatedLead.id);
              if (exists) {
                return prev.map(l => l.id === updatedLead.id ? updatedLead : l);
              }
              // Recuperación: inyectar en la lista activa
              return [updatedLead, ...prev];
            });
          }
        } else if (payload.eventType === 'DELETE') {
          setLeads(prev => prev.filter(l => l.id !== payload.old.id));
        }
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [fetchLeads, user]);

  return { leads, loading, error, fetchLeads, createLead, updateLead, refreshLead, closeLeadWithInventory, fetchArchivedLeads };
}
