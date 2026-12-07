// Modmail: members DM the bot, staff answer from a private channel, and every word is kept.
//
// Incoming DMs are matched to a server the member shares with the bot. With one such server the
// message goes straight to its modmail; with several, the member picks one from a DM menu.
// Staff answer with /modmail reply, the thread buttons, or by typing in the channel.
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Events,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { kv, sql } from '../db.js';
import {
  appendThreadMessage,
  assignModmailThread,
  blockModmailUser,
  closeModmailThread,
  createModmailThread,
  getModmailConfig,
  getOpenThreadForUser,
  getSnippet,
  getThread,
  getThreadByChannel,
  isModmailBlocked,
  listModmailBlocks,
  listSnippets,
  listThreads,
  modmailTranscriptText,
  saveModmailConfig,
  unblockModmailUser,
  useSnippet,
} from '../modmail.js';
import { getGuild } from '../settings.js';
import { embed, note, ok, reply, theme } from '../theme.js';
import { parseDuration, truncate, UserError } from '../util.js';

const MEMBER_ACCESS = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
const PENDING_DM_TTL_MS = 15 * 60_000;
const AUTO_CLOSE_SWEEP_MS = 15 * 60_000;

const pendingKey = (userId) => `modmail:pending:${userId}`;

function slugify(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function isStaff(member, config) {
  if (!member) return false;
  if (member.permissions?.has?.(P.ManageChannels)) return true;
  const roles = new Set(config.staffRoleIds ?? []);
  return Boolean(member.roles?.cache?.some?.((role) => roles.has(role.id)));
}

function canModerate(member, config) {
  if (!member) return false;
  if (member.permissions?.has?.(P.ManageMessages) || member.permissions?.has?.(P.ManageGuild)) return true;
  return isStaff(member, config);
}

const privateReply = (interaction, text, slot = 'success', tone = 'success') =>
  reply(interaction, { embeds: [note(theme(interaction.guildId), slot, text, tone)], flags: MessageFlags.Ephemeral });

// Keeps only what a transcript needs: name, URL, size and type.
function cleanIncoming(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw.values === 'function' ? [...raw.values()] : [];
  return list
    .slice(0, 10)
    .map((item) => ({
      name: String(item?.name ?? item?.filename ?? 'attachment').slice(0, 200),
      url: String(item?.url ?? '').slice(0, 500),
      size: Number.isFinite(item?.size) ? item.size : null,
      contentType: item?.contentType ? String(item.contentType).slice(0, 100) : null,
    }))
    .filter((item) => item.url);
}

function attachmentFields(attachments) {
  if (!attachments?.length) return undefined;
  return [
    {
      name: 'Attachments',
      value: truncate(attachments.map((a) => `[${a.name}](${a.url})`).join('\n'), 1024),
      inline: false,
    },
  ];
}

function staffMentions(config) {
  return (config.staffRoleIds ?? []).map((id) => `<@&${id}>`).join(' ');
}

function threadControlsRow(thread) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`mm:reply:${thread.id}`).setLabel('Anonymous reply').setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`mm:claim:${thread.id}`)
      .setLabel(thread.assignedTo ? 'Claimed' : 'Claim')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`mm:close:${thread.id}`).setLabel('Close').setStyle(ButtonStyle.Danger),
  );
}

function closeConfirmRow(thread) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`mm:confirmclose:${thread.id}`).setLabel('Close it').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`mm:cancelclose:${thread.id}`).setLabel('Keep open').setStyle(ButtonStyle.Secondary),
  );
}

async function fetchChannel(guild, channelId) {
  if (!channelId) return null;
  const cached = guild.channels.cache.get(channelId);
  if (cached) return cached;
  return guild.channels.fetch(channelId).catch(() => null);
}

// One conversation channel per member: staff roles and the bot can see it, nobody else can.
async function createThreadChannel(guild, config, user) {
  const inbox = await fetchChannel(guild, config.inboxChannelId);
  if (!inbox?.isTextBased?.()) {
    throw new UserError('The modmail inbox channel is missing. An admin can pick a new one with /modmail setup.');
  }

  const category = config.categoryId ? guild.channels.cache.get(config.categoryId) : null;
  const parentId = category?.type === ChannelType.GuildCategory ? category.id : inbox.parentId ?? null;
  const staffRoles = (config.staffRoleIds ?? []).filter((id) => guild.roles.cache.has(id));
  const name = `modmail-${slugify(user.username).slice(0, 40) || user.id.slice(-6)}`.slice(0, 90);

  return guild.channels.create({
    name,
    type: ChannelType.GuildText,
    parent: parentId,
    topic: `Modmail with ${user.username} (${user.id})`,
    permissionOverwrites: [
      { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
      ...staffRoles.map((id) => ({ id, allow: MEMBER_ACCESS })),
      { id: guild.members.me.id, allow: [...MEMBER_ACCESS, P.ManageChannels] },
    ],
  });
}

// Shows one incoming DM in the conversation channel. Attachments stay links, so the file lives in
// the member's DM and never has to be uploaded twice.
async function sendIntoThread(channel, guildId, user, payload) {
  const t = theme(guildId);
  const image = payload.attachments.find((a) => String(a.contentType ?? '').startsWith('image/'))?.url;
  return channel.send({
    embeds: [
      embed(t, {
        author: { name: `${user.username} (${user.id})`, iconURL: user.displayAvatarURL?.() ?? undefined },
        text: payload.content ? truncate(payload.content, 4000) : '*No text*',
        fields: attachmentFields(payload.attachments),
        image,
      }),
    ],
    allowedMentions: { parse: [] },
  });
}

// Opens a conversation: channel, thread row, greeting with the buttons, then the first message.
async function openThread(guild, user, payload, config) {
  const channel = await createThreadChannel(guild, config, user);
  let thread;
  try {
    thread = createModmailThread({
      guildId: guild.id,
      userId: user.id,
      userTag: user.username,
      channelId: channel.id,
      subject: truncate((payload.content || 'Direct message').replace(/\s+/g, ' ').trim(), 200),
    });
  } catch (error) {
    // A create that raced another DM handler: don't leave an empty channel behind.
    await channel.delete('Modmail conversation could not be opened.').catch(() => {});
    throw error;
  }

  const t = theme(guild.id);
  const greeting =
    config.greetingMessage.trim() ||
    `Thanks for getting in touch. Someone from **${guild.name}** staff will reply here.`;
  await channel.send({
    content: staffMentions(config) || undefined,
    embeds: [
      embed(t, {
        title: `${t.e('message')} Modmail · ${user.username}`,
        text: truncate(greeting, 4000),
        fields: [
          { name: 'Member', value: `${user.username} (${user.id})`, inline: true },
          { name: 'Thread', value: thread.threadCode ?? `#${thread.id}`, inline: true },
          { name: 'Opened', value: `<t:${Math.floor(Date.now() / 1000)}:R>`, inline: true },
        ],
      }),
    ],
    components: [threadControlsRow(thread)],
  });

  await sendIntoThread(channel, guild.id, user, payload);
  appendThreadMessage(guild.id, thread.id, {
    authorId: user.id,
    authorName: user.username,
    direction: 'in',
    content: payload.content,
    attachments: payload.attachments,
  });

  // A short notice in the inbox, so staff watching that channel notice a new conversation.
  if (config.inboxChannelId && config.inboxChannelId !== channel.id) {
    const inbox = await fetchChannel(guild, config.inboxChannelId);
    if (inbox?.isTextBased?.() && inbox.id !== channel.id) {
      await inbox
        .send({
          embeds: [note(t, 'message', `New modmail from **${user.username}** in <#${channel.id}>.`, 'info')],
          allowedMentions: { parse: [] },
        })
        .catch(() => {});
    }
  }

  return thread;
}

// Sends a staff reply to the member's DMs and records it. Returns whether the DM arrived.
async function sendToMember(client, guild, thread, config, { authorId, authorName, content, attachments = [], anonymous = false }) {
  const t = theme(guild.id);
  const body = content ? truncate(content, 4000) : '*See the attachment.*';
  const user = await client.users.fetch(thread.userId).catch(() => null);

  const delivered = user?.send
    ? await user
        .send({
          embeds: [
            embed(t, {
              title: `${t.e('message')} ${anonymous ? 'Staff reply' : `${authorName} replied`}`,
              text: body,
              fields: attachmentFields(attachments),
              footer: true,
            }),
          ],
          allowedMentions: { parse: [] },
        })
        .then(() => true)
        .catch(() => false)
    : false;

  appendThreadMessage(guild.id, thread.id, {
    authorId,
    authorName,
    direction: 'out',
    anonymous,
    content,
    attachments,
  });

  return delivered;
}

// Routes one DM to one server: reuse the open conversation, or open a new one.
async function deliverToGuild(client, guild, user, payload) {
  const config = getModmailConfig(guild.id);
  if (!getGuild(guild.id).modules.modmail) {
    throw new UserError(`Modmail is turned off in **${guild.name}**.`);
  }
  if (!config.enabled || !config.inboxChannelId) {
    throw new UserError(`Modmail is not open in **${guild.name}** right now.`);
  }
  if (isModmailBlocked(guild.id, user.id)) {
    throw new UserError(`You can't message **${guild.name}** staff right now.`);
  }

  let thread = getOpenThreadForUser(guild.id, user.id);
  let channel = thread ? await fetchChannel(guild, thread.channelId) : null;

  // The channel was deleted by hand: close what is left and start clean.
  if (thread && !channel) {
    closeModmailThread(guild.id, thread.id, {
      closedBy: client.user.id,
      closedByName: client.user.username,
      reason: 'The conversation channel was deleted.',
    });
    thread = null;
  }

  if (!thread) {
    thread = await openThread(guild, user, payload, config);
    await user
      .send({
        embeds: [
          embed(theme(guild.id), {
            title: `${theme(guild.id).e('success')} Sent to ${guild.name}`,
            text: `Your message reached **${guild.name}** staff. Reply in this DM to keep the conversation going.`,
            footer: true,
          }),
        ],
      })
      .catch(() => {});
    return thread;
  }

  await sendIntoThread(channel, guild.id, user, payload);
  appendThreadMessage(guild.id, thread.id, {
    authorId: user.id,
    authorName: user.username,
    direction: 'in',
    content: payload.content,
    attachments: payload.attachments,
  });
  return thread;
}

// Servers that share this member with the bot and have modmail switched on.
async function modmailGuilds(client, userId) {
  const found = [];
  for (const guild of client.guilds.cache.values()) {
    if (!getGuild(guild.id).modules.modmail) continue;
    const config = getModmailConfig(guild.id);
    if (!config.enabled || !config.inboxChannelId) continue;
    // A blocked member never sees this server in the picker, so a block is not advertised.
    if (isModmailBlocked(guild.id, userId)) continue;
    const member = guild.members.cache.get(userId) ?? (await guild.members.fetch(userId).catch(() => null));
    if (member) found.push(guild);
  }
  return found;
}

function storePending(userId, payload) {
  kv.set(pendingKey(userId), { ...payload, at: Date.now() });
}

// Reads and clears the message a picker was opened for. Expired messages are dropped.
function takePending(userId) {
  const key = pendingKey(userId);
  const stored = kv.get(key);
  sql('DELETE FROM kv WHERE key = ?').run(key);
  if (!stored || Date.now() - Number(stored.at ?? 0) > PENDING_DM_TTL_MS) return null;
  return { content: String(stored.content ?? ''), attachments: cleanIncoming(stored.attachments) };
}

async function handleDirectMessage(client, message) {
  if (message.partial) return;
  const user = message.author;
  const payload = { content: message.content ?? '', attachments: cleanIncoming(message.attachments) };
  if (!payload.content.trim() && !payload.attachments.length) return;

  const guilds = await modmailGuilds(client, user.id);
  if (!guilds.length) {
    await user
      .send({
        embeds: [
          note(
            theme(null),
            'info',
            "I couldn't find a server we share that takes modmail. A server admin can turn it on with /modmail setup.",
            'info',
          ),
        ],
      })
      .catch(() => {});
    return;
  }

  if (guilds.length === 1) {
    await deliverToGuild(client, guilds[0], user, payload).catch(async (error) => {
      if (error instanceof UserError) {
        await user.send({ embeds: [note(theme(null), 'error', error.message, 'error')] }).catch(() => {});
        return;
      }
      throw error;
    });
    return;
  }

  storePending(user.id, payload);
  const t = theme(null);
  const menu = new StringSelectMenuBuilder()
    .setCustomId('mm:pick')
    .setPlaceholder('Choose a server…')
    .addOptions(
      guilds.slice(0, 25).map((guild) =>
        new StringSelectMenuOptionBuilder().setLabel(guild.name.slice(0, 100)).setValue(guild.id),
      ),
    );

  await user
    .send({
      embeds: [
        embed(t, {
          title: `${t.e('message')} Which server?`,
          text: `You share ${guilds.length} servers with me that take modmail. Pick where your message should go.`,
        }),
      ],
      components: [new ActionRowBuilder().addComponents(menu)],
    })
    .catch(() => {});
}

// Staff messages in a conversation channel: `!note` stays internal, anything else is relayed.
async function handleStaffMessage(client, message) {
  const { guild } = message;
  if (!guild || message.partial) return;
  if (!getGuild(guild.id).modules.modmail) return;

  const config = getModmailConfig(guild.id);
  if (!config.enabled) return;

  const thread = getThreadByChannel(message.channelId);
  if (!thread || thread.status !== 'open') return;

  const member = message.member ?? (await guild.members.fetch(message.author.id).catch(() => null));
  if (!isStaff(member, config)) return;

  const authorName = member?.displayName ?? message.author.username;
  const attachments = cleanIncoming(message.attachments);
  const text = message.content ?? '';

  const noteMatch = /^!note\b\s*/i.exec(text);
  if (noteMatch) {
    const body = text.slice(noteMatch[0].length).trim();
    if (!body && !attachments.length) return;
    appendThreadMessage(guild.id, thread.id, {
      authorId: message.author.id,
      authorName,
      direction: 'out',
      internal: true,
      content: body,
      attachments,
    });
    await message.react('📝').catch(() => {});
    return;
  }

  if (!config.autoRelay) return;
  if (!text.trim() && !attachments.length) return;

  const delivered = await sendToMember(client, guild, thread, config, {
    authorId: message.author.id,
    authorName,
    content: text,
    attachments,
  });
  // 📨 delivered, ⚠️ their DMs are closed. The reply is in the transcript either way.
  await message.react(delivered ? '📨' : '⚠️').catch(() => {});
}

async function handleMessage(client, message) {
  if (!message || message.author?.bot || message.system) return;
  if (message.guild) {
    await handleStaffMessage(client, message);
    return;
  }
  await handleDirectMessage(client, message);
}

// ---- Closing -----------------------------------------------------------------------------------

async function closeThread(client, guild, thread, { channel, closedBy, closedByName, reason }) {
  const config = getModmailConfig(guild.id);
  const transcript = closeModmailThread(guild.id, thread.id, { closedBy, closedByName, reason });
  const t = theme(guild.id);

  const user = await client.users.fetch(thread.userId).catch(() => null);
  if (user?.send) {
    const closing =
      config.closeMessage.trim() ||
      `Your conversation with **${guild.name}** staff is closed. You can DM me again whenever you need help.`;
    await user
      .send({
        embeds: [
          embed(t, {
            title: `${t.e('lock')} Conversation closed`,
            text: truncate(closing, 4000),
            footer: true,
          }).setTimestamp(transcript.closedAt),
        ],
      })
      .catch(() => {});
  }

  const log = config.logChannelId ? guild.channels.cache.get(config.logChannelId) : null;
  if (log?.isTextBased?.()) {
    const text = modmailTranscriptText(transcript);
    await log
      .send({
        embeds: [
          embed(t, {
            title: `${t.e('message')} Modmail closed · ${transcript.thread.threadCode ?? transcript.thread.id}`,
            fields: [
              { name: 'Member', value: `<@${thread.userId}>`, inline: true },
              { name: 'Closed by', value: `<@${closedBy}>`, inline: true },
              { name: 'Messages', value: String(transcript.messages.length), inline: true },
              ...(transcript.reason ? [{ name: 'Reason', value: truncate(transcript.reason, 1024) }] : []),
            ],
          }).setTimestamp(transcript.closedAt),
        ],
        files: [
          new AttachmentBuilder(Buffer.from(text, 'utf8'), {
            name: `${transcript.thread.threadCode ?? `modmail-${thread.id}`}.txt`,
          }),
        ],
        allowedMentions: { parse: [] },
      })
      .catch((error) => console.warn(`[modmail] Could not post the transcript in ${guild.id}: ${error.message}`));
  }

  const target = channel ?? (thread.channelId ? guild.channels.cache.get(thread.channelId) : null);
  if (target?.isTextBased?.()) {
    await target
      .send({
        embeds: [
          note(
            t,
            'lock',
            `Conversation closed by <@${closedBy}>. This channel is deleted in 5 seconds; the transcript is saved.`,
          ),
        ],
        allowedMentions: { parse: [] },
      })
      .catch(() => {});
    const timer = setTimeout(() => target.delete(`Modmail closed by ${closedByName}`).catch(() => {}), 5_000);
    timer.unref?.();
  }

  return transcript;
}

async function sweepAutoClose(client) {
  if (!client.user) return;
  for (const guild of client.guilds.cache.values()) {
    const config = getModmailConfig(guild.id);
    if (!config.enabled || !config.autoCloseHours) continue;
    const cutoff = Date.now() - config.autoCloseHours * 3_600_000;

    for (const thread of listThreads(guild.id, { status: 'open', limit: 200 })) {
      if ((thread.lastMessageAt ?? thread.createdAt) > cutoff) continue;
      await closeThread(client, guild, thread, {
        channel: thread.channelId ? guild.channels.cache.get(thread.channelId) : null,
        closedBy: client.user.id,
        closedByName: `${client.user.username} (auto close)`,
        reason: `Closed automatically after ${config.autoCloseHours} hours of silence.`,
      }).catch((error) => console.warn(`[modmail] Auto close ${thread.id} failed: ${error.message}`));
    }
  }
}

// ---- Commands ----------------------------------------------------------------------------------

function threadInChannel(interaction) {
  const thread = getThreadByChannel(interaction.channelId);
  if (!thread) throw new UserError('Use this inside a modmail conversation channel.');
  if (thread.guildId !== interaction.guildId) throw new UserError('That conversation belongs to another server.');
  return thread;
}

function requireStaff(interaction, config) {
  if (!isStaff(interaction.member, config)) throw new UserError('Only staff can do that.');
}

function parseRoleList(guild, input) {
  const ids = [...String(input ?? '').matchAll(/<@&(\d{17,20})>|(\d{17,20})/g)].map((match) => match[1] ?? match[2]);
  const unique = [...new Set(ids)];
  const missing = unique.filter((id) => !guild.roles.cache.has(id));
  if (missing.length) {
    throw new UserError(missing.length === 1 ? "I can't find one of those roles here." : "I can't find some of those roles here.");
  }
  return unique.slice(0, 25);
}

function formatExpiry(expiresAt) {
  if (!expiresAt) return 'until unblocked';
  return `until <t:${Math.floor(expiresAt / 1000)}:f>`;
}

async function runSetup(interaction) {
  if (!interaction.memberPermissions.has(P.ManageGuild)) {
    throw new UserError('You need the Manage Server permission to set up modmail.');
  }
  const guild = interaction.guild;
  const config = getModmailConfig(guild.id);

  const patch = {};
  const inbox = interaction.options.getChannel('inbox');
  if (inbox) patch.inboxChannelId = inbox.id;
  const category = interaction.options.getChannel('category');
  if (category) patch.categoryId = category.id;
  const log = interaction.options.getChannel('log');
  if (log) patch.logChannelId = log.id;
  const staff = interaction.options.getString('staff');
  if (staff !== null) patch.staffRoleIds = parseRoleList(guild, staff);
  const anonymous = interaction.options.getBoolean('anonymous');
  if (anonymous !== null) patch.anonymousReplies = anonymous;
  const autoclose = interaction.options.getInteger('autoclose');
  if (autoclose !== null) patch.autoCloseHours = autoclose;
  const enabled = interaction.options.getBoolean('enabled');
  if (enabled !== null) patch.enabled = enabled;

  const t = theme(guild.id);
  if (!Object.keys(patch).length) {
    await reply(interaction, {
      embeds: [
        embed(t, {
          title: `${t.e('message')} Modmail setup`,
          text: config.enabled
            ? 'Modmail is on. Run /modmail setup with an option to change it.'
            : 'Modmail is off. Run /modmail setup with an inbox channel to turn it on.',
          fields: [
            { name: 'Inbox channel', value: config.inboxChannelId ? `<#${config.inboxChannelId}>` : 'Not set', inline: true },
            { name: 'Category', value: config.categoryId ? `<#${config.categoryId}>` : 'Same as the inbox', inline: true },
            { name: 'Log channel', value: config.logChannelId ? `<#${config.logChannelId}>` : 'Not set', inline: true },
            {
              name: 'Staff roles',
              value: config.staffRoleIds.length ? config.staffRoleIds.map((id) => `<@&${id}>`).join(' ') : 'Manage Channels only',
            },
            { name: 'Anonymous by default', value: config.anonymousReplies ? 'Yes' : 'No', inline: true },
            { name: 'Auto close', value: config.autoCloseHours ? `After ${config.autoCloseHours}h of silence` : 'Never', inline: true },
            { name: 'Auto relay', value: config.autoRelay ? 'Staff messages are sent to the member' : 'Only /modmail reply sends replies', inline: true },
          ],
          footer: true,
        }),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Any explicit change means the admin intends modmail to work, unless they turned it off.
  if (patch.enabled === undefined) patch.enabled = true;
  if (patch.enabled && !(patch.inboxChannelId ?? config.inboxChannelId)) {
    throw new UserError('Pick an inbox channel so I know where to put new conversations.');
  }

  const saved = saveModmailConfig(guild.id, patch);
  await ok(interaction, saved.enabled ? 'Modmail is on.' : 'Modmail is off.', 'settings');
}

async function runReply(interaction) {
  const config = getModmailConfig(interaction.guildId);
  requireStaff(interaction, config);
  const thread = threadInChannel(interaction);
  const content = interaction.options.getString('text', true).trim();
  const anonymous = interaction.options.getBoolean('anonymous') ?? config.anonymousReplies;

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const delivered = await sendToMember(interaction.client, interaction.guild, thread, config, {
    authorId: interaction.user.id,
    authorName: interaction.member?.displayName ?? interaction.user.username,
    content,
    anonymous,
  });

  await interaction.channel
    .send({
      embeds: [
        note(
          theme(interaction.guildId),
          delivered ? 'success' : 'warning',
          `**${anonymous ? 'Anonymous staff' : interaction.member?.displayName ?? interaction.user.username}** replied${delivered ? '' : ' (DM failed)'}:\n${truncate(content, 3000)}`,
          'info',
        ),
      ],
      allowedMentions: { parse: [] },
    })
    .catch(() => {});

  await privateReply(
    interaction,
    delivered
      ? 'Reply sent to the member.'
      : "I couldn't DM that member (their DMs are closed). The reply is in the transcript.",
    delivered ? 'success' : 'warning',
    delivered ? 'success' : 'warning',
  );
}

async function runNote(interaction) {
  const config = getModmailConfig(interaction.guildId);
  requireStaff(interaction, config);
  const thread = threadInChannel(interaction);
  const body = interaction.options.getString('text', true).trim();

  appendThreadMessage(interaction.guildId, thread.id, {
    authorId: interaction.user.id,
    authorName: interaction.member?.displayName ?? interaction.user.username,
    direction: 'out',
    internal: true,
    content: body,
  });

  const t = theme(interaction.guildId);
  await interaction.channel
    .send({
      embeds: [
        embed(t, {
          tone: 'warning',
          title: `${t.e('warning')} Internal note`,
          text: truncate(body, 4000),
          author: { name: interaction.member?.displayName ?? interaction.user.username },
          footer: true,
        }),
      ],
      allowedMentions: { parse: [] },
    })
    .catch(() => {});

  await privateReply(interaction, 'Note saved. The member never sees it.', 'edit', 'warning');
}

async function runSnippet(interaction) {
  const config = getModmailConfig(interaction.guildId);
  requireStaff(interaction, config);
  const thread = threadInChannel(interaction);
  const name = interaction.options.getString('name', true);

  const snippet = getSnippet(interaction.guildId, name);
  if (!snippet) {
    const names = listSnippets(interaction.guildId).map((item) => item.name).slice(0, 20);
    throw new UserError(
      names.length ? `No snippet named "${name}". Saved: ${names.join(', ')}.` : 'This server has no saved snippets yet.',
    );
  }

  const anonymous = interaction.options.getBoolean('anonymous') ?? config.anonymousReplies;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const delivered = await sendToMember(interaction.client, interaction.guild, thread, config, {
    authorId: interaction.user.id,
    authorName: interaction.member?.displayName ?? interaction.user.username,
    content: snippet.content,
    anonymous,
  });
  useSnippet(interaction.guildId, snippet.name);

  await interaction.channel
    .send({
      embeds: [
        note(
          theme(interaction.guildId),
          'message',
          `Snippet **${snippet.name}** sent${delivered ? '' : ' (DM failed)'}: ${truncate(snippet.content, 1500)}`,
          'info',
        ),
      ],
      allowedMentions: { parse: [] },
    })
    .catch(() => {});

  await privateReply(
    interaction,
    delivered ? `Snippet "${snippet.name}" sent.` : `Snippet "${snippet.name}" is saved, but I couldn't DM the member.`,
    delivered ? 'success' : 'warning',
    delivered ? 'success' : 'warning',
  );
}

async function runClose(interaction) {
  const config = getModmailConfig(interaction.guildId);
  requireStaff(interaction, config);
  const thread = threadInChannel(interaction);
  const reason = interaction.options.getString('reason') ?? 'Closed with /modmail close.';

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await closeThread(interaction.client, interaction.guild, thread, {
    channel: interaction.channel,
    closedBy: interaction.user.id,
    closedByName: interaction.member?.displayName ?? interaction.user.username,
    reason,
  });
  await ok(interaction, 'Conversation closed. The transcript is saved.', 'lock');
}

async function runBlock(interaction) {
  const config = getModmailConfig(interaction.guildId);
  if (!canModerate(interaction.member, config)) throw new UserError('Only staff can block members from modmail.');
  const user = interaction.options.getUser('user');

  const t = theme(interaction.guildId);
  if (!user) {
    const blocks = listModmailBlocks(interaction.guildId).slice(0, 20);
    await reply(interaction, {
      embeds: [
        embed(t, {
          title: `${t.e('ban')} Blocked from modmail`,
          text: blocks.length ? undefined : 'Nobody is blocked from modmail in this server.',
          fields: blocks.map((block) => ({
            name: `<@${block.userId}>`,
            value: truncate(
              `${block.reason || 'No reason given'} · ${formatExpiry(block.expiresAt)}${block.blockedBy ? ` · by <@${block.blockedBy}>` : ''}`,
              1024,
            ),
          })),
          footer: true,
        }),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const durationText = interaction.options.getString('duration');
  const duration = durationText ? parseDuration(durationText) : null;
  if (durationText && !duration) throw new UserError('That block length is not a duration like 7d or 12h.');

  const block = blockModmailUser(interaction.guildId, user.id, {
    moderatorId: interaction.user.id,
    reason: interaction.options.getString('reason') ?? '',
    expiresAt: duration ? Date.now() + duration : null,
  });
  await ok(interaction, `**${user.username}** is blocked from modmail ${formatExpiry(block.expiresAt)}.`, 'ban');
}

async function runUnblock(interaction) {
  const config = getModmailConfig(interaction.guildId);
  if (!canModerate(interaction.member, config)) throw new UserError('Only staff can unblock members from modmail.');
  const user = interaction.options.getUser('user', true);
  const removed = unblockModmailUser(interaction.guildId, user.id);
  await ok(
    interaction,
    removed ? `**${user.username}** can use modmail again.` : `**${user.username}** was not blocked.`,
    removed ? 'unlock' : 'info',
  );
}

// ---- Components --------------------------------------------------------------------------------

async function handleGuildPick(interaction, extra) {
  const guildId = extra[0] ?? interaction.values?.[0];
  const guild = guildId ? interaction.client.guilds.cache.get(String(guildId)) : null;
  if (!guild) {
    await interaction.update({
      embeds: [note(theme(null), 'error', "I'm no longer in that server.", 'error')],
      components: [],
    });
    return;
  }

  const pending = takePending(interaction.user.id);
  if (!pending) {
    await interaction.update({
      embeds: [note(theme(null), 'warning', 'That message is too old to send. Please send it again.', 'warning')],
      components: [],
    });
    return;
  }

  await interaction.deferUpdate();
  try {
    await deliverToGuild(interaction.client, guild, interaction.user, pending);
    await interaction.editReply({
      embeds: [
        note(
          theme(guild.id),
          'success',
          `Your message was delivered to **${guild.name}** staff. Reply in this DM to keep talking.`,
          'success',
        ),
      ],
      components: [],
    });
  } catch (error) {
    const text = error instanceof UserError ? error.message : 'Something went wrong sending that message.';
    await interaction.editReply({ embeds: [note(theme(null), 'error', text, 'error')], components: [] });
  }
}

async function handleThreadButton(interaction, action, threadId) {
  const thread = getThread(interaction.guildId, threadId);
  if (!thread) throw new UserError('That modmail conversation no longer exists.');
  const config = getModmailConfig(interaction.guildId);
  requireStaff(interaction, config);
  const t = theme(interaction.guildId);

  if (action === 'close') {
    await reply(interaction, {
      embeds: [
        note(
          t,
          'warning',
          `Close the conversation with <@${thread.userId}>? The channel is deleted and the transcript saved.`,
          'warning',
        ),
      ],
      components: [closeConfirmRow(thread)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (action === 'confirmclose') {
    await interaction.update({ embeds: [note(t, 'loading', 'Closing the conversation…')], components: [] });
    await closeThread(interaction.client, interaction.guild, thread, {
      channel: interaction.channel,
      closedBy: interaction.user.id,
      closedByName: interaction.member?.displayName ?? interaction.user.username,
      reason: 'Closed from the conversation buttons.',
    });
    return;
  }

  if (action === 'cancelclose') {
    await interaction.update({ embeds: [note(t, 'unlock', 'The conversation stays open.')], components: [] });
    return;
  }

  if (action === 'claim') {
    if (thread.assignedTo === interaction.user.id) {
      throw new UserError('You have already claimed this conversation.');
    }
    // Anyone may take an unclaimed conversation; taking over someone else's needs Manage Channels.
    if (thread.assignedTo && !interaction.member?.permissions?.has?.(P.ManageChannels)) {
      throw new UserError(`<@${thread.assignedTo}> is already handling this conversation.`);
    }
    assignModmailThread(interaction.guildId, thread.id, interaction.user.id);
    await interaction.channel
      .send({
        embeds: [note(t, 'user', `<@${interaction.user.id}> is now handling this conversation.`)],
        allowedMentions: { parse: [] },
      })
      .catch(() => {});
    await privateReply(interaction, `You are now handling **${thread.threadCode ?? `#${thread.id}`}**.`, 'user');
    return;
  }

  if (action === 'reply') {
    const modal = new ModalBuilder()
      .setCustomId(`mm:modal:${thread.id}`)
      .setTitle('Anonymous reply')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('text')
            .setLabel('Reply to the member')
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true)
            .setMaxLength(2000),
        ),
      );
    await interaction.showModal(modal);
    return;
  }

  if (action === 'modal') {
    const content = interaction.fields.getTextInputValue('text')?.trim() ?? '';
    if (!content) throw new UserError('Write a reply first.');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const delivered = await sendToMember(interaction.client, interaction.guild, thread, config, {
      authorId: interaction.user.id,
      authorName: interaction.member?.displayName ?? interaction.user.username,
      content,
      anonymous: true,
    });
    await interaction.channel
      .send({
        embeds: [
          note(
            t,
            delivered ? 'success' : 'warning',
            `**Anonymous staff** replied${delivered ? '' : ' (DM failed)'}:\n${truncate(content, 3000)}`,
            'info',
          ),
        ],
        allowedMentions: { parse: [] },
      })
      .catch(() => {});
    await ok(
      interaction,
      delivered ? 'Anonymous reply sent.' : "I couldn't DM that member (their DMs are closed).",
      delivered ? 'success' : 'warning',
    );
  }
}

async function onComponent(interaction, args) {
  const [action, arg] = args;
  if (action === 'pick') {
    await handleGuildPick(interaction, args.slice(1));
    return;
  }
  if (!interaction.guild) throw new UserError('That button only works inside a modmail conversation.');
  await handleThreadButton(interaction, action, Number(arg));
}

// ---- Command -----------------------------------------------------------------------------------

const modmail = {
  data: new SlashCommandBuilder()
    .setName('modmail')
    .setDescription('Answer member DMs from a private staff channel')
    .addSubcommand((sub) =>
      sub
        .setName('setup')
        .setDescription('Set up modmail (with no options, shows the current setup)')
        .addChannelOption((o) => o.setName('inbox').setDescription('Channel that announces new conversations').addChannelTypes(ChannelType.GuildText))
        .addChannelOption((o) => o.setName('category').setDescription('Category for the private modmail channels').addChannelTypes(ChannelType.GuildCategory))
        .addChannelOption((o) => o.setName('log').setDescription('Channel for closed transcripts').addChannelTypes(ChannelType.GuildText))
        .addStringOption((o) => o.setName('staff').setDescription('Staff roles: mentions or IDs, separated by spaces').setMaxLength(500))
        .addBooleanOption((o) => o.setName('anonymous').setDescription('Reply anonymously by default'))
        .addIntegerOption((o) => o.setName('autoclose').setDescription('Close after this many hours of silence (0 = never)').setMinValue(0).setMaxValue(720))
        .addBooleanOption((o) => o.setName('enabled').setDescription('Turn modmail on or off')),
    )
    .addSubcommand((sub) =>
      sub
        .setName('reply')
        .setDescription('Send a reply to the member and log it')
        .addStringOption((o) => o.setName('text').setDescription('What to send').setRequired(true).setMaxLength(2000))
        .addBooleanOption((o) => o.setName('anonymous').setDescription('Hide your name from the member')),
    )
    .addSubcommand((sub) =>
      sub
        .setName('note')
        .setDescription('Add a staff-only note (the member never sees it)')
        .addStringOption((o) => o.setName('text').setDescription('The note').setRequired(true).setMaxLength(2000)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('snippet')
        .setDescription('Reply with a saved snippet')
        .addStringOption((o) => o.setName('name').setDescription('Snippet name').setRequired(true).setMaxLength(32).setAutocomplete(true))
        .addBooleanOption((o) => o.setName('anonymous').setDescription('Hide your name from the member')),
    )
    .addSubcommand((sub) =>
      sub
        .setName('close')
        .setDescription('Close this conversation and save the transcript')
        .addStringOption((o) => o.setName('reason').setDescription('Why it is closing').setMaxLength(500)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('block')
        .setDescription('Stop a member from using modmail (with no user, lists the blocks)')
        .addUserOption((o) => o.setName('user').setDescription('Who to block'))
        .addStringOption((o) => o.setName('reason').setDescription('Why'))
        .addStringOption((o) => o.setName('duration').setDescription('How long, like 7d or 12h (default: until unblocked)')),
    )
    .addSubcommand((sub) =>
      sub
        .setName('unblock')
        .setDescription('Let a blocked member use modmail again')
        .addUserOption((o) => o.setName('user').setDescription('Who to unblock').setRequired(true)),
    ),

  async autocomplete(interaction) {
    if (interaction.options.getSubcommand() !== 'snippet') {
      await interaction.respond([]).catch(() => {});
      return;
    }
    const focused = String(interaction.options.getFocused(true).value ?? '').toLowerCase();
    const names = listSnippets(interaction.guildId)
      .map((item) => item.name)
      .filter((name) => name.toLowerCase().includes(focused))
      .slice(0, 25);
    await interaction.respond(names.map((name) => ({ name, value: name }))).catch(() => {});
  },

  async run(interaction) {
    switch (interaction.options.getSubcommand()) {
      case 'setup':
        await runSetup(interaction);
        return;
      case 'reply':
        await runReply(interaction);
        return;
      case 'note':
        await runNote(interaction);
        return;
      case 'snippet':
        await runSnippet(interaction);
        return;
      case 'close':
        await runClose(interaction);
        return;
      case 'block':
        await runBlock(interaction);
        return;
      case 'unblock':
        await runUnblock(interaction);
        return;
      default:
        throw new UserError('That modmail subcommand is not available.');
    }
  },
};

export default {
  name: 'Modmail',
  slot: 'ticket',
  module: 'modmail',
  allowDMComponents: ['mm'],
  commands: [modmail],
  components: { mm: onComponent },

  register(client) {
    client.on(Events.MessageCreate, (message) => {
      handleMessage(client, message).catch((error) =>
        console.warn(`[modmail] ${message?.guildId ?? message?.author?.id ?? 'dm'}: ${error.message}`),
      );
    });

    // Auto close runs on a slow tick: the timestamps are all in the database, so a restart only
    // delays the next check.
    const timer = setInterval(() => {
      sweepAutoClose(client).catch((error) => console.warn(`[modmail] Auto close sweep failed: ${error.message}`));
    }, AUTO_CLOSE_SWEEP_MS);
    timer.unref?.();
  },
};
