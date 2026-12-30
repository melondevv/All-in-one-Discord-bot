// Auto-partnership workflow: panel, private ticket thread, ad + permanent invite validation,
// ping negotiation, staff approval and the one-time automatic partner ad post.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits as P,
} from 'discord.js';
import { db, sql } from './db.js';
import { getGuild, patchGuild } from './settings.js';
import { theme } from './theme.js';
import { truncate, UserError } from './util.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS partnership_applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    channel_kind TEXT NOT NULL DEFAULT 'thread',
    channel_name TEXT NOT NULL DEFAULT '',
    applicant_id TEXT NOT NULL,
    applicant_name TEXT,
    partner_guild_id TEXT,
    partner_name TEXT,
    partner_members INTEGER,
    invite_code TEXT,
    invite_url TEXT,
    ad_text TEXT,
    ping_ours TEXT NOT NULL DEFAULT 'none',
    ping_theirs TEXT NOT NULL DEFAULT 'none',
    ping_theirs_custom TEXT,
    step INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'open',
    screenshot_url TEXT,
    proof_message_id TEXT,
    review_message_id TEXT,
    step_message_id TEXT,
    posted_message_id TEXT,
    accepted_by TEXT,
    accepted_by_name TEXT,
    accepted_at INTEGER,
    denied_by TEXT,
    denied_by_name TEXT,
    denied_at INTEGER,
    denied_reason TEXT,
    closed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_partnerships_guild_status ON partnership_applications (guild_id, status, id DESC);
  CREATE INDEX IF NOT EXISTS idx_partnerships_channel ON partnership_applications (channel_id);
`);

export const PING_MODES = Object.freeze(['none', 'here', 'everyone', 'custom']);
const PING_LABELS = Object.freeze({ none: 'No ping', here: '@here', everyone: '@everyone', custom: 'Custom ping' });

const FIELD_COLUMNS = Object.freeze({
  channelId: 'channel_id',
  channelKind: 'channel_kind',
  channelName: 'channel_name',
  partnerGuildId: 'partner_guild_id',
  partnerName: 'partner_name',
  partnerMembers: 'partner_members',
  inviteCode: 'invite_code',
  inviteUrl: 'invite_url',
  adText: 'ad_text',
  pingOurs: 'ping_ours',
  pingTheirs: 'ping_theirs',
  pingTheirsCustom: 'ping_theirs_custom',
  step: 'step',
  status: 'status',
  screenshotUrl: 'screenshot_url',
  proofMessageId: 'proof_message_id',
  reviewMessageId: 'review_message_id',
  stepMessageId: 'step_message_id',
  postedMessageId: 'posted_message_id',
  acceptedBy: 'accepted_by',
  acceptedByName: 'accepted_by_name',
  acceptedAt: 'accepted_at',
  deniedBy: 'denied_by',
  deniedByName: 'denied_by_name',
  deniedAt: 'denied_at',
  deniedReason: 'denied_reason',
  closedAt: 'closed_at',
});

function mapApplication(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    channelId: row.channel_id,
    channelKind: row.channel_kind,
    channelName: row.channel_name,
    applicantId: row.applicant_id,
    applicantName: row.applicant_name,
    partnerGuildId: row.partner_guild_id,
    partnerName: row.partner_name,
    partnerMembers: row.partner_members === null || row.partner_members === undefined ? null : Number(row.partner_members),
    inviteCode: row.invite_code,
    inviteUrl: row.invite_url,
    adText: row.ad_text,
    pingOurs: row.ping_ours || 'none',
    pingTheirs: row.ping_theirs || 'none',
    pingTheirsCustom: row.ping_theirs_custom || '',
    step: Number(row.step) || 1,
    status: row.status || 'open',
    screenshotUrl: row.screenshot_url,
    proofMessageId: row.proof_message_id,
    reviewMessageId: row.review_message_id,
    stepMessageId: row.step_message_id,
    postedMessageId: row.posted_message_id,
    acceptedBy: row.accepted_by,
    acceptedByName: row.accepted_by_name,
    acceptedAt: row.accepted_at ? Number(row.accepted_at) : null,
    deniedBy: row.denied_by,
    deniedByName: row.denied_by_name,
    deniedAt: row.denied_at ? Number(row.denied_at) : null,
    deniedReason: row.denied_reason,
    closedAt: row.closed_at ? Number(row.closed_at) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getPartnershipConfig(guildId) {
  return getGuild(guildId).partnerships;
}

export function getApplication(id) {
  const numeric = Number(id);
  if (!Number.isInteger(numeric) || numeric <= 0) return null;
  return mapApplication(sql('SELECT * FROM partnership_applications WHERE id = ?').get(numeric));
}

export function getApplicationByChannel(channelId) {
  if (!channelId) return null;
  return mapApplication(sql('SELECT * FROM partnership_applications WHERE channel_id = ? ORDER BY id DESC LIMIT 1').get(channelId));
}

export function getOpenApplicationForApplicant(guildId, applicantId) {
  return mapApplication(sql(
    "SELECT * FROM partnership_applications WHERE guild_id = ? AND applicant_id = ? AND status IN ('open', 'review') ORDER BY id DESC LIMIT 1",
  ).get(guildId, applicantId));
}

export function listApplications(guildId, limit = 50) {
  const n = Math.max(1, Math.min(100, Number(limit) || 50));
  return sql('SELECT * FROM partnership_applications WHERE guild_id = ? ORDER BY id DESC LIMIT ?').all(guildId, n).map(mapApplication);
}

export function listApprovedPartnerships(guildId, limit = 25) {
  const n = Math.max(1, Math.min(100, Number(limit) || 25));
  return sql("SELECT * FROM partnership_applications WHERE guild_id = ? AND status = 'approved' ORDER BY accepted_at DESC, id DESC LIMIT ?").all(guildId, n).map(mapApplication);
}

export function createApplicationRecord(guildId, applicant) {
  const now = Date.now();
  const result = sql(
    `INSERT INTO partnership_applications (guild_id, channel_id, applicant_id, applicant_name, created_at, updated_at)
     VALUES (?, 'pending', ?, ?, ?, ?)`,
  ).run(guildId, applicant.id, applicant.username ?? applicant.tag ?? null, now, now);
  return getApplication(Number(result.lastInsertRowid));
}

export function updateApplication(id, patch = {}) {
  const sets = [];
  const values = [];
  for (const [key, value] of Object.entries(patch)) {
    const column = FIELD_COLUMNS[key];
    if (!column) continue;
    sets.push(`${column} = ?`);
    values.push(value === undefined ? null : value);
  }
  if (!sets.length) return getApplication(id);
  values.push(Date.now(), Number(id));
  sql(`UPDATE partnership_applications SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values);
  return getApplication(id);
}

export function deleteApplicationRecord(id) {
  sql('DELETE FROM partnership_applications WHERE id = ?').run(Number(id));
}

// ---- Invite + ad helpers --------------------------------------------------------------------

export function parseInviteCode(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const link = /(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/([A-Za-z0-9_-]{2,64})/i.exec(raw);
  if (link) return link[1];
  const code = /^([A-Za-z0-9_-]{2,64})$/.exec(raw);
  return code ? code[1] : null;
}

export function sanitizePartnerAd(text, max = 1800) {
  let value = String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
  // Markdown links keep their label; all other URLs, invites and mentions are removed.
  value = value.replace(/\[([^\]\n]{1,120})\]\((?:https?:\/\/|discord\.gg\/)[^)\s]+\)/gi, '$1');
  value = value.replace(/<?(?:https?:\/\/|www\.)[^\s<>]+>?/gi, '');
  value = value.replace(/(?:^|\s)(?:discord\.gg|discord(?:app)?\.com\/invite)\/[^\s]+/gi, ' ');
  value = value.replace(/@(?:everyone|here)\b/gi, '');
  value = value.replace(/<(?:@[!&]?|#)\d{17,20}>/g, '');
  value = value.replace(/<a?:\w{2,32}:\d{17,20}>/g, '');
  value = value.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return truncate(value, max);
}

export function renderOurAd(guild, cfg) {
  const invite = String(cfg.ourInvite ?? '').trim();
  const members = String(guild.memberCount ?? '');
  let text = String(cfg.ourAd ?? '').trim();
  if (!text) {
    text = `**${guild.name}**\nA friendly community with ${members || 'our'} members.`;
  }
  text = text
    .replaceAll('{server}', guild.name ?? 'our server')
    .replaceAll('{members}', members)
    .replaceAll('{invite}', invite);
  if (invite && !text.includes(invite)) text = `${text}\n\n${invite}`;
  return truncate(text.trim(), 1800);
}

export function parseCustomPing(value) {
  let text = String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
  text = text.replace(/@(?:everyone|here)\b/gi, '').trim();
  text = text.replace(/<@!?\d{17,20}>/g, '').trim();
  return text;
}

export function pingLabel(mode, { roleId = null, customText = '' } = {}) {
  if (mode === 'here') return '@here';
  if (mode === 'everyone') return '@everyone';
  if (mode === 'custom') {
    if (roleId && /^\d{17,20}$/.test(String(roleId))) return `<@&${roleId}>`;
    if (customText) return customText;
    return 'Custom ping';
  }
  return 'No ping';
}

export function buildPingPayload(mode, { roleId = null, customText = '' } = {}) {
  if (mode === 'here') return { prefix: '@here ', allowedMentions: { parse: ['everyone'] } };
  if (mode === 'everyone') return { prefix: '@everyone ', allowedMentions: { parse: ['everyone'] } };
  if (mode === 'custom') {
    let role = roleId && /^\d{17,20}$/.test(String(roleId)) ? String(roleId) : null;
    const text = parseCustomPing(customText);
    const match = /<@&(\d{17,20})>/.exec(text);
    if (!role && match) role = match[1];
    if (role) return { prefix: `<@&${role}> `, allowedMentions: { parse: [], roles: [role] } };
    if (text) return { prefix: `${text} `, allowedMentions: { parse: [] } };
  }
  return { prefix: '', allowedMentions: { parse: [] } };
}

export async function validatePartnerInvite(client, rawInvite, { guildId, minMembers = 0 } = {}) {
  const code = parseInviteCode(rawInvite);
  if (!code) throw new UserError('Paste a Discord invite link like https://discord.gg/abc123.');
  let invite;
  try {
    invite = await client.fetchInvite(code, { withCounts: true });
  } catch {
    throw new UserError('That invite is invalid, expired, or I cannot see it. Paste a new permanent invite.');
  }
  const partner = invite?.guild;
  if (!partner?.id) throw new UserError('That invite does not point to a Discord server.');
  if (partner.id === guildId) throw new UserError("That is this server's own invite. Paste your server's invite.");
  if (invite.expiresAt) {
    throw new UserError('That invite expires. Create one that never expires (Invite settings → Expire After: Never).');
  }
  if (Number(invite.maxAge) > 0) {
    throw new UserError('That invite expires. Create one that never expires (Invite settings → Expire After: Never).');
  }
  const count = Number(invite.memberCount ?? invite.approximateMemberCount ?? partner.memberCount ?? 0) || 0;
  const minimum = Math.max(0, Number(minMembers) || 0);
  if (minimum > 0 && count < minimum) {
    throw new UserError(`**${partner.name ?? 'That server'}** has ${count} member${count === 1 ? '' : 's'}, but this server requires at least ${minimum}.`);
  }
  return {
    code,
    url: `https://discord.gg/${code}`,
    guildId: partner.id,
    guildName: partner.name ?? 'Partner server',
    memberCount: count,
  };
}

// ---- Permissions ----------------------------------------------------------------------------

export function isPartnershipStaff(member, cfg = null) {
  if (!member) return false;
  if (member.id && member.guild?.ownerId && member.id === member.guild.ownerId) return true;
  const perms = member.permissions;
  if (perms?.has?.(P.Administrator) || perms?.has?.(P.ManageGuild) || perms?.has?.(P.ManageThreads) || perms?.has?.(P.ManageChannels)) return true;
  const roles = cfg?.staffRoles ?? [];
  if (!roles.length) return false;
  const cache = member.roles?.cache;
  if (cache?.has) return roles.some((id) => cache.has(id));
  if (Array.isArray(member.roles)) return roles.some((id) => member.roles.includes(id));
  return false;
}

// ---- Payload builders -----------------------------------------------------------------------

function primaryColor(guildId) {
  return theme(guildId).colors.primary;
}

function row(...components) {
  return new ActionRowBuilder().addComponents(...components);
}

function btn(customId, label, style, emoji = null) {
  const button = new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
  if (emoji) button.setEmoji(emoji);
  return button;
}

export function buildPanelPayload(guild, cfg = getPartnershipConfig(guild.id)) {
  const t = theme(guild.id);
  const description = String(cfg.panelDescription || 'Press the button and the bot opens a ticket for you. You post our ad, we post yours.').trim();
  const requirements = [
    `**${t.e('info')} Requirements**`,
    `**Minimum members:** ${Number(cfg.minMembers) || 0}`,
    String(cfg.requirementsNote ?? '').trim(),
  ].filter(Boolean).join('\n');
  const embed = new EmbedBuilder()
    .setColor(t.colors.primary)
    .setTitle(truncate(`🤝 Partner with ${guild.name}`, 256))
    .setDescription(truncate(`${description}\n\n${requirements}`, 4000));
  return {
    embeds: [embed],
    components: [row(btn('partner:start', 'Partner with us', ButtonStyle.Success, '🤝'))],
    allowedMentions: { parse: [] },
  };
}

export function buildStep1Payload(app, guild, cfg = getPartnershipConfig(guild.id)) {
  const t = theme(guild.id);
  const embed = new EmbedBuilder()
    .setColor(t.colors.primary)
    .setTitle('🤝 Partnership, Step 1/3')
    .setDescription(`Welcome <@${app.applicantId}>! Send your server's ad and an invite that never expires.`)
    .addFields({
      name: `${t.e('info')} Requirements`,
      value: truncate(`**Minimum members:** ${Number(cfg.minMembers) || 0}${cfg.requirementsNote ? `\n${cfg.requirementsNote}` : ''}`, 1024),
    });
  return {
    embeds: [embed],
    components: [row(
      btn(`partner:ad:${app.id}`, 'Send ad and invite', ButtonStyle.Success, '📝'),
      btn(`partner:close:${app.id}`, 'Close ticket', ButtonStyle.Danger, '🔒'),
    )],
    allowedMentions: { parse: [], users: [app.applicantId] },
  };
}

export function buildStep2Payload(app, guild, cfg = getPartnershipConfig(guild.id)) {
  const t = theme(guild.id);
  const ourAd = renderOurAd(guild, cfg);
  const pingOurs = pingLabel(app.pingOurs, { roleId: cfg.pingRole });
  const pingTheirs = pingLabel(app.pingTheirs, { customText: app.pingTheirsCustom });
  const theirPrefix = buildPingPayload(app.pingTheirs, { customText: app.pingTheirsCustom }).prefix.trim();
  const adBlock = `${theirPrefix ? `${theirPrefix}\n` : ''}${ourAd}`.replace(/```/g, "'''");
  const text = [
    `**${app.partnerName}** has **${app.partnerMembers}** member${app.partnerMembers === 1 ? '' : 's'}, that fits!`,
    '',
    'Post this in your server, then send a screenshot:',
    `\`\`\`\n${adBlock}\n\`\`\``,
    '',
    'We post your ad in our server automatically once staff accepts.',
    '',
    `**Ping in our server (for your ad):** ${pingOurs}`,
    `**Ping in your server (for our ad):** ${pingTheirs}`,
  ].join('\n');
  const embed = new EmbedBuilder()
    .setColor(t.colors.primary)
    .setTitle('📨 Partnership, Step 2/3')
    .setDescription(truncate(text, 4000));
  return {
    embeds: [embed],
    components: [
      row(
        btn(`partner:screenshot:${app.id}`, 'Send screenshot', ButtonStyle.Success, '📸'),
        btn(`partner:pingtheirs:${app.id}`, 'Set my ping', ButtonStyle.Secondary, '🔔'),
        btn(`partner:restart:${app.id}`, 'Start over', ButtonStyle.Secondary),
        btn(`partner:close:${app.id}`, 'Close ticket', ButtonStyle.Danger, '🔒'),
      ),
    ],
    allowedMentions: { parse: [] },
  };
}

export function buildReviewPayload(app, guild, cfg = getPartnershipConfig(guild.id)) {
  const t = theme(guild.id);
  const embed = new EmbedBuilder()
    .setColor(t.colors.warning)
    .setTitle('🛡️ Partnership review')
    .addFields(
      { name: 'Applicant', value: `<@${app.applicantId}>`, inline: true },
      { name: 'Partner server', value: `${app.partnerName} · ${app.partnerMembers} members`, inline: true },
      { name: 'Ping in our server', value: pingLabel(app.pingOurs, { roleId: cfg.pingRole }), inline: true },
      { name: 'Ping in their server', value: pingLabel(app.pingTheirs, { customText: app.pingTheirsCustom }), inline: true },
      { name: 'Their ad', value: truncate(app.adText || '—', 1024), inline: false },
      { name: 'Invite', value: app.inviteUrl || '—', inline: false },
    )
    .setFooter({ text: 'Staff: accept or deny below. Ping can be changed when accepting.' });
  if (app.screenshotUrl) embed.setImage(app.screenshotUrl);
  return {
    embeds: [embed],
    components: [row(
      btn(`partner:accept:${app.id}`, 'Accept', ButtonStyle.Success, '✅'),
      btn(`partner:deny:${app.id}`, 'Deny', ButtonStyle.Danger, '❌'),
      btn(`partner:close:${app.id}`, 'Close ticket', ButtonStyle.Secondary, '🔒'),
    )],
    allowedMentions: { parse: [] },
  };
}

export function buildApprovedPayload(app, guild, cfg = getPartnershipConfig(guild.id)) {
  const t = theme(guild.id);
  const embed = new EmbedBuilder()
    .setColor(t.colors.success)
    .setTitle('🎉 We are partners now!')
    .setDescription(`<@${app.applicantId}>, your ad is up: <#${cfg.channel}>. Please keep ours up too.`);
  return {
    embeds: [embed],
    components: [row(btn(`partner:close:${app.id}`, 'Close ticket', ButtonStyle.Danger, '🔒'))],
    allowedMentions: { parse: [], users: [app.applicantId] },
  };
}

export function buildDeniedPayload(app, guild, reason) {
  const t = theme(guild.id);
  const embed = new EmbedBuilder()
    .setColor(t.colors.error)
    .setTitle('❌ Partnership request denied')
    .setDescription(`<@${app.applicantId}>, this partnership request was denied.\n\n**Reason:** ${truncate(reason || 'No reason given.', 1500)}`);
  return {
    embeds: [embed],
    components: [row(btn(`partner:close:${app.id}`, 'Close ticket', ButtonStyle.Danger, '🔒'))],
    allowedMentions: { parse: [], users: [app.applicantId] },
  };
}

export function buildDeniedNoticePayload(app, guild, reason) {
  return buildDeniedPayload(app, guild, reason);
}

export function buildPostedPartnerPayload(app, guild, member) {
  const t = theme(guild.id);
  const acceptedBy = member?.displayName || member?.user?.username || member?.username || 'Staff';
  const embed = new EmbedBuilder()
    .setColor(t.colors.primary)
    .setTitle(truncate(`🤝 ${app.partnerName}`, 256))
    .setDescription(truncate(app.adText || '—', 4000))
    .setFooter({ text: `Accepted by ${acceptedBy}` });
  if (app.inviteUrl) {
    embed.addFields({ name: 'Join their server', value: app.inviteUrl, inline: false });
  }
  const components = app.inviteUrl
    ? [row(new ButtonBuilder().setLabel(`Join ${app.partnerName}`.slice(0, 80)).setStyle(ButtonStyle.Link).setURL(app.inviteUrl))]
    : [];
  return { embeds: [embed], components };
}

export function buildPostedOurAdPayload(app, guild, cfg, { pingMode = app.pingTheirs, customText = app.pingTheirsCustom } = {}) {
  const t = theme(guild.id);
  const ping = buildPingPayload(pingMode, { roleId: cfg.pingRole, customText });
  // Our ad in the partner server: this helper is used when the bot is also in that server.
  const embed = new EmbedBuilder()
    .setColor(t.colors.primary)
    .setTitle(truncate(`🤝 ${guild.name}`, 256))
    .setDescription(truncate(renderOurAd(guild, cfg), 4000));
  const components = cfg.ourInvite
    ? [row(new ButtonBuilder().setLabel(`Join ${guild.name}`.slice(0, 80)).setStyle(ButtonStyle.Link).setURL(cfg.ourInvite))]
    : [];
  return {
    content: ping.prefix.trim() || undefined,
    embeds: [embed],
    components,
    allowedMentions: ping.allowedMentions,
  };
}

// ---- Panel posting --------------------------------------------------------------------------

export async function publishPartnershipPanel(guild, overrideChannel = null) {
  const cfg = getPartnershipConfig(guild.id);
  const channelId = overrideChannel?.id ?? cfg.panelChannel ?? cfg.ticketsChannel;
  const channel = overrideChannel ?? guild.channels?.cache?.get(channelId) ?? await guild.channels?.fetch?.(channelId).catch(() => null);
  if (!channel?.isTextBased?.() || channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildCategory) {
    throw new UserError('Pick a partnership panel channel in the dashboard first.');
  }
  const payload = buildPanelPayload(guild, cfg);
  let message = null;
  let updated = false;
  if (cfg.panelMessageId && cfg.panelChannel === channel.id && channel.messages?.fetch) {
    const existing = await channel.messages.fetch(cfg.panelMessageId).catch(() => null);
    if (existing) {
      message = await existing.edit(payload);
      updated = true;
    }
  }
  if (!message) message = await channel.send(payload);
  patchGuild(guild.id, { partnerships: { panelChannel: channel.id, panelMessageId: message.id } });
  return { channel, message, messageId: message.id, updated, settings: getGuild(guild.id) };
}

// ---- Applications: accept / deny / close -----------------------------------------------------

export async function acceptPartnershipApplication(client, appId, member, { pingMode = null } = {}) {
  const app = getApplication(appId);
  if (!app) throw new UserError('That partnership request no longer exists.');
  if (app.status === 'approved') throw new UserError('This partnership was already accepted.');
  if (!['review', 'open'].includes(app.status)) throw new UserError('This partnership request is no longer open.');
  const guild = member.guild;
  const cfg = getPartnershipConfig(guild.id);
  if (!isPartnershipStaff(member, cfg)) throw new UserError('Only partnership staff can accept requests.');
  if (!cfg.channel) throw new UserError('Pick a partnerships channel in the dashboard first.');
  const channel = guild.channels?.cache?.get(cfg.channel) ?? await guild.channels?.fetch?.(cfg.channel).catch(() => null);
  if (!channel?.isTextBased?.()) throw new UserError('The partnerships channel does not exist anymore.');
  const mode = PING_MODES.includes(pingMode) ? pingMode : cfg.pingDefault;
  if (mode === 'custom' && !cfg.pingRole) throw new UserError('Pick a custom partner ping role in Partnerships settings before using Custom ping.');
  const ping = buildPingPayload(mode, { roleId: cfg.pingRole });
  const payload = buildPostedPartnerPayload(app, guild, member);
  let posted;
  try {
    posted = await channel.send({
      ...payload,
      ...(ping.prefix.trim() ? { content: ping.prefix.trim() } : {}),
      allowedMentions: ping.allowedMentions,
    });
  } catch (error) {
    throw new UserError(`I could not post the partner ad in <#${cfg.channel}>. Check my Send Messages and Embed Links permissions there.`);
  }
  const updated = updateApplication(app.id, {
    status: 'approved',
    pingOurs: mode,
    acceptedBy: member.id,
    acceptedByName: member.displayName || member.user?.username || 'Staff',
    acceptedAt: Date.now(),
    postedMessageId: posted.id,
    step: 3,
  });
  // Remove the review buttons and announce in the ticket.
  const ticketChannel = guild.channels?.cache?.get(app.channelId) ?? await guild.channels?.fetch?.(app.channelId).catch(() => null);
  if (ticketChannel && app.reviewMessageId && ticketChannel.messages?.fetch) {
    const review = await ticketChannel.messages.fetch(app.reviewMessageId).catch(() => null);
    if (review?.edit) await review.edit({ components: [] }).catch(() => {});
  }
  if (ticketChannel) {
    await ticketChannel.send(buildApprovedPayload(updated, guild, cfg)).catch(() => {});
  }
  // Best effort DM to the applicant.
  const applicant = await client.users?.fetch?.(app.applicantId).catch(() => null);
  if (applicant?.send) {
    await applicant.send({
      embeds: [new EmbedBuilder()
        .setColor(theme(guild.id).colors.success)
        .setTitle('🎉 Partnership accepted')
        .setDescription(`Your server **${app.partnerName}** is now a partner of **${guild.name}**. Your ad is up in <#${cfg.channel}>. Please keep our ad up in your server too.`)],
      allowedMentions: { parse: [] },
    }).catch(() => {});
  }
  return updated;
}

export async function denyPartnershipApplication(client, appId, member, reason = '') {
  const app = getApplication(appId);
  if (!app) throw new UserError('That partnership request no longer exists.');
  if (app.status === 'approved') throw new UserError('This partnership was already accepted.');
  if (!['review', 'open'].includes(app.status)) throw new UserError('This partnership request is no longer open.');
  const guild = member.guild;
  const cfg = getPartnershipConfig(guild.id);
  if (!isPartnershipStaff(member, cfg)) throw new UserError('Only partnership staff can deny requests.');
  const cleanReason = truncate(String(reason ?? '').trim(), 1000);
  if (!cleanReason) throw new UserError('Write why this partnership is denied.');
  const updated = updateApplication(app.id, {
    status: 'denied',
    deniedBy: member.id,
    deniedByName: member.displayName || member.user?.username || 'Staff',
    deniedAt: Date.now(),
    deniedReason: cleanReason,
  });
  const ticketChannel = guild.channels?.cache?.get(app.channelId) ?? await guild.channels?.fetch?.(app.channelId).catch(() => null);
  if (ticketChannel && app.reviewMessageId && ticketChannel.messages?.fetch) {
    const review = await ticketChannel.messages.fetch(app.reviewMessageId).catch(() => null);
    if (review?.edit) await review.edit({ components: [] }).catch(() => {});
  }
  if (ticketChannel) await ticketChannel.send(buildDeniedPayload(updated, guild, cleanReason)).catch(() => {});
  const applicant = await client.users?.fetch?.(app.applicantId).catch(() => null);
  if (applicant?.send) {
    await applicant.send({ content: `Your partnership request for **${guild.name}** was denied.\n**Reason:** ${cleanReason}`, allowedMentions: { parse: [] } }).catch(() => {});
  }
  return updated;
}

export async function closePartnershipTicket(guild, appId, user, cfg = getPartnershipConfig(guild.id)) {
  const app = getApplication(appId);
  if (!app) throw new UserError('That partnership ticket no longer exists.');
  const isStaff = isPartnershipStaff(user?.member ?? user, cfg);
  if (user?.id !== app.applicantId && !isStaff) throw new UserError('Only the applicant or staff can close this ticket.');
  const channel = guild.channels?.cache?.get(app.channelId) ?? await guild.channels?.fetch?.(app.channelId).catch(() => null);
  if (app.status === 'open' || app.status === 'review') {
    updateApplication(app.id, { status: 'closed', closedAt: Date.now() });
  } else {
    updateApplication(app.id, { closedAt: Date.now() });
  }
  if (channel) {
    if (app.channelKind === 'thread' && typeof channel.setLocked === 'function') {
      await channel.setLocked(true, 'Partnership ticket closed').catch(() => {});
      await channel.setArchived(true, 'Partnership ticket closed').catch(() => {});
    } else if (typeof channel.permissionOverwrites?.edit === 'function') {
      await channel.permissionOverwrites.edit(app.applicantId, { ViewChannel: false }, { reason: 'Partnership ticket closed' }).catch(() => {});
    }
  }
  return getApplication(app.id);
}

export function applicationStatusLabel(status) {
  if (status === 'review') return 'Waiting for staff';
  if (status === 'approved') return 'Approved';
  if (status === 'denied') return 'Denied';
  if (status === 'closed') return 'Closed';
  return 'Open';
}

export function buildApplicationsList(guild, applications = listApplications(guild.id, 25)) {
  if (!applications.length) return { content: 'No partnership applications yet.', embeds: [], allowedMentions: { parse: [] } };
  const t = theme(guild.id);
  const lines = applications.slice(0, 20).map((app) => {
    const state = applicationStatusLabel(app.status);
    const who = app.partnerName ? `${app.partnerName} · ${app.partnerMembers ?? '?'} members` : `<@${app.applicantId}>`;
    return `• **${who}** — ${state}${app.acceptedByName ? ` by ${app.acceptedByName}` : ''}`;
  });
  return {
    embeds: [new EmbedBuilder()
      .setColor(t.colors.primary)
      .setTitle('🤝 Partnerships')
      .setDescription(truncate(lines.join('\n'), 4000))],
    allowedMentions: { parse: [] },
  };
}


