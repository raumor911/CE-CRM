# Homologación de Rentas y Finanzas — Fase 1

## Qué significa cada cifra

| Cifra | Dónde | Fuente | Significado |
|---|---|---|---|
| Cartera activa mensual | Dashboard y Rentas | `rentals.status = 'active'` | Contratado, no cobrado. Incluye activas con vencimiento pasado |
| Seguimiento de pagos | Rentas | `rental_payments` del periodo, pendiente + confirmado | Cobranza esperada |
| Ingreso por rentas | Finanzas, anual y reportes | `rental_payments` confirmados por `confirmed_at` + anticipos reales del lead | Efectivo confirmado en el CRM |
| Ventas | Finanzas, anual y reportes | `leads.monto_anticipo_real` confirmado, leads que no son de renta | Efectivo confirmado en el CRM |

- Meses: calendario `America/Mexico_City`, intervalo `[inicio local, inicio del mes siguiente)`.
- Un lead es de renta si su categoría es `Renta Contenedor` o `Renta Oficina 20 ft`, o si tiene una renta ligada.
- Un anticipo de renta sin renta todavía ligada sí cuenta (es dinero confirmado) y se informa en las notas.
- Deduplicación: si el lead tiene anticipo real, el pago confirmado del primer periodo de su primera renta no se suma.
- Base e IVA de rentas son estimados (bruto / 1.16): no hay desglose guardado por pago.
- El saldo neto sigue mezclando egresos pendientes, recurrentes y nómina: no es flujo bancario.
- El indicador «Venta Cerrada» del Dashboard es comercial y no cambió en esta fase.

## Reglas en la base (`20261203000000_homologate_rental_payments.sql`)

- Estado `cancelled` en `rental_payments`. No se borran filas.
- `sync_current_rental_payments(p_rental_id)`: periodo actual; crea faltantes y actualiza solo pendientes.
- Trigger en `rentals`: sincroniza al cambiar total, inicio o vencimiento; al finalizar o cancelar, cancela los
  pendientes del periodo con fecha de pago posterior a `effective_end_date`. Todo en la misma transacción.
- Trigger en `rental_payments`: una sesión de la app no modifica filas confirmadas o canceladas, no inserta
  confirmadas y no fija `confirmed_at`. El editor SQL (sin sesión) conserva la conciliación administrativa.

## Permisos y RLS

Según las migraciones del repositorio (producción **sin verificar**):

| Objeto | Antes | Después |
|---|---|---|
| `confirm_rental_payment` | `SECURITY DEFINER`, ejecutable por `anon`, sin comprobar sesión | `SECURITY INVOKER`, solo `authenticated`, exige sesión |
| Funciones nuevas | — | `SECURITY INVOKER`, sin `PUBLIC` ni `anon` |
| Políticas de `rental_payments` | SELECT, INSERT, UPDATE para `authenticated`; sin DELETE | Sin cambios; el candado acota UPDATE e INSERT |

Al dejar de ser `SECURITY DEFINER`, confirmar depende de las políticas desplegadas de `rentals`,
`rental_payments` y `rental_activities`. Comprobarlas con la consulta 6 de la auditoría antes de activar.

## Activación (requiere autorización de Raúl)

1. Ejecutar `supabase/audits/20261203_rental_cash_audit.sql` (solo lectura) y revisar los resultados.
2. Revisar el tipo de `leads.contract_signed_at` (consulta 6c). El corte por zona horaria asume `timestamptz`.
3. Aplicar la migración en un entorno aislado y probar.
4. Aplicar la migración y desplegar el cliente de forma coordinada. El cliente nuevo sin la migración muestra
   un error de sincronización y no genera pagos.
5. Conciliar un mes de control.

Reversión: `supabase/rollbacks/20261203000000_revert_homologate_rental_payments.sql`.

## Cambios visibles en los números

- Finanzas deja de contar pendientes, el primer pago inferido del contrato y el presupuesto de ventas sin
  anticipo. Los totales de meses pasados pueden bajar.
- La cartera del Dashboard vuelve a incluir las activas que vencen en el mes o ya vencidas.

## Límites (Fase 2, no implementada)

Sin `paid_at`, `paid_amount`, snapshots fiscales, pendientes de periodos anteriores ni generación retroactiva.
Confirmar un pago equivale a liquidación completa del importe esperado.

## Pruebas

- `npm test`, `npm run lint`, `npm run build`.
- `npm run test:db` (PostgreSQL desechable; ver encabezado de `tests/db/rentalCash.db.mjs`).
