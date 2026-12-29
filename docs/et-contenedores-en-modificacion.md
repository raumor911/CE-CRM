# ET: contenedores en modificación asignados al cliente desde PMO

> **Esencial:** un proyecto de PMO podrá tener asignados los contenedores que se modifican para su cliente. Es un registro propio, distinto de la venta y la renta, y evita que ese contenedor se rente, se venda a otro cliente o vuelva a estar disponible por error.

## 0. Control de versiones

| Versión | Fecha | Autor (rol) | Qué cambió | Motivo o instrucción de Raúl | Estado |
|---|---|---|---|---|---|
| 0.1.0 | 2026-12-29 | Líder técnico de entrega (IA) | Creación del documento | Asignar contenedores en modificación al cliente desde Pipeline PMO, sin chocar con venta y renta | superada |
| 0.2.0 | 2026-12-29 | Líder técnico de entrega (IA) | CU-1 a CU-5, H1, H3 y H6, trazabilidad, RT-2 a RT-6 y RT-9, sección 7 | Respuestas de Raúl a P1–P5: asignar con el anticipo confirmado; sin rentas ni oficinas; Vendido al llegar a Entrega; mostrar el contenedor en la tarjeta | aprobada por Raúl, con sus cambios |

**Cambios pendientes de confirmar (Raúl):** P6 y P7 de la sección 7.

**Desviación del proceso:** antes de escribir la versión 0.1.0 se programó un prototipo local. Se detuvo y se ajustó a la versión 0.2.0 después de las respuestas de Raúl.

## 1. Contexto y actores

**Situación actual (hecho, revisado en el código):**
- Inventario ya tiene el estado `En modificación`, pero no guarda para qué cliente ni proyecto.
- Solo existen dos vínculos entre un contenedor y un cliente: venta (Compra Contenedor) y renta.
- Las categorías Proyecto y 10 ft Modificado se cierran sin vincular ningún contenedor.
- El cierre de una venta solo acepta contenedores en estado `Disponible`. Uno que ya se está modificando para ese mismo cliente sería rechazado.

**Definición de negocio (Raúl, 2026-12-29):** un contenedor en modificación ya se considera vendido al cliente cuando este acepta la propuesta económica.

**Actores**
- **Operador de PMO:** asigna y quita contenedores del proyecto.
- **Responsable de inventario:** consulta para quién es cada contenedor y mantiene su estado.
- **Vendedor:** cierra la venta.
- Roles y permisos distintos por actor: no existen hoy en el CRM. Cualquier usuario con sesión podría hacer las tres cosas.

## 2. Casos de uso

### CU-1. Asignar un contenedor al proyecto
- **Actor:** operador de PMO. **Objetivo:** dejar registrado qué contenedor se modifica para qué cliente.
- **Precondiciones:** proyecto en PMO, no archivado y con el anticipo confirmado; categoría distinta de renta.
- **Flujo principal:** abre la ficha del proyecto → elige un contenedor elegible → confirma → el contenedor queda `En modificación` y a nombre del cliente. Si el proyecto ya está en Entrega, queda `Vendido`.
- **Contenedores elegibles:** 20 DC, 40 DC o 40 HC, sin renta ni otro proyecto vigente, que estén:
  - `Disponible` y con la alternativa Modificación activada;
  - ya `En modificación`, sin cliente asignado; o
  - `Vendido`, con venta registrada a este mismo cliente.
- **Flujos de error:** si otra persona lo asignó, rentó o vendió antes, se rechaza con el motivo y no cambia nada.
- **Reglas:** un proyecto admite varios contenedores; un contenedor, un solo proyecto a la vez. Repetir la misma solicitud no duplica.

### CU-2. Quitar un contenedor del proyecto
- **Actor:** operador de PMO o responsable de inventario. **Objetivo:** corregir una asignación o reflejar una cancelación.
- **Flujo principal:** pulsa quitar → escribe el motivo (obligatorio) → la asignación pasa al historial.
- **Postcondición:** vuelve al estado que tenía antes de asignarse. Si tiene una venta vigente, queda `Vendido` y nunca `Disponible`.
- **Regla:** la asignación no se borra. También se puede quitar desde Inventario, por si el proyecto está archivado.

### CU-3. Convivir con la venta de Compra Contenedor
- **Actor:** vendedor.
- **Actualización 2026-12-29:** dentro de PMO, el adelanto ya no abre el cierre de venta; se registra como cobro y el contenedor se asigna como modificado (`docs/et-cobros-de-proyecto-pmo.md`). Lo siguiente aplica a ventas cerradas desde el pipeline comercial o antes del cambio.
- **Flujo principal:** en esta categoría, confirmar el anticipo ya registra la venta del contenedor (`Vendido`). Después se asigna en PMO y pasa a `En modificación` sin perder la venta.
- **Flujo alterno:** el contenedor ya estaba en modificación y la venta se cerró sin inventario, con motivo. Se asigna en PMO y luego «Asignar inventario» lo acepta; conserva estado y ubicación.
- **Regla:** solo se acepta si está asignado a esa misma oportunidad. Los demás contenedores se venden como hoy.

### CU-4. Consultar para quién es un contenedor
- **Actor:** responsable de inventario.
- **Flujo principal:** la tarjeta de PMO muestra los identificadores de sus contenedores; la lista de Inventario muestra el cliente; la ficha muestra cliente, proyecto y fecha; la bitácora conserva cada asignación y retiro.

### CU-5. Terminar la modificación
- **Actor:** operador de PMO.
- **Flujo principal:** mueve el proyecto a Entrega → todos sus contenedores asignados pasan a `Vendido` y siguen a nombre del cliente.
- **Flujo alterno:** si el proyecto se regresa de Entrega a otra etapa, vuelven a `En modificación`.
- **Regla:** la ubicación no cambia sola (P6).

### Fuera de alcance
- Costo, avance o fechas de la modificación.
- Registrar ingresos: asignar un contenedor no crea ventas, rentas ni movimientos en Finanzas.
- Asignar automáticamente los contenedores que hoy están `En modificación`: se hará a mano, porque el sistema no sabe de quién son.
- Rentas con contenedor modificado: ese caso sería una oficina, que ya se guarda con otro código. Oficinas para clientes: no se modifican.

## 3. Historias de usuario

**H1.** Como operador de PMO, quiero asignar un contenedor al proyecto, para saber qué unidad se modifica para cada cliente.
- Dado un proyecto en Manufactura y un contenedor disponible para modificación, cuando lo asigno, entonces queda en modificación a nombre del cliente y se registra quién y cuándo.
- Dado un proyecto sin anticipo confirmado, cuando abro su ficha, entonces se me indica que primero lo confirme.

**H2.** Como responsable de inventario, quiero que un contenedor asignado quede protegido, para no comprometerlo dos veces.
- Dado un contenedor asignado, cuando alguien intenta rentarlo, venderlo a otro cliente o marcarlo Disponible, Reservado o Rentado, entonces se rechaza y se explica por qué.
- Dadas dos personas que asignan el mismo contenedor a la vez, entonces solo una lo consigue.

**H3.** Como vendedor, quiero que la venta y la modificación del mismo contenedor convivan, para no duplicarlo ni perder el registro.
- Dado un contenedor vendido a mi cliente, cuando se asigna en PMO, entonces queda en modificación y conserva su venta.
- Dado un contenedor asignado a mi cliente, cuando registro su venta pendiente, entonces se acepta sin cambiar su estado.
- Dado un contenedor que se modifica para otro cliente, cuando cierro, entonces no puedo elegirlo.

**H4.** Como operador, quiero quitar un contenedor con un motivo, para corregir errores sin perder el historial.
- Dado un contenedor asignado, cuando lo quito con un motivo, entonces vuelve a su estado anterior y el historial conserva fechas y motivo.
- Dado que no escribo motivo, entonces no se guarda.

**H5.** Como responsable de inventario, quiero ver el cliente del contenedor, para rastrearlo sin preguntar.
- Dado un contenedor asignado, cuando veo la lista o su ficha, entonces aparece el cliente; en la ficha, también el proyecto y la fecha.
- Dado un proyecto con contenedores, cuando veo el tablero PMO, entonces su tarjeta muestra sus identificadores.

**H6.** Como operador de PMO, quiero que los contenedores queden vendidos al llegar a Entrega, para no actualizar Inventario aparte.
- Dado un proyecto con dos contenedores, cuando pasa a Entrega, entonces ambos quedan vendidos.
- Dado que se movió por error, cuando lo regreso, entonces vuelven a modificación.

## 4. Matriz de trazabilidad

| Historia | Caso de uso | Requisito | Cómo se comprueba |
|---|---|---|---|
| H1 | CU-1 | RT-1, RT-2, RT-6 | Prueba en base temporal por cada etapa, categoría y estado |
| H2 | CU-1 | RT-1, RT-4 | Intentos de renta, venta y cambio de estado por cualquier ruta; dos sesiones simultáneas |
| H3 | CU-3 | RT-5 | Cierre con contenedor propio, ajeno y disponible |
| H4 | CU-2 | RT-3, RT-6 | Retiro desde cada estado previo, con venta y sin motivo |
| H5 | CU-4 | RT-6, RT-7 | Prueba de la tarjeta; revisión en pantalla |
| H6 | CU-5 | RT-9 | Paso a Entrega y regreso, con uno y varios contenedores |

## 5. Requisitos técnicos

**Hechos en los que se apoya**
- `lead_closures` y `sale_inventory_assignments` son de solo lectura para la app y se escriben mediante `close_lead_with_inventory`.
- El cierre funciona en una sola transacción y bloquea primero la oportunidad y luego el producto.

**Propuesta**
- **RT-1. Registro propio.** Tabla `modification_inventory_assignments`: oportunidad, producto, estado anterior, quién y cuándo asignó, quién, cuándo y por qué liberó. Índice único: una asignación vigente por producto. Lectura según la visibilidad de la oportunidad; sin escritura directa.
- **RT-2. Asignar.** Función `assign_container_to_modification`: valida todo CU-1 y guarda asignación, estado y bitácoras en una transacción.
- **RT-3. Quitar.** Función `release_container_from_modification`, con motivo obligatorio.
- **RT-4. Candados en la base.** Bloquean renta, venta a otro cliente y paso a `Disponible`, `Reservada` o `Rentada` con una asignación vigente. Valen para cualquier pantalla o cambio directo.
- **RT-5. Cierre de venta.** `close_lead_with_inventory` acepta un contenedor `En modificación` o `Vendido` solo si está asignado a esa misma oportunidad. El resto de sus reglas no cambia.
- **RT-6. Ficha de PMO.** Sección «Contenedores en modificación» con asignados, selector, retiro e historial. Identificadores en la tarjeta del tablero.
- **RT-7. Inventario.** Cliente en la lista; bloque de cliente y proyecto en la ficha. Si la migración no está aplicada, Inventario debe seguir funcionando.
- **RT-9. Etapa Entrega.** Un disparador en la oportunidad actualiza el estado de sus contenedores al entrar o salir de Entrega, y lo anota en su bitácora.
- **RT-8. Despliegue.** Migración repetible y aditiva, después de `20261229000000`, con reversión que conserva la tabla si tiene datos. Primero la migración y luego la app.

**`unknown`**
- Si producción tiene restricciones o triggers en `inventory_products` o `inventory_activities` que no estén en el repositorio y afecten a los nuevos movimientos.
- Cuántos contenedores están hoy `En modificación` y de qué clientes son.

## 6. Verificación con quien pidió el requerimiento

Raúl respondió P1 a P5 el 2026-12-29 y el documento se ajustó. El regreso desde Entrega (CU-5) y el detalle de CU-3 son interpretación del equipo; se confirman al revisar.

## 7. Preguntas

| # | Pregunta | Respuesta o propuesta | Estado |
|---|---|---|---|
| P1 | ¿Desde cuándo se asigna? | Desde que se confirma el anticipo | Resuelta por Raúl, 2026-12-29 |
| P2 | ¿Una renta puede llevar contenedor modificado? | No de momento; sería una oficina, con otro código | Resuelta por Raúl, 2026-12-29 |
| P3 | ¿Qué estado sigue al terminar? | `Vendido`, al llegar a Entrega en PMO | Resuelta por Raúl, 2026-12-29 |
| P4 | ¿Se modifican oficinas para clientes? | No | Resuelta por Raúl, 2026-12-29 |
| P5 | ¿Mostrar el contenedor en la tarjeta? | Sí, los identificadores asignados | Resuelta por Raúl, 2026-12-29 |
| P6 | ¿La ubicación debe cambiar sola? | Hoy no. Al vender, el sistema la pone en `Instalaciones del cliente` aunque el contenedor pase al taller. Propuesta: `Taller` al asignar y `Instalaciones del cliente` en Entrega | Abierta, Raúl |
| P7 | ¿Regresar de Entrega devuelve a `En modificación`? | Sí, implementado así para corregir movimientos por error | Por confirmar, Raúl |
