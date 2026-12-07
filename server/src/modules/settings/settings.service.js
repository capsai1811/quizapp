// The faculty's settings for the whole app: what can be chosen for a quiz, how proctoring behaves,
// the exam timing and new accounts. Each is one row in `settings`; one not saved yet has its default.
import { withTransaction } from '../../lib/sql.js';
import * as v from '../../lib/validate.js';
import { defaultsFor, photoSettings, proctorSite, readCustom } from '../proctoring/config.js';
import { proctoringModel } from '../proctoring/proctoring.model.js';
import { examOptions, forcePasswordChange, quizOptions, xpOptions } from '../quizzes/options.js';
import { PROCTOR_MODES, QUESTION_TYPES } from '../quizzes/rules.js';

const RULE_MODES = ['warnings', 'full'];

function whole(value, label, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw v.bad(`${label} must be from ${min} to ${max}`);
  return value;
}

function some(value, all, message) {
  if (!Array.isArray(value) || !value.length || !value.every((item) => all.includes(item))) throw v.bad(message);
  return all.filter((item) => value.includes(item));
}

/** The name each field has in the table, and its check. */
const FIELDS = {
  questionTypes: ['question_types', (value) => some(value, QUESTION_TYPES, 'Allow at least one question type')],
  proctorModes: ['proctor_modes', (value) => some(value, PROCTOR_MODES, 'Offer at least one proctoring mode')],
  proctorDefault: ['proctor_default', (value) => {
    if (!PROCTOR_MODES.includes(value)) throw v.bad('Choose the usual proctoring mode');
    return value;
  }],
  camera: ['camera_proctoring', (value) => v.bool(value, 'Camera proctoring')],
  allowCustom: ['quiz_custom', (value) => v.bool(value, 'Quizzes may be customised')],
  photoDays: ['photo_days', (value) => whole(value, 'Days to keep photos', 1, 365)],
  photoCeilingMb: ['photo_ceiling_mb', (value) => whole(value, 'Room for photos (MB)', 1, 2000)],
  pingSec: ['ping_sec', (value) => whole(value, 'Check-in every (seconds)', 2, 5)],
  awayLimitSec: ['away_limit_sec', (value) => whole(value, 'Away limit (seconds)', 5, 600)],
  forcePasswordChange: ['force_password_change', (value) => v.bool(value, 'Force a password change')],
  customXp: ['custom_xp', (value) => v.bool(value, 'Custom XP')],
  xpMax: ['xp_max', (value) => whole(value, 'Most XP at once', 1, 1000)],
};

export function settingsService(db) {
  const saved = proctoringModel(db);

  async function read() {
    const [quiz, site, photos, exam, force, used, xp] = await Promise.all([
      quizOptions(db), proctorSite(db), photoSettings(db), examOptions(db), forcePasswordChange(db), saved.storedBytes(), xpOptions(db),
    ]);
    return {
      questionTypes: quiz.questionTypes,
      proctorModes: quiz.proctorModes,
      proctorDefault: quiz.proctorDefault,
      camera: site.camera,
      allowCustom: site.allowCustom,
      rules: site.rules,
      // What "Put back as it came" goes back to.
      factoryRules: { warnings: defaultsFor('warnings'), full: defaultsFor('full') },
      photoMbUsed: Math.round((used / (1024 * 1024)) * 10) / 10,
      photoDays: photos.days,
      photoCeilingMb: Math.round(photos.ceilingBytes / (1024 * 1024)),
      pingSec: exam.pingSec,
      awayLimitSec: exam.awayLimitSec,
      forcePasswordChange: force,
      ...xp,
    };
  }

  /** Checks the change together with what is already saved, then writes only what was sent. */
  async function readChange(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw v.bad('Nothing to save');
    const unknown = Object.keys(body).find((key) => key !== 'rules' && !Object.hasOwn(FIELDS, key));
    if (unknown) throw v.bad(`There is no setting called ${unknown.slice(0, 40)}`);
    const now = await read();
    const rows = [];
    const next = { ...now };
    for (const [key, [name, check]] of Object.entries(FIELDS)) {
      if (!Object.hasOwn(body, key)) continue;
      next[key] = check(body[key]);
      rows.push([name, next[key]]);
    }

    if (Object.hasOwn(body, 'proctorDefault') && !next.proctorModes.includes(next.proctorDefault)) {
      throw v.bad('The usual proctoring mode must be one that is offered');
    }
    // Taking away the usual mode picks another one with it.
    if (!next.proctorModes.includes(next.proctorDefault)) rows.push(['proctor_default', next.proctorModes[0]]);
    if (next.awayLimitSec < next.pingSec + 3) throw v.bad(`The away limit must be at least ${next.pingSec + 3} seconds`);

    if (Object.hasOwn(body, 'rules')) {
      const given = body.rules;
      if (!given || typeof given !== 'object' || Array.isArray(given) || Object.keys(given).some((mode) => !RULE_MODES.includes(mode))) {
        throw v.bad('Proctoring options are not valid');
      }
      const rules = { ...now.rules };
      // null puts a mode back to how it came.
      for (const mode of Object.keys(given)) rules[mode] = readCustom(given[mode], mode, now.rules[mode]) ?? undefined;
      rows.push(['proctor_rules', rules]);
    }
    if (!rows.length) throw v.bad('Nothing to save');
    return rows;
  }

  return {
    read,
    async save(body, userId) {
      const rows = await readChange(body);
      await withTransaction(db, async (connection) => {
        for (const [name, value] of rows) {
          await connection.execute(
            `INSERT INTO settings (name, value, updated_by) VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE value = VALUES(value), updated_by = VALUES(updated_by)`,
            [name, JSON.stringify(value), userId],
          );
        }
      });
      return read();
    },
  };
}
