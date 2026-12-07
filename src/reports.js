// Member and message reports: what a member sends to staff, stored whole so the evidence outlives
// the message itself. A report is a record, not a punishment: staff claim it, then resolve or
// dismiss it, and every step stays in the report's own history.
//
// The member_reports table is defined by migration v4 in src/migrations.js. The same definition is
// repeated here with IF NOT EXISTS because a feature module can be imported before the boot
// migrations run (bot.js imports every feature, then startBot calls runMigrations). The DDL is
// identical, so whichever runs first, the other is a harmless no-op.
import { db, kv, sql } from './db.js';
import { emitEvent } from './event-bus.js';
import { formatDuration, truncate, UserError } from './util.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS member_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    reporter_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    channel_id TEXT,
    message_id TEXT,
    reason TEXT NOT NULL,
    evidence TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    reviewed_by TEXT,
    resolution TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_member_reports_guild_status ON member_reports (guild_id, status, id DESC);
  CREATE INDEX IF NOT EXISTS idx_member_reports_target ON member_reports (guild_id, target_id, id DESC);
`);

// ---------------------------------------------------------------------------------------------
// Vocabulary

export const REPORT_STATUSES = ['open', 'claimed', 'resolved', 'dismissed'];
export const OPEN_REPORT_STATUSES = ['open', 'claimed'];
export const CLOSED_REPORT_STATUSES = new Set(['resolved', 'dismissed']);
export const REPORT_STATUS_LABELS = {
  open: 'Open',
  claimed: 'Claimed',
  resolved: 'Resolved',
  dismissed: 'Dismissed',
};

export const MAX_REASON_LENGTH = 1000;
export const MAX_COOLDOWN_SEC = 86_400;

const MAX_EVIDENCE_JSON = 12_000;
const MAX_ATTACHMENTS = 10;
const MAX_HISTORY = 50;

// ---------------------------------------------------------------------------------------------
// Small helpers

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseJson(text, fallback) {
  if (typeof text !== 'string' || text === '') return fallback;
  try {
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

const idOf = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.slice(0, 32) : null;
};

function idList(value, max = 25) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const id = idOf(item);
    if (!id || seen.has(id) || !/^\d{5,25}$/.test(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

const safeAll = (text, ...args) => {
  try {
    return sql(text).all(...args);
  } catch {
    return [];
  }
};

const safeGet = (text, ...args) => {
  try {
    return sql(text).get(...args);
  } catch {
    return undefined;
  }
};

// ---------------------------------------------------------------------------------------------
// Configuration (kept in kv, so the module needs no extra schema)

const configKey = (guildId) => `reports:config:${guildId}`;

export function defaultReportsConfig() {
  return {
    enabled: true,
    channelId: null,
    staffRoleIds: [],
    allowSelfReport: false,
    cooldownSec: 60,
    anonymousReporter: false,
    dmReporterOnResolve: true,
  };
}

function normalizeConfig(raw) {
  const config = defaultReportsConfig();
  if (!isObject(raw)) return config;
  if (typeof raw.enabled === 'boolean') config.enabled = raw.enabled;
  config.channelId = idOf(raw.channelId);
  config.staffRoleIds = idList(raw.staffRoleIds);
  if (typeof raw.allowSelfReport === 'boolean') config.allowSelfReport = raw.allowSelfReport;
  config.cooldownSec = clampInt(raw.cooldownSec, 0, MAX_COOLDOWN_SEC, config.cooldownSec);
  if (typeof raw.anonymousReporter === 'boolean') config.anonymousReporter = raw.anonymousReporter;
  if (typeof raw.dmReporterOnResolve === 'boolean') config.dmReporterOnResolve = raw.dmReporterOnResolve;
  return config;
}

export function getReportsConfig(guildId) {
  if (!guildId) return defaultReportsConfig();
  return normalizeConfig(kv.get(configKey(guildId)));
}

// Merges a partial change over the saved config, then writes it back normalized.
export function saveReportsConfig(guildId, patch = {}) {
  if (!guildId) throw new UserError('Report settings need a server.');
  const current = getReportsConfig(guildId);
  const next = normalizeConfig({ ...current, ...(isObject(patch) ? patch : {}) });
  kv.set(configKey(guildId), next);
  return next;
}

// ---------------------------------------------------------------------------------------------
// Message snapshots

// Everything staff need to judge a message after it is deleted: the text, who wrote it, where it
// was, when it was sent and the files attached to it. Works on a discord.js Message.
export function captureMessageSnapshot(message) {
  if (!message) return null;
  const author = message.author ?? null;
  const channel = message.channel ?? null;
  return {
    guildId: idOf(message.guildId ?? message.guild?.id),
    channelId: idOf(message.channelId ?? channel?.id),
    channelName: channel?.name ? truncate(String(channel.name), 100) : null,
    messageId: idOf(message.id),
    authorId: idOf(author?.id),
    authorTag: author?.tag ? truncate(String(author.tag), 100) : author?.username ? truncate(String(author.username), 100) : null,
    authorBot: Boolean(author?.bot),
    content: truncate(String(message.content ?? ''), 1800),
    createdAt: message.createdTimestamp ?? message.createdAt?.getTime?.() ?? Date.now(),
    editedAt: message.editedTimestamp ?? null,
    replyTo: idOf(message.reference?.messageId),
    embeds: Array.isArray(message.embeds) ? message.embeds.length : 0,
    attachments: normalizeAttachments(message.attachments),
  };
}

// Keeps only what a report needs: filename, URL and a little type information.
function normalizeAttachments(list) {
  const items = Array.isArray(list) ? list : list && typeof list.values === 'function' ? [...list.values()] : [];
  return items
    .slice(0, MAX_ATTACHMENTS)
    .flatMap((file) => {
      if (!file) return [];
      const url = typeof file === 'string' ? file : file.url;
      if (typeof url !== 'string' || !url.trim()) return [];
      const size = Number(file.size);
      return [{
        name: truncate(String(file.name ?? 'file'), 120),
        url: url.trim().slice(0, 600),
        contentType: typeof file.contentType === 'string' ? file.contentType : null,
        size: Number.isFinite(size) ? size : null,
      }];
    });
}

function evidenceJson(evidence) {
  try {
    let text = JSON.stringify(evidence);
    if (typeof text !== 'string') return '{}';
    if (text.length > MAX_EVIDENCE_JSON) {
      // Long text is the only part that can grow without bound; the attachment URLs are the part
      // staff cannot get back once the message is deleted, so they survive intact.
      const shorter = {
        ...evidence,
        message: evidence.message ? { ...evidence.message, content: truncate(String(evidence.message.content ?? ''), 200), truncated: true } : null,
      };
      text = JSON.stringify(shorter);
    }
    return text.length > MAX_EVIDENCE_JSON ? JSON.stringify({ truncated: true }) : text;
  } catch {
    return '{}';
  }
}

// ---------------------------------------------------------------------------------------------
// Reading and writing reports

function reviewOf(evidence) {
  const review = isObject(evidence?.review) ? evidence.review : {};
  const timestamp = (value) => (Number.isFinite(value) && value > 0 ? Number(value) : null);
  return {
    channelId: idOf(review.channelId),
    messageId: idOf(review.messageId),
    staffId: idOf(review.staffId),
    staffName: typeof review.staffName === 'string' ? truncate(review.staffName, 100) : null,
    claimedAt: timestamp(review.claimedAt),
    closedAt: timestamp(review.closedAt),
    note: typeof review.note === 'string' ? review.note : null,
    linkedCaseId: idOf(review.linkedCaseId),
    history: Array.isArray(review.history) ? review.history.slice(-MAX_HISTORY) : [],
  };
}

function mapReport(row) {
  if (!row) return null;
  const evidence = parseJson(row.evidence, {});
  const review = reviewOf(evidence);
  const reporter = isObject(evidence?.reporter) ? evidence.reporter : {};
  const target = isObject(evidence?.target) ? evidence.target : {};
  const message = isObject(evidence?.message) ? evidence.message : null;
  const attachments = Array.isArray(message?.attachments)
    ? message.attachments
    : Array.isArray(evidence?.attachments)
      ? evidence.attachments
      : [];
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    reporterId: row.reporter_id,
    reporterTag: typeof reporter.tag === 'string' ? reporter.tag : null,
    targetId: row.target_id,
    targetTag: typeof target.tag === 'string' ? target.tag : null,
    targetIsBot: Boolean(target.bot),
    channelId: row.channel_id ?? null,
    messageId: row.message_id ?? null,
    reason: row.reason,
    message,
    attachments,
    status: row.status,
    staffId: row.reviewed_by ?? null,
    staffName: review.staffName,
    resolution: row.resolution ?? null,
    linkedCaseId: review.linkedCaseId,
    reviewChannelId: review.channelId,
    reviewMessageId: review.messageId,
    claimedAt: review.claimedAt,
    closedAt: review.closedAt,
    history: review.history,
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at === null || row.resolved_at === undefined ? null : Number(row.resolved_at),
  };
}

const reportRow = (guildId, id) =>
  safeGet('SELECT * FROM member_reports WHERE guild_id = ? AND id = ?', guildId, id);

// An open or claimed report for the same message by the same member. Staff should not see the same
// message filed twice while the first report is still waiting.
function duplicateOpen(guildId, reporterId, messageId) {
  return safeGet(
    `SELECT id FROM member_reports
     WHERE guild_id = ? AND reporter_id = ? AND message_id = ?
       AND status IN ('open', 'claimed')
     ORDER BY id DESC LIMIT 1`,
    guildId,
    reporterId,
    messageId,
  );
}

// Milliseconds left before this member may report again, from their newest stored report.
function cooldownRemaining(guildId, reporterId, cooldownSec, now) {
  if (!cooldownSec) return 0;
  const last = Number(safeGet(
    'SELECT MAX(created_at) AS at FROM member_reports WHERE guild_id = ? AND reporter_id = ?',
    guildId,
    reporterId,
  )?.at ?? 0);
  if (!last) return 0;
  const left = last + cooldownSec * 1000 - now;
  return left > 0 ? left : 0;
}

// Files one report. Throws a UserError with plain words for every problem the reporter can fix:
// reporting yourself, reporting a bot, reporting the same message twice, or reporting too fast.
export function createReport({
  guildId,
  reporterId,
  reporterTag = null,
  targetId,
  targetTag = null,
  targetIsBot = false,
  channelId = null,
  messageId = null,
  messageSnapshot = null,
  attachments = [],
  reason,
} = {}) {
  if (!guildId) throw new UserError('A report needs a server.');
  const reporter = idOf(reporterId);
  const target = idOf(targetId);
  if (!reporter) throw new UserError('A report needs a reporter.');
  if (!target) throw new UserError('Choose who to report.');

  const config = getReportsConfig(guildId);
  if (!config.enabled) throw new UserError('Reporting is turned off in this server.');
  if (target === reporter && !config.allowSelfReport) throw new UserError("You can't report yourself.");
  // The snapshot knows whether the author was a bot, so a caller that only passes the snapshot is
  // still refused: a report about a bot is never something staff can act on.
  const isBotTarget = Boolean(targetIsBot || messageSnapshot?.authorBot);
  if (isBotTarget) throw new UserError("Bots can't be reported.");

  const text = typeof reason === 'string' ? truncate(reason.trim(), MAX_REASON_LENGTH) : '';
  if (!text) throw new UserError('Write what happened so staff know what to look at.');

  const message = idOf(messageId) ?? idOf(messageSnapshot?.messageId);
  const channel = idOf(channelId) ?? idOf(messageSnapshot?.channelId);
  const now = Date.now();

  if (message) {
    const existing = duplicateOpen(guildId, reporter, message);
    if (existing) {
      throw new UserError(`You already reported this message (report #${existing.id}), and staff are still looking at it.`);
    }
  }

  const remaining = cooldownRemaining(guildId, reporter, config.cooldownSec, now);
  if (remaining > 0) {
    throw new UserError(`You can report again in ${formatDuration(remaining)}.`);
  }

  const snapshotAttachments = normalizeAttachments(messageSnapshot?.attachments ?? []);
  const extraAttachments = normalizeAttachments(attachments);
  const resolvedAttachments = snapshotAttachments.length ? snapshotAttachments : extraAttachments;

  const evidence = {
    reporter: { id: reporter, tag: reporterTag ? truncate(String(reporterTag), 100) : null },
    target: { id: target, tag: targetTag ? truncate(String(targetTag), 100) : null, bot: isBotTarget },
    message: messageSnapshot
      ? { ...messageSnapshot, messageId: message, channelId: channel, attachments: resolvedAttachments }
      : null,
    attachments: messageSnapshot ? [] : resolvedAttachments,
    review: { channelId: null, messageId: null, staffId: null, staffName: null, claimedAt: null, closedAt: null, note: null, linkedCaseId: null, history: [] },
  };

  const inserted = sql(
    `INSERT INTO member_reports
       (guild_id, reporter_id, target_id, channel_id, message_id, reason, evidence, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  ).run(guildId, reporter, target, channel, message, text, evidenceJson(evidence), now);

  const report = mapReport(reportRow(guildId, Number(inserted.lastInsertRowid)));

  emitEvent('report.created', {
    guildId,
    actorId: reporter,
    actorName: reporterTag,
    targetId: target,
    summary: `Report #${report.id}: ${truncate(text, 200)}`,
    data: {
      reportId: report.id,
      status: report.status,
      targetTag: report.targetTag,
      channelId: report.channelId,
      messageId: report.messageId,
      anonymous: config.anonymousReporter,
    },
  });

  return report;
}

export function getReport(guildId, id) {
  if (!guildId) return null;
  const wanted = Number.parseInt(String(id ?? ''), 10);
  if (!Number.isInteger(wanted) || wanted <= 0) return null;
  return mapReport(reportRow(guildId, wanted));
}

// Newest first. `status` accepts 'all' or one of REPORT_STATUSES; `targetId` narrows to one member.
export function listReports(guildId, { status = 'all', targetId = null, limit = 25, offset = 0 } = {}) {
  if (!guildId) throw new UserError('Reports need a server.');
  const size = clampInt(limit, 1, 100, 25);
  const start = clampInt(offset, 0, 1_000_000, 0);
  const wantedStatus = typeof status === 'string' ? status.trim().toLowerCase() : 'all';
  const filterStatus = REPORT_STATUSES.includes(wantedStatus) ? wantedStatus : null;
  const filterTarget = idOf(targetId);

  const where = ['guild_id = ?'];
  const params = [guildId];
  if (filterStatus) {
    where.push('status = ?');
    params.push(filterStatus);
  }
  if (filterTarget) {
    where.push('target_id = ?');
    params.push(filterTarget);
  }
  const clause = where.join(' AND ');

  const total = Number(safeGet(`SELECT COUNT(*) AS count FROM member_reports WHERE ${clause}`, ...params)?.count ?? 0);
  const reports = safeAll(`SELECT * FROM member_reports WHERE ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`, ...params, size, start);

  return {
    reports: reports.map(mapReport),
    total,
    limit: size,
    offset: start,
    status: filterStatus ?? 'all',
    targetId: filterTarget,
  };
}

// Remembers where the review post lives, so later button clicks and dashboard actions can edit it.
export function setReportMessage(guildId, id, { channelId = null, messageId = null } = {}) {
  const row = reportRow(guildId, Number.parseInt(String(id ?? ''), 10));
  if (!row) throw new UserError('That report no longer exists.');
  const evidence = parseJson(row.evidence, {});
  const review = reviewOf(evidence);
  review.channelId = idOf(channelId);
  review.messageId = idOf(messageId);
  sql('UPDATE member_reports SET evidence = ? WHERE guild_id = ? AND id = ?').run(
    evidenceJson({ ...evidence, review }),
    guildId,
    Number(row.id),
  );
  return mapReport(reportRow(guildId, Number(row.id)));
}

// Moves a report through open -> claimed -> resolved/dismissed (or back to open). Every change is
// appended to the report's history, so the review post and the dashboard agree on who did what.
export function updateReportStatus(guildId, id, {
  status,
  staffId = null,
  staffName = null,
  resolutionNote = null,
  linkedCaseId = null,
} = {}) {
  if (!guildId) throw new UserError('A report needs a server.');
  if (!REPORT_STATUSES.includes(status)) throw new UserError('That report status is not valid.');
  const row = reportRow(guildId, Number.parseInt(String(id ?? ''), 10));
  if (!row) throw new UserError('That report no longer exists.');

  const previous = mapReport(row);
  const who = idOf(staffId);
  const whoName = staffName ? truncate(String(staffName), 100) : null;
  const note = typeof resolutionNote === 'string' ? truncate(resolutionNote.trim(), 1000) : '';
  const caseId = idOf(linkedCaseId);
  const now = Date.now();

  if (previous.status === status && !(status === 'open' && previous.closedAt)) {
    return previous;
  }

  const evidence = parseJson(row.evidence, {});
  const review = reviewOf(evidence);
  review.staffId = who ?? review.staffId;
  review.staffName = whoName ?? review.staffName;
  if (caseId) review.linkedCaseId = caseId;

  if (status === 'claimed') {
    review.claimedAt = now;
    review.closedAt = null;
    review.note = null;
  } else if (CLOSED_REPORT_STATUSES.has(status)) {
    review.closedAt = now;
    review.note = note || null;
  } else {
    review.claimedAt = null;
    review.closedAt = null;
    review.note = null;
  }

  review.history = [
    ...review.history,
    {
      action: status === 'open' ? 'reopened' : status,
      staffId: who,
      staffName: whoName,
      note: note || null,
      at: now,
      statusBefore: previous.status,
    },
  ].slice(-MAX_HISTORY);

  sql(
    `UPDATE member_reports
       SET status = ?, reviewed_by = ?, resolution = ?, resolved_at = ?, evidence = ?
     WHERE guild_id = ? AND id = ?`,
  ).run(
    status,
    who ?? previous.staffId,
    CLOSED_REPORT_STATUSES.has(status) ? note || null : null,
    CLOSED_REPORT_STATUSES.has(status) ? now : null,
    evidenceJson({ ...evidence, review }),
    guildId,
    previous.id,
  );

  return mapReport(reportRow(guildId, previous.id));
}

// Counts by status plus the members who get reported most. Names come from the stored evidence, so
// the stats keep working after the member leaves the server.
export function getReportStats(guildId) {
  if (!guildId) throw new UserError('Report statistics need a server.');

  const byStatus = Object.fromEntries(REPORT_STATUSES.map((status) => [status, 0]));
  for (const row of safeAll('SELECT status, COUNT(*) AS count FROM member_reports WHERE guild_id = ? GROUP BY status', guildId)) {
    if (typeof row.status === 'string') byStatus[row.status] = Number(row.count) || 0;
  }
  const total = Object.values(byStatus).reduce((sum, count) => sum + count, 0);

  const targetRows = safeAll(
    `SELECT target_id, COUNT(*) AS count, MAX(created_at) AS last_at
     FROM member_reports
     WHERE guild_id = ?
     GROUP BY target_id
     ORDER BY count DESC, last_at DESC
     LIMIT 10`,
    guildId,
  );

  const topTargets = targetRows.map((row) => {
    // The newest report may have been filed without a name (for example from the dashboard), so
    // look back a little for the most recent one that carried a tag.
    const recent = safeAll(
      'SELECT evidence FROM member_reports WHERE guild_id = ? AND target_id = ? ORDER BY id DESC LIMIT 25',
      guildId,
      row.target_id,
    );
    const tag = recent
      .map((entry) => parseJson(entry.evidence, {})?.target?.tag)
      .find((value) => typeof value === 'string' && value) ?? null;
    return {
      targetId: row.target_id,
      targetTag: tag,
      count: Number(row.count) || 0,
      lastReportedAt: Number(row.last_at) || null,
    };
  });

  const reportedTargets = Number(safeGet(
    'SELECT COUNT(DISTINCT target_id) AS count FROM member_reports WHERE guild_id = ?',
    guildId,
  )?.count ?? 0);

  const oldestOpenAt = Number(safeGet(
    "SELECT MIN(created_at) AS at FROM member_reports WHERE guild_id = ? AND status IN ('open', 'claimed')",
    guildId,
  )?.at ?? 0) || null;

  return {
    total,
    byStatus,
    openCount: byStatus.open + byStatus.claimed,
    closedCount: byStatus.resolved + byStatus.dismissed,
    reportedTargets,
    topTargets,
    oldestOpenAt,
  };
}
