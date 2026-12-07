// What Settings allows. Until a value is saved there, everything is offered.
import { fromJson } from '../../lib/sql.js';
import { proctorSite } from '../proctoring/config.js';
import { PROCTOR_MODES, QUESTION_TYPES } from './rules.js';

/** How long a student may be away, and how often the exam page checks in. */
export async function examOptions(db) {
  const [rows] = await db.query("SELECT name, value FROM settings WHERE name IN ('away_limit_sec', 'ping_sec')");
  const saved = Object.fromEntries(rows.map((row) => [row.name, fromJson(row.value)]));
  const within = (value, min, max, fallback) => (Number.isInteger(Number(value)) && value >= min && value <= max ? Number(value) : fallback);
  const pingSec = within(saved.ping_sec, 2, 5, 5);
  return { pingSec, awayLimitSec: within(saved.away_limit_sec, pingSec + 3, 600, 15) };
}

/** Whether new, bulk-created and reset accounts must change the default password. They do, unless switched off. */
export async function forcePasswordChange(db) {
  const [rows] = await db.query("SELECT value FROM settings WHERE name = 'force_password_change'");
  return rows.length ? fromJson(rows[0].value) !== false : true;
}

export async function quizOptions(db) {
  const [rows] = await db.query("SELECT name, value FROM settings WHERE name IN ('question_types', 'proctor_modes', 'proctor_default')");
  const saved = Object.fromEntries(rows.map((row) => [row.name, fromJson(row.value)]));
  const subset = (value, all) => {
    const list = Array.isArray(value) ? all.filter((item) => value.includes(item)) : [];
    return list.length ? list : all;
  };
  const proctorModes = subset(saved.proctor_modes, PROCTOR_MODES);
  const site = await proctorSite(db);
  return {
    questionTypes: subset(saved.question_types, QUESTION_TYPES),
    proctorModes,
    proctorDefault: proctorModes.includes(saved.proctor_default) ? saved.proctor_default : proctorModes[0],
    proctorDefaults: site.rules,
    allowCustom: site.allowCustom,
    camera: site.camera,
  };
}

/** Faculty's own XP amounts: off until switched on. */
export async function xpOptions(db) {
  const [rows] = await db.query("SELECT name, value FROM settings WHERE name IN ('custom_xp', 'xp_max')");
  const saved = Object.fromEntries(rows.map((row) => [row.name, fromJson(row.value)]));
  const max = Number(saved.xp_max);
  return {
    customXp: saved.custom_xp === true,
    xpMax: Number.isInteger(max) && max >= 1 && max <= 1000 ? max : 100,
  };
}
