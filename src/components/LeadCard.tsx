import React from 'react';
import { motion } from 'motion/react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { MessageSquare, ExternalLink, TrendingUp, DollarSign, AlertCircle } from 'lucide-react';
import { Lead } from '../types';
import { cn, formatCurrency } from '../lib/utils';
import { differenceInHours, parseISO } from 'date-fns';
import { useLeadAutomation } from '../hooks/useLeadAutomation';
import { supabase } from '../lib/supabase';
import { useAuth } from '../context/AuthContext';
import { getClosureOperation } from '../lib/closeOpportunity';
import { businessDate } from '../lib/businessTime';

interface LeadCardProps {
  lead: Lead;
  onUpdateLead: (id: string, updates: Partial<Lead>) => Promise<Lead | null> | void;
  onSelectLead: (lead: Lead) => void;
  isOverlay?: boolean;
}

export const LeadCard: React.FC<LeadCardProps> = ({ lead, onUpdateLead, onSelectLead, isOverlay }) => {
  const { user } = useAuth();
  const { formatWhatsAppMessage } = useLeadAutomation();
  const hoursSinceActivity = differenceInHours(new Date(), parseISO(lead.last_activity));
  const isDelayed = hoursSinceActivity > 24;
  const costOfWait = hoursSinceActivity * 50;

  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging
  } = useSortable({ 
    // La copia flotante del arrastre no puede usar el id del lead: lo registraría encima de la tarjeta real.
    id: isOverlay ? `overlay-${lead.id}` : lead.id, 
    disabled: isOverlay,
    data: {
      type: 'lead',
      stage: lead.stage
    }
  });

  const style = {
    transform: CSS.Translate.toString(transform),
    transition,
    opacity: isOverlay ? 0.9 : (isDragging ? 0.3 : 1),
    zIndex: isOverlay ? 1000 : (isDragging ? 100 : 1),
  };

  const getCostOfWaitStyles = (cost: number) => {
    if (cost < 10) return "text-slate-500 bg-slate-100";
    if (cost <= 50) return "bg-amber-100 text-amber-700 border border-amber-200";
    return "bg-red-600 text-white shadow-lg shadow-red-500/20";
  };

  const handleMainAction = async (e: React.MouseEvent) => {
    e.stopPropagation();

    if (lead.stage === 'Propuesta' || lead.stage === 'Ingreso') {
      const budget = prompt("Define el presupuesto para este proyecto:", lead.budget?.toString() || "0");
      if (budget !== null) {
        const numBudget = parseFloat(budget.replace(/[^0-9.]/g, ''));
        if (!isNaN(numBudget)) {
          // Si está en ingreso, lo movemos a Briefing o lo dejamos ahí? 
          // El usuario solo pidió actualizar el presupuesto.
          onUpdateLead(lead.id, { budget: numBudget });
        }
      }
    } 
    else if (lead.stage === 'Cierre' && !lead.payment_confirmed) {
      const amountStr = window.prompt(
        "Introduce el monto del adelanto de depósito (MXN):",
        lead.budget?.toString() || "0"
      );
      
      if (amountStr === null) return;
      const amount = parseFloat(amountStr.replace(/[^0-9.]/g, ''));

      if (isNaN(amount) || amount <= 0) {
        alert("Por favor, introduce un monto válido mayor a 0.");
        return;
      }

      // Rentas: Finanzas fecha el anticipo por el día en que se recibió, no por el de esta captura.
      let paidAt: string | undefined;
      if (getClosureOperation(lead.category) === 'rental') {
        const today = businessDate(new Date());
        const value = window.prompt("Fecha real en que se recibió el pago (AAAA-MM-DD):", today);
        if (value === null) return;
        paidAt = value.trim();
        const valid = /^\d{4}-\d{2}-\d{2}$/.test(paidAt) && !Number.isNaN(Date.parse(paidAt))
          && new Date(paidAt).toISOString().startsWith(paidAt) && paidAt <= today;
        if (!valid) {
          alert("Captura una fecha válida (AAAA-MM-DD) que no sea futura.");
          return;
        }
      }

      // REGLA DE NEGOCIO: Sincronización de columnas financieras
      const updates: Partial<Lead> = {
        payment_confirmed: true,
        monto_anticipo_real: amount,
        ...(paidAt ? { paid_at: paidAt } : {}),
        contract_signed_at: new Date().toISOString(),
        last_activity: new Date().toISOString()
      };

      try {
        onUpdateLead(lead.id, updates);
        console.log("Hito financiero registrado y sellado con timestamp en contract_signed_at");
      } catch (error) {
        console.error("Error en la transacción financiera:", error);
      }
    }
  };

  const handleWhatsApp = async () => {
    const url = formatWhatsAppMessage(lead);
    const count = (lead.whatsapp_interaction_count || 0) + 1;
    
    onUpdateLead(lead.id, { 
      whatsapp_interaction_count: count,
      last_activity: new Date().toISOString()
    });

    if (user) {
      try {
        await supabase.from('lead_activities').insert([{
          lead_id: lead.id,
          type: 'WhatsApp',
          description: `Contacto iniciado vía WhatsApp (Interacción #${count})`,
          user_id: user.id
        }]);
      } catch (error) {
        console.error("Error registering WhatsApp activity:", error);
      }
    }

    window.open(url, '_blank');
  };

  return (
    <motion.div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      layout
      initial={{ opacity: 0, y: 10 }}
      animate={{ 
        opacity: 1, 
        y: 0,
        rotate: isOverlay ? 3 : 0,
        scale: isOverlay ? 1.05 : 1
      }}
      whileHover={{ y: isOverlay ? 0 : -2, scale: isOverlay ? 1.05 : 1.01 }}
      onClick={() => !isOverlay && onSelectLead(lead)}
      className={cn(
        "bg-white rounded-xl border border-slate-200 shadow-sm transition-all relative overflow-hidden group",
        isOverlay ? "shadow-2xl ring-2 ring-indigo-500/30 cursor-grabbing" : "cursor-grab hover:shadow-md",
        isDragging && !isOverlay && "brightness-95",
        isDelayed && costOfWait > 50 ? "border-red-500 ring-1 ring-red-500/10" : "border-slate-200"
      )}
    >
      {/* Badge de Etapa Destino (Solo en Overlay) */}
      {isOverlay && (
        <div className="absolute top-2 right-2 z-30 bg-indigo-600 text-white text-[8px] font-black px-2 py-1 rounded-full shadow-lg animate-pulse uppercase tracking-tighter">
          Moviendo...
        </div>
      )}
      
      {/* Priority Indicator */}
      {lead.is_priority && !isOverlay && (
        <div className="absolute -top-2 -right-2 z-20">
          <span className="bg-rose-500 text-white text-[8px] font-black px-2 py-1 rounded-full shadow-lg shadow-rose-500/30 flex items-center gap-1 animate-pulse border-2 border-white">
            <AlertCircle size={10} />
            PRIORIDAD
          </span>
        </div>
      )}

      {/* 1. ELIMINADO: Bloque de Imagen Superior por decisión estratégica de RAUVIA Product Lead */}

      <div className="p-4 space-y-3"> {/* Layout compactado */}
        
        {/* Header Compacto: Nombre Proyecto + Presupuesto en una línea */}
        <div className="flex items-center justify-between gap-3">
          <h4 className="text-sm font-bold text-zinc-900 truncate">
            {lead.project_name}
          </h4>
          <span className="text-sm font-black text-emerald-600 shrink-0">
            ${lead.budget?.toLocaleString('en-US', { minimumFractionDigits: 0 })}
          </span>
        </div>

        {/* Info Secundaria Compacta: Lead Name + Sentimiento + Etapa */}
        <div className="flex items-center justify-between gap-2 text-xs mt-1">
          <span className="text-zinc-500 font-medium truncate">{lead.lead_name}</span>
          <div className="flex items-center gap-1.5 shrink-0">
            {/* Solo mostramos la etapa en móvil porque en desktop ya está en su columna */}
            <span className="md:hidden px-2 py-0.5 rounded-full font-bold uppercase tracking-widest text-[9px] border bg-slate-50 text-slate-500 border-slate-200">
              {lead.stage}
            </span>
            <span className={cn(
              "px-2 py-0.5 rounded-full font-bold uppercase tracking-widest text-[9px] border",
              lead.sentiment_label === 'Entusiasta' ? 'bg-emerald-100 text-emerald-800 border-emerald-200' : 
              lead.sentiment_label === 'Dudoso' ? 'bg-amber-100 text-amber-800 border-amber-200' : 
              'bg-rose-100 text-rose-800 border-rose-200'
            )}>
              {lead.sentiment_label}
            </span>
          </div>
        </div>

        {/* Main Action Button (Propuesta / Ingreso sin presupuesto) */}
        {((lead.stage === 'Propuesta') || (lead.stage === 'Ingreso' && (!lead.budget || lead.budget <= 0))) && (
          <button
            onClick={handleMainAction}
            className={cn(
              "w-full py-2 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all flex items-center justify-center gap-2 bg-indigo-600 text-white hover:bg-indigo-700 shadow-md shadow-indigo-500/20"
            )}
          >
            <TrendingUp size={12} />
            <span>Definir Presupuesto</span>
          </button>
        )}

        {/* Sección de acciones (conservamos WhatsApp y Detalle) */}
        <div className="flex items-center justify-between pt-2 border-t border-zinc-100">
          <div className="flex items-center gap-1">
            <button
              onClick={(e) => {
                e.stopPropagation();
                handleWhatsApp();
              }}
              className="p-3 md:p-2 text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors group relative min-w-[44px] min-h-[44px] flex items-center justify-center"
              title="Contactar por WhatsApp"
            >
              <MessageSquare size={18} className="md:w-4 group-hover:scale-110 transition-transform" />
              {lead.whatsapp_interaction_count && lead.whatsapp_interaction_count > 0 && (
                <span className="absolute top-1 right-1 bg-emerald-500 text-white text-[8px] font-bold w-4 h-4 rounded-full flex items-center justify-center border border-white">
                  {lead.whatsapp_interaction_count}
                </span>
              )}
            </button>
          </div>
          
          <div className="flex items-center gap-1">
            {/* Mobile-only Stage Mover */}
            <button
              onClick={(e) => {
                e.stopPropagation();
                // Logic to show stage mover or just open detail which has it
                onSelectLead(lead);
              }}
              className="md:hidden p-3 text-zinc-400 hover:bg-zinc-50 rounded-lg transition-colors min-w-[44px] min-h-[44px] flex items-center justify-center"
            >
              <TrendingUp size={18} />
            </button>

            {/* Botón de detalle */}
            <button 
              onClick={(e) => {
                e.stopPropagation();
                onSelectLead(lead);
              }}
              className="p-3 md:p-2 text-slate-400 hover:bg-slate-100 rounded-lg transition-colors min-w-[44px] min-h-[44px] flex items-center justify-center"
            >
              <ExternalLink size={18} className="md:w-4" />
            </button>
          </div>
        </div>
      </div>
    </motion.div>
  );
};
