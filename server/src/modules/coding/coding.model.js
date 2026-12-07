// SQL for coding problems, assignments, solves, XP awards and Codeforces names.
import { marks } from '../../lib/sql.js';
import { WITH_LEAD } from './stage.js';

const PROBLEM = `p.id, p.platform, p.problem_key AS problemKey, p.title, p.url, p.description, p.tests, p.created_at AS createdAt,
  p.topic_id AS topicId, (SELECT ct.name FROM coding_topics ct WHERE ct.id = p.topic_id) AS topic`;
const LIVE_STUDENT = "u.role = 'student' AND u.deleted_at IS NULL AND u.active = 1";
const SOLVE = 's.status, s.late, s.proof_url AS proofUrl, s.note, s.reason, s.solved_at AS solvedAt, s.sent_at AS sentAt, s.tries, s.check_result AS checkResult, s.check_note AS checkNote, s.check_detail AS checkDetail';
const DUE = "DATE_FORMAT(a.due_on, '%Y-%m-%d') AS due";

export function codingModel(db) {
  return {
    /* ---------- Topics ---------- */
    /** Oldest first, each with how many current students have something from it. */
    async topics() {
      const [rows] = await db.query(
        `SELECT t.id, t.name,
                (SELECT COUNT(DISTINCT a.user_id) FROM coding_assignments a JOIN coding_problems p ON p.id = a.problem_id
                   JOIN users u ON u.id = a.user_id WHERE p.topic_id = t.id AND ${LIVE_STUDENT}) AS students
           FROM coding_topics t ORDER BY t.id`,
      );
      return rows.map((row) => ({ ...row, students: Number(row.students) }));
    },

    async topic(topicId) {
      const [[row]] = await db.execute('SELECT id, name FROM coding_topics WHERE id = ?', [topicId]);
      return row ?? null;
    },

    async insertTopic(name, userId) {
      const [result] = await db.execute('INSERT INTO coding_topics (name, created_by) VALUES (?, ?)', [name, userId]);
      return result.insertId;
    },

    async renameTopic(topicId, name) {
      await db.execute('UPDATE coding_topics SET name = ? WHERE id = ?', [name, topicId]);
    },

    async removeTopic(topicId) {
      const [result] = await db.execute('DELETE FROM coding_topics WHERE id = ?', [topicId]);
      return result.affectedRows > 0;
    },

    /** Current students who have at least one problem of this topic. */
    async topicStudents(topicId) {
      const [rows] = await db.execute(
        `SELECT DISTINCT a.user_id AS userId FROM coding_assignments a JOIN coding_problems p ON p.id = a.problem_id
           JOIN users u ON u.id = a.user_id WHERE p.topic_id = ? AND ${LIVE_STUDENT}`,
        [topicId],
      );
      return rows.map((row) => row.userId);
    },

    async topicProblems(topicId) {
      const [rows] = await db.execute('SELECT id FROM coding_problems WHERE topic_id = ? ORDER BY id', [topicId]);
      return rows.map((row) => row.id);
    },

    /* ---------- Problems ---------- */
    async problems() {
      const [rows] = await db.query(`SELECT ${PROBLEM} FROM coding_problems p ORDER BY p.id DESC`);
      return rows;
    },

    async problem(problemId) {
      const [[row]] = await db.execute(`SELECT ${PROBLEM} FROM coding_problems p WHERE p.id = ?`, [problemId]);
      return row ?? null;
    },

    async countProblems() {
      const [[row]] = await db.query('SELECT COUNT(*) AS n FROM coding_problems');
      return Number(row.n);
    },

    async insertProblem({ platform, key, title, url, description, tests = null, topicId = null }, userId, now, connection = db) {
      const [result] = await connection.execute(
        'INSERT INTO coding_problems (platform, problem_key, title, url, description, tests, topic_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [platform, key, title, url, description, tests && JSON.stringify(tests), topicId, userId, now],
      );
      return result.insertId;
    },

    async change(problemId, { title, description, tests, topicId }) {
      await db.execute('UPDATE coding_problems SET title = ?, description = ?, tests = ?, topic_id = ? WHERE id = ?', [title, description, tests && JSON.stringify(tests), topicId, problemId]);
    },

    async removeProblem(problemId) {
      const [result] = await db.execute('DELETE FROM coding_problems WHERE id = ?', [problemId]);
      return result.affectedRows > 0;
    },

    /* ---------- Who has what ---------- */
    async section(sectionId) {
      const [[row]] = await db.execute('SELECT year, name FROM sections WHERE id = ?', [sectionId]);
      return row ?? null;
    },

    async activeStudents({ year = null, ids = null, teamId = null, sectionId = null } = {}) {
      const where = [LIVE_STUDENT];
      const params = [];
      if (sectionId) {
        where.push('u.section_id = ?');
        params.push(sectionId);
      }
      if (year) {
        where.push('u.year = ?');
        params.push(year);
      }
      if (ids) {
        if (!ids.length) return [];
        where.push(`u.id IN (${marks(ids)})`);
        params.push(...ids);
      }
      if (teamId) {
        where.push('EXISTS (SELECT 1 FROM team_members m WHERE m.user_id = u.id AND m.team_id = ?)');
        params.push(teamId);
      }
      const [rows] = await db.execute(`SELECT u.id, u.reg_id AS regId, u.name, u.year FROM users u WHERE ${where.join(' AND ')} ORDER BY u.name, u.id`, params);
      return rows;
    },

    /**
     * Adds those who do not have it; those who do keep it, with the new due day if one is given.
     * A team lead's due day never replaces one set by faculty.
     */
    async assign(connection, problemId, userIds, by, via, due) {
      const leadOnly = via === 'lead' || via === 'topic' ? " AND via IN ('lead', 'topic')" : '';
      let added = 0;
      for (const userId of userIds) {
        const [result] = await connection.execute(
          'INSERT IGNORE INTO coding_assignments (problem_id, user_id, assigned_by, via, due_on) VALUES (?, ?, ?, ?, ?)',
          [problemId, userId, by, via, due],
        );
        if (result.affectedRows) added += 1;
        else if (due) await connection.execute(`UPDATE coding_assignments SET due_on = ? WHERE problem_id = ? AND user_id = ?${leadOnly}`, [due, problemId, userId]);
      }
      return added;
    },

    /** Sets or removes (null) the due day, for everyone who has the problem or only the students named. */
    async setDue(connection, problemId, due, userIds = null) {
      const only = userIds ? ` AND user_id IN (${marks(userIds)})` : '';
      const [result] = await connection.execute(`UPDATE coding_assignments SET due_on = ? WHERE problem_id = ?${only}`, [due, problemId, ...(userIds ?? [])]);
      return result.affectedRows;
    },

    async dueOf(problemId, userId) {
      const [[row]] = await db.execute(`SELECT ${DUE} FROM coding_assignments a WHERE a.problem_id = ? AND a.user_id = ?`, [problemId, userId]);
      return row?.due ?? null;
    },

    /** Waiting work marked late, with the day it is now due. */
    async lateWaiting(problemIds) {
      const [rows] = await db.execute(
        `SELECT s.problem_id AS problemId, s.user_id AS userId, s.sent_at AS sentAt, ${DUE}
           FROM coding_solves s JOIN coding_assignments a ON a.problem_id = s.problem_id AND a.user_id = s.user_id
          WHERE s.late = 1 AND s.status = 'waiting' AND s.problem_id IN (${marks(problemIds)})`,
        problemIds,
      );
      return rows;
    },

    async onTime(problemId, userId) {
      await db.execute("UPDATE coding_solves SET late = 0 WHERE problem_id = ? AND user_id = ? AND status = 'waiting'", [problemId, userId]);
    },

    async unassign(problemId, userIds = null, vias = null) {
      const where = ['problem_id = ?'];
      const params = [problemId];
      if (userIds) {
        where.push(`user_id IN (${marks(userIds)})`);
        params.push(...userIds);
      }
      if (vias) {
        where.push(`via IN (${marks(vias)})`);
        params.push(...vias);
      }
      const [result] = await db.execute(`DELETE FROM coding_assignments WHERE ${where.join(' AND ')}`, params);
      return result.affectedRows;
    },

    /** Every assignment to a current student, with how it stands. */
    async assignments({ problemId = null, userIds = null } = {}) {
      const where = [LIVE_STUDENT];
      const params = [];
      if (problemId) {
        where.push('a.problem_id = ?');
        params.push(problemId);
      }
      if (userIds) {
        if (!userIds.length) return [];
        where.push(`a.user_id IN (${marks(userIds)})`);
        params.push(...userIds);
      }
      const [rows] = await db.execute(
        `SELECT a.problem_id AS problemId, a.user_id AS userId, a.assigned_by AS assignedBy, a.via, ${DUE}, u.name, u.reg_id AS regId,
                (SELECT t.name FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.user_id = a.user_id) AS team, ${SOLVE}
           FROM coding_assignments a JOIN users u ON u.id = a.user_id
           LEFT JOIN coding_solves s ON s.problem_id = a.problem_id AND s.user_id = a.user_id
          WHERE ${where.join(' AND ')}
          ORDER BY u.name, u.id`,
        params,
      );
      return rows;
    },

    /** One student's problems, the nearest due first. */
    async mine(userId) {
      const [rows] = await db.execute(
        `SELECT ${PROBLEM}, ${DUE}, b.name AS fromName, b.role AS fromRole, a.assigned_by AS assignedBy, a.created_at AS givenAt, ${SOLVE}, ${WITH_LEAD} AS withLead,
                (SELECT w.xp FROM coding_awards w WHERE w.user_id = a.user_id AND w.problem_key = p.problem_key) AS earned
           FROM coding_assignments a JOIN coding_problems p ON p.id = a.problem_id
           LEFT JOIN users b ON b.id = a.assigned_by
           LEFT JOIN coding_solves s ON s.problem_id = a.problem_id AND s.user_id = a.user_id
          WHERE a.user_id = ?
          ORDER BY (a.due_on IS NULL), a.due_on, p.id DESC`,
        [userId],
      );
      return rows;
    },

    async isAssigned(problemId, userId) {
      const [[row]] = await db.execute('SELECT 1 AS ok FROM coding_assignments WHERE problem_id = ? AND user_id = ?', [problemId, userId]);
      return Boolean(row);
    },

    /* ---------- Solves and XP ---------- */
    async solve(problemId, userId) {
      const [[row]] = await db.execute('SELECT status FROM coding_solves WHERE problem_id = ? AND user_id = ?', [problemId, userId]);
      return row ?? null;
    },

    async markSolved(connection, problemId, userId, at) {
      await connection.execute(
        `INSERT INTO coding_solves (problem_id, user_id, status, solved_at) VALUES (?, ?, 'solved', ?)
         ON DUPLICATE KEY UPDATE status = 'solved', late = 0, solved_at = COALESCE(solved_at, ?), reason = NULL, decided_by = NULL, decided_at = NULL`,
        [problemId, userId, at, at],
      );
    },

    /** A solve found after its deadline: it waits for faculty, with no XP yet. */
    async lateSolve(problemId, userId, at) {
      await db.execute("INSERT IGNORE INTO coding_solves (problem_id, user_id, status, sent_at, late) VALUES (?, ?, 'waiting', ?, 1)", [problemId, userId, at]);
    },

    /** True when XP was given now; false when this problem had already earned it. */
    async award(connection, userId, problemKey, xp, now) {
      const [result] = await connection.execute('INSERT IGNORE INTO coding_awards (user_id, problem_key, xp, awarded_at) VALUES (?, ?, ?, ?)', [userId, problemKey, xp, now]);
      if (!result.affectedRows) return false;
      await connection.execute('INSERT INTO user_xp (user_id, xp) VALUES (?, ?) ON DUPLICATE KEY UPDATE xp = xp + ?', [userId, xp, xp]);
      return true;
    },

    async codingXp(userId) {
      const [[row]] = await db.execute('SELECT COALESCE(SUM(xp), 0) AS xp FROM coding_awards WHERE user_id = ?', [userId]);
      return Number(row.xp);
    },

    /* ---------- Codeforces names ---------- */
    async handle(userId) {
      const [[row]] = await db.execute(
        `SELECT handle, verified_handle AS verified, challenge_key AS challengeKey, challenge_at AS challengeAt, checked_at AS checkedAt
           FROM coding_handles WHERE user_id = ?`,
        [userId],
      );
      return row ?? null;
    },

    async handleHolder(name) {
      const [[row]] = await db.execute('SELECT user_id AS userId FROM coding_handles WHERE verified_handle = ?', [name.toLowerCase()]);
      return row?.userId ?? null;
    },

    async startChallenge(userId, name, key, now) {
      await db.execute(
        `INSERT INTO coding_handles (user_id, handle, challenge_key, challenge_at) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE handle = ?, verified_handle = NULL, challenge_key = ?, challenge_at = ?, checked_at = NULL`,
        [userId, name, key, now, name, key, now],
      );
    },

    async verify(userId, name) {
      await db.execute('UPDATE coding_handles SET verified_handle = ?, challenge_key = NULL, challenge_at = NULL WHERE user_id = ?', [name.toLowerCase(), userId]);
    },

    async checked(userId, now) {
      await db.execute('UPDATE coding_handles SET checked_at = ? WHERE user_id = ?', [now, userId]);
    },

    async forgetHandle(userId) {
      await db.execute('DELETE FROM coding_handles WHERE user_id = ?', [userId]);
    },

    /** The student's assigned Codeforces problems that could still change: unsolved, or solved with no XP yet. */
    async openCodeforces(userId) {
      const [rows] = await db.execute(
        `SELECT ${PROBLEM}, ${DUE}, s.status, s.faculty_only AS facultyOnly
           FROM coding_assignments a JOIN coding_problems p ON p.id = a.problem_id
           LEFT JOIN coding_solves s ON s.problem_id = a.problem_id AND s.user_id = a.user_id
          WHERE a.user_id = ? AND p.platform = 'codeforces'
            AND NOT EXISTS (SELECT 1 FROM coding_awards w WHERE w.user_id = a.user_id AND w.problem_key = p.problem_key)`,
        [userId],
      );
      return rows;
    },

    /** Students whose Codeforces work is worth checking, the longest unchecked first. */
    async toCheck(limit) {
      const [rows] = await db.execute(
        `SELECT h.user_id AS userId FROM coding_handles h JOIN users u ON u.id = h.user_id
          WHERE h.verified_handle IS NOT NULL AND ${LIVE_STUDENT}
            AND EXISTS (SELECT 1 FROM coding_assignments a JOIN coding_problems p ON p.id = a.problem_id
                         WHERE a.user_id = h.user_id AND p.platform = 'codeforces'
                           AND NOT EXISTS (SELECT 1 FROM coding_solves s WHERE s.problem_id = a.problem_id AND s.user_id = a.user_id AND s.status = 'solved'))
          ORDER BY (h.checked_at IS NOT NULL), h.checked_at LIMIT ?`,
        [String(limit)],
      );
      return rows.map((row) => row.userId);
    },

    /* ---------- Teams ---------- */
    async teamLedBy(userId) {
      const [[row]] = await db.execute(
        'SELECT t.id, t.name FROM teams t JOIN team_members m ON m.team_id = t.id AND m.user_id = t.lead_id WHERE t.lead_id = ?',
        [userId],
      );
      return row ?? null;
    },

    async teamName(teamId) {
      const [[row]] = await db.execute('SELECT name FROM teams WHERE id = ?', [teamId]);
      return row?.name ?? null;
    },
  };
}
