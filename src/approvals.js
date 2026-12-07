// Punishment approval workflow and the enhanced moderation case system.
//
// A moderator files a request in `punishment_approvals`; staff approve, deny, ask for more evidence,
// change the punishment or escalate it. Once enough approvals are collected the punishment runs
// through punishments.js and the resulting case number is stored on the request. Every change to a
// case is appended to `case_history`, so a case always shows who did what, when, and why.
//
// The tables are created here only when missing and only ever gain columns, so the module works on
// its own and never fights a schema another module created first. warning_points belongs to
// punishments.js (one row per award), so it is read here but never created.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { initAdvancedDb } from './advanced-db.js';
import { recordAudit } from './audit.js';
import { db, kv, sql } from './db.js';
import { embed, theme } from './theme.js';
import { formatDuration, truncate, UserError } from './util.js';

// ---------------------------------------------------------------------------------------------
// Schema

db.exec(`
  CREATE TABLE IF NOT EXISTS punishment_approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    case_ref TEXT NOT NULL,
    target_id TEXT NOT NULL,
    target_tag TEXT,
    requester_id TEXT NOT NULL,
    requester_tag TEXT,
    preset_id INTEGER,
    punishment_json TEXT NOT NULL,
    reason TEXT NOT NULL,
    evidence_json TEXT,
    notes TEXT NOT NULL DEFAULT '',
    mod_history_json TEXT,
    channel_id TEXT,
    approval_message_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    required_approvals INTEGER NOT NULL DEFAULT 1,
    approvals_json TEXT NOT NULL DEFAULT '[]',
    denials_json TEXT NOT NULL DEFAULT '[]',
    decision_reason TEXT,
    decided_by TEXT,
    decided_by_name TEXT,
    decided_at INTEGER,
    escalated INTEGER NOT NULL DEFAULT 0,
    audit_json TEXT NOT NULL DEFAULT '[]',
    expires_at INTEGER,
    reminded_at INTEGER,
    executed_case_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS case_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    case_id INTEGER NOT NULL,
    actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    note TEXT,
    created_at INTEGER NOT NULL
  );
`);

// Adds any column another module's version of the table is missing. Never drops or rewrites one.
function ensureColumns(table, columns) {
  const existing = new Set(sql(`PRAGMA table_info(${table})`).all().map((column) => column.name));
  for (const [name, definition] of columns) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

ensureColumns('punishment_approvals', [
  ['id', 'INTEGER'],
  ['guild_id', 'TEXT'],
  ['case_ref', 'TEXT'],
  ['target_id', 'TEXT'],
  ['target_tag', 'TEXT'],
  ['requester_id', 'TEXT'],
  ['requester_tag', 'TEXT'],
  ['preset_id', 'INTEGER'],
  ["punishment_json", "TEXT NOT NULL DEFAULT '{}'"],
  ["reason", "TEXT NOT NULL DEFAULT ''"],
  ['evidence_json', 'TEXT'],
  ["notes", "TEXT NOT NULL DEFAULT ''"],
  ['mod_history_json', 'TEXT'],
  ['channel_id', 'TEXT'],
  ['approval_message_id', 'TEXT'],
  ["status", "TEXT NOT NULL DEFAULT 'pending'"],
  ['required_approvals', 'INTEGER NOT NULL DEFAULT 1'],
  ["approvals_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["denials_json", "TEXT NOT NULL DEFAULT '[]'"],
  ['decision_reason', 'TEXT'],
  ['decided_by', 'TEXT'],
  ['decided_by_name', 'TEXT'],
  ['decided_at', 'INTEGER'],
  ['escalated', 'INTEGER NOT NULL DEFAULT 0'],
  ["audit_json", "TEXT NOT NULL DEFAULT '[]'"],
  ['expires_at', 'INTEGER'],
  ['reminded_at', 'INTEGER'],
  ['executed_case_id', 'INTEGER'],
  ['created_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
]);

ensureColumns('case_history', [
  ['id', 'INTEGER'],
  ['guild_id', 'TEXT'],
  ['case_id', 'INTEGER'],
  ["actor_id", "TEXT NOT NULL DEFAULT 'system'"],
  ["actor_name", "TEXT NOT NULL DEFAULT 'System'"],
  ['action', 'TEXT'],
  ['before_json', 'TEXT'],
  ['after_json', 'TEXT'],
  ['note', 'TEXT'],
  ['created_at', 'INTEGER NOT NULL DEFAULT 0'],
]);

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_approvals_guild_status ON punishment_approvals (guild_id, status, id DESC);
  CREATE INDEX IF NOT EXISTS idx_approvals_target ON punishment_approvals (guild_id, target_id, status);
  CREATE INDEX IF NOT EXISTS idx_approvals_ref ON punishment_approvals (guild_id, case_ref);
  CREATE INDEX IF NOT EXISTS idx_case_history_case ON case_history (guild_id, case_id, id);
`);

export const APPROVAL_STATUSES = ['pending', 'evidence_requested', 'executing', 'approved', 'denied', 'expired'];
export const OPEN_STATUSES = new Set(['pending', 'evidence_requested']);

const SERIOUS_ACTIONS = new Set(['ban', 'tempban', 'softban']);
const UNKNOWN_ACTION = 'custom';

const STATUS_META = {
  pending: { label: 'Waiting for approval', tone: 'warning', slot: 'clock' },
  evidence_requested: { label: 'More evidence needed', tone: 'info', slot: 'case' },
  executing: { label: 'Applying the punishment', tone: 'info', slot: 'loading' },
  approved: { label: 'Approved', tone: 'success', slot: 'success' },
  denied: { label: 'Denied', tone: 'error', slot: 'error' },
  expired: { label: 'Expired', tone: 'error', slot: 'timeout' },
};

const PUNISHMENT_LABELS = {
  ban: 'Ban',
  tempban: 'Temporary ban',
  softban: 'Softban',
  ban_request: 'Ban',
  kick: 'Kick',
  timeout: 'Timeout',
  warn: 'Warning',
  delete_message: 'Delete the message',
  remove_roles: 'Remove roles',
  custom: 'Custom punishment',
};

// ---------------------------------------------------------------------------------------------
// Small helpers

const isSnowflake = (value) => typeof value === 'string' && /^\d{17,20}$/.test(value);

function parseJson(text, fallback) {
  if (typeof text !== 'string' || !text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function actorId(actor) {
  return actor?.id ?? actor?.user?.id ?? actor?.userId ?? null;
}

function actorName(actor) {
  const name = actor?.user?.username ?? actor?.username ?? actor?.tag ?? actor?.displayName ?? actor?.name;
  return truncate(String(name ?? 'System'), 100);
}

function mention(id) {
  return isSnowflake(id) ? `<@${id}>` : '**unknown member**';
}

function timestamp(ms) {
  const seconds = Math.floor(Number(ms) / 1000);
  return Number.isFinite(seconds) && seconds > 0 ? `<t:${seconds}:R>` : 'unknown';
}

function primaryAction(actions) {
  return actions.find((action) => action !== 'delete_message' && action !== 'remove_roles') ?? actions[0] ?? UNKNOWN_ACTION;
}

// ---------------------------------------------------------------------------------------------
// Per-server approval config (kept in kv, so it needs no schema change)

const configKey = (guildId) => `approvals:config:${guildId}`;

function defaultConfig() {
  return {
    channelId: null,
    approvalRoles: [],
    requiredApprovals: 1,
    seriousRequiredApprovals: 2,
    expirationHours: 24,
    reminderHours: 6,
    allowSelfApprovalAdmin: false,
    requireApprovalForBan: false,
    requireApprovalForKick: false,
  };
}

function idList(value, max = 25) {
  return (Array.isArray(value) ? value : []).filter(isSnowflake).slice(0, max);
}

function normalizeConfig(raw) {
  const config = defaultConfig();
  if (!raw || typeof raw !== 'object') return config;
  config.channelId = isSnowflake(raw.channelId) ? raw.channelId : null;
  config.approvalRoles = idList(raw.approvalRoles);
  config.requiredApprovals = clampInt(raw.requiredApprovals, 1, 5, config.requiredApprovals);
  config.seriousRequiredApprovals = clampInt(raw.seriousRequiredApprovals, 1, 5, config.seriousRequiredApprovals);
  config.expirationHours = clampInt(raw.expirationHours, 1, 336, config.expirationHours);
  config.reminderHours = clampInt(raw.reminderHours, 0, 168, config.reminderHours);
  for (const key of ['allowSelfApprovalAdmin', 'requireApprovalForBan', 'requireApprovalForKick']) {
    if (typeof raw[key] === 'boolean') config[key] = raw[key];
  }
  return config;
}

export function getApprovalConfig(guildId) {
  return normalizeConfig(kv.get(configKey(guildId)));
}

// Merges a partial change over the saved config. Out-of-range values are clamped, never stored.
export function saveApprovalConfig(guildId, patch = {}) {
  if (!guildId) throw new UserError('Approval settings need a server.');
  const current = getApprovalConfig(guildId);
  const next = normalizeConfig({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
  kv.set(configKey(guildId), next);
  return next;
}

// Whether this server asks for a request before a ban or kick. Callers use it to decide the flow.
export function needsApproval(guildId, action) {
  const config = getApprovalConfig(guildId);
  const name = String(action ?? '').toLowerCase();
  if (SERIOUS_ACTIONS.has(name)) return config.requireApprovalForBan;
  if (name === 'kick') return config.requireApprovalForKick;
  return false;
}

// ---------------------------------------------------------------------------------------------
// Who may act

function permissionsOf(member) {
  const raw = member?.permissions;
  if (raw && typeof raw.has === 'function') return raw;
  if (raw === undefined || raw === null) return null;
  try {
    return new PermissionsBitField(raw);
  } catch {
    return null;
  }
}

function roleIdsOf(member) {
  const roles = member?.roles;
  if (roles?.cache) return [...roles.cache.keys()];
  if (Array.isArray(roles)) return roles;
  return [];
}

// Approvers are administrators, members with Manage Server, or holders of an approval role.
// Approving your own request is refused unless the server allows it and you are an administrator
// (or the server owner).
export function canApproveRequest(member, config, request) {
  const settings = config && typeof config === 'object' ? normalizeConfig(config) : getApprovalConfig(member?.guild?.id);
  const permissions = permissionsOf(member);
  if (!member?.id || !permissions) {
    return { allowed: false, reason: 'Only staff in the server can review approval requests.' };
  }
  if (member.user?.bot) return { allowed: false, reason: "Bots can't review approval requests." };

  const isAdmin = permissions.has(P.Administrator);
  const canManage = isAdmin || permissions.has(P.ManageGuild);
  const hasRole = roleIdsOf(member).some((id) => settings.approvalRoles.includes(id));
  if (!canManage && !hasRole) {
    return {
      allowed: false,
      reason: 'You need Manage Server, Administrator, or one of the approval roles to review this request.',
    };
  }

  const requesterId = request?.requesterId ?? request?.requester_id ?? null;
  if (requesterId && requesterId === member.id) {
    const isOwner = member.guild?.ownerId === member.id;
    if (!(settings.allowSelfApprovalAdmin && (isAdmin || isOwner))) {
      return { allowed: false, reason: "You can't approve your own punishment request. Ask another moderator to review it." };
    }
  }

  return { allowed: true, reason: null };
}

// ---------------------------------------------------------------------------------------------
// Requests

function approvalRow(guildId, id) {
  const text = String(id ?? '').trim();
  const numeric = Number.parseInt(text, 10);
  if (Number.isInteger(numeric) && String(numeric) === text) {
    return sql('SELECT * FROM punishment_approvals WHERE guild_id = ? AND id = ?').get(guildId, numeric);
  }
  return sql('SELECT * FROM punishment_approvals WHERE guild_id = ? AND case_ref = ?').get(guildId, text);
}

function mapApproval(row) {
  if (!row) return null;
  const punishment = parseJson(row.punishment_json, {});
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    caseRef: row.case_ref,
    targetId: row.target_id,
    targetName: row.target_tag,
    requesterId: row.requester_id,
    requesterName: row.requester_tag,
    preset: punishment.presetName ?? null,
    punishment,
    reason: row.reason,
    evidence: parseJson(row.evidence_json, null),
    notes: row.notes ?? '',
    history: parseJson(row.mod_history_json, null),
    trail: parseJson(row.audit_json, []),
    status: row.status,
    requiredApprovals: Number(row.required_approvals) || 1,
    approvals: parseJson(row.approvals_json, []),
    decisionReason: row.decision_reason,
    decidedBy: row.decided_by,
    decidedByName: row.decided_by_name,
    decidedAt: row.decided_at ? Number(row.decided_at) : null,
    executedCaseId: row.executed_case_id ? Number(row.executed_case_id) : null,
    escalated: Boolean(row.escalated),
    reminderSent: Boolean(row.reminded_at),
    channelId: row.channel_id,
    messageId: row.approval_message_id ?? row.message_id ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: row.expires_at ? Number(row.expires_at) : null,
    // Both namings, since approvers may be handed either one.
    requester_id: row.requester_id,
  };
}

function nextApprovalId() {
  const row = sql('SELECT MAX(id) AS max FROM punishment_approvals').get();
  return (Number(row?.max) || 0) + 1;
}

function nextCaseRef(guildId) {
  const row = sql(
    'SELECT MAX(CAST(SUBSTR(case_ref, 5) AS INTEGER)) AS max FROM punishment_approvals WHERE guild_id = ?',
  ).get(guildId);
  let sequence = (Number(row?.max) || 0) + 1;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const ref = `REQ-${String(sequence).padStart(4, '0')}`;
    const taken = sql('SELECT 1 AS found FROM punishment_approvals WHERE guild_id = ? AND case_ref = ?').get(guildId, ref);
    if (!taken) return ref;
    sequence += 1;
  }
  return `REQ-${Date.now()}`;
}

// Accepts both shapes in use: { action, duration, deleteMessages } and punishments.js's
// { actions, durationMs, deleteMessage, points, ... }.
function normalizePunishment(input, preset = null) {
  const source = input && typeof input === 'object' ? input : {};
  const rawActions = Array.isArray(source.actions)
    ? source.actions
    : source.action
      ? [source.action]
      : preset?.actions ?? null;
  const actions = (Array.isArray(rawActions) ? rawActions : [])
    .map((action) => String(action ?? '').toLowerCase().slice(0, 20))
    .filter(Boolean);
  if (!actions.length) actions.push(UNKNOWN_ACTION);

  const durationMs = Number(source.durationMs ?? source.duration);
  const points = Number(source.points);
  const presetId = Number(source.presetId);
  const removeRoleIds = Array.isArray(source.removeRoleIds)
    ? source.removeRoleIds.filter(isSnowflake).slice(0, 10)
    : [];

  return {
    action: primaryAction(actions),
    actions,
    durationMs: Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs) : null,
    duration: Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs) : null,
    deleteMessage: Boolean(source.deleteMessage ?? source.deleteMessages),
    deleteMessages: source.deleteMessage === true || source.deleteMessages === true,
    notifyUser: source.notifyUser !== false,
    points: Number.isFinite(points) && points > 0 ? Math.min(Math.round(points), 100) : 0,
    presetId: Number.isInteger(presetId) && presetId > 0 ? presetId : null,
    presetName: typeof source.presetName === 'string' && source.presetName.trim() ? truncate(source.presetName.trim(), 100) : null,
    removeRoleIds,
    logChannelId: isSnowflake(source.logChannelId) ? source.logChannelId : null,
    channelId: isSnowflake(source.channelId) ? source.channelId : null,
    messageId: isSnowflake(source.messageId) ? source.messageId : null,
    note: typeof source.note === 'string' ? truncate(source.note, 500) : null,
  };
}

export function punishmentLabel(punishment, preset = null) {
  const actions = Array.isArray(punishment?.actions) && punishment.actions.length
    ? punishment.actions
    : [punishment?.action ?? preset ?? UNKNOWN_ACTION];
  const labels = actions.map((action) => {
    const name = String(action ?? '').toLowerCase();
    return PUNISHMENT_LABELS[name] ?? truncate(String(action ?? ''), 40);
  });
  const durationMs = Number(punishment?.durationMs ?? punishment?.duration);
  const text = labels.join(' + ');
  return Number.isFinite(durationMs) && durationMs > 0 ? `${text} for ${formatDuration(durationMs)}` : text;
}

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function normalizeEvidence(evidence) {
  if (!evidence) return null;
  if (typeof evidence === 'string') {
    const content = evidence.trim();
    return content ? { content: truncate(content, 1800), attachments: [] } : null;
  }
  if (typeof evidence !== 'object') return null;

  const attachments = evidence.attachments;
  const list = Array.isArray(attachments)
    ? attachments
    : attachments && typeof attachments[Symbol.iterator] === 'function'
      ? [...attachments]
      : [];

  const out = {
    content: typeof evidence.content === 'string' && evidence.content.trim() ? truncate(evidence.content.trim(), 1800) : null,
    messageId: evidence.messageId ?? evidence.id ?? null,
    channelId: evidence.channelId ?? evidence.channel_id ?? null,
    channelName: evidence.channelName ?? null,
    authorTag: evidence.authorTag ?? evidence.author ?? null,
    createdAt: Number(evidence.createdAt ?? evidence.createdTimestamp) || null,
    jumpUrl: evidence.jumpUrl ?? evidence.url ?? null,
    attachments: list
      .slice(0, 5)
      .map((attachment) => ({
        name: truncate(String(attachment?.name ?? 'file'), 60),
        url: attachment?.url ?? attachment?.proxyURL ?? null,
        size: Number(attachment?.size) || null,
      }))
      .filter((attachment) => isHttpUrl(attachment.url)),
  };
  if (!out.content && !out.messageId && !out.jumpUrl && !out.attachments.length) return null;
  return out;
}

// Warning points are one row per award (punishments.js owns that table), so this sums the live ones.
function activeWarningPoints(guildId, userId) {
  try {
    return Number(
      sql('SELECT COALESCE(SUM(points), 0) AS points FROM warning_points WHERE guild_id = ? AND user_id = ? AND revoked = 0')
        .get(guildId, userId)?.points,
    ) || 0;
  } catch {
    return 0;
  }
}

// A compact summary of the target's previous moderation history, shown on the request.
function snapshotHistory(guildId, userId) {
  const rows = sql(
    'SELECT id, action, reason, active, created_at FROM cases WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT 10',
  ).all(guildId, userId);
  const counts = sql(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN action = 'warn' AND active = 1 THEN 1 ELSE 0 END), 0) AS warnings,
            COALESCE(SUM(CASE WHEN action = 'ban' AND active = 1 THEN 1 ELSE 0 END), 0) AS bans,
            COALESCE(SUM(CASE WHEN action = 'kick' THEN 1 ELSE 0 END), 0) AS kicks,
            COALESCE(SUM(CASE WHEN action = 'timeout' THEN 1 ELSE 0 END), 0) AS timeouts
       FROM cases WHERE guild_id = ? AND user_id = ?`,
  ).get(guildId, userId);
  return {
    total: Number(counts?.total) || 0,
    warnings: Number(counts?.warnings) || 0,
    bans: Number(counts?.bans) || 0,
    kicks: Number(counts?.kicks) || 0,
    timeouts: Number(counts?.timeouts) || 0,
    points: activeWarningPoints(guildId, userId),
    recent: rows.map((row) => ({
      id: Number(row.id),
      action: row.action,
      reason: row.reason,
      active: Boolean(row.active),
      createdAt: Number(row.created_at),
    })),
  };
}

// Creates the request, snapshots the accused member's history and posts it for review.
// Returns the stored request. Throws a UserError while a request for this member is still open.
//
// Two input shapes are accepted, because punishments.js calls this too:
//   { targetUser, targetMember, preset, punishment: {...}, reason, evidence, notes }
//   { userId, userTag, actions, durationMs, presetId, presetName, evidence, notes, points, ... }
export async function createApprovalRequest(guild, actorMember, options = {}) {
  if (!guild?.id) throw new UserError('Approval requests only work in a server.');
  const requesterId = actorId(actorMember);
  if (!requesterId) throw new UserError('An approval request needs the moderator who made it.');

  const settings = options && typeof options === 'object' ? options : {};
  const targetId = settings.targetUser?.id ?? settings.targetMember?.id ?? settings.userId ?? settings.user_id ?? null;
  if (!isSnowflake(targetId)) throw new UserError('Pick the member this punishment is about.');

  const targetTag = String(
    settings.targetUser?.username ?? settings.targetMember?.user?.username ?? settings.userTag ?? settings.userName ?? targetId,
  ).slice(0, 100);

  const config = getApprovalConfig(guild.id);
  const existing = sql(
    `SELECT id, case_ref, status FROM punishment_approvals
      WHERE guild_id = ? AND target_id = ? AND status IN ('pending', 'evidence_requested')
      ORDER BY id LIMIT 1`,
  ).get(guild.id, targetId);
  if (existing) {
    const why = existing.status === 'evidence_requested' ? 'waiting for more evidence' : 'still waiting for approval';
    throw new UserError(
      `Request ${existing.case_ref} for ${mention(targetId)} is ${why}. Finish that one before starting another.`,
    );
  }

  // punishments.js sends the punishment as actions/durationMs; older callers send one object.
  const punishmentInput = settings.punishment ?? settings;
  const presetValue = settings.preset ?? null;
  const presetObject = presetValue && typeof presetValue === 'object' ? presetValue : null;
  const presetName = typeof presetValue === 'string' ? presetValue : settings.presetName ?? null;
  const normalized = normalizePunishment(punishmentInput, presetObject ?? (typeof presetValue === 'string' ? { actions: [presetValue] } : null));
  if (typeof presetValue === 'string' && normalized.actions.length === 1 && normalized.actions[0] === UNKNOWN_ACTION) {
    normalized.actions = [presetValue.toLowerCase().slice(0, 20)];
    normalized.action = normalized.actions[0];
  }
  if (presetName && !normalized.presetName) normalized.presetName = truncate(String(presetName), 100);

  const isSerious = normalized.actions.some((action) => SERIOUS_ACTIONS.has(action));
  const baseRequired = clampInt(config.requiredApprovals, 1, 5, 1);
  const requiredApprovals = isSerious
    ? Math.min(5, Math.max(baseRequired, clampInt(config.seriousRequiredApprovals, 1, 5, 2)))
    : baseRequired;

  const reasonText = typeof settings.reason === 'string' && settings.reason.trim() ? truncate(settings.reason.trim(), 1000) : '';
  const notesText = typeof settings.notes === 'string' && settings.notes.trim() ? truncate(settings.notes.trim(), 2000) : '';
  const now = Date.now();
  const caseRef = nextCaseRef(guild.id);
  const approvalId = nextApprovalId();
  const expiresAt = now + clampInt(config.expirationHours, 1, 336, 24) * 3_600_000;
  const approvalChannelId = isSnowflake(settings.approvalChannelId)
    ? settings.approvalChannelId
    : settings.targetUser || settings.targetMember
      ? isSnowflake(settings.channelId) ? settings.channelId : config.channelId
      : config.channelId;

  sql(
    `INSERT INTO punishment_approvals
       (id, guild_id, case_ref, target_id, target_tag, requester_id, requester_tag, preset_id, punishment_json,
        reason, evidence_json, notes, mod_history_json, status, required_approvals, approvals_json,
        audit_json, channel_id, created_at, updated_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, '[]', '[]', ?, ?, ?, ?)`,
  ).run(
    approvalId,
    guild.id,
    caseRef,
    targetId,
    targetTag,
    requesterId,
    actorName(actorMember),
    normalized.presetId,
    JSON.stringify(normalized),
    reasonText,
    JSON.stringify(normalizeEvidence(settings.evidence)),
    notesText,
    JSON.stringify(snapshotHistory(guild.id, targetId)),
    requiredApprovals,
    null,
    now,
    now,
    expiresAt,
  );

  let request = mapApproval(approvalRow(guild.id, approvalId));
  if (approvalChannelId) {
    const channel = guild.channels.resolve(approvalChannelId) ?? (await guild.channels.fetch(approvalChannelId).catch(() => null));
    if (!channel?.isTextBased()) {
      throw new UserError(
        `Request ${caseRef} was saved, but <#${approvalChannelId}> isn't a text channel I can post in. Fix the approval channel and an admin can finish this request from the dashboard.`,
      );
    }
    try {
      const message = await channel.send(buildApprovalMessage(request));
      sql(
        'UPDATE punishment_approvals SET channel_id = ?, approval_message_id = ?, updated_at = ? WHERE guild_id = ? AND id = ?',
      ).run(channel.id, message.id, Date.now(), guild.id, approvalId);
      request = mapApproval(approvalRow(guild.id, approvalId));
    } catch (error) {
      console.warn(`[approvals] Could not post ${caseRef} in ${guild.id}:`, error?.message ?? error);
      throw new UserError(
        `Request ${caseRef} was saved, but I couldn't post it in <#${channel.id}>. Check my permissions there, then an admin can finish it from the dashboard.`,
      );
    }
  }
  return request;
}

export function getApproval(guildId, id) {
  return mapApproval(approvalRow(guildId, id));
}

export function listApprovals(guildId, { status = 'all', targetId = null, requesterId = null, limit = 25, offset = 0 } = {}) {
  const where = ['guild_id = ?'];
  const params = [guildId];
  if (status && status !== 'all') {
    const statuses = (Array.isArray(status) ? status : [status]).filter((value) => APPROVAL_STATUSES.includes(value));
    if (statuses.length) {
      where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
  }
  if (isSnowflake(targetId)) {
    where.push('target_id = ?');
    params.push(targetId);
  }
  if (isSnowflake(requesterId)) {
    where.push('requester_id = ?');
    params.push(requesterId);
  }
  const clause = where.join(' AND ');
  const safeLimit = clampInt(limit, 1, 100, 25);
  const safeOffset = clampInt(offset, 0, 100_000, 0);
  const total = Number(sql(`SELECT COUNT(*) AS count FROM punishment_approvals WHERE ${clause}`).get(...params)?.count) || 0;
  const rows = sql(`SELECT * FROM punishment_approvals WHERE ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`).all(
    ...params,
    safeLimit,
    safeOffset,
  );
  return { approvals: rows.map(mapApproval), total, limit: safeLimit, offset: safeOffset };
}

// ---------------------------------------------------------------------------------------------
// The approval message

function historyText(snapshot) {
  if (!snapshot) return 'No previous moderation history.';
  const parts = [`${snapshot.total} previous case${snapshot.total === 1 ? '' : 's'}`];
  if (snapshot.bans) parts.push(`${snapshot.bans} active ban${snapshot.bans === 1 ? '' : 's'}`);
  if (snapshot.warnings) parts.push(`${snapshot.warnings} active warning${snapshot.warnings === 1 ? '' : 's'}`);
  if (snapshot.kicks) parts.push(`${snapshot.kicks} kick${snapshot.kicks === 1 ? '' : 's'}`);
  if (snapshot.timeouts) parts.push(`${snapshot.timeouts} timeout${snapshot.timeouts === 1 ? '' : 's'}`);
  if (snapshot.points) parts.push(`${snapshot.points} warning point${snapshot.points === 1 ? '' : 's'}`);
  const recent = (snapshot.recent ?? []).slice(0, 5).map(
    (entry) =>
      `#${entry.id} ${entry.action}${entry.active ? '' : ' (removed)'} — ${truncate(entry.reason || 'No reason given', 70)} · ${timestamp(entry.createdAt)}`,
  );
  return [parts.join(' · '), ...recent].join('\n');
}

function evidenceText(evidence) {
  if (!evidence) return 'No message was attached.';
  const lines = [];
  if (evidence.content) {
    lines.push(`${evidence.authorTag ? `**${truncate(String(evidence.authorTag), 60)}**: ` : ''}${truncate(evidence.content, 900)}`);
  }
  const ids = [];
  if (evidence.channelId) ids.push(`Channel <#${evidence.channelId}>`);
  if (evidence.messageId) ids.push(`Message ${evidence.messageId}`);
  if (ids.length) lines.push(ids.join(' · '));
  if (evidence.jumpUrl) lines.push(`[Jump to the message](${evidence.jumpUrl})`);
  return lines.join('\n') || 'No message was attached.';
}

function attachmentsText(evidence) {
  const attachments = evidence?.attachments ?? [];
  if (!attachments.length) return null;
  return attachments
    .map((attachment, index) => `[${truncate(attachment.name || `Attachment ${index + 1}`, 50)}](${attachment.url})`)
    .join('\n');
}

function approvalsText(request) {
  const required = clampInt(request.requiredApprovals, 1, 5, 1);
  const approvals = Array.isArray(request.approvals) ? request.approvals : [];
  const head = `${approvals.length} of ${required} approval${required === 1 ? '' : 's'}`;
  const names = approvals.map((entry) => `${mention(entry.userId)}${entry.reason ? ` — ${truncate(entry.reason, 80)}` : ''}`);
  return [head, ...names].join('\n');
}

function trailText(trail) {
  const entries = Array.isArray(trail) ? trail.slice(-5) : [];
  if (!entries.length) return null;
  return entries
    .map((entry) => `${truncate(entry.actor ?? 'Someone', 40)} ${truncate(entry.action ?? 'updated', 40)} · ${timestamp(entry.at)}${entry.note ? ` — ${truncate(entry.note, 120)}` : ''}`)
    .join('\n');
}

// The request as a message: every button is present and disabled once the request is settled.
export function buildApprovalMessage(request) {
  const t = theme(request.guildId);
  const meta = STATUS_META[request.status] ?? STATUS_META.pending;
  const punishment = request.punishment ?? {};
  const evidence = request.evidence ?? null;
  const attachments = attachmentsText(evidence);

  const fields = [
    {
      name: 'Accused member',
      value: `${mention(request.targetId)}\n${truncate(request.targetName || request.targetId || 'unknown', 80)}`,
      inline: true,
    },
    { name: 'Requested by', value: `${mention(request.requesterId)}\n${truncate(request.requesterName || 'unknown moderator', 80)}`, inline: true },
    { name: 'Requested punishment', value: truncate(punishmentLabel(punishment, request.preset), 200), inline: true },
    { name: 'Reason', value: truncate(request.reason || 'No reason given', 1000) },
    { name: 'Original message', value: evidenceText(evidence) },
  ];
  if (attachments) fields.push({ name: 'Attachments', value: attachments });
  fields.push({ name: 'Previous moderation history', value: truncate(historyText(request.history), 1000) });
  if (request.notes) fields.push({ name: 'Extra notes', value: truncate(request.notes, 1000) });
  const trail = trailText(request.trail);
  if (trail) fields.push({ name: 'Review trail', value: truncate(trail, 1000) });
  fields.push({ name: 'Approvals', value: truncate(approvalsText(request), 1000) });

  if (evidence?.messageId || punishment.presetName) {
    const ids = [`Channel ${evidence?.channelId ?? 'unknown'}`, `Message ${evidence?.messageId ?? 'unknown'}`];
    if (punishment.presetName) ids.push(`Preset ${truncate(punishment.presetName, 60)}`);
    fields.push({ name: 'Evidence IDs', value: ids.join(' · ') });
  }

  const details = [
    `${meta.label} · Request ${request.caseRef}`,
    `Filed ${timestamp(request.createdAt)} by ${truncate(request.requesterName || 'a moderator', 60)}`,
  ];
  if (request.escalated) details.push('Flagged for higher staff review.');
  if (OPEN_STATUSES.has(request.status) && request.expiresAt) details.push(`Expires ${timestamp(request.expiresAt)}`);
  if (request.decisionReason) details.push(`Decision: ${truncate(request.decisionReason, 400)}`);
  if (request.executedCaseId) details.push(`Applied as case #${request.executedCaseId}.`);

  const builder = embed(t, {
    tone: meta.tone,
    title: `${t.e(meta.slot)} ${meta.label} · ${request.caseRef}`,
    text: details.join('\n'),
    fields,
  })
    .setFooter({ text: `${t.brand.footer} · ${request.caseRef}` })
    .setTimestamp(request.createdAt);

  const settled = !OPEN_STATUSES.has(request.status);
  const button = (id, label, style) => new ButtonBuilder()
    .setCustomId(`appr:${id}:${request.id}`)
    .setLabel(label)
    .setStyle(style)
    .setDisabled(settled);

  const row = new ActionRowBuilder().addComponents(
    button('approve', 'Approve', ButtonStyle.Success),
    button('deny', 'Deny', ButtonStyle.Danger),
    button('evidence', 'Request more evidence', ButtonStyle.Secondary),
    button('modify', 'Modify punishment', ButtonStyle.Secondary),
    button('escalate', 'Escalate', ButtonStyle.Secondary),
  );

  return { embeds: [builder], components: [row], allowedMentions: { parse: [] } };
}

async function refreshApprovalMessage(guild, request) {
  if (!guild || !request?.channelId || !request?.messageId) return false;
  try {
    const channel = guild.channels.resolve(request.channelId) ?? (await guild.channels.fetch(request.channelId).catch(() => null));
    if (!channel?.isTextBased()) return false;
    const message = await channel.messages.fetch(request.messageId).catch(() => null);
    if (!message) return false;
    await message.edit(buildApprovalMessage(request));
    return true;
  } catch (error) {
    console.warn(`[approvals] Could not update the message for ${request.caseRef}:`, error?.message ?? error);
    return false;
  }
}

async function dmUser(client, userId, payload) {
  if (!client || !userId) return false;
  try {
    const user = await client.users.fetch(userId);
    if (!user || user.bot) return false;
    await user.send(payload);
    return true;
  } catch {
    return false;
  }
}

function requestLink(request) {
  if (!request.channelId || !request.messageId) return null;
  return `https://discord.com/channels/${request.guildId}/${request.channelId}/${request.messageId}`;
}

function appendTrail(request, actor, action, note = null) {
  const trail = Array.isArray(request.trail) ? [...request.trail] : [];
  trail.push({ at: Date.now(), actor: truncate(actor?.name ?? actorName(actor), 60), action, note: note ? truncate(note, 300) : null });
  return JSON.stringify(trail.slice(-50));
}

// ---------------------------------------------------------------------------------------------
// Running the punishment

function extractCaseId(result) {
  const direct = result?.caseRecord?.id ?? result?.caseId ?? result?.case?.id ?? result?.record?.id ?? result?.case_id;
  return Number.isInteger(Number(direct)) && Number(direct) > 0 ? Number(direct) : null;
}

// Runs the stored punishment through punishments.js. The import is lazy so the two modules never
// depend on each other at load time.
async function executeApprovedPunishment(guild, request, actorMember) {
  let module;
  try {
    await import('./advanced-db.js').catch(() => {});
    module = await import('./punishments.js');
  } catch (error) {
    console.error('[approvals] the punishment module could not be loaded:', error?.message ?? error);
    throw new UserError(
      `Request ${request.caseRef} is approved, but the punishment module is unavailable. Ask an admin to apply it by hand.`,
    );
  }
  const execute = module?.executePunishment;
  if (typeof execute !== 'function') {
    throw new UserError(
      `Request ${request.caseRef} is approved, but no punishment executor is available. Ask an admin to apply it by hand.`,
    );
  }

  const punishment = request.punishment ?? {};
  const member = await guild.members.fetch(request.targetId).catch(() => null);
  const user =
    member?.user ??
    (await guild.client.users.fetch(request.targetId).catch(() => null)) ?? {
      id: request.targetId,
      username: request.targetName || request.targetId,
      bot: false,
    };

  const result = await execute(guild, actorMember, member ?? user, {
    actions: Array.isArray(punishment.actions) && punishment.actions.length ? punishment.actions : [punishment.action ?? 'warn'],
    reason: request.reason ?? '',
    durationMs: punishment.durationMs ?? punishment.duration ?? null,
    deleteMessage: Boolean(punishment.deleteMessage),
    notifyUser: punishment.notifyUser !== false,
    points: Number(punishment.points) || 0,
    evidence: request.evidence ?? null,
    notes: request.notes ?? '',
    channelId: punishment.channelId ?? request.evidence?.channelId ?? null,
    logChannelId: punishment.logChannelId ?? null,
    removeRoleIds: Array.isArray(punishment.removeRoleIds) ? punishment.removeRoleIds : [],
    approverId: actorMember.id,
    bypassApproval: true,
  });

  let caseId = extractCaseId(result);
  if (!caseId) {
    const row = sql('SELECT MAX(id) AS max FROM cases WHERE guild_id = ? AND user_id = ?').get(guild.id, request.targetId);
    const latest = Number(row?.max);
    caseId = Number.isInteger(latest) && latest > 0 ? latest : null;
  }
  return { result, caseId };
}

// ---------------------------------------------------------------------------------------------
// Acting on a request

// Actions are queued per request, so two clicks (or a click and a dashboard call) never run the
// punishment twice: each one waits, then re-reads the row and sees the settled status.
const inFlight = new Map();

function queueAction(key, task) {
  const previous = inFlight.get(key) ?? Promise.resolve();
  const current = previous.then(task, task);
  const guard = current.then(() => {}, () => {});
  inFlight.set(key, guard);
  guard.then(() => {
    if (inFlight.get(key) === guard) inFlight.delete(key);
  });
  return current;
}

export async function actOnApproval(guild, actorMember, approvalId, options = {}) {
  if (!guild?.id) throw new UserError('Approval actions only work in a server.');
  const action = String(options?.action ?? '').toLowerCase();
  if (!['approve', 'deny', 'request_evidence', 'modify', 'escalate'].includes(action)) {
    throw new UserError('Unknown approval action.');
  }
  if (!actorId(actorMember)) throw new UserError('Only staff in the server can act on approval requests.');

  const key = `${guild.id}:${approvalId}`;
  return queueAction(key, () => performApprovalAction(guild, actorMember, approvalId, action, options));
}

async function performApprovalAction(guild, actorMember, approvalId, action, options) {
  const config = getApprovalConfig(guild.id);
  const row = approvalRow(guild.id, approvalId);
  if (!row) throw new UserError('That approval request no longer exists.');
  const request = mapApproval(row);
  if (!OPEN_STATUSES.has(request.status)) {
    const meta = STATUS_META[request.status];
    throw new UserError(`Request ${request.caseRef} is already ${(meta?.label ?? request.status).toLowerCase()}.`);
  }

  const check = canApproveRequest(actorMember, config, request);
  if (!check.allowed) throw new UserError(check.reason);

  const actor = { id: actorId(actorMember), name: actorName(actorMember) };
  const note = typeof options.reason === 'string' && options.reason.trim() ? truncate(options.reason.trim(), 500) : null;
  const now = Date.now();

  if (action === 'approve') return approveRequest(guild, actorMember, request, { actor, note, now });
  if (action === 'deny') return denyRequest(guild, request, { actor, note, now });
  if (action === 'request_evidence') return requestEvidence(guild, request, { actor, note, now });
  if (action === 'modify') return modifyRequest(guild, request, { actor, note, now, modifiedPunishment: options.modifiedPunishment });
  return escalateRequest(guild, request, { actor, note, now, escalateCount: options.escalateCount });
}

async function approveRequest(guild, actorMember, request, { actor, note, now }) {
  if (request.approvals.some((entry) => entry.userId === actor.id)) {
    throw new UserError(`You already approved ${request.caseRef}. It needs another moderator to reach ${request.requiredApprovals}.`);
  }

  const approvals = [...request.approvals, { userId: actor.id, username: actor.name, at: now, reason: note }];
  const required = clampInt(request.requiredApprovals, 1, 5, 1);

  if (approvals.length < required) {
    const saved = sql(
      `UPDATE punishment_approvals SET approvals_json = ?, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status IN ('pending', 'evidence_requested')`,
    ).run(JSON.stringify(approvals), now, guild.id, request.id);
    if (!Number(saved.changes)) throw new UserError(`Request ${request.caseRef} was handled by someone else just now.`);
    const updated = getApproval(guild.id, request.id);
    await refreshApprovalMessage(guild, updated);
    return { action: 'approve', finalised: false, requiredApprovals: required, request: updated };
  }

  // Claim the request before running anything, so it can only ever be applied once.
  const claimed = sql(
    `UPDATE punishment_approvals SET status = 'executing', approvals_json = ?, updated_at = ?
      WHERE guild_id = ? AND id = ? AND status IN ('pending', 'evidence_requested')`,
  ).run(JSON.stringify(approvals), now, guild.id, request.id);
  if (!Number(claimed.changes)) throw new UserError(`Request ${request.caseRef} was handled by someone else just now.`);
  await refreshApprovalMessage(guild, getApproval(guild.id, request.id));

  let caseId;
  try {
    const outcome = await executeApprovedPunishment(guild, request, actorMember);
    caseId = outcome.caseId;
  } catch (error) {
    // Hand the request back untouched, without this approval, so it can be retried or denied.
    sql(
      `UPDATE punishment_approvals SET status = ?, approvals_json = ?, updated_at = ?
        WHERE guild_id = ? AND id = ? AND status = 'executing'`,
    ).run(request.status, JSON.stringify(request.approvals), Date.now(), guild.id, request.id);
    await refreshApprovalMessage(guild, getApproval(guild.id, request.id));
    if (error instanceof UserError) throw error;
    console.error(`[approvals] ${request.caseRef} failed to execute:`, error);
    throw new UserError(`Request ${request.caseRef} could not be applied: ${truncate(error?.message ?? 'unknown error', 200)}`);
  }

  sql(
    `UPDATE punishment_approvals
        SET status = 'approved', decided_by = ?, decided_by_name = ?, decided_at = ?,
            executed_case_id = ?, audit_json = ?, updated_at = ?
      WHERE guild_id = ? AND id = ?`,
  ).run(
    actor.id,
    actor.name,
    now,
    caseId,
    appendTrail(request, actor, 'approved', caseId ? `Applied as case #${caseId}.` : 'Applied.'),
    Date.now(),
    guild.id,
    request.id,
  );

  const updated = getApproval(guild.id, request.id);
  if (caseId) {
    recordCaseHistory(
      guild.id,
      caseId,
      actorMember,
      'approval',
      { request: request.caseRef, status: request.status },
      { status: 'approved', executedCaseId: caseId, approvals: updated.approvals },
      `Request ${request.caseRef} was approved by ${actor.name} and applied.`,
    );
  }
  await refreshApprovalMessage(guild, updated);

  const t = theme(guild.id);
  const link = requestLink(request);
  await dmUser(guild.client, request.requesterId, {
    embeds: [
      embed(t, {
        tone: 'success',
        text: `${t.e('success')} Your request ${request.caseRef} for ${mention(request.targetId)} was approved${caseId ? ` and applied as case #${caseId}` : ''}.`,
        fields: link ? [{ name: 'Request', value: `[Open the request](${link})` }] : undefined,
      }),
    ],
  });

  return { action: 'approve', finalised: true, requiredApprovals: required, caseId, request: updated };
}

async function denyRequest(guild, request, { actor, note, now }) {
  const reason = note ?? 'No reason given';
  const saved = sql(
    `UPDATE punishment_approvals
        SET status = 'denied', decision_reason = ?, decided_by = ?, decided_by_name = ?, decided_at = ?,
            audit_json = ?, updated_at = ?
      WHERE guild_id = ? AND id = ? AND status IN ('pending', 'evidence_requested')`,
  ).run(reason, actor.id, actor.name, now, appendTrail(request, actor, 'denied', reason), now, guild.id, request.id);
  if (!Number(saved.changes)) throw new UserError(`Request ${request.caseRef} was handled by someone else just now.`);

  const updated = getApproval(guild.id, request.id);
  await refreshApprovalMessage(guild, updated);

  const t = theme(guild.id);
  await dmUser(guild.client, request.requesterId, {
    embeds: [
      embed(t, {
        tone: 'error',
        title: `${t.e('error')} Request ${request.caseRef} was denied`,
        text: `Your punishment request for ${mention(request.targetId)} was denied by ${actor.name}.`,
        fields: [{ name: 'Reason', value: truncate(reason, 1000) }],
      }),
    ],
  });

  return { action: 'deny', finalised: true, request: updated };
}

async function requestEvidence(guild, request, { actor, note, now }) {
  if (request.status !== 'pending') throw new UserError(`Request ${request.caseRef} is already waiting for evidence.`);
  if (!note) throw new UserError('Write what evidence you need from the requesting moderator.');

  const saved = sql(
    `UPDATE punishment_approvals
        SET status = 'evidence_requested', decision_reason = ?, audit_json = ?, updated_at = ?
      WHERE guild_id = ? AND id = ? AND status = 'pending'`,
  ).run(note, appendTrail(request, actor, 'asked for evidence', note), now, guild.id, request.id);
  if (!Number(saved.changes)) throw new UserError(`Request ${request.caseRef} was handled by someone else just now.`);

  const updated = getApproval(guild.id, request.id);
  await refreshApprovalMessage(guild, updated);

  const t = theme(guild.id);
  const link = requestLink(request);
  await dmUser(guild.client, request.requesterId, {
    embeds: [
      embed(t, {
        tone: 'info',
        title: `${t.e('case')} More evidence needed for ${request.caseRef}`,
        text: `${actor.name} asked for more evidence before your punishment request for ${mention(request.targetId)} can be reviewed.`,
        fields: [
          { name: 'What they asked for', value: truncate(note, 1000) },
          ...(link ? [{ name: 'Request', value: `[Open the request](${link})` }] : []),
        ],
      }),
    ],
  });

  return { action: 'request_evidence', finalised: false, request: updated };
}

async function modifyRequest(guild, request, { actor, note, now, modifiedPunishment }) {
  const source = modifiedPunishment && typeof modifiedPunishment === 'object' ? modifiedPunishment : null;
  if (!source && !note) throw new UserError('Change the punishment or write a note about what should change.');

  const before = request.punishment ?? {};
  const merged = source ? { ...before, ...source } : before;
  if (source && source.action && !source.actions) merged.actions = [source.action];
  if (source && source.duration !== undefined && source.durationMs === undefined) merged.durationMs = source.duration;
  const after = source ? normalizePunishment(merged) : before;
  if (source && before.presetName && !after.presetName) after.presetName = before.presetName;
  const summary = `${truncate(actor.name, 40)} changed ${punishmentLabel(before, request.preset)} to ${punishmentLabel(after, request.preset)}${note ? `: ${note}` : ''}`;

  const saved = sql(
    `UPDATE punishment_approvals SET punishment_json = ?, audit_json = ?, updated_at = ?
      WHERE guild_id = ? AND id = ? AND status IN ('pending', 'evidence_requested')`,
  ).run(JSON.stringify(after), appendTrail(request, actor, 'changed the punishment', note ?? summary), now, guild.id, request.id);
  if (!Number(saved.changes)) throw new UserError(`Request ${request.caseRef} was handled by someone else just now.`);

  recordAudit(guild.id, { id: actor.id, username: actor.name }, 'approvals', `${request.caseRef}: ${summary}`, {
    before,
    after,
  });

  const updated = getApproval(guild.id, request.id);
  await refreshApprovalMessage(guild, updated);
  return { action: 'modify', finalised: false, request: updated };
}

async function escalateRequest(guild, request, { actor, note, now, escalateCount }) {
  const bump = clampInt(escalateCount ?? 1, 0, 1, 1);
  const required = Math.min(5, Math.max(request.requiredApprovals, request.requiredApprovals + bump));
  const summary = `${truncate(actor.name, 40)} escalated this request${note ? `: ${note}` : ''}`;

  const saved = sql(
    `UPDATE punishment_approvals SET escalated = 1, required_approvals = ?, audit_json = ?, updated_at = ?
      WHERE guild_id = ? AND id = ? AND status IN ('pending', 'evidence_requested')`,
  ).run(required, appendTrail(request, actor, 'escalated', note), now, guild.id, request.id);
  if (!Number(saved.changes)) throw new UserError(`Request ${request.caseRef} was handled by someone else just now.`);

  recordAudit(guild.id, { id: actor.id, username: actor.name }, 'approvals', `${request.caseRef}: ${summary}`);

  const updated = getApproval(guild.id, request.id);
  await refreshApprovalMessage(guild, updated);
  return { action: 'escalate', finalised: false, requiredApprovals: required, request: updated };
}

// ---------------------------------------------------------------------------------------------
// Timers: expiry and reminders

const stuckWarned = new Set();

export async function processApprovalTimers(client) {
  if (!client) return { expired: 0, reminded: 0 };
  const now = Date.now();
  let expired = 0;
  let reminded = 0;

  const guilds = sql(
    `SELECT DISTINCT guild_id FROM punishment_approvals
      WHERE status IN ('pending', 'evidence_requested') OR status = 'executing'`,
  ).all();

  for (const { guild_id: guildId } of guilds) {
    const guild = client.guilds.cache.get(guildId) ?? null;
    const config = getApprovalConfig(guildId);

    const overdue = sql(
      `SELECT id FROM punishment_approvals
        WHERE guild_id = ? AND status IN ('pending', 'evidence_requested')
          AND expires_at IS NOT NULL AND expires_at <= ?`,
    ).all(guildId, now);

    for (const row of overdue) {
      const saved = sql(
        `UPDATE punishment_approvals SET status = 'expired', updated_at = ?
          WHERE guild_id = ? AND id = ? AND status IN ('pending', 'evidence_requested')`,
      ).run(now, guildId, row.id);
      if (!Number(saved.changes)) continue;
      expired += 1;
      const request = getApproval(guildId, row.id);
      if (guild) await refreshApprovalMessage(guild, request);
      const t = theme(guildId);
      await dmUser(client, request.requesterId, {
        embeds: [
          embed(t, {
            tone: 'error',
            text: `${t.e('timeout')} Your punishment request ${request.caseRef} for ${mention(request.targetId)} expired without enough approvals.`,
          }),
        ],
      });
    }

    const reminderMs = clampInt(config.reminderHours, 0, 168, 6) * 3_600_000;
    if (reminderMs <= 0) continue;

    const due = sql(
      `SELECT id FROM punishment_approvals
        WHERE guild_id = ? AND status IN ('pending', 'evidence_requested')
          AND reminded_at IS NULL AND created_at + ? <= ?`,
    ).all(guildId, reminderMs, now);

    for (const row of due) {
      const claimed = sql(
        'UPDATE punishment_approvals SET reminded_at = ?, updated_at = ? WHERE guild_id = ? AND id = ? AND reminded_at IS NULL',
      ).run(now, now, guildId, row.id);
      if (!Number(claimed.changes)) continue;
      reminded += 1;
      const request = getApproval(guildId, row.id);
      if (!guild) continue;
      await refreshApprovalMessage(guild, request);

      const t = theme(guildId);
      const missing = Math.max(0, request.requiredApprovals - request.approvals.length);
      const channel = request.channelId
        ? guild.channels.resolve(request.channelId) ?? (await guild.channels.fetch(request.channelId).catch(() => null))
        : null;
      if (channel?.isTextBased()) {
        await channel
          .send({
            embeds: [
              embed(t, {
                tone: 'warning',
                text: `${t.e('clock')} Reminder: ${request.caseRef} for ${mention(request.targetId)} is still waiting for ${missing} more approval${missing === 1 ? '' : 's'}.`,
              }),
            ],
            allowedMentions: { parse: [] },
          })
          .catch(() => {});
      }
      const link = requestLink(request);
      await dmUser(client, request.requesterId, {
        embeds: [
          embed(t, {
            tone: 'warning',
            text: `Your punishment request ${request.caseRef} for ${mention(request.targetId)} is still waiting for approval.`,
            fields: link ? [{ name: 'Request', value: `[Open the request](${link})` }] : undefined,
          }),
        ],
      });
    }

    const stuck = sql(
      "SELECT id, case_ref, updated_at FROM punishment_approvals WHERE guild_id = ? AND status = 'executing' AND updated_at <= ?",
    ).all(guildId, now - 15 * 60_000);
    for (const row of stuck) {
      const key = `${guildId}:${row.id}`;
      if (stuckWarned.has(key)) continue;
      stuckWarned.add(key);
      console.warn(
        `[approvals] ${row.case_ref} has been marked as executing since ${new Date(Number(row.updated_at)).toISOString()}. Check whether the punishment was applied before approving it again.`,
      );
    }
  }

  return { expired, reminded };
}

// ---------------------------------------------------------------------------------------------
// Case history and the enhanced case system

function caseColumns() {
  return new Set(sql('PRAGMA table_info(cases)').all().map((column) => column.name));
}

export function recordCaseHistory(guildId, caseId, actor, action, before = null, after = null, note = null) {
  const id = Number(caseId);
  if (!guildId || !Number.isInteger(id)) return null;
  const now = Date.now();
  sql(
    'INSERT INTO case_history (guild_id, case_id, actor_id, actor_name, action, before_json, after_json, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    guildId,
    id,
    actorId(actor) ?? 'system',
    actor ? actorName(actor) : 'System',
    String(action ?? 'note').slice(0, 40),
    before === null || before === undefined ? null : JSON.stringify(before),
    after === null || after === undefined ? null : JSON.stringify(after),
    note === null || note === undefined ? null : truncate(String(note), 1000),
    now,
  );
  return now;
}

function mapCase(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    userId: row.user_id,
    modId: row.mod_id,
    action: row.action,
    reason: row.reason,
    duration: row.duration === null || row.duration === undefined ? null : Number(row.duration),
    createdAt: Number(row.created_at),
    active: Boolean(row.active),
    revoked: row.revoked === undefined ? null : Boolean(row.revoked),
    evidence: parseJson(row.evidence_json, []),
  };
}

export function listCases(guildId, { status = 'all', action = null, userId = null, modId = null, q = null, limit = 25, offset = 0 } = {}) {
  const where = ['guild_id = ?'];
  const params = [guildId];
  if (status === 'active') where.push('active = 1');
  else if (status === 'inactive' || status === 'revoked') where.push('active = 0');
  if (action && action !== 'all') {
    where.push('action = ?');
    params.push(String(action).toLowerCase());
  }
  if (isSnowflake(userId)) {
    where.push('user_id = ?');
    params.push(userId);
  }
  if (isSnowflake(modId)) {
    where.push('mod_id = ?');
    params.push(modId);
  }
  if (typeof q === 'string' && q.trim()) {
    where.push("COALESCE(reason, '') LIKE ?");
    params.push(`%${q.trim().slice(0, 100)}%`);
  }
  const clause = where.join(' AND ');
  const safeLimit = clampInt(limit, 1, 100, 25);
  const safeOffset = clampInt(offset, 0, 100_000, 0);
  const total = Number(sql(`SELECT COUNT(*) AS count FROM cases WHERE ${clause}`).get(...params)?.count) || 0;
  const rows = sql(`SELECT * FROM cases WHERE ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, safeLimit, safeOffset);
  return { cases: rows.map(mapCase), total, limit: safeLimit, offset: safeOffset };
}

export function getCaseDetail(guildId, caseId) {
  const row = sql('SELECT * FROM cases WHERE guild_id = ? AND id = ?').get(guildId, Number(caseId));
  if (!row) return null;
  const record = mapCase(row);
  const history = sql('SELECT * FROM case_history WHERE guild_id = ? AND case_id = ? ORDER BY id')
    .all(guildId, record.id)
    .map((entry) => ({
      id: Number(entry.id),
      caseId: Number(entry.case_id),
      actorId: entry.actor_id,
      actorName: entry.actor_name,
      action: entry.action,
      before: parseJson(entry.before_json, null),
      after: parseJson(entry.after_json, null),
      note: entry.note,
      createdAt: Number(entry.created_at),
    }));

  const evidence = Array.isArray(record.evidence) ? [...record.evidence] : [];
  for (const entry of history) {
    if (entry.action !== 'evidence' || !entry.after) continue;
    const added = Array.isArray(entry.after) ? entry.after : [entry.after];
    for (const item of added) if (!evidence.includes(item)) evidence.push(item);
  }
  return { case: record, history, evidence };
}

export function editCase(guildId, caseId, actor, { reason = null, addEvidence = null, note = null } = {}) {
  const row = sql('SELECT * FROM cases WHERE guild_id = ? AND id = ?').get(guildId, Number(caseId));
  if (!row) throw new UserError(`Case #${caseId} doesn't exist in this server.`);
  if (!actor) throw new UserError('A case edit needs the moderator who made it.');

  const before = mapCase(row);
  const columns = caseColumns();
  const sets = [];
  const params = [];

  if (typeof reason === 'string' && reason.trim() && reason.trim() !== before.reason) {
    sets.push('reason = ?');
    params.push(truncate(reason.trim(), 1000));
  }

  const additions = addEvidence === null || addEvidence === undefined
    ? []
    : (Array.isArray(addEvidence) ? addEvidence : [addEvidence]).map((item) => String(item).trim()).filter(Boolean);
  let evidence = Array.isArray(before.evidence) ? [...before.evidence] : [];
  if (additions.length) {
    evidence = [...evidence, ...additions.map((item) => truncate(item, 500))];
    if (columns.has('evidence_json')) {
      sets.push('evidence_json = ?');
      params.push(JSON.stringify(evidence));
    }
  }

  if (!sets.length && !note) throw new UserError('Nothing to change on that case.');

  if (sets.length) {
    if (columns.has('updated_at')) {
      sets.push('updated_at = ?');
      params.push(Date.now());
    }
    sql(`UPDATE cases SET ${sets.join(', ')} WHERE guild_id = ? AND id = ?`).run(...params, guildId, before.id);
  }

  const after = mapCase(sql('SELECT * FROM cases WHERE guild_id = ? AND id = ?').get(guildId, before.id));
  recordCaseHistory(
    guildId,
    before.id,
    actor,
    'edit',
    { reason: before.reason, evidence: before.evidence },
    { reason: after.reason, evidence: after.evidence },
    note ?? (additions.length ? `Evidence added: ${truncate(additions.join(' · '), 400)}` : 'Case details edited.'),
  );
  // A separate entry keeps the evidence readable even when the cases table has no evidence column.
  if (additions.length) {
    recordCaseHistory(guildId, before.id, actor, 'evidence', null, additions, `Evidence added by ${actorName(actor)}.`);
  }
  recordAudit(guildId, actor.user ?? actor, 'cases', `Case #${before.id} edited`, { before, after });
  return { case: after, evidence };
}

async function liftPunishment(guild, record, reason, actor) {
  const lifted = [];
  try {
    if (record.action === 'ban') {
      const ban = await guild.bans.fetch(record.userId).catch(() => null);
      if (ban) {
        await guild.bans.remove(record.userId, reason);
        lifted.push('ban lifted');
      }
    }
    if (record.action === 'timeout') {
      const member = await guild.members.fetch(record.userId).catch(() => null);
      if (member?.isCommunicationDisabled?.()) {
        await member.timeout(null, reason);
        lifted.push('timeout removed');
      }
    }
    if (record.action === 'warn') {
      const result = sql(
        'UPDATE warning_points SET revoked = 1 WHERE guild_id = ? AND user_id = ? AND case_id = ? AND revoked = 0',
      ).run(guild.id, record.userId, record.id);
      if (Number(result.changes)) lifted.push(`${Number(result.changes)} warning point${Number(result.changes) === 1 ? '' : 's'} revoked`);
    }
  } catch (error) {
    console.warn(`[approvals] Could not lift case #${record.id} for ${actorName(actor)}:`, error?.message ?? error);
  }
  return lifted;
}

export async function revokeCase(guild, caseId, actor, { reason = null } = {}) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  if (!guildId) throw new UserError('Revoking a case needs a server.');
  const row = sql('SELECT * FROM cases WHERE guild_id = ? AND id = ?').get(guildId, Number(caseId));
  if (!row) throw new UserError(`Case #${caseId} doesn't exist in this server.`);
  const record = mapCase(row);
  if (!record.active) throw new UserError(`Case #${record.id} was already revoked or is no longer active.`);
  if (!actor) throw new UserError('Revoking a case needs the moderator who did it.');

  const note = typeof reason === 'string' && reason.trim() ? truncate(reason.trim(), 1000) : 'No reason given';
  const columns = caseColumns();
  const sets = ['active = 0'];
  const params = [];
  if (columns.has('revoked')) sets.push('revoked = 1');
  if (columns.has('revoked_by')) {
    sets.push('revoked_by = ?');
    params.push(actorId(actor));
  }
  if (columns.has('revoked_at')) {
    sets.push('revoked_at = ?');
    params.push(Date.now());
  }
  if (columns.has('revoke_reason')) {
    sets.push('revoke_reason = ?');
    params.push(note);
  }
  if (columns.has('updated_at')) {
    sets.push('updated_at = ?');
    params.push(Date.now());
  }
  sql(`UPDATE cases SET ${sets.join(', ')} WHERE guild_id = ? AND id = ?`).run(...params, guildId, record.id);

  const guildObject = typeof guild === 'object' && guild ? guild : null;
  const lifted = guildObject
    ? await liftPunishment(guildObject, record, `${actorName(actor)}: ${note}`.slice(0, 512), actor)
    : [];

  const after = mapCase(sql('SELECT * FROM cases WHERE guild_id = ? AND id = ?').get(guildId, record.id));
  recordCaseHistory(
    guildId,
    record.id,
    actor,
    'revoke',
    { active: true, reason: record.reason },
    { active: false, reason: record.reason, lifted },
    `${note}${lifted.length ? ` (${lifted.join(', ')})` : ''}`,
  );
  recordAudit(guildId, actor.user ?? actor, 'cases', `Case #${record.id} revoked: ${note}`, {
    before: { active: true },
    after: { active: false, lifted },
  });
  return { case: after, lifted };
}

export function getModeratorStats(guildId) {
  const stats = new Map();
  const entry = (modId) => {
    const id = String(modId ?? 'unknown');
    if (!stats.has(id)) {
      stats.set(id, { modId: id, cases: 0, warns: 0, timeouts: 0, kicks: 0, bans: 0, approvals: 0, denials: 0 });
    }
    return stats.get(id);
  };

  for (const row of sql(
    `SELECT mod_id,
            COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN action = 'warn' THEN 1 ELSE 0 END), 0) AS warns,
            COALESCE(SUM(CASE WHEN action = 'timeout' THEN 1 ELSE 0 END), 0) AS timeouts,
            COALESCE(SUM(CASE WHEN action = 'kick' THEN 1 ELSE 0 END), 0) AS kicks,
            COALESCE(SUM(CASE WHEN action = 'ban' THEN 1 ELSE 0 END), 0) AS bans
       FROM cases WHERE guild_id = ? GROUP BY mod_id`,
  ).all(guildId)) {
    const target = entry(row.mod_id);
    target.cases = Number(row.total) || 0;
    target.warns = Number(row.warns) || 0;
    target.timeouts = Number(row.timeouts) || 0;
    target.kicks = Number(row.kicks) || 0;
    target.bans = Number(row.bans) || 0;
  }

  for (const row of sql('SELECT approvals_json FROM punishment_approvals WHERE guild_id = ?').all(guildId)) {
    const approvals = parseJson(row.approvals_json, []);
    if (!Array.isArray(approvals)) continue;
    for (const approval of approvals) {
      if (!approval?.userId) continue;
      entry(approval.userId).approvals += 1;
    }
  }

  for (const row of sql(
    "SELECT decided_by, COUNT(*) AS total FROM punishment_approvals WHERE guild_id = ? AND status = 'denied' AND decided_by IS NOT NULL GROUP BY decided_by",
  ).all(guildId)) {
    entry(row.decided_by).denials = Number(row.total) || 0;
  }

  return [...stats.values()].sort((a, b) => b.cases + b.approvals - (a.cases + a.approvals));
}
