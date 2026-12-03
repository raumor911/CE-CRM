-- Auditoría previa a la Fase 1. SOLO LECTURA: la transacción es READ ONLY y termina en ROLLBACK.
-- Ejecutar cada consulta por separado si el editor solo muestra el último resultado
-- (cada una puede correrse sola: son SELECT sin efectos).
-- No rellenar confirmed_at con created_at, payment_due_date ni payment_period.

BEGIN TRANSACTION READ ONLY;

-- 1. Conteos por estado, incluyendo confirmados sin fecha de confirmación.
SELECT status,
       count(*)                                          AS filas,
       sum(expected_amount)                              AS importe,
       count(*) FILTER (WHERE confirmed_at IS NULL)      AS sin_confirmed_at,
       sum(expected_amount) FILTER (WHERE confirmed_at IS NULL) AS importe_sin_confirmed_at
FROM public.rental_payments
GROUP BY status
ORDER BY status;

-- 2. Confirmados cuyo mes local de confirmación difiere del periodo (diferencia posible; no se corrige sola).
SELECT id AS payment_id, rental_id, payment_period,
       (confirmed_at AT TIME ZONE 'America/Mexico_City')::date AS fecha_confirmacion_local,
       expected_amount
FROM public.rental_payments
WHERE status = 'confirmed' AND confirmed_at IS NOT NULL
  AND date_trunc('month', confirmed_at AT TIME ZONE 'America/Mexico_City')::date <> payment_period::date
ORDER BY payment_period, payment_id;

-- 3. Pendientes desfasados frente al valor mensual actual del contrato.
SELECT p.payment_period, count(*) AS filas,
       sum(p.expected_amount) AS esperado_en_ledger,
       sum(r.monthly_amount_total) AS valor_actual_contrato,
       sum(r.monthly_amount_total - p.expected_amount) AS diferencia
FROM public.rental_payments p
JOIN public.rentals r ON r.id = p.rental_id
WHERE p.status = 'pending_confirmation'
  AND r.monthly_amount_total IS DISTINCT FROM p.expected_amount
GROUP BY p.payment_period
ORDER BY p.payment_period;

-- 4a. Leads confirmados de renta sin anticipo real (el presupuesto no cuenta como efectivo).
SELECT l.id AS lead_id, l.category::text, l.contract_signed_at, l.budget, l.monto_anticipo_real,
       (SELECT count(*) FROM public.rentals r WHERE r.lead_id = l.id) AS rentas_ligadas
FROM public.leads l
WHERE l.payment_confirmed IS TRUE
  AND (l.category::text IN ('Renta Contenedor', 'Renta Oficina 20 ft')
       OR EXISTS (SELECT 1 FROM public.rentals r WHERE r.lead_id = l.id))
  AND coalesce(l.monto_anticipo_real, 0) <= 0
ORDER BY l.contract_signed_at;

-- 4b. Posibles duplicados: anticipo real en el lead y primer periodo confirmado en el ledger.
SELECT l.id AS lead_id, r.id AS rental_id, p.id AS payment_id,
       l.monto_anticipo_real AS anticipo_lead, p.expected_amount AS pago_ledger,
       l.contract_signed_at, p.confirmed_at
FROM public.leads l
JOIN public.rentals r ON r.lead_id = l.id
JOIN public.rental_payments p ON p.rental_id = r.id
 AND p.status = 'confirmed' AND p.payment_period::date = date_trunc('month', r.start_date)::date
WHERE l.payment_confirmed IS TRUE AND l.monto_anticipo_real > 0
ORDER BY l.contract_signed_at;

-- 4c. Anticipos de renta sin renta ligada o sin fecha de confirmación.
SELECT l.id AS lead_id, l.category::text, l.monto_anticipo_real, l.contract_signed_at,
       EXISTS (SELECT 1 FROM public.rentals r WHERE r.lead_id = l.id) AS tiene_renta
FROM public.leads l
WHERE l.payment_confirmed IS TRUE AND l.monto_anticipo_real > 0
  AND l.category::text IN ('Renta Contenedor', 'Renta Oficina 20 ft')
  AND (l.contract_signed_at IS NULL OR NOT EXISTS (SELECT 1 FROM public.rentals r WHERE r.lead_id = l.id));

-- 5. Primeros pagos que la versión anterior infería desde el contrato (no son efectivo comprobado).
SELECT date_trunc('month', r.start_date)::date AS mes_inicio,
       count(*) AS rentas, sum(r.monthly_amount_total) AS importe_inferido
FROM public.rentals r
WHERE r.status <> 'cancelled' AND r.monthly_amount_total > 0
  AND NOT EXISTS (SELECT 1 FROM public.rental_payments p
                  WHERE p.rental_id = r.id AND p.payment_period::date = date_trunc('month', r.start_date)::date)
GROUP BY 1
ORDER BY 1;

-- 6a. RLS activo y políticas desplegadas.
SELECT c.relname AS tabla, c.relrowsecurity AS rls_activo, p.polname AS politica,
       p.polcmd AS comando,
       (SELECT string_agg(rolname, ', ') FROM pg_roles WHERE oid = ANY (p.polroles)) AS roles,
       pg_get_expr(p.polqual, p.polrelid) AS usando,
       pg_get_expr(p.polwithcheck, p.polrelid) AS comprobando
FROM pg_class c
LEFT JOIN pg_policy p ON p.polrelid = c.oid
WHERE c.oid IN ('public.rentals'::regclass, 'public.rental_payments'::regclass,
                'public.rental_activities'::regclass, 'public.rental_items'::regclass, 'public.leads'::regclass)
ORDER BY 1, 3;

-- 6b. Quién puede ejecutar las funciones de pagos y si corren con privilegios del dueño.
SELECT p.oid::regprocedure AS funcion, p.prosecdef AS security_definer,
       has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_ejecuta,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_ejecuta
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('confirm_rental_payment', 'sync_current_rental_payments', 'update_rental_contract_with_items',
                    'add_inventory_container_to_active_rental');

-- 6c. Tipos de las columnas de fecha usadas para ubicar el efectivo en su mes.
SELECT table_name, column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (table_name, column_name) IN (('leads', 'contract_signed_at'), ('rental_payments', 'confirmed_at'));

ROLLBACK;
