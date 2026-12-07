// Staff accountability: a deterministic record of what staff do with their tools, and alerts for
// management review when recorded activity crosses a configured threshold.
//
// Nothing in this module decides that someone abused their position. It records what happened,
// counts what happened inside a window, and when a threshold is crossed it opens an alert that says
// plainly it is for a human to look at. Counts come from stored rows only: no scores, no guesses and
// no invented actors. When Discord's audit log does not name an executor, the feature records
// nothing rather than attributing the action to someone.
import { db, kv, sql } from './db.js';
import { renderBotEmbed } from './bot-embeds.js';
import { embed, theme } from './theme.js';
import { truncate, UserError } from './util.js';

// ---------------------------------------------------------------------------------------------
// Schema
//
// Created on import, so the module works on its own and only ever adds tables.

db.exec(`
  CREATE TABLE IF NOT EXISTS staff_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'bot',
    target_id TEXT,
    target_name TEXT,
    details_json TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_staff_activity_actor ON staff_activity (guild_id, actor_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS accountability_cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    case_code TEXT NOT NULL,
    staff_id TEXT NOT NULL,
    staff_name TEXT NOT NULL,
    rule_key TEXT NOT NULL,
    rule_label TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'medium',
    status TEXT NOT NULL DEFAULT 'open',
    evidence_json TEXT NOT NULL,
    reviewer_id TEXT,
    reviewer_name TEXT,
    notes_json TEXT NOT NULL DEFAULT '[]',
    audit_json TEXT NOT NULL DEFAULT '[]',
    alert_message_id TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_accountability_guild_status ON accountability_cases (guild_id, status);

  CREATE TABLE IF NOT EXISTS staff_mgmt_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    staff_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    author_name TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

// ---------------------------------------------------------------------------------------------
// Vocabulary

export const SOURCES = ['bot', 'discord_audit'];

export const STAFF_ACTIONS = [
  'warn',
  'timeout',
  'kick',
  'ban',
  'punishment_request',
  'approval_approved',
  'approval_denied',
  'punishment_reversed',
  'message_deleted',
  'ticket_claimed',
  'ticket_closed',
  'application_reviewed',
  'role_modified',
  'channel_modified',
  'dashboard_config_changed',
  'case_edited',
  'unauthorized_attempt',
  'approval_bypass_attempt',
];

export const STAFF_ACTION_LABELS = {
  warn: 'Warning issued',
  timeout: 'Timeout applied',
  kick: 'Member kicked',
  ban: 'Member banned',
  punishment_request: 'Punishment requested',
  approval_approved: 'Punishment approved',
  approval_denied: 'Punishment denied',
  punishment_reversed: 'Punishment reversed',
  message_deleted: 'Message deleted',
  ticket_claimed: 'Ticket claimed',
  ticket_closed: 'Ticket closed',
  application_reviewed: 'Application reviewed',
  role_modified: 'Roles modified',
  channel_modified: 'Channel modified',
  dashboard_config_changed: 'Dashboard setting changed',
  case_edited: 'Moderation case edited',
  unauthorized_attempt: 'Unauthorized attempt',
  approval_bypass_attempt: 'Approval bypass attempt',
};

export const SEVERITIES = ['low', 'medium', 'high', 'critical'];
export const SEVERITY_LABELS = { low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical' };

export const CASE_STATUSES = [
  'open',
  'acknowledged',
  'assigned',
  'evidence_requested',
  'escalated',
  'resolved',
  'dismissed',
];
export const CLOSED_STATUSES = new Set(['resolved', 'dismissed']);
export const OPEN_STATUSES = CASE_STATUSES.filter((status) => !CLOSED_STATUSES.has(status));

export const CASE_ACTIONS = ['acknowledge', 'dismiss', 'assign', 'request_evidence', 'escalate', 'note', 'resolve'];

export const REPORT_SCHEDULES = ['off', 'weekly', 'monthly'];

export const staffActionLabel = (action) => STAFF_ACTION_LABELS[action] ?? truncate(String(action ?? 'Unknown'), 40);

// ---------------------------------------------------------------------------------------------
// Rules

// Punishments counted by the punishment-volume rules.
const PUNISHMENT_ACTIONS = ['warn', 'timeout', 'kick', 'ban'];
const REMOVAL_ACTIONS = ['ban', 'kick'];

// Each rule names the actions it counts, how it counts them and its default trigger. `sameTarget`
// counts repeated actions against one member instead of the staff member's total.
export const RULE_DEFINITIONS = [
  {
    key: 'excessive_punishments',
    label: 'Excessive punishments in a short window',
    description: 'Punishments issued by one staff member inside a short window.',
    actions: PUNISHMENT_ACTIONS,
    sameTarget: false,
    defaults: { enabled: true, threshold: 8, windowMinutes: 10, severity: 'high', exemptRoles: [] },
  },
  {
    key: 'repeated_target',
    label: 'Repeated punishments against one member',
    description: 'Punishments aimed at the same member inside a short window.',
    actions: PUNISHMENT_ACTIONS,
    sameTarget: true,
    defaults: { enabled: true, threshold: 3, windowMinutes: 60, severity: 'medium', exemptRoles: [] },
  },
  {
    key: 'high_reversals',
    label: 'High number of reversed punishments',
    description: 'Punishments reversed by one staff member inside the window.',
    actions: ['punishment_reversed'],
    sameTarget: false,
    defaults: { enabled: true, threshold: 3, windowMinutes: 10_080, severity: 'medium', exemptRoles: [] },
  },
  {
    key: 'mass_deletions',
    label: 'Mass message deletions',
    description: 'Messages deleted by one staff member inside a short window.',
    actions: ['message_deleted'],
    sameTarget: false,
    defaults: { enabled: true, threshold: 15, windowMinutes: 5, severity: 'medium', exemptRoles: [] },
  },
  {
    key: 'mass_bans_kicks',
    label: 'Mass bans or kicks',
    description: 'Bans and kicks by one staff member inside a short window.',
    actions: REMOVAL_ACTIONS,
    sameTarget: false,
    defaults: { enabled: true, threshold: 5, windowMinutes: 10, severity: 'critical', exemptRoles: [] },
  },
  {
    key: 'suspicious_role_changes',
    label: 'Rapid role modifications',
    description: 'Role changes made by one staff member inside a short window.',
    actions: ['role_modified'],
    sameTarget: false,
    defaults: { enabled: true, threshold: 5, windowMinutes: 10, severity: 'high', exemptRoles: [] },
  },
  {
    key: 'unauthorized_attempts',
    label: 'Repeated unauthorized attempts',
    description: 'Actions refused because the staff member lacked permission.',
    actions: ['unauthorized_attempt'],
    sameTarget: false,
    defaults: { enabled: true, threshold: 3, windowMinutes: 30, severity: 'high', exemptRoles: [] },
  },
  {
    key: 'approval_bypass_attempt',
    label: 'Approval bypass attempts',
    description: 'Attempts to act without the approval the server requires.',
    actions: ['approval_bypass_attempt'],
    sameTarget: false,
    defaults: { enabled: true, threshold: 1, windowMinutes: 60, severity: 'critical', exemptRoles: [] },
  },
  {
    key: 'critical_config_changes',
    label: 'Rapid critical configuration changes',
    description: 'Dashboard setting changes made by one staff member inside a short window.',
    actions: ['dashboard_config_changed'],
    sameTarget: false,
    defaults: { enabled: true, threshold: 5, windowMinutes: 10, severity: 'medium', exemptRoles: [] },
  },
];

const RULE_BY_KEY = new Map(RULE_DEFINITIONS.map((rule) => [rule.key, rule]));

export const RULE_KEYS = RULE_DEFINITIONS.map((rule) => rule.key);

// ---------------------------------------------------------------------------------------------
// Small helpers

const DAY_MS = 86_400_000;
const RANGES = { '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS, '90d': 90 * DAY_MS };

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseJson(text, fallback) {
  if (typeof text !== 'string' || text === '') return fallback;
  try {
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

const idOf = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 32) : null);

function idList(value, max = 50) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const id = idOf(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

function nameOf(value, fallback = 'Unknown') {
  const text = typeof value === 'string' ? value.trim() : '';
  return truncate(text || fallback, 100);
}

export function actorIdOf(actor) {
  return idOf(actor?.id ?? actor?.user?.id ?? actor?.userId ?? actor?.staffId);
}

export function actorNameOf(actor, fallback = 'Unknown') {
  return nameOf(
    actor?.user?.username ?? actor?.username ?? actor?.displayName ?? actor?.tag ?? actor?.name ?? fallback,
    fallback,
  );
}

function asTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseInt(value, 10);
    if (String(parsed) === value.trim() && Number.isFinite(parsed) && parsed > 0) return parsed;
    const date = Date.parse(value);
    if (Number.isFinite(date) && date > 0) return date;
  }
  return null;
}

// Turns a named range ('24h', '7d', '30d', '90d', 'all') plus optional from/to into millisecond
// bounds. `from` and `to` win when given, so the dashboard can ask for an arbitrary period.
export function resolveRange(range = '30d', from = null, to = null, now = Date.now()) {
  const end = asTimestamp(to) ?? now;
  const explicitFrom = asTimestamp(from);
  const key = typeof range === 'string' && (range === 'all' || RANGES[range] !== undefined) ? range : '30d';
  const start = explicitFrom ?? (key === 'all' ? 0 : Math.max(0, end - RANGES[key]));
  if (start > end) throw new UserError('The start of the date range is after its end.');
  const label = explicitFrom ? 'custom range' : key === 'all' ? 'all time' : `last ${key}`;
  return { key: explicitFrom ? 'custom' : key, from: start, to: end, label };
}

function detailsJson(details) {
  if (details === undefined || details === null) return null;
  try {
    const text = JSON.stringify(details);
    if (typeof text !== 'string') return null;
    if (text.length <= 8000) return text;
    return JSON.stringify({ truncated: true, preview: truncate(text, 4000) });
  } catch {
    return null;
  }
}

const safeAll = (text, ...args) => {
  try {
    return sql(text).all(...args);
  } catch {
    return [];
  }
};

const safeGet = (text, ...args) => {
  try {
    return sql(text).get(...args);
  } catch {
    return undefined;
  }
};

// ---------------------------------------------------------------------------------------------
// Configuration (kept in kv, so the module needs no extra schema)

const configKey = (guildId) => `accountability:config:${guildId}`;

function defaultRules() {
  return Object.fromEntries(
    RULE_DEFINITIONS.map((rule) => [rule.key, { ...rule.defaults, exemptRoles: [...rule.defaults.exemptRoles] }]),
  );
}

export function defaultAccountabilityConfig() {
  return {
    staffRoles: [],
    reviewerRoles: [],
    exemptRoles: [],
    alertChannelId: null,
    logChannelId: null,
    retentionDays: 90,
    reportSchedule: 'off',
    rules: defaultRules(),
  };
}

function normalizeRule(key, raw) {
  const def = RULE_BY_KEY.get(key);
  if (!def) return null;
  const source = isObject(raw) ? raw : {};
  const defaults = def.defaults;
  const severity = SEVERITIES.includes(source.severity) ? source.severity : defaults.severity;
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : defaults.enabled,
    threshold: clampInt(source.threshold, 1, 500, defaults.threshold),
    windowMinutes: clampInt(source.windowMinutes, 1, 43_200, defaults.windowMinutes),
    severity,
    exemptRoles: idList(source.exemptRoles ?? defaults.exemptRoles),
  };
}

function normalizeConfig(raw) {
  const config = defaultAccountabilityConfig();
  if (!isObject(raw)) return config;
  config.staffRoles = idList(raw.staffRoles);
  config.reviewerRoles = idList(raw.reviewerRoles);
  config.exemptRoles = idList(raw.exemptRoles);
  config.alertChannelId = idOf(raw.alertChannelId);
  config.logChannelId = idOf(raw.logChannelId);
  config.retentionDays = clampInt(raw.retentionDays, 7, 365, config.retentionDays);
  config.reportSchedule = REPORT_SCHEDULES.includes(raw.reportSchedule) ? raw.reportSchedule : config.reportSchedule;
  if (isObject(raw.rules)) {
    for (const key of RULE_KEYS) {
      const rule = normalizeRule(key, raw.rules[key]);
      if (rule) config.rules[key] = rule;
    }
  }
  return config;
}

export function getAccountabilityConfig(guildId) {
  if (!guildId) return defaultAccountabilityConfig();
  return normalizeConfig(kv.get(configKey(guildId)));
}

// Merges a partial change over the saved config. Rules merge one rule at a time, so a dashboard can
// save {"rules":{"mass_bans_kicks":{"threshold":4}}} without sending the other rules.
export function saveAccountabilityConfig(guildId, patch = {}) {
  if (!guildId) throw new UserError('Accountability settings need a server.');
  const current = getAccountabilityConfig(guildId);
  const source = isObject(patch) ? patch : {};
  const merged = { ...current, ...source };
  if (isObject(source.rules)) {
    const rules = { ...current.rules };
    for (const [key, value] of Object.entries(source.rules)) {
      if (!RULE_BY_KEY.has(key) || !isObject(value)) continue;
      rules[key] = { ...rules[key], ...value };
    }
    merged.rules = rules;
  }
  const next = normalizeConfig(merged);
  kv.set(configKey(guildId), next);
  return next;
}

// ---------------------------------------------------------------------------------------------
// Activity recording and rule evaluation

function mapActivity(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    actorId: row.actor_id,
    actorName: row.actor_name,
    action: row.action,
    source: row.source,
    targetId: row.target_id ?? null,
    targetName: row.target_name ?? null,
    details: parseJson(row.details_json, null),
    createdAt: Number(row.created_at),
  };
}

function mapCase(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    caseCode: row.case_code,
    staffId: row.staff_id,
    staffName: row.staff_name,
    ruleKey: row.rule_key,
    ruleLabel: row.rule_label,
    severity: row.severity,
    status: row.status,
    evidence: parseJson(row.evidence_json, {}),
    reviewerId: row.reviewer_id ?? null,
    reviewerName: row.reviewer_name ?? null,
    notes: parseJson(row.notes_json, []),
    audit: parseJson(row.audit_json, []),
    alertMessageId: row.alert_message_id ?? null,
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at === null || row.resolved_at === undefined ? null : Number(row.resolved_at),
    updatedAt: Number(row.updated_at),
  };
}

// The staff member's roles, or null when the guild/member is not available. Exemption is only
// applied when the roles are known; an unknown member is never assumed to be exempt.
function rolesOf(guild, actorId) {
  const guildObject = guild && typeof guild === 'object' ? guild : null;
  const member = guildObject?.members?.cache?.get?.(actorId);
  if (!member) return null;
  const cache = member.roles?.cache;
  if (cache?.keys) return [...cache.keys()];
  if (Array.isArray(member.roles)) return member.roles;
  return null;
}

function exemptFor(roleIds, config, rule) {
  if (!Array.isArray(roleIds)) return false;
  const exempt = new Set([...config.exemptRoles, ...rule.exemptRoles]);
  return roleIds.some((id) => exempt.has(id));
}

const placeholders = (count) => Array.from({ length: count }, () => '?').join(', ');

// Counts the staff member's matching activity inside the rule window. Returns null when the
// threshold was not reached.
function evaluateRule(guildId, actorId, ruleKey, rule, since, until) {
  const def = RULE_BY_KEY.get(ruleKey);
  if (!def) return null;
  const actionSql = placeholders(def.actions.length);
  const base = `FROM staff_activity
    WHERE guild_id = ? AND actor_id = ? AND action IN (${actionSql}) AND created_at >= ? AND created_at <= ?`;
  const baseParams = [guildId, actorId, ...def.actions, since, until];

  if (def.sameTarget) {
    const grouped = sql(
      `SELECT target_id, MAX(target_name) AS target_name, COUNT(*) AS count, MAX(created_at) AS last_at
       ${base} AND target_id IS NOT NULL
       GROUP BY target_id
       ORDER BY count DESC, last_at DESC
       LIMIT 10`,
    ).all(...baseParams);
    const hit = grouped.find((row) => Number(row.count) >= rule.threshold);
    if (!hit) return null;
    const sample = sql(
      `SELECT id, action, target_id, target_name, source, created_at
       ${base} AND target_id = ?
       ORDER BY id DESC
       LIMIT 50`,
    ).all(...baseParams, hit.target_id);
    return {
      observed: Number(hit.count),
      targetId: hit.target_id,
      targetName: hit.target_name ?? null,
      sample,
    };
  }

  const count = Number(sql(`SELECT COUNT(*) AS count ${base}`).get(...baseParams)?.count ?? 0);
  if (count < rule.threshold) return null;
  const sample = sql(
    `SELECT id, action, target_id, target_name, source, created_at
     ${base}
     ORDER BY id DESC
     LIMIT 50`,
  ).all(...baseParams);
  return { observed: count, targetId: null, targetName: null, sample };
}

function nextCaseCode(guildId) {
  const row = sql(
    "SELECT MAX(CAST(SUBSTR(case_code, 5) AS INTEGER)) AS max FROM accountability_cases WHERE guild_id = ? AND case_code LIKE 'ACC-%'",
  ).get(guildId);
  let sequence = (Number(row?.max) || 0) + 1;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const code = `ACC-${String(sequence).padStart(4, '0')}`;
    if (!sql('SELECT 1 AS found FROM accountability_cases WHERE guild_id = ? AND case_code = ?').get(guildId, code)) {
      return code;
    }
    sequence += 1;
  }
  return `ACC-${Date.now()}`;
}

// An open alert with the same staff member and rule inside the rule window means the pattern is
// already waiting for management; a second identical alert would only add noise.
function hasOpenAlert(guildId, staffId, ruleKey, since) {
  return Boolean(
    sql(
      `SELECT 1 AS found FROM accountability_cases
       WHERE guild_id = ? AND staff_id = ? AND rule_key = ?
         AND status IN (${placeholders(OPEN_STATUSES.length)})
         AND created_at >= ?
       LIMIT 1`,
    ).get(guildId, staffId, ruleKey, ...OPEN_STATUSES, since),
  );
}

const TONES_BY_SEVERITY = { low: 'info', medium: 'warning', high: 'error', critical: 'error' };

function alertEmbed(guildId, data) {
  const t = theme(guildId);
  const tone = TONES_BY_SEVERITY[data.severity] ?? 'warning';
  const latestTargets = data.evidence.target
    ? `${data.evidence.target.name ?? 'Unknown'} (${data.evidence.target.id ?? 'unknown ID'})`
    : data.evidence.observations
      .map((entry) => entry.targetName)
      .filter(Boolean)
      .slice(0, 3)
      .join(', ') || 'No single member';

  const payload = renderBotEmbed(guildId, 'accountability.alert', {
    staff: `<@${data.staffId}>`,
    'staff.name': data.staffName,
    'staff.id': data.staffId,
    code: data.caseCode,
    rule: data.ruleLabel,
    rule_key: data.ruleKey,
    severity: SEVERITY_LABELS[data.severity] ?? data.severity,
    observed: data.evidence.observed,
    threshold: data.evidence.threshold,
    window: `${data.evidence.windowMinutes} min`,
    server: data.guildName ?? '',
  }, { tone });

  if (payload) return { ...payload, allowedMentions: { parse: [] } };

  const fields = [
    { name: 'Staff member', value: `<@${data.staffId}> · ${data.staffName}`, inline: true },
    { name: 'Rule', value: data.ruleLabel, inline: true },
    { name: 'Severity', value: SEVERITY_LABELS[data.severity] ?? data.severity, inline: true },
    {
      name: 'Recorded activity',
      value: `**${data.evidence.observed}** in ${data.evidence.windowMinutes} min (threshold ${data.evidence.threshold})`,
      inline: true,
    },
    { name: 'Latest targets', value: truncate(latestTargets, 200), inline: true },
    { name: 'Alert code', value: data.caseCode, inline: true },
  ];

  return {
    embeds: [
      embed(t, {
        tone,
        title: `Staff activity alert · ${data.ruleLabel}`,
        text: `${t.e('warning')} **${data.staffName}** triggered **${data.ruleLabel}** with **${data.evidence.observed}** recorded actions in ${data.evidence.windowMinutes} minutes.\n\n> This alert is for management review. Recorded activity is not proof of abuse.`,
        fields,
        footer: true,
      }).setTimestamp(),
    ],
    allowedMentions: { parse: [] },
  };
}

async function postAlert(guild, config, data) {
  if (!guild || typeof guild !== 'object' || !config.alertChannelId) return null;
  try {
    const channel = guild.channels?.cache?.get?.(config.alertChannelId)
      ?? await guild.channels?.fetch?.(config.alertChannelId)?.catch?.(() => null);
    if (!channel?.isTextBased?.()) return null;
    const message = await channel.send(alertEmbed(guild.id, data));
    return message?.id ?? null;
  } catch (error) {
    console.warn(`[accountability] Could not post an alert in guild ${guild.id}: ${error.message}`);
    return null;
  }
}

// Retention cleanup runs at most once an hour per guild, so inserts stay cheap. Closed alerts and
// old activity rows age out; open alerts are never deleted by retention.
const lastPrune = new Map();

function maybePrune(guildId, config, now) {
  const previous = lastPrune.get(guildId) ?? 0;
  if (now - previous < 3_600_000) return;
  lastPrune.set(guildId, now);
  const cutoff = now - config.retentionDays * DAY_MS;
  try {
    sql('DELETE FROM staff_activity WHERE guild_id = ? AND created_at < ?').run(guildId, cutoff);
    sql(
      `DELETE FROM accountability_cases
       WHERE guild_id = ? AND status IN ('resolved', 'dismissed') AND updated_at < ?`,
    ).run(guildId, cutoff);
  } catch (error) {
    console.warn(`[accountability] Retention cleanup failed in guild ${guildId}: ${error.message}`);
  }
}

// Records one staff action and evaluates every rule that counts it. Returns the stored activity,
// the alerts opened by it, and the rules a duplicate open alert suppressed.
export async function recordStaffActivity(guild, {
  actorId,
  actorName,
  action,
  source = 'bot',
  targetId = null,
  targetName = null,
  details = null,
} = {}) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  if (!guildId) throw new UserError('Staff activity needs a server.');
  const staffId = idOf(actorId);
  if (!staffId) throw new UserError('Staff activity needs an actor.');
  const cleanAction = String(action ?? '').trim();
  if (!STAFF_ACTIONS.includes(cleanAction)) {
    throw new UserError(`Unknown staff action "${truncate(cleanAction || 'empty', 40)}".`);
  }
  const cleanSource = SOURCES.includes(source) ? source : 'bot';
  const now = Date.now();

  const result = sql(
    `INSERT INTO staff_activity
       (guild_id, actor_id, actor_name, action, source, target_id, target_name, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    guildId,
    staffId,
    nameOf(actorName, 'Unknown'),
    cleanAction,
    cleanSource,
    idOf(targetId),
    targetName ? nameOf(targetName) : null,
    detailsJson(details),
    now,
  );

  const activity = mapActivity(sql('SELECT * FROM staff_activity WHERE id = ?').get(Number(result.lastInsertRowid)));
  const config = getAccountabilityConfig(guildId);
  const roleIds = rolesOf(guild, staffId);
  const alerts = [];
  const suppressed = [];

  for (const def of RULE_DEFINITIONS) {
    if (!def.actions.includes(cleanAction)) continue;
    const rule = config.rules[def.key];
    if (!rule?.enabled) continue;
    if (exemptFor(roleIds, config, rule)) continue;

    const windowStart = now - rule.windowMinutes * 60_000;
    if (hasOpenAlert(guildId, staffId, def.key, windowStart)) {
      suppressed.push(def.key);
      continue;
    }

    const hit = evaluateRule(guildId, staffId, def.key, rule, windowStart, now);
    if (!hit) continue;

    const evidence = {
      ruleKey: def.key,
      ruleLabel: def.label,
      threshold: rule.threshold,
      windowMinutes: rule.windowMinutes,
      severity: rule.severity,
      observed: hit.observed,
      notice: 'Alert for management review. Recorded activity is a pattern to look at, not proof of abuse.',
      summary: `${hit.observed} matching actions in ${rule.windowMinutes} minutes (threshold ${rule.threshold}).`,
      source: cleanSource,
      target: hit.targetId ? { id: hit.targetId, name: hit.targetName } : null,
      observations: hit.sample.map((row) => ({
        id: Number(row.id),
        action: row.action,
        source: row.source,
        targetId: row.target_id ?? null,
        targetName: row.target_name ?? null,
        createdAt: Number(row.created_at),
      })),
    };

    const auditor = [{
      action: 'created',
      at: now,
      reviewerId: null,
      reviewerName: 'System',
      note: 'Opened automatically from recorded activity. For management review, not proof of abuse.',
    }];

    const inserted = sql(
      `INSERT INTO accountability_cases
         (guild_id, case_code, staff_id, staff_name, rule_key, rule_label, severity, status,
          evidence_json, notes_json, audit_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, '[]', ?, ?, ?)`,
    ).run(
      guildId,
      nextCaseCode(guildId),
      staffId,
      activity.actorName,
      def.key,
      def.label,
      rule.severity,
      JSON.stringify(evidence),
      JSON.stringify(auditor),
      now,
      now,
    );

    const caseId = Number(inserted.lastInsertRowid);
    const data = {
      caseCode: sql('SELECT case_code FROM accountability_cases WHERE id = ?').get(caseId).case_code,
      guildName: typeof guild === 'object' ? guild?.name ?? null : null,
      staffId,
      staffName: activity.actorName,
      ruleKey: def.key,
      ruleLabel: def.label,
      severity: rule.severity,
      evidence,
    };
    const messageId = await postAlert(guild, config, data);
    if (messageId) {
      sql('UPDATE accountability_cases SET alert_message_id = ?, updated_at = ? WHERE id = ?').run(messageId, Date.now(), caseId);
    }

    alerts.push(mapCase(sql('SELECT * FROM accountability_cases WHERE id = ?').get(caseId)));
  }

  maybePrune(guildId, config, now);
  return { activity, alerts, alert: alerts[0] ?? null, suppressed };
}

// ---------------------------------------------------------------------------------------------
// Case review

function caseRow(guildId, caseId) {
  const text = String(caseId ?? '').trim();
  if (/^\d+$/.test(text)) {
    return sql('SELECT * FROM accountability_cases WHERE guild_id = ? AND id = ?').get(guildId, Number(text));
  }
  return sql('SELECT * FROM accountability_cases WHERE guild_id = ? AND case_code = ?').get(guildId, text);
}

export function getAccountabilityCase(guildId, caseId) {
  return mapCase(caseRow(guildId, caseId));
}

function reviewerOf(reviewer) {
  const id = actorIdOf(reviewer);
  if (!id) throw new UserError('A review action needs a reviewer.');
  return { id, name: actorNameOf(reviewer, 'Staff') };
}

function bumpSeverity(severity) {
  const index = SEVERITIES.indexOf(severity);
  if (index < 0 || index >= SEVERITIES.length - 1) return severity;
  return SEVERITIES[index + 1];
}

// Applies one review action to an alert. Every action is appended to audit_json, so the history of
// the alert is complete even after the status changes.
export function actOnAccountabilityCase(guildId, caseId, reviewer, {
  action,
  note = null,
  assigneeId = null,
  assigneeName = null,
} = {}) {
  if (!guildId) throw new UserError('An accountability alert needs a server.');
  const cleanAction = String(action ?? '').trim();
  if (!CASE_ACTIONS.includes(cleanAction)) {
    throw new UserError(`Unknown accountability action "${truncate(cleanAction || 'empty', 40)}".`);
  }
  const row = caseRow(guildId, caseId);
  if (!row) throw new UserError('That accountability alert no longer exists.');

  const who = reviewerOf(reviewer);
  const now = Date.now();
  const previous = mapCase(row);
  const noteText = typeof note === 'string' ? truncate(note.trim(), 1000) : '';
  if (cleanAction === 'note' && !noteText) throw new UserError('A note needs some text.');
  if (CLOSED_STATUSES.has(previous.status) && cleanAction !== 'note') {
    throw new UserError('That alert is already closed. Add a note instead.');
  }

  const notes = [...previous.notes];
  const audit = [...previous.audit];
  let status = previous.status;
  let severity = previous.severity;
  let reviewerId = previous.reviewerId;
  let reviewerName = previous.reviewerName;
  let resolvedAt = previous.resolvedAt;
  let assigned = null;

  switch (cleanAction) {
    case 'acknowledge':
      status = 'acknowledged';
      reviewerId = who.id;
      reviewerName = who.name;
      break;
    case 'assign': {
      const id = idOf(assigneeId);
      if (!id) throw new UserError('Choose who the alert is assigned to.');
      assigned = { id, name: nameOf(assigneeName ?? assigneeId, 'Staff') };
      status = 'assigned';
      reviewerId = assigned.id;
      reviewerName = assigned.name;
      break;
    }
    case 'request_evidence':
      status = 'evidence_requested';
      reviewerId = who.id;
      reviewerName = who.name;
      break;
    case 'escalate':
      status = 'escalated';
      severity = bumpSeverity(previous.severity);
      reviewerId = who.id;
      reviewerName = who.name;
      break;
    case 'dismiss':
      status = 'dismissed';
      resolvedAt = now;
      reviewerId = who.id;
      reviewerName = who.name;
      break;
    case 'resolve':
      status = 'resolved';
      resolvedAt = now;
      reviewerId = who.id;
      reviewerName = who.name;
      break;
    case 'note':
    default:
      break;
  }

  if (cleanAction === 'note' || cleanAction === 'request_evidence') {
    notes.push({
      kind: cleanAction === 'note' ? 'note' : 'evidence_request',
      at: now,
      reviewerId: who.id,
      reviewerName: who.name,
      text: noteText || 'Evidence requested.',
    });
  }

  audit.push({
    action: cleanAction,
    at: now,
    reviewerId: who.id,
    reviewerName: who.name,
    note: noteText || null,
    statusBefore: previous.status,
    statusAfter: status,
    severityBefore: previous.severity,
    severityAfter: severity,
    assigneeId: assigned?.id ?? null,
    assigneeName: assigned?.name ?? null,
  });

  sql(
    `UPDATE accountability_cases
       SET status = ?, severity = ?, reviewer_id = ?, reviewer_name = ?,
           notes_json = ?, audit_json = ?, resolved_at = ?, updated_at = ?
     WHERE guild_id = ? AND id = ?`,
  ).run(
    status,
    severity,
    reviewerId,
    reviewerName,
    JSON.stringify(notes),
    JSON.stringify(audit),
    resolvedAt,
    now,
    guildId,
    previous.id,
  );

  return mapCase(caseRow(guildId, previous.id));
}

// ---------------------------------------------------------------------------------------------
// Staff notes

function mapNote(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    staffId: row.staff_id,
    authorId: row.author_id,
    authorName: row.author_name,
    note: row.note,
    createdAt: Number(row.created_at),
  };
}

export function addStaffMgmtNote(guildId, staffId, actor, note) {
  if (!guildId) throw new UserError('A staff note needs a server.');
  const id = idOf(staffId);
  if (!id) throw new UserError('Choose the staff member the note is about.');
  const text = typeof note === 'string' ? note.trim() : '';
  if (!text) throw new UserError('Write the note first.');
  if (text.length > 2000) throw new UserError('A staff note can be up to 2000 characters.');
  const authorId = actorIdOf(actor);
  if (!authorId) throw new UserError('A staff note needs an author.');

  const result = sql(
    'INSERT INTO staff_mgmt_notes (guild_id, staff_id, author_id, author_name, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(guildId, id, authorId, actorNameOf(actor, 'Staff'), text, Date.now());

  return mapNote(sql('SELECT * FROM staff_mgmt_notes WHERE id = ?').get(Number(result.lastInsertRowid)));
}

export function deleteStaffMgmtNote(guildId, noteId) {
  const id = Number.parseInt(String(noteId ?? ''), 10);
  if (!guildId || !Number.isInteger(id) || id <= 0) return false;
  const result = sql('DELETE FROM staff_mgmt_notes WHERE guild_id = ? AND id = ?').run(guildId, id);
  return Number(result.changes) > 0;
}

export function listStaffMgmtNotes(guildId, staffId, { limit = 50 } = {}) {
  const id = idOf(staffId);
  if (!guildId || !id) return [];
  const size = clampInt(limit, 1, 200, 50);
  return safeAll(
    'SELECT * FROM staff_mgmt_notes WHERE guild_id = ? AND staff_id = ? ORDER BY id DESC LIMIT ?',
    guildId,
    id,
    size,
  ).map(mapNote);
}

// ---------------------------------------------------------------------------------------------
// Directory and profile

function memberOf(guild, id) {
  return guild?.members?.cache?.get?.(id) ?? null;
}

function roleListFor(member, config, { allRoles = false } = {}) {
  const cache = member?.roles?.cache;
  if (!cache) return [];
  const wanted = config.staffRoles.length ? new Set(config.staffRoles) : null;
  return [...cache.values()]
    .filter((role) => role.id !== member.guild?.id)
    .filter((role) => (allRoles || !wanted ? true : wanted.has(role.id)))
    .sort((a, b) => b.position - a.position)
    .slice(0, allRoles ? 10 : 50)
    .map((role) => ({ id: role.id, name: role.name, color: role.color ? role.hexColor : null, position: role.position }));
}

function memberName(member, fallback = 'Unknown') {
  return nameOf(member?.displayName ?? member?.user?.globalName ?? member?.user?.username ?? fallback);
}

function memberAvatar(member, size = 64) {
  try {
    return member?.user?.displayAvatarURL?.({ size, extension: 'png' }) ?? null;
  } catch {
    return null;
  }
}

const countMap = (rows, key, value = 'count') => new Map(rows.map((row) => [row[key], Number(row[value]) || 0]));

// Neutral staff overview: everyone with a staff role, plus anyone with recorded activity, listed
// alphabetically. It deliberately carries no ranking, score or punishment percentile.
export async function listStaffDirectory(guild, { range = '30d', from = null, to = null } = {}) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  if (!guildId) throw new UserError('The staff directory needs a server.');
  const guildObject = guild && typeof guild === 'object' ? guild : null;
  const bounds = resolveRange(range, from, to);
  const config = getAccountabilityConfig(guildId);

  const activityRows = safeAll(
    `SELECT actor_id, MAX(actor_name) AS actor_name, action, source, COUNT(*) AS count, MAX(created_at) AS last_at
     FROM staff_activity
     WHERE guild_id = ? AND created_at >= ? AND created_at <= ?
     GROUP BY actor_id, action, source`,
    guildId,
    bounds.from,
    bounds.to,
  );

  const alertRows = safeAll(
    `SELECT staff_id, MAX(staff_name) AS staff_name, status, COUNT(*) AS count
     FROM accountability_cases
     WHERE guild_id = ? AND created_at >= ? AND created_at <= ?
     GROUP BY staff_id, status`,
    guildId,
    bounds.from,
    bounds.to,
  );

  const openAlertRows = safeAll(
    `SELECT staff_id, COUNT(*) AS count FROM accountability_cases
     WHERE guild_id = ? AND status IN (${placeholders(OPEN_STATUSES.length)})
     GROUP BY staff_id`,
    guildId,
    ...OPEN_STATUSES,
  );

  const ticketRows = safeAll(
    `SELECT claimed_by AS staff_id, COUNT(*) AS count FROM ticket_transcripts
     WHERE guild_id = ? AND claimed_by IS NOT NULL AND closed_at >= ? AND closed_at <= ?
     GROUP BY claimed_by`,
    guildId,
    bounds.from,
    bounds.to,
  );

  const applicationRows = safeAll(
    `SELECT reviewer_id AS staff_id, COUNT(*) AS count FROM application_submissions
     WHERE guild_id = ? AND reviewer_id IS NOT NULL AND reviewed_at >= ? AND reviewed_at <= ?
     GROUP BY reviewer_id`,
    guildId,
    bounds.from,
    bounds.to,
  );

  const noteRows = safeAll('SELECT staff_id, COUNT(*) AS count FROM staff_mgmt_notes WHERE guild_id = ? GROUP BY staff_id', guildId);

  const namesFromActivity = new Map(activityRows.map((row) => [row.actor_id, row.actor_name]));
  const namesFromAlerts = new Map(alertRows.map((row) => [row.staff_id, row.staff_name]));

  const ids = new Set();
  if (config.staffRoles.length) {
    const wanted = new Set(config.staffRoles);
    for (const member of guildObject?.members?.cache?.values?.() ?? []) {
      if (member.user?.bot) continue;
      if ([...member.roles.cache.keys()].some((roleId) => wanted.has(roleId))) ids.add(member.id);
    }
  }
  for (const row of activityRows) ids.add(row.actor_id);
  for (const row of alertRows) ids.add(row.staff_id);
  for (const row of openAlertRows) ids.add(row.staff_id);
  for (const row of noteRows) ids.add(row.staff_id);

  const openAlertMap = countMap(openAlertRows, 'staff_id');
  const ticketMap = countMap(ticketRows, 'staff_id');
  const applicationMap = countMap(applicationRows, 'staff_id');
  const noteMap = countMap(noteRows, 'staff_id');

  const staff = [];
  for (const id of ids) {
    if (!id) continue;
    const member = memberOf(guildObject, id);
    const name = member
      ? memberName(member, namesFromActivity.get(id) ?? namesFromAlerts.get(id) ?? 'Unknown')
      : (namesFromActivity.get(id) ?? namesFromAlerts.get(id) ?? `Unknown (${id})`);

    const byAction = {};
    const bySource = { bot: 0, discord_audit: 0 };
    let activity = 0;
    let lastActivityAt = null;
    for (const row of activityRows) {
      if (row.actor_id !== id) continue;
      const count = Number(row.count) || 0;
      activity += count;
      byAction[row.action] = (byAction[row.action] ?? 0) + count;
      if (row.source === 'discord_audit') bySource.discord_audit += count;
      else bySource.bot += count;
      const last = Number(row.last_at) || 0;
      if (last && (!lastActivityAt || last > lastActivityAt)) lastActivityAt = last;
    }

    let alertsInRange = 0;
    const alertsByStatus = {};
    for (const row of alertRows) {
      if (row.staff_id !== id) continue;
      const count = Number(row.count) || 0;
      alertsInRange += count;
      alertsByStatus[row.status] = (alertsByStatus[row.status] ?? 0) + count;
    }

    staff.push({
      id,
      name,
      avatarUrl: memberAvatar(member),
      staffRoles: roleListFor(member, config),
      activity: {
        total: activity,
        byAction,
        bySource,
        lastActivityAt,
      },
      alerts: {
        open: openAlertMap.get(id) ?? 0,
        inRange: alertsInRange,
        byStatus: alertsByStatus,
      },
      notes: noteMap.get(id) ?? 0,
      ticketsClaimed: ticketMap.get(id) ?? 0,
      applicationsReviewed: applicationMap.get(id) ?? 0,
    });
  }

  staff.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));

  return {
    guildId,
    range: bounds,
    staff,
    totals: {
      staff: staff.length,
      activity: staff.reduce((sum, entry) => sum + entry.activity.total, 0),
      openAlerts: staff.reduce((sum, entry) => sum + entry.alerts.open, 0),
    },
    note: 'Staff are listed alphabetically. Counts describe recorded activity and are not a ranking, score or judgement.',
  };
}

// Full profile for one staff member: recorded activity, ticket and application work, reversals,
// accountability alerts and internal management notes. Scoped to this guild.
export async function getStaffProfile(guild, staffId, { range = '30d', from = null, to = null } = {}) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  if (!guildId) throw new UserError('A staff profile needs a server.');
  const guildObject = guild && typeof guild === 'object' ? guild : null;
  const id = idOf(staffId);
  if (!id) throw new UserError('That staff member ID is not valid.');
  const bounds = resolveRange(range, from, to);
  const config = getAccountabilityConfig(guildId);

  let member = memberOf(guildObject, id);
  if (!member && guildObject?.members?.fetch) {
    member = await guildObject.members.fetch({ user: id, force: false }).catch(() => null);
  }
  let user = member?.user ?? null;
  if (!user && guildObject?.client?.users?.fetch) {
    user = await guildObject.client.users.fetch(id).catch(() => null);
  }

  const activityRows = safeAll(
    `SELECT action, source, COUNT(*) AS count, MAX(created_at) AS last_at
     FROM staff_activity
     WHERE guild_id = ? AND actor_id = ? AND created_at >= ? AND created_at <= ?
     GROUP BY action, source`,
    guildId,
    id,
    bounds.from,
    bounds.to,
  );
  const timelineRows = safeAll(
    `SELECT * FROM staff_activity
     WHERE guild_id = ? AND actor_id = ? AND created_at >= ? AND created_at <= ?
     ORDER BY id DESC LIMIT 40`,
    guildId,
    id,
    bounds.from,
    bounds.to,
  );

  const byAction = {};
  const bySource = { bot: 0, discord_audit: 0 };
  let activityTotal = 0;
  let lastActivityAt = null;
  for (const row of activityRows) {
    const count = Number(row.count) || 0;
    activityTotal += count;
    byAction[row.action] = (byAction[row.action] ?? 0) + count;
    if (row.source === 'discord_audit') bySource.discord_audit += count;
    else bySource.bot += count;
    const last = Number(row.last_at) || 0;
    if (last && (!lastActivityAt || last > lastActivityAt)) lastActivityAt = last;
  }

  const timeline = timelineRows.map(mapActivity);
  const alertsRows = safeAll(
    'SELECT * FROM accountability_cases WHERE guild_id = ? AND staff_id = ? ORDER BY id DESC LIMIT 25',
    guildId,
    id,
  );
  const alertStatusRows = safeAll(
    'SELECT status, COUNT(*) AS count FROM accountability_cases WHERE guild_id = ? AND staff_id = ? GROUP BY status',
    guildId,
    id,
  );
  const alertsByStatus = Object.fromEntries(alertStatusRows.map((row) => [row.status, Number(row.count) || 0]));
  const alertsTotal = Object.values(alertsByStatus).reduce((sum, count) => sum + count, 0);
  const openAlerts = OPEN_STATUSES.reduce((sum, status) => sum + (alertsByStatus[status] ?? 0), 0);

  const claimedTickets = Number(safeGet(
    `SELECT COUNT(*) AS count FROM ticket_transcripts
     WHERE guild_id = ? AND claimed_by = ? AND closed_at >= ? AND closed_at <= ?`,
    guildId,
    id,
    bounds.from,
    bounds.to,
  )?.count ?? 0);
  const closedTickets = Number(safeGet(
    `SELECT COUNT(*) AS count FROM ticket_transcripts
     WHERE guild_id = ? AND closed_by = ? AND closed_at >= ? AND closed_at <= ?`,
    guildId,
    id,
    bounds.from,
    bounds.to,
  )?.count ?? 0);
  const openClaimed = Number(safeGet('SELECT COUNT(*) AS count FROM tickets WHERE guild_id = ? AND claimed_by = ?', guildId, id)?.count ?? 0);

  const applicationRows = safeAll(
    `SELECT status, COUNT(*) AS count FROM application_submissions
     WHERE guild_id = ? AND reviewer_id = ? AND reviewed_at >= ? AND reviewed_at <= ?
     GROUP BY status`,
    guildId,
    id,
    bounds.from,
    bounds.to,
  );
  const applicationsByStatus = Object.fromEntries(applicationRows.map((row) => [row.status, Number(row.count) || 0]));
  const applicationsReviewed = Object.values(applicationsByStatus).reduce((sum, count) => sum + count, 0);

  const knownName = member ? memberName(member) : (timeline[0]?.actorName ?? alertsRows[0]?.staff_name ?? `Unknown (${id})`);

  if (!user && activityTotal === 0 && timeline.length === 0 && alertsRows.length === 0) return null;

  return {
    guildId,
    range: bounds,
    user: {
      id,
      username: user?.username ?? knownName,
      displayName: knownName,
      avatarUrl: memberAvatar(member, 128) ?? (user ? safeAvatar(user) : null),
      bot: Boolean(user?.bot),
      inServer: Boolean(member),
    },
    staffRoles: roleListFor(member, config, { allRoles: config.staffRoles.length === 0 }),
    activity: {
      total: activityTotal,
      byAction,
      bySource,
      lastActivityAt,
    },
    timeline,
    tickets: { claimed: claimedTickets, closed: closedTickets, openClaimed },
    applications: { reviewed: applicationsReviewed, byStatus: applicationsByStatus },
    approvals: {
      requested: byAction.punishment_request ?? 0,
      approved: byAction.approval_approved ?? 0,
      denied: byAction.approval_denied ?? 0,
      bypassAttempts: byAction.approval_bypass_attempt ?? 0,
    },
    reversals: byAction.punishment_reversed ?? 0,
    alerts: {
      open: openAlerts,
      total: alertsTotal,
      byStatus: alertsByStatus,
      recent: alertsRows.map(mapCase),
    },
    notes: listStaffMgmtNotes(guildId, id, { limit: 50 }),
    note: 'This profile reports recorded activity. It is not an evaluation, score or finding of abuse.',
  };
}

function safeAvatar(user, size = 128) {
  try {
    return user.displayAvatarURL?.({ size, extension: 'png' }) ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Alerts list

export function listAccountabilityCases(guildId, {
  status = 'all',
  severity = 'all',
  staffId = null,
  limit = 25,
  offset = 0,
} = {}) {
  if (!guildId) throw new UserError('Accountability alerts need a server.');
  const size = clampInt(limit, 1, 100, 25);
  const start = clampInt(offset, 0, 1_000_000, 0);
  const filterStatus = CASE_STATUSES.includes(status) ? status : null;
  const filterSeverity = SEVERITIES.includes(severity) ? severity : null;
  const filterStaff = idOf(staffId);

  const where = ['guild_id = ?'];
  const params = [guildId];
  if (filterStatus) {
    where.push('status = ?');
    params.push(filterStatus);
  }
  if (filterSeverity) {
    where.push('severity = ?');
    params.push(filterSeverity);
  }
  if (filterStaff) {
    where.push('staff_id = ?');
    params.push(filterStaff);
  }
  const clause = where.join(' AND ');

  const total = Number(sql(`SELECT COUNT(*) AS count FROM accountability_cases WHERE ${clause}`).get(...params)?.count ?? 0);
  const rows = sql(`SELECT * FROM accountability_cases WHERE ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, size, start);

  return {
    cases: rows.map(mapCase),
    total,
    limit: size,
    offset: start,
    status: filterStatus ?? 'all',
    severity: filterSeverity ?? 'all',
  };
}

// ---------------------------------------------------------------------------------------------
// Export

// RFC 4180: CRLF between records, quotes doubled inside quoted fields.
const csvCell = (value) => {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

const timestampName = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

// One report for management: JSON for the dashboard, CSV for a spreadsheet. Both describe recorded
// activity and alert history only; nothing in the report judges a staff member.
export async function exportAccountabilityReport(guild, {
  range = '30d',
  from = null,
  to = null,
  format = 'json',
} = {}) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  if (!guildId) throw new UserError('An accountability report needs a server.');
  const guildObject = guild && typeof guild === 'object' ? guild : null;
  const cleanFormat = String(format ?? 'json').toLowerCase();
  if (cleanFormat !== 'json' && cleanFormat !== 'csv') {
    throw new UserError('Report format must be json or csv.');
  }
  const bounds = resolveRange(range, from, to);
  const generatedAt = Date.now();
  const directory = await listStaffDirectory(guild, { range, from, to });

  const caseRows = safeAll(
    `SELECT * FROM accountability_cases
     WHERE guild_id = ? AND created_at >= ? AND created_at <= ?
     ORDER BY id DESC LIMIT 5000`,
    guildId,
    bounds.from,
    bounds.to,
  );
  const cases = caseRows.map(mapCase);

  const alertsByStatus = {};
  const alertsBySeverity = {};
  for (const entry of cases) {
    alertsByStatus[entry.status] = (alertsByStatus[entry.status] ?? 0) + 1;
    alertsBySeverity[entry.severity] = (alertsBySeverity[entry.severity] ?? 0) + 1;
  }

  const activityBySource = directory.staff.reduce(
    (totals, entry) => ({
      bot: totals.bot + entry.activity.bySource.bot,
      discord_audit: totals.discord_audit + entry.activity.bySource.discord_audit,
    }),
    { bot: 0, discord_audit: 0 },
  );

  const data = {
    format: 'melon-accountability-report',
    version: 1,
    generatedAt,
    guild: { id: guildId, name: guildObject?.name ?? null },
    range: bounds,
    summary: {
      staffCount: directory.totals.staff,
      activityCount: directory.totals.activity,
      activityBySource,
      openAlerts: directory.totals.openAlerts,
      alertsInRange: cases.length,
      alertsByStatus,
      alertsBySeverity,
    },
    staff: directory.staff,
    cases,
    note: 'This report contains recorded activity and alerts for management review. It is not proof of abuse.',
  };

  if (cleanFormat === 'json') {
    return {
      format: 'json',
      filename: `accountability-${timestampName(generatedAt)}.json`,
      mimeType: 'application/json; charset=utf-8',
      generatedAt,
      rowCount: cases.length,
      data,
    };
  }

  const header = [
    'case_code',
    'staff_id',
    'staff_name',
    'rule_key',
    'rule_label',
    'severity',
    'status',
    'observed',
    'threshold',
    'window_minutes',
    'created_at',
    'resolved_at',
    'reviewer_name',
    'audit_events',
  ];
  const iso = (ms) => (ms ? new Date(Number(ms)).toISOString() : '');
  const rows = cases.map((entry) => [
    entry.caseCode,
    entry.staffId,
    entry.staffName,
    entry.ruleKey,
    entry.ruleLabel,
    entry.severity,
    entry.status,
    entry.evidence?.observed ?? '',
    entry.evidence?.threshold ?? '',
    entry.evidence?.windowMinutes ?? '',
    iso(entry.createdAt),
    iso(entry.resolvedAt),
    entry.reviewerName ?? '',
    Array.isArray(entry.audit) ? entry.audit.length : 0,
  ]);
  const content = `${[header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;

  return {
    format: 'csv',
    filename: `accountability-${timestampName(generatedAt)}.csv`,
    mimeType: 'text/csv; charset=utf-8',
    generatedAt,
    rowCount: cases.length,
    data: content,
  };
}
