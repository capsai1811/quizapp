import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';
import { copyOcrAssets } from './scripts/ocr-assets.mjs';
import { copyProctorAssets } from './scripts/proctor-assets.mjs';
import { copyPythonAssets } from './scripts/python-assets.mjs';

// The base path is shared with the server through BASE_PATH (for example /quiz).
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, fileURLToPath(new URL('..', import.meta.url)), '');
  const raw = String(process.env.BASE_PATH ?? env.BASE_PATH ?? '/').trim().replace(/^\/+|\/+$/g, '');
  const base = raw ? `/${raw}/` : '/';
  return {
    base,
    // The face and phone checks, the screenshot reader and Python for "Run" are served by the app itself, so their files are put in public/ first.
    plugins: [react(), { name: 'proctor-assets', buildStart: () => { copyProctorAssets(); copyOcrAssets(); copyPythonAssets(); } }],
    build: { outDir: 'dist', sourcemap: false, emptyOutDir: true },
    server: { port: 5173, proxy: { [`${base}api`]: `http://localhost:${env.PORT || 3000}` } },
  };
});
