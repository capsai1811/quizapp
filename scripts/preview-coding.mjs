// Sample coding problems and screenshots for the preview. Local preview only. The samples are made
// afresh on every start; problems you add, and any Codeforces name you connect, stay.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { CODING_XP, readProblemLink } from '../server/src/modules/coding/rules.js';
import { addDays, dayOf } from '../server/src/modules/rewards/rules.js';

const PROBLEMS = {
  melon: ['https://codeforces.com/problemset/problem/4/A', 'Watermelon (4A)'],
  words: ['https://codeforces.com/problemset/problem/71/A', 'Way Too Long Words (71A)'],
  team: ['https://codeforces.com/problemset/problem/231/A', 'Team (231A)'],
  two: ['https://leetcode.com/problems/two-sum/', 'Two Sum'],
  sql: ['https://www.hackerrank.com/challenges/revising-the-select-query/problem', 'Revising the Select Query'],
};

const WRITTEN = {
  key: 'own:preview-even-or-odd',
  title: 'Even or odd',
  text: 'Read a number and print Even or Odd.',
  // Two shown as examples, three hidden: judged on Submit.
  tests: JSON.stringify([
    { input: '7', output: 'Odd', example: true }, { input: '4', output: 'Even', example: true },
    { input: '0', output: 'Even', example: false }, { input: '-3', output: 'Odd', example: false }, { input: '1000001', output: 'Odd', example: false },
  ]),
};

/* A made-up screenshot as a PNG: bars where the code would be, and a green result strip. */
function picture(lines) {
  const [width, height] = [640, 400];
  const rows = Buffer.alloc((width * 3 + 1) * height);
  const fill = (x, y, w, h, [r, g, b]) => {
    for (let j = y; j < y + h; j += 1) {
      for (let i = x; i < x + w; i += 1) rows.set([r, g, b], j * (width * 3 + 1) + 1 + i * 3);
    }
  };
  fill(0, 0, width, height, [30, 34, 48]);
  fill(0, 0, width, 44, [42, 48, 66]);
  [[229, 112, 122], [229, 192, 112], [122, 197, 140]].forEach((colour, i) => fill(20 + i * 20, 18, 10, 10, colour));
  const colours = [[143, 168, 255], [199, 205, 224], [233, 184, 114]];
  lines.forEach(([x, w, c], i) => fill(x, 70 + i * 30, w, 10, colours[c]));
  fill(24, 318, 592, 58, [20, 52, 31]);
  fill(48, 340, 190, 14, [126, 226, 155]);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const CODE = [[32, 150, 0], [60, 260, 1], [60, 190, 1], [88, 240, 2], [88, 130, 1], [60, 90, 0], [32, 60, 1]];
const OUTPUT = [[32, 220, 2], [32, 110, 0], [60, 320, 1], [60, 280, 1], [88, 150, 1], [60, 200, 0]];
const OTHER = [[32, 90, 0], [60, 200, 1], [88, 300, 1], [88, 220, 2], [60, 120, 1], [32, 240, 0]];

export async function codingDemo(db, timeZone, fileDir) {
  const [users] = await db.query('SELECT id, reg_id AS regId, role, year, active, deleted_at AS deletedAt FROM users');
  const ids = new Map(users.map((user) => [user.regId, user.id]));
  const faculty = ids.get('EMP014');
  const riya = ids.get('22CS045');
  const today = dayOf(new Date(), timeZone);
  const ago = (days) => new Date(Date.now() - days * 86_400_000);
  const students = users.filter((u) => u.role === 'student' && u.active && !u.deletedAt);
  const shotDir = join(fileDir, 'coding');
  await mkdir(shotDir, { recursive: true });

  const made = {};
  for (const [name, [url, title]] of Object.entries(PROBLEMS)) {
    const link = readProblemLink(url);
    await db.execute('DELETE FROM coding_problems WHERE problem_key = ?', [link.key]);
    const [row] = await db.execute('INSERT INTO coding_problems (platform, problem_key, title, url, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [link.platform, link.key, title, link.url, faculty, ago(5)]);
    made[name] = row.insertId;
  }
  await db.execute('DELETE FROM coding_problems WHERE problem_key = ?', [WRITTEN.key]);
  const [written] = await db.execute("INSERT INTO coding_problems (platform, problem_key, title, description, tests, created_by, created_at) VALUES ('own', ?, ?, ?, ?, ?, ?)",
    [WRITTEN.key, WRITTEN.title, WRITTEN.text, WRITTEN.tests, faculty, ago(5)]);
  made.own = written.insertId;
  const assign = (problem, userId, by, via, due = null) =>
    db.execute('INSERT IGNORE INTO coding_assignments (problem_id, user_id, assigned_by, via, due_on) VALUES (?, ?, ?, ?, ?)', [made[problem], userId, by, via, due]);
  const solved = (problem, userId, days) =>
    db.execute("INSERT IGNORE INTO coding_solves (problem_id, user_id, status, solved_at) VALUES (?, ?, 'solved', ?)", [made[problem], userId, ago(days)]);
  /** A solve with its screenshots, waiting unless `by` has confirmed it. */
  const proof = async (problem, userId, drawings, note, by = null) => {
    await db.execute('INSERT INTO coding_solves (problem_id, user_id, status, note, sent_at, solved_at, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [made[problem], userId, by ? 'solved' : 'waiting', note, ago(1), by ? ago(0) : null, by, by ? ago(0) : null]);
    for (const [position, lines] of drawings.entries()) {
      const data = picture(lines);
      const name = `${made[problem]}-${userId}-preview${position}.png`;
      await writeFile(join(shotDir, name), data);
      await db.execute("INSERT INTO coding_shots (problem_id, user_id, position, stored_name, mime, bytes, file_hash) VALUES (?, ?, ?, ?, 'image/png', ?, ?)",
        [made[problem], userId, position, name, data.length, createHash('sha256').update(data).digest('hex')]);
    }
  };

  const second = students.filter((u) => u.year === 2);
  for (const [i, student] of second.entries()) {
    await assign('melon', student.id, faculty, 'year:2');
    if (i % 3 !== 2 && student.id !== riya) await solved('melon', student.id, 1 + (i % 4));
  }
  for (const [i, student] of students.entries()) {
    await assign('two', student.id, faculty, 'everyone');
    if (i % 4 === 1 && student.id !== riya) await solved('two', student.id, 2);
  }
  // Riya leads Team Orbit and has given her team two problems.
  for (const regId of ['22CS045', '22CS101', '22CS104', '22CS105']) {
    await assign('words', ids.get(regId), riya, 'lead', addDays(today, 4));
    if (regId !== '22CS045') await assign('sql', ids.get(regId), riya, 'lead');
  }
  await assign('sql', riya, faculty, 'chosen');
  const [aditi, farhan, gayathri] = ['22CS101', '22CS104', '22CS105'].map((regId) => ids.get(regId));
  for (const student of second) await assign('own', student.id, faculty, 'year:2');
  await db.execute('DELETE FROM coding_solves WHERE problem_id IN (?, ?, ?) AND user_id IN (?, ?, ?, ?)', [made.two, made.sql, made.own, riya, aditi, farhan, gayathri]);
  await proof('two', aditi, [CODE, OUTPUT], 'Used a hash map');
  await proof('own', farhan, [OTHER], 'Used the % operator');
  // The very same file as Aditi's, so the copy warning shows.
  await proof('sql', gayathri, [CODE], null);
  await proof('two', riya, [OUTPUT.slice(1)], 'One pass');
  // One already confirmed by the lead, with its XP.
  await proof('own', aditi, [OTHER.slice(1)], null, riya);
  const [award] = await db.execute('INSERT IGNORE INTO coding_awards (user_id, problem_key, xp, awarded_at) VALUES (?, ?, ?, ?)', [aditi, WRITTEN.key, CODING_XP, ago(0)]);
  if (award.affectedRows) await db.execute('INSERT INTO user_xp (user_id, xp) VALUES (?, ?) ON DUPLICATE KEY UPDATE xp = xp + ?', [aditi, CODING_XP, CODING_XP]);

  // Two topics, so the lists show grouped.
  for (const [topic, names] of [['If statement', ['own', 'two', 'sql']], ['Loops', ['melon', 'words']]]) {
    await db.execute('INSERT IGNORE INTO coding_topics (name, created_by) VALUES (?, ?)', [topic, faculty]);
    await db.execute(`UPDATE coding_problems SET topic_id = (SELECT id FROM coding_topics WHERE name = ?) WHERE id IN (${names.map(() => '?').join(', ')})`,
      [topic, ...names.map((name) => made[name])]);
  }
  // Riya has finished one loop problem; only the other still counts as new.
  await solved('melon', riya, 3);
  await db.execute('UPDATE coding_assignments SET created_at = ? WHERE user_id = ? AND problem_id <> ?', [ago(10), riya, made.words]);
}
