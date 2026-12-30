// Dashboard API routes for Staff Management 2.0: the staff leaderboard, warnings, promotions
// (with automatic announcements), performance reviews, config and the staff application template.
//
// SECURITY
// - Every route reads `req.guild.id`, never `req.params.guildId`, so it can only touch the server
//   the request was authorised for.
// - Every route re-checks its page grant (view for GET, edit for everything else), so a stale
//   ROUTE_PAGES entry can never widen access.
// - src/access.js imports STAFF_ROUTE_PATTERNS from this file, so access.js is imported inside the
//   handler (like v15-routes.js) rather than at module load, avoiding an import cycle.
import { recordAudit as defaultRecordAudit } from '../audit.js';
import { embed, theme } from '../theme.js';
import { truncate, UserError } from '../util.js';
import { announcePromotion } from '../features/staffmgmt.js';
import {
  ROSTER_DAYS,
  addStaffPromotion,
  addStaffReview,
  addStaffWarning,
  buildPromotionMessage,
  deleteStaffReview,
  effectiveStaffRoles,
  ensureStaffApplicationForm,
  getStaffLeaderboard,
  getStaffMember,
  getStaffMgmtConfig,
  listStaffPromotions,
  listStaffReviews,
  listStaffWarnings,
  revokeStaffWarning,
  saveStaffMgmtConfig,
} from '../staffmgmt.js';

// Staff pages that may reach these surfaces. src/access.js spreads these into its ROUTE_PAGES.
export const STAFF_ROUTE_PATTERNS = [
  [/^\/staffmgmt(?:\/.*)?$/, 'staffmgmt'],
];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const body = (req) => (isObject(req.body) ? req.body : {});
const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

function memberInfo(guild, userId) {
  const member = guild?.members?.cache?.get?.(userId) ?? null;
  let avatarUrl = null;
  try {
    avatarUrl = member?.user?.displayAvatarURL?.({ size: 64, extension: 'png' }) ?? null;
  } catch {
    avatarUrl = null;
  }
  return {
    name: member?.displayName ?? member?.user?.globalName ?? member?.user?.username ?? `Unknown (${userId})`,
    avatarUrl,
  };
}

const decorate = (guild, row) => ({ ...row, ...memberInfo(guild, row.userId) });

function daysOf(query, fallback = 30) {
  const days = Number.parseInt(query?.days, 10);
  return ROSTER_DAYS.includes(days) ? days : fallback;
}

export function registerStaffRoutes(api, hooks = {}) {
  const { client = null } = hooks;
  const recordAudit = typeof hooks.recordAudit === 'function' ? hooks.recordAudit : defaultRecordAudit;

  const log = (req, action, summary) => {
    try {
      recordAudit(req.guild.id, req.user, action, summary);
    } catch {
      // auditing must never break the action that was already saved
    }
  };

  let accessModule = null;
  const accessOf = async () => {
    accessModule ??= await import('../access.js');
    return accessModule;
  };

  const attach = (verb, path, handler) => {
    const read = verb === 'get';
    api[verb](`/guilds/:guildId${path}`, async (req, res, next) => {
      try {
        const { canEditPage, canViewPage } = await accessOf();
        const allowed = read ? canViewPage(req.access, 'staffmgmt') : canEditPage(req.access, 'staffmgmt');
        if (!allowed) {
          return res.status(403).json({
            error: read ? 'You do not have permission to view this page.' : 'You do not have permission to edit this page.',
          });
        }
        return await handler(req, res);
      } catch (error) {
        return next(error);
      }
    });
  };

  // ---- Overview and config --------------------------------------------------------------------

  attach('get', '/staffmgmt/overview', (req, res) => {
    const days = daysOf(req.query);
    const board = getStaffLeaderboard(req.guild, { days });
    res.json({ ...board, days });
  });

  attach('get', '/staffmgmt/config', (req, res) => {
    const config = getStaffMgmtConfig(req.guild.id);
    res.json({ config, effectiveRoles: effectiveStaffRoles(req.guild.id, config) });
  });

  attach('put', '/staffmgmt/config', (req, res) => {
    const patch = body(req);
    const next = { ...getStaffMgmtConfig(req.guild.id) };
    if (patch.staffRoles !== undefined) {
      if (!Array.isArray(patch.staffRoles)) throw new UserError('Staff roles must be a list of Discord roles.');
      for (const roleId of patch.staffRoles) {
        if (!req.guild.roles.cache.has(roleId)) throw new UserError('One of the chosen staff roles no longer exists in this server. Pick it again from the list.');
      }
      next.staffRoles = patch.staffRoles;
    }
    for (const key of ['announceChannelId', 'warnChannelId']) {
      if (patch[key] === undefined) continue;
      if (patch[key] === null || patch[key] === '') {
        next[key] = null;
        continue;
      }
      if (typeof patch[key] !== 'string' || !req.guild.channels.cache.has(patch[key])) {
        throw new UserError('Pick a channel from this server. If the channel was deleted, clear the field instead.');
      }
      next[key] = patch[key];
    }
    if (patch.promotionMessage !== undefined) {
      if (typeof patch.promotionMessage !== 'string') throw new UserError('The promotion message must be text.');
      if (patch.promotionMessage.length > 800) throw new UserError('Keep the promotion message under 800 characters.');
      next.promotionMessage = patch.promotionMessage;
    }
    if (patch.dmOnWarning !== undefined) {
      if (typeof patch.dmOnWarning !== 'boolean') throw new UserError('Direct message on warning must be on or off.');
      next.dmOnWarning = patch.dmOnWarning;
    }
    if (patch.promotionScore !== undefined) {
      const score = Number(patch.promotionScore);
      if (!Number.isInteger(score) || score < 0 || score > 100_000) {
        throw new UserError('The promotion score must be a whole number from 0 to 100000.');
      }
      next.promotionScore = score;
    }
    const config = saveStaffMgmtConfig(req.guild.id, next);
    log(req, 'settings', 'Saved Staff Management settings');
    res.json({ config, effectiveRoles: effectiveStaffRoles(req.guild.id, config) });
  });

  // Preview text for the promotion message, with the current member's name filled in.
  attach('get', '/staffmgmt/promotion-preview', (req, res) => {
    const config = getStaffMgmtConfig(req.guild.id);
    const preview = buildPromotionMessage(req.guild, {
      userId: req.user.id,
      fromRole: 'Moderator',
      toRole: 'Senior Moderator',
      note: '',
    }, config);
    res.json({ preview });
  });

  // ---- Warnings -------------------------------------------------------------------------------

  attach('get', '/staffmgmt/warnings', (req, res) => {
    const userId = text(req.query.userId, 32);
    const warnings = listStaffWarnings(req.guild.id, { userId: userId || null, limit: 200 });
    res.json({ warnings: warnings.map((entry) => decorate(req.guild, entry)) });
  });

  attach('post', '/staffmgmt/warnings', async (req, res) => {
    const input = body(req);
    const warning = addStaffWarning(req.guild.id, text(input.userId, 32), {
      reason: text(input.reason, 500),
      points: input.points ?? 1,
      issuedBy: { id: req.user.id, name: req.user.globalName ?? req.user.username },
    });
    const config = getStaffMgmtConfig(req.guild.id);
    let dmSent = false;
    let channelSent = false;
    if (client) {
      const t = theme(req.guild.id);
      if (config.dmOnWarning) {
        const user = await client.users.fetch(warning.userId).catch(() => null);
        if (user) {
          dmSent = await user.send({
            embeds: [embed(t, {
              tone: 'warning',
              title: 'Staff warning',
              text: `You received a staff warning in **${req.guild.name}**.`,
              fields: [
                { name: 'Reason', value: truncate(warning.reason, 1000) },
                { name: 'Points', value: String(warning.points), inline: true },
                { name: 'Issued by', value: truncate(warning.issuedByName, 100), inline: true },
              ],
            })],
          }).then(() => true).catch(() => false);
        }
      }
      const channel = config.warnChannelId ? req.guild.channels.cache.get(config.warnChannelId) : null;
      if (channel?.isTextBased?.()) {
        channelSent = await channel.send({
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
        }).catch(() => false).then(Boolean);
      }
    }
    log(req, 'settings', `Issued staff warning #${warning.id} (${warning.points} point${warning.points === 1 ? '' : 's'})`);
    res.status(201).json({ warning: decorate(req.guild, warning), dmSent, channelSent });
  });

  attach('post', '/staffmgmt/warnings/:id/revoke', (req, res) => {
    const warning = revokeStaffWarning(req.guild.id, req.params.id, {
      id: req.user.id,
      name: req.user.globalName ?? req.user.username,
    });
    log(req, 'settings', `Revoked staff warning #${warning.id}`);
    res.json({ warning: decorate(req.guild, warning) });
  });

  // ---- Promotions -----------------------------------------------------------------------------

  attach('get', '/staffmgmt/promotions', (req, res) => {
    const userId = text(req.query.userId, 32);
    const promotions = listStaffPromotions(req.guild.id, { userId: userId || null, limit: 200 });
    res.json({ promotions: promotions.map((entry) => decorate(req.guild, entry)) });
  });

  attach('post', '/staffmgmt/promotions', async (req, res) => {
    const input = body(req);
    const promotion = addStaffPromotion(req.guild.id, text(input.userId, 32), {
      fromRole: text(input.fromRole, 100),
      toRole: text(input.toRole, 100),
      note: text(input.note, 500),
      promotedBy: { id: req.user.id, name: req.user.globalName ?? req.user.username },
    });
    let announced = false;
    if (client) announced = await announcePromotion(client, req.guild.id, promotion.id);
    const updated = listStaffPromotions(req.guild.id, { userId: promotion.userId, limit: 50 }).find((entry) => entry.id === promotion.id) ?? promotion;
    const config = getStaffMgmtConfig(req.guild.id);
    log(req, 'settings', `Promoted a staff member to ${promotion.toRole}`);
    res.status(201).json({
      promotion: decorate(req.guild, updated),
      announced,
      announceChannelId: config.announceChannelId,
      preview: buildPromotionMessage(req.guild, updated, config),
    });
  });

  // ---- Performance reviews --------------------------------------------------------------------

  attach('get', '/staffmgmt/reviews', (req, res) => {
    const userId = text(req.query.userId, 32);
    const reviews = listStaffReviews(req.guild.id, { userId: userId || null, limit: 200 });
    res.json({ reviews: reviews.map((entry) => decorate(req.guild, entry)) });
  });

  attach('post', '/staffmgmt/reviews', (req, res) => {
    const input = body(req);
    const review = addStaffReview(req.guild.id, text(input.userId, 32), {
      rating: Number(input.rating),
      strengths: text(input.strengths, 1500),
      improvements: text(input.improvements, 1500),
      periodFrom: input.periodFrom ?? null,
      periodTo: input.periodTo ?? null,
      reviewedBy: { id: req.user.id, name: req.user.globalName ?? req.user.username },
    });
    log(req, 'settings', `Added a performance review (${review.rating}/5)`);
    res.status(201).json({ review: decorate(req.guild, review) });
  });

  attach('delete', '/staffmgmt/reviews/:id', (req, res) => {
    deleteStaffReview(req.guild.id, req.params.id);
    log(req, 'settings', `Deleted performance review #${Number(req.params.id) || 0}`);
    res.json({ removed: true });
  });

  // ---- Staff applications (template in the Applications module) --------------------------------

  attach('post', '/staffmgmt/applications/template', (req, res) => {
    const result = ensureStaffApplicationForm(req.guild.id, { guild: req.guild, member: req.member });
    if (result.created) log(req, 'settings', 'Created the Staff Application form');
    res.status(result.created ? 201 : 200).json(result);
  });

  // ---- One staff member -----------------------------------------------------------------------

  attach('get', '/staffmgmt/member/:userId', (req, res) => {
    const days = daysOf(req.query);
    const detail = getStaffMember(req.guild, req.params.userId, { days });
    res.json({
      ...detail,
      member: decorate(req.guild, { userId: detail.member.id, ...detail.member }),
      warnings: detail.warnings.map((entry) => decorate(req.guild, entry)),
      promotions: detail.promotions.map((entry) => decorate(req.guild, entry)),
      reviews: detail.reviews.map((entry) => decorate(req.guild, entry)),
    });
  });
}

export default { STAFF_ROUTE_PATTERNS, registerStaffRoutes };
