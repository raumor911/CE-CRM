/**
 * Núcleo del renderizador de confianza. Toma un trabajo, genera el PDF de la versión congelada, registra su huella
 * ANTES de subirlo y confirma la emisión solo si la huella coincide. Un fallo no cambia folio ni revisión: el trabajo
 * vuelve a la cola con espera creciente. Corre con service_role, nunca en el navegador.
 */
import { sha256Hex } from './pdfSource';
import type { VersionJson } from './types';

export interface ClaimedJob { job: { id: string; output_path: string; template_id: string; attempts: number }; version: VersionJson }
export interface WorkerPort {
  claim(worker: string, leaseSeconds: number): Promise<ClaimedJob | null>;
  recordOutput(jobId: string, worker: string, sha256: string, bytes: number): Promise<void>;
  upload(path: string, pdf: Uint8Array): Promise<void>;
  complete(jobId: string, worker: string, sha256: string, bytes: number): Promise<void>;
  fail(jobId: string, worker: string, error: string): Promise<void>;
}

export type JobOutcome = { kind: 'none' } | { kind: 'done'; versionId: string; folio: string | null; sha256: string; bytes: number; ms: number }
  | { kind: 'failed'; versionId: string; error: string };

export async function processNextJob(
  port: WorkerPort, render: (v: VersionJson) => Promise<Uint8Array>, workerId: string, leaseSeconds = 600,
): Promise<JobOutcome> {
  const claimed = await port.claim(workerId, leaseSeconds);
  if (!claimed) return { kind: 'none' };
  const t0 = Date.now();
  const { job, version } = claimed;
  try {
    if (version.status !== 'pdf_pendiente') throw new Error(`La versión está ${version.status}`);
    const pdf = await render(version);
    const sha = await sha256Hex(pdf);
    await port.recordOutput(job.id, workerId, sha, pdf.byteLength);
    await port.upload(job.output_path, pdf);
    await port.complete(job.id, workerId, sha, pdf.byteLength);
    return { kind: 'done', versionId: version.id, folio: version.folio, sha256: sha, bytes: pdf.byteLength, ms: Date.now() - t0 };
  } catch (e) {
    const error = (e as Error).message ?? String(e);
    await port.fail(job.id, workerId, error).catch(() => {});
    return { kind: 'failed', versionId: version.id, error };
  }
}
