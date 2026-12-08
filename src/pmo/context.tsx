import React, { createContext, useContext } from 'react';
import { loadBrowserPdfjs, type PdfjsLike } from './pdfSource';
import { supabasePmoRepo, type PmoRepo } from './repo';

interface PmoEnv { repo: PmoRepo; loadPdfjs: () => Promise<PdfjsLike> }
const Ctx = createContext<PmoEnv>({ repo: supabasePmoRepo, loadPdfjs: loadBrowserPdfjs });

/** Permite sustituir el origen de datos (vista previa local con PostgreSQL desechable). Por defecto, Supabase. */
export const PmoProvider: React.FC<{ repo: PmoRepo; children: React.ReactNode }> = ({ repo, children }) => (
  <Ctx.Provider value={{ repo, loadPdfjs: loadBrowserPdfjs }}>{children}</Ctx.Provider>
);
export const usePmo = (): PmoEnv => useContext(Ctx);

/** Bandera de activación: el módulo no aparece si PMO_QUOTES (o VITE_PMO_QUOTES) no es «true». Desactivarla es la reversión normal. */
export const pmoQuotesEnabled = (): boolean => {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  return env.PMO_QUOTES === 'true' || env.VITE_PMO_QUOTES === 'true';
};
