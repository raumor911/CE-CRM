-- Auditoría de la Fase 2. SOLO LECTURA: la transacción es READ ONLY y termina en ROLLBACK.
-- Sirve antes y después de la migración: las columnas nuevas se leen con to_jsonb(fila)->>'columna'.
-- Ejecutar cada consulta por separado si el editor solo muestra el último resultado.
-- No rellenar paid_at ni paid_amount desde created_at, payment_due_date, payment_period o expected_amount.

BEGIN TRANSACTION READ ONLY;

-- 1. Pagos por estado y periodo, con presencia de fechas y monto recibido.
SELECT status, payment_period, count(*) AS filas, sum(expected_amount) AS esperado,
       count(confirmed_at) AS con_confirmed_at,
       count(to_jsonb(p)->>'paid_at') AS con_paid_at,
       count(to_jsonb(p)->>'paid_amount') AS con_paid_amount
FROM public.rental_payments p
GROUP BY status, payment_period
ORDER BY payment_period, status;

-- 2. Confirmados donde difieren periodo, mes local de confirmación y mes de pago.
WITH c AS (
  SELECT id, rental_id, payment_period, expected_amount,
         date_trunc('month', confirmed_at AT TIME ZONE 'America/Mexico_City')::date AS mes_confirmacion,
         date_trunc('month', (to_jsonb(p)->>'paid_at')::date::timestamp)::date AS mes_pago
  FROM public.rental_payments p
  WHERE status = 'confirmed'
)
SELECT * FROM c
WHERE mes_confirmacion IS DISTINCT FROM payment_period::date
   OR (mes_pago IS NOT NULL AND mes_pago IS DISTINCT FROM mes_confirmacion)
ORDER BY payment_period, id;

-- 3. Confirmados sin fecha, con esperado cero/nulo o con desglose que no suma el monto recibido.
SELECT id AS payment_id, rental_id, payment_period, expected_amount, confirmed_at,
       to_jsonb(p)->>'paid_at' AS paid_at, to_jsonb(p)->>'paid_amount' AS paid_amount,
       to_jsonb(p)->>'tax_basis' AS tax_basis
FROM public.rental_payments p
WHERE status = 'confirmed'
  AND ((confirmed_at IS NULL AND to_jsonb(p)->>'paid_at' IS NULL)
    OR coalesce(expected_amount, 0) <= 0
    OR (to_jsonb(p)->>'subtotal_amount')::numeric + (to_jsonb(p)->>'tax_amount')::numeric
       IS DISTINCT FROM CASE WHEN to_jsonb(p)->>'subtotal_amount' IS NOT NULL THEN (to_jsonb(p)->>'paid_amount')::numeric END)
ORDER BY payment_period, payment_id;

-- 4a. Pendientes de periodos anteriores y su diferencia con la mensualidad actual (no se corrigen solos).
SELECT p.id AS payment_id, p.rental_id, r.status AS estado_renta, p.payment_period, p.payment_due_date,
       p.expected_amount, r.monthly_amount_total AS mensualidad_actual
FROM public.rental_payments p
JOIN public.rentals r ON r.id = p.rental_id
WHERE p.status = 'pending_confirmation'
  AND p.payment_period < date_trunc('month', now() AT TIME ZONE 'America/Mexico_City')::date
ORDER BY p.payment_period, p.payment_due_date, p.rental_id;

-- 4b. Huecos en rentas activas: meses posteriores al de inicio, anteriores al actual y dentro del contrato, sin fila.
SELECT r.id AS rental_id, g.mes::date AS periodo_sin_fila, r.contractual_end_date,
       (SELECT count(*) FROM public.rental_activities a
        WHERE a.rental_id = r.id AND a.activity_type IN ('renewed', 'contract_updated')) AS cambios_registrados
FROM public.rentals r
CROSS JOIN LATERAL generate_series(
  date_trunc('month', r.start_date::timestamp) + interval '1 month',
  date_trunc('month', now() AT TIME ZONE 'America/Mexico_City') - interval '1 month',
  interval '1 month') AS g(mes)
WHERE r.status = 'active'
  AND (r.contractual_end_date IS NULL OR g.mes::date <= r.contractual_end_date)
  AND NOT EXISTS (SELECT 1 FROM public.rental_payments p WHERE p.rental_id = r.id AND p.payment_period = g.mes::date)
ORDER BY r.id, g.mes;

-- 5. Leads de renta confirmados: anticipo, fechas, renta ligada y posible duplicado con el primer periodo del ledger.
SELECT l.id AS lead_id, l.category::text, l.monto_anticipo_real, l.contract_signed_at,
       to_jsonb(l)->>'paid_at' AS paid_at,
       r.id AS rental_id, r.start_date,
       p.id AS pago_primer_periodo, p.status AS estado_pago_primer_periodo
FROM public.leads l
LEFT JOIN public.rentals r ON r.lead_id = l.id
LEFT JOIN public.rental_payments p ON p.rental_id = r.id
  AND p.payment_period = date_trunc('month', r.start_date::timestamp)::date
WHERE l.payment_confirmed IS TRUE
  AND (l.category::text IN ('Renta Contenedor', 'Renta Oficina 20 ft') OR r.id IS NOT NULL)
ORDER BY l.contract_signed_at NULLS FIRST, l.id;

-- 6a. Políticas efectivas.
SELECT tablename, policyname, cmd, roles::text, qual, with_check
FROM pg_policies
WHERE schemaname = 'public' AND tablename IN ('rental_payments', 'rentals', 'rental_activities', 'leads')
ORDER BY tablename, policyname;

-- 6b. Funciones: no debe quedar ninguna SECURITY DEFINER ni ejecutable por anon (salvo rental_business_today).
SELECT p.oid::regprocedure::text AS funcion, p.prosecdef AS security_definer,
       has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_ejecuta,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_ejecuta
FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace
  AND p.proname IN ('confirm_rental_payment', 'sync_current_rental_payments', 'preview_rental_backfill',
                    'create_rental_backfill', 'rental_business_today', 'close_lead_with_inventory', 'move_lead_with_timeline')
ORDER BY 1;

-- 6c. Plan de las dos ramas de caja, para decidir si hacen falta índices parciales (ajustar el mes).
EXPLAIN SELECT id FROM public.rental_payments
WHERE status = 'confirmed' AND confirmed_at >= '2026-12-01T06:00:00Z' AND confirmed_at < '2027-01-01T06:00:00Z';

ROLLBACK;
