// Labs: faculty set a lab with a time and problems; students send screenshots for each problem and any
// extra work while it is open. The server alone decides the time: uploads before it opens or after it
// closes (for that student) are refused. Marks are given by faculty, during or after the lab.
import { randomBytes } from 'node:crypto';
import { HttpError } from '../../lib/httpError.js';
import { fromJson, marks as qMarks, withTransaction } from '../../lib/sql.js';
import * as v from '../../lib/validate.js';
import { description as readDescription, readPictures, STUDENT_SHOT_BYTES } from '../coding/rules.js';
import { time } from '../quizzes/rules.js';

const notFound = (what) => new HttpError(404, 'not_found', `${what} not found`);
const conflict = (message) => new HttpError(409, 'conflict', message);
const forbidden = (message) => new HttpError(403, 'forbidden', message);
const HOUR = 3_600_000;
export const PROBLEMS_MAX = 30;
export const EXTRAS_MAX = 20;
export const EXTRA_MARKS_MAX = 100;
const LONGEST = 12 * HOUR;
const wholeNow = () => new Date(Math.floor(Date.now() / 1000) * 1000);
const later = (a, b) => (b && b > a ? b : a);
const ROLL_MS = 10 * 60_000;

/**
 * Board badges, earned by sending only: first to send, finished all, speedster (finished first) and on a
 * roll (3 problems within 10 minutes). `rows` are ranked; `sent` is every problem's work still counted.
 * shortcut: a problem sent again keeps only its latest time, so "first to send" and "on a roll" go by the
 * latest sending of each problem; keep a history of sendings if that ever matters.
 */
export function awardBadges(rows, sent, problems) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const first = sent.reduce((a, w) => (!a || w.sentAt < a.sentAt ? w : a), null);
  if (first) byId.get(first.userId).badges.push('first');
  const finished = rows.filter((r) => problems && r.sent >= problems);
  for (const r of finished) r.badges.push('finish');
  if (finished.length) finished[0].badges.push('speed');
  for (const r of rows) {
    const times = sent.filter((w) => w.userId === r.id).map((w) => w.sentAt.getTime()).sort((a, b) => a - b);
    if (times.some((t, i) => i >= 2 && t - times[i - 2] <= ROLL_MS)) r.badges.push('roll');
  }
}

/** A lab's problems as faculty typed them. Existing ones keep their id. */
function readProblems(value) {
  if (!Array.isArray(value) || !value.length) throw v.bad('Add at least one problem');
  if (value.length > PROBLEMS_MAX) throw v.bad(`A lab has at most ${PROBLEMS_MAX} problems`);
  return value.map((item, i) => {
    const marks = Number(item?.marks ?? 10);
    if (!Number.isInteger(marks) || marks < 1 || marks > 100) throw v.bad(`Problem ${i + 1}: marks are a whole number from 1 to 100`);
    return {
      id: item?.id ? v.id(item.id, 'Problem') : null,
      title: v.text(item?.title, `Problem ${i + 1} title`, { max: 160 }),
      description: readDescription(item?.description),
      marks,
    };
  });
}

export function labsService({ db, model, store }) {
  const unlink = (names) => store.remove(names).catch((error) => console.error('could not remove a lab screenshot:', error.code || error.message));

  /** Open, upcoming or closed, at `now`, for a closing time that may be later for some. */
  const stateOf = (lab, close = lab.closesAt, now = new Date()) => (now < lab.opensAt ? 'upcoming' : now < close ? 'open' : 'closed');

  async function read(body, current = null) {
    const title = v.text(body?.title, 'Title', { max: 160 });
    const year = v.year(body?.year);
    if (!year) throw v.bad('Choose the year');
    const opensAt = time(body?.opensAt, 'Opening time');
    const closesAt = time(body?.closesAt, 'Closing time');
    if (!opensAt || !closesAt) throw v.bad('Choose when the lab opens and closes');
    if (closesAt <= opensAt) throw v.bad('The lab must close after it opens');
    if (closesAt - opensAt > LONGEST) throw v.bad('A lab lasts at most 12 hours');
    if (!current && closesAt <= new Date()) throw v.bad('The closing time has already passed');
    const sectionIds = Array.isArray(body?.sectionIds) && body.sectionIds.length ? [...new Set(body.sectionIds.map((id) => v.id(id, 'Section')))] : [];
    const found = await model.sectionsOf(sectionIds);
    if (found.length !== sectionIds.length || found.some((s) => s.year !== year)) throw v.bad(`Choose sections of year ${year}`);
    const extraOk = body?.extraOk === undefined ? true : v.bool(body.extraOk, 'Extra work');
    return { title, year, opensAt, closesAt, sectionIds, extraOk, problems: readProblems(body?.problems) };
  }

  async function writeParts(connection, labId, { sectionIds, problems }) {
    await connection.execute('DELETE FROM lab_sections WHERE lab_id = ?', [labId]);
    for (const id of sectionIds) await connection.execute('INSERT INTO lab_sections (lab_id, section_id) VALUES (?, ?)', [labId, id]);
    const [old] = await connection.execute('SELECT id FROM lab_problems WHERE lab_id = ? FOR UPDATE', [labId]);
    const keep = new Set(problems.map((p) => p.id).filter(Boolean));
    if ([...keep].some((id) => !old.some((row) => row.id === id))) throw v.bad('A problem is not part of this lab');
    const gone = old.map((row) => row.id).filter((id) => !keep.has(id));
    if (gone.length) {
      const [[sent]] = await connection.execute(`SELECT COUNT(*) AS n FROM lab_works WHERE problem_id IN (${qMarks(gone)})`, gone);
      if (Number(sent.n)) throw conflict('A problem you removed already has work sent for it. Keep it, or change its text.');
      await connection.execute(`DELETE FROM lab_problems WHERE id IN (${qMarks(gone)})`, gone);
    }
    for (const [position, p] of problems.entries()) {
      if (p.id) await connection.execute('UPDATE lab_problems SET position = ?, title = ?, description = ?, marks = ? WHERE id = ?', [position, p.title, p.description, p.marks, p.id]);
      else await connection.execute('INSERT INTO lab_problems (lab_id, position, title, description, marks) VALUES (?, ?, ?, ?, ?)', [labId, position, p.title, p.description, p.marks]);
    }
    // Marks above a lowered maximum come down to it.
    await connection.execute(
      `UPDATE lab_works w JOIN lab_problems p ON p.id = w.problem_id SET w.marks = p.marks WHERE p.lab_id = ? AND w.marks > p.marks`,
      [labId],
    );
  }

  async function labOr404(id) {
    const lab = await model.lab(id);
    if (!lab) throw notFound('Lab');
    return lab;
  }

  /** Each student's work by problem, and their totals. */
  function tally(problems, works) {
    const max = problems.reduce((sum, p) => sum + p.marks, 0);
    const byUser = new Map();
    for (const work of works) {
      const row = byUser.get(work.userId) ?? { problems: {}, extras: 0, extraMarks: 0, extraWaiting: 0, sent: 0, checked: 0, waiting: 0, total: 0, lastAt: null };
      if (work.problemId === null) {
        row.extras += 1;
        // Extra marks are kept apart from the problems' total.
        if (work.status === 'checked') row.extraMarks += work.marks ?? 0;
        else {
          row.extraWaiting += 1;
          row.waiting += 1;
        }
      } else {
        row.problems[work.problemId] = { id: work.id, status: work.status, marks: work.marks, sentAt: work.sentAt };
        if (work.status !== 'back') {
          row.sent += 1;
          row.lastAt = later(row.lastAt ?? work.sentAt, work.sentAt);
        }
        if (work.status === 'checked') {
          row.checked += 1;
          row.total += work.marks ?? 0;
        }
        if (work.status === 'sent') row.waiting += 1;
      }
      byUser.set(work.userId, row);
    }
    return { max, byUser };
  }

  async function sendPictures(user, labId, problemId, body) {
    const allowed = await model.inLab(labId, user.id);
    if (!allowed) throw notFound('Lab');
    const lab = await labOr404(labId);
    const close = later(lab.closesAt, allowed.ownClose);
    const state = stateOf(lab, close);
    if (state === 'upcoming') throw conflict('This lab has not opened yet');
    if (state === 'closed') throw conflict('This lab is closed. Uploads are no longer accepted.');
    if (problemId === null && !lab.extraOk) throw forbidden('This lab does not take extra work');
    const pictures = readPictures(body?.pictures);
    const note = v.text(body?.note, 'Note', { max: 300, required: false });
    const total = pictures.reduce((sum, p) => sum + p.data.length, 0);
    if ((await model.storedBytes(user.id)) + total > STUDENT_SHOT_BYTES) throw conflict('You have too many lab screenshots kept. Ask your faculty.');
    const shots = pictures.map((p) => ({ name: `${labId}-${user.id}-${randomBytes(9).toString('hex')}.${p.ext}`, mime: p.mime, data: p.data }));
    const written = [];
    let old = [];
    try {
      for (const shot of shots) {
        await store.write(shot.name, shot.data);
        written.push(shot.name);
      }
      old = await withTransaction(db, async (connection) => {
        const now = wholeNow();
        let workId;
        let replaced = [];
        if (problemId === null) {
          const [[count]] = await connection.execute('SELECT COUNT(*) AS n FROM lab_works WHERE lab_id = ? AND user_id = ? AND problem_id IS NULL FOR UPDATE', [labId, user.id]);
          if (Number(count.n) >= EXTRAS_MAX) throw conflict(`At most ${EXTRAS_MAX} pieces of extra work in one lab`);
          [{ insertId: workId }] = await connection.execute('INSERT INTO lab_works (lab_id, user_id, note, sent_at) VALUES (?, ?, ?, ?)', [labId, user.id, note, now]);
        } else {
          const [[problem]] = await connection.execute('SELECT id FROM lab_problems WHERE id = ? AND lab_id = ?', [problemId, labId]);
          if (!problem) throw notFound('Problem');
          const [[work]] = await connection.execute('SELECT id, status FROM lab_works WHERE problem_id = ? AND user_id = ? FOR UPDATE', [problemId, user.id]);
          if (work?.status === 'checked') throw conflict('Your faculty has already checked this one');
          if (work) {
            workId = work.id;
            const [rows] = await connection.execute('SELECT stored_name AS name FROM lab_shots WHERE work_id = ?', [workId]);
            replaced = rows.map((row) => row.name);
            await connection.execute('DELETE FROM lab_shots WHERE work_id = ?', [workId]);
            await connection.execute("UPDATE lab_works SET note = ?, sent_at = ?, status = 'sent', marks = NULL, reason = NULL, checked_by = NULL, checked_at = NULL WHERE id = ?", [note, now, workId]);
          } else {
            [{ insertId: workId }] = await connection.execute('INSERT INTO lab_works (lab_id, problem_id, user_id, note, sent_at) VALUES (?, ?, ?, ?, ?)', [labId, problemId, user.id, note, now]);
          }
        }
        for (const [position, shot] of shots.entries()) {
          await connection.execute('INSERT INTO lab_shots (work_id, position, stored_name, mime, bytes) VALUES (?, ?, ?, ?, ?)', [workId, position, shot.name, shot.mime, shot.data.length]);
        }
        return replaced;
      });
    } catch (error) {
      await unlink(written);
      throw error;
    }
    await unlink(old);
  }

  return {
    /** Faculty: every lab, newest first. */
    async list() {
      const labs = await model.list();
      const sections = await model.sections(labs.map((lab) => lab.id));
      return {
        items: labs.map(({ lastClose, ...lab }) => ({
          ...lab,
          sections: sections.filter((s) => s.labId === lab.id).map(({ id, name }) => ({ id, name })),
          state: stateOf(lab, later(lab.closesAt, lastClose)),
          lastClose: later(lab.closesAt, lastClose),
        })),
      };
    },

    async create(user, body) {
      const lab = await read(body);
      const id = await withTransaction(db, async (connection) => {
        const [result] = await connection.execute(
          'INSERT INTO labs (title, year, opens_at, closes_at, extra_ok, created_by) VALUES (?, ?, ?, ?, ?, ?)',
          [lab.title, lab.year, lab.opensAt, lab.closesAt, lab.extraOk ? 1 : 0, user.id],
        );
        await writeParts(connection, result.insertId, lab);
        return result.insertId;
      });
      return this.detail(id);
    },

    async change(id, body) {
      const current = await labOr404(id);
      const lab = await read(body, current);
      await withTransaction(db, async (connection) => {
        await connection.execute('UPDATE labs SET title = ?, year = ?, opens_at = ?, closes_at = ?, extra_ok = ? WHERE id = ?',
          [lab.title, lab.year, lab.opensAt, lab.closesAt, lab.extraOk ? 1 : 0, id]);
        await writeParts(connection, id, lab);
      });
      return this.detail(id);
    },

    async remove(id) {
      await labOr404(id);
      const works = await model.works({ labIds: [id] });
      const names = (await model.shots(works.map((w) => w.id))).map((s) => s.storedName);
      await db.execute('DELETE FROM labs WHERE id = ?', [id]);
      await unlink(names);
    },

    /** More time: `minutes` from the current close (or now, if later), or a new `closesAt`; for everyone or `userIds`. */
    async extend(id, body) {
      const lab = await labOr404(id);
      const minutes = body?.minutes === undefined || body?.minutes === null ? null : Number(body.minutes);
      if (minutes !== null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 240)) throw v.bad('Give 1 to 240 minutes');
      const at = minutes === null ? time(body?.closesAt, 'New closing time') : null;
      if (minutes === null && !at) throw v.bad('Choose how much more time');
      const now = wholeNow();
      const until = (from) => {
        const next = at ?? new Date(later(from, now).getTime() + minutes * 60_000);
        if (next <= now) throw v.bad('The new closing time must be in the future');
        if (next - lab.opensAt > 2 * LONGEST) throw v.bad('That is too long for one lab');
        return next;
      };
      if (!Array.isArray(body?.userIds) || !body.userIds.length) {
        const closesAt = until(lab.closesAt);
        await db.execute('UPDATE labs SET closes_at = ? WHERE id = ?', [closesAt, id]);
        return { closesAt };
      }
      const userIds = v.idList(body.userIds, { max: 500 });
      const students = new Map((await model.students(id)).map((s) => [s.id, s]));
      if (userIds.some((uid) => !students.has(uid))) throw v.bad('Choose students of this lab');
      for (const uid of userIds) {
        const closesAt = until(later(lab.closesAt, students.get(uid).ownClose));
        await db.execute('INSERT INTO lab_extensions (lab_id, user_id, closes_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE closes_at = VALUES(closes_at)', [id, uid, closesAt]);
      }
      return { students: userIds.length };
    },

    /** Faculty: one lab with every student's work, for its status and the review. */
    async detail(id) {
      const lab = await labOr404(id);
      const [problems, sections, students, works] = await Promise.all([
        model.problems([id]), model.sections([id]), model.students(id), model.works({ labIds: [id] }),
      ]);
      const { max, byUser } = tally(problems, works);
      const lastClose = students.reduce((close, s) => later(close, s.ownClose), lab.closesAt);
      return {
        ...lab,
        lastClose,
        state: stateOf(lab, lastClose),
        max,
        sections: sections.map(({ id: sid, name }) => ({ id: sid, name })),
        problems: problems.map(({ labId, ...p }) => p),
        students: students.map((s) => {
          const row = byUser.get(s.id) ?? { problems: {}, extras: 0, extraMarks: 0, sent: 0, checked: 0, waiting: 0, total: 0 };
          return {
            id: s.id, regId: s.regId, name: s.name, section: s.section, closesAt: later(lab.closesAt, s.ownClose),
            works: row.problems, extras: row.extras, extraMarks: row.extraMarks, sent: row.sent, checked: row.checked, waiting: row.waiting, total: row.total,
          };
        }),
      };
    },

    /** Faculty: everything sent in a lab, with the pictures, for the review. */
    async works(labId) {
      await labOr404(labId);
      const works = await model.works({ labIds: [labId] });
      const shots = await model.shots(works.map((w) => w.id));
      return {
        items: works.map((w) => ({ ...w, shots: shots.filter((s) => s.workId === w.id).map((s) => s.id) })),
      };
    },

    /** Faculty: marks for a problem's work or a piece of extra work (also changes earlier marks). */
    async mark(by, workId, body) {
      const work = await model.work(workId);
      if (!work) throw notFound('Work');
      // The same row is reused when a student sends again: never mark pictures the faculty has not seen.
      if (body?.sentAt && new Date(body.sentAt).getTime() !== work.sentAt.getTime()) throw conflict('The student sent this again. Look at the new one, then give marks.');
      let max = EXTRA_MARKS_MAX;
      if (work.problemId !== null) [[{ marks: max }]] = await db.execute('SELECT marks FROM lab_problems WHERE id = ?', [work.problemId]);
      const given = body?.marks === null || body?.marks === '' ? NaN : Number(body?.marks);
      if (!Number.isInteger(given) || given < 0 || given > max) throw v.bad(`Give 0 to ${max} marks`);
      await db.execute("UPDATE lab_works SET status = 'checked', marks = ?, reason = NULL, checked_by = ?, checked_at = UTC_TIMESTAMP() WHERE id = ?", [given, by, workId]);
    },

    /** Faculty: send work back with a reason; the student may send it again while their time lasts. */
    async sendBack(by, workId, body) {
      const work = await model.work(workId);
      if (!work || work.problemId === null) throw notFound('Work');
      const reason = v.text(body?.reason, 'Reason', { max: 300 });
      await db.execute("UPDATE lab_works SET status = 'back', marks = NULL, reason = ?, checked_by = ?, checked_at = UTC_TIMESTAMP() WHERE id = ?", [reason, by, workId]);
    },

    /**
     * The projector board: problems sent (never marks), first to reach that many first. For each student
     * also what each problem is at (sent, back or not yet; a mark counts as sent) and the badges earned.
     */
    async board(id) {
      const lab = await labOr404(id);
      const [problems, students, works] = await Promise.all([model.problems([id]), model.students(id), model.works({ labIds: [id] })]);
      const { byUser } = tally(problems, works);
      const shown = (s) => ({ name: s.name, avatar: fromJson(s.avatar) ?? null });
      const position = new Map(problems.map((p, i) => [p.id, i + 1]));
      const people = new Map(students.map((s) => [s.id, s]));
      const rows = students.map((s) => {
        const row = byUser.get(s.id);
        const steps = problems.map((p) => {
          const status = row?.problems[p.id]?.status;
          return status === 'back' ? 'back' : status ? 'sent' : 'none';
        });
        return { id: s.id, ...shown(s), regId: s.regId, sent: row?.sent ?? 0, lastAt: row?.lastAt ?? null, steps, badges: [] };
      }).sort((a, b) => b.sent - a.sent || (a.lastAt ?? Infinity) - (b.lastAt ?? Infinity) || a.name.localeCompare(b.name));
      awardBadges(rows, works.filter((w) => w.problemId !== null && w.status !== 'back' && people.has(w.userId)), problems.length);
      const lastClose = students.reduce((close, s) => later(close, s.ownClose), lab.closesAt);
      const feed = works.filter((w) => w.problemId !== null && w.status !== 'back' && people.has(w.userId)).slice(-8).reverse().map((w) => ({
        ...shown(people.get(w.userId)), problem: position.get(w.problemId), at: w.sentAt,
      }));
      return {
        id: lab.id, title: lab.title, year: lab.year, opensAt: lab.opensAt, closesAt: lastClose, now: new Date(),
        state: stateOf(lab, lastClose), problems: problems.length, students: rows, feed,
      };
    },

    /** Faculty: marks for `labIds` (or every lab of the year so far), for a report. */
    async report(query) {
      const year = v.year(query?.year);
      if (!year) throw v.bad('Choose the year');
      const sectionId = query?.section ? v.id(query.section, 'Section') : null;
      let labs = (await model.list({ year })).filter((lab) => lab.opensAt <= new Date());
      if (query?.labs && query.labs !== 'all') {
        const ids = new Set(String(query.labs).split(',').map((x) => v.id(x, 'Lab')));
        labs = labs.filter((lab) => ids.has(lab.id));
      }
      labs.reverse(); // oldest first, as columns
      const labIds = labs.map((lab) => lab.id);
      const [problems, works] = await Promise.all([model.problems(labIds), model.works({ labIds })]);
      const audiences = await Promise.all(labs.map((lab) => model.students(lab.id)));
      const people = new Map();
      for (const list of audiences) for (const s of list) people.set(s.id, s);
      const result = labs.map((lab, i) => {
        const own = problems.filter((p) => p.labId === lab.id);
        const { max, byUser } = tally(own, works.filter((w) => w.labId === lab.id));
        return { lab, own, max, byUser, members: new Set(audiences[i].map((s) => s.id)) };
      });
      const students = [...people.values()].filter((s) => !sectionId || s.sectionId === sectionId).sort((a, b) => a.regId.localeCompare(b.regId));
      return {
        labs: result.map(({ lab, own, max }) => ({ id: lab.id, title: lab.title, opensAt: lab.opensAt, max, problems: own.map(({ id, title, marks }) => ({ id, title, marks })) })),
        students: students.map((s) => ({
          regId: s.regId, name: s.name, section: s.section,
          labs: Object.fromEntries(result.map(({ lab, byUser, members }) => {
            if (!members.has(s.id)) return [lab.id, null];
            const row = byUser.get(s.id);
            return [lab.id, row
              ? { total: row.total, sent: row.sent, checked: row.checked, waiting: row.waiting, extras: row.extras, extraMarks: row.extraMarks, extraWaiting: row.extraWaiting,
                  marks: Object.fromEntries(Object.entries(row.problems).map(([pid, w]) => [pid, w.status === 'checked' ? w.marks : w.status])) }
              : { absent: true }];
          })),
        })),
      };
    },

    /** Student: their labs with their own work. Marks are for faculty only and are never sent here. */
    async mine(user) {
      const labs = await model.labsFor(user.id);
      const ids = labs.map((lab) => lab.id);
      const [problems, works] = await Promise.all([model.problems(ids), model.works({ labIds: ids, userId: user.id })]);
      const shots = await model.shots(works.map((w) => w.id));
      const shotsOf = (workId) => shots.filter((s) => s.workId === workId).map((s) => s.id);
      const now = new Date();
      return {
        now,
        items: labs.map(({ ownClose, ...lab }) => {
          const close = later(lab.closesAt, ownClose);
          const own = problems.filter((p) => p.labId === lab.id);
          const mineHere = works.filter((w) => w.labId === lab.id);
          return {
            ...lab, closesAt: close, state: stateOf(lab, close, now),
            problems: own.map(({ labId, marks, ...p }) => {
              const work = mineHere.find((w) => w.problemId === p.id);
              return { ...p, work: work && { status: work.status, reason: work.reason, note: work.note, sentAt: work.sentAt, shots: shotsOf(work.id) } };
            }),
            extras: mineHere.filter((w) => w.problemId === null).map((w) => ({ id: w.id, note: w.note, sentAt: w.sentAt, shots: shotsOf(w.id) })),
          };
        }),
      };
    },

    sendProblem: (user, labId, problemId, body) => sendPictures(user, labId, problemId, body),
    sendExtra: (user, labId, body) => sendPictures(user, labId, null, body),

    /** One screenshot, for faculty or the student who sent it. */
    async picture(user, shotId) {
      const shot = await model.shot(shotId);
      if (!shot || (user.role !== 'faculty' && shot.userId !== user.id) || !(await store.info(shot.storedName))) throw notFound('Screenshot');
      return { path: store.pathOf(shot.storedName), mime: shot.mime };
    },

    /** Files no row points to any more (a removed lab or student); new ones are left alone. */
    async sweep(now = Date.now()) {
      const kept = await model.storedNames();
      const loose = [];
      for (const name of await store.list()) {
        if (kept.has(name)) continue;
        const info = await store.info(name);
        if (info && now - info.mtimeMs > HOUR) loose.push(name);
      }
      await store.remove(loose);
      return loose.length;
    },
  };
}
