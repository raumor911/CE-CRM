# Cotizaciones de proyectos PMO (ET v1.2)

Desarrollado en la rama `feat/cotizaciones-pmo` (desde `c4b40d0`) y fusionado en `main` el 2026-12-08 (`654d3ef`). Raúl
ejecutó la migración en Supabase. El módulo está apagado mientras `PMO_QUOTES` (o `VITE_PMO_QUOTES`) no valga `true` en el
build. Las pruebas de esta entrega corrieron en PostgreSQL desechable (embedded-postgres) con archivos sintéticos anonimizados.

## Roles y revisiones

Se trabajó con una sola sesión de Claude, que ejecutó en secuencia los tres roles del §13. Cada revisión fue una
**autorrevisión de la misma sesión, no una revisión independiente**.

| Rol | Alcance | Revisó |
|---|---|---|
| Datos e Integraciones | Migración, RLS, RPC, serie de folios, cola de PDF, bucket privado, reversión | Autorrevisión (Claude) |
| Entrega | Lectura local del PDF, extracción por página, sesión reanudable, revisión del arquitecto, PDF con la identidad visual de Creativos Espacios | Autorrevisión (Claude) |
| Calidad | Fixtures de §12, pruebas de §§9–12, regresión comercial, mediciones, evidencias | Autorrevisión (Claude) |

## Flujo

1. **Carga (navegador)**: se registra la carga en `pmo_quote_imports` *antes* de validar el archivo; luego se valida en memoria
   (tamaño, firma, cifrado, páginas), se calcula SHA-256 y se abre una corrida (`pmo_quote_runs`).
2. **Extracción por página** con pdf.js en el navegador. Cada lote de 5 páginas se guarda (`pmo_quote_pages`,
   `pmo_quote_source_rows`) con su punto de control; el lote se reintenta tres veces con el mismo id y, si falla, la carga
   queda `parcial`. Lo confirmado nunca se pierde.
3. **Reanudación**: se vuelve a elegir el original y se rechaza si la huella no coincide; continúa desde la primera página
   sin guardar. Una carga sin actividad pasa a `interrumpida` (estado calculado en `pmo_quote_import_overview`).
4. **Borrador**: se arma desde las filas guardadas en la base (no desde la memoria), se confirma la asociación con el
   expediente cuando cliente o proyecto no coinciden, y se publica de forma idempotente.
5. **Revisión del arquitecto** (`PmoReview`): documento fuente con la evidencia resaltada, a la izquierda (con el original si
   sigue en memoria; si no, reconstruido desde lo guardado). Partidas editables: editar, dividir, unir, agregar manual,
   excluir y reordenar. Cada cambio sobre un valor leído exige motivo y queda en la bitácora. Hay control de concurrencia con
   `lock_version` (error PT409 si cambió la versión).
6. **Condiciones de pago** (editables en la revisión): porcentaje y concepto por pago, con el importe calculado sobre el
   total del servidor. El servidor exige en cada guardado que cada porcentaje sea mayor que 0, con máximo dos decimales, y
   que sumen exactamente 100 %; si no, queda una incidencia bloqueante. Cambiarlas respecto de la estimación exige motivo y
   queda en la bitácora; volver a lo original no lo exige.
7. **Conciliación**: el servidor calcula importes, suma, subtotal, IVA y total. Por decisión de Raúl (2026-12-08), una
   diferencia con lo impreso (subtotal, IVA o total) de hasta $0.10 queda como aviso y se puede emitir con el cálculo de las
   partidas; más de $0.10 bloquea la emisión y no se asigna folio (`reconcile_tolerance_cents` en `pmo_quote_limits`). El
   ajuste de ±1 centavo, con motivo, es opcional para igualar el subtotal impreso. El IVA requiere confirmación explícita.
8. **Emisión**: asigna folio de la serie `PMO-000001…`, independiente de las series de venta y renta. La versión queda
   congelada (trigger de inmutabilidad) y se encola el PDF. En ese momento la pantalla llama a la función de Vercel
   `POST /api/pmo-render` (decisión de Raúl, 2026-12-10), que con la sesión del usuario y service_role genera el PDF desde
   la versión congelada, lo sube al bucket privado `pmo-quote-pdfs` y registra su SHA-256; tarda segundos, sin worker
   encendido. Mientras la versión siga «PDF pendiente», la pantalla repite la petición cada ~30 s. Si el generador no está
   configurado, lo dice en vez de girar sin fin; el trabajo queda en cola. `scripts/pmo-quote-worker.ts` queda como
   respaldo con la misma lógica. La descarga verifica la huella.
9. **Historial**: revisiones R2, R3… del mismo folio; duplicar como propuesta nueva; reanálisis como versión candidata que no
   pisa el borrador hasta aceptarlo; reintento de PDF fallido.

**Privacidad**: el PDF original y las imágenes de página nunca salen del navegador. No se guardan en Storage, PostgreSQL,
logs, cachés ni IndexedDB. Storage solo contiene los PDF emitidos (`<lead>/<quote>/R{n}.pdf`).

## Archivos

| Área | Archivos |
|---|---|
| Migración / reversión | `supabase/migrations/20261208000000_pmo_quotes.sql`, `supabase/rollbacks/20261208000000_drop_pmo_quotes.sql` |
| Dominio | `src/pmo/` (`money`, `types`, `extract`, `pdfSource`, `repo`, `importSession`, `worker`, `context`, `pdf/`) |
| Interfaz | `src/components/pmo/` (`PmoProposalsPanel`, `PmoImportDialog`, `PmoReview`, `PmoSourceViewer`); pestaña «Propuestas PMO» en `LeadDetailModal` detrás de la bandera, con carga diferida |
| Generador de PDF | `server/pmo-render.ts` → `api/pmo-render.js` (empaquetado con `npm run build:api`, versionado; no editar a mano), `src/pmo/renderEndpoint.ts`, `src/pmo/workerSupabase.ts`; respaldo `scripts/pmo-quote-worker.ts` |
| Pruebas | `tests/pmoExtract.test.ts`, `tests/db/pmoQuotes.db.mjs`, `tests/db/pmoSession.db.ts`, `tests/helpers/pmo*`, `tests/fixtures/pmo/` |

## Resultados por criterio de aceptación

Comandos: `npm test` (116/116), `PG_DEPS_DIR=… npm run test:db` (venta 21, rentas 12 y 18, PMO 18: 69/69),
`PG_DEPS_DIR=… npm run test:pmo-e2e` (14/14), `npm run lint` y `npm run build` sin errores. Además se recorrió la interfaz
real en el navegador contra PostgreSQL desechable (banco local, no versionado).

| Criterio (ET) | Resultado | Evidencia |
|---|---|---|
| §9 Ejemplo 1 (aulas): 15 partidas en 2 páginas, contenedores separados, logística global de 341,600, pagos 50/30/20, ajuste −0.01, total 10,747,308.19 | Cumple | `pmoExtract` ej. 1; e2e PMO-000001; interfaz: emitido con total del servidor 10,747,308.19 |
| §9 Ejemplo 2 (sala de espera): 9 partidas, 3 × 57,000, acabados en dos renglones, logística pendiente en notas, +0.01, total 556,970.82 | Cumple | `pmoExtract` ej. 2; e2e PMO-000002 |
| §9 Errores: bloquean la emisión, pero se puede guardar y reanudar | Cumple | Botón «Emitir» deshabilitado con 3 bloqueantes; habilitado tras resolverlos; prueba SQL de motivos |
| §9 Concurrencia (edición y emisión) | Cumple | Conflicto PT409 por lock; emisión concurrente con un solo folio |
| §9 Historial (revisiones, duplicado, reanálisis) | Cumple | R2 conserva el folio, R1 conserva su huella, duplicado PMO-000003, candidata |
| §9 Permisos | Cumple en servidor | Sin acceso no se lee nada ni se emite; el lector consulta y descarga, pero no registra cargas. Ver la observación de interfaz más abajo |
| §9 Regresión comercial: venta y renta conservan folios, cálculos y documentos | Cumple | Prueba SQL y e2e de series, presupuesto, etapa y cotizaciones sin cambios; suites `quoteBudget`, `rentalCash` y `rentalCashF2` en verde |
| §9 Validación visual del arquitecto | **Pendiente de Raúl / arquitecto** | PDFs de evidencia listos (abajo) |
| §11.1 Registro de cada carga, estados y bitácora | Cumple | Archivo inválido registrado como `fallida`/`rechazada`; `excede_tamano` sin leer el archivo; `excede_paginas` |
| §11.1 Interrupción y consulta sin el original desde otra sesión | Cumple | e2e: corte en la página 73 de 200 → `interrumpida`; otra sesión y el lector ven páginas y renglones. Interfaz: corte de red a las 15 de 121 páginas → `parcial`; un segundo navegador, como lector, consulta la página reconstruida y 242 renglones |
| §11.1 Reanudar con la misma huella SHA-256 | Cumple | Archivo distinto rechazado («la huella SHA-256 no coincide»); con el correcto completa sin duplicados (interfaz: 1,271 partidas, suma 274,407,954.76, exacta) |
| §11.1 El original y las imágenes de página no se transmiten ni se guardan | Cumple | e2e: sin `%PDF`/base64 en los envíos, sin `bytea`, Storage solo con `R{n}.pdf`. Interfaz: 24 peticiones, máximo 39 KB, ninguna con firma PDF ni base64 largo |
| §12 Fixtures de 1, 2, 51 y 200 páginas, ≥ 2000 partidas, con variaciones | Cumple | Giradas, encabezado alterno, anexo, escaneos, arrastres, capítulos repetidos, continuaciones |
| §12 Mediciones | Cumple | Tabla siguiente |

## Mediciones (MacBook local, Node 24)

| Medida | Valor |
|---|---|
| Extracción de 200 páginas (2,129 partidas) | ~370–400 ms; la página más lenta, 4.7 ms |
| Sesión A (73 páginas, con base) / sesión B (reanudación, 127 páginas) | 235 ms / 765 ms |
| Reanudación en la interfaz (106 páginas restantes de 121, con base) | 2.8 s |
| PDF de 15 / 9 partidas | 121 / 77 ms |
| `/api/pmo-render` con PostgreSQL de prueba (versión de 15 partidas) | 61 ms |
| PDF de 2,129 partidas | ~67 s, 169 páginas, 1.36 MB (el lease del worker es de 600 s) |
| Límites (`pmo_quote_limits`) | 50 MiB, 200 páginas, 5,000 partidas, 600 renglones por página, lotes de 5 páginas |

## Evidencia de PDF

`npm run test:pmo-e2e` con `PMO_EVIDENCE_DIR=<carpeta>` escribe `aulas-PMO-000001-R1.pdf`, `aulas-PMO-000001-R2.pdf`,
`sala-espera-PMO-000002-R1.pdf`, `larga-PMO-000004-R1.pdf` y `mediciones.json`. Revisado: encabezado con folio, revisión y
página; etiquetas de columna en cada página; ningún capítulo queda solo al pie; «Elaboró» con el arquitecto. Por decisión
de Raúl (2026-12-08), el PDF no imprime la línea «Ajuste de conciliación» (la ET la proponía visible) , «Suma de partidas» ni «Atención a
clientes»: el panel de totales muestra solo subtotal, IVA y total. El ajuste queda en la versión, la bitácora y la revisión. Las vistas previas dicen BORRADOR en la placa del folio y en el encabezado («folio por asignar al emitir»), sin marca de
agua de fondo (retirada por decisión de Raúl). Si el IVA no está confirmado, la vista
previa del borrador muestra un total provisional con la tasa impresa en la estimación, marcado «sin confirmar»; sin tasa
impresa muestra «Pendiente». Un PDF emitido siempre lleva IVA confirmado, porque la emisión lo exige.

## Observaciones conocidas

- **Botones de escritura para lectores**: la interfaz, igual que el resto del CRM, no oculta las acciones según el rol; si
  un lector intenta continuar o emitir, el servidor lo rechaza y la pantalla muestra el mensaje. Ocultarlas depende de la
  decisión «quién puede emitir».
- **Vista del original en la misma sesión**: pdf.js avisa que faltan los datos de fuentes estándar (`standardFontDataUrl`).
  El dibujo de la página usa una fuente sustituta. No afecta la extracción, que usa el texto.
- **Folios de venta y renta (preexistente, fuera de alcance)**: `next_quote_folio` usa `LPAD` con ancho fijo, que recorta.
  Venta (5 dígitos, hoy 21789) chocaría después de 99999 y renta (`ED` + 4, hoy ED0080) después de ED9999. No se tocó
  porque la ET exige no modificar el módulo comercial; corregirlo requiere decisión de Raúl.
- La pestaña aparece en cualquier expediente cuando la bandera está activa. Para registrar o emitir, el servidor exige que el
  expediente esté activo en PMO (`pmo_stage`) y no archivado.

## Activación (entorno de pruebas primero)

1. Aplicar `supabase/migrations/20261208000000_pmo_quotes.sql` en el proyecto de pruebas (es aditiva e idempotente: puede
   correr dos veces). Crea el bucket privado `pmo-quote-pdfs`.
2. Definir `PMO_QUOTES=true` (o `VITE_PMO_QUOTES=true`) en el build de ese entorno y volver a compilar: Vite la fija al compilar.
   `vite.config.ts` expone `PMO_QUOTES` al navegador con `envPrefix`.
3. En Vercel, agregar la variable de servidor `SUPABASE_SERVICE_ROLE_KEY` (sin prefijo `VITE_`: nunca llega al navegador) y
   volver a desplegar. La función usa `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY` si no hay `SUPABASE_URL` /
   `SUPABASE_ANON_KEY`. Sin la llave, la pantalla avisa que el generador no está configurado. Los PDF que se quedaron en cola
   se generan al abrir la propuesta. Respaldo, para vaciar la cola a mano:
   `SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… npx tsx scripts/pmo-quote-worker.ts`.
4. Probar los dos ejemplos de la ET con los originales reales; la validación visual queda a cargo del arquitecto.

## Reversión

1. Normal: quitar `PMO_QUOTES` (o ponerla en `false`) y volver a compilar, y detener el worker. Los datos se conservan.
2. Completa, solo si no hay propuestas emitidas: `supabase/rollbacks/20261208000000_drop_pmo_quotes.sql`. Corre en una
   transacción y aborta si hay versiones emitidas. Los objetos del bucket se borran aparte, desde Storage.

## Decisiones de negocio pendientes (Raúl)

- Prefijo e inicio de la serie (hoy `PMO-`, desde 1; se cambia en `pmo_quote_series` antes del primer folio). Los 6 dígitos
  son un mínimo de presentación: después de PMO-999999 sigue PMO-1000000 (probado).
- Quién puede emitir (hoy, cualquiera con acceso de escritura al expediente).
- Etapas PMO habilitadas para cargar o emitir (hoy, cualquier `pmo_stage` no nulo y expediente no archivado).
- ~~Dónde corre el worker de PDF~~: función de Vercel `/api/pmo-render` (Raúl, 2026-12-10). Una propuesta muy grande
  (~2,000 partidas, ~67 s) puede exceder el tiempo máximo de la función según el plan de Vercel; en ese caso el trabajo vuelve
  a la cola al vencer su lease (330 s) y se genera con el worker de respaldo.
