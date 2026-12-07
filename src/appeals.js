// Ban appeals: settings, submissions, cooldowns, staff decisions and the unban they cause.
//
// Rows live in the `ban_appeals` table created by migrations.js (v4), so the dashboard and the
// Discord layer read and write the same data. Every rule (open state, duplicates, cooldown,
// answers, decisions, the unban itself) is enforced here; features/appeals.js only draws and calls.
import { PermissionFlagsBits as P } from 'discord.js';
import { initAdvancedDb } from './advanced-db.js';
import { db, kv, sql } from './db.js';
import { emitEvent } from './event-bus.js';
import { embed, theme } from './theme.js';
import { formatDuration, ID_RE, truncate, UserError } from './util.js';

export const APPEAL_STATUSES = ['pending', 'info_requested', 'approved', 'denied'];
export const OPEN_STATUSES = ['pending', 'info_requested'];
export const DECISIONS = ['approved', 'denied', 'info_requested'];

export const STATUS_LABELS = {
  pending: 'Pending review',
  info_requested: 'More information requested',
  approved: 'Approved',
  denied: 'Denied',
};

export const STATUS_TONES = {
  pending: 'warning',
  info_requested: 'info',
  approved: 'success',
  denied: 'error',
};

export const STATUS_SLOTS = {
  pending: 'clock',
  info_requested: 'question',
  approved: 'success',
  denied: 'error',
};

const DAY_MS = 86_400_000;
const MAX_QUESTIONS = 10;
const MAX_ANSWER_MAX = 2000;
const MAX_INVITE = 500;

// Exact shape of the `ban_appeals` table created by migrations.js v4. Kept here, additively, so
// this module also works in a process that did not run the numbered migrations first (a script, a
// test, or the dashboard's stub harness).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS ban_appeals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  case_id INTEGER,
  form TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  channel_id TEXT,
  reviewed_by TEXT,
  decision_reason TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ban_appeals_guild_status ON ban_appeals (guild_id, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_ban_appeals_user ON ban_appeals (guild_id, user_id, id DESC);
`;

// Creates the appeal table and the shared case-history table. Safe to call on every boot.
export function ensureAppealSchema() {
  db.exec(SCHEMA);
  initAdvancedDb();
}

ensureAppealSchema();

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const configKey = (guildId) => `appeals:config:${guildId}`;

function defaultQuestions() {
  return [
    {
      id: 'why',
      label: 'Why should we lift your ban?',
      placeholder: 'Explain what happened, from your side.',
      required: true,
      maxLength: 1000,
    },
    {
      id: 'change',
      label: 'What will you do differently from now on?',
      placeholder: 'What has changed since the ban?',
      required: true,
      maxLength: 1000,
    },
  ];
}

function defaultConfig() {
  return {
    enabled: false,
    reviewChannelId: null,
    staffRoleIds: [],
    cooldownDays: 7,
    allowUnbanned: false,
    questions: defaultQuestions(),
    dmOnDecision: true,
    inviteUrl: '',
  };
}

// Kept as a frozen snapshot for callers that only need the shape (the dashboard).
export const DEFAULT_APPEALS_CONFIG = Object.freeze(defaultConfig());

// ---------------------------------------------------------------------------------------------
// Small helpers

function clampInt(value, fallback, min, max) {
  const num = Math.trunc(Number(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function roleIds(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list.map((id) => String(id ?? '').trim()).filter((id) => ID_RE.test(id)))];
}

function parseJson(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  try {
    const value = JSON.parse(String(raw));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------------------------
// Config

function normalizeQuestion(input, index) {
  if (!isObject(input)) return null;
  const label = truncate(String(input.label ?? input.question ?? '').trim(), 200);
  if (!label) return null;
  const id = String(input.id ?? '').replace(/[^\w-]/g, '').slice(0, 40) || `q${index + 1}`;
  return {
    id,
    label,
    placeholder: truncate(String(input.placeholder ?? '').trim(), 100),
    required: input.required !== false,
    maxLength: clampInt(input.maxLength, 1000, 20, MAX_ANSWER_MAX),
  };
}

// A full list replaces the form; anything unreadable falls back to the current (or default) form.
function normalizeQuestions(input, fallback) {
  if (input === undefined || input === null) return (fallback ?? []).map((question) => ({ ...question }));
  const list = Array.isArray(input) ? input : [];
  const seen = new Set();
  const questions = [];
  for (const item of list) {
    const question = normalizeQuestion(item, questions.length);
    if (!question) continue;
    while (seen.has(question.id)) question.id = `${question.id}x`;
    seen.add(question.id);
    questions.push(question);
    if (questions.length >= MAX_QUESTIONS) break;
  }
  if (!questions.length) throw new UserError('An appeal form needs at least one question with a label.');
  return questions;
}

function normalizeInvite(value, strict) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (text.length > MAX_INVITE) {
    if (strict) throw new UserError(`The invite link must be ${MAX_INVITE} characters or fewer.`);
    return '';
  }
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
    return text;
  } catch {
    if (strict) throw new UserError('The invite link must start with http:// or https://.');
    return '';
  }
}

function normalizeConfig(input, { strict = false } = {}) {
  const raw = isObject(input) ? input : {};
  let questions;
  try {
    questions = normalizeQuestions(raw.questions, defaultQuestions());
  } catch (error) {
    if (strict) throw error;
    questions = defaultQuestions();
  }
  return {
    enabled: raw.enabled === true,
    reviewChannelId: ID_RE.test(String(raw.reviewChannelId ?? '')) ? String(raw.reviewChannelId) : null,
    staffRoleIds: roleIds(raw.staffRoleIds),
    cooldownDays: clampInt(raw.cooldownDays, 7, 0, 365),
    allowUnbanned: raw.allowUnbanned === true,
    questions,
    dmOnDecision: raw.dmOnDecision !== false,
    inviteUrl: normalizeInvite(raw.inviteUrl, strict),
  };
}

export function getAppealsConfig(guildId) {
  const defaults = normalizeConfig({});
  const guild = String(guildId ?? '').trim();
  if (!guild) return defaults;
  const stored = kv.get(configKey(guild));
  if (!isObject(stored)) return defaults;
  return normalizeConfig({ ...defaults, ...stored });
}

// Merges a patch into the stored settings and validates the result. Throws a UserError on bad input.
export function saveAppealsConfig(guildId, patch = {}) {
  const guild = String(guildId ?? '').trim();
  if (!guild) throw new UserError('Pick a server first.');
  if (!isObject(patch)) throw new UserError('Appeal settings must be an object.');

  const merged = getAppealsConfig(guild);
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = value;
  }
  const next = normalizeConfig(merged, { strict: true });
  kv.set(configKey(guild), next);
  return next;
}

// ---------------------------------------------------------------------------------------------
// Rows

function parseAnswers(raw) {
  const list = Array.isArray(raw)
    ? raw
    : isObject(raw)
      ? Object.entries(raw).map(([id, answer]) => ({ id, answer }))
      : [];
  return list
    .filter((item) => isObject(item) && String(item.answer ?? item.value ?? '').trim())
    .map((item) => ({
      id: String(item.id ?? item.questionId ?? '').slice(0, 40),
      label: truncate(String(item.label ?? item.question ?? ''), 200),
      answer: String(item.answer ?? item.value ?? '').slice(0, MAX_ANSWER_MAX),
    }));
}

// The `form` column holds the tagged appeal: who asked, their short reason and the answers.
function parseForm(raw) {
  const value = parseJson(raw, {});
  if (Array.isArray(value)) return { userTag: '', reason: '', answers: parseAnswers(value) };
  if (!isObject(value)) return { userTag: '', reason: '', answers: [] };
  const meta = new Set(['userTag', 'user_tag', 'tag', 'reason', 'answers']);
  const answers = value.answers !== undefined
    ? parseAnswers(value.answers)
    : parseAnswers(Object.entries(value).filter(([key]) => !meta.has(key)).map(([id, answer]) => ({ id, answer })));
  return {
    userTag: truncate(String(value.userTag ?? value.user_tag ?? value.tag ?? ''), 100),
    reason: truncate(String(value.reason ?? ''), 1000),
    answers,
  };
}

function appealFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: String(row.guild_id ?? ''),
    userId: String(row.user_id ?? ''),
    caseId: numberOrNull(row.case_id),
    status: APPEAL_STATUSES.includes(row.status) ? row.status : 'pending',
    channelId: row.channel_id ? String(row.channel_id) : null,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    decisionReason: String(row.decision_reason ?? ''),
    createdAt: Number(row.created_at ?? 0),
    decidedAt: numberOrNull(row.decided_at),
    form: parseForm(row.form),
  };
}

const isOpen = (appeal) => OPEN_STATUSES.includes(appeal?.status);

function openAppealFor(guildId, userId) {
  return appealFromRow(sql(
    `SELECT * FROM ban_appeals
     WHERE guild_id = ? AND user_id = ? AND status IN ('pending', 'info_requested')
     ORDER BY id DESC LIMIT 1`,
  ).get(String(guildId), String(userId)));
}

// ---------------------------------------------------------------------------------------------
// Submissions

function rawAnswerMap(input) {
  const map = new Map();
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!isObject(item)) continue;
      const key = String(item.id ?? item.questionId ?? item.question ?? '').trim();
      if (key) map.set(key, item.answer ?? item.value ?? '');
    }
  } else if (isObject(input)) {
    for (const [key, value] of Object.entries(input)) map.set(String(key), value);
  }
  return map;
}

// Why the answers cannot be accepted, or the cleaned list in question order.
export function validateAppealAnswers(config, input) {
  const raw = rawAnswerMap(input);
  const questions = config?.questions ?? [];
  const errors = [];
  const answers = [];

  for (const question of questions) {
    const value = String(raw.get(question.id) ?? '').trim();
    if (!value) {
      if (question.required) errors.push(`"${question.label}" needs an answer.`);
      continue;
    }
    if (value.length > question.maxLength) {
      errors.push(`"${question.label}" must be ${question.maxLength} characters or fewer.`);
      continue;
    }
    answers.push({ id: question.id, label: question.label, answer: value });
  }

  return { ok: errors.length === 0, reason: errors[0] ?? null, errors, answers };
}

// Time left before this user may appeal again after a denial, or { active: false }.
export function appealCooldown(guildId, userId, config = null) {
  const conf = config ?? getAppealsConfig(guildId);
  const days = Math.max(0, Math.floor(Number(conf.cooldownDays) || 0));
  if (days <= 0) return { active: false, until: null, days: 0 };
  const row = sql(
    `SELECT id, COALESCE(decided_at, created_at) AS at FROM ban_appeals
     WHERE guild_id = ? AND user_id = ? AND status = 'denied'
     ORDER BY id DESC LIMIT 1`,
  ).get(String(guildId), String(userId));
  if (!row) return { active: false, until: null, days };
  const until = Number(row.at ?? 0) + days * DAY_MS;
  return { active: Date.now() < until, until: Date.now() < until ? until : null, days, appealId: Number(row.id) };
}

// Stores one appeal. Refuses a second open appeal, the cooldown after a denial, a member who is
// not banned (unless the server allows it) and answers that break the form.
export function submitAppeal({ guildId, userId, userTag = '', caseId = null, answers = {}, reason = '', banned = undefined } = {}) {
  const guild = String(guildId ?? '').trim();
  if (!guild) throw new UserError('Pick a server first.');
  const user = String(userId ?? '').trim();
  if (!ID_RE.test(user)) throw new UserError('That user ID is not valid.');

  const config = getAppealsConfig(guild);
  if (!config.enabled) throw new UserError('Ban appeals are closed in this server right now.');

  const open = openAppealFor(guild, user);
  if (open) {
    throw new UserError(
      open.status === 'info_requested'
        ? `Staff asked for more information on your appeal #${open.id}. Check your messages.`
        : `You already have appeal #${open.id} waiting for a decision.`,
    );
  }

  const cooldown = appealCooldown(guild, user, config);
  if (cooldown.active) {
    throw new UserError(`Your last appeal was denied. You can appeal again in ${formatDuration(cooldown.until - Date.now())}.`);
  }

  if (!config.allowUnbanned && banned === false) {
    throw new UserError('Only members who are banned from this server can appeal.');
  }

  const checked = validateAppealAnswers(config, answers);
  if (!checked.ok) throw new UserError(checked.reason);

  const now = Date.now();
  const form = {
    userTag: truncate(String(userTag ?? '').trim(), 100),
    reason: truncate(String(reason ?? '').trim(), 1000),
    answers: checked.answers,
  };
  const info = sql(
    `INSERT INTO ban_appeals
       (guild_id, user_id, case_id, form, status, channel_id, reviewed_by, decision_reason, created_at, decided_at)
     VALUES (?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, NULL)`,
  ).run(guild, user, numberOrNull(caseId), JSON.stringify(form), now);

  const appeal = getAppeal(guild, Number(info.lastInsertRowid));
  emitEvent('appeal.submitted', {
    guildId: guild,
    actorId: user,
    actorName: form.userTag || user,
    targetId: user,
    summary: `Ban appeal #${appeal.id} submitted`,
    data: { appealId: appeal.id, caseId: appeal.caseId },
  });
  return appeal;
}

// ---------------------------------------------------------------------------------------------
// Queries

export function listAppeals(guildId, { status = 'all', userId = null, limit = 25, offset = 0 } = {}) {
  const guild = String(guildId ?? '').trim();
  if (!guild) return [];

  const where = ['guild_id = ?'];
  const params = [guild];

  const wanted = Array.isArray(status) ? status : [status];
  const statuses = wanted.map((value) => String(value ?? '').trim()).filter(Boolean);
  if (statuses.length && !statuses.includes('all')) {
    if (statuses.includes('open')) where.push("status IN ('pending', 'info_requested')");
    else {
      const valid = statuses.filter((value) => APPEAL_STATUSES.includes(value));
      if (valid.length) {
        where.push(`status IN (${valid.map(() => '?').join(', ')})`);
        params.push(...valid);
      }
    }
  }

  if (ID_RE.test(String(userId ?? ''))) {
    where.push('user_id = ?');
    params.push(String(userId));
  }

  const size = clampInt(limit, 25, 1, 100);
  const start = clampInt(offset, 0, 0, 100_000);
  return sql(`SELECT * FROM ban_appeals WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, size, start)
    .map(appealFromRow);
}

export function getAppeal(guildId, id) {
  const guild = String(guildId ?? '').trim();
  const appealId = Number(id);
  if (!guild || !Number.isInteger(appealId) || appealId <= 0) return null;
  return appealFromRow(sql('SELECT * FROM ban_appeals WHERE guild_id = ? AND id = ?').get(guild, appealId));
}

// ---------------------------------------------------------------------------------------------
// Permissions

// Ban Members, Manage Server, or one of the server's appeal staff roles.
export function canReviewAppeal(member, config = null) {
  if (!member) return false;
  if (member.permissions?.has?.(P.BanMembers) || member.permissions?.has?.(P.ManageGuild)) return true;
  const roles = config?.staffRoleIds ?? [];
  if (!roles.length) return false;
  return Boolean(member.roles?.cache?.some?.((role) => roles.includes(role.id)));
}

// ---------------------------------------------------------------------------------------------
// Decisions

// One in-process lock per appeal: a double click cannot approve and deny the same appeal, because
// the second click sees the lock and is told the appeal is already being handled.
const locks = new Set();
const lockKey = (guildId, appealId) => `${guildId}:${appealId}`;

function staffOf(staffUser) {
  const id = String(staffUser?.id ?? staffUser?.user?.id ?? '').trim();
  if (!ID_RE.test(id)) throw new UserError('A staff member is needed to decide an appeal.');
  return {
    id,
    name: truncate(String(staffUser?.username ?? staffUser?.user?.username ?? staffUser?.name ?? 'Staff'), 100),
  };
}

function insertCaseHistory(guildId, caseId, staff, action, note, before = null, after = null) {
  try {
    sql(
      `INSERT INTO case_history
         (guild_id, case_id, actor_id, actor_name, action, before_json, after_json, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      guildId,
      Number(caseId),
      staff.id,
      staff.name,
      truncate(String(action), 40),
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
      note === null ? null : truncate(String(note), 1000),
      Date.now(),
    );
  } catch (error) {
    // The decision itself already stands; a missing history table must not undo it.
    console.warn(`[appeals] Could not write case history for case #${caseId}: ${error.message}`);
  }
}

// Appends an `unban` case for a ban that was actually lifted.
function recordUnbanCase(guildId, appeal, staff, note) {
  const next = Number(sql('SELECT MAX(id) AS max FROM cases WHERE guild_id = ?').get(guildId)?.max ?? 0) + 1;
  const createdAt = Date.now();
  const reason = truncate(`Ban appeal #${appeal.id} approved${note ? `: ${note}` : ''}`, 1000);
  sql(
    `INSERT INTO cases (guild_id, id, user_id, mod_id, action, reason, duration, created_at, active)
     VALUES (?, ?, ?, ?, 'unban', ?, NULL, ?, 1)`,
  ).run(guildId, next, appeal.userId, staff.id, reason, createdAt);
  insertCaseHistory(guildId, next, staff, 'unban', `Lifted by ban appeal #${appeal.id}`, null, {
    appealId: appeal.id,
    active: true,
  });
  return next;
}

async function liftBan(guild, appeal, staff, note) {
  if (typeof guild?.members?.unban !== 'function') {
    throw new UserError("I can't lift bans without the Ban Members permission.");
  }
  const reason = truncate(`${staff.name}: ban appeal #${appeal.id} approved${note ? `: ${note}` : ''}`, 512);
  let alreadyUnbanned = false;
  try {
    await guild.members.unban(appeal.userId, reason);
  } catch (error) {
    // 10026 = Unknown Ban: the ban was lifted elsewhere, so there is nothing left to do.
    if (error?.code === 10026) alreadyUnbanned = true;
    else throw new UserError(`The ban could not be lifted: ${error?.message ?? error}`);
  }

  // The recorded ban case is closed either way: the user is free, whether we lifted it or not.
  sql("UPDATE cases SET active = 0 WHERE guild_id = ? AND user_id = ? AND action = 'ban'").run(guild.id, appeal.userId);
  if (appeal.caseId) {
    insertCaseHistory(
      guild.id,
      appeal.caseId,
      staff,
      'unban',
      alreadyUnbanned
        ? `Ban appeal #${appeal.id} approved; the ban was already lifted`
        : `Ban lifted by appeal #${appeal.id}`,
      { active: true },
      { active: false },
    );
  }
  if (alreadyUnbanned) return { applied: false, alreadyUnbanned: true, caseId: null };

  const caseId = recordUnbanCase(guild.id, appeal, staff, note);
  return { applied: true, alreadyUnbanned: false, caseId };
}

function decisionMessage(guild, appeal, config) {
  const server = guild?.name ?? 'the server';
  if (appeal.status === 'approved') {
    const invite = config.inviteUrl ? `\n\nYou can rejoin here: ${config.inviteUrl}` : '';
    return `Your ban appeal **#${appeal.id}** in **${server}** was approved. Your ban has been lifted.${invite}`;
  }
  if (appeal.status === 'denied') {
    return `Your ban appeal **#${appeal.id}** in **${server}** was denied.${appeal.decisionReason ? `\n\n**Reason:** ${appeal.decisionReason}` : ''}`;
  }
  return `Staff need more information about your ban appeal **#${appeal.id}** in **${server}**.${appeal.decisionReason ? `\n\n${appeal.decisionReason}` : ''}`;
}

async function dmAppealer(guild, appeal, text) {
  if (!text) return false;
  const users = guild?.client?.users;
  if (typeof users?.fetch !== 'function') return false;
  try {
    const user = await users.fetch(appeal.userId);
    if (!user?.send) return false;
    const t = theme(guild.id);
    await user.send({
      embeds: [
        embed(t, {
          tone: STATUS_TONES[appeal.status] ?? 'info',
          title: `${t.e(STATUS_SLOTS[appeal.status] ?? 'ban')} Ban appeal #${appeal.id}`,
          text,
          footer: true,
        }),
      ],
    });
    return true;
  } catch {
    return false;
  }
}

// Decides one appeal. The lock is taken before anything is read, so two clicks in the same tick
// cannot both pass the "still open" check.
export async function reviewAppeal(guild, appealId, staffUser, { decision, reason = '', unban = true } = {}) {
  if (!guild?.id) throw new UserError('Pick a server first.');
  if (!DECISIONS.includes(decision)) throw new UserError('Approve, deny or ask for more information.');
  const id = Number(appealId);
  if (!Number.isInteger(id) || id <= 0) throw new UserError('That appeal does not exist.');

  const key = lockKey(guild.id, id);
  if (locks.has(key)) throw new UserError(`Appeal #${id} is already being handled. Try again in a moment.`);
  locks.add(key);
  try {
    return await decideAppeal(guild, id, staffUser, { decision, reason, unban });
  } finally {
    locks.delete(key);
  }
}

async function decideAppeal(guild, id, staffUser, { decision, reason, unban }) {
  const staff = staffOf(staffUser);
  const appeal = getAppeal(guild.id, id);
  if (!appeal) throw new UserError('That appeal no longer exists.');
  if (!isOpen(appeal)) {
    throw new UserError(`Appeal #${appeal.id} was already ${APPEAL_STATUSES.includes(appeal.status) ? appeal.status : 'decided'}.`);
  }

  const note = truncate(String(reason ?? '').trim(), 1000);
  const decidedAt = decision === 'info_requested' ? null : Date.now();

  let unbanResult = { applied: false, alreadyUnbanned: false, caseId: null };
  if (decision === 'approved' && unban !== false) {
    unbanResult = await liftBan(guild, appeal, staff, note);
  }

  sql(
    `UPDATE ban_appeals SET status = ?, reviewed_by = ?, decision_reason = ?, decided_at = ?
     WHERE guild_id = ? AND id = ?`,
  ).run(decision, staff.id, note || null, decidedAt, guild.id, appeal.id);

  const updated = getAppeal(guild.id, appeal.id);

  emitEvent('appeal.decided', {
    guildId: guild.id,
    actorId: staff.id,
    actorName: staff.name,
    targetId: appeal.userId,
    summary: `Ban appeal #${appeal.id} ${decision.replace('_', ' ')}`,
    data: {
      appealId: appeal.id,
      decision,
      reason: note,
      caseId: unbanResult.caseId,
      unbanned: unbanResult.applied,
      alreadyUnbanned: unbanResult.alreadyUnbanned,
    },
  });
  if (unbanResult.caseId) {
    emitEvent('case.created', {
      guildId: guild.id,
      actorId: staff.id,
      actorName: staff.name,
      targetId: appeal.userId,
      summary: `Case #${unbanResult.caseId} · unban`,
      data: { caseId: unbanResult.caseId, action: 'unban', appealId: appeal.id },
    });
  }

  const config = getAppealsConfig(guild.id);
  const dmSent = config.dmOnDecision ? await dmAppealer(guild, updated, decisionMessage(guild, updated, config)) : false;

  return {
    appeal: updated,
    decision,
    unbanned: unbanResult.applied,
    alreadyUnbanned: unbanResult.alreadyUnbanned,
    caseId: unbanResult.caseId,
    dmSent,
  };
}
