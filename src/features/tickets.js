// Support tickets: multi-category panels, intake modals, staff claiming, SQLite transcripts, and CSAT ratings.
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  DiscordAPIError,
  EmbedBuilder,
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
import { sql } from '../db.js';
import { renderBotEmbed, trackBotEmbedMessage } from '../bot-embeds.js';
import { getGuild, patchGuild } from '../settings.js';
import { embed, note, ok, theme } from '../theme.js';
import { formatTranscriptText, recordRating, saveTranscript, serializeMessages } from '../ticket-store.js';
import { fill, formatDuration, memberVars, truncate, UserError } from '../util.js';

const MEMBER_ACCESS = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
const MEMBER_ACCESS_NAMES = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true };

const BUTTON_STYLES = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
};
const BUTTON_STYLE_HEX = {
  primary: '#5865f2',
  secondary: '#4e5058',
  success: '#248046',
  danger: '#da373c',
};

// Discord buttons only support four native styles. Pick the nearest one for a custom picked color.
export function buttonStyleForColor(color) {
  const match = /^#([0-9a-f]{6})$/i.exec(String(color ?? '').trim());
  if (!match) return null;
  const raw = match[1];
  const rgb = [0, 2, 4].map((offset) => Number.parseInt(raw.slice(offset, offset + 2), 16));
  let best = 'primary';
  let bestDistance = Infinity;
  for (const [name, hex] of Object.entries(BUTTON_STYLE_HEX)) {
    const target = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
    const distance = rgb.reduce((sum, value, index) => sum + (value - target[index]) ** 2, 0);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = name;
    }
  }
  return best;
}

const ticketFor = (channelId) => sql('SELECT * FROM tickets WHERE channel_id = ?').get(channelId);
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const PRIORITY_LABELS = { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' };

function parseTags(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((tag) => typeof tag === 'string' && tag) : [];
  } catch {
    return [];
  }
}

export function normalizeTicketTag(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9 _-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
}

function ticketEmbedFields(ticket, answers = parseAnswersJson(ticket.answers_json)) {
  const claimedBy = ticket.claimed_by;
  const priority = PRIORITIES.includes(ticket.priority) ? ticket.priority : 'normal';
  const tags = parseTags(ticket.tags_json);
  return [
    { name: 'Opened by', value: `<@${ticket.user_id}>`, inline: true },
    claimedBy
      ? { name: 'Claimed by', value: `<@${claimedBy}>`, inline: true }
      : { name: 'Status', value: 'Unclaimed', inline: true },
    { name: 'Priority', value: PRIORITY_LABELS[priority], inline: true },
    { name: 'Tags', value: tags.length ? tags.map((tag) => `\`${tag}\``).join(' ') : 'None', inline: true },
    ...answers.map((a) => ({
      name: truncate(a.question || 'Answer', 256),
      value: truncate(a.answer || '—', 1024),
      inline: false,
    })),
  ];
}

function ticketStaffIds(guild, ticket) {
  const ids = new Set();
  if (ticket?.claimed_by) ids.add(ticket.claimed_by);
  const roles = staffRolesFor(guild.id, ticket?.category_name ?? null);
  for (const member of guild.members?.cache?.values?.() ?? []) {
    if (member.user?.bot) continue;
    if (member.permissions?.has?.(P.ManageChannels) || member.permissions?.has?.(P.ManageGuild) || member.permissions?.has?.(P.Administrator)) {
      ids.add(member.id);
      continue;
    }
    if ([...roles].some((roleId) => member.roles?.cache?.has?.(roleId))) ids.add(member.id);
  }
  return ids;
}

export function computeFirstStaffResponse(ticket, rawMessages, staffIds) {
  const start = Number(ticket?.created_at) || 0;
  const list = [...(rawMessages ?? [])].sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0));
  for (const message of list) {
    const authorId = message.author?.id;
    if (!authorId || authorId === ticket.user_id || message.author?.bot) continue;
    const ts = Number(message.createdTimestamp);
    if (!Number.isFinite(ts) || ts < start) continue;
    if (authorId === ticket.claimed_by || staffIds?.has?.(authorId)) {
      return {
        ms: Math.max(0, ts - start),
        id: authorId,
        name: message.author?.username ?? message.author?.tag ?? authorId,
      };
    }
  }
  return { ms: null, id: null, name: null };
}

function ticketOrThrow(interaction) {
  const ticket = ticketFor(interaction.channelId);
  if (!ticket) throw new UserError('Use this inside a ticket channel.');
  return ticket;
}

function parseAnswersJson(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function staffRolesFor(guildId, categoryName = null) {
  const settings = getGuild(guildId).tickets;
  const roles = new Set(settings.supportRoles ?? []);
  if (categoryName) {
    for (const panel of settings.panels ?? []) {
      for (const type of panel.types ?? []) {
        if (type.label === categoryName) {
          for (const roleId of type.supportRoles ?? []) roles.add(roleId);
        }
      }
    }
  }
  return roles;
}

function isStaff(member, ticket = null) {
  if (!member) return false;
  if (member.permissions?.has?.(P.ManageChannels)) return true;
  const roles = staffRolesFor(member.guild.id, ticket?.category_name ?? null);
  return Boolean(member.roles?.cache?.some?.((r) => roles.has(r.id)));
}

function button(id, label, slot, style, t) {
  const btn = new ButtonBuilder().setCustomId(`ticket:${id}`).setLabel(label).setStyle(style);
  const emoji = t.e(slot);
  if (emoji) btn.setEmoji(emoji);
  return btn;
}

function ticketControlsRow(t, claimedBy) {
  return new ActionRowBuilder().addComponents(
    claimedBy
      ? button('unclaim', 'Unclaim', 'unlock', ButtonStyle.Secondary, t)
      : button('claim', 'Claim', 'user', ButtonStyle.Secondary, t),
    button('close', 'Close ticket', 'lock', ButtonStyle.Danger, t),
  );
}

function slugify(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function rawEmbedData(item) {
  if (!item) return null;
  if (typeof item.toJSON === 'function') return item.toJSON();
  return item.data ?? item;
}

// Builds the embed and interactive component row (buttons or select dropdown) for a ticket panel.
export function buildPanelPayload(guildId, panel, panelIndex = 0) {
  if (!panel || typeof panel !== 'object') {
    throw new UserError('Ticket panel configuration is missing.');
  }
  if (!Number.isInteger(panelIndex) || panelIndex < 0) {
    throw new UserError('Invalid ticket panel index.');
  }
  const types = Array.isArray(panel.types) ? panel.types.slice(0, 5) : [];
  if (!types.length) {
    throw new UserError('Add at least one ticket category to the panel.');
  }
  for (const type of types) {
    if (!type?.label || !String(type.label).trim()) {
      throw new UserError('Every ticket category needs a label.');
    }
  }

  const t = theme(guildId);
  const titleText = String(panel.title || 'Need help?').trim();
  const descriptionText = String(
    panel.description || 'Pick a category below to open a private ticket with our team.',
  ).trim();

  const style = panel.style === 'select' ? 'select' : 'buttons';
  const fields = style === 'buttons'
    ? types
        .filter((type) => type.description && String(type.description).trim())
        .map((type) => ({
          name: truncate(`${type.emoji ? `${type.emoji} ` : ''}${String(type.label).trim()}`, 256),
          value: truncate(String(type.description).trim(), 1024),
          inline: true,
        }))
    : undefined;

  const customPanel = renderBotEmbed(guildId, 'tickets.panel', {
    title: titleText,
    description: descriptionText,
    server: '',
  });
  const panelEmbed = customPanel?.embed ?? embed(t, {
    title: truncate(`${t.e('ticket')} ${titleText}`, 256),
    text: descriptionText ? truncate(descriptionText, 4096) : undefined,
    fields: fields?.length ? fields : undefined,
    footer: true,
  });

  let row;
  if (style === 'select') {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(`ticket:select:${panelIndex}`)
      .setPlaceholder('Choose a ticket category…')
      .addOptions(
        types.map((type, typeIndex) => {
          const opt = new StringSelectMenuOptionBuilder()
            .setLabel(String(type.label).trim().slice(0, 100))
            .setValue(String(typeIndex));
          if (type.description && String(type.description).trim()) {
            opt.setDescription(String(type.description).trim().slice(0, 100));
          }
          if (type.emoji && String(type.emoji).trim()) {
            opt.setEmoji(String(type.emoji).trim());
          }
          return opt;
        }),
      );
    row = new ActionRowBuilder().addComponents(menu);
  } else {
    const buttons = types.map((type, typeIndex) => {
      const styleName = type.color ? (buttonStyleForColor(type.color) ?? type.buttonStyle) : type.buttonStyle;
      const btn = new ButtonBuilder()
        .setCustomId(`ticket:open:${panelIndex}:${typeIndex}`)
        .setLabel(String(type.label).trim().slice(0, 80))
        .setStyle(BUTTON_STYLES[styleName] ?? ButtonStyle.Primary);
      if (type.emoji && String(type.emoji).trim()) {
        btn.setEmoji(String(type.emoji).trim());
      }
      return btn;
    });
    row = new ActionRowBuilder().addComponents(buttons);
  }

  return { embeds: [panelEmbed], components: [row] };
}

// Posts a ticket panel or edits its existing message in place. Returns the message ID.
export async function publishTicketPanel(guild, panel, panelIndex = 0) {
  if (!panel?.channel) throw new UserError('Pick a text channel for this ticket panel.');
  const channel = guild.channels.cache.get(panel.channel);
  if (!channel?.isTextBased()) throw new UserError('Pick a text channel for this ticket panel.');

  const payload = buildPanelPayload(guild.id, panel, panelIndex);

  try {
    if (panel.messageId) {
      const existing = await channel.messages.fetch(panel.messageId).catch(() => null);
      if (existing) return (await existing.edit(payload)).id;
    }
    return (await channel.send(payload)).id;
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === 50035) {
      throw new UserError('One of the category emojis is not a valid emoji.');
    }
    if (error instanceof DiscordAPIError && error.code === 50013) {
      throw new UserError(`I can't post in #${channel.name}. Check my permissions there.`);
    }
    throw error;
  }
}

// Builds the intake modal shown before creating a ticket when a category defines questions.
export function buildIntakeModal(panelIndex, typeIndex, typeCfg) {
  const questions = Array.isArray(typeCfg?.questions) ? typeCfg.questions.slice(0, 5) : [];
  if (!questions.length) {
    throw new UserError('This ticket category has no intake questions.');
  }

  const label = String(typeCfg?.label || 'Ticket').trim();
  const modal = new ModalBuilder()
    .setCustomId(`ticket:modal:${panelIndex}:${typeIndex}`)
    .setTitle(truncate(`${label} — Details`, 45));

  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    const input = new TextInputBuilder()
      .setCustomId(`q:${i}`)
      .setLabel(truncate(String(q.label || `Question ${i + 1}`).trim(), 45))
      .setStyle(q.long ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setRequired(q.required !== false)
      .setMaxLength(q.long ? 1000 : 250);
    if (q.placeholder && String(q.placeholder).trim()) {
      input.setPlaceholder(truncate(String(q.placeholder).trim(), 100));
    }
    modal.addComponents(new ActionRowBuilder().addComponents(input));
  }

  return modal;
}

function resolvePanelType(guildId, panelIndex, typeIndex) {
  if (!Number.isInteger(panelIndex) || !Number.isInteger(typeIndex) || panelIndex < 0 || typeIndex < 0) {
    throw new UserError('This ticket panel is out of date. Ask an admin to publish it again.');
  }
  const panels = getGuild(guildId).tickets.panels ?? [];
  const type = panels[panelIndex]?.types?.[typeIndex];
  if (!type) {
    throw new UserError('This ticket panel is out of date. Ask an admin to publish it again.');
  }
  return type;
}

function checkOpenLimit(guild, user, settings) {
  const live = sql('SELECT channel_id FROM tickets WHERE guild_id = ? AND user_id = ?')
    .all(guild.id, user.id)
    .filter((row) => guild.channels.cache.has(row.channel_id));
  if (live.length >= settings.limit) {
    const links = live.map((row) => `<#${row.channel_id}>`).join(', ');
    throw new UserError(
      settings.limit === 1
        ? `You already have an open ticket: ${links}`
        : `You already have the maximum of ${settings.limit} open tickets: ${links}`,
    );
  }
}

async function createTicketChannel(interaction, { type = null, answers = [] } = {}) {
  const { guild, user } = interaction;
  const settings = getGuild(guild.id).tickets;
  checkOpenLimit(guild, user, settings);

  if (!interaction.deferred && !interaction.replied) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }

  const categoryName = type?.label?.trim() || null;
  const categoryId = type?.category || settings.category;
  const category = categoryId ? guild.channels.cache.get(categoryId) : null;
  const rawSupportRoles = type?.supportRoles?.length ? type.supportRoles : settings.supportRoles;
  const supportRoles = rawSupportRoles.filter((id) => guild.roles.cache.has(id));
  const openingTemplate = type?.message?.trim() ? type.message : settings.message;

  const prefix = categoryName ? slugify(categoryName).slice(0, 30) || 'ticket' : 'ticket';
  const userSlug = slugify(user.username).slice(0, 40) || user.id.slice(-6);
  const channelName = `${prefix}-${userSlug}`.slice(0, 90);

  const channel = await guild.channels.create({
    name: channelName,
    type: ChannelType.GuildText,
    parent: category?.type === ChannelType.GuildCategory ? category.id : null,
    topic: categoryName
      ? `${categoryName} ticket for ${user.username} (${user.id})`
      : `Ticket for ${user.username} (${user.id})`,
    permissionOverwrites: [
      { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
      { id: user.id, allow: MEMBER_ACCESS },
      ...supportRoles.map((id) => ({ id, allow: MEMBER_ACCESS })),
      { id: guild.members.me.id, allow: [...MEMBER_ACCESS, P.ManageChannels] },
    ],
  });

  const cleanAnswers = Array.isArray(answers)
    ? answers.map((a) => ({ question: String(a.question ?? ''), answer: String(a.answer ?? '') }))
    : [];
  const answersJson = cleanAnswers.length ? JSON.stringify(cleanAnswers) : null;

  const now = Date.now();
  sql(
    `INSERT INTO tickets (channel_id, guild_id, user_id, created_at, category_name, claimed_by, answers_json, panel_message_id, priority, tags_json, last_activity_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, 'normal', '[]', ?)`,
  ).run(channel.id, guild.id, user.id, now, categoryName, answersJson, now);

  const ticket = ticketFor(channel.id);
  const t = theme(guild.id);
  const member = interaction.member ?? { id: user.id, user, displayName: user.username, guild };
  const fields = ticketEmbedFields(ticket, cleanAnswers);

  const openingMessage = await channel.send({
    content: [`${user}`, ...supportRoles.map((id) => `<@&${id}>`)].join(' '),
    embeds: [
      embed(t, {
        color: /^#[0-9a-f]{6}$/i.test(type?.color ?? '') ? type.color : undefined,
        title: `${t.e('ticket')} ${categoryName ? `${categoryName} ticket` : 'Ticket'}`,
        text: fill(openingTemplate, memberVars(member)),
        fields,
      }),
    ],
    components: [ticketControlsRow(t, null)],
  });

  if (openingMessage?.id) {
    sql('UPDATE tickets SET panel_message_id = ? WHERE channel_id = ?').run(openingMessage.id, channel.id);
  }

  await ok(interaction, `Your ticket is open: ${channel}`, 'ticket');
}

async function handlePanelPick(interaction, panelIndex, typeIndex) {
  const type = resolvePanelType(interaction.guildId, panelIndex, typeIndex);
  const settings = getGuild(interaction.guildId).tickets;
  checkOpenLimit(interaction.guild, interaction.user, settings);

  if (type.questions?.length) {
    await interaction.showModal(buildIntakeModal(panelIndex, typeIndex, type));
    return;
  }
  await createTicketChannel(interaction, { type, answers: [] });
}

async function handleModalSubmit(interaction, panelIndex, typeIndex) {
  const type = resolvePanelType(interaction.guildId, panelIndex, typeIndex);
  const answers = (type.questions ?? []).map((q, i) => {
    let value = '';
    try {
      value = interaction.fields.getTextInputValue(`q:${i}`)?.trim() ?? '';
    } catch {
      value = '';
    }
    return { question: q.label, answer: value };
  });
  await createTicketChannel(interaction, { type, answers });
}

async function updateOpeningMessage(channel, ticket, claimedBy) {
  if (!ticket.panel_message_id || !channel?.messages?.fetch) return;
  const msg = await channel.messages.fetch(ticket.panel_message_id).catch(() => null);
  if (!msg?.edit) return;

  const fresh = ticketFor(ticket.channel_id) ?? ticket;
  const effective = { ...fresh, claimed_by: claimedBy === undefined ? fresh.claimed_by : claimedBy };
  const t = theme(ticket.guild_id);
  const existing = rawEmbedData(msg.embeds?.[0]);
  const fields = ticketEmbedFields(effective);

  let nextEmbed;
  if (existing) {
    nextEmbed = EmbedBuilder.from({ ...existing, fields });
  } else {
    nextEmbed = embed(t, {
      title: `${t.e('ticket')} ${effective.category_name ? `${effective.category_name} ticket` : 'Ticket'}`,
      fields,
    });
  }

  await msg.edit({ embeds: [nextEmbed], components: [ticketControlsRow(t, effective.claimed_by)] }).catch(() => {});
}

// Staff claims the current ticket. Respects guild claimLock setting.
export async function handleClaim(interaction) {
  const ticket = ticketOrThrow(interaction);
  if (!isStaff(interaction.member, ticket)) {
    throw new UserError('Only staff can claim a ticket.');
  }
  if (ticket.claimed_by === interaction.user.id) {
    throw new UserError('You have already claimed this ticket.');
  }
  const settings = getGuild(interaction.guildId).tickets;
  const isManager = Boolean(interaction.member?.permissions?.has?.(P.ManageChannels));
  if (ticket.claimed_by && settings.claimLock && !isManager) {
    throw new UserError(`This ticket is already claimed by <@${ticket.claimed_by}>.`);
  }

  sql('UPDATE tickets SET claimed_by = ?, last_activity_at = ? WHERE channel_id = ?').run(interaction.user.id, Date.now(), ticket.channel_id);
  await updateOpeningMessage(interaction.channel, ticket, interaction.user.id);
  await ok(interaction, `Ticket claimed by ${interaction.user}.`, 'user');
}

// Releases the current ticket claim. Respects claimLock (claimer or ManageChannels when locked).
export async function handleUnclaim(interaction) {
  const ticket = ticketOrThrow(interaction);
  if (!isStaff(interaction.member, ticket)) {
    throw new UserError('Only staff can unclaim a ticket.');
  }
  if (!ticket.claimed_by) {
    throw new UserError('This ticket is not currently claimed.');
  }
  const settings = getGuild(interaction.guildId).tickets;
  const isManager = Boolean(interaction.member?.permissions?.has?.(P.ManageChannels));
  if (ticket.claimed_by !== interaction.user.id && settings.claimLock && !isManager) {
    throw new UserError(`Only <@${ticket.claimed_by}> or someone with Manage Channels can unclaim this ticket.`);
  }

  sql('UPDATE tickets SET claimed_by = NULL, last_activity_at = ? WHERE channel_id = ?').run(Date.now(), ticket.channel_id);
  await updateOpeningMessage(interaction.channel, ticket, null);
  await ok(interaction, `Ticket unclaimed by ${interaction.user}.`, 'unlock');
}

// Handles DM (or in-server) CSAT rating button clicks: ticket:rate:<transcriptId>:<score>.
export async function handleRating(interaction, transcriptId, score) {
  const result = recordRating(transcriptId, interaction.user.id, score);
  const t = theme(result.guildId);
  const thanks = embed(t, {
    tone: 'success',
    title: `${t.e('star')} Feedback recorded`,
    text: `Thanks for rating your support **${result.rating}/5** ⭐`,
    footer: true,
  });
  await interaction.update({ embeds: [thanks], components: [] });
}

function checkCanClose(interaction) {
  const ticket = ticketOrThrow(interaction);
  if (ticket.user_id !== interaction.user.id && !isStaff(interaction.member, ticket)) {
    throw new UserError('Only the person who opened the ticket or staff can close it.');
  }
  return ticket;
}

async function askToClose(interaction) {
  checkCanClose(interaction);
  const t = theme(interaction.guildId);
  await interaction.reply({
    embeds: [note(t, 'warning', 'Close this ticket? The channel will be deleted and a transcript will be saved.', 'warning')],
    components: [new ActionRowBuilder().addComponents(
      button('confirm', 'Close', 'lock', ButtonStyle.Danger, t),
      button('cancel', 'Keep open', 'unlock', ButtonStyle.Secondary, t),
    )],
    flags: MessageFlags.Ephemeral,
  });
}

// Fetches up to 500 messages from a ticket channel, oldest first.
async function fetchTicketMessages(channel) {
  const collected = [];
  let before;
  for (let page = 0; page < 5; page += 1) {
    const batch = await channel.messages.fetch({ limit: 100, before });
    if (!batch?.size) break;
    collected.push(...batch.values());
    before = typeof batch.last === 'function' ? batch.last()?.id : collected.at(-1)?.id;
    if (batch.size < 100) break;
  }
  return collected.reverse();
}

async function resolveUserAndTarget(guild, client, userId) {
  if (!userId) return { name: null, dmTarget: null };
  let member = guild.members?.cache?.get?.(userId) ?? null;
  if (!member && typeof guild.members?.fetch === 'function') {
    member = await guild.members.fetch(userId).catch(() => null);
  }
  if (member) {
    return {
      name: member.user?.username ?? member.displayName ?? userId,
      dmTarget: member.user ?? member,
    };
  }
  let user = client?.users?.cache?.get?.(userId) ?? null;
  if (!user && typeof client?.users?.fetch === 'function') {
    user = await client.users.fetch(userId).catch(() => null);
  }
  return {
    name: user?.username ?? userId,
    dmTarget: user ?? null,
  };
}

async function closeTicket(interaction) {
  const ticket = checkCanClose(interaction);
  const { guild, channel, client } = interaction;
  const settings = getGuild(guild.id).tickets;
  const t = theme(guild.id);
  await interaction.update({ embeds: [note(t, 'loading', 'Closing the ticket…')], components: [] });

  const rawMessages = await fetchTicketMessages(channel).catch(() => []);
  const serialized = serializeMessages(rawMessages);
  const closedAt = Date.now();
  const answers = parseAnswersJson(ticket.answers_json);
  const firstResponse = computeFirstStaffResponse(ticket, rawMessages, ticketStaffIds(guild, ticket));

  const opener = await resolveUserAndTarget(guild, client, ticket.user_id);
  const claimer = ticket.claimed_by ? await resolveUserAndTarget(guild, client, ticket.claimed_by) : { name: null };

  const saved = saveTranscript({
    guildId: guild.id,
    channelId: channel.id,
    channelName: channel.name,
    categoryName: ticket.category_name ?? null,
    userId: ticket.user_id,
    username: opener.name || ticket.user_id,
    claimedBy: ticket.claimed_by ?? null,
    claimedByName: claimer.name,
    closedBy: interaction.user.id,
    closedByName: interaction.user.username,
    openedAt: ticket.created_at,
    closedAt,
    priority: PRIORITIES.includes(ticket.priority) ? ticket.priority : 'normal',
    tags: parseTags(ticket.tags_json),
    firstResponseMs: firstResponse.ms,
    firstResponseBy: firstResponse.id,
    firstResponderName: firstResponse.name,
    answers,
    messages: serialized,
  });

  const log = settings.logChannel ? guild.channels.cache.get(settings.logChannel) : null;
  if (log?.isTextBased?.()) {
    const text = formatTranscriptText(saved);
    const fields = [
      { name: 'Opened by', value: `<@${ticket.user_id}>`, inline: true },
      ...(ticket.category_name ? [{ name: 'Category', value: ticket.category_name, inline: true }] : []),
      { name: 'Claimed by', value: ticket.claimed_by ? `<@${ticket.claimed_by}>` : 'Unclaimed', inline: true },
      { name: 'Priority', value: PRIORITY_LABELS[ticket.priority] ?? 'Normal', inline: true },
      { name: 'Closed by', value: `${interaction.user}`, inline: true },
      { name: 'Duration', value: formatDuration(Math.max(0, closedAt - ticket.created_at)), inline: true },
      { name: 'Messages', value: String(serialized.length), inline: true },
    ];
    // No dashboard link here: this message is seen by everyone in the log channel, and the
    // dashboard address stays private. The transcript is attached, and listed on the Tickets page.

    await log.send({
      embeds: [
        embed(t, {
          title: `${t.e('ticket')} Ticket closed · ${channel.name}`,
          fields,
        }).setTimestamp(closedAt),
      ],
      files: [new AttachmentBuilder(Buffer.from(text, 'utf8'), { name: `${channel.name}.txt` })],
      allowedMentions: { parse: [] },
    }).catch((error) => console.warn(`[tickets] Could not post transcript in ${guild.id}: ${error.message}`));
  }

  sql('DELETE FROM tickets WHERE channel_id = ?').run(channel.id);
  await channel.send({
    embeds: [note(t, 'lock', `Ticket closed by ${interaction.user}. This channel will be deleted in 5 seconds.`)],
  }).catch(() => {});

  const timer = setTimeout(() => channel.delete(`Ticket closed by ${interaction.user.username}`).catch(() => {}), 5_000);
  timer.unref?.();

  if (settings.ratings && opener.dmTarget?.send) {
    const ratingEmbed = embed(t, {
      title: `${t.e('star')} How was your support?`,
      text: [
        `Your${ticket.category_name ? ` **${ticket.category_name}**` : ''} ticket **#${channel.name}** in **${guild.name}** has been closed.`,
        'Tap a button below to rate your experience from 1 to 5.',
      ].join('\n'),
      footer: true,
    });
    const ratingRow = new ActionRowBuilder().addComponents(
      [1, 2, 3, 4, 5].map((n) =>
        new ButtonBuilder()
          .setCustomId(`ticket:rate:${saved.id}:${n}`)
          .setLabel(`⭐ ${n}`)
          .setStyle(ButtonStyle.Secondary),
      ),
    );
    await opener.dmTarget.send({ embeds: [ratingEmbed], components: [ratingRow] }).catch(() => {});
  }
}

async function autoCloseTicket(client, guild, channel, ticketRow, settings) {
  const ticket = ticketFor(channel.id) ?? ticketRow;
  const t = theme(guild.id);
  const rawMessages = await fetchTicketMessages(channel).catch(() => []);
  const serialized = serializeMessages(rawMessages);
  const closedAt = Date.now();
  const answers = parseAnswersJson(ticket.answers_json);
  const firstResponse = computeFirstStaffResponse(ticket, rawMessages, ticketStaffIds(guild, ticket));
  const opener = await resolveUserAndTarget(guild, client, ticket.user_id);
  const claimer = ticket.claimed_by ? await resolveUserAndTarget(guild, client, ticket.claimed_by) : { name: null };
  const hours = Number(settings.autoCloseHours) || 0;
  const saved = saveTranscript({
    guildId: guild.id,
    channelId: channel.id,
    channelName: channel.name,
    categoryName: ticket.category_name ?? null,
    userId: ticket.user_id,
    username: opener.name || ticket.user_id,
    claimedBy: ticket.claimed_by ?? null,
    claimedByName: claimer.name,
    closedBy: 'system',
    closedByName: `Auto-close (${hours}h inactivity)`,
    openedAt: ticket.created_at,
    closedAt,
    priority: PRIORITIES.includes(ticket.priority) ? ticket.priority : 'normal',
    tags: parseTags(ticket.tags_json),
    firstResponseMs: firstResponse.ms,
    firstResponseBy: firstResponse.id,
    firstResponderName: firstResponse.name,
    answers,
    messages: serialized,
  });
  const log = settings.logChannel ? guild.channels.cache.get(settings.logChannel) : null;
  if (log?.isTextBased?.()) {
    const text = formatTranscriptText(saved);
    const fields = [
      { name: 'Opened by', value: `<@${ticket.user_id}>`, inline: true },
      ...(ticket.category_name ? [{ name: 'Category', value: ticket.category_name, inline: true }] : []),
      { name: 'Claimed by', value: ticket.claimed_by ? `<@${ticket.claimed_by}>` : 'Unclaimed', inline: true },
      { name: 'Priority', value: PRIORITY_LABELS[ticket.priority] ?? 'Normal', inline: true },
      { name: 'Closed by', value: `Auto-close (${hours}h inactivity)`, inline: true },
      { name: 'Duration', value: formatDuration(Math.max(0, closedAt - ticket.created_at)), inline: true },
      { name: 'Messages', value: String(serialized.length), inline: true },
    ];
    await log.send({
      embeds: [
        embed(t, { title: `${t.e('ticket')} Ticket auto-closed · ${channel.name}`, fields }).setTimestamp(closedAt),
      ],
      files: [new AttachmentBuilder(Buffer.from(text, 'utf8'), { name: `${channel.name}.txt` })],
      allowedMentions: { parse: [] },
    }).catch((error) => console.warn(`[tickets] Could not post auto-close transcript in ${guild.id}: ${error.message}`));
  }
  sql('DELETE FROM tickets WHERE channel_id = ?').run(channel.id);
  await channel.send({
    embeds: [note(t, 'lock', `Ticket auto-closed after ${hours} hours of inactivity. This channel will be deleted in 5 seconds.`)],
  }).catch(() => {});
  const timer = setTimeout(() => channel.delete(`Ticket auto-closed after ${hours}h of inactivity`).catch(() => {}), 5_000);
  timer.unref?.();
  if (opener.dmTarget?.send) {
    await opener.dmTarget.send({
      content: `Your ticket **#${channel.name}** in **${guild.name}** was closed automatically after ${hours} hours of inactivity.`,
      allowedMentions: { parse: [] },
    }).catch(() => {});
  }
}

export async function sweepInactiveTickets(client, now = Date.now()) {
  let closed = 0;
  for (const guild of client.guilds?.cache?.values?.() ?? []) {
    const s = getGuild(guild.id);
    if (!s.modules.tickets || !s.tickets.autoCloseHours) continue;
    const rows = sql('SELECT * FROM tickets WHERE guild_id = ?').all(guild.id);
    for (const row of rows) {
      const last = Number(row.last_activity_at ?? row.created_at ?? 0);
      if (!last || now - last < s.tickets.autoCloseHours * 3_600_000) continue;
      const channel = guild.channels?.cache?.get?.(row.channel_id);
      if (!channel) {
        sql('DELETE FROM tickets WHERE channel_id = ?').run(row.channel_id);
        continue;
      }
      await autoCloseTicket(client, guild, channel, row, s.tickets).then(() => { closed += 1; }).catch((error) => {
        console.warn(`[tickets] Auto-close failed in ${guild.id}: ${error.message}`);
      });
    }
  }
  return closed;
}

function findSavedPanel(panels, query) {
  const trimmed = String(query ?? '').trim();
  if (!trimmed || !panels.length) return null;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (panels[num]) return { panel: panels[num], index: num };
    if (num >= 1 && panels[num - 1]) return { panel: panels[num - 1], index: num - 1 };
    return null;
  }
  const lower = trimmed.toLowerCase();
  const exactIdx = panels.findIndex((p) => String(p.title ?? '').trim().toLowerCase() === lower);
  if (exactIdx >= 0) return { panel: panels[exactIdx], index: exactIdx };
  const partialIdx = panels.findIndex((p) => String(p.title ?? '').toLowerCase().includes(lower));
  if (partialIdx >= 0) return { panel: panels[partialIdx], index: partialIdx };
  return null;
}

const ticket = {
  data: new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('Support tickets')
    .addSubcommand((s) => s.setName('panel').setDescription('Post a ticket panel or publish a saved dashboard panel')
      .addChannelOption((o) => o.setName('channel').setDescription('Where to post it (default: here)').addChannelTypes(ChannelType.GuildText))
      .addStringOption((o) => o.setName('title').setDescription('Panel title').setMaxLength(256))
      .addStringOption((o) => o.setName('text').setDescription('Panel text').setMaxLength(2000))
      .addStringOption((o) => o.setName('panel').setDescription('Saved dashboard panel index or title').setMaxLength(256)))
    .addSubcommand((s) => s.setName('close').setDescription('Close this ticket'))
    .addSubcommand((s) => s.setName('claim').setDescription('Claim this ticket as staff'))
    .addSubcommand((s) => s.setName('unclaim').setDescription('Release your claim on this ticket'))
    .addSubcommand((s) => s.setName('tag').setDescription('Add or remove a tag on this ticket')
      .addStringOption((o) => o.setName('tag').setDescription('Tag name (click again to remove)').setRequired(true).setMaxLength(24)))
    .addSubcommand((s) => s.setName('priority').setDescription('Set this ticket priority')
      .addStringOption((o) => o.setName('level').setDescription('Priority level').setRequired(true).addChoices(
        { name: 'Low', value: 'low' }, { name: 'Normal', value: 'normal' }, { name: 'High', value: 'high' }, { name: 'Urgent', value: 'urgent' },
      )))
    .addSubcommand((s) => s.setName('reply').setDescription('Send a saved reply in this ticket')
      .addStringOption((o) => o.setName('name').setDescription('Saved reply name').setRequired(true).setMaxLength(60)))
    .addSubcommand((s) => s.setName('add').setDescription('Add someone to this ticket')
      .addUserOption((o) => o.setName('user').setDescription('Who to add').setRequired(true)))
    .addSubcommand((s) => s.setName('remove').setDescription('Remove someone from this ticket')
      .addUserOption((o) => o.setName('user').setDescription('Who to remove').setRequired(true))),
  async run(interaction) {
    const sub = interaction.options.getSubcommand();
    const t = theme(interaction.guildId);

    if (sub === 'panel') {
      if (!interaction.memberPermissions.has(P.ManageGuild)) {
        throw new UserError('You need the Manage Server permission to post a ticket panel.');
      }
      const panelQuery = interaction.options.getString('panel');
      if (panelQuery) {
        const panels = getGuild(interaction.guildId).tickets.panels ?? [];
        const match = findSavedPanel(panels, panelQuery);
        if (!match) {
          throw new UserError('No saved ticket panel matched that index or title.');
        }
        const overrideChannel = interaction.options.getChannel('channel');
        const targetChannelId = overrideChannel?.id ?? match.panel.channel ?? interaction.channelId;
        const messageId = await publishTicketPanel(
          interaction.guild,
          { ...match.panel, channel: targetChannelId },
          match.index,
        );
        const nextPanels = panels.map((p, i) =>
          (i === match.index ? { ...p, channel: targetChannelId, messageId } : p),
        );
        patchGuild(interaction.guildId, { tickets: { panels: nextPanels } });
        await ok(interaction, `Ticket panel posted in <#${targetChannelId}>.`, 'ticket');
        return;
      }

      const channel = interaction.options.getChannel('channel') ?? interaction.channel;
      await channel.send({
        embeds: [embed(t, {
          title: `${t.e('ticket')} ${interaction.options.getString('title') ?? 'Need help?'}`,
          text: interaction.options.getString('text') ?? 'Click the button below to open a private ticket with the team.',
          footer: true,
        })],
        components: [new ActionRowBuilder().addComponents(button('open', 'Open ticket', 'ticket', ButtonStyle.Primary, t))],
      });
      await ok(interaction, `Ticket panel posted in ${channel}.`, 'ticket');
      return;
    }

    if (sub === 'close') {
      await askToClose(interaction);
      return;
    }
    if (sub === 'claim') {
      await handleClaim(interaction);
      return;
    }
    if (sub === 'unclaim') {
      await handleUnclaim(interaction);
      return;
    }

    const record = ticketOrThrow(interaction);
    if (!isStaff(interaction.member, record)) throw new UserError('Only staff can change who is in a ticket.');

    if (sub === 'tag') {
      const tag = normalizeTicketTag(interaction.options.getString('tag', true));
      if (!tag) throw new UserError('Use letters, numbers, spaces, dashes or underscores for a tag.');
      const current = parseTags(record.tags_json);
      let next;
      if (current.includes(tag)) next = current.filter((item) => item !== tag);
      else {
        if (current.length >= 10) throw new UserError('A ticket can have up to 10 tags.');
        next = [...current, tag];
      }
      sql('UPDATE tickets SET tags_json = ?, last_activity_at = ? WHERE channel_id = ?').run(JSON.stringify(next), Date.now(), record.channel_id);
      await updateOpeningMessage(interaction.channel, record, record.claimed_by);
      await ok(interaction, next.includes(tag) ? `Added tag \`${tag}\`.` : `Removed tag \`${tag}\`.`, 'ticket');
      return;
    }

    if (sub === 'priority') {
      const level = interaction.options.getString('level', true);
      if (!PRIORITIES.includes(level)) throw new UserError('Pick a valid priority.');
      sql('UPDATE tickets SET priority = ?, last_activity_at = ? WHERE channel_id = ?').run(level, Date.now(), record.channel_id);
      await updateOpeningMessage(interaction.channel, record, record.claimed_by);
      await ok(interaction, `Ticket priority is now **${PRIORITY_LABELS[level]}**.`, 'warning');
      return;
    }

    if (sub === 'reply') {
      const wanted = interaction.options.getString('name', true).trim().toLowerCase();
      const replies = getGuild(interaction.guildId).tickets.savedReplies ?? [];
      const reply = replies.find((item) => String(item.name ?? '').trim().toLowerCase() === wanted);
      if (!reply) {
        const names = replies.map((item) => item.name).slice(0, 10).join(', ');
        throw new UserError(`No saved reply named "${interaction.options.getString('name', true).trim()}".${names ? ` Saved replies: ${names}` : ' Add saved replies on the Tickets dashboard page.'}`);
      }
      const member = interaction.member ?? { id: record.user_id, user: interaction.user, displayName: interaction.user.username, guild: interaction.guild };
      const vars = {
        ...memberVars(member),
        user: `<@${record.user_id}>`,
        channel: `<#${interaction.channelId}>`,
        ticket: interaction.channel?.name ?? 'ticket',
        server: interaction.guild.name,
      };
      const content = fill(reply.text, vars).slice(0, 2000);
      await interaction.channel.send({
        content,
        allowedMentions: { parse: [], users: [record.user_id] },
      });
      sql('UPDATE tickets SET last_activity_at = ? WHERE channel_id = ?').run(Date.now(), record.channel_id);
      await ok(interaction, `Sent saved reply **${reply.name}**.`, 'message-square');
      return;
    }

    const user = interaction.options.getUser('user', true);
    if (sub === 'add') {
      await interaction.channel.permissionOverwrites.edit(user.id, MEMBER_ACCESS_NAMES);
      await ok(interaction, `Added ${user} to this ticket.`, 'join');
      return;
    }
    if (user.id === record.user_id) throw new UserError("You can't remove the person who opened the ticket.");
    await interaction.channel.permissionOverwrites.delete(user.id);
    await ok(interaction, `Removed ${user} from this ticket.`, 'leave');
  },
};

async function onComponent(interaction, args) {
  const [action, arg1, arg2] = args;
  if (action === 'rate') {
    await handleRating(interaction, arg1, arg2);
    return;
  }
  if (!interaction.guildId || !interaction.guild) return;

  if (action === 'open') {
    if (arg1 !== undefined && arg2 !== undefined) {
      await handlePanelPick(interaction, Number(arg1), Number(arg2));
    } else {
      await createTicketChannel(interaction);
    }
  } else if (action === 'select') {
    const selected = interaction.values?.[0];
    if (selected === undefined) throw new UserError('Pick a ticket category.');
    await handlePanelPick(interaction, Number(arg1), Number(selected));
  } else if (action === 'modal') {
    await handleModalSubmit(interaction, Number(arg1), Number(arg2));
  } else if (action === 'claim') {
    await handleClaim(interaction);
  } else if (action === 'unclaim') {
    await handleUnclaim(interaction);
  } else if (action === 'close') {
    await askToClose(interaction);
  } else if (action === 'confirm') {
    await closeTicket(interaction);
  } else if (action === 'cancel') {
    await interaction.update({
      embeds: [note(theme(interaction.guildId), 'unlock', 'The ticket stays open.')],
      components: [],
    });
  }
}

export default {
  name: 'Tickets',
  slot: 'ticket',
  module: 'tickets',
  allowDMComponents: ['ticket'],
  commands: [ticket],
  components: { ticket: onComponent },

  register(client) {
    client.on(Events.ChannelDelete, (channel) => sql('DELETE FROM tickets WHERE channel_id = ?').run(channel.id));
    client.on(Events.MessageCreate, (message) => {
      if (!message?.channelId || message.author?.bot) return;
      try {
        if (ticketFor(message.channelId)) {
          sql('UPDATE tickets SET last_activity_at = ? WHERE channel_id = ?').run(Date.now(), message.channelId);
        }
      } catch {
        // ignore ticket lookup errors
      }
    });
    client.once(Events.ClientReady, () => {
      const sweep = () => sweepInactiveTickets(client).catch((error) => console.warn(`[tickets] Auto-close sweep failed: ${error.message}`));
      const timer = setInterval(sweep, 5 * 60_000);
      timer.unref?.();
      const first = setTimeout(sweep, 20_000);
      first.unref?.();
    });
  },
};
