// Melon Shield: the raid shield, anti-nuke watch and structure snapshots, wired to Discord.
//
// Actions come only from the deterministic detectors in ../shield.js. Actor names come only from
// the Discord audit log: when no entry names a human executor, nothing is attributed or acted on.
import {
  AuditLogEvent,
  Events,
  MessageFlags,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
} from 'discord.js';
import { emitEvent } from '../event-bus.js';
import {
  ANTINUKE_ACTION_LABELS,
  applySlowmode,
  captureStructureSnapshot,
  DESTRUCTIVE_LABELS,
  diffStructureSnapshot,
  getShieldConfig,
  getShieldStatus,
  listShieldIncidents,
  listStructureSnapshots,
  lockServer,
  liftRaidMeasures,
  RAID_ACTION_LABELS,
  raidWindowMembers,
  recordDestructiveAction,
  recordJoinForRaidCheck,
  recordShieldIncident,
  restoreStructureSnapshot,
} from '../shield.js';
import { getGuild } from '../settings.js';
import { embed, note, reply, theme } from '../theme.js';
import { truncate, UserError } from '../util.js';

// The audit entry must be fresh and must name the thing we are handling. Ten seconds leaves room
// for a slow gateway without matching an older, unrelated entry.
const AUDIT_WINDOW_MS = 10_000;
const MAX_TARGET_LINES = 8;
const MAX_KICK_PER_TRIGGER = 25;

// Roles that carry a permission abuse of which can reshape or empty a server.
const DANGEROUS_PERMISSIONS = [
  P.Administrator, P.ManageGuild, P.ManageRoles, P.ManageChannels, P.ManageWebhooks,
  P.BanMembers, P.KickMembers, P.ModerateMembers,
];

// Active auto-lift timers, one set per guild, so a re-triggered raid does not stack lifts.
const liftTimers = new Map();
// When the current raid episode was last acted on, so one raid produces one alert.
const lastRaidAction = new Map();

const stamp = (ms) => `<t:${Math.floor(ms / 1_000)}:R>`;

function moduleActive(guildId) {
  try {
    return Boolean(getGuild(guildId).modules?.automod);
  } catch {
    return false;
  }
}

function guard(label, handler) {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (error) {
      console.warn(`[shield] ${label} failed: ${error.message}`);
    }
  };
}

function emit(type, guild, options) {
  try {
    emitEvent(type, { guildId: guild.id, ...options });
  } catch (error) {
    console.warn(`[shield] could not emit ${type}: ${error.message}`);
  }
}

async function postLog(guild, channelId, payload) {
  if (!channelId) return false;
  let channel = guild.channels?.cache?.get?.(channelId) ?? null;
  if (!channel) channel = await guild.channels?.fetch?.(channelId).catch(() => null);
  if (!channel?.isTextBased?.()) return false;
  try {
    await channel.send({ ...payload, allowedMentions: { parse: [] } });
    return true;
  } catch (error) {
    console.warn(`[shield] could not post in guild ${guild.id}: ${error.message}`);
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Audit log
//
// The newest matching entry, or null. Returns null unless the entry names a human executor that is
// not this bot, so the shield never invents an actor.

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

// ---------------------------------------------------------------------------------------------
// Raid shield

function scheduleLift(client, guild, minutes) {
  const existing = liftTimers.get(guild.id);
  for (const timer of existing ?? []) clearTimeout(timer);
  liftTimers.delete(guild.id);
  if (!(minutes > 0)) return;

  const timer = setTimeout(async () => {
    const live = client.guilds?.cache?.get?.(guild.id);
    if (!live) return;
    try {
      const result = await liftRaidMeasures(live, { actorId: client.user?.id, reason: 'Raid shield auto-lift' });
      if (result.restored) {
        const t = theme(live.id);
        await postLog(live, getShieldConfig(live.id).raid.logChannelId, {
          embeds: [embed(t, {
            tone: 'success',
            title: `${t.e('unlock')} Raid measures lifted`,
            text: `Restored ${result.restored} channel${result.restored === 1 ? '' : 's'} after ${minutes} minutes.`,
            footer: true,
          })],
        });
      }
    } catch (error) {
      console.warn(`[shield] auto-lift failed in guild ${guild.id}: ${error.message}`);
    }
  }, minutes * 60_000);
  timer.unref?.();
  liftTimers.set(guild.id, new Set([timer]));
}

async function kickNewAccounts(guild) {
  const me = guild.members?.me;
  const top = Number(me?.roles?.highest?.position ?? 0);
  const { members } = raidWindowMembers(guild.id);
  let kicked = 0;
  for (const entry of members.filter((member) => member.newAccount).slice(0, MAX_KICK_PER_TRIGGER)) {
    const member = guild.members?.cache?.get?.(entry.userId)
      ?? await guild.members?.fetch?.(entry.userId).catch(() => null);
    if (!member || member.user?.bot || member.id === guild.ownerId) continue;
    if (Number(member.roles?.highest?.position ?? 0) >= top) continue;
    try {
      await member.kick('Melon Shield: the account is new and the server is under a raid');
      kicked += 1;
    } catch {
      // A member that left or moved above the bot is simply not kicked.
    }
  }
  return kicked;
}

async function runRaidAction(client, guild, raidConfig, result) {
  const now = Date.now();
  const repeat = now - (lastRaidAction.get(guild.id) ?? 0) < raidConfig.windowSec * 1_000;
  if (!repeat) lastRaidAction.set(guild.id, now);

  let kicked = 0;
  let changed = 0;
  if (raidConfig.action === 'kick_new') {
    kicked = await kickNewAccounts(guild);
    // One raid produces one alert: later joins are still kicked, just not logged again.
    if (repeat) return;
  } else if (!repeat && raidConfig.action === 'slowmode') {
    const res = await applySlowmode(guild, { actorId: client.user?.id, minutes: raidConfig.autoLiftMinutes });
    changed = res.changed.length;
    scheduleLift(client, guild, raidConfig.autoLiftMinutes);
  } else if (!repeat && raidConfig.action === 'lockdown') {
    const res = await lockServer(guild, { actorId: client.user?.id, minutes: raidConfig.autoLiftMinutes });
    changed = res.locked.length;
    scheduleLift(client, guild, raidConfig.autoLiftMinutes);
  }

  if (repeat) return;

  const lines = [
    `**${result.joinCount}** joins in ${raidConfig.windowSec}s (**${result.newAccountCount}** new accounts).`,
    `Threshold: **${raidConfig.joinThreshold}** joins. Action: **${RAID_ACTION_LABELS[raidConfig.action] ?? raidConfig.action}**`,
  ];
  if (raidConfig.action === 'kick_new') lines.push(`Kicked **${kicked}** new account${kicked === 1 ? '' : 's'}.`);
  if (raidConfig.action === 'lockdown') lines.push(`Locked **${changed}** channel${changed === 1 ? '' : 's'}.`);
  if (raidConfig.action === 'slowmode') lines.push(`Raised slowmode in **${changed}** channel${changed === 1 ? '' : 's'}.`);
  if (raidConfig.action !== 'alert') lines.push(`Measures lift automatically in ${raidConfig.autoLiftMinutes} minutes.`);

  const t = theme(guild.id);
  await postLog(guild, raidConfig.logChannelId, {
    embeds: [embed(t, {
      tone: 'error',
      title: `${t.e('automod')} Raid shield triggered`,
      text: lines.join('\n'),
      footer: true,
    })],
  });

  recordShieldIncident(guild.id, {
    type: 'raid',
    action: raidConfig.action,
    at: now,
    summary: `${result.joinCount} joins in ${raidConfig.windowSec}s, ${result.newAccountCount} new accounts`,
    details: {
      joinCount: result.joinCount,
      newAccountCount: result.newAccountCount,
      joinThreshold: raidConfig.joinThreshold,
      windowSec: raidConfig.windowSec,
      locked: raidConfig.action === 'lockdown' ? changed : 0,
      slowed: raidConfig.action === 'slowmode' ? changed : 0,
      kicked: raidConfig.action === 'kick_new' ? kicked : 0,
    },
  });
  emit('raid.detected', guild, {
    actorId: client.user?.id ?? null,
    summary: `Raid shield: ${result.joinCount} joins in ${raidConfig.windowSec}s`,
    data: {
      action: raidConfig.action,
      joinCount: result.joinCount,
      newAccountCount: result.newAccountCount,
      joinThreshold: raidConfig.joinThreshold,
      windowSec: raidConfig.windowSec,
      channelsChanged: changed,
      kicked,
    },
  });
}

async function onGuildMemberAdd(member) {
  if (!member?.guild || !member.user || member.user.bot) return;
  const guild = member.guild;
  if (!moduleActive(guild.id)) return;
  const config = getShieldConfig(guild.id);
  if (!config.raid.enabled) return;

  const result = recordJoinForRaidCheck(guild.id, {
    userId: member.id,
    accountCreatedAt: member.user.createdTimestamp,
    now: Date.now(),
  });
  if (!result.triggered) return;
  await runRaidAction(member.client, guild, config.raid, result);
}

// ---------------------------------------------------------------------------------------------
// Anti-nuke

async function stripDangerousRoles(guild, member, reason) {
  if (!member) return { removed: [], skipped: [] };
  const me = guild.members?.me;
  const top = Number(me?.roles?.highest?.position ?? 0);
  const removed = [];
  const skipped = [];
  if (member.id === guild.ownerId || member.id === me?.id) return { removed, skipped };

  const roles = [...(member.roles?.cache?.values?.() ?? [])].sort((a, b) => Number(b.position ?? 0) - Number(a.position ?? 0));
  for (const role of roles) {
    if (role.id === guild.id || role.managed) continue;
    if (Number(role.position ?? 0) >= top) {
      skipped.push(role.name);
      continue;
    }
    if (!DANGEROUS_PERMISSIONS.some((flag) => role.permissions?.has?.(flag))) continue;
    try {
      await member.roles.remove(role, reason);
      removed.push(role.name);
    } catch {
      skipped.push(role.name);
    }
  }
  return { removed, skipped };
}

async function runAntinukeAction(guild, antinuke, result, entry, target) {
  const actorMember = await guild.members?.fetch?.(entry.executorId).catch(() => null);
  const reason = 'Melon Shield: anti-nuke threshold reached';
  const stripped = antinuke.action === 'strip_roles'
    ? await stripDangerousRoles(guild, actorMember, reason)
    : { removed: [], skipped: [] };

  const t = theme(guild.id);
  const lines = [
    `**${entry.executor?.username ?? entry.executorId}** reached the **${DESTRUCTIVE_LABELS[result.kind] ?? result.kind}** limit: ${result.count} in ${result.windowSec}s (limit ${result.limit}).`,
    target?.name ? `Latest target: **${truncate(String(target.name), 100)}**` : null,
    antinuke.action === 'strip_roles'
      ? `Removed: ${stripped.removed.length ? stripped.removed.join(', ') : 'nothing'}`
      : null,
    stripped.skipped.length ? `Could not remove: ${stripped.skipped.slice(0, 5).join(', ')}` : null,
  ].filter(Boolean);

  await postLog(guild, antinuke.logChannelId, {
    embeds: [embed(t, {
      tone: 'error',
      title: `${t.e('warn')} Anti-nuke triggered`,
      text: lines.join('\n'),
      footer: true,
    })],
  });

  recordShieldIncident(guild.id, {
    type: 'antinuke',
    action: antinuke.action,
    at: Date.now(),
    actorId: entry.executorId,
    actorName: entry.executor?.username ?? null,
    summary: `${DESTRUCTIVE_LABELS[result.kind] ?? result.kind}: ${result.count} in ${result.windowSec}s`,
    details: {
      kind: result.kind,
      count: result.count,
      limit: result.limit,
      windowSec: result.windowSec,
      targetId: result.targetId,
      strippedRoles: stripped.removed,
    },
  });
  emit('antinuke.triggered', guild, {
    actorId: entry.executorId,
    actorName: entry.executor?.username ?? null,
    targetId: result.targetId,
    summary: `${DESTRUCTIVE_LABELS[result.kind] ?? result.kind}: ${result.count} in ${result.windowSec}s`,
    data: {
      kind: result.kind,
      count: result.count,
      limit: result.limit,
      windowSec: result.windowSec,
      action: antinuke.action,
      strippedRoles: stripped.removed,
    },
  });
}

async function detectNuke(guild, kind, targetId, auditType, target = {}) {
  if (!guild?.id || !moduleActive(guild.id)) return;
  const config = getShieldConfig(guild.id);
  if (!config.antinuke.enabled) return;

  const entry = await auditActor(guild, auditType, targetId);
  if (!entry) return;

  const actorMember = await guild.members?.fetch?.(entry.executorId).catch(() => null);
  const roleIds = actorMember ? [...(actorMember.roles?.cache?.keys?.() ?? [])] : [];
  const result = recordDestructiveAction(guild.id, {
    actorId: entry.executorId,
    kind,
    targetId,
    now: Date.now(),
    isOwner: entry.executorId === guild.ownerId,
    isBot: Boolean(entry.executor?.bot),
    roleIds,
  });
  if (!result.triggered) return;
  await runAntinukeAction(guild, config.antinuke, result, entry, target);
}

async function onChannelDelete(channel) {
  if (!channel?.guild || channel.isThread?.()) return;
  await detectNuke(channel.guild, 'channel_delete', channel.id, AuditLogEvent.ChannelDelete, { name: channel.name });
}

async function onRoleDelete(role) {
  if (!role?.guild) return;
  await detectNuke(role.guild, 'role_delete', role.id, AuditLogEvent.RoleDelete, { name: role.name });
}

async function onGuildBanAdd(ban) {
  if (!ban?.guild || !ban.user) return;
  await detectNuke(ban.guild, 'member_ban', ban.user.id, AuditLogEvent.MemberBanAdd, { name: ban.user.username });
}

// ---------------------------------------------------------------------------------------------
// Commands

const MAX_ID = 1_000_000_000;

function requireManager(interaction) {
  const permissions = interaction.memberPermissions;
  if (!permissions?.has?.(P.ManageGuild) && !permissions?.has?.(P.Administrator)) {
    throw new UserError('You need Manage Server to use `/shield`.');
  }
}

function changeLine(entry) {
  const fields = entry.changes.map((change) => change.field).join(', ');
  const name = entry.currentName && entry.currentName !== entry.name
    ? `${entry.name} (now ${entry.currentName})`
    : entry.name;
  return `• **${truncate(name, 80)}** — ${fields}`;
}

function listLines(entries, empty, mapper = (entry) => `• **${truncate(entry.name, 80)}**`) {
  if (!entries.length) return empty;
  const lines = entries.slice(0, MAX_TARGET_LINES).map(mapper);
  if (entries.length > MAX_TARGET_LINES) lines.push(`…and ${entries.length - MAX_TARGET_LINES} more`);
  return lines.join('\n');
}

async function statusPanel(interaction) {
  const status = getShieldStatus(interaction.guildId);
  const incidents = listShieldIncidents(interaction.guildId, { limit: 5 });
  const raid = status.raid;
  const antinuke = status.antinuke;
  const lockdown = raid.lockdown;

  const raidFields = [
    `Action: **${RAID_ACTION_LABELS[raid.action] ?? raid.action}**`,
    `Threshold: **${raid.joinThreshold}** joins in **${raid.windowSec}s**`,
    `New account age: under **${raid.minAccountAgeHours}h**`,
    `Now: **${raid.joinsInWindow}** joins, **${raid.newAccountsInWindow}** new accounts`,
  ];
  const nukeFields = [
    `Action: **${ANTINUKE_ACTION_LABELS[antinuke.action] ?? antinuke.action}**`,
    `Limit: **${antinuke.maxChannelDeletes}** channel deletes, **${antinuke.maxRoleDeletes}** role deletes, **${antinuke.maxBans}** bans in **${antinuke.windowSec}s**`,
    `Trusted: **${antinuke.trustedUserIds.length}** users, **${antinuke.trustedRoleIds.length}** roles`,
    `Now: **${antinuke.counts.channel_delete}** deletes, **${antinuke.counts.role_delete}** role deletes, **${antinuke.counts.member_ban}** bans`,
  ];

  const recent = incidents.length
    ? incidents.map((incident) => `• ${incident.type === 'raid' ? 'Raid' : 'Anti-nuke'} · ${incident.action} · ${stamp(incident.at)}`).join('\n')
    : 'No incidents recorded.';

  const t = theme(interaction.guildId);
  await reply(interaction, {
    embeds: [embed(t, {
      title: `${t.e('automod')} Melon Shield`,
      fields: [
        { name: `${raid.enabled ? t.e('success') : t.e('error')} Raid shield`, value: raidFields.join('\n'), inline: false },
        { name: `${antinuke.enabled ? t.e('success') : t.e('error')} Anti-nuke`, value: nukeFields.join('\n'), inline: false },
        {
          name: 'Raid measures',
          value: lockdown.active
            ? `Locked/slowed **${lockdown.channelCount}** channels since ${stamp(lockdown.startedAt)}${lockdown.expiresAt ? ` · lifts ${stamp(lockdown.expiresAt)}` : ''}`
            : 'Nothing active.',
          inline: false,
        },
        { name: `Recent incidents (${status.incidents.last24h} in 24h)`, value: recent, inline: false },
      ],
      footer: true,
    })],
    flags: MessageFlags.Ephemeral,
  });
}

async function snapshotCreate(interaction) {
  const name = interaction.options.getString('name') ?? '';
  const snapshot = captureStructureSnapshot(interaction.guild, { name, actorId: interaction.user.id });
  const t = theme(interaction.guildId);
  emit('snapshot.created', interaction.guild, {
    actorId: interaction.user.id,
    actorName: interaction.user.username,
    targetId: String(snapshot.id),
    summary: `Structure snapshot #${snapshot.id} (${snapshot.counts.roles} roles, ${snapshot.counts.channels} channels)`,
    data: { snapshotId: snapshot.id, counts: snapshot.counts },
  });
  await reply(interaction, {
    embeds: [note(t, 'success', `Saved snapshot **#${snapshot.id}** (${snapshot.counts.roles} roles, ${snapshot.counts.categories} categories, ${snapshot.counts.channels} channels).`, 'success')],
    flags: MessageFlags.Ephemeral,
  });
}

async function snapshotList(interaction) {
  const snapshots = listStructureSnapshots(interaction.guildId);
  const t = theme(interaction.guildId);
  const text = snapshots.length
    ? snapshots.map((snapshot) => [
      `**#${snapshot.id}** ${truncate(snapshot.name, 60)}`,
      `${snapshot.counts.roles} roles · ${snapshot.counts.categories} categories · ${snapshot.counts.channels} channels`,
      `${snapshot.createdBy ? `<@${snapshot.createdBy}>` : 'Unknown'} · ${stamp(snapshot.createdAt)}`,
    ].join('\n')).join('\n\n')
    : 'No snapshots yet. Save one with `/shield snapshot create`.';
  await reply(interaction, {
    embeds: [embed(t, { title: `${t.e('case')} Structure snapshots`, text: truncate(text, 3_900), footer: true })],
    flags: MessageFlags.Ephemeral,
  });
}

async function snapshotDiff(interaction) {
  const id = interaction.options.getInteger('id', true);
  const diff = diffStructureSnapshot(interaction.guild, id);
  const t = theme(interaction.guildId);
  const fields = [
    { name: `Missing roles (${diff.missingRoles.length})`, value: listLines(diff.missingRoles, 'None'), inline: false },
    { name: `Changed roles (${diff.changedRoles.length})`, value: listLines(diff.changedRoles, 'None', changeLine), inline: false },
    { name: `Missing channels (${diff.missingChannels.length})`, value: listLines(diff.missingChannels, 'None'), inline: false },
    { name: `Changed channels (${diff.changedChannels.length})`, value: listLines(diff.changedChannels, 'None', changeLine), inline: false },
    { name: `Added since the snapshot (${diff.extraChannels.length})`, value: listLines(diff.extraChannels, 'None'), inline: false },
  ];
  await reply(interaction, {
    embeds: [embed(t, {
      tone: diff.hasChanges ? 'warning' : 'success',
      title: `${t.e('case')} Snapshot #${diff.snapshotId} vs now`,
      text: diff.hasChanges
        ? `Saved ${stamp(diff.capturedAt)}. \`/shield snapshot restore id:${diff.snapshotId}\` previews the repair.`
        : 'The server matches this snapshot.',
      fields: diff.hasChanges ? fields : [],
      footer: true,
    })],
    flags: MessageFlags.Ephemeral,
  });
}

function planPreview(plan) {
  const lines = [];
  const add = (entries, label, mapper = (entry) => `• ${truncate(entry.name, 80)}`) => {
    if (!entries.length) return;
    lines.push(`**${label} (${entries.length})**`);
    lines.push(entries.slice(0, MAX_TARGET_LINES).map(mapper).join('\n'));
    if (entries.length > MAX_TARGET_LINES) lines.push(`…and ${entries.length - MAX_TARGET_LINES} more`);
  };
  add(plan.roles.create, 'Roles to create', (entry) => `• ${truncate(entry.name, 80)} (position ${entry.position})`);
  add(plan.roles.update, 'Roles to update', changeLine);
  add(plan.channels.createCategories, 'Categories to create');
  add(plan.channels.create, 'Channels to create');
  add(plan.channels.update, 'Channels to update', changeLine);
  if (plan.roles.skipped.length || plan.channels.skipped.length) {
    const skipped = [...plan.roles.skipped, ...plan.channels.skipped];
    lines.push(`**Skipped (${skipped.length})**`);
    lines.push(skipped.slice(0, MAX_TARGET_LINES).map((entry) => `• ${truncate(entry.name, 60)} — ${entry.reason}`).join('\n'));
  }
  if (plan.untouchedExtraChannels) lines.push(`_${plan.untouchedExtraChannels} channels added since the snapshot are left alone._`);
  return lines.join('\n') || 'Nothing to restore.';
}

async function snapshotRestore(interaction) {
  const id = interaction.options.getInteger('id', true);
  const apply = interaction.options.getBoolean('apply') ?? false;
  const t = theme(interaction.guildId);

  if (!apply) {
    const preview = await restoreStructureSnapshot(interaction.guild, id, { dryRun: true });
    await reply(interaction, {
      embeds: [embed(t, {
        tone: preview.summary.rolesToCreate + preview.summary.rolesToUpdate + preview.summary.channelsToCreate + preview.summary.channelsToUpdate
          ? 'warning'
          : 'success',
        title: `${t.e('unlock')} Restore preview for #${preview.snapshotId}`,
        text: `${planPreview(preview.plan)}\n\nNothing has been changed. Run \`/shield snapshot restore id:${preview.snapshotId} apply:true\` to apply.`,
        footer: true,
      })],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await restoreStructureSnapshot(interaction.guild, id, { dryRun: false, actorId: interaction.user.id });
  const { applied, summary } = result;
  const lines = [
    `Created **${applied.createdRoles.length}** roles, updated **${applied.updatedRoles.length}**.`,
    `Created **${applied.createdChannels.length}** channels, updated **${applied.updatedChannels.length}**.`,
    summary.skipped ? `Skipped **${summary.skipped}** items (see the preview for reasons).` : null,
    summary.untouchedExtraChannels ? `Left **${summary.untouchedExtraChannels}** newer channels alone.` : null,
    applied.failures.length
      ? `\n**Failed (${applied.failures.length})**\n${applied.failures.slice(0, 5).map((failure) => `• ${truncate(failure.name, 60)} — ${truncate(failure.error, 120)}`).join('\n')}`
      : null,
  ].filter(Boolean);

  emit('snapshot.restored', interaction.guild, {
    actorId: interaction.user.id,
    actorName: interaction.user.username,
    targetId: String(result.snapshotId),
    summary: `Structure restore from snapshot #${result.snapshotId}`,
    data: { snapshotId: result.snapshotId, ...summary },
  });

  await reply(interaction, {
    embeds: [embed(t, {
      tone: applied.failures.length ? 'warning' : 'success',
      title: `${t.e('success')} Restored snapshot #${result.snapshotId}`,
      text: lines.join('\n'),
      footer: true,
    })],
  });
}

const shieldCommand = {
  data: new SlashCommandBuilder()
    .setName('shield')
    .setDescription('Raid shield, anti-nuke status and server structure snapshots')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand((sub) => sub.setName('status').setDescription('Show raid and anti-nuke status'))
    .addSubcommandGroup((group) => group
      .setName('snapshot')
      .setDescription('Save, compare and restore the server structure')
      .addSubcommand((sub) => sub
        .setName('create')
        .setDescription('Save the current roles, categories and channels')
        .addStringOption((option) => option
          .setName('name')
          .setDescription('What to call this snapshot')
          .setMaxLength(80)))
      .addSubcommand((sub) => sub.setName('list').setDescription('List saved snapshots'))
      .addSubcommand((sub) => sub
        .setName('diff')
        .setDescription('Compare a snapshot with the server now')
        .addIntegerOption((option) => option
          .setName('id')
          .setDescription('Snapshot ID')
          .setRequired(true)
          .setMinValue(1)
          .setMaxValue(MAX_ID)))
      .addSubcommand((sub) => sub
        .setName('restore')
        .setDescription('Preview or apply a restore from a snapshot')
        .addIntegerOption((option) => option
          .setName('id')
          .setDescription('Snapshot ID')
          .setRequired(true)
          .setMinValue(1)
          .setMaxValue(MAX_ID))
        .addBooleanOption((option) => option
          .setName('apply')
          .setDescription('Actually create and update roles and channels (default: preview only)')))),

  async run(interaction) {
    requireManager(interaction);
    const group = interaction.options.getSubcommandGroup(false);
    const sub = interaction.options.getSubcommand();

    if (!group && sub === 'status') return statusPanel(interaction);
    if (group === 'snapshot') {
      if (sub === 'create') return snapshotCreate(interaction);
      if (sub === 'list') return snapshotList(interaction);
      if (sub === 'diff') return snapshotDiff(interaction);
      if (sub === 'restore') return snapshotRestore(interaction);
    }
    throw new UserError('That `/shield` option is not available.');
  },
};

export default {
  name: 'Melon Shield',
  slot: 'automod',
  module: 'automod',
  commands: [shieldCommand],
  components: {},

  register(client) {
    client.on(Events.GuildMemberAdd, guard('GuildMemberAdd', onGuildMemberAdd));
    client.on(Events.ChannelDelete, guard('ChannelDelete', onChannelDelete));
    client.on(Events.GuildRoleDelete, guard('GuildRoleDelete', onRoleDelete));
    client.on(Events.GuildBanAdd, guard('GuildBanAdd', onGuildBanAdd));
  },
};
