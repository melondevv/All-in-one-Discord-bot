// Staff accountability events: turns Discord-side staff actions into recorded activity.
//
// Every event here is checked against the Discord audit log before anything is recorded. When the
// audit log does not name a human executor (no entry, an expired entry, or the bot itself), nothing
// is recorded: the module never guesses that a staff member did something. Actions the bot performs
// on a staff member's behalf are recorded by the command that ran, with source 'bot'.
import { AuditLogEvent, Events } from 'discord.js';
import { getAccountabilityConfig, exportAccountabilityReport, recordStaffActivity } from '../accountability.js';
import { kv } from '../db.js';
import { getGuild } from '../settings.js';
import { embed, theme } from '../theme.js';
import { truncate } from '../util.js';

// The audit entry must be this fresh. Discord writes the entry within a second or two of the action;
// five seconds leaves room for a slow gateway without matching an older, unrelated entry.
const AUDIT_WINDOW_MS = 5_000;

// The module defaults to on for servers that already recorded activity, since `accountability` is
// not in the settings schema yet. An explicit `false` always wins.
function moduleActive(guildId) {
  try {
    return getGuild(guildId).modules?.accountability !== false;
  } catch {
    return false;
  }
}

function guard(label, handler) {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (error) {
      console.warn(`[accountability] ${label} failed: ${error.message}`);
    }
  };
}

// The newest matching audit entry, or null. Returns null unless the entry names a human executor,
// is recent enough and targets the event we are handling.
async function auditActor(guild, type, targetId) {
  if (!guild || typeof guild.fetchAuditLogs !== 'function' || !targetId) return null;
  let logs;
  try {
    logs = await guild.fetchAuditLogs({ type, limit: 6 });
  } catch {
    return null;
  }
  const entries = logs?.entries?.values ? [...logs.entries.values()] : [];
  const now = Date.now();
  const selfId = guild.client?.user?.id ?? null;
  for (const entry of entries) {
    if (!entry || String(entry.targetId ?? '') !== String(targetId)) continue;
    if (!Number.isFinite(entry.createdTimestamp) || now - entry.createdTimestamp > AUDIT_WINDOW_MS) continue;
    if (!entry.executorId || !entry.executor) continue;
    if (entry.executor.bot) continue;
    if (selfId && entry.executorId === selfId) continue;
    return entry;
  }
  return null;
}

function executorName(entry) {
  const name = entry?.executor?.username ?? entry?.executor?.globalName ?? entry?.executorId;
  return truncate(String(name ?? 'Unknown'), 100);
}

async function record(guild, entry, action, { targetId = null, targetName = null, details = null } = {}) {
  return recordStaffActivity(guild, {
    actorId: entry.executorId,
    actorName: executorName(entry),
    action,
    source: 'discord_audit',
    targetId,
    targetName,
    details,
  });
}

// ---- Event handlers -------------------------------------------------------------------------

async function onGuildBanAdd(ban) {
  if (!ban?.guild || !ban.user || !moduleActive(ban.guild.id)) return;
  const entry = await auditActor(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id);
  if (!entry) return;
  await record(ban.guild, entry, 'ban', {
    targetId: ban.user.id,
    targetName: ban.user.username,
    details: { reason: entry.reason ?? ban.reason ?? null },
  });
}

async function onGuildMemberRemove(member) {
  if (!member?.guild || !member.id || !moduleActive(member.guild.id)) return;
  // A leave writes no kick entry, so this only records an actual kick with an executor.
  const entry = await auditActor(member.guild, AuditLogEvent.MemberKick, member.id);
  if (!entry) return;
  await record(member.guild, entry, 'kick', {
    targetId: member.id,
    targetName: member.user?.username ?? null,
    details: { reason: entry.reason ?? null },
  });
}

async function onGuildMemberUpdate(before, after) {
  if (!after?.guild || !after.id || before?.partial || after.partial) return;
  if (!moduleActive(after.guild.id)) return;
  const beforeRoles = before?.roles?.cache;
  const afterRoles = after.roles?.cache;
  if (!beforeRoles || !afterRoles) return;

  const added = [...afterRoles.values()].filter((role) => !beforeRoles.has(role.id));
  const removed = [...beforeRoles.values()].filter((role) => !afterRoles.has(role.id));
  if (!added.length && !removed.length) return;

  const entry = await auditActor(after.guild, AuditLogEvent.MemberRoleUpdate, after.id);
  if (!entry) return;
  await record(after.guild, entry, 'role_modified', {
    targetId: after.id,
    targetName: after.user?.username ?? null,
    details: {
      added: added.map((role) => role.name),
      removed: removed.map((role) => role.name),
    },
  });
}

function channelChanges(before, after) {
  const changes = [];
  const fields = [
    ['name', 'name'],
    ['topic', 'topic'],
    ['nsfw', 'NSFW'],
    ['parentId', 'category'],
    ['rateLimitPerUser', 'slowmode'],
    ['userLimit', 'user limit'],
    ['position', 'position'],
  ];
  for (const [key, label] of fields) {
    if (key in after && key in before && before[key] !== after[key]) changes.push(label);
  }
  if (before.permissionOverwrites?.cache && after.permissionOverwrites?.cache) {
    const beforeCount = before.permissionOverwrites.cache.size;
    const afterCount = after.permissionOverwrites.cache.size;
    const overwriteChanged = [...after.permissionOverwrites.cache.values()]
      .some((overwrite) => String(overwrite.allow.bitfield) !== String(before.permissionOverwrites.cache.get(overwrite.id)?.allow.bitfield ?? '')
        || String(overwrite.deny.bitfield) !== String(before.permissionOverwrites.cache.get(overwrite.id)?.deny.bitfield ?? ''));
    if (overwriteChanged || beforeCount !== afterCount) changes.push('permissions');
  }
  return changes;
}

async function onChannelUpdate(before, after) {
  if (!after?.guild || !after.id || before?.partial || after.partial) return;
  if (!moduleActive(after.guild.id)) return;
  const changes = channelChanges(before, after);
  if (!changes.length) return;

  const entry = await auditActor(after.guild, AuditLogEvent.ChannelUpdate, after.id);
  if (!entry) return;
  await record(after.guild, entry, 'channel_modified', {
    targetId: after.id,
    targetName: after.name ? `#${after.name}` : null,
    details: { changes },
  });
}

async function onChannelDelete(channel) {
  if (!channel?.guild || !channel.id || !moduleActive(channel.guild.id)) return;
  const entry = await auditActor(channel.guild, AuditLogEvent.ChannelDelete, channel.id);
  if (!entry) return;
  await record(channel.guild, entry, 'channel_modified', {
    targetId: channel.id,
    targetName: channel.name ? `#${channel.name}` : null,
    details: { changes: ['deleted'], type: channel.type ?? null },
  });
}

async function onMessageDelete(message) {
  if (!message?.guild || !message.id || !moduleActive(message.guild.id)) return;
  // Discord only writes this entry when someone else deleted the message; the author's own delete
  // leaves no trace, so no actor can be named and nothing is recorded.
  const entry = await auditActor(message.guild, AuditLogEvent.MessageDelete, message.id);
  if (!entry) return;
  await record(message.guild, entry, 'message_deleted', {
    targetId: message.author?.id ?? null,
    targetName: message.author?.username ?? null,
    details: {
      channelId: message.channelId ?? null,
      messageId: message.id,
      preview: message.content ? truncate(message.content, 200) : null,
      attachments: message.attachments?.size ?? 0,
    },
  });
}

// ---- Periodic report ------------------------------------------------------------------------

const REPORT_INTERVAL_MS = 3_600_000;
const reportKey = (guildId) => `accountability:report:${guildId}`;

// "2026-W49" or "2026-12", in UTC. Used to send at most one report per period.
function periodToken(schedule, now) {
  const date = new Date(now);
  if (schedule === 'monthly') {
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  const week = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = week.getUTCDay() || 7;
  week.setUTCDate(week.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(week.getUTCFullYear(), 0, 1));
  const weekNumber = Math.ceil(((week - yearStart) / 86_400_000 + 1) / 7);
  return `${week.getUTCFullYear()}-W${String(weekNumber).padStart(2, '0')}`;
}

async function sendScheduledReport(guild) {
  const config = getAccountabilityConfig(guild.id);
  if (config.reportSchedule === 'off') return;
  const channelId = config.logChannelId ?? config.alertChannelId;
  if (!channelId) return;

  const token = `${config.reportSchedule}:${periodToken(config.reportSchedule, Date.now())}`;
  if (kv.get(reportKey(guild.id)) === token) return;

  const channel = guild.channels?.cache?.get?.(channelId)
    ?? await guild.channels?.fetch?.(channelId)?.catch?.(() => null);
  if (!channel?.isTextBased?.()) return;

  const report = await exportAccountabilityReport(guild, {
    range: config.reportSchedule === 'weekly' ? '7d' : '30d',
    format: 'json',
  });
  const summary = report.data.summary;
  const t = theme(guild.id);
  const digest = embed(t, {
    tone: 'info',
    title: `Staff accountability report · ${config.reportSchedule}`,
    text: `${t.e('case')} Recorded activity for the ${report.data.range.label}.\n\n**${summary.staffCount}** staff · **${summary.activityCount}** recorded actions · **${summary.alertsInRange}** alerts · **${summary.openAlerts}** open\n\n> These counts describe recorded activity. They are not a ranking, score or proof of abuse.`,
    fields: [
      { name: 'Recorded by the bot', value: String(summary.activityBySource.bot), inline: true },
      { name: 'From the audit log', value: String(summary.activityBySource.discord_audit), inline: true },
      { name: 'Open alerts', value: String(summary.openAlerts), inline: true },
    ],
    footer: true,
  }).setTimestamp();

  const message = await channel
    .send({ embeds: [digest], allowedMentions: { parse: [] } })
    .catch((error) => {
      console.warn(`[accountability] Could not post the ${config.reportSchedule} report in guild ${guild.id}: ${error.message}`);
      return null;
    });
  if (message) kv.set(reportKey(guild.id), token);
}

function startReportLoop(client) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const guild of client.guilds?.cache?.values?.() ?? []) {
        if (!moduleActive(guild.id)) continue;
        await sendScheduledReport(guild);
      }
    } catch (error) {
      console.warn(`[accountability] Report loop failed: ${error.message}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, REPORT_INTERVAL_MS);
  timer.unref?.();
  const first = setTimeout(tick, 30_000);
  first.unref?.();
}

export default {
  name: 'Staff Accountability',
  slot: 'shield-alert',
  module: 'accountability',
  commands: [],

  register(client) {
    client.on(Events.GuildBanAdd, guard('GuildBanAdd', onGuildBanAdd));
    client.on(Events.GuildMemberRemove, guard('GuildMemberRemove', onGuildMemberRemove));
    client.on(Events.GuildMemberUpdate, guard('GuildMemberUpdate', onGuildMemberUpdate));
    client.on(Events.ChannelUpdate, guard('ChannelUpdate', onChannelUpdate));
    client.on(Events.ChannelDelete, guard('ChannelDelete', onChannelDelete));
    client.on(Events.MessageDelete, guard('MessageDelete', onMessageDelete));
    startReportLoop(client);
  },
};
