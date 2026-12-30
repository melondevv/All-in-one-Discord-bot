// Staff Management 2.0 slash commands: staff warnings, promotions (with automatic announcements),
// performance reviews, the staff leaderboard and staff profiles. Everything is stored and checked
// in src/staffmgmt.js, so the dashboard and the commands read and write the same records.
import {
  MessageFlags,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
} from 'discord.js';
import {
  addStaffPromotion,
  addStaffReview,
  addStaffWarning,
  buildPromotionMessage,
  getStaffLeaderboard,
  getStaffMember,
  getStaffMgmtConfig,
  getStaffPromotion,
  listStaffWarnings,
  markPromotionAnnounced,
  revokeStaffWarning,
} from '../staffmgmt.js';
import { embed, note, reply, theme } from '../theme.js';
import { truncate, UserError } from '../util.js';

const RANGE_CHOICES = [
  { name: 'Last 7 days', value: 7 },
  { name: 'Last 30 days', value: 30 },
  { name: 'Last 90 days', value: 90 },
];

const actorOf = (interaction) => ({
  id: interaction.user.id,
  name: interaction.member?.displayName ?? interaction.user.globalName ?? interaction.user.username,
});

const unix = (ms) => Math.floor(Number(ms) / 1000);
const fmtDate = (ms) => (Number(ms) > 0 ? `<t:${unix(ms)}:d>` : 'Unknown');
const stars = (rating) => `${'⭐'.repeat(Math.max(1, Math.min(5, Number(rating) || 1)))} (${rating}/5)`;

function targetMember(interaction, user) {
  if (!user) throw new UserError('Pick a member first.');
  if (user.bot) throw new UserError("Bots can't be staff members. Pick a human.");
  return user;
}

// Sends the configured promotion announcement to the configured channel, if both are set and the
// bot can post there. Returns true when the message was sent and the promotion marked announced.
export async function announcePromotion(client, guildId, promotionId) {
  const guild = client?.guilds?.cache?.get?.(guildId);
  if (!guild) return false;
  const promotion = getStaffPromotion(guildId, promotionId);
  if (!promotion) return false;
  const config = getStaffMgmtConfig(guildId);
  const channel = config.announceChannelId ? guild.channels?.cache?.get?.(config.announceChannelId) : null;
  if (!channel?.isTextBased?.() || typeof channel.send !== 'function') return false;
  try {
    await channel.send({
      content: buildPromotionMessage(guild, promotion, config),
      allowedMentions: { parse: [], users: [promotion.userId] },
    });
  } catch (error) {
    console.warn(`[staffmgmt] Could not announce promotion #${promotion.id} in ${guildId}: ${error.message}`);
    return false;
  }
  markPromotionAnnounced(guildId, promotion.id, true);
  return true;
}

async function notifyWarning(interaction, targetUser, warning, config) {
  const t = theme(interaction.guildId);
  let dmSent = false;
  if (config.dmOnWarning) {
    try {
      await targetUser.send({
        embeds: [embed(t, {
          tone: 'warning',
          title: 'Staff warning',
          text: `You received a staff warning in **${interaction.guild?.name ?? 'the server'}**.`,
          fields: [
            { name: 'Reason', value: truncate(warning.reason, 1000) },
            { name: 'Points', value: String(warning.points), inline: true },
            { name: 'Issued by', value: truncate(warning.issuedByName, 100), inline: true },
          ],
        })],
      });
      dmSent = true;
    } catch {
      dmSent = false;
    }
  }
  if (config.warnChannelId) {
    const channel = interaction.guild?.channels?.cache?.get?.(config.warnChannelId);
    if (channel?.isTextBased?.()) {
      await channel.send({
        embeds: [embed(t, {
          tone: 'warning',
          title: 'Staff warning issued',
          fields: [
            { name: 'Staff member', value: `<@${warning.userId}>`, inline: true },
            { name: 'Points', value: String(warning.points), inline: true },
            { name: 'Issued by', value: truncate(warning.issuedByName, 100), inline: true },
            { name: 'Reason', value: truncate(warning.reason, 1000) },
          ],
        })],
        allowedMentions: { parse: [], users: [warning.userId] },
      }).catch(() => {});
    }
  }
  return dmSent;
}

const staffCommand = {
  data: new SlashCommandBuilder()
    .setName('staff')
    .setDescription('Staff management: warnings, promotions, reviews and the leaderboard')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand((sub) => sub
      .setName('warn')
      .setDescription('Give a staff member a warning')
      .addUserOption((option) => option.setName('user').setDescription('Staff member').setRequired(true))
      .addStringOption((option) => option.setName('reason').setDescription('Why the warning is being given').setRequired(true).setMaxLength(500))
      .addIntegerOption((option) => option.setName('points').setDescription('Warning points (1-10, default 1)').setMinValue(1).setMaxValue(10)))
    .addSubcommand((sub) => sub
      .setName('warnings')
      .setDescription('Show a staff member\'s warnings')
      .addUserOption((option) => option.setName('user').setDescription('Staff member').setRequired(true)))
    .addSubcommand((sub) => sub
      .setName('remove-warning')
      .setDescription('Revoke a staff warning by its number')
      .addIntegerOption((option) => option.setName('id').setDescription('Warning number').setRequired(true).setMinValue(1)))
    .addSubcommand((sub) => sub
      .setName('promote')
      .setDescription('Record a staff promotion and announce it')
      .addUserOption((option) => option.setName('user').setDescription('Staff member').setRequired(true))
      .addStringOption((option) => option.setName('to').setDescription('New role or rank, e.g. Senior Moderator').setRequired(true).setMaxLength(100))
      .addStringOption((option) => option.setName('from').setDescription('Previous role or rank (default: Staff)').setMaxLength(100))
      .addStringOption((option) => option.setName('note').setDescription('Optional note').setMaxLength(500)))
    .addSubcommand((sub) => sub
      .setName('review')
      .setDescription('Record a performance review for a staff member')
      .addUserOption((option) => option.setName('user').setDescription('Staff member').setRequired(true))
      .addIntegerOption((option) => option.setName('rating').setDescription('Rating from 1 to 5').setRequired(true).setMinValue(1).setMaxValue(5))
      .addStringOption((option) => option.setName('strengths').setDescription('What they do well').setMaxLength(1500))
      .addStringOption((option) => option.setName('improvements').setDescription('What to work on').setMaxLength(1500)))
    .addSubcommand((sub) => sub
      .setName('leaderboard')
      .setDescription('Show the staff leaderboard')
      .addIntegerOption((option) => option.setName('days').setDescription('Time range (default 30 days)').addChoices(...RANGE_CHOICES)))
    .addSubcommand((sub) => sub
      .setName('profile')
      .setDescription('Show a staff member\'s score, warnings, promotions and reviews')
      .addUserOption((option) => option.setName('user').setDescription('Staff member').setRequired(true))),

  async run(interaction) {
    const guildId = interaction.guildId;
    const t = theme(guildId);
    const config = getStaffMgmtConfig(guildId);
    const sub = interaction.options.getSubcommand();

    if (sub === 'warn') {
      const user = targetMember(interaction, interaction.options.getUser('user'));
      const reason = interaction.options.getString('reason', true);
      const points = interaction.options.getInteger('points') ?? 1;
      const warning = addStaffWarning(guildId, user.id, { reason, points, issuedBy: actorOf(interaction) });
      const dmSent = await notifyWarning(interaction, user, warning, config);
      return reply(interaction, {
        embeds: [embed(t, {
          tone: 'warning',
          title: `Staff warning #${warning.id}`,
          text: `<@${user.id}> received a staff warning (${warning.points} point${warning.points === 1 ? '' : 's'}).`,
          fields: [
            { name: 'Reason', value: truncate(warning.reason, 1000) },
            { name: 'DM sent', value: config.dmOnWarning ? (dmSent ? 'Yes' : 'No (DMs closed)') : 'Off', inline: true },
          ],
        })],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'warnings') {
      const user = targetMember(interaction, interaction.options.getUser('user'));
      const warnings = listStaffWarnings(guildId, { userId: user.id, limit: 10 });
      const active = warnings.filter((w) => !w.revoked).length;
      return reply(interaction, {
        embeds: [embed(t, {
          tone: 'info',
          title: `Staff warnings for ${interaction.guild?.members?.cache?.get?.(user.id)?.displayName ?? user.username}`,
          text: warnings.length
            ? `Active warnings: **${active}** of ${warnings.length} shown.`
            : 'No staff warnings on record.',
          fields: warnings.slice(0, 10).map((w) => ({
            name: `#${w.id} · ${w.revoked ? 'Revoked' : `${w.points} point${w.points === 1 ? '' : 's'}`} · ${fmtDate(w.createdAt)}`,
            value: `${truncate(w.reason, 1000)}${w.revoked ? `\nRevoked by ${w.revokedByName ?? 'Unknown'}` : ''}`,
          })),
        })],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'remove-warning') {
      const id = interaction.options.getInteger('id', true);
      const existing = listStaffWarnings(guildId, { limit: 500 }).find((w) => w.id === id);
      if (!existing) throw new UserError(`There is no staff warning #${id} in this server.`);
      const warning = revokeStaffWarning(guildId, id, actorOf(interaction));
      return reply(interaction, {
        embeds: [note(t, 'success', `Staff warning #${warning.id} was revoked.`, 'success')],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'promote') {
      const user = targetMember(interaction, interaction.options.getUser('user'));
      const to = interaction.options.getString('to', true);
      const from = interaction.options.getString('from') ?? 'Staff';
      const noteText = interaction.options.getString('note') ?? '';
      const promotion = addStaffPromotion(guildId, user.id, { fromRole: from, toRole: to, note: noteText, promotedBy: actorOf(interaction) });
      const announced = await announcePromotion(interaction.client, guildId, promotion.id);
      return reply(interaction, {
        embeds: [embed(t, {
          tone: 'success',
          title: `Promotion #${promotion.id}`,
          text: `<@${user.id}> was promoted from **${truncate(from, 100)}** to **${truncate(to, 100)}**.`,
          fields: [
            { name: 'Announcement', value: announced ? 'Posted in the announcement channel' : config.announceChannelId ? 'Not posted (check the channel and permissions)' : 'No announcement channel set', inline: true },
            ...(noteText ? [{ name: 'Note', value: truncate(noteText, 1000) }] : []),
          ],
        })],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'review') {
      const user = targetMember(interaction, interaction.options.getUser('user'));
      const review = addStaffReview(guildId, user.id, {
        rating: interaction.options.getInteger('rating', true),
        strengths: interaction.options.getString('strengths') ?? '',
        improvements: interaction.options.getString('improvements') ?? '',
        reviewedBy: actorOf(interaction),
      });
      return reply(interaction, {
        embeds: [embed(t, {
          tone: 'info',
          title: `Performance review #${review.id}`,
          text: `<@${user.id}> received a review from ${truncate(review.reviewerName, 100)}: ${stars(review.rating)}`,
          fields: [
            ...(review.strengths ? [{ name: 'Strengths', value: truncate(review.strengths, 1000) }] : []),
            ...(review.improvements ? [{ name: 'To work on', value: truncate(review.improvements, 1000) }] : []),
          ],
        })],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'leaderboard') {
      const days = interaction.options.getInteger('days') ?? 30;
      const board = getStaffLeaderboard(interaction.guild, { days });
      if (!board.staff.length) {
        return reply(interaction, {
          embeds: [embed(t, {
            tone: 'info',
            title: 'Staff leaderboard',
            text: 'No staff members yet. Set staff roles in the dashboard under Safety › Staff Management, or use /staff promote or /staff review.',
          })],
        });
      }
      const lines = board.staff.slice(0, 15).map((entry) =>
        `**#${entry.rank}** <@${entry.id}> — **${entry.score} pts**${entry.readyForPromotion ? ' · ready for promotion' : ''}\n\u2003${entry.messages} msgs · ${entry.staffActions} actions · ${entry.tickets} tickets · ${entry.applications} apps · ${entry.warnings} warnings`);
      return reply(interaction, {
        embeds: [embed(t, {
          tone: 'primary',
          title: `Staff leaderboard · last ${days} days`,
          text: lines.join('\n'),
          footer: true,
        })],
        allowedMentions: { parse: [] },
      });
    }

    if (sub === 'profile') {
      const user = targetMember(interaction, interaction.options.getUser('user'));
      const detail = getStaffMember(interaction.guild, user.id);
      const m = detail.member;
      const activeWarnings = detail.warnings.filter((w) => !w.revoked).length;
      const lastReview = detail.reviews[0];
      const lastPromotion = detail.promotions[0];
      return reply(interaction, {
        embeds: [embed(t, {
          tone: 'info',
          title: `${m.name} · staff profile`,
          thumbnail: m.avatarUrl ?? undefined,
          text: m.rank ? `Leaderboard rank **#${m.rank}** · **${m.score} pts** (last ${detail.range.days} days)` : `**${m.score} pts** (last ${detail.range.days} days)`,
          fields: [
            { name: 'Messages', value: String(m.messages), inline: true },
            { name: 'Staff actions', value: String(m.staffActions), inline: true },
            { name: 'Tickets closed', value: String(m.tickets), inline: true },
            { name: 'Applications reviewed', value: String(m.applications), inline: true },
            { name: 'Active warnings', value: `${activeWarnings} (${m.warningPoints} points)`, inline: true },
            { name: 'Avg review rating', value: m.ratingAvg === null ? 'No reviews yet' : `${m.ratingAvg}/5 (${detail.reviews.length})`, inline: true },
            { name: 'Last promotion', value: lastPromotion ? `${truncate(lastPromotion.fromRole, 60)} → ${truncate(lastPromotion.toRole, 60)} (${fmtDate(lastPromotion.createdAt)})` : 'None yet' },
            { name: 'Last review', value: lastReview ? `${stars(lastReview.rating)} by ${truncate(lastReview.reviewerName, 80)} (${fmtDate(lastReview.createdAt)})` : 'No reviews yet' },
            { name: 'Ready for promotion', value: m.readyForPromotion ? `Yes — score is ${m.score}, target ${detail.config?.promotionScore ?? getStaffMgmtConfig(guildId).promotionScore}` : `Not yet (score ${m.score}, target ${detail.config?.promotionScore ?? getStaffMgmtConfig(guildId).promotionScore})`, inline: true },
          ],
        })],
        flags: MessageFlags.Ephemeral,
      });
    }

    throw new UserError('Unknown staff subcommand.');
  },
};

export default {
  name: 'Staff Management',
  slot: 'members',
  module: 'staffmgmt',
  commands: [staffCommand],
  components: {},
};
