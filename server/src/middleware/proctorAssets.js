// The face and phone check files: a few large downloads that never change within a version,
// so each device keeps them. The WebAssembly is sent from a ready-made gzipped copy.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';

const KEEP = 'public, max-age=31536000, immutable';
const WASM = /^\/\d[\d.]*\/(?:wasm\/)?[\w.-]+\.wasm$/;

export function proctorAssets(dir) {
  const plain = express.static(dir, { index: false, redirect: false, setHeaders: (res) => res.setHeader('Cache-Control', KEEP) });

  return [
    (req, res, next) => {
      if (!['GET', 'HEAD'].includes(req.method) || !WASM.test(req.path) || !req.acceptsEncodings('gzip')) return next();
      const file = join(dir, `${req.path}.gz`);
      if (!existsSync(file)) return next();
      res.set({ 'Content-Type': 'application/wasm', 'Content-Encoding': 'gzip', 'Cache-Control': KEEP, Vary: 'Accept-Encoding' });
      return res.sendFile(file, { cacheControl: false, dotfiles: 'allow' });
    },
    plain,
  ];
}
