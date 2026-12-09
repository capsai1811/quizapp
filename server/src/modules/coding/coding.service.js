// Coding practice: only faculty add problems; faculty and team leads assign them. Codeforces solves
// are read from Codeforces; solves elsewhere are shown by screenshot and confirmed by a person
// (see proof.service.js). Both earn the same XP, once for each problem.
import { randomBytes, randomInt } from 'node:crypto';
import { HttpError } from '../../lib/httpError.js';
import { fromJson, isDuplicate, withTransaction } from '../../lib/sql.js';
import { examplesIn, examplesOf, pairsIn, readTests, testsOf, verdict } from './autocheck.js';
import * as v from '../../lib/validate.js';
import { sectionLabel } from '../classes/placement.js';
import { dayOf } from '../rewards/rules.js';
import { day } from '../teams/rules.js';
import {
  CHALLENGE_MS, CHALLENGES, challengeUrl, CODING_XP, codeforcesKey, description as readDescription, handle as readHandle, isLate, MAX_PROBLEMS, platformName,
  readProblemLink, solvedFrom,
} from './rules.js';

const notFound = (what) => new HttpError(404, 'not_found', `${what} not found`);
const forbidden = (message) => new HttpError(403, 'forbidden', message);
const conflict = (message) => new HttpError(409, 'conflict', message);
const CHECK_EVERY_MS = 60_000;
export const UPLOAD_MAX = 200;
const MAX_TOPICS = 100;
// A problem counts as new for this long after it is given, until something is sent for it.
const NEW_MS = 7 * 24 * 3_600_000;
// A written problem has no link to tell copies apart by, so its title does.
const titleKey = (title) => title.trim().toLowerCase();
const VERIFY_EVERY_MS = 10_000;

const shape = (problem) => ({
  id: problem.id,
  title: problem.title,
  url: problem.url,
  platform: platformName(problem),
  auto: problem.platform === 'codeforces',
  written: problem.platform === 'own',
  description: problem.description,
  topicId: problem.topicId ?? null,
  topic: problem.topic ?? null,
  xp: CODING_XP,
  // Students see that their code is run, and the examples only; the other tests are for faculty.
  codeCheck: testsOf(problem).length > 0,
  testCount: testsOf(problem).length,
  examples: examplesOf(problem),
});
/** Faculty also see the test cases they typed. */
const withTests = (problem) => ({ ...shape(problem), tests: fromJson(problem.tests) ?? [] });

/** "assigned to year 2, by 2 team leads" */
function assignedWords(rows) {
  if (!rows.length) return '';
  const vias = new Set(rows.map((row) => row.via));
  const parts = [];
  if (vias.has('everyone')) parts.push('everyone');
  for (const via of [...vias].sort()) {
    if (via.startsWith('year:')) parts.push(`year ${via.slice(5)}`);
    if (via.startsWith('team:')) parts.push(via.slice(5));
    if (via.startsWith('section:')) parts.push(via.slice(8));
  }
  if (vias.has('chosen')) parts.push('chosen students');
  // Added to a topic later, and given to those who had it.
  if (vias.has('added')) parts.push('students of its topic');
  const leads = new Set(rows.filter((row) => row.via === 'lead' || row.via === 'topic').map((row) => row.assignedBy)).size;
  const to = parts.length ? `assigned to ${parts.join(', ')}` : '';
  const by = leads ? `${to ? 'and ' : 'assigned '}by ${leads === 1 ? 'a team lead' : `${leads} team leads`}` : '';
  return [to, by].filter(Boolean).join(' ');
}

export function codingService({ db, model, codeforces, proof, timeZone }) {
  const verifiedAt = new Map(); // userId -> last try at proving a name

  /** Past its deadline and still to be done. */
  const overdue = (row, today) => Boolean(row.due) && row.due < today && (!row.status || row.status === 'rejected');
  const today = () => dayOf(new Date(), timeZone);

  /** After a deadline moves, waiting work that is no longer late goes back to the ordinary checks. */
  async function unlate(problemIds) {
    for (const row of await model.lateWaiting(problemIds)) {
      if (!isLate(row.due, row.sentAt, timeZone)) await model.onTime(row.problemId, row.userId);
    }
  }

  async function problemIn(problemId) {
    const problem = await model.problem(problemId);
    if (!problem) throw notFound('Problem');
    return problem;
  }

  /** Reads one student's submissions and records what they have solved. Returns how many earned XP now, and how many are late. */
  async function refresh(userId) {
    const held = await model.handle(userId);
    if (!held?.verified) return { earned: 0, late: 0 };
    const open = await model.openCodeforces(userId);
    let earned = 0;
    let late = 0;
    if (open.length) {
      const submissions = await codeforces.submissions(held.handle, 50);
      for (const problem of open) {
        // Faculty took this one back; only they decide it now.
        if (problem.facultyOnly) continue;
        const found = solvedFrom(submissions, problem.problemKey, problem.createdAt);
        if (!found) continue;
        // Late work gets its XP from faculty. One already waiting or sent back is left as it is.
        if (found.earns && isLate(problem.due, found.at, timeZone)) {
          if (!problem.status) {
            await model.lateSolve(problem.id, userId, found.at);
            late += 1;
          }
          continue;
        }
        await withTransaction(db, async (connection) => {
          await model.markSolved(connection, problem.id, userId, found.at);
          if (found.earns && (await model.award(connection, userId, problem.problemKey, CODING_XP, new Date()))) earned += 1;
        });
      }
    }
    await model.checked(userId, new Date());
    return { earned, late };
  }

  function handleView(held) {
    if (!held) return null;
    const waiting = !held.verified && held.challengeAt && Date.now() - held.challengeAt.getTime() < CHALLENGE_MS;
    return {
      name: held.handle,
      verified: Boolean(held.verified),
      checkedAt: held.checkedAt,
      challenge: waiting ? { problem: held.challengeKey.replace('-', ''), url: challengeUrl(held.challengeKey), endsInMs: CHALLENGE_MS - (Date.now() - held.challengeAt.getTime()) } : null,
    };
  }

  /** What a lead sees on the Coding page beyond their own problems. */
  async function leadView(userId) {
    const team = await model.teamLedBy(userId);
    if (!team) return null;
    const members = await model.activeStudents({ teamId: team.id });
    const [problems, assigned, toCheck] = await Promise.all([
      model.problems(), model.assignments({ userIds: members.map((m) => m.id) }), proof.waitingFor({ memberIds: members.map((m) => m.id) }, userId),
    ]);
    return {
      id: team.id,
      name: team.name,
      members: members.map(({ id, name }) => ({ id, name })),
      bank: problems.map(shape),
      assigned: problems
        .map((problem) => {
          const rows = assigned.filter((row) => row.problemId === problem.id);
          return rows.length && {
            ...shape(problem),
            students: rows.map((row) => ({
              id: row.userId, name: row.name, status: row.status ?? 'open', due: row.due, removable: row.via === 'lead' || row.via === 'topic',
            })),
          };
        })
        .filter(Boolean),
      toCheck,
    };
  }

  async function mine(user) {
    const [rows, held, xp, team, shots] = await Promise.all([
      model.mine(user.id), model.handle(user.id), model.codingXp(user.id), leadView(user.id), proof.mine(user.id),
    ]);
    const day = today();
    return {
      handle: handleView(held),
      xpEarned: xp,
      xpEach: CODING_XP,
      items: rows.map((row) => ({
        ...shape(row),
        due: row.due,
        overdue: overdue(row, day),
        late: Boolean(row.late),
        from: row.assignedBy === user.id ? 'you' : row.fromName ?? 'your faculty',
        fromLead: row.fromRole === 'student',
        status: row.status ?? 'open',
        isNew: !row.status && Date.now() - row.givenAt.getTime() < NEW_MS,
        // Who a waiting one is with: 'lead', 'faculty', or faculty as 'late' work.
        stage: row.status !== 'waiting' ? null : row.late ? 'late' : Number(row.withLead) ? 'lead' : 'faculty',
        earned: Number(row.earned ?? 0),
        proofUrl: row.proofUrl,
        note: row.note,
        reason: row.reason,
        solvedAt: row.solvedAt,
        sentAt: row.sentAt,
        shots: shots.get(row.id) ?? [],
        // The judge's last word on code sent for a problem with tests; hidden tests show only passed or not.
        tries: row.tries ?? 0,
        result: row.checkResult && testsOf(row).length ? verdict({ result: row.checkResult, detail: fromJson(row.checkDetail)?.tests ?? [] }, row) : null,
      })),
      team,
    };
  }

  /** One new problem as it will be stored, from a link or written by the faculty. */
  function readProblem(body) {
    const linked = typeof body?.url === 'string' && body.url.trim() !== '';
    const link = linked ? readProblemLink(body.url) : { platform: 'own', key: `own:${randomBytes(12).toString('hex')}`, url: null };
    const title = v.text(body?.title, 'Title', { max: 160, required: !linked }) ?? link.title;
    const description = readDescription(body?.description, { required: !linked });
    return { ...link, title, description, tests: readTests(body?.tests) };
  }

  /**
   * A row of an uploaded file: its Tests cell, written as Input and Output lines, becomes the hidden test cases,
   * after the examples written in its description. Read here, not in the browser.
   */
  function readRow(row) {
    const problem = readProblem({ ...row, tests: undefined });
    const text = typeof row.tests === 'string' ? row.tests.trim() : '';
    if (!text) return problem;
    if (problem.platform === 'codeforces') throw v.bad('Tests: Codeforces problems are checked on Codeforces');
    const { tests, error } = pairsIn(text);
    if (error) throw v.bad(`Tests, ${error}`);
    if (!tests.length) throw v.bad('Tests: write each case as Input: and Output: lines');
    const examples = examplesIn(problem.description).map((test) => ({ ...test, example: true }));
    return { ...problem, tests: readTests([...examples, ...tests.map((test) => ({ ...test, example: false }))]) };
  }

  // Whole seconds, as Codeforces gives them. The database would otherwise round up,
  // and a solve in that same second would look as if it came before.
  const wholeSecond = () => new Date(Math.floor(Date.now() / 1000) * 1000);
  const full = () => `The list can hold at most ${MAX_PROBLEMS} problems`;

  /** The lead's team, with every id given being a member of it. */
  async function leading(user, studentIds) {
    const team = await model.teamLedBy(user.id);
    if (!team) throw forbidden('Only a team lead can do that');
    const members = new Set((await model.activeStudents({ teamId: team.id })).map((m) => m.id));
    if (studentIds.some((id) => !members.has(id))) throw forbidden('Choose members of your own team');
    return team;
  }

  /** The topic named in a request, or null for none. */
  async function topicFor(value) {
    const id = v.optionalId(value, 'Topic');
    if (id !== null && !(await model.topic(id))) throw v.bad('That topic no longer exists');
    return id;
  }

  const topicName = (body) => v.text(body?.name, 'Topic name', { max: 80 });
  const nameTaken = (error) => (isDuplicate(error) ? conflict('A topic with that name already exists') : error);

  /** One team's students, and how the assignment is recorded for them. */
  async function teamGroup(teamId) {
    const name = await model.teamName(teamId);
    if (!name) throw notFound('Team');
    return { students: await model.activeStudents({ teamId }), via: `team:${name}` };
  }

  /**
   * The students a choice such as "year 2" or "these teams" stands for, in groups that each record how
   * they got it, and all their ids.
   */
  async function chosen(body) {
    let groups = null;
    let students;
    let via;
    if (body?.to === 'everyone') {
      students = await model.activeStudents();
      via = 'everyone';
    } else if (body?.to === 'year') {
      const year = v.year(body.year);
      if (!year) throw v.bad('Choose a year');
      students = await model.activeStudents({ year });
      via = `year:${year}`;
    } else if (body?.to === 'section') {
      const sectionId = v.id(body.sectionId, 'Section');
      const section = await model.section(sectionId);
      if (!section) throw notFound('Section');
      students = await model.activeStudents({ sectionId });
      via = `section:${sectionLabel(section.year, section.name)}`;
    } else if (body?.to === 'team') {
      groups = [await teamGroup(v.id(body.teamId, 'Team'))];
    } else if (body?.to === 'teams') {
      groups = await Promise.all(v.idList(body.teamIds).map(teamGroup));
    } else if (body?.to === 'students') {
      const ids = v.idList(body.studentIds);
      students = await model.activeStudents({ ids });
      if (students.length !== ids.length) throw v.bad('Only active students can be chosen');
      via = 'chosen';
    } else throw v.bad('Choose who gets it');
    groups = (groups ?? [{ students, via }]).filter((group) => group.students.length).map((group) => ({ ids: group.students.map((s) => s.id), via: group.via }));
    if (!groups.length) throw v.bad('No students match that choice');
    return { groups, ids: [...new Set(groups.flatMap((group) => group.ids))] };
  }

  /** Gives each problem to each group, inside one transaction. Returns how many were new. */
  async function give(user, problemIds, groups, due) {
    const added = await withTransaction(db, async (connection) => {
      let sum = 0;
      for (const problemId of problemIds) {
        for (const { ids, via } of groups) sum += await model.assign(connection, problemId, ids, user.id, via, due);
      }
      return sum;
    });
    if (due) await unlate(problemIds);
    return added;
  }

  /** Sets or removes the deadline of problems, for everyone who has them or only the students named. */
  async function moveDeadline(problemIds, body) {
    if (body?.due === undefined) throw v.bad('Choose a date, or remove the deadline');
    const due = day(body.due);
    const userIds = body.studentIds === undefined ? null : v.idList(body.studentIds);
    const changed = await withTransaction(db, async (connection) => {
      let sum = 0;
      for (const problemId of problemIds) sum += await model.setDue(connection, problemId, due, userIds);
      return sum;
    });
    await unlate(problemIds);
    return { changed };
  }

  return {
    /* ---------- Faculty ---------- */
    async list() {
      const [problems, assigned, toCheck, late, topics] = await Promise.all([
        model.problems(), model.assignments(), proof.waitingTotal(), proof.lateTotal(), model.topics(),
      ]);
      const day = today();
      return {
        xpEach: CODING_XP,
        toCheck,
        late,
        topics,
        problems: problems.map((problem) => {
          const rows = assigned.filter((row) => row.problemId === problem.id);
          const dues = new Set(rows.map((row) => row.due));
          return {
            ...shape(problem),
            // One deadline for all who have it, or none; `datesVary` when they differ.
            due: dues.size === 1 ? [...dues][0] : null,
            datesVary: dues.size > 1,
            overdue: rows.filter((row) => overdue(row, day)).length,
            assigned: rows.length,
            solved: rows.filter((row) => row.status === 'solved').length,
            waiting: rows.filter((row) => row.status === 'waiting').length,
            assignedTo: assignedWords(rows),
          };
        }),
      };
    },

    async detail(problemId) {
      const problem = await problemIn(problemId);
      const rows = await model.assignments({ problemId });
      const day = today();
      return {
        problem: withTests(problem),
        students: rows.map((row) => ({
          id: row.userId, name: row.name, regId: row.regId, team: row.team, status: row.status ?? 'open',
          due: row.due, overdue: overdue(row, day), late: Boolean(row.late), solvedAt: row.solvedAt,
        })),
      };
    },

    /* ---------- Topics ---------- */
    async addTopic(user, body) {
      const name = topicName(body);
      if ((await model.topics()).length >= MAX_TOPICS) throw conflict(`There can be at most ${MAX_TOPICS} topics`);
      try {
        return { id: await model.insertTopic(name, user.id), name };
      } catch (error) {
        throw nameTaken(error);
      }
    },

    async renameTopic(topicId, body) {
      const name = topicName(body);
      if (!(await model.topic(topicId))) throw notFound('Topic');
      try {
        await model.renameTopic(topicId, name);
      } catch (error) {
        throw nameTaken(error);
      }
      return { id: topicId, name };
    },

    /** Its problems stay, with no topic. */
    async removeTopic(topicId) {
      if (!(await model.removeTopic(topicId))) throw notFound('Topic');
    },

    /** Gives every problem of a topic to the chosen students. */
    async assignTopic(user, topicId, body) {
      if (!(await model.topic(topicId))) throw notFound('Topic');
      const problems = await model.topicProblems(topicId);
      if (!problems.length) throw v.bad('This topic has no problems yet');
      const due = day(body?.due);
      const { groups, ids } = await chosen(body);
      const added = await give(user, problems, groups, due);
      return { added, students: ids.length, problems: problems.length };
    },

    /** One deadline for every problem of a topic. */
    async topicDeadline(topicId, body) {
      if (!(await model.topic(topicId))) throw notFound('Topic');
      const problems = await model.topicProblems(topicId);
      if (!problems.length) throw v.bad('This topic has no problems yet');
      return moveDeadline(problems, body);
    },

    /**
     * A later deadline for chosen students of chosen problems, as Late work lists them:
     * `{ due, items: [{ problemId, userId }] }`. Waiting work that is now on time leaves Late work.
     */
    async extend(body) {
      const due = day(body?.due);
      if (!due) throw v.bad('Choose the new deadline');
      if (due < today()) throw v.bad('Choose today or a later day');
      if (!Array.isArray(body.items) || !body.items.length) throw v.bad('Choose at least one student');
      if (body.items.length > 2000) throw v.bad('Choose at most 2000 at a time');
      const byProblem = new Map();
      for (const entry of body.items) {
        const problemId = v.id(entry?.problemId, 'Problem');
        byProblem.set(problemId, [...(byProblem.get(problemId) ?? []), v.id(entry?.userId, 'Student')]);
      }
      const changed = await withTransaction(db, async (connection) => {
        let sum = 0;
        for (const [problemId, userIds] of byProblem) sum += await model.setDue(connection, problemId, due, [...new Set(userIds)]);
        return sum;
      });
      await unlate([...byProblem.keys()]);
      return { changed };
    },

    async deadline(problemId, body) {
      await problemIn(problemId);
      return moveDeadline([problemId], body);
    },

    /**
     * From a link, or written by the faculty: a title and the problem itself. It may go under a topic, and
     * with `giveToTopic` it is given to those who already have something from that topic.
     */
    async add(user, body) {
      const problem = { ...readProblem(body), topicId: await topicFor(body?.topicId) };
      if ((await model.countProblems()) >= MAX_PROBLEMS) throw conflict(full());
      const students = problem.topicId && body.giveToTopic === true ? await model.topicStudents(problem.topicId) : [];
      try {
        const id = await withTransaction(db, async (connection) => {
          const made = await model.insertProblem(problem, user.id, wholeSecond(), connection);
          if (students.length) await model.assign(connection, made, students, user.id, 'added', null);
          return made;
        });
        return { ...withTests(await model.problem(id)), given: students.length };
      } catch (error) {
        throw isDuplicate(error) ? conflict('That problem is already in your list') : error;
      }
    },

    /**
     * Many problems from a file: `rows` of { row, url, title, description }. Rows that cannot be added are
     * listed with the reason; `dryRun` adds nothing and only says what would happen.
     */
    async upload(user, body) {
      const rows = body?.rows;
      if (!Array.isArray(rows) || !rows.length) throw v.bad('The file has no problems');
      if (rows.length > UPLOAD_MAX) throw v.bad(`Upload at most ${UPLOAD_MAX} problems at a time`);
      const topicId = await topicFor(body.topicId);
      const students = topicId && body.giveToTopic === true ? await model.topicStudents(topicId) : [];
      const held = await model.problems();
      const keys = new Set(held.map((problem) => problem.problemKey));
      const written = new Set(held.filter((problem) => problem.platform === 'own').map((problem) => titleKey(problem.title)));
      const inFile = new Map(); // key or title -> the row that had it first
      const ready = [];
      const skipped = [];
      for (const given of rows) {
        const row = v.id(given?.row, 'Row');
        try {
          const problem = readRow(given);
          const own = problem.platform === 'own';
          const mark = own ? `title:${titleKey(problem.title)}` : problem.key;
          if (own ? written.has(titleKey(problem.title)) : keys.has(problem.key)) {
            // Uploading into a topic does not move a problem that is already there.
            throw conflict(topicId ? 'Already in your list. Open it there to move it into a topic.' : 'That problem is already in your list');
          }
          if (inFile.has(mark)) throw conflict(`The same problem as row ${inFile.get(mark)}`);
          if (held.length + ready.length >= MAX_PROBLEMS) throw conflict(full());
          inFile.set(mark, row);
          ready.push({ row, problem });
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          skipped.push({ row, reason: error.message });
        }
      }
      const view = ready.map(({ row, problem }) => ({
        row, title: problem.title, url: problem.url, site: platformName(problem), auto: problem.platform === 'codeforces',
        examples: problem.tests?.filter((test) => test.example).length ?? 0, hidden: problem.tests?.filter((test) => !test.example).length ?? 0,
      }));
      if (body.dryRun === true) return { created: 0, ready: view, skipped };
      try {
        await withTransaction(db, async (connection) => {
          const now = wholeSecond();
          // The list shows the newest first, so the last row goes in first and the file's order is kept.
          for (const { problem } of [...ready].reverse()) {
            const id = await model.insertProblem({ ...problem, topicId }, user.id, now, connection);
            if (students.length) await model.assign(connection, id, students, user.id, 'added', null);
          }
        });
      } catch (error) {
        throw isDuplicate(error) ? conflict('Your list changed while adding. Choose the file again.') : error;
      }
      return { created: ready.length, ready: view, skipped };
    },

    /** Changes the title, and the description and topic when given. A written problem cannot lose its text. */
    async change(problemId, body) {
      const problem = await problemIn(problemId);
      await model.change(problemId, {
        title: v.text(body?.title, 'Title', { max: 160 }),
        description: body?.description === undefined ? problem.description : readDescription(body.description, { required: problem.platform === 'own' }),
        tests: body?.tests === undefined ? fromJson(problem.tests) : readTests(body.tests),
        topicId: body?.topicId === undefined ? problem.topicId : await topicFor(body.topicId),
      });
      return withTests(await model.problem(problemId));
    },

    /** XP already earned stays. */
    async remove(problemId) {
      if (!(await model.removeProblem(problemId))) throw notFound('Problem');
    },

    async assign(user, problemId, body) {
      await problemIn(problemId);
      const due = day(body?.due);
      const { groups, ids } = await chosen(body);
      return { added: await give(user, [problemId], groups, due), total: ids.length };
    },

    async unassign(problemId, body) {
      await problemIn(problemId);
      const ids = body?.all === true ? null : v.idList(body?.studentIds);
      return { removed: await model.unassign(problemId, ids) };
    },

    /* ---------- Students ---------- */
    mine,

    async connect(user, body) {
      const name = readHandle(body?.handle);
      const holder = await model.handleHolder(name);
      if (holder && holder !== user.id) throw conflict('Another student has connected that name. Ask your faculty.');
      await model.startChallenge(user.id, name, CHALLENGES[randomInt(CHALLENGES.length)], new Date());
      return mine(user);
    },

    /** Looks for the compile error the student was asked to send, which only the account's owner could send. */
    async verify(user) {
      const held = await model.handle(user.id);
      if (!held) throw conflict('Enter your Codeforces name first');
      if (held.verified) return mine(user);
      if (!held.challengeAt || Date.now() - held.challengeAt.getTime() >= CHALLENGE_MS) throw conflict('The 10 minutes are over. Start again.');
      if (Date.now() - (verifiedAt.get(user.id) ?? 0) < VERIFY_EVERY_MS) throw conflict('Wait a few seconds, then press Check again');
      verifiedAt.set(user.id, Date.now());

      const submissions = await codeforces.submissions(held.handle, 20);
      // A minute of slack, in case the two clocks differ.
      const from = held.challengeAt.getTime() - 60_000;
      const sent = submissions.some((s) => s.verdict === 'COMPILATION_ERROR' && s.problem
        && codeforcesKey(s.problem.contestId, s.problem.index) === held.challengeKey && s.creationTimeSeconds * 1000 >= from);
      if (!sent) throw conflict(`No compile error for problem ${held.challengeKey.replace('-', '')} from ${held.handle} yet. Send one, wait for it to be judged, then press Check.`);
      try {
        await model.verify(user.id, held.handle);
      } catch (error) {
        throw isDuplicate(error) ? conflict('Another student has connected that name. Ask your faculty.') : error;
      }
      // Anything already solved shows at once; a failure here is put right by the next check.
      await refresh(user.id).catch(() => {});
      return mine(user);
    },

    async disconnect(user) {
      await model.forgetHandle(user.id);
      return mine(user);
    },

    async check(user) {
      const held = await model.handle(user.id);
      if (!held?.verified) throw conflict('Connect your Codeforces name first');
      if (held.checkedAt && Date.now() - held.checkedAt.getTime() < CHECK_EVERY_MS) throw conflict('Checked a moment ago. Try again in a minute.');
      const { earned, late } = await refresh(user.id);
      return { ...(await mine(user)), newlyEarned: earned, newlyLate: late };
    },

    /* ---------- Team leads ---------- */
    async leadAssign(user, body) {
      const problemId = v.id(body?.problemId, 'Problem');
      const ids = v.idList(body?.studentIds);
      await leading(user, ids);
      await problemIn(problemId);
      const due = day(body?.due);
      await withTransaction(db, (connection) => model.assign(connection, problemId, ids, user.id, 'lead', due));
      if (due) await unlate([problemId]);
      return mine(user);
    },

    /** A lead takes back only what leads gave, never what faculty assigned. */
    async leadUnassign(user, body) {
      const problemId = v.id(body?.problemId, 'Problem');
      const ids = v.idList(body?.studentIds);
      await leading(user, ids);
      if (!(await model.unassign(problemId, ids, ['lead', 'topic']))) throw forbidden('Only your faculty can remove that one');
      return mine(user);
    },

    /** The regular look at Codeforces, run on a timer. Returns how many students were checked. */
    async sweep(limit = 300) {
      let done = 0;
      for (const userId of await model.toCheck(limit)) {
        try {
          await refresh(userId);
          done += 1;
        } catch (error) {
          // A name that no longer exists must not stop the rest; an unreachable site stops this round.
          if (error.code === 'no_handle') await model.checked(userId, new Date());
          else break;
        }
      }
      return done;
    },

    /** The faculty's list in short, for picking problems in a team topic. */
    bank: async () => (await model.problems()).map(shape),
    shape,
  };
}
