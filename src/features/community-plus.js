// Community Plus: birthdays, deterministic badges and the forum support helper.
//
// Everything here is rule based. No model, no scoring, no guesswork: a birthday is a stored
// month/day in a member's own timezone, a badge is a row earned from a fixed threshold in
// levels/voice_time/invite_joins or awarded by staff, and a forum helper only reacts to a config
// row and the tags on the thread.
//
// Storage:
//   kv                                  birthday config and the once-a-day announce guards
//   birthdays (migrations v6)           guild_id, user_id, month, day, timezone, announced_year
//   user_badges (migrations v6)         guild_id, user_id, badge, awarded_by, reason, awarded_at
//   forum_support_configs (migrations v6) one row per guild (guild_id is the primary key), so a
//                                       server gets one forum support setup; the list/save/delete
//                                       helpers are shaped for a list so callers never change.
import {
  ChannelType,
  Events,
  MessageFlags,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
  time,
  TimestampStyles,
} from 'discord.js';
import { kv, sql } from '../db.js';
import { emitEvent } from '../event-bus.js';
import { embed, note, reply, theme } from '../theme.js';
import { fill, givenRoleProblem, ID_RE, truncate, UserError } from '../util.js';
import { levelInfo } from './leveling.js';

// ---- Shared helpers ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const CHECK_INTERVAL_MS = 15 * 60_000;
const FIRST_CHECK_MS = 20_000;

const isSnowflake = (value) => typeof value === 'string' && ID_RE.test(value);

const MONTHS = Object.freeze([
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]);

export const monthName = (month) => MONTHS[Number(month) - 1] ?? 'Unknown';
export const formatDay = (month, day) => `${monthName(month)} ${Number(day)}`;

const isLeapYear = (year) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const daysInMonth = (month, year) =>
  [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][Number(month) - 1] ?? 0;

// Days since 1970-01-01 for a calendar date, counted in UTC so two dates compare without a clock.
const dayIndex = ({ year, month, day }) => Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);

// Formatters are reused: building one per member per check would be needless work.
const zoneFormatters = new Map();

function zoneFormatter(timeZone) {
  let formatter = zoneFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    zoneFormatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string') return false;
  const value = timeZone.trim();
  if (!value || value.length > 64) return false;
  try {
    zoneFormatter(value);
    return true;
  } catch {
    return false;
  }
}

// The member's own calendar date. An unknown zone falls back to UTC rather than skipping the row.
export function dateInZone(timeZone, now = new Date()) {
  const zone = isValidTimeZone(timeZone) ? timeZone.trim() : 'UTC';
  const parts = zoneFormatter(zone).formatToParts(now);
  const value = (type) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { year: value('year'), month: value('month'), day: value('day') };
}

// February 29 is celebrated on February 28 in years without a leap day, so nobody is skipped.
function observedDate(month, day, year) {
  if (Number(month) === 2 && Number(day) === 29 && !isLeapYear(year)) return { month: 2, day: 28 };
  return { month: Number(month), day: Number(day) };
}

// ---- Birthdays --------------------------------------------------------------------------------
//
// The `birthdays` table has no birth-year column, so `setBirthday` accepts a year only to check
// that the date really exists (February 29 in a non-leap birth year is rejected) and never stores
// it. Ages are therefore not shown anywhere, which is also the safer default for a public bot.

const DEFAULT_BIRTHDAY_MESSAGE = 'Happy Birthday {user}! 🎉';
export const DEFAULT_BIRTHDAY_CONFIG = Object.freeze({
  enabled: false,
  channelId: null,
  roleId: null,
  message: DEFAULT_BIRTHDAY_MESSAGE,
});

const birthdayConfigKey = (guildId) => `birthdays:config:${guildId}`;
const birthdayPostKey = (guildId, userId) => `birthdays:posted:${guildId}:${userId}`;

const validMessage = (value) => typeof value === 'string' && value.trim().length > 0;

// Stored config is untrusted input (a dashboard write, an old version, a hand-edited kv row), so
// every field is re-checked on the way out and anything unusable falls back to the default.
export function getBirthdayConfig(guildId) {
  const stored = kv.get(birthdayConfigKey(guildId));
  const raw = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  return {
    enabled: Boolean(raw.enabled),
    channelId: isSnowflake(raw.channelId) ? raw.channelId : null,
    roleId: isSnowflake(raw.roleId) ? raw.roleId : null,
    message: validMessage(raw.message) ? truncate(raw.message.trim(), 1000) : DEFAULT_BIRTHDAY_MESSAGE,
  };
}

export function saveBirthdayConfig(guildId, patch = {}) {
  // The dashboard posts the group it edits (`{ birthdays: { ... } }`), while commands, routes and
  // tests pass the fields flat. `channel` and `role` are accepted as aliases of the IDs.
  const input = patch?.birthdays && typeof patch.birthdays === 'object' && !Array.isArray(patch.birthdays)
    ? patch.birthdays
    : patch;
  const channel = input?.channelId !== undefined ? input.channelId : input?.channel;
  const role = input?.roleId !== undefined ? input.roleId : input?.role;
  const next = { ...getBirthdayConfig(guildId) };

  if (input?.enabled !== undefined) next.enabled = Boolean(input.enabled);
  if (channel !== undefined) {
    if (channel === null || channel === '') next.channelId = null;
    else if (isSnowflake(String(channel))) next.channelId = String(channel);
    else throw new UserError('Pick the text channel the bot should post birthdays in.');
  }
  if (role !== undefined) {
    if (role === null || role === '') next.roleId = null;
    else if (isSnowflake(String(role))) next.roleId = String(role);
    else throw new UserError('That is not a role I can hand out.');
  }
  if (input?.message !== undefined) {
    const message = String(input.message ?? '').trim();
    if (!message) throw new UserError('The birthday message needs some text, and {user} is the mention.');
    next.message = truncate(message, 1000);
  }

  kv.set(birthdayConfigKey(guildId), next);
  return getBirthdayConfig(guildId);
}

export function getBirthday(guildId, userId) {
  const row = sql('SELECT month, day, timezone, announced_year, updated_at FROM birthdays WHERE guild_id = ? AND user_id = ?')
    .get(guildId, userId);
  if (!row) return null;
  return {
    userId,
    month: Number(row.month),
    day: Number(row.day),
    timezone: row.timezone,
    announcedYear: row.announced_year === null ? null : Number(row.announced_year),
    updatedAt: Number(row.updated_at),
  };
}

export function setBirthday(guildId, userId, { month, day, year = null, timezone = 'UTC' } = {}) {
  const member = String(userId ?? '').trim();
  if (!isSnowflake(member)) throw new UserError('That is not a valid member.');

  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(m) || m < 1 || m > 12) throw new UserError('Pick a month between 1 and 12.');
  if (!Number.isInteger(d) || d < 1 || d > 31) throw new UserError('Pick a day between 1 and 31.');
  // 2000 is a leap year, so a stored February 29 is always accepted and handled at announce time.
  if (d > daysInMonth(m, 2000)) throw new UserError(`There is no ${formatDay(m, d)}.`);

  if (year !== null && year !== undefined && year !== '') {
    const y = Number(year);
    if (!Number.isInteger(y) || y < 1900 || y > new Date().getUTCFullYear()) {
      throw new UserError('That birth year does not look right. Use a year between 1900 and this year.');
    }
    if (d > daysInMonth(m, y)) throw new UserError(`${formatDay(m, d)} did not exist in ${y}.`);
  }

  const zone = timezone === null || timezone === undefined || timezone === '' ? 'UTC' : String(timezone).trim();
  if (!isValidTimeZone(zone)) {
    throw new UserError('That timezone is not valid. Use a name like Europe/Berlin, America/New_York or UTC.');
  }

  sql(`
    INSERT INTO birthdays (guild_id, user_id, month, day, timezone, announced_year, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET
      month = excluded.month,
      day = excluded.day,
      timezone = excluded.timezone,
      announced_year = CASE
        WHEN birthdays.month = excluded.month AND birthdays.day = excluded.day
        THEN birthdays.announced_year
        ELSE NULL
      END,
      updated_at = excluded.updated_at
  `).run(guildId, member, m, d, zone, Date.now());

  return getBirthday(guildId, member);
}

export function removeBirthday(guildId, userId) {
  const result = sql('DELETE FROM birthdays WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
  return Number(result.changes) > 0;
}

function nextOccurrence(row, now) {
  const today = dateInZone(row.timezone, now);
  const from = dayIndex(today);
  for (let year = today.year; year <= today.year + 1; year += 1) {
    const observed = observedDate(row.month, row.day, year);
    const index = dayIndex({ year, ...observed });
    if (index >= from) {
      return {
        year,
        month: observed.month,
        day: observed.day,
        daysAway: index - from,
      };
    }
  }
  return null;
}

// Sorted by how soon it happens, so the first rows are the interesting ones. `days` also accepts
// `{ days, now }`, and a Date as the second argument means "count from this moment".
export function getUpcomingBirthdays(guildId, days = 30, now = new Date()) {
  if (days instanceof Date) {
    now = days;
    days = 30;
  } else if (days && typeof days === 'object') {
    now = days.now ?? now;
    days = days.days ?? 30;
  }
  const span = Math.max(1, Math.min(366, Number.parseInt(days, 10) || 30));
  const rows = sql('SELECT user_id, month, day, timezone FROM birthdays WHERE guild_id = ?').all(guildId);
  const out = [];
  for (const row of rows) {
    const next = nextOccurrence(row, now);
    if (!next || next.daysAway > span) continue;
    out.push({
      userId: row.user_id,
      month: Number(row.month),
      day: Number(row.day),
      timezone: row.timezone,
      year: next.year,
      date: `${next.year}-${String(next.month).padStart(2, '0')}-${String(next.day).padStart(2, '0')}`,
      daysAway: next.daysAway,
    });
  }
  return out.sort((a, b) =>
    a.daysAway - b.daysAway
    || a.month - b.month
    || a.day - b.day
    || a.userId.localeCompare(b.userId));
}

// The role is a gift, so it passes the same guard as every other role this bot hands out: no
// admin-level permissions, and the bot's own role must sit above it.
function birthdayRoleProblem(guild, role) {
  const problem = givenRoleProblem(role);
  if (problem) return problem;
  const me = guild.members?.me;
  if (!me) return 'I could not check my own role in this server.';
  if (me.roles.highest.comparePositionTo(role) <= 0) {
    return `My own role needs to be above ${role.name} before I can hand it out.`;
  }
  return null;
}

async function fetchMember(guild, userId) {
  return guild.members?.cache?.get?.(userId)
    ?? await guild.members?.fetch?.(userId)?.catch?.(() => null)
    ?? null;
}

async function announceBirthday(guild, channel, config, row, today) {
  const member = await fetchMember(guild, row.user_id);
  const mention = `<@${row.user_id}>`;
  const text = fill(config.message, {
    user: mention,
    'user.name': member?.displayName ?? row.user_id,
    'user.id': row.user_id,
    server: guild.name ?? '',
  });

  const message = await channel
    .send({ content: text, allowedMentions: { users: [row.user_id], parse: [] } })
    .catch((error) => {
      console.warn(`[community-plus] Birthday post failed in guild ${guild.id}: ${error.message}`);
      return null;
    });
  if (!message) return null;

  // Two guards, so a restart or a second bot shard can never post the same birthday twice:
  // the per-member daily token covers restarts mid-day, announced_year covers the whole year.
  kv.set(birthdayPostKey(guild.id, row.user_id), `${today.year}-${today.month}-${today.day}`);
  sql('UPDATE birthdays SET announced_year = ? WHERE guild_id = ? AND user_id = ?')
    .run(today.year, guild.id, row.user_id);
  return message;
}

async function applyBirthdayRole(guild, role, userId) {
  const member = await fetchMember(guild, userId);
  if (!member?.roles?.cache?.has || member.roles.cache.has(role.id)) return false;
  return member.roles.add(role, 'Birthday')
    .then(() => true)
    .catch((error) => {
      console.warn(`[community-plus] Could not give the birthday role in guild ${guild.id}: ${error.message}`);
      return false;
    });
}

// Members whose birthday is over keep the role only until the next check.
async function clearBirthdayRole(guild, role, keep) {
  const holders = guild.members?.cache?.filter?.((member) => member.roles.cache.has(role.id));
  if (!holders) return;
  for (const member of holders.values()) {
    if (keep.has(member.id)) continue;
    await member.roles.remove(role, 'Birthday ended').catch(() => {});
  }
}

// Posts every birthday that falls on today's date in the member's own timezone. Safe to call as
// often as you like: the kv and announced_year guards make repeat calls do nothing.
async function checkGuildBirthdays(guild, now = new Date()) {
  if (!guild?.id) return [];
  const config = getBirthdayConfig(guild.id);
  if (!config.enabled || !config.channelId) return [];

  const channel = guild.channels?.cache?.get?.(config.channelId)
    ?? await guild.channels?.fetch?.(config.channelId)?.catch?.(() => null);
  if (!channel?.isTextBased?.()) return [];

  const rows = sql('SELECT user_id, month, day, timezone, announced_year FROM birthdays WHERE guild_id = ?')
    .all(guild.id);
  const announced = [];
  const celebrating = new Set();

  for (const row of rows) {
    const today = dateInZone(row.timezone, now);
    const observed = observedDate(row.month, row.day, today.year);
    if (today.month !== observed.month || today.day !== observed.day) continue;
    if (Number(row.announced_year) === today.year) {
      celebrating.add(row.user_id);
      continue;
    }
    if (kv.get(birthdayPostKey(guild.id, row.user_id)) === `${today.year}-${today.month}-${today.day}`) {
      celebrating.add(row.user_id);
      continue;
    }

    const message = await announceBirthday(guild, channel, config, row, today);
    if (!message) continue;
    celebrating.add(row.user_id);
    announced.push({ userId: row.user_id, messageId: message.id, month: observed.month, day: observed.day });
  }

  if (config.roleId) {
    const role = guild.roles?.cache?.get?.(config.roleId)
      ?? await guild.roles?.fetch?.(config.roleId)?.catch?.(() => null);
    if (!role) {
      console.warn(`[community-plus] Birthday role ${config.roleId} is gone in guild ${guild.id}.`);
    } else {
      const problem = birthdayRoleProblem(guild, role);
      if (problem) console.warn(`[community-plus] ${problem} Not handing it out in guild ${guild.id}.`);
      else {
        for (const userId of celebrating) await applyBirthdayRole(guild, role, userId);
        await clearBirthdayRole(guild, role, celebrating);
      }
    }
  }

  return announced;
}

// Accepts one guild, or a client (then every guild it is in), so callers and tests can use either.
export async function checkTodayBirthdays(target, now = new Date()) {
  if (target?.guilds?.cache?.values) {
    const announced = [];
    for (const guild of target.guilds.cache.values()) announced.push(...await checkGuildBirthdays(guild, now));
    return announced;
  }
  return checkGuildBirthdays(target, now);
}

// ---- Deterministic badges ---------------------------------------------------------------------
//
// A badge is earned from a number that already lives in the database, never from a model and never
// from a random roll. `custom` is the only one staff can hand out by hand.

export const BADGE_CATALOG = Object.freeze([
  {
    id: 'first_steps', name: 'First Steps', emoji: '🌱',
    description: 'Reached level 1 by chatting.', rule: 'level', threshold: 1,
  },
  {
    id: 'rising_star', name: 'Rising Star', emoji: '🌟',
    description: 'Reached level 5.', rule: 'level', threshold: 5,
  },
  {
    id: 'veteran', name: 'Veteran', emoji: '🎖️',
    description: 'Reached level 15.', rule: 'level', threshold: 15,
  },
  {
    id: 'legend', name: 'Legend', emoji: '🏆',
    description: 'Reached level 30.', rule: 'level', threshold: 30,
  },
  {
    id: 'voice_regular', name: 'Voice Regular', emoji: '🎧',
    description: 'Spent 60 minutes in voice channels.', rule: 'voice_minutes', threshold: 60,
  },
  {
    id: 'inviter', name: 'Inviter', emoji: '📨',
    description: 'Brought 5 regular members to the server.', rule: 'regular_invites', threshold: 5,
  },
  {
    id: 'helpful', name: 'Helpful', emoji: '🤝',
    description: 'Solved 5 forum support threads.', rule: 'forum_solved', threshold: 5,
  },
  {
    id: 'custom', name: 'Custom', emoji: '✨',
    description: 'Awarded by the server staff.', rule: 'manual', threshold: 0,
  },
]);

const BADGE_BY_ID = new Map(BADGE_CATALOG.map((badge) => [badge.id, badge]));

export const badgeById = (badgeId) => BADGE_BY_ID.get(String(badgeId)) ?? null;
export const badgeChoices = () => BADGE_CATALOG.slice(0, 25).map((badge) => ({ name: badge.name, value: badge.id }));

const forumSolvedKey = (guildId, userId) => `badges:forum-solved:${guildId}:${userId}`;

export function forumSolvedCount(guildId, userId) {
  const stored = Number(kv.get(forumSolvedKey(guildId, userId)) ?? 0);
  return Number.isFinite(stored) && stored > 0 ? Math.floor(stored) : 0;
}

function recordForumSolved(guildId, userId) {
  const next = forumSolvedCount(guildId, userId) + 1;
  kv.set(forumSolvedKey(guildId, userId), next);
  return next;
}

function notifyBadge(guildId, userId, badge, actorId = null) {
  try {
    emitEvent('badge.unlocked', {
      guildId,
      actorId,
      targetId: userId,
      summary: `Earned the ${badge.name} badge`,
      data: { badge: badge.id },
    });
  } catch (error) {
    console.warn(`[community-plus] Could not record a badge event: ${error.message}`);
  }
}

// Returns true only when the badge is new, so callers can announce it exactly once.
export function awardBadge(guildId, userId, badgeId, meta = {}) {
  const badge = BADGE_BY_ID.get(String(badgeId));
  if (!badge) throw new UserError(`There's no badge called "${badgeId}".`);
  if (!isSnowflake(String(userId ?? ''))) throw new UserError('That is not a valid member.');

  const awardedBy = isSnowflake(String(meta.awardedBy ?? '')) ? String(meta.awardedBy) : null;
  const reason = meta.reason ? truncate(String(meta.reason).trim(), 200) : null;
  // A later award without an expiry must not wipe the expiry an earlier award set.
  const expiresProvided = meta.expiresAt !== undefined && meta.expiresAt !== null;
  const expiresAt = expiresProvided && Number.isFinite(Number(meta.expiresAt)) && Number(meta.expiresAt) > 0
    ? Number(meta.expiresAt)
    : null;
  const now = Date.now();

  const existing = sql('SELECT awarded_at FROM user_badges WHERE guild_id = ? AND user_id = ? AND badge = ?')
    .get(guildId, userId, badge.id);
  if (existing) {
    sql(`UPDATE user_badges
         SET awarded_by = COALESCE(?, awarded_by), reason = COALESCE(?, reason),
             expires_at = CASE WHEN ? = 1 THEN ? ELSE expires_at END
         WHERE guild_id = ? AND user_id = ? AND badge = ?`)
      .run(awardedBy, reason, expiresProvided ? 1 : 0, expiresAt, guildId, userId, badge.id);
    return false;
  }

  sql(`INSERT INTO user_badges (guild_id, user_id, badge, awarded_by, reason, awarded_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(guildId, userId, badge.id, awardedBy, reason, now, expiresAt);
  notifyBadge(guildId, userId, badge, awardedBy);
  return true;
}

export function revokeBadge(guildId, userId, badgeId) {
  const result = sql('DELETE FROM user_badges WHERE guild_id = ? AND user_id = ? AND badge = ?')
    .run(guildId, userId, String(badgeId));
  return Number(result.changes) > 0;
}

export function listUserBadges(guildId, userId, { includeExpired = false, now = Date.now() } = {}) {
  const rows = sql('SELECT * FROM user_badges WHERE guild_id = ? AND user_id = ? ORDER BY awarded_at DESC, badge ASC')
    .all(guildId, userId);
  return rows
    .filter((row) => includeExpired || row.expires_at === null || Number(row.expires_at) > now)
    .map((row) => {
      const badge = BADGE_BY_ID.get(row.badge);
      return {
        id: row.badge,
        name: badge?.name ?? row.badge,
        description: badge?.description ?? 'A badge this server no longer defines.',
        emoji: badge?.emoji ?? '✨',
        known: Boolean(badge),
        awardedBy: row.awarded_by ?? null,
        reason: row.reason ?? null,
        awardedAt: Number(row.awarded_at),
        expiresAt: row.expires_at === null ? null : Number(row.expires_at),
      };
    });
}

// One read-only snapshot of every number a deterministic badge depends on.
export function badgeProgress(guildId, userId) {
  const xp = Number(sql('SELECT xp FROM levels WHERE guild_id = ? AND user_id = ?').get(guildId, userId)?.xp ?? 0);
  const minutes = Number(sql('SELECT minutes FROM voice_time WHERE guild_id = ? AND user_id = ?').get(guildId, userId)?.minutes ?? 0);
  const invites = Number(sql('SELECT COUNT(*) AS count FROM invite_joins WHERE guild_id = ? AND inviter_id = ? AND fake = 0 AND left_at IS NULL')
    .get(guildId, userId).count ?? 0);
  return {
    level: levelInfo(xp).level,
    voice_minutes: minutes,
    regular_invites: invites,
    forum_solved: forumSolvedCount(guildId, userId),
    xp,
  };
}

// Awards every earned badge that is missing. Returns the ids that are new, so a caller can post
// one line about them; a second call in the same second returns an empty list.
export function evaluateDeterministicBadges(guildId, userId) {
  const progress = badgeProgress(guildId, userId);
  const earned = [];
  for (const badge of BADGE_CATALOG) {
    if (badge.rule === 'manual') continue;
    if (progress[badge.rule] < badge.threshold) continue;
    if (awardBadge(guildId, userId, badge.id, { reason: `Earned automatically (${progress[badge.rule]} ${badge.rule}).` })) {
      earned.push(badge.id);
    }
  }
  return earned;
}

// ---- Forum support ----------------------------------------------------------------------------
//
// forum_support_configs is keyed by guild_id, so a server has one support forum. The helpers below
// still return and accept lists, which is what a multi-forum schema would hand back.

const DEFAULT_FORUM_WELCOME = 'Thanks for opening a thread, {user}! Add everything a helper needs to know and someone will reply here.';

const FORUM_UPDATE_COLUMNS = `
  forum_channel_id = excluded.forum_channel_id,
  tag_id = excluded.tag_id,
  solved_tag_id = excluded.solved_tag_id,
  auto_close_hours = excluded.auto_close_hours,
  requires_tag = excluded.requires_tag,
  welcome_message = excluded.welcome_message,
  updated_at = excluded.updated_at`;

function rowToForumConfig(row) {
  return {
    guildId: row.guild_id,
    forumChannelId: row.forum_channel_id ?? null,
    tagId: row.tag_id ?? null,
    solvedTagId: row.solved_tag_id ?? null,
    autoCloseHours: Number(row.auto_close_hours ?? 0),
    requiresTag: Boolean(row.requires_tag),
    welcomeMessage: row.welcome_message ?? null,
    updatedAt: Number(row.updated_at),
  };
}

// Without a guild this lists every configured forum, newest first, which is what an overview or a
// test wants; with one it returns that server's single row.
export function listForumConfigs(guildId = null) {
  const rows = guildId
    ? sql('SELECT * FROM forum_support_configs WHERE guild_id = ? ORDER BY updated_at DESC').all(guildId)
    : sql('SELECT * FROM forum_support_configs ORDER BY updated_at DESC LIMIT 200').all();
  return rows.map(rowToForumConfig);
}

// Accepts camelCase or the raw column names, so a dashboard form can post either.
function forumPatch(cfg) {
  const pick = (...keys) => {
    for (const key of keys) if (cfg?.[key] !== undefined) return cfg[key];
    return undefined;
  };
  return {
    forumChannelId: pick('forumChannelId', 'forum_channel_id'),
    tagId: pick('tagId', 'tag_id'),
    solvedTagId: pick('solvedTagId', 'solved_tag_id'),
    autoCloseHours: pick('autoCloseHours', 'auto_close_hours'),
    requiresTag: pick('requiresTag', 'requires_tag'),
    welcomeMessage: pick('welcomeMessage', 'welcome_message'),
  };
}

const optionalSnowflake = (value, label) => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const text = String(value).trim();
  if (!isSnowflake(text)) throw new UserError(`That ${label} is not a valid channel or tag ID.`);
  return text;
};

export function saveForumConfig(guildId, cfg = {}) {
  // The dashboard posts `{ forum: { ... } }`; commands and tests post a flat object.
  const input = cfg?.forum && typeof cfg.forum === 'object' && !Array.isArray(cfg.forum) ? cfg.forum : cfg;
  const existing = listForumConfigs(guildId)[0] ?? null;
  const patch = forumPatch(input);
  const next = existing
    ? { ...existing }
    : {
      guildId,
      forumChannelId: null,
      tagId: null,
      solvedTagId: null,
      autoCloseHours: 0,
      requiresTag: false,
      welcomeMessage: DEFAULT_FORUM_WELCOME,
      updatedAt: Date.now(),
    };

  const channelId = optionalSnowflake(patch.forumChannelId, 'forum channel');
  if (channelId !== undefined) next.forumChannelId = channelId;
  const tagId = optionalSnowflake(patch.tagId, 'tag');
  if (tagId !== undefined) next.tagId = tagId;
  const solvedTagId = optionalSnowflake(patch.solvedTagId, 'solved tag');
  if (solvedTagId !== undefined) next.solvedTagId = solvedTagId;

  if (patch.autoCloseHours !== undefined) {
    const hours = Number(patch.autoCloseHours);
    if (!Number.isInteger(hours) || hours < 0 || hours > 720) {
      throw new UserError('Auto-close must be between 0 and 720 hours. 0 turns it off.');
    }
    next.autoCloseHours = hours;
  }
  if (patch.requiresTag !== undefined) next.requiresTag = Boolean(patch.requiresTag);
  if (patch.welcomeMessage !== undefined) {
    const text = String(patch.welcomeMessage ?? '').trim();
    next.welcomeMessage = text ? truncate(text, 1500) : null;
  }

  if (!next.forumChannelId) throw new UserError('Pick the forum channel this helper watches.');

  sql(`INSERT INTO forum_support_configs
         (guild_id, forum_channel_id, tag_id, solved_tag_id, auto_close_hours, requires_tag, welcome_message, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(guild_id) DO UPDATE SET ${FORUM_UPDATE_COLUMNS}`)
    .run(
      guildId,
      next.forumChannelId,
      next.tagId,
      next.solvedTagId,
      next.autoCloseHours,
      next.requiresTag ? 1 : 0,
      next.welcomeMessage,
      Date.now(),
    );

  return listForumConfigs(guildId)[0];
}

export function deleteForumConfig(guildId, channelId = null) {
  const existing = listForumConfigs(guildId)[0];
  if (!existing) return false;
  if (channelId && existing.forumChannelId && existing.forumChannelId !== String(channelId)) return false;
  sql('DELETE FROM forum_support_configs WHERE guild_id = ?').run(guildId);
  return true;
}

const isForumParent = (channel) =>
  channel?.type === ChannelType.GuildForum
  || (ChannelType.GuildMedia !== undefined && channel?.type === ChannelType.GuildMedia);

const configForThread = (thread) =>
  listForumConfigs(thread.guild.id).find((config) => config.forumChannelId === thread.parentId) ?? null;

function forumVars(thread) {
  return {
    user: thread.ownerId ? `<@${thread.ownerId}>` : thread.name,
    'user.id': thread.ownerId ?? '',
    channel: thread.parentId ? `<#${thread.parentId}>` : '',
    thread: thread.name,
    server: thread.guild?.name ?? '',
  };
}

// Adds one tag and keeps the existing ones, with Discord's five-tag limit respected.
async function addThreadTag(thread, tagId) {
  const tags = [...new Set([...(thread.appliedTags ?? []), tagId])].slice(0, 5);
  if (tags.length === (thread.appliedTags ?? []).length && tags.every((id, i) => id === thread.appliedTags[i])) {
    return false;
  }
  await thread.setAppliedTags(tags);
  return true;
}

// A thread knows its parent from cache; a partial thread needs the channel fetched first.
async function forumParentOf(thread) {
  if (isForumParent(thread.parent)) return thread.parent;
  if (!thread.parentId) return null;
  const parent = await thread.guild.channels.fetch(thread.parentId).catch(() => null);
  return isForumParent(parent) ? parent : null;
}

async function onThreadCreate(thread) {
  if (!thread?.guild) return;
  if (thread.partial) thread = await thread.fetch().catch(() => thread);
  if (!(await forumParentOf(thread))) return;

  const config = configForThread(thread);
  if (!config) return;

  const t = theme(thread.guild.id);
  const hasTag = (thread.appliedTags ?? []).length > 0;

  if (config.welcomeMessage) {
    const text = fill(config.welcomeMessage, forumVars(thread));
    await thread.send({
      embeds: [embed(t, {
        tone: 'info',
        title: truncate(thread.name || 'New support thread', 100),
        text,
        footer: true,
      })],
      allowedMentions: { parse: [] },
    }).catch((error) => {
      console.warn(`[community-plus] Could not welcome thread ${thread.id}: ${error.message}`);
    });
  }

  if (config.tagId) {
    await addThreadTag(thread, config.tagId).catch((error) => {
      console.warn(`[community-plus] Could not tag thread ${thread.id}: ${error.message}`);
    });
  } else if (config.requiresTag && !hasTag) {
    // No default tag to apply, so name the problem instead of silently leaving the thread untagged.
    await thread.send({
      embeds: [note(t, 'info', 'This forum wants a tag on every thread. Add one with the tag picker above so helpers can find it.')],
      allowedMentions: { parse: [] },
    }).catch(() => {});
  }
}

// When a message was created, from its snowflake. Discord's epoch is 2015-01-01.
const messageTime = (id) => {
  try {
    return Number((BigInt(id) >> 22n) + 1_420_070_400_000n);
  } catch {
    return null;
  }
};

// Locks and archives support threads that have had no message for the configured number of hours.
export async function sweepForumThreads(guild, now = Date.now()) {
  if (!guild?.id) return 0;
  const configs = listForumConfigs(guild.id).filter((config) => config.autoCloseHours > 0 && config.forumChannelId);
  if (!configs.length) return 0;

  const active = await guild.channels?.fetchActiveThreads?.()?.catch?.(() => null);
  const threads = [...(active?.threads?.values?.() ?? [])];
  let closed = 0;

  for (const thread of threads) {
    const config = configs.find((entry) => entry.forumChannelId === thread.parentId);
    if (!config || thread.archived) continue;
    const lastActivity = thread.lastMessage?.createdTimestamp
      ?? messageTime(thread.lastMessageId)
      ?? thread.createdTimestamp
      ?? now;
    if (now - lastActivity < config.autoCloseHours * HOUR_MS) continue;

    const t = theme(guild.id);
    await thread.send({
      embeds: [note(t, 'lock', `This thread has been quiet for ${config.autoCloseHours} hours, so it is closing. Open a new one if you still need help.`, 'info')],
      allowedMentions: { parse: [] },
    }).catch(() => null);
    await thread.setLocked(true).catch(() => {});
    await thread.setArchived(true).catch(() => {});
    closed += 1;
  }

  return closed;
}

// ---- Slash commands ---------------------------------------------------------------------------

const birthdayCommand = {
  data: new SlashCommandBuilder()
    .setName('birthday')
    .setDescription('Birthday announcements')
    .addSubcommand((s) => s.setName('set').setDescription('Save your birthday')
      .addIntegerOption((o) => o.setName('month').setDescription('Month, 1 to 12').setRequired(true).setMinValue(1).setMaxValue(12))
      .addIntegerOption((o) => o.setName('day').setDescription('Day of the month').setRequired(true).setMinValue(1).setMaxValue(31))
      .addStringOption((o) => o.setName('timezone').setDescription('Your timezone, like Europe/Berlin (default: UTC)').setMaxLength(64))
      .addIntegerOption((o) => o.setName('year').setDescription('Birth year (only used to check the date)').setMinValue(1900).setMaxValue(2100)))
    .addSubcommand((s) => s.setName('remove').setDescription('Delete your birthday'))
    .addSubcommand((s) => s.setName('view').setDescription('Show a saved birthday')
      .addUserOption((o) => o.setName('user').setDescription('Whose birthday (default: yours)')))
    .addSubcommand((s) => s.setName('upcoming').setDescription('List the next birthdays')
      .addIntegerOption((o) => o.setName('days').setDescription('How many days ahead (default: 30)').setMinValue(1).setMaxValue(366)))
    .addSubcommand((s) => s.setName('setup').setDescription('Choose the birthday channel, role and message')
      .addChannelOption((o) => o.setName('channel').setDescription('Where to announce birthdays')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
      .addRoleOption((o) => o.setName('role').setDescription('Role to give on the day (optional)'))
      .addStringOption((o) => o.setName('message').setDescription('Announcement text, {user} is the mention').setMaxLength(1000))
      .addBooleanOption((o) => o.setName('enabled').setDescription('Turn announcements on or off'))),

  async run(interaction) {
    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guildId;
    const t = theme(guildId);

    if (sub === 'set') {
      const saved = setBirthday(guildId, interaction.user.id, {
        month: interaction.options.getInteger('month', true),
        day: interaction.options.getInteger('day', true),
        year: interaction.options.getInteger('year'),
        timezone: interaction.options.getString('timezone') ?? 'UTC',
      });
      await reply(interaction, {
        embeds: [note(t, 'success', `Saved: **${formatDay(saved.month, saved.day)}** (${saved.timezone}). Use \`/birthday remove\` to delete it.`, 'success')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === 'remove') {
      const removed = removeBirthday(guildId, interaction.user.id);
      if (!removed) throw new UserError('You have no birthday saved here.');
      await reply(interaction, { embeds: [note(t, 'success', 'Your birthday was deleted.', 'success')], flags: MessageFlags.Ephemeral });
      return;
    }

    if (sub === 'view') {
      const user = interaction.options.getUser('user') ?? interaction.user;
      const saved = getBirthday(guildId, user.id);
      if (!saved) {
        const who = user.id === interaction.user.id ? 'You have' : `${user.username} has`;
        await reply(interaction, { embeds: [note(t, 'info', `${who} no birthday saved here.`)], flags: MessageFlags.Ephemeral });
        return;
      }
      const next = nextOccurrence(saved, new Date());
      const when = next ? `Next one ${next.daysAway === 0 ? 'today' : `in ${next.daysAway} day${next.daysAway === 1 ? '' : 's'}`}.` : '';
      const config = getBirthdayConfig(guildId);
      await reply(interaction, {
        embeds: [embed(t, {
          tone: 'info',
          title: `${t.e('heart')} ${formatDay(saved.month, saved.day)}`,
          text: `<@${user.id}> · ${saved.timezone}\n${when}`,
          fields: config.enabled && config.channelId
            ? [{ name: 'Announced in', value: `<#${config.channelId}>`, inline: true }]
            : [],
        })],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === 'upcoming') {
      const days = interaction.options.getInteger('days') ?? 30;
      const list = getUpcomingBirthdays(guildId, days);
      const lines = list.slice(0, 25).map((entry) => {
        const when = entry.daysAway === 0 ? 'today' : `in ${entry.daysAway} day${entry.daysAway === 1 ? '' : 's'}`;
        return `<@${entry.userId}> · **${formatDay(entry.month, entry.day)}** · ${when}`;
      });
      const more = list.length > 25 ? `\n…and ${list.length - 25} more.` : '';
      await reply(interaction, {
        embeds: [embed(t, {
          tone: 'info',
          title: `${t.e('clock')} Birthdays in the next ${days} days`,
          text: lines.length ? `${lines.join('\n')}${more}` : 'No birthdays saved in that window.',
        })],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    // setup
    if (!interaction.memberPermissions?.has(P.ManageGuild)) {
      throw new UserError('You need Manage Server to change birthday announcements.');
    }

    const channel = interaction.options.getChannel('channel');
    const role = interaction.options.getRole('role');
    const message = interaction.options.getString('message');
    const enabled = interaction.options.getBoolean('enabled');
    const changes = {};

    if (channel) {
      if (![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) {
        throw new UserError('Birthdays need a text or announcement channel.');
      }
      changes.channelId = channel.id;
    }
    if (role) {
      const problem = givenRoleProblem(role, interaction.member);
      if (problem) throw new UserError(problem);
      changes.roleId = role.id;
    }
    if (message !== null && message !== undefined) changes.message = message;
    if (enabled !== null && enabled !== undefined) changes.enabled = enabled;

    // Checked before the write, so a rejected save never leaves announcements on without a channel.
    const activeChannel = changes.channelId ?? getBirthdayConfig(guildId).channelId;
    if (changes.enabled && !activeChannel) {
      throw new UserError('Pick a channel before turning birthday announcements on.');
    }

    if (!Object.keys(changes).length) {
      const current = getBirthdayConfig(guildId);
      await reply(interaction, {
        embeds: [embed(t, {
          tone: current.enabled ? 'success' : 'info',
          title: `${t.e('settings')} Birthday setup`,
          text: [
            `**Status:** ${current.enabled ? 'on' : 'off'}`,
            `**Channel:** ${current.channelId ? `<#${current.channelId}>` : 'not set'}`,
            `**Role:** ${current.roleId ? `<@&${current.roleId}>` : 'none'}`,
            `**Message:** ${truncate(current.message, 200)}`,
          ].join('\n'),
        })],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const saved = saveBirthdayConfig(guildId, changes);
    await reply(interaction, {
      embeds: [note(t, 'success', `Birthday setup saved. Announcements are **${saved.enabled ? 'on' : 'off'}**${saved.channelId ? ` in <#${saved.channelId}>` : ''}.`, 'success')],
      flags: MessageFlags.Ephemeral,
    });
  },
};

function badgesText(badges) {
  if (!badges.length) {
    return 'No badges yet. Earned badges come from levels, voice minutes, invites and solved support threads.';
  }
  return badges.map((badge) => {
    const given = badge.awardedBy ? ` · given by <@${badge.awardedBy}>` : '';
    const when = time(Math.floor(badge.awardedAt / 1000), TimestampStyles.RelativeTime);
    return `${badge.emoji} **${badge.name}**${given}\n${badge.description} · ${when}`;
  }).join('\n\n');
}

const badgesCommand = {
  data: new SlashCommandBuilder()
    .setName('badges')
    .setDescription('Badges earned here')
    .addSubcommand((s) => s.setName('view').setDescription('Show the badges someone earned')
      .addUserOption((o) => o.setName('user').setDescription('Whose badges (default: yours)')))
    .addSubcommand((s) => s.setName('grant').setDescription('Give someone a badge (staff)')
      .addUserOption((o) => o.setName('user').setDescription('Who gets it').setRequired(true))
      .addStringOption((o) => o.setName('badge').setDescription('Which badge').setRequired(true).addChoices(...badgeChoices())))
    .addSubcommand((s) => s.setName('revoke').setDescription('Take a badge away (staff)')
      .addUserOption((o) => o.setName('user').setDescription('Who loses it').setRequired(true))
      .addStringOption((o) => o.setName('badge').setDescription('Which badge').setRequired(true).addChoices(...badgeChoices()))),

  async run(interaction) {
    const sub = interaction.options.getSubcommand();
    const t = theme(interaction.guildId);
    const guildId = interaction.guildId;

    if (sub === 'view') {
      const user = interaction.options.getUser('user') ?? interaction.user;
      // Re-check the numbers first, so a member who just levelled sees the badge without waiting
      // for the daily sweep.
      const earnedNow = evaluateDeterministicBadges(guildId, user.id);
      const badges = listUserBadges(guildId, user.id);
      const progress = badgeProgress(guildId, user.id);
      const missing = BADGE_CATALOG
        .filter((badge) => badge.rule !== 'manual' && !badges.some((entry) => entry.id === badge.id))
        .map((badge) => `${badge.emoji} ${badge.name}: ${Math.min(progress[badge.rule], badge.threshold)}/${badge.threshold}`);
      await reply(interaction, {
        embeds: [embed(t, {
          tone: 'info',
          title: `${t.e('trophy')} ${user.username}'s badges`,
          text: badgesText(badges),
          fields: missing.length ? [{ name: 'In progress', value: truncate(missing.join('\n'), 1024) }] : [],
        })],
        flags: MessageFlags.Ephemeral,
      });
      if (earnedNow.length) {
        console.log(`[community-plus] ${user.id} earned ${earnedNow.join(', ')} in guild ${guildId}.`);
      }
      return;
    }

    if (!interaction.memberPermissions?.has(P.ManageGuild)) {
      throw new UserError('You need Manage Server to give or remove badges.');
    }

    const user = interaction.options.getUser('user', true);
    const badgeId = interaction.options.getString('badge', true);
    const badge = badgeById(badgeId);
    if (!badge) throw new UserError(`There's no badge called "${badgeId}".`);

    if (sub === 'grant') {
      const isNew = awardBadge(guildId, user.id, badge.id, {
        awardedBy: interaction.user.id,
        reason: 'Given by staff.',
      });
      await reply(interaction, {
        embeds: [note(t, 'trophy', isNew
          ? `Gave ${badge.emoji} **${badge.name}** to ${user}.`
          : `${user} already has ${badge.emoji} **${badge.name}**.`, 'success')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const removed = revokeBadge(guildId, user.id, badge.id);
    await reply(interaction, {
      embeds: [note(t, 'trophy', removed
        ? `Removed ${badge.emoji} **${badge.name}** from ${user}.`
        : `${user} does not have ${badge.emoji} **${badge.name}**.`, removed ? 'success' : 'info')],
      flags: MessageFlags.Ephemeral,
    });
  },
};

const solvedCommand = {
  data: new SlashCommandBuilder()
    .setName('solved')
    .setDescription('Mark this support thread as solved')
    .addStringOption((o) => o.setName('note').setDescription('What solved it (optional)').setMaxLength(500))
    .addBooleanOption((o) => o.setName('lock').setDescription('Lock and archive the thread afterwards')),

  async run(interaction) {
    const thread = interaction.channel;
    if (!thread?.isThread?.() || !isForumParent(thread.parent)) {
      throw new UserError('Run `/solved` inside a thread in a support forum.');
    }

    const config = configForThread(thread);
    if (!config) throw new UserError('This forum is not set up for support. An admin can run `/forum setup`.');

    const starterId = thread.ownerId ?? null;
    const staff = interaction.memberPermissions?.has(P.ManageThreads)
      || interaction.memberPermissions?.has(P.ManageGuild);
    if (!staff && interaction.user.id !== starterId) {
      throw new UserError('Only the person who opened this thread or a staff member can mark it solved.');
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const t = theme(interaction.guildId);

    if (config.solvedTagId) {
      await addThreadTag(thread, config.solvedTagId).catch((error) => {
        console.warn(`[community-plus] Could not add the solved tag to ${thread.id}: ${error.message}`);
      });
    }

    const noteText = interaction.options.getString('note');
    const summary = embed(t, {
      tone: 'success',
      title: `${t.e('success')} Marked as solved`,
      text: noteText ? truncate(noteText, 500) : 'This support thread is solved.',
      fields: [{ name: 'Solved by', value: `<@${interaction.user.id}>`, inline: true }],
      footer: true,
    }).setTimestamp();

    await thread.send({ embeds: [summary], allowedMentions: { parse: [] } })
      .catch((error) => console.warn(`[community-plus] Could not post the solved summary in ${thread.id}: ${error.message}`));

    // Helper credit goes to the person who helped, never to the member who opened the thread, so
    // the counter cannot be farmed by marking your own threads solved.
    const credited = interaction.user.id !== starterId;
    let earned = [];
    if (credited) {
      recordForumSolved(interaction.guildId, interaction.user.id);
      earned = evaluateDeterministicBadges(interaction.guildId, interaction.user.id);
    }

    if (interaction.options.getBoolean('lock')) {
      await thread.setLocked(true).catch(() => {});
      await thread.setArchived(true).catch(() => {});
    }

    const lines = ['Thread marked as solved.'];
    if (config.solvedTagId) lines.push('The solved tag was applied.');
    if (interaction.options.getBoolean('lock')) lines.push('The thread is locked and archived.');
    lines.push(credited ? `Helper credit: ${forumSolvedCount(interaction.guildId, interaction.user.id)} solved.` : 'Your own thread, so no helper credit.');
    if (earned.length) lines.push(`New badge: ${earned.map((id) => badgeById(id)?.name ?? id).join(', ')}.`);

    await reply(interaction, { embeds: [note(t, 'success', lines.join('\n'), 'success')] });
  },
};

// Tag names are friendlier than snowflakes in a command someone types by hand.
function resolveTag(forum, name) {
  if (!name) return null;
  const wanted = String(name).trim().toLowerCase();
  if (!wanted) return null;
  const tags = forum?.availableTags ?? [];
  const match = tags.find((tag) => tag.name.toLowerCase() === wanted);
  if (!match) {
    const names = tags.map((tag) => tag.name).slice(0, 10).join(', ');
    throw new UserError(`No tag called "${name}" in ${forum}. Available tags: ${names || 'none'}.`);
  }
  return match.id;
}

const forumCommand = {
  data: new SlashCommandBuilder()
    .setName('forum')
    .setDescription('Forum support helper')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand((s) => s.setName('setup').setDescription('Choose the support forum, its tags and welcome text')
      .addChannelOption((o) => o.setName('channel').setDescription('The forum channel')
        .addChannelTypes(ChannelType.GuildForum, ChannelType.GuildMedia))
      .addStringOption((o) => o.setName('welcome').setDescription('Welcome message for new threads, {user} is the author').setMaxLength(1500))
      .addStringOption((o) => o.setName('tag').setDescription('Tag added to new threads (by name)'))
      .addStringOption((o) => o.setName('solved_tag').setDescription('Tag used by /solved (by name)'))
      .addIntegerOption((o) => o.setName('auto_close_hours').setDescription('Close threads after this much quiet (0 = never)').setMinValue(0).setMaxValue(720))
      .addBooleanOption((o) => o.setName('requires_tag').setDescription('Add the default tag when a new thread has none')))
    .addSubcommand((s) => s.setName('show').setDescription('Show the forum support setup'))
    .addSubcommand((s) => s.setName('remove').setDescription('Turn the forum support helper off')),

  async run(interaction) {
    const sub = interaction.options.getSubcommand();
    const t = theme(interaction.guildId);
    const existing = listForumConfigs(interaction.guildId)[0] ?? null;

    if (sub === 'show' || (sub === 'setup' && !interaction.options.getChannel('channel') && !existing)) {
      if (!existing) {
        await reply(interaction, {
          embeds: [note(t, 'info', 'No support forum is set up yet. Run `/forum setup` with a forum channel.')],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const forum = await interaction.guild.channels.fetch(existing.forumChannelId).catch(() => null);
      const tagName = (id) => forum?.availableTags?.find((tag) => tag.id === id)?.name ?? id ?? 'none';
      await reply(interaction, {
        embeds: [embed(t, {
          tone: 'info',
          title: `${t.e('question')} Forum support setup`,
          text: [
            `**Forum:** <#${existing.forumChannelId}>`,
            `**New-thread tag:** ${existing.tagId ? tagName(existing.tagId) : 'none'}`,
            `**Solved tag:** ${existing.solvedTagId ? tagName(existing.solvedTagId) : 'none'}`,
            `**Auto-close:** ${existing.autoCloseHours ? `${existing.autoCloseHours}h of quiet` : 'off'}`,
            `**Require a tag:** ${existing.requiresTag ? 'yes' : 'no'}`,
            `**Welcome:** ${existing.welcomeMessage ? truncate(existing.welcomeMessage, 400) : 'none'}`,
          ].join('\n'),
          footer: true,
        })],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === 'remove') {
      const removed = deleteForumConfig(interaction.guildId);
      await reply(interaction, {
        embeds: [note(t, 'success', removed ? 'Forum support helper turned off.' : 'There was no forum setup to remove.', removed ? 'success' : 'info')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    // setup
    const channel = interaction.options.getChannel('channel');
    const forum = channel
      ?? await interaction.guild.channels.fetch(existing.forumChannelId).catch(() => null);
    if (!forum || !isForumParent(forum)) throw new UserError('Pick a forum channel for the support helper.');

    const changes = { forumChannelId: forum.id };
    const tagName = interaction.options.getString('tag');
    const solvedTagName = interaction.options.getString('solved_tag');
    if (tagName !== null && tagName !== undefined) changes.tagId = resolveTag(forum, tagName);
    if (solvedTagName !== null && solvedTagName !== undefined) changes.solvedTagId = resolveTag(forum, solvedTagName);
    const welcome = interaction.options.getString('welcome');
    if (welcome !== null && welcome !== undefined) changes.welcomeMessage = welcome;
    const hours = interaction.options.getInteger('auto_close_hours');
    if (hours !== null && hours !== undefined) changes.autoCloseHours = hours;
    const requiresTag = interaction.options.getBoolean('requires_tag');
    if (requiresTag !== null && requiresTag !== undefined) changes.requiresTag = requiresTag;

    const saved = saveForumConfig(interaction.guildId, changes);
    await reply(interaction, {
      embeds: [note(t, 'success', `Forum support helper is watching ${forum}. New threads get the welcome message${saved.tagId ? ' and its tag' : ''}.`, 'success')],
      flags: MessageFlags.Ephemeral,
    });
  },
};

// ---- Giveaway and sticky polish (#104) --------------------------------------------------------
//
// Small deterministic helpers other modules and the dashboard can read without re-implementing the
// queries. They change nothing, so calling them from a page refresh is free.

// Running giveaways with the time left, soonest first.
export function giveawayOverview(guildId, now = Date.now(), limit = 20) {
  const rows = sql('SELECT id, channel_id, prize, winners, ends_at FROM giveaways WHERE guild_id = ? AND ended = 0 ORDER BY ends_at ASC LIMIT ?')
    .all(guildId, Math.max(1, Math.min(100, Number(limit) || 20)));
  return rows.map((row) => ({
    id: Number(row.id),
    channelId: row.channel_id,
    prize: row.prize,
    winners: Number(row.winners),
    endsAt: Number(row.ends_at),
    endsInMs: Math.max(0, Number(row.ends_at) - now),
  }));
}

// The sticky message rows for a guild, with the one problem worth fixing named for each. A sticky
// that still exists but cannot be posted is the failure a server actually notices, so it is called
// out instead of silently staying broken.
export function stickyOverview(guild) {
  const rows = sql('SELECT channel_id, content, message_id FROM stickies WHERE guild_id = ? ORDER BY channel_id')
    .all(guild.id);
  return rows.map((row) => {
    const channel = guild.channels?.cache?.get?.(row.channel_id) ?? null;
    let problem = null;
    if (!channel) problem = 'The channel no longer exists.';
    else {
      // Unknown permissions (no cached bot member, a stub channel) are not a problem to report.
      let permissions = null;
      try {
        permissions = channel.permissionsFor?.(guild.members?.me) ?? null;
      } catch {
        permissions = null;
      }
      if (permissions && !permissions.has([P.ViewChannel, P.SendMessages, P.EmbedLinks])) {
        problem = 'I cannot post here anymore.';
      }
    }
    return {
      channelId: row.channel_id,
      content: row.content,
      messageId: row.message_id,
      missing: !channel,
      problem,
    };
  });
}

// ---- Loop and module --------------------------------------------------------------------------

async function sweepGuildBadges(guild) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `badges:sweep:${guild.id}`;
  if (kv.get(key) === day) return;

  // Levels, voice time and invites are the only sources of automatic badges, so only members with
  // a row in one of them can gain anything. The cap keeps one huge server from stalling the loop.
  const rows = sql(`
    SELECT user_id FROM levels WHERE guild_id = ?
    UNION SELECT user_id FROM voice_time WHERE guild_id = ?
    UNION SELECT inviter_id AS user_id FROM invite_joins WHERE guild_id = ?
    LIMIT 500
  `).all(guild.id, guild.id, guild.id);

  for (const row of rows) {
    if (!row.user_id) continue;
    try {
      evaluateDeterministicBadges(guild.id, row.user_id);
    } catch (error) {
      console.warn(`[community-plus] Badge sweep failed for ${row.user_id} in ${guild.id}: ${error.message}`);
    }
  }
  kv.set(key, day);
}

export function startCommunityLoop(client) {
  let running = false;

  const tick = async () => {
    if (running || !client?.isReady?.()) return;
    running = true;
    try {
      for (const guild of client.guilds.cache.values()) {
        try {
          await checkTodayBirthdays(guild);
          await sweepForumThreads(guild);
          await sweepGuildBadges(guild);
        } catch (error) {
          console.warn(`[community-plus] ${guild.id}: ${error.message}`);
        }
      }
    } finally {
      running = false;
    }
  };

  const first = setTimeout(tick, FIRST_CHECK_MS);
  first.unref?.();
  const timer = setInterval(tick, CHECK_INTERVAL_MS);
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

export default {
  name: 'Community Plus',
  slot: 'star',
  module: null,
  commands: [birthdayCommand, badgesCommand, solvedCommand, forumCommand],
  components: {},

  register(client) {
    client.on(Events.ThreadCreate, (thread) => {
      onThreadCreate(thread).catch((error) => {
        console.warn(`[community-plus] Thread welcome failed in guild ${thread?.guildId}: ${error.message}`);
      });
    });
    startCommunityLoop(client);
  },
};
