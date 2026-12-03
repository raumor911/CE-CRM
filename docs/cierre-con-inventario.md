# Cierre de oportunidades con asignación de inventario

Al cerrar una venta o renta de contenedor se eligen los productos que se entregan. Etapa, timeline, inventario, renta y asignaciones se guardan en **una sola transacción** (`close_lead_with_inventory`).

## Qué pasa según la categoría
| Categoría | Operación | Productos compatibles | Resultado |
|---|---|---|---|
| Compra Contenedor | Venta | 20 DC, 40 DC, 40 HC | `Vendido`, en `Instalaciones del cliente`; registro en `sale_inventory_assignments` |
| Renta Contenedor | Renta | 20 DC, 40 DC, 40 HC | Renta activa ligada al lead (se reutiliza si ya existe); `Rentada`, en `Instalaciones del cliente` |
| Renta Oficina 20 ft | Renta | Oficina | Igual que renta |
| Demás categorías | Sin cambios | — | Flujo anterior |

- Las alternativas comerciales (Venta, Renta, Modificación) **no se apagan**: la base exige al menos una activa. Es una decisión que se aparta de la especificación. Un producto vendido o rentado deja de ser elegible por su estado, su asignación o su venta vigente, aunque conserve la etiqueta.
- Elegible: tipo compatible, estado `Disponible`, alternativa Venta o Renta activada, sin renta asignada ni venta vigente. Los `Reservada` no son elegibles.
- Requisitos: etapa `Propuesta`, presupuesto mayor a $0, pago o adelanto confirmado y su fecha. Una fecha financiera ya guardada no se reemplaza.
- Renta nueva: cliente, inicio, vencimiento y renta mensual sin IVA por producto. No se rellenan fechas. El importe solo se prellena desde una cotización de renta **aceptada** de la misma oportunidad con precio único por equipo. El cobro mensual toma solo el concepto del contenedor más IVA: logística de entrega y regreso, maniobras y demás servicios no entran. IVA 16 % (o el de esa cotización). `payment_status` inicial `current`, igual que el alta manual.
- Renta activa ya ligada al lead: se le asignan los productos; no se tocan renglones ni importes.
- Excepción (solo venta): cerrar sin inventario con motivo. Queda "pendiente de asignar" en la ficha.
- Cierres anteriores sin inventario: botón **Asignar inventario** en la ficha. No cambia la etapa ni se hace automáticamente.
- Reintentar el mismo cierre devuelve el resultado anterior sin duplicar.

## Candados en la base
- Una venta o renta no puede pasar a `Cierre` sin asignación vigente, venga de la app, de un cliente antiguo o de un `UPDATE` manual.
- Un producto no puede tener dos ventas vigentes, dos rentas activas, ni rentarse si está vendido.
- `lead_closures` y `sale_inventory_assignments` son de solo lectura para usuarios; se escriben a través de la función. La lectura sigue la visibilidad del lead.
- La función principal es `SECURITY INVOKER`: aplican los permisos y políticas actuales. Las auxiliares con privilegios viven en el esquema `catalyst_private`, que **no debe agregarse a "Exposed schemas"** en Supabase.

## Antes de aplicar
La estructura de `leads`, `inventory_products`, `inventory_activities`, `lead_activities`, `rentals` y `rental_inventory_assignments` se comparó con producción el 2026-12-02. Esos valores difieren de los que usaba la app, que se alineó:

- Ubicaciones: `Patio principal`, `Taller`, `Instalaciones del cliente`, `Otra ubicación` (no existen `Cliente`, `En traslado` ni `Proveedor`).
- Estados: incluyen `En modificación`.
- Las oficinas solo admiten `Patio principal` o `Instalaciones del cliente`, y no `En modificación`.

La migración aborta si falta una columna o un valor que escribe el cierre. Pendiente de revisar en producción: el código de los triggers de `leads`, `inventory_products` y `lead_activities` (con `pg_get_functiondef`) y las condiciones de sus políticas.

Consultas de solo lectura para repetir la revisión:

```sql
-- Tipos reales
SELECT table_name, column_name, data_type, udt_name, is_nullable FROM information_schema.columns
WHERE table_schema = 'public' AND table_name IN ('leads','inventory_products','inventory_activities','lead_activities')
ORDER BY table_name, ordinal_position;

-- Restricciones: inventory_activities.activity_type debe admitir 'sale_assigned' y 'rental_assigned';
-- lead_activities.type debe admitir 'Nota'
SELECT conrelid::regclass, conname, pg_get_constraintdef(oid) FROM pg_constraint
WHERE conrelid IN ('public.leads'::regclass,'public.inventory_products'::regclass,
                   'public.inventory_activities'::regclass,'public.lead_activities'::regclass);
SELECT t.typname, e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid ORDER BY 1, e.enumsortorder;

-- Políticas y triggers existentes
SELECT tablename, policyname, cmd, roles, qual, with_check FROM pg_policies
WHERE tablename IN ('leads','inventory_products','inventory_activities','lead_activities');
SELECT tgrelid::regclass, tgname FROM pg_trigger
WHERE NOT tgisinternal AND tgrelid IN ('public.leads'::regclass,'public.inventory_products'::regclass);

-- Datos que afectan el flujo
SELECT lead_id, count(*) FROM public.rentals WHERE status = 'active' AND lead_id IS NOT NULL GROUP BY lead_id HAVING count(*) > 1;
SELECT a.inventory_product_id, r.status FROM public.rental_inventory_assignments a
JOIN public.rentals r ON r.id = a.rental_id WHERE a.released_at IS NULL AND r.status <> 'active';
```

La última consulta lista equipos con una asignación sin liberar en rentas ya terminadas: no serán elegibles hasta marcarlos `Disponible` desde Inventario.

## Activación (no se aplica sola)
1. Probar primero en un proyecto o rama de Supabase de pruebas.
2. Aplicar `supabase/migrations/20261202000000_close_lead_with_inventory.sql` (requiere las de rentas, asignaciones y timeline).
3. Desplegar la app enseguida: entre ambos pasos la versión anterior no puede cerrar ventas ni rentas (muestra un aviso).
4. Validar: venta, renta nueva, renta con contrato existente, producto no disponible, dos usuarios con el mismo producto, cancelar, y cierre desde ficha y Kanban.

Reversión: volver a la versión anterior de la app y ejecutar `supabase/rollbacks/20261202000000_drop_close_lead_with_inventory.sql`. Las tablas con cierres reales se conservan.

## Limitaciones
- No hay devolución ni reversa de venta. Corregir una venta equivocada requiere llenar `voided_at` por SQL y ajustar el producto.
- Liberar un equipo (Inventario → `Disponible`) cierra su asignación y vuelve a ser elegible. Completar o cancelar la renta por sí solo lo deja `En retorno`, como antes.
- Un producto vendido conserva sus alternativas comerciales y sigue contando en esos totales de Inventario.
- El alta manual de rentas no liga el lead: al regularizar un cierre antiguo, verificar que su contrato no exista ya.
- La importación CSV "Cargar Clientes" sigue creando registros directamente en `Cierre` (como `Proyecto`).
- Permisos: igual que el resto del CRM, no hay roles; quien puede mover un lead puede cerrarlo.
