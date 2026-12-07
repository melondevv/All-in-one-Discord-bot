// Ban appeals: /appeal setup and status, the staff review card and its approve/deny buttons.
// Every rule lives in src/appeals.js; this module only draws the Discord side and calls it.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import {
  OPEN_STATUSES,
  STATUS_LABELS,
  STATUS_SLOTS,
  STATUS_TONES,
  appealCooldown,
  canReviewAppeal,
  getAppeal,
  getAppealsConfig,
  listAppeals,
  reviewAppeal,
  saveAppealsConfig,
} from '../appeals.js';
import { kv, sql } from '../db.js';
import { onEvent } from '../event-bus.js';
import { moduleOn } from '../settings.js';
import { embed, note, reply, theme } from '../theme.js';
import { ID_RE, truncate, UserError } from '../util.js';

// Where the review card for an appeal was posted, so a second click edits it instead of reposting.
const reviewKey = (guildId, appealId) => `appeals:review:${guildId}:${appealId}`;

const relative = (ms) => (ms ? `<t:${Math.floor(Number(ms) / 1000)}:R>` : '—');

const MODAL_ACTIONS = {
  approve: {
    decision: 'approved',
    title: 'Approve',
    label: 'Message to include (optional)',
    required: false,
  },
  deny: {
    decision: 'denied',
    title: 'Deny',
    label: 'Reason for the denial',
    required: true,
  },
  info: {
    decision: 'info_requested',
    title: 'Ask for info',
    label: 'What do you need from them?',
    required: true,
  },
};

// ---------------------------------------------------------------------------------------------
// The review card

export function buildAppealReviewPayload(guildId, appeal, config = getAppealsConfig(guildId)) {
  const t = theme(guildId);
  const status = appeal.status;
  const decided = !OPEN_STATUSES.includes(status);

  const fields = [
    { name: 'Appealer', value: `<@${appeal.userId}>`, inline: true },
    { name: 'Status', value: `${t.e(STATUS_SLOTS[status] ?? 'ban')} ${STATUS_LABELS[status] ?? status}`, inline: true },
    { name: 'Submitted', value: relative(appeal.createdAt), inline: true },
  ];
  if (appeal.caseId) fields.push({ name: 'Ban case', value: `#${appeal.caseId}`, inline: true });
  if (appeal.reviewedBy) fields.push({ name: 'Reviewed by', value: `<@${appeal.reviewedBy}>`, inline: true });
  if (appeal.decidedAt) fields.push({ name: 'Decided', value: relative(appeal.decidedAt), inline: true });
  if (appeal.form.reason) fields.push({ name: 'Their note', value: truncate(appeal.form.reason, 1024) });
  if (appeal.decisionReason) {
    fields.push({
      name: status === 'info_requested' ? 'Information requested' : 'Decision reason',
      value: truncate(appeal.decisionReason, 700),
    });
  }

  // The embed allows 25 fields but only 6000 characters in total, so the answers share a budget:
  // a long form must never make the card unsendable. Whatever does not fit stays in the dashboard.
  const ANSWER_BUDGET = 3600;
  let used = fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  const answers = appeal.form.answers ?? [];
  let shown = 0;
  for (const answer of answers) {
    if (shown >= 10) break;
    const name = truncate(answer.label || 'Answer', 200);
    const value = truncate(answer.answer || '—', 400);
    if (used + name.length + value.length > ANSWER_BUDGET) break;
    fields.push({ name, value });
    used += name.length + value.length;
    shown += 1;
  }
  if (answers.length > shown) {
    fields.push({
      name: 'Answers',
      value: `${answers.length - shown} more answer${answers.length - shown === 1 ? '' : 's'} are in the dashboard.`,
    });
  }

  const board = embed(t, {
    tone: STATUS_TONES[status] ?? 'primary',
    title: `${t.e('ban')} Ban appeal #${appeal.id}`,
    fields,
    footer: true,
  });

  const buttons = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`appeal:approve:${appeal.id}`)
      .setLabel('Approve and unban')
      .setStyle(ButtonStyle.Success)
      .setDisabled(decided),
    new ButtonBuilder()
      .setCustomId(`appeal:deny:${appeal.id}`)
      .setLabel('Deny')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(decided),
    new ButtonBuilder()
      .setCustomId(`appeal:info:${appeal.id}`)
      .setLabel('Ask for info')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(decided),
  );

  return {
    // Naming the staff roles is what makes the card reachable; the client only pings users and roles.
    content: config.staffRoleIds.length ? config.staffRoleIds.map((id) => `<@&${id}>`).join(' ') : '',
    embeds: [board],
    components: [buttons],
  };
}

// Posts the review card, or edits it when this appeal already has one. Works from a web submission
// as well as from /appeal, which is why it takes a guild and an appeal only.
export async function postAppealReviewEmbed(guild, appeal) {
  if (!guild?.id || !appeal?.id) return null;
  const config = getAppealsConfig(guild.id);
  if (!config.reviewChannelId) return null;

  const channel = guild.channels?.cache?.get?.(config.reviewChannelId)
    ?? await guild.channels?.fetch?.(config.reviewChannelId).catch(() => null);
  if (!channel?.isTextBased?.()) return null;

  const payload = buildAppealReviewPayload(guild.id, appeal, config);
  const stored = kv.get(reviewKey(guild.id, appeal.id));
  let message = null;
  if (stored?.messageId && stored.channelId === channel.id) {
    message = await channel.messages?.fetch?.(stored.messageId).catch(() => null) ?? null;
  }
  if (message) await message.edit(payload);
  else message = await channel.send(payload);

  kv.set(reviewKey(guild.id, appeal.id), { channelId: channel.id, messageId: message.id, at: Date.now() });
  if (appeal.channelId !== channel.id) {
    sql('UPDATE ban_appeals SET channel_id = ? WHERE guild_id = ? AND id = ?').run(channel.id, guild.id, appeal.id);
    appeal.channelId = channel.id;
  }
  return message;
}

// Edits a copy of the card that is not the message this interaction came from (old dashboards,
// reposted cards), so no stale buttons stay clickable.
async function syncOtherCopy(interaction, appeal) {
  const stored = kv.get(reviewKey(interaction.guildId, appeal.id));
  if (!stored?.messageId || stored.messageId === interaction.message?.id) return;
  const channel = interaction.guild.channels?.cache?.get?.(stored.channelId);
  const message = channel ? await channel.messages?.fetch?.(stored.messageId).catch(() => null) : null;
  await message?.edit(buildAppealReviewPayload(interaction.guildId, appeal)).catch(() => {});
}

// ---------------------------------------------------------------------------------------------
// /appeal setup

function parseRoleList(interaction, text) {
  const mentioned = [...String(text).matchAll(/<@&(\d{17,20})>/g)].map((match) => match[1]);
  const plain = String(text).split(/[\s,]+/).filter((part) => ID_RE.test(part));
  const ids = [...new Set([...mentioned, ...plain])];
  if (!ids.length) throw new UserError('Mention at least one role, or paste role IDs separated by commas.');
  for (const id of ids) {
    if (!interaction.guild.roles.cache.has(id)) throw new UserError(`The role ${id} is not in this server.`);
  }
  return ids;
}

function parseQuestions(text) {
  const labels = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 10);
  if (!labels.length) throw new UserError('Write one question per line, or leave the option empty to keep the current form.');
  return labels.map((label, index) => ({
    id: `q${index + 1}`,
    label: truncate(label, 200),
    required: true,
    maxLength: 1000,
  }));
}

function configEmbed(guildId, config) {
  const t = theme(guildId);
  const fields = [
    { name: 'Appeals', value: config.enabled ? 'Open' : 'Closed', inline: true },
    {
      name: 'Review channel',
      value: config.reviewChannelId ? `<#${config.reviewChannelId}>` : 'Not set',
      inline: true,
    },
    { name: 'Cooldown', value: config.cooldownDays ? `${config.cooldownDays} day(s) after a denial` : 'None', inline: true },
    {
      name: 'Staff roles',
      value: config.staffRoleIds.length
        ? config.staffRoleIds.map((id) => `<@&${id}>`).join(', ')
        : 'Ban Members and Manage Server only',
    },
    {
      name: 'Who may appeal',
      value: config.allowUnbanned ? 'Anyone, banned or not' : 'Banned members only',
      inline: true,
    },
    { name: 'Decision DMs', value: config.dmOnDecision ? 'On' : 'Off', inline: true },
    { name: 'Invite link', value: config.inviteUrl || 'Not set' },
    {
      name: `Form · ${config.questions.length} question(s)`,
      value: config.questions
        .map((question) => `• ${truncate(question.label, 200)}${question.required ? '' : ' (optional)'}`)
        .join('\n'),
    },
  ];
  if (config.enabled && !config.reviewChannelId) {
    fields.unshift({
      name: 'Heads up',
      value: 'Appeals are open but no review channel is set, so staff will not see new appeals.',
    });
  }
  return embed(t, { tone: 'success', title: `${t.e('settings')} Ban appeals`, fields, footer: true });
}

async function setupAppeals(interaction) {
  if (!interaction.memberPermissions?.has?.(P.ManageGuild)) {
    throw new UserError('Only members with Manage Server can set up appeals.');
  }

  const options = interaction.options;
  const patch = {};
  const enabled = options.getBoolean('enabled');
  if (enabled !== null) patch.enabled = enabled;

  const channel = options.getChannel('review_channel');
  if (channel) patch.reviewChannelId = channel.id;

  const staffRoles = options.getString('staff_roles');
  if (staffRoles !== null) patch.staffRoleIds = parseRoleList(interaction, staffRoles);

  const cooldown = options.getInteger('cooldown_days');
  if (cooldown !== null) patch.cooldownDays = cooldown;

  const allowUnbanned = options.getBoolean('allow_unbanned');
  if (allowUnbanned !== null) patch.allowUnbanned = allowUnbanned;

  const dmOnDecision = options.getBoolean('dm_on_decision');
  if (dmOnDecision !== null) patch.dmOnDecision = dmOnDecision;

  const inviteUrl = options.getString('invite_url');
  if (inviteUrl !== null) patch.inviteUrl = inviteUrl;

  const questions = options.getString('questions');
  if (questions !== null) patch.questions = parseQuestions(questions);

  if (Object.keys(patch).length) saveAppealsConfig(interaction.guildId, patch);
  const config = getAppealsConfig(interaction.guildId);
  await reply(interaction, { embeds: [configEmbed(interaction.guildId, config)], flags: MessageFlags.Ephemeral });
}

// ---------------------------------------------------------------------------------------------
// /appeal status

function statusEmbed(guildId, appeal) {
  const t = theme(guildId);
  const fields = [
    { name: 'Status', value: `${t.e(STATUS_SLOTS[appeal.status] ?? 'ban')} ${STATUS_LABELS[appeal.status] ?? appeal.status}` },
    { name: 'Submitted', value: relative(appeal.createdAt), inline: true },
  ];
  if (appeal.decidedAt) fields.push({ name: 'Decided', value: relative(appeal.decidedAt), inline: true });
  if (appeal.caseId) fields.push({ name: 'Ban case', value: `#${appeal.caseId}`, inline: true });
  if (appeal.decisionReason) {
    fields.push({
      name: appeal.status === 'info_requested' ? 'Information requested' : 'Reason',
      value: truncate(appeal.decisionReason, 1024),
    });
  }
  return embed(t, {
    tone: STATUS_TONES[appeal.status] ?? 'primary',
    title: `${t.e('ban')} Ban appeal #${appeal.id}`,
    fields,
    footer: true,
  });
}

async function showStatus(interaction) {
  const config = getAppealsConfig(interaction.guildId);
  const staff = canReviewAppeal(interaction.member, config);
  const idOption = interaction.options.getInteger('id');
  const userOption = interaction.options.getUser('user');
  const t = theme(interaction.guildId);

  if (idOption !== null) {
    const appeal = getAppeal(interaction.guildId, idOption);
    if (!appeal) throw new UserError(`There is no appeal #${idOption} in this server.`);
    if (appeal.userId !== interaction.user.id && !staff) throw new UserError('That appeal belongs to someone else.');
    await reply(interaction, { embeds: [statusEmbed(interaction.guildId, appeal)], flags: MessageFlags.Ephemeral });
    return;
  }

  const targetId = userOption?.id ?? interaction.user.id;
  if (userOption && userOption.id !== interaction.user.id && !staff) {
    throw new UserError('You can only check your own appeals.');
  }

  const appeals = listAppeals(interaction.guildId, { userId: targetId, limit: 5 });
  const cooldown = appealCooldown(interaction.guildId, targetId, config);
  const who = targetId === interaction.user.id ? 'You have' : `<@${targetId}> has`;

  if (!appeals.length) {
    const closed = !config.enabled ? ' Appeals are closed in this server right now.' : '';
    const wait = cooldown.active ? ` The next appeal can be sent ${relative(cooldown.until)}.` : '';
    await reply(interaction, {
      embeds: [note(t, 'case', `${who} no ban appeals here.${closed}${wait}`)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const lines = appeals.map((appeal) => {
    const label = STATUS_LABELS[appeal.status] ?? appeal.status;
    const slot = STATUS_SLOTS[appeal.status] ?? 'ban';
    return `${t.e(slot)} **#${appeal.id}** · ${label} · sent ${relative(appeal.createdAt)}`;
  });
  const wait = cooldown.active ? `\n\nYou can appeal again ${relative(cooldown.until)}.` : '';
  await reply(interaction, {
    embeds: [
      embed(t, {
        title: `${t.e('ban')} ${targetId === interaction.user.id ? 'Your appeals' : 'Appeals'}`,
        text: `${lines.join('\n')}${wait}`,
        footer: true,
      }),
    ],
    flags: MessageFlags.Ephemeral,
  });
}

// ---------------------------------------------------------------------------------------------
// The command

const appealCommand = {
  data: new SlashCommandBuilder()
    .setName('appeal')
    .setDescription('Ban appeals: set them up, or check one')
    .addSubcommand((sub) => sub
      .setName('setup')
      .setDescription('Set up ban appeals')
      .addBooleanOption((option) => option.setName('enabled').setDescription('Open or close appeals'))
      .addChannelOption((option) => option
        .setName('review_channel')
        .setDescription('Where staff review new appeals')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
      .addStringOption((option) => option
        .setName('staff_roles')
        .setDescription('Roles that may review appeals (mentions or IDs, comma separated)')
        .setMaxLength(1000))
      .addIntegerOption((option) => option
        .setName('cooldown_days')
        .setDescription('Days to wait after a denied appeal')
        .setMinValue(0)
        .setMaxValue(365))
      .addBooleanOption((option) => option
        .setName('allow_unbanned')
        .setDescription('Let members who are not banned send an appeal too'))
      .addBooleanOption((option) => option
        .setName('dm_on_decision')
        .setDescription('DM the person when their appeal is decided'))
      .addStringOption((option) => option
        .setName('invite_url')
        .setDescription('Invite link included when an appeal is approved')
        .setMaxLength(500))
      .addStringOption((option) => option
        .setName('questions')
        .setDescription('Replace the form: one question per line')
        .setMaxLength(2000)))
    .addSubcommand((sub) => sub
      .setName('status')
      .setDescription('Check the status of a ban appeal')
      .addIntegerOption((option) => option
        .setName('id')
        .setDescription('The appeal number')
        .setMinValue(1))
      .addUserOption((option) => option.setName('user').setDescription('Whose appeals to show (staff only)'))),
  async run(interaction) {
    const sub = interaction.options.getSubcommand();
    if (sub === 'setup') {
      await setupAppeals(interaction);
      return;
    }
    if (sub === 'status') {
      await showStatus(interaction);
      return;
    }
    throw new UserError('That appeal command is not supported.');
  },
};

// ---------------------------------------------------------------------------------------------
// Review buttons and their modals

async function handleModal(interaction, action, rawId) {
  const detail = MODAL_ACTIONS[action];
  if (!detail) return;
  const config = getAppealsConfig(interaction.guildId);
  if (!canReviewAppeal(interaction.member, config)) throw new UserError('Only staff can review appeals.');

  let reason = '';
  try {
    reason = interaction.fields.getTextInputValue('reason')?.trim() ?? '';
  } catch {
    reason = '';
  }
  if (detail.required && !reason) throw new UserError(detail.label);

  const result = await reviewAppeal(interaction.guild, rawId, interaction.user, {
    decision: detail.decision,
    reason,
    unban: detail.decision === 'approved',
  });

  // The click that opened the modal came from the review card, so update that card in place.
  const payload = buildAppealReviewPayload(interaction.guildId, result.appeal);
  let updated = false;
  try {
    await interaction.update(payload);
    updated = true;
  } catch {
    updated = false;
  }
  if (!updated) {
    const t = theme(interaction.guildId);
    await reply(interaction, {
      embeds: [note(t, 'success', `Appeal #${result.appeal.id} is now **${STATUS_LABELS[result.appeal.status] ?? result.appeal.status}**.`, 'success')],
      flags: MessageFlags.Ephemeral,
    });
  }

  await syncOtherCopy(interaction, result.appeal);
  if (result.alreadyUnbanned) {
    const t = theme(interaction.guildId);
    await reply(interaction, {
      embeds: [note(t, 'info', 'They were already unbanned, so only the appeal and its case were recorded.')],
      flags: MessageFlags.Ephemeral,
    }).catch(() => {});
  }
}

async function onComponent(interaction, args) {
  const [action, rawId] = args;
  if (!interaction.inGuild()) throw new UserError('Ban appeals only work inside a server.');
  if (action === 'modal') {
    await handleModal(interaction, rawId, args[2]);
    return;
  }

  const detail = MODAL_ACTIONS[action];
  if (!detail) return;

  const config = getAppealsConfig(interaction.guildId);
  if (!canReviewAppeal(interaction.member, config)) throw new UserError('Only staff can review appeals.');
  const appeal = getAppeal(interaction.guildId, rawId);
  if (!appeal) throw new UserError('That appeal no longer exists.');
  if (!OPEN_STATUSES.includes(appeal.status)) throw new UserError(`Appeal #${appeal.id} is already decided.`);

  const modal = new ModalBuilder()
    .setCustomId(`appeal:modal:${action}:${appeal.id}`)
    .setTitle(truncate(`Appeal #${appeal.id} · ${detail.title}`, 45))
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('reason')
          .setLabel(truncate(detail.label, 45))
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(detail.required)
          .setMaxLength(1000),
      ),
    );
  await interaction.showModal(modal);
}

// A web submission never sees a Discord interaction, so the card is posted from the event bus.
async function postFromEvent(client, event) {
  const guildId = event?.guildId;
  const appealId = Number(event?.data?.appealId);
  if (!guildId || !Number.isInteger(appealId) || appealId <= 0) return;
  if (!moduleOn(guildId, 'moderation')) return;

  const guild = client.guilds.cache.get(guildId) ?? await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return;
  const appeal = getAppeal(guildId, appealId);
  if (!appeal) return;
  await postAppealReviewEmbed(guild, appeal);
}

export default {
  name: 'Ban appeals',
  slot: 'gavel',
  module: 'moderation',
  commands: [appealCommand],
  components: { appeal: onComponent },
  register(client) {
    onEvent('appeal.submitted', (event) => postFromEvent(client, event).catch((error) => {
      console.warn(`[appeals] Could not post the review card for guild ${event?.guildId}: ${error?.message ?? error}`);
    }));
  },
};
