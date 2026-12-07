// Application forms: questions, panels, drafts, submissions, staff review, analytics and exports.
// Rows live in the shared advanced-db tables, so the dashboard and the bot read and write the same
// data. Every rule (open state, eligibility, answers, permissions, role safety) is enforced here;
// the Discord layer and the dashboard only draw and call.
import { randomInt } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits as P,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} from 'discord.js';
import { db, sql } from './db.js';
import { initAdvancedDb } from './advanced-db.js';
import { embed, theme } from './theme.js';
import { fill, givenRoleProblem, truncate, UserError } from './util.js';

export const QUESTION_TYPES = ['short', 'long', 'choice', 'dropdown'];

export const STATUSES = ['pending', 'under_review', 'info_requested', 'accepted', 'denied'];

export const STATUS_LABELS = {
  pending: 'Pending',
  under_review: 'Under review',
  info_requested: 'More info requested',
  accepted: 'Accepted',
  denied: 'Denied',
};

export const STATUS_TONES = {
  pending: 'warning',
  under_review: 'info',
  info_requested: 'warning',
  accepted: 'success',
  denied: 'error',
};

const STATUS_SLOTS = {
  pending: 'clock',
  under_review: 'loading',
  info_requested: 'question',
  accepted: 'success',
  denied: 'error',
};

const OPEN_STATUSES = ['pending', 'under_review', 'info_requested'];

export const FORM_STATUSES = ['open', 'closed'];
export const SUBMISSION_STATUSES = STATUSES;
export const FINAL_STATUSES = ['accepted', 'denied'];

const TYPE_DEFAULT_MAX = { short: 250, long: 1000, choice: 100, dropdown: 100 };

const REVIEW_WINDOW_DAYS = 90;

// ---------------------------------------------------------------------------------------------
// Schema

// Same shape the shared advanced-db module creates, so a database started from either file works.
// The extra columns this module snapshots are added below when an older table lacks them.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS application_forms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  embed_json TEXT,
  questions_json TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  open_at INTEGER,
  close_at INTEGER,
  max_submissions INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_application_forms_guild ON application_forms (guild_id, id DESC);

CREATE TABLE IF NOT EXISTS application_panels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  embed_json TEXT,
  form_ids_json TEXT NOT NULL,
  style TEXT NOT NULL DEFAULT 'buttons',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_application_panels_guild ON application_panels (guild_id, id DESC);

CREATE TABLE IF NOT EXISTS application_drafts (
  guild_id TEXT NOT NULL,
  form_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  answers_json TEXT NOT NULL,
  step INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, form_id, user_id)
);

CREATE TABLE IF NOT EXISTS application_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  form_id INTEGER NOT NULL,
  app_code TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_tag TEXT NOT NULL,
  user_avatar TEXT,
  account_created_at INTEGER,
  joined_at INTEGER,
  answers_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  reviewer_name TEXT,
  review_channel_id TEXT,
  review_message_id TEXT,
  notes_json TEXT NOT NULL DEFAULT '[]',
  decision_reason TEXT,
  submitted_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_application_submissions_guild ON application_submissions (guild_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_application_submissions_form ON application_submissions (guild_id, form_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_application_submissions_user ON application_submissions (guild_id, user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_application_submissions_code ON application_submissions (guild_id, app_code);
`;

// Columns added to an existing table. Nullable or defaulted, so ALTER TABLE always succeeds.
const COLUMNS = {
  application_forms: [
    ['slug', "TEXT NOT NULL DEFAULT ''"],
    ['embed_json', 'TEXT'],
    ['description', "TEXT NOT NULL DEFAULT ''"],
    ['status', "TEXT NOT NULL DEFAULT 'open'"],
    ['open_at', 'INTEGER'],
    ['close_at', 'INTEGER'],
    ['max_submissions', 'INTEGER NOT NULL DEFAULT 0'],
    ['created_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
  ],
  application_panels: [
    ['channel_id', 'TEXT'],
    ['message_id', 'TEXT'],
    ['title', "TEXT NOT NULL DEFAULT ''"],
    ['description', "TEXT NOT NULL DEFAULT ''"],
    ['embed_json', 'TEXT'],
    ['form_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['style', "TEXT NOT NULL DEFAULT 'buttons'"],
    ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
  ],
  application_drafts: [
    ['answers_json', "TEXT NOT NULL DEFAULT '{}'"],
    ['step', 'INTEGER NOT NULL DEFAULT 0'],
    ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
  ],
  application_submissions: [
    ['app_code', "TEXT NOT NULL DEFAULT ''"],
    ['user_tag', "TEXT NOT NULL DEFAULT ''"],
    ['user_avatar', 'TEXT'],
    ['account_created_at', 'INTEGER'],
    ['joined_at', 'INTEGER'],
    ['answers_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['status', "TEXT NOT NULL DEFAULT 'pending'"],
    ['reviewer_id', 'TEXT'],
    ['reviewer_name', 'TEXT'],
    ['review_channel_id', 'TEXT'],
    ['review_message_id', 'TEXT'],
    ['notes_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['decision_reason', 'TEXT'],
    ['submitted_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['reviewed_at', 'INTEGER'],
    ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
    // Snapshots and assignment are this module's own additions.
    ['assignee_id', 'TEXT'],
    ['previous_apps', 'INTEGER NOT NULL DEFAULT 0'],
    ['moderation_cases', 'INTEGER NOT NULL DEFAULT 0'],
  ],
};

const columnCache = new Map();

function columns(table) {
  let set = columnCache.get(table);
  if (!set) {
    try {
      set = new Set(sql(`PRAGMA table_info(${table})`).all().map((row) => row.name));
    } catch {
      set = new Set();
    }
    columnCache.set(table, set);
  }
  return set;
}

function ensureSchema() {
  db.exec(SCHEMA);
  for (const [table, list] of Object.entries(COLUMNS)) {
    const existing = columns(table);
    for (const [name, definition] of list) {
      if (existing.has(name)) continue;
      try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
        existing.add(name);
      } catch {
        // A concurrent start already added it.
      }
    }
  }
}

// Creates the tables and adds any column this module snapshots. Safe to run more than once.
export function ensureApplicationSchema() {
  ensureSchema();
}

// Inserts without naming a column the table does not have, so a slightly different table shape
// cannot break writes.
function insertRow(table, values) {
  const known = columns(table);
  const keys = Object.keys(values).filter((key) => known.has(key) && values[key] !== undefined);
  if (!keys.length) throw new Error(`No known columns to insert into ${table}`);
  const text = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  const info = sql(text).run(...keys.map((key) => values[key]));
  return Number(info.lastInsertRowid);
}

function updateRow(table, values, whereSql, whereParams) {
  const known = columns(table);
  const keys = Object.keys(values).filter((key) => known.has(key) && values[key] !== undefined);
  if (!keys.length) return;
  const text = `UPDATE ${table} SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE ${whereSql}`;
  sql(text).run(...keys.map((key) => values[key]), ...whereParams);
}

// ---------------------------------------------------------------------------------------------
// Small helpers

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function parseJson(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (isObject(raw) || Array.isArray(raw)) return raw;
  try {
    const value = JSON.parse(String(raw));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function parseArray(raw) {
  const value = parseJson(raw, []);
  return Array.isArray(value) ? value : [];
}

function idString(value) {
  const text = String(value ?? '').trim();
  return text || '';
}

function roleIdList(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list.map(idString).filter((id) => /^\d{17,20}$/.test(id)))];
}

function clampInt(value, fallback, min, max) {
  const num = Math.trunc(Number(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

const seconds = (ms) => Math.floor(ms / 1000);
const relative = (ms) => `<t:${seconds(ms)}:R>`;
const day = 86_400_000;

function durationDays(ms) {
  return Math.max(0, Math.floor(ms / day));
}

function slugify(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function uniqueSlug(guildId, name, excludeId = null) {
  const base = slugify(name) || 'application';
  let candidate = base;
  let suffix = 2;
  for (;;) {
    const row = sql('SELECT id FROM application_forms WHERE guild_id = ? AND slug = ?').get(String(guildId), candidate);
    if (!row || (excludeId !== null && Number(row.id) === Number(excludeId))) return candidate;
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
}

// ---------------------------------------------------------------------------------------------
// Questions and answers

export function normalizeQuestion(input, index = 0) {
  if (!input || typeof input !== 'object') return null;
  const label = truncate(String(input.label ?? input.question ?? '').trim(), 200);
  if (!label) return null;
  let type = QUESTION_TYPES.includes(input.type) ? input.type : 'short';
  const options = Array.isArray(input.options)
    ? input.options.map((option) => String(option ?? '').trim()).filter(Boolean).slice(0, 25)
    : [];
  // A choice question with nothing to choose from can only be answered as free text.
  if ((type === 'choice' || type === 'dropdown') && !options.length) type = 'short';
  const defaultMax = TYPE_DEFAULT_MAX[type] ?? 250;
  const minLength = clampInt(input.minLength, 0, 0, 4000);
  const maxLength = clampInt(input.maxLength, defaultMax, Math.max(1, minLength), 4000);
  return {
    id: String(input.id || `q${index + 1}`).replace(/[^\w-]/g, '').slice(0, 40) || `q${index + 1}`,
    label,
    description: truncate(String(input.description ?? '').trim(), 400),
    type,
    required: input.required !== false,
    options: options.map((option) => truncate(option, 100)),
    minLength,
    maxLength,
    placeholder: truncate(String(input.placeholder ?? '').trim(), 100),
  };
}

export function normalizeQuestions(input) {
  const list = Array.isArray(input) ? input : [];
  const seen = new Set();
  const questions = [];
  for (const item of list) {
    const question = normalizeQuestion(item, questions.length);
    if (!question) continue;
    while (seen.has(question.id)) question.id = `${question.id}x`;
    seen.add(question.id);
    questions.push(question);
    if (questions.length >= 20) break;
  }
  return questions;
}

// Why an answer cannot be accepted, or { ok: true, value } with the cleaned answer.
export function validateAnswer(question, input) {
  const answer = String(input ?? '').trim();
  if (!answer) {
    return question.required
      ? { ok: false, reason: `"${question.label}" needs an answer.` }
      : { ok: true, value: '' };
  }
  if (question.type === 'choice' || question.type === 'dropdown') {
    const match = question.options.find((option) => option.toLowerCase() === answer.toLowerCase());
    if (!match) return { ok: false, reason: `Pick one of the listed options for "${question.label}".` };
    return { ok: true, value: match };
  }
  if (answer.length > question.maxLength) {
    return { ok: false, reason: `"${question.label}" must be ${question.maxLength} characters or fewer.` };
  }
  if (answer.length < question.minLength) {
    return { ok: false, reason: `"${question.label}" needs at least ${question.minLength} characters.` };
  }
  return { ok: true, value: answer };
}

// Accepts an object keyed by question ID or an array of { questionId, answer }.
export function normalizeAnswers(form, input) {
  const raw = new Map();
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const key = idString(item.questionId ?? item.id ?? item.question);
      if (key) raw.set(key, item.answer ?? item.value ?? '');
    }
  } else if (isObject(input)) {
    for (const [key, value] of Object.entries(input)) raw.set(String(key), value);
  }
  return (form?.questions ?? []).map((question) => ({
    questionId: question.id,
    label: question.label,
    type: question.type,
    answer: truncate(String(raw.get(question.id) ?? '').trim(), 4000),
  }));
}

// Validates every answer against the form. Returns { ok, answers, reason, errors }.
export function validateAnswers(form, input) {
  const answers = normalizeAnswers(form, input);
  const errors = [];
  for (const [index, question] of (form?.questions ?? []).entries()) {
    const checked = validateAnswer(question, answers[index]?.answer ?? '');
    if (!checked.ok) errors.push(checked.reason);
    else answers[index].answer = checked.value;
  }
  return { ok: errors.length === 0, answers, reason: errors[0] ?? null, errors };
}

// Object keyed by question ID, for drafts and the wizard.
export function answersToObject(answers) {
  const out = {};
  for (const answer of Array.isArray(answers) ? answers : []) {
    if (answer?.questionId) out[answer.questionId] = String(answer.answer ?? '');
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Forms

export function normalizeSettings(input) {
  const raw = isObject(input) ? input : parseJson(input, {}) ?? {};
  return {
    minAccountAgeDays: clampInt(raw.minAccountAgeDays, 0, 0, 3650),
    requiredRoles: roleIdList(raw.requiredRoles),
    cooldownMinutes: clampInt(raw.cooldownMinutes, 0, 0, 525_600),
    reviewChannelId: idString(raw.reviewChannelId),
    staffRoles: roleIdList(raw.staffRoles),
    acceptedRoles: roleIdList(raw.acceptedRoles),
    removedRoles: roleIdList(raw.removedRoles),
    dmOnDecision: raw.dmOnDecision !== false,
    acceptMessage: truncate(String(raw.acceptMessage ?? '').trim(), 1500),
    denyMessage: truncate(String(raw.denyMessage ?? '').trim(), 1500),
    allowDrafts: raw.allowDrafts !== false,
    allowDashboardSubmit: raw.allowDashboardSubmit !== false,
  };
}

// Names other modules in the batch use for the same thing.
export const normalizeFormSettings = normalizeSettings;
export const DEFAULT_FORM_SETTINGS = Object.freeze(normalizeSettings({}));

// Refuses a role the bot must never hand out (admin-level permissions, or at or above the member
// configuring the form). Runs again at acceptance time, where `member` is null.
function checkedRoleIds(guild, member, ids, label) {
  const list = roleIdList(ids);
  if (!guild) return list;
  for (const id of list) {
    const role = guild.roles?.cache?.get?.(id);
    if (!role) throw new UserError(`${label}: one of the chosen roles no longer exists.`);
    const problem = givenRoleProblem(role, member ?? null);
    if (problem) throw new UserError(`${label}: ${problem}`);
  }
  return list;
}

// Validates the role lists of a settings object against a guild and (optionally) the member saving it.
export function validateFormRoles(guild, member, settings) {
  const normalized = normalizeSettings(settings);
  normalized.acceptedRoles = checkedRoleIds(guild, member, normalized.acceptedRoles, 'Accepted roles');
  normalized.removedRoles = checkedRoleIds(guild, member, normalized.removedRoles, 'Removed roles');
  return normalized;
}

function formFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: String(row.guild_id ?? ''),
    slug: idString(row.slug) || `form-${row.id}`,
    name: String(row.name ?? row.title ?? '').trim() || 'Application',
    description: String(row.description ?? ''),
    embedJson: parseJson(row.embed_json, null),
    questions: normalizeQuestions(parseArray(row.questions_json ?? row.questions)),
    settings: normalizeSettings(row.settings_json ?? row.settings),
    status: row.status === 'closed' ? 'closed' : 'open',
    openAt: numberOrNull(row.open_at),
    closeAt: numberOrNull(row.close_at),
    maxSubmissions: Math.max(0, Number(row.max_submissions ?? 0) || 0),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? row.created_at ?? 0),
  };
}

export function listForms(guildId) {
  return sql('SELECT * FROM application_forms WHERE guild_id = ? ORDER BY id ASC').all(String(guildId)).map(formFromRow);
}

export function getForm(guildId, formId) {
  const id = Number(formId);
  if (!Number.isInteger(id) || id <= 0) return null;
  return formFromRow(sql('SELECT * FROM application_forms WHERE guild_id = ? AND id = ?').get(String(guildId), id));
}

// Finds a form by ID, then by exact then partial name or slug (case-insensitive).
export function findForm(guildId, query) {
  const text = String(query ?? '').trim();
  if (!text) return null;
  const byId = getForm(guildId, text);
  if (byId) return byId;
  const lower = text.toLowerCase();
  const forms = listForms(guildId);
  return forms.find((form) => form.name.toLowerCase() === lower || form.slug === lower)
    ?? forms.find((form) => form.name.toLowerCase().includes(lower))
    ?? null;
}

export function createForm(guildId, data = {}, options = {}) {
  const name = truncate(String(data.name ?? data.title ?? '').trim(), 100);
  if (!name) throw new UserError('Give the application form a name.');
  const questions = normalizeQuestions(data.questions);
  if (!questions.length) throw new UserError('Add at least one question to the application form.');

  const settings = validateFormRoles(
    options.guild ?? data.guild ?? null,
    options.member ?? data.member ?? null,
    data.settings ?? {},
  );
  const now = Date.now();
  const id = insertRow('application_forms', {
    guild_id: String(guildId),
    slug: idString(data.slug) ? slugify(data.slug) : uniqueSlug(guildId, name),
    name,
    description: String(data.description ?? '').trim(),
    embed_json: isObject(data.embedJson) ? JSON.stringify(data.embedJson) : null,
    questions_json: JSON.stringify(questions),
    settings_json: JSON.stringify(settings),
    status: data.status === 'closed' ? 'closed' : 'open',
    open_at: numberOrNull(data.openAt),
    close_at: numberOrNull(data.closeAt),
    max_submissions: clampInt(data.maxSubmissions, 0, 0, 1_000_000),
    created_at: now,
    updated_at: now,
  });
  return getForm(guildId, id);
}

export function updateForm(guildId, formId, data = {}, options = {}) {
  const form = getForm(guildId, formId);
  if (!form) throw new UserError('That application form no longer exists.');
  const patch = { updated_at: Date.now() };

  if (data.name !== undefined || data.title !== undefined) {
    const name = truncate(String(data.name ?? data.title ?? '').trim(), 100);
    if (!name) throw new UserError('Give the application form a name.');
    patch.name = name;
  }
  if (data.slug !== undefined) patch.slug = slugify(data.slug) || form.slug;
  if (data.description !== undefined) patch.description = String(data.description ?? '').slice(0, 2000);
  if (data.embedJson !== undefined) {
    patch.embed_json = isObject(data.embedJson)
      ? JSON.stringify(data.embedJson)
      : (idString(data.embedJson) || null);
  }
  if (data.questions !== undefined) {
    const questions = normalizeQuestions(data.questions);
    if (!questions.length) throw new UserError('Add at least one question to the application form.');
    patch.questions_json = JSON.stringify(questions);
  }
  if (data.settings !== undefined) {
    const settings = validateFormRoles(data.guild ?? null, data.member ?? null, data.settings ?? {});
    patch.settings_json = JSON.stringify(settings);
  }
  if (data.status !== undefined) patch.status = data.status === 'closed' ? 'closed' : 'open';
  if (data.openAt !== undefined) patch.open_at = numberOrNull(data.openAt);
  if (data.closeAt !== undefined) patch.close_at = numberOrNull(data.closeAt);
  if (data.maxSubmissions !== undefined) patch.max_submissions = clampInt(data.maxSubmissions, 0, 0, 1_000_000);

  if (patch.slug !== undefined && patch.slug !== form.slug) {
    patch.slug = uniqueSlug(guildId, patch.slug, form.id);
  }
  updateRow('application_forms', patch, 'guild_id = ? AND id = ?', [String(guildId), form.id]);
  return getForm(guildId, form.id);
}

export function deleteForm(guildId, formId) {
  const form = getForm(guildId, formId);
  if (!form) return false;
  sql('DELETE FROM application_forms WHERE guild_id = ? AND id = ?').run(String(guildId), form.id);
  sql('DELETE FROM application_drafts WHERE guild_id = ? AND form_id = ?').run(String(guildId), form.id);
  // Panels keep working; a form removed from them simply stops being offered.
  for (const panel of listPanels(guildId)) {
    if (!panel.formIds.includes(form.id)) continue;
    const formIds = panel.formIds.filter((id) => id !== form.id);
    updateRow(
      'application_panels',
      { form_ids_json: JSON.stringify(formIds), updated_at: Date.now() },
      'guild_id = ? AND id = ?',
      [String(guildId), panel.id],
    );
  }
  return true;
}

function submissionCountForForm(guildId, formId) {
  const row = sql('SELECT COUNT(*) AS count FROM application_submissions WHERE guild_id = ? AND form_id = ?')
    .get(String(guildId), Number(formId));
  return Number(row?.count ?? 0) || 0;
}

// Why the form is not accepting applications right now, or null when it is open.
export function formClosedReason(form, now = Date.now()) {
  if (!form) return 'That application form no longer exists.';
  if (form.status !== 'open') return `${form.name} is closed right now.`;
  if (form.openAt && now < form.openAt) return `${form.name} opens ${relative(form.openAt)}.`;
  if (form.closeAt && now > form.closeAt) return `${form.name} closed ${relative(form.closeAt)}.`;
  if (form.maxSubmissions > 0 && submissionCountForForm(form.guildId, form.id) >= form.maxSubmissions) {
    return `${form.name} has reached its submission limit.`;
  }
  return null;
}

export function isFormCurrentlyOpen(form, now = Date.now()) {
  return formClosedReason(form, now) === null;
}

export function listOpenForms(guildId, now = Date.now()) {
  return listForms(guildId).filter((form) => isFormCurrentlyOpen(form, now));
}

// ---------------------------------------------------------------------------------------------
// Panels

function panelFromRow(row) {
  if (!row) return null;
  const embedJson = parseJson(row.embed_json, null);
  const color = isObject(embedJson) && typeof embedJson.color === 'number'
    ? `#${embedJson.color.toString(16).padStart(6, '0')}`
    : null;
  return {
    id: Number(row.id),
    guildId: String(row.guild_id ?? ''),
    channelId: idString(row.channel_id) || null,
    messageId: idString(row.message_id) || null,
    title: String(row.title ?? '').trim(),
    description: String(row.description ?? ''),
    formIds: parseArray(row.form_ids_json)
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0),
    style: row.style === 'select' ? 'select' : 'buttons',
    embedJson,
    color,
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function listPanels(guildId) {
  return sql('SELECT * FROM application_panels WHERE guild_id = ? ORDER BY id ASC').all(String(guildId)).map(panelFromRow);
}

export function getPanel(guildId, panelId) {
  const id = Number(panelId);
  if (!Number.isInteger(id) || id <= 0) return null;
  return panelFromRow(sql('SELECT * FROM application_panels WHERE guild_id = ? AND id = ?').get(String(guildId), id));
}

function hexColor(value) {
  const text = String(value ?? '').trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(text)) return null;
  return Number.parseInt(text, 16);
}

export function savePanel(guildId, data = {}) {
  const existing = data.id ? getPanel(guildId, data.id) : null;
  const formIds = (Array.isArray(data.formIds) ? data.formIds : [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (!formIds.length) throw new UserError('Pick at least one application form for the panel.');
  for (const formId of formIds) {
    if (!getForm(guildId, formId)) throw new UserError('One of the chosen forms no longer exists.');
  }
  const channelId = idString(data.channelId ?? existing?.channelId);
  if (!channelId) throw new UserError('Pick a text channel for the application panel.');

  const embedJson = data.embedJson === undefined || data.embedJson === null
    ? (existing?.embedJson ?? null)
    : parseJson(data.embedJson, null);
  let embedText = isObject(embedJson) ? { ...embedJson } : null;
  const color = hexColor(data.color);
  if (color !== null && embedText === null) embedText = {};
  if (color !== null && embedText && embedText.color === undefined) embedText.color = color;

  const now = Date.now();
  const values = {
    guild_id: String(guildId),
    channel_id: channelId,
    message_id: idString(data.messageId ?? existing?.messageId) || null,
    title: truncate(String(data.title ?? existing?.title ?? 'Applications').trim() || 'Applications', 256),
    description: String(data.description ?? existing?.description ?? '').slice(0, 2000),
    embed_json: embedText ? JSON.stringify(embedText) : (idString(embedJson) || null),
    form_ids_json: JSON.stringify(formIds),
    style: (data.style ?? existing?.style) === 'select' ? 'select' : 'buttons',
    updated_at: now,
  };

  if (existing) {
    updateRow('application_panels', values, 'guild_id = ? AND id = ?', [String(guildId), existing.id]);
    return getPanel(guildId, existing.id);
  }
  return getPanel(guildId, insertRow('application_panels', values));
}

export function deletePanel(guildId, panelId) {
  const panel = getPanel(guildId, panelId);
  if (!panel) return false;
  sql('DELETE FROM application_panels WHERE guild_id = ? AND id = ?').run(String(guildId), panel.id);
  return true;
}

function panelEmbed(guildId, panel) {
  const t = theme(guildId);
  const custom = isObject(panel.embedJson) ? panel.embedJson : null;
  let base = null;
  if (custom) {
    try {
      base = EmbedBuilder.from(custom);
    } catch {
      base = null;
    }
  }
  if (!base) {
    return embed(t, {
      title: truncate(panel.title || `${t.e('case')} Applications`, 256),
      text: truncate(panel.description || 'Choose an application below to get started.', 4096),
      footer: true,
    });
  }
  const data = base.toJSON();
  if (data.color === undefined || data.color === null) {
    const hex = hexColor(panel.color);
    base.setColor(hex ?? t.colors.primary);
  }
  if (!data.title && panel.title) base.setTitle(truncate(panel.title, 256));
  if (!data.description && panel.description) base.setDescription(truncate(panel.description, 4096));
  if (!data.footer && !data.timestamp) base.setFooter({ text: t.brand.footer });
  return base;
}

// The embed and components for an application panel. Buttons carry the form ID; the select menu
// carries the panel ID and its values are form IDs.
export function buildApplicationPanelPayload(guild, panel) {
  if (!panel) throw new UserError('That application panel no longer exists.');
  const forms = panel.formIds.map((id) => getForm(guild.id, id)).filter(Boolean);
  if (!forms.length) throw new UserError('This application panel has no forms left. Add one in the dashboard.');

  const open = forms.filter((form) => isFormCurrentlyOpen(form));
  const board = panelEmbed(guild.id, panel);
  if (!open.length) {
    const data = board.toJSON();
    const closed = 'Applications are closed right now. Check back later.';
    board.setDescription(truncate(data.description ? `${data.description}\n\n${closed}` : closed, 4096));
    return { embeds: [board], components: [] };
  }

  if (panel.style === 'buttons' && forms.length <= 5) {
    if (board.toJSON().fields === undefined) {
      const described = forms.filter((form) => form.description.trim());
      if (described.length && forms.length <= 10) {
        board.addFields(described.map((form) => ({
          name: truncate(form.name, 256),
          value: truncate(form.description, 1024),
          inline: true,
        })));
      }
    }
    const row = new ActionRowBuilder().addComponents(forms.map((form) => {
      const openNow = isFormCurrentlyOpen(form);
      return new ButtonBuilder()
        .setCustomId(`app:start:${form.id}`)
        .setLabel(truncate(form.name, 80))
        .setStyle(openNow ? ButtonStyle.Primary : ButtonStyle.Secondary)
        .setDisabled(!openNow);
    }));
    return { embeds: [board], components: [row] };
  }

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`app:pick:${panel.id}`)
    .setPlaceholder(truncate('Choose an application…', 150))
    .addOptions(forms.slice(0, 25).map((form) => new StringSelectMenuOptionBuilder()
      .setLabel(truncate(form.name, 100))
      .setValue(String(form.id))
      .setDescription(truncate(
        form.description.trim() || (isFormCurrentlyOpen(form) ? 'Open now' : 'Closed right now'),
        100,
      ))));
  return { embeds: [board], components: [new ActionRowBuilder().addComponents(menu)] };
}

// Posts the panel, or edits its existing message in place. Returns the message ID.
export async function publishApplicationPanel(guild, panelId) {
  const panel = getPanel(guild.id, panelId);
  if (!panel) throw new UserError('That application panel no longer exists.');
  const channel = panel.channelId ? guild.channels?.cache?.get?.(panel.channelId) : null;
  if (!channel?.isTextBased?.()) throw new UserError('Pick a text channel for this application panel.');

  const payload = buildApplicationPanelPayload(guild, panel);
  let message = null;
  if (panel.messageId) {
    message = await channel.messages?.fetch?.(panel.messageId).catch(() => null) ?? null;
  }
  if (message) {
    await message.edit(payload);
  } else {
    message = await channel.send(payload);
  }
  if (panel.messageId !== message.id) {
    updateRow(
      'application_panels',
      { message_id: message.id, updated_at: Date.now() },
      'guild_id = ? AND id = ?',
      [String(guild.id), panel.id],
    );
  }
  return message.id;
}

// ---------------------------------------------------------------------------------------------
// Drafts

export function getDraft(guildId, formId, userId) {
  const row = sql('SELECT * FROM application_drafts WHERE guild_id = ? AND form_id = ? AND user_id = ?')
    .get(String(guildId), Number(formId), String(userId));
  if (!row) return null;
  const answers = parseJson(row.answers_json, {});
  return {
    formId: Number(row.form_id),
    userId: String(row.user_id),
    answers: isObject(answers) ? answers : {},
    step: Math.max(0, Number(row.step ?? 0) || 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function saveDraft(guildId, formId, userId, answers, step = 0) {
  const form = getForm(guildId, formId);
  if (!form) throw new UserError('That application form no longer exists.');
  const clean = {};
  for (const question of form.questions) {
    const value = String((isObject(answers) ? answers[question.id] : '') ?? '').trim();
    if (value) clean[question.id] = truncate(value, 4000);
  }
  const now = Date.now();
  const values = {
    answers_json: JSON.stringify(clean),
    step: Math.max(0, Math.trunc(Number(step) || 0)),
    updated_at: now,
  };
  const existing = sql('SELECT 1 AS ok FROM application_drafts WHERE guild_id = ? AND form_id = ? AND user_id = ?')
    .get(String(guildId), form.id, String(userId));
  if (existing) {
    updateRow('application_drafts', values, 'guild_id = ? AND form_id = ? AND user_id = ?', [String(guildId), form.id, String(userId)]);
  } else {
    insertRow('application_drafts', {
      guild_id: String(guildId),
      form_id: form.id,
      user_id: String(userId),
      ...values,
    });
  }
  return getDraft(guildId, form.id, userId);
}

export function deleteDraft(guildId, formId, userId) {
  sql('DELETE FROM application_drafts WHERE guild_id = ? AND form_id = ? AND user_id = ?')
    .run(String(guildId), Number(formId), String(userId));
}

// ---------------------------------------------------------------------------------------------
// Eligibility and submission

function userSubmissionCount(guildId, formId, userId) {
  const row = sql('SELECT COUNT(*) AS count FROM application_submissions WHERE guild_id = ? AND form_id = ? AND user_id = ?')
    .get(String(guildId), Number(formId), String(userId));
  return Number(row?.count ?? 0) || 0;
}

function lastSubmissionAt(guildId, formId, userId) {
  const row = sql('SELECT MAX(submitted_at) AS last FROM application_submissions WHERE guild_id = ? AND form_id = ? AND user_id = ?')
    .get(String(guildId), Number(formId), String(userId));
  return numberOrNull(row?.last);
}

function openSubmissionFor(guildId, formId, userId) {
  const placeholders = OPEN_STATUSES.map(() => '?').join(', ');
  return sql(
    `SELECT * FROM application_submissions
     WHERE guild_id = ? AND form_id = ? AND user_id = ? AND status IN (${placeholders})
     ORDER BY id DESC LIMIT 1`,
  ).get(String(guildId), Number(formId), String(userId), ...OPEN_STATUSES) ?? null;
}

function hasRequiredRoles(member, requiredRoles) {
  if (!requiredRoles.length) return true;
  const cache = member?.roles?.cache;
  if (!cache?.has) return false;
  return requiredRoles.every((roleId) => cache.has(roleId));
}

// { ok, reason } for this member on this form right now.
export function checkApplicantEligibility(guild, member, form) {
  if (!guild || !member?.id) return { ok: false, reason: 'Only server members can apply.' };
  const closed = formClosedReason(form);
  if (closed) return { ok: false, reason: closed };

  const minDays = form.settings.minAccountAgeDays;
  if (minDays > 0) {
    const created = Number(member.user?.createdTimestamp ?? 0);
    if (created && durationDays(Date.now() - created) < minDays) {
      return {
        ok: false,
        reason: `Your Discord account needs to be at least ${minDays} day${minDays === 1 ? '' : 's'} old to apply.`,
      };
    }
  }

  const required = form.settings.requiredRoles;
  if (required.length && !hasRequiredRoles(member, required)) {
    const missing = required.filter((roleId) => !member.roles?.cache?.has?.(roleId));
    const list = missing.map((roleId) => `<@&${roleId}>`).join(', ');
    return { ok: false, reason: `You need ${list || 'a required role'} to apply for ${form.name}.` };
  }

  const open = openSubmissionFor(guild.id, form.id, member.id);
  if (open) {
    return {
      ok: false,
      reason: open.status === 'info_requested'
        ? `Staff asked for more information on your ${form.name} application. Check your DMs.`
        : `You already have a ${form.name} application waiting for review.`,
    };
  }

  const cooldown = form.settings.cooldownMinutes;
  const last = lastSubmissionAt(guild.id, form.id, member.id);
  if (cooldown > 0 && last) {
    const readyAt = last + cooldown * 60_000;
    if (Date.now() < readyAt) return { ok: false, reason: `You can apply for ${form.name} again ${relative(readyAt)}.` };
  }

  if (form.maxSubmissions > 0) {
    const used = userSubmissionCount(guild.id, form.id, member.id);
    if (used >= form.maxSubmissions) {
      return { ok: false, reason: `You have used every ${form.name} application you are allowed.` };
    }
  }
  return { ok: true, reason: null };
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newAppCode(guildId) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    let code = 'APP-';
    for (let i = 0; i < 4; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const taken = sql('SELECT 1 AS ok FROM application_submissions WHERE guild_id = ? AND app_code = ?')
      .get(String(guildId), code);
    if (!taken) return code;
  }
  return `APP-${Date.now().toString(36).toUpperCase().slice(-6)}`;
}

function parseNotes(raw) {
  const value = parseJson(raw, []);
  if (Array.isArray(value)) {
    return value
      .filter((note) => note && (note.text || typeof note === 'string'))
      .map((note) => ({
        at: Number(note.at ?? 0) || 0,
        by: idString(note.by) || null,
        text: String(note.text ?? note ?? '').slice(0, 1000),
      }))
      .filter((note) => note.text);
  }
  const text = String(raw ?? '').trim();
  return text ? [{ at: 0, by: null, text }] : [];
}

function submissionFromRow(row) {
  if (!row) return null;
  const status = STATUSES.includes(row.status) ? row.status : 'pending';
  return {
    id: Number(row.id),
    guildId: String(row.guild_id ?? ''),
    formId: Number(row.form_id ?? 0),
    userId: String(row.user_id ?? ''),
    appCode: idString(row.app_code ?? row.appcode) || `APP-${row.id}`,
    userTag: idString(row.user_tag) || String(row.user_id ?? ''),
    userAvatar: idString(row.user_avatar) || null,
    status,
    answers: parseArray(row.answers_json).map((answer) => ({
      questionId: idString(answer?.questionId ?? answer?.id),
      label: String(answer?.label ?? answer?.question ?? ''),
      type: QUESTION_TYPES.includes(answer?.type) ? answer.type : 'short',
      answer: String(answer?.answer ?? answer?.value ?? ''),
    })),
    reviewerId: idString(row.reviewer_id) || null,
    reviewerName: idString(row.reviewer_name) || null,
    assigneeId: idString(row.assignee_id) || null,
    reason: String(row.decision_reason ?? row.reason ?? ''),
    notes: parseNotes(row.notes_json ?? row.note),
    channelId: idString(row.review_channel_id ?? row.channel_id) || null,
    messageId: idString(row.review_message_id ?? row.message_id) || null,
    accountCreatedAt: numberOrNull(row.account_created_at),
    joinedAt: numberOrNull(row.joined_at),
    previousApps: Math.max(0, Number(row.previous_apps ?? 0) || 0),
    moderationCases: Math.max(0, Number(row.moderation_cases ?? 0) || 0),
    createdAt: Number(row.submitted_at ?? row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? row.submitted_at ?? 0),
    decidedAt: numberOrNull(row.reviewed_at ?? row.decided_at),
  };
}

function moderationCaseRows(guildId, userId, limit = 10) {
  const since = Date.now() - REVIEW_WINDOW_DAYS * day;
  return sql(
    `SELECT id, action, reason, created_at, active FROM cases
     WHERE guild_id = ? AND user_id = ? AND created_at >= ?
     ORDER BY id DESC LIMIT ?`,
  ).all(String(guildId), String(userId), since, limit);
}

function previousApplications(guildId, userId, formId, limit = 10) {
  return sql(
    `SELECT id, form_id, app_code, status, submitted_at, reviewed_at FROM application_submissions
     WHERE guild_id = ? AND user_id = ? AND form_id = ?
     ORDER BY id DESC LIMIT ?`,
  ).all(String(guildId), String(userId), Number(formId), limit)
    .map((row) => ({
      id: Number(row.id),
      formId: Number(row.form_id),
      appCode: String(row.app_code ?? ''),
      status: STATUSES.includes(row.status) ? row.status : 'pending',
      createdAt: Number(row.submitted_at ?? 0),
      decidedAt: numberOrNull(row.reviewed_at),
    }));
}

export function getSubmission(guildId, submissionId) {
  const id = Number(submissionId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const row = sql('SELECT * FROM application_submissions WHERE guild_id = ? AND id = ?').get(String(guildId), id);
  if (!row) return null;
  const submission = submissionFromRow(row);
  const form = getForm(guildId, submission.formId);
  return {
    ...submission,
    form,
    formName: form?.name ?? 'Deleted form',
    history: previousApplications(guildId, submission.userId, submission.formId),
    cases: moderationCaseRows(guildId, submission.userId),
  };
}

// Rich review embed plus staff buttons. Decided applications keep only the note button active.
export function buildReviewPayload(guildId, submission, form = null) {
  const board = form ?? submission.form ?? getForm(guildId, submission.formId);
  const t = theme(board?.guildId ?? guildId);
  const status = submission.status;
  const decided = status === 'accepted' || status === 'denied';
  const fields = [
    { name: 'Applicant', value: `<@${submission.userId}>`, inline: true },
    { name: 'Form', value: truncate(board?.name ?? 'Application', 256), inline: true },
    { name: 'Status', value: `${t.e(STATUS_SLOTS[status] ?? 'info')} ${STATUS_LABELS[status] ?? 'Pending'}`, inline: true },
    { name: 'Submitted', value: submission.createdAt ? relative(submission.createdAt) : '—', inline: true },
  ];
  if (submission.accountCreatedAt) {
    fields.push({ name: 'Account created', value: relative(submission.accountCreatedAt), inline: true });
  }
  if (submission.joinedAt) fields.push({ name: 'Joined server', value: relative(submission.joinedAt), inline: true });
  fields.push({ name: 'Earlier applications', value: String(submission.previousApps ?? 0), inline: true });
  fields.push({ name: 'Cases (90 days)', value: String(submission.moderationCases ?? 0), inline: true });
  if (submission.assigneeId) fields.push({ name: 'Assigned to', value: `<@${submission.assigneeId}>`, inline: true });
  if (submission.reviewerId) fields.push({ name: 'Reviewed by', value: `<@${submission.reviewerId}>`, inline: true });
  if (submission.reason) {
    fields.push({
      name: status === 'info_requested' ? 'Information requested' : 'Reason',
      value: truncate(submission.reason, 1024),
    });
  }
  const answers = Array.isArray(submission.answers) ? submission.answers : [];
  const room = Math.max(0, 25 - fields.length - 1);
  for (const answer of answers.slice(0, room)) {
    fields.push({
      name: truncate(answer.label || 'Answer', 256),
      value: truncate(answer.answer || '—', 1024),
    });
  }
  if (answers.length > room) {
    fields.push({
      name: 'Answers',
      value: `${answers.length - room} more answers. Open the dashboard for the full application.`,
    });
  }
  const notes = (submission.notes ?? []).slice(-3);
  if (notes.length) {
    fields.push({
      name: 'Staff notes',
      value: truncate(notes.map((note) => {
        const who = note.by ? `<@${note.by}>` : 'Staff';
        const when = note.at ? ` ${relative(note.at)}` : '';
        return `• ${who}${when}: ${note.text}`;
      }).join('\n'), 1024),
    });
  }

  const panel = embed(t, {
    tone: STATUS_TONES[status] ?? 'primary',
    title: `${t.e('case')} ${submission.appCode} · ${STATUS_LABELS[status] ?? 'Pending'}`,
    fields,
    footer: true,
  });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`app:rev:accept:${submission.id}`).setLabel('Accept').setStyle(ButtonStyle.Success).setDisabled(decided),
    new ButtonBuilder().setCustomId(`app:rev:deny:${submission.id}`).setLabel('Deny').setStyle(ButtonStyle.Danger).setDisabled(decided),
    new ButtonBuilder().setCustomId(`app:rev:info:${submission.id}`).setLabel('Request info').setStyle(ButtonStyle.Secondary).setDisabled(decided),
    new ButtonBuilder().setCustomId(`app:rev:review:${submission.id}`).setLabel('Under review').setStyle(ButtonStyle.Primary).setDisabled(decided),
    new ButtonBuilder().setCustomId(`app:rev:assign:${submission.id}`).setLabel('Assign').setStyle(ButtonStyle.Secondary).setDisabled(decided),
  );
  const notesRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`app:rev:note:${submission.id}`).setLabel('Add note').setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [panel], components: [row, notesRow] };
}

async function reviewChannel(guild, form) {
  const channelId = form?.settings?.reviewChannelId;
  if (!channelId) return null;
  const cached = guild.channels?.cache?.get?.(channelId);
  if (cached?.isTextBased?.()) return cached;
  const fetched = await guild.channels?.fetch?.(channelId).catch(() => null);
  return fetched?.isTextBased?.() ? fetched : null;
}

async function postReviewMessage(guild, submission, form) {
  const channel = await reviewChannel(guild, form);
  if (!channel) {
    console.warn(`[applications] No review channel for form ${form?.id ?? '?'} in guild ${guild.id}.`);
    return false;
  }
  const message = await channel.send(buildReviewPayload(guild.id, submission, form)).catch(() => null);
  if (!message?.id) return false;
  updateRow(
    'application_submissions',
    { review_channel_id: channel.id, review_message_id: message.id },
    'guild_id = ? AND id = ?',
    [String(guild.id), submission.id],
  );
  submission.channelId = channel.id;
  submission.messageId = message.id;
  return true;
}

// Stores a submitted application, posts it for review and returns the saved record.
export async function submitApplication(guild, member, formId, answers) {
  const form = getForm(guild.id, formId);
  if (!form) throw new UserError('That application form no longer exists.');
  if (!member?.id) throw new UserError('Only server members can apply.');

  const eligibility = checkApplicantEligibility(guild, member, form);
  if (!eligibility.ok) throw new UserError(eligibility.reason);

  const checked = validateAnswers(form, answers);
  if (!checked.ok) throw new UserError(checked.reason);

  const now = Date.now();
  const appCode = newAppCode(guild.id);
  const values = {
    guild_id: String(guild.id),
    form_id: form.id,
    app_code: appCode,
    user_id: String(member.id),
    user_tag: truncate(String(member.user?.username ?? member.user?.tag ?? member.id), 100),
    user_avatar: member.user?.displayAvatarURL?.({ size: 128 }) ?? member.user?.avatarURL?.() ?? null,
    account_created_at: Number(member.user?.createdTimestamp ?? 0) || null,
    joined_at: Number(member.joinedTimestamp ?? 0) || null,
    answers_json: JSON.stringify(checked.answers),
    status: 'pending',
    reviewer_id: null,
    reviewer_name: null,
    review_channel_id: null,
    review_message_id: null,
    notes_json: '[]',
    decision_reason: null,
    submitted_at: now,
    reviewed_at: null,
    updated_at: now,
    previous_apps: userSubmissionCount(guild.id, form.id, member.id),
    moderation_cases: moderationCaseRows(guild.id, member.id, 100).length,
  };
  const id = insertRow('application_submissions', values);
  deleteDraft(guild.id, form.id, member.id);

  const submission = {
    ...submissionFromRow(sql('SELECT * FROM application_submissions WHERE id = ?').get(id)),
    form,
    formName: form.name,
    history: previousApplications(guild.id, member.id, form.id),
    cases: moderationCaseRows(guild.id, member.id),
  };
  const reviewPosted = await postReviewMessage(guild, submission, form);
  return { ...submission, reviewPosted };
}

// ---------------------------------------------------------------------------------------------
// Staff review

// Manage Server, or one of the form's reviewer roles.
export function canReviewApplication(member, form) {
  if (!member) return false;
  if (member.permissions?.has?.(P.ManageGuild)) return true;
  const staffRoles = form?.settings?.staffRoles ?? [];
  if (!staffRoles.length) return false;
  return Boolean(member.roles?.cache?.some?.((role) => staffRoles.includes(role.id)));
}

const REVIEW_ACTIONS = ['accept', 'deny', 'request_info', 'under_review', 'assign', 'note'];

async function resolveApplicantMember(guild, userId) {
  if (!userId) return null;
  const cached = guild.members?.cache?.get?.(userId);
  if (cached) return cached;
  const fetched = await guild.members?.fetch?.(userId).catch(() => null);
  return fetched ?? null;
}

async function dmApplicant(guild, submission, form, text) {
  if (!text) return false;
  if (!form?.settings?.dmOnDecision) return false;
  const member = await resolveApplicantMember(guild, submission.userId);
  const user = member?.user;
  if (!user?.send) return false;
  const t = theme(guild.id);
  const payload = embed(t, {
    tone: submission.status === 'accepted' ? 'success' : submission.status === 'denied' ? 'error' : 'info',
    title: `${t.e('case')} ${form.name}`,
    text,
    footer: true,
  });
  try {
    await user.send({ embeds: [payload] });
    return true;
  } catch {
    return false;
  }
}

function decisionText(guild, form, submission, reason) {
  const template = submission.status === 'accepted'
    ? (form?.settings?.acceptMessage || 'Your **{form}** application in **{server}** was accepted. Welcome aboard!')
    : (form?.settings?.denyMessage || 'Your **{form}** application in **{server}** was not accepted.');
  const text = `${template}${reason ? '\n\n**Reason:** {reason}' : ''}`;
  return fill(text, {
    user: `<@${submission.userId}>`,
    'user.id': submission.userId,
    server: guild?.name ?? 'the server',
    form: submission.formName ?? form?.name ?? 'application',
    code: submission.appCode,
    reason: reason || '',
  }).slice(0, 2000);
}

async function applyAcceptRoles(guild, submission, form, actorMember) {
  const applicant = await resolveApplicantMember(guild, submission.userId);
  const applied = [];
  const removed = [];
  const failed = [];
  const me = guild.members?.me;
  const actor = actorMember?.user?.username ?? 'staff';

  for (const roleId of form.settings.acceptedRoles) {
    const role = guild.roles?.cache?.get?.(roleId) ?? await guild.roles?.fetch?.(roleId).catch(() => null);
    if (!role) {
      failed.push({ roleId, reason: 'That role no longer exists.' });
      continue;
    }
    // Checked again here: a role edited into something dangerous since the form was saved is
    // refused rather than handed to an applicant.
    const problem = givenRoleProblem(role);
    if (problem) {
      failed.push({ roleId, roleName: role.name, reason: problem });
      continue;
    }
    if (me && me.roles.highest.comparePositionTo(role) <= 0) {
      failed.push({ roleId, roleName: role.name, reason: `My highest role needs to be above ${role.name}.` });
      continue;
    }
    if (!applicant) {
      failed.push({ roleId, roleName: role.name, reason: 'The applicant is no longer in the server.' });
      continue;
    }
    try {
      await applicant.roles.add(role, `Application ${submission.appCode} accepted by ${actor}`);
      applied.push(roleId);
    } catch (error) {
      failed.push({ roleId, roleName: role.name, reason: error.message });
    }
  }

  for (const roleId of form.settings.removedRoles) {
    const role = guild.roles?.cache?.get?.(roleId) ?? await guild.roles?.fetch?.(roleId).catch(() => null);
    if (!role || !applicant) continue;
    try {
      if (applicant.roles.cache.has(role.id)) {
        await applicant.roles.remove(role, `Application ${submission.appCode} accepted by ${actor}`);
        removed.push(roleId);
      }
    } catch {
      // Losing a removal is harmless; the form's role list can be adjusted later.
    }
  }
  return { applied, removed, failed };
}

async function editReviewMessage(guild, submission, form) {
  if (!submission.channelId || !submission.messageId) return false;
  const channel = guild.channels?.cache?.get?.(submission.channelId)
    ?? await guild.channels?.fetch?.(submission.channelId).catch(() => null);
  if (!channel?.messages?.fetch) return false;
  const message = await channel.messages.fetch(submission.messageId).catch(() => null);
  if (!message?.edit) return false;
  await message.edit(buildReviewPayload(guild.id, submission, form)).catch(() => {});
  return true;
}

// Applies a staff action. Returns { submission, form, appliedRoles, removedRoles, failedRoles, dmSent }.
export async function reviewSubmission(guild, actorMember, submissionId, { action, reason = '', note = '', assigneeId = null } = {}) {
  if (!REVIEW_ACTIONS.includes(action)) throw new UserError('That review action is not supported.');
  const submission = getSubmission(guild.id, submissionId);
  if (!submission) throw new UserError('That application no longer exists.');
  const form = submission.form;
  if (!canReviewApplication(actorMember, form)) {
    throw new UserError('Only application reviewers can decide on applications.');
  }

  const decided = submission.status === 'accepted' || submission.status === 'denied';
  const changesState = action === 'accept' || action === 'deny' || action === 'request_info' || action === 'under_review';
  if (decided && changesState) {
    throw new UserError(
      `${submission.appCode} was already ${submission.status === 'accepted' ? 'accepted' : 'denied'}. It cannot be decided again.`,
    );
  }
  if (decided && action === 'assign') {
    throw new UserError(`${submission.appCode} is already decided, so it cannot be assigned.`);
  }

  const now = Date.now();
  const actorId = actorMember?.id ?? null;
  const actorName = actorMember?.user?.username ?? 'staff';
  const patch = { updated_at: now };
  const cleanReason = truncate(String(reason ?? '').trim(), 1000);
  const cleanNote = truncate(String(note ?? '').trim(), 1000);
  let roleResult = { applied: [], removed: [], failed: [] };
  let dmText = '';
  let dmSent = false;

  if (cleanNote || action === 'note') {
    if (action === 'note' && !cleanNote) throw new UserError('Write the note first.');
    const notes = [...(submission.notes ?? [])];
    notes.push({ at: now, by: actorId, text: cleanNote });
    patch.notes_json = JSON.stringify(notes.slice(-25));
    submission.notes = notes.slice(-25);
  }

  if (action === 'under_review') {
    patch.status = 'under_review';
    patch.reviewer_id = actorId;
    patch.reviewer_name = actorName;
    submission.status = 'under_review';
    submission.reviewerId = actorId;
    submission.reviewerName = actorName;
  } else if (action === 'request_info') {
    if (!cleanReason) throw new UserError('Say what information the applicant should send.');
    patch.status = 'info_requested';
    patch.decision_reason = cleanReason;
    patch.reviewer_id = actorId;
    patch.reviewer_name = actorName;
    submission.status = 'info_requested';
    submission.reason = cleanReason;
    submission.reviewerId = actorId;
    submission.reviewerName = actorName;
    dmText = `Staff need more information about your **${form?.name ?? 'application'}** application (${submission.appCode}).\n\n**What they need:** ${cleanReason}`;
  } else if (action === 'accept') {
    patch.status = 'accepted';
    patch.reviewed_at = now;
    patch.reviewer_id = actorId;
    patch.reviewer_name = actorName;
    if (cleanReason) patch.decision_reason = cleanReason;
    submission.status = 'accepted';
    submission.decidedAt = now;
    submission.reviewerId = actorId;
    submission.reviewerName = actorName;
    if (cleanReason) submission.reason = cleanReason;
    roleResult = await applyAcceptRoles(guild, submission, form, actorMember);
    dmText = cleanReason
      ? `Your **${form?.name ?? 'application'}** application (${submission.appCode}) was accepted.\n\n**Message from staff:** ${cleanReason}`
      : decisionText(guild, form, submission, '');
  } else if (action === 'deny') {
    if (!cleanReason) throw new UserError('Give the applicant a reason for the decision.');
    patch.status = 'denied';
    patch.reviewed_at = now;
    patch.decision_reason = cleanReason;
    patch.reviewer_id = actorId;
    patch.reviewer_name = actorName;
    submission.status = 'denied';
    submission.decidedAt = now;
    submission.reason = cleanReason;
    submission.reviewerId = actorId;
    submission.reviewerName = actorName;
    dmText = decisionText(guild, form, submission, cleanReason);
  } else if (action === 'assign') {
    const id = idString(assigneeId);
    if (!id) throw new UserError('Pick the staff member to assign.');
    const target = guild.members?.cache?.get?.(id) ?? await guild.members?.fetch?.(id).catch(() => null);
    if (!target) throw new UserError('That member is not in the server.');
    patch.assignee_id = target.id;
    submission.assigneeId = target.id;
  }

  updateRow('application_submissions', patch, 'guild_id = ? AND id = ?', [String(guild.id), submission.id]);

  if (dmText && (submission.status === 'accepted' || submission.status === 'denied' || action === 'request_info')) {
    dmSent = await dmApplicant(guild, submission, form, dmText);
  }
  await editReviewMessage(guild, submission, form);

  return {
    submission: getSubmission(guild.id, submission.id) ?? submission,
    form,
    appliedRoles: roleResult.applied,
    removedRoles: roleResult.removed,
    failedRoles: roleResult.failed,
    dmSent,
  };
}

// ---------------------------------------------------------------------------------------------
// Listing, analytics, exports

function submissionWhere(guildId, { formId = null, status = null, userId = null, q = null } = {}) {
  const where = ['guild_id = ?'];
  const params = [String(guildId)];
  if (formId) {
    where.push('form_id = ?');
    params.push(Number(formId));
  }
  if (status && status !== 'all') {
    const list = String(status).split(',').map((value) => value.trim()).filter((value) => STATUSES.includes(value));
    if (list.length) {
      where.push(`status IN (${list.map(() => '?').join(', ')})`);
      params.push(...list);
    }
  }
  if (userId) {
    where.push('user_id = ?');
    params.push(String(userId));
  }
  const search = String(q ?? '').trim();
  if (search) {
    where.push(`(
      app_code LIKE ? OR user_id LIKE ? OR user_tag LIKE ? OR IFNULL(answers_json, '') LIKE ?
      OR IFNULL(decision_reason, '') LIKE ? OR IFNULL(notes_json, '') LIKE ?
    )`);
    const like = `%${search}%`;
    params.push(like, like, like, like, like, like);
  }
  return { text: where.join(' AND '), params };
}

export function listSubmissions(guildId, { formId = null, status = null, userId = null, q = null, limit = 25, offset = 0 } = {}) {
  const where = submissionWhere(guildId, { formId, status, userId, q });
  const count = Number(
    sql(`SELECT COUNT(*) AS count FROM application_submissions WHERE ${where.text}`).get(...where.params)?.count ?? 0,
  ) || 0;
  const size = clampInt(limit, 25, 1, 100);
  const start = Math.max(0, Math.trunc(Number(offset) || 0));
  const rows = sql(
    `SELECT * FROM application_submissions WHERE ${where.text} ORDER BY id DESC LIMIT ? OFFSET ?`,
  ).all(...where.params, size, start);
  const forms = new Map(listForms(guildId).map((form) => [form.id, form]));
  const items = rows.map((row) => {
    const submission = submissionFromRow(row);
    return { ...submission, formName: forms.get(submission.formId)?.name ?? 'Deleted form' };
  });
  return { total: count, limit: size, offset: start, items };
}

export function getApplicationStats(guildId) {
  const forms = listForms(guildId);
  const formNames = new Map(forms.map((form) => [form.id, form.name]));
  const totals = { pending: 0, under_review: 0, info_requested: 0, accepted: 0, denied: 0 };

  const byFormRows = sql(
    `SELECT form_id, status, COUNT(*) AS count FROM application_submissions
     WHERE guild_id = ? GROUP BY form_id, status`,
  ).all(String(guildId));
  const perForm = new Map();
  for (const row of byFormRows) {
    const formId = Number(row.form_id);
    if (!perForm.has(formId)) {
      perForm.set(formId, {
        formId,
        name: formNames.get(formId) ?? 'Deleted form',
        total: 0,
        pending: 0,
        underReview: 0,
        infoRequested: 0,
        accepted: 0,
        denied: 0,
      });
    }
    const entry = perForm.get(formId);
    const count = Number(row.count) || 0;
    entry.total += count;
    if (row.status === 'under_review') entry.underReview += count;
    else if (row.status === 'info_requested') entry.infoRequested += count;
    else if (row.status === 'accepted') entry.accepted += count;
    else if (row.status === 'denied') entry.denied += count;
    else entry.pending += count;
    if (STATUSES.includes(row.status)) totals[row.status] += count;
  }

  const byStaffRows = sql(
    `SELECT reviewer_id, status, COUNT(*) AS count FROM application_submissions
     WHERE guild_id = ? AND reviewer_id IS NOT NULL GROUP BY reviewer_id, status`,
  ).all(String(guildId));
  const staff = new Map();
  for (const row of byStaffRows) {
    const userId = String(row.reviewer_id);
    if (!staff.has(userId)) staff.set(userId, { userId, handled: 0, accepted: 0, denied: 0 });
    const entry = staff.get(userId);
    const count = Number(row.count) || 0;
    entry.handled += count;
    if (row.status === 'accepted') entry.accepted += count;
    else if (row.status === 'denied') entry.denied += count;
  }

  const avgRow = sql(
    `SELECT AVG(reviewed_at - submitted_at) AS avg FROM application_submissions
     WHERE guild_id = ? AND reviewed_at IS NOT NULL AND reviewed_at >= submitted_at`,
  ).get(String(guildId));
  const avgReviewMs = Math.max(0, Math.round(Number(avgRow?.avg ?? 0) || 0));
  const decided = totals.accepted + totals.denied;
  const total = totals.pending + totals.under_review + totals.info_requested + decided;

  return {
    total,
    pending: totals.pending,
    underReview: totals.under_review,
    infoRequested: totals.info_requested,
    accepted: totals.accepted,
    denied: totals.denied,
    acceptanceRate: decided ? Math.round((totals.accepted / decided) * 1000) / 10 : 0,
    avgReviewMs,
    byForm: [...perForm.values()].sort((a, b) => b.total - a.total),
    byStaff: [...staff.values()].sort((a, b) => b.handled - a.handled),
  };
}

function csvField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return `"${text.replaceAll('"', '""')}"`;
}

function submissionsToCsv(guildId, rows) {
  const forms = new Map(listForms(guildId).map((form) => [form.id, form]));
  const questionColumns = [];
  const seen = new Set();
  for (const row of rows) {
    for (const question of forms.get(row.formId)?.questions ?? []) {
      if (seen.has(question.label)) continue;
      seen.add(question.label);
      questionColumns.push(question.label);
    }
  }
  const header = [
    'app_code', 'form', 'status', 'applicant_id', 'applicant_tag', 'submitted_at', 'reviewed_at',
    'reviewer_id', 'assignee_id', 'reason', 'notes', 'previous_applications', 'moderation_cases_90d',
    ...questionColumns.map((label) => `Q: ${label}`),
  ];
  const lines = [header.map(csvField).join(',')];
  for (const row of rows) {
    const answers = answersToObject(row.answers);
    const values = [
      row.appCode,
      row.formName ?? forms.get(row.formId)?.name ?? '',
      STATUS_LABELS[row.status] ?? row.status,
      row.userId,
      row.userTag ?? '',
      row.createdAt ? new Date(row.createdAt).toISOString() : '',
      row.decidedAt ? new Date(row.decidedAt).toISOString() : '',
      row.reviewerId ?? '',
      row.assigneeId ?? '',
      row.reason ?? '',
      (row.notes ?? []).map((note) => note.text).join(' | '),
      row.previousApps ?? 0,
      row.moderationCases ?? 0,
      ...questionColumns.map((label) => {
        const question = (forms.get(row.formId)?.questions ?? []).find((item) => item.label === label);
        return question ? answers[question.id] ?? '' : '';
      }),
    ];
    lines.push(values.map(csvField).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

// JSON object (default) or an RFC 4180 CSV string.
export function exportSubmissions(guildId, { formId = null, status = null, format = 'json' } = {}) {
  const where = submissionWhere(guildId, { formId, status });
  const rows = sql(
    `SELECT * FROM application_submissions WHERE ${where.text} ORDER BY id DESC LIMIT 10000`,
  ).all(...where.params);
  const forms = new Map(listForms(guildId).map((form) => [form.id, form]));
  const items = rows.map((row) => {
    const submission = submissionFromRow(row);
    return { ...submission, formName: forms.get(submission.formId)?.name ?? 'Deleted form' };
  });

  if (String(format).toLowerCase() === 'csv') return submissionsToCsv(guildId, items);
  return {
    guildId: String(guildId),
    formId: formId ? Number(formId) : null,
    status: status ?? null,
    exportedAt: new Date().toISOString(),
    count: items.length,
    submissions: items,
  };
}

// ---------------------------------------------------------------------------------------------
// Startup

initAdvancedDb();
ensureSchema();
