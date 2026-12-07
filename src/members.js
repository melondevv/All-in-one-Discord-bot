// Advanced member management: server directory search, full member profiles, internal staff
// notes, and hierarchy-safe role editing.
//
// Everything here is scoped to one guild. The extended tables (member_notes,
// punishment_approvals, warning_points, application_submissions) are created by advanced-db.js,
// so a read that happens before they exist returns nothing instead of taking the page down. Table
// shapes are read with PRAGMA, which keeps a rename or an extra column from breaking the dashboard.
import { PermissionFlagsBits as P } from 'discord.js';
import { sql } from './db.js';
import { levelInfo } from './features/leveling.js';
import { auditReason, givenRoleProblem, ID_RE, moderationBlock, UserError } from './util.js';

const MOD_STATUSES = new Set(['all', 'active_punishment', 'warned', 'pending_request', 'clean']);
const SORTS = new Set(['joined_desc', 'joined_asc', 'name_asc', 'cases_desc']);
const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const SEARCH_FETCH_LIMIT = 50;
const MAX_NOTE_LENGTH = 2_000;
const MAX_ROLE_CHANGES = 50;
const MAX_HISTORY = 500;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const asString = (value) => (typeof value === 'string' ? value : '');
const asTimestamp = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

// ---- SQLite helpers -------------------------------------------------------------------------

function safeAll(text, ...args) {
  try {
    return sql(text).all(...args);
  } catch {
    return [];
  }
}

function safeGet(text, ...args) {
  try {
    return sql(text).get(...args);
  } catch {
    return undefined;
  }
}

// Column names of a table, or an empty set when it does not exist (yet). Missing tables are not
// cached, so a migration that runs later in the same process is still picked up.
const columnCache = new Map();
function tableColumns(table) {
  if (columnCache.has(table)) return columnCache.get(table);
  const columns = new Set(safeAll(`PRAGMA table_info(${table})`).map((row) => row.name));
  if (columns.size > 0) columnCache.set(table, columns);
  return columns;
}

// Inserts the values whose keys match real columns. The table name is one of this file's own
// constants, never user input.
function insertRow(table, values) {
  const columns = tableColumns(table);
  if (columns.size === 0) {
    throw new UserError('That feature is not set up yet. Restart the bot once, then try again.');
  }
  const keys = Object.keys(values).filter((key) => columns.has(key) && values[key] !== undefined);
  if (keys.length === 0) throw new UserError('That change could not be saved. Restart the bot and try again.');
  const text = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  const result = sql(text).run(...keys.map((key) => values[key]));
  return Number(result.lastInsertRowid);
}

const countMap = (rows) => new Map(rows.map((row) => [String(row.user_id), Number(row.count ?? row.n ?? 0) || 0]));

// ---- Warning points -------------------------------------------------------------------------

// warning_points is either one row per user (a total) or one row per warning. Points for a warning
// stop counting when it is no longer active or its expiry has passed.
let warningPlanCache;
function warningPlan() {
  if (warningPlanCache !== undefined) return warningPlanCache;
  const columns = tableColumns('warning_points');
  if (columns.size === 0) return null; // do not cache: the table may still be created
  if (!columns.has('guild_id') || !columns.has('user_id') || !columns.has('points')) {
    warningPlanCache = null;
    return null;
  }
  const filters = ['guild_id = ?'];
  let usesNow = false;
  if (columns.has('active')) filters.push('active = 1');
  if (columns.has('expires_at')) {
    filters.push('(expires_at IS NULL OR expires_at > ?)');
    usesNow = true;
  }
  warningPlanCache = { where: filters.join(' AND '), usesNow };
  return warningPlanCache;
}

function warningPointsByUser(guildId, now = Date.now()) {
  const plan = warningPlan();
  if (!plan) return new Map();
  const args = plan.usesNow ? [guildId, now] : [guildId];
  const rows = safeAll(
    `SELECT user_id, SUM(points) AS points FROM warning_points WHERE ${plan.where} GROUP BY user_id`,
    ...args,
  );
  return new Map(rows.map((row) => [String(row.user_id), Number(row.points) || 0]));
}

function warningPointsFor(guildId, userId, fallback, now = Date.now()) {
  const plan = warningPlan();
  if (!plan) return fallback;
  const args = plan.usesNow ? [guildId, now, userId] : [guildId, userId];
  const row = safeGet(`SELECT SUM(points) AS points FROM warning_points WHERE ${plan.where} AND user_id = ?`, ...args);
  return row ? Number(row.points) || 0 : fallback;
}

// ---- Approval requests ----------------------------------------------------------------------

// Null means the table does not exist; '' means it exists but has no status column (then every
// stored request counts as pending).
function approvalPendingFilter() {
  const columns = tableColumns('punishment_approvals');
  if (columns.size === 0) return null;
  return columns.has('status') ? " AND status = 'pending'" : '';
}

function pendingApprovalsByUser(guildId) {
  const filter = approvalPendingFilter();
  if (filter === null) return new Map();
  return countMap(safeAll(
    `SELECT user_id, COUNT(*) AS count FROM punishment_approvals WHERE guild_id = ?${filter} GROUP BY user_id`,
    guildId,
  ));
}

// ---- Shape helpers --------------------------------------------------------------------------

const displayNameOf = (member) => member.displayName ?? member.user.globalName ?? member.user.username;

const avatarOf = (source, size = 64) => {
  if (typeof source?.displayAvatarURL === 'function') return source.displayAvatarURL({ size, extension: 'png' });
  if (typeof source?.user?.displayAvatarURL === 'function') return source.user.displayAvatarURL({ size, extension: 'png' });
  return null;
};

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function matchesQuery(member, term) {
  if (!term) return true;
  if (member.id === term || member.id.startsWith(term)) return true;
  const lower = term.toLowerCase();
  return [member.user.username, member.user.globalName, member.displayName, member.nickname]
    .some((value) => typeof value === 'string' && value.toLowerCase().includes(lower));
}

// A member's roles, highest position first. `assignable` means the bot's own top role is above it.
function roleList(member) {
  const me = member.guild.members.me;
  return [...member.roles.cache.values()]
    .filter((role) => role.id !== member.guild.id)
    .sort((a, b) => b.position - a.position)
    .map((role) => ({
      id: role.id,
      name: role.name,
      color: role.color ? role.hexColor : null,
      position: role.position,
      managed: Boolean(role.managed),
      assignable: !role.managed && Boolean(me) && me.roles.highest.comparePositionTo(role) > 0,
    }));
}

function caseExpiry(row) {
  if (Number.isFinite(row.expires_at)) return row.expires_at;
  if (Number.isFinite(row.duration) && row.duration > 0) return row.created_at + row.duration;
  return null;
}

function mapCase(guild, row, now) {
  const expiresAt = caseExpiry(row);
  const expired = expiresAt !== null && expiresAt <= now;
  return {
    id: Number(row.id),
    action: String(row.action ?? 'case'),
    reason: row.reason ?? null,
    duration: Number.isFinite(row.duration) ? row.duration : null,
    points: Number(row.points ?? 0) || 0,
    createdAt: Number(row.created_at) || null,
    expiresAt,
    active: Boolean(row.active) && !expired,
    moderatorId: String(row.mod_id ?? ''),
    moderator: guild.client.users.cache.get(String(row.mod_id ?? ''))?.username ?? null,
  };
}

function noteRow(note) {
  return {
    id: Number(note.id),
    note: String(note.note ?? note.body ?? note.content ?? note.text ?? ''),
    authorId: note.author_id ?? note.moderator_id ?? note.created_by ?? null,
    authorName: note.author_name ?? note.moderator_name ?? note.author ?? 'Staff',
    createdAt: Number(note.created_at ?? note.createdAt ?? 0) || null,
  };
}

function approvalRow(row) {
  return {
    id: Number(row.id),
    presetId: row.preset_id ?? row.presetId ?? null,
    action: row.action ?? null,
    reason: row.reason ?? null,
    duration: Number.isFinite(row.duration) ? row.duration : null,
    points: Number(row.points ?? 0) || 0,
    requestedBy: row.requested_by ?? row.moderator_id ?? row.requested_by_id ?? null,
    requestedByName: row.requested_by_name ?? row.moderator_name ?? null,
    createdAt: Number(row.created_at ?? 0) || null,
    status: row.status ?? 'pending',
  };
}

function pageWindow(options) {
  const requestedSize = Number.parseInt(options.pageSize ?? options.limit, 10);
  const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.isFinite(requestedSize) ? requestedSize : DEFAULT_PAGE_SIZE));
  const offset = Number.parseInt(options.offset, 10);
  const fromOffset = Number.isFinite(offset) && offset > 0 ? Math.floor(offset / size) + 1 : 1;
  const requestedPage = Number.parseInt(options.page, 10);
  return { page: Math.max(1, Number.isFinite(requestedPage) ? requestedPage : fromOffset), size };
}

// ---- Member directory -----------------------------------------------------------------------

// A page of the server directory with moderation counts attached. One query per count type is
// joined in memory, so a page of 25 never costs a query per member.
export async function listGuildMembers(guild, options = {}) {
  if (!guild) throw new UserError('That server is not available.');
  const term = asString(options.q).trim().replace(/^@/, '');
  const roleId = asString(options.roleId).trim();
  const status = MOD_STATUSES.has(options.modStatus) ? options.modStatus : 'all';
  const order = SORTS.has(options.sort) ? options.sort : 'joined_desc';
  const joinedAfter = asTimestamp(options.joinedAfter);
  const joinedBefore = asTimestamp(options.joinedBefore);
  const { page, size } = pageWindow(options);

  // An exact ID takes the cheapest route: cache, then one member fetch. A name search on a partial
  // cache asks Discord for one bounded page instead of downloading the whole member list.
  let pool;
  if (term && ID_RE.test(term)) {
    const cached = guild.members.cache.get(term);
    const member = cached ?? await guild.members.fetch({ user: term, force: false }).catch(() => null);
    pool = member ? [member] : [];
  } else {
    pool = [...guild.members.cache.values()];
    const partial = guild.members.cache.size < (Number(guild.memberCount) || 0);
    if (term && partial && typeof guild.members.fetch === 'function') {
      const found = await guild.members.fetch({ query: term, limit: SEARCH_FETCH_LIMIT }).catch(() => null);
      if (found?.size) {
        const merged = new Map(pool.map((member) => [member.id, member]));
        for (const member of found.values()) merged.set(member.id, member);
        pool = [...merged.values()];
      }
    }
  }

  const now = Date.now();
  const activeMap = countMap(sql(`
    SELECT user_id, COUNT(*) AS count FROM cases
    WHERE guild_id = ? AND active = 1 AND action <> 'warn'
    GROUP BY user_id
  `).all(guild.id));
  const warningMap = countMap(sql(`
    SELECT user_id, COUNT(*) AS count FROM cases
    WHERE guild_id = ? AND active = 1 AND action = 'warn'
    GROUP BY user_id
  `).all(guild.id));
  const totalMap = countMap(sql('SELECT user_id, COUNT(*) AS count FROM cases WHERE guild_id = ? GROUP BY user_id')
    .all(guild.id));
  const pointsMap = warningPointsByUser(guild.id, now);
  const pendingMap = pendingApprovalsByUser(guild.id);

  const rows = [];
  for (const member of pool) {
    if (!matchesQuery(member, term)) continue;
    if (roleId && !member.roles.cache.has(roleId)) continue;
    const joined = member.joinedTimestamp;
    if (joinedAfter !== null && (joined === null || joined < joinedAfter)) continue;
    if (joinedBefore !== null && (joined === null || joined > joinedBefore)) continue;

    const active = activeMap.get(member.id) ?? 0;
    const warnings = warningMap.get(member.id) ?? 0;
    const points = pointsMap.has(member.id) ? pointsMap.get(member.id) : warnings;
    const pending = pendingMap.get(member.id) ?? 0;

    if (status === 'active_punishment' && active === 0) continue;
    if (status === 'warned' && warnings === 0 && points === 0) continue;
    if (status === 'pending_request' && pending === 0) continue;
    if (status === 'clean' && (active > 0 || warnings > 0 || points > 0 || pending > 0)) continue;

    rows.push({ member, active, points, pending, total: totalMap.get(member.id) ?? 0 });
  }

  const byName = (a, b) => displayNameOf(a.member).localeCompare(displayNameOf(b.member), undefined, { sensitivity: 'base' });
  rows.sort((a, b) => {
    if (order === 'joined_asc') return (a.member.joinedTimestamp ?? 0) - (b.member.joinedTimestamp ?? 0);
    if (order === 'name_asc') return byName(a, b);
    if (order === 'cases_desc') return b.total - a.total || byName(a, b);
    return (b.member.joinedTimestamp ?? 0) - (a.member.joinedTimestamp ?? 0);
  });

  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(totalPages, page);
  const start = (current - 1) * size;
  const items = rows.slice(start, start + size).map(({ member, active, points, pending, total: totalCases }) => ({
    id: member.id,
    username: member.user.username,
    displayName: displayNameOf(member),
    avatarUrl: avatarOf(member),
    bot: Boolean(member.user.bot),
    joinedAt: member.joinedTimestamp ?? null,
    createdAt: member.user.createdTimestamp,
    roles: roleList(member).map(({ id, name, color }) => ({ id, name, color })),
    activePunishments: active,
    totalCases,
    warningPoints: points,
    pendingRequests: pending,
    isTimedOut: typeof member.isCommunicationDisabled === 'function' ? member.isCommunicationDisabled() : false,
  }));

  return {
    total,
    page: current,
    pageSize: size,
    totalPages,
    items,
    scanned: pool.length,
    filters: { q: term, roleId, modStatus: status, joinedAfter, joinedBefore, sort: order },
  };
}

// ---- Member profile -------------------------------------------------------------------------

// Everything the dashboard knows about one member. Scoped to this guild. Members who already left
// or were banned still resolve through the stored user; only a user Discord cannot return at all
// yields null.
export async function getMemberProfile(guild, userId) {
  if (!guild) throw new UserError('That server is not available.');
  const id = asString(userId).trim();
  if (!ID_RE.test(id)) throw new UserError('That member ID is not valid.');

  const member = guild.members.cache.get(id)
    ?? await guild.members.fetch({ user: id, force: false }).catch(() => null);
  const user = member?.user
    ?? guild.client.users.cache.get(id)
    ?? await guild.client.users.fetch(id).catch(() => null);
  if (!user) return null;

  const now = Date.now();
  const allCases = sql('SELECT * FROM cases WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?')
    .all(guild.id, id, MAX_HISTORY)
    .map((row) => mapCase(guild, row, now));
  const warnings = allCases.filter((row) => row.action === 'warn');
  const activeCases = allCases.filter((row) => row.active && row.action !== 'warn');
  const expiredCases = allCases.filter((row) => !row.active);
  const warningPoints = warningPointsFor(guild.id, id, warnings.filter((row) => row.active).length, now);

  const notes = safeAll(
    'SELECT * FROM member_notes WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT 200',
    guild.id,
    id,
  ).map(noteRow);

  const approvalFilter = approvalPendingFilter();
  const pendingRequests = approvalFilter === null ? [] : safeAll(
    `SELECT * FROM punishment_approvals WHERE guild_id = ? AND user_id = ?${approvalFilter} ORDER BY id DESC LIMIT 100`,
    guild.id,
    id,
  ).map(approvalRow);

  const formColumns = tableColumns('application_forms');
  const formRows = formColumns.size === 0
    ? []
    : safeAll(
      formColumns.has('guild_id') ? 'SELECT * FROM application_forms WHERE guild_id = ?' : 'SELECT * FROM application_forms',
      ...(formColumns.has('guild_id') ? [guild.id] : []),
    );
  const formNames = new Map(formRows.map((form) => [String(form.id), form.name ?? form.title ?? form.slug ?? `Form #${form.id}`]));
  const applications = safeAll(
    'SELECT * FROM application_submissions WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT 100',
    guild.id,
    id,
  ).map((row) => {
    const formId = row.form_id ?? row.formId ?? null;
    return {
      id: Number(row.id),
      formId,
      formName: row.form_name ?? formNames.get(String(formId)) ?? null,
      status: row.status ?? 'pending',
      answers: parseJson(row.answers_json ?? row.answers, {}),
      createdAt: Number(row.created_at ?? row.submitted_at ?? row.createdAt ?? 0) || null,
      reviewedBy: row.reviewed_by ?? row.reviewer_id ?? null,
      reviewedAt: Number(row.reviewed_at ?? row.reviewedAt ?? 0) || null,
      reviewNote: row.review_note ?? row.review_comment ?? row.note ?? null,
    };
  });

  const openTickets = safeAll(
    `SELECT channel_id, created_at, category_name, claimed_by, answers_json
     FROM tickets WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50`,
    guild.id,
    id,
  ).map((row) => ({
    channelId: String(row.channel_id),
    createdAt: Number(row.created_at) || null,
    categoryName: row.category_name ?? null,
    claimedBy: row.claimed_by ?? null,
    answers: parseJson(row.answers_json, {}),
  }));
  const closedTickets = safeAll(
    `SELECT id, channel_id, channel_name, category_name, claimed_by_name, closed_by_name,
            opened_at, closed_at, message_count, rating, rating_note
     FROM ticket_transcripts WHERE guild_id = ? AND user_id = ? ORDER BY closed_at DESC LIMIT 50`,
    guild.id,
    id,
  ).map((row) => ({
    id: Number(row.id),
    channelId: String(row.channel_id),
    channelName: row.channel_name,
    categoryName: row.category_name ?? null,
    claimedByName: row.claimed_by_name ?? null,
    closedByName: row.closed_by_name ?? null,
    openedAt: Number(row.opened_at) || null,
    closedAt: Number(row.closed_at) || null,
    messageCount: Number(row.message_count ?? 0) || 0,
    rating: row.rating ?? null,
    ratingNote: row.rating_note ?? null,
  }));

  const xp = Number(sql('SELECT xp FROM levels WHERE guild_id = ? AND user_id = ?').get(guild.id, id)?.xp ?? 0);
  const level = levelInfo(xp);
  const voiceMinutes = Number(sql('SELECT minutes FROM voice_time WHERE guild_id = ? AND user_id = ?')
    .get(guild.id, id)?.minutes ?? 0);
  const inviteRows = sql('SELECT fake, left_at FROM invite_joins WHERE guild_id = ? AND inviter_id = ?')
    .all(guild.id, id);
  const realInvites = inviteRows.filter((row) => !row.fake && row.left_at === null);

  return {
    id,
    username: user.username,
    displayName: member ? displayNameOf(member) : (user.globalName ?? user.username),
    avatarUrl: avatarOf(member ?? user, 128),
    bot: Boolean(user.bot),
    createdAt: user.createdTimestamp,
    inGuild: Boolean(member),
    joinedAt: member?.joinedTimestamp ?? null,
    nickname: member?.nickname ?? null,
    timedOutUntil: member?.communicationDisabledUntilTimestamp ?? null,
    pending: Boolean(member?.pending),
    roles: member ? roleList(member) : [],
    activeCases,
    expiredCases,
    warnings,
    allCases,
    warningPoints,
    applications,
    tickets: { open: openTickets, closed: closedTickets },
    activity: {
      xp,
      level: level.level,
      levelProgress: { current: level.current, needed: level.needed },
      voiceMinutes,
      invites: realInvites.length,
      inviteBreakdown: {
        total: inviteRows.length,
        real: realInvites.length,
        fake: inviteRows.filter((row) => Boolean(row.fake)).length,
        left: inviteRows.filter((row) => row.left_at !== null).length,
      },
    },
    notes,
    pendingRequests,
  };
}

// ---- Staff notes ----------------------------------------------------------------------------

export function addMemberNote(guildId, userId, actor, note) {
  if (!guildId) throw new UserError('That server is not available.');
  const id = asString(userId).trim();
  if (!ID_RE.test(id)) throw new UserError('Pick a member first.');
  const text = String(note ?? '').trim();
  if (!text) throw new UserError('Write the note first.');
  if (text.length > MAX_NOTE_LENGTH) throw new UserError(`Keep notes under ${MAX_NOTE_LENGTH} characters.`);

  const authorId = String(actor?.id ?? actor?.user?.id ?? '');
  const authorName = actor?.username ?? actor?.user?.username ?? actor?.name ?? 'Staff';
  const createdAt = Date.now();
  let noteId;
  try {
    noteId = insertRow('member_notes', {
      guild_id: String(guildId),
      user_id: id,
      author_id: authorId || null,
      author_name: authorName,
      moderator_id: authorId || null,
      moderator_name: authorName,
      note: text,
      created_at: createdAt,
    });
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError('The note could not be saved. Try again.');
  }
  return { id: noteId, note: text, authorId: authorId || null, authorName, createdAt };
}

// Accepts both the two-argument form used by the API (guildId, noteId) and the user-scoped
// three-argument form (guildId, userId, noteId).
export function deleteMemberNote(guildId, userIdOrNoteId, maybeNoteId) {
  if (!guildId) throw new UserError('That server is not available.');
  const hasUser = maybeNoteId !== undefined && maybeNoteId !== null;
  const noteId = Number.parseInt(hasUser ? maybeNoteId : userIdOrNoteId, 10);
  if (!Number.isSafeInteger(noteId) || noteId <= 0) throw new UserError('That note no longer exists.');
  if (tableColumns('member_notes').size === 0) {
    throw new UserError('Staff notes are not set up yet. Restart the bot once, then try again.');
  }

  const params = [String(guildId), noteId];
  let where = 'guild_id = ? AND id = ?';
  if (hasUser) {
    const userId = asString(userIdOrNoteId).trim();
    if (!ID_RE.test(userId)) throw new UserError('That member ID is not valid.');
    where += ' AND user_id = ?';
    params.push(userId);
  }

  const row = sql(`SELECT id FROM member_notes WHERE ${where}`).get(...params);
  if (!row) throw new UserError('That note was already deleted.');
  sql(`DELETE FROM member_notes WHERE ${where}`).run(...params);
  return { id: noteId, deleted: true };
}

// ---- Role management ------------------------------------------------------------------------

const uniqueIds = (value) => (Array.isArray(value) ? [...new Set(value
  .filter((id) => typeof id === 'string')
  .map((id) => id.trim())
  .filter(Boolean))] : []);

const memberLike = (value) => Boolean(value && typeof value === 'object' && value.roles && value.user);

// Add and remove roles in one request.
//
// Two call shapes are accepted so the dashboard API and direct callers share one implementation:
//   updateMemberRoles(guild, actorMember, targetUserId, { add, remove })
//   updateMemberRoles(guild, targetUserId, desiredRoleIds, { actor })
// With a desired list, roles that are missing are added and roles that are no longer listed are
// removed, which is what a full "save these roles" request means.
//
// Security: the actor must be able to moderate the target (role hierarchy, not self, not the owner,
// not the bot). Every added role passes givenRoleProblem (no Administrator or other dangerous
// permissions, and below the actor's own top role), and both the actor's and the bot's highest role
// must sit above every role that changes.
export async function updateMemberRoles(guild, actorOrTarget, targetOrIds, options = {}) {
  if (!guild) throw new UserError('That server is not available.');

  let actorMember;
  let targetUserId;
  let addIds = [];
  let removeIds = [];
  let desiredIds = null;

  if (memberLike(actorOrTarget)) {
    actorMember = actorOrTarget;
    targetUserId = asString(targetOrIds).trim();
    addIds = uniqueIds(options.add);
    removeIds = uniqueIds(options.remove);
  } else {
    targetUserId = asString(actorOrTarget).trim();
    const opts = isObject(options) ? options : {};
    actorMember = memberLike(opts.actor) ? opts.actor : memberLike(opts.member) ? opts.member : null;
    if (Array.isArray(targetOrIds)) desiredIds = uniqueIds(targetOrIds);
    else {
      addIds = uniqueIds(opts.add ?? (isObject(targetOrIds) ? targetOrIds.add : undefined));
      removeIds = uniqueIds(opts.remove ?? (isObject(targetOrIds) ? targetOrIds.remove : undefined));
    }
  }

  if (!memberLike(actorMember)) throw new UserError('You need to sign in again to change roles.');
  if (!ID_RE.test(targetUserId)) throw new UserError('Pick a member first.');

  const actor = actorMember;
  const me = guild.members.me;
  if (!me?.permissions?.has?.(P.ManageRoles)) {
    throw new UserError('I need the Manage Roles permission to change roles.');
  }
  if (actor.id !== guild.ownerId && !actor.permissions?.has?.(P.ManageRoles)) {
    throw new UserError('You need the Manage Roles permission to change roles.');
  }

  const target = guild.members.cache.get(targetUserId)
    ?? await guild.members.fetch({ user: targetUserId, force: false }).catch(() => null);
  if (!target) throw new UserError('That member is no longer in the server.');

  const block = moderationBlock(actor, target, 'edit roles for');
  if (block) throw new UserError(block);

  const currentIds = new Set([...target.roles.cache.keys()].filter((roleId) => roleId !== guild.id));
  if (desiredIds !== null) {
    const desired = new Set(desiredIds.filter((roleId) => guild.roles.cache.has(roleId)));
    addIds = [...desired].filter((roleId) => !currentIds.has(roleId));
    removeIds = [...currentIds].filter((roleId) => !desired.has(roleId));
  } else {
    if (addIds.length === 0 && removeIds.length === 0) throw new UserError('Pick at least one role to add or remove.');
    addIds = addIds.filter((roleId) => !currentIds.has(roleId));
    removeIds = removeIds.filter((roleId) => currentIds.has(roleId));
  }

  if (addIds.length + removeIds.length > MAX_ROLE_CHANGES) {
    throw new UserError(`Change at most ${MAX_ROLE_CHANGES} roles at once.`);
  }

  const explicit = desiredIds === null;
  const toAdd = [];
  for (const roleId of addIds) {
    const role = guild.roles.cache.get(roleId);
    if (!role) throw new UserError('One of those roles no longer exists. Refresh the page and try again.');
    if (role.id === guild.id) throw new UserError('The @everyone role cannot be handed out.');
    if (role.managed) throw new UserError(`The ${role.name} role belongs to an integration and cannot be handed out.`);
    const problem = givenRoleProblem(role, actor);
    if (problem) throw new UserError(problem);
    if (me.roles.highest.comparePositionTo(role) <= 0) {
      throw new UserError(`My highest role needs to be above the ${role.name} role.`);
    }
    toAdd.push(role);
  }

  const toRemove = [];
  for (const roleId of removeIds) {
    const role = guild.roles.cache.get(roleId);
    if (!role || role.id === guild.id) continue;
    if (role.managed) {
      if (explicit) throw new UserError(`The ${role.name} role belongs to an integration and cannot be removed.`);
      continue;
    }
    if (actor.id !== guild.ownerId && actor.roles.highest.comparePositionTo(role) <= 0) {
      throw new UserError(`You can only remove roles below your own highest role, and ${role.name} is not.`);
    }
    if (me.roles.highest.comparePositionTo(role) <= 0) {
      throw new UserError(`My highest role needs to be above the ${role.name} role.`);
    }
    toRemove.push(role);
  }

  if (toAdd.length === 0 && toRemove.length === 0) {
    if (explicit) throw new UserError('That member already has every role you picked.');
    return { id: target.id, roles: roleList(target), added: [], removed: [] };
  }

  const reason = auditReason(actor.user, 'Roles changed from the dashboard');
  try {
    if (toRemove.length > 0) await target.roles.remove(toRemove, reason);
    if (toAdd.length > 0) await target.roles.add(toAdd, reason);
  } catch {
    throw new UserError('Discord refused the role change. Check that my role is above the roles you picked and that I can manage roles.');
  }

  return {
    id: target.id,
    roles: roleList(target),
    added: toAdd.map((role) => role.id),
    removed: toRemove.map((role) => role.id),
  };
}
