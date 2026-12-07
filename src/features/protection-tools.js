// Protection tools: role persistence and channel/server lockdown.
//
// Role persistence remembers the roles a member had when they left and gives the safe ones back when
// they rejoin. A saved role is only ever handed back after the same checks a role menu goes through
// (givenRoleProblem against the bot's own member, plus a position check): no administrator-level
// permission and nothing at or above the bot's highest role, so a rejoin can never escalate anyone.
// Managed roles and @everyone are never saved.
//
// Lockdown records the exact @everyone overwrite of a channel in lockdown_snapshots before it touches
// the channel, then puts that state back bit for bit: a channel that had no overwrite gets none back,
// and a channel with custom @everyone permissions gets exactly those bits again. Overwrites for
// members and for other roles are never read or written, so per-channel exceptions survive a lockdown.
//
// The raid shield (src/shield.js) records its own measures in the same table. Its rows carry no
// @everyone state, so this module never restores them and each snapshot written here also carries the
// tri-state flags the shield reads, which keeps a raid lift over one of these locks consistent.
import {
  ChannelType,
  Events,
  MessageFlags,
  PermissionFlagsBits as P,
  PermissionsBitField,
  SlashCommandBuilder,
  time,
  TimestampStyles,
} from 'discord.js';
import { db, kv, sql } from '../db.js';
import { emitEvent } from '../event-bus.js';
import { getGuild } from '../settings.js';
import { embed, note, reply, theme } from '../theme.js';
import { ID_RE, UserError, givenRoleProblem } from '../util.js';

const DAY_MS = 86_400_000;
const MAX_IGNORED_ROLES = 100;
const MAX_ROLE_IDS = 250;
const MAX_AGE_LIMIT = 3650; // ten years
const MAX_SOURCE_LENGTH = 40;
const MAX_REASON_LENGTH = 500;

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  ignoredRoleIds: [],
  maxAgeDays: 90,
  restoreOnRejoin: true,
});

const configKey = (guildId) => `rolepersist:config:${guildId}`;

// ---- Schema -----------------------------------------------------------------------------------
//
// Both tables belong to migration 5 (src/migrations.js). The same DDL is repeated here so the module
// also works on its own, for example in a test against a fresh DATA_DIR. IF NOT EXISTS makes the
// call harmless in production, where the migration runner has already created them.

let tablesReady = false;

function ensureTables() {
  if (tablesReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS persisted_roles (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role_ids TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'manual',
      expires_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_persisted_roles_expiry ON persisted_roles (guild_id, expires_at);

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

try {
  ensureTables();
} catch (error) {
  // Startup must not fail over this: every function below calls ensureTables() again.
  console.warn(`[protection-tools] could not prepare tables: ${error.message}`);
}

// ---- Role persistence: settings ---------------------------------------------------------------

// Reads the stored id list without throwing, so a damaged row cannot break a member event. Saves
// still validate strictly below.
function storedIdList(value, max = Infinity) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const id of value) {
    if (typeof id !== 'string' || !ID_RE.test(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

// A list the caller is saving: every entry must be a valid snowflake, and the list has a hard cap.
function roleIdList(value, { max = MAX_IGNORED_ROLES, label = 'The list' } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new UserError(`${label} must be a list of role IDs.`);
  const out = [];
  for (const id of value) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new UserError(`${label} must hold valid role IDs.`);
    if (!out.includes(id)) out.push(id);
    if (out.length > max) throw new UserError(`${label} can hold at most ${max} roles.`);
  }
  return out;
}

function integerInRange(value, min, max, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new UserError(`${label} must be a whole number between ${min} and ${max}.`);
  }
  return number;
}

// The stored config, always complete: a key added to DEFAULT_CONFIG appears here after an upgrade.
export function getRolePersistConfig(guildId) {
  const stored = kv.get(configKey(String(guildId))) ?? {};
  return {
    enabled: stored.enabled === true,
    ignoredRoleIds: storedIdList(stored.ignoredRoleIds, MAX_IGNORED_ROLES),
    maxAgeDays: Number.isInteger(stored.maxAgeDays)
      ? Math.min(MAX_AGE_LIMIT, Math.max(0, stored.maxAgeDays))
      : DEFAULT_CONFIG.maxAgeDays,
    restoreOnRejoin: stored.restoreOnRejoin !== false,
  };
}

// Saves a partial change. Every value is checked before anything is written, so a bad patch never
// leaves half a config behind.
export function saveRolePersistConfig(guildId, patch = {}) {
  const id = String(guildId ?? '').trim();
  if (!ID_RE.test(id)) throw new UserError('That server ID is not valid.');
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new UserError('Settings must be an object.');

  const next = { ...getRolePersistConfig(id) };

  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') throw new UserError('Role persistence must be on or off.');
    next.enabled = patch.enabled;
  }
  if ('restoreOnRejoin' in patch) {
    if (typeof patch.restoreOnRejoin !== 'boolean') throw new UserError('Restore on rejoin must be on or off.');
    next.restoreOnRejoin = patch.restoreOnRejoin;
  }
  if ('ignoredRoleIds' in patch) {
    next.ignoredRoleIds = roleIdList(patch.ignoredRoleIds, { max: MAX_IGNORED_ROLES, label: 'Ignored roles' });
  }
  if ('maxAgeDays' in patch) {
    next.maxAgeDays = integerInRange(patch.maxAgeDays, 0, MAX_AGE_LIMIT, 'Keep roles for this many days');
  }

  kv.set(configKey(id), next);
  return next;
}

// ---- Role persistence: stored roles -----------------------------------------------------------

function persistedRow(row) {
  if (!row) return null;
  let roleIds = [];
  try {
    roleIds = JSON.parse(row.role_ids ?? '[]');
  } catch {
    roleIds = [];
  }
  const expiresAt = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at);
  const updatedAt = Number(row.updated_at);
  return {
    guildId: row.guild_id,
    userId: row.user_id,
    roleIds: storedIdList(roleIds, MAX_ROLE_IDS),
    source: row.source ?? 'manual',
    expiresAt,
    updatedAt,
    expired: expiresAt !== null && expiresAt <= Date.now(),
  };
}

// Stores the roles a member had. `expires_at` comes from the current config, so a later config change
// cannot resurrect a save older than the new limit: the restore path checks both clocks.
export function savePersistedRoles(guildId, userId, roleIds, { source = 'manual' } = {}) {
  ensureTables();
  const guild = String(guildId ?? '').trim();
  const user = String(userId ?? '').trim();
  if (!ID_RE.test(guild) || !ID_RE.test(user)) throw new UserError('That server or member ID is not valid.');
  if (!Array.isArray(roleIds)) throw new UserError('Saved roles must be a list of role IDs.');

  const ids = storedIdList(roleIds, MAX_ROLE_IDS);
  const now = Date.now();
  const config = getRolePersistConfig(guild);
  const expiresAt = config.maxAgeDays > 0 ? now + config.maxAgeDays * DAY_MS : null;
  const from = String(source || 'manual').slice(0, MAX_SOURCE_LENGTH);

  sql(
    `INSERT INTO persisted_roles (guild_id, user_id, role_ids, source, expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, user_id) DO UPDATE SET
       role_ids = excluded.role_ids, source = excluded.source,
       expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
  ).run(guild, user, JSON.stringify(ids), from, expiresAt, now);

  return { guildId: guild, userId: user, roleIds: ids, source: from, expiresAt, updatedAt: now, expired: false };
}

// The saved record, or null. `expired` also accounts for a config limit lowered after the save.
export function getPersistedRoles(guildId, userId) {
  ensureTables();
  const guild = String(guildId ?? '').trim();
  const user = String(userId ?? '').trim();
  if (!ID_RE.test(guild) || !ID_RE.test(user)) return null;

  const record = persistedRow(sql('SELECT * FROM persisted_roles WHERE guild_id = ? AND user_id = ?').get(guild, user));
  if (!record) return null;

  const config = getRolePersistConfig(guild);
  const staleByAge = config.maxAgeDays > 0 && Date.now() - record.updatedAt > config.maxAgeDays * DAY_MS;
  return { ...record, expired: record.expired || staleByAge };
}

// Newest first, with the total, so the dashboard can page through every save.
export function listPersistedRoles(guildId, { limit = 50, offset = 0 } = {}) {
  ensureTables();
  const guild = String(guildId ?? '').trim();
  if (!ID_RE.test(guild)) return { items: [], total: 0, limit: 0, offset: 0 };

  const size = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
  const skip = Math.max(0, Number.parseInt(offset, 10) || 0);
  const rows = sql(
    'SELECT * FROM persisted_roles WHERE guild_id = ? ORDER BY updated_at DESC, user_id ASC LIMIT ? OFFSET ?',
  ).all(guild, size, skip);
  const { total } = sql('SELECT COUNT(*) AS total FROM persisted_roles WHERE guild_id = ?').get(guild);
  return { items: rows.map(persistedRow), total: Number(total), limit: size, offset: skip };
}

// Returns true when a record was there and is now gone.
export function clearPersistedRoles(guildId, userId) {
  ensureTables();
  const guild = String(guildId ?? '').trim();
  const user = String(userId ?? '').trim();
  if (!ID_RE.test(guild) || !ID_RE.test(user)) return false;
  return sql('DELETE FROM persisted_roles WHERE guild_id = ? AND user_id = ?').run(guild, user).changes > 0;
}

// Decides which saved roles may be handed back. Every refusal is named, so the event trail explains
// itself. This is the safety gate: no administrator-level permission, nothing at or above the bot.
export function selectRestorableRoles(guild, roleIds, { me, ignoredRoleIds = [], member = null } = {}) {
  const roles = [];
  const skipped = [];
  const ignored = new Set((ignoredRoleIds ?? []).map(String));

  for (const id of roleIds ?? []) {
    const role = guild?.roles?.cache?.get?.(String(id)) ?? null;
    if (!role) {
      skipped.push({ id: String(id), reason: 'This role no longer exists.' });
      continue;
    }
    if (role.id === guild.id || role.name === '@everyone') {
      skipped.push({ id: role.id, reason: '@everyone is not a saved role.' });
      continue;
    }
    if (role.managed) {
      skipped.push({ id: role.id, reason: 'The role is managed by an integration.' });
      continue;
    }
    if (ignored.has(role.id)) {
      skipped.push({ id: role.id, reason: 'The role is on the ignore list.' });
      continue;
    }
    const problem = givenRoleProblem(role, me);
    if (problem) {
      skipped.push({ id: role.id, reason: problem });
      continue;
    }
    // givenRoleProblem already compares positions, but a role exactly at the bot's highest position is
    // worth refusing explicitly in case the two checks ever drift apart.
    if (me && me.roles?.highest && me.roles.highest.comparePositionTo(role) <= 0) {
      skipped.push({ id: role.id, reason: "The role is not below the bot's highest role." });
      continue;
    }
    if (member?.roles?.cache?.has?.(role.id)) continue; // already has it
    roles.push(role);
  }
  return { roles, skipped };
}

// ---- Role persistence: member events ----------------------------------------------------------

function moduleActive(guildId) {
  try {
    return getGuild(guildId).modules?.moderation !== false;
  } catch {
    return false;
  }
}

function guard(label, handler) {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (error) {
      console.warn(`[protection-tools] ${label} failed: ${error.message}`);
    }
  };
}

// Roles worth remembering: not @everyone, not integration-managed, not on the ignore list.
function saveableRoleIds(member) {
  const guild = member.guild;
  const ignored = new Set(getRolePersistConfig(guild.id).ignoredRoleIds);
  const ids = [];
  for (const role of member.roles?.cache?.values?.() ?? []) {
    if (role.id === guild.id || role.name === '@everyone') continue;
    if (role.managed) continue;
    if (ignored.has(role.id)) continue;
    ids.push(role.id);
    if (ids.length >= MAX_ROLE_IDS) break;
  }
  return ids;
}

async function onMemberRemove(member) {
  if (!member?.guild || !member.id || member.user?.bot) return;
  if (!moduleActive(member.guild.id)) return;
  const config = getRolePersistConfig(member.guild.id);
  if (!config.enabled) return;

  const source = member.partial === true ? await member.fetch().catch(() => member) : member;
  const roleIds = saveableRoleIds(source);
  // Leaving with no roles must not erase an earlier save: that is exactly what a stripped-role raid
  // victim looks like, and their old roles are the ones worth giving back.
  if (!roleIds.length) return;

  savePersistedRoles(member.guild.id, member.id, roleIds, { source: 'leave' });
  emitEvent('rolepersist.saved', {
    guildId: member.guild.id,
    targetId: member.id,
    summary: `Saved ${roleIds.length} role${roleIds.length === 1 ? '' : 's'} for ${member.user?.username ?? member.id}`,
    data: { roleIds, roleCount: roleIds.length },
  });
}

async function onMemberAdd(member) {
  if (!member?.guild || !member.id || member.user?.bot) return;
  if (!moduleActive(member.guild.id)) return;
  const guild = member.guild;
  const config = getRolePersistConfig(guild.id);
  if (!config.enabled || !config.restoreOnRejoin) return;

  const saved = getPersistedRoles(guild.id, member.id);
  if (!saved || !saved.roleIds.length) return;
  if (saved.expired) {
    clearPersistedRoles(guild.id, member.id);
    emitEvent('rolepersist.expired', {
      guildId: guild.id,
      targetId: member.id,
      summary: 'Saved roles were too old to restore.',
      data: { roleCount: saved.roleIds.length },
    });
    return;
  }

  const me = guild.members?.me ?? await guild.members?.fetchMe?.().catch(() => null);
  if (!me) return;
  if (!me.permissions.has(P.ManageRoles)) {
    console.warn(`[protection-tools] Cannot restore roles in ${guild.id}: the bot lacks Manage Roles.`);
    return;
  }

  const { roles, skipped } = selectRestorableRoles(guild, saved.roleIds, {
    me,
    ignoredRoleIds: config.ignoredRoleIds,
    member,
  });

  let restored = 0;
  if (roles.length) {
    try {
      await member.roles.add(roles, 'Role persistence: member rejoined');
      restored = roles.length;
    } catch (error) {
      // One stubborn role must not lose the rest.
      for (const role of roles) {
        try {
          await member.roles.add(role, 'Role persistence: member rejoined');
          restored += 1;
        } catch (inner) {
          skipped.push({ id: role.id, reason: inner.message });
        }
      }
      console.warn(`[protection-tools] Bulk role restore failed in ${guild.id}: ${error.message}`);
    }
  }

  clearPersistedRoles(guild.id, member.id);
  emitEvent('rolepersist.restored', {
    guildId: guild.id,
    targetId: member.id,
    summary: `Restored ${restored} of ${saved.roleIds.length} saved roles`,
    data: { restored, skipped: skipped.map((entry) => entry.id), reasons: skipped.map((entry) => entry.reason) },
  });
}

// ---- Lockdown: snapshots ----------------------------------------------------------------------

const LOCK_ACTIVE = 'restored_at IS NULL';
const LOCK_MODES = new Set(['channel', 'server']);

function parseState(text) {
  try {
    const value = JSON.parse(text ?? '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function snapshotRow(row) {
  const previousState = parseState(row.previous_state);
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    channelId: row.channel_id,
    channelName: row.channel_name ?? null,
    mode: row.mode ?? 'lock',
    previousState,
    // True only for a snapshot this module can put back exactly. Raid shield rows share the table and
    // carry a different shape, so they are listed but never restored from here.
    restorable: Boolean(lockdownStateOf(previousState)),
    reason: row.reason ?? null,
    startedBy: row.started_by ?? null,
    startedAt: Number(row.started_at),
    restoredAt: row.restored_at === null || row.restored_at === undefined ? null : Number(row.restored_at),
    restoredBy: row.restored_by ?? null,
  };
}

// The @everyone state this module saved, or null when the row belongs to another feature.
function lockdownStateOf(previousState) {
  const saved = previousState?.everyone;
  if (!saved || typeof saved !== 'object') return null;
  const hadOverwrite = saved.hadOverwrite ?? saved.exists ?? saved.existed;
  if (typeof hadOverwrite !== 'boolean') return null;
  return { hadOverwrite, allow: saved.allow, deny: saved.deny };
}

// Reads a saved bitfield. Returns null for anything that is not a whole, non-negative number of bits.
function savedBits(value) {
  try {
    const bits = BigInt(typeof value === 'string' ? value.trim() : String(value ?? '0'));
    return bits >= 0n ? bits : null;
  } catch {
    return null;
  }
}

function activeRows(guildId, channelId = null) {
  const guild = String(guildId ?? '').trim();
  if (!ID_RE.test(guild)) return [];
  if (channelId === null) {
    return sql(
      `SELECT * FROM lockdown_snapshots WHERE guild_id = ? AND ${LOCK_ACTIVE} ORDER BY started_at DESC, id DESC`,
    ).all(guild);
  }
  return sql(
    `SELECT * FROM lockdown_snapshots WHERE guild_id = ? AND channel_id = ? AND ${LOCK_ACTIVE} ORDER BY id DESC`,
  ).all(guild, String(channelId));
}

// Every lock still in force, newest first. `restorable` tells the caller which rows this module owns.
export function listActiveLockdowns(guildId) {
  ensureTables();
  return activeRows(guildId).map(snapshotRow);
}

function ownSnapshot(guildId, channelId) {
  for (const row of activeRows(guildId, channelId)) {
    const snapshot = snapshotRow(row);
    if (snapshot.restorable) return snapshot;
  }
  return null;
}

function otherSnapshot(guildId, channelId) {
  return activeRows(guildId, channelId).map(snapshotRow).find((snapshot) => !snapshot.restorable) ?? null;
}

// ---- Lockdown: exact @everyone overwrites -----------------------------------------------------

const VOICE_LIKE = new Set([ChannelType.GuildVoice, ChannelType.GuildStageVoice].filter((t) => typeof t === 'number'));
const TEXT_LIKE = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
].filter((type) => typeof type === 'number'));

// The send-style permissions a lockdown denies for @everyone. Same set the raid shield uses, so the
// tri-state values saved alongside each snapshot mean the same thing to both features.
const LOCK_FLAGS = {
  SendMessages: P.SendMessages,
  SendMessagesInThreads: P.SendMessagesInThreads,
  CreatePublicThreads: P.CreatePublicThreads,
  CreatePrivateThreads: P.CreatePrivateThreads,
  AddReactions: P.AddReactions,
};
const TEXT_DENY = Object.values(LOCK_FLAGS).reduce((mask, flag) => mask | BigInt(flag), 0n);
const VOICE_DENY = BigInt(P.Connect) | BigInt(P.Speak) | BigInt(P.Stream);

// Every permission name this discord.js version knows. A bit outside this mask cannot be written back
// through a named option, and dropping it silently would break the promise of an exact restore.
const KNOWN_BITS = Object.values(PermissionsBitField.Flags).reduce((mask, flag) => mask | BigInt(flag), 0n);

function lockdownBits(channel) {
  return VOICE_LIKE.has(Number(channel.type)) || channel.isVoiceBased?.() === true ? VOICE_DENY : TEXT_DENY;
}

// Writes one exact overwrite: only the bits in `allowBits` and `denyBits` end up set. Building the
// option map from the bitfields (instead of letting discord.js merge with the cached overwrite) is
// what makes the restore exact, and the guard above refuses a state that would lose a permission.
async function writeEveryoneOverwrite(channel, allowBits, denyBits, reason) {
  if ((allowBits | denyBits) & ~KNOWN_BITS) {
    throw new UserError(
      "That overwrite holds a permission this bot version does not know, so it cannot be put back exactly. Update the bot and try again.",
    );
  }
  const options = {};
  for (const flag of new PermissionsBitField(allowBits).toArray()) options[flag] = true;
  for (const flag of new PermissionsBitField(denyBits).toArray()) options[flag] = false;
  await channel.permissionOverwrites.create(channel.guild.roles.everyone, options, { reason });
}

function requireManageRoles(me) {
  if (!me) throw new UserError('I could not check my own permissions in this server.');
  if (!me.permissions?.has?.(P.ManageRoles)) {
    throw new UserError('I need the Manage Roles permission to change channel permissions.');
  }
}

function actorIdOf(value) {
  const id = String(value ?? '').trim();
  return ID_RE.test(id) ? id : null;
}

function lockReason(reason, fallback) {
  const text = String(reason ?? '').trim();
  return (text || fallback).slice(0, MAX_REASON_LENGTH);
}

// Builds the state saved before a lock. `everyone` is what this module restores; the tri-state flags
// and `existed` are what the raid shield reads, so its lift path stays consistent over these rows.
function snapshotState(channel, hadOverwrite, allowBits, denyBits, appliedAllow, appliedDeny) {
  const state = {
    everyone: { hadOverwrite, allow: String(allowBits), deny: String(denyBits) },
    existed: hadOverwrite,
    applied: { allow: String(appliedAllow), deny: String(appliedDeny) },
  };
  for (const [name, flag] of Object.entries(LOCK_FLAGS)) {
    const bit = BigInt(flag);
    state[name] = !hadOverwrite ? null : allowBits & bit ? true : denyBits & bit ? false : null;
  }
  return state;
}

// Locks one channel and returns the saved snapshot. Calling it twice is safe: the second call returns
// the original snapshot and changes nothing. The row is written first, so a lock can never exist
// without its record.
export async function lockChannel(channel, { actorId = null, reason = null, mode = 'channel' } = {}) {
  ensureTables();
  const guild = channel?.guild;
  if (!guild || !channel?.permissionOverwrites) throw new UserError("That channel can't be locked.");
  if (channel.isThread?.() === true) throw new UserError("Threads can't be locked. Lock their parent channel instead.");
  if (channel.isDMBased?.() === true) throw new UserError("Direct messages can't be locked.");
  if (!LOCK_MODES.has(mode)) throw new UserError('A lock is either a channel lock or a server lock.');

  const existing = ownSnapshot(guild.id, channel.id);
  if (existing) return { snapshot: existing, alreadyLocked: true };
  if (otherSnapshot(guild.id, channel.id)) {
    throw new UserError('That channel is locked by the raid shield. Lift that measure before locking it here.');
  }

  requireManageRoles(guild.members?.me);

  const everyone = guild.roles.everyone;
  const current = channel.permissionOverwrites.cache?.get?.(everyone.id) ?? null;
  // The exact state to put back: whether an overwrite existed, and its allow/deny bits as decimal
  // strings (BigInt does not survive JSON).
  const hadOverwrite = Boolean(current);
  const allowBits = hadOverwrite ? BigInt(current.allow.bitfield) : 0n;
  const denyBits = hadOverwrite ? BigInt(current.deny.bitfield) : 0n;

  const deny = lockdownBits(channel);
  // Keep whatever the channel already allowed, add the lockdown denies, never leave a bit in both.
  const appliedAllow = allowBits & ~deny;
  const appliedDeny = denyBits | deny;

  const state = snapshotState(channel, hadOverwrite, allowBits, denyBits, appliedAllow, appliedDeny);
  const now = Date.now();
  const inserted = sql(
    `INSERT INTO lockdown_snapshots
       (guild_id, channel_id, channel_name, mode, previous_state, reason, started_by, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    guild.id,
    channel.id,
    channel.name ?? null,
    mode,
    JSON.stringify(state),
    reason ? lockReason(reason, 'Lockdown') : null,
    actorIdOf(actorId),
    now,
  );
  const id = Number(inserted.lastInsertRowid);

  try {
    await writeEveryoneOverwrite(channel, appliedAllow, appliedDeny, lockReason(reason, 'Channel lockdown'));
  } catch (error) {
    // Nothing was locked, so nothing may claim to have been: drop the record and surface the reason.
    sql('DELETE FROM lockdown_snapshots WHERE id = ?').run(id);
    throw error;
  }

  const snapshot = snapshotRow(sql('SELECT * FROM lockdown_snapshots WHERE id = ?').get(id));

  emitEvent('lockdown.started', {
    guildId: guild.id,
    actorId: actorIdOf(actorId),
    targetId: channel.id,
    summary: `Locked #${channel.name ?? channel.id}`,
    data: {
      channelId: channel.id,
      channelName: channel.name ?? null,
      mode,
      hadOverwrite,
      reason: reason ? lockReason(reason, 'Lockdown') : null,
    },
  });

  return { snapshot, alreadyLocked: false };
}

// Puts the exact saved @everyone state back: channels that had no overwrite lose it again, channels
// that had one get exactly their old allow/deny bits. No other overwrite is read or written.
async function restoreSnapshot(snapshot, channel, { actorId = null, reason = null } = {}) {
  const saved = lockdownStateOf(snapshot.previousState);
  if (!saved) {
    throw new UserError('This lock has no saved @everyone state, so it cannot be restored from here.');
  }
  const allowBits = savedBits(saved.allow);
  const denyBits = savedBits(saved.deny);
  if (allowBits === null || denyBits === null) {
    throw new UserError('The saved permission state for this lock is damaged, so it cannot be restored safely.');
  }

  if (saved.hadOverwrite) {
    await writeEveryoneOverwrite(channel, allowBits, denyBits, lockReason(reason, 'Lockdown ended'));
  } else if (channel.permissionOverwrites.cache?.has?.(channel.guild.roles.everyone.id)) {
    await channel.permissionOverwrites.delete(channel.guild.roles.everyone, lockReason(reason, 'Lockdown ended'));
  }

  const restoredAt = Date.now();
  sql('UPDATE lockdown_snapshots SET restored_at = ?, restored_by = ? WHERE id = ?').run(
    restoredAt,
    actorIdOf(actorId),
    snapshot.id,
  );

  emitEvent('lockdown.ended', {
    guildId: snapshot.guildId,
    actorId: actorIdOf(actorId),
    targetId: snapshot.channelId,
    summary: `Unlocked #${snapshot.channelName ?? snapshot.channelId}`,
    data: {
      channelId: snapshot.channelId,
      channelName: snapshot.channelName,
      mode: snapshot.mode,
      hadOverwrite: saved.hadOverwrite,
      reason: reason ? lockReason(reason, 'Lockdown ended') : null,
    },
  });

  return snapshotRow(sql('SELECT * FROM lockdown_snapshots WHERE id = ?').get(snapshot.id));
}

export async function unlockChannel(channel, { actorId = null, reason = null } = {}) {
  ensureTables();
  const guild = channel?.guild;
  if (!guild || !channel?.permissionOverwrites) throw new UserError("That channel can't be unlocked.");
  if (channel.isThread?.() === true) throw new UserError("Threads can't be locked, so there is nothing to unlock.");

  const snapshot = ownSnapshot(guild.id, channel.id);
  if (!snapshot) {
    if (otherSnapshot(guild.id, channel.id)) {
      throw new UserError('That channel is locked by the raid shield, not by /lockdown.');
    }
    throw new UserError('That channel is not locked.');
  }

  requireManageRoles(guild.members?.me);
  return restoreSnapshot(snapshot, channel, { actorId, reason });
}

// Channels a server lockdown covers: text-like channels @everyone can currently see. Threads and
// voice rooms are left alone.
function lockableChannels(guild) {
  const everyone = guild.roles?.everyone;
  return [...(guild.channels?.cache?.values?.() ?? [])].filter((channel) => {
    if (!channel || !TEXT_LIKE.has(Number(channel.type))) return false;
    if (channel.isThread?.() === true) return false;
    const permissions = everyone ? channel.permissionsFor?.(everyone) : null;
    return Boolean(permissions?.has?.(P.ViewChannel));
  });
}

// Locks every public text channel, saving the exact snapshot of each. A channel that fails is
// reported by id and left untouched; the rest still lock.
export async function lockServer(guild, { actorId = null, reason = null, channelIds = null } = {}) {
  ensureTables();
  if (!guild?.channels?.cache) throw new UserError('That server could not be loaded.');
  requireManageRoles(guild.members?.me);

  const wanted = Array.isArray(channelIds) && channelIds.length
    ? channelIds.map((id) => guild.channels.cache.get(String(id))).filter(Boolean)
    : lockableChannels(guild);
  if (!wanted.length) throw new UserError('There are no public text channels I can lock.');

  const locked = [];
  const failed = [];
  const skipped = [];
  for (const channel of wanted) {
    try {
      const result = await lockChannel(channel, { actorId, reason, mode: 'server' });
      if (result.alreadyLocked) skipped.push(channel.id);
      else locked.push(channel.id);
    } catch (error) {
      failed.push({ channelId: channel.id, error: error.message });
    }
  }

  if (locked.length) {
    emitEvent('lockdown.started', {
      guildId: guild.id,
      actorId: actorIdOf(actorId),
      summary: `Locked ${locked.length} channel${locked.length === 1 ? '' : 's'}`,
      data: {
        mode: 'server',
        channelIds: locked,
        count: locked.length,
        skipped,
        failed: failed.map((entry) => entry.channelId),
        reason: reason ? lockReason(reason, 'Server lockdown') : null,
      },
    });
  }

  return { locked, skipped, failed };
}

// Unlocks every channel this module locked and restores each one exactly. Raid shield measures in the
// same table are left for the shield to lift and reported as skipped, so a server unlock never touches
// a lock it cannot put back.
export async function unlockServer(guild, { actorId = null, reason = null } = {}) {
  ensureTables();
  if (!guild?.channels?.cache) throw new UserError('That server could not be loaded.');
  requireManageRoles(guild.members?.me);

  const snapshots = listActiveLockdowns(guild.id);
  if (!snapshots.length) throw new UserError('No channel in this server is locked.');

  const unlocked = [];
  const failed = [];
  let skipped = 0;
  for (const snapshot of snapshots) {
    if (!snapshot.restorable) {
      skipped += 1;
      continue;
    }
    const channel = guild.channels.cache.get(snapshot.channelId)
      ?? await guild.channels.fetch?.(snapshot.channelId).catch(() => null);
    if (!channel) {
      // A deleted channel cannot be restored; it must not stay on the active list forever.
      sql('UPDATE lockdown_snapshots SET restored_at = ?, restored_by = ? WHERE id = ?').run(
        Date.now(),
        actorIdOf(actorId),
        snapshot.id,
      );
      failed.push({ channelId: snapshot.channelId, error: 'The channel no longer exists.' });
      continue;
    }
    try {
      await restoreSnapshot(snapshot, channel, { actorId, reason });
      unlocked.push(snapshot.channelId);
    } catch (error) {
      failed.push({ channelId: snapshot.channelId, error: error.message });
    }
  }

  if (!unlocked.length && !failed.length && skipped) {
    throw new UserError('Every active lock here belongs to the raid shield. Lift it with /shield instead.');
  }

  if (unlocked.length) {
    emitEvent('lockdown.ended', {
      guildId: guild.id,
      actorId: actorIdOf(actorId),
      summary: `Unlocked ${unlocked.length} channel${unlocked.length === 1 ? '' : 's'}`,
      data: {
        mode: 'server',
        channelIds: unlocked,
        count: unlocked.length,
        failed: failed.map((entry) => entry.channelId),
        reason: reason ? lockReason(reason, 'Server lockdown ended') : null,
      },
    });
  }

  return { unlocked, failed, skipped };
}

// ---- Slash command ----------------------------------------------------------------------------

function ensureCommander(interaction) {
  const permissions = interaction.memberPermissions;
  if (!permissions?.has(P.ManageChannels) && !permissions?.has(P.ManageGuild)) {
    throw new UserError('You need Manage Channels or Manage Server to use /lockdown.');
  }
}

function targetChannel(interaction) {
  const channel = interaction.options.getChannel('channel') ?? interaction.channel;
  if (!channel?.guild || !channel.permissionOverwrites) throw new UserError('Pick a channel in this server.');
  return channel;
}

const reasonOption = (o) => o
  .setName('reason')
  .setDescription('Why, shown in the audit log and on the lock')
  .setMaxLength(200)
  .setRequired(false);

const channelOption = (o) => o
  .setName('channel')
  .setDescription('Channel (defaults to this one)')
  .addChannelTypes(
    ChannelType.GuildText,
    ChannelType.GuildAnnouncement,
    ChannelType.GuildForum,
    ChannelType.GuildVoice,
    ChannelType.GuildStageVoice,
  )
  .setRequired(false);

function lockLabel(lock) {
  if (lock.restorable) return lock.mode === 'server' ? 'server lockdown' : 'channel lockdown';
  return lock.mode === 'slowmode' ? 'raid shield slowmode' : 'raid shield lockdown';
}

const lockdown = {
  data: new SlashCommandBuilder()
    .setName('lockdown')
    .setDescription('Lock channels so members cannot talk, and put their permissions back exactly')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand((s) => s
      .setName('channel')
      .setDescription('Lock one channel')
      .addChannelOption(channelOption)
      .addStringOption(reasonOption))
    .addSubcommand((s) => s
      .setName('unlock')
      .setDescription('Unlock one channel and restore its exact permissions')
      .addChannelOption(channelOption)
      .addStringOption(reasonOption))
    .addSubcommand((s) => s
      .setName('server')
      .setDescription('Lock every public text channel')
      .addStringOption(reasonOption))
    .addSubcommand((s) => s
      .setName('unlock-server')
      .setDescription('Unlock every channel locked here and restore its exact permissions')
      .addStringOption(reasonOption))
    .addSubcommand((s) => s
      .setName('status')
      .setDescription('Show which channels are locked')),

  async run(interaction) {
    ensureCommander(interaction);
    const sub = interaction.options.getSubcommand();
    const t = theme(interaction.guildId);
    const reason = interaction.options.getString('reason')?.trim() || null;
    const actorId = interaction.user.id;

    if (sub === 'status') {
      const locks = listActiveLockdowns(interaction.guildId);
      const lines = locks.slice(0, 20).map((lock) => {
        const when = time(Math.floor(lock.startedAt / 1000), TimestampStyles.RelativeTime);
        const by = lock.startedBy ? ` by <@${lock.startedBy}>` : '';
        return `${t.e('lock')} <#${lock.channelId}> · ${lockLabel(lock)} · started ${when}${by}`;
      });
      if (locks.length > 20) lines.push(`…and ${locks.length - 20} more.`);
      const text = locks.length
        ? `**${locks.length}** channel${locks.length === 1 ? '' : 's'} locked right now.\n\n${lines.join('\n')}`
        : 'No channels are locked.';
      await reply(interaction, {
        embeds: [embed(t, { title: `${t.e('lock')} Lockdown status`, text })],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === 'server' || sub === 'unlock-server') await interaction.deferReply();

    if (sub === 'channel') {
      const channel = targetChannel(interaction);
      const { alreadyLocked } = await lockChannel(channel, { actorId, reason });
      await reply(interaction, {
        embeds: [note(t, 'lock', alreadyLocked
          ? `${channel} is already locked. Nothing changed.`
          : `Locked ${channel}. Its permissions from before the lock were saved exactly.`, 'success')],
      });
      return;
    }

    if (sub === 'unlock') {
      const channel = targetChannel(interaction);
      await unlockChannel(channel, { actorId, reason });
      await reply(interaction, {
        embeds: [note(t, 'unlock', `Unlocked ${channel} and put its permissions back exactly as they were.`, 'success')],
      });
      return;
    }

    if (sub === 'server') {
      const result = await lockServer(interaction.guild, { actorId, reason });
      const parts = [`Locked **${result.locked.length}** channel${result.locked.length === 1 ? '' : 's'}.`];
      if (result.skipped.length) parts.push(`${result.skipped.length} were already locked.`);
      if (result.failed.length) {
        parts.push(`${result.failed.length} could not be locked: ${result.failed.map((f) => `<#${f.channelId}>`).join(', ')}.`);
      }
      await reply(interaction, {
        embeds: [note(t, 'lock', parts.join(' '), result.failed.length ? 'warning' : 'success')],
      });
      return;
    }

    const result = await unlockServer(interaction.guild, { actorId, reason });
    const parts = [
      `Unlocked **${result.unlocked.length}** channel${result.unlocked.length === 1 ? '' : 's'} and restored their exact permissions.`,
    ];
    if (result.skipped) parts.push(`${result.skipped} raid shield lock${result.skipped === 1 ? '' : 's'} left for /shield to lift.`);
    if (result.failed.length) {
      parts.push(`${result.failed.length} could not be restored: ${result.failed.map((f) => `<#${f.channelId}>`).join(', ')}.`);
    }
    await reply(interaction, {
      embeds: [note(t, 'unlock', parts.join(' '), result.failed.length ? 'warning' : 'success')],
    });
  },
};

export default {
  name: 'Protection tools',
  slot: 'shield',
  module: 'moderation',
  commands: [lockdown],
  components: {},

  register(client) {
    client.on(Events.GuildMemberRemove, guard('GuildMemberRemove', onMemberRemove));
    client.on(Events.GuildMemberAdd, guard('GuildMemberAdd', onMemberAdd));
  },
};
