// Copies Pyodide (Python in WebAssembly) from the installed package into public/pyodide/<version>, so a
// student's "Run" works in their own browser, served by the app itself, with a gzipped copy of the big file.
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

// The same Pyodide the server checks with, so a run here behaves like the check.
export const PYTHON_VERSION = '0.26.4';
const FILES = ['pyodide.js', 'pyodide.asm.js', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];

export function copyPythonAssets() {
  const require = createRequire(import.meta.url);
  const from = dirname(require.resolve('pyodide/package.json', { paths: [fileURLToPath(new URL('../../server', import.meta.url))] }));
  const installed = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8')).version;
  if (installed !== PYTHON_VERSION) throw new Error(`pyodide ${installed} is installed; the app is set up for ${PYTHON_VERSION}`);
  const target = join(fileURLToPath(new URL('..', import.meta.url)), 'public', 'pyodide', PYTHON_VERSION);
  mkdirSync(target, { recursive: true });
  for (const file of FILES) {
    const to = join(target, file);
    if (!existsSync(to) || statSync(to).size !== statSync(join(from, file)).size) copyFileSync(join(from, file), to);
    if (file.endsWith('.wasm') && !existsSync(`${to}.gz`)) writeFileSync(`${to}.gz`, gzipSync(readFileSync(to), { level: 9 }));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) copyPythonAssets();
