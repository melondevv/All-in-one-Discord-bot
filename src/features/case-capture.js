// Captures punishments performed outside the bot (a moderator using the Discord client) as cases.
//
// Every case here comes from a real gateway event plus, when possible, the Discord audit log. When
// the audit log does not name an executor the case is still recorded, but the moderator is stored as
// 'unknown' and the evidence says so: this module never invents who did something. Actions the bot
// performed itself already have a case, and the dedupe check below keeps them from being recorded
// twice.
import { AuditLogEvent, Events, PermissionFlagsBits } from 'discord.js';
import { sql } from '../db.js';
import { emitEvent } from '../event-bus.js';
import { getGuild } from '../settings.js';
import { handled } from './logging.js';

// A punishment recorded in the last 15 seconds for the same member and action is treated as the
// same punishment. Long enough to cover the bot's own case write and Discord's event delay, short
// enough that two separate actions are never merged.
const DEDUPE_WINDOW_MS = 15_000;

// The audit entry must be this fresh, so an older entry for the same member is never matched.
const AUDIT_WINDOW_MS = 15_000;

// Discord writes the audit entry a moment after the gateway event fires. In live mode we give it
// this beat before asking, so the executor is usually known.
const AUDIT_BEAT_MS = 1_200;

const UNKNOWN_ACTOR = 'unknown';
const UNKNOWN_NOTE = 'External Discord action (actor unavailable)';

// Fire-and-forget, so one bad event can never stop the others.
function guard(label, handler) {
  return (...args) => {
    Promise.resolve()
      .then(() => handler(...args))
      .catch((error) => console.warn(`[case-capture] ${label} failed: ${error.message}`));
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function moduleActive(guildId) {
  try {
    return getGuild(guildId).modules?.moderation !== false;
  } catch {
    return false;
  }
}

// ---- Fast path for cases the bot just wrote ------------------------------------------------

// "guildId:userId:action" keys for punishments the bot just recorded or is about to record.
// Optional: the cases table query below is the real guarantee, this only closes the race where the
// gateway event arrives before the row is written.
const botCases = new Map();

export function markBotCase(guildId, userId, action) {
  if (!guildId || !userId || !action) return;
  botCases.set(`${guildId}:${userId}:${action}`, Date.now());
  if (botCases.size > 500) {
    const cutoff = Date.now() - DEDUPE_WINDOW_MS;
    for (const [key, at] of botCases) {
      if (at < cutoff) botCases.delete(key);
    }
  }
}

function recentBotCase(guildId, userId, action, now) {
  const key = `${guildId}:${userId}:${action}`;
  const at = botCases.get(key);
  if (at === undefined) return false;
  if (now - at > DEDUPE_WINDOW_MS) {
    botCases.delete(key);
    return false;
  }
  return true;
}

// Always asks the table too: another feature may have written the case without using the cache.
function recentCaseExists(guildId, userId, action, now) {
  if (recentBotCase(guildId, userId, action, now)) return true;
  const row = sql(
    'SELECT id FROM cases WHERE guild_id = ? AND user_id = ? AND action = ? AND created_at >= ? ORDER BY id DESC LIMIT 1',
  ).get(guildId, userId, action, now - DEDUPE_WINDOW_MS);
  return Boolean(row);
}

// ---- Storage --------------------------------------------------------------------------------

// The extra cases columns and the case_history table come from advanced-db.js. They are optional
// here so capture still works on a database that has only the base tables.
let caseColumns = null;
function columns() {
  caseColumns ??= new Set(sql('PRAGMA table_info(cases)').all().map((column) => column.name));
  return caseColumns;
}

let historyReady = null;
function hasCaseHistory() {
  if (historyReady === null) {
    try {
      historyReady = Boolean(sql("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'case_history'").get());
    } catch {
      historyReady = false;
    }
  }
  return historyReady;
}

// Same allocation as moderation.js: the next number in this server.
function insertCase(guildId, { userId, modId, action, reason, duration, createdAt, evidence }) {
  const id = (sql('SELECT MAX(id) AS max FROM cases WHERE guild_id = ?').get(guildId).max ?? 0) + 1;
  if (columns().has('evidence_json')) {
    sql(
      'INSERT INTO cases (guild_id, id, user_id, mod_id, action, reason, duration, created_at, evidence_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(guildId, id, userId, modId, action, reason, duration, createdAt, JSON.stringify(evidence));
  } else {
    sql(
      'INSERT INTO cases (guild_id, id, user_id, mod_id, action, reason, duration, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(guildId, id, userId, modId, action, reason, duration, createdAt);
  }
  return id;
}

function appendHistory(guildId, caseId, { actorId, actorName, action, duration, note, createdAt }) {
  if (!hasCaseHistory()) return false;
  try {
    sql(
      'INSERT INTO case_history (guild_id, case_id, actor_id, actor_name, action, before_json, after_json, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      guildId,
      caseId,
      actorId,
      actorName,
      'created',
      null,
      JSON.stringify({ action, duration: duration ?? null, source: 'discord_native' }),
      note,
      createdAt,
    );
    return true;
  } catch (error) {
    console.warn(`[case-capture] Could not add history for case #${caseId} in ${guildId}: ${error.message}`);
    return false;
  }
}

// ---- The pure capture helper ----------------------------------------------------------------

const isUnknownActor = (modId) => {
  const text = typeof modId === 'string' ? modId.trim().toLowerCase() : '';
  return !text || text === UNKNOWN_ACTOR || text === 'discord';
};

// Records one punishment performed outside the bot. Returns the stored case, or null when the same
// punishment is already recorded (the bot's own action, or a repeated gateway event).
export function captureExternalCase({
  guild,
  userId,
  action,
  modId,
  actorName = null,
  reason = null,
  duration = null,
  auditLogId = null,
  now = Date.now(),
}) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  if (!guildId || !userId || !action) return null;
  if (recentCaseExists(guildId, userId, action, now)) return null;

  const unknownActor = isUnknownActor(modId);
  const moderatorId = unknownActor ? UNKNOWN_ACTOR : String(modId).trim();
  const moderatorName = actorName ? String(actorName).slice(0, 100) : unknownActor ? 'Unknown' : null;

  // The evidence states plainly whether the audit log could name an actor.
  const evidence = {
    source: 'discord_native',
    auditLogId: auditLogId ?? null,
    ...(unknownActor ? { actor: UNKNOWN_ACTOR, note: UNKNOWN_NOTE } : {}),
    ...(duration ? { duration } : {}),
  };

  const createdAt = now;
  const id = insertCase(guildId, {
    userId: String(userId),
    modId: moderatorId,
    action,
    reason: reason ?? null,
    duration: duration ?? null,
    createdAt,
    evidence,
  });

  // Mirrors /unban: lifting a ban closes the ban case.
  if (action === 'unban') {
    sql("UPDATE cases SET active = 0 WHERE guild_id = ? AND user_id = ? AND action = 'ban'").run(guildId, String(userId));
  }

  appendHistory(guildId, id, {
    actorId: moderatorId,
    actorName: moderatorName ?? 'Unknown',
    action,
    duration,
    note: unknownActor ? UNKNOWN_NOTE : reason ?? null,
    createdAt,
  });

  emitEvent('case.created', {
    guildId,
    actorId: unknownActor ? null : moderatorId,
    actorName: moderatorName,
    targetId: String(userId),
    summary: `Case #${id}: ${action} captured from Discord${unknownActor ? ' (actor unknown)' : ''}`,
    data: {
      caseId: id,
      userId: String(userId),
      modId: moderatorId,
      action,
      reason: reason ?? null,
      duration: duration ?? null,
      source: 'discord_native',
      auditLogId: auditLogId ?? null,
      actorKnown: !unknownActor,
    },
  });

  return {
    id,
    userId: String(userId),
    modId: moderatorId,
    action,
    reason: reason ?? null,
    duration: duration ?? null,
    createdAt,
    source: 'discord_native',
    auditLogId: auditLogId ?? null,
  };
}

// ---- Audit log ------------------------------------------------------------------------------

// The newest audit entry for this target and type, or null. Requires View Audit Log; without it
// nothing is fetched and the caller records an unknown actor instead of guessing.
//
// `requires` narrows the match further: a member update entry is only a timeout when it actually
// changed the timeout, otherwise a nickname or role edit by the same moderator would be blamed.
async function auditEntry(guild, type, targetId, { requires = null } = {}) {
  if (!guild || typeof guild.fetchAuditLogs !== 'function') return null;
  if (!guild.members?.me?.permissions?.has(PermissionFlagsBits.ViewAuditLog)) return null;

  await wait(AUDIT_BEAT_MS);

  let logs;
  try {
    logs = await guild.fetchAuditLogs({ type, limit: 6 });
  } catch {
    return null;
  }
  const entries = logs?.entries?.values ? [...logs.entries.values()] : [];
  const now = Date.now();
  for (const entry of entries) {
    if (!entry) continue;
    if (String(entry.targetId ?? '') !== String(targetId)) continue;
    if (!Number.isFinite(entry.createdTimestamp) || now - entry.createdTimestamp > AUDIT_WINDOW_MS) continue;
    if (requires && !(entry.changes ?? []).some(requires)) continue;
    return entry;
  }
  return null;
}

const actorFrom = (entry) => (entry?.executorId ? { actorName: entry.executor?.username ?? null } : {});

// The bot's own bans and unbans are marked before the audit log is written, so skip those first.
function botAlreadyHandled(guildId, userId, action) {
  return handled.has(`${guildId}:${userId}:${action}`);
}

// An audit entry naming the bot as executor is the bot's own action: moderation.js has already
// written its case (or is about to), and the cases-table dedupe above is the fallback.
let client = null;
function ownAction(entry) {
  const selfId = client?.user?.id;
  return Boolean(selfId && entry?.executorId && entry.executorId === selfId);
}

// ---- Live capture -----------------------------------------------------------------------------

async function onGuildBanAdd(ban) {
  if (!ban?.guild || !ban.user?.id) return;
  if (!moduleActive(ban.guild.id)) return;
  const userId = ban.user.id;
  if (botAlreadyHandled(ban.guild.id, userId, 'ban')) return;

  const entry = await auditEntry(ban.guild, AuditLogEvent.MemberBanAdd, userId);
  if (ownAction(entry)) return;
  captureExternalCase({
    guild: ban.guild,
    userId,
    action: 'ban',
    modId: entry?.executorId ?? UNKNOWN_ACTOR,
    ...actorFrom(entry),
    reason: entry?.reason ?? ban.reason ?? null,
    auditLogId: entry?.id ?? null,
  });
}

async function onGuildBanRemove(ban) {
  if (!ban?.guild || !ban.user?.id) return;
  if (!moduleActive(ban.guild.id)) return;
  const userId = ban.user.id;
  if (botAlreadyHandled(ban.guild.id, userId, 'unban')) return;

  const entry = await auditEntry(ban.guild, AuditLogEvent.MemberBanRemove, userId);
  if (ownAction(entry)) return;
  captureExternalCase({
    guild: ban.guild,
    userId,
    action: 'unban',
    modId: entry?.executorId ?? UNKNOWN_ACTOR,
    ...actorFrom(entry),
    reason: entry?.reason ?? ban.reason ?? null,
    auditLogId: entry?.id ?? null,
  });
}

async function onGuildMemberRemove(member) {
  if (!member?.guild || !member.id) return;
  if (!moduleActive(member.guild.id)) return;

  // A voluntary leave writes no kick entry. Only an actual, recent kick entry makes this a case;
  // otherwise the member simply left and nothing is recorded.
  const entry = await auditEntry(member.guild, AuditLogEvent.MemberKick, member.id);
  if (!entry) return;
  if (ownAction(entry)) return;

  captureExternalCase({
    guild: member.guild,
    userId: member.id,
    action: 'kick',
    modId: entry.executorId ?? UNKNOWN_ACTOR,
    actorName: entry.executor?.username ?? null,
    reason: entry.reason ?? null,
    auditLogId: entry.id ?? null,
  });
}

async function onGuildMemberUpdate(oldMember, newMember) {
  const guild = newMember?.guild ?? oldMember?.guild;
  if (!guild || !newMember?.id) return;
  if (!moduleActive(guild.id)) return;

  const before = oldMember?.communicationDisabledUntilTimestamp ?? null;
  const after = newMember.communicationDisabledUntilTimestamp ?? null;
  if (before === after) return;
  if (!before && !after) return;

  const now = Date.now();
  const wasTimedOut = Number(before) > now;
  const isTimedOut = Number(after) > now;

  let action;
  let duration = null;
  if (isTimedOut) {
    // Added, extended or shortened: there is a timeout now, so record it with the remaining time.
    action = 'timeout';
    duration = Number(after) - now;
  } else if (wasTimedOut) {
    // The timeout was lifted before it ran out. A natural expiry has already passed `now` above.
    action = 'untimeout';
  } else {
    return;
  }

  const entry = await auditEntry(guild, AuditLogEvent.MemberUpdate, newMember.id, {
    requires: (change) => change?.key === 'communication_disabled_until',
  });
  if (ownAction(entry)) return;
  captureExternalCase({
    guild,
    userId: newMember.id,
    action,
    modId: entry?.executorId ?? UNKNOWN_ACTOR,
    ...actorFrom(entry),
    reason: entry?.reason ?? null,
    duration: duration && duration > 0 ? duration : null,
    auditLogId: entry?.id ?? null,
  });
}

export default {
  name: 'Case capture',
  slot: 'gavel',
  module: 'moderation',
  commands: [],
  components: {},

  register(forClient) {
    client = forClient;
    client.on(Events.GuildBanAdd, guard('GuildBanAdd', onGuildBanAdd));
    client.on(Events.GuildBanRemove, guard('GuildBanRemove', onGuildBanRemove));
    client.on(Events.GuildMemberRemove, guard('GuildMemberRemove', onGuildMemberRemove));
    client.on(Events.GuildMemberUpdate, guard('GuildMemberUpdate', onGuildMemberUpdate));
  },
};
