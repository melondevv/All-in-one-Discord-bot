// Live server analytics: daily counts buffered in memory, flushed to SQLite every minute,
// pruned after 90 days, plus a rolling 5-minute message counter for the live "Now" panel.
// Also keeps per-channel daily message counts and per-member daily messages/voice minutes so the
// Insights page can rank channels, build a staff performance table and predict member retention.
import { Events } from 'discord.js';
import { db, sql } from './db.js';

export const ANALYTICS_DAYS = [7, 30, 90];
export const RETENTION_DAYS = 90;

const FIELDS = new Set(['joins', 'leaves', 'messages', 'voiceMinutes', 'commands']);
const FIVE_MINUTES_MS = 300_000;
const DAY_MS = 86_400_000;

// Created on import so the module works on its own and only ever adds tables.
db.exec(`
  CREATE TABLE IF NOT EXISTS analytics_channels (
    guild_id TEXT NOT NULL,
    day TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    messages INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, day, channel_id)
  );
  CREATE TABLE IF NOT EXISTS analytics_members (
    guild_id TEXT NOT NULL,
    day TEXT NOT NULL,
    user_id TEXT NOT NULL,
    messages INTEGER NOT NULL DEFAULT 0,
    voice_minutes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, day, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_analytics_channels_day ON analytics_channels (day);
  CREATE INDEX IF NOT EXISTS idx_analytics_members_day ON analytics_members (day);
`);

// Pending daily increments: `${guildId}:${day}` -> { guildId, day, joins, leaves, messages, voiceMinutes, commands }
const pending = new Map();
// Pending per-channel increments: `${guildId}:${day}:${channelId}` -> { guildId, day, channelId, messages }
const pendingChannels = new Map();
// Pending per-member increments: `${guildId}:${day}:${userId}` -> { guildId, day, userId, messages, voiceMinutes }
const pendingMembers = new Map();
// Rolling 5-minute message buckets: guildId -> Map<epochSecond, count>
const recentMessages = new Map();

export const dayKey = (ts = Date.now()) => new Date(ts).toISOString().slice(0, 10);

function emptyBucket(guildId, day) {
  return { guildId, day, joins: 0, leaves: 0, messages: 0, voiceMinutes: 0, commands: 0 };
}

function recordRecentMessage(guildId, n, now) {
  const sec = Math.floor(now / 1000);
  let buckets = recentMessages.get(guildId);
  if (!buckets) {
    buckets = new Map();
    recentMessages.set(guildId, buckets);
  }
  buckets.set(sec, (buckets.get(sec) ?? 0) + n);
  // Keep each guild map bounded when traffic arrives continuously.
  if (buckets.size > 360) {
    const cutoff = Math.floor((now - FIVE_MINUTES_MS) / 1000);
    for (const s of buckets.keys()) {
      if (s < cutoff) buckets.delete(s);
    }
  }
}

export function recentMessageCount(guildId, now = Date.now()) {
  const buckets = recentMessages.get(guildId);
  if (!buckets) return 0;
  const minSec = Math.floor((now - FIVE_MINUTES_MS) / 1000);
  const maxSec = Math.floor(now / 1000);
  let total = 0;
  for (const [sec, count] of buckets) {
    if (sec < minSec) buckets.delete(sec);
    else if (sec <= maxSec) total += count;
  }
  if (buckets.size === 0) recentMessages.delete(guildId);
  return total;
}

function addChannelMessages(guildId, day, channelId, amount) {
  const key = `${guildId}:${day}:${channelId}`;
  let row = pendingChannels.get(key);
  if (!row) {
    row = { guildId, day, channelId, messages: 0 };
    pendingChannels.set(key, row);
  }
  row.messages += amount;
}

function addMemberMetric(guildId, day, userId, field, amount) {
  const key = `${guildId}:${day}:${userId}`;
  let row = pendingMembers.get(key);
  if (!row) {
    row = { guildId, day, userId, messages: 0, voiceMinutes: 0 };
    pendingMembers.set(key, row);
  }
  row[field] += amount;
}

// `meta` is optional: pass { channelId, userId } with message counts so the channel and member
// breakdowns stay in step with the daily total.
export function record(guildId, field, n = 1, now = Date.now(), meta = null) {
  if (!guildId || !FIELDS.has(field)) return;
  const amount = Math.floor(Number(n));
  if (!Number.isFinite(amount) || amount <= 0) return;
  const day = dayKey(now);
  const key = `${guildId}:${day}`;
  let bucket = pending.get(key);
  if (!bucket) {
    bucket = emptyBucket(guildId, day);
    pending.set(key, bucket);
  }
  bucket[field] += amount;
  if (field === 'messages') {
    recordRecentMessage(guildId, amount, now);
    const channelId = typeof meta?.channelId === 'string' ? meta.channelId : null;
    const userId = typeof meta?.userId === 'string' ? meta.userId : null;
    if (channelId) addChannelMessages(guildId, day, channelId, amount);
    if (userId) addMemberMetric(guildId, day, userId, 'messages', amount);
  }
}

// One minute of voice activity for one member. Called by the minute timer in startAnalytics.
export function recordVoiceMinute(guildId, userId, n = 1, now = Date.now()) {
  if (!guildId || !userId) return;
  const amount = Math.floor(Number(n));
  if (!Number.isFinite(amount) || amount <= 0) return;
  addMemberMetric(guildId, dayKey(now), userId, 'voiceMinutes', amount);
}

export function flushAnalytics() {
  if (pending.size === 0 && pendingChannels.size === 0 && pendingMembers.size === 0) return 0;

  const channelStmt = sql(
    `INSERT INTO analytics_channels (guild_id, day, channel_id, messages)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(guild_id, day, channel_id) DO UPDATE SET messages = messages + excluded.messages`,
  );
  for (const [key, row] of [...pendingChannels.entries()]) {
    channelStmt.run(row.guildId, row.day, row.channelId, row.messages);
    pendingChannels.delete(key);
  }

  const memberStmt = sql(
    `INSERT INTO analytics_members (guild_id, day, user_id, messages, voice_minutes)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, day, user_id) DO UPDATE SET
       messages = messages + excluded.messages,
       voice_minutes = voice_minutes + excluded.voice_minutes`,
  );
  for (const [key, row] of [...pendingMembers.entries()]) {
    memberStmt.run(row.guildId, row.day, row.userId, row.messages, row.voiceMinutes);
    pendingMembers.delete(key);
  }

  if (pending.size === 0) return 0;
  const stmt = sql(
    `INSERT INTO analytics_daily (guild_id, day, joins, leaves, messages, voice_minutes, commands)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, day) DO UPDATE SET
       joins = joins + excluded.joins,
       leaves = leaves + excluded.leaves,
       messages = messages + excluded.messages,
       voice_minutes = voice_minutes + excluded.voice_minutes,
       commands = commands + excluded.commands`,
  );
  let flushed = 0;
  for (const [key, b] of [...pending.entries()]) {
    stmt.run(b.guildId, b.day, b.joins, b.leaves, b.messages, b.voiceMinutes, b.commands);
    pending.delete(key);
    flushed += 1;
  }
  return flushed;
}

export function pruneAnalytics(now = Date.now(), keepDays = RETENTION_DAYS) {
  const days = Math.max(1, Math.floor(Number(keepDays) || RETENTION_DAYS));
  const cutoffDay = dayKey(now - days * DAY_MS);
  const res = sql('DELETE FROM analytics_daily WHERE day < ?').run(cutoffDay);
  sql('DELETE FROM analytics_channels WHERE day < ?').run(cutoffDay);
  sql('DELETE FROM analytics_members WHERE day < ?').run(cutoffDay);

  const minSec = Math.floor((now - FIVE_MINUTES_MS) / 1000);
  for (const [guildId, buckets] of recentMessages) {
    for (const sec of buckets.keys()) {
      if (sec < minSec) buckets.delete(sec);
    }
    if (buckets.size === 0) recentMessages.delete(guildId);
  }
  return Number(res.changes ?? 0);
}

// Days covered by a range ending today, oldest first, matching getDailySeries.
function rangeDays(days, now = Date.now()) {
  const count = Math.max(1, Math.min(RETENTION_DAYS, Math.floor(Number(days) || 30)));
  const dates = [];
  for (let i = count - 1; i >= 0; i -= 1) dates.push(dayKey(now - i * DAY_MS));
  return dates;
}

// Messages per channel over the last `days` days, biggest first. Includes unflushed counts.
export function getChannelActivity(guildId, days = 30, now = Date.now()) {
  const dates = rangeDays(days, now);
  const startDay = dates[0];
  const endDay = dates[dates.length - 1];
  const totals = new Map();
  const rows = sql(
    `SELECT channel_id, SUM(messages) AS messages FROM analytics_channels
     WHERE guild_id = ? AND day >= ? AND day <= ? GROUP BY channel_id`,
  ).all(guildId, startDay, endDay);
  for (const row of rows) totals.set(row.channel_id, Number(row.messages) || 0);
  for (const row of pendingChannels.values()) {
    if (row.guildId !== guildId || row.day < startDay || row.day > endDay) continue;
    totals.set(row.channelId, (totals.get(row.channelId) ?? 0) + row.messages);
  }
  return [...totals.entries()]
    .map(([channelId, messages]) => ({ channelId, messages }))
    .filter((entry) => entry.messages > 0)
    .sort((a, b) => b.messages - a.messages || a.channelId.localeCompare(b.channelId));
}

// Per-member activity between two inclusive day keys (YYYY-MM-DD). Only members with recorded
// activity are returned. Used for range totals and for the last-7-days vs prior-7-days comparison.
export function getMemberActivityBetween(guildId, startDay, endDay) {
  const byUser = new Map();
  const apply = (userId, day, messages, voiceMinutes) => {
    let entry = byUser.get(userId);
    if (!entry) {
      entry = { userId, messages: 0, voiceMinutes: 0, activeDays: 0, lastActiveDay: null };
      byUser.set(userId, entry);
    }
    const msgs = Number(messages) || 0;
    const voice = Number(voiceMinutes) || 0;
    entry.messages += msgs;
    entry.voiceMinutes += voice;
    if (msgs > 0 || voice > 0) {
      entry.activeDays += 1;
      if (!entry.lastActiveDay || day > entry.lastActiveDay) entry.lastActiveDay = day;
    }
  };
  const rows = sql(
    `SELECT user_id, day, messages, voice_minutes FROM analytics_members
     WHERE guild_id = ? AND day >= ? AND day <= ?`,
  ).all(guildId, startDay, endDay);
  for (const row of rows) apply(row.user_id, row.day, row.messages, row.voice_minutes);
  for (const row of pendingMembers.values()) {
    if (row.guildId !== guildId || row.day < startDay || row.day > endDay) continue;
    apply(row.userId, row.day, row.messages, row.voiceMinutes);
  }
  return [...byUser.values()].filter((entry) => entry.messages > 0 || entry.voiceMinutes > 0);
}

// Per-member activity over the last `days` days. Only members with recorded activity are returned.
export function getMemberActivity(guildId, days = 30, now = Date.now()) {
  const dates = rangeDays(days, now);
  return getMemberActivityBetween(guildId, dates[0], dates[dates.length - 1]);
}

export function getDailySeries(guildId, days = 30, now = Date.now()) {
  const count = Math.max(1, Math.min(RETENTION_DAYS, Math.floor(Number(days) || 30)));
  const dates = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    dates.push(dayKey(now - i * DAY_MS));
  }
  const startDay = dates[0];
  const endDay = dates[dates.length - 1];

  const rows = sql(
    `SELECT day, joins, leaves, messages, voice_minutes, commands
     FROM analytics_daily
     WHERE guild_id = ? AND day >= ? AND day <= ?`,
  ).all(guildId, startDay, endDay);

  const byDay = new Map();
  for (const row of rows) {
    byDay.set(row.day, {
      day: row.day,
      joins: row.joins,
      leaves: row.leaves,
      messages: row.messages,
      voiceMinutes: row.voice_minutes,
      commands: row.commands,
    });
  }

  for (const day of dates) {
    const live = pending.get(`${guildId}:${day}`);
    if (!live) continue;
    const entry = byDay.get(day) ?? { day, joins: 0, leaves: 0, messages: 0, voiceMinutes: 0, commands: 0 };
    entry.joins += live.joins;
    entry.leaves += live.leaves;
    entry.messages += live.messages;
    entry.voiceMinutes += live.voiceMinutes;
    entry.commands += live.commands;
    byDay.set(day, entry);
  }

  const totals = { joins: 0, leaves: 0, messages: 0, voiceMinutes: 0, commands: 0 };
  const series = dates.map((day) => {
    const entry = byDay.get(day) ?? { day, joins: 0, leaves: 0, messages: 0, voiceMinutes: 0, commands: 0 };
    totals.joins += entry.joins;
    totals.leaves += entry.leaves;
    totals.messages += entry.messages;
    totals.voiceMinutes += entry.voiceMinutes;
    totals.commands += entry.commands;
    return entry;
  });

  return { days: count, series, totals };
}

// Counts non-bot members currently connected to a voice or stage channel. Never uses presences.
export function countInVoice(guild) {
  const states = guild?.voiceStates?.cache;
  if (!states) return 0;
  let total = 0;
  for (const vs of states.values()) {
    if (vs.channelId && !vs.member?.user?.bot) total += 1;
  }
  return total;
}

export function getAnalytics(guild, { days = 30, now = Date.now() } = {}) {
  const range = ANALYTICS_DAYS.includes(days) ? days : 30;
  const { series, totals } = getDailySeries(guild.id, range, now);
  return {
    days: range,
    now: {
      members: guild.memberCount ?? 0,
      inVoice: countInVoice(guild),
      messagesLast5m: recentMessageCount(guild.id, now),
    },
    totals,
    series,
  };
}

export function startAnalytics(client) {
  client.on(Events.GuildMemberAdd, (member) => {
    if (member?.guild?.id && !member.user?.bot) record(member.guild.id, 'joins', 1);
  });
  client.on(Events.GuildMemberRemove, (member) => {
    if (member?.guild?.id && !member.user?.bot) record(member.guild.id, 'leaves', 1);
  });
  client.on(Events.MessageCreate, (message) => {
    if (message?.inGuild?.() && !message.author?.bot && !message.webhookId) {
      record(message.guildId, 'messages', 1, Date.now(), { channelId: message.channelId, userId: message.author.id });
    }
  });
  client.on(Events.InteractionCreate, (interaction) => {
    if (interaction?.inGuild?.() && interaction.isChatInputCommand?.()) {
      record(interaction.guildId, 'commands', 1);
    }
  });

  client.once(Events.ClientReady, () => {
    try {
      pruneAnalytics();
    } catch (error) {
      console.warn(`[analytics] Initial prune failed: ${error.message}`);
    }

    setInterval(() => {
      for (const guild of client.guilds.cache.values()) {
        const active = countInVoice(guild);
        if (active > 0) record(guild.id, 'voiceMinutes', active);
        // Per-member voice minutes for the staff performance table. Skips bots when known.
        const states = guild.voiceStates?.cache;
        if (states) {
          for (const vs of states.values()) {
            if (!vs.channelId) continue;
            const member = vs.member ?? guild.members?.cache?.get?.(vs.id);
            if (member?.user?.bot) continue;
            recordVoiceMinute(guild.id, vs.id, 1);
          }
        }
      }
      try {
        flushAnalytics();
      } catch (error) {
        console.warn(`[analytics] Flush failed: ${error.message}`);
      }
    }, 60_000).unref();

    setInterval(() => {
      try {
        pruneAnalytics();
      } catch (error) {
        console.warn(`[analytics] Prune failed: ${error.message}`);
      }
    }, DAY_MS).unref();
  });
}

export function resetAnalyticsMemory() {
  pending.clear();
  pendingChannels.clear();
  pendingMembers.clear();
  recentMessages.clear();
}
