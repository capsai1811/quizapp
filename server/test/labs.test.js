// Labs: timed uploads per problem and extra work, marks later, the live board and reports.
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { addUser, post, setup, signedIn } from './helpers.js';

let main;
let db;
let faculty;
const ids = {};
const agents = {};
const sec = {};
// Year 2: STU1 and STU2 in A, STU3 in B. STU9 is in year 3.
const STUDENTS = { STU1: 'A', STU2: 'A', STU3: 'B', STU9: null };

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (words) => ({ data: Buffer.concat([PNG, Buffer.from(words)]).toString('base64') });
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const MIN = 60_000;
const lab = (body = {}) => post(faculty, '/api/labs', {
  title: 'Lab 1 · Loops', year: 2, opensAt: iso(-MIN), closesAt: iso(60 * MIN),
  problems: [{ title: 'Sum of digits', description: 'Read n.', marks: 10 }, { title: 'Reverse', marks: 5 }], ...body,
});
const mine = async (regId) => (await agents[regId].get('/api/lab')).body;
const send = (regId, labId, problemId, words = 'shot', note) => post(agents[regId], `/api/lab/${labId}/problems/${problemId}`, { pictures: [png(words)], note });
const extra = (regId, labId, words = 'extra') => post(agents[regId], `/api/lab/${labId}/extra`, { pictures: [png(words)], note: 'Tried a while loop' });
const detail = async (labId) => (await faculty.get(`/api/labs/${labId}`)).body;
const worksOf = async (labId) => (await faculty.get(`/api/labs/${labId}/works`)).body.items;
const filesNow = async () => (await readdir(join(main.config.fileDir, 'lab')).catch(() => [])).sort();
const setTimes = (labId, opens, closes) => db.execute('UPDATE labs SET opens_at = ?, closes_at = ? WHERE id = ?', [new Date(Date.now() + opens), new Date(Date.now() + closes), labId]);

before(async () => {
  main = await setup('quiz_labs_test');
  ({ db } = main);
  await addUser(db, { regId: 'FAC001', role: 'faculty' });
  for (const name of ['A', 'B']) sec[name] = (await db.execute("INSERT INTO sections (year, name) VALUES (2, ?)", [name]))[0].insertId;
  sec.Y3 = (await db.execute("INSERT INTO sections (year, name) VALUES (3, 'A')"))[0].insertId;
  for (const [regId, section] of Object.entries(STUDENTS)) {
    ids[regId] = await addUser(db, { regId });
    await db.execute('UPDATE users SET year = ?, section_id = ? WHERE id = ?', [section ? 2 : 3, section ? sec[section] : sec.Y3, ids[regId]]);
  }
  faculty = await signedIn(main.app, 'FAC001');
  for (const regId of Object.keys(STUDENTS)) agents[regId] = await signedIn(main.app, regId);
});
after(() => db.end());

describe('labs', () => {
  test('only faculty set labs, and a lab must make sense', async () => {
    assert.equal((await agents.STU1.get('/api/labs')).status, 403);
    assert.equal((await faculty.get('/api/lab')).status, 403);
    for (const body of [
      { problems: [] }, { closesAt: iso(-2 * MIN) }, { opensAt: iso(10 * MIN), closesAt: iso(5 * MIN) }, { closesAt: iso(13 * 60 * MIN) },
      { sectionIds: [sec.Y3] }, { year: null }, { problems: [{ title: 'x', marks: 0 }] }, { problems: [{ title: '' }] },
    ]) assert.equal((await lab(body)).status, 400, JSON.stringify(body));
  });

  test('students of the lab send screenshots per problem while it is open', async () => {
    const made = (await lab({ sectionIds: [sec.A] })).body;
    const [p1, p2] = made.problems;
    assert.deepEqual([made.max, made.students.map((s) => s.regId)], [15, ['STU1', 'STU2']], 'section A of year 2 only');
    assert.equal((await mine('STU3')).items.some((l) => l.id === made.id), false);
    assert.equal((await mine('STU9')).items.some((l) => l.id === made.id), false);
    assert.equal((await send('STU3', made.id, p1.id)).status, 404, 'not in this lab');

    assert.equal((await send('STU1', made.id, p1.id, 'first')).status, 200);
    const firstFiles = await filesNow();
    const res = await send('STU1', made.id, p1.id, 'again', 'second try');
    assert.equal(res.status, 200);
    const here = res.body.items.find((l) => l.id === made.id);
    assert.deepEqual([here.state, here.problems[0].work.status, here.problems[0].work.note, here.problems[0].work.shots.length], ['open', 'sent', 'second try', 1]);
    assert.equal((await filesNow()).length, firstFiles.length, 'the replaced picture is removed');
    assert.equal((await extra('STU1', made.id)).status, 200);
    assert.equal((await mine('STU1')).items.find((l) => l.id === made.id).extras.length, 1);
    assert.equal((await post(agents.STU1, `/api/lab/${made.id}/problems/${p2.id}`, { pictures: [] })).status, 400);

    // The picture: its owner and faculty only.
    const shot = here.problems[0].work.shots[0];
    assert.equal((await agents.STU1.get(`/api/lab/shots/${shot}`)).status, 200);
    assert.equal((await agents.STU2.get(`/api/lab/shots/${shot}`)).status, 404);
    assert.equal((await faculty.get(`/api/labs/shots/${shot}`)).status, 200);
  });

  test('nothing is taken before it opens or after it closes, unless given more time', async () => {
    const made = (await lab()).body;
    const p = made.problems[0].id;
    await setTimes(made.id, 10 * MIN, 70 * MIN);
    assert.match((await send('STU1', made.id, p)).body.message, /not opened yet/);
    await setTimes(made.id, -70 * MIN, -MIN);
    assert.match((await send('STU1', made.id, p)).body.message, /closed/);
    assert.equal((await mine('STU1')).items.find((l) => l.id === made.id).state, 'closed');

    assert.equal((await post(faculty, `/api/labs/${made.id}/extend`, { minutes: 15, userIds: [ids.STU2] })).status, 200);
    assert.equal((await send('STU2', made.id, p)).status, 200, 'more time for STU2');
    assert.equal((await send('STU1', made.id, p)).status, 409, 'not for STU1');
    assert.equal((await post(faculty, `/api/labs/${made.id}/extend`, { minutes: 0 })).status, 400);
    assert.equal((await post(faculty, `/api/labs/${made.id}/extend`, { minutes: 10 })).status, 200);
    assert.equal((await send('STU1', made.id, p)).status, 200, 'the whole lab has more time');
    const closes = new Date((await detail(made.id)).closesAt);
    assert.ok(closes > new Date(Date.now() + 9 * MIN) && closes < new Date(Date.now() + 11 * MIN), 'counted from now, as it had already closed');
  });

  test('marks are given later; marked work stays; sent back work can be sent again', async () => {
    const made = (await lab({ extraOk: false })).body;
    const [p1, p2] = made.problems;
    await send('STU1', made.id, p1.id);
    await send('STU2', made.id, p1.id);
    assert.equal((await extra('STU1', made.id)).status, 403, 'this lab takes no extra work');
    let status = await detail(made.id);
    const work = (regId, pid) => status.students.find((s) => s.regId === regId).works[pid];
    assert.equal((await post(faculty, `/api/labs/works/${work('STU1', p1.id).id}/marks`, { marks: 11 })).status, 400);
    assert.equal((await post(faculty, `/api/labs/works/${work('STU1', p1.id).id}/marks`, { marks: 8 })).status, 204);
    assert.equal((await post(agents.STU1, `/api/labs/works/${work('STU1', p1.id).id}/marks`, { marks: 10 })).status, 403);
    assert.match((await send('STU1', made.id, p1.id)).body.message, /already checked/);
    assert.equal((await post(faculty, `/api/labs/works/${work('STU2', p1.id).id}/back`, { reason: 'Output missing' })).status, 204);
    const back = (await mine('STU2')).items.find((l) => l.id === made.id).problems[0].work;
    assert.deepEqual([back.status, back.reason], ['back', 'Output missing']);
    assert.equal((await send('STU2', made.id, p1.id)).status, 200);
    status = await detail(made.id);
    assert.deepEqual(status.students.map((s) => [s.regId, s.sent, s.checked, s.waiting, s.total]), [['STU1', 1, 1, 0, 8], ['STU2', 1, 0, 1, 0], ['STU3', 0, 0, 0, 0]]);
    const me = (await mine('STU1')).items.find((l) => l.id === made.id);
    assert.deepEqual([me.problems[0].work.status, me.problems[1].work], ['checked', undefined]);

    // A problem with work cannot be removed; lowering its marks lowers marks above it.
    const keep = { title: made.title, year: 2, opensAt: made.opensAt, closesAt: made.closesAt };
    assert.equal((await faculty.patch(`/api/labs/${made.id}`).set('X-Quiz-App', '1').send({ ...keep, problems: [{ id: p2.id, title: 'Reverse', marks: 5 }] })).status, 409);
    const changed = await faculty.patch(`/api/labs/${made.id}`).set('X-Quiz-App', '1').send({ ...keep, problems: [{ id: p1.id, title: 'Sum', marks: 6 }, { id: p2.id, title: 'Reverse', marks: 5 }] });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.body.students.find((s) => s.regId === 'STU1').total, 6);
  });

  test('students are never sent a mark, a total or what a problem is worth', async () => {
    const made = (await lab()).body;
    const p = made.problems[0].id;
    await send('STU1', made.id, p);
    await extra('STU1', made.id);
    for (const work of await worksOf(made.id)) assert.equal((await post(faculty, `/api/labs/works/${work.id}/marks`, { marks: 7 })).status, 204);
    const answers = [await mine('STU1'), (await send('STU1', made.id, made.problems[1].id)).body, (await extra('STU1', made.id)).body];
    for (const answer of answers) assert.doesNotMatch(JSON.stringify(answer), /"(marks|max|total|checked|extraMarks)":/);
  });

  test('extra work gets its own marks, added beside the total; a resent upload is not marked unseen', async () => {
    const made = (await lab()).body;
    const p = made.problems[0].id;
    await send('STU1', made.id, p);
    await extra('STU1', made.id);
    const sent = await worksOf(made.id);
    const piece = sent.find((w) => w.problemId === null);
    assert.equal(piece.shots.length, 1);
    const give = (work, marks, sentAt = work.sentAt) => post(faculty, `/api/labs/works/${work.id}/marks`, { marks, sentAt });
    const me = async () => (await detail(made.id)).students.find((s) => s.regId === 'STU1');
    assert.deepEqual([(await me()).waiting, (await me()).extraMarks], [2, 0]);
    assert.equal((await faculty.get('/api/labs')).body.items.find((l) => l.id === made.id).toCheck, 2, 'extra work waits too');
    for (const bad of [-1, 101, 2.5, '', null]) assert.equal((await give(piece, bad)).status, 400, String(bad));
    assert.equal((await give(piece, 40)).status, 204);
    assert.equal((await post(agents.STU1, `/api/labs/works/${piece.id}/marks`, { marks: 100 })).status, 403);
    assert.deepEqual([(await me()).total, (await me()).extraMarks, (await me()).waiting], [0, 40, 1]);
    assert.equal((await post(faculty, `/api/labs/works/${piece.id}/back`, { reason: 'no' })).status, 404, 'extra work is not sent back');

    const old = sent.find((w) => w.problemId === p);
    await new Promise((done) => setTimeout(done, 1100));
    await send('STU1', made.id, p, 'newer');
    assert.match((await give(old, 10)).body.message, /sent this again/);
    assert.equal((await give((await worksOf(made.id)).find((w) => w.problemId === p), 10)).status, 204);
    const report = (await faculty.get(`/api/labs/report?year=2&labs=${made.id}`)).body;
    const row = report.students.find((s) => s.regId === 'STU1').labs[made.id];
    assert.deepEqual([row.total, row.extraMarks, row.extraWaiting], [10, 40, 0]);
    assert.equal((await agents.STU1.get(`/api/labs/${made.id}/works`)).status, 403);
  });

  test('the board ranks by problems sent, never by marks, with everyone by name', async () => {
    const made = (await lab({ problems: [{ title: 'a' }, { title: 'b' }, { title: 'c' }] })).body;
    const [a, b, c] = made.problems.map((p) => p.id);
    await send('STU2', made.id, a);
    await send('STU2', made.id, b);
    await send('STU3', made.id, a);
    await new Promise((done) => setTimeout(done, 1100));
    await send('STU1', made.id, a);
    await send('STU1', made.id, b);
    // High marks for STU3 change nothing on the board.
    const work = (await detail(made.id)).students.find((s) => s.regId === 'STU3').works[a];
    await post(faculty, `/api/labs/works/${work.id}/marks`, { marks: 10 });
    // A choice to hide the name, made before that was removed, changes nothing.
    await db.execute('INSERT INTO user_profiles (user_id, anonymous) VALUES (?, 1)', [ids.STU1]);
    const board = (await faculty.get(`/api/labs/${made.id}/board`)).body;
    assert.deepEqual(board.students.map((s) => [s.name, s.sent]), [['Test STU2', 2], ['Test STU1', 2], ['Test STU3', 1]], 'STU2 reached 2 first');
    assert.equal(JSON.stringify(board).includes('"marks"'), false);
    // Each problem as sent, back or not yet, a mark shown as plain sent; and the badges.
    const row = (name) => board.students.find((s) => s.name === name);
    assert.deepEqual(row('Test STU3').steps, ['sent', 'none', 'none']);
    assert.deepEqual([row('Test STU2').regId, row('Test STU2').badges], ['STU2', ['first']]);
    assert.deepEqual(row('Test STU3').badges, []);
    assert.deepEqual([board.state, board.problems, board.feed[0].name, board.feed[0].problem], ['open', 3, 'Test STU1', 2]);
    assert.equal((await agents.STU1.get(`/api/labs/${made.id}/board`)).status, 403);
    await db.execute('DELETE FROM user_profiles WHERE user_id = ?', [ids.STU1]);
    void c;
  });

  test('board badges: first to send, finished all, finished first, three within ten minutes', async () => {
    const { awardBadges } = await import('../src/modules/labs/labs.service.js');
    const at = (min) => new Date(Date.UTC(2026, 0, 1, 10, min));
    const rows = [{ id: 1, sent: 3, badges: [] }, { id: 2, sent: 3, badges: [] }, { id: 3, sent: 1, badges: [] }];
    const sent = [[1, 2], [1, 8], [1, 11], [2, 1], [2, 30], [2, 31], [3, 5]].map(([userId, min]) => ({ userId, sentAt: at(min) }));
    awardBadges(rows, sent, 3);
    assert.deepEqual(rows.map((r) => r.badges), [['finish', 'speed', 'roll'], ['first', 'finish'], []]);
    const none = [{ id: 1, sent: 0, badges: [] }];
    awardBadges(none, [], 0);
    assert.deepEqual(none[0].badges, []);
  });

  test('reports: one lab, or every lab so far added up, with absent students and a section', async () => {
    await db.execute('DELETE FROM labs');
    const one = (await lab({ title: 'L1' })).body;
    const two = (await lab({ title: 'L2', problems: [{ title: 'x', marks: 20 }] })).body;
    await lab({ title: 'Later', opensAt: iso(60 * MIN), closesAt: iso(120 * MIN) });
    await send('STU1', one.id, one.problems[0].id);
    await send('STU2', one.id, one.problems[0].id);
    await send('STU1', two.id, two.problems[0].id);
    const status = await detail(one.id);
    await post(faculty, `/api/labs/works/${status.students.find((s) => s.regId === 'STU1').works[one.problems[0].id].id}/marks`, { marks: 7 });
    const w2 = (await detail(two.id)).students.find((s) => s.regId === 'STU1').works[two.problems[0].id].id;
    await post(faculty, `/api/labs/works/${w2}/marks`, { marks: 18 });

    const all = (await faculty.get('/api/labs/report?year=2&labs=all')).body;
    assert.deepEqual(all.labs.map((l) => [l.title, l.max]), [['L1', 15], ['L2', 20]], 'not the lab that has not opened');
    const row = (regId) => all.students.find((s) => s.regId === regId);
    assert.deepEqual([row('STU1').labs[one.id].total, row('STU1').labs[two.id].total], [7, 18]);
    assert.equal(row('STU2').labs[one.id].marks[one.problems[0].id], 'sent', 'sent and not marked yet');
    assert.deepEqual(row('STU3').labs[one.id], { absent: true });
    const single = (await faculty.get(`/api/labs/report?year=2&labs=${one.id}&section=${sec.B}`)).body;
    assert.deepEqual([single.labs.length, single.students.map((s) => s.regId)], [1, ['STU3']]);
    assert.equal((await faculty.get('/api/labs/report')).status, 400);
  });

  test('deleting a lab takes its screenshots', async () => {
    const made = (await lab()).body;
    await send('STU1', made.id, made.problems[0].id, 'doomed');
    const before = (await filesNow()).length;
    assert.equal((await faculty.delete(`/api/labs/${made.id}`).set('X-Quiz-App', '1')).status, 204);
    assert.equal((await filesNow()).length, before - 1);
    assert.equal((await faculty.get(`/api/labs/${made.id}`)).status, 404);
  });
});
