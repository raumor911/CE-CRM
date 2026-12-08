// Esquema mínimo tipo Supabase (auth, leads con RLS, storage) para las pruebas de Cotizaciones PMO en PostgreSQL desechable.
export const OWNER = '00000000-0000-0000-0000-0000000000a1';
export const READER = '00000000-0000-0000-0000-0000000000b2';
export const OUTSIDER = '00000000-0000-0000-0000-0000000000c3';
export const ROLES_SQL = 'CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;';
export const BASE_SQL = `
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
INSERT INTO auth.users VALUES ('${OWNER}'), ('${READER}'), ('${OUTSIDER}');
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.uid', true), '')::uuid $$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"email":"prueba@example.test"}'::jsonb $$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO authenticated, service_role;
-- leads mínimo y una RLS deliberadamente restrictiva: dueño edita, lectores solo leen, el resto no ve nada.
CREATE TABLE public.leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_name text NOT NULL, stage text NOT NULL DEFAULT 'Ingreso',
  budget numeric DEFAULT 0, last_activity timestamptz DEFAULT now(), lead_name text NOT NULL, phone text NOT NULL DEFAULT '5555555555',
  category text NOT NULL DEFAULT 'Proyecto', email text, user_id uuid REFERENCES auth.users(id), readers uuid[] NOT NULL DEFAULT '{}',
  is_archived boolean DEFAULT false, monto_anticipo_real numeric DEFAULT 0, payment_confirmed boolean DEFAULT false,
  contract_signed_at timestamptz, created_at timestamptz DEFAULT now(),
  pmo_stage text CHECK (pmo_stage IN ('Brief','Necesidad','Diseño','Propuesta','Manufactura','Entrega')));
CREATE TABLE public.lead_activities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), lead_id uuid REFERENCES public.leads(id),
  user_id uuid, type text, description text NOT NULL, created_at timestamptz DEFAULT now());
GRANT ALL ON public.leads, public.lead_activities TO authenticated, service_role;
ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;
CREATE POLICY leads_read ON public.leads FOR SELECT TO authenticated USING (user_id = auth.uid() OR auth.uid() = ANY (readers));
CREATE POLICY leads_write ON public.leads FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY leads_insert ON public.leads FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
-- Storage mínimo, como en Supabase: buckets, objetos con RLS.
CREATE SCHEMA storage;
CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false,
  allowed_mime_types text[], file_size_limit bigint);
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets(id),
  name text NOT NULL, owner uuid, metadata jsonb, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (bucket_id, name));
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA storage TO authenticated, service_role;
GRANT SELECT ON storage.objects TO authenticated;
GRANT ALL ON storage.objects, storage.buckets TO service_role;
`.replaceAll('${OWNER}', OWNER).replaceAll('${READER}', READER).replaceAll('${OUTSIDER}', OUTSIDER);
// Módulo comercial vigente, para comprobar que PMO no lo toca.
export const COMMERCIAL = ['20261123000000_create_quotes_module.sql', '20261123010000_quotes_edit.sql', '20261123020000_quotes_service_delete.sql',
    '20261123030000_quotes_40dc_photo.sql', '20261202020000_capture_missing_lead_budget_on_quote_sent.sql'];
export async function setupPmoBase(client, read) {
  await client.query(BASE_SQL);
  for (const f of COMMERCIAL) await client.query(read('migrations/' + f));
}
