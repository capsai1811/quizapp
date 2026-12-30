// Backup and restore: everything downloaded must come back exactly, and a bad file must change nothing.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import mysql from 'mysql2/promise';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { dataStatements } from '../src/modules/backup/format.js';
import { addUser, post, setup, signedIn } from './helpers.js';

const TEXT = 'తెలుగు పేరు 😀 "quotes" \'single\' back\\slash\ttab\nsecond line ; DROP';
const sha = (data) => createHash('sha256').update(data).digest('hex');

/** JSON by meaning: MySQL hands it over parsed and tidied, MariaDB as the text that was stored. */
const meaning = (value) => {
  if (typeof value === 'string' && /^[[{]/.test(value)) {
    try {
      return meaning(JSON.parse(value));
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) return value.map(meaning);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, meaning(value[key])]));
  return value;
};

/** Every table's rows as stored. Sign-in versions are left out: restore changes those on purpose. */
async function snapshot(url) {
  const connection = await mysql.createConnection({ uri: url, dateStrings: true, timezone: 'Z' });
  const [tables] = await connection.query("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME");
  const out = {};
  for (const { t } of tables) {
    if (t === 'schema_migrations' || t === 'user_revocations') continue;
    const [rows] = await connection.query(`SELECT * FROM \`${t}\``);
    // The time of the last download is noted after each one, so it is not compared.
    out[t] = rows.filter((row) => row.name !== 'last_backup_at').map((row) => JSON.stringify(meaning(row))).sort();
  }
  await connection.end();
  return out;
}

async function filesIn(root, base = '') {
  const out = {};
  for (const item of await readdir(join(root, base), { withFileTypes: true }).catch(() => [])) {
    const path = base ? `${base}/${item.name}` : item.name;
    if (item.isDirectory()) Object.assign(out, await filesIn(root, path));
    else out[path] = sha(await readFile(join(root, path)));
  }
  return out;
}
const allFiles = async (config) => ({ photos: await filesIn(config.photoDir), files: await filesIn(config.fileDir) });

async function put(root, path, data) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), data);
}

/** At least one row in every table, with the awkward kinds of value. */
async function seed({ db, config }) {
  const run = async (sql, values) => (await db.execute(sql, values))[0].insertId;
  const faculty = await addUser(db, { regId: 'EMP001', role: 'faculty' });
  const asha = await addUser(db, { regId: 'ST001' });
  const ravi = await addUser(db, { regId: 'ST002' });
  const department = await run("INSERT INTO departments (name, code) VALUES ('Computer Science', 'CSE')");
  const subject = await run("INSERT INTO subjects (name, code, department_id) VALUES (?, 'PY', ?)", [`Python ${TEXT.slice(0, 20)}`, department]);
  await run('INSERT INTO class_years (year, term) VALUES (1, 2)');
  const section = await run("INSERT INTO sections (year, name) VALUES (1, 'A')");
  await run('UPDATE users SET year = 1, section_id = ?, department_id = ?, last_login_at = UTC_TIMESTAMP() WHERE id IN (?, ?)', [section, department, asha, ravi]);
  await run('UPDATE users SET name = ? WHERE id = ?', [TEXT.slice(0, 40), asha]);
  await run('INSERT INTO user_profiles (user_id, email, phone, avatar, anonymous) VALUES (?, NULL, ?, ?, 1)', [asha, '+91 90000 00000', JSON.stringify({ kind: 'robot', colour: 3, note: TEXT })]);
  const quiz = await run(
    "INSERT INTO tests (title, subject_id, status, duration_sec, target_year, by_section, proctored, proctor_custom, question_types, created_by) VALUES (?, ?, 'completed', 600, 1, 1, 'warnings', ?, ?, ?)",
    [TEXT.slice(0, 100), subject, JSON.stringify({ camera: true, limit: 3 }), JSON.stringify(['mcq', 'typed']), faculty],
  );
  await run('INSERT INTO test_sections (test_id, section_id) VALUES (?, ?)', [quiz, section]);
  await run('INSERT INTO questions (test_id, position, body, options, answer_idx, explanation) VALUES (?, 1, ?, ?, 0, ?)', [quiz, TEXT, JSON.stringify(['a', 'b', TEXT]), TEXT]);
  await run("INSERT INTO questions (test_id, position, body, kind, accepted, match_case) VALUES (?, 2, 'Type it', 'typed', ?, 1)", [quiz, JSON.stringify(['0', 'zero'])]);
  await run('INSERT INTO test_audience (test_id, user_id) VALUES (?, ?)', [quiz, asha]);
  await run('INSERT INTO test_attempt_grants (test_id, user_id, extra, granted_by) VALUES (?, ?, 1, ?)', [quiz, asha, faculty]);
  const attempt = await run(
    `INSERT INTO test_attempts (test_id, user_id, attempt_no, paper, state, started_at, last_seen_at, submitted_at, reason, violations, cam_ok, score, total, counted)
     VALUES (?, ?, 1, ?, ?, '2026-03-04 05:06:07.089', '2026-03-04 05:16:07.500', '2026-03-04 05:16:07.999', 'submitted', 2, 1, 1, 2, 1)`,
    [quiz, asha, JSON.stringify([{ q: 1, order: [2, 0, 1] }]), JSON.stringify({ answers: { 1: 0, 2: TEXT } })],
  );
  await run("INSERT INTO proctor_events (attempt_id, type, detail, created_at) VALUES (?, 'tab', ?, '2026-03-04 05:07:00.001')", [attempt, JSON.stringify({ seconds: 1.5 })]);
  await run("INSERT INTO proctor_captures (attempt_id, file_name, bytes, reason) VALUES (?, 'cap-1.jpg', 4, 'face')", [attempt]);
  await run('INSERT INTO user_xp (user_id, xp) VALUES (?, 420), (?, 15)', [asha, ravi]);
  await run("INSERT INTO activity_days (user_id, day, hits) VALUES (?, '2026-03-04', 2)", [asha]);
  await run("INSERT INTO user_badges (user_id, badge, tier, seen_tier, shown) VALUES (?, 'ace', 2, 1, 1)", [asha]);
  await run('INSERT INTO settings (name, value, updated_by) VALUES (?, ?, ?)', ['sample', JSON.stringify({ z: 1, a: [true, null, TEXT] }), faculty]);

  const team = await run("INSERT INTO teams (name, project, section_id, lead_id, created_by) VALUES ('Team A', ?, ?, ?, ?)", [TEXT.slice(0, 50), section, asha, faculty]);
  await run('INSERT INTO team_members (user_id, team_id) VALUES (?, ?), (?, ?)', [asha, team, ravi, team]);
  const milestone = await run("INSERT INTO team_milestones (team_id, title, due_on) VALUES (?, 'First', '2026-12-31')", [team]);
  const task = await run(
    "INSERT INTO team_tasks (team_id, milestone_id, title, details, assignee_id, created_by, priority, status, sent_at, done_at) VALUES (?, ?, 'Do it', ?, ?, ?, 'high', 'done', UTC_TIMESTAMP(), UTC_TIMESTAMP())",
    [team, milestone, TEXT, ravi, asha],
  );
  await run('INSERT INTO team_comments (task_id, user_id, body) VALUES (?, ?, ?), (?, NULL, ?)', [task, asha, TEXT, task, '']);
  const topic = await run('INSERT INTO team_topics (team_id, title, details, links, created_by) VALUES (?, ?, ?, ?, ?)', [team, 'Loops', TEXT, JSON.stringify([{ title: 'Docs', url: 'https://docs.python.org' }]), asha]);
  await run('INSERT INTO team_topic_learners (topic_id, user_id, learnt_at, note) VALUES (?, ?, UTC_TIMESTAMP(), ?)', [topic, ravi, TEXT]);
  await run("INSERT INTO team_resources (team_id, kind, title, file_name, stored_name, bytes, pinned, added_by) VALUES (?, 'file', 'Notes', 'notes.pdf', '1-1-abc.pdf', 9, 1, ?)", [team, asha]);
  await run("INSERT INTO team_updates (team_id, user_id, week_start, done_text, next_text) VALUES (?, ?, '2026-03-02', ?, 'More')", [team, ravi, TEXT]);

  const problem = await run("INSERT INTO coding_problems (platform, problem_key, title, url, description, created_by) VALUES ('own', 'own:abc', 'Sum', NULL, ?, ?)", [TEXT, faculty]);
  await run('INSERT INTO team_topic_problems (topic_id, problem_id) VALUES (?, ?)', [topic, problem]);
  const codingTopic = await run('INSERT INTO coding_topics (name, created_by) VALUES (?, ?)', [TEXT.slice(0, 30), faculty]);
  await run('UPDATE coding_problems SET topic_id = ? WHERE id = ?', [codingTopic, problem]);
  await run("INSERT INTO coding_assignments (problem_id, user_id, assigned_by, via, due_on) VALUES (?, ?, ?, 'lead', '2026-12-01')", [problem, ravi, asha]);
  await run("INSERT INTO coding_solves (problem_id, user_id, status, note, sent_at, solved_at, decided_by, decided_at) VALUES (?, ?, 'solved', ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, UTC_TIMESTAMP())", [problem, ravi, TEXT.slice(0, 200), faculty]);
  await run("INSERT INTO coding_awards (user_id, problem_key, xp) VALUES (?, 'own:abc', 15)", [ravi]);
  // The auto-check's test cases and code, and XP given by hand.
  await run(`UPDATE coding_problems SET tests = '[{"input":"1 2","output":"3"}]' WHERE id = ?`, [problem]);
  await run("UPDATE coding_solves SET code = 'print(sum(map(int, input().split())))', check_result = 'pass', check_note = '1 of 1 tests passed', code_key = REPEAT('a', 64) WHERE problem_id = ?", [problem]);
  await run("INSERT INTO xp_grants (user_id, xp, reason, given_by, given_at) VALUES (?, 20, ?, ?, UTC_TIMESTAMP())", [ravi, TEXT.slice(0, 200), faculty]);
  await run("INSERT INTO coding_handles (user_id, handle, verified_handle) VALUES (?, 'ravi', 'ravi')", [ravi]);
  await run("INSERT INTO coding_shots (problem_id, user_id, position, stored_name, mime, bytes, file_hash) VALUES (?, ?, 0, '1-3-ff.png', 'image/png', 5, ?)", [problem, ravi, 'a'.repeat(64)]);
  await run('INSERT INTO user_revocations (user_id, token_version) VALUES (?, 0)', [faculty]);
  const lab = await run("INSERT INTO labs (title, year, opens_at, closes_at, extra_ok, created_by) VALUES (?, 1, '2026-03-04 04:30:00', '2026-03-04 06:30:00', 1, ?)", [TEXT.slice(0, 60), faculty]);
  await run('INSERT INTO lab_sections (lab_id, section_id) VALUES (?, ?)', [lab, section]);
  const labProblem = await run('INSERT INTO lab_problems (lab_id, position, title, description, marks) VALUES (?, 0, ?, ?, 10)', [lab, 'Loops', TEXT]);
  await run("INSERT INTO lab_extensions (lab_id, user_id, closes_at) VALUES (?, ?, '2026-03-04 06:45:00')", [lab, ravi]);
  const labWork = await run("INSERT INTO lab_works (lab_id, problem_id, user_id, note, sent_at, status, marks, checked_by, checked_at) VALUES (?, ?, ?, ?, '2026-03-04 05:00:00', 'checked', 8, ?, UTC_TIMESTAMP())", [lab, labProblem, ravi, TEXT.slice(0, 100), faculty]);
  await run("INSERT INTO lab_works (lab_id, user_id, note, sent_at) VALUES (?, ?, 'extra', '2026-03-04 05:10:00')", [lab, ravi]);
  await run("INSERT INTO lab_shots (work_id, position, stored_name, mime, bytes) VALUES (?, 0, '1-3-aa.png', 'image/png', 4)", [labWork]);

  await put(config.photoDir, 'cap-1.jpg', Buffer.from([0xff, 0xd8, 0xff, 0x00]));
  await put(config.fileDir, '1-1-abc.pdf', Buffer.from('%PDF-1.4\n'));
  await put(config.fileDir, 'coding/1-3-ff.png', Buffer.from([1, 2, 3, 4, 5]));
  await put(config.fileDir, 'lab/1-3-aa.png', Buffer.from([9, 8, 7, 6]));
  return { faculty, asha, ravi, section, quiz };
}

const binary = (res, done) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => done(null, Buffer.concat(chunks)));
};
const download = async (agent, photos = true) => {
  const res = await agent.get(`/api/backup/download${photos ? '?photos=1' : ''}`).buffer(true).parse(binary);
  assert.equal(res.status, 200);
  assert.match(res.headers['content-disposition'], /^attachment; filename="quiz-backup-[\d-]+\.zip"$/);
  return res.body;
};
const check = (agent, zip) => agent.post('/api/backup/check').set('X-Quiz-App', '1').set('Content-Type', 'application/zip').send(zip);
const restore = (agent, id, confirm = 'RESTORE') => post(agent, '/api/backup/restore', { id, confirm });

/** The backup with something changed. `edit` gets the files and the manifest; hashes are redone unless told not to. */
function altered(zip, edit, { rehash = true } = {}) {
  const parts = unzipSync(zip);
  const manifest = JSON.parse(strFromU8(parts['manifest.json']));
  edit(parts, manifest);
  if (rehash) {
    for (const table of manifest.tables) {
      const data = parts[`tables/${table.name}.jsonl`];
      if (!data) continue;
      table.bytes = data.length;
      table.sha256 = sha(data);
    }
  }
  parts['manifest.json'] = strToU8(JSON.stringify(manifest));
  return Buffer.from(zipSync(parts));
}
const lines = (parts, name) => strFromU8(parts[`tables/${name}.jsonl`]).trimEnd().split('\n').map((line) => JSON.parse(line));
const rewrite = (parts, manifest, name, rows) => {
  parts[`tables/${name}.jsonl`] = strToU8(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const table = manifest.tables.find((item) => item.name === name);
  table.columns = rows[0];
  table.rows = rows.length - 1;
};

describe('backup and restore', () => {
  let main;
  let ids;
  let faculty;
  let original;
  let originalFiles;
  let zip;

  before(async () => {
    main = await setup('backup_test');
    ids = await seed(main);
    faculty = await signedIn(main.app, 'EMP001');
    original = await snapshot(main.url);
    originalFiles = await allFiles(main.config);
    zip = await download(faculty);
  });
  after(() => main.db.end());

  const unchanged = async (data = original, files = originalFiles) => {
    assert.deepEqual(await snapshot(main.url), data);
    assert.deepEqual(await allFiles(main.config), files);
  };

  test('the seed puts a row in every table', () => {
    for (const [table, rows] of Object.entries(original)) assert.ok(rows.length, `${table} is empty, so it is not being tested`);
  });

  test('the download holds every table, every column and every file', async () => {
    const parts = unzipSync(zip);
    const manifest = JSON.parse(strFromU8(parts['manifest.json']));
    assert.deepEqual(manifest.tables.map((t) => t.name).sort(), [...Object.keys(original), 'user_revocations'].sort());
    const [columns] = await main.db.query('SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()');
    for (const table of manifest.tables) {
      assert.deepEqual([...table.columns].sort(), columns.filter((row) => row.t === table.name).map((row) => row.c).sort(), table.name);
    }
    assert.deepEqual(manifest.files.map((f) => `${f.area}/${f.path}`).sort(), ['files/1-1-abc.pdf', 'files/coding/1-3-ff.png', 'files/lab/1-3-aa.png', 'photos/cap-1.jpg']);
  });

  test('students and visitors cannot reach it', async () => {
    const student = await signedIn(main.app, 'ST002');
    for (const res of [await student.get('/api/backup'), await student.get('/api/backup/download'), await check(student, zip), await restore(student, 'x')]) {
      assert.equal(res.status, 403);
    }
    assert.equal((await request(main.app).get('/api/backup/download')).status, 401);
    // The student's own visit is noted in the database; take the picture again.
    original = await snapshot(main.url);
    zip = await download(faculty);
  });

  test('a computer with the backup key can download it without signing in; nobody else can', async () => {
    assert.equal((await request(main.app).get('/api/backup-pull')).status, 404, 'off when no key is set');
    const key = 'pull-key-0123456789-abcdefghijklmnopqrstuv';
    const keyed = createApp({ config: { ...main.config, backupToken: key }, db: main.db });
    assert.equal((await request(keyed).get('/api/backup-pull')).status, 401);
    assert.equal((await request(keyed).get('/api/backup-pull').set('Authorization', `Bearer ${key}x`)).status, 401);
    const res = await request(keyed).get('/api/backup-pull?photos=1').set('Authorization', `Bearer ${key}`).buffer(true).parse(binary);
    assert.equal(res.status, 200);
    const pulled = JSON.parse(strFromU8(unzipSync(res.body)['manifest.json']));
    const signedInCopy = JSON.parse(strFromU8(unzipSync(zip)['manifest.json']));
    assert.deepEqual(pulled.tables.map((t) => [t.name, t.rows]), signedInCopy.tables.map((t) => [t.name, t.rows]));
    assert.deepEqual(pulled.files, signedInCopy.files);
    original = await snapshot(main.url);
  });

  test('nothing happens without a check and the typed word', async () => {
    assert.equal((await restore(faculty, 'nothing')).status, 409);
    const checked = (await check(faculty, zip)).body;
    assert.equal((await restore(faculty, checked.id, 'yes')).status, 400);
    assert.equal((await restore(faculty, 'another')).status, 409);
    await unchanged();
  });

  test('a file that is not a whole backup of this app is refused', async () => {
    const refused = async (body, pattern) => {
      const res = await check(faculty, body);
      assert.equal(res.status, 400, res.text);
      assert.match(res.body.message, pattern);
    };
    await refused(Buffer.from('not a zip at all'), /not a usable backup/);
    await refused(zip.subarray(0, Math.floor(zip.length / 2)), /not a usable backup/);
    // One byte changed in the middle.
    const flipped = Buffer.from(zip);
    flipped[flipped.indexOf('tables/users.jsonl') + 40] ^= 0xff;
    await refused(flipped, /./);
    await refused(altered(zip, (parts) => { parts['tables/users.jsonl'] = strToU8(strFromU8(parts['tables/users.jsonl']).replace('ST002', 'ST009')); }, { rehash: false }), /damaged: the users table/);
    await refused(altered(zip, (parts) => { parts['../evil.txt'] = strToU8('x'); }), /not a backup from this app/);
    await refused(altered(zip, (parts) => { parts['files/files/extra.txt'] = strToU8('x'); }), /not in its list/);
    await refused(altered(zip, (parts) => { delete parts['files/files/1-1-abc.pdf']; }), /file is missing/);
    await refused(altered(zip, (parts) => { delete parts['tables/teams.jsonl']; }), /missing: the teams table/);
    await refused(altered(zip, (parts, m) => { delete parts['tables/teams.jsonl']; m.tables = m.tables.filter((t) => t.name !== 'teams'); }), /missing: the teams table/);
    await refused(altered(zip, (parts, m) => { m.app = 'something'; }), /not a backup from this app/);
    await refused(altered(zip, (parts, m) => { m.migrations.push('999_future'); }), /newer version/);
    await refused(altered(zip, (parts, m) => {
      const [columns, ...rows] = lines(parts, 'users');
      rewrite(parts, m, 'users', [columns, ...rows.filter((row) => row[columns.indexOf('role')] !== 'faculty')]);
    }), /no faculty account/);
    await unchanged();
  });

  test('a restore that fails part way changes nothing', async () => {
    const attempts = {
      'the same row twice': (parts, m) => {
        const rows = lines(parts, 'user_badges');
        rewrite(parts, m, 'user_badges', [...rows, rows[1]]);
      },
      'a row pointing nowhere': (parts, m) => rewrite(parts, m, 'sections', [lines(parts, 'sections')[0]]),
    };
    // Something to notice if the folders were swapped.
    await put(main.config.fileDir, 'since-then.txt', 'new');
    const files = await allFiles(main.config);
    for (const [why, edit] of Object.entries(attempts)) {
      const checked = await check(faculty, altered(zip, edit));
      assert.equal(checked.status, 200, `${why}: ${checked.text}`);
      const res = await restore(faculty, checked.body.id);
      assert.equal(res.status, 500, why);
      assert.match(res.body.message, /^Nothing was changed/, why);
      await unchanged(original, files);
      assert.equal(existsSync(`${main.config.fileDir}.incoming`), false);
      assert.equal(existsSync(`${main.config.photoDir}.incoming`), false);
      assert.equal((await faculty.get('/api/backup')).status, 200, 'still signed in');
    }
    await rm(join(main.config.fileDir, 'since-then.txt'));
  });

  test('after the data is lost, one upload brings all of it back', async () => {
    // Lose things in several ways.
    await main.db.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const table of ['teams', 'team_tasks', 'tests', 'questions', 'test_attempts', 'coding_problems', 'user_xp']) await main.db.query(`DELETE FROM ${table}`);
    await main.db.query('SET FOREIGN_KEY_CHECKS = 1');
    await main.db.query("DELETE FROM users WHERE reg_id <> 'EMP001'");
    await main.db.query("INSERT INTO subjects (name) VALUES ('Added after the backup')");
    await rm(main.config.fileDir, { recursive: true, force: true });
    await put(main.config.photoDir, 'later.jpg', 'later');

    const checked = await check(faculty, zip);
    assert.equal(checked.status, 200, checked.text);
    const students = checked.body.counts.find((item) => item.key === 'students');
    assert.deepEqual([students.file, students.now], [2, 0]);
    assert.equal(checked.body.youCanSignIn, true);

    const res = await restore(faculty, checked.body.id);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.problems, []);
    assert.deepEqual(res.body.files, { expected: 4, found: 4 });
    for (const item of res.body.counts) assert.equal(item.found, item.expected, item.label);
    await unchanged();

    // Everyone was signed out, and the old passwords work again.
    assert.equal((await faculty.get('/api/backup')).status, 401);
    faculty = await signedIn(main.app, 'EMP001');
    const student = await signedIn(main.app, 'ST001');
    assert.equal((await student.get('/api/my-team')).status, 200);
    // The folders as they were just before are kept.
    assert.equal(existsSync(join(`${main.config.photoDir}.before-restore`, 'later.jpg')), true);
  });

  test('a sign-in from before can never come back to life', async () => {
    const early = await signedIn(main.app, 'ST002');
    const file = await download(faculty);
    // The student's password is reset twice since: a higher number than the file holds.
    await main.db.execute(
      'INSERT INTO user_revocations (user_id, token_version) VALUES (?, 5) ON DUPLICATE KEY UPDATE token_version = 5',
      [ids.ravi],
    );
    const checked = (await check(faculty, file)).body;
    assert.equal((await restore(faculty, checked.id)).status, 200);
    const [[row]] = await main.db.execute('SELECT token_version AS v FROM user_revocations WHERE user_id = ?', [ids.ravi]);
    assert.ok(row.v > 5, `version went to ${row.v}`);
    assert.equal((await early.get('/api/my-team')).status, 401);
    faculty = await signedIn(main.app, 'EMP001');
  });

  test('without photos, the photos on the server stay', async () => {
    const before = await snapshot(main.url);
    const file = await download(faculty, false);
    assert.equal(Object.keys(unzipSync(file)).some((name) => name.startsWith('files/photos/')), false);
    await put(main.config.photoDir, 'kept.jpg', 'kept');
    const photos = await filesIn(main.config.photoDir);
    const checked = (await check(faculty, file)).body;
    assert.equal(checked.photos, false);
    const res = await restore(faculty, checked.id);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.photosKept, true);
    assert.deepEqual(await filesIn(main.config.photoDir), photos);
    assert.deepEqual(await snapshot(main.url), before);
    faculty = await signedIn(main.app, 'EMP001');
  });

  test('a backup from an older version still restores', async () => {
    const file = altered(await download(faculty), (parts, m) => {
      m.migrations = m.migrations.filter((name) => name !== '010_section_quizzes');
      delete parts['tables/test_sections.jsonl'];
      m.tables = m.tables.filter((t) => t.name !== 'test_sections');
      const [columns, ...rows] = lines(parts, 'tests');
      const at = columns.indexOf('by_section');
      rewrite(parts, m, 'tests', [columns, ...rows].map((row) => row.filter((_, i) => i !== at)));
    });
    const checked = await check(faculty, file);
    assert.equal(checked.status, 200, checked.text);
    assert.equal(checked.body.older, true);
    assert.equal((await restore(faculty, checked.body.id)).status, 200);
    const [[quiz]] = await main.db.execute('SELECT by_section AS bySection FROM tests WHERE id = ?', [ids.quiz]);
    assert.equal(quiz.bySection, 0);
    const [[sections]] = await main.db.query('SELECT COUNT(*) AS n FROM test_sections');
    assert.equal(Number(sections.n), 0);
    faculty = await signedIn(main.app, 'EMP001');
  });

  test('a brand-new server with only a new faculty account becomes the old one', async () => {
    const fresh = await setup('backup_new_test');
    try {
      await addUser(fresh.db, { regId: 'NEW001', role: 'faculty' });
      const agent = await signedIn(fresh.app, 'NEW001');
      const checked = await check(agent, zip);
      assert.equal(checked.status, 200, checked.text);
      assert.equal(checked.body.youCanSignIn, false);
      const res = await restore(agent, checked.body.id);
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(res.body.problems, []);
      assert.deepEqual(await snapshot(fresh.url), original);
      assert.deepEqual(await allFiles(fresh.config), originalFiles);
      await signedIn(fresh.app, 'EMP001');
      assert.equal((await agent.get('/api/backup')).status, 401);
    } finally {
      await fresh.db.end();
    }
  });

  // Set CROSS_DATABASE_URL to the other kind of database (MariaDB when testing on MySQL, or the reverse).
  test('a backup moves between MySQL and MariaDB', { skip: !process.env.CROSS_DATABASE_URL }, async () => {
    const other = await setup('backup_cross_test', {}, process.env.CROSS_DATABASE_URL);
    try {
      await addUser(other.db, { regId: 'NEW001', role: 'faculty' });
      let agent = await signedIn(other.app, 'NEW001');
      let checked = (await check(agent, zip)).body;
      let res = await restore(agent, checked.id);
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(await snapshot(other.url), original);
      assert.deepEqual(await allFiles(other.config), originalFiles);
      // And back again.
      agent = await signedIn(other.app, 'EMP001');
      // Taken after signing in, which notes the time of the sign-in.
      const there = await snapshot(other.url);
      const back = await download(agent);
      checked = (await check(faculty, back)).body;
      res = await restore(faculty, checked.id);
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(await snapshot(main.url), there);
      faculty = await signedIn(main.app, 'EMP001');
    } finally {
      await other.db.end();
    }
  });

  test('lost files are put back without touching any data', async () => {
    const file = await download(faculty);
    const { photoDir, fileDir } = main.config;
    const screenshot = join(fileDir, 'coding', '1-3-ff.png');
    const labShot = join(fileDir, 'lab', '1-3-aa.png');
    const notes = join(fileDir, '1-1-abc.pdf');
    const photo = join(photoDir, 'cap-1.jpg');
    const wanted = [await readFile(screenshot), await readFile(photo), await readFile(labShot)];
    // Work done after the backup must survive.
    await main.db.execute('UPDATE user_xp SET xp = xp + 5');
    await rm(screenshot);
    await rm(photo);
    await rm(labShot);
    await writeFile(notes, 'changed since the backup');
    const data = await snapshot(main.url);

    assert.equal((await faculty.get('/api/backup')).body.missing, 3);
    const checked = (await check(faculty, file)).body;
    const { inFile, here, add, unused, missing } = checked.putBack;
    assert.deepEqual([add, missing, here + add + unused], [3, 3, inFile]);

    const done = await post(faculty, '/api/backup/files', { id: checked.id });
    assert.equal(done.status, 200, done.text);
    assert.deepEqual(done.body, { added: 3, stillMissing: 0, problems: [] });
    assert.deepEqual([await readFile(screenshot), await readFile(photo), await readFile(labShot)], wanted);
    assert.equal(await readFile(notes, 'utf8'), 'changed since the backup', 'a file that is there is never replaced');
    assert.deepEqual(await snapshot(main.url), data, 'no row changed');
    assert.equal((await faculty.get('/api/backup')).status, 200, 'still signed in');
    assert.equal((await post(faculty, '/api/backup/files', { id: checked.id })).status, 409, 'the upload is used up');
    await writeFile(notes, '%PDF-1.4\n');
  });

  test('a file the app no longer uses is not brought back', async () => {
    const file = await download(faculty);
    const { fileDir } = main.config;
    const [[row]] = await main.db.query('SELECT * FROM team_resources LIMIT 1');
    await main.db.execute('DELETE FROM team_resources WHERE id = ?', [row.id]);
    await rm(join(fileDir, row.stored_name));
    const checked = (await check(faculty, file)).body;
    assert.deepEqual([checked.putBack.add, checked.putBack.unused >= 1], [0, true]);
    assert.deepEqual((await post(faculty, '/api/backup/files', { id: checked.id })).body, { added: 0, stillMissing: 0, problems: [] });
    await assert.rejects(readFile(join(fileDir, row.stored_name)), { code: 'ENOENT' });
    const columns = Object.keys(row);
    await main.db.query(`INSERT INTO team_resources (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, Object.values(row));
    await put(fileDir, row.stored_name, '%PDF-1.4\n');
  });

  test('the summary counts what is in the app', async () => {
    const res = await faculty.get('/api/backup');
    assert.equal(res.status, 200);
    assert.equal(res.body.counts.find((item) => item.key === 'teams').now, 1);
    for (const key of ['labs', 'labWorks']) assert.ok(res.body.counts.find((item) => item.key === key).now >= 1, key);
    assert.ok(res.body.files >= 3);
    await download(faculty);
    for (let i = 0; i < 20; i += 1) {
      if ((await faculty.get('/api/backup')).body.lastAt) return;
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.fail('the time of the last download was not kept');
  });
});

test('data changes in a migration are found, table changes are not', async () => {
  const sql = await readFile(new URL('../src/db/migrations/007_coding_proof.sql', import.meta.url), 'utf8');
  const found = dataStatements(sql);
  assert.equal(found.length, 1);
  assert.match(found[0], /^UPDATE coding_solves SET decided_at/);
});
