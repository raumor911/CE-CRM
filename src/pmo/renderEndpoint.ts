/**
 * Lógica de /api/pmo-render: al emitir, el navegador pide que se genere el PDF de una versión y la función lo produce en
 * el servidor con el renderizador de confianza (processNextJob), en lugar de esperar a un worker siempre encendido.
 * Sin dependencias de Supabase para poder probarla; el cableado real está en server/pmo-render.ts.
 *
 * Seguridad: exige la sesión del usuario (Bearer) y que el usuario pueda ver el trabajo de esa versión por RLS. El PDF lo
 * genera el servidor desde la versión congelada; el navegador solo dispara el proceso, no aporta contenido.
 */
import { processNextJob, type WorkerPort } from './worker';
import type { VersionJson } from './types';

export type JobStatus = 'pendiente' | 'procesando' | 'completado' | 'fallido';
export type Access = 'ok' | 'unauthenticated' | 'not_found';

export interface RenderEndpointDeps {
  /** null cuando falta configuración del servidor (URL o llave de servicio). */
  port: WorkerPort | null;
  render: (v: VersionJson) => Promise<Uint8Array>;
  authorize: (token: string, versionId: string) => Promise<Access>;
  jobStatus: (versionId: string) => Promise<JobStatus | null>;
  workerId: string;
  /** No empieza otro trabajo después de este tiempo, para no exceder el límite de la función. */
  budgetMs?: number;
  /** Debe cubrir el tiempo máximo de la función: si la plataforma la corta, el trabajo vuelve a la cola al vencer. */
  leaseSeconds?: number;
  maxJobs?: number;
  now?: () => number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

export const NOT_CONFIGURED = 'El generador de PDF no está configurado en el servidor (falta SUPABASE_SERVICE_ROLE_KEY).';

export async function handleRenderRequest(request: Request, deps: RenderEndpointDeps): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'Método no permitido.' });
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token) return json(401, { error: 'Inicia sesión para generar el PDF.' });
  let versionId: unknown;
  try { versionId = ((await request.json()) as { versionId?: unknown })?.versionId; } catch { versionId = null; }
  if (typeof versionId !== 'string' || !UUID.test(versionId)) return json(400, { error: 'Versión inválida.' });
  if (!deps.port) return json(503, { error: NOT_CONFIGURED });

  const access = await deps.authorize(token, versionId);
  if (access === 'unauthenticated') return json(401, { error: 'La sesión expiró. Vuelve a iniciar sesión.' });
  if (access === 'not_found') return json(404, { error: 'No hay emisión pendiente para esta versión.' });

  const now = deps.now ?? Date.now;
  const budget = deps.budgetMs ?? 45_000;
  const maxJobs = deps.maxJobs ?? 10;
  const t0 = now();
  let processed = 0;
  // La cola es FIFO: si hay trabajos anteriores, se procesan primero (también se quedaron esperando).
  while (processed < maxJobs && now() - t0 < budget) {
    const st = await deps.jobStatus(versionId);
    if (st !== 'pendiente' && st !== 'procesando') break;
    const r = await processNextJob(deps.port, deps.render, deps.workerId, deps.leaseSeconds ?? 330);
    if (r.kind === 'none') break; // nada vencido: el suyo está en espera de reintento o lo tiene otro proceso
    processed += 1;
  }
  return json(200, { status: await deps.jobStatus(versionId), processed });
}
