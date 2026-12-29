import React, { useMemo, useState } from 'react';
import { LayoutDashboard, Kanban, Table, Settings, Plus, CheckCircle2, Landmark, ClipboardList } from 'lucide-react';
import { getCommercialLeads } from './lib/pmoPipeline';
import { PMOPipeline } from './components/PMOPipeline';
import { KanbanBoard } from './components/KanbanBoard';
import { DashboardView } from './components/DashboardView';
import { DirectoryView } from './components/DirectoryView';
import { RentalsView } from './components/RentalsView';
import { InventoryView } from './components/InventoryView';
import { SettingsView } from './components/SettingsView';
import { FinanceView } from './finance/components/FinanceView';
import { FinanceAccessGate } from './finance/access/FinanceAccessGate';
import { Sidebar } from './components/Sidebar';
import { MobileHeader } from './components/layout/MobileHeader';
import { BottomNavigation } from './components/layout/BottomNavigation';
import { NewLeadForm } from './components/modals/NewLeadForm';
import { LeadDetailModal } from './components/LeadDetailModal';
import { useModificationLabels } from './hooks/useModificationLabels';
import { CloseOpportunityModal } from './components/modals/CloseOpportunityModal';
import { requiresInventoryClose, type CloseLeadRequest } from './lib/closeOpportunity';
import { motion, AnimatePresence } from 'motion/react';
import { Lead } from './types';
import { useLeadAutomation } from './hooks/useLeadAutomation';
import { useSupabaseLeads } from './hooks/useSupabaseLeads';
import { useEnsureMonthlyPayments } from './hooks/useEnsureMonthlyPayments';
import { cn } from './lib/utils';
import { Loader2 } from 'lucide-react';
import { useAuth } from './context/AuthContext';
import { AuthLayout } from './components/auth/AuthLayout';
import { LoginForm } from './components/auth/LoginForm';
import { SignUpForm } from './components/auth/SignUpForm';
import { ForgotPasswordForm } from './components/auth/ForgotPasswordForm';
import { ResetPasswordForm } from './components/auth/ResetPasswordForm';
import { PipelineFilter } from './components/PipelineFilter';
import { BrandConfig } from './config/branding';
import { RentasIcon, ContainerIcon } from './components/icons/BrandIcons';

type AuthMode = 'login' | 'signup' | 'forgot-password' | 'reset-password';
type ViewType = 'dashboard' | 'pipeline' | 'pmo' | 'directory' | 'rentals' | 'inventory' | 'finance' | 'settings';

interface PendingClose {
  lead: Lead;
  mode: 'close' | 'regularize';
  updates: Partial<Lead>;
  /** Responde a quien pidió el cierre: el lead guardado, o null si se canceló. */
  resolve: (lead: Lead | null) => void;
}

export default function App() {
  const { user, loading: authLoading, signOut, isPasswordRecovery, session, clearPasswordRecovery } = useAuth();
  const { leads, loading, createLead: supabaseCreateLead, updateLead: supabaseUpdateLead, refreshLead, closeLeadWithInventory } = useSupabaseLeads();
  useEnsureMonthlyPayments(Boolean(user) && !isPasswordRecovery);
  const [pendingClose, setPendingClose] = useState<PendingClose | null>(null);
  const commercialLeads = useMemo(() => getCommercialLeads(leads), [leads]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedLeadId, setSelectedLeadId] = useState<string | null>(null);
  const selectedLead = leads.find(l => l.id === selectedLeadId) || null;
  const [currentView, setCurrentView] = useState<ViewType>('pipeline');
  const containersByLead = useModificationLabels(currentView === 'pmo');
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  const [authMode, setAuthMode] = useState<AuthMode>('login');
  const [initialEmail, setInitialEmail] = useState('');
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const [filteredLeads, setFilteredLeads] = useState<Lead[]>(leads);
  const [activeMobileStage, setActiveMobileStage] = useState<string>('all');
  const { analyzeSentiment } = useLeadAutomation();

  const mainNavItems = [
    { id: 'dashboard', label: 'Inicio', icon: LayoutDashboard },
    { id: 'pipeline', label: 'Pipeline', icon: Kanban },
    { id: 'rentals', label: 'Rentas', icon: RentasIcon },
    { id: 'inventory', label: 'Stock', icon: ContainerIcon },
  ] as const;
  const secondaryNavItems = [
    { id: 'pmo', label: 'Pipeline PMO', icon: ClipboardList },
    { id: 'finance', label: 'Finanzas', icon: Landmark },
    { id: 'directory', label: 'Directorio', icon: Table },
    { id: 'settings', label: 'Ajustes', icon: Settings },
  ] as const;

  const urlRequestsRecovery = new URLSearchParams(window.location.search).get('mode') === 'reset-password';

  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 4000);
  };

  const handleRecoverySuccess = () => {
    // Clear the URL parameter
    const url = new URL(window.location.href);
    url.searchParams.delete('mode');
    window.history.replaceState({}, '', url);

    clearPasswordRecovery();
    setAuthMode('login');
    showToast('Contraseña actualizada correctamente', 'success');
  };

  const handleCreateLead = async (data: any): Promise<void> => {
    try {
      const newLeadData: Omit<Lead, 'id'> = {
        project_name: data.project_name,
        lead_name: data.lead_name,
        email: data.email?.trim() === "" ? null : data.email,
        phone: data.phone,
        budget: Number(data.budget) || 0,
        category: data.category,
        stage: 'Ingreso',
        last_activity: new Date().toISOString(),
        sentiment_label: 'Dudoso',
        main_image_url: '',
        checklist_briefing: { m2: false, deadlines: false }
      };

      // El alta solo se confirma cuando Supabase devuelve el registro creado.
      const createdLead = await supabaseCreateLead(newLeadData);
      if (!createdLead?.id) {
        throw new Error('Supabase no confirmó el registro del lead.');
      }

      showToast('Lead creado exitosamente', 'success');

      // Análisis opcional: no debe retrasar ni invalidar un alta ya confirmada.
      void analyzeSentiment('Nuevo lead capturado')
        .then(sentiment => supabaseUpdateLead(createdLead.id, { sentiment_label: sentiment }))
        .catch(() => console.warn('Falló el análisis de sentimiento; el lead sí se creó.'));
    } catch (error: any) {
      console.error('Error crítico al crear lead:', error);
      // El formulario debe recibir el error, conservar la captura y permitir reintentar.
      const message = error?.code === '23505'
        ? 'Este correo electrónico ya está registrado'
        : 'No fue posible guardar el lead. Revisa tu conexión e intenta nuevamente.';
      throw new Error(message);
    }
  };

  const requestClose = (lead: Lead, mode: PendingClose['mode'], updates: Partial<Lead>) =>
    new Promise<Lead | null>(resolve => setPendingClose(current => {
      if (current) { resolve(null); return current; } // Ya hay un cierre en captura.
      return { lead, mode, updates, resolve };
    }));

  const finishClose = (lead: Lead | null) => {
    pendingClose?.resolve(lead);
    setPendingClose(null);
  };

  const handleCloseSubmit = async (request: CloseLeadRequest, productLabels: string[]) => {
    const result = await closeLeadWithInventory(request);
    const operation = result.operation === 'sale' ? 'venta' : 'renta';
    const detail = productLabels.length ? productLabels.join(', ') : 'sin inventario asignado';
    showToast(`${request.p_regularize ? 'Inventario asignado' : `Cierre de ${operation} registrado`}: ${detail}`, 'success');
    finishClose(result.lead);
  };

  const handleUpdateLead = async (id: string, updates: Partial<Lead>) => {
    // Toda ruta hacia Cierre de venta o renta pasa por el mismo modal; no se guarda la etapa por separado.
    const current = leads.find(l => l.id === id);
    if (current && requiresInventoryClose(current, updates)) {
      return requestClose(current, 'close', updates);
    }

    try {
      const updatedLead = await supabaseUpdateLead(id, {
        ...updates,
        ...(updates.stage === undefined && updates.pmo_stage === undefined
          ? { last_activity: new Date().toISOString() }
          : {})
      });

      if (!updatedLead) {
        throw new Error('Supabase no confirmó la actualización del lead');
      }

      showToast('Lead actualizado', 'success');
      return updatedLead;
    } catch (error: any) {
      const errorMessage =
        error.details ||
        error.message ||
        'Error al actualizar el lead';

      showToast(errorMessage, 'error');
      return null;
    }
  };

  if (authLoading) {
    return (
      <div className="min-h-screen bg-zinc-950 flex flex-col items-center justify-center gap-4">
        <Loader2 className="w-10 h-10 text-indigo-600 animate-spin" />
        <p className="text-sm text-zinc-500 font-medium tracking-widest uppercase">Verificando Sesión...</p>
      </div>
    );
  }

  if (!user || isPasswordRecovery || urlRequestsRecovery) {
    return (
      <AuthLayout
        title={
          isPasswordRecovery || urlRequestsRecovery ? 'Seguridad' :
          authMode === 'login' ? 'Bienvenido de Nuevo' :
          authMode === 'signup' ? 'Crear Cuenta' :
          'Recuperar Acceso'
        }
        subtitle={
          isPasswordRecovery || urlRequestsRecovery ? 'Actualiza tus credenciales' :
          authMode === 'login' ? 'Ingresa tus credenciales para acceder' :
          authMode === 'signup' ? 'Regístrate para gestionar tus leads' :
          'Te enviaremos un enlace de seguridad'
        }
      >
        {isPasswordRecovery || urlRequestsRecovery ? (
          <ResetPasswordForm
            session={session}
            onSuccess={handleRecoverySuccess}
            onRequestNewLink={() => {
              // Si el link falló, volvemos a solicitar uno
              clearPasswordRecovery();
              const url = new URL(window.location.href);
              url.searchParams.delete('mode');
              window.history.replaceState({}, '', url);
              setAuthMode('forgot-password');
            }}
          />
        ) : authMode === 'login' ? (
          <LoginForm
            onToggleMode={() => setAuthMode('signup')}
            onForgotPassword={(email) => {
              setInitialEmail(email || '');
              setAuthMode('forgot-password');
            }}
            initialEmail={initialEmail}
          />
        ) : authMode === 'signup' ? (
          <SignUpForm onToggleMode={() => setAuthMode('login')} />
        ) : (
          <ForgotPasswordForm
            onBackToLogin={() => setAuthMode('login')}
            initialEmail={initialEmail}
          />
        )}
      </AuthLayout>
    );
  }

  return (
    <div className="min-h-screen bg-bg-main text-slate-900 font-sans selection:bg-indigo-100 selection:text-indigo-900 flex flex-col md:flex-row">
      <MobileHeader 
        currentView={currentView} 
        onPlusClick={currentView === 'pipeline' ? () => setIsModalOpen(true) : undefined} 
      />

      <div className="hidden md:block">
        <Sidebar
          currentView={currentView}
          onViewChange={setCurrentView}
          isCollapsed={isSidebarCollapsed}
          setIsCollapsed={setIsSidebarCollapsed}
        />
      </div>

      <main className={cn(
        "flex-1 transition-all duration-300 min-h-screen flex flex-col pb-20 md:pb-0",
        "md:ml-64",
        isSidebarCollapsed && "md:ml-20"
      )}>
        {/* Desktop Header */}
        <header className="hidden md:block sticky top-0 z-40 bg-white/80 backdrop-blur-md border-b border-slate-200 px-6 py-4">
          <div className="flex items-center justify-between max-w-[1600px] mx-auto">
            <div className="flex items-center gap-4">
              <h1 className="text-xl font-black tracking-tight uppercase text-slate-900">
                {currentView === 'pipeline' ? 'Pipeline Kanban' :
                 currentView === 'pmo' ? 'Pipeline PMO' :
                 currentView === 'dashboard' ? '' :
                 currentView === 'directory' ? 'Directorio' :
                 currentView === 'rentals' ? 'Rentas' :
                 currentView === 'inventory' ? 'Inventario' :
                 currentView === 'finance' ? 'Finanzas' : 'Ajustes'}
              </h1>
              {currentView === 'pipeline' && (
                <button
                  onClick={() => setIsModalOpen(true)}
                  className="bg-brand-primary hover:bg-indigo-700 text-white px-4 py-2 rounded-lg text-sm font-bold flex items-center gap-2 transition-all shadow-sm"
                >
                  <Plus size={18} />
                  <span className="hidden sm:inline">Nuevo Lead</span>
                </button>
              )}
            </div>
          </div>
        </header>

        {/* Content Area */}
        <div className="flex-1 max-w-[1600px] mx-auto w-full px-4 md:px-0">
          {loading ? (
            <div className="flex flex-col items-center justify-center py-20 gap-4">
              <Loader2 className="w-10 h-10 text-indigo-600 animate-spin" />
              <p className="text-sm text-zinc-500 font-medium">Conectando con Supabase...</p>
            </div>
          ) : (
            <AnimatePresence mode="wait">
              <motion.div
                key={currentView}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
                className="h-full"
              >
                {currentView === 'pipeline' && (
                  <div className="flex flex-col h-full">
                    <PipelineFilter 
                      leads={commercialLeads} 
                      onFilterChange={setFilteredLeads}
                      activeStage={activeMobileStage as any}
                      onStageChange={setActiveMobileStage}
                    />
                    <div className="flex-1 overflow-hidden">
                      <KanbanBoard
                        leads={filteredLeads.filter(lead => commercialLeads.some(current => current.id === lead.id))}
                        onUpdateLead={handleUpdateLead}
                        onSelectLead={(lead) => setSelectedLeadId(lead.id)}
                        activeMobileStage={activeMobileStage}
                        onMobileStageChange={setActiveMobileStage}
                      />
                    </div>
                  </div>
                )}
                {currentView === 'pmo' && (
                  <PMOPipeline leads={leads} containersByLead={containersByLead} onUpdateLead={supabaseUpdateLead} onSelectLead={(lead) => setSelectedLeadId(lead.id)} />
                )}
                {currentView === 'dashboard' && <DashboardView leads={leads} />}
                {currentView === 'directory' && (
                  <DirectoryView
                    leads={leads}
                    onUpdateLead={handleUpdateLead}
                  />
                )}
                {currentView === 'rentals' && <RentalsView />}
                {currentView === 'inventory' && <InventoryView />}
                {currentView === 'finance' && (
                  <FinanceAccessGate>
                    <FinanceView />
                  </FinanceAccessGate>
                )}
                {currentView === 'settings' && <SettingsView />}
              </motion.div>
            </AnimatePresence>
          )}
        </div>
      </main>

      <BottomNavigation
        currentView={currentView}
        onViewChange={setCurrentView}
        mainNavItems={mainNavItems}
        secondaryNavItems={secondaryNavItems}
        isMoreMenuOpen={isMoreMenuOpen}
        setIsMoreMenuOpen={setIsMoreMenuOpen}
      />

      {/* Modals */}
      <AnimatePresence>
        {isModalOpen && (
          <NewLeadForm
            isOpen={isModalOpen}
            onClose={() => setIsModalOpen(false)}
            onSubmit={handleCreateLead}
          />
        )}
        {selectedLead && (
          <LeadDetailModal
            key={selectedLead.id}
            lead={selectedLead}
            onClose={() => setSelectedLeadId(null)}
            onUpdate={handleUpdateLead}
            onLeadBudgetStale={refreshLead}
            onRegularize={async () => (await requestClose(selectedLead, 'regularize', {})) !== null}
          />
        )}
      </AnimatePresence>

      {pendingClose && (
        <CloseOpportunityModal
          key={pendingClose.lead.id}
          lead={pendingClose.lead}
          mode={pendingClose.mode}
          pendingUpdates={pendingClose.updates}
          onCancel={() => finishClose(null)}
          onSubmit={handleCloseSubmit}
        />
      )}

      {/* Toast */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: 50, x: '-50%' }}
            animate={{ opacity: 1, y: 0, x: '-50%' }}
            exit={{ opacity: 0, y: 20, x: '-50%' }}
            className={cn(
              "fixed bottom-8 left-1/2 z-[200] px-6 py-3 rounded-2xl shadow-2xl flex items-center gap-3 border backdrop-blur-md",
              toast.type === 'success'
                ? "bg-emerald-500/90 text-white border-emerald-400/20"
                : "bg-rose-500/90 text-white border-rose-400/20"
            )}
          >
            <div className="w-6 h-6 rounded-full bg-white/20 flex items-center justify-center">
              <CheckCircle2 size={14} />
            </div>
            <span className="text-sm font-bold tracking-tight">{toast.message}</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
