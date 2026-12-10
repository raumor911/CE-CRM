// Empaqueta las funciones de Vercel: server/*.ts → api/*.js (ESM, un archivo por función, dependencias de node_modules
// externas para que Vercel las trace). Se versiona la salida porque Vercel detecta las funciones de api/ antes del build;
// tests/apiBundle.test.ts falla si quedó desactualizada.  Uso: npm run build:api  (o node scripts/build-api.mjs --check)
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FUNCTIONS = ['pmo-render'];
const BANNER = '// @ts-nocheck\n// GENERADO por scripts/build-api.mjs desde server/%s.ts. No editar a mano: npm run build:api\n';

export async function bundle(name) {
  const out = await build({
    entryPoints: [path.join(root, 'server', `${name}.ts`)],
    bundle: true, platform: 'node', format: 'esm', target: 'node20', packages: 'external',
    jsx: 'automatic', write: false, legalComments: 'none', logLevel: 'silent',
    banner: { js: BANNER.replace('%s', name) },
    absWorkingDir: root,
  });
  return out.outputFiles[0].text;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  let stale = 0;
  for (const name of FUNCTIONS) {
    const file = path.join(root, 'api', `${name}.js`);
    const code = await bundle(name);
    let current = '';
    try { current = readFileSync(file, 'utf8'); } catch { /* nuevo */ }
    if (current === code) continue;
    if (check) { console.error(`api/${name}.js está desactualizado: corre npm run build:api`); stale += 1; }
    else { writeFileSync(file, code); console.log(`api/${name}.js actualizado`); }
  }
  process.exit(stale ? 1 : 0);
}
