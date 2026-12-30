// Downloads a full backup (database, files, photos) from the live site to this computer.
//   node deploy/pull-backup.mjs https://cse3-quiz-app.up.railway.app F:\quiz_backups
// The key (the site's BACKUP_TOKEN) is read from backup-key.txt in that folder, never from the command line.
// Keeps two copies: quiz-backup-latest.zip and quiz-backup-previous.zip. A failed or cut-off download
// changes neither, so a bad day never wipes the last good copy.
import { createWriteStream } from 'node:fs';
import { appendFile, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const [site, folder] = process.argv.slice(2);
if (!site || !folder) {
  console.error('Usage: node deploy/pull-backup.mjs <site address> <backup folder>');
  process.exit(1);
}
const latest = join(folder, 'quiz-backup-latest.zip');
const previous = join(folder, 'quiz-backup-previous.zip');
const part = join(folder, 'quiz-backup-download.part');
const log = (line) => appendFile(join(folder, 'pull-backup.log'), `${new Date().toISOString()} ${line}\n`).catch(() => {});

/** A whole zip ends with its directory record ("PK" 5 6) in the last 64 KB; a cut-off download does not. */
async function isWholeZip(path) {
  const { size } = await stat(path);
  if (size < 22) return false;
  const file = await open(path, 'r');
  try {
    const length = Math.min(size, 65_557);
    const tail = Buffer.alloc(length);
    await file.read(tail, 0, length, size - length);
    return tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) >= 0;
  } finally {
    await file.close();
  }
}

try {
  const key = (await readFile(join(folder, 'backup-key.txt'), 'utf8')).trim();
  const res = await fetch(new URL('api/backup-pull?photos=1', site.endsWith('/') ? site : `${site}/`), {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(30 * 60_000),
  });
  if (res.status !== 200) throw new Error(`the site answered ${res.status} ${(await res.text()).slice(0, 200)}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
  if (!(await isWholeZip(part))) throw new Error('the download was cut off');
  await rm(previous, { force: true });
  await rename(latest, previous).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  await rename(part, latest);
  const mb = ((await stat(latest)).size / 1e6).toFixed(1);
  console.log(`saved ${latest} (${mb} MB)`);
  await log(`ok ${mb} MB`);
} catch (error) {
  await rm(part, { force: true });
  console.error(`backup failed: ${error.message}`);
  await log(`FAILED ${error.message}`);
  process.exitCode = 1; // not process.exit(): on Windows that can crash while the connection closes
}
