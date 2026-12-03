import { useState, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { Rental, RentalItem, RentalActivity, ProductOperationalStatus, ProductLocation } from '../types';
import { useAuth } from '../context/AuthContext';
import {
  cleanCustomerName,
  normalizeCustomerPhone,
} from '../utils/customerIdentity';
import {
  attachInventoryLinks,
  containerErrorMessage,
  itemDeleteErrorMessage,
  keepInventoryLinks,
  toInventoryLink,
  UNVERIFIED_MESSAGE,
  type InventoryLinkRow,
} from '../lib/rentalInventory';

export type { RentalItem, RentalActivity };

export type RentalWithItems = Rental & {
  items: RentalItem[];
};

/**
 * Asignaciones ligadas a un renglón. Es una consulta aparte para que Rentas siga cargando
 * aunque la migración del vínculo todavía no esté aplicada.
 */
const fetchInventoryLinks = async (rentalId?: string): Promise<InventoryLinkRow[] | null> => {
  let query = supabase
    .from('rental_inventory_assignments')
    .select('id, rental_item_id, inventory_product_id, released_at, product:inventory_products(internal_id)')
    .not('rental_item_id', 'is', null);
  if (rentalId) query = query.eq('rental_id', rentalId);
  const { data, error } = await query;
  if (error) {
    console.warn('No fue posible consultar los vínculos con Inventario:', error);
    return null;
  }
  return (data || []) as unknown as InventoryLinkRow[];
};

export const useRentals = () => {
  const { user } = useAuth();
  const [rentals, setRentals] = useState<RentalWithItems[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [inventoryLinksReady, setInventoryLinksReady] = useState(true);

  const fetchRentals = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [{ data, error: fetchError }, links] = await Promise.all([
        supabase
          .from('rentals')
          .select('*, rental_items (*)')
          .order('created_at', { ascending: false }),
        fetchInventoryLinks(),
      ]);

      if (fetchError) throw fetchError;
      setInventoryLinksReady(links !== null);

      // Mapeamos 'rental_items' al campo 'items' requerido
      const formattedData: RentalWithItems[] = (data || []).map((rental) => ({
        ...rental,
        items: attachInventoryLinks(rental.rental_items || [], links ?? []),
      }));

      setRentals(formattedData);
    } catch (err: any) {
      setError(err.message);
      console.error('Error fetching rentals:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  // Recarga una sola renta sin poner toda la vista en estado de carga.
  const refreshRental = async (rentalId: string) => {
    const [{ data, error: fetchError }, links] = await Promise.all([
      supabase.from('rentals').select('*, rental_items (*)').eq('id', rentalId).maybeSingle(),
      fetchInventoryLinks(rentalId),
    ]);
    if (fetchError || !data) {
      console.warn('No fue posible volver a consultar la renta:', fetchError);
      return;
    }
    setRentals(prev => prev.map(r => r.id === rentalId
      ? {
          ...data,
          items: links === null
            ? keepInventoryLinks(data.rental_items || [], r.items)
            : attachInventoryLinks(data.rental_items || [], links),
        }
      : r));
  };

  // Renglón + asignación + inventario + totales en una sola transacción del servidor.
  const addInventoryContainer = async (rentalId: string, productId: string, subtotalMonthly: number) => {
    const current = rentals.find(r => r.id === rentalId);
    if (!current?.updated_at) {
      throw new Error('No se encontró la versión actual de la renta. Actualiza la página.');
    }

    const { data, error: rpcError } = await supabase.rpc('add_inventory_container_to_active_rental', {
      p_rental_id: rentalId,
      p_inventory_product_id: productId,
      p_expected_updated_at: current.updated_at,
      p_subtotal_monthly: subtotalMonthly,
    });

    const response = data as {
      rental?: Rental;
      item?: RentalItem;
      assignment?: { id: string; rental_item_id: string; inventory_product_id: string; released_at: string | null };
      product?: { id: string; internal_id: string };
    } | null;
    const { rental, item, assignment, product } = response ?? {};
    const verified = rental?.id === rentalId && !!item?.id && assignment?.rental_item_id === item.id && product?.id === productId;

    if (rpcError || !verified) {
      await refreshRental(rentalId);
      throw new Error(rpcError ? containerErrorMessage(rpcError) : UNVERIFIED_MESSAGE);
    }

    const linkedItem: RentalItem = {
      ...item!,
      inventory_link: toInventoryLink({ ...assignment!, product: product! }),
    };
    setRentals(prev => prev.map(r => r.id === rentalId ? { ...rental!, items: [...r.items, linkedItem] } : r));
  };

  const updateAssignedInventory = async (rentalId: string, status: ProductOperationalStatus, location?: ProductLocation) => {
    try {
      // 1. Buscar productos asignados a esta renta que no hayan sido liberados
      const { data: assignments, error: assignError } = await supabase
        .from('rental_inventory_assignments')
        .select('inventory_product_id')
        .eq('rental_id', rentalId)
        .is('released_at', null);

      if (assignError) throw assignError;
      if (!assignments || assignments.length === 0) return;

      const productIds = assignments.map(a => a.inventory_product_id);

      // 2. Actualizar los productos
      const updates: any = { 
        operational_status: status,
        updated_at: new Date().toISOString()
      };
      if (location) updates.location = location;

      const { error: updateError } = await supabase
        .from('inventory_products')
        .update(updates)
        .in('id', productIds);

      if (updateError) throw updateError;

      // 3. Registrar actividad en el inventario para cada producto
      const activities = productIds.map(pid => ({
        product_id: pid,
        activity_type: 'rental_sync',
        description: `Sincronización automática por estado de renta: ${status}${location ? ` (Ubicación: ${location})` : ''}`,
        created_by: user?.id
      }));

      await supabase.from('inventory_activities').insert(activities);

    } catch (err) {
      console.error('Error syncing inventory with rental:', err);
    }
  };

  const createRental = async (
    rentalData: Partial<Omit<Rental, 'id' | 'created_at' | 'updated_at'>>,
    itemsData: Omit<RentalItem, 'id' | 'rental_id' | 'created_at' | 'updated_at'>[],
    inventoryProductIds?: string[]
  ) => {
    setLoading(true);
    setError(null);

    const subtotalMonthly = itemsData.reduce(
      (total, item) =>
        total + Number(item.subtotal_monthly || 0) * Number(item.quantity || 1),
      0
    );

    const taxMonthly = itemsData.reduce(
      (total, item) => total + Number(item.tax_monthly || 0),
      0
    );

    const monthlyTotal = itemsData.reduce(
      (total, item) => total + Number(item.monthly_total || 0),
      0
    );

    const rentalPayload = {
      ...rentalData,

      customer_name: cleanCustomerName(
        rentalData.customer_name
      ),

      customer_phone:
        normalizeCustomerPhone(rentalData.customer_phone) || null,

      contractual_end_date:
        rentalData.contractual_end_date || null,

      status: 'active',
      payment_status: 'current',
      currency: 'MXN',

      subtotal_monthly: subtotalMonthly,
      tax_monthly: taxMonthly,
      monthly_amount_total: monthlyTotal,

      short_term_exception: false,
      historical_missing_end_date: false,

      created_by: user?.id,
      updated_by: user?.id,
    };

    let createdRental: Rental | null = null;

    try {
      const { data: rental, error: rentalError } = await supabase
        .from('rentals')
        .insert([rentalPayload])
        .select()
        .single();

      if (rentalError) {
        const msg = rentalError.message || '';
        console.error('Error insertando rentals:', rentalError);
        throw new Error('No fue posible crear la renta. Verifica los datos e intenta nuevamente.');
      }

      createdRental = rental;
      let insertedItems: RentalItem[] = [];

      if (itemsData && itemsData.length > 0) {
        const itemsToInsert = itemsData.map(item => ({
          ...item,
          rental_id: rental.id
        }));

        const { data: items, error: itemsError } = await supabase
          .from('rental_items')
          .insert(itemsToInsert)
          .select();

        if (itemsError) {
          try {
            await supabase.from('rentals').delete().eq('id', rental.id);
          } catch (rollbackErr) {
            console.error('Error en compensación al eliminar renta huérfana:', rollbackErr);
          }
          console.error('Error insertando rental_items:', itemsError);
          throw new Error('La renta no fue registrada porque ocurrió un problema al guardar los equipos.');
        }
        insertedItems = items || [];
      }

      // Si se proporcionaron IDs de inventario, crear las asignaciones
      if (inventoryProductIds && inventoryProductIds.length > 0) {
        const assignments = inventoryProductIds.map(pid => ({
          rental_id: rental.id,
          inventory_product_id: pid,
          assigned_at: new Date().toISOString(),
          created_by: user?.id
        }));

        const { error: assignError } = await supabase
          .from('rental_inventory_assignments')
          .insert(assignments);

        if (assignError) console.error('Error creando asignaciones de inventario:', assignError);
      }

      // Si la renta es activa, sincronizar inventario
      if (rentalPayload.status === 'active') {
        await updateAssignedInventory(rental.id, 'Rentada', 'Instalaciones del cliente');
      }

      const newRentalWithItems: RentalWithItems = {
        ...rental,
        items: insertedItems
      };

      setRentals(previousRentals => [
        {
          ...createdRental!,
          items: insertedItems,
        },
        ...previousRentals,
      ]);

      try {
        await addRentalActivity(rental.id, 'created', 'Renta creada exitosamente', { after: rentalPayload });
      } catch (activityError) {
        console.error('La renta fue creada, pero no se registró la actividad:', activityError);
      }

      return newRentalWithItems;
    } catch (err: any) {
      setError(err.message);
      console.error('Error creating rental:', err);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  const updateRental = async (
    id: string,
    updates: Partial<Omit<Rental, 'id' | 'created_at' | 'created_by'>>
  ) => {
    setLoading(true);
    setError(null);
    try {
      const { data: updatedRental, error: updateError } = await supabase
        .from('rentals')
        .update({
          ...updates,
          updated_by: user?.id,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select()
        .single();

      if (updateError) throw updateError;

      // Actualizar el estado local preservando los items existentes
      setRentals(prev =>
        prev.map(r =>
          r.id === id
            ? { ...r, ...updatedRental, items: r.items }
            : r
        )
      );

      // Si es una actualización simple sin una función especializada que ya registre la actividad
      // podemos opcionalmente registrarla aquí. Por ahora, las actualizaciones específicas
      // (teléfono, enlace) se registrarán desde los componentes de UI.

      return updatedRental;
    } catch (err: any) {
      setError(err.message);
      console.error('Error updating rental:', err);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  // H04: guardar contrato y equipos en una sola transaccion en PostgreSQL.
  // Los cobros mensuales existentes son snapshots y no se reescriben.
  const updateRentalContractWithItems = async (
    rentalId: string,
    rentalData: Partial<Rental>,
    itemsData: Partial<RentalItem>[]
  ) => {
    const currentRental = rentals.find(r => r.id === rentalId);
    if (!currentRental?.updated_at) {
      throw new Error('No se encontro la version actual de la renta. Vuelve a abrir el contrato.');
    }

    setLoading(true);
    setError(null);
    try {
      const { data, error: saveError } = await supabase.rpc('update_rental_contract_with_items', {
        p_rental_id: rentalId,
        p_expected_updated_at: currentRental.updated_at,
        p_rental_data: {
          customer_name: cleanCustomerName(rentalData.customer_name),
          customer_phone: normalizeCustomerPhone(rentalData.customer_phone) || null,
          project_name: rentalData.project_name || null,
          location: rentalData.location || null,
          start_date: rentalData.start_date,
          contractual_end_date: rentalData.contractual_end_date
        },
        p_items: itemsData.map(item => ({
          id: item.id || null,
          equipment_description: item.equipment_description,
          quantity: Number(item.quantity),
          subtotal_monthly: Number(item.subtotal_monthly),
          tax_monthly: Number(item.tax_monthly),
          monthly_total: Number(item.monthly_total)
        }))
      });

      if (saveError) throw saveError;
      const response = data as { rental?: Rental; items?: RentalItem[] } | null;
      if (response?.rental?.id !== rentalId || !Array.isArray(response.items)) {
        throw new Error('No se pudo verificar el resultado del guardado. Vuelve a consultar el contrato antes de reintentar.');
      }

      setRentals(prev => prev.map(r =>
        r.id === rentalId
          ? { ...response.rental!, items: keepInventoryLinks(response.items!, r.items) }
          : r
      ));

      return { ...response.rental, items: response.items } as RentalWithItems;
    } catch (err: any) {
      const message = err?.message || 'No fue posible guardar el contrato y los equipos.';
      setError(message);
      console.error('Error saving rental contract and items:', err);
      throw new Error(message);
    } finally {
      setLoading(false);
    }
  };

  // --- NUEVAS OPERACIONES ---

  // 1. Actividades de renta
  const getRentalActivities = useCallback(async (rentalId: string): Promise<RentalActivity[]> => {
    try {
      const { data, error } = await supabase
        .from('rental_activities')
        .select('*')
        .eq('rental_id', rentalId)
        .order('created_at', { ascending: false });

      if (error) throw error;
      return data as RentalActivity[];
    } catch (err) {
      console.error('Error fetching rental activities:', err);
      return [];
    }
  }, []);

  const addRentalActivity = async (
    rentalId: string,
    activityType: string,
    description: string,
    previousData?: any
  ) => {
    try {
      const { error: activityError } = await supabase
        .from('rental_activities')
        .insert([{
          rental_id: rentalId,
          activity_type: activityType,
          description,
          previous_data: previousData || null,
          created_by: user?.id
        }]);

      if (activityError) throw activityError;
    } catch (err) {
      console.error('Error adding rental activity:', err);
      throw err;
    }
  };

  // 2. Recalcular Totales
  const recalculateTotals = async (rentalId: string) => {
    try {
      const { data: items, error: itemsError } = await supabase
        .from('rental_items')
        .select('*')
        .eq('rental_id', rentalId);

      if (itemsError) throw itemsError;

      let subtotal_monthly = 0;
      let tax_monthly = 0;
      let monthly_amount_total = 0;
      let return_freight_total = 0;

      if (items && items.length > 0) {
        items.forEach(item => {
          subtotal_monthly += Number(item.subtotal_monthly || 0);
          tax_monthly += Number(item.tax_monthly || 0);
          monthly_amount_total += Number(item.monthly_total || 0);
          return_freight_total += Number(item.return_freight_cost || 0);
        });
      }

      const updates = {
        subtotal_monthly,
        tax_monthly,
        monthly_amount_total,
        return_freight_total
      };

      await updateRental(rentalId, updates);

      // Registrar actividad del recálculo
      await addRentalActivity(
        rentalId, 
        'updated', 
        'Se recalcularon los totales de la renta por cambios en los artículos.',
        { after: updates }
      );

    } catch (err) {
      console.error('Error recalculating totals:', err);
      throw err;
    }
  };

  // 3. Operaciones de artículos (Rental Items)
  const addRentalItem = async (
    rentalId: string,
    itemData: Omit<RentalItem, 'id' | 'rental_id' | 'created_at' | 'updated_at'>
  ) => {
    setLoading(true);
    setError(null);
    try {
      const { data: newItem, error: itemError } = await supabase
        .from('rental_items')
        .insert([{
          ...itemData,
          rental_id: rentalId
        }])
        .select()
        .single();

      if (itemError) throw itemError;

      // Actualizar estado local
      setRentals(prev => prev.map(r => 
        r.id === rentalId ? { ...r, items: [...r.items, newItem] } : r
      ));

      await recalculateTotals(rentalId);

      await addRentalActivity(
        rentalId,
        'item_added',
        `Equipo agregado: ${newItem.equipment_description}`,
        { after: newItem }
      );

      return newItem;
    } catch (err: any) {
      setError(err.message);
      console.error('Error adding rental item:', err);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  const updateRentalItem = async (
    itemId: string,
    rentalId: string,
    updates: Partial<Omit<RentalItem, 'id' | 'rental_id' | 'created_at'>>
  ) => {
    setLoading(true);
    setError(null);
    try {
      const { data: updatedItem, error: updateError } = await supabase
        .from('rental_items')
        .update({
          ...updates,
          updated_at: new Date().toISOString()
        })
        .eq('id', itemId)
        .select()
        .single();

      if (updateError) throw updateError;

      const rental = rentals.find(r => r.id === rentalId);
      const previousItem = rental?.items.find(i => i.id === itemId);

      // Actualizar estado local
      setRentals(prev => prev.map(r => 
        r.id === rentalId 
          ? { ...r, items: r.items.map(i => i.id === itemId ? { ...updatedItem, inventory_link: i.inventory_link } : i) }
          : r
      ));

      await recalculateTotals(rentalId);

      await addRentalActivity(
        rentalId,
        'item_updated',
        `Equipo actualizado: ${updatedItem.equipment_description}`,
        { before: previousItem, after: updatedItem }
      );

      return updatedItem;
    } catch (err: any) {
      setError(err.message);
      console.error('Error updating rental item:', err);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  const removeRentalItem = async (itemId: string, rentalId: string) => {
    setLoading(true);
    setError(null);
    try {
      const rental = rentals.find(r => r.id === rentalId);
      const previousItem = rental?.items.find(i => i.id === itemId);

      const { error: deleteError } = await supabase
        .from('rental_items')
        .delete()
        .eq('id', itemId);

      if (deleteError) throw new Error(itemDeleteErrorMessage(deleteError));

      // Actualizar estado local
      setRentals(prev => prev.map(r => 
        r.id === rentalId 
          ? { ...r, items: r.items.filter(i => i.id !== itemId) }
          : r
      ));

      await recalculateTotals(rentalId);

      if (previousItem) {
        await addRentalActivity(
          rentalId,
          'item_deleted',
          `Equipo eliminado: ${previousItem.equipment_description}`,
          { before: previousItem }
        );
      }
    } catch (err: any) {
      setError(err.message);
      console.error('Error removing rental item:', err);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  // 4. Cambiar estado de pago
  const changePaymentStatus = async (rentalId: string, status: 'current' | 'pending_confirmation') => {
    try {
      const rental = rentals.find(r => r.id === rentalId);
      await updateRental(rentalId, { payment_status: status });
      await addRentalActivity(
        rentalId, 
        'payment_status_changed', 
        `Estado de pago cambiado a ${status === 'current' ? 'Al corriente' : 'Pendiente de confirmación'}`,
        { 
          before: { payment_status: rental?.payment_status },
          after: { payment_status: status }
        }
      );
    } catch (err) {
      console.error('Error changing payment status:', err);
      throw err;
    }
  };

  // 5. Renovar renta
  const renewRental = async (rentalId: string, newEndDate: string) => {
    try {
      const rental = rentals.find(r => r.id === rentalId);
      await updateRental(rentalId, { 
        contractual_end_date: newEndDate,
        historical_missing_end_date: false
      });
      await addRentalActivity(
        rentalId, 
        'renewed', 
        `Renta renovada hasta ${newEndDate}`,
        { 
          before: { contractual_end_date: rental?.contractual_end_date, historical_missing_end_date: rental?.historical_missing_end_date },
          after: { contractual_end_date: newEndDate, historical_missing_end_date: false }
        }
      );
    } catch (err) {
      console.error('Error renewing rental:', err);
      throw err;
    }
  };

  // 6. Completar renta
  const completeRental = async (rentalId: string, effectiveEndDate: string, reason?: string) => {
    try {
      const rental = rentals.find(r => r.id === rentalId);
      const updates = { 
        status: 'completed' as const, 
        effective_end_date: effectiveEndDate,
        ...(reason ? { completion_reason: reason } : {})
      };
      await updateRental(rentalId, updates);

      // Sincronizar inventario: Rentado -> En retorno
      await updateAssignedInventory(rentalId, 'En retorno');

      await addRentalActivity(
        rentalId, 
        'completed', 
        `Renta completada${reason ? `: ${reason}` : ''}`,
        { 
          before: { status: rental?.status },
          after: { status: 'completed', effective_end_date: effectiveEndDate, completion_reason: reason }
        }
      );
    } catch (err) {
      console.error('Error completing rental:', err);
      throw err;
    }
  };

  // 7. Cancelar renta
  const cancelRental = async (rentalId: string, effectiveEndDate: string, reason: string) => {
    try {
      const rental = rentals.find(r => r.id === rentalId);
      const updates = { 
        status: 'cancelled' as const, 
        effective_end_date: effectiveEndDate,
        cancellation_reason: reason 
      };
      await updateRental(rentalId, updates);

      // Sincronizar inventario: En retorno (o Inspección dependiendo de la política)
      await updateAssignedInventory(rentalId, 'En retorno');

      await addRentalActivity(
        rentalId, 
        'cancelled', 
        `Renta cancelada: ${reason}`,
        { 
          before: { status: rental?.status },
          after: { status: 'cancelled', effective_end_date: effectiveEndDate, cancellation_reason: reason }
        }
      );
    } catch (err) {
      console.error('Error cancelling rental:', err);
      throw err;
    }
  };

  return {
    rentals,
    loading,
    error,
    inventoryLinksReady,
    fetchRentals,
    addInventoryContainer,
    createRental,
    updateRental,
    updateRentalContractWithItems,
    getRentalActivities,
    addRentalActivity,
    recalculateTotals,
    addRentalItem,
    updateRentalItem,
    removeRentalItem,
    changePaymentStatus,
    renewRental,
    completeRental,
    cancelRental
  };
};
