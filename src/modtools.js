// Moderation utilities: activity tracking for inactive member reports, bulk cleaner matching,
// keyword alerts, and ghost-ping mention helpers.
import { db, sql } from './db.js';
import { UserError } from './util.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS member_activity (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    last_message_at INTEGER,
    last_voice_at INTEGER,
    last_command_at INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_member_activity_guild ON member_activity (guild_id, updated_at DESC);
`);

const ACTIVITY_COLUMN = Object.freeze({
  message: 'last_message_at',
  voice: 'last_voice_at',
  command: 'last_command_at',
});

export function recordMemberActivity(guildId, userId, kind = 'message', at = Date.now()) {
  if (!guildId || !userId) return;
  const column = ACTIVITY_COLUMN[kind];
  if (!column) return;
  const now = Number.isFinite(Number(at)) ? Number(at) : Date.now();
  sql(
    `INSERT INTO member_activity (guild_id, user_id, ${column}, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(guild_id, user_id) DO UPDATE SET ${column} = MAX(COALESCE(${column}, 0), excluded.${column}), updated_at = excluded.updated_at`,
  ).run(String(guildId), String(userId), now, now);
}

export function getMemberActivity(guildId, userId) {
  const row = sql('SELECT * FROM member_activity WHERE guild_id = ? AND user_id = ?').get(String(guildId), String(userId));
  if (!row) return null;
  const lastActivityAt = Math.max(Number(row.last_message_at ?? 0), Number(row.last_voice_at ?? 0), Number(row.last_command_at ?? 0));
  return {
    guildId: row.guild_id,
    userId: row.user_id,
    lastMessageAt: row.last_message_at ? Number(row.last_message_at) : null,
    lastVoiceAt: row.last_voice_at ? Number(row.last_voice_at) : null,
    lastCommandAt: row.last_command_at ? Number(row.last_command_at) : null,
    lastActivityAt: lastActivityAt || null,
  };
}

export function parseSnowflakeTime(id) {
  const text = String(id ?? '').trim();
  if (!/^\d{17,20}$/.test(text)) return null;
  try {
    return Number((BigInt(text) >> 22n) + 1420070400000n);
  } catch {
    return null;
  }
}

// Accepts a Discord message/date input: snowflake ID or date string (YYYY-MM-DD or ISO).
export function parseTimeFilter(value, label = 'time') {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const snow = parseSnowflakeTime(raw);
  if (snow !== null) return snow;
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return parsed;
  throw new UserError(`The ${label} must be a Discord message ID or a date like 2026-01-01.`);
}

export function compileRegex(pattern) {
  const raw = String(pattern ?? '').trim();
  if (!raw) return null;
  if (raw.length > 200) throw new UserError('The regex is too long (max 200 characters).');
  try {
    return new RegExp(raw, 'i');
  } catch (error) {
    throw new UserError(`That regex is not valid: ${error.message}`);
  }
}

export function matchesCleanFilters(message, filters = {}) {
  const m = message ?? {};
  const author = m.author ?? {};
  if (filters.user && author.id !== filters.user) return false;
  if (filters.onlyBots && !author.bot) return false;
  if (filters.onlyHumans && author.bot) return false;
  if (filters.contains) {
    const needle = String(filters.contains).toLowerCase();
    if (!String(m.content ?? '').toLowerCase().includes(needle)) return false;
  }
  if (filters.regex) {
    if (!filters.regex.test(String(m.content ?? ''))) return false;
  }
  const ts = Number(m.createdTimestamp ?? 0);
  if (Number.isFinite(filters.beforeTs) && ts >= filters.beforeTs) return false;
  if (Number.isFinite(filters.afterTs) && ts <= filters.afterTs) return false;
  return true;
}

export const MENTION_TOKEN_RE = /(@(?:everyone|here)\b|<@!?\d{17,20}>|<@&\d{17,20}>)/g;

export function extractMentionTokens(content) {
  const tokens = new Set();
  for (const match of String(content ?? '').matchAll(MENTION_TOKEN_RE)) tokens.add(match[1]);
  return tokens;
}

export function removedMentionTokens(beforeContent, afterContent) {
  const before = extractMentionTokens(beforeContent);
  if (!before.size) return [];
  const after = extractMentionTokens(afterContent);
  return [...before].filter((token) => !after.has(token));
}

export function formatMentionTokens(tokens) {
  const list = [...(tokens ?? [])];
  if (!list.length) return 'nobody';
  const shown = list.slice(0, 12).map((token) => (token === '@everyone' || token === '@here' ? `\`${token}\`` : token));
  return `${shown.join(' ')}${list.length > 12 ? ` and ${list.length - 12} more` : ''}`;
}

export function keywordMatches(content, keyword) {
  const needle = String(keyword ?? '').trim().toLowerCase();
  if (!needle) return false;
  return String(content ?? '').toLowerCase().includes(needle);
}

// Finds guild members whose recorded activity is older than `days` (or who never talked since
// tracking started) and who joined before the cutoff. Bots and ignored roles are skipped.
export async function findInactiveMembers(guild, days = 30, { limit = 100, ignoreRoleIds = [] } = {}) {
  const safeDays = Math.max(1, Math.min(3650, Number(days) || 30));
  const cutoff = Date.now() - safeDays * 86_400_000;
  const activity = new Map(
    sql('SELECT * FROM member_activity WHERE guild_id = ?').all(String(guild.id)).map((row) => [String(row.user_id), {
      last: Math.max(Number(row.last_message_at ?? 0), Number(row.last_voice_at ?? 0), Number(row.last_command_at ?? 0)),
      message: row.last_message_at ? Number(row.last_message_at) : null,
      voice: row.last_voice_at ? Number(row.last_voice_at) : null,
      command: row.last_command_at ? Number(row.last_command_at) : null,
    }]),
  );
  let members = [];
  try {
    const fetched = typeof guild.members?.fetch === 'function' ? await guild.members.fetch() : guild.members?.cache;
    members = [...(fetched?.values?.() ?? fetched ?? [])];
  } catch {
    members = [...(guild.members?.cache?.values?.() ?? [])];
  }
  const ignoreRoles = new Set((ignoreRoleIds ?? []).map(String));
  const results = [];
  for (const member of members) {
    if (!member?.id || member.user?.bot) continue;
    const joinedAt = Number(member.joinedTimestamp ?? member.joinedAt?.getTime?.() ?? 0);
    if (joinedAt && joinedAt > cutoff) continue;
    const roles = member.roles?.cache;
    if (ignoreRoles.size && roles?.some?.((role) => ignoreRoles.has(String(role.id ?? role)))) continue;
    const record = activity.get(String(member.id));
    const lastActivityAt = record?.last || null;
    if (lastActivityAt && lastActivityAt >= cutoff) continue;
    const basis = lastActivityAt || joinedAt || 0;
    results.push({
      id: member.id,
      name: member.displayName || member.user?.globalName || member.user?.username || member.id,
      joinedAt: joinedAt || null,
      lastActivityAt,
      lastMessageAt: record?.message ?? null,
      lastVoiceAt: record?.voice ?? null,
      daysInactive: basis ? Math.floor((Date.now() - basis) / 86_400_000) : null,
      neverTracked: !lastActivityAt,
    });
  }
  results.sort((a, b) => (a.lastActivityAt ?? a.joinedAt ?? 0) - (b.lastActivityAt ?? b.joinedAt ?? 0));
  return { days: safeDays, total: results.length, members: results.slice(0, Math.max(1, Math.min(500, Number(limit) || 100))) };
}
