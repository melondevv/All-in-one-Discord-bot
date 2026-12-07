// Dashboard API routes for applications, the member directory, custom punishments, ban approvals,
// the moderation centre, uptime monitoring and public status pages.
//
// Two registrations live here:
//
//   registerAdvancedRoutes(api, hooks)      the guild-scoped, session-authenticated /api routes
//   registerPublicStatusRoutes(app, hooks)  the public status page and its token ingest endpoints
//
// SECURITY
// - Every guild route uses `req.guild.id` and never `req.params.guildId`, so a route can only touch
//   the server the request was authorised for. `req.guild`, `req.member` and `req.access` are
//   resolved live by server.js before these handlers run.
// - Each route re-checks its page grant (view for GET, edit for everything else), so a route is
//   never reachable through a missing or stale ROUTE_PAGES entry. Roles that hand out permissions
//   are checked against `givenRoleProblem`, Discord's role hierarchy and the bot's own top role.
// - Approval actions go through approvals.js `canApproveRequest` (approval roles, Manage Server, and
//   its own self-approval rule), and `actOnApproval` serialises actions per request, so two dashboard
//   tabs cannot apply the same request twice.
// - Ingest tokens and staff notes never reach the audit log. The public API returns a scrubbed copy
//   of the status page payload: tokens, secrets and URL credentials are removed.
//
// MODULE CONTRACTS
// This file is the only place that knows how the sibling feature modules are called, so the shapes
// are listed here once:
//   applications:  listForms(guildId), getForm(guildId, id), createForm(guildId, body, { guild, member }),
//                  updateForm(guildId, id, body, { guild, member }), deleteForm(guildId, id),
//                  listPanels(guildId), savePanel(guildId, body), deletePanel(guildId, id),
//                  publishApplicationPanel(guild, id), getDraft(guildId, formId, userId),
//                  saveDraft(guildId, formId, userId, answers, step),
//                  submitApplication(guild, member, formId, answers), listSubmissions(guildId, options),
//                  getSubmission(guildId, id), canReviewApplication(member, form),
//                  reviewSubmission(guild, member, id, { action, reason, note, assigneeId }),
//                  getApplicationStats(guildId),
//                  exportSubmissions(guildId, { formId, status, format })
//   members:       listGuildMembers(guild, options), getMemberProfile(guild, userId),
//                  addMemberNote(guildId, userId, user, text), deleteMemberNote(guildId, userId, noteId),
//                  updateMemberRoles(guild, userId, roleIds, { actor })
//   punishments:   listPresets(guildId), getPreset(guildId, id), createPreset(guildId, body),
//                  updatePreset(guildId, id, body), deletePreset(guildId, id), reorderPresets(guildId, ids),
//                  seedDefaultPresets(guildId), getEscalationConfig(guildId),
//                  saveEscalationConfig(guildId, body),
//                  executePunishment(guild, actorMember, target, { preset, actions, reason, durationMs, ... })
//   approvals:     getApprovalConfig(guildId), saveApprovalConfig(guildId, body),
//                  listApprovals(guildId, options), getApproval(guildId, id),
//                  canApproveRequest(member, config, request),
//                  actOnApproval(guild, member, id, { action, reason, modifiedPunishment, escalateCount }),
//                  listCases(guildId, options), getCaseDetail(guildId, id),
//                  editCase(guildId, id, actor, { reason, note, addEvidence }),
//                  revokeCase(guild, id, actor, { reason }), getModeratorStats(guildId)
//   monitoring:    listMonitors(guildId), getMonitor(guildId, id), createMonitor(guildId, body),
//                  updateMonitor(guildId, id, body), deleteMonitor(guildId, id), rotateIngestToken(guildId, id),
//                  recordHeartbeat(token, body), recordVpsMetrics(token, body),
//                  executeMonitorCycle(guild, id), getMonitorStats(guildId, id),
//                  exportMonitorHistory(guildId, id), listStatusPanels(guildId), saveStatusPanel(guildId, body),
//                  deleteStatusPanel(guildId, id), publishStatusPanel(guild, id), listStatusPages(guildId),
//                  saveStatusPage(guildId, body), deleteStatusPage(guildId, id), getPublicStatusPageData(slug),
//                  generateVpsAgentSnippet(guildId, id, baseUrl)
//   monitoring:    listMonitors(guildId), getMonitor(guildId, id), createMonitor(guildId, body),
//                  updateMonitor(guildId, id, body), deleteMonitor(guildId, id), rotateIngestToken(guildId, id),
//                  recordHeartbeat(token, body), recordVpsMetrics(token, body),
//                  executeMonitorCycle(guild, id), getMonitorStats(guildId, id),
//                  exportMonitorHistory(guildId, id), listStatusPanels(guildId), saveStatusPanel(guildId, body),
//                  deleteStatusPanel(guildId, id), publishStatusPanel(guild, id), listStatusPages(guildId),
//                  saveStatusPage(guildId, body), deleteStatusPage(guildId, id), getPublicStatusPageData(slug),
//                  generateVpsAgentSnippet(guildId, id, baseUrl)
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { PermissionFlagsBits as P } from 'discord.js';
import { canEditPage, canViewPage } from '../access.js';
import { addressKey, clientAddress } from './limits.js';
import {
  canReviewApplication,
  createForm,
  deleteForm,
  deletePanel,
  exportSubmissions,
  getApplicationStats,
  getDraft,
  getForm,
  getSubmission,
  listForms,
  listPanels,
  listSubmissions,
  publishApplicationPanel,
  reviewSubmission,
  saveDraft,
  savePanel,
  submitApplication,
  updateForm,
} from '../applications.js';
import {
  actOnApproval,
  canApproveRequest,
  editCase,
  getApproval,
  getApprovalConfig,
  getCaseDetail,
  getModeratorStats,
  listApprovals,
  listCases,
  revokeCase,
  saveApprovalConfig,
} from '../approvals.js';
import { recordAudit as defaultRecordAudit } from '../audit.js';
import {
  addMemberNote,
  deleteMemberNote,
  getMemberProfile,
  listGuildMembers,
  updateMemberRoles,
} from '../members.js';
import {
  MAX_MONITORS_PER_GUILD,
  MIN_INTERVAL_SEC,
  createMonitor,
  deleteMonitor,
  deleteStatusPage,
  deleteStatusPanel,
  executeMonitorCycle,
  exportMonitorHistory,
  generateVpsAgentSnippet,
  getMonitor,
  getMonitorStats,
  getPublicStatusPageData,
  listMonitors,
  listStatusPages,
  listStatusPanels,
  publishStatusPanel,
  recordHeartbeat,
  recordVpsMetrics,
  rotateIngestToken,
  saveStatusPage,
  saveStatusPanel,
  updateMonitor,
} from '../monitoring.js';
import {
  createPreset,
  deletePreset,
  executePunishment,
  getEscalationConfig,
  getPreset,
  listPresets,
  reorderPresets,
  saveEscalationConfig,
  seedDefaultPresets,
  updatePreset,
} from '../punishments.js';
import { ID_RE, UserError, givenRoleProblem } from '../util.js';

// Staff pages that may reach these surfaces. src/access.js spreads these into its ROUTE_PAGES.
export const ADVANCED_ROUTE_PATTERNS = [
  [/^\/applications(?:\/.*)?$/, 'applications'],
  [/^\/members(?:\/.*)?$/, 'members'],
  [/^\/punishments(?:\/.*)?$/, 'punishments'],
  [/^\/approvals(?:\/.*)?$/, 'approvals'],
  [/^\/modcenter(?:\/.*)?$/, 'modcenter'],
  [/^\/monitoring(?:\/.*)?$/, 'monitoring'],
  [/^\/status-pages(?:\/.*)?$/, 'statuspages'],
];

const AUDIT_SETTINGS = 'settings';
const AUDIT_MODERATION = 'moderation';
const MAX_REASON = 1_000;
const MAX_NOTE = 2_000;
const MAX_ROLES = 50;
const ROW_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{8,256}$/;
const PUBLIC_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const INGEST_LIMIT = 240;
const INGEST_WINDOW_MS = 60_000;
const SECRET_KEY_RE = /token|secret|password|passwd|credential|api[-_]?key|authorization|private[-_]?key/i;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const asText = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const label = (value, max = 80) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function rowId(value, what = 'entry') {
  const text = String(value ?? '').trim();
  if (!ROW_ID_RE.test(text)) throw new UserError(`That ${what} no longer exists. Save your changes and try again.`);
  // Numeric keys stay numbers (presets, cases, notes); form and page keys are short strings.
  return /^\d{1,15}$/.test(text) ? Number(text) : text;
}

function memberId(value) {
  const text = String(value ?? '').trim();
  if (!ID_RE.test(text)) throw new UserError('That member ID is not valid.');
  return text;
}

function pageOptions(query, { limit = 25, maxLimit = 100 } = {}) {
  const rawLimit = Number.parseInt(query?.limit, 10);
  const rawOffset = Number.parseInt(query?.offset, 10);
  return {
    limit: Number.isFinite(rawLimit) ? Math.min(maxLimit, Math.max(1, rawLimit)) : limit,
    offset: Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0,
  };
}

function listBundle(value, key) {
  if (Array.isArray(value)) return { [key]: value };
  if (isObject(value)) return value;
  return { [key]: [] };
}

function channelLabel(guild, channelId) {
  const name = channelId ? guild?.channels?.cache?.get?.(String(channelId))?.name : null;
  return typeof name === 'string' && name ? `#${name}` : 'the selected channel';
}

function formLabel(form) {
  return label(form?.title ?? form?.name ?? form?.slug ?? '', 80);
}

// The dashboard can send `action` (accept, deny, request_info, under_review, assign, note) and older
// pages send `decision`; both reach the same review pipeline.
function reviewAction(body) {
  const raw = (asText(body?.action, 30) || asText(body?.decision, 30)).toLowerCase();
  if (raw === 'approve' || raw === 'approved' || raw === 'accepted') return 'accept';
  if (raw === 'rejected' || raw === 'denied') return 'deny';
  return raw;
}

function csvCell(value) {
  if (value === null || value === undefined) return '""';
  const text = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Neutralise spreadsheet formulas before quoting, so an imported CSV cannot run a formula.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

function toCsv(rows) {
  const keys = [...new Set(rows.flatMap((row) => Object.keys(isObject(row) ? row : {})))];
  if (!keys.length) return '';
  const head = keys.map(csvCell).join(',');
  const body = rows.map((row) => keys.map((key) => csvCell(isObject(row) ? row[key] : '')).join(','));
  return [head, ...body].join('\r\n');
}

function exportRows(value) {
  if (Array.isArray(value)) return value;
  if (!isObject(value)) return null;
  for (const key of ['rows', 'entries', 'items', 'submissions', 'history', 'data']) {
    if (Array.isArray(value[key])) return value[key];
  }
  return null;
}

function sendExport(res, baseName, value, format) {
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `melon-${baseName}-${stamp}.csv`;
  if (format === 'json') {
    return res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).json(value ?? null);
  }
  if (typeof value === 'string') {
    return res
      .set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(`\uFEFF${value}`);
  }
  const rows = exportRows(value);
  if (!rows) return res.set({ 'Cache-Control': 'no-store' }).json(value ?? null);
  const csv = toCsv(rows);
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  return res.send(`\uFEFF${csv}`);
}

// Removes anything that looks like a credential before a public status payload leaves the process.
function scrubSecrets(value, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.map((item) => scrubSecrets(item, depth + 1));
  if (isObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(key)) continue;
      out[key] = scrubSecrets(item, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') {
    return value
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1')
      .replace(/([?&](?:token|key|secret|sig|signature|password)=)[^&\s]+/gi, '$1removed');
  }
  return value;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function statusPageHtml(slug, title) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="dark light">
<title>${escapeHtml(title || 'Status')}</title>
<link rel="stylesheet" href="/status-page.css">
</head>
<body data-slug="${escapeHtml(slug)}">
<main id="status" class="status" aria-live="polite" aria-busy="true">
<p class="status-loading">Loading the current status…</p>
</main>
<noscript><p class="status-noscript">This status page needs JavaScript to show live results.</p></noscript>
<script src="/status-page.js" defer></script>
</body>
</html>`;
}

/** True when the payload describes a publicly listed page. Absent flags mean the module filtered it. */
function statusPageIsPublic(data) {
  if (!isObject(data)) return false;
  for (const key of ['is_public', 'isPublic', 'public']) {
    if (Object.hasOwn(data, key)) return Boolean(data[key]);
  }
  return true;
}

/**
 * Registers every guild-scoped advanced API route on the authenticated dashboard router.
 *
 * @param {import('express').Router} api The `/api` router from server.js.
 * @param {{ recordAudit?: Function, dashboardBaseUrl?: string }} [hooks]
 *   `recordAudit` is injected by server.js so this module never imports its parent. The default
 *   keeps the routes usable (and testable) on their own.
 */
export function registerAdvancedRoutes(api, { recordAudit, dashboardBaseUrl } = {}) {
  if (!api || typeof api.get !== 'function' || typeof api.post !== 'function') {
    throw new Error('registerAdvancedRoutes needs the dashboard API router.');
  }
  const audit = typeof recordAudit === 'function' ? recordAudit : defaultRecordAudit;
  const baseUrl = String(dashboardBaseUrl ?? '').trim().replace(/\/+$/, '');

  const log = (req, action, summary) => {
    try {
      audit(req.guild.id, req.user, action, summary);
    } catch (error) {
      console.warn(`[dashboard] Could not record an audit entry: ${error.message}`);
    }
  };

  // Every route re-checks its own page grant. server.js also enforces this, but a missing or stale
  // ROUTE_PAGES entry must never widen access, so the check is repeated here for every verb.
  const attach = (verb, page, path, handler) => {
    const read = verb === 'get';
    api[verb](`/guilds/:guildId${path}`, async (req, res, next) => {
      const allowed =
        Boolean(req.access?.manager) || (read ? canViewPage(req.access, page) : canEditPage(req.access, page));
      if (!allowed) {
        return res
          .status(403)
          .json({ error: read ? 'You do not have permission to view this page.' : 'You do not have permission to edit this page.' });
      }
      try {
        return await handler(req, res);
      } catch (error) {
        return next(error);
      }
    });
  };
  const get = (page, path, handler) => attach('get', page, path, handler);
  const post = (page, path, handler) => attach('post', page, path, handler);
  const put = (page, path, handler) => attach('put', page, path, handler);
  const patch = (page, path, handler) => attach('patch', page, path, handler);
  const del = (page, path, handler) => attach('delete', page, path, handler);

  const notFound = (res, what = 'entry') =>
    res.status(404).json({ error: `That ${what} no longer exists. Refresh the page and try again.` });

  const moderationPerms = [P.ModerateMembers, P.KickMembers, P.BanMembers];
  const canModerate = (req) => {
    if (req.access?.manager || req.guild?.ownerId === req.user?.id) return true;
    return moderationPerms.some((flag) => Boolean(req.member?.permissions?.has?.(flag)));
  };

  const vpsSnippet = (guildId, monitorId) => {
    try {
      return generateVpsAgentSnippet(guildId, monitorId, baseUrl) ?? null;
    } catch (error) {
      // The snippet is a convenience; a token rotation must not fail because of it.
      console.warn(`[dashboard] Could not build the VPS agent snippet: ${error.message}`);
      return null;
    }
  };

  // ---- Applications --------------------------------------------------------------------------

  get('applications', '/applications/forms', (req, res) => {
    res.json({ forms: listForms(req.guild.id), panels: listPanels(req.guild.id) });
  });

  post('applications', '/applications/forms', (req, res) => {
    const form = createForm(req.guild.id, req.body ?? {}, { guild: req.guild, member: req.member });
    log(req, AUDIT_SETTINGS, `Created the application form "${formLabel(form)}"`);
    res.status(201).json({ form, forms: listForms(req.guild.id) });
  });

  put('applications', '/applications/forms/:id', (req, res) => {
    const formId = rowId(req.params.id, 'application form');
    const form = updateForm(req.guild.id, formId, req.body ?? {}, { guild: req.guild, member: req.member });
    if (!form) return notFound(res, 'application form');
    log(req, AUDIT_SETTINGS, `Updated the application form "${formLabel(form)}"`);
    return res.json({ form, forms: listForms(req.guild.id) });
  });

  del('applications', '/applications/forms/:id', (req, res) => {
    const formId = rowId(req.params.id, 'application form');
    const form = getForm(req.guild.id, formId);
    if (!form) return notFound(res, 'application form');
    deleteForm(req.guild.id, formId);
    log(req, AUDIT_SETTINGS, `Deleted the application form "${formLabel(form)}"`);
    return res.json({ deleted: true, forms: listForms(req.guild.id) });
  });

  post('applications', '/applications/panels', (req, res) => {
    const panel = savePanel(req.guild.id, req.body ?? {});
    log(req, AUDIT_SETTINGS, 'Saved an application panel');
    res.json({ panel, panels: listPanels(req.guild.id) });
  });

  post('applications', '/applications/panels/:id/publish', async (req, res) => {
    const panelId = rowId(req.params.id, 'application panel');
    const result = await publishApplicationPanel(req.guild, panelId);
    log(req, AUDIT_SETTINGS, `Published an application panel in ${channelLabel(req.guild, result?.channelId)}`);
    res.json(result ?? { ok: true });
  });

  del('applications', '/applications/panels/:id', (req, res) => {
    const panelId = rowId(req.params.id, 'application panel');
    deletePanel(req.guild.id, panelId);
    log(req, AUDIT_SETTINGS, `Deleted application panel #${panelId}`);
    res.json({ deleted: true, panels: listPanels(req.guild.id) });
  });

  get('applications', '/applications/submissions', async (req, res) => {
    const listed = await listSubmissions(req.guild.id, {
      ...pageOptions(req.query),
      status: asText(req.query.status, 20) || 'all',
      formId: asText(req.query.formId, 40) || null,
      q: asText(req.query.q, 200),
    });
    res.json(listBundle(listed, 'items'));
  });

  get('applications', '/applications/submissions/:id', async (req, res) => {
    const submissionId = rowId(req.params.id, 'application');
    const submission = await getSubmission(req.guild.id, submissionId);
    if (!submission) return notFound(res, 'application');
    return res.json({ submission });
  });

  post('applications', '/applications/submissions/:id/review', async (req, res) => {
    const submissionId = rowId(req.params.id, 'application');
    const submission = getSubmission(req.guild.id, submissionId);
    if (!submission) return notFound(res, 'application');

    const form = submission.form ?? getForm(req.guild.id, submission.formId);
    if (!canReviewApplication(req.member, form)) {
      return res.status(403).json({ error: 'You do not have permission to review applications in this server.' });
    }

    const action = reviewAction(req.body);
    if (!action) throw new UserError('Pick what to do with the application.');
    const result = await reviewSubmission(req.guild, req.member, submission.id ?? submissionId, {
      action,
      reason: asText(req.body?.reason, MAX_REASON),
      note: asText(req.body?.note, MAX_REASON),
      assigneeId: asText(req.body?.assigneeId, 20) || null,
    });
    log(req, AUDIT_SETTINGS, `Reviewed application #${submissionId} (${action})`);
    return res.json({ ...(isObject(result) ? result : { submission: result }), action });
  });

  get('applications', '/applications/forms/:id/draft', async (req, res) => {
    const formId = rowId(req.params.id, 'application form');
    const draft = getDraft(req.guild.id, formId, req.user.id);
    res.json({ draft: draft ?? null });
  });

  put('applications', '/applications/forms/:id/draft', async (req, res) => {
    const formId = rowId(req.params.id, 'application form');
    const body = isObject(req.body) ? req.body : {};
    const answers = isObject(body.answers) ? body.answers : body;
    const step = Number.parseInt(body.step, 10) || 0;
    const draft = saveDraft(req.guild.id, formId, req.user.id, answers, step);
    res.json({ draft: draft ?? null });
  });

  post('applications', '/applications/forms/:id/submit', async (req, res) => {
    const formId = rowId(req.params.id, 'application form');
    const form = getForm(req.guild.id, formId);
    if (!form) return notFound(res, 'application form');
    const answers = isObject(req.body?.answers) ? req.body.answers : (req.body ?? {});
    const result = await submitApplication(req.guild, req.member, formId, answers);
    log(req, AUDIT_SETTINGS, `Submitted the application form "${formLabel(form)}"`);
    return res.status(201).json({ submission: result });
  });

  get('applications', '/applications/stats', async (req, res) => {
    res.json(getApplicationStats(req.guild.id));
  });

  get('applications', '/applications/export', async (req, res) => {
    const format = asText(req.query.format, 10).toLowerCase() === 'csv' ? 'csv' : 'json';
    const value = await exportSubmissions(req.guild.id, {
      formId: asText(req.query.formId, 40) || null,
      status: asText(req.query.status, 20) || 'all',
      format,
    });
    sendExport(res, 'applications', value, format);
  });

  // ---- Member directory ----------------------------------------------------------------------

  get('members', '/members', async (req, res) => {
    const listed = await listGuildMembers(req.guild, {
      ...pageOptions(req.query),
      page: Number.parseInt(req.query.page, 10) || undefined,
      q: asText(req.query.q, 200),
      roleId: asText(req.query.roleId, 20),
      modStatus: asText(req.query.modStatus, 20) || 'all',
      sort: asText(req.query.sort, 20) || 'joined_desc',
      joinedAfter: Number.parseInt(req.query.joinedAfter, 10) || null,
      joinedBefore: Number.parseInt(req.query.joinedBefore, 10) || null,
    });
    res.json(listed);
  });

  get('members', '/members/:userId', async (req, res) => {
    const userId = memberId(req.params.userId);
    const profile = await getMemberProfile(req.guild, userId);
    if (!profile) return notFound(res, 'member');
    return res.json({ profile });
  });

  post('members', '/members/:userId/roles', async (req, res) => {
    const userId = memberId(req.params.userId);
    if (!Array.isArray(req.body?.roles)) throw new UserError('Send the roles to apply as a list.');
    if (req.body.roles.length > MAX_ROLES) throw new UserError(`Pick at most ${MAX_ROLES} roles at once.`);

    const me = req.guild.members?.me;
    if (!me?.permissions?.has?.(P.ManageRoles)) {
      throw new UserError('The bot needs the Manage Roles permission to change roles.');
    }

    const roleIds = [];
    for (const raw of req.body.roles) {
      const roleId = String(raw ?? '').trim();
      if (!ID_RE.test(roleId)) throw new UserError('One of those roles is not valid.');
      if (roleIds.includes(roleId)) continue;
      const role = req.guild.roles.cache.get(roleId);
      if (!role) throw new UserError('One of those roles no longer exists. Refresh the page and try again.');
      if (role.id === req.guild.id) throw new UserError('The @everyone role cannot be handed out.');
      const problem = givenRoleProblem(role, req.member);
      if (problem) throw new UserError(problem);
      if (role.comparePositionTo(me.roles.highest) >= 0) {
        throw new UserError(`The bot's own role must sit above ${role.name} to hand it out. Move the bot's role higher.`);
      }
      roleIds.push(roleId);
    }

    const result = await updateMemberRoles(req.guild, userId, roleIds, { actor: req.member, user: req.user });
    log(req, AUDIT_SETTINGS, `Changed the roles of member ${userId} (${roleIds.length} role${roleIds.length === 1 ? '' : 's'})`);
    res.json({ ...(isObject(result) ? result : { member: result }), roles: roleIds });
  });

  post('members', '/members/:userId/notes', (req, res) => {
    const userId = memberId(req.params.userId);
    const text = asText(req.body?.text, MAX_NOTE);
    if (!text) throw new UserError('Write the note first.');
    const note = addMemberNote(req.guild.id, userId, { id: req.user.id, username: req.user.username }, text);
    log(req, AUDIT_MODERATION, `Added a staff note to member ${userId}`);
    res.status(201).json({ note });
  });

  del('members', '/members/:userId/notes/:noteId', (req, res) => {
    const userId = memberId(req.params.userId);
    const noteId = rowId(req.params.noteId, 'note');
    deleteMemberNote(req.guild.id, userId, noteId);
    log(req, AUDIT_MODERATION, `Deleted staff note #${noteId} on member ${userId}`);
    res.json({ deleted: true });
  });

  post('members', '/members/:userId/punish', async (req, res) => {
    const userId = memberId(req.params.userId);
    if (!canModerate(req)) {
      return res.status(403).json({ error: 'You need a moderation permission in Discord to punish a member.' });
    }
    if (userId === req.user.id) throw new UserError('You cannot punish yourself from the dashboard.');

    const target = await req.guild.members.fetch(userId).catch(() => null);
    if (!target) throw new UserError('That member is no longer in the server.');

    const body = isObject(req.body) ? req.body : {};
    const hasPreset = body.presetId !== undefined && body.presetId !== null && body.presetId !== '';
    const preset = hasPreset ? getPreset(req.guild.id, rowId(body.presetId, 'punishment')) : null;
    if (hasPreset && !preset) throw new UserError('That punishment no longer exists. Refresh the page and try again.');

    const actions = Array.isArray(body.actions) ? body.actions.filter((item) => typeof item === 'string').slice(0, 10) : null;
    const durationMs = Number(body.durationMs);
    const points = Number(body.points);
    const result = await executePunishment(req.guild, req.member, target, {
      preset,
      actions,
      reason: asText(body.reason, MAX_REASON),
      durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null,
      deleteMessage: Boolean(body.deleteMessage),
      notifyUser: body.notifyUser === undefined ? true : Boolean(body.notifyUser),
      points: Number.isFinite(points) ? points : 0,
      notes: asText(body.notes, MAX_REASON),
      channelId: asText(body.channelId, 20) || null,
      removeRoleIds: Array.isArray(body.removeRoleIds)
        ? body.removeRoleIds.filter((id) => typeof id === 'string').slice(0, 10)
        : [],
      // Approval rules are never bypassed from the dashboard: executePunishment decides.
      bypassApproval: false,
    });
    log(req, AUDIT_MODERATION, `Punished ${userId} from the dashboard`);
    return res.json(isObject(result) ? result : { result });
  });

  // ---- Custom punishments and escalation -----------------------------------------------------

  get('punishments', '/punishments/presets', async (req, res) => {
    const presets = await listPresets(req.guild.id);
    const escalation = await getEscalationConfig(req.guild.id);
    res.json({ presets: Array.isArray(presets) ? presets : [], escalation: escalation ?? null });
  });

  post('punishments', '/punishments/presets', async (req, res) => {
    const preset = await createPreset(req.guild.id, req.body ?? {});
    log(req, AUDIT_SETTINGS, `Created the punishment "${label(preset?.name ?? req.body?.name, 80)}"`);
    res.status(201).json({ preset, presets: await listPresets(req.guild.id) });
  });

  // The literal actions are registered before `/:id` so a preset named "seed" can never shadow them.
  post('punishments', '/punishments/presets/reorder', async (req, res) => {
    if (!Array.isArray(req.body?.ids)) throw new UserError('Send the new order as a list of punishment IDs.');
    const ids = req.body.ids.map((value) => rowId(value, 'punishment'));
    const presets = await reorderPresets(req.guild.id, ids);
    log(req, AUDIT_SETTINGS, 'Reordered the punishment presets');
    res.json({ presets: Array.isArray(presets) ? presets : ids });
  });

  post('punishments', '/punishments/presets/seed', async (req, res) => {
    const presets = await seedDefaultPresets(req.guild.id);
    log(req, AUDIT_SETTINGS, 'Restored the default punishment presets');
    res.json({ presets: Array.isArray(presets) ? presets : await listPresets(req.guild.id) });
  });

  put('punishments', '/punishments/presets/:id', async (req, res) => {
    const presetId = rowId(req.params.id, 'punishment');
    const preset = await updatePreset(req.guild.id, presetId, req.body ?? {});
    if (!preset) return notFound(res, 'punishment');
    log(req, AUDIT_SETTINGS, `Updated the punishment "${label(preset?.name ?? req.body?.name, 80)}"`);
    return res.json({ preset, presets: await listPresets(req.guild.id) });
  });

  del('punishments', '/punishments/presets/:id', async (req, res) => {
    const presetId = rowId(req.params.id, 'punishment');
    await deletePreset(req.guild.id, presetId);
    log(req, AUDIT_SETTINGS, `Deleted punishment preset #${presetId}`);
    res.json({ deleted: true, presets: await listPresets(req.guild.id) });
  });

  put('punishments', '/punishments/escalation', async (req, res) => {
    const escalation = await saveEscalationConfig(req.guild.id, req.body ?? {});
    log(req, AUDIT_SETTINGS, 'Changed the punishment escalation rules');
    res.json({ escalation: escalation ?? (await getEscalationConfig(req.guild.id)) });
  });

  // ---- Ban approvals -------------------------------------------------------------------------

  get('approvals', '/approvals', async (req, res) => {
    const listed = listApprovals(req.guild.id, {
      status: asText(req.query.status, 20) || 'all',
      targetId: asText(req.query.targetId, 20) || null,
      requesterId: asText(req.query.requesterId, 20) || null,
      ...pageOptions(req.query),
    });
    res.json({ config: getApprovalConfig(req.guild.id), ...listBundle(listed, 'approvals') });
  });

  put('approvals', '/approvals/config', async (req, res) => {
    const config = saveApprovalConfig(req.guild.id, req.body ?? {});
    log(req, AUDIT_SETTINGS, 'Changed the approval settings');
    res.json({ config: config ?? getApprovalConfig(req.guild.id) });
  });

  post('approvals', '/approvals/:id/act', async (req, res) => {
    const approvalId = rowId(req.params.id, 'request');
    const action = asText(req.body?.action, 20).toLowerCase();
    if (!action) throw new UserError('Pick what to do with the request.');

    const approval = getApproval(req.guild.id, approvalId);
    if (!approval) return notFound(res, 'request');

    // Fail closed: the approval settings decide who may answer, and nobody may answer their own
    // request (unless the server explicitly allows admins to). actOnApproval re-checks this.
    const config = getApprovalConfig(req.guild.id);
    const check = canApproveRequest(req.member, config, approval);
    if (!check.allowed) return res.status(403).json({ error: check.reason ?? 'You cannot answer this request.' });

    // actOnApproval serialises actions on one request, so a double click cannot apply it twice.
    const result = await actOnApproval(req.guild, req.member, approval.id ?? approvalId, {
      action,
      reason: asText(req.body?.reason, 500),
      modifiedPunishment: isObject(req.body?.modifiedPunishment) ? req.body.modifiedPunishment : undefined,
      escalateCount: Number.isFinite(Number(req.body?.escalateCount)) ? Number(req.body.escalateCount) : undefined,
    });
    // approvals.js records the audit entry itself, including the case reference.
    return res.json(isObject(result) ? result : { result });
  });

  // ---- Moderation centre ---------------------------------------------------------------------

  get('modcenter', '/modcenter/cases', async (req, res) => {
    const listed = listCases(req.guild.id, {
      ...pageOptions(req.query),
      q: asText(req.query.q, 200) || null,
      action: asText(req.query.action, 20) || null,
      status: asText(req.query.status, 20) || 'all',
      userId: asText(req.query.userId, 20) || null,
      modId: asText(req.query.modId, 20) || null,
    });
    const payload = { ...listBundle(listed, 'cases') };
    if (req.query.stats === '1') payload.stats = getModeratorStats(req.guild.id);
    res.json(payload);
  });

  get('modcenter', '/modcenter/cases/:id', async (req, res) => {
    const caseId = rowId(req.params.id, 'case');
    const detail = getCaseDetail(req.guild.id, caseId);
    if (!detail) return notFound(res, 'case');
    return res.json(detail);
  });

  patch('modcenter', '/modcenter/cases/:id', async (req, res) => {
    const caseId = rowId(req.params.id, 'case');
    const updated = editCase(req.guild.id, caseId, { id: req.user.id, username: req.user.username }, {
      reason: asText(req.body?.reason, MAX_REASON) || null,
      note: asText(req.body?.note, MAX_REASON) || null,
      addEvidence: Array.isArray(req.body?.addEvidence)
        ? req.body.addEvidence.filter((item) => typeof item === 'string').slice(0, 20)
        : null,
    });
    // approvals.js records the audit entry itself.
    return res.json(updated);
  });

  post('modcenter', '/modcenter/cases/:id/revoke', async (req, res) => {
    if (!canModerate(req)) {
      return res.status(403).json({ error: 'You need a moderation permission in Discord to revoke a case.' });
    }
    const caseId = rowId(req.params.id, 'case');
    const result = await revokeCase(
      req.guild,
      caseId,
      { id: req.user.id, username: req.user.username, member: req.member },
      { reason: asText(req.body?.reason, MAX_REASON) || null },
    );
    // approvals.js records the audit entry itself.
    return res.json(isObject(result) ? result : { case: result });
  });

  // ---- Monitoring ----------------------------------------------------------------------------

  get('monitoring', '/monitoring/monitors', async (req, res) => {
    res.json({
      monitors: (await listMonitors(req.guild.id)) ?? [],
      limits: { max: MAX_MONITORS_PER_GUILD, minIntervalSec: MIN_INTERVAL_SEC },
    });
  });

  post('monitoring', '/monitoring/monitors', async (req, res) => {
    const monitor = await createMonitor(req.guild.id, req.body ?? {});
    const monitorId = ROW_ID_RE.test(String(monitor?.id ?? '')) ? Number(monitor.id) : null;
    log(req, AUDIT_SETTINGS, `Added the monitor "${label(monitor?.name ?? req.body?.name, 80)}"`);
    res.status(201).json({
      monitor,
      monitors: await listMonitors(req.guild.id),
      snippet: monitorId ? vpsSnippet(req.guild.id, monitorId) : null,
      limits: { max: MAX_MONITORS_PER_GUILD, minIntervalSec: MIN_INTERVAL_SEC },
    });
  });

  put('monitoring', '/monitoring/monitors/:id', async (req, res) => {
    const monitorId = rowId(req.params.id, 'monitor');
    const monitor = await updateMonitor(req.guild.id, monitorId, req.body ?? {});
    if (!monitor) return notFound(res, 'monitor');
    log(req, AUDIT_SETTINGS, `Updated the monitor "${label(monitor?.name ?? req.body?.name, 80)}"`);
    return res.json({ monitor, monitors: await listMonitors(req.guild.id) });
  });

  del('monitoring', '/monitoring/monitors/:id', async (req, res) => {
    const monitorId = rowId(req.params.id, 'monitor');
    await deleteMonitor(req.guild.id, monitorId);
    log(req, AUDIT_SETTINGS, `Deleted monitor #${monitorId}`);
    res.json({ deleted: true, monitors: await listMonitors(req.guild.id) });
  });

  post('monitoring', '/monitoring/monitors/:id/check', async (req, res) => {
    const monitorId = rowId(req.params.id, 'monitor');
    const monitor = await getMonitor(req.guild.id, monitorId);
    if (!monitor) return notFound(res, 'monitor');
    const result = await executeMonitorCycle(req.guild, monitorId);
    log(req, AUDIT_SETTINGS, `Ran a check for the monitor "${label(monitor?.name, 80)}"`);
    return res.json(isObject(result) ? result : { ok: true });
  });

  post('monitoring', '/monitoring/monitors/:id/rotate-token', async (req, res) => {
    const monitorId = rowId(req.params.id, 'monitor');
    const monitor = await getMonitor(req.guild.id, monitorId);
    if (!monitor) return notFound(res, 'monitor');
    const rotated = await rotateIngestToken(req.guild.id, monitorId);
    // The token itself is deliberately never written to the audit log.
    log(req, AUDIT_SETTINGS, `Rotated the ingest token for the monitor "${label(monitor?.name, 80)}"`);
    return res.json({ ...(isObject(rotated) ? rotated : { monitor: rotated }), snippet: vpsSnippet(req.guild.id, monitorId) });
  });

  get('monitoring', '/monitoring/monitors/:id/stats', async (req, res) => {
    const monitorId = rowId(req.params.id, 'monitor');
    const stats = await getMonitorStats(req.guild.id, monitorId);
    if (!stats) return notFound(res, 'monitor');
    return res.json(stats);
  });

  get('monitoring', '/monitoring/monitors/:id/export', async (req, res) => {
    const monitorId = rowId(req.params.id, 'monitor');
    const value = await exportMonitorHistory(req.guild.id, monitorId);
    sendExport(res, `monitor-${monitorId}`, value, asText(req.query.format, 10).toLowerCase());
  });

  post('monitoring', '/monitoring/panels', async (req, res) => {
    const panel = await saveStatusPanel(req.guild.id, req.body ?? {});
    log(req, AUDIT_SETTINGS, 'Saved a status panel');
    res.json({ panel, panels: (await listStatusPanels(req.guild.id)) ?? [] });
  });

  post('monitoring', '/monitoring/panels/:id/publish', async (req, res) => {
    const panelId = rowId(req.params.id, 'status panel');
    const result = await publishStatusPanel(req.guild, panelId);
    log(req, AUDIT_SETTINGS, `Published a status panel in ${channelLabel(req.guild, result?.channelId)}`);
    res.json(isObject(result) ? result : { ok: true });
  });

  del('monitoring', '/monitoring/panels/:id', async (req, res) => {
    const panelId = rowId(req.params.id, 'status panel');
    await deleteStatusPanel(req.guild.id, panelId);
    log(req, AUDIT_SETTINGS, `Deleted status panel #${panelId}`);
    res.json({ deleted: true, panels: (await listStatusPanels(req.guild.id)) ?? [] });
  });

  // ---- Status pages --------------------------------------------------------------------------

  get('statuspages', '/status-pages', async (req, res) => {
    res.json({ pages: (await listStatusPages(req.guild.id)) ?? [] });
  });

  post('statuspages', '/status-pages', async (req, res) => {
    const page = await saveStatusPage(req.guild.id, req.body ?? {});
    log(req, AUDIT_SETTINGS, `Created the status page "${label(page?.slug ?? req.body?.slug, 64)}"`);
    res.status(201).json({ page, pages: (await listStatusPages(req.guild.id)) ?? [] });
  });

  put('statuspages', '/status-pages/:id', async (req, res) => {
    const pageId = rowId(req.params.id, 'status page');
    const page = await saveStatusPage(req.guild.id, { ...(isObject(req.body) ? req.body : {}), id: pageId });
    if (!page) return notFound(res, 'status page');
    log(req, AUDIT_SETTINGS, `Updated the status page "${label(page?.slug ?? req.body?.slug, 64)}"`);
    return res.json({ page, pages: (await listStatusPages(req.guild.id)) ?? [] });
  });

  del('statuspages', '/status-pages/:id', async (req, res) => {
    const pageId = rowId(req.params.id, 'status page');
    await deleteStatusPage(req.guild.id, pageId);
    log(req, AUDIT_SETTINGS, `Deleted status page #${pageId}`);
    res.json({ deleted: true, pages: (await listStatusPages(req.guild.id)) ?? [] });
  });
}

/**
 * Registers the public status page and its token-authenticated ingest endpoints.
 *
 * Call this on the Express app BEFORE the dashboard's login gate: a public status page has to be
 * readable without a session, and a VPS agent cannot log in. Nothing else is exposed here.
 *
 * @param {import('express').Express} app The dashboard Express app.
 * @param {{ client?: import('discord.js').Client, publicDir?: string }} [hooks]
 */
export function registerPublicStatusRoutes(app, { client, publicDir } = {}) {
  if (!app || typeof app.get !== 'function' || typeof app.use !== 'function') {
    throw new Error('registerPublicStatusRoutes needs the dashboard Express app.');
  }
  const dir = typeof publicDir === 'string' && publicDir ? publicDir : fileURLToPath(new URL('./public/', import.meta.url));
  const hits = new Map();

  // Fixed-window per-address limiter for the unauthenticated ingest endpoints. Tokens are still
  // checked by the monitoring module; this only stops brute force and accidental floods.
  const allowIngest = (req) => {
    const key = addressKey(clientAddress(req));
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.reset <= now) {
      if (hits.size > 5_000) {
        for (const [stale, value] of hits) if (value.reset <= now) hits.delete(stale);
      }
      hits.set(key, { count: 1, reset: now + INGEST_WINDOW_MS });
      return true;
    }
    if (entry.count >= INGEST_LIMIT) return false;
    entry.count += 1;
    return true;
  };

  const dataFor = async (slug) => {
    if (!SLUG_RE.test(slug)) return null;
    const data = await getPublicStatusPageData(slug);
    if (!statusPageIsPublic(data)) return null;
    // If the bot has been removed from the page's server, the page is gone too.
    const guildId = data?.guildId ?? data?.guild_id;
    if (client && guildId && !client.guilds.cache.has(String(guildId))) return null;
    return data;
  };

  const hidden = (res) =>
    res.status(404).set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).type('text/plain').send('Error');

  const publicHeaders = (res, cache = 'no-store') => {
    res.set({
      'Content-Security-Policy': PUBLIC_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Cache-Control': cache,
    });
  };

  app.get('/status/:slug', async (req, res) => {
    let data = null;
    try {
      data = await dataFor(String(req.params.slug ?? ''));
    } catch {
      data = null;
    }
    if (!data) return hidden(res);
    publicHeaders(res, 'no-cache');
    return res
      .type('text/html; charset=utf-8')
      .send(statusPageHtml(String(req.params.slug), asText(data.name ?? data.title, 80)));
  });

  const sendAsset = (name, contentType) => (req, res) => {
    publicHeaders(res, 'no-cache');
    res.type(contentType);
    res.sendFile(join(dir, name), (error) => {
      if (!error) return;
      if (res.headersSent) return;
      hidden(res);
    });
  };

  app.get('/status-page.js', sendAsset('status-page.js', 'text/javascript; charset=utf-8'));
  app.get('/status-page.css', sendAsset('status-page.css', 'text/css; charset=utf-8'));

  app.get('/api/public/status/:slug', async (req, res) => {
    let data = null;
    try {
      data = await dataFor(String(req.params.slug ?? ''));
    } catch {
      data = null;
    }
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    if (!data) return res.status(404).json({ error: 'Not found.' });
    // Only the public payload leaves this route, with any credential-shaped field removed.
    return res.json(scrubSecrets(data));
  });

  const json = express.json({ limit: '32kb' });

  const ingest = async (res, run) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    try {
      const result = await run();
      if (result === false || result === null) return res.status(401).json({ ok: false });
      return res.json({ ok: true });
    } catch (error) {
      if (error instanceof UserError) return res.status(401).json({ ok: false });
      if (/token/i.test(String(error?.message ?? ''))) return res.status(401).json({ ok: false });
      console.error('[dashboard] Status ingest failed:', error);
      return res.status(500).json({ ok: false });
    }
  };

  app.post('/api/ingest/heartbeat/:token', json, (req, res) => {
    if (!allowIngest(req)) return res.status(429).set('Cache-Control', 'no-store').json({ ok: false });
    const token = String(req.params.token ?? '');
    if (!TOKEN_RE.test(token)) return res.status(401).set('Cache-Control', 'no-store').json({ ok: false });
    return ingest(res, () => recordHeartbeat(token, isObject(req.body) ? req.body : {}));
  });

  app.post('/api/ingest/vps/:token', json, (req, res) => {
    if (!allowIngest(req)) return res.status(429).set('Cache-Control', 'no-store').json({ ok: false });
    const header = String(req.get('authorization') ?? '');
    const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1] ?? '';
    if (header && !bearer) return res.status(401).set('Cache-Control', 'no-store').json({ ok: false });
    const token = bearer || String(req.params.token ?? '');
    if (!TOKEN_RE.test(token)) return res.status(401).set('Cache-Control', 'no-store').json({ ok: false });
    return ingest(res, () => recordVpsMetrics(token, isObject(req.body) ? req.body : {}));
  });

  // Malformed or oversized JSON must not fall through to the dashboard's hidden 404 page.
  app.use('/api/ingest', (error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error?.type === 'entity.parse.failed') {
      return res.status(400).set('Cache-Control', 'no-store').json({ ok: false });
    }
    if (error?.type === 'entity.too.large') {
      return res.status(413).set('Cache-Control', 'no-store').json({ ok: false });
    }
    return next(error);
  });
}

export default { ADVANCED_ROUTE_PATTERNS, registerAdvancedRoutes, registerPublicStatusRoutes };
