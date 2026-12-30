// Advanced server analytics for the Insights page: the most active channels, message statistics,
// an estimated member-growth series, the staff performance table and deterministic retention
// predictions (how likely each member is to stay or leave).
//
// The retention maths is fixed and explainable: every percentage comes from a small list of
// weighted factors shown next to the result, never from a model or a guess. Same data in, same
// percentage out.
import {
  ANALYTICS_DAYS,
  dayKey,
  getAnalytics,
  getChannelActivity,
  getMemberActivityBetween,
} from './analytics.js';
import { getStaffLeaderboard } from './staffmgmt.js';

const DAY_MS = 86_400_000;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round1 = (value) => Math.round(value * 10) / 10;

// ---------------------------------------------------------------------------------------------
// Channels and message statistics

function channelLabel(guild, channelId) {
  let channel = null;
  try {
    channel = guild?.channels?.cache?.get?.(channelId) ?? null;
  } catch {
    channel = null;
  }
  if (!channel) return { name: 'deleted-channel', found: false };
  const kind = channel.isVoiceBased?.() ? 'voice' : channel.isThread?.() ? 'thread' : 'text';
  return { name: channel.name ?? channelId, found: true, kind };
}

export function getChannelRanking(guild, { days = 30, now = Date.now() } = {}) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  if (!guildId) return [];
  const rows = getChannelActivity(guildId, days, now);
  const total = rows.reduce((sum, row) => sum + row.messages, 0);
  return rows.map((row) => {
    const info = channelLabel(guild, row.channelId);
    return {
      channelId: row.channelId,
      name: info.name,
      kind: info.kind ?? 'text',
      found: info.found,
      messages: row.messages,
      share: total > 0 ? Math.round((row.messages / total) * 1000) / 10 : 0,
    };
  });
}

export function getMessageStats(series, channels) {
  let peakDay = null;
  let peakMessages = 0;
  let total = 0;
  for (const row of series ?? []) {
    const value = Number(row.messages) || 0;
    total += value;
    if (value > peakMessages) {
      peakMessages = value;
      peakDay = row.day;
    }
  }
  const days = Math.max(1, (series ?? []).length);
  return {
    total,
    avgPerDay: round1(total / days),
    peakDay: peakMessages > 0 ? peakDay : null,
    peakMessages,
    activeChannels: (channels ?? []).filter((entry) => entry.messages > 0).length,
    busiestChannel: channels?.[0] ?? null,
  };
}

// Estimated members at the end of each day. Walks backwards from the current member count using
// each day's joins minus leaves. When the count is unknown (e.g. a stub guild) it starts from 0.
export function getMemberGrowth(series, currentMembers) {
  const rows = series ?? [];
  if (!rows.length) return [];
  const net = (row) => (Number(row.joins) || 0) - (Number(row.leaves) || 0);
  const netTotal = rows.reduce((sum, row) => sum + net(row), 0);
  const current = Math.max(0, Math.round(Number(currentMembers) || 0));
  // Anchor the line to the current member count when the recorded net growth fits inside it.
  // Otherwise (count unknown, or growth larger than the count) start from zero.
  const anchored = current > 0 && current - netTotal >= 0;
  let running = anchored ? current - netTotal : 0;
  return rows.map((row) => {
    running = Math.max(0, running + net(row));
    return { day: row.day, members: running };
  });
}

// ---------------------------------------------------------------------------------------------
// Retention predictions

function dayNumber(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? ''));
  if (!match) return null;
  return Math.floor(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS);
}

function memberInfo(guild, userId) {
  let member = null;
  try {
    member = guild?.members?.cache?.get?.(userId) ?? null;
  } catch {
    member = null;
  }
  const joinedAt = Number(member?.joinedTimestamp) || null;
  return {
    member,
    name: member?.displayName ?? member?.user?.globalName ?? member?.user?.username ?? `Unknown (${userId})`,
    avatarUrl: (() => {
      try {
        return member?.user?.displayAvatarURL?.({ size: 64, extension: 'png' }) ?? null;
      } catch {
        return null;
      }
    })(),
    joinedAt,
  };
}

// Deterministic stay/leave estimate for one member. Returns { stayChance, leaveChance, confidence,
// factors } where factors explains every adjustment to the neutral 50% starting point.
export function predictRetention({
  recentMessages = 0,
  recentVoiceMinutes = 0,
  priorMessages = 0,
  daysSinceActive = null,
  tenureDays = null,
} = {}) {
  let score = 50;
  const factors = [];

  // 1. Recent message volume: up to +20 for 10+ messages in the last 7 days.
  const messageBoost = Math.min(20, Math.max(0, recentMessages) * 2);
  if (messageBoost > 0) {
    score += messageBoost;
    factors.push({ label: `Sent ${recentMessages} message${recentMessages === 1 ? '' : 's'} in the last 7 days`, effect: `+${messageBoost}` });
  }

  // 2. Recent voice time: up to +5 for 50+ minutes in the last 7 days.
  const voiceBoost = Math.min(5, Math.floor(Math.max(0, recentVoiceMinutes) / 10));
  if (voiceBoost > 0) {
    score += voiceBoost;
    factors.push({ label: `Spent ${Math.round(recentVoiceMinutes)} min in voice in the last 7 days`, effect: `+${voiceBoost}` });
  }

  // 3. Momentum: recent 7 days compared with the 7 days before.
  const recent = Math.max(0, recentMessages);
  const prior = Math.max(0, priorMessages);
  if (prior === 0 && recent === 0) {
    score -= 20;
    factors.push({ label: 'No messages in the last 14 days', effect: '-20' });
  } else if (prior === 0 && recent > 0) {
    score += 5;
    factors.push({ label: 'Newly active this week', effect: '+5' });
  } else {
    const ratio = clamp((recent - prior) / prior, -1, 1);
    const delta = Math.round(ratio * 15);
    if (delta !== 0) {
      score += delta;
      factors.push({
        label: `Messages ${delta > 0 ? 'up' : 'down'} from ${prior} to ${recent} vs the week before`,
        effect: `${delta > 0 ? '+' : ''}${delta}`,
      });
    }
  }

  // 4. Recency of any recorded activity.
  if (daysSinceActive === null || daysSinceActive === undefined) {
    score -= 25;
    factors.push({ label: 'No recorded activity in the last 30 days', effect: '-25' });
  } else if (daysSinceActive <= 1) {
    score += 15;
    factors.push({ label: 'Active today or yesterday', effect: '+15' });
  } else if (daysSinceActive <= 3) {
    score += 8;
    factors.push({ label: `Active ${daysSinceActive} days ago`, effect: '+8' });
  } else if (daysSinceActive <= 7) {
    factors.push({ label: `Active ${daysSinceActive} days ago`, effect: '0' });
  } else if (daysSinceActive <= 13) {
    score -= 10;
    factors.push({ label: `Last active ${daysSinceActive} days ago`, effect: '-10' });
  } else if (daysSinceActive <= 29) {
    score -= 20;
    factors.push({ label: `Last active ${daysSinceActive} days ago`, effect: '-20' });
  } else {
    score -= 25;
    factors.push({ label: `Last active ${daysSinceActive} days ago`, effect: '-25' });
  }

  // 5. Tenure: brand-new members churn more, settled members stay.
  if (tenureDays !== null && tenureDays !== undefined) {
    if (tenureDays < 7) {
      score -= 10;
      factors.push({ label: 'Joined less than a week ago', effect: '-10' });
    } else if (tenureDays >= 30) {
      score += 5;
      factors.push({ label: ' Been in the server for 30+ days'.trim(), effect: '+5' });
    }
  }

  const stay = Math.round(clamp(score, 5, 95));
  const activitySeen = recent > 0 || prior > 0 || (daysSinceActive !== null && daysSinceActive !== undefined && daysSinceActive <= 29);
  const confidence = (recent + prior) >= 10 || recentVoiceMinutes >= 30 ? 'high' : activitySeen ? 'medium' : 'low';
  return {
    stayChance: stay,
    leaveChance: 100 - stay,
    confidence,
    factors,
  };
}

export function getRetentionPredictions(guild, { days = 30, now = Date.now(), limit = 200 } = {}) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  if (!guildId) return { members: [], atRisk: [], loyal: [], note: '' };
  const today = dayKey(now);
  const todayNum = dayNumber(today);
  const recentStart = dayKey(now - 6 * DAY_MS);
  const priorStart = dayKey(now - 13 * DAY_MS);
  const priorEnd = dayKey(now - 7 * DAY_MS);
  const monthStart = dayKey(now - 29 * DAY_MS);

  const recent = getMemberActivityBetween(guildId, recentStart, today);
  const prior = getMemberActivityBetween(guildId, priorStart, priorEnd);
  const month = getMemberActivityBetween(guildId, monthStart, today);
  const recentMap = new Map(recent.map((row) => [row.userId, row]));
  const priorMap = new Map(prior.map((row) => [row.userId, row]));
  const monthMap = new Map(month.map((row) => [row.userId, row]));

  // Candidate set: recent actors first, then other members with recorded activity, then the
  // cached member list (bounded) so quiet members with a known join date can still be scored.
  const candidates = [];
  const seen = new Set();
  const add = (userId) => {
    if (!userId || seen.has(userId) || candidates.length >= limit) return;
    seen.add(userId);
    candidates.push(userId);
  };
  for (const row of month) add(row.userId);
  for (const row of recent) add(row.userId);
  let scanned = 0;
  for (const member of guild?.members?.cache?.values?.() ?? []) {
    if (scanned >= 500) break;
    if (member?.user?.bot) continue;
    scanned += 1;
    add(member.id);
  }

  const members = [];
  for (const userId of candidates) {
    const info = memberInfo(guild, userId);
    if (info.member?.user?.bot) continue;
    const recentRow = recentMap.get(userId);
    const priorRow = priorMap.get(userId);
    const monthRow = monthMap.get(userId);
    const lastActiveDay = monthRow?.lastActiveDay ?? null;
    const lastNum = dayNumber(lastActiveDay);
    const daysSinceActive = lastNum !== null && todayNum !== null ? Math.max(0, todayNum - lastNum) : null;
    const tenureDays = info.joinedAt ? Math.max(0, Math.floor((now - info.joinedAt) / DAY_MS)) : null;
    const prediction = predictRetention({
      recentMessages: recentRow?.messages ?? 0,
      recentVoiceMinutes: recentRow?.voiceMinutes ?? 0,
      priorMessages: priorRow?.messages ?? 0,
      daysSinceActive,
      tenureDays,
    });
    members.push({
      userId,
      name: info.name,
      avatarUrl: info.avatarUrl,
      inServer: Boolean(info.member),
      stayChance: prediction.stayChance,
      leaveChance: prediction.leaveChance,
      confidence: prediction.confidence,
      factors: prediction.factors,
      messages7d: recentRow?.messages ?? 0,
      voiceMinutes7d: Math.round(recentRow?.voiceMinutes ?? 0),
      daysSinceActive,
      tenureDays,
    });
  }

  const byRisk = [...members].sort((a, b) => b.leaveChance - a.leaveChance || b.messages7d - a.messages7d || a.name.localeCompare(b.name));
  const byLoyalty = [...members].sort((a, b) => b.stayChance - a.stayChance || b.messages7d - a.messages7d || a.name.localeCompare(b.name));

  return {
    members,
    atRisk: byRisk.filter((entry) => entry.leaveChance >= 50).slice(0, 12),
    loyal: byLoyalty.filter((entry) => entry.stayChance >= 65).slice(0, 6),
    totals: {
      tracked: members.length,
      highRisk: members.filter((entry) => entry.leaveChance >= 60 && entry.confidence !== 'low').length,
      likelyStaying: members.filter((entry) => entry.stayChance >= 65).length,
    },
    note: 'Deterministic estimate from recorded activity: message volume, week-over-week momentum, recency, voice time and tenure. Low-confidence rows have little or no activity on record.',
  };
}

// ---------------------------------------------------------------------------------------------
// Combined payload for the Insights page

export function getAdvancedAnalytics(guild, { days = 30, now = Date.now() } = {}) {
  const range = ANALYTICS_DAYS.includes(Number(days)) ? Number(days) : 30;
  const base = getAnalytics(guild, { days: range, now });
  const guildId = guild?.id ?? guild;
  let staff = null;
  try {
    staff = getStaffLeaderboard(guild, { days: range, now });
  } catch {
    staff = null;
  }
  const channels = getChannelRanking(guild, { days: range, now });
  return {
    days: range,
    guildId,
    channels: channels.slice(0, 10),
    channelsTracked: channels.length,
    messageStats: getMessageStats(base.series, channels),
    memberGrowth: getMemberGrowth(base.series, base.now?.members ?? 0),
    staff,
    predictions: getRetentionPredictions(guild, { days: range, now }),
  };
}

export default { getAdvancedAnalytics, getChannelRanking, getMessageStats, getMemberGrowth, getRetentionPredictions, predictRetention };
