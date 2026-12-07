// A student sends code, which is judged on the problem's tests and gives the XP when all pass. Older screenshot
// proofs are still reviewed here: for a problem a team lead assigned, the lead looks first.
// The server decides who may see and decide each one.
import { HttpError } from '../../lib/httpError.js';
import { fromJson, likeText, withTransaction } from '../../lib/sql.js';
import * as v from '../../lib/validate.js';
import { xpOptions } from '../quizzes/options.js';
import { CODE_MAX, codeKey, judge, oneAtATime, runPython, testsKey, testsOf, verdict } from './autocheck.js';
import { FACULTY_VIEWS, GROUP_BY, LATE_VIEWS, LEAD_VIEWS } from './proof.model.js';
import { CODING_XP, isLate, platformName, SHOT_DAYS } from './rules.js';

const notFound = (what) => new HttpError(404, 'not_found', `${what} not found`);
const forbidden = (message) => new HttpError(403, 'forbidden', message);
const conflict = (message) => new HttpError(409, 'conflict', message);
const PAGE = 24;
const GROUPS_MAX = 500;
const HOUR = 3_600_000;
// Whole seconds: the database would otherwise round, and a time read back must match exactly.
const wholeNow = () => new Date(Math.floor(Date.now() / 1000) * 1000);
const SENT_DAYS = [1, 7, 30];

/**
 * `q` text, `topic` and `team` an id or 0 for none, `days` sent within, `same=1` copies only, `check` the
 * auto-check result, `copy` same (code someone else also sent) or own.
 */
function readFilter(query = {}) {
  const filter = {};
  const q = String(query.q ?? '').trim().slice(0, 80);
  if (q) filter.q = likeText(q);
  if (query.topic !== undefined && query.topic !== '') filter.topicId = query.topic === '0' ? 0 : v.id(query.topic, 'Topic');
  if (query.team !== undefined && query.team !== '') filter.teamId = query.team === '0' ? 0 : v.id(query.team, 'Team');
  if (query.days) {
    const days = Number(query.days);
    if (!SENT_DAYS.includes(days)) throw v.bad('Choose when it was sent');
    filter.since = new Date(Date.now() - days * 24 * HOUR);
  }
  if (query.same === '1') filter.same = true;
  if (query.check) {
    if (!['pass', 'fail', 'none'].includes(query.check)) throw v.bad('Choose an auto-check result');
    filter.check = query.check;
  }
  if (query.copy) {
    if (!['same', 'own'].includes(query.copy)) throw v.bad('Choose a copy check');
    filter.copy = query.copy;
  }
  return filter;
}

/** A whole number from 1, or `fallback` when not given. */
function readNumber(value, label, fallback, min = 1) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > 1e9) throw v.bad(`Choose a ${label}`);
  return n;
}

export function proofService({ db, model, coding, store, timeZone }) {
  const checks = oneAtATime();

  /**
   * Judges a sending's code on all the problem's tests: every test passed gives the XP at once (late work
   * still waits for faculty), anything else is sent back with what went wrong. No one has to look.
   */
  async function check(problemId, userId, sentAt) {
    const problem = await coding.problem(problemId);
    const tests = problem ? testsOf(problem) : [];
    const code = tests.length ? await model.codeOf(problemId, userId, sentAt) : null;
    if (!code) return;
    const key = testsKey(tests);
    const found = (await model.sameCode(problemId, code, key)) ?? judge(await runPython(code, tests.map((test) => test.input)), tests);
    await model.saveCheck(problemId, userId, sentAt, { ...found, key });
    const now = wholeNow();
    if (found.result !== 'pass') {
      await model.autoReject(problemId, userId, sentAt, verdict(found, problem).text, now);
      return;
    }
    await withTransaction(db, async (connection) => {
      if (await model.autoConfirm(connection, { problemId, userId, sentAt, now })) await coding.award(connection, userId, problem.problemKey, CODING_XP, now);
    });
  }

  async function teamOf(user) {
    const team = await coding.teamLedBy(user.id);
    if (!team) throw forbidden('Only a team lead can do that');
    return { ...team, memberIds: (await coding.activeStudents({ teamId: team.id })).map((m) => m.id) };
  }

  /**
   * One page of a review list. `team` limits it to a lead's members, leaving the lead's own out. `late` is
   * faculty's late work. `query` narrows it (see readFilter); the counts are of the narrowed lists.
   * `query.group` lists the groups instead, with a page of the `open` one (the first when not given; `none`
   * for none). `query.page` counts from 1; a page past the end gives the last.
   */
  async function list(view, team = null, leadId = null, late = false, query = {}) {
    const views = team ? LEAD_VIEWS : late ? LATE_VIEWS : FACULTY_VIEWS;
    if (!Object.hasOwn(views, view)) throw v.bad('Choose which list');
    const grouped = query.group && query.group !== 'none';
    if (grouped && !Object.hasOwn(GROUP_BY, query.group)) throw v.bad('Choose how to group');
    const by = grouped ? GROUP_BY[query.group] : null;
    const filter = readFilter(query);
    const asked = readNumber(query.page, 'page', 1);
    const wanted = query.open === 'none' ? null : readNumber(query.open, 'group', undefined, 0);
    const userIds = team ? team.memberIds.filter((id) => id !== leadId) : null;
    const base = { view: views[view], userIds };
    const [counts, choices, groups, options] = await Promise.all([
      model.counts({ views, userIds, filter }), model.choices(), by ? model.groups({ ...base, filter, by, limit: GROUPS_MAX }) : null, xpOptions(db),
    ]);

    // A group no longer there (all decided) gives way to the first.
    const open = !groups || wanted === null ? null : groups.find((g) => g.key === wanted) ?? groups[0] ?? null;
    const total = groups ? open?.count ?? 0 : counts[view];
    const pages = Math.max(1, Math.ceil(total / PAGE));
    const page = Math.min(asked, pages);
    const rows = groups && !open ? [] : await model.review({
      ...base, filter: open ? { ...filter, [by.field]: open.key } : filter, limit: PAGE, offset: (page - 1) * PAGE,
    });

    const shots = await model.shotsOf([...new Set(rows.map((row) => row.userId))]);
    const hashesOf = (shot) => [shot.fileHash, shot.sourceHash].filter(Boolean);
    const mine = (row) => shots.filter((shot) => shot.problemId === row.problemId && shot.userId === row.userId);
    const senders = await model.sendersOf([...new Set(rows.flatMap((row) => mine(row).flatMap(hashesOf)))]);
    const known = team ? new Set(team.memberIds) : null;
    const coders = await model.codeSenders([...new Set(rows.map((row) => row.codeKey).filter(Boolean))]);

    /** Others who sent the same code for this problem, first sent first; a lead gets no names from outside. */
    const sameCode = (row) => coders
      .filter((other) => row.codeKey && other.codeKey === row.codeKey && other.problemId === row.problemId && other.userId !== row.userId)
      .map((other) => (known && !known.has(other.userId)
        ? { name: 'another student', regId: null, sentAt: other.sentAt }
        : { name: other.name, regId: other.regId, sentAt: other.sentAt }));

    /** Others who sent a very same file. A lead is not told names from outside their team. */
    const same = (row, own) => {
      const hashes = new Set(own.flatMap(hashesOf));
      const names = senders
        .filter((other) => other.userId !== row.userId && hashesOf(other).some((hash) => hashes.has(hash)))
        .map((other) => (known && !known.has(other.userId) ? 'another student' : other.name));
      return [...new Set(names)];
    };

    return {
      view,
      xpEach: CODING_XP,
      // Faculty may choose the XP when Custom XP is on; a lead never gives XP.
      customXp: !team && options.customXp,
      xpMax: options.xpMax,
      counts,
      page,
      pages,
      total,
      size: PAGE,
      groups,
      open: open?.key ?? null,
      topics: choices.topics,
      // A lead's list is their own team only.
      teams: team ? [] : choices.teams,
      items: rows.map((row) => {
        const own = mine(row);
        return {
          problemId: row.problemId,
          userId: row.userId,
          name: row.name,
          regId: row.regId,
          team: row.team,
          title: row.title,
          // The problem itself, so it can be read beside the screenshots.
          url: row.url,
          description: row.description,
          topicId: row.topicId,
          topic: row.topic,
          platform: platformName(row),
          written: row.platform === 'own',
          // Checked on Codeforces: there are no screenshots to look at.
          auto: row.platform === 'codeforces',
          late: Boolean(row.late),
          due: row.due,
          proofUrl: row.proofUrl,
          note: row.note,
          reason: row.reason,
          sentAt: row.sentAt,
          decidedAt: row.decidedAt,
          decidedBy: row.decidedBy,
          decidedByLead: row.decidedByRole === 'student',
          // The team lead who looked and passed it on.
          checkedBy: row.checkedBy,
          // The pasted code and what the auto-check found; confirmed with no one deciding means by the check.
          code: row.code,
          check: row.checkResult ? { result: row.checkResult, note: row.checkNote, tests: fromJson(row.checkDetail)?.tests ?? [] } : null,
          byCheck: row.status === 'solved' && !row.decidedBy && row.checkResult === 'pass',
          // How often it was sent, and what the student's page noticed (told by the browser: only a hint).
          tries: row.tries,
          pastes: row.pastes,
          away: row.away,
          checkedAt: row.checkedAt,
          shots: own.filter((shot) => shot.storedName).map((shot) => shot.id),
          deleted: own.length > 0 && own.every((shot) => !shot.storedName),
          same: same(row, own),
          sameCode: sameCode(row),
        };
      }),
    };
  }

  /** The usual XP, or the faculty's own amount while Custom XP is on, never above the limit. */
  async function chosenXp(value) {
    if (value === undefined || value === null || value === '') return CODING_XP;
    const options = await xpOptions(db);
    if (!options.customXp) throw forbidden('Custom XP is off in Settings');
    const xp = Number(value);
    if (!Number.isInteger(xp) || xp < 1 || xp > options.xpMax) throw v.bad(`Give from 1 to ${options.xpMax} XP`);
    return xp;
  }

  /** Faculty confirm (giving the XP) or send back. A lead passes on (no XP) or sends back. */
  async function decide(by, problemId, userId, body, { lead = false } = {}) {
    const ok = v.bool(body?.ok, 'Confirm');
    const reason = ok ? null : v.text(body?.reason, 'Reason', { max: 300 });
    const sentAt = body?.sentAt ? new Date(body.sentAt) : null;
    if (sentAt && Number.isNaN(sentAt.getTime())) throw v.bad('Reload the list and try again');
    const xp = ok && !lead ? await chosenXp(body?.xp) : CODING_XP;
    const problem = await coding.problem(problemId);
    if (!problem) throw notFound('Problem');
    if (!(await coding.isAssigned(problemId, userId))) throw notFound('Problem');
    await withTransaction(db, async (connection) => {
      // Faculty may change their mind about late work they sent back, and approve it after all.
      const what = { problemId, userId, ok, reason, by, now: wholeNow(), sentAt, lead, again: ok && !lead };
      const done = lead && ok ? await model.pass(connection, what) : await model.decide(connection, what);
      if (!done) throw conflict('That is no longer waiting for you. Reload to see it as it is now.');
      if (ok && !lead) await coding.award(connection, userId, problem.problemKey, xp, new Date());
    });
  }

  async function purge(now = Date.now()) {
    const old = await model.expired(new Date(now - SHOT_DAYS * 24 * HOUR));
    await store.remove(old.map((shot) => shot.storedName));
    await model.forgetFiles(old.map((shot) => shot.id));
    // Files left behind by a removed problem or student. New ones are skipped: their row may be on its way.
    const kept = await model.storedNames();
    const loose = [];
    for (const name of await store.list()) {
      if (kept.has(name)) continue;
      const info = await store.info(name);
      if (info && now - info.mtimeMs > HOUR) loose.push(name);
    }
    await store.remove(loose);
    return { expired: old.length, loose: loose.length };
  }

  return {
    list,
    decide,
    purge,

    /**
     * A student sends code, and only code: the server judges it on the problem's tests. A problem with no
     * tests is not open yet. Whatever an earlier screenshot sending left on the row is kept as it was.
     */
    async send(user, problemId, body) {
      if (!(await coding.isAssigned(problemId, user.id))) throw notFound('Problem');
      const problem = await coding.problem(problemId);
      if (problem.platform === 'codeforces') throw conflict('Codeforces problems are checked automatically');
      if (!testsOf(problem).length) throw conflict('Not open for submitting yet. Your faculty add its test cases first.');
      const code = typeof body?.code === 'string' && body.code.trim() ? body.code.replace(/\r\n/g, '\n').replace(/\0/g, '').replace(/\u00a0/g, ' ') : null; // a no-break space from a phone keyboard
      if (!code) throw v.bad('Write your code');
      if (code.length > CODE_MAX) throw v.bad(`The code is longer than ${CODE_MAX} characters`);
      // Told by the student's page, so only counted and shown, never trusted for anything.
      const count = (value) => (Number.isInteger(value) && value > 0 ? Math.min(value, 999) : 0);
      const late = isLate(await coding.dueOf(problemId, user.id), new Date(), timeZone);
      const sentAt = wholeNow();
      await withTransaction(db, async (connection) => {
        const row = await model.lock(connection, problemId, user.id);
        if (row?.status === 'solved') throw conflict('This one is already confirmed');
        if (row?.status === 'waiting') throw conflict('This one is waiting for your faculty');
        await model.send(connection, problemId, user.id, { late, code, codeKey: codeKey(code), pastes: count(body?.pastes), away: count(body?.away) }, sentAt);
      });
      // The student waits for the judge; one check runs at a time, so a crowd queues instead of running out of memory.
      await checks.queue(() => check(problemId, user.id, sentAt));
    },

    /** Waits for the auto-checks already asked for (tests and shutdown). */
    checksDone: () => checks.idle(),

    /** The file behind one screenshot, for the student who sent it, their team lead, or faculty. */
    async picture(user, shotId) {
      const shot = await model.shot(shotId);
      let may = Boolean(shot) && (user.role === 'faculty' || shot.userId === user.id);
      if (shot && !may) {
        const team = await coding.teamLedBy(user.id);
        may = Boolean(team) && (await coding.activeStudents({ teamId: team.id })).some((m) => m.id === shot.userId);
      }
      // The same answer for "not there" and "not yours", so ids cannot be probed.
      if (!may || !shot.storedName || !(await store.info(shot.storedName))) throw notFound('Screenshot');
      return { path: store.pathOf(shot.storedName), mime: shot.mime };
    },

    async leadList(user, view, query = {}) {
      return list(view, await teamOf(user), user.id, false, query);
    },

    async leadDecide(user, body) {
      const problemId = v.id(body?.problemId, 'Problem');
      const userId = v.id(body?.userId, 'Student');
      const team = await teamOf(user);
      if (!team.memberIds.includes(userId)) throw forbidden('Choose members of your own team');
      if (userId === user.id) throw forbidden('Your faculty confirms your own solves');
      await decide(user.id, problemId, userId, body, { lead: true });
    },

    /** Faculty change their mind about a confirmed solve: the XP goes back and it waits again. */
    async undo(problemId, userId) {
      const problem = await coding.problem(problemId);
      if (!problem) throw notFound('Problem');
      await withTransaction(db, async (connection) => {
        if (!(await model.reopen(connection, problemId, userId))) throw conflict('That is not a confirmed solve');
        await model.takeBackAward(connection, userId, problem.problemKey);
      });
    },

    waitingTotal: async () => (await model.counts({ views: FACULTY_VIEWS })).waiting,
    lateTotal: async () => (await model.counts({ views: LATE_VIEWS })).waiting,

    /** How many wait in a lead's team, for the number on the tab. */
    async waitingFor(team, leadId) {
      return (await model.counts({ views: LEAD_VIEWS, userIds: team.memberIds.filter((id) => id !== leadId) })).waiting;
    },

    /** One student's own pictures, by problem. */
    async mine(userId) {
      const byProblem = new Map();
      for (const shot of await model.shotsOf([userId])) {
        if (!shot.storedName) continue;
        byProblem.set(shot.problemId, [...(byProblem.get(shot.problemId) ?? []), shot.id]);
      }
      return byProblem;
    },
  };
}
