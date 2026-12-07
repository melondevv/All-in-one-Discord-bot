// Melon Shield: a deterministic raid shield, anti-nuke counters and server structure snapshots.
//
// Every decision in this module comes from a configured threshold and a count of stored timestamps.
// Nothing is scored, estimated or guessed: the same inputs always produce the same result, and an
// action is only ever attributed to an actor Discord's audit log names.
import { ChannelType, PermissionFlagsBits as P } from 'discord.js';
import { db, kv, sql } from './db.js';
import { ID_RE, truncate, UserError } from './util.js';

// ---------------------------------------------------------------------------------------------
// Schema
//
// Both tables belong to migration 5. The same DDL is repeated here so the module works on its own
// (and in tests against a fresh DATA_DIR) without waiting for the migration runner. IF NOT EXISTS
// makes the call harmless in production, where migration 5 already created the table.

let tablesReady = false;

function ensureTables() {
  if (tablesReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS structure_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      snapshot TEXT NOT NULL,
      created_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_structure_snapshots_guild ON structure_snapshots (guild_id, id DESC);

    CREATE TABLE IF NOT EXISTS lockdown_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      channel_name TEXT,
      mode TEXT NOT NULL DEFAULT 'lock',
      previous_state TEXT NOT NULL DEFAULT '{}',
      reason TEXT,
      started_by TEXT,
      started_at INTEGER NOT NULL,
      restored_at INTEGER,
      restored_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_lockdown_snapshots_guild ON lockdown_snapshots (guild_id, restored_at, id DESC);
    CREATE INDEX IF NOT EXISTS idx_lockdown_snapshots_channel ON lockdown_snapshots (guild_id, channel_id, id DESC);
  `);
  tablesReady = true;
}

// ---------------------------------------------------------------------------------------------
// Vocabulary

export const RAID_ACTIONS = ['alert', 'slowmode', 'kick_new', 'lockdown'];
export const ANTINUKE_ACTIONS = ['alert', 'strip_roles'];

export const DESTRUCTIVE_KINDS = ['channel_delete', 'role_delete', 'member_ban', 'member_kick'];

export const RAID_ACTION_LABELS = {
  alert: 'Alert only',
  slowmode: 'Slowmode channels',
  kick_new: 'Kick new accounts',
  lockdown: 'Lock the server',
};

export const ANTINUKE_ACTION_LABELS = {
  alert: 'Alert only',
  strip_roles: 'Strip dangerous roles',
};

export const DESTRUCTIVE_LABELS = {
  channel_delete: 'Channels deleted',
  role_delete: 'Roles deleted',
  member_ban: 'Members banned',
  member_kick: 'Members kicked',
};

const LIMIT_KEYS = {
  channel_delete: 'maxChannelDeletes',
  role_delete: 'maxRoleDeletes',
  member_ban: 'maxBans',
  member_kick: 'maxBans',
};

const MAX_TRUSTED = 50;
const MAX_INCIDENTS = 100;
const SNAPSHOT_LIST_LIMIT = 50;
const DEFAULT_SNAPSHOT_LABEL = (now) => `Snapshot ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} (UTC)`;

// Permissions a raid slowmode or lockdown never touches.
const LOCK_FLAGS = {
  SendMessages: P.SendMessages,
  SendMessagesInThreads: P.SendMessagesInThreads,
  CreatePublicThreads: P.CreatePublicThreads,
  CreatePrivateThreads: P.CreatePrivateThreads,
  AddReactions: P.AddReactions,
};

const LOCK_PAYLOAD = Object.fromEntries(Object.keys(LOCK_FLAGS).map((key) => [key, false]));

// Channel types a restore may recreate. Threads, store channels and directories cannot be created.
const CREATABLE_TYPES = new Set(
  [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildCategory, ChannelType.GuildAnnouncement,
    ChannelType.GuildStageVoice, ChannelType.GuildForum].filter((type) => typeof type === 'number'),
);

// Channel types that carry a topic, an NSFW flag and a slowmode setting.
const TEXT_LIKE_TYPES = new Set(
  [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum].filter((type) => typeof type === 'number'),
);

const CHANNEL_TYPE_NAMES = {
  [ChannelType.GuildText]: 'text',
  [ChannelType.GuildVoice]: 'voice',
  [ChannelType.GuildCategory]: 'category',
  [ChannelType.GuildAnnouncement]: 'announcement',
  [ChannelType.GuildStageVoice]: 'stage',
  [ChannelType.GuildForum]: 'forum',
  [ChannelType.GuildMedia]: 'media',
  [ChannelType.PublicThread]: 'thread',
  [ChannelType.PrivateThread]: 'thread',
  [ChannelType.AnnouncementThread]: 'thread',
};

export const channelTypeName = (type) => CHANNEL_TYPE_NAMES[type] ?? String(type);

// ---------------------------------------------------------------------------------------------
// Small helpers

function warn(where, error) {
  console.warn(`[shield] ${where}: ${error?.message ?? error}`);
}

function clampInt(value, min, max, fallback) {
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function idOf(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.slice(0, 100) : null;
}

function idList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of value) {
    const id = typeof entry === 'string' ? entry.trim() : '';
    if (!ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_TRUSTED) break;
  }
  return out;
}

function requireGuildId(guildId, what = 'Melon Shield') {
  const id = idOf(guildId);
  if (!id) throw new UserError(`${what} needs a server.`);
  return id;
}

const parseJson = (text, fallback) => {
  try {
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
};

const byPositionThenId = (a, b) =>
  (a.position ?? 0) - (b.position ?? 0) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);

// ---------------------------------------------------------------------------------------------
// Configuration (kept in kv, so the module needs no extra schema)

const configKey = (guildId) => `shield:config:${guildId}`;
const incidentsKey = (guildId) => `shield:incidents:${guildId}`;

export function defaultShieldConfig() {
  return {
    raid: {
      enabled: false,
      joinThreshold: 8,
      windowSec: 15,
      minAccountAgeHours: 24,
      action: 'alert',
      logChannelId: null,
      autoLiftMinutes: 15,
    },
    antinuke: {
      enabled: false,
      maxChannelDeletes: 3,
      maxRoleDeletes: 3,
      maxBans: 4,
      windowSec: 30,
      action: 'alert',
      trustedUserIds: [],
      trustedRoleIds: [],
      logChannelId: null,
    },
  };
}

function normalizeRaid(raw, defaults) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : defaults.enabled,
    joinThreshold: clampInt(source.joinThreshold, 2, 200, defaults.joinThreshold),
    windowSec: clampInt(source.windowSec, 3, 600, defaults.windowSec),
    minAccountAgeHours: clampInt(source.minAccountAgeHours, 0, 720, defaults.minAccountAgeHours),
    action: RAID_ACTIONS.includes(source.action) ? source.action : defaults.action,
    logChannelId: 'logChannelId' in source ? idOf(source.logChannelId) : defaults.logChannelId,
    autoLiftMinutes: clampInt(source.autoLiftMinutes, 1, 1_440, defaults.autoLiftMinutes),
  };
}

function normalizeAntinuke(raw, defaults) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : defaults.enabled,
    maxChannelDeletes: clampInt(source.maxChannelDeletes, 1, 50, defaults.maxChannelDeletes),
    maxRoleDeletes: clampInt(source.maxRoleDeletes, 1, 50, defaults.maxRoleDeletes),
    maxBans: clampInt(source.maxBans, 1, 50, defaults.maxBans),
    windowSec: clampInt(source.windowSec, 5, 600, defaults.windowSec),
    action: ANTINUKE_ACTIONS.includes(source.action) ? source.action : defaults.action,
    trustedUserIds: 'trustedUserIds' in source ? idList(source.trustedUserIds) : [...defaults.trustedUserIds],
    trustedRoleIds: 'trustedRoleIds' in source ? idList(source.trustedRoleIds) : [...defaults.trustedRoleIds],
    logChannelId: 'logChannelId' in source ? idOf(source.logChannelId) : defaults.logChannelId,
  };
}

function normalizeShieldConfig(raw) {
  const defaults = defaultShieldConfig();
  if (!raw || typeof raw !== 'object') return defaults;
  return {
    raid: normalizeRaid(raw.raid, defaults.raid),
    antinuke: normalizeAntinuke(raw.antinuke, defaults.antinuke),
  };
}

export function getShieldConfig(guildId) {
  const id = idOf(guildId);
  if (!id) return defaultShieldConfig();
  return normalizeShieldConfig(kv.get(configKey(id)));
}

// Merges a partial change over the saved config, one section at a time, then normalizes the result.
// A dashboard can send {"raid":{"enabled":true}} without repeating the other raid fields.
export function saveShieldConfig(guildId, patch = {}) {
  const id = requireGuildId(guildId);
  const current = getShieldConfig(id);
  const source = patch && typeof patch === 'object' ? patch : {};
  const merged = structuredClone(current);
  if (source.raid && typeof source.raid === 'object') merged.raid = { ...merged.raid, ...source.raid };
  if (source.antinuke && typeof source.antinuke === 'object') merged.antinuke = { ...merged.antinuke, ...source.antinuke };
  const next = normalizeShieldConfig(merged);
  kv.set(configKey(id), next);
  return next;
}

// ---------------------------------------------------------------------------------------------
// Incidents (newest first, bounded, so status reads never touch another feature's tables)

export function recordShieldIncident(guildId, incident = {}) {
  const id = idOf(guildId);
  if (!id) return null;
  const entry = {
    type: incident.type === 'antinuke' ? 'antinuke' : 'raid',
    action: typeof incident.action === 'string' ? incident.action : 'alert',
    at: Number.isFinite(incident.at) ? incident.at : Date.now(),
    actorId: idOf(incident.actorId),
    actorName: incident.actorName ? truncate(String(incident.actorName), 100) : null,
    summary: truncate(String(incident.summary ?? ''), 500),
    details: incident.details && typeof incident.details === 'object' ? incident.details : {},
  };
  const list = listShieldIncidents(id, { limit: MAX_INCIDENTS - 1 });
  list.unshift(entry);
  kv.set(incidentsKey(id), list.slice(0, MAX_INCIDENTS));
  return entry;
}

export function listShieldIncidents(guildId, { limit = 25, type = '' } = {}) {
  const id = idOf(guildId);
  if (!id) return [];
  const stored = kv.get(incidentsKey(id));
  const list = Array.isArray(stored) ? stored.filter((entry) => entry && typeof entry === 'object') : [];
  const wanted = type === 'raid' || type === 'antinuke' ? type : null;
  const size = clampInt(limit, 1, MAX_INCIDENTS, 25);
  return list.filter((entry) => !wanted || entry.type === wanted).slice(0, size);
}

// ---------------------------------------------------------------------------------------------
// Detector state
//
// Counters live in memory (a restart starts a fresh window) and are pruned on every read, so memory
// is bounded by the configured window and the number of actors active inside it.

const joinWindows = new Map(); // guildId -> [{ userId, at, accountCreatedAt, newAccount }]
const actionWindows = new Map(); // "guildId:actorId:kind" -> { times: [], lastTriggerAt }

function actionKey(guildId, actorId, kind) {
  return `${guildId}:${actorId}:${kind}`;
}

function windowStart(now, windowSec) {
  return now - windowSec * 1_000;
}

// Clears every counter for one guild, or for every guild. Used by tests and when a module is
// switched off and back on.
export function resetShieldState(guildId = null) {
  const id = idOf(guildId);
  if (!id) {
    joinWindows.clear();
    actionWindows.clear();
    return;
  }
  joinWindows.delete(id);
  for (const key of [...actionWindows.keys()]) {
    if (key.startsWith(`${id}:`)) actionWindows.delete(key);
  }
}

// One join against the raid window. Deterministic: the window keeps every join newer than
// `windowSec`, `newAccountCount` counts joins whose account is younger than `minAccountAgeHours`,
// and the shield triggers when `joinCount` reaches `joinThreshold`.
export function recordJoinForRaidCheck(guildId, { userId, accountCreatedAt = null, now = Date.now() } = {}) {
  const id = idOf(guildId);
  const config = getShieldConfig(id).raid;
  const empty = {
    triggered: false,
    joinCount: 0,
    newAccountCount: 0,
    action: config.action,
    joinThreshold: config.joinThreshold,
    windowSec: config.windowSec,
    minAccountAgeHours: config.minAccountAgeHours,
  };
  if (!id || !config.enabled) return empty;

  const at = Number.isFinite(now) ? now : Date.now();
  const created = Number.isFinite(accountCreatedAt) ? accountCreatedAt : null;
  const newAccount = Boolean(
    config.minAccountAgeHours > 0 && created !== null && at - created < config.minAccountAgeHours * 3_600_000,
  );

  const list = (joinWindows.get(id) ?? []).filter((entry) => entry.at > windowStart(at, config.windowSec));
  list.push({ userId: idOf(userId), at, accountCreatedAt: created, newAccount });
  joinWindows.set(id, list);

  const joinCount = list.length;
  const newAccountCount = list.reduce((count, entry) => count + (entry.newAccount ? 1 : 0), 0);

  return {
    triggered: joinCount >= config.joinThreshold,
    joinCount,
    newAccountCount,
    action: config.action,
    joinThreshold: config.joinThreshold,
    windowSec: config.windowSec,
    minAccountAgeHours: config.minAccountAgeHours,
  };
}

// The joins currently inside the raid window, for kick_new actions and status reads.
export function raidWindowMembers(guildId, now = Date.now()) {
  const id = idOf(guildId);
  if (!id) return { joinCount: 0, newAccountCount: 0, members: [] };
  const config = getShieldConfig(id).raid;
  const list = (joinWindows.get(id) ?? []).filter((entry) => entry.at > windowStart(now, config.windowSec));
  joinWindows.set(id, list);
  return {
    joinCount: list.length,
    newAccountCount: list.reduce((count, entry) => count + (entry.newAccount ? 1 : 0), 0),
    members: list.map((entry) => ({ ...entry })),
  };
}

// One destructive action against the anti-nuke counter for that actor and kind.
//
// The guild owner, bots, trusted users and anyone holding a trusted role are never counted, so a
// trusted moderator's cleanup can never trigger the shield. A trigger fires once per window per
// actor and kind: the first call at or past the limit returns triggered, later calls do not.
export function recordDestructiveAction(guildId, {
  actorId,
  kind,
  targetId = null,
  now = Date.now(),
  isOwner = false,
  isBot = false,
  roleIds = [],
} = {}) {
  const id = idOf(guildId);
  const config = getShieldConfig(id).antinuke;
  const limitKey = LIMIT_KEYS[kind];
  if (!limitKey) throw new UserError(`Unknown destructive action: ${String(kind)}`);

  const limit = config[limitKey];
  const base = { triggered: false, count: 0, limit, action: config.action, kind, windowSec: config.windowSec };
  if (!id) return { ...base, skipped: 'no_guild' };
  if (!DESTRUCTIVE_KINDS.includes(kind)) return { ...base, skipped: 'unknown_kind' };
  if (!config.enabled) return { ...base, skipped: 'disabled' };
  if (isOwner) return { ...base, skipped: 'guild_owner' };
  if (isBot) return { ...base, skipped: 'bot' };

  const actor = idOf(actorId);
  if (!actor) return { ...base, skipped: 'no_actor' };
  if (config.trustedUserIds.includes(actor)) return { ...base, skipped: 'trusted_user' };

  const roles = Array.isArray(roleIds) ? roleIds.map(String) : [];
  if (roles.some((roleId) => config.trustedRoleIds.includes(roleId))) {
    return { ...base, skipped: 'trusted_role' };
  }

  const at = Number.isFinite(now) ? now : Date.now();
  const key = actionKey(id, actor, kind);
  const state = actionWindows.get(key) ?? { times: [], lastTriggerAt: 0 };
  state.times = state.times.filter((time) => time > windowStart(at, config.windowSec));

  const count = state.times.length + 1;
  state.times.push(at);

  const triggered = count >= limit && at - state.lastTriggerAt >= config.windowSec * 1_000;
  if (triggered) state.lastTriggerAt = at;
  actionWindows.set(key, state);

  return {
    triggered,
    count,
    limit,
    action: config.action,
    kind,
    windowSec: config.windowSec,
    skipped: null,
    actorId: actor,
    targetId: idOf(targetId),
  };
}

// Aggregated destructive counts inside each window, for status reads.
function pendingActionCounts(guildId, now) {
  const id = idOf(guildId);
  const counts = Object.fromEntries(DESTRUCTIVE_KINDS.map((kind) => [kind, 0]));
  if (!id) return counts;
  const config = getShieldConfig(id).antinuke;
  for (const [key, state] of actionWindows) {
    if (!key.startsWith(`${id}:`)) continue;
    const kind = key.slice(key.lastIndexOf(':') + 1);
    if (!(kind in counts)) continue;
    counts[kind] += state.times.filter((time) => time > windowStart(now, config.windowSec)).length;
  }
  return counts;
}

// ---------------------------------------------------------------------------------------------
// Lockdown and slowmode (rows in lockdown_snapshots, so a restart can still lift a raid measure)

function everyoneState(channel, guild) {
  const existing = channel.permissionOverwrites?.cache?.get?.(guild.id) ?? null;
  const previous = { existed: Boolean(existing), expiresAt: null };
  for (const [key, flag] of Object.entries(LOCK_FLAGS)) {
    previous[key] = existing ? (existing.allow?.has(flag) ? true : existing.deny?.has(flag) ? false : null) : null;
  }
  return previous;
}

function raidChannels(guild) {
  return [...(guild.channels?.cache?.values?.() ?? [])].filter(
    (channel) => !channel.isThread?.() && TEXT_LIKE_TYPES.has(Number(channel.type)),
  );
}

// Channels that already carry an unrestored measure of this mode, so a second raid inside the same
// episode never records the already-locked state as the "previous" state.
function activeMeasureChannels(guildId, mode) {
  ensureTables();
  const rows = sql(
    'SELECT channel_id FROM lockdown_snapshots WHERE guild_id = ? AND mode = ? AND restored_at IS NULL',
  ).all(String(guildId), mode);
  return new Set(rows.map((row) => row.channel_id));
}

async function recordMeasure(guild, channel, mode, previous, { actorId, reason, expiresAt, now }) {
  sql(
    `INSERT INTO lockdown_snapshots
       (guild_id, channel_id, channel_name, mode, previous_state, reason, started_by, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    guild.id,
    channel.id,
    channel.name ?? null,
    mode,
    JSON.stringify({ ...previous, expiresAt }),
    truncate(String(reason ?? ''), 500) || null,
    idOf(actorId),
    now,
  );
}

// Denies the send-style permissions for @everyone in every text-like channel and records how each
// channel looked, so `liftRaidMeasures` can put it back exactly.
export async function lockServer(guild, {
  actorId = null,
  reason = 'Raid shield lockdown',
  minutes = 15,
  now = Date.now(),
} = {}) {
  if (!guild?.id) throw new UserError('A lockdown needs a server.');
  ensureTables();
  const expiresAt = minutes > 0 ? now + minutes * 60_000 : null;
  const everyone = guild.roles?.everyone;
  const locked = [];
  const failed = [];
  const already = activeMeasureChannels(guild.id, 'lock');

  for (const channel of raidChannels(guild)) {
    if (already.has(channel.id)) {
      locked.push(channel.id);
      continue;
    }
    const previous = everyoneState(channel, guild);
    try {
      await channel.permissionOverwrites.edit(everyone ?? guild.id, LOCK_PAYLOAD, { reason: truncate(String(reason), 500) });
    } catch (error) {
      failed.push({ channelId: channel.id, name: channel.name ?? channel.id, error: error.message });
      continue;
    }
    await recordMeasure(guild, channel, 'lock', previous, { actorId, reason, expiresAt, now });
    locked.push(channel.id);
  }

  return { mode: 'lock', locked, failed, expiresAt };
}

// Raises the slowmode on every text-like channel that is below `seconds`, recording each previous
// value. `liftRaidMeasures` restores the recorded values.
export async function applySlowmode(guild, {
  actorId = null,
  reason = 'Raid shield slowmode',
  seconds = 30,
  minutes = 15,
  now = Date.now(),
} = {}) {
  if (!guild?.id) throw new UserError('A slowmode change needs a server.');
  ensureTables();
  const expiresAt = minutes > 0 ? now + minutes * 60_000 : null;
  const wanted = clampInt(seconds, 1, 21_600, 30);
  const changed = [];
  const failed = [];

  for (const channel of raidChannels(guild)) {
    const before = Number(channel.rateLimitPerUser ?? 0);
    if (before >= wanted) continue;
    try {
      await channel.edit({ rateLimitPerUser: wanted, reason: truncate(String(reason), 500) });
    } catch (error) {
      failed.push({ channelId: channel.id, name: channel.name ?? channel.id, error: error.message });
      continue;
    }
    await recordMeasure(guild, channel, 'slowmode', { rateLimitPerUser: before }, { actorId, reason, expiresAt, now });
    changed.push(channel.id);
  }

  return { mode: 'slowmode', seconds: wanted, changed, failed, expiresAt };
}

// `lockdown_snapshots` is shared with the /lockdown command, which stores its own state shape
// (`everyone`/`applied`). Only rows this module wrote are lifted here: a slowmode row, or a lock row
// carrying the shield's own `existed` flag. A /lockdown snapshot is left for /lockdown unlock, which
// restores its exact bits; touching it here would drop the overwrite instead of restoring it.
function isShieldMeasure(row, state) {
  if (row.mode === 'slowmode') return true;
  return row.mode === 'lock' && typeof state.existed === 'boolean' && !('everyone' in state);
}

function shieldMeasureRows(guildId) {
  return sql(
    'SELECT id, channel_id, mode, previous_state, started_at FROM lockdown_snapshots WHERE guild_id = ? AND restored_at IS NULL ORDER BY id ASC',
  )
    .all(guildId)
    .filter((row) => isShieldMeasure(row, parseJson(row.previous_state, {})));
}

// Puts every unrestored raid measure back: @everyone overwrites exactly as they were, slowmode as it
// was. Channels that no longer exist are marked restored without an API call.
export async function liftRaidMeasures(guild, { actorId = null, now = Date.now() } = {}) {
  if (!guild?.id) throw new UserError('A lockdown lift needs a server.');
  ensureTables();
  const rows = shieldMeasureRows(guild.id);

  const restored = [];
  const failed = [];
  for (const row of rows) {
    const channel = guild.channels?.cache?.get?.(row.channel_id) ?? null;
    if (channel) {
      const previous = parseJson(row.previous_state, {});
      try {
        if (row.mode === 'slowmode') {
          await channel.edit?.({ rateLimitPerUser: Number(previous.rateLimitPerUser ?? 0) });
        } else if (previous.existed) {
          const payload = Object.fromEntries(
            Object.keys(LOCK_FLAGS).map((key) => [key, previous[key] === true ? true : previous[key] === false ? false : null]),
          );
          await channel.permissionOverwrites.edit(guild.roles?.everyone ?? guild.id, payload);
        } else {
          await channel.permissionOverwrites.delete?.(guild.roles?.everyone ?? guild.id);
        }
      } catch (error) {
        failed.push({ channelId: row.channel_id, error: error.message });
        continue;
      }
    }
    sql('UPDATE lockdown_snapshots SET restored_at = ?, restored_by = ? WHERE id = ?').run(now, idOf(actorId), row.id);
    restored.push(row.channel_id);
  }

  return { restored: restored.length, failed };
}

export function getLockdownStatus(guildId) {
  const id = idOf(guildId);
  if (!id) return { active: false, channelCount: 0, modes: [], startedAt: null, expiresAt: null };
  ensureTables();
  const rows = shieldMeasureRows(id);
  if (!rows.length) return { active: false, channelCount: 0, modes: [], startedAt: null, expiresAt: null };

  let expiresAt = null;
  for (const row of rows) {
    const at = Number(parseJson(row.previous_state, {}).expiresAt);
    if (Number.isFinite(at) && (expiresAt === null || at > expiresAt)) expiresAt = at;
  }
  return {
    active: true,
    channelCount: rows.length,
    modes: [...new Set(rows.map((row) => row.mode))],
    startedAt: Math.min(...rows.map((row) => Number(row.started_at))),
    expiresAt,
  };
}

// ---------------------------------------------------------------------------------------------
// Status

export function getShieldStatus(guildId) {
  const id = idOf(guildId);
  const config = getShieldConfig(id);
  resetExpiredWindows(id);
  const joins = raidWindowMembers(id);
  const now = Date.now();
  const incidents = listShieldIncidents(id, { limit: MAX_INCIDENTS });
  return {
    guildId: id,
    raid: {
      ...config.raid,
      joinsInWindow: joins.joinCount,
      newAccountsInWindow: joins.newAccountCount,
      lockdown: getLockdownStatus(id),
    },
    antinuke: {
      ...config.antinuke,
      counts: pendingActionCounts(id, now),
    },
    incidents: {
      total: incidents.length,
      lastAt: incidents[0]?.at ?? null,
      last24h: incidents.filter((entry) => now - entry.at <= 86_400_000).length,
    },
  };
}

function resetExpiredWindows(guildId) {
  if (!guildId) return;
  const raid = getShieldConfig(guildId).raid;
  const list = joinWindows.get(guildId);
  if (list) {
    const kept = list.filter((entry) => entry.at > windowStart(Date.now(), raid.windowSec));
    if (kept.length) joinWindows.set(guildId, kept);
    else joinWindows.delete(guildId);
  }
}

// ---------------------------------------------------------------------------------------------
// Structure snapshots
//
// A snapshot stores names, positions and permissions as plain JSON. Discord IDs are kept so a diff
// can follow a rename, and names are kept so a role or channel recreated with a new ID can still be
// matched to the snapshot entry by name.

function serializeOverwrites(guild, channel) {
  const cache = channel.permissionOverwrites?.cache;
  if (!cache) return [];
  return [...cache.values()]
    .map((overwrite) => {
      const isRole = Number(overwrite.type) === 0;
      return {
        targetId: String(overwrite.id),
        targetType: isRole ? 'role' : 'member',
        targetName: isRole
          ? guild.roles?.cache?.get?.(overwrite.id)?.name ?? null
          : guild.members?.cache?.get?.(overwrite.id)?.displayName ?? null,
        allow: String(overwrite.allow?.bitfield ?? 0n),
        deny: String(overwrite.deny?.bitfield ?? 0n),
      };
    })
    .sort((a, b) => (a.targetId < b.targetId ? -1 : a.targetId > b.targetId ? 1 : 0));
}

function serializeRole(guild, role) {
  return {
    id: String(role.id),
    name: role.name ?? '',
    color: Number(role.color ?? 0),
    hoist: Boolean(role.hoist),
    mentionable: Boolean(role.mentionable),
    permissions: String(role.permissions?.bitfield ?? 0n),
    position: Number(role.position ?? 0),
    managed: Boolean(role.managed),
    isEveryone: String(role.id) === String(guild.id),
  };
}

function serializeChannel(guild, channel) {
  const type = Number(channel.type);
  const parent = channel.parentId ? guild.channels?.cache?.get?.(channel.parentId) : null;
  return {
    id: String(channel.id),
    name: channel.name ?? '',
    type,
    typeName: channelTypeName(type),
    parentId: channel.parentId ? String(channel.parentId) : null,
    parentName: parent?.name ?? null,
    topic: channel.topic ?? null,
    nsfw: Boolean(channel.nsfw),
    rateLimitPerUser: Number(channel.rateLimitPerUser ?? 0),
    position: Number(channel.position ?? 0),
    permissionOverwrites: serializeOverwrites(guild, channel),
  };
}

function serializeStructure(guild, now = Date.now()) {
  const roles = [...(guild.roles?.cache?.values?.() ?? [])]
    .map((role) => serializeRole(guild, role))
    .sort(byPositionThenId);
  const allChannels = [...(guild.channels?.cache?.values?.() ?? [])].filter((channel) => !channel.isThread?.());
  const categories = allChannels
    .filter((channel) => Number(channel.type) === ChannelType.GuildCategory)
    .map((channel) => serializeChannel(guild, channel))
    .sort(byPositionThenId);
  const channels = allChannels
    .filter((channel) => Number(channel.type) !== ChannelType.GuildCategory)
    .map((channel) => serializeChannel(guild, channel))
    .sort(byPositionThenId);
  return {
    version: 1,
    guildId: String(guild.id),
    guildName: guild.name ?? '',
    capturedAt: now,
    roles,
    categories,
    channels,
  };
}

function snapshotCounts(data) {
  return {
    roles: data.roles?.length ?? 0,
    categories: data.categories?.length ?? 0,
    channels: data.channels?.length ?? 0,
  };
}

export function captureStructureSnapshot(guild, { name = '', actorId = null, now = Date.now() } = {}) {
  if (!guild?.id) throw new UserError('A snapshot needs a server.');
  ensureTables();
  const data = serializeStructure(guild, now);
  const label = truncate(String(name ?? '').trim(), 80) || DEFAULT_SNAPSHOT_LABEL(now);
  const result = sql(
    'INSERT INTO structure_snapshots (guild_id, label, snapshot, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(String(guild.id), label, JSON.stringify(data), idOf(actorId), now);
  return {
    id: Number(result.lastInsertRowid),
    name: label,
    createdBy: idOf(actorId),
    createdAt: now,
    counts: snapshotCounts(data),
  };
}

export function listStructureSnapshots(guildId, { limit = SNAPSHOT_LIST_LIMIT } = {}) {
  const id = idOf(guildId);
  if (!id) return [];
  ensureTables();
  const size = clampInt(limit, 1, SNAPSHOT_LIST_LIMIT, SNAPSHOT_LIST_LIMIT);
  const rows = sql(
    'SELECT id, label, snapshot, created_by, created_at FROM structure_snapshots WHERE guild_id = ? ORDER BY id DESC LIMIT ?',
  ).all(id, size);
  return rows.map((row) => {
    const data = parseJson(row.snapshot, {});
    return {
      id: Number(row.id),
      name: row.label ?? '',
      createdBy: row.created_by ?? null,
      createdAt: Number(row.created_at),
      counts: snapshotCounts(data),
    };
  });
}

export function getStructureSnapshot(guildId, snapshotId) {
  const id = idOf(guildId);
  const rowId = Number.parseInt(snapshotId, 10);
  if (!id || !Number.isInteger(rowId)) return null;
  ensureTables();
  const row = sql(
    'SELECT id, label, snapshot, created_by, created_at FROM structure_snapshots WHERE guild_id = ? AND id = ?',
  ).get(id, rowId);
  if (!row) return null;
  const data = parseJson(row.snapshot, {});
  return {
    id: Number(row.id),
    name: row.label ?? '',
    createdBy: row.created_by ?? null,
    createdAt: Number(row.created_at),
    counts: snapshotCounts(data),
    data,
  };
}

export function deleteStructureSnapshot(guildId, snapshotId) {
  const id = idOf(guildId);
  const rowId = Number.parseInt(snapshotId, 10);
  if (!id || !Number.isInteger(rowId)) return false;
  ensureTables();
  const result = sql('DELETE FROM structure_snapshots WHERE guild_id = ? AND id = ?').run(id, rowId);
  return Number(result.changes) > 0;
}

const ROLE_FIELDS = ['name', 'color', 'hoist', 'mentionable', 'permissions', 'position'];
const CHANNEL_FIELDS = ['name', 'type', 'parentId', 'topic', 'nsfw', 'rateLimitPerUser', 'position', 'permissionOverwrites'];
const CHANNEL_FIELD_LABELS = {
  type: 'type',
  parentId: 'category',
  rateLimitPerUser: 'slowmode',
  permissionOverwrites: 'permissions',
};

function fieldChanges(snapshotValue, currentValue, fields, labels = {}) {
  const changes = [];
  for (const field of fields) {
    const before = snapshotValue[field];
    const now = currentValue[field];
    const same = field === 'permissionOverwrites'
      ? JSON.stringify(before ?? []) === JSON.stringify(now ?? [])
      : before === now;
    if (same) continue;
    changes.push({
      field: labels[field] ?? field,
      from: field === 'permissionOverwrites' ? `${(before ?? []).length} overwrites` : before,
      to: field === 'permissionOverwrites' ? `${(now ?? []).length} overwrites` : now,
    });
  }
  return changes;
}

// Deterministic comparison of a stored snapshot with the server as it is now. Roles and channels
// are matched by ID, so a rename shows as "changed", never as "missing plus extra".
export function diffStructureSnapshot(guild, snapshotId) {
  if (!guild?.id) throw new UserError('A diff needs a server.');
  const snapshot = getStructureSnapshot(guild.id, snapshotId);
  if (!snapshot) throw new UserError('That snapshot no longer exists.');
  const saved = snapshot.data;
  const current = serializeStructure(guild);

  const currentRoles = new Map(current.roles.map((role) => [role.id, role]));
  const savedRoles = new Map((saved.roles ?? []).map((role) => [role.id, role]));
  const missingRoles = [];
  const changedRoles = [];
  for (const role of saved.roles ?? []) {
    if (role.isEveryone) continue;
    const now = currentRoles.get(role.id);
    if (!now) {
      missingRoles.push({ id: role.id, name: role.name, position: role.position, managed: role.managed });
      continue;
    }
    const changes = fieldChanges(role, now, ROLE_FIELDS);
    if (changes.length) changedRoles.push({ id: role.id, name: role.name, currentName: now.name, changes });
  }

  const currentChannels = new Map([...current.categories, ...current.channels].map((channel) => [channel.id, channel]));
  const savedChannels = new Map([...saved.categories ?? [], ...saved.channels ?? []].map((channel) => [channel.id, channel]));
  const missingChannels = [];
  const changedChannels = [];
  for (const channel of [...saved.categories ?? [], ...saved.channels ?? []]) {
    const now = currentChannels.get(channel.id);
    if (!now) {
      missingChannels.push({
        id: channel.id,
        name: channel.name,
        type: channel.type,
        typeName: channel.typeName,
        kind: Number(channel.type) === ChannelType.GuildCategory ? 'category' : 'channel',
        parentId: channel.parentId,
        parentName: channel.parentName,
        position: channel.position,
      });
      continue;
    }
    const changes = fieldChanges(channel, now, CHANNEL_FIELDS, CHANNEL_FIELD_LABELS);
    if (changes.length) changedChannels.push({ id: channel.id, name: channel.name, currentName: now.name, changes });
  }
  const extraChannels = [...current.categories, ...current.channels]
    .filter((channel) => !savedChannels.has(channel.id))
    .map((channel) => ({
      id: channel.id,
      name: channel.name,
      type: channel.type,
      typeName: channel.typeName,
      kind: Number(channel.type) === ChannelType.GuildCategory ? 'category' : 'channel',
      parentName: channel.parentName,
    }));

  const sortById = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  missingRoles.sort(sortById);
  changedRoles.sort(sortById);
  missingChannels.sort(sortById);
  changedChannels.sort(sortById);
  extraChannels.sort(sortById);

  return {
    snapshotId: snapshot.id,
    name: snapshot.name,
    capturedAt: snapshot.createdAt,
    guildName: saved.guildName ?? '',
    hasChanges: Boolean(missingRoles.length || changedRoles.length || missingChannels.length || changedChannels.length),
    missingRoles,
    changedRoles,
    missingChannels,
    changedChannels,
    extraChannels,
  };
}

function botTopPosition(guild) {
  return Number(guild.members?.me?.roles?.highest?.position ?? 0);
}

function roleSkipReason(role, topPosition) {
  if (role.isEveryone) return 'the @everyone role cannot be recreated';
  if (role.managed) return 'the role is managed by an integration';
  if (Number(role.position) >= topPosition) return "the role is at or above the bot's highest role";
  return null;
}

function roleCreatePayload(role) {
  return {
    name: role.name,
    color: role.color ?? 0,
    hoist: Boolean(role.hoist),
    mentionable: Boolean(role.mentionable),
    permissions: BigInt(role.permissions ?? '0'),
  };
}

function roleUpdatePayload(changes, role) {
  const payload = {};
  for (const change of changes) {
    if (change.field === 'permissions') payload.permissions = BigInt(role.permissions ?? '0');
    else if (change.field === 'color') payload.color = role.color ?? 0;
    else if (change.field === 'name') payload.name = role.name;
    else if (change.field === 'hoist') payload.hoist = Boolean(role.hoist);
    else if (change.field === 'mentionable') payload.mentionable = Boolean(role.mentionable);
    else if (change.field === 'position') payload.position = role.position ?? 0;
  }
  return payload;
}

function channelOverwritePayload(guild, overwrites, roleMap = new Map()) {
  const payload = [];
  for (const overwrite of overwrites ?? []) {
    if (overwrite.targetType === 'member') continue; // a member overwrite is personal; restore roles only
    const roleId = roleMap.get(overwrite.targetId) ?? overwrite.targetId;
    const role = guild.roles?.cache?.get?.(roleId);
    if (!role) continue;
    payload.push({
      id: role.id,
      allow: BigInt(overwrite.allow ?? '0'),
      deny: BigInt(overwrite.deny ?? '0'),
    });
  }
  return payload;
}

function channelUpdatePayload(channel, saved, changes) {
  const fields = new Set(changes.map((change) => change.field));
  const payload = {};
  if (fields.has('name')) payload.name = saved.name;
  if (fields.has('position')) payload.position = saved.position ?? 0;
  if (fields.has('category') && channel.parentId !== undefined) payload.parent = saved.parentId ?? null;
  if (TEXT_LIKE_TYPES.has(Number(channel.type))) {
    if (fields.has('topic')) payload.topic = saved.topic ?? null;
    if (fields.has('nsfw')) payload.nsfw = Boolean(saved.nsfw);
    if (fields.has('slowmode')) payload.rateLimitPerUser = saved.rateLimitPerUser ?? 0;
  }
  return payload;
}

function buildRestorePlan(guild, diff, saved, { restoreRoles, restoreChannels }) {
  const top = botTopPosition(guild);
  const savedRoles = new Map((saved.roles ?? []).map((role) => [role.id, role]));
  const savedChannels = new Map([...saved.categories ?? [], ...saved.channels ?? []].map((channel) => [channel.id, channel]));
  const plan = {
    roles: { create: [], update: [], skipped: [] },
    channels: { createCategories: [], create: [], update: [], skipped: [] },
    untouchedExtraChannels: diff.extraChannels.length,
  };

  if (restoreRoles) {
    for (const missing of diff.missingRoles) {
      const role = savedRoles.get(missing.id);
      if (!role) continue;
      const reason = roleSkipReason(role, top);
      if (reason) plan.roles.skipped.push({ id: role.id, name: role.name, reason });
      else plan.roles.create.push({ id: role.id, name: role.name, position: role.position, ...roleCreatePayload(role) });
    }
    for (const changed of diff.changedRoles) {
      const role = savedRoles.get(changed.id);
      if (!role) continue;
      const reason = roleSkipReason(role, top);
      if (reason) plan.roles.skipped.push({ id: role.id, name: role.name, reason });
      else {
        plan.roles.update.push({
          id: role.id,
          name: role.name,
          currentName: changed.currentName,
          changes: changed.changes,
          payload: roleUpdatePayload(changed.changes, role),
        });
      }
    }
  }

  if (restoreChannels) {
    for (const missing of diff.missingChannels) {
      const channel = savedChannels.get(missing.id);
      if (!channel) continue;
      if (!CREATABLE_TYPES.has(Number(channel.type))) {
        plan.channels.skipped.push({ id: channel.id, name: channel.name, reason: `${channel.typeName} channels cannot be recreated` });
        continue;
      }
      const entry = {
        id: channel.id,
        name: channel.name,
        type: Number(channel.type),
        typeName: channel.typeName,
        parentId: channel.parentId,
        parentName: channel.parentName,
        position: channel.position,
        topic: channel.topic,
        nsfw: Boolean(channel.nsfw),
        rateLimitPerUser: Number(channel.rateLimitPerUser ?? 0),
        overwrites: (channel.permissionOverwrites ?? []).filter((overwrite) => overwrite.targetType === 'role').length,
      };
      if (channel.kind === 'category' || Number(channel.type) === ChannelType.GuildCategory) plan.channels.createCategories.push(entry);
      else plan.channels.create.push(entry);
    }
    for (const changed of diff.changedChannels) {
      const channel = savedChannels.get(changed.id);
      if (!channel) continue;
      plan.channels.update.push({
        id: channel.id,
        name: channel.name,
        currentName: changed.currentName,
        changes: changed.changes,
      });
    }
  }

  return plan;
}

function planSummary(plan) {
  return {
    rolesToCreate: plan.roles.create.length,
    rolesToUpdate: plan.roles.update.length,
    categoriesToCreate: plan.channels.createCategories.length,
    channelsToCreate: plan.channels.create.length,
    channelsToUpdate: plan.channels.update.length,
    skipped: plan.roles.skipped.length + plan.channels.skipped.length,
    untouchedExtraChannels: plan.untouchedExtraChannels,
  };
}

// Restores a snapshot. `dryRun: true` (the default) only builds and returns the plan; nothing is
// created or edited. Applying never deletes a channel or a role: it creates what is missing and
// updates what changed, and only roles strictly below the bot's highest role are touched.
export async function restoreStructureSnapshot(guild, snapshotId, {
  dryRun = true,
  restoreRoles = true,
  restoreChannels = true,
  actorId = null,
  now = Date.now(),
} = {}) {
  if (!guild?.id) throw new UserError('A restore needs a server.');
  const snapshot = getStructureSnapshot(guild.id, snapshotId);
  if (!snapshot) throw new UserError('That snapshot no longer exists.');

  const diff = diffStructureSnapshot(guild, snapshotId);
  const plan = buildRestorePlan(guild, diff, snapshot.data, { restoreRoles, restoreChannels });
  const summary = planSummary(plan);

  if (dryRun) return { dryRun: true, snapshotId: snapshot.id, name: snapshot.name, plan, summary };

  ensureTables();
  const createdRoles = [];
  const updatedRoles = [];
  const createdChannels = [];
  const updatedChannels = [];
  const failures = [];
  const roleMap = new Map(); // snapshot role id -> new role id
  const channelMap = new Map(); // snapshot channel id -> new channel id
  const savedChannels = new Map(
    [...snapshot.data.categories ?? [], ...snapshot.data.channels ?? []].map((channel) => [channel.id, channel]),
  );

  for (const entry of plan.roles.create) {
    try {
      const role = await guild.roles.create({
        name: entry.name,
        color: entry.color,
        hoist: entry.hoist,
        mentionable: entry.mentionable,
        permissions: entry.permissions,
        reason: 'Melon Shield structure restore',
      });
      if (role) {
        roleMap.set(entry.id, role.id);
        createdRoles.push({ id: role.id, name: role.name ?? entry.name });
        if (Number(entry.position) > 0 && typeof role.setPosition === 'function') {
          try {
            await role.setPosition(entry.position);
          } catch {
            // The role exists; its position needs Manage Roles above it, which was checked above.
          }
        }
      }
    } catch (error) {
      failures.push({ kind: 'role', name: entry.name, error: error.message });
    }
  }

  for (const entry of plan.roles.update) {
    try {
      const role = guild.roles.cache.get(entry.id);
      if (!role) continue;
      await role.edit({ ...entry.payload, reason: 'Melon Shield structure restore' });
      updatedRoles.push({ id: entry.id, name: entry.name });
    } catch (error) {
      failures.push({ kind: 'role', name: entry.name, error: error.message });
    }
  }

  // Categories first, so a recreated channel can be placed inside a recreated category.
  for (const entry of plan.channels.createCategories) {
    try {
      const channel = await guild.channels.create({
        name: entry.name,
        type: ChannelType.GuildCategory,
        position: entry.position,
        reason: 'Melon Shield structure restore',
      });
      if (channel) {
        channelMap.set(entry.id, channel.id);
        createdChannels.push({ id: channel.id, name: channel.name ?? entry.name, type: 'category' });
      }
    } catch (error) {
      failures.push({ kind: 'category', name: entry.name, error: error.message });
    }
  }

  const resolveParent = (parentId) => {
    if (!parentId) return null;
    if (channelMap.has(parentId)) return channelMap.get(parentId);
    return guild.channels.cache.has(parentId) ? parentId : null;
  };

  for (const entry of plan.channels.create) {
    try {
      const saved = savedChannels.get(entry.id);
      const overwrites = channelOverwritePayload(guild, saved?.permissionOverwrites, roleMap);
      const channel = await guild.channels.create({
        name: entry.name,
        type: entry.type,
        parent: resolveParent(entry.parentId) ?? undefined,
        position: entry.position,
        reason: 'Melon Shield structure restore',
        ...(TEXT_LIKE_TYPES.has(entry.type)
          ? { topic: entry.topic ?? null, nsfw: entry.nsfw, rateLimitPerUser: entry.rateLimitPerUser }
          : {}),
        ...(overwrites.length ? { permissionOverwrites: overwrites } : {}),
      });
      if (channel) {
        channelMap.set(entry.id, channel.id);
        createdChannels.push({ id: channel.id, name: channel.name ?? entry.name, type: entry.typeName });
      }
    } catch (error) {
      failures.push({ kind: 'channel', name: entry.name, error: error.message });
    }
  }

  for (const entry of plan.channels.update) {
    try {
      const channel = guild.channels.cache.get(entry.id);
      const saved = savedChannels.get(entry.id);
      if (!channel || !saved) continue;
      const payload = channelUpdatePayload(channel, saved, entry.changes);
      if (entry.changes.some((change) => change.field === 'permissions')) {
        const overwrites = channelOverwritePayload(guild, saved.permissionOverwrites, roleMap);
        if (overwrites.length) payload.permissionOverwrites = overwrites;
      }
      if (Object.keys(payload).length) {
        await channel.edit({ ...payload, reason: 'Melon Shield structure restore' });
        updatedChannels.push({ id: entry.id, name: entry.name });
      }
    } catch (error) {
      failures.push({ kind: 'channel', name: entry.name, error: error.message });
    }
  }

  return {
    dryRun: false,
    snapshotId: snapshot.id,
    name: snapshot.name,
    plan,
    summary,
    applied: { createdRoles, updatedRoles, createdChannels, updatedChannels, failures },
    restoredAt: now,
    actorId: idOf(actorId),
  };
}
