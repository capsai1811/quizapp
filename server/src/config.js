import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { passwordProblem } from './lib/passwordRules.js';

// Local development reads the repo-root .env; Railway provides real variables.
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (process.env.NODE_ENV !== 'test' && existsSync(envFile)) process.loadEnvFile(envFile);

export function normaliseBasePath(value = '/') {
  const trimmed = String(value).trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(trimmed)) throw new Error('BASE_PATH has invalid characters');
  return `/${trimmed}`;
}

/** Where uploaded files go: the setting if given, else the Railway volume if one is attached, else data/ here. */
function folderOf(env, setting, name) {
  if (env[setting]) return resolve(env[setting]);
  if (env.RAILWAY_VOLUME_MOUNT_PATH) return join(env.RAILWAY_VOLUME_MOUNT_PATH, name);
  return fileURLToPath(new URL(`../../data/${name}`, import.meta.url));
}

/** The college's time zone, which decides where one day of a streak ends. */
function timeZoneOf(env) {
  const zone = env.TIME_ZONE || 'Asia/Kolkata';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: zone });
  } catch {
    throw new Error(`TIME_ZONE is not a known time zone: ${zone}`);
  }
  return zone;
}

/** The new address of a site that has been replaced, or '' while this one is in use. */
function movedToOf(env) {
  const value = (env.MOVED_TO || '').trim();
  if (!value) return '';
  let url;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  if (url?.protocol !== 'https:') throw new Error('MOVED_TO must be an https:// address');
  return url.href;
}

export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const databaseUrl = env.DATABASE_URL || env.MYSQL_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');

  const jwtSecret = env.JWT_SECRET || '';
  if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');

  // Lets a computer download daily backups without signing in. Empty: that download is off.
  const backupToken = env.BACKUP_TOKEN || '';
  if (backupToken && backupToken.length < 32) throw new Error('BACKUP_TOKEN must be at least 32 characters');

  const defaultPassword = env.DEFAULT_PASSWORD || '';
  if (defaultPassword && passwordProblem(defaultPassword)) {
    throw new Error(`DEFAULT_PASSWORD is not acceptable: ${passwordProblem(defaultPassword)}`);
  }

  return {
    production,
    port: Number(env.PORT) || 3000,
    // Which address to listen on. Empty means all; set 127.0.0.1 behind a proxy on the same machine.
    host: env.HOST || '',
    basePath: normaliseBasePath(env.BASE_PATH),
    databaseUrl,
    jwtSecret,
    defaultPassword,
    backupToken,
    trustProxy: Number(env.TRUST_PROXY ?? (production ? 1 : 0)),
    dbConnections: Number(env.DB_CONNECTIONS) || 6,
    photoDir: folderOf(env, 'PHOTO_DIR', 'photos'),
    fileDir: folderOf(env, 'FILE_DIR', 'files'),
    timeZone: timeZoneOf(env),
    movedTo: movedToOf(env),
    codeforcesApi: env.CODEFORCES_API || 'https://codeforces.com/api',
    codeforcesEveryMin: Number(env.CODEFORCES_EVERY_MIN || 60),
  };
}
