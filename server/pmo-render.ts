/**
 * Función de Vercel POST /api/pmo-render (código fuente). Se empaqueta con `npm run build:api` en api/pmo-render.js,
 * que es el archivo que despliega Vercel; no edites ese archivo a mano.
 *
 * Entorno del servidor (variables de Vercel, nunca en el repositorio):
 *   SUPABASE_SERVICE_ROLE_KEY  obligatoria
 *   SUPABASE_URL / SUPABASE_ANON_KEY  opcionales: si faltan, usa VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY
 * Las fuentes y el logotipo se leen de public/ (vercel.json los incluye en la función con includeFiles).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { handleRenderRequest, type Access, type JobStatus } from '../src/pmo/renderEndpoint';
import { supabaseWorkerPort } from '../src/pmo/workerSupabase';
import { renderPmoPdf } from '../src/pmo/pdf/renderPmo';
import type { VersionJson } from '../src/pmo/types';

const env = process.env;
const url = env.SUPABASE_URL || env.VITE_SUPABASE_URL;
const anon = env.SUPABASE_ANON_KEY || env.VITE_SUPABASE_ANON_KEY;
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const service = url && serviceKey ? createClient(url, serviceKey, opts) : null;
const PUBLIC = path.join(env.PMO_PUBLIC_DIR || process.cwd(), env.PMO_PUBLIC_DIR ? '' : 'public');

async function authorize(token: string, versionId: string): Promise<Access> {
  const { data, error } = await service!.auth.getUser(token);
  if (error || !data?.user) return 'unauthenticated';
  if (!anon) return 'not_found';
  // Mismo filtro de RLS que la pantalla: si el usuario no ve el trabajo de esa versión, no la dispara.
  const asUser = createClient(url!, anon, { ...opts, global: { headers: { Authorization: `Bearer ${token}` } } });
  const res = await asUser.from('pmo_quote_jobs').select('id').eq('version_id', versionId).maybeSingle();
  return !res.error && res.data ? 'ok' : 'not_found';
}

async function jobStatus(versionId: string): Promise<JobStatus | null> {
  const { data, error } = await service!.from('pmo_quote_jobs').select('status').eq('version_id', versionId).maybeSingle();
  if (error) throw new Error(`pmo_quote_jobs: ${error.message}`);
  return (data?.status as JobStatus) ?? null;
}

/**
 * GET /api/pmo-render: diagnóstico sin datos ni secretos. Dice si el entorno está configurado y si el generador de PDF
 * carga de verdad (renderiza un documento mínimo con la fuente estándar de pdfkit, que es lo que falló en Vercel porque
 * el empaquetado omitió node_modules/pdfkit/js). Solo devuelve booleanos y versiones.
 */
export async function GET(): Promise<Response> {
  const exists = (p: string) => { try { return fs.existsSync(p); } catch { return false; } };
  const checks: Record<string, boolean | string> = {
    node: process.version,
    serviceKey: Boolean(serviceKey),
    supabaseUrl: Boolean(url),
    anonKey: Boolean(anon),
    fonts: exists(path.join(PUBLIC, 'fonts/Barlow-Regular.ttf')),
    logo: exists(path.join(PUBLIC, 'media/branding/creativos-espacios-logo.jpg')),
    pdfkitStandardFonts: exists(path.join(process.cwd(), 'node_modules/pdfkit/js/standard-fonts/Helvetica.cjs')),
  };
  try {
    const rp = await import('@react-pdf/renderer');
    const { createElement: h } = await import('react');
    const buf = await rp.renderToBuffer(h(rp.Document, null, h(rp.Page, null, h(rp.Text, null, 'diagnóstico'))) as never);
    checks.render = buf.byteLength > 500;
  } catch (e) {
    checks.render = false;
    checks.renderError = String((e as Error).message ?? e).slice(0, 200);
  }
  const ok = checks.render === true && checks.fonts === true && checks.pdfkitStandardFonts === true;
  return new Response(JSON.stringify({ ok, ...checks }), {
    status: ok ? 200 : 500, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export async function POST(request: Request): Promise<Response> {
  try {
    return await handleRenderRequest(request, {
      port: service && anon ? supabaseWorkerPort(service) : null,
      render: (v: VersionJson) => renderPmoPdf(v, { resolveAsset: p => path.join(PUBLIC, p) }),
      authorize,
      jobStatus,
      workerId: `vercel-${env.VERCEL_REGION ?? 'local'}-${Math.random().toString(36).slice(2, 8)}`,
    });
  } catch (e) {
    console.error('pmo-render', e);
    return new Response(JSON.stringify({ error: 'No se pudo generar el PDF. Se reintentará.' }),
      { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
}
