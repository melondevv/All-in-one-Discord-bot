// Punishment presets, warning points, escalation and the shared punishment pipeline.
//
// A preset is a saved moderation recipe ("Chat toxicity" -> 30m timeout, 1 warning point). The
// right-click Punish menu and /punish both run one through executePunishment below, which keeps the
// audit trail (cases, case_history, warning_points) and asks for approval when the server wants it.
//
// The tables come from advanced-db.js (punishment_presets, case_history, the extra cases columns)
// and approvals.js (case history writer). This file only adds the two columns it needs, so loading
// it before or after those modules makes no difference.
import { PermissionFlagsBits as P } from 'discord.js';
import { initAdvancedDb } from './advanced-db.js';
import { createApprovalRequest, needsApproval, recordCaseHistory } from './approvals.js';
import { db, kv, sql } from './db.js';
import { getGuild, moduleOn } from './settings.js';
import { embed, theme } from './theme.js';
import { auditReason, formatDuration, ID_RE, moderationBlock, truncate, UserError } from './util.js';
import { markHandled, sendLog } from './features/logging.js';

initAdvancedDb();

// Additive only: one column for the private notes on a case, one for the roles a preset strips.
for (const [table, columns] of Object.entries({
  cases: [['notes', 'TEXT']],
  punishment_presets: [['remove_role_ids_json', "TEXT NOT NULL DEFAULT '[]'"]],
})) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
  for (const [name, definition] of columns) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

export const MAX_PRESETS = 20;
export const MAX_TIMEOUT = 28 * 86_400_000;
export const MAX_TEMPBAN = 365 * 86_400_000;

export const ACTION_TYPES = ['warn', 'timeout', 'kick', 'ban', 'tempban', 'ban_request', 'delete_message', 'remove_roles'];

export const ACTION_LABELS = {
  warn: 'Warn',
  timeout: 'Timeout',
  kick: 'Kick',
  ban: 'Ban',
  tempban: 'Temporary ban',
  ban_request: 'Ban request (needs approval)',
  delete_message: 'Delete message',
  remove_roles: 'Remove roles',
};

const ACTION_SLOTS = {
  warn: 'warn',
  timeout: 'timeout',
  kick: 'kick',
  ban: 'ban',
  tempban: 'ban',
  ban_request: 'warning',
  delete_message: 'purge',
  remove_roles: 'role',
};

const ACTION_TONES = {
  warn: 'warning',
  timeout: 'warning',
  kick: 'error',
  ban: 'error',
  tempban: 'error',
  ban_request: 'warning',
  delete_message: 'info',
  remove_roles: 'info',
};

// Actions that need a member still in the server, and the verb the hierarchy check uses.
const MEMBER_ONLY = ['timeout', 'kick', 'remove_roles'];
const VERBS = {
  warn: 'warn',
  timeout: 'time out',
  kick: 'kick',
  ban: 'ban',
  tempban: 'temporarily ban',
  ban_request: 'ban',
  remove_roles: 'remove roles from',
};

// The permission each action needs, and the label shown when it is missing.
const REQUIRED_PERMISSIONS = {
  warn: [P.ModerateMembers, 'Timeout Members'],
  timeout: [P.ModerateMembers, 'Timeout Members'],
  ban_request: [P.ModerateMembers, 'Timeout Members'],
  delete_message: [P.ManageMessages, 'Manage Messages'],
  kick: [P.KickMembers, 'Kick Members'],
  ban: [P.BanMembers, 'Ban Members'],
  tempban: [P.BanMembers, 'Ban Members'],
  remove_roles: [P.ManageRoles, 'Manage Roles'],
};

// Starter presets an admin can seed with one click. Every server starts with the same seven, then
// adjusts them.
export const DEFAULT_PRESETS = [
  {
    name: 'Chat toxicity',
    description: 'Insults, slurs or hostile behaviour in chat.',
    reason: 'Toxic behaviour in chat',
    actions: ['timeout'],
    durationMs: 30 * 60_000,
    deleteMessage: false,
    notifyUser: true,
    points: 1,
    escalate: true,
  },
  {
    name: 'Excessive spam',
    description: 'Flooding, repeated messages or mass mentions.',
    reason: 'Spamming',
    actions: ['timeout', 'delete_message'],
    durationMs: 60 * 60_000,
    deleteMessage: true,
    notifyUser: true,
    points: 1,
    escalate: true,
  },
  {
    name: 'Harassment',
    description: 'Targeted harassment of another member.',
    reason: 'Harassment',
    actions: ['timeout'],
    durationMs: 24 * 3_600_000,
    deleteMessage: false,
    notifyUser: true,
    points: 2,
    escalate: true,
  },
  {
    name: 'Inappropriate content',
    description: 'NSFW, gore or otherwise unsuitable content.',
    reason: 'Inappropriate content',
    actions: ['warn', 'delete_message'],
    durationMs: null,
    deleteMessage: true,
    notifyUser: true,
    points: 1,
    escalate: true,
  },
  {
    name: 'Advertising',
    description: 'Posting invites or adverts for other servers.',
    reason: 'Advertising',
    actions: ['timeout', 'delete_message'],
    durationMs: 12 * 3_600_000,
    deleteMessage: true,
    notifyUser: true,
    points: 2,
    escalate: true,
  },
  {
    name: 'Severe harassment',
    description: 'Serious harassment that an admin should decide on.',
    reason: 'Severe harassment',
    actions: ['ban_request'],
    durationMs: null,
    deleteMessage: true,
    notifyUser: false,
    points: 5,
    requireApproval: true,
    escalate: false,
  },
  {
    name: 'Repeated violations',
    description: 'A member who keeps breaking the rules after earlier punishments.',
    reason: 'Repeated rule violations',
    actions: ['tempban', 'delete_message'],
    durationMs: 7 * 86_400_000,
    deleteMessage: true,
    notifyUser: true,
    points: 4,
    requireApproval: true,
    escalate: true,
  },
];

// "Timeout (30m) + Delete message"
export function describeActions(actions, durationMs = null) {
  return actions
    .map((action) => {
      const label = ACTION_LABELS[action] ?? action;
      return (action === 'timeout' || action === 'tempban') && durationMs ? `${label} (${formatDuration(durationMs)})` : label;
    })
    .join(' + ');
}

// The action a case is filed under, so /cases and /unwarn keep working for preset punishments.
function primaryAction(actions) {
  const hit = ['ban', 'tempban', 'kick', 'timeout', 'warn'].find((action) => actions.includes(action)) ?? actions[0];
  return hit === 'tempban' || hit === 'ban_request' ? 'ban' : hit;
}

const isId = (value) => typeof value === 'string' && ID_RE.test(value);
const cleanBool = (value, fallback = false) =>
  typeof value === 'boolean' ? value : value === undefined || value === null ? fallback : Boolean(value);

const parseJson = (text, fallback) => {
  if (typeof text !== 'string' || !text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

function cleanText(value, label, max, min = 0) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw new UserError(`The ${label} must be text.`);
  const text = value.trim();
  if (text.length < min) throw new UserError(`The ${label} can't be empty.`);
  if (text.length > max) throw new UserError(`The ${label} must be ${max} characters or fewer.`);
  return text;
}

function cleanIds(value, label, max = 25) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new UserError(`${label} must be a list of role IDs.`);
  if (!value.every(isId)) throw new UserError(`${label} can only hold role IDs.`);
  const ids = [...new Set(value)];
  if (ids.length > max) throw new UserError(`${label} can hold up to ${max} roles.`);
  return ids;
}

function cleanOptionalId(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (!isId(value)) throw new UserError(`${label} must be a Discord ID.`);
  return value;
}

function cleanActions(value) {
  if (!Array.isArray(value) || value.length === 0) throw new UserError('A preset needs at least one action.');
  const actions = [];
  for (const action of value) {
    if (!ACTION_TYPES.includes(action)) throw new UserError(`"${action}" is not a punishment action.`);
    if (!actions.includes(action)) actions.push(action);
  }
  if (actions.length > 4) throw new UserError('A preset can run up to 4 actions.');
  return actions;
}

function cleanDuration(value, actions, label = 'duration') {
  const raw = value === undefined || value === null || value === '' ? null : Number(value);
  if (raw === null || Number.isNaN(raw)) {
    if (actions.includes('timeout')) throw new UserError(`A timeout preset needs a ${label}.`);
    if (actions.includes('tempban')) throw new UserError(`A temporary ban preset needs a ${label}.`);
    return null;
  }
  if (!Number.isInteger(raw) || raw <= 0) throw new UserError(`The ${label} must be a positive number of milliseconds.`);
  const cap = Math.min(actions.includes('timeout') ? MAX_TIMEOUT : Infinity, actions.includes('tempban') ? MAX_TEMPBAN : Infinity);
  if (raw > cap) throw new UserError(`The longest this can last is ${formatDuration(cap)}.`);
  return raw;
}

function cleanPoints(value) {
  const points = value === undefined || value === null ? 0 : Number(value);
  if (!Number.isInteger(points) || points < 0 || points > 100) {
    throw new UserError('Warning points must be a whole number from 0 to 100.');
  }
  return points;
}

// Validates a full or partial preset. `current` is the stored preset when updating.
export function validatePreset(input, current = null) {
  const merged = { ...(current ?? {}) };
  for (const [key, value] of Object.entries(input ?? {})) if (value !== undefined) merged[key] = value;

  const actions = cleanActions(merged.actions);
  return {
    name: cleanText(merged.name, 'name', 80, 1),
    description: cleanText(merged.description, 'description', 300),
    reason: cleanText(merged.reason, 'reason', 500, 1),
    actions,
    durationMs: cleanDuration(merged.durationMs, actions),
    deleteMessage: cleanBool(merged.deleteMessage),
    notifyUser: cleanBool(merged.notifyUser, true),
    modRoles: cleanIds(merged.modRoles, 'Moderator roles'),
    exemptRoles: cleanIds(merged.exemptRoles, 'Exempt roles'),
    requireApproval: cleanBool(merged.requireApproval),
    logChannelId: cleanOptionalId(merged.logChannelId, 'Log channel'),
    points: cleanPoints(merged.points),
    escalate: cleanBool(merged.escalate),
    removeRoleIds: cleanIds(merged.removeRoleIds, 'Roles to remove', 10),
    enabled: cleanBool(merged.enabled, true),
  };
}

// ------------------------------------------------------------------ preset storage

function mapPreset(row) {
  const actions = parseJson(row.actions_json, ['warn']);
  return {
    id: Number(row.id),
    name: row.name,
    description: row.description ?? '',
    reason: row.reason,
    actions: Array.isArray(actions) ? actions : ['warn'],
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    deleteMessage: Boolean(row.delete_message),
    notifyUser: Boolean(row.notify_user),
    modRoles: parseJson(row.mod_roles_json, []),
    exemptRoles: parseJson(row.exempt_roles_json, []),
    requireApproval: Boolean(row.require_approval),
    logChannelId: row.log_channel_id ?? null,
    points: Number(row.points ?? 0),
    escalate: Boolean(row.escalate),
    removeRoleIds: parseJson(row.remove_role_ids_json, []),
    enabled: Boolean(row.enabled),
    order: Number(row.position ?? 0),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

// The 15 values every preset row carries, in the order the INSERT and UPDATE below use them.
const presetValues = (preset) => [
  preset.name,
  preset.description,
  preset.reason,
  JSON.stringify(preset.actions),
  preset.durationMs,
  preset.deleteMessage ? 1 : 0,
  preset.notifyUser ? 1 : 0,
  JSON.stringify(preset.modRoles),
  JSON.stringify(preset.exemptRoles),
  preset.requireApproval ? 1 : 0,
  preset.logChannelId,
  preset.points,
  preset.escalate ? 1 : 0,
  JSON.stringify(preset.removeRoleIds),
  preset.enabled ? 1 : 0,
];

function insertPreset(guildId, preset, position) {
  const now = Date.now();
  const result = sql(
    `INSERT INTO punishment_presets (
      guild_id, position, name, description, reason, actions_json, duration_ms, delete_message, notify_user,
      mod_roles_json, exempt_roles_json, require_approval, log_channel_id, points, escalate,
      remove_role_ids_json, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(guildId, position, ...presetValues(preset), now, now);
  return { ...preset, id: Number(result.lastInsertRowid), order: position, createdAt: now, updatedAt: now };
}

export function listPresets(guildId) {
  return sql('SELECT * FROM punishment_presets WHERE guild_id = ? ORDER BY position, id').all(guildId).map(mapPreset);
}

export function getPreset(guildId, presetId) {
  const id = Number(presetId);
  if (!Number.isInteger(id)) return null;
  const row = sql('SELECT * FROM punishment_presets WHERE guild_id = ? AND id = ?').get(guildId, id);
  return row ? mapPreset(row) : null;
}

export function createPreset(guildId, data) {
  const presets = listPresets(guildId);
  if (presets.length >= MAX_PRESETS) {
    throw new UserError(`This server already has ${MAX_PRESETS} punishment presets. Delete one first.`);
  }
  return insertPreset(guildId, validatePreset(data), presets.length);
}

export function updatePreset(guildId, presetId, data) {
  const existing = getPreset(guildId, presetId);
  if (!existing) throw new UserError('That punishment preset no longer exists.');
  const next = { ...existing, ...validatePreset(data, existing) };
  sql(
    `UPDATE punishment_presets SET
      position = ?, name = ?, description = ?, reason = ?, actions_json = ?, duration_ms = ?, delete_message = ?,
      notify_user = ?, mod_roles_json = ?, exempt_roles_json = ?, require_approval = ?, log_channel_id = ?,
      points = ?, escalate = ?, remove_role_ids_json = ?, enabled = ?, updated_at = ?
    WHERE guild_id = ? AND id = ?`,
  ).run(existing.order, ...presetValues(next), Date.now(), guildId, existing.id);
  return { ...next, id: existing.id, order: existing.order, createdAt: existing.createdAt, updatedAt: Date.now() };
}

export function deletePreset(guildId, presetId) {
  const existing = getPreset(guildId, presetId);
  if (!existing) throw new UserError('That punishment preset no longer exists.');
  sql('DELETE FROM punishment_presets WHERE guild_id = ? AND id = ?').run(guildId, existing.id);
  // Keep positions compact so the dashboard list and the picker stay in the order admins set.
  const rest = listPresets(guildId);
  const renumber = sql('UPDATE punishment_presets SET position = ? WHERE guild_id = ? AND id = ?');
  rest.forEach((preset, index) => {
    if (preset.order !== index) renumber.run(index, guildId, preset.id);
  });
  return existing;
}

export function reorderPresets(guildId, orderedIds) {
  if (!Array.isArray(orderedIds)) throw new UserError('Send the preset IDs in their new order.');
  const presets = listPresets(guildId);
  const byId = new Map(presets.map((preset) => [preset.id, preset]));
  const next = [];
  for (const raw of orderedIds) {
    const preset = byId.get(Number(raw));
    if (preset && !next.includes(preset)) next.push(preset);
  }
  for (const preset of presets) if (!next.includes(preset)) next.push(preset);
  const renumber = sql('UPDATE punishment_presets SET position = ?, updated_at = ? WHERE guild_id = ? AND id = ?');
  const now = Date.now();
  next.forEach((preset, index) => {
    renumber.run(index, now, guildId, preset.id);
    preset.order = index;
  });
  return next;
}

// Adds the starter presets this server doesn't have yet. Safe to call twice.
export function seedDefaultPresets(guildId) {
  const presets = listPresets(guildId);
  const names = new Set(presets.map((preset) => preset.name.toLowerCase()));
  const created = [];
  for (const entry of DEFAULT_PRESETS) {
    if (presets.length + created.length >= MAX_PRESETS) break;
    if (names.has(entry.name.toLowerCase())) continue;
    created.push(insertPreset(guildId, validatePreset(entry), presets.length + created.length));
  }
  return created;
}

// ---------------------------------------------------------------------- escalation

export const DEFAULT_ESCALATION = {
  enabled: false,
  pointExpiryDays: 30,
  rules: [
    { thresholdPoints: 1, action: 'warn', durationMs: null, reason: 'Automatic escalation: warning' },
    { thresholdPoints: 2, action: 'timeout', durationMs: 30 * 60_000, reason: 'Automatic escalation: 30m timeout' },
    { thresholdPoints: 3, action: 'timeout', durationMs: 24 * 3_600_000, reason: 'Automatic escalation: 24h timeout' },
    { thresholdPoints: 4, action: 'ban_request', durationMs: null, reason: 'Automatic escalation: ban request' },
  ],
};

function validateEscalation(input, current = DEFAULT_ESCALATION) {
  const merged = { ...current, ...(input ?? {}) };
  const rawRules = Array.isArray(merged.rules) ? merged.rules : [];
  if (rawRules.length > 10) throw new UserError('Escalation can have up to 10 rules.');
  const rules = [];
  for (const rule of rawRules) {
    if (!rule || typeof rule !== 'object') throw new UserError('Each escalation rule must be an object.');
    const thresholdPoints = Number(rule.thresholdPoints);
    if (!Number.isInteger(thresholdPoints) || thresholdPoints < 1 || thresholdPoints > 100) {
      throw new UserError('A threshold must be a whole number from 1 to 100 points.');
    }
    if (!ACTION_TYPES.includes(rule.action)) throw new UserError(`"${rule.action}" is not a punishment action.`);
    if (rules.some((item) => item.thresholdPoints === thresholdPoints)) {
      throw new UserError(`Two escalation rules use ${thresholdPoints} points. Give each rule its own threshold.`);
    }
    rules.push({
      thresholdPoints,
      action: rule.action,
      durationMs: cleanDuration(rule.durationMs, [rule.action], 'duration'),
      reason: cleanText(rule.reason || `Automatic escalation: ${ACTION_LABELS[rule.action] ?? rule.action}`, 'reason', 500, 1),
    });
  }
  rules.sort((a, b) => a.thresholdPoints - b.thresholdPoints);
  const expiry = merged.pointExpiryDays === undefined || merged.pointExpiryDays === null ? 30 : Number(merged.pointExpiryDays);
  if (!Number.isInteger(expiry) || expiry < 0 || expiry > 3650) {
    throw new UserError('Warning points can expire after 0 to 3650 days (0 = never).');
  }
  return { enabled: cleanBool(merged.enabled), pointExpiryDays: expiry, rules };
}

export function getEscalationConfig(guildId) {
  const stored = kv.get(`escalation:${guildId}`);
  if (!stored) return structuredClone(DEFAULT_ESCALATION);
  try {
    return validateEscalation(stored);
  } catch {
    return structuredClone(DEFAULT_ESCALATION);
  }
}

export function saveEscalationConfig(guildId, config) {
  const clean = validateEscalation(config, getEscalationConfig(guildId));
  kv.set(`escalation:${guildId}`, clean);
  return clean;
}

export function getActiveWarningPoints(guildId, userId) {
  const row = sql(
    'SELECT COALESCE(SUM(points), 0) AS total FROM warning_points WHERE guild_id = ? AND user_id = ? AND revoked = 0 AND (expires_at IS NULL OR expires_at > ?)',
  ).get(guildId, userId, Date.now());
  return row?.total ?? 0;
}

export function addWarningPoints(guildId, userId, { caseId = null, points = 0, reason = '', expiryDays = null } = {}) {
  const clean = cleanPoints(points);
  if (clean < 1) throw new UserError('A warning is worth at least 1 point.');
  const now = Date.now();
  const days = Number(expiryDays);
  const expiresAt = Number.isFinite(days) && days > 0 ? now + days * 86_400_000 : null;
  const result = sql(
    'INSERT INTO warning_points (guild_id, user_id, case_id, points, reason, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(guildId, userId, caseId ?? null, clean, truncate(reason || '', 500), expiresAt, now);
  return {
    id: Number(result.lastInsertRowid),
    caseId: caseId ?? null,
    points: clean,
    expiresAt,
    total: getActiveWarningPoints(guildId, userId),
  };
}

// The escalation rule the member just crossed, or null. `addedPoints` is what the case added, so
// sitting on the same total never fires a rule twice.
export function evaluateEscalation(guildId, userId, addedPoints = 0) {
  const config = getEscalationConfig(guildId);
  if (!config.enabled || config.rules.length === 0) return null;
  const total = getActiveWarningPoints(guildId, userId);
  const before = total - Math.max(0, Number(addedPoints) || 0);
  const hit = config.rules
    .filter((rule) => rule.thresholdPoints <= total && (rule.thresholdPoints > before || !addedPoints))
    .sort((a, b) => b.thresholdPoints - a.thresholdPoints)[0];
  return hit ? { ...hit, totalPoints: total } : null;
}

// ------------------------------------------------------- authority and approval policy

export function missingPunishmentPermissions(actorMember, actions) {
  if (!actorMember) return ['Timeout Members'];
  if (actorMember.id === actorMember.guild.ownerId) return [];
  if (actorMember.permissions.has(P.Administrator)) return [];
  const missing = [];
  for (const action of actions) {
    const need = REQUIRED_PERMISSIONS[action];
    if (!need) continue;
    if (!actorMember.permissions.has(need[0]) && !missing.includes(need[1])) missing.push(need[1]);
  }
  return missing;
}

// Why `actorMember` may not run this punishment on `targetMember`, or null when it may.
// allowMissingPermissions lets the approval flow accept a request from a moderator who can't act.
export function checkPunishmentAuthority(
  guild,
  actorMember,
  targetMember,
  preset = null,
  { actions = null, allowMissingPermissions = false } = {},
) {
  if (!actorMember) return 'You need to be in the server to punish someone.';
  const list = actions ?? preset?.actions ?? [];
  const owner = actorMember.id === guild.ownerId;
  const viaModRole = (preset?.modRoles ?? []).some((id) => actorMember.roles.cache.has(id));

  if (!owner && !viaModRole && !allowMissingPermissions) {
    const missing = missingPunishmentPermissions(actorMember, list);
    if (missing.length) return `You need the ${missing.join(' or ')} permission for this punishment.`;
  }

  const exempt = preset?.exemptRoles ?? [];
  if (targetMember && !owner && exempt.some((id) => targetMember.roles.cache.has(id))) {
    return `**${targetMember.user.username}** is exempt from this punishment.`;
  }

  if (!targetMember) {
    if (list.some((action) => MEMBER_ONLY.includes(action))) {
      return 'That user is no longer in the server, so only a ban can be given.';
    }
    return null;
  }

  const verb = VERBS[list.find((action) => VERBS[action]) ?? 'warn'] ?? 'punish';
  // The bot only needs to act when a member or a role is actually changed.
  const botActs = list.some((action) => ['timeout', 'kick', 'ban', 'tempban', 'remove_roles'].includes(action));
  return moderationBlock(actorMember, targetMember, verb, { botActs });
}

// Whether the server's approval settings turn this punishment into a request. A moderator who cannot
// act directly can still file a request when the server asks for one.
function approvalRequired(guild, actorMember, actions, preset) {
  if (!moduleOn(guild.id, 'approvals')) return false;
  if (preset?.requireApproval === true) return true;
  if (actions.includes('ban_request')) return true;
  const missing = missingPunishmentPermissions(actorMember, actions);
  if (missing.length === 0) return false;
  const bans = actions.includes('ban') || actions.includes('tempban');
  if (bans && missing.includes('Ban Members') && needsApproval(guild.id, 'ban')) return true;
  if (actions.includes('kick') && missing.includes('Kick Members') && needsApproval(guild.id, 'kick')) return true;
  return false;
}

// ---------------------------------------------------------------------- the pipeline

export function captureEvidence(message) {
  if (!message) return null;
  const author = message.author ?? null;
  return {
    messageId: message.id ?? null,
    channelId: message.channelId ?? message.channel?.id ?? null,
    channelName: message.channel?.name ?? null,
    authorId: author?.id ?? null,
    authorTag: author?.tag ?? author?.username ?? null,
    content: truncate(message.content ?? '', 1800),
    createdAt: message.createdTimestamp ?? message.createdAt?.getTime?.() ?? Date.now(),
    attachments: message.attachments
      ? [...message.attachments.values()].map((file) => ({
          name: file.name,
          url: file.url,
          contentType: file.contentType ?? null,
          size: file.size ?? null,
        }))
      : [],
  };
}

function splitTarget(value) {
  if (!value) throw new UserError('Pick who to punish.');
  const member = value.member ?? (value.user ? value : null);
  const user = value.user ?? value;
  if (!user?.id) throw new UserError('Pick who to punish.');
  return { member, user };
}

function insertCase(caseRecord, extra) {
  sql(`INSERT INTO cases (
    guild_id, id, user_id, mod_id, action, reason, duration, created_at, active,
    approver_id, preset_id, evidence_json, channel_id, message_id, expires_at, points, status, notes
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    caseRecord.guildId,
    caseRecord.id,
    caseRecord.userId,
    caseRecord.modId,
    caseRecord.action,
    caseRecord.reason,
    caseRecord.duration,
    caseRecord.createdAt,
    extra.approverId,
    extra.presetId,
    extra.evidence ? JSON.stringify(extra.evidence) : null,
    extra.channelId,
    extra.messageId,
    caseRecord.expiresAt,
    caseRecord.points,
    caseRecord.status,
    extra.notes,
  );
}

async function dmTarget(guild, user, actions, reason, duration) {
  if (!user || user.bot) return false;
  if (!getGuild(guild.id).moderation.dmOnAction) return false;
  const action = ['ban', 'tempban', 'kick', 'timeout'].find((name) => actions.includes(name));
  if (!action) return false;
  const entry = {
    ban: { slot: 'ban', tone: 'error', verb: 'banned from' },
    tempban: { slot: 'ban', tone: 'error', verb: 'temporarily banned from' },
    kick: { slot: 'kick', tone: 'error', verb: 'kicked from' },
    timeout: { slot: 'timeout', tone: 'warning', verb: 'timed out in' },
  }[action];
  const t = theme(guild.id);
  const fields = [{ name: 'Reason', value: truncate(reason, 1024) }];
  if (duration) fields.push({ name: 'Duration', value: formatDuration(duration) });
  try {
    await user.send({
      embeds: [embed(t, { tone: entry.tone, text: `${t.e(entry.slot)} You were ${entry.verb} **${guild.name}**.`, fields })],
    });
    return true;
  } catch {
    return false;
  }
}

// Strips the roles a preset lists, but only roles the bot can manage that the member actually has.
async function stripRoles(guild, member, roleIds, actorMember, reason) {
  if (!member || roleIds.length === 0) return [];
  const me = guild.members.me;
  const safe = roleIds
    .map((id) => guild.roles.cache.get(id))
    .filter(
      (role) =>
        role &&
        role.id !== guild.id &&
        !role.managed &&
        me?.roles.highest.comparePositionTo(role) > 0 &&
        member.roles.cache.has(role.id),
    );
  if (safe.length === 0) return [];
  await member.roles.remove(safe, auditReason(actorMember.user, reason)).catch(() => {});
  return safe.map((role) => role.id);
}

async function escalationLog(guild, rule, result, user) {
  const t = theme(guild.id);
  const fields = [
    { name: 'Member', value: `<@${user.id}>`, inline: true },
    { name: 'Threshold', value: `${rule.thresholdPoints} points`, inline: true },
    { name: 'Action', value: describeActions([rule.action], rule.durationMs) },
  ];
  if (result?.caseRecord) fields.push({ name: 'New case', value: `#${result.caseRecord.id}`, inline: true });
  await sendLog(
    guild,
    'moderation',
    embed(t, {
      tone: 'warning',
      title: `${t.e('warning')} Escalated punishment`,
      text: result?.error
        ? `The escalation could not run: ${truncate(result.error, 500)}`
        : 'Warning points crossed a threshold.',
      fields,
    }).setTimestamp(),
  );
}

async function logCase(guild, preset, caseRecord, context) {
  const t = theme(guild.id);
  const tone = ACTION_TONES[primaryAction(context.actions)] ?? 'warning';
  const fields = [
    { name: 'Member', value: `<@${caseRecord.userId}>`, inline: true },
    { name: 'Moderator', value: `<@${caseRecord.modId}>`, inline: true },
  ];
  if (context.approverId) fields.push({ name: 'Approved by', value: `<@${context.approverId}>`, inline: true });
  if (preset?.name) fields.push({ name: 'Preset', value: `#${preset.id} ${preset.name}`, inline: true });
  fields.push({ name: 'Actions', value: describeActions(context.actions, caseRecord.duration) });
  if (caseRecord.duration) fields.push({ name: 'Duration', value: formatDuration(caseRecord.duration), inline: true });
  if (caseRecord.points) fields.push({ name: 'Warning points', value: String(caseRecord.points), inline: true });
  fields.push({ name: 'Reason', value: truncate(caseRecord.reason, 1024) });
  if (context.evidence?.content) {
    fields.push({
      name: 'Evidence',
      value: truncate(
        `${context.evidence.authorTag ? `**${context.evidence.authorTag}**: ` : ''}${context.evidence.content}`,
        1024,
      ),
    });
  }
  if (context.notes) fields.push({ name: 'Notes', value: truncate(context.notes, 1024) });

  const logEmbed = embed(t, {
    tone,
    title: `${t.e(ACTION_SLOTS[primaryAction(context.actions)] ?? 'case')} Case #${caseRecord.id} · ${preset?.name ?? 'Punishment'}`,
    fields,
  })
    .setFooter({ text: `User ID ${caseRecord.userId}` })
    .setTimestamp(caseRecord.createdAt);

  const channelId = context.logChannelId ?? preset?.logChannelId ?? null;
  const channel = channelId ? guild.channels.cache.get(channelId) : null;
  if (channel?.isTextBased()) {
    await channel
      .send({ embeds: [logEmbed], allowedMentions: { parse: [] } })
      .catch((error) => console.warn(`[punishments] Could not post in guild ${guild.id}: ${error.message}`));
    return undefined;
  }
  return sendLog(guild, 'moderation', logEmbed);
}

async function escalate(guild, actorMember, target, rule, originCaseId) {
  try {
    const result = await executePunishment(guild, actorMember, target, {
      actions: [rule.action],
      reason: rule.reason,
      durationMs: rule.durationMs ?? null,
      notifyUser: true,
      points: 0,
      notes: `Automatic escalation at ${rule.thresholdPoints} warning point(s), from case #${originCaseId}.`,
      escalationDepth: 1,
    });
    await escalationLog(guild, rule, result, target.user ?? target);
    return { rule, result };
  } catch (error) {
    const failure = { rule, error: error.message };
    await escalationLog(guild, rule, failure, target.user ?? target);
    return failure;
  }
}

// Runs a preset (or a one-off list of actions) on one member. Everything that touches Discord,
// cases, warning points and the mod log happens here, for the context menu, /punish and the
// approval executor alike.
export async function executePunishment(
  guild,
  actorMember,
  targetUserOrMember,
  {
    preset = null,
    actions = null,
    reason = '',
    durationMs = null,
    deleteMessage = false,
    notifyUser = true,
    points = 0,
    evidence = null,
    notes = '',
    channelId = null,
    messageObj = null,
    approverId = null,
    bypassApproval = false,
    logChannelId = null,
    removeRoleIds = [],
    escalationDepth = 0,
  } = {},
) {
  if (!guild) throw new UserError('Pick a server first.');
  if (!actorMember) throw new UserError('You need to be in the server to punish someone.');

  const { member, user } = splitTarget(targetUserOrMember);
  const list = cleanActions(actions ?? preset?.actions ?? ['warn']);
  const duration = durationMs ?? preset?.durationMs ?? null;
  const cleanReason = (reason || preset?.reason || '').trim();
  if (!cleanReason && getGuild(guild.id).moderation.requireReason) {
    throw new UserError('This server requires a reason for moderation actions.');
  }
  const shownReason = cleanReason || 'No reason given';
  const cleanNotes = truncate((notes || '').trim(), 1000);
  // A caller that passes the preset normally leaves points at 0, so the preset's own value wins.
  const awardedPoints = cleanPoints(points || preset?.points || 0);
  const roleIds = cleanIds(removeRoleIds?.length ? removeRoleIds : (preset?.removeRoleIds ?? []), 'Roles to remove', 10);
  const message = messageObj ?? null;
  // Evidence is a snapshot, so it survives the offending message being deleted a moment later.
  const snapshot = evidence && typeof evidence === 'object' ? evidence : captureEvidence(message);

  const needsApprovalNow = !bypassApproval && approvalRequired(guild, actorMember, list, preset);

  const block = checkPunishmentAuthority(guild, actorMember, member, preset, {
    actions: list,
    allowMissingPermissions: needsApprovalNow,
  });
  if (block) throw new UserError(block);

  const removeMessage = deleteMessage || preset?.deleteMessage === true || list.includes('delete_message');
  const targetMessageId = snapshot?.messageId ?? message?.id ?? null;

  if (needsApprovalNow) {
    // The evidence is already saved, so the message can go before anyone reviews the request.
    if (removeMessage && message) await message.delete().catch(() => {});
    const approval = await createApprovalRequest(guild, actorMember, {
      type: 'punishment',
      userId: user.id,
      userTag: user.username,
      actions: list,
      reason: shownReason,
      durationMs: duration,
      presetId: preset?.id ?? null,
      presetName: preset?.name ?? null,
      points: awardedPoints,
      evidence: snapshot,
      notes: cleanNotes || null,
      channelId: channelId ?? snapshot?.channelId ?? null,
      messageId: targetMessageId,
      deleteMessage: removeMessage,
      notifyUser,
      removeRoleIds: roleIds,
      logChannelId: logChannelId ?? preset?.logChannelId ?? null,
      requestedBy: actorMember.id,
    });
    return { status: 'approval_requested', approval, evidence: snapshot };
  }

  const dmed = notifyUser ? await dmTarget(guild, user, list, shownReason, duration) : false;
  const performed = [];
  let deleted = false;

  for (const action of list) {
    if (action === 'warn') {
      performed.push('warn');
      continue;
    }
    if (action === 'delete_message') {
      if (message) {
        await message.delete().catch(() => {});
        deleted = true;
        performed.push('delete_message');
      }
      continue;
    }
    if (action === 'timeout') {
      if (!member) throw new UserError('That user is no longer in the server.');
      await member.timeout(duration, auditReason(actorMember.user, shownReason));
      performed.push('timeout');
      continue;
    }
    if (action === 'kick') {
      if (!member) throw new UserError('That user is no longer in the server.');
      await member.kick(auditReason(actorMember.user, shownReason));
      performed.push('kick');
      continue;
    }
    if (action === 'ban' || action === 'tempban' || action === 'ban_request') {
      // ban_request only reaches this point once an approval has come back.
      markHandled(`${guild.id}:${user.id}:ban`);
      await guild.bans.create(user.id, { reason: auditReason(actorMember.user, shownReason) });
      performed.push(action === 'tempban' ? 'tempban' : 'ban');
      continue;
    }
    if (action === 'remove_roles') {
      const removed = await stripRoles(guild, member, roleIds, actorMember, shownReason);
      if (removed.length) performed.push('remove_roles');
      continue;
    }
  }

  if (removeMessage && !deleted && message) {
    await message.delete().catch(() => {});
    deleted = true;
    performed.push('delete_message');
  }

  const now = Date.now();
  const caseId = (sql('SELECT MAX(id) AS max FROM cases WHERE guild_id = ?').get(guild.id).max ?? 0) + 1;
  const caseRecord = {
    guildId: guild.id,
    id: caseId,
    userId: user.id,
    modId: actorMember.id,
    action: primaryAction(list),
    reason: shownReason,
    duration,
    createdAt: now,
    expiresAt: duration ? now + duration : null,
    points: awardedPoints,
    status: 'active',
    presetId: preset?.id ?? null,
    approverId: approverId ?? null,
  };

  insertCase(caseRecord, {
    approverId: approverId ?? null,
    presetId: preset?.id ?? null,
    evidence: snapshot,
    channelId: channelId ?? snapshot?.channelId ?? null,
    messageId: targetMessageId,
    notes: cleanNotes || null,
  });

  recordCaseHistory(
    guild.id,
    caseId,
    actorMember.user,
    'created',
    null,
    { actions: list, duration, points: awardedPoints, preset: preset?.id ?? null, approvedBy: approverId ?? null },
    cleanNotes || null,
  );

  let escalation = null;
  if (awardedPoints > 0) {
    const config = getEscalationConfig(guild.id);
    addWarningPoints(guild.id, user.id, {
      caseId,
      points: awardedPoints,
      reason: `${preset?.name ?? 'Punishment'}: ${shownReason}`,
      expiryDays: config.pointExpiryDays,
    });
    if (preset?.escalate && config.enabled && escalationDepth === 0) {
      const rule = evaluateEscalation(guild.id, user.id, awardedPoints);
      if (rule) escalation = await escalate(guild, actorMember, member ?? user, rule, caseId);
    }
  }

  await logCase(guild, preset, caseRecord, {
    actions: list,
    evidence: snapshot,
    notes: cleanNotes,
    approverId: approverId ?? null,
    logChannelId,
  });

  return { status: 'executed', caseRecord, escalation, dmed, performed };
}
