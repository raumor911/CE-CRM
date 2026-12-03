# Agregar un contenedor de Inventario a una renta activa

Desde el detalle de una renta activa, **Agregar contenedor desde Inventario** crea en una sola transacción el renglón de renta (cantidad 1), su asignación en `rental_inventory_assignments`, el cambio del producto a `Rentada` en `Instalaciones del cliente`, el nuevo total mensual y el historial de renta e inventario. **Agregar concepto no inventariado** conserva el alta de texto libre y no toca Inventario.

## Reglas

| Tema | Regla |
|---|---|
| Elegibilidad | `Disponible`, habilitado para renta, sin asignación vigente ni venta vigente |
| Compatibilidad | Oportunidad ligada `Renta Oficina 20 ft`: Oficina. `Renta Contenedor` o `Compra Contenedor`: 20 DC, 40 DC, 40 HC. Sin oportunidad, o con otra categoría: sin restricción de tipo |
| Importe | Subtotal mensual capturado por el operador; IVA 16 % calculado en la base. Solo se prellena el precio del contenedor, cuando todas las cotizaciones de renta aceptadas coinciden en uno, y hay que confirmarlo. Logística y maniobras no entran en el cobro mensual |
| Pagos | Los ya generados no cambian. Sin prorrateo ni fecha efectiva |
| Renglón ligado | No se elimina ni cambia de descripción, cantidad o renta. Los importes se editan desde el contrato |
| Cierre de oportunidad | Una renta nueva queda enlazada renglón por renglón. Una renta reutilizada deja el vínculo en `NULL` |
| Históricos | Las asignaciones anteriores no se enlazan |

## Activación

Requiere `20261202000000_close_lead_with_inventory.sql` ya aplicada.

1. Ejecutar `supabase/migrations/20261202010000_add_container_to_active_rental.sql`. Es aditiva, repetible y redefine `close_lead_with_inventory` solo para guardar el vínculo.
2. Verificar (solo lectura); las cuatro columnas deben ser `true`:

```sql
SELECT
  to_regprocedure('public.add_inventory_container_to_active_rental(uuid,uuid,timestamptz,numeric)') IS NOT NULL AS funcion,
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
          AND table_name = 'rental_inventory_assignments' AND column_name = 'rental_item_id') AS columna,
  (SELECT count(*) FROM pg_trigger
   WHERE tgname IN ('rental_items_protect_inventory_link', 'rental_assignment_protect_item_link')) = 2 AS candados,
  position('v_item_ids' IN pg_get_functiondef(
    'public.close_lead_with_inventory(uuid,text,uuid[],jsonb,jsonb,text,boolean)'::regprocedure)) > 0 AS cierre_enlaza;
```

3. Publicar la app y comprobar que Rentas e Inventario cargan.

Si la app se publica antes que la migración, Rentas sigue funcionando y el alta desde Inventario aparece deshabilitada.

## Reversión

1. Volver a la versión anterior de la app.
2. Ejecutar `supabase/rollbacks/20261202010000_drop_add_container_to_active_rental.sql`.

Quita la función y los candados y restaura el cierre anterior. No borra renglones, asignaciones, importes ni estados. La columna del vínculo solo se elimina si no se ha guardado ninguno.

## Límites

- No hay devolución ni liberación de una unidad. Finalizar o cancelar la renta deja el producto `En retorno` con la asignación abierta, igual que antes.
- Los candados también aplican a correcciones por SQL: para corregir un renglón ligado hay que desactivar el trigger de forma deliberada.
- El total de la renta se recalcula desde sus renglones. Si el total guardado de una renta antigua no coincide con ellos, el modal lo advierte antes de guardar.
- Si el cobro del mes aún no se ha generado, se generará con el total nuevo (regla de cobranza vigente).
- Las líneas de cotización no indican tipo de contenedor: el precio prellenado puede no corresponder a la unidad elegida.
- Editar o borrar un concepto libre usa el recálculo anterior, cuyo `subtotal_monthly` no multiplica por la cantidad (el total mensual sí es correcto).
