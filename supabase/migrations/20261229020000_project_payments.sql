-- PMO: tres cobros por proyecto (adelanto, avance de manufactura y entrega) con monto y fecha real de recepción.
-- ADITIVA y repetible. No modifica registros existentes. Especificación: docs/et-cobros-de-proyecto-pmo.md
-- Requiere 20261229010000 (contenedores en modificación).
-- Reversión: supabase/rollbacks/20261229020000_drop_project_payments.sql
--
-- Reglas:
--   * Solo proyectos en PMO que no son renta. Un cobro no mueve etapas ni cierra la venta.
--   * Avance y entrega requieren el adelanto confirmado y que el proyecto haya llegado a su etapa.
--   * El monto vive solo en esta tabla: no se copia a leads.monto_anticipo_real, para no contarlo dos veces.
--   * Ningún proyecto entra a Manufactura o Entrega sin adelanto confirmado. Los que ya están ahí no cambian.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.modification_inventory_assignments') IS NULL
     OR to_regprocedure('public.rental_business_today()') IS NULL THEN
    RAISE EXCEPTION 'Aplica primero 20261229010000_modification_inventory_assignments.sql';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.project_payments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id        uuid NOT NULL REFERENCES public.leads(id) ON DELETE RESTRICT,
  installment    smallint NOT NULL CHECK (installment IN (1, 2, 3)),  -- 1 adelanto, 2 avance, 3 entrega
  amount         numeric(14,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  paid_at        date NOT NULL,
  confirmed_lead boolean NOT NULL DEFAULT false,  -- este registro fue el que confirmó el adelanto del proyecto
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid NOT NULL,
  voided_at      timestamptz,
  voided_by      uuid,
  void_reason    text,
  CONSTRAINT project_payment_void_shape CHECK (
    (voided_at IS NULL AND voided_by IS NULL AND void_reason IS NULL)
    OR (voided_at IS NOT NULL AND voided_by IS NOT NULL AND length(btrim(void_reason)) > 0)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS project_payments_one_active
  ON public.project_payments (lead_id, installment) WHERE voided_at IS NULL;
CREATE INDEX IF NOT EXISTS project_payments_paid_at_idx ON public.project_payments (paid_at) WHERE voided_at IS NULL;

-- Lectura: quien puede ver el lead. Escritura directa: ninguna.
ALTER TABLE public.project_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.project_payments FROM anon, authenticated;
GRANT SELECT ON public.project_payments TO authenticated;
DROP POLICY IF EXISTS project_payments_read ON public.project_payments;
CREATE POLICY project_payments_read ON public.project_payments FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.leads l WHERE l.id = lead_id));

/* ───────── Auxiliares con privilegios, fuera de la API ───────── */

CREATE OR REPLACE FUNCTION catalyst_private.record_project_payment(
  p_lead_id uuid, p_installment smallint, p_amount numeric, p_paid_at date, p_confirmed_lead boolean
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  INSERT INTO public.project_payments (lead_id, installment, amount, paid_at, confirmed_lead, created_by)
  VALUES (p_lead_id, p_installment, p_amount, p_paid_at, p_confirmed_lead, auth.uid()) RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION catalyst_private.end_project_payment(p_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  UPDATE public.project_payments SET voided_at = now(), voided_by = auth.uid(), void_reason = p_reason
  WHERE id = p_id AND voided_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'El cobro ya estaba anulado'; END IF;
END $$;

REVOKE ALL ON FUNCTION catalyst_private.record_project_payment(uuid, smallint, numeric, date, boolean),
  catalyst_private.end_project_payment(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalyst_private.record_project_payment(uuid, smallint, numeric, date, boolean),
  catalyst_private.end_project_payment(uuid, text) TO authenticated;

/* ───────── Registrar y anular ─────────
   SECURITY INVOKER: aplican los permisos actuales sobre leads. */

CREATE OR REPLACE FUNCTION public.register_project_payment(
  p_lead_id uuid, p_installment integer, p_amount numeric, p_paid_at date
) RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_lead     public.leads%ROWTYPE;
  v_stage    text;
  v_name     text;
  v_confirms boolean;
  v_id       uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  v_name := CASE p_installment WHEN 1 THEN 'Adelanto' WHEN 2 THEN 'Pago por avance' WHEN 3 THEN 'Pago de entrega' END;
  IF v_name IS NULL THEN RAISE EXCEPTION 'Cobro inválido'; END IF;
  IF p_amount IS NULL OR p_amount::text IN ('NaN', 'Infinity', '-Infinity') OR p_amount <= 0 OR p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'El monto debe ser mayor a $0, con máximo dos decimales';
  END IF;
  IF p_paid_at IS NULL THEN RAISE EXCEPTION 'Captura la fecha en que se recibió el pago'; END IF;
  IF p_paid_at > public.rental_business_today() THEN RAISE EXCEPTION 'La fecha del pago no puede ser futura'; END IF;

  -- Bloquear el proyecto serializa dobles clics y capturas simultáneas.
  SELECT * INTO v_lead FROM public.leads WHERE id = p_lead_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'El proyecto no existe o no tienes acceso a él'; END IF;
  IF v_lead.is_archived THEN RAISE EXCEPTION 'El proyecto está archivado'; END IF;
  IF v_lead.pmo_stage IS NULL THEN RAISE EXCEPTION 'El proyecto no está en el Pipeline PMO'; END IF;
  IF v_lead.category::text IN ('Renta Contenedor', 'Renta Oficina 20 ft') THEN
    RAISE EXCEPTION 'Las rentas registran sus pagos en el módulo de Rentas';
  END IF;
  IF EXISTS (SELECT 1 FROM public.project_payments p
             WHERE p.lead_id = p_lead_id AND p.installment = p_installment AND p.voided_at IS NULL) THEN
    RAISE EXCEPTION '% ya está registrado', v_name;
  END IF;

  v_stage := v_lead.pmo_stage::text;
  v_confirms := p_installment = 1 AND v_lead.payment_confirmed IS NOT TRUE;
  IF p_installment = 1 THEN
    IF v_lead.payment_confirmed IS TRUE AND coalesce(v_lead.monto_anticipo_real, 0) > 0 THEN
      RAISE EXCEPTION 'El adelanto ya tiene un monto registrado';
    END IF;
    IF v_confirms AND v_lead.stage::text <> 'Propuesta' AND v_stage NOT IN ('Propuesta', 'Manufactura', 'Entrega') THEN
      RAISE EXCEPTION 'El adelanto se confirma desde la etapa Propuesta';
    END IF;
  ELSE
    IF v_lead.payment_confirmed IS NOT TRUE THEN RAISE EXCEPTION 'Primero confirma el adelanto'; END IF;
    IF p_installment = 2 AND v_stage NOT IN ('Manufactura', 'Entrega') THEN
      RAISE EXCEPTION 'El pago por avance se registra desde Manufactura';
    END IF;
    IF p_installment = 3 AND v_stage <> 'Entrega' THEN RAISE EXCEPTION 'El pago de entrega se registra en Entrega'; END IF;
  END IF;

  v_id := catalyst_private.record_project_payment(p_lead_id, p_installment::smallint, p_amount, p_paid_at, v_confirms);
  UPDATE public.leads SET last_activity = now(),
    payment_confirmed = true, contract_signed_at = coalesce(contract_signed_at, now())
  WHERE id = p_lead_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'No fue posible actualizar el proyecto. Revisa tus permisos'; END IF;
  INSERT INTO public.lead_activities (lead_id, user_id, type, description)
  VALUES (p_lead_id, auth.uid(), 'Nota',
    v_name || ' registrado: $' || to_char(p_amount, 'FM999,999,999,990.00') || ', recibido el ' || to_char(p_paid_at, 'DD/MM/YYYY') || '.');
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.void_project_payment(p_payment_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_row    public.project_payments%ROWTYPE;
  v_lead   public.leads%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Se requiere una sesión autenticada'; END IF;
  IF v_reason IS NULL THEN RAISE EXCEPTION 'Escribe el motivo para anular el cobro'; END IF;
  SELECT * INTO v_row FROM public.project_payments WHERE id = p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'El cobro no existe o no tienes acceso a él'; END IF;
  SELECT * INTO v_lead FROM public.leads WHERE id = v_row.lead_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'El proyecto no existe o no tienes acceso a él'; END IF;
  PERFORM catalyst_private.end_project_payment(p_payment_id, v_reason);

  -- El adelanto deja de estar confirmado solo si nada depende ya de él. Si no, queda confirmado y sin monto, por corregir.
  IF v_row.installment = 1 AND v_row.confirmed_lead
     AND coalesce(v_lead.pmo_stage::text, '') NOT IN ('Manufactura', 'Entrega')
     AND NOT EXISTS (SELECT 1 FROM public.project_payments p WHERE p.lead_id = v_row.lead_id AND p.voided_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM public.modification_inventory_assignments m
                     WHERE m.lead_id = v_row.lead_id AND m.released_at IS NULL) THEN
    UPDATE public.leads SET payment_confirmed = false, contract_signed_at = NULL, last_activity = now() WHERE id = v_row.lead_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'No fue posible actualizar el proyecto. Revisa tus permisos'; END IF;
  END IF;
  INSERT INTO public.lead_activities (lead_id, user_id, type, description)
  VALUES (v_row.lead_id, auth.uid(), 'Nota',
    CASE v_row.installment WHEN 1 THEN 'Adelanto' WHEN 2 THEN 'Pago por avance' ELSE 'Pago de entrega' END
    || ' anulado: $' || to_char(v_row.amount, 'FM999,999,999,990.00') || '. Motivo: ' || v_reason);
END $$;

REVOKE ALL ON FUNCTION public.register_project_payment(uuid, integer, numeric, date),
  public.void_project_payment(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_project_payment(uuid, integer, numeric, date),
  public.void_project_payment(uuid, text) TO authenticated;

/* ───────── Sin adelanto no se entra a Manufactura ───────── */

CREATE OR REPLACE FUNCTION public.leads_require_advance_for_manufacturing()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'Confirma el adelanto antes de pasar el proyecto a %', NEW.pmo_stage;
END $$;

DROP TRIGGER IF EXISTS leads_require_advance_for_manufacturing ON public.leads;
CREATE TRIGGER leads_require_advance_for_manufacturing BEFORE UPDATE OF pmo_stage ON public.leads
  FOR EACH ROW WHEN (NEW.pmo_stage::text IN ('Manufactura', 'Entrega')
    AND coalesce(OLD.pmo_stage::text, '') NOT IN ('Manufactura', 'Entrega')
    AND NEW.payment_confirmed IS NOT TRUE)
  EXECUTE FUNCTION public.leads_require_advance_for_manufacturing();

COMMIT;

NOTIFY pgrst, 'reload schema';
