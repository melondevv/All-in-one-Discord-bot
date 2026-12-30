// Staff Management 2.0: staff warnings, promotions, performance reviews, a points-based staff
// leaderboard, staff application templates and configurable automatic promotion announcements.
//
// Everything here is deterministic: the leaderboard score is a fixed weighted sum of recorded
// numbers (messages, staff actions, tickets, application reviews, review ratings and active
// warnings), and the same inputs always produce the same score. Nothing is guessed.
import { db, sql } from './db.js';
import { getMemberActivity } from './analytics.js';
import { getAccountabilityConfig } from './accountability.js';
import { createForm, listForms } from './applications.js';
import { defaults, getGuild, guildSchema, patchGuild } from './settings.js';
import { fill, ID_RE, truncate, UserError } from './util.js';

// ---------------------------------------------------------------------------------------------
// Schema (created on import, additive only)

db.exec(`
  CREATE TABLE IF NOT EXISTS staff_warnings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    points INTEGER NOT NULL DEFAULT 1,
    issued_by_id TEXT,
    issued_by_name TEXT,
    created_at INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    revoked_by_id TEXT,
    revoked_by_name TEXT,
    revoked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_staff_warnings_guild ON staff_warnings (guild_id, user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS staff_promotions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    from_role TEXT NOT NULL,
    to_role TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    promoted_by_id TEXT,
    promoted_by_name TEXT,
    announced INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_staff_promotions_guild ON staff_promotions (guild_id, user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS staff_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    period_from INTEGER,
    period_to INTEGER,
    rating INTEGER NOT NULL,
    strengths TEXT NOT NULL DEFAULT '',
    improvements TEXT NOT NULL DEFAULT '',
    reviewer_id TEXT,
    reviewer_name TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_staff_reviews_guild ON staff_reviews (guild_id, user_id, created_at DESC);
`);

export const WARNING_POINTS = Object.freeze({ min: 1, max: 10 });
export const REVIEW_RATING = Object.freeze({ min: 1, max: 5 });
export const ROSTER_DAYS = [7, 30, 90];

// Fixed, documented weights. The dashboard and the /staff leaderboard print these so anyone can
// check why a member has their score.
export const SCORE_WEIGHTS = Object.freeze({
  message: 1,
  staffAction: 2,
  ticket: 2,
  application: 3,
  reviewStar: 2,
  activeWarning: -5,
  note: 'Score = messages + 2×staff actions + 2×closed tickets + 3×application reviews + 2×review stars − 5×active warnings (minimum 0).',
});

export const DEFAULT_PROMOTION_MESSAGE = '🎉 {user} has been promoted from **{from}** to **{to}**!';

// ---------------------------------------------------------------------------------------------
// Small helpers

const DAY_MS = 86_400_000;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const idOf = (value) => (typeof value === 'string' && ID_RE.test(value.trim()) ? value.trim() : null);

function idList(value, max = 25) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const id = idOf(item);
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

function cleanText(value, max) {
  return truncate(String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim(), max);
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function actorOf(actor) {
  if (!actor) return { id: null, name: 'Unknown' };
  return {
    id: idOf(actor.id ?? actor.userId ?? actor.user?.id),
    name: cleanText(actor.name ?? actor.displayName ?? actor.username ?? actor.user?.username, 100) || 'Unknown',
  };
}

function memberOf(guild, userId) {
  try {
    return guild?.members?.cache?.get?.(userId) ?? null;
  } catch {
    return null;
  }
}

function memberName(member, fallback) {
  return cleanText(member?.displayName ?? member?.user?.globalName ?? member?.user?.username, 100) || fallback || 'Unknown';
}

function memberAvatar(member) {
  try {
    return member?.user?.displayAvatarURL?.({ size: 64, extension: 'png' }) ?? null;
  } catch {
    return null;
  }
}

// Queries against tables owned by other modules (staff_activity, ticket_transcripts,
// application_submissions) return [] if those tables are absent, so the module also works alone.
function safeAll(query, ...params) {
  try {
    return sql(query).all(...params);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Config. Lives in the server's settings under `staffmgmt`, so it is validated by the same schema
// as every other setting, shows up in the audit log and travels with export/import.

export function defaultStaffMgmtConfig() {
  return structuredClone(defaults(guildSchema.staffmgmt));
}

export function getStaffMgmtConfig(guildId) {
  if (!guildId) return defaultStaffMgmtConfig();
  try {
    return getGuild(String(guildId)).staffmgmt;
  } catch {
    return defaultStaffMgmtConfig();
  }
}

export function saveStaffMgmtConfig(guildId, patch = {}) {
  if (!guildId) throw new UserError('Staff management settings need a server.');
  const current = getStaffMgmtConfig(guildId);
  const source = isObject(patch) ? patch : {};
  const merged = { ...current, ...source };
  if (source.promotionMessage !== undefined && cleanText(source.promotionMessage, 800) === '') {
    merged.promotionMessage = DEFAULT_PROMOTION_MESSAGE;
  }
  return patchGuild(String(guildId), { staffmgmt: merged }).staffmgmt;
}

// The roles treated as staff: Staff Management's own roles, falling back to Staff Accountability's
// staff roles when none are chosen here, so an existing setup keeps working.
export function effectiveStaffRoles(guildId, config = getStaffMgmtConfig(guildId)) {
  if (config.staffRoles?.length) return config.staffRoles;
  try {
    return getAccountabilityConfig(guildId).staffRoles ?? [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Warnings

function mapWarning(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    userId: row.user_id,
    reason: row.reason,
    points: Number(row.points) || 1,
    issuedById: row.issued_by_id ?? null,
    issuedByName: row.issued_by_name ?? 'Unknown',
    createdAt: Number(row.created_at) || 0,
    revoked: Boolean(row.revoked),
    revokedById: row.revoked_by_id ?? null,
    revokedByName: row.revoked_by_name ?? null,
    revokedAt: row.revoked_at ? Number(row.revoked_at) : null,
  };
}

export function addStaffWarning(guildId, userId, { reason, points = 1, issuedBy = null, now = Date.now() } = {}) {
  const gid = String(guildId ?? '');
  const uid = idOf(userId);
  if (!gid) throw new UserError('Staff warnings need a server.');
  if (!uid) throw new UserError('Pick a valid server member for the warning.');
  const text = cleanText(reason, 500);
  if (!text) throw new UserError('Write a reason for the staff warning.');
  const weight = clampInt(points, WARNING_POINTS.min, WARNING_POINTS.max, 1);
  const actor = actorOf(issuedBy);
  const result = sql(
    `INSERT INTO staff_warnings (guild_id, user_id, reason, points, issued_by_id, issued_by_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(gid, uid, text, weight, actor.id, actor.name, Number(now) || Date.now());
  return mapWarning(sql('SELECT * FROM staff_warnings WHERE id = ?').get(Number(result.lastInsertRowid)));
}

export function getStaffWarning(guildId, id) {
  return mapWarning(sql('SELECT * FROM staff_warnings WHERE guild_id = ? AND id = ?').get(String(guildId), Number(id)));
}

export function revokeStaffWarning(guildId, id, actor = null, now = Date.now()) {
  const warning = getStaffWarning(guildId, id);
  if (!warning) throw new UserError('That staff warning no longer exists.');
  if (warning.revoked) return warning;
  const who = actorOf(actor);
  sql('UPDATE staff_warnings SET revoked = 1, revoked_by_id = ?, revoked_by_name = ?, revoked_at = ? WHERE guild_id = ? AND id = ?')
    .run(who.id, who.name, Number(now) || Date.now(), String(guildId), warning.id);
  return getStaffWarning(guildId, id);
}

export function listStaffWarnings(guildId, { userId = null, includeRevoked = true, limit = 100 } = {}) {
  const capped = clampInt(limit, 1, 500, 100);
  const uid = userId ? idOf(userId) : null;
  if (userId && !uid) return [];
  const rows = uid
    ? sql('SELECT * FROM staff_warnings WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(String(guildId), uid, capped)
    : sql('SELECT * FROM staff_warnings WHERE guild_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(String(guildId), capped);
  return rows.map(mapWarning).filter((w) => includeRevoked || !w.revoked);
}

export function countActiveWarnings(guildId, userId) {
  const row = sql('SELECT COUNT(*) AS count, COALESCE(SUM(points), 0) AS points FROM staff_warnings WHERE guild_id = ? AND user_id = ? AND revoked = 0')
    .get(String(guildId), String(userId));
  return { count: Number(row?.count) || 0, points: Number(row?.points) || 0 };
}

// ---------------------------------------------------------------------------------------------
// Promotions

function mapPromotion(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    userId: row.user_id,
    fromRole: row.from_role,
    toRole: row.to_role,
    note: row.note ?? '',
    promotedById: row.promoted_by_id ?? null,
    promotedByName: row.promoted_by_name ?? 'Unknown',
    announced: Boolean(row.announced),
    createdAt: Number(row.created_at) || 0,
  };
}

export function addStaffPromotion(guildId, userId, { fromRole, toRole, note = '', promotedBy = null, now = Date.now() } = {}) {
  const gid = String(guildId ?? '');
  const uid = idOf(userId);
  if (!gid) throw new UserError('Staff promotions need a server.');
  if (!uid) throw new UserError('Pick a valid server member to promote.');
  const from = cleanText(fromRole, 100);
  const to = cleanText(toRole, 100);
  if (!to) throw new UserError('Say what role the member is being promoted to.');
  const actor = actorOf(promotedBy);
  const result = sql(
    `INSERT INTO staff_promotions (guild_id, user_id, from_role, to_role, note, promoted_by_id, promoted_by_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(gid, uid, from || 'Staff', to, cleanText(note, 500), actor.id, actor.name, Number(now) || Date.now());
  return mapPromotion(sql('SELECT * FROM staff_promotions WHERE id = ?').get(Number(result.lastInsertRowid)));
}

export function getStaffPromotion(guildId, id) {
  return mapPromotion(sql('SELECT * FROM staff_promotions WHERE guild_id = ? AND id = ?').get(String(guildId), Number(id)));
}

export function markPromotionAnnounced(guildId, id, announced = true) {
  sql('UPDATE staff_promotions SET announced = ? WHERE guild_id = ? AND id = ?').run(announced ? 1 : 0, String(guildId), Number(id));
  return getStaffPromotion(guildId, id);
}

export function listStaffPromotions(guildId, { userId = null, limit = 100 } = {}) {
  const capped = clampInt(limit, 1, 500, 100);
  const uid = userId ? idOf(userId) : null;
  if (userId && !uid) return [];
  const rows = uid
    ? sql('SELECT * FROM staff_promotions WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(String(guildId), uid, capped)
    : sql('SELECT * FROM staff_promotions WHERE guild_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(String(guildId), capped);
  return rows.map(mapPromotion);
}

// The announcement text with placeholders filled: {user}, {user.name}, {user.id}, {server},
// {from}, {to}, {note}. Never @everyone: the template is plain text and mentions only the member.
export function buildPromotionMessage(guild, promotion, config = null) {
  const template = config?.promotionMessage || DEFAULT_PROMOTION_MESSAGE;
  const member = guild ? memberOf(guild, promotion.userId) : null;
  const name = memberName(member, 'A staff member');
  const text = fill(template, {
    user: `<@${promotion.userId}>`,
    'user.name': name,
    'user.id': promotion.userId,
    server: guild?.name ?? 'the server',
    from: promotion.fromRole,
    to: promotion.toRole,
    note: promotion.note || '',
  });
  return truncate(text.replace(/@everyone|@here/g, (m) => `${m[0]}\u200b${m.slice(1)}`), 2000);
}

// ---------------------------------------------------------------------------------------------
// Performance reviews

function mapReview(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    userId: row.user_id,
    periodFrom: row.period_from ? Number(row.period_from) : null,
    periodTo: row.period_to ? Number(row.period_to) : null,
    rating: Number(row.rating) || 1,
    strengths: row.strengths ?? '',
    improvements: row.improvements ?? '',
    reviewerId: row.reviewer_id ?? null,
    reviewerName: row.reviewer_name ?? 'Unknown',
    createdAt: Number(row.created_at) || 0,
  };
}

export function addStaffReview(guildId, userId, {
  rating,
  strengths = '',
  improvements = '',
  periodFrom = null,
  periodTo = null,
  reviewedBy = null,
  now = Date.now(),
} = {}) {
  const gid = String(guildId ?? '');
  const uid = idOf(userId);
  if (!gid) throw new UserError('Staff reviews need a server.');
  if (!uid) throw new UserError('Pick a valid server member for the review.');
  const stars = Number(rating);
  if (!Number.isInteger(stars) || stars < REVIEW_RATING.min || stars > REVIEW_RATING.max) {
    throw new UserError(`The review rating must be a whole number from ${REVIEW_RATING.min} to ${REVIEW_RATING.max}.`);
  }
  const stamp = Number(now) || Date.now();
  let from = Number.isFinite(Number(periodFrom)) && Number(periodFrom) > 0 ? Number(periodFrom) : stamp - 30 * DAY_MS;
  let to = Number.isFinite(Number(periodTo)) && Number(periodTo) > 0 ? Number(periodTo) : stamp;
  if (from > to) [from, to] = [to, from];
  const actor = actorOf(reviewedBy);
  const result = sql(
    `INSERT INTO staff_reviews (guild_id, user_id, period_from, period_to, rating, strengths, improvements, reviewer_id, reviewer_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(gid, uid, from, to, stars, cleanText(strengths, 1500), cleanText(improvements, 1500), actor.id, actor.name, stamp);
  return mapReview(sql('SELECT * FROM staff_reviews WHERE id = ?').get(Number(result.lastInsertRowid)));
}

export function getStaffReview(guildId, id) {
  return mapReview(sql('SELECT * FROM staff_reviews WHERE guild_id = ? AND id = ?').get(String(guildId), Number(id)));
}

export function deleteStaffReview(guildId, id) {
  const review = getStaffReview(guildId, id);
  if (!review) throw new UserError('That staff review no longer exists.');
  sql('DELETE FROM staff_reviews WHERE guild_id = ? AND id = ?').run(String(guildId), review.id);
  return true;
}

export function listStaffReviews(guildId, { userId = null, limit = 100 } = {}) {
  const capped = clampInt(limit, 1, 500, 100);
  const uid = userId ? idOf(userId) : null;
  if (userId && !uid) return [];
  const rows = uid
    ? sql('SELECT * FROM staff_reviews WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(String(guildId), uid, capped)
    : sql('SELECT * FROM staff_reviews WHERE guild_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(String(guildId), capped);
  return rows.map(mapReview);
}

// ---------------------------------------------------------------------------------------------
// Staff applications: a ready-made form in the existing Applications module.

export const STAFF_APPLICATION_QUESTIONS = Object.freeze([
  { id: 'about', label: 'Tell us about yourself (name/username, age, timezone)', type: 'short', required: true },
  { id: 'why', label: 'Why do you want to join the staff team?', type: 'long', required: true },
  { id: 'experience', label: 'What experience do you have moderating or managing a community?', type: 'long', required: true },
  { id: 'scenario', label: 'A member is breaking the rules in general chat. What do you do?', type: 'long', required: true },
  { id: 'hours', label: 'How many hours a week can you be active?', type: 'short', required: true },
  { id: 'extra', label: 'Anything else we should know?', type: 'long', required: false },
]);

export function ensureStaffApplicationForm(guildId, { guild = null, member = null } = {}) {
  const existing = listForms(String(guildId)).find((form) => form.name === 'Staff Application');
  if (existing) return { form: existing, created: false };
  const form = createForm(String(guildId), {
    name: 'Staff Application',
    description: 'Apply to join the staff team. We read every application and reply by direct message.',
    questions: STAFF_APPLICATION_QUESTIONS.map((question) => ({ ...question })),
    settings: { dmOnDecision: true },
  }, { guild, member });
  return { form, created: true };
}

// ---------------------------------------------------------------------------------------------
// Staff leaderboard and member details

// The staff members to report on: everyone holding one of the configured staff roles, plus anyone
// with a recorded warning, promotion, review or staff action. Bots are skipped.
export function staffIdsFor(guild, roleIds, extraIds = []) {
  const idSet = new Set(roleIds);
  const ids = new Set();
  for (const member of guild?.members?.cache?.values?.() ?? []) {
    if (member?.user?.bot) continue;
    if (idSet.size && [...member.roles.cache.keys()].some((roleId) => idSet.has(roleId))) ids.add(member.id);
  }
  for (const id of extraIds) if (id) ids.add(id);
  return ids;
}

export function getStaffLeaderboard(guild, { days = 30, now = Date.now() } = {}) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  if (!guildId) throw new UserError('The staff leaderboard needs a server.');
  const guildObject = guild && typeof guild === 'object' ? guild : null;
  const range = ROSTER_DAYS.includes(Number(days)) ? Number(days) : 30;
  const end = Number(now) || Date.now();
  const from = end - range * DAY_MS;
  const config = getStaffMgmtConfig(guildId);
  const roles = effectiveStaffRoles(guildId, config);

  const extraIds = new Set();
  for (const row of safeAll('SELECT DISTINCT user_id AS id FROM staff_warnings WHERE guild_id = ?', guildId)) extraIds.add(row.id);
  for (const row of safeAll('SELECT DISTINCT user_id AS id FROM staff_promotions WHERE guild_id = ?', guildId)) extraIds.add(row.id);
  for (const row of safeAll('SELECT DISTINCT user_id AS id FROM staff_reviews WHERE guild_id = ?', guildId)) extraIds.add(row.id);
  for (const row of safeAll('SELECT DISTINCT actor_id AS id FROM staff_activity WHERE guild_id = ? AND created_at >= ? AND created_at <= ?', guildId, from, end)) extraIds.add(row.id);

  const ids = staffIdsFor(guildObject, roles, [...extraIds]);
  const memberActivity = getMemberActivity(guildId, range, end);
  return buildLeaderboard({ guild: guildObject, guildId, ids, roles, config, days: range, from, to: end, memberActivity });
}

function buildLeaderboard({ guild, guildId, ids, roles, config, days, from, to, memberActivity }) {
  const activityByUser = new Map((memberActivity ?? []).map((row) => [row.userId, row]));
  const actionRows = safeAll(
    'SELECT actor_id AS id, COUNT(*) AS count FROM staff_activity WHERE guild_id = ? AND created_at >= ? AND created_at <= ? GROUP BY actor_id',
    guildId, from, to,
  );
  const ticketRows = safeAll(
    'SELECT claimed_by AS id, COUNT(*) AS count FROM ticket_transcripts WHERE guild_id = ? AND claimed_by IS NOT NULL AND closed_at >= ? AND closed_at <= ? GROUP BY claimed_by',
    guildId, from, to,
  );
  const appRows = safeAll(
    'SELECT reviewer_id AS id, COUNT(*) AS count FROM application_submissions WHERE guild_id = ? AND reviewer_id IS NOT NULL AND reviewed_at >= ? AND reviewed_at <= ? GROUP BY reviewer_id',
    guildId, from, to,
  );
  const actionMap = new Map(actionRows.map((row) => [row.id, Number(row.count) || 0]));
  const ticketMap = new Map(ticketRows.map((row) => [row.id, Number(row.count) || 0]));
  const appMap = new Map(appRows.map((row) => [row.id, Number(row.count) || 0]));

  const staff = [];
  for (const id of ids) {
    const member = guild ? memberOf(guild, id) : null;
    const activity = activityByUser.get(id) ?? { messages: 0, voiceMinutes: 0, activeDays: 0 };
    const messages = Number(activity.messages) || 0;
    const voiceMinutes = Number(activity.voiceMinutes) || 0;
    const staffActions = actionMap.get(id) ?? 0;
    const tickets = ticketMap.get(id) ?? 0;
    const applications = appMap.get(id) ?? 0;
    const warnings = countActiveWarnings(guildId, id);
    const reviews = listStaffReviews(guildId, { userId: id, limit: 500 });
    const ratingSum = reviews.reduce((sum, review) => sum + review.rating, 0);
    const ratingAvg = reviews.length ? Math.round((ratingSum / reviews.length) * 10) / 10 : null;
    const promotions = listStaffPromotions(guildId, { userId: id, limit: 500 });
    const warningsInRange = safeAll(
      'SELECT COUNT(*) AS count FROM staff_warnings WHERE guild_id = ? AND user_id = ? AND created_at >= ? AND created_at <= ?',
      guildId, id, from, to,
    )[0]?.count;
    const score = Math.max(
      0,
      SCORE_WEIGHTS.message * messages
        + SCORE_WEIGHTS.staffAction * staffActions
        + SCORE_WEIGHTS.ticket * tickets
        + SCORE_WEIGHTS.application * applications
        + SCORE_WEIGHTS.reviewStar * ratingSum
        + SCORE_WEIGHTS.activeWarning * warnings.count,
    );
    staff.push({
      id,
      name: memberName(member, `Unknown (${id})`),
      avatarUrl: memberAvatar(member),
      roles: rolesOf(guild, member, roles),
      inServer: Boolean(member),
      messages,
      voiceMinutes,
      activeDays: Number(activity.activeDays) || 0,
      staffActions,
      tickets,
      applications,
      warnings: warnings.count,
      warningPoints: warnings.points,
      warningsInRange: Number(warningsInRange) || 0,
      reviews: reviews.length,
      ratingAvg,
      ratingSum,
      promotions: promotions.length,
      lastPromotionAt: promotions[0]?.createdAt ?? null,
      score,
      readyForPromotion: warnings.count === 0 && score >= config.promotionScore,
    });
  }

  staff.sort((a, b) => b.score - a.score || b.messages - a.messages || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  staff.forEach((entry, index) => { entry.rank = index + 1; });

  return {
    guildId,
    range: { days, from, to },
    staff,
    config,
    roles,
    totals: {
      staff: staff.length,
      score: staff.reduce((sum, entry) => sum + entry.score, 0),
      messages: staff.reduce((sum, entry) => sum + entry.messages, 0),
      staffActions: staff.reduce((sum, entry) => sum + entry.staffActions, 0),
      warnings: staff.reduce((sum, entry) => sum + entry.warnings, 0),
      ready: staff.filter((entry) => entry.readyForPromotion).length,
    },
    formula: SCORE_WEIGHTS,
  };
}

function rolesOf(guild, member, staffRoles) {
  if (!member) return [];
  const set = new Set(staffRoles);
  const out = [];
  for (const roleId of member.roles?.cache?.keys?.() ?? []) {
    if (!set.has(roleId)) continue;
    const role = guild?.roles?.cache?.get?.(roleId) ?? member.roles.cache.get?.(roleId);
    out.push({ id: roleId, name: role?.name ?? `Role ${roleId}` });
  }
  return out;
}

// Everything about one staff member: their leaderboard row, warnings, promotions and reviews.
export function getStaffMember(guild, userId, { days = 30, now = Date.now() } = {}) {
  const guildId = typeof guild === 'string' ? guild : guild?.id;
  const uid = idOf(userId);
  if (!guildId) throw new UserError('A staff profile needs a server.');
  if (!uid) throw new UserError('That staff member ID is not valid.');
  const roster = getStaffLeaderboard(guild, { days, now });
  const member = guild && typeof guild === 'object' ? memberOf(guild, uid) : null;
  let row = roster.staff.find((entry) => entry.id === uid);
  if (!row) {
    // Not on the roster yet: build an empty row so the profile still opens.
    row = {
      id: uid,
      name: memberName(member, `Unknown (${uid})`),
      avatarUrl: memberAvatar(member),
      roles: [], inServer: Boolean(member),
      messages: 0, voiceMinutes: 0, activeDays: 0, staffActions: 0, tickets: 0, applications: 0,
      warnings: countActiveWarnings(guildId, uid).count,
      warningPoints: countActiveWarnings(guildId, uid).points,
      warningsInRange: 0, reviews: 0, ratingAvg: null, ratingSum: 0, promotions: 0, lastPromotionAt: null,
      score: 0, readyForPromotion: false, rank: null,
    };
  }
  return {
    member: row,
    warnings: listStaffWarnings(guildId, { userId: uid }),
    promotions: listStaffPromotions(guildId, { userId: uid }),
    reviews: listStaffReviews(guildId, { userId: uid }),
    range: roster.range,
  };
}
