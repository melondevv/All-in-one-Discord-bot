// Reporting from Discord: right-click a message (Apps -> Report Message), right-click a member
// (Report User), or use /report user on a phone or keyboard. Every path asks the same short
// question, stores the report, and posts one review card in the staff channel with Claim, Dismiss
// and Resolve buttons. The card is edited in place, so the channel stays a queue instead of a
// stream of duplicates.
import {
  ActionRowBuilder,
  ApplicationCommandType,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ContextMenuCommandBuilder,
  Events,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import {
  captureMessageSnapshot,
  CLOSED_REPORT_STATUSES,
  createReport,
  getReport,
  getReportsConfig,
  REPORT_STATUS_LABELS,
  saveReportsConfig,
  setReportMessage,
  updateReportStatus,
} from '../reports.js';
import { embed, note, reply, theme } from '../theme.js';
import { truncate, UserError } from '../util.js';

// A snapshot is kept from the moment the form opens until the form is sent. Thirty minutes is long
// enough for someone to write a careful report and short enough that nothing lingers in memory.
const SNAPSHOT_TTL = 30 * 60_000;
const SWEEP_MS = 5 * 60_000;
const snapshots = new Map(); // `${guildId}:${messageId}` -> { snapshot, at }

const STAFF_PERMISSIONS = [P.ManageGuild, P.ManageMessages, P.ModerateMembers];

const privateReply = (interaction, text, slot = 'success', tone = 'success') =>
  reply(interaction, { embeds: [note(theme(interaction.guildId), slot, text, tone)], flags: MessageFlags.Ephemeral });

// ---------------------------------------------------------------------------------------------
// Staff checks and small helpers

function isReportStaff(member, config) {
  if (!member) return false;
  if (STAFF_PERMISSIONS.some((flag) => member.permissions?.has?.(flag))) return true;
  const roles = new Set(config?.staffRoleIds ?? []);
  return Boolean(roles.size && member.roles?.cache?.some?.((role) => roles.has(role.id)));
}

function requireReportStaff(interaction, config) {
  if (!isReportStaff(interaction.member, config)) {
    throw new UserError(
      'Only staff can handle reports. You need Manage Messages, Timeout Members or Manage Server, or one of the report staff roles.',
    );
  }
}

const field = (interaction, id) => {
  try {
    return interaction.fields.getTextInputValue(id).trim();
  } catch {
    return '';
  }
};

const staffNameOf = (user) => truncate(user?.globalName ?? user?.username ?? 'Staff', 100);

const memberLine = (id, tag) => (tag ? `<@${id}> · ${truncate(tag, 80)}` : `<@${id}>`);

// Custom IDs carry the ids the form needs, so nothing has to be looked up in memory to submit.
const place = (value) => (value && value !== '0' ? String(value) : null);

const idList = (input) => [...new Set([...String(input ?? '').matchAll(/<@&(\d{17,20})>|(\d{17,20})/g)].map((match) => match[1] ?? match[2]))];

function parseRoleList(guild, input) {
  const ids = idList(input);
  const missing = ids.filter((id) => !guild.roles.cache.has(id));
  if (missing.length) {
    throw new UserError(missing.length === 1 ? "I can't find one of those roles here." : "I can't find some of those roles here.");
  }
  return ids.slice(0, 25);
}

function rememberSnapshot(snapshot) {
  if (!snapshot?.messageId) return;
  snapshots.set(`${snapshot.guildId ?? ''}:${snapshot.messageId}`, { snapshot, at: Date.now() });
}

// The snapshot taken when the form opened wins: it is what the reporter saw, even if the message was
// edited or deleted while they typed.
function readSnapshot(guildId, messageId) {
  const key = `${guildId}:${messageId}`;
  const found = snapshots.get(key);
  if (!found) return null;
  if (Date.now() - found.at > SNAPSHOT_TTL) {
    snapshots.delete(key);
    return null;
  }
  return found.snapshot;
}

async function fetchSnapshot(guild, channelId, messageId) {
  if (!guild || !channelId || !messageId) return null;
  const channel = guild.channels?.cache?.get?.(channelId) ?? await guild.channels?.fetch?.(channelId)?.catch?.(() => null);
  if (!channel?.messages) return null;
  const message = await channel.messages.fetch(messageId).catch(() => null);
  return message ? captureMessageSnapshot(message) : null;
}

function jumpLink(report) {
  return report.channelId && report.messageId
    ? `https://discord.com/channels/${report.guildId}/${report.channelId}/${report.messageId}`
    : null;
}

// ---------------------------------------------------------------------------------------------
// The review card

function reviewEmbed(report, config) {
  const t = theme(report.guildId);
  const message = report.message;
  const fields = [
    { name: 'Reported member', value: memberLine(report.targetId, report.targetTag), inline: true },
    { name: 'Status', value: REPORT_STATUS_LABELS[report.status] ?? report.status, inline: true },
    {
      name: 'Reporter',
      value: config.anonymousReporter ? 'Anonymous' : memberLine(report.reporterId, report.reporterTag),
      inline: true,
    },
  ];

  if (report.staffId) {
    fields.push({ name: 'Handled by', value: memberLine(report.staffId, report.staffName), inline: true });
  }
  if (report.channelId) fields.push({ name: 'Channel', value: `<#${report.channelId}>`, inline: true });
  if (message?.createdAt) fields.push({ name: 'Sent', value: `<t:${Math.floor(Number(message.createdAt) / 1000)}:f>`, inline: true });
  fields.push({ name: 'Reason', value: truncate(report.reason, 1024) });

  const link = jumpLink(report);
  const text = message?.content ? `>>> ${truncate(message.content, 850)}` : '*No text: attachment only, or the message is gone.*';
  fields.push({ name: 'Message', value: truncate(link ? `${text}\n[Jump to the message](${link})` : text, 1024) });

  if (report.attachments.length) {
    const files = report.attachments
      .slice(0, 5)
      .map((file) => `[${truncate(file.name, 60)}](${file.url})`)
      .join('\n');
    fields.push({ name: 'Attachments', value: truncate(files, 1024) });
  }
  if (report.resolution) fields.push({ name: 'Resolution', value: truncate(report.resolution, 1024) });
  if (report.linkedCaseId) fields.push({ name: 'Case', value: `#${report.linkedCaseId}`, inline: true });

  const closed = CLOSED_REPORT_STATUSES.has(report.status);
  return embed(t, {
    tone: report.status === 'dismissed' ? 'info' : report.status === 'resolved' ? 'success' : 'warning',
    title: `${t.e('warning')} Report #${report.id}`,
    text: closed
      ? `This report is ${REPORT_STATUS_LABELS[report.status].toLowerCase()}. The details stay here for the record.`
      : 'A member asked staff to look at this. The message was saved, so deleting it changes nothing.',
    fields,
    footer: true,
  }).setTimestamp(report.createdAt);
}

function reviewComponents(report) {
  if (CLOSED_REPORT_STATUSES.has(report.status)) return [];
  const claimed = report.status === 'claimed';
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`rep:claim:${report.id}`)
        .setLabel(claimed ? 'Claimed' : 'Claim')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(claimed),
      new ButtonBuilder().setCustomId(`rep:dismiss:${report.id}`).setLabel('Dismiss').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`rep:resolve:${report.id}`).setLabel('Resolve').setStyle(ButtonStyle.Success),
    ),
  ];
}

async function findTextChannel(client, channelId) {
  if (!channelId) return null;
  const channel = client.channels?.cache?.get?.(channelId) ?? await client.channels?.fetch?.(channelId)?.catch?.(() => null);
  return channel?.isTextBased?.() && !channel?.isVoiceBased?.() ? channel : null;
}

async function postReview(client, report, config) {
  const channel = await findTextChannel(client, config.channelId);
  if (!channel) return null;
  try {
    const message = await channel.send({
      embeds: [reviewEmbed(report, config)],
      components: reviewComponents(report),
      allowedMentions: { parse: [] },
    });
    setReportMessage(report.guildId, report.id, { channelId: channel.id, messageId: message.id });
    return message;
  } catch (error) {
    console.warn(`[Reports] Could not post report #${report.id} in guild ${report.guildId}: ${error.message}`);
    return null;
  }
}

// For the Resolve form there is no button message to update, so the stored card is fetched instead.
async function refreshReviewCard(interaction, report, config) {
  const channelId = report.reviewChannelId ?? config.channelId;
  if (!channelId || !report.reviewMessageId) return false;
  const channel = await findTextChannel(interaction.client, channelId);
  const message = await channel?.messages?.fetch?.(report.reviewMessageId)?.catch?.(() => null);
  if (!message) return false;
  const edited = await message
    .edit({ embeds: [reviewEmbed(report, config)], components: reviewComponents(report), allowedMentions: { parse: [] } })
    .catch((error) => {
      console.warn(`[Reports] Could not update report #${report.id}: ${error.message}`);
      return null;
    });
  return Boolean(edited);
}

async function notifyReporter(client, guildName, report, config) {
  if (!config.dmReporterOnResolve) return false;
  try {
    const user = await client.users.fetch(report.reporterId);
    const t = theme(report.guildId);
    const resolved = report.status === 'resolved';
    const fields = report.resolution ? [{ name: 'Note from staff', value: truncate(report.resolution, 1024) }] : [];
    await user.send({
      embeds: [
        embed(t, {
          tone: resolved ? 'success' : 'info',
          title: `${t.e(resolved ? 'success' : 'info')} Your report was ${resolved ? 'resolved' : 'dismissed'}`,
          text: `Your report #${report.id} in **${truncate(guildName ?? 'the server', 100)}** has been reviewed.`,
          fields,
          footer: true,
        }),
      ],
    });
    return true;
  } catch {
    // Closed DMs are normal; the report itself is already handled.
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Forms

function reportModal(kind, targetId, { channelId = '0', messageId = '0' } = {}) {
  const input = new TextInputBuilder()
    .setCustomId('reason')
    .setLabel('What happened?')
    .setStyle(TextInputStyle.Paragraph)
    .setMaxLength(1000)
    .setRequired(true)
    .setPlaceholder('Say what staff should look at, and why. Facts help more than feelings.');
  return new ModalBuilder()
    .setCustomId(`rep:modal:${kind}:${targetId}:${channelId}:${messageId}`)
    .setTitle(kind === 'message' ? 'Report this message' : 'Report this member')
    .addComponents(new ActionRowBuilder().addComponents(input));
}

function resolveModal(report) {
  const input = new TextInputBuilder()
    .setCustomId('note')
    .setLabel('How was it resolved? (optional)')
    .setStyle(TextInputStyle.Paragraph)
    .setMaxLength(1000)
    .setRequired(false)
    .setPlaceholder('For example: warned the member and deleted the message.');
  return new ModalBuilder()
    .setCustomId(`rep:resolve:${report.id}`)
    .setTitle(`Resolve report #${report.id}`.slice(0, 45))
    .addComponents(new ActionRowBuilder().addComponents(input));
}

// ---------------------------------------------------------------------------------------------
// Creating a report

async function submitReport(interaction, {
  kind,
  targetId,
  targetTag = null,
  targetIsBot = false,
  reason,
  snapshot = null,
  channelId = null,
  messageId = null,
}) {
  const config = getReportsConfig(interaction.guildId);
  const report = createReport({
    guildId: interaction.guildId,
    reporterId: interaction.user.id,
    reporterTag: interaction.user.tag ?? interaction.user.username,
    targetId,
    targetTag,
    targetIsBot,
    channelId,
    messageId,
    messageSnapshot: snapshot,
    attachments: snapshot?.attachments ?? [],
    reason,
  });

  if (!interaction.deferred && !interaction.replied) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const posted = await postReview(interaction.client, report, config);

  const saved = kind === 'message' ? ' The message was saved, so it is safe if it gets deleted.' : '';
  await privateReply(
    interaction,
    posted
      ? `Report #${report.id} is with the staff team.${saved}`
      : `Report #${report.id} was saved, but it could not be posted to the reports channel, so nobody was alerted. An admin can check /report setup.`,
    posted ? 'success' : 'warning',
    posted ? 'success' : 'warning',
  );
  return report;
}

async function startMessageReport(interaction) {
  if (!interaction.inGuild()) throw new UserError('Reporting only works inside a server.');
  const config = getReportsConfig(interaction.guildId);
  if (!config.enabled) throw new UserError('Reporting is turned off in this server.');
  const message = interaction.targetMessage;
  if (!message) throw new UserError('I could not read that message. Try again in a moment.');
  const author = message.author;
  if (!author) throw new UserError('That message has no author to report.');
  if (author.bot) throw new UserError("Bots can't be reported.");
  if (author.id === interaction.user.id && !config.allowSelfReport) throw new UserError("You can't report your own message.");

  rememberSnapshot(captureMessageSnapshot(message));
  await interaction.showModal(
    reportModal('message', author.id, { channelId: message.channelId, messageId: message.id }),
  );
}

async function startMemberReport(interaction) {
  if (!interaction.inGuild()) throw new UserError('Reporting only works inside a server.');
  const config = getReportsConfig(interaction.guildId);
  if (!config.enabled) throw new UserError('Reporting is turned off in this server.');
  const user = interaction.targetUser;
  if (!user) throw new UserError('I could not read that member. Try again in a moment.');
  if (user.bot) throw new UserError("Bots can't be reported.");
  if (user.id === interaction.user.id && !config.allowSelfReport) throw new UserError("You can't report yourself.");

  await interaction.showModal(reportModal('user', user.id));
}

async function onModalSubmit(interaction, args) {
  const [kind, targetId, rawChannelId, rawMessageId] = args;
  if (kind !== 'message' && kind !== 'user') throw new UserError('That report form is out of date.');

  const reason = field(interaction, 'reason');
  if (!reason) throw new UserError('Write what happened so staff know what to look at.');

  if (kind === 'user') {
    const user = await interaction.client.users.fetch(targetId).catch(() => null);
    if (user?.bot) throw new UserError("Bots can't be reported.");
    await submitReport(interaction, {
      kind,
      targetId,
      targetTag: user?.tag ?? user?.username ?? null,
      reason,
    });
    return;
  }

  const channelId = place(rawChannelId);
  const messageId = place(rawMessageId);
  const snapshot = readSnapshot(interaction.guildId, messageId) ?? await fetchSnapshot(interaction.guild, channelId, messageId);
  await submitReport(interaction, {
    kind,
    targetId,
    targetTag: snapshot?.authorTag ?? null,
    targetIsBot: Boolean(snapshot?.authorBot),
    reason,
    snapshot,
    channelId,
    messageId,
  });
}

// ---------------------------------------------------------------------------------------------
// Handling a report

async function onReviewAction(interaction, action, id) {
  const config = getReportsConfig(interaction.guildId);
  requireReportStaff(interaction, config);

  const report = getReport(interaction.guildId, id);
  if (!report) throw new UserError('That report no longer exists.');
  if (CLOSED_REPORT_STATUSES.has(report.status)) {
    throw new UserError(`Report #${report.id} is already ${REPORT_STATUS_LABELS[report.status].toLowerCase()}.`);
  }

  // Resolve asks for an optional note first. The form shares the button's custom ID, so a modal
  // submit lands in this same function and is told apart by isModalSubmit().
  if (action === 'resolve' && !interaction.isModalSubmit()) {
    await interaction.showModal(resolveModal(report));
    return;
  }

  const staff = { staffId: interaction.user.id, staffName: staffNameOf(interaction.user) };

  if (!interaction.isModalSubmit()) {
    const updated = updateReportStatus(interaction.guildId, report.id, {
      status: action === 'claim' ? 'claimed' : 'dismissed',
      ...staff,
    });

    // Buttons live on the review card itself, so the card is edited in place.
    await interaction
      .update({ embeds: [reviewEmbed(updated, config)], components: reviewComponents(updated), allowedMentions: { parse: [] } })
      .catch((error) => console.warn(`[Reports] Could not update report #${updated.id}: ${error.message}`));

    if (action === 'claim') {
      await privateReply(interaction, `Report #${updated.id} is yours. Resolve it when you are done.`);
      return;
    }
    await privateReply(interaction, `Report #${updated.id} was dismissed.`, 'info', 'info');
    await notifyReporter(interaction.client, interaction.guild?.name, updated, config);
    return;
  }

  const noteText = field(interaction, 'note');
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const updated = updateReportStatus(interaction.guildId, report.id, {
    status: 'resolved',
    ...staff,
    resolutionNote: noteText || null,
  });
  await refreshReviewCard(interaction, updated, config);
  await notifyReporter(interaction.client, interaction.guild?.name, updated, config);
  await privateReply(interaction, `Report #${updated.id} is resolved.`);
}

async function onComponent(interaction, args) {
  const [action, ...rest] = args;
  if (!interaction.inGuild()) throw new UserError('Reports are handled inside the server.');
  if (action === 'modal') return onModalSubmit(interaction, rest);

  const id = Number.parseInt(String(rest[0] ?? ''), 10);
  if (!Number.isInteger(id) || id <= 0) throw new UserError('That report button is out of date.');
  if (!['claim', 'dismiss', 'resolve'].includes(action)) throw new UserError('That report button is out of date.');
  return onReviewAction(interaction, action, id);
}

// ---------------------------------------------------------------------------------------------
// Commands

function setupEmbed(t, config, showing) {
  return embed(t, {
    tone: 'info',
    title: `${t.e('settings')} Reporting setup`,
    text: config.enabled
      ? showing
        ? 'Reporting is on. Run /report setup with an option to change it.'
        : 'Saved. Members can report messages from the right-click menu, and members with /report user.'
      : 'Reporting is off. Run /report setup enabled:true when you are ready.',
    fields: [
      {
        name: 'Reports channel',
        value: config.channelId ? `<#${config.channelId}>` : 'Not set: reports are saved, but nobody is alerted',
        inline: true,
      },
      {
        name: 'Staff roles',
        value: config.staffRoleIds.length
          ? config.staffRoleIds.map((id) => `<@&${id}>`).join(' ')
          : 'Manage Messages, Timeout Members or Manage Server',
        inline: true,
      },
      { name: 'Cooldown', value: config.cooldownSec ? `One report per ${config.cooldownSec}s` : 'Off', inline: true },
      {
        name: 'Anonymous reports',
        value: config.anonymousReporter ? 'The reporter is hidden from staff' : 'The reporter is shown to staff',
        inline: true,
      },
      { name: 'DM the reporter when closed', value: config.dmReporterOnResolve ? 'Yes' : 'No', inline: true },
    ],
    footer: true,
  });
}

async function runSetup(interaction) {
  if (!interaction.memberPermissions?.has(P.ManageGuild)) {
    throw new UserError('You need the Manage Server permission to set up reporting.');
  }
  const guild = interaction.guild;
  const current = getReportsConfig(guild.id);
  const patch = {};

  const channel = interaction.options.getChannel('channel');
  if (channel) {
    if (!channel.isTextBased?.() || channel.isVoiceBased?.()) throw new UserError('Pick a text channel for the reports.');
    const permissions = channel.permissionsFor?.(guild.members.me);
    if (permissions && !permissions.has([P.ViewChannel, P.SendMessages, P.EmbedLinks])) {
      throw new UserError(`I can't post in ${channel}: I need View Channel, Send Messages and Embed Links there.`);
    }
    patch.channelId = channel.id;
  }

  const staff = interaction.options.getString('staff');
  if (staff !== null) patch.staffRoleIds = parseRoleList(guild, staff);
  const enabled = interaction.options.getBoolean('enabled');
  if (enabled !== null) patch.enabled = enabled;
  const cooldown = interaction.options.getInteger('cooldown');
  if (cooldown !== null) patch.cooldownSec = cooldown;
  const anonymous = interaction.options.getBoolean('anonymous');
  if (anonymous !== null) patch.anonymousReporter = anonymous;
  const dm = interaction.options.getBoolean('dm_on_resolve');
  if (dm !== null) patch.dmReporterOnResolve = dm;

  const t = theme(guild.id);
  if (!Object.keys(patch).length) {
    await reply(interaction, { embeds: [setupEmbed(t, current, true)], flags: MessageFlags.Ephemeral });
    return;
  }

  const saved = saveReportsConfig(guild.id, patch);
  await reply(interaction, { embeds: [setupEmbed(t, saved, false)], flags: MessageFlags.Ephemeral });
}

async function runReportUser(interaction) {
  const user = interaction.options.getUser('user', true);
  const config = getReportsConfig(interaction.guildId);
  if (!config.enabled) throw new UserError('Reporting is turned off in this server.');
  if (user.bot) throw new UserError("Bots can't be reported.");
  if (user.id === interaction.user.id && !config.allowSelfReport) throw new UserError("You can't report yourself.");

  const reason = (interaction.options.getString('reason') ?? '').trim();
  if (!reason) {
    await interaction.showModal(reportModal('user', user.id));
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await submitReport(interaction, {
    kind: 'user',
    targetId: user.id,
    targetTag: user.tag ?? user.username,
    reason,
  });
}

const reportMessageMenu = {
  data: new ContextMenuCommandBuilder().setName('Report Message').setType(ApplicationCommandType.Message),
  async run(interaction) {
    await startMessageReport(interaction);
  },
};

const reportUserMenu = {
  data: new ContextMenuCommandBuilder().setName('Report User').setType(ApplicationCommandType.User),
  async run(interaction) {
    await startMemberReport(interaction);
  },
};

const reportCommand = {
  data: new SlashCommandBuilder()
    .setName('report')
    .setDescription('Report a member or a message to the staff team')
    .addSubcommand((sub) =>
      sub
        .setName('user')
        .setDescription('Report a member (opens a short form)')
        .addUserOption((o) => o.setName('user').setDescription('Who to report').setRequired(true))
        .addStringOption((o) =>
          o.setName('reason').setDescription('What happened (leave empty to type it in the form)').setMaxLength(1000),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('setup')
        .setDescription('Choose where reports go and who handles them (admins)')
        .addChannelOption((o) =>
          o
            .setName('channel')
            .setDescription('Channel where reports are posted')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
        )
        .addStringOption((o) =>
          o.setName('staff').setDescription('Staff roles that may handle reports: mentions or IDs, separated by spaces').setMaxLength(500),
        )
        .addIntegerOption((o) =>
          o.setName('cooldown').setDescription('Seconds between two reports from the same member (0 = off)').setMinValue(0).setMaxValue(86_400),
        )
        .addBooleanOption((o) => o.setName('enabled').setDescription('Turn reporting on or off'))
        .addBooleanOption((o) => o.setName('anonymous').setDescription('Hide who reported from staff'))
        .addBooleanOption((o) => o.setName('dm_on_resolve').setDescription('DM the reporter when the report is closed')),
    ),

  async run(interaction) {
    if (!interaction.inGuild()) throw new UserError('Reporting only works inside a server.');
    const sub = interaction.options.getSubcommand();
    if (sub === 'setup') return runSetup(interaction);
    if (sub === 'user') return runReportUser(interaction);
    throw new UserError('That report subcommand is not available.');
  },
};

export default {
  name: 'Reports',
  slot: 'warning',
  module: 'moderation',
  commands: [reportMessageMenu, reportUserMenu, reportCommand],
  components: { rep: onComponent },

  register(client) {
    const sweep = () => {
      const cutoff = Date.now() - SNAPSHOT_TTL;
      for (const [key, entry] of snapshots) if (entry.at < cutoff) snapshots.delete(key);
    };
    client.once(Events.ClientReady, () => {
      const timer = setInterval(sweep, SWEEP_MS);
      timer.unref?.();
    });
  },
};
