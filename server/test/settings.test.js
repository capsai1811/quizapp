import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { addUser, post, setup, signedIn } from './helpers.js';

let app;
let db;
let faculty;
let student;
let subjectId;

const put = (agent, body) => agent.put('/api/settings').set('X-Quiz-App', '1').send(body);
const patch = (path, body) => faculty.patch(path).set('X-Quiz-App', '1').send(body);
const read = async () => (await faculty.get('/api/settings')).body;
const options = async () => (await faculty.get('/api/quizzes/options')).body;
const newQuiz = (fields = {}) => post(faculty, '/api/quizzes', { subjectId, title: 'Settings quiz', ...fields });
const flagOf = async (regId) => Number((await db.execute('SELECT must_change_password AS m FROM users WHERE reg_id = ?', [regId]))[0][0].m);

/** A published quiz with one question, ready for a student. */
async function published(fields) {
  const quiz = (await newQuiz(fields)).body;
  await post(faculty, `/api/quizzes/${quiz.id}/questions`, { kind: 'mcq', body: 'Pick one', options: ['a', 'b'], answerIdx: 0 });
  assert.equal((await post(faculty, `/api/quizzes/${quiz.id}/publish`)).status, 200);
  return quiz.id;
}
const rulesFor = async (quizId) => (await student.get(`/api/my-quizzes/${quizId}`)).body.proctor;

before(async () => {
  ({ app, db } = await setup('quiz_settings_test'));
  await addUser(db, { regId: 'FAC001', role: 'faculty' });
  await addUser(db, { regId: 'STU001' });
  faculty = await signedIn(app, 'FAC001');
  student = await signedIn(app, 'STU001');
  subjectId = (await post(faculty, '/api/subjects', { name: 'Data Structures' })).body.id;
});
after(() => db.end());

describe('settings', () => {
  test('only faculty read or change them', async () => {
    assert.equal((await student.get('/api/settings')).status, 403);
    assert.equal((await put(student, { pingSec: 3 })).status, 403);
    assert.equal((await faculty.put('/api/settings').send({ pingSec: 3 })).status, 403, 'without the app header');
  });

  test('they start with the values used until now', async () => {
    const now = await read();
    assert.deepEqual(
      [now.questionTypes, now.proctorModes, now.proctorDefault, now.camera, now.allowCustom, now.photoDays, now.photoCeilingMb, now.pingSec, now.awayLimitSec, now.forcePasswordChange],
      [['mcq', 'tf', 'typed'], ['off', 'warnings', 'full'], 'off', true, true, 30, 100, 5, 15, true],
    );
    assert.deepEqual([now.rules.full.cameraRequired, now.rules.warnings.cameraRequired, now.rules.full.photos], [true, false, 3]);
    assert.deepEqual([now.factoryRules, now.photoMbUsed], [now.rules, 0]);
  });

  test('a wrong value is refused and nothing is saved', async () => {
    const before = await read();
    for (const body of [
      {}, [], { colour: 'red' }, { questionTypes: [] }, { questionTypes: ['code'] }, { proctorModes: 'off' }, { proctorDefault: 'sometimes' },
      { proctorModes: ['off'], proctorDefault: 'full' }, { pingSec: 1 }, { pingSec: 6 }, { awayLimitSec: 7 }, { awayLimitSec: '30' },
      { photoDays: 0 }, { photoCeilingMb: 5000 }, { forcePasswordChange: 'no' }, { customXp: 'yes' }, { xpMax: 0 }, { xpMax: 1001 }, { rules: { off: {} } }, { rules: { full: { photos: 11 } } },
      { pingSec: 3, photoDays: 9999 },
    ]) {
      assert.equal((await put(faculty, body)).status, 400, JSON.stringify(body));
    }
    assert.deepEqual(await read(), before);
  });

  test('question types and proctoring modes limit what a new quiz can choose', async () => {
    const saved = (await put(faculty, { questionTypes: ['tf', 'mcq'], proctorModes: ['warnings', 'full'], proctorDefault: 'full' })).body;
    assert.deepEqual([saved.questionTypes, saved.proctorModes, saved.proctorDefault], [['mcq', 'tf'], ['warnings', 'full'], 'full']);
    assert.equal((await newQuiz({ questionTypes: ['typed'] })).status, 400);
    assert.equal((await newQuiz({ proctored: 'off' })).status, 400);
    assert.equal((await newQuiz()).body.proctored, 'full', 'a quiz that says nothing takes the usual mode');
    // Taking the usual mode away picks another with it.
    assert.equal((await put(faculty, { proctorModes: ['off', 'warnings'] })).body.proctorDefault, 'off');
    await put(faculty, { questionTypes: ['mcq', 'tf', 'typed'], proctorModes: ['off', 'warnings', 'full'] });
  });

  test('the rules set here apply to quizzes that have none of their own', async () => {
    const plain = await published({ proctored: 'full' });
    const own = await published({ proctored: 'full', proctorCustom: { fullscreen: 'strict', photos: 1 } });
    assert.deepEqual([(await rulesFor(plain)).fullscreen, (await rulesFor(plain)).photos], ['record', 3]);

    const saved = await put(faculty, { rules: { full: { fullscreen: 'off', photos: 5, cameraRequired: false, checks: { phone: { on: false } } } } });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.rules.full.checks.noFace.seconds, 6, 'what was not sent stays');
    assert.equal(saved.body.rules.warnings.fullscreen, 'off');
    const now = await rulesFor(plain);
    assert.deepEqual([now.fullscreen, now.photos, now.cameraRequired, now.checks.phone.on], ['off', 5, false, false]);
    assert.deepEqual([(await rulesFor(own)).fullscreen, (await rulesFor(own)).photos], ['strict', 1]);
    assert.deepEqual([(await options()).proctorDefaults.full.photos, (await options()).allowCustom], [5, true]);

    // A second change keeps the first.
    await put(faculty, { rules: { full: { photos: 2 } } });
    assert.deepEqual([(await rulesFor(plain)).photos, (await rulesFor(plain)).fullscreen], [2, 'off']);
    // null puts the mode back as it came.
    await put(faculty, { rules: { full: null } });
    assert.deepEqual([(await rulesFor(plain)).photos, (await rulesFor(plain)).fullscreen], [3, 'record']);

    // With customising off, every quiz follows Settings; the quiz's own rules wait.
    await put(faculty, { allowCustom: false });
    assert.deepEqual([(await rulesFor(own)).fullscreen, (await rulesFor(own)).photos], ['record', 3]);
    assert.equal((await newQuiz({ proctored: 'full', proctorCustom: { photos: 0 } })).status, 400);
    assert.equal((await newQuiz({ proctored: 'full', proctorCustom: null })).status, 201);
    assert.equal((await patch(`/api/quizzes/${plain}`, { title: 'Renamed' })).status, 200);
    assert.equal((await options()).allowCustom, false);
    await put(faculty, { allowCustom: true });
    assert.equal((await rulesFor(own)).fullscreen, 'strict');
  });

  test('the camera switch and the older address agree', async () => {
    await put(faculty, { camera: false });
    assert.equal((await faculty.get('/api/settings/proctoring')).body.camera, false);
    await faculty.put('/api/settings/proctoring').set('X-Quiz-App', '1').send({ camera: true });
    assert.equal((await read()).camera, true);
  });

  test('exam timing reaches the exam', async () => {
    await put(faculty, { pingSec: 3, awayLimitSec: 40, photoDays: 7, photoCeilingMb: 250 });
    const quizId = await published({ proctored: 'warnings' });
    assert.equal((await student.get(`/api/my-quizzes/${quizId}`)).body.rules.awayLimitSec, 40);
    const { attemptId } = (await post(student, `/api/my-quizzes/${quizId}/start`, { consent: true })).body;
    const exam = (await student.get(`/api/attempts/${attemptId}`)).body;
    assert.deepEqual([exam.rules.awayLimitSec, exam.rules.pingSec], [40, 3]);
    const now = await read();
    assert.deepEqual([now.photoDays, now.photoCeilingMb], [7, 250]);
  });

  test('forcing a password change can be switched off for new and reset accounts', async () => {
    await post(faculty, '/api/students', { regId: 'NEW001', name: 'First' });
    assert.equal(await flagOf('NEW001'), 1);
    await put(faculty, { forcePasswordChange: false });
    await post(faculty, '/api/students', { regId: 'NEW002', name: 'Second' });
    await post(faculty, '/api/students/upload', { rows: [{ regId: 'NEW003', name: 'Third' }] });
    assert.deepEqual([await flagOf('NEW002'), await flagOf('NEW003')], [0, 0]);
    const [[first]] = await db.execute("SELECT id FROM users WHERE reg_id = 'NEW001'");
    await post(faculty, '/api/students/bulk', { action: 'reset', ids: [first.id] });
    assert.equal(await flagOf('NEW001'), 0);
    await put(faculty, { forcePasswordChange: true });
    await post(faculty, '/api/students/bulk', { action: 'reset', ids: [first.id] });
    assert.equal(await flagOf('NEW001'), 1);
  });
});
