import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createApp } from '../src/app.js';
import { createCodeforces } from '../src/modules/coding/codeforces.js';
import { codeKey, examplesIn, judge, pairsIn, readTests, runPython, testsKey, testsOf } from '../src/modules/coding/autocheck.js';
import { codeforcesKey, handle, isLate, readProblemLink, solvedFrom } from '../src/modules/coding/rules.js';
import { addUser, post, setup, signedIn } from './helpers.js';

let app;
let db;
let shotDir;
let zone;
let faculty;
const ids = {};
const agents = {};
// STU001 leads Orbit with STU002. STU003 is in no team. STU004 leads another team. STU003 is in year 3.
const STUDENTS = ['STU001', 'STU002', 'STU003', 'STU004'];
let orbit;
const problems = {};

/* A stand-in for Codeforces, so tests never call the real site. */
const submissions = new Map(); // handle -> list
let down = false;
const codeforces = {
  async submissions(name) {
    if (down) throw Object.assign(new Error('Codeforces could not be reached'), { code: 'codeforces', status: 502 });
    return submissions.get(name.toLowerCase()) ?? [];
  },
};
const sent = (contestId, index, verdict = 'OK', at = Date.now()) => ({ verdict, creationTimeSeconds: Math.floor(at / 1000), problem: { contestId, index } });

const patch = (agent, path, body) => agent.patch(path).set('X-Quiz-App', '1').send(body);
const remove = (agent, path) => agent.delete(path).set('X-Quiz-App', '1');
const practice = async (regId) => (await agents[regId].get('/api/practice')).body;
const item = (data, id) => data.items.find((row) => row.id === id);
const assign = (id, body) => post(faculty, `/api/coding/problems/${id}/assign`, body);
const xpOf = async (regId) => Number((await db.query('SELECT COALESCE(MAX(xp), 0) AS xp FROM user_xp WHERE user_id = ?', [ids[regId]]))[0][0].xp);
const rest = () => db.execute('UPDATE coding_handles SET checked_at = NULL');

/* "Pictures": the right first bytes, then something that tells them apart. The server never decodes them. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (words, size = 0) => ({ data: Buffer.concat([PNG, Buffer.from(words), Buffer.alloc(size)]).toString('base64') });
const send = (regId, id, body) => post(agents[regId], `/api/practice/problems/${id}/solved`, body);
/*
 * What the old screenshot upload left behind. The upload is gone, so these rows are written straight into the
 * database the way it wrote them: they still have to be reviewed, decided, kept and paid out as before.
 */
const legacy = async (regId, problemId, { pictures, note = null, url = null }) => {
  const userId = ids[regId];
  const [[had]] = await db.execute('SELECT status FROM coding_solves WHERE problem_id = ? AND user_id = ?', [problemId, userId]);
  if (had?.status === 'solved') return { status: 409, body: { message: 'This one is already confirmed' } };
  const [[due]] = await db.execute("SELECT DATE_FORMAT(due_on, '%Y-%m-%d') AS due FROM coding_assignments WHERE problem_id = ? AND user_id = ?", [problemId, userId]);
  const late = isLate(due?.due ?? null, new Date(), zone) ? 1 : 0;
  const at = new Date(Math.floor(Date.now() / 1000) * 1000);
  await db.execute(
    `INSERT INTO coding_solves (problem_id, user_id, status, proof_url, note, sent_at, late) VALUES (?, ?, 'waiting', ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE status = 'waiting', proof_url = ?, note = ?, sent_at = ?, late = ?, reason = NULL, solved_at = NULL,
                             decided_by = NULL, decided_at = NULL, faculty_only = 0, lead_checked_by = NULL, lead_checked_at = NULL`,
    [problemId, userId, url, note, at, late, url, note, at, late],
  );
  const [old] = await db.execute('SELECT stored_name AS name FROM coding_shots WHERE problem_id = ? AND user_id = ?', [problemId, userId]);
  await db.execute('DELETE FROM coding_shots WHERE problem_id = ? AND user_id = ?', [problemId, userId]);
  mkdirSync(shotDir, { recursive: true });
  for (const [position, picture] of pictures.entries()) {
    const data = Buffer.from(picture.data, 'base64');
    const name = `${problemId}-${userId}-${randomBytes(9).toString('hex')}.png`;
    writeFileSync(join(shotDir, name), data);
    await db.execute(
      'INSERT INTO coding_shots (problem_id, user_id, position, stored_name, mime, bytes, file_hash, source_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [problemId, userId, position, name, 'image/png', data.length, createHash('sha256').update(data).digest('hex'), picture.source ?? null],
    );
  }
  for (const { name } of old) if (name) { try { unlinkSync(join(shotDir, name)); } catch { /* already gone */ } }
  return { status: 200, body: await practice(regId) };
};
const review = async (view = 'waiting') => (await faculty.get(`/api/coding/review?view=${view}`)).body;
const leadReview = async (regId, view = 'waiting') => (await agents[regId].get(`/api/practice/team/review?view=${view}`)).body;
const decide = (id, userId, body) => post(faculty, `/api/coding/problems/${id}/solves/${userId}`, body);
const undo = (id, userId) => post(faculty, `/api/coding/problems/${id}/solves/${userId}/undo`);
const stored = () => { try { return readdirSync(shotDir).length; } catch { return 0; } };

before(async () => {
  const made = await setup('quiz_coding_test');
  ({ db } = made);
  shotDir = join(made.config.fileDir, 'coding');
  zone = made.config.timeZone;
  app = createApp({ config: made.config, db, codeforces });
  await addUser(db, { regId: 'FAC001', role: 'faculty' });
  for (const regId of STUDENTS) ids[regId] = await addUser(db, { regId });
  await db.execute('UPDATE users SET year = 2 WHERE role = ?', ['student']);
  await db.execute('UPDATE users SET year = 3 WHERE id = ?', [ids.STU003]);
  faculty = await signedIn(app, 'FAC001');
  for (const regId of STUDENTS) agents[regId] = await signedIn(app, regId);
  orbit = (await post(faculty, '/api/teams', { name: 'Orbit', memberIds: [ids.STU001, ids.STU002], leadId: ids.STU001 })).body.team.id;
  await post(faculty, '/api/teams', { name: 'Kestrel', memberIds: [ids.STU004], leadId: ids.STU004 });
});
after(() => db.end());

describe('rules', () => {
  test('every way of linking a Codeforces problem gives the same problem', () => {
    for (const url of ['https://codeforces.com/problemset/problem/4/A', 'codeforces.com/contest/4/problem/a', 'https://www.codeforces.com/contest/4/problem/A/', 'https://m1.codeforces.com/problemset/problem/4/A?locale=en']) {
      assert.deepEqual([readProblemLink(url).key, readProblemLink(url).url], ['cf:4-A', 'https://codeforces.com/problemset/problem/4/A'], url);
    }
    assert.equal(readProblemLink('https://codeforces.com/gym/102001/problem/B1').url, 'https://codeforces.com/gym/102001/problem/B1');
    assert.throws(() => readProblemLink('https://codeforces.com/contest/4'), /one Codeforces problem/);
    assert.throws(() => readProblemLink('https://codeforces.com/profile/someone'), /one Codeforces problem/);
  });

  test('other sites are recognised, and a look-alike address is not', () => {
    const two = readProblemLink('https://leetcode.com/problems/two-sum/description/');
    assert.deepEqual([two.platform, two.title], ['leetcode', 'Two sum']);
    assert.equal(readProblemLink('https://www.hackerrank.com/challenges/revising-aggregations').platform, 'hackerrank');
    assert.equal(readProblemLink('https://www.codechef.com/problems/HS08TEST').platform, 'codechef');
    assert.equal(readProblemLink('https://evilcodeforces.com/problemset/problem/4/A').platform, 'other');
    assert.equal(readProblemLink('https://codeforces.com.example.org/x').platform, 'other');
    assert.throws(() => readProblemLink('javascript:alert(1)'));
    for (const bad of ['ab', 'a b', 'x'.repeat(25), 'a&b=1', '']) assert.throws(() => handle(bad), undefined, bad);
  });

  test('XP is only for work done after the problem was added', () => {
    const added = new Date('2026-11-01T00:00:00Z');
    const before = sent(4, 'A', 'OK', added.getTime() - 86_400_000);
    const later = sent(4, 'a', 'OK', added.getTime() + 86_400_000);
    assert.equal(solvedFrom([sent(4, 'A', 'WRONG_ANSWER'), sent(4, 'B')], 'cf:4-A', added), null);
    assert.equal(solvedFrom([before], 'cf:4-A', added).earns, false);
    assert.deepEqual(solvedFrom([later, before], 'cf:4-A', added), { at: new Date(later.creationTimeSeconds * 1000), earns: true });
    assert.equal(codeforcesKey(71, 'a'), '71-A');
  });

  test('requests to Codeforces take turns, and its refusals are explained', async () => {
    const seen = [];
    const answers = { good: { status: 'OK', result: [sent(4, 'A')] }, gone: { status: 'FAILED', comment: 'handle: User with handle gone not found' }, fast: { status: 'FAILED', comment: 'Call limit exceeded' } };
    const client = createCodeforces({
      gapMs: 40,
      maxWaiting: 3,
      fetchFn: async (url) => {
        const name = new URL(url).searchParams.get('handle');
        seen.push({ name, at: Date.now(), url });
        if (name === 'down') throw new Error('offline');
        return { json: async () => answers[name] };
      },
    });
    const [first, second] = await Promise.all([client.submissions('good'), client.submissions('good', 5)]);
    assert.equal(first.length + second.length, 2);
    assert.ok(seen[1].at - seen[0].at >= 35, 'the second waits its turn');
    assert.equal(seen[1].url, 'https://codeforces.com/api/user.status?handle=good&from=1&count=5');
    await assert.rejects(client.submissions('gone'), { status: 404 });
    await assert.rejects(client.submissions('fast'), { status: 503 });
    await assert.rejects(client.submissions('down'), { status: 502 });
    const many = await Promise.allSettled([1, 2, 3, 4, 5].map(() => client.submissions('good')));
    assert.deepEqual(many.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled', 'rejected', 'rejected'], 'a long queue is refused, not grown');
  });
});

describe('the problem list and assigning', () => {
  test('only faculty add problems, each once', async () => {
    const add = async (key, url, title) => {
      const res = await post(faculty, '/api/coding/problems', { url, title });
      assert.equal(res.status, 201, res.text);
      problems[key] = res.body.id;
      return res.body;
    };
    const watermelon = await add('melon', 'codeforces.com/problemset/problem/4/A', 'Watermelon');
    assert.deepEqual([watermelon.platform, watermelon.auto, watermelon.xp], ['Codeforces', true, 15]);
    await add('words', 'codeforces.com/problemset/problem/71/A');
    const two = await add('two', 'leetcode.com/problems/two-sum');
    assert.deepEqual([two.title, two.auto, two.xp, two.written], ['Two sum', false, 15, false]);
    assert.equal((await post(faculty, '/api/coding/problems', { url: 'https://codeforces.com/contest/4/problem/A' })).status, 409);
    assert.equal((await post(faculty, '/api/coding/problems', { url: 'javascript:1' })).status, 400);
    assert.equal((await post(agents.STU001, '/api/coding/problems', { url: 'leetcode.com/problems/x' })).status, 403);
    assert.equal((await agents.STU001.get('/api/coding')).status, 403);
    assert.equal((await faculty.get('/api/practice')).status, 403);
    assert.equal((await patch(faculty, `/api/coding/problems/${problems.words}`, { title: 'Long words' })).body.title, 'Long words');
  });

  test('students see only what is assigned to them', async () => {
    assert.deepEqual((await practice('STU001')).items, []);
    assert.deepEqual((await assign(problems.melon, { to: 'year', year: 2, due: '2030-01-02' })).body, { added: 3, total: 3 });
    assert.deepEqual((await assign(problems.melon, { to: 'year', year: 2 })).body, { added: 0, total: 3 });
    assert.equal((await assign(problems.two, { to: 'everyone' })).body.added, 4);
    assert.equal((await assign(problems.words, { to: 'students', studentIds: [ids.STU003] })).body.added, 1);
    for (const body of [{ to: 'year', year: 6 }, { to: 'students', studentIds: [999999] }, { to: 'moon' }, { to: 'everyone', due: '2 Jan' }]) {
      assert.equal((await assign(problems.words, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await assign(999999, { to: 'everyone' })).status, 404);
    assert.deepEqual((await practice('STU003')).items.map((row) => row.id).sort(), [problems.words, problems.two].sort());
    const list = (await faculty.get('/api/coding')).body.problems;
    assert.equal(list.find((p) => p.id === problems.melon).assignedTo, 'assigned to year 2');
    assert.equal(list.find((p) => p.id === problems.two).assigned, 4);
  });

  test('a lead assigns from the list to their own team only, and cannot take back what faculty gave', async () => {
    const leader = (body) => post(agents.STU001, '/api/practice/team/assign', body);
    const team = (await practice('STU001')).team;
    assert.deepEqual([team.name, team.members.length, team.bank.length], ['Orbit', 2, 3]);
    assert.equal((await practice('STU002')).team, null);
    assert.equal((await leader({ problemId: problems.words, studentIds: [ids.STU002] })).status, 200);
    assert.equal((await leader({ problemId: problems.words, studentIds: [ids.STU003] })).status, 403);
    assert.equal((await leader({ problemId: 999999, studentIds: [ids.STU002] })).status, 404);
    assert.equal((await post(agents.STU002, '/api/practice/team/assign', { problemId: problems.words, studentIds: [ids.STU002] })).status, 403);
    const given = item(await practice('STU002'), problems.words);
    assert.deepEqual([given.from, given.fromLead], ['Test STU001', true]);
    const back = (problemId) => post(agents.STU001, '/api/practice/team/unassign', { problemId, studentIds: [ids.STU002] });
    assert.equal((await back(problems.melon)).status, 403);
    assert.equal((await back(problems.words)).status, 200);
    assert.equal(item(await practice('STU002'), problems.words), undefined);
    await leader({ problemId: problems.words, studentIds: [ids.STU002] });
    assert.equal((await faculty.get('/api/coding')).body.problems.find((p) => p.id === problems.words).assignedTo, 'assigned to chosen students and by a team lead');
  });
});

describe('Codeforces', () => {
  test('a name is connected only by sending a compile error to the asked problem', async () => {
    assert.equal((await post(agents.STU002, '/api/practice/check')).status, 409);
    assert.equal((await post(agents.STU002, '/api/practice/handle', { handle: 'no spaces' })).status, 400);
    const started = (await post(agents.STU002, '/api/practice/handle', { handle: 'Mohan_cf' })).body.handle;
    assert.deepEqual([started.verified, started.name], [false, 'Mohan_cf']);
    assert.match(started.challenge.url, /^https:\/\/codeforces\.com\/problemset\/problem\/\d+\/A$/);
    const early = await post(agents.STU002, '/api/practice/handle/verify');
    assert.deepEqual([early.status, /compile error/i.test(early.body.message)], [409, true]);
    assert.equal((await post(agents.STU002, '/api/practice/handle/verify')).status, 409, 'pressed again at once');

    // A second student starting on the same name cannot use an old submission of its owner.
    const [[row]] = await db.execute('SELECT challenge_key AS challenge FROM coding_handles WHERE user_id = ?', [ids.STU002]);
    const [contest, index] = row.challenge.split('-');
    submissions.set('mohan_cf', [sent(Number(contest), index, 'COMPILATION_ERROR', Date.now() - 3_600_000)]);
    await post(agents.STU003, '/api/practice/handle', { handle: 'Mohan_cf' });
    await db.execute('UPDATE coding_handles SET challenge_key = ? WHERE user_id = ?', [row.challenge, ids.STU003]);
    assert.equal((await post(agents.STU003, '/api/practice/handle/verify')).status, 409);

    // STU004 proves a name; nobody else can then take it.
    await post(agents.STU004, '/api/practice/handle', { handle: 'Om_cf' });
    const [[om]] = await db.execute('SELECT challenge_key AS challenge FROM coding_handles WHERE user_id = ?', [ids.STU004]);
    submissions.set('om_cf', [sent(Number(om.challenge.split('-')[0]), 'A', 'COMPILATION_ERROR')]);
    const verified = await post(agents.STU004, '/api/practice/handle/verify');
    assert.equal(verified.status, 200, verified.text);
    assert.deepEqual([verified.body.handle.verified, verified.body.handle.challenge], [true, null]);
    assert.equal((await post(agents.STU001, '/api/practice/handle', { handle: 'om_cf' })).status, 409);
  });

  test('solving earns 15 XP once; work done before the problem was added earns none', async () => {
    await db.execute('UPDATE coding_handles SET verified_handle = ?, challenge_key = NULL WHERE user_id = ?', ['mohan_cf', ids.STU002]);
    const startXp = await xpOf('STU002');
    // Watermelon solved now; the long words problem was solved a week before it was added.
    submissions.set('mohan_cf', [sent(4, 'A', 'WRONG_ANSWER'), sent(4, 'A'), sent(71, 'A', 'OK', Date.now() - 7 * 86_400_000)]);
    await rest();
    const checked = await post(agents.STU002, '/api/practice/check');
    assert.equal(checked.status, 200, checked.text);
    assert.equal(checked.body.newlyEarned, 1);
    assert.deepEqual([item(checked.body, problems.melon).status, item(checked.body, problems.melon).earned], ['solved', 15]);
    assert.deepEqual([item(checked.body, problems.words).status, item(checked.body, problems.words).earned], ['solved', 0]);
    assert.equal(checked.body.xpEarned, 15);
    assert.equal(await xpOf('STU002'), startXp + 15);
    assert.equal((await post(agents.STU002, '/api/practice/check')).status, 409, 'not again within a minute');

    await rest();
    await post(agents.STU002, '/api/practice/check');
    assert.equal(await xpOf('STU002'), startXp + 15, 'never twice');

    // Solving it again after it was added does earn it.
    submissions.get('mohan_cf').unshift(sent(71, 'A'));
    await rest();
    const again = await post(agents.STU002, '/api/practice/check');
    assert.deepEqual([item(again.body, problems.words).earned, await xpOf('STU002')], [15, startXp + 30]);
  });

  test('removing a problem keeps the XP, and adding it again does not give it twice', async () => {
    const before = await xpOf('STU002');
    assert.equal((await remove(faculty, `/api/coding/problems/${problems.melon}`)).status, 204);
    assert.equal(await xpOf('STU002'), before);
    problems.melon = (await post(faculty, '/api/coding/problems', { url: 'codeforces.com/problemset/problem/4/A', title: 'Watermelon' })).body.id;
    await assign(problems.melon, { to: 'students', studentIds: [ids.STU002] });
    submissions.set('mohan_cf', [sent(4, 'A', 'OK', Date.now() + 2000)]);
    await rest();
    const res = await post(agents.STU002, '/api/practice/check');
    assert.equal(res.status, 200, res.text);
    assert.equal(await xpOf('STU002'), before);
  });

  test('the regular check finds solves, and stops quietly when the site is down', async () => {
    submissions.set('om_cf', [sent(4, 'A', 'OK', Date.now() + 2000)]);
    await assign(problems.melon, { to: 'students', studentIds: [ids.STU004] });
    down = true;
    assert.equal(await app.locals.checkCodeforces(), 0);
    down = false;
    assert.ok((await app.locals.checkCodeforces()) >= 1);
    assert.equal(item(await practice('STU004'), problems.melon).status, 'solved');
    assert.equal(await xpOf('STU004'), 15);
  });

  test('a solve cannot be claimed by hand on Codeforces', async () => {
    const res = await legacy('STU002', problems.words, { pictures: [png('cf')] });
    assert.equal(res.status, 409);
  });
});

describe('screenshot proof', () => {
  const leadDecide = (regId, userId, ok, reason, sentAt) => post(agents[regId], '/api/practice/team/decide', { problemId: problems.two, userId, ok, reason, sentAt });
  let firstShot;

  test('no new screenshots are taken: a problem with no tests is not open, and one with tests takes code only', async () => {
    for (const body of [{}, { code: 'print(1)' }, { pictures: [png('a')], note: 'Hash map', url: 'https://leetcode.com/problems/two-sum/' }]) {
      const res = await send('STU002', problems.two, body);
      assert.equal(res.status, 409, JSON.stringify(body).slice(0, 80));
      assert.match(res.body.message, /Not open for submitting yet/);
    }
    assert.equal((await send('STU003', problems.melon, { code: 'print(1)' })).status, 404, 'not assigned');
    assert.equal((await post(faculty, `/api/practice/problems/${problems.two}/solved`, { code: 'print(1)' })).status, 403);
    assert.equal(stored(), 0, 'nothing refused is kept');
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM coding_solves WHERE problem_id = ?', [problems.two]))[0][0].n, 0);
  });

  test('pictures are sent, replaced, and seen only by the sender, their lead and faculty', async () => {
    const res = await legacy('STU002', problems.two, { pictures: [png('first'), png('second')], note: 'Hash map' });
    assert.equal(res.status, 200, res.text);
    const mine = item(res.body, problems.two);
    assert.deepEqual([mine.status, mine.shots.length], ['waiting', 2]);
    assert.equal(stored(), 2);
    firstShot = mine.shots[0];
    for (const who of ['STU002', 'STU001']) {
      const seen = await agents[who].get(`/api/practice/shots/${firstShot}`);
      assert.deepEqual([seen.status, seen.headers['content-type']], [200, 'image/png'], who);
    }
    assert.equal((await faculty.get(`/api/coding/shots/${firstShot}`)).status, 200);
    assert.equal((await agents.STU003.get(`/api/practice/shots/${firstShot}`)).status, 404, 'a stranger');
    assert.equal((await agents.STU004.get(`/api/practice/shots/${firstShot}`)).status, 404, 'another team’s lead');
    assert.equal((await agents.STU002.get(`/api/coding/shots/${firstShot}`)).status, 403);
    assert.equal((await agents.STU002.get('/api/practice/shots/999999')).status, 404);
    assert.equal((await agents.STU002.get('/api/practice/team/review')).status, 403, 'not a lead');

    const again = await legacy('STU002', problems.two, { pictures: [png('third')] });
    assert.equal(item(again.body, problems.two).shots.length, 1);
    assert.equal(stored(), 1, 'the replaced files are gone');
    assert.equal((await agents.STU002.get(`/api/practice/shots/${firstShot}`)).status, 404);
  });

  test('a problem faculty assigned goes straight to faculty, with no lead step', async () => {
    assert.deepEqual((await leadReview('STU001')).items, []);
    assert.equal((await practice('STU001')).team.toCheck, 0);
    assert.equal((await faculty.get('/api/coding')).body.toCheck, 1);
    assert.deepEqual((await review()).items.map((row) => row.userId), [ids.STU002]);
    assert.equal((await leadDecide('STU001', ids.STU002, true)).status, 409);
    assert.equal((await leadDecide('STU001', ids.STU002, false, 'x')).status, 409);
    assert.equal(item(await practice('STU002'), problems.two).stage, 'faculty');
  });

  test('when the lead assigned it, the lead looks first and only faculty give the XP', async () => {
    // The same problem, this time given by the lead.
    await post(faculty, `/api/coding/problems/${problems.two}/unassign`, { studentIds: [ids.STU002] });
    assert.equal((await post(agents.STU001, '/api/practice/team/assign', { problemId: problems.two, studentIds: [ids.STU002] })).status, 200);
    const xp = await xpOf('STU002');

    assert.equal(item(await practice('STU002'), problems.two).stage, 'lead');
    assert.equal((await practice('STU001')).team.toCheck, 1);
    assert.equal((await faculty.get('/api/coding')).body.toCheck, 0, 'not waiting for faculty yet');
    assert.deepEqual((await review()).items, []);
    assert.deepEqual((await review('leads')).items.map((row) => row.userId), [ids.STU002]);
    const queue = await leadReview('STU001');
    assert.deepEqual(queue.items.map((row) => [row.userId, row.shots.length, row.team]), [[ids.STU002, 1, 'Orbit']]);
    assert.equal((await agents.STU001.get('/api/practice/team/review?view=leads')).status, 400, 'a faculty list');

    assert.equal((await leadDecide('STU004', ids.STU002, true)).status, 403, 'another team’s lead');
    assert.equal((await leadDecide('STU001', ids.STU002, false)).status, 400, 'sending back needs a reason');
    assert.equal((await leadDecide('STU001', ids.STU002, true, undefined, '2020-01-01T00:00:00.000Z')).status, 409, 'not what is there now');
    assert.equal((await leadDecide('STU001', ids.STU002, false, 'The result is cut off', queue.items[0].sentAt)).status, 200);
    const back = item(await practice('STU002'), problems.two);
    assert.deepEqual([back.status, back.stage, back.reason], ['rejected', null, 'The result is cut off']);
    assert.equal((await leadReview('STU001', 'rejected')).items.length, 1);

    await legacy('STU002', problems.two, { pictures: [png('whole')] });
    const sentAt = (await leadReview('STU001')).items[0].sentAt;
    assert.equal((await leadDecide('STU001', ids.STU002, true, undefined, sentAt)).status, 200);
    assert.equal(await xpOf('STU002'), xp, 'the lead gives no XP');
    const passed = item(await practice('STU002'), problems.two);
    assert.deepEqual([passed.status, passed.stage], ['waiting', 'faculty']);
    assert.deepEqual([(await leadReview('STU001')).items.length, (await leadReview('STU001', 'faculty')).items.length], [0, 1]);
    assert.equal((await practice('STU001')).team.toCheck, 0);
    assert.equal((await leadDecide('STU001', ids.STU002, true)).status, 409, 'already passed on');
    assert.equal((await leadDecide('STU001', ids.STU002, false, 'x')).status, 409, 'no longer with the lead');
    assert.equal((await faculty.get('/api/coding')).body.toCheck, 1);
    const [waiting] = (await review()).items;
    assert.deepEqual([waiting.userId, waiting.checkedBy], [ids.STU002, 'Test STU001']);
    assert.ok(waiting.checkedAt);

    assert.equal((await decide(problems.two, ids.STU002, { ok: true })).status, 204);
    const done = item(await practice('STU002'), problems.two);
    assert.deepEqual([done.status, done.earned, await xpOf('STU002')], ['solved', 15, xp + 15]);
    assert.equal((await legacy('STU002', problems.two, { pictures: [png('later')] })).status, 409);
    assert.equal(stored(), 1, 'a refused send leaves no file');
    const [row] = (await review('confirmed')).items;
    assert.deepEqual([row.userId, row.decidedBy, row.decidedByLead, row.checkedBy], [ids.STU002, 'Test FAC001', false, 'Test STU001']);
  });

  test('faculty undo takes the XP back, and then only faculty decide that one', async () => {
    const xp = await xpOf('STU002');
    assert.equal((await post(agents.STU001, `/api/coding/problems/${problems.two}/solves/${ids.STU002}/undo`)).status, 403);
    assert.equal((await undo(problems.two, ids.STU002)).status, 204);
    assert.deepEqual([item(await practice('STU002'), problems.two).status, await xpOf('STU002')], ['waiting', xp - 15]);
    assert.deepEqual((await leadReview('STU001')).items, []);
    assert.equal((await review()).items.length, 1);
    assert.equal((await leadDecide('STU001', ids.STU002, true)).status, 409);
    assert.equal((await undo(problems.two, ids.STU002)).status, 409);
    assert.equal((await decide(problems.two, ids.STU002, { ok: true })).status, 204);
    assert.equal(await xpOf('STU002'), xp);
    // An automatic Codeforces solve is not a person's decision to undo.
    assert.equal((await undo(problems.words, ids.STU002)).status, 409);
  });

  test('new pictures go back to the lead, faculty need not wait, and a team without a lead goes to faculty', async () => {
    await undo(problems.two, ids.STU002);
    await decide(problems.two, ids.STU002, { ok: false, reason: 'Again' });
    await legacy('STU002', problems.two, { pictures: [png('again')] });
    assert.equal(item(await practice('STU002'), problems.two).stage, 'lead', 'the earlier pass does not carry over');

    await db.execute('UPDATE teams SET lead_id = NULL WHERE id = ?', [orbit]);
    assert.equal(item(await practice('STU002'), problems.two).stage, 'faculty');
    assert.deepEqual([(await review()).items.length, (await review('leads')).items.length], [1, 0]);
    await db.execute('UPDATE teams SET lead_id = ? WHERE id = ?', [ids.STU001, orbit]);

    // Still with the lead, and faculty confirm it anyway.
    const xp = await xpOf('STU002');
    assert.equal((await decide(problems.two, ids.STU002, { ok: true })).status, 204);
    assert.equal(await xpOf('STU002'), xp + 15);
    assert.equal((await leadDecide('STU001', ids.STU002, true)).status, 409);
    assert.equal(stored(), 1);
  });

  test('a very same file from two students is flagged, and a lead is not told outside names', async () => {
    const source = 'a'.repeat(64);
    await legacy('STU001', problems.two, { pictures: [{ ...png('copied'), source }] });
    await legacy('STU004', problems.two, { pictures: [png('copied')] });
    await legacy('STU003', problems.two, { pictures: [{ ...png('shrunk differently'), source }] });
    const rows = (await review()).items;
    const same = (regId) => rows.find((row) => row.userId === ids[regId]).same.sort();
    assert.deepEqual(same('STU001'), ['Test STU003', 'Test STU004']);
    assert.deepEqual(same('STU004'), ['Test STU001']);
    assert.deepEqual(same('STU003'), ['Test STU001']);
    // STU004 leads Kestrel: its queue holds neither itself nor Orbit.
    assert.deepEqual((await leadReview('STU004')).items, []);
    assert.equal((await leadDecide('STU001', ids.STU001, true)).status, 403, 'not their own');
    assert.ok(!(await leadReview('STU001')).items.some((row) => row.userId === ids.STU001));
    // A lead sees a copy from outside the team without the name.
    await legacy('STU002', problems.two, { pictures: [png('copied')] });
    assert.equal((await legacy('STU002', problems.two, { pictures: [png('copied')] })).status, 409, 'already confirmed');
    await decide(problems.two, ids.STU001, { ok: false, reason: 'Copied' });
    await decide(problems.two, ids.STU003, { ok: false, reason: 'Copied' });
    await decide(problems.two, ids.STU004, { ok: true });
    await undo(problems.two, ids.STU002);
    await decide(problems.two, ids.STU002, { ok: false, reason: 'Send it again' });
    await legacy('STU002', problems.two, { pictures: [png('copied')] });
    const [seen] = (await leadReview('STU001')).items;
    assert.deepEqual(seen.same.sort(), ['Test STU001', 'another student']);
    await decide(problems.two, ids.STU002, { ok: true });
  });

  test('pictures are deleted 30 days after a decision, and a later copy is still noticed', async () => {
    const files = stored();
    assert.deepEqual(await app.locals.purgeShots(), { expired: 0, loose: 0 });
    const result = await app.locals.purgeShots(Date.now() + 31 * 86_400_000);
    assert.equal(result.expired, files, 'every one of these was decided');
    assert.equal(stored(), 0);
    const row = (await review('confirmed')).items.find((r) => r.userId === ids.STU004);
    assert.deepEqual([row.shots, row.deleted], [[], true]);
    assert.ok(row.same.includes('Test STU001'));
    assert.equal((await practice('STU004')).items.find((r) => r.id === problems.two).status, 'solved', 'the result stays');
  });

  test('problems from a file are checked first, then added in the file’s order', async () => {
    const upload = (rows, dryRun, agent = faculty) => post(agent, '/api/coding/problems/upload', { rows, dryRun });
    const rows = [
      { row: 2, url: 'https://leetcode.com/problems/valid-parentheses/', title: '' },
      { row: 3, url: '', title: 'Sum of digits', description: 'Read a number.\r\nPrint the sum of its digits.' },
      { row: 4, url: 'codeforces.com/problemset/problem/158/A', title: 'Next round' },
      { row: 5, url: 'leetcode.com/problems/two-sum', title: 'Already there' },
      { row: 6, url: 'https://www.leetcode.com/problems/valid-parentheses', title: 'Twice in the file' },
      { row: 7, url: '', title: 'No text', description: '' },
      { row: 8, url: 'javascript:alert(1)', title: 'Bad' },
      { row: 9, url: '', title: 'sum of DIGITS', description: 'x' },
    ];
    assert.equal((await upload(rows, true, agents.STU001)).status, 403);
    assert.equal((await upload([], true)).status, 400);
    assert.equal((await upload(Array.from({ length: 201 }, (_, i) => ({ row: i + 2, title: `P${i}`, description: 'x' })), true)).status, 400);
    const before = (await faculty.get('/api/coding')).body.problems.length;

    const checked = (await upload(rows, true)).body;
    assert.deepEqual(checked.ready.map((r) => [r.row, r.title, r.site, r.auto]),
      [[2, 'Valid parentheses', 'LeetCode', false], [3, 'Sum of digits', 'Written problem', false], [4, 'Next round', 'Codeforces', true]]);
    assert.deepEqual(checked.skipped.map((r) => r.row), [5, 6, 7, 8, 9]);
    assert.match(checked.skipped[0].reason, /already in your list/);
    assert.match(checked.skipped[1].reason, /same problem as row 2/);
    assert.equal((await faculty.get('/api/coding')).body.problems.length, before, 'a check adds nothing');

    const added = await upload(rows, false);
    assert.equal(added.body.created, 3, added.text);
    const list = (await faculty.get('/api/coding')).body.problems;
    assert.deepEqual(list.slice(0, 3).map((p) => p.title), ['Valid parentheses', 'Sum of digits', 'Next round']);
    assert.equal(list[1].description, 'Read a number.\nPrint the sum of its digits.');
    assert.equal(list[0].assigned, 0);
    assert.equal((await upload(rows, false)).body.created, 0, 'the same file again adds nothing');
    for (const problem of list.slice(0, 3)) await remove(faculty, `/api/coding/problems/${problem.id}`);
  });

  test('a Tests column in the file adds hidden test cases, read and checked on the server', async () => {
    assert.deepEqual(pairsIn('Input:\n10\nOutput:\nEven\n\nInput:\n\nOutput:\n  *\n ***'), {
      tests: [{ input: '10', output: 'Even' }, { input: '', output: '  *\n ***' }], error: null });
    assert.equal(pairsIn('Input: 1\nOutput: 1\n\nInput: 2').error, 'case 2: the output is missing');
    assert.equal(pairsIn('Input: 1\nOutput:\n').error, 'case 1: the output is missing');
    assert.equal(pairsIn('Output: 1').error, 'case 1: the input is missing');
    assert.equal(examplesIn('Input: 1\nInput: 2\nOutput: x').length, 1, 'a problem’s own text is read leniently');

    const upload = (rows, dryRun) => post(faculty, '/api/coding/problems/upload', { rows, dryRun });
    const description = 'Read a number and print Even or Odd.\n\nExample 1\nInput:\n7\nOutput:\nOdd';
    const rows = [
      { row: 2, title: 'Even or odd (file)', description, tests: 'Input:\n10\nOutput:\nEven\n\nInput:\n0\nOutput:\nEven\n\nInput:\n-3\nOutput:\nOdd' },
      { row: 3, title: 'Silent (file)', description: 'Print Big for a number over 9.\n\nExample 1\nInput:\n12\nOutput:\nBig', tests: 'Input:\n4\nOutput:\n(nothing is printed)' },
      { row: 4, title: 'Missing output (file)', description, tests: 'Input:\n10\nOutput:\nEven\n\nInput:\n5' },
      { row: 5, title: 'Missing input (file)', description, tests: 'Output:\nEven' },
      { row: 6, title: 'Not cases (file)', description, tests: 'just some words' },
      { row: 7, url: 'codeforces.com/problemset/problem/231/A', tests: 'Input:\n1\nOutput:\n1' },
      { row: 8, title: 'Too many (file)', description, tests: Array.from({ length: 20 }, (_, i) => `Input:\n${i}\nOutput:\n${i}`).join('\n\n') },
      { row: 9, title: 'No tests cell (file)', description },
    ];
    const checked = (await upload(rows, true)).body;
    assert.deepEqual(checked.ready.map((r) => [r.row, r.examples, r.hidden]), [[2, 1, 3], [3, 1, 1], [9, 0, 0]]);
    assert.deepEqual(checked.skipped.map((r) => r.row), [4, 5, 6, 7, 8]);
    assert.match(checked.skipped[0].reason, /^Tests, case 2: the output is missing/);
    assert.match(checked.skipped[1].reason, /^Tests, case 1: the input is missing/);
    assert.match(checked.skipped[2].reason, /Input: and Output: lines/);
    assert.match(checked.skipped[3].reason, /Codeforces problems are checked on Codeforces/);
    assert.match(checked.skipped[4].reason, /at most 20/);

    assert.equal((await upload(rows, false)).body.created, 3);
    const stored = async (title) => {
      const [[row]] = await db.query('SELECT id, tests FROM coding_problems WHERE title = ?', [title]);
      return { id: row.id, tests: typeof row.tests === 'string' ? JSON.parse(row.tests) : row.tests };
    };
    const even = await stored('Even or odd (file)');
    assert.deepEqual(even.tests, [
      { input: '7', output: 'Odd', example: true }, { input: '10', output: 'Even', example: false },
      { input: '0', output: 'Even', example: false }, { input: '-3', output: 'Odd', example: false },
    ]);
    assert.equal((await stored('Silent (file)')).tests[1].output, '(nothing is printed)');
    assert.equal((await stored('No tests cell (file)')).tests, null, 'no Tests cell, no stored cases: the examples in the text are used');

    // A student is shown the example and told how many tests there are, never the hidden ones.
    await assign(even.id, { to: 'students', studentIds: [ids.STU001] });
    const seen = item(await practice('STU001'), even.id);
    assert.equal(seen.testCount, 4);
    assert.deepEqual(seen.examples, [{ input: '7', output: 'Odd' }]);
    assert.ok(!JSON.stringify(seen).includes('-3'));
    for (const title of ['Even or odd (file)', 'Silent (file)', 'No tests cell (file)']) await remove(faculty, `/api/coding/problems/${(await stored(title)).id}`);
  });

  test('problems are kept under topics; new ones reach those who have the topic', async () => {
    const make = async (body) => {
      const res = await post(faculty, '/api/coding/problems', body);
      assert.equal(res.status, 201, res.text);
      return res.body;
    };
    assert.equal((await post(agents.STU001, '/api/coding/topics', { name: 'Loops' })).status, 403);
    assert.equal((await post(faculty, '/api/coding/topics', { name: '  ' })).status, 400);
    const loops = (await post(faculty, '/api/coding/topics', { name: 'Loops' })).body;
    assert.equal((await post(faculty, '/api/coding/topics', { name: 'loops' })).status, 409);
    assert.equal((await post(faculty, `/api/coding/topics/${loops.id}/assign`, { to: 'everyone' })).status, 400, 'nothing in it yet');
    assert.equal((await post(faculty, '/api/coding/problems', { title: 'x', description: 'y', topicId: 999999 })).status, 400);

    const first = await make({ title: 'Count to ten', description: 'Print 1 to 10.', topicId: loops.id });
    assert.deepEqual([first.topic, first.topicId, first.given], ['Loops', loops.id, 0]);
    const given = (await post(faculty, `/api/coding/topics/${loops.id}/assign`, { to: 'students', studentIds: [ids.STU002, ids.STU003] })).body;
    assert.deepEqual(given, { added: 2, students: 2, problems: 1 });
    assert.equal((await post(agents.STU001, `/api/coding/topics/${loops.id}/assign`, { to: 'everyone' })).status, 403);

    // Added later: only with the box ticked does it reach those who have the topic.
    const quiet = await make({ title: 'Sum to ten', description: 'Add 1 to 10.', topicId: loops.id, giveToTopic: false });
    const shared = await make({ title: 'Even numbers', description: 'Print even numbers.', topicId: loops.id, giveToTopic: true });
    assert.deepEqual([quiet.given, shared.given], [0, 2]);
    const mine = (await practice('STU002')).items;
    const row = mine.find((r) => r.id === shared.id);
    assert.deepEqual([row.topic, row.isNew, row.from], ['Loops', true, 'Test FAC001']);
    assert.equal(mine.some((r) => r.id === quiet.id), false);
    assert.equal((await practice('STU004')).items.some((r) => r.id === shared.id), false);

    // No longer new once something is sent, or after a week.
    assert.equal((await legacy('STU002', shared.id, { pictures: [png('even')] })).status, 200);
    assert.equal(item(await practice('STU002'), shared.id).isNew, false);
    await db.execute('UPDATE coding_assignments SET created_at = UTC_TIMESTAMP() - INTERVAL 8 DAY WHERE problem_id = ?', [first.id]);
    assert.equal(item(await practice('STU002'), first.id).isNew, false);

    const rows = [{ row: 2, title: 'From file', description: 'Do it' }, { row: 3, title: 'Count to ten', description: 'again' }];
    const checked = (await post(faculty, '/api/coding/problems/upload', { rows, topicId: loops.id, giveToTopic: true, dryRun: true })).body;
    assert.match(checked.skipped[0].reason, /Open it there to move it/);
    assert.equal((await post(faculty, '/api/coding/problems/upload', { rows, topicId: loops.id, giveToTopic: true })).body.created, 1);
    const list = (await faculty.get('/api/coding')).body;
    assert.deepEqual(list.topics, [{ id: loops.id, name: 'Loops', students: 2 }]);
    const uploaded = list.problems.find((p) => p.title === 'From file');
    assert.deepEqual([uploaded.topicId, uploaded.assigned, uploaded.assignedTo], [loops.id, 2, 'assigned to students of its topic']);

    // Moving, renaming and removing.
    assert.equal((await patch(faculty, `/api/coding/problems/${quiet.id}`, { title: 'Sum to ten', topicId: null })).body.topicId, null);
    assert.equal((await patch(faculty, `/api/coding/problems/${quiet.id}`, { title: 'Sum to ten' })).body.topicId, null, 'left as it is');
    assert.equal((await patch(faculty, `/api/coding/problems/${quiet.id}`, { title: 'Sum to ten', topicId: loops.id })).body.topic, 'Loops');
    assert.equal((await patch(faculty, `/api/coding/topics/${loops.id}`, { name: 'For loops' })).body.name, 'For loops');
    assert.equal((await remove(agents.STU001, `/api/coding/topics/${loops.id}`)).status, 403);
    assert.equal((await remove(faculty, `/api/coding/topics/${loops.id}`)).status, 204);
    assert.equal((await remove(faculty, `/api/coding/topics/${loops.id}`)).status, 404);
    const after = item(await practice('STU002'), first.id);
    assert.deepEqual([after.topicId, after.topic, after.status], [null, null, 'open'], 'the problem stays with the student');
    for (const problem of (await faculty.get('/api/coding')).body.problems.filter((p) => ['Count to ten', 'Sum to ten', 'Even numbers', 'From file'].includes(p.title))) {
      await remove(faculty, `/api/coding/problems/${problem.id}`);
    }
    await app.locals.purgeShots(Date.now() + 2 * 3_600_000);
  });

  test('work sent after its deadline waits as late work until faculty approve it', async () => {
    const made = (await post(faculty, '/api/coding/problems', { title: 'Deadline task', description: 'Do it' })).body;
    const lateList = async (view = 'waiting') => (await faculty.get(`/api/coding/review?late=1&view=${view}`)).body;
    const move = (body, agent = faculty) => post(agent, `/api/coding/problems/${made.id}/deadline`, body);
    // STU002 gets it from the lead, so on time it would go to the lead first.
    await post(agents.STU001, '/api/practice/team/assign', { problemId: made.id, studentIds: [ids.STU002], due: '2020-01-02' });
    const third = await assign(made.id, { to: 'students', studentIds: [ids.STU003], due: '2099-01-01' });
    assert.equal(third.status, 200, third.text);
    assert.equal((await move({ due: '2020-01-01' }, agents.STU001)).status, 403);
    for (const body of [{}, { due: '1 Jan' }, { due: '2020-01-01', studentIds: [] }]) assert.equal((await move(body)).status, 400, JSON.stringify(body));

    const mine = item(await practice('STU002'), made.id);
    assert.deepEqual([mine.due, mine.overdue, mine.late], ['2020-01-02', true, false]);
    const xp = await xpOf('STU002');
    assert.equal((await legacy('STU002', made.id, { pictures: [png('after time')] })).status, 200);
    assert.equal((await legacy('STU003', made.id, { pictures: [png('in time')] })).status, 200);
    const sentLate = item(await practice('STU002'), made.id);
    assert.deepEqual([sentLate.status, sentLate.stage, sentLate.late, sentLate.overdue], ['waiting', 'late', true, false]);
    assert.equal(item(await practice('STU003'), made.id).stage, 'faculty');

    // Late work is only in the late list: not with the lead, nor among the ordinary screenshots.
    assert.equal((await leadReview('STU001')).items.some((row) => row.problemId === made.id), false);
    assert.equal((await post(agents.STU001, '/api/practice/team/decide', { problemId: made.id, userId: ids.STU002, ok: true })).status, 409);
    assert.deepEqual((await review()).items.filter((row) => row.problemId === made.id).map((row) => row.userId), [ids.STU003]);
    const [row] = (await lateList()).items;
    assert.deepEqual([row.userId, row.late, row.due], [ids.STU002, true, '2020-01-02']);
    const board = (await faculty.get('/api/coding')).body;
    assert.equal(board.late, 1);
    const listed = board.problems.find((p) => p.id === made.id);
    assert.deepEqual([listed.due, listed.datesVary, listed.overdue], [null, true, 0]);
    assert.equal(await xpOf('STU002'), xp, 'no XP without approval');

    // A lead cannot push a faculty deadline further out.
    await post(agents.STU001, '/api/practice/team/assign', { problemId: made.id, studentIds: [ids.STU002], due: '2020-01-03' });
    assert.equal(item(await practice('STU002'), made.id).due, '2020-01-03', 'their own lead date moves');
    await assign(made.id, { to: 'students', studentIds: [ids.STU001], due: '2030-05-05' });
    await post(agents.STU001, '/api/practice/team/assign', { problemId: made.id, studentIds: [ids.STU001], due: '2099-01-01' });
    assert.equal(item(await practice('STU001'), made.id).due, '2030-05-05');

    // Approving gives the XP, and the record stays among the late work.
    assert.equal((await decide(made.id, ids.STU002, { ok: true })).status, 204);
    assert.equal(await xpOf('STU002'), xp + 15);
    assert.deepEqual((await lateList('confirmed')).items.map((r) => r.userId), [ids.STU002]);
    assert.equal((await review('confirmed')).items.some((r) => r.problemId === made.id), false);
    const status = (await faculty.get(`/api/coding/problems/${made.id}`)).body.students.find((s) => s.id === ids.STU002);
    assert.deepEqual([status.status, status.late, status.team], ['solved', true, 'Orbit']);

    // Moving the deadline: waiting work that is now in time leaves the late list; work in time never joins it.
    await undo(made.id, ids.STU002);
    assert.equal((await lateList()).items.length, 1);
    assert.deepEqual((await move({ due: '2099-12-31', studentIds: [ids.STU002] })).body, { changed: 1 });
    assert.equal((await lateList()).items.length, 0);
    await move({ due: '2020-01-01' });
    assert.equal((await lateList()).items.length, 0);
    assert.equal(item(await practice('STU003'), made.id).late, false);
    assert.equal((await move({ due: null })).body.changed, 3);
    assert.equal((await faculty.get('/api/coding')).body.problems.find((p) => p.id === made.id).due, null);
    await remove(faculty, `/api/coding/problems/${made.id}`);
    await app.locals.purgeShots(Date.now() + 2 * 3_600_000);
  });

  test('a Codeforces solve after the deadline waits for approval too', async () => {
    const made = (await post(faculty, '/api/coding/problems', { url: 'codeforces.com/problemset/problem/158/A', title: 'Next round' })).body;
    await assign(made.id, { to: 'students', studentIds: [ids.STU002], due: '2020-01-01' });
    // Connected directly: proving the name is tested elsewhere.
    await db.execute("INSERT INTO coding_handles (user_id, handle, verified_handle) VALUES (?, 'late_one', 'late_one') ON DUPLICATE KEY UPDATE handle = 'late_one', verified_handle = 'late_one', checked_at = NULL", [ids.STU002]);
    submissions.set('late_one', [sent(158, 'A', 'OK', Date.now() + 2000)]);
    const xp = await xpOf('STU002');
    await app.locals.checkCodeforces();
    const mine = item(await practice('STU002'), made.id);
    assert.deepEqual([mine.status, mine.stage, mine.earned], ['waiting', 'late', 0]);
    assert.equal(await xpOf('STU002'), xp);
    const [row] = (await faculty.get('/api/coding/review?late=1&view=waiting')).body.items;
    assert.deepEqual([row.userId, row.auto, row.shots], [ids.STU002, true, []]);
    assert.equal((await decide(made.id, ids.STU002, { ok: false, reason: 'Too late' })).status, 204);
    await rest();
    await app.locals.checkCodeforces();
    assert.equal(item(await practice('STU002'), made.id).status, 'rejected', 'a no stays a no');
    // Faculty give more time: the solve now counts.
    await post(faculty, `/api/coding/problems/${made.id}/deadline`, { due: '2099-01-01' });
    await rest();
    await app.locals.checkCodeforces();
    assert.deepEqual([item(await practice('STU002'), made.id).status, await xpOf('STU002')], ['solved', xp + 15]);
    // Counted by itself after all, so nothing says a person decided it.
    assert.equal(item(await practice('STU002'), made.id).reason, null);
    for (const view of ['confirmed', 'rejected']) assert.equal((await review(view)).items.some((r) => r.problemId === made.id), false, view);

    // "Check now" says that a late one is waiting.
    const other = (await post(faculty, '/api/coding/problems', { url: 'codeforces.com/problemset/problem/50/A', title: 'Domino piling' })).body;
    await assign(other.id, { to: 'students', studentIds: [ids.STU002], due: '2020-01-01' });
    submissions.set('late_one', [sent(50, 'A', 'OK', Date.now() + 2000)]);
    await rest();
    const checked = (await post(agents.STU002, '/api/practice/check')).body;
    assert.deepEqual([checked.newlyEarned, checked.newlyLate], [0, 1]);
    // Sent back, then approved after all.
    const before = await xpOf('STU002');
    assert.equal((await decide(other.id, ids.STU002, { ok: false, reason: 'Late' })).status, 204);
    assert.equal((await decide(other.id, ids.STU002, { ok: false, reason: 'Again' })).status, 409, 'only approving reopens it');
    assert.equal((await post(agents.STU001, '/api/practice/team/decide', { problemId: other.id, userId: ids.STU002, ok: true })).status, 409);
    assert.equal((await decide(other.id, ids.STU002, { ok: true })).status, 204);
    assert.deepEqual([item(await practice('STU002'), other.id).status, await xpOf('STU002')], ['solved', before + 15]);
    assert.equal((await faculty.get('/api/coding/review?late=1&view=confirmed')).body.items.some((r) => r.problemId === other.id), true);
    await remove(faculty, `/api/coding/problems/${other.id}`);
    await remove(faculty, `/api/coding/problems/${made.id}`);
    await db.execute('DELETE FROM coding_handles WHERE user_id = ?', [ids.STU002]);
  });

  test('late work can be given a later deadline, one at a time or many at once', async () => {
    const make = async (title) => (await post(faculty, '/api/coding/problems', { title, description: 'Do it' })).body;
    const [one, two] = [await make('Extend one'), await make('Extend two')];
    for (const made of [one, two]) await assign(made.id, { to: 'students', studentIds: [ids.STU002, ids.STU003], due: '2020-01-01' });
    for (const regId of ['STU002', 'STU003']) {
      for (const made of [one, two]) assert.equal((await legacy(regId, made.id, { pictures: [png(`${regId}${made.id}`)] })).status, 200);
    }
    const lateList = async () => (await faculty.get('/api/coding/review?late=1&view=waiting')).body.items.filter((r) => [one.id, two.id].includes(r.problemId));
    assert.equal((await lateList()).length, 4);
    const extend = (body, agent = faculty) => post(agent, '/api/coding/deadlines', body);
    const items = [{ problemId: one.id, userId: ids.STU002 }, { problemId: two.id, userId: ids.STU002 }, { problemId: two.id, userId: ids.STU003 }];
    assert.equal((await extend({ due: '2099-01-01', items }, agents.STU001)).status, 403);
    for (const body of [{ items }, { due: '2020-01-02', items }, { due: '2099-01-01', items: [] }, { due: '2099-01-01', items: [{ problemId: 'x' }] }]) {
      assert.equal((await extend(body)).status, 400, JSON.stringify(body));
    }
    assert.deepEqual((await extend({ due: '2099-01-01', items })).body, { changed: 3 });
    const left = await lateList();
    assert.deepEqual(left.map((r) => [r.problemId, r.userId]), [[one.id, ids.STU003]]);
    assert.deepEqual((await review()).items.filter((r) => [one.id, two.id].includes(r.problemId)).length, 3, 'now checked as usual');
    assert.equal(item(await practice('STU002'), two.id).due, '2099-01-01');
    assert.equal(item(await practice('STU003'), one.id).due, '2020-01-01', 'others keep their date');
    for (const made of [one, two]) await remove(faculty, `/api/coding/problems/${made.id}`);
    await app.locals.purgeShots(Date.now() + 2 * 3_600_000);
  });

  test('the review lists can be searched and narrowed, and carry the problem itself', async () => {
    const topic = (await post(faculty, '/api/coding/topics', { name: 'Filter topic' })).body;
    const made = (await post(faculty, '/api/coding/problems', { title: 'Filter Alpha', description: 'Print 1', topicId: topic.id })).body;
    await assign(made.id, { to: 'students', studentIds: [ids.STU002, ids.STU003] });
    for (const regId of ['STU002', 'STU003']) assert.equal((await legacy(regId, made.id, { pictures: [png('filter copy')] })).status, 200);
    const list = async (query) => {
      const res = await faculty.get(`/api/coding/review?view=waiting&${query}`);
      assert.equal(res.status, 200, query);
      return res.body;
    };
    const mine = (body) => body.items.filter((r) => r.problemId === made.id).map((r) => r.regId).sort();

    const found = await list('q=filter%20alp');
    assert.deepEqual([mine(found), found.counts.waiting], [['STU002', 'STU003'], 2], 'by problem title, counted when narrowed');
    assert.deepEqual(mine(await list('q=stu003')), ['STU003'], 'by reg ID');
    assert.deepEqual(mine(await list('q=%25')), [], 'a % is only a %');
    assert.deepEqual(mine(await list(`topic=${topic.id}`)), ['STU002', 'STU003']);
    assert.deepEqual(mine(await list('topic=0')), [], 'no topic');
    assert.deepEqual(mine(await list(`team=${orbit}`)), ['STU002'], 'only Orbit');
    assert.deepEqual(mine(await list('same=1&days=1')), ['STU002', 'STU003'], 'both sent the very same file today');
    const row = found.items.find((r) => r.problemId === made.id);
    assert.deepEqual([row.description, row.topic, row.topicId], ['Print 1', 'Filter topic', topic.id]);
    assert.ok(found.topics.some((t) => t.id === topic.id) && found.teams.some((t) => t.id === orbit));
    for (const bad of ['days=5', 'topic=x', 'team=-1', 'page=0', 'page=x', 'group=colour', 'group=student&open=-1']) {
      assert.equal((await faculty.get(`/api/coding/review?view=waiting&${bad}`)).status, 400, bad);
    }

    // Pages: past the end gives the last.
    const far = await list('q=filter%20alp&page=99');
    assert.deepEqual([far.page, far.pages, far.total, far.size, mine(far)], [1, 1, 2, 24, ['STU002', 'STU003']]);
    // Groups: names and counts for all, cards for the open one only (the first when none is asked for).
    const byProblem = await list('q=filter%20alp&group=problem');
    assert.deepEqual(byProblem.groups.map((g) => [g.key, g.title, g.topic, g.count, g.flagged]), [[made.id, 'Filter Alpha', 'Filter topic', 2, 2]]);
    assert.deepEqual([byProblem.open, mine(byProblem), byProblem.total], [made.id, ['STU002', 'STU003'], 2]);
    const byStudent = await list(`q=filter%20alp&group=student&open=${ids.STU003}`);
    assert.deepEqual([byStudent.groups.map((g) => g.title.split(' · ')[1]).sort(), byStudent.open, mine(byStudent)], [['STU002', 'STU003'], ids.STU003, ['STU003']]);
    assert.deepEqual(mine(await list(`q=filter%20alp&group=team&open=${orbit}`)), ['STU002']);
    const closed = await list('q=filter%20alp&group=topic&open=none');
    assert.deepEqual([closed.groups.map((g) => [g.key, g.count]), closed.open, closed.items], [[[topic.id, 2]], null, []]);
    assert.deepEqual(mine(await list('q=filter%20alp&group=topic&open=999999')), ['STU002', 'STU003'], 'a group gone gives the first');
    const lead = await agents.STU001.get('/api/practice/team/review?view=waiting&q=filter');
    assert.deepEqual([lead.status, lead.body.teams], [200, []], 'a lead is not shown every team');

    await remove(faculty, `/api/coding/problems/${made.id}`);
    await remove(faculty, `/api/coding/topics/${topic.id}`);
    await app.locals.purgeShots(Date.now() + 2 * 3_600_000);
  });

  test('several teams can be given a problem or a topic at once, with one deadline', async () => {
    const made = (await post(faculty, '/api/coding/problems', { title: 'For two teams', description: 'Do it' })).body;
    const [[kestrel]] = await db.query("SELECT id FROM teams WHERE name = 'Kestrel'");
    assert.equal((await assign(made.id, { to: 'teams', teamIds: [] })).status, 400);
    assert.equal((await assign(made.id, { to: 'teams', teamIds: [999999] })).status, 404);
    assert.deepEqual((await assign(made.id, { to: 'teams', teamIds: [orbit, kestrel.id], due: '2030-01-01' })).body, { added: 3, total: 3 });
    const listed = (await faculty.get('/api/coding')).body.problems.find((p) => p.id === made.id);
    assert.deepEqual([listed.assignedTo, listed.due], ['assigned to Kestrel, Orbit', '2030-01-01']);
    const topic = (await post(faculty, '/api/coding/topics', { name: 'Teams topic' })).body;
    assert.equal((await post(faculty, `/api/coding/topics/${topic.id}/deadline`, { due: '2031-01-01' })).status, 400, 'nothing in it');
    await patch(faculty, `/api/coding/problems/${made.id}`, { title: 'For two teams', topicId: topic.id });
    assert.deepEqual((await post(faculty, `/api/coding/topics/${topic.id}/deadline`, { due: '2031-01-01' })).body, { changed: 3 });
    assert.equal(item(await practice('STU004'), made.id).due, '2031-01-01');
    await remove(faculty, `/api/coding/topics/${topic.id}`);
    await remove(faculty, `/api/coding/problems/${made.id}`);
  });

  test('a written problem has a description and no link', async () => {
    assert.equal((await post(faculty, '/api/coding/problems', { title: 'Even or odd' })).status, 400);
    assert.equal((await post(faculty, '/api/coding/problems', { description: 'Print it' })).status, 400);
    assert.equal((await post(agents.STU001, '/api/coding/problems', { title: 'x', description: 'y' })).status, 403);
    const made = await post(faculty, '/api/coding/problems', { title: 'Even or odd', description: 'Read a number.\r\nPrint Even or Odd.' });
    assert.equal(made.status, 201, made.text);
    assert.deepEqual([made.body.url, made.body.written, made.body.platform, made.body.description], [null, true, 'Written problem', 'Read a number.\nPrint Even or Odd.']);
    assert.equal((await patch(faculty, `/api/coding/problems/${made.body.id}`, { title: 'Even or odd', description: '' })).status, 400);
    assert.equal((await patch(faculty, `/api/coding/problems/${made.body.id}`, { title: 'Parity' })).body.description, 'Read a number.\nPrint Even or Odd.');
    await assign(made.body.id, { to: 'students', studentIds: [ids.STU002] });
    assert.equal(item(await practice('STU002'), made.body.id).description, 'Read a number.\nPrint Even or Odd.');
    const xp = await xpOf('STU002');
    assert.equal((await legacy('STU002', made.body.id, { pictures: [png('parity')] })).status, 200);
    await decide(made.body.id, ids.STU002, { ok: true });
    assert.equal(await xpOf('STU002'), xp + 15);
    // Removing it keeps the XP, and its file is cleared away.
    assert.equal((await remove(faculty, `/api/coding/problems/${made.body.id}`)).status, 204);
    assert.equal(await xpOf('STU002'), xp + 15);
    assert.equal(stored(), 1);
    assert.equal((await app.locals.purgeShots(Date.now() + 2 * 3_600_000)).loose, 1);
    assert.equal(stored(), 0);
  });

  test('a team topic can carry problems, which go to its learners', async () => {
    const made = await post(agents.STU001, `/api/workspace/${orbit}/topics`, { title: 'Hash maps', learnerIds: [ids.STU002], problemIds: [problems.two] });
    assert.equal(made.status, 201, made.text);
    const [topic] = made.body.topics;
    assert.deepEqual(topic.problems.map((p) => [p.title, p.solved, p.of]), [['Two sum', 1, 1]]);
    assert.equal(topic.problems[0].xp, 15);
    assert.equal(made.body.bank.length, 3);
    assert.equal((await agents.STU002.get('/api/my-team')).body.bank.length, 0, 'members do not get the whole list');
    assert.equal((await agents.STU002.get('/api/my-team')).body.topics[0].problems[0].mine, 'solved');
    assert.equal((await post(agents.STU001, `/api/workspace/${orbit}/topics`, { title: 'x', learnerIds: [ids.STU002], problemIds: [999999] })).status, 400);
    assert.equal((await faculty.get(`/api/coding/problems/${problems.two}`)).body.students.length, 4);
    assert.deepEqual((await post(faculty, `/api/coding/problems/${problems.two}/unassign`, { all: true })).body, { removed: 4 });
    assert.deepEqual((await practice('STU001')).items.filter((row) => row.id === problems.two), []);
  });
});

describe('the auto-check and custom XP', () => {
  const settings = (body) => faculty.put('/api/settings').set('X-Quiz-App', '1').send(body);
  const EVEN_ODD = 'print("Riya Kulkarni")\nprint("22CS045")\nn = int(input())\nif n % 2 == 0:\n    print("Even")\nelse:\n    print("Odd")';

  test('tests come from the faculty, or from the examples in a written problem', () => {
    assert.deepEqual(examplesIn('Read a number.\n\nExample\nInput: 7\nOutput: Odd\n\nSample Input 2:\n4\nSample Output 2:\nEven'),
      [{ input: '7', output: 'Odd' }, { input: '4', output: 'Even' }]);
    assert.deepEqual(examplesIn('Output: lonely'), [], 'an output with no input');
    assert.deepEqual(testsOf({ platform: 'own', tests: null, description: 'Input: 1\nOutput: 2' }), [{ input: '1', output: '2' }]);
    assert.deepEqual(testsOf({ platform: 'leetcode', tests: null, description: 'Input: 1\nOutput: 2' }), [], 'a site problem needs its own');
    assert.deepEqual(testsOf({ platform: 'leetcode', tests: '[{"input":"3","output":"9"}]' }), [{ input: '3', output: '9' }]);
    assert.equal(readTests([]), null);
    assert.throws(() => readTests([{ input: '1', output: '' }]), /needs its output/);
    assert.throws(() => readTests(Array.from({ length: 21 }, () => ({ input: '', output: '1' }))), /at most 20/);
  });

  test('only the last printed lines count, and an error is not a pass', () => {
    const tests = [{ input: '7', output: 'Odd' }, { input: '4', output: 'Even' }];
    assert.equal(judge([{ out: 'Riya\n22CS045\nOdd\n' }, { out: 'Riya\n22CS045\nEven  \n' }], tests).result, 'pass');
    assert.deepEqual(Object.values(judge([{ out: 'Odd\n' }, { out: 'Odd\n' }], tests)).slice(0, 2), ['fail', '1 of 2 tests passed']);
    assert.equal(judge([{ out: '', error: 'SyntaxError: invalid syntax' }, { out: '', error: 'SyntaxError: invalid syntax' }], tests).result, 'error');
  });

  test('patterns keep the spaces that shape them, and blank lines never decide', () => {
    const pyramid = '  *\n ***\n*****';
    const [kept] = readTests([{ input: '3', output: `\n${pyramid}  \n\n` }]);
    assert.equal(kept.output.replace(/[ ]+$/gm, ''), pyramid);
    assert.equal(examplesIn(`Input:\n3\nOutput:\n${pyramid}`)[0].output, pyramid);
    const result = (out, output = pyramid) => judge([{ out }], [{ input: '3', output }]).result;
    assert.equal(result(`${pyramid}\n`), 'pass');
    assert.equal(result(`Riya\n22CS045\n${pyramid}\n`), 'pass', 'with a name first');
    assert.equal(result('*\n ***\n*****\n'), 'fail', 'the first line lost its spaces');
    assert.equal(result('a\n\nb\n', 'a\n\nb'), 'pass', 'a blank line in the answer');
    assert.equal(result('a\nb\n', 'a\n\nb'), 'pass');
  });

  test('"(nothing is printed)" means no answer is printed, not those words', () => {
    const tests = [{ input: '42', output: 'Lucky number' }, { input: '14', output: '(nothing is printed)' }];
    const result = (first, second) => judge([{ out: first }, { out: second }], tests).result;
    assert.equal(result('Lucky number\n', ''), 'pass', 'silent code is right');
    assert.equal(result('Riya\n22CS045\nLucky number\n', 'Riya\n22CS045\n'), 'pass', 'a name and roll number may come first');
    assert.equal(result('Riya\n22CS045\nLucky number\n', ''), 'pass', 'a name printed only with the answer');
    assert.equal(result('Lucky number\n', 'Lucky number\n'), 'fail', 'printing it every time');
    assert.equal(result('Lucky number\nLucky number\n', 'Lucky number\n'), 'fail', 'the answer is not a heading');
    assert.equal(result('Lucky number\n', 'Not lucky\n'), 'fail', 'nothing else is expected either');
    assert.equal(result('Lucky number\n', '(nothing is printed)\n'), 'fail');
    const silent = judge([{ out: '' }, { out: '' }], tests);
    assert.equal(silent.result, 'fail');
    assert.deepEqual(silent.detail[1], { input: '14', want: '(nothing is printed)', got: '(nothing is printed)', ok: true });
    assert.equal(judge([{ out: 'Lucky number\n' }, { out: '', error: 'ValueError' }], tests).result, 'fail');
  });

  test('the added test cases only fill problems that have none, and each set can be judged', async () => {
    const sql = readFileSync(new URL('../src/db/migrations/018_hidden_tests.sql', import.meta.url), 'utf8').replace(/^--.*\n/gm, '');
    const statements = sql.split(/;\r?\n/).map((part) => part.trim()).filter(Boolean);
    assert.equal(statements.length, 80);
    const guarded = /^UPDATE coding_problems SET tests = ('.*')\r?\n {2}WHERE platform = 'own' AND problem_key = 'own:[0-9a-f]{24}' AND tests IS NULL AND SHA2\(description, 256\) = '[0-9a-f]{64}'$/;
    // MD5() is gone from newer MySQL; SHA2 must hash the text as Node does, so the guards match.
    const text = 'Read a number. If it is ≥ 3, print "Yes".\n\nUse only if.';
    const [[{ hash }]] = await db.query('SELECT SHA2(?, 256) AS hash', [text]);
    assert.equal(hash, createHash('sha256').update(text, 'utf8').digest('hex'));
    for (const statement of statements) {
      assert.match(statement, guarded);
      const [[row]] = await db.query(`SELECT ${statement.match(guarded)[1]} AS tests`);
      const tests = readTests(JSON.parse(row.tests));
      assert.ok(tests.some((t) => t.example) && tests.filter((t) => !t.example).length >= 3);
    }
  });

  test('what a Python course writes runs as it does in Python', async () => {
    const run = (code, ...inputs) => runPython(code, inputs.length ? inputs : ['']);
    const outs = async (code, ...inputs) => (await run(code, ...inputs)).map((r) => r.error ?? r.out);
    assert.deepEqual(await outs('for i in range(int(input())):\n    print(i, end=" ")', '3', '2'), ['0 1 2 ', '0 1 '], 'no newline at the end');
    assert.deepEqual(await outs('import sys\nsys.stdout.write("done")'), ['done']);
    assert.deepEqual(await outs('t = 0\nwhile True:\n    try:\n        t += int(input())\n    except EOFError:\n        break\nprint(t)', '1\n2\n3'), ['6\n']);
    assert.deepEqual(await outs('a = input()\nb = input()\nprint(len(a), b)', '\nx'), ['0 x\n'], 'an empty line is a line');
    assert.deepEqual(await outs('x = input()\ny = input()', 'one'), ['Line 2: EOFError: EOF when reading a line']);
    assert.deepEqual(await outs('print(input())', 'a\nleft', 'b'), ['a\n', 'b\n'], 'unread input stays in its own test');
    assert.deepEqual(await outs('with open("log.txt", "a") as f:\n    f.write(input() + "\\n")\nprint(len(open("log.txt").readlines()))', 'a', 'b'), ['1\n', '1\n'], 'each test has no files yet');
    assert.deepEqual(await outs('open("helper.py", "w").write("N = " + input())\nimport importlib\nimportlib.invalidate_caches()\nimport helper\nprint(helper.N)', '1', '2'), ['1\n', '2\n']);
    assert.deepEqual(await outs('print("a")\nexit()\nprint("b")', '', ''), ['a\n', 'a\n'], 'exit() is a normal end');
    assert.deepEqual(await outs('import sys\nprint("a")\nsys.exit(0)'), ['a\n']);
    assert.deepEqual(await outs('import sys\nsys.exit("boom")'), ['Line 2: SystemExit: boom']);
    assert.match((await run('import numpy'))[0].error, /^Line 1: ModuleNotFoundError/);
    assert.match((await run('def f():\n    return f()\nf()'))[0].error, /^Line 2: RecursionError/);
    assert.match((await run('if True\n    pass'))[0].error, /^Line 1: SyntaxError/);
    assert.match((await run('while True:\n    print("x" * 1000)'))[0].error, /Printed too much/);
  });

  test('"Run" in the browser sets Python up exactly as the checker does', () => {
    const harness = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n').match(/const HARNESS = String\.raw`([\s\S]*?)`;/)?.[1];
    const server = harness('../src/modules/coding/runner.mjs');
    assert.ok(server);
    assert.equal(harness('../../client/public/py-worker.js'), server);
  });

  test('a check made before the runner changed is not reused', () => {
    assert.notEqual(testsKey([{ input: '1', output: '1' }]), createHash('sha256').update(JSON.stringify([{ input: '1', output: '1' }])).digest('hex').slice(0, 16));
  });

  test('code alone is enough where it is run; students see only the tests marked as examples', async () => {
    const made = (await post(faculty, '/api/coding/problems', { title: 'Code only check', description: 'Print Even or Odd.',
      tests: [{ input: '7', output: 'Odd', example: true }, { input: '4', output: 'Even' }] })).body;
    assert.deepEqual(made.tests.map((t) => t.example), [true, false]);
    const plain = (await post(faculty, '/api/coding/problems', { title: 'No tests here', description: 'Anything.' })).body;
    await assign(made.id, { to: 'students', studentIds: [ids.STU003] });
    await assign(plain.id, { to: 'students', studentIds: [ids.STU003] });
    const mine = item(await practice('STU003'), made.id);
    assert.deepEqual(mine.examples, [{ input: '7', output: 'Odd' }], 'the hidden test is not sent');
    assert.match((await send('STU003', made.id, { pictures: [png('only a picture')] })).body.message, /Write your code/);
    assert.match((await send('STU003', plain.id, { code: EVEN_ODD })).body.message, /Not open for submitting yet/, 'a problem with no tests cannot be sent');
    const sent = await send('STU003', made.id, { code: EVEN_ODD, pictures: [png('ignored')] });
    assert.equal(sent.status, 200);
    const judged = item(sent.body, made.id);
    assert.deepEqual([judged.status, judged.tries, judged.result.kind], ['solved', 1, 'accepted'], 'judged before the answer comes back');
    assert.deepEqual(judged.result.tests, [{ ok: true, example: true, input: '7', want: 'Odd', got: 'Odd' }, { ok: true, example: false }], 'a hidden test shows only that it passed');
    const row = (await review('confirmed')).items.find((r) => r.problemId === made.id && r.regId === 'STU003');
    assert.deepEqual([row.shots, row.check.result, row.code, row.byCheck], [[], 'pass', EVEN_ODD, true], 'code only: no screenshot is kept');
  });

  test('older screenshot proofs, their notes and XP are left as they were when code is sent', async () => {
    const made = (await post(faculty, '/api/coding/problems', { title: 'Kept data check', description: 'Print Even or Odd.',
      tests: [{ input: '7', output: 'Odd', example: true }, { input: '4', output: 'Even' }] })).body;
    await assign(made.id, { to: 'students', studentIds: [ids.STU003, ids.STU004] });
    const shots = (id) => db.query('SELECT stored_name AS name FROM coding_shots WHERE problem_id = ? AND user_id = ?', [made.id, id]).then(([rows]) => rows);
    const solve = (id) => db.query('SELECT status, proof_url AS url, note FROM coding_solves WHERE problem_id = ? AND user_id = ?', [made.id, id]).then(([[row]]) => row);

    // Sent as a picture before: still waiting for faculty, so code cannot be sent over it.
    await legacy('STU003', made.id, { pictures: [png('old picture')], note: 'My note', url: 'https://example.com/mine' });
    assert.match((await send('STU003', made.id, { code: EVEN_ODD })).body.message, /waiting for your faculty/);
    // Sent back by faculty: the student sends code now, and the old picture, note and link stay on the row.
    await decide(made.id, ids.STU003, { ok: false, reason: 'Send it again' });
    const before = await shots(ids.STU003);
    assert.equal(before.length, 1);
    const xpBefore = await xpOf('STU003');
    assert.equal((await send('STU003', made.id, { code: EVEN_ODD })).status, 200);
    assert.deepEqual(await solve(ids.STU003), { status: 'solved', url: 'https://example.com/mine', note: 'My note' });
    assert.deepEqual(await shots(ids.STU003), before, 'the old picture row is kept');
    assert.ok(stored() >= 1);
    assert.equal(await xpOf('STU003'), xpBefore + 15);

    // Confirmed by faculty from a picture before: it stays confirmed, and sending code changes nothing and gives no more XP.
    await legacy('STU004', made.id, { pictures: [png('older picture')] });
    assert.equal((await decide(made.id, ids.STU004, { ok: true })).status, 204);
    const xpDone = await xpOf('STU004');
    const done = await solve(ids.STU004);
    assert.equal((await send('STU004', made.id, { code: EVEN_ODD })).status, 409);
    assert.deepEqual([await solve(ids.STU004), await xpOf('STU004')], [done, xpDone]);
  });

  test('Submit judges at once: every test passed gives the XP, anything else is sent back saying where', async () => {
    const made = (await post(faculty, '/api/coding/problems', { title: 'Even or odd check', description: 'Print Even or Odd.',
      tests: [{ input: '7', output: 'Odd', example: true }, { input: '4', output: 'Even' }, { input: '0', output: 'Even' }] })).body;
    assert.equal(made.tests.length, 3);
    assert.equal((await post(faculty, '/api/coding/problems', { title: 'Bad tests', description: 'x', tests: [{ input: '1' }] })).status, 400);
    await assign(made.id, { to: 'students', studentIds: [ids.STU003, ids.STU004] });
    const mine = item(await practice('STU003'), made.id);
    assert.deepEqual([mine.codeCheck, mine.tests, mine.result], [true, undefined, null], 'students see that it is checked, never the tests');

    // Wrong on a hidden test: sent back, nothing waits for faculty, and the hidden test is not shown.
    const wrong = item((await send('STU004', made.id, { code: EVEN_ODD.replace('% 2 == 0', '== 4'), pastes: 2, away: 3 })).body, made.id);
    assert.deepEqual([wrong.status, wrong.reason, wrong.result.kind, wrong.result.at], ['rejected', 'Wrong answer on hidden test 3', 'wrong', 3]);
    assert.deepEqual(wrong.result.tests[2], { ok: false, example: false });
    assert.equal((await review()).items.some((row) => row.problemId === made.id), false, 'nothing waits for faculty');
    const back = (await review('rejected')).items.find((row) => row.problemId === made.id && row.regId === 'STU004');
    assert.deepEqual([back.tries, back.pastes, back.away, back.check.tests[2].input], [1, 2, 3, '0'], 'faculty see the hints and the hidden test');

    // An error says the line; a loop that never ends is too slow; reaching outside Python finds nothing.
    const broke = item((await send('STU004', made.id, { code: 'n = int(input())\nprint(nope)' })).body, made.id);
    assert.deepEqual([broke.result.kind, broke.reason, broke.tries], ['error', 'Error on example test 1', 2]);
    assert.match(broke.result.tests[0].got, /Line 2: NameError/);
    assert.match(broke.result.tests[1].error, /Line 2: NameError/, 'a hidden test tells the error, not its input');
    assert.equal(item((await send('STU004', made.id, { code: 'while True:\n    pass' })).body, made.id).result.kind, 'slow');
    const escape = await send('STU004', made.id, { code: 'import sys\nsys.modules.pop("js", None)\nimport js\nprint(js.process)' });
    assert.equal(item(escape.body, made.id).result.tests[0].got, 'None', 'no process to reach');
    assert.equal((await send('STU004', made.id, { code: 'x'.repeat(20001) })).status, 400);

    // Every test passed: confirmed with the XP, no one deciding, and it cannot be sent again.
    const before = await xpOf('STU003');
    const right = item((await send('STU003', made.id, { code: EVEN_ODD })).body, made.id);
    assert.deepEqual([right.status, right.earned, await xpOf('STU003')], ['solved', 15, before + 15]);
    const confirmed = (await review('confirmed')).items.find((row) => row.problemId === made.id && row.regId === 'STU003');
    assert.deepEqual([confirmed.byCheck, confirmed.decidedBy], [true, null]);
    assert.equal((await send('STU003', made.id, { code: EVEN_ODD })).status, 409);
    assert.equal(await xpOf('STU003'), before + 15, 'XP once');
    await remove(faculty, `/api/coding/problems/${made.id}`);
  });

  test('custom XP is given only when on, and within the limit', async () => {
    const made = (await post(faculty, '/api/coding/problems', { title: 'Custom XP one', description: 'Anything.' })).body;
    await assign(made.id, { to: 'students', studentIds: [ids.STU004] });
    assert.equal((await legacy('STU004', made.id, { pictures: [png('custom xp')] })).status, 200);
    assert.equal((await decide(made.id, ids.STU004, { ok: true, xp: 25 })).status, 403);
    await settings({ customXp: true, xpMax: 30 });
    assert.equal((await decide(made.id, ids.STU004, { ok: true, xp: 31 })).status, 400);
    const was = await xpOf('STU004');
    assert.equal((await decide(made.id, ids.STU004, { ok: true, xp: 25 })).status, 204);
    assert.equal(await xpOf('STU004'), was + 25);
    assert.equal((await undo(made.id, ids.STU004)).status, 204);
    assert.equal(await xpOf('STU004'), was, 'undo takes back what was given');
    await settings({ customXp: false });
    await remove(faculty, `/api/coding/problems/${made.id}`);
    await app.locals.purgeShots(Date.now() + 2 * 3_600_000);
  });

  test('the same code from two students is shown and filtered, and does not stop the XP', async () => {
    // Other names, a comment and other spacing: still the same code.
    const RETYPED = 'print("Mohan Member")\nprint(\'STU002\')\n# my answer\nn = int( input() )\nif n % 2 == 0:\n    print("Even")   # even\nelse:\n    print("Odd")';
    assert.equal(codeKey(RETYPED), codeKey(EVEN_ODD));
    assert.notEqual(codeKey(EVEN_ODD.replace('== 0', '== 1')), codeKey(EVEN_ODD));
    assert.equal(codeKey('print("Riya")\nprint("22CS045")'), null, 'only a name is no code');
    assert.equal(codeKey('n = int(input())\nprint("Even" if n % 2 == 0 else "Odd")'), null, 'a short answer is often the same by chance');
    const LONG = 'a = 1\nb = 2\nc = 3\n';
    assert.equal(codeKey(`${LONG}print("a # b")\nx = 1`), codeKey(`${LONG}print( "a # b" )\nx=1 # set`), 'a # in quotes is kept');

    const made = (await post(faculty, '/api/coding/problems', { title: 'Same code check', description: 'Print Even or Odd.', tests: [{ input: '7', output: 'Odd' }] })).body;
    await assign(made.id, { to: 'students', studentIds: [ids.STU002, ids.STU003, ids.STU004] });
    assert.equal(item((await send('STU003', made.id, { code: EVEN_ODD })).body, made.id).status, 'solved');
    assert.equal(item((await send('STU002', made.id, { code: RETYPED })).body, made.id).status, 'solved', 'the same code still gets its XP');
    assert.equal(item((await send('STU004', made.id, { code: 'n = int(input())\nprint("Even" if n % 2 == 0 else "Odd")' })).body, made.id).status, 'solved');

    const rows = (await review('confirmed')).items.filter((row) => row.problemId === made.id);
    const of = (regId) => rows.find((row) => row.regId === regId);
    assert.deepEqual(of('STU002').sameCode.map((c) => [c.name, c.regId]), [[of('STU003').name, 'STU003']]);
    assert.deepEqual(of('STU003').sameCode.map((c) => c.regId), ['STU002']);
    assert.deepEqual(of('STU004').sameCode, []);

    const narrowed = async (copy) => (await faculty.get(`/api/coding/review?view=confirmed&copy=${copy}`)).body.items.filter((row) => row.problemId === made.id).map((row) => row.regId).sort();
    assert.deepEqual(await narrowed('same'), ['STU002', 'STU003']);
    assert.deepEqual(await narrowed('own'), []);
    assert.equal((await faculty.get('/api/coding/review?view=waiting&copy=maybe')).status, 400);

    // A lead is not told who outside their team sent the same code.
    const lead = (await agents.STU001.get('/api/practice/team/review?view=confirmed')).body.items.find((row) => row.problemId === made.id);
    assert.deepEqual(lead.sameCode.map((c) => [c.name, c.regId]), [['another student', null]]);
    await remove(faculty, `/api/coding/problems/${made.id}`);
  });
});
