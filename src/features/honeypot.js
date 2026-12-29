// Honeypot trap channel: catches compromised/spam accounts that send messages in a decoy
// channel (e.g. #dont-send-messages), DMs them a password-reset warning and rejoin invite,
// softbans (or kicks/timeouts/bans) them, deletes their recent spam, and logs the incident.
import {
  ChannelType,
  DiscordAPIError,
  Events,
  MessageFlags,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
} from 'discord.js';
import { getGuild, patchGuild } from '../settings.js';
import { embed, note, ok, reply, theme } from '../theme.js';
import { auditReason, fill, formatDuration, truncate, UserError } from '../util.js';
import { markHandled, sendLog } from './logging.js';
import { createCase, logCase } from './moderation.js';

const ACTION_VERBS = {
  softban: 'softbanned',
  kick: 'kicked',
  timeout: 'timed out',
  ban: 'banned',
};

const ACTION_LABELS = {
  softban: 'Softban',
  kick: 'Kick',
  timeout: 'Timeout',
  ban: 'Ban',
};

const DEFAULT_CHANNEL_NAME = 'dont-send-messages';
const inFlight = new Set(); // "guildId:userId" to deduplicate multi-message spam bursts

export function sanitizeTrapChannelName(value) {
  const cleaned = String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
  return cleaned || DEFAULT_CHANNEL_NAME;
}

export function buildHoneypotWarningPayload(guildId, cfg = getGuild(guildId).honeypot) {
  const t = theme(guildId);
  const title = (cfg.embedTitle || 'DO NOT SEND MESSAGES HERE').trim();
  const description = (cfg.embedDescription || '').trim();
  return {
    embeds: [
      embed(t, {
        tone: 'error',
        title: `${t.e('warning')} ${title}`,
        text: description || 'Anyone who sends a message in this channel will be automatically removed.',
        footer: true,
      }),
    ],
    allowedMentions: { parse: [] },
  };
}

export function buildHoneypotDmPayload(guild, channelName, user, cfg, inviteLink = '') {
  const t = theme(guild.id);
  const actionVerb = ACTION_VERBS[cfg.action] ?? 'removed';
  const vars = {
    user: `<@${user.id}>`,
    'user.name': user.globalName || user.username,
    'user.tag': user.username,
    'user.id': user.id,
    server: guild.name,
    channel: channelName || cfg.channelName || DEFAULT_CHANNEL_NAME,
    action: actionVerb,
    invite: inviteLink || '',
  };
  const title = fill(cfg.dmTitle || 'You were {action} from {server}', vars).trim();
  let description = fill(cfg.dmMessage || '', vars).trim();
  const fields = [];

  if (cfg.includeInvite && inviteLink) {
    if (!(cfg.dmMessage || '').includes('{invite}')) {
      fields.push({
        name: 'Rejoin after securing your account',
        value: `Once you have reset your password and enabled 2FA, you can rejoin here:\n${inviteLink}`,
      });
    }
  } else if (cfg.includeInvite && !inviteLink && (cfg.action === 'softban' || cfg.action === 'kick')) {
    fields.push({
      name: 'Rejoining the server',
      value: 'Once you have reset your password and enabled 2FA, contact a server moderator for a fresh invite.',
    });
  }

  if (cfg.action === 'timeout' && cfg.timeoutMinutes) {
    fields.push({ name: 'Timeout length', value: formatDuration(cfg.timeoutMinutes * 60_000), inline: true });
  }

  // Collapse excess blank lines if {invite} expanded to empty.
  description = description.replace(/\n{3,}/g, '\n\n').trim();

  const dmEmbed = embed(t, {
    tone: 'error',
    title: `${t.e('warning')} ${truncate(title, 240)}`,
    text: truncate(description || `You were ${actionVerb} from **${guild.name}** after messaging in the honeypot trap channel.`, 4000),
    fields,
  }).setTimestamp();

  // Put the invite URL in content too so Discord renders a clickable Join Server card in DMs.
  const showInviteCard = Boolean(cfg.includeInvite && inviteLink && (cfg.action === 'softban' || cfg.action === 'kick'));
  return {
    ...(showInviteCard ? { content: inviteLink } : {}),
    embeds: [dmEmbed],
    allowedMentions: { parse: [] },
  };
}

export async function resolveRecoveryInvite(guild, cfg) {
  if (!cfg.includeInvite) return '';
  if (cfg.action === 'ban' || cfg.action === 'timeout') return '';
  const customUrl = (cfg.inviteUrl || '').trim();
  if (customUrl) return customUrl;

  const me = guild.members?.me;
  const candidates = [
    guild.rulesChannel,
    guild.systemChannel,
    ...[...(guild.channels?.cache?.values?.() ?? [])].filter(
      (c) => (c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
        && c.id !== cfg.channel,
    ),
  ].filter(Boolean);

  const tried = new Set();
  for (const ch of candidates) {
    if (tried.has(ch.id) || ch.id === cfg.channel) continue;
    tried.add(ch.id);
    if (typeof ch.createInvite !== 'function') continue;
    const perms = me && typeof ch.permissionsFor === 'function' ? ch.permissionsFor(me) : null;
    if (perms && (!perms.has(P.CreateInstantInvite) || !perms.has(P.ViewChannel))) continue;
    try {
      const invite = await ch.createInvite({
        maxAge: 86_400,
        maxUses: 1,
        unique: true,
        reason: 'Honeypot softban recovery invite',
      });
      if (invite?.url) return invite.url;
      if (invite?.code) return `https://discord.gg/${invite.code}`;
    } catch {
      // try the next candidate channel
    }
  }

  if (guild.vanityURLCode) return `https://discord.gg/${guild.vanityURLCode}`;
  return '';
}

export function shouldTrapMessage(message, settings, resolvedMember = null) {
  if (!message?.inGuild?.() && !message?.guildId) return false;
  if (message.author?.bot || message.webhookId || message.system) return false;
  if (!settings?.modules?.honeypot) return false;
  const cfg = settings.honeypot;
  if (!cfg?.channel || message.channelId !== cfg.channel) return false;

  const guild = message.guild;
  const member = resolvedMember ?? message.member;
  if (!guild || !member) return false;
  if (member.id === guild.ownerId || member.id === guild.members?.me?.id) return false;
  if (cfg.ignoreStaff && (member.permissions?.has?.(P.Administrator) || member.permissions?.has?.(P.ManageMessages) || member.permissions?.has?.(P.ManageGuild))) {
    return false;
  }
  if (cfg.exemptRoles?.length) {
    const cache = member.roles?.cache;
    const isExempt = typeof cache?.has === 'function'
      ? cfg.exemptRoles.some((id) => cache.has(id))
      : Boolean(cache?.some?.((role) => cfg.exemptRoles.includes(role.id)));
    if (isExempt) return false;
  }
  return true;
}

export async function postHoneypotWarning(guild, overrideChannel = null) {
  const cfg = getGuild(guild.id).honeypot;
  const channel = overrideChannel ?? guild.channels.cache.get(cfg.channel);
  if (!channel?.isTextBased?.()) {
    throw new UserError('Pick or create a trap channel first.');
  }
  const me = guild.members.me;
  const perms = me && typeof channel.permissionsFor === 'function' ? channel.permissionsFor(me) : null;
  if (perms && (!perms.has(P.ViewChannel) || !perms.has(P.SendMessages) || !perms.has(P.EmbedLinks))) {
    throw new UserError(`I need View Channel, Send Messages and Embed Links in #${channel.name}.`);
  }

  const payload = buildHoneypotWarningPayload(guild.id, cfg);
  let targetMessage = null;
  try {
    if (cfg.messageId && cfg.channel === channel.id && channel.messages?.fetch) {
      const existing = await channel.messages.fetch(cfg.messageId).catch(() => null);
      if (existing) {
        targetMessage = await existing.edit(payload);
      }
    }
    if (!targetMessage) {
      targetMessage = await channel.send(payload);
    }
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === 50013) {
      throw new UserError(`I can't post in #${channel.name}. Check my permissions there.`);
    }
    throw error;
  }

  const settings = patchGuild(guild.id, {
    honeypot: {
      channel: channel.id,
      channelName: channel.name,
      messageId: targetMessage.id,
    },
  });
  return { channel, messageId: targetMessage.id, settings };
}

export async function setupHoneypotChannel(guild, { channel = null, channelName = null, action = null, actorName = null } = {}) {
  const current = getGuild(guild.id).honeypot;
  let target = channel;
  let created = false;

  if (!target) {
    const me = guild.members.me;
    if (!me?.permissions?.has(P.ManageChannels)) {
      throw new UserError('I need the Manage Channels permission to create the trap channel. Give my role that permission in Server Settings → Roles, or pick an existing channel.');
    }
    const name = sanitizeTrapChannelName(channelName || current.channelName || DEFAULT_CHANNEL_NAME);
    const overwrites = [
      {
        id: guild.id,
        allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory],
        deny: [P.CreatePublicThreads, P.CreatePrivateThreads, P.AddReactions],
      },
    ];
    if (me?.id) {
      overwrites.push({
        id: me.id,
        allow: [P.ViewChannel, P.SendMessages, P.ManageMessages, P.EmbedLinks, P.ReadMessageHistory],
      });
    }
    target = await guild.channels.create({
      name,
      type: ChannelType.GuildText,
      topic: 'Compromised account trap (honeypot). Do NOT send messages here — you will be automatically removed.',
      permissionOverwrites: overwrites,
      reason: actorName ? `Honeypot trap channel created by ${actorName}` : 'Honeypot trap channel setup',
    });
    created = true;
  }

  const nextAction = action && ACTION_VERBS[action] ? action : current.action;
  patchGuild(guild.id, {
    modules: { honeypot: true },
    honeypot: {
      channel: target.id,
      channelName: target.name,
      action: nextAction,
      messageId: current.channel === target.id ? current.messageId : null,
    },
  });

  const posted = await postHoneypotWarning(guild, target);
  return { channel: target, messageId: posted.messageId, created, settings: posted.settings };
}

async function emitHoneypotLog(guild, cfg, logEmbed) {
  if (cfg.logChannel) {
    const customChannel = guild.channels.cache.get(cfg.logChannel);
    if (customChannel?.isTextBased?.()) {
      await customChannel.send({ embeds: [logEmbed], allowedMentions: { parse: [] } }).catch(() => {});
      return;
    }
  }
  await sendLog(guild, 'moderation', logEmbed);
}

export async function handleHoneypotMessage(message) {
  if (!message?.guildId || message.author?.bot || message.webhookId || message.system) return { triggered: false };
  const settings = getGuild(message.guildId);
  if (!settings?.modules?.honeypot || !settings.honeypot?.channel || message.channelId !== settings.honeypot.channel) {
    return { triggered: false };
  }
  const member = message.member
    ?? (typeof message.guild?.members?.fetch === 'function'
      ? await message.guild.members.fetch(message.author.id).catch(() => null)
      : null);
  if (!shouldTrapMessage(message, settings, member)) return { triggered: false };

  // Always delete the triggering message immediately so spam/scam images disappear from the trap channel.
  await message.delete?.().catch(() => {});

  const key = `${message.guildId}:${message.author.id}`;
  if (inFlight.has(key)) return { triggered: false, deduplicated: true };
  inFlight.add(key);

  try {
    const guild = message.guild;
    const user = message.author;
    const cfg = settings.honeypot;
    const me = guild.members?.me;
    const t = theme(guild.id);
    const channelName = message.channel?.name || cfg.channelName || DEFAULT_CHANNEL_NAME;
    const reason = `Honeypot trap triggered in #${channelName}`;

    // Verify the bot's role sits above the target member before attempting moderation actions.
    if (me?.roles?.highest && member.roles?.highest && me.roles.highest.comparePositionTo(member.roles.highest) <= 0) {
      await emitHoneypotLog(guild, cfg, embed(t, {
        tone: 'warning',
        title: `${t.e('warning')} Honeypot triggered (role too high)`,
        text: `${user} (${user.username}) sent a message in <#${cfg.channel}>, but their highest role is at or above mine so I could only delete the message.`,
      }).setTimestamp());
      return { triggered: true, actionTaken: 'delete_only', reason: 'hierarchy' };
    }

    // Resolve recovery invite & send DM BEFORE removing the member from the server.
    const inviteLink = cfg.sendDm ? await resolveRecoveryInvite(guild, cfg) : '';
    let dmed = false;
    if (cfg.sendDm) {
      try {
        const dmPayload = buildHoneypotDmPayload(guild, channelName, user, cfg, inviteLink);
        await user.send(dmPayload);
        dmed = true;
      } catch {
        dmed = false;
      }
    }

    let actionTaken = cfg.action;
    let duration = null;
    const botUser = message.client?.user ?? me?.user ?? { id: me?.id ?? '0', username: 'Bot', toString: () => 'Bot' };

    if (cfg.action === 'softban') {
      const canBan = !me?.permissions || me.permissions.has(P.BanMembers);
      if (canBan && guild.bans?.create) {
        markHandled(`${guild.id}:${user.id}:ban`);
        markHandled(`${guild.id}:${user.id}:unban`);
        await guild.bans.create(user.id, {
          deleteMessageSeconds: cfg.deleteMessageSeconds,
          reason,
        });
        await guild.bans.remove(user.id, 'Honeypot softban release (member may rejoin after securing account)').catch((err) => {
          console.warn(`[honeypot] Could not unban ${user.id} after softban in ${guild.id}: ${err.message}`);
        });
      } else if (member.kickable !== false && typeof member.kick === 'function') {
        await member.kick(`${reason} (fallback kick: missing Ban Members)`);
        actionTaken = 'kick';
      } else {
        actionTaken = 'delete_only';
      }
    } else if (cfg.action === 'kick') {
      if (member.kickable !== false && typeof member.kick === 'function') {
        await member.kick(reason);
      } else {
        actionTaken = 'delete_only';
      }
    } else if (cfg.action === 'ban') {
      const canBan = !me?.permissions || me.permissions.has(P.BanMembers);
      if (canBan && guild.bans?.create) {
        markHandled(`${guild.id}:${user.id}:ban`);
        await guild.bans.create(user.id, {
          deleteMessageSeconds: cfg.deleteMessageSeconds,
          reason,
        });
      } else {
        actionTaken = 'delete_only';
      }
    } else if (cfg.action === 'timeout') {
      if (member.moderatable !== false && typeof member.timeout === 'function' && !member.permissions?.has?.(P.Administrator)) {
        duration = cfg.timeoutMinutes * 60_000;
        await member.timeout(duration, reason);
      } else {
        actionTaken = 'delete_only';
      }
    }

    const attachmentNames = message.attachments?.size
      ? [...message.attachments.values()].map((a) => a.name || a.url).filter(Boolean)
      : [];
    const snippetParts = [];
    if (message.content?.trim()) snippetParts.push(truncate(message.content.trim(), 500));
    if (attachmentNames.length) snippetParts.push(`Attachments: ${truncate(attachmentNames.join(', '), 300)}`);
    const captured = snippetParts.join('\n') || '*No text content*';

    let record = null;
    if (actionTaken !== 'delete_only') {
      record = createCase(guild.id, {
        userId: user.id,
        modId: botUser.id,
        action: actionTaken,
        reason,
        duration,
      });
    }

    const fields = [
      { name: 'User', value: `${user} (${user.username})`, inline: true },
      { name: 'Action', value: `${ACTION_LABELS[actionTaken] ?? 'Deleted only'}${record ? ` (Case #${record.id})` : ''}`, inline: true },
      { name: 'Channel', value: `<#${cfg.channel}>`, inline: true },
      { name: 'DM Sent', value: cfg.sendDm ? (dmed ? (inviteLink ? 'Yes (with rejoin invite)' : 'Yes') : 'Failed (DMs closed)') : 'Off', inline: true },
    ];
    if (actionTaken === 'softban' || actionTaken === 'ban') {
      fields.push({ name: 'Purged Messages', value: cfg.deleteMessageSeconds > 0 ? `Last ${formatDuration(cfg.deleteMessageSeconds * 1000)}` : 'None', inline: true });
    } else if (duration) {
      fields.push({ name: 'Duration', value: formatDuration(duration), inline: true });
    }
    fields.push({ name: 'Message Sent', value: truncate(captured, 1024) });

    const logEmbed = embed(t, {
      tone: 'error',
      title: `${t.e('automod')} Honeypot trap triggered`,
      fields,
    }).setFooter({ text: `User ID ${user.id}` }).setTimestamp();

    if (cfg.logChannel) {
      await emitHoneypotLog(guild, cfg, logEmbed);
    } else if (record) {
      await logCase(guild, record, user, botUser);
      await sendLog(guild, 'moderation', logEmbed);
    } else {
      await sendLog(guild, 'moderation', logEmbed);
    }

    return { triggered: true, actionTaken, dmed, inviteLink, caseId: record?.id ?? null };
  } finally {
    setTimeout(() => inFlight.delete(key), 10_000).unref();
  }
}

const honeypot = {
  allowWhenDisabled: (interaction) => ['setup', 'status'].includes(interaction.options?.getSubcommand?.(false)),
  data: new SlashCommandBuilder()
    .setName('honeypot')
    .setDescription('Set up and manage the compromised-account trap channel')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand((s) => s
      .setName('setup')
      .setDescription('Create (or pick) the trap channel, post the warning embed and enable protection')
      .addStringOption((o) => o
        .setName('name')
        .setDescription('Name for the new trap channel (default: dont-send-messages)')
        .setMaxLength(100))
      .addChannelOption((o) => o
        .setName('channel')
        .setDescription('Use an existing text channel instead of creating a new one')
        .addChannelTypes(ChannelType.GuildText))
      .addStringOption((o) => o
        .setName('action')
        .setDescription('What happens when someone types in the trap channel (default: softban)')
        .addChoices(
          { name: 'Softban (kick + purge recent spam messages)', value: 'softban' },
          { name: 'Kick', value: 'kick' },
          { name: 'Timeout', value: 'timeout' },
          { name: 'Ban', value: 'ban' },
        )))
    .addSubcommand((s) => s
      .setName('post')
      .setDescription('Post or refresh the warning embed in the trap channel'))
    .addSubcommand((s) => s
      .setName('status')
      .setDescription('Check the current honeypot trap configuration'))
    .addSubcommand((s) => s
      .setName('disable')
      .setDescription('Turn off the honeypot trap (keeps the channel)')),

  async run(interaction) {
    const sub = interaction.options.getSubcommand();
    const t = theme(interaction.guildId);

    if (sub === 'setup') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const channel = interaction.options.getChannel('channel');
      const name = interaction.options.getString('name');
      const action = interaction.options.getString('action');
      const result = await setupHoneypotChannel(interaction.guild, {
        channel,
        channelName: name,
        action,
        actorName: interaction.user.username,
      });
      const verb = result.created ? 'Created' : 'Configured';
      await ok(
        interaction,
        `${verb} ${result.channel} as the honeypot trap channel and posted the warning embed. Anyone who types there will be **${ACTION_VERBS[result.settings.honeypot.action] ?? 'softbanned'}**.`,
        'automod',
      );
      return;
    }

    if (sub === 'post') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await postHoneypotWarning(interaction.guild);
      await ok(interaction, `Posted the warning embed in ${result.channel}.`, 'automod');
      return;
    }

    if (sub === 'disable') {
      patchGuild(interaction.guildId, { modules: { honeypot: false } });
      await ok(interaction, 'Honeypot trap is now **off**. The channel was left intact.', 'automod');
      return;
    }

    const s = getGuild(interaction.guildId);
    const cfg = s.honeypot;
    const enabled = s.modules.honeypot;
    await reply(interaction, {
      embeds: [embed(t, {
        tone: enabled ? 'success' : 'warning',
        title: `${t.e('automod')} Honeypot trap`,
        fields: [
          { name: 'Status', value: enabled ? 'Enabled' : 'Disabled', inline: true },
          { name: 'Trap channel', value: cfg.channel ? `<#${cfg.channel}>` : 'Not set', inline: true },
          { name: 'Action', value: ACTION_LABELS[cfg.action] ?? cfg.action, inline: true },
          { name: 'DM user', value: cfg.sendDm ? (cfg.includeInvite ? 'Yes (with rejoin invite)' : 'Yes') : 'Off', inline: true },
          { name: 'Purge window', value: cfg.deleteMessageSeconds > 0 ? formatDuration(cfg.deleteMessageSeconds * 1000) : 'None', inline: true },
          { name: 'Ignore staff', value: cfg.ignoreStaff ? 'Yes' : 'No', inline: true },
        ],
      })],
      flags: MessageFlags.Ephemeral,
    });
  },
};

export default {
  name: 'Honeypot trap',
  slot: 'automod',
  module: 'honeypot',
  commands: [honeypot],

  register(client) {
    client.on(Events.MessageCreate, (message) => {
      handleHoneypotMessage(message).catch((error) => console.error('[honeypot]', error));
    });
  },
};
