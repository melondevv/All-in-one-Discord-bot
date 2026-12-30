// Partnerships: panel button -> private ticket thread -> ad + permanent invite -> ping
// negotiation -> screenshot proof -> single staff approval -> automatic partner ad post.
import {
  ChannelType,
  EmbedBuilder,
  FileUploadBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits as P,
  RadioGroupBuilder,
  RadioGroupOptionBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import {
  acceptPartnershipApplication,
  applicationStatusLabel,
  buildApplicationsList,
  buildApprovedPayload,
  buildDeniedPayload,
  buildPanelPayload,
  buildReviewPayload,
  buildStep1Payload,
  buildStep2Payload,
  closePartnershipTicket,
  createApplicationRecord,
  deleteApplicationRecord,
  denyPartnershipApplication,
  getApplication,
  getApplicationByChannel,
  getOpenApplicationForApplicant,
  getPartnershipConfig,
  isPartnershipStaff,
  parseCustomPing,
  PING_MODES,
  pingLabel,
  publishPartnershipPanel,
  sanitizePartnerAd,
  updateApplication,
  validatePartnerInvite,
} from '../partnerships.js';
import { theme } from '../theme.js';
import { truncate, UserError } from '../util.js';

const MEMBER_ACCESS = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];

function requireApplication(interaction) {
  const app = getApplicationByChannel(interaction.channelId);
  if (!app) throw new UserError('Use this inside a partnership ticket.');
  return app;
}

function inputValue(interaction, id) {
  try {
    return interaction.fields.getTextInputValue(id) ?? '';
  } catch {
    return '';
  }
}

function requireApplicant(interaction, app) {
  if (interaction.user?.id !== app.applicantId) throw new UserError('Only the applicant can do that.');
}

function requireStaff(interaction, cfg) {
  if (!isPartnershipStaff(interaction.member, cfg)) {
    throw new UserError('Only partnership staff can review this application.');
  }
}

async function editMessage(channel, messageId, payload) {
  if (!messageId || !channel?.messages?.fetch) return;
  const message = await channel.messages.fetch(messageId).catch(() => null);
  if (message?.edit) await message.edit(payload).catch(() => {});
}

async function addStaffToThread(thread, guild, cfg) {
  const roles = cfg.staffRoles ?? [];
  if (!roles.length) return;
  let added = 0;
  for (const member of guild.members?.cache?.values?.() ?? []) {
    if (added >= 40) break;
    if (member.user?.bot) continue;
    const isStaff = member.id === guild.ownerId
      || member.permissions?.has?.(P.ManageGuild)
      || member.permissions?.has?.(P.ManageThreads)
      || roles.some((id) => member.roles?.cache?.has?.(id));
    if (!isStaff) continue;
    const ok = await thread.members?.add?.(member.id).then(() => true).catch(() => false);
    if (ok) added += 1;
  }
}

async function createTicketChannel(guild, cfg, app, applicant, fallbackChannel) {
  const name = `partner-${String(app.id).padStart(4, '0')}`;
  const target = (cfg.ticketsChannel ? guild.channels.cache.get(cfg.ticketsChannel) : null) ?? fallbackChannel;
  const category = cfg.category ? guild.channels.cache.get(cfg.category) : target?.parent;
  if (target && [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(target.type)) {
    try {
      const thread = await target.threads.create({
        name,
        type: ChannelType.PrivateThread,
        invitable: false,
        autoArchiveDuration: 10080,
        reason: `Partnership application by ${applicant.username ?? applicant.id}`,
      });
      await thread.members.add(applicant.id).catch(() => {});
      await addStaffToThread(thread, guild, cfg);
      return { channel: thread, kind: 'thread', name };
    } catch {
      // Private threads need server boosts / permissions on some servers; use a private channel instead.
    }
  }
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
    { id: applicant.id, allow: MEMBER_ACCESS },
    { id: guild.members.me.id, allow: [...MEMBER_ACCESS, P.ManageChannels, P.ManageMessages, P.ManageThreads] },
    ...(cfg.staffRoles ?? []).filter((id) => guild.roles.cache.has(id)).map((id) => ({
      id,
      allow: [...MEMBER_ACCESS, P.ManageMessages],
    })),
  ];
  const channel = await guild.channels.create({
    name,
    type: ChannelType.GuildText,
    parent: category?.type === ChannelType.GuildCategory ? category.id : undefined,
    topic: `Partnership ticket for ${applicant.username ?? applicant.id}`,
    permissionOverwrites: overwrites,
    reason: `Partnership application by ${applicant.username ?? applicant.id}`,
  });
  return { channel, kind: 'channel', name };
}

export async function startPartnershipApplication(guild, applicant, { fallbackChannel = null } = {}) {
  const cfg = getPartnershipConfig(guild.id);
  const existing = getOpenApplicationForApplicant(guild.id, applicant.id);
  if (existing && existing.channelId && existing.channelId !== 'pending') {
    throw new UserError(`You already have an open partnership ticket: <#${existing.channelId}>`);
  }
  const targetConfigured = cfg.ticketsChannel ? guild.channels.cache.get(cfg.ticketsChannel) : null;
  if (!targetConfigured && !cfg.ticketsChannel && !fallbackChannel) {
    throw new UserError('No partnership ticket channel is set up yet. Ask an admin to configure Partnerships in the dashboard.');
  }
  if (cfg.ticketsChannel && !targetConfigured) {
    throw new UserError('The configured partnership ticket channel no longer exists. Ask an admin to pick a new one.');
  }
  let app = createApplicationRecord(guild.id, applicant);
  let created;
  try {
    created = await createTicketChannel(guild, cfg, app, applicant, fallbackChannel);
  } catch (error) {
    deleteApplicationRecord(app.id);
    throw new UserError('I could not create a private partnership ticket. Check that I can create private threads/channels in the configured support channel.');
  }
  const { channel, kind, name } = created;
  app = updateApplication(app.id, {
    channelId: channel.id,
    channelKind: kind,
    channelName: name,
    pingOurs: cfg.pingDefault,
  });
  const message = await channel.send(buildStep1Payload(app, guild, cfg));
  app = updateApplication(app.id, { stepMessageId: message.id });
  return { app, channel };
}

function modalInput(id, label, { paragraph = false, value = '', placeholder = '', description = '', max = 1800, required = true } = {}) {
  const input = new TextInputBuilder()
    .setCustomId(id)
    .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setRequired(required)
    .setMaxLength(max);
  if (placeholder) input.setPlaceholder(placeholder.slice(0, 100));
  if (value) input.setValue(value.slice(0, max));
  const wrapper = new LabelBuilder().setLabel(label).setTextInputComponent(input);
  if (description) wrapper.setDescription(description.slice(0, 100));
  return wrapper;
}

function adModal(app) {
  return new ModalBuilder()
    .setCustomId(`partner:admodal:${app.id}`)
    .setTitle('Your server')
    .addLabelComponents(
      modalInput('ad', 'Your ad', {
        paragraph: true,
        value: app.adText || '',
        description: 'We post this. No other links, pings get taken out.',
        max: 1800,
      }),
      modalInput('invite', 'Your invite', {
        value: app.inviteUrl || '',
        description: 'It has to be one that never expires.',
        placeholder: 'https://discord.gg/...',
        max: 200,
      }),
    );
}

function screenshotModal(app) {
  return new ModalBuilder()
    .setCustomId(`partner:shotmodal:${app.id}`)
    .setTitle('Send your screenshot')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Screenshot')
        .setDescription('Our whole ad with the invite has to be on it.')
        .setFileUploadComponent(
          new FileUploadBuilder()
            .setCustomId('screenshot')
            .setRequired(true)
            .setMinValues(1)
            .setMaxValues(1)
            .setFileTypes('image'),
        ),
    );
}

function pingChoices(cfg, current) {
  const modes = ['none', 'here', 'everyone', ...(cfg.pingRole ? ['custom'] : [])];
  const active = modes.includes(current) ? current : 'none';
  return new RadioGroupBuilder()
    .setCustomId('mode')
    .setRequired(true)
    .addOptions(modes.map((mode) => {
      const label = mode === 'custom' ? `Custom role (<@&${cfg.pingRole}>)` : pingLabel(mode);
      return new RadioGroupOptionBuilder().setLabel(label.slice(0, 100)).setValue(mode).setDefault(mode === active);
    }));
}

function pingTheirsModal(app, cfg) {
  const mode = PING_MODES.includes(app.pingTheirs) ? app.pingTheirs : 'none';
  const current = mode === 'custom' ? 'custom' : mode;
  const options = new RadioGroupBuilder()
    .setCustomId('mode')
    .setRequired(true)
    .addOptions([
      new RadioGroupOptionBuilder().setLabel('No ping').setValue('none').setDefault(current === 'none'),
      new RadioGroupOptionBuilder().setLabel('@here').setValue('here').setDefault(current === 'here'),
      new RadioGroupOptionBuilder().setLabel('@everyone').setValue('everyone').setDefault(current === 'everyone'),
      new RadioGroupOptionBuilder().setLabel('Custom ping').setValue('custom').setDefault(current === 'custom'),
    ]);
  return new ModalBuilder()
    .setCustomId(`partner:pingtheirsmodal:${app.id}`)
    .setTitle('Ping in your server')
    .addLabelComponents(
      new LabelBuilder().setLabel('Ping for our ad in your server').setRadioGroupComponent(options),
      modalInput('custom', 'Custom ping (optional)', {
        value: app.pingTheirsCustom || '',
        description: 'For Custom: role mention like <@&123...> or @role',
        placeholder: '<@&123456789012345678>',
        max: 100,
        required: false,
      }),
    );
}

function acceptModal(app, cfg) {
  return new ModalBuilder()
    .setCustomId(`partner:acceptmodal:${app.id}`)
    .setTitle('Accept partnership')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Ping in our server (for their ad)')
        .setRadioGroupComponent(pingChoices(cfg, app.pingOurs)),
    );
}

function denyModal(app) {
  return new ModalBuilder()
    .setCustomId(`partner:denymodal:${app.id}`)
    .setTitle('Deny partnership')
    .addLabelComponents(
      modalInput('reason', 'Reason for denying', {
        paragraph: true,
        description: 'Shown to the applicant.',
        max: 1000,
        placeholder: 'Why this partnership cannot be accepted',
      }),
    );
}

async function handlePanelStart(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { app, channel } = await startPartnershipApplication(interaction.guild, interaction.user, {
    fallbackChannel: interaction.channel,
  });
  await interaction.editReply({
    content: `Your partnership ticket is open: <#${channel.id}>${app.channelKind === 'thread' ? ' — follow the steps in the thread.' : ''}`,
    allowedMentions: { parse: [] },
  });
}

async function handleAdModal(interaction, app) {
  requireApplicant(interaction, app);
  const cfg = getPartnershipConfig(app.guildId);
  const adRaw = interaction.fields.getTextInputValue('ad');
  const inviteRaw = interaction.fields.getTextInputValue('invite');
  const ad = sanitizePartnerAd(adRaw);
  if (!ad) throw new UserError('Your ad is empty after links and pings were removed. Write your ad again.');
  const info = await validatePartnerInvite(interaction.client, inviteRaw, {
    guildId: app.guildId,
    minMembers: cfg.minMembers,
  });
  const updated = updateApplication(app.id, {
    adText: ad,
    inviteCode: info.code,
    inviteUrl: info.url,
    partnerGuildId: info.guildId,
    partnerName: info.guildName,
    partnerMembers: info.memberCount,
    step: 2,
    status: 'open',
  });
  await editMessage(interaction.channel, app.stepMessageId, { components: [] });
  const message = await interaction.channel.send(buildStep2Payload(updated, interaction.guild, cfg));
  updateApplication(app.id, { stepMessageId: message.id });
  await interaction.reply({ content: 'Saved! Follow Step 2 in the ticket.', flags: MessageFlags.Ephemeral });
}

async function handleScreenshotModal(interaction, app) {
  requireApplicant(interaction, app);
  if (!app.adText || !app.inviteUrl) throw new UserError('Send your ad and invite first (Step 1).');
  const cfg = getPartnershipConfig(app.guildId);
  const uploads = interaction.fields.getUploadedFiles('screenshot', true);
  const file = uploads?.first?.() ?? [...(uploads?.values?.() ?? [])][0];
  if (!file) throw new UserError('Attach a screenshot image.');
  if (file.contentType && !/^image\//i.test(file.contentType)) throw new UserError('The screenshot must be an image.');
  const updated = updateApplication(app.id, {
    screenshotUrl: file.url,
    step: 3,
    status: 'review',
  });
  await editMessage(interaction.channel, app.stepMessageId, { components: [] });
  const proof = await interaction.channel.send({
    embeds: [
      new EmbedBuilder()
        .setColor(theme(app.guildId).colors.info)
        .setTitle('📸 Screenshot proof')
        .setDescription(`Submitted by <@${app.applicantId}>`)
        .setImage(file.url),
    ],
    allowedMentions: { parse: [], users: [app.applicantId] },
  });
  const mentionStaff = (cfg.staffRoles ?? []).map((id) => `<@&${id}>`).join(' ');
  const review = await interaction.channel.send({
    ...buildReviewPayload(updated, interaction.guild, cfg),
    ...(mentionStaff ? { content: `${mentionStaff} please review this partnership.` } : {}),
    allowedMentions: { parse: [], roles: cfg.staffRoles ?? [] },
  });
  updateApplication(app.id, { proofMessageId: proof.id, reviewMessageId: review.id });
  await interaction.reply({ content: 'Screenshot sent to staff for review.', flags: MessageFlags.Ephemeral });
}

async function handlePingTheirsModal(interaction, app) {
  requireApplicant(interaction, app);
  const mode = interaction.fields.getRadioGroup('mode', true);
  if (!PING_MODES.includes(mode)) throw new UserError('Pick a ping mode.');
  const custom = parseCustomPing(inputValue(interaction, 'custom'));
  const updated = updateApplication(app.id, { pingTheirs: mode, pingTheirsCustom: mode === 'custom' ? custom : null });
  const cfg = getPartnershipConfig(app.guildId);
  if (app.stepMessageId) await editMessage(interaction.channel, app.stepMessageId, buildStep2Payload(updated, interaction.guild, cfg));
  await interaction.reply({
    content: `Ping for our ad in your server set to **${pingLabel(updated.pingTheirs, { customText: updated.pingTheirsCustom })}**.`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

async function handleAcceptModal(interaction, app) {
  const cfg = getPartnershipConfig(app.guildId);
  requireStaff(interaction, cfg);
  const pingMode = interaction.fields.getRadioGroup('ping', true);
  const updated = await acceptPartnershipApplication(interaction.client, app.id, interaction.member, { pingMode });
  await interaction.reply({
    content: `Accepted. **${updated.partnerName}**'s ad is now live in <#${cfg.channel}>.`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

async function handleDenyModal(interaction, app) {
  const cfg = getPartnershipConfig(app.guildId);
  requireStaff(interaction, cfg);
  const reason = interaction.fields.getTextInputValue('reason');
  await denyPartnershipApplication(interaction.client, app.id, interaction.member, reason);
  await interaction.reply({ content: 'Denied. The applicant was notified.', flags: MessageFlags.Ephemeral });
}

async function handleRestart(interaction, app) {
  requireApplicant(interaction, app);
  if (app.status === 'approved') throw new UserError('This partnership is already accepted.');
  await editMessage(interaction.channel, app.stepMessageId, { components: [] });
  await editMessage(interaction.channel, app.reviewMessageId, { components: [] });
  let updated = updateApplication(app.id, {
    partnerGuildId: null,
    partnerName: null,
    partnerMembers: null,
    inviteCode: null,
    inviteUrl: null,
    adText: null,
    pingTheirs: 'none',
    pingTheirsCustom: null,
    screenshotUrl: null,
    proofMessageId: null,
    reviewMessageId: null,
    step: 1,
    status: 'open',
  });
  const cfg = getPartnershipConfig(app.guildId);
  const message = await interaction.channel.send(buildStep1Payload(updated, interaction.guild, cfg));
  updated = updateApplication(app.id, { stepMessageId: message.id });
  await interaction.reply({ content: 'Started over. Send your ad and invite again.', flags: MessageFlags.Ephemeral });
}

async function handleClose(interaction, app) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const cfg = getPartnershipConfig(app.guildId);
  await closePartnershipTicket(interaction.guild, app.id, { id: interaction.user.id, member: interaction.member }, cfg);
  await interaction.editReply({ content: 'Partnership ticket closed.' });
}

async function onComponent(interaction, args) {
  const [action, rawId] = args;
  if (action === 'start') {
    await handlePanelStart(interaction);
    return;
  }
  const app = rawId ? getApplication(rawId) : requireApplication(interaction);
  if (!app) throw new UserError('That partnership ticket no longer exists.');
  if (interaction.channelId !== app.channelId) throw new UserError('This button belongs to another partnership ticket.');
  const cfg = getPartnershipConfig(app.guildId);

  if (action === 'ad') {
    requireApplicant(interaction, app);
    await interaction.showModal(adModal(app));
    return;
  }
  if (action === 'admodal') {
    await handleAdModal(interaction, app);
    return;
  }
  if (action === 'screenshot') {
    requireApplicant(interaction, app);
    if (!app.adText || !app.inviteUrl) throw new UserError('Send your ad and invite first.');
    await interaction.showModal(screenshotModal(app));
    return;
  }
  if (action === 'shotmodal') {
    await handleScreenshotModal(interaction, app);
    return;
  }
  if (action === 'pingtheirs') {
    requireApplicant(interaction, app);
    await interaction.showModal(pingTheirsModal(app, cfg));
    return;
  }
  if (action === 'pingtheirsmodal') {
    await handlePingTheirsModal(interaction, app);
    return;
  }
  if (action === 'restart') {
    await handleRestart(interaction, app);
    return;
  }
  if (action === 'close') {
    await handleClose(interaction, app);
    return;
  }
  if (action === 'accept') {
    requireStaff(interaction, cfg);
    if (app.status !== 'review') throw new UserError('Wait for the applicant to send their screenshot first.');
    await interaction.showModal(acceptModal(app, cfg));
    return;
  }
  if (action === 'acceptmodal') {
    await handleAcceptModal(interaction, app);
    return;
  }
  if (action === 'deny') {
    requireStaff(interaction, cfg);
    if (app.status !== 'review') throw new UserError('Only requests waiting for review can be denied.');
    await interaction.showModal(denyModal(app));
    return;
  }
  if (action === 'denymodal') {
    await handleDenyModal(interaction, app);
    return;
  }
}

const partnerCommand = {
  data: new SlashCommandBuilder()
    .setName('partner')
    .setDescription('Partnerships')
    .addSubcommand((s) => s.setName('apply').setDescription('Open a partnership application ticket'))
    .addSubcommand((s) => s.setName('panel').setDescription('Post or update the partnership panel (Manage Server)')
      .addChannelOption((o) => o.setName('channel').setDescription('Where to post the panel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
    .addSubcommand((s) => s.setName('list').setDescription('List partnership applications'))
    .addSubcommand((s) => s.setName('close').setDescription('Close this partnership ticket')),
  async run(interaction) {
    const sub = interaction.options.getSubcommand();
    const cfg = getPartnershipConfig(interaction.guildId);
    if (sub === 'apply') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const { app, channel } = await startPartnershipApplication(interaction.guild, interaction.user, {
        fallbackChannel: interaction.channel,
      });
      await interaction.editReply({ content: `Your partnership ticket is open: <#${channel.id}>${app.channelKind === 'thread' ? ' — follow the steps in the thread.' : ''}`, allowedMentions: { parse: [] } });
      return;
    }
    if (sub === 'panel') {
      if (!interaction.memberPermissions?.has?.(P.ManageGuild)) {
        throw new UserError('You need the Manage Server permission to post the partnership panel.');
      }
      const channel = interaction.options.getChannel('channel') ?? interaction.channel;
      const result = await publishPartnershipPanel(interaction.guild, channel);
      await interaction.reply({ content: `Partnership panel posted in <#${result.channel.id}>.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return;
    }
    if (sub === 'list') {
      const payload = buildApplicationsList(interaction.guild);
      await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
      return;
    }
    if (sub === 'close') {
      const app = getApplicationByChannel(interaction.channelId);
      if (!app) throw new UserError('Use this inside a partnership ticket.');
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await closePartnershipTicket(interaction.guild, app.id, { id: interaction.user.id, member: interaction.member }, cfg);
      await interaction.editReply({ content: 'Partnership ticket closed.' });
    }
  },
};

export default {
  name: 'Partnerships',
  slot: 'users',
  module: 'partnerships',
  commands: [partnerCommand],
  components: { partner: onComponent },
  register() {},
};
