// Moderation utilities: ghost ping catcher, keyword alerts, bulk channel cleaner, inactive report.
import {
  ChannelType,
  EmbedBuilder,
  Events,
  MessageFlags,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
} from 'discord.js';
import { getGuild } from '../settings.js';
import { embed, ok, theme } from '../theme.js';
import { fill, formatDuration, truncate, UserError } from '../util.js';
import { sendLog } from './logging.js';
import {
  compileRegex,
  extractMentionTokens,
  findInactiveMembers,
  formatMentionTokens,
  keywordMatches,
  matchesCleanFilters,
  parseTimeFilter,
  recordMemberActivity,
  removedMentionTokens,
} from '../modtools.js';

const GHOST_CACHE_LIMIT = 4000;
const ghostCache = new Map(); // messageId -> { guildId, channelId, authorId, authorName, content, tokens, at }
const activityWrites = new Map(); // guild:user:kind -> last write at
const crypto = globalThis.crypto;

function cfgFor(guildId) {
  return getGuild(guildId).modtools;
}

function validUserId(value) {
  return typeof value === 'string' && /^\d{17,20}$/.test(value.trim());
}

function touchActivity(guildId, userId, kind) {
  if (!guildId || !userId) return;
  const key = `${guildId}:${userId}:${kind}`;
  const now = Date.now();
  if (now - (activityWrites.get(key) ?? 0) < 60_000) return;
  activityWrites.set(key, now);
  if (activityWrites.size > 5000) activityWrites.clear();
  try {
    recordMemberActivity(guildId, userId, kind, now);
  } catch {
    // best effort
  }
}

function rememberGhostMessage(message) {
  if (!message?.guildId || !message.author || message.author.bot || message.system) return;
  const tokens = [...extractMentionTokens(message.content)];
  if (!tokens.length) return;
  ghostCache.set(message.id, {
    guildId: message.guildId,
    channelId: message.channelId,
    authorId: message.author.id,
    authorName: message.author.username ?? message.author.tag ?? 'Unknown',
    content: String(message.content ?? '').slice(0, 1000),
    tokens,
    at: Date.now(),
  });
  while (ghostCache.size > GHOST_CACHE_LIMIT) {
    const oldest = ghostCache.keys().next().value;
    ghostCache.delete(oldest);
  }
}

async function postGhostAlert(client, entry, tokens, action) {
  const cfg = cfgFor(entry.guildId);
  if (!cfg.ghostPings) return;
  const guild = client.guilds?.cache?.get?.(entry.guildId);
  if (!guild) return;
  const channelId = cfg.ghostChannel && guild.channels?.cache?.has?.(cfg.ghostChannel) ? cfg.ghostChannel : entry.channelId;
  const channel = guild.channels?.cache?.get?.(channelId) ?? await guild.channels?.fetch?.(channelId).catch(() => null);
  if (!channel?.isTextBased?.()) return;
  const t = theme(entry.guildId);
  const mentionText = formatMentionTokens(tokens);
  const jump = `https://discord.com/channels/${entry.guildId}/${entry.channelId}/${action === 'delete' ? entry.messageId ?? '' : entry.messageId ?? ''}`;
  const preview = entry.content.replace(/<@!?\d{17,20}>/g, (id) => id).slice(0, 600);
  const payload = {
    embeds: [
      new EmbedBuilder()
        .setColor(t.colors.warning)
        .setTitle('👻 Ghost ping detected')
        .setDescription(`**${entry.authorName}** ${action === 'delete' ? 'deleted' : 'edited a message and removed'} **${mentionText}** in <#${entry.channelId}>.${jump && entry.messageId ? `\n[Open message](${jump})` : ''}`)
        .addFields(preview ? [{ name: 'Message', value: truncate(preview, 1024) }] : [])
        .setTimestamp(),
    ],
    allowedMentions: { parse: [] },
  };
  await channel.send(payload).catch((error) => console.warn(`[modtools] Ghost ping alert failed in ${entry.guildId}: ${error.message}`));
}

async function handleKeywordAlerts(client, message, member) {
  const cfg = cfgFor(message.guildId);
  const rules = Array.isArray(cfg.keywordAlerts) ? cfg.keywordAlerts : [];
  if (!rules.length) return;
  if (cfg.ignoredChannels?.includes(message.channelId)) return;
  const roles = member?.roles?.cache;
  if (cfg.ignoredRoles?.length && roles && cfg.ignoredRoles.some((id) => roles.has(id))) return;
  const text = String(message.content ?? '');
  const matches = rules.filter((rule) => keywordMatches(text, rule.keyword));
  if (!matches.length) return;
  const t = theme(message.guildId);
  const jump = message.url ?? `https://discord.com/channels/${message.guildId}/${message.channelId}/${message.id}`;
  const baseEmbed = () => new EmbedBuilder()
    .setColor(t.colors.warning)
    .setTitle('🔔 Keyword alert')
    .setDescription(truncate(text || '(empty message)', 1000))
    .addFields(
      { name: 'Author', value: `${message.author} (${message.author.username ?? message.author.id})`, inline: true },
      { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
      { name: 'Message', value: jump, inline: false },
    )
    .setTimestamp();
  for (const rule of matches) {
    if (rule.channel) {
      const channel = message.guild?.channels?.cache?.get?.(rule.channel) ?? await message.guild?.channels?.fetch?.(rule.channel).catch(() => null);
      if (channel?.isTextBased?.()) {
        await channel.send({
          ...(rule.role ? { content: `<@&${rule.role}>` } : {}),
          embeds: [baseEmbed()],
          allowedMentions: { parse: [], roles: rule.role ? [rule.role] : [] },
        }).catch(() => {});
      }
    }
    if (validUserId(cfg.keywordAlertUser)) {
      const user = client.users?.cache?.get?.(cfg.keywordAlertUser.trim()) ?? await client.users?.fetch?.(cfg.keywordAlertUser.trim()).catch(() => null);
      if (user?.send) await user.send({ embeds: [baseEmbed()], allowedMentions: { parse: [] } }).catch(() => {});
    }
  }
}

async function onMessageCreate(client, message) {
  if (!message?.guildId || message.author?.bot || message.system) return;
  touchActivity(message.guildId, message.author.id, 'message');
  try {
    rememberGhostMessage(message);
  } catch {
    // ignore
  }
  const cfg = cfgFor(message.guildId);
  if (cfg.keywordAlerts?.length) {
    const member = message.member ?? await message.guild?.members?.fetch?.(message.author.id).catch(() => null);
    await handleKeywordAlerts(client, message, member).catch((error) => console.warn(`[modtools] Keyword alert failed: ${error.message}`));
  }
}

async function onMessageDelete(client, message) {
  if (!message?.id) return;
  const entry = ghostCache.get(message.id);
  if (!entry) return;
  ghostCache.delete(message.id);
  await postGhostAlert(client, { ...entry, messageId: message.id }, entry.tokens, 'delete').catch(() => {});
}

async function onMessageUpdate(client, oldMessage, newMessage) {
  const id = newMessage?.id ?? oldMessage?.id;
  if (!id) return;
  const entry = ghostCache.get(id);
  if (!entry) return;
  const before = oldMessage?.content ?? entry.content;
  const after = newMessage?.content ?? '';
  const removed = removedMentionTokens(before, after);
  if (removed.length) {
    await postGhostAlert(client, { ...entry, messageId: id, content: before }, removed, 'edit').catch(() => {});
  }
  const tokens = [...extractMentionTokens(after)];
  if (tokens.length && newMessage?.author && !newMessage.author.bot) {
    ghostCache.set(id, { ...entry, content: after, tokens });
  } else {
    ghostCache.delete(id);
  }
}

async function fetchScanMessages(channel, limit) {
  const collected = [];
  let before;
  while (collected.length < limit) {
    const batch = await channel.messages.fetch({ limit: Math.min(100, limit - collected.length), ...(before ? { before } : {}) });
    if (!batch?.size) break;
    const values = [...batch.values()];
    collected.push(...values);
    if (batch.size < Math.min(100, limit - collected.length + values.length)) {
      // keep going until a short page or limit reached
    }
    before = values.at(-1)?.id;
    if (values.length < 100) break;
  }
  return collected.slice(0, limit);
}

const cleanCommand = {
  data: new SlashCommandBuilder()
    .setName('clean')
    .setDescription('Bulk clean messages with filters')
    .setDefaultMemberPermissions(P.ManageMessages)
    .addIntegerOption((o) => o.setName('limit').setDescription('How many recent messages to scan (1-1000)').setRequired(true).setMinValue(1).setMaxValue(1000))
    .addUserOption((o) => o.setName('user').setDescription('Only messages from this user'))
    .addBooleanOption((o) => o.setName('bots').setDescription('Only messages sent by bots'))
    .addBooleanOption((o) => o.setName('humans').setDescription('Only messages sent by humans'))
    .addStringOption((o) => o.setName('contains').setDescription('Only messages containing this text').setMaxLength(200))
    .addStringOption((o) => o.setName('regex').setDescription('Only messages matching this regex').setMaxLength(200))
    .addStringOption((o) => o.setName('before').setDescription('Only messages before this message ID or date').setMaxLength(40))
    .addStringOption((o) => o.setName('after').setDescription('Only messages after this message ID or date').setMaxLength(40))
    .addBooleanOption((o) => o.setName('dry_run').setDescription('Preview matches without deleting anything')),
  async run(interaction) {
    const channel = interaction.channel;
    if (!channel?.messages?.fetch) throw new UserError("I can't read messages in this channel.");
    const limit = interaction.options.getInteger('limit', true);
    const user = interaction.options.getUser('user');
    const onlyBots = interaction.options.getBoolean('bots') === true;
    const onlyHumans = interaction.options.getBoolean('humans') === true;
    if (onlyBots && onlyHumans) throw new UserError('Pick either bots or humans, not both.');
    const contains = interaction.options.getString('contains') ?? '';
    const regexRaw = interaction.options.getString('regex') ?? '';
    const regex = compileRegex(regexRaw);
    const beforeRaw = interaction.options.getString('before');
    const afterRaw = interaction.options.getString('after');
    const beforeTs = beforeRaw ? parseTimeFilter(beforeRaw, 'before') : null;
    const afterTs = afterRaw ? parseTimeFilter(afterRaw, 'after') : null;
    if (beforeTs !== null && afterTs !== null && afterTs >= beforeTs) throw new UserError('The after time must be before the before time.');
    const dryRun = interaction.options.getBoolean('dry_run') === true;

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const scanned = await fetchScanMessages(channel, limit);
    const matched = scanned.filter((message) => matchesCleanFilters(message, {
      user: user?.id,
      onlyBots,
      onlyHumans,
      contains,
      regex,
      beforeTs: beforeTs ?? undefined,
      afterTs: afterTs ?? undefined,
    }));
    const pinned = matched.filter((m) => m.pinned).length;
    const candidates = matched.filter((message) => !message.pinned);
    const t = theme(interaction.guildId);
    if (dryRun) {
      const sample = candidates.slice(0, 5).map((m) => `• ${m.author?.username ?? 'unknown'}: ${truncate(String(m.content ?? '').replace(/\s+/g, ' '), 80) || '(embed/attachment)'}`).join('\n');
      await interaction.editReply({
        embeds: [embed(t, {
          title: '🧹 Clean preview',
          text: `Scanned **${scanned.length}** messages in ${channel}.\nMatched **${candidates.length}** deletable messages${pinned ? ` (${pinned} pinned skipped)` : ''}.${sample ? `\n\n${sample}` : ''}`,
        })],
      });
      return;
    }

    const twoWeeks = Date.now() - 14 * 86_400_000 + 60_000;
    const recent = candidates.filter((m) => Number(m.createdTimestamp ?? 0) > twoWeeks);
    const old = candidates.filter((m) => !(Number(m.createdTimestamp ?? 0) > twoWeeks));
    let deleted = 0;
    for (let i = 0; i < recent.length; i += 100) {
      const chunk = recent.slice(i, i + 100);
      try {
        if (typeof channel.bulkDelete === 'function') {
          const result = await channel.bulkDelete(chunk, true);
          deleted += result.size ?? chunk.length;
        } else {
          for (const message of chunk) await message.delete().then(() => { deleted += 1; }).catch(() => {});
        }
      } catch {
        for (const message of chunk) await message.delete?.().then(() => { deleted += 1; }).catch(() => {});
      }
    }
    for (const message of old) {
      if (typeof message.delete !== 'function') continue;
      await message.delete().then(() => { deleted += 1; }).catch(() => {});
    }
    await sendLog(interaction.guild, 'moderation', new EmbedBuilder()
      .setColor(t.colors.error)
      .setDescription(`${t.e('purge')} ${interaction.user} cleaned **${deleted}** messages in <#${channel.id}>${contains ? ` containing \`${truncate(contains, 80)}\`` : ''}${regexRaw ? ` matching regex \`${truncate(regexRaw, 80)}\`` : ''}.`)
      .setTimestamp()).catch(() => {});
    await interaction.editReply({
      embeds: [embed(t, {
        tone: 'success',
        title: `${t.e('purge')} Channel cleaned`,
        text: `Scanned **${scanned.length}** messages, deleted **${deleted}**${pinned ? `, skipped ${pinned} pinned` : ''}${old.length - deleted > 0 ? `, some older messages could not be deleted` : ''}.`,
      })],
    });
  },
};

const inactiveCommand = {
  data: new SlashCommandBuilder()
    .setName('inactive')
    .setDescription('Report inactive members (does not kick them)')
    .setDefaultMemberPermissions(P.KickMembers)
    .addIntegerOption((o) => o.setName('days').setDescription('Inactive for at least this many days (default: server setting)').setMinValue(1).setMaxValue(3650))
    .addIntegerOption((o) => o.setName('limit').setDescription('How many members to show (default 20)').setMinValue(1).setMaxValue(50)),
  async run(interaction) {
    const cfg = cfgFor(interaction.guildId);
    const days = interaction.options.getInteger('days') ?? cfg.inactiveDays ?? 30;
    const limit = interaction.options.getInteger('limit') ?? 20;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const report = await findInactiveMembers(interaction.guild, days, { limit, ignoreRoleIds: cfg.ignoredRoles ?? [] });
    const t = theme(interaction.guildId);
    const lines = report.members.map((m) => {
      const last = m.lastActivityAt ? `<t:${Math.floor(m.lastActivityAt / 1000)}:R>` : `no activity tracked · joined <t:${Math.floor((m.joinedAt ?? Date.now()) / 1000)}:R>`;
      return `• **${m.name}** (<@${m.id}>) — ${last}`;
    });
    const text = report.total
      ? `${report.total} member${report.total === 1 ? '' : 's'} inactive for **${days}+ days**${report.total > report.members.length ? ` (showing ${report.members.length})` : ''}.\n\n${lines.join('\n')}\n\nThis is only a report — nobody was kicked. Activity is tracked from messages, voice and commands.`
      : `No inactive members found for **${days}+ days**.`;
    await interaction.editReply({
      embeds: [embed(t, { title: '💤 Inactive members', text: truncate(text, 4000), footer: true })],
      allowedMentions: { parse: [] },
    });
  },
};

export default {
  name: 'Moderation tools',
  slot: 'shield-alert',
  module: 'modtools',
  commands: [cleanCommand, inactiveCommand],
  components: {},

  register(client) {
    client.on(Events.MessageCreate, (message) => onMessageCreate(client, message).catch((error) => console.warn(`[modtools] ${error.message}`)));
    client.on(Events.MessageDelete, (message) => onMessageDelete(client, message).catch(() => {}));
    client.on(Events.MessageUpdate, (oldMessage, newMessage) => onMessageUpdate(client, oldMessage, newMessage).catch(() => {}));
    client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      if (!newState.channelId || !newState.guild?.id) return;
      const member = newState.member ?? oldState.member;
      if (member && !member.user?.bot) touchActivity(newState.guild.id, member.id, 'voice');
    });
    client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isChatInputCommand?.() && interaction.guildId) touchActivity(interaction.guildId, interaction.user?.id, 'command');
    });
    client.once(Events.ClientReady, () => {
      setInterval(() => {
        const cutoff = Date.now() - 30 * 86_400_000;
        for (const [id, entry] of ghostCache) {
          if (entry.at < cutoff) ghostCache.delete(id);
          else break;
        }
        for (const [key, at] of activityWrites) if (Date.now() - at > 10 * 60_000) activityWrites.delete(key);
      }, 10 * 60_000).unref?.();
    });
  },
};
