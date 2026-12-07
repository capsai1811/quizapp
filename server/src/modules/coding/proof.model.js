// SQL for screenshot proof: what a student sent, who looked at it, and the pictures' rows.
import { fromJson, marks } from '../../lib/sql.js';
import { WITH_LEAD } from './stage.js';

const LIVE_STUDENT = "u.role = 'student' AND u.deleted_at IS NULL AND u.active = 1";
const SHOT = 'h.id, h.problem_id AS problemId, h.user_id AS userId, h.stored_name AS storedName, h.mime';
const ASSIGNED = 'EXISTS (SELECT 1 FROM coding_assignments a WHERE a.problem_id = s.problem_id AND a.user_id = s.user_id)';
// What each review list holds, and its order. A waiting solve needs the problem still assigned.
const WAITING = `s.status = 'waiting' AND ${ASSIGNED}`;
const OLDEST = 's.sent_at, s.problem_id, s.user_id';
/** Confirmed and sent back; `late` limits them to late work (1) or the rest (0). */
const decided = (late = null) => {
  const only = late === null ? '' : ` AND s.late = ${late}`;
  return {
    confirmed: { where: `s.status = 'solved' AND s.decided_at IS NOT NULL${only}`, order: 's.decided_at DESC, s.problem_id, s.user_id' },
    rejected: { where: `s.status = 'rejected'${only}`, order: 's.decided_at DESC, s.problem_id, s.user_id' },
  };
};
const DECIDED = decided();
/** The lists faculty see, the late-work lists, and the lists a team lead sees. `waiting` is always "waiting for you". */
export const FACULTY_VIEWS = {
  waiting: { where: `${WAITING} AND s.late = 0 AND NOT ${WITH_LEAD}`, order: OLDEST },
  leads: { where: `${WAITING} AND ${WITH_LEAD}`, order: OLDEST },
  ...decided(0),
};
export const LATE_VIEWS = {
  waiting: { where: `${WAITING} AND s.late = 1`, order: OLDEST },
  ...decided(1),
};
export const LEAD_VIEWS = {
  waiting: { where: `${WAITING} AND ${WITH_LEAD}`, order: OLDEST },
  faculty: { where: `${WAITING} AND s.lead_checked_at IS NOT NULL`, order: OLDEST },
  ...DECIDED,
};

/** Limits a query to some students; an empty list means none. */
function only(userIds, params, column = 's.user_id') {
  if (!userIds) return '';
  params.push(...userIds);
  return userIds.length ? ` AND ${column} IN (${marks(userIds)})` : ' AND 1 = 0';
}

// Someone else has sent the very same file (or the file it was shrunk from), for any problem.
const SAME_FILE = `EXISTS (SELECT 1 FROM coding_shots h JOIN coding_shots o ON o.user_id <> h.user_id
    AND (o.file_hash IN (h.file_hash, h.source_hash) OR o.source_hash IN (h.file_hash, h.source_hash))
  WHERE h.problem_id = s.problem_id AND h.user_id = s.user_id)`;
// Someone else sent the same code (by its fingerprint) for this problem.
const SAME_CODE = 'EXISTS (SELECT 1 FROM coding_solves o WHERE o.problem_id = s.problem_id AND o.code_key = s.code_key AND o.user_id <> s.user_id)';
const PROBLEM_WHERE = (test) => `EXISTS (SELECT 1 FROM coding_problems fp WHERE fp.id = s.problem_id AND ${test})`;

/**
 * Narrows a review list: `q` (a LIKE pattern) matches the name, reg ID or problem title; `topicId` (0 for
 * no topic); `teamId` (0 for no team); `since` the earliest sending time; `same` only work sharing a file
 * with someone else; `problemId` and `userId` one problem or student.
 */
function narrow(filter, params) {
  if (!filter) return '';
  let sql = '';
  if (filter.q) {
    sql += ` AND (u.name LIKE ? OR u.reg_id LIKE ? OR ${PROBLEM_WHERE('fp.title LIKE ?')})`;
    params.push(filter.q, filter.q, filter.q);
  }
  if (filter.topicId === 0) sql += ` AND ${PROBLEM_WHERE('fp.topic_id IS NULL')}`;
  else if (filter.topicId) {
    sql += ` AND ${PROBLEM_WHERE('fp.topic_id = ?')}`;
    params.push(filter.topicId);
  }
  if (filter.teamId === 0) sql += ' AND NOT EXISTS (SELECT 1 FROM team_members fm WHERE fm.user_id = s.user_id)';
  else if (filter.teamId) {
    sql += ' AND EXISTS (SELECT 1 FROM team_members fm WHERE fm.user_id = s.user_id AND fm.team_id = ?)';
    params.push(filter.teamId);
  }
  if (filter.problemId) {
    sql += ' AND s.problem_id = ?';
    params.push(filter.problemId);
  }
  if (filter.userId) {
    sql += ' AND s.user_id = ?';
    params.push(filter.userId);
  }
  if (filter.since) {
    sql += ' AND s.sent_at >= ?';
    params.push(filter.since);
  }
  if (filter.same) sql += ` AND ${SAME_FILE}`;
  if (filter.check === 'pass') sql += " AND s.check_result = 'pass'";
  else if (filter.check === 'fail') sql += " AND s.check_result IN ('fail', 'error')";
  else if (filter.check === 'none') sql += ' AND s.check_result IS NULL';
  if (filter.copy === 'same') sql += ` AND s.code_key IS NOT NULL AND ${SAME_CODE}`;
  else if (filter.copy === 'own') sql += ` AND s.code_key IS NOT NULL AND NOT ${SAME_CODE}`;
  return sql;
}

/** How a review list can be grouped: each group's key (0 for none) and name. */
export const GROUP_BY = {
  problem: { key: 's.problem_id', title: 'MIN(p.title)', field: 'problemId' },
  student: { key: 's.user_id', title: "MIN(CONCAT(u.name, ' · ', u.reg_id))", field: 'userId' },
  team: { key: 'COALESCE(t.id, 0)', title: 'MIN(t.name)', field: 'teamId' },
  topic: { key: 'COALESCE(p.topic_id, 0)', title: 'MIN(ct.name)', field: 'topicId' },
};

export function proofModel(db) {
  /** How many are in one list. */
  async function count(where, userIds, filter) {
    const params = [];
    const scope = only(userIds, params) + narrow(filter, params);
    const [[row]] = await db.execute(
      `SELECT COUNT(*) AS n FROM coding_solves s JOIN users u ON u.id = s.user_id WHERE ${LIVE_STUDENT} AND ${where}${scope}`,
      params,
    );
    return Number(row.n);
  }

  return {
    /* ---------- Sending ---------- */
    /** The solve's state, held until the transaction ends. */
    async lock(connection, problemId, userId) {
      const [[row]] = await connection.execute('SELECT status FROM coding_solves WHERE problem_id = ? AND user_id = ? FOR UPDATE', [problemId, userId]);
      return row ?? null;
    },

    /** Code is the only thing a student sends. An older screenshot, link or note on the row is left as it was. */
    async send(connection, problemId, userId, { late, code, codeKey, pastes = 0, away = 0 }, now) {
      await connection.execute(
        `INSERT INTO coding_solves (problem_id, user_id, status, sent_at, late, code, code_key, tries, pastes, away) VALUES (?, ?, 'waiting', ?, ?, ?, ?, 1, ?, ?)
         ON DUPLICATE KEY UPDATE status = 'waiting', sent_at = ?, late = ?, reason = NULL, solved_at = NULL,
                                 decided_by = NULL, decided_at = NULL, faculty_only = 0, lead_checked_by = NULL, lead_checked_at = NULL,
                                 code = ?, code_key = ?, check_result = NULL, check_note = NULL, check_detail = NULL,
                                 tries = LEAST(tries + 1, 65535), pastes = LEAST(pastes + ?, 65535), away = LEAST(away + ?, 65535)`,
        [problemId, userId, now, late ? 1 : 0, code, codeKey, pastes, away, now, late ? 1 : 0, code, codeKey, pastes, away],
      );
    },

    /* ---------- The auto-check ---------- */
    async codeOf(problemId, userId, sentAt) {
      const [[row]] = await db.execute('SELECT code FROM coding_solves WHERE problem_id = ? AND user_id = ? AND sent_at = ?', [problemId, userId, sentAt]);
      return row?.code ?? null;
    },

    /** An earlier check of this very code on these very tests, so it is not run twice. */
    async sameCode(problemId, code, key) {
      const [rows] = await db.execute(
        `SELECT check_result AS result, check_note AS note, check_detail AS detail FROM coding_solves
          WHERE problem_id = ? AND code = ? AND check_result IS NOT NULL LIMIT 20`,
        [problemId, code],
      );
      const hit = rows.map((row) => ({ ...row, detail: fromJson(row.detail) })).find((row) => row.detail?.key === key);
      return hit ? { result: hit.result, note: hit.note, detail: hit.detail.tests } : null;
    },

    /** Kept only while it is still the same sending. */
    async saveCheck(problemId, userId, sentAt, { result, note, detail, key }) {
      await db.execute(
        'UPDATE coding_solves SET check_result = ?, check_note = ?, check_detail = ? WHERE problem_id = ? AND user_id = ? AND sent_at = ?',
        [result, note, JSON.stringify({ key, tests: detail }), problemId, userId, sentAt],
      );
    },

    /** Confirmed by passing every test: on time, still as it was sent. No lead step for judged code. */
    async autoConfirm(connection, { problemId, userId, sentAt, now }) {
      const [result] = await connection.execute(
        `UPDATE coding_solves s SET s.status = 'solved', s.solved_at = ?, s.decided_by = NULL, s.decided_at = ?, s.reason = NULL
          WHERE s.problem_id = ? AND s.user_id = ? AND s.sent_at = ? AND ${WAITING} AND s.late = 0`,
        [now, now, problemId, userId, sentAt],
      );
      return result.affectedRows > 0;
    },

    /** Sent back by a failed test, with what the student is told, while it is still as it was sent. */
    async autoReject(problemId, userId, sentAt, reason, now) {
      await db.execute(
        "UPDATE coding_solves SET status = 'rejected', reason = ?, decided_by = NULL, decided_at = ? WHERE problem_id = ? AND user_id = ? AND sent_at = ? AND status = 'waiting'",
        [reason, now, problemId, userId, sentAt],
      );
    },

    /* ---------- Looking ---------- */
    async shot(shotId) {
      const [[row]] = await db.execute(`SELECT ${SHOT} FROM coding_shots h WHERE h.id = ?`, [shotId]);
      return row ?? null;
    },

    /** Every picture row for these students, oldest position first. */
    async shotsOf(userIds) {
      if (!userIds.length) return [];
      const [rows] = await db.execute(
        `SELECT ${SHOT}, h.file_hash AS fileHash, h.source_hash AS sourceHash FROM coding_shots h
          WHERE h.user_id IN (${marks(userIds)}) ORDER BY h.problem_id, h.user_id, h.position`,
        userIds,
      );
      return rows;
    },

    /** Who else has sent one of these very files. */
    async sendersOf(hashes) {
      if (!hashes.length) return [];
      const [rows] = await db.execute(
        `SELECT h.user_id AS userId, h.file_hash AS fileHash, h.source_hash AS sourceHash, u.name
           FROM coding_shots h JOIN users u ON u.id = h.user_id
          WHERE h.file_hash IN (${marks(hashes)}) OR h.source_hash IN (${marks(hashes)})
          ORDER BY h.id`,
        [...hashes, ...hashes],
      );
      return rows;
    },

    /** Whether someone else sent this student's code for this problem. */
    /** Everyone who sent code with one of these fingerprints, first sent first. */
    async codeSenders(keys) {
      if (!keys.length) return [];
      const [rows] = await db.execute(
        `SELECT o.problem_id AS problemId, o.user_id AS userId, o.code_key AS codeKey, o.sent_at AS sentAt, u.name, u.reg_id AS regId
           FROM coding_solves o JOIN users u ON u.id = o.user_id
          WHERE o.code_key IN (${marks(keys)}) AND u.deleted_at IS NULL
          ORDER BY o.sent_at, o.user_id`,
        keys,
      );
      return rows;
    },

    /** `view` is one of the entries above. */
    async review({ view, userIds = null, filter = null, limit, offset = 0 }) {
      const params = [];
      const scope = only(userIds, params) + narrow(filter, params);
      const [rows] = await db.execute(
        `SELECT s.problem_id AS problemId, s.user_id AS userId, s.status, s.late, s.proof_url AS proofUrl, s.note, s.reason,
                p.description, p.topic_id AS topicId, s.code, s.code_key AS codeKey, s.check_result AS checkResult, s.check_note AS checkNote, s.check_detail AS checkDetail, s.tries, s.pastes, s.away, (SELECT ct.name FROM coding_topics ct WHERE ct.id = p.topic_id) AS topic,
                (SELECT DATE_FORMAT(a.due_on, '%Y-%m-%d') FROM coding_assignments a WHERE a.problem_id = s.problem_id AND a.user_id = s.user_id) AS due,
                s.sent_at AS sentAt, s.decided_at AS decidedAt, s.faculty_only AS facultyOnly,
                d.name AS decidedBy, d.role AS decidedByRole, c.name AS checkedBy, s.lead_checked_at AS checkedAt,
                u.name, u.reg_id AS regId, t.name AS team, p.title, p.platform, p.url
           FROM coding_solves s JOIN users u ON u.id = s.user_id JOIN coding_problems p ON p.id = s.problem_id
           LEFT JOIN users d ON d.id = s.decided_by
           LEFT JOIN users c ON c.id = s.lead_checked_by
           LEFT JOIN team_members m ON m.user_id = s.user_id
           LEFT JOIN teams t ON t.id = m.team_id
          WHERE ${LIVE_STUDENT} AND ${view.where}${scope}
          ORDER BY ${view.order}
          LIMIT ? OFFSET ?`,
        [...params, String(limit), String(offset)],
      );
      return rows;
    },

    /** What the review lists can be narrowed to. */
    async choices() {
      const [[topics], [teams]] = await Promise.all([
        db.query('SELECT id, name FROM coding_topics ORDER BY name'),
        db.query('SELECT id, name FROM teams ORDER BY name'),
      ]);
      return { topics, teams };
    },

    async counts({ views, userIds = null, filter = null }) {
      const result = {};
      for (const [view, { where }] of Object.entries(views)) result[view] = await count(where, userIds, filter);
      return result;
    },

    total: ({ view, userIds = null, filter = null }) => count(view.where, userIds, filter),

    /** One list's groups, by name, each with how many it holds and how many share a file with someone else. */
    async groups({ view, userIds = null, filter = null, by, limit }) {
      const params = [];
      const scope = only(userIds, params) + narrow(filter, params);
      const [rows] = await db.execute(
        `SELECT ${by.key} AS gkey, ${by.title} AS gname, MIN(ct.name) AS topic, COUNT(*) AS n,
                SUM(CASE WHEN ${SAME_FILE} THEN 1 ELSE 0 END) AS flagged
           FROM coding_solves s JOIN users u ON u.id = s.user_id JOIN coding_problems p ON p.id = s.problem_id
           LEFT JOIN coding_topics ct ON ct.id = p.topic_id
           LEFT JOIN team_members m ON m.user_id = s.user_id
           LEFT JOIN teams t ON t.id = m.team_id
          WHERE ${LIVE_STUDENT} AND ${view.where}${scope}
          GROUP BY gkey
          ORDER BY ${by.title} IS NULL, ${by.title}, gkey
          LIMIT ?`,
        [...params, String(limit)],
      );
      return rows.map((row) => ({ key: Number(row.gkey), title: row.gname, topic: row.topic, count: Number(row.n), flagged: Number(row.flagged) }));
    },

    /* ---------- Deciding ---------- */
    /**
     * Confirms or sends back one waiting solve. `sentAt`, when given, is what the checker was looking at,
     * so pictures the student has since replaced are never confirmed unseen.
     */
    async decide(connection, { problemId, userId, ok, reason, by, now, sentAt, lead, again = false }) {
      const params = [ok ? 'solved' : 'rejected', reason, ok ? now : null, by, now, problemId, userId];
      let extra = '';
      if (sentAt) {
        extra += ' AND s.sent_at = ?';
        params.push(sentAt);
      }
      // A lead may only decide what is waiting for a lead.
      if (lead) extra += ` AND ${WITH_LEAD}`;
      const [result] = await connection.execute(
        `UPDATE coding_solves s SET s.status = ?, s.reason = ?, s.solved_at = ?, s.decided_by = ?, s.decided_at = ?
          WHERE s.problem_id = ? AND s.user_id = ? AND (s.status = 'waiting'${again ? " OR (s.status = 'rejected' AND s.late = 1)" : ''})${extra}`,
        params,
      );
      return result.affectedRows > 0;
    },

    /** A lead has looked and it is right: it goes on to the faculty, still waiting and with no XP. */
    async pass(connection, { problemId, userId, by, now, sentAt }) {
      const params = [by, now, problemId, userId];
      if (sentAt) params.push(sentAt);
      const [result] = await connection.execute(
        `UPDATE coding_solves s SET s.lead_checked_by = ?, s.lead_checked_at = ?
          WHERE s.problem_id = ? AND s.user_id = ?${sentAt ? ' AND s.sent_at = ?' : ''} AND ${WITH_LEAD}`,
        params,
      );
      return result.affectedRows > 0;
    },

    /** Puts a solve a person confirmed back to waiting, for faculty alone to decide. */
    async reopen(connection, problemId, userId) {
      const [result] = await connection.execute(
        `UPDATE coding_solves SET status = 'waiting', solved_at = NULL, decided_by = NULL, decided_at = NULL, faculty_only = 1
          WHERE problem_id = ? AND user_id = ? AND status = 'solved' AND decided_at IS NOT NULL`,
        [problemId, userId],
      );
      return result.affectedRows > 0;
    },

    async takeBackAward(connection, userId, problemKey) {
      const [[row]] = await connection.execute('SELECT xp FROM coding_awards WHERE user_id = ? AND problem_key = ? FOR UPDATE', [userId, problemKey]);
      if (!row) return;
      await connection.execute('DELETE FROM coding_awards WHERE user_id = ? AND problem_key = ?', [userId, problemKey]);
      // Never below zero: the column cannot hold it.
      await connection.execute('UPDATE user_xp SET xp = IF(xp > ?, xp - ?, 0) WHERE user_id = ?', [row.xp, row.xp, userId]);
    },

    /* ---------- Keeping the disk tidy ---------- */
    async expired(before, limit = 500) {
      const [rows] = await db.execute(
        `SELECT h.id, h.stored_name AS storedName FROM coding_shots h
           JOIN coding_solves s ON s.problem_id = h.problem_id AND s.user_id = h.user_id
          WHERE h.stored_name IS NOT NULL AND s.status <> 'waiting' AND s.decided_at < ?
          LIMIT ?`,
        [before, String(limit)],
      );
      return rows;
    },

    async forgetFiles(shotIds) {
      if (shotIds.length) await db.execute(`UPDATE coding_shots SET stored_name = NULL WHERE id IN (${marks(shotIds)})`, shotIds);
    },

    async storedNames() {
      const [rows] = await db.query('SELECT stored_name AS storedName FROM coding_shots WHERE stored_name IS NOT NULL');
      return new Set(rows.map((row) => row.storedName));
    },
  };
}
