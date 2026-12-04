-- SOLO LECTURA. Periodos anteriores al inicio del seguimiento (diciembre de 2026).
-- 1) Resumen de lo histórico por estado.
SELECT status, count(*) AS filas, sum(expected_amount) AS importe_esperado,
       min(payment_period) AS desde, max(payment_period) AS hasta
FROM public.rental_payments
WHERE payment_period < DATE '2026-12-01'
GROUP BY status ORDER BY status;

-- 2) Históricos confirmados a partir del 4 de diciembre de 2026: revisar si inflan los ingresos.
SELECT p.id, r.customer_name, p.payment_period, p.expected_amount,
       to_jsonb(p)->>'paid_at' AS fecha_pago, to_jsonb(p)->>'paid_amount' AS monto_recibido, p.confirmed_at
FROM public.rental_payments p JOIN public.rentals r ON r.id = p.rental_id
WHERE p.payment_period < DATE '2026-12-01' AND p.status = 'confirmed'
  AND p.confirmed_at >= TIMESTAMPTZ '2026-12-04 00:00:00-06'
ORDER BY p.confirmed_at;
