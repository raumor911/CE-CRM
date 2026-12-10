# Cotizaciones de venta y renta

Genera cotizaciones en PDF desde un lead del pipeline, las guarda en la base de datos y asigna un folio consecutivo.

## Qué hace
- **Pipeline → detalle del lead → pestaña "Cotizaciones"**: crea una cotización de venta o renta (según la categoría del lead), la guarda con su folio y descarga o abre el PDF.
- **Precios y cotizaciones** (Ajustes → Precios y cotizaciones): catálogo de contenedores (precio y fichas técnicas), servicios (flete y maniobras; altas, bajas y cambios; la baja requiere `20261123020000_quotes_service_delete.sql`), tipo de cambio USD→MXN con historial y series de folio.
- Cada cotización conserva una copia fija de los datos del cliente, los precios y los términos con los que se hizo. Cambiar el catálogo después no altera cotizaciones ya emitidas.
- Estados: borrador → enviada → aceptada / rechazada / cancelada. "Vencida" se calcula por la fecha de vigencia, no se guarda. Lo enviado no se edita: se duplica para hacer una nueva (otro folio).
- Enviar la cotización al cliente es manual. El sistema solo marca "enviada".

## Reglas de cálculo
- Todo en centavos enteros. IVA 16 % sobre el subtotal (flete y maniobras llevan IVA).
- Venta en USD: precio MXN = precio USD × tipo de cambio vigente al cotizar; el tipo de cambio queda guardado en la cotización.
- Renta: el depósito en garantía no causa IVA y se suma después ("Total con depósito"). Por defecto es 1 mes de renta, editable.
- **El servidor recalcula los totales** (`create_quote`); lo que envíe el navegador para dinero se ignora.

## Folios
- Los asigna la base de datos de forma atómica (`next_quote_folio`), nunca el navegador.
- Valores iniciales (suposición, ajustables en *Ajustes → Precios y cotizaciones → Folios*): venta continúa desde 21788 (siguiente **21789**) y renta desde ED0079 (siguiente **ED0080**).
- El siguiente folio solo puede subir, nunca bajar.

## Activación (NO se aplica sola)
1. Probar primero en un proyecto o rama de Supabase de pruebas.
2. Ejecutar `supabase/migrations/20261123000000_create_quotes_module.sql` (transaccional y repetible; solo agrega tablas y funciones).
3. Reversión: volver a la versión anterior de la app. Solo si las tablas están vacías o con datos de prueba: `supabase/rollbacks/20261123000000_drop_quotes_module.sql`.

## Editar y enviar

**Editar (conserva el folio).** En la pestaña Cotizaciones del lead, el botón Editar está disponible en borradores y en cotizaciones enviadas. Aceptadas, rechazadas y canceladas quedan congeladas: para cambiarlas se duplican. El folio, el tipo (venta o renta) y el lead no cambian. Los totales los recalcula el servidor. Cada edición guarda la versión anterior completa en `quote_revisions` y sube `quotes.revision`; el PDF muestra "Rev. N" a partir de la segunda versión. Si alguien más modificó la cotización mientras se editaba, el guardado falla y pide recargar. Al editar se conservan la fecha original y el tipo de cambio con el que se cotizó. Requiere la migración `20261123010000_quotes_edit.sql` (después de la de creación).

**Enviar.** En la vista previa del PDF, WhatsApp y Correo usan el teléfono y el correo que quedaron en la cotización. El enlace no puede llevar el archivo: la app descarga el PDF y abre el mensaje ya redactado, y quien envía adjunta el archivo. El número de 10 dígitos se toma como de México (+52). El envío no cambia el estado: después se pulsa "Marcar enviada" en la lista.

**Histórico.** En Ajustes → Precios y cotizaciones → Folios, debajo de las series, está el histórico de todas las cotizaciones (venta y renta, de cualquier lead): folio, cliente, productos, destino y fecha de generación, con búsqueda (sin acentos) y filtros por tipo y estado. Cada fila abre su PDF. Muestra las 500 más recientes. No requiere migración adicional.

## Presupuesto del lead al marcar enviada
- Al pasar de **borrador a enviada**, si el lead no tiene presupuesto (vacío, $0 o negativo) y el total guardado de la cotización es mayor a $0, ese total se copia a `leads.budget` (MXN).
- Venta: `total`. Renta: `total_with_deposit` (incluye el depósito reembolsable, porque es el gran total que ve el cliente); si no existe, `total`.
- Un presupuesto positivo nunca se sobrescribe. No cambia etapa, pagos, inventario, rentas ni importes de la cotización. No hay carga retroactiva.
- La cotización y el presupuesto se guardan en una sola transacción (`transition_quote_with_budget`). `transition_quote` se conserva y delega en ella, así que las versiones anteriores de la app también capturan.
- El estado de una cotización ya no se puede cambiar con un `UPDATE` directo (tampoco desde el editor SQL): solo mediante esas funciones.
- La nota en el expediente del lead es "al mejor esfuerzo".

**Activación (no se aplica sola):** probar en una base de pruebas; ejecutar `supabase/migrations/20261202020000_capture_missing_lead_budget_on_quote_sent.sql` y **después** publicar la app (sin la migración, la app nueva no puede cambiar estados de cotización). La migración aborta sin cambios si `leads.budget` no es numérico con decimales o si `authenticated` no puede leerlo y actualizarlo; las políticas RLS no se modifican.
**Reversión:** publicar la versión anterior de la app y ejecutar `supabase/rollbacks/20261202020000_drop_capture_missing_lead_budget_on_quote_sent.sql`. Los presupuestos capturados y las actividades se conservan.

## Renta por plazo (costo total)
Para el cliente que da el plazo y quiere saber el costo total. En la cotización de renta, **Cotizar por → Plazo total** y capturar los meses. **Mensualidad** sigue como hasta hoy. Reglas que decidió Raúl el 2026-12-10:
- El plazo se captura en meses enteros, de 1 a 120.
- **Subtotal** = renta mensual de los contenedores × meses + flete de ida y regreso, maniobras y otros conceptos **una sola vez**. El IVA va sobre ese subtotal. El depósito no causa IVA y se suma después.
- **Pago**: mensualidades por adelantado. El PDF muestra el total del plazo y, debajo, el primer pago (mes 1, logística y depósito) y la mensualidad con IVA de los meses 2 al último. El primer pago absorbe los centavos de redondeo del IVA para que la suma de los pagos sea exactamente el total con depósito.
- **Presupuesto al marcar enviada**: `total_with_deposit`, que aquí es el total del plazo más el depósito. La función de captura no cambia.
- Cada contenedor conserva su **precio por mes**, y `line_subtotal` es cantidad × precio de un mes. Por eso el cierre de la oportunidad toma la renta mensual igual que antes. En una cotización por plazo, `quotes.subtotal` no es la suma de los renglones: es la renta × meses + servicios.
- Se guarda en `quotes.rental_term_months` (NULL = mensual). El servidor lo valida y calcula los totales en `create_quote` y `update_quote`. Al editar se puede cambiar el plazo o volver a mensual, y la versión anterior queda en `quote_revisions` con su plazo.

**Activación (no se aplica sola):** probar en una base de pruebas, ejecutar `supabase/migrations/20261210000000_quotes_rental_term.sql` (aditiva y repetible) y **después** publicar la app. Sin la migración, el servidor ignora el plazo y guarda la cotización como mensual. La app lo detecta al guardar y muestra un error que pide aplicar la migración. Las cotizaciones mensuales calculan exactamente igual antes y después.
**Reversión:** publicar la versión anterior de la app y ejecutar `supabase/rollbacks/20261210000000_drop_quotes_rental_term.sql`. Se niega mientras exista alguna cotización por plazo: sin la columna, su total ya no se explicaría con sus renglones.

## Pruebas
- `npm test`: unidad y vista previa.
- `npm run test:db`: SQL en un PostgreSQL desechable con datos sintéticos. Antes: `npm install --no-save embedded-postgres pg` (o `PG_DEPS_DIR=/ruta/donde/estén`).

## Vista previa sin base de datos
`npm run dev` y abrir `http://localhost:3000/?preview=quotes`. Usa datos sintéticos en memoria, no pide login y no toca Supabase. Solo existe en desarrollo (no se incluye en el build de producción).

## Preguntas abiertas
- **Permisos (RLS)**: igual que Rentas, cualquier usuario autenticado puede ver y crear cotizaciones y editar precios. No hay roles ni aislamiento por usuario. Definir si solo ciertos usuarios deben editar precios.
- **`leads`**: la migración asume `leads.id` UUID con llave primaria (el `CREATE TABLE` de `leads` no está en el repo). Si no coincide, la migración falla completa y no deja nada a medias.
- **`lead_activities`**: el registro de actividad en el lead es "al mejor esfuerzo" porque tampoco está su `CREATE TABLE` en el repo.
- Impuestos fuera del 16 % (por ejemplo franja fronteriza), IVA del depósito y revisión legal de los términos: confirmar con contador y abogado.
- Logo: `public/media/branding/creativos-espacios-logo.jpg` es el extraído de los PDFs (350 px). Reemplazar por el archivo original; la ruta está en `src/config/quoteDefaults.ts`.
