// Right-click a message -> Apps -> Punish, and /punish: pick a saved punishment preset, review the
// evidence, then confirm. Every step is ephemeral and belongs to the moderator who started it.
import { randomBytes } from 'node:crypto';
import {
  ActionRowBuilder,
  ApplicationCommandType,
  ButtonBuilder,
  ButtonStyle,
  ContextMenuCommandBuilder,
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
import { captureEvidence, describeActions, executePunishment, getPreset, listPresets } from '../punishments.js';
import { getGuild } from '../settings.js';
import { embed, fail, note, theme } from '../theme.js';
import { formatDuration, truncate, UserError } from '../util.js';

// A prompt is kept for ten minutes: long enough to read the evidence and think, short enough that a
// forgotten menu can never punish someone hours later.
const TTL = 10 * 60_000;
const sessions = new Map();

// bot.js sends chat input commands to run(). Message context menus are claimed by the listener in
// register() so Punish also works while the router only forwards slash commands; whichever path
// reaches the interaction first owns it.
const claimed = new WeakSet();
function claim(interaction) {
  if (claimed.has(interaction)) return false;
  claimed.add(interaction);
  return true;
}

function createSession(data) {
  const token = randomBytes(8).toString('hex');
  sessions.set(token, { token, ...data, createdAt: Date.now() });
  return sessions.get(token);
}

function readSession(token) {
  const found = token ? sessions.get(token) : null;
  if (!found) throw new UserError('This punishment prompt expired. Right-click the message again.');
  if (Date.now() - found.createdAt > TTL) {
    sessions.delete(token);
    throw new UserError('This punishment prompt expired. Right-click the message again.');
  }
  return found;
}

function requireActor(interaction, found) {
  if (interaction.user.id !== found.actorId) {
    throw new UserError('This punishment prompt belongs to another moderator.');
  }
}

const enabledPresets = (guildId) => listPresets(guildId).filter((preset) => preset.enabled);

const jumpLink = (guildId, evidence) =>
  evidence?.channelId && evidence?.messageId ? `https://discord.com/channels/${guildId}/${evidence.channelId}/${evidence.messageId}` : null;

function evidenceField(guildId, evidence) {
  if (!evidence) return { name: 'Message evidence', value: '*No message attached.*' };
  const lines = [evidence.content ? `>>> ${truncate(evidence.content, 800)}` : '*No text (attachment only, or sent before the bot started).*'];
  if (evidence.attachments?.length) lines.push(`**Attachments:** ${truncate(evidence.attachments.map((file) => file.name).join(', '), 300)}`);
  const link = jumpLink(guildId, evidence);
  if (link) lines.push(`[Jump to the message](${link})`);
  return { name: 'Message evidence', value: truncate(lines.join('\n'), 1024) };
}

function pickerEmbed(t, found, presets) {
  const fields = [{ name: 'Member', value: `<@${found.targetId}>`, inline: true }];
  if (found.evidence?.channelId) fields.push({ name: 'Channel', value: `<#${found.evidence.channelId}>`, inline: true });
  fields.push({ name: 'Presets', value: `${presets.length} available`, inline: true });
  return embed(t, {
    tone: 'warning',
    title: `${t.e('ban')} Punish`,
    text: 'The message is saved as evidence already, so deleting it is safe.\n\nPick a preset to see exactly what it will do before you confirm.',
    fields,
  });
}

function pickerRow(token, presets) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`punish:select:${token}`)
    .setPlaceholder('Choose a punishment preset')
    .addOptions(
      presets.slice(0, 25).map((preset) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(truncate(preset.name, 100))
          .setDescription(truncate(`${describeActions(preset.actions, preset.durationMs)}${preset.points ? ` · ${preset.points} point${preset.points === 1 ? '' : 's'}` : ''}`, 100))
          .setValue(String(preset.id)),
      ),
    );
  return new ActionRowBuilder().addComponents(menu);
}

const needsApprovalLabel = (preset) => (preset.requireApproval || preset.actions.includes('ban_request') ? 'Required before it runs' : 'Not required');
const deletesMessage = (preset) => preset.deleteMessage || preset.actions.includes('delete_message');

function summaryEmbed(t, found, preset) {
  const fields = [
    { name: 'Member', value: `<@${found.targetId}>`, inline: true },
    { name: 'Preset', value: `#${preset.id} ${preset.name}`, inline: true },
    { name: 'Warning points', value: preset.points ? String(preset.points) : 'None', inline: true },
    { name: 'Actions', value: describeActions(preset.actions, preset.durationMs) },
    { name: 'Reason', value: truncate(preset.reason, 1024) },
  ];
  if (preset.durationMs) fields.push({ name: 'Duration', value: formatDuration(preset.durationMs), inline: true });
  fields.push({ name: 'Deletes the message', value: deletesMessage(preset) ? 'Yes' : 'No', inline: true });
  fields.push({ name: 'Approval', value: needsApprovalLabel(preset), inline: true });
  if (preset.actions.includes('remove_roles')) {
    fields.push({
      name: 'Roles removed',
      value: preset.removeRoleIds.length ? preset.removeRoleIds.map((id) => `<@&${id}>`).join(', ') : '*None chosen yet*',
    });
  }
  if (found.reason) fields.push({ name: 'Reason override', value: truncate(found.reason, 1024) });
  if (found.notes) fields.push({ name: 'Evidence / notes', value: truncate(found.notes, 1024) });
  fields.push(evidenceField(found.guildId, found.evidence));
  return embed(t, {
    tone: 'warning',
    title: `${t.e('ban')} ${preset.name}`,
    text: `Check the punishment for <@${found.targetId}>, then confirm.`,
    fields,
  }).setFooter({ text: 'This prompt expires 10 minutes after it was opened.' });
}

function summaryRow(token) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`punish:confirm:${token}`).setLabel('Confirm Punishment').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`punish:notes:${token}`).setLabel('Add Evidence / Notes').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`punish:change:${token}`).setLabel('Change Preset').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`punish:cancel:${token}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
}

function resultEmbed(t, found, preset, result) {
  if (result.status === 'approval_requested') {
    const id = result.approval?.id ?? result.approval?.requestId ?? null;
    const fields = [
      { name: 'Member', value: `<@${found.targetId}>`, inline: true },
      { name: 'Request', value: id ? `#${id}` : 'Sent', inline: true },
    ];
    if (deletesMessage(preset)) fields.push({ name: 'Message', value: 'Deleted (the evidence is saved with the request)' });
    fields.push({ name: 'Next step', value: 'An approver can accept or refuse it in the dashboard, under Moderation.' });
    return embed(t, {
      tone: 'warning',
      title: `${t.e('warning')} Approval requested`,
      text: `<@${found.targetId}> has not been punished yet.`,
      fields,
    });
  }

  const record = result.caseRecord;
  const performed = result.performed?.length ? result.performed : preset.actions;
  const fields = [
    { name: 'Case', value: `#${record.id}`, inline: true },
    { name: 'Member', value: `<@${record.userId}>`, inline: true },
    { name: 'Actions', value: describeActions(performed, record.duration), inline: true },
    { name: 'Reason', value: truncate(record.reason, 1024) },
  ];
  if (record.points) fields.push({ name: 'Warning points', value: String(record.points), inline: true });
  if (record.approverId) fields.push({ name: 'Approved by', value: `<@${record.approverId}>`, inline: true });
  if (preset.notifyUser && result.dmed === false && ['timeout', 'kick', 'ban', 'tempban'].some((action) => performed.includes(action))) {
    fields.push({ name: 'Note', value: 'Their DMs are closed, so they were not notified.' });
  }
  if (result.escalation) {
    const { rule, result: escalated } = result.escalation;
    fields.push({
      name: 'Escalated',
      value: escalated?.caseRecord
        ? `Warning points reached ${rule.thresholdPoints}: ${describeActions([rule.action], rule.durationMs)} (case #${escalated.caseRecord.id}).`
        : `Warning points reached ${rule.thresholdPoints}, but the escalation could not run.`,
    });
  }
  return embed(t, {
    tone: 'success',
    title: `${t.e('success')} Punishment applied`,
    text: `<@${record.userId}> was punished with **${preset.name}**.`,
    fields,
  }).setTimestamp(record.createdAt);
}

async function resolveTarget(guild, userId) {
  const member = guild.members.cache.get(userId) ?? (await guild.members.fetch(userId).catch(() => null));
  if (member) return member;
  return guild.client.users.fetch(userId).catch(() => null);
}

async function fetchTargetMessage(guild, evidence) {
  if (!evidence?.channelId || !evidence?.messageId) return null;
  const channel = guild.channels.cache.get(evidence.channelId) ?? (await guild.channels.fetch(evidence.channelId).catch(() => null));
  if (!channel?.messages) return null;
  return channel.messages.fetch(evidence.messageId).catch(() => null);
}

// ---------------------------------------------------------------- the steps

async function openPicker(interaction, { targetId, evidence }) {
  const t = theme(interaction.guildId);
  const presets = enabledPresets(interaction.guildId);
  if (presets.length === 0) {
    throw new UserError('This server has no punishment presets yet. An admin can add them in the dashboard, under Moderation.');
  }
  const found = createSession({ actorId: interaction.user.id, guildId: interaction.guildId, targetId, evidence });
  await interaction.reply({
    embeds: [pickerEmbed(t, found, presets)],
    components: [pickerRow(found.token, presets)],
    flags: MessageFlags.Ephemeral,
  });
}

async function startPunish(interaction) {
  if (!interaction.inGuild() || !interaction.guild) throw new UserError('Punish only works inside a server.');
  if (!getGuild(interaction.guildId).modules.moderation) {
    throw new UserError('The Moderation module is turned off in this server.');
  }
  if (!interaction.memberPermissions?.has(P.ModerateMembers)) {
    throw new UserError('You need the Timeout Members permission to use Punish.');
  }
  const message = interaction.targetMessage;
  if (!message) throw new UserError('I could not read that message. Try again in a moment.');
  const evidence = captureEvidence(message);
  if (!evidence.authorId) throw new UserError('That message has no author to punish.');
  await openPicker(interaction, { targetId: evidence.authorId, evidence });
}

async function selectPreset(interaction, token) {
  const found = readSession(token);
  requireActor(interaction, found);
  const preset = getPreset(found.guildId, Number(interaction.values?.[0]));
  if (!preset || !preset.enabled) throw new UserError('That preset no longer exists. Pick another one.');
  found.presetId = preset.id;
  const t = theme(interaction.guildId);
  await interaction.update({ embeds: [summaryEmbed(t, found, preset)], components: [summaryRow(found.token)] });
}

async function changePreset(interaction, token) {
  const found = readSession(token);
  requireActor(interaction, found);
  const t = theme(interaction.guildId);
  const presets = enabledPresets(found.guildId);
  if (presets.length === 0) throw new UserError('This server has no punishment presets left.');
  await interaction.update({ embeds: [pickerEmbed(t, found, presets)], components: [pickerRow(found.token, presets)] });
}

async function openNotesModal(interaction, token) {
  const found = readSession(token);
  requireActor(interaction, found);
  const modal = new ModalBuilder().setCustomId(`punish:modal:${found.token}`).setTitle('Evidence and notes');
  modal.addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('reason')
        .setLabel('Reason (overrides the preset reason)')
        .setStyle(TextInputStyle.Short)
        .setMaxLength(500)
        .setRequired(false)
        .setValue(found.reason ?? ''),
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('notes')
        .setLabel('Evidence or private notes')
        .setStyle(TextInputStyle.Paragraph)
        .setMaxLength(1000)
        .setRequired(false)
        .setValue(found.notes ?? ''),
    ),
  );
  await interaction.showModal(modal);
}

async function saveNotes(interaction, token) {
  const found = readSession(token);
  requireActor(interaction, found);
  found.reason = (interaction.fields.getTextInputValue('reason') ?? '').trim();
  found.notes = (interaction.fields.getTextInputValue('notes') ?? '').trim();
  const preset = found.presetId ? getPreset(found.guildId, found.presetId) : null;
  if (!preset) throw new UserError('Pick a preset first.');
  const t = theme(interaction.guildId);
  const payload = { embeds: [summaryEmbed(t, found, preset)], components: [summaryRow(found.token)] };
  if (interaction.isFromMessage()) await interaction.update(payload);
  else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

async function cancelPunishment(interaction, token) {
  const found = readSession(token);
  requireActor(interaction, found);
  sessions.delete(token);
  const t = theme(interaction.guildId);
  await interaction.update({
    embeds: [note(t, 'unlock', `No punishment was given to <@${found.targetId}>.`, 'success')],
    components: [],
  });
}

async function confirmPunishment(interaction, token) {
  const found = readSession(token);
  requireActor(interaction, found);
  const preset = found.presetId ? getPreset(found.guildId, found.presetId) : null;
  if (!preset) throw new UserError('Pick a preset first.');
  const t = theme(interaction.guildId);
  await interaction.deferUpdate();

  const target = await resolveTarget(interaction.guild, found.targetId);
  if (!target) throw new UserError("That user isn't in this server, and their account could not be fetched.");
  const message = await fetchTargetMessage(interaction.guild, found.evidence);

  const result = await executePunishment(interaction.guild, interaction.member, target, {
    preset,
    reason: found.reason || '',
    notes: found.notes || '',
    evidence: found.evidence,
    messageObj: message,
    deleteMessage: preset.deleteMessage,
    notifyUser: preset.notifyUser,
    channelId: found.evidence?.channelId ?? null,
  });

  sessions.delete(token);
  await interaction.editReply({ embeds: [resultEmbed(t, found, preset, result)], components: [] });
}

async function onComponent(interaction, args) {
  const [action, token] = args;
  if (!token) throw new UserError('This punishment prompt expired. Right-click the message again.');
  if (action === 'select') return selectPreset(interaction, token);
  if (action === 'change') return changePreset(interaction, token);
  if (action === 'notes') return openNotesModal(interaction, token);
  if (action === 'modal') return saveNotes(interaction, token);
  if (action === 'confirm') return confirmPunishment(interaction, token);
  if (action === 'cancel') return cancelPunishment(interaction, token);
}

// --------------------------------------------------------------- the commands

const punishContext = {
  data: new ContextMenuCommandBuilder()
    .setName('Punish')
    .setType(ApplicationCommandType.Message)
    .setDefaultMemberPermissions(P.ModerateMembers),
  async run(interaction) {
    if (!claim(interaction)) return;
    await startPunish(interaction);
  },
};

const punishSlash = {
  data: new SlashCommandBuilder()
    .setName('punish')
    .setDescription('Punish a member with a saved preset')
    .setDefaultMemberPermissions(P.ModerateMembers)
    .addUserOption((o) => o.setName('user').setDescription('Who to punish').setRequired(true))
    .addStringOption((o) => o.setName('preset').setDescription('Saved punishment preset (start typing a name)').setAutocomplete(true))
    .addStringOption((o) => o.setName('reason').setDescription('Why (shown in the case and sent to them)').setMaxLength(500))
    .addStringOption((o) => o.setName('notes').setDescription('Private notes for the case (never sent to them)').setMaxLength(500)),

  async autocomplete(interaction) {
    const query = String(interaction.options.getFocused() ?? '').toLowerCase();
    const matches = enabledPresets(interaction.guildId)
      .filter((preset) => preset.name.toLowerCase().includes(query) || String(preset.id) === query)
      .slice(0, 25)
      .map((preset) => ({
        name: truncate(`${preset.name} · ${describeActions(preset.actions, preset.durationMs)}`, 100),
        value: String(preset.id),
      }));
    await interaction.respond(matches);
  },

  async run(interaction) {
    if (!getGuild(interaction.guildId).modules.moderation) {
      throw new UserError('The Moderation module is turned off in this server.');
    }
    const user = interaction.options.getUser('user', true);
    const target = interaction.options.getMember('user') ?? user;
    const presetId = interaction.options.getString('preset');
    const reason = interaction.options.getString('reason') ?? '';
    const notes = interaction.options.getString('notes') ?? '';
    const presets = enabledPresets(interaction.guildId);
    if (presets.length === 0) {
      throw new UserError('This server has no punishment presets yet. An admin can add them in the dashboard, under Moderation.');
    }
    const preset = presetId ? getPreset(interaction.guildId, presetId) : null;
    if (presetId && (!preset || !preset.enabled)) throw new UserError('That punishment preset no longer exists. Pick another one.');

    // No preset chosen: show the same picker the right-click menu uses.
    if (!preset) {
      await openPicker(interaction, { targetId: user.id, evidence: null });
      return;
    }

    const t = theme(interaction.guildId);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await executePunishment(interaction.guild, interaction.member, target, {
      preset,
      reason,
      notes,
      deleteMessage: preset.deleteMessage,
      notifyUser: preset.notifyUser,
    });
    await interaction.editReply({ embeds: [resultEmbed(t, { targetId: user.id, evidence: null }, preset, result)], components: [] });
  },
};

async function onContextMenu(interaction) {
  try {
    await startPunish(interaction);
  } catch (error) {
    if (!(error instanceof UserError)) {
      console.error(`[Custom Punishments] Punish failed in guild ${interaction.guildId}:`, error);
    }
    await fail(interaction, error instanceof UserError ? error.message : 'Something went wrong. The error was logged for the bot owner.').catch(() => {});
  }
}

export default {
  name: 'Custom Punishments',
  slot: 'ban',
  module: 'moderation',
  commands: [punishContext, punishSlash],
  components: { punish: onComponent },

  register(client) {
    const sweep = setInterval(() => {
      const cutoff = Date.now() - TTL;
      for (const [token, found] of sessions) if (found.createdAt < cutoff) sessions.delete(token);
    }, 60_000);
    sweep.unref();

    client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.commandName !== 'Punish' || !interaction.isMessageContextMenuCommand()) return;
      if (!claim(interaction)) return;
      void onContextMenu(interaction);
    });
  },
};
