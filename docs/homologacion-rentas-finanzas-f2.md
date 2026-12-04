# Homologación de Rentas y Finanzas — Fase 2

Rama `feat/homologacion-rentas-finanzas-f2`, desde `6e1f5d8` (merge de Fase 1). Nada de esto está activo en producción:
no se aplicó la migración, no se desplegó y no se probó en navegador contra una base real.

## Cifras

| Cifra | Fuente | Regla |
|---|---|---|
| Cartera activa mensual | `rentals` activas | Sin cambios |
| Esperado / pendiente / confirmado del mes | `rental_payments` del periodo actual | Sobre `expected_amount`; cancelados fuera |
| Cartera anterior pendiente | pendientes con periodo anterior | Aparte; no suma al mes ni a Finanzas |
| Ingreso de rentas | confirmados y anticipos reales | Fecha `paid_at`, si falta la confirmación; importe `paid_amount`, si falta `expected_amount` etiquetado como proxy |

## Reglas implementadas

- Confirmar exige fecha real (no futura) y monto recibido (> 0, 2 decimales, no mayor que el esperado). Menor que el esperado
  exige motivo de liquidación final. Sin abonos múltiples, sobrepagos ni contracargos.
- Desglose: `ESTIMATED_GROSS_16` (lo calcula el servidor), `EXACT_FROM_SOURCE` (exige URL de comprobante y que base + IVA
  sumen) o `UNCLASSIFIED`. `confirmed_at` y `confirmed_by` los asigna el servidor.
- Las validaciones viven en el candado de `rental_payments`; la actividad y `rentals.payment_status` en un trigger posterior,
  así que aplican a cualquier ruta con sesión. Sin sesión (editor SQL) siguen disponibles las conciliaciones administrativas.
- Un cobro de un periodo anterior no pone la renta al corriente si el mes actual sigue pendiente.
- Periodos anteriores: acción manual en una renta activa, con vista previa, aceptación por periodo y motivo. Crea solo
  pendientes, en lote atómico; una vista previa obsoleta se rechaza.
- Anticipos: `leads.paid_at`. Se captura en el cierre de renta (monto opcional; con monto, fecha obligatoria) y en la tarjeta
  del lead para categorías de renta. Las ventas se siguen fechando por `contract_signed_at`.
- `LeadDetailModal`: sin cambios. Las categorías de renta pasan por el modal de cierre; las demás categorías confirman sin monto
  y, por tanto, no generan ingreso. El botón "Confirmar Adelanto" está comentado en el código.

## Estados de interfaz

- Rentas → Seguimiento de pagos: pestañas **Mes actual** y **Atrasados / periodos anteriores (n)**, KPIs del mes y franja
  "Cartera anterior pendiente". Cada atraso muestra periodo, fecha límite, antigüedad, importe, último seguimiento y las
  etiquetas **Periodo anterior** y, si la fecha límite pasó, **Vencido**.
- **Validar pago**: periodo, fecha límite, esperado, fecha real, monto, desglose, comprobante, notas; si hay diferencia, aviso
  de ajuste y motivo. El envío se bloquea si algo no valida o la fila cambió.
- **Revisar/generar periodos anteriores** (detalle de renta activa): rango, estado de cada mes, motivo de exclusión,
  procedencia del importe, advertencias, casillas por periodo y motivo.
- Cierre de renta: campos "Monto recibido" y "Fecha real de pago" al marcar el pago como recibido.

## Activación (cada paso requiere autorización de Raúl)

1. Confirmar en Supabase que la Fase 1 está aplicada (Raúl indicó el 2026-12-03 que sí; no se verificó desde este trabajo).
2. Ejecutar `supabase/audits/20261204_rental_cash_audit_f2.sql` (solo lectura) y revisar los datos con el cliente.
3. Probar la migración en un entorno aislado.
4. Aplicar `20261204000000_rental_cash_date_and_backfill.sql` **antes** de publicar el cliente. **No fusionar a `main` antes**
   si el despliegue es automático: el cliente nuevo lee columnas que aún no existirían y Finanzas fallaría. Entre la migración
   y la publicación, el cliente de Fase 1 no puede confirmar pagos (la firma anterior se retira).
5. Validar: pago del mes, pago atrasado, anticipo, lote retroactivo, resumen mensual, anual, PDF y XLSX.

No volver a ejecutar `20261112000000` ni `20261202010000` después de Fase 2 (quitarían `paid_at` de las rutas de cierre), ni
`20260814130000` (recrea la función `SECURITY DEFINER` antigua).

Reversión: `supabase/rollbacks/20261204000000_revert_rental_cash_date_and_backfill.sql`, no destructiva. Con el cliente de
Fase 1, Finanzas vuelve a contar `expected_amount` por `confirmed_at`, aunque existan montos reales guardados.

## Seguridad y RLS

Sin tablas nuevas, sin políticas nuevas ni `DELETE`. Todas las funciones son `SECURITY INVOKER` con `search_path` vacío.
Comprobado en un PostgreSQL desechable: `rental_payments` conserva INSERT, SELECT y UPDATE para `authenticated`; `anon` no
ejecuta confirmar, vista previa ni alta; sin sesión se rechazan; no se modifica ni borra un confirmado.
`rental_business_today()` sí es ejecutable por `anon` porque la usa el candado de `leads`. Las políticas reales de producción,
en especial las de `leads`, no se inspeccionaron (consulta 6a de la auditoría).

## Resultados (2026-12-03, rama local)

```text
npm test        tests 105 · pass 105 · fail 0
npm run lint    tsc --noEmit, sin errores
npm run build   ✓ built (aviso preexistente de fragmentos > 500 kB)
npm run test:db presupuesto: 21 correctas, 0 con fallo · Fase 1: 12 ok, 0 fallas · Fase 2: 17 ok, 0 fallas
```

`test:db` usa `embedded-postgres` y `pg` instalados fuera del repositorio (`PG_DEPS_DIR`). Las tablas sin `CREATE TABLE` en el
repositorio se simulan: la prueba no demuestra compatibilidad con el esquema real.

## Riesgos y decisiones abiertas

- Filas heredadas: su importe sigue siendo un proxy y su fecha la de confirmación. No hay backfill.
- Un anticipo puede incluir depósito en garantía; no se distingue ni tiene desglose guardado (se reporta estimado).
- En el cierre de renta el monto es opcional, para no cambiar los requisitos de cierre. Sin monto no hay ingreso, y no existe
  pantalla para capturarlo después en una oportunidad ya confirmada (solo la tarjeta, si aún no está confirmada).
- `leads.paid_at` y `monto_anticipo_real` se pueden editar después; el candado de inmutabilidad solo cubre `rental_payments`.
- La política de inserción vigente permite crear pendientes sin pasar por la vista previa (nunca confirmados).
- "Exacto" depende de que la persona transcriba bien el comprobante; el sistema no lo lee.
- Índices de `paid_at` / `confirmed_at`: no se crearon sin medir el plan en producción (consulta 6c).
- "Ver detalle" de un pago confirmado no abre ninguna ventana (ya ocurría antes de esta fase).

## Ajuste del 4 de diciembre de 2026: cartera y corte histórico

- **Cartera activa mensual:** rentas activas, sin las iniciadas antes del mes cuya fecha de cobro cae después del fin contractual. Conserva las que inician en el mes; esa es la diferencia esperada frente al seguimiento. Sustituye la definición anterior (todas las activas).
- **Inicio del seguimiento:** diciembre de 2026. Los periodos anteriores se consideran cobrados fuera del CRM. Sus filas se conservan sin cambios, no se listan como atrasados y no se generan.
- **Base de datos:** `20261204010000_rental_tracking_start.sql` impide, con sesión, crear o confirmar periodos anteriores. El editor SQL sigue disponible para conciliación administrativa.
- **Finanzas:** no cambia. Lo ya confirmado sigue contando; `20261204_rental_history_audit.sql` lista los históricos confirmados desde el 4 de diciembre.
- La vista previa del servidor (`preview_rental_backfill`) aún describe meses anteriores si se llama directamente; el alta los rechaza.
- **Resumen en Rentas:** muestra solo lo vigente: cartera activa, inicio del mes, seguimiento, confirmado, pendiente y, aparte, los anticipos y pagos iniciales confirmados en el mes. La diferencia aparece únicamente si no es cero.
