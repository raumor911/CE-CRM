# ET: tres cobros por proyecto en PMO

> **Esencial:** cada proyecto de PMO se cobra en tres momentos: adelanto, 60 % de avance en manufactura y entrega. En cada uno se captura a mano el monto recibido, y ese monto cuenta como ingreso del mes en que se recibió.

## 0. Control de versiones

| Versión | Fecha | Autor (rol) | Qué cambió | Motivo o instrucción de Raúl | Estado |
|---|---|---|---|---|---|
| 0.1.0 | 2026-12-29 | Líder técnico de entrega (IA) | Creación del documento | Los proyectos se pagan en tres momentos; montos a mano al dar clic; cuentan como ingreso mensual | superada |
| 0.2.0 | 2026-12-29 | Líder técnico de entrega (IA) | CU-1 a CU-4, H1, H4 y H5, RT-2 a RT-8, sección 7 | Respuestas de Raúl a P1–P6: sin adelanto no hay Manufactura; compra de contenedor incluida; presupuesto como precio final para calcular lo que falta | programada, por revisar en pantalla |

## 1. Contexto y actores

**Situación actual (hecho, revisado en el código):**
- Solo existe una confirmación por proyecto, la del adelanto. No pide monto.
- Finanzas solo suma adelantos con monto real. Un adelanto confirmado sin monto no aparece como ingreso; se reporta como dato faltante.
- El Dashboard, en «venta cerrada», usa el monto del adelanto y, si falta, el presupuesto completo del proyecto.
- El sistema no mide el porcentaje de avance de manufactura.

**Definición de negocio (Raúl, 2026-12-29):**

| Cobro | Etapa PMO | Cuándo | Monto |
|---|---|---|---|
| 1. Adelanto | Propuesta | Al confirmarse el adelanto | A mano |
| 2. Avance | Manufactura | Al 60 % de avance del espacio | A mano |
| 3. Entrega | Entrega | Al finalizar | A mano, el restante |

**Actores:** operador de PMO (registra los cobros) y responsable de finanzas (consulta el ingreso). **El presupuesto en PMO:** el operador captura ahí el precio final de la propuesta económica. Solo sirve para calcular cuánto falta por liquidar y qué parte representa cada cobro; nunca cuenta como ingreso.

**Condiciones de pago:** cambian por proyecto. El sistema no fija porcentajes.

**Alcance:** solo PMO. El pipeline comercial no cambia.

Hoy el CRM no distingue permisos entre ellos en la ficha del proyecto.

## 2. Casos de uso

### CU-1. Registrar un cobro
- **Precondiciones:** proyecto en PMO, no archivado, que no sea renta, y en la etapa del cobro o en una posterior. No exige precio final.
- **Flujo principal:** abre la ficha → da clic en el cobro → escribe el monto y la fecha en que se recibió → confirma → queda como cobrado, con monto, fecha y quién lo registró.
- **Reglas:** cada cobro se registra una sola vez. Avance y entrega requieren el adelanto confirmado; la entrega no exige el pago por avance, porque las condiciones cambian. El 60 % lo determina el reporte de avance y el sistema no lo valida. Registrar un cobro no mueve etapas ni cierra la venta. El adelanto registrado sigue habilitando la asignación de contenedores.
- **Errores:** monto vacío, cero o negativo, o fecha futura: no se guarda y se explica por qué.
- **Aviso, sin bloquear:** si lo cobrado supera el precio final o si con la entrega todavía falta por liquidar, muestra la diferencia y pide confirmar.
- **Etapas:** sin adelanto confirmado, el proyecto no entra a Manufactura ni a Entrega. Los proyectos que ya estaban ahí se pueden mover. Los otros dos cobros no impiden avanzar.

### CU-2. Consultar los cobros del proyecto
- La ficha muestra los tres cobros (cobrado o pendiente), el total cobrado y lo que resta del presupuesto. En el cobro de entrega, el restante aparece como referencia; el monto se escribe a mano.

### CU-3. Contar el ingreso mensual
- Cada cobro se suma en Finanzas en el mes de su fecha de recepción, por separado. El presupuesto nunca cuenta como ingreso. «Venta cerrada» del Dashboard sigue la misma regla para PMO.

### CU-4. Corregir un cobro
- Se anula con un motivo obligatorio y se vuelve a registrar. Lo anulado queda en el historial y deja de sumar.
- Al anular el adelanto, el proyecto deja de tenerlo confirmado, salvo que ya esté en Manufactura o Entrega, tenga contenedores asignados u otros cobros. En ese caso queda «confirmado, falta capturar el monto».

### Fuera de alcance
- Medir el porcentaje de avance de manufactura.
- Facturación, recibos y recordatorios de cobro.
- Rentas, que conservan su propio registro de pagos.

## 3. Historias de usuario

**H1.** Como operador de PMO, quiero registrar cada cobro con su monto, para saber qué ha pagado el cliente.
- Dado un proyecto en Propuesta, cuando registro el adelanto, entonces queda cobrado y el proyecto no cambia de etapa.
- Dado un proyecto en Manufactura con adelanto, cuando registro el segundo cobro, entonces se suma a lo cobrado y baja el restante.
- Dado un proyecto en Propuesta, entonces el segundo y el tercer cobro aparecen bloqueados.
- Dado un doble clic o dos personas a la vez, entonces solo se guarda un cobro.

**H2.** Como responsable de finanzas, quiero que cada cobro cuente en su mes, para que el ingreso mensual sea el real.
- Dado un adelanto en enero y un segundo cobro en marzo, entonces enero y marzo suman cada uno su monto.
- Dado un cobro anulado, entonces deja de sumar en su mes.

**H3.** Como operador de PMO, quiero completar el monto de un adelanto confirmado antes de esta función, para que también cuente.
- Dado un adelanto sin monto, cuando capturo monto y fecha, entonces cuenta como ingreso de ese mes, una sola vez.

**H4.** Como operador de PMO, quiero que el sistema impida manufacturar sin adelanto, para no iniciar trabajo sin pago.
- Dado un proyecto en Propuesta sin adelanto, cuando lo muevo a Manufactura, entonces se rechaza y se me indica dónde confirmarlo.

**H5.** Como operador de PMO, quiero ver cuánto falta por liquidar, para dar seguimiento al cobro.
- Dado un precio final de $1,000 y cobros por $700, entonces la ficha muestra $300 por liquidar.
- Dado un cobro que supera el precio final, entonces recibo un aviso y decido si lo guardo.

## 4. Matriz de trazabilidad

| Historia | Caso de uso | Requisito | Cómo se comprueba |
|---|---|---|---|
| H1 | CU-1, CU-2, CU-4 | RT-1, RT-2, RT-3 | Base temporal: cada etapa, orden, montos inválidos, dos sesiones simultáneas y anulación |
| H2 | CU-3, CU-4 | RT-4, RT-5 | Cobros en meses distintos, límites de mes y anulados |
| H3 | CU-1, CU-3 | RT-4, RT-6 | Adelantos anteriores con y sin monto; ninguno se suma dos veces |
| H4 | CU-1 | RT-8 | Cambio de etapa desde la app y directo en la base |
| H5 | CU-1, CU-2 | RT-3 | Cálculo con precio, sin precio y con excedente |

## 5. Requisitos técnicos

- **RT-1. Registro propio.** Tabla de cobros por proyecto: cobro (1, 2 o 3), monto, fecha de recepción, quién y cuándo, y datos de anulación. Un solo cobro vigente de cada tipo por proyecto. Sin escritura directa desde la app.
- **RT-2. Funciones en la base.** Registrar y anular, cada una en una transacción que valida CU-1 y CU-4.
- **RT-3. Ficha de PMO.** «Confirmación Financiera» muestra los tres cobros en lugar de un solo botón.
- **RT-4. Finanzas.** El ingreso por ventas suma los cobros vigentes por fecha de recepción. Si un proyecto tiene su adelanto en el registro nuevo, no se suma también el campo anterior.
- **RT-5. Dashboard.** Para PMO suma lo realmente cobrado y nunca el presupuesto. Las ventas del pipeline comercial conservan su regla. Un proyecto con adelanto deja de contar como oportunidad abierta.
- **RT-6. Compatibilidad.** El adelanto mantiene los campos actuales de confirmación, de los que dependen los contenedores en modificación. El monto se guarda solo en el registro nuevo. Un adelanto que ya tenía monto se muestra como primer cobro y no se vuelve a capturar.
- **RT-7. Despliegue.** Migración `20261229020000_project_payments.sql`, después de `20261229010000`: aditiva y repetible, con reversión que conserva los datos. Primero la migración y después la app.
- **RT-8. Candado de etapa.** Un disparador en la base impide entrar a Manufactura o Entrega sin adelanto confirmado, por cualquier ruta. Aplica también a rentas en PMO.

**`unknown`**
- Cuántos adelantos confirmados en producción no tienen monto.
- Si un cobro capturado con fecha de un mes ya reportado debe modificar ese reporte.

## 6. Verificación con quien pidió el requerimiento

Los tres momentos, el monto a mano y su conteo como ingreso mensual son instrucción de Raúl. Raúl respondió P1 a P6 el 2026-12-29. La anulación, el candado también para Entrega y el trato de los adelantos anteriores son interpretación del equipo; se confirman al revisar.

## 7. Preguntas

| # | Pregunta | Propuesta | Estado |
|---|---|---|---|
| P1 | ¿En qué mes cuenta un cobro? | En el mes en que se recibió | Resuelta por Raúl, 2026-12-29 |
| P2 | ¿Cómo se sabe que llegó al 60 %? | Mediante el reporte de avance; no debe detener el proceso | Resuelta por Raúl, 2026-12-29 |
| P3 | ¿Un cobro pendiente impide avanzar? | Solo el adelanto: sin él no se pasa a Manufactura | Resuelta por Raúl, 2026-12-29 |
| P4 | ¿Aplica a Compra Contenedor en PMO? | Sí: el contenedor va dentro del monto total y se asigna como contenedor modificado | Resuelta por Raúl, 2026-12-29 |
| P5 | ¿Qué suma «venta cerrada»? | Solo lo cobrado, en el mes de cada cobro | Resuelta por Raúl, 2026-12-29 |
| P6 | ¿Y si hay diferencia con el presupuesto? | Aviso y revisión manual; manda la propuesta económica final | Resuelta por Raúl, 2026-12-29 |
