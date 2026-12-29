// Dashboard API and public routes for the v1.5.0 platform: staff inbox, modmail, member reports,
// ban appeals, raid shield, protection tools, the server doctor, security guards, the media vault,
// workflows v2, webhooks, the job scheduler, the event stream and community extras.
//
// Two registrations live here:
//
//   registerV15Routes(api, hooks)        guild-scoped, session-authenticated /api routes
//   registerV15PublicRoutes(app, hooks)  the incoming-webhook endpoint and the public appeal form
//
// SECURITY
// - Every guild route reads `req.guild.id`, never `req.params.guildId`, so a request can only touch
//   the server it was authorised for.
// - Every route re-checks its page grant (view for GET, edit for everything else). A missing or stale
//   route mapping in src/access.js must never widen access.
// - Incoming webhook tokens, outgoing signing secrets and vault paths never reach the audit log. A
//   new or rotated incoming webhook token is returned once and is never stored in clear.
// - The public appeal page shows only the server name and the configured questions. Submission
//   errors are stripped of appeal and case numbers, so the form cannot be used to probe.
// - src/access.js imports V15_ROUTE_PATTERNS from this file, so the page checks are imported on
//   first use. A static import would deadlock the two modules; workflows-v2.js and server-doctor.js
//   are imported inside their handlers so this file always imports cleanly.
import express from 'express';
import { recordAudit as defaultRecordAudit } from '../audit.js';
import { addressKey, clientAddress } from './limits.js';
import { ID_RE, UserError } from '../util.js';
import { getBusStats, getRecentEvents, subscribeGuildSse } from '../event-bus.js';
import { cancelJob, enqueueJob, getJobStats, listJobs } from '../job-scheduler.js';
import {
  appendThreadMessage,
  assignModmailThread,
  blockModmailUser,
  closeModmailThread,
  deleteSnippet,
  getModmailConfig,
  getThread,
  getThreadTranscript,
  listModmailBlocks,
  listSnippets,
  listThreads,
  modmailTranscriptText,
  saveModmailConfig,
  saveSnippet,
  unblockModmailUser,
} from '../modmail.js';
import { getReport, getReportStats, getReportsConfig, listReports, saveReportsConfig, updateReportStatus } from '../reports.js';
import { canReviewAppeal, getAppeal, getAppealsConfig, listAppeals, reviewAppeal, saveAppealsConfig, submitAppeal } from '../appeals.js';
import {
  captureStructureSnapshot,
  deleteStructureSnapshot,
  diffStructureSnapshot,
  getShieldConfig,
  getShieldStatus,
  liftRaidMeasures,
  listShieldIncidents,
  listStructureSnapshots,
  lockServer as shieldLockdown,
  restoreStructureSnapshot,
  saveShieldConfig,
} from '../shield.js';
import {
  getSecretGuardConfig,
  listHashChainEntries,
  listUserSessions,
  revokeOtherSessions,
  revokeSession,
  saveSecretGuardConfig,
  verifyHashChain,
} from '../security-guards.js';
import {
  MAX_VAULT_FILE_BYTES,
  deleteVaultMedia,
  getVaultMedia,
  getVaultStats,
  listVaultMedia,
  readVaultMediaFile,
  storeVaultMedia,
  storeVaultMediaFromUrl,
} from '../media-vault.js';
import {
  createIncomingWebhook,
  createOutgoingWebhook,
  deleteIncomingWebhook,
  deleteOutgoingWebhook,
  handleIncomingWebhook,
  listIncomingWebhooks,
  listOutgoingWebhooks,
  rotateIncomingWebhookToken,
  testOutgoingWebhook,
  updateOutgoingWebhook,
  webhookGatewayStatus,
} from '../webhook-gateway.js';
import { awardBadge, BADGE_CATALOG, getBirthdayConfig, getUpcomingBirthdays, giveawayOverview, listForumConfigs, listUserBadges, revokeBadge, saveBirthdayConfig, saveForumConfig, stickyOverview } from '../features/community-plus.js';
import {
  clearPersistedRoles,
  getRolePersistConfig,
  listActiveLockdowns,
  listPersistedRoles,
  lockChannel,
  lockServer as toolsLockServer,
  saveRolePersistConfig,
  unlockChannel,
  unlockServer,
} from '../features/protection-tools.js';

// Staff pages that may reach these surfaces. src/access.js spreads these into its ROUTE_PAGES.
export const V15_ROUTE_PATTERNS = [
  [/^\/v15\/(?:inbox|modmail|reports|appeals)(?:\/.*)?$/, 'inbox'],
  [/^\/v15\/(?:shield|protection)(?:\/.*)?$/, 'shield'],
  [/^\/v15\/(?:doctor|security|vault)(?:\/.*)?$/, 'doctor'],
  [/^\/v15\/(?:workflows-v2|webhooks|community|events|jobs)(?:\/.*)?$/, 'automation'],
];

const PUBLIC_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const PUBLIC_HEADERS = {
  'Content-Security-Policy': PUBLIC_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
};
const HOOK_LIMIT = 60;
const APPEAL_LIMIT = 10;
const PAGE_LIMIT = 40;
const WINDOW_MS = 60_000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const body = (req) => (isObject(req.body) ? req.body : {});
const page = (query, fallback = 25) => {
  const limit = Number.parseInt(query?.limit, 10);
  const offset = Number.parseInt(query?.offset, 10);
  return {
    limit: Number.isFinite(limit) ? Math.min(100, Math.max(1, limit)) : fallback,
    offset: Number.isFinite(offset) ? Math.max(0, offset) : 0,
  };
};
const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

function windowLimiter(limit) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.reset <= now) {
      if (hits.size > 2_000) for (const [stale, value] of hits) if (value.reset <= now) hits.delete(stale);
      hits.set(key, { count: 1, reset: now + WINDOW_MS });
      return true;
    }
    if (entry.count >= limit) return false;
    entry.count += 1;
    return true;
  };
}

const hidden = (res) => res.status(404).set(PUBLIC_HEADERS).type('text/plain').send('Error');

// ---- Public appeal page (no session, no inline script, no dashboard files) --------------------

const APPEAL_CSS = `:root{color-scheme:light dark}*{box-sizing:border-box}body{margin:0;padding:2rem 1rem;
font:16px/1.5 system-ui,sans-serif;background:#0f1115;color:#e9edf2}main{max-width:34rem;margin:0 auto;
background:#171a21;border:1px solid #2a2f3a;border-radius:14px;padding:1.5rem}h1{font-size:1.35rem;
margin:0 0 .25rem}p{color:#a9b3c1;margin:.25rem 0 1rem}label{display:block;margin:1rem 0 .35rem;
font-weight:600}textarea,input{width:100%;padding:.6rem;border-radius:8px;border:1px solid #394150;
background:#0f1115;color:inherit;font:inherit}button{margin-top:1.25rem;width:100%;padding:.7rem;
border:0;border-radius:8px;background:#5b8cff;color:#fff;font-weight:700;cursor:pointer}
.error{margin-top:1rem;padding:.75rem;border-radius:8px;background:#3a1620;color:#ffb4c0}`;

function appealPage(guildId, guildName, config, { error = '', sent = false } = {}) {
  const questions = Array.isArray(config?.questions) ? config.questions : [];
  const fields = questions
    .map((question) => {
      const id = escapeHtml(question.id);
      const label = escapeHtml(question.label || 'Question');
      const placeholder = escapeHtml(question.placeholder || '');
      const required = question.required === false ? '' : ' required';
      const max = Number(question.maxLength) > 0 ? ` maxlength="${Number(question.maxLength)}"` : '';
      return `<label for="q_${id}">${label}</label><textarea id="q_${id}" name="q_${id}" rows="3" placeholder="${placeholder}"${max}${required}></textarea>`;
    })
    .join('');
  const invite = sent && /^https?:\/\//i.test(String(config?.inviteUrl ?? ''))
    ? `<p><a href="${escapeHtml(config.inviteUrl)}" rel="noreferrer noopener">Join the server</a></p>`
    : '';
  const inner = sent
    ? `<h1>Appeal sent</h1><p>Staff will review it and answer ${config?.dmOnDecision === false ? 'in the server' : 'by direct message'}.</p>${invite}`
    : `<h1>Ban appeal</h1><p>${escapeHtml(guildName)}</p>
<form method="post" action="/api/public/appeals/${escapeHtml(guildId)}">
<p><label for="user">Your Discord user ID</label><input id="user" name="userId" inputmode="numeric" pattern="\\d{17,20}" required></p>
${fields}
<button type="submit">Send appeal</button></form>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ban appeal · ${escapeHtml(guildName)}</title><link rel="stylesheet" href="/appeals/app.css"></head><body><main>${inner}</main></body></html>`;
}

const safeSubmitError = (error) =>
  String(error?.message ?? 'That appeal could not be submitted.')
    .replace(/#\d+/g, 'an appeal')
    .replace(/\b\d{17,20}\b/g, 'that user')
    .slice(0, 300);

/**
 * Registers the unauthenticated public routes. Call this on the Express app BEFORE the dashboard's
 * login gate: an incoming webhook cannot log in, and a banned member cannot open the dashboard.
 */
export function registerV15PublicRoutes(app, { client } = {}) {
  if (!app || typeof app.post !== 'function' || typeof app.get !== 'function') {
    throw new Error('registerV15PublicRoutes needs the dashboard Express app.');
  }
  const hookHits = windowLimiter(HOOK_LIMIT);
  const appealHits = windowLimiter(APPEAL_LIMIT);
  const json = express.json({ limit: '64kb' });
  const form = express.urlencoded({ extended: false, limit: '32kb' });

  app.post('/api/hooks/in/:slug', json, async (req, res) => {
    res.set(PUBLIC_HEADERS);
    if (!hookHits(addressKey(clientAddress(req)))) return res.status(429).json({ ok: false });
    const slug = text(req.params.slug, 64);
    const header = String(req.get('authorization') ?? '');
    const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1] ?? '';
    const token = bearer || text(req.get('x-webhook-token'), 256) || text(req.query.token, 256);
    try {
      const result = await handleIncomingWebhook(slug, {
        token,
        ip: clientAddress(req),
        body: req.body,
        client,
      });
      return res.status(200).json({ ok: true, delivered: Boolean(result?.delivered) });
    } catch (error) {
      if (error instanceof UserError) return res.status(401).json({ ok: false });
      console.warn('[dashboard] Incoming webhook failed:', error.message);
      return res.status(500).json({ ok: false });
    }
  });

  app.get('/appeals/app.css', (req, res) => {
    res.set({ ...PUBLIC_HEADERS, 'Cache-Control': 'public, max-age=300' }).type('text/css; charset=utf-8').send(APPEAL_CSS);
  });

  app.get('/appeals/:guildId', (req, res) => {
    res.set(PUBLIC_HEADERS);
    const guildId = String(req.params.guildId ?? '');
    if (!ID_RE.test(guildId)) return hidden(res);
    const guild = client?.guilds?.cache?.get?.(guildId) ?? null;
    const config = getAppealsConfig(guildId);
    if (!guild || !config.enabled) return hidden(res);
    return res
      .type('text/html; charset=utf-8')
      .send(appealPage(guildId, guild.name, config, { sent: req.query.sent === '1' }));
  });

  app.post('/api/public/appeals/:guildId', json, form, async (req, res) => {
    res.set(PUBLIC_HEADERS);
    const wantsJson = req.is('application/json') || String(req.get('accept') ?? '').includes('application/json');
    const guildId = String(req.params.guildId ?? '');
    if (!ID_RE.test(guildId)) return hidden(res);
    const guild = client?.guilds?.cache?.get?.(guildId) ?? null;
    const config = guild ? getAppealsConfig(guildId) : null;
    const fail = (status, message) =>
      wantsJson
        ? res.status(status).json({ error: message })
        : res.status(status).type('text/html; charset=utf-8').send(appealPage(guildId, guild?.name ?? 'this server', config, { error: message }));
    if (!guild) return hidden(res);
    if (!appealHits(addressKey(clientAddress(req)))) return fail(429, 'Too many attempts. Wait a minute and try again.');
    if (!config.enabled) return fail(400, 'Ban appeals are closed in this server right now.');

    const input = body(req);
    const userId = text(input.userId, 32);
    if (!ID_RE.test(userId)) return fail(400, 'Enter your Discord user ID.');
    const answers = isObject(input.answers) ? { ...input.answers } : {};
    for (const question of config.questions ?? []) {
      const value = input[`q_${question.id}`];
      if (typeof value === 'string' && value.trim()) answers[question.id] = value.trim().slice(0, 2_000);
    }

    let banned;
    try {
      await guild.bans.fetch(userId);
      banned = true;
    } catch (error) {
      banned = error?.code === 10026 ? false : undefined;
    }

    try {
      const appeal = submitAppeal({
        guildId,
        userId,
        userTag: text(input.userTag ?? input.username, 100),
        answers,
        reason: text(input.reason, 1_000),
        banned,
      });
      if (wantsJson) return res.status(200).json({ ok: true, appeal: { id: appeal.id, status: appeal.status } });
      return res.redirect(303, `/appeals/${guildId}?sent=1`);
    } catch (error) {
      if (error instanceof UserError) return fail(400, safeSubmitError(error));
      console.warn('[dashboard] Public appeal failed:', error.message);
      return fail(500, 'That appeal could not be submitted. Try again later.');
    }
  });

  // Malformed JSON on the public hook endpoint must answer a plain 400, not the dashboard's 500 page.
  app.use('/api/hooks', (error, req, res, next) => {
    if (res.headersSent) return next(error);
    return res.status(400).set(PUBLIC_HEADERS).json({ ok: false });
  });
}

/** Registers the guild-scoped v1.5.0 API on the dashboard router. */
export function registerV15Routes(api, { client, recordAudit } = {}) {
  if (!api || typeof api.get !== 'function' || typeof api.post !== 'function') {
    throw new Error('registerV15Routes needs the dashboard API router.');
  }
  const audit = typeof recordAudit === 'function' ? recordAudit : defaultRecordAudit;

  const log = (req, action, summary) => {
    try {
      audit(req.guild.id, req.user, action, summary);
    } catch (error) {
      console.warn(`[dashboard] Could not record the v1.5 audit entry: ${error.message}`);
    }
  };

  // access.js imports V15_ROUTE_PATTERNS from this file, so it is loaded on first request instead of
  // at load time: a static import would read the patterns before they exist and fail.
  let accessModule = null;
  const accessOf = async () => {
    accessModule ??= await import('../access.js');
    return accessModule;
  };

  const attach = (verb, pageKey, path, ...handlers) => {
    const read = verb === 'get';
    const handler = handlers.pop();
    if (typeof handler !== 'function') throw new Error('A v1.5 route needs a handler.');
    api[verb](`/guilds/:guildId${path}`, ...handlers, async (req, res, next) => {
      try {
        const { canEditPage, canViewPage } = await accessOf();
        const allowed = read ? canViewPage(req.access, pageKey) : canEditPage(req.access, pageKey);
        if (!allowed) {
          return res
            .status(403)
            .json({ error: read ? 'You do not have permission to view this page.' : 'You do not have permission to edit this page.' });
        }
        return await handler(req, res);
      } catch (error) {
        return next(error);
      }
    });
  };

  const denied = (res, reason) => res.status(403).json({ error: reason });

  // ---- Inbox: modmail -------------------------------------------------------------------------

  attach('get', 'inbox', '/v15/inbox', (req, res) => {
    const guildId = req.guild.id;
    res.json({
      modmail: getModmailConfig(guildId),
      threads: listThreads(guildId, { status: text(req.query.status, 10) || 'open', ...page(req.query, PAGE_LIMIT) }),
      snippets: listSnippets(guildId),
      blocks: listModmailBlocks(guildId),
      reports: { config: getReportsConfig(guildId), stats: getReportStats(guildId), ...listReports(guildId, { status: 'all', ...page(req.query, PAGE_LIMIT) }) },
      appeals: { config: getAppealsConfig(guildId), list: listAppeals(guildId, { status: 'all', ...page(req.query, PAGE_LIMIT) }) },
    });
  });

  attach('patch', 'inbox', '/v15/modmail', (req, res) => {
    const config = saveModmailConfig(req.guild.id, body(req));
    log(req, 'settings', 'Saved modmail settings');
    res.json({ config });
  });

  attach('get', 'inbox', '/v15/modmail/:id', (req, res) => {
    const thread = getThread(req.guild.id, req.params.id);
    if (!thread) throw new UserError('That modmail conversation no longer exists.');
    const transcript = getThreadTranscript(req.guild.id, thread.id);
    res.json({ thread, transcript, text: transcript ? modmailTranscriptText(transcript) : '' });
  });

  attach('post', 'inbox', '/v15/modmail/:id/reply', (req, res) => {
    const content = text(body(req).content, 4_000);
    if (!content) throw new UserError('Write a reply first.');
    const thread = getThread(req.guild.id, req.params.id);
    if (!thread) throw new UserError('That modmail conversation no longer exists.');
    const saved = appendThreadMessage(req.guild.id, thread.id, {
      authorId: req.user.id,
      authorName: req.user.username,
      direction: 'out',
      content,
    });
    log(req, 'moderation', `Replied to modmail ${thread.threadCode ?? thread.id}`);
    res.json({ thread: saved.thread, message: saved.message });
  });

  attach('post', 'inbox', '/v15/modmail/:id/assign', (req, res) => {
    const staffId = body(req).staffId === null ? null : text(body(req).staffId, 32);
    if (staffId !== null && !ID_RE.test(staffId)) throw new UserError('That staff member ID is not valid.');
    const thread = assignModmailThread(req.guild.id, req.params.id, staffId);
    log(req, 'moderation', `Assigned modmail #${req.params.id}`);
    res.json({ thread });
  });

  attach('post', 'inbox', '/v15/modmail/:id/close', (req, res) => {
    const thread = closeModmailThread(req.guild.id, req.params.id, {
      closedBy: req.user.id,
      closedByName: req.user.username,
      reason: text(body(req).reason, 500),
    });
    log(req, 'moderation', `Closed modmail #${req.params.id}`);
    res.json({ thread });
  });

  attach('post', 'inbox', '/v15/modmail/snippets', (req, res) => {
    const name = text(body(req).name, 60);
    const content = text(body(req).content, 2_000);
    if (!name || !content) throw new UserError('Give the snippet a name and some text.');
    const snippet = saveSnippet(req.guild.id, { name, content, createdBy: req.user.id });
    log(req, 'settings', `Saved modmail snippet "${name}"`);
    res.json({ snippet, snippets: listSnippets(req.guild.id) });
  });

  attach('delete', 'inbox', '/v15/modmail/snippets/:name', (req, res) => {
    deleteSnippet(req.guild.id, req.params.name);
    log(req, 'settings', `Deleted modmail snippet "${text(req.params.name, 60)}"`);
    res.json({ deleted: true, snippets: listSnippets(req.guild.id) });
  });

  attach('post', 'inbox', '/v15/modmail/block', (req, res) => {
    const userId = text(body(req).userId, 32);
    if (!ID_RE.test(userId)) throw new UserError('That member ID is not valid.');
    const block = blockModmailUser(req.guild.id, userId, {
      moderatorId: req.user.id,
      reason: text(body(req).reason, 500),
    });
    log(req, 'moderation', `Blocked ${userId} from modmail`);
    res.json({ block, blocks: listModmailBlocks(req.guild.id) });
  });

  attach('delete', 'inbox', '/v15/modmail/block/:userId', (req, res) => {
    unblockModmailUser(req.guild.id, text(req.params.userId, 32));
    log(req, 'moderation', `Unblocked ${text(req.params.userId, 32)} from modmail`);
    res.json({ unblocked: true, blocks: listModmailBlocks(req.guild.id) });
  });

  // ---- Inbox: reports and appeals -------------------------------------------------------------

  attach('get', 'inbox', '/v15/reports', (req, res) => {
    res.json({
      config: getReportsConfig(req.guild.id),
      stats: getReportStats(req.guild.id),
      ...listReports(req.guild.id, { status: text(req.query.status, 20) || 'all', ...page(req.query) }),
    });
  });

  attach('patch', 'inbox', '/v15/reports', (req, res) => {
    const config = saveReportsConfig(req.guild.id, body(req));
    log(req, 'settings', 'Saved member report settings');
    res.json({ config });
  });

  attach('get', 'inbox', '/v15/reports/:id', (req, res) => {
    const report = getReport(req.guild.id, req.params.id);
    if (!report) throw new UserError('That report no longer exists.');
    res.json({ report });
  });

  attach('post', 'inbox', '/v15/reports/:id/status', (req, res) => {
    const input = body(req);
    const report = updateReportStatus(req.guild.id, req.params.id, {
      status: text(input.status, 20),
      staffId: req.user.id,
      staffName: req.user.username,
      resolutionNote: text(input.note, 1_000) || null,
      linkedCaseId: text(input.caseId, 32) || null,
    });
    log(req, 'moderation', `Moved report #${req.params.id} to ${report.status}`);
    res.json({ report, stats: getReportStats(req.guild.id) });
  });

  attach('get', 'inbox', '/v15/appeals', (req, res) => {
    res.json({
      config: getAppealsConfig(req.guild.id),
      appeals: listAppeals(req.guild.id, { status: text(req.query.status, 20) || 'all', ...page(req.query) }),
    });
  });

  attach('patch', 'inbox', '/v15/appeals', (req, res) => {
    const config = saveAppealsConfig(req.guild.id, body(req));
    log(req, 'settings', 'Saved ban appeal settings');
    res.json({ config });
  });

  attach('get', 'inbox', '/v15/appeals/:id', (req, res) => {
    const appeal = getAppeal(req.guild.id, req.params.id);
    if (!appeal) throw new UserError('That appeal no longer exists.');
    res.json({ appeal });
  });

  attach('post', 'inbox', '/v15/appeals/:id/review', async (req, res) => {
    const config = getAppealsConfig(req.guild.id);
    if (!canReviewAppeal(req.member, config)) return denied(res, 'You do not have permission to review appeals.');
    const input = body(req);
    const decision = text(input.decision, 20);
    if (!['approved', 'denied', 'info_requested'].includes(decision)) {
      throw new UserError('Pick approve, deny or ask for more information.');
    }
    const appeal = await reviewAppeal(req.guild, req.params.id, req.user, {
      decision,
      reason: text(input.reason, 1_000),
      unban: input.unban !== false,
    });
    log(req, 'moderation', `Set appeal #${req.params.id} to ${decision}`);
    res.json({ appeal });
  });

  // ---- Shield and protection tools ------------------------------------------------------------

  attach('get', 'shield', '/v15/shield', (req, res) => {
    const guildId = req.guild.id;
    res.json({
      config: getShieldConfig(guildId),
      status: getShieldStatus(guildId),
      incidents: listShieldIncidents(guildId, { limit: page(req.query).limit, type: text(req.query.type, 20) }),
      snapshots: listStructureSnapshots(guildId),
    });
  });

  attach('patch', 'shield', '/v15/shield', (req, res) => {
    const config = saveShieldConfig(req.guild.id, body(req));
    log(req, 'settings', 'Saved raid shield settings');
    res.json({ config, status: getShieldStatus(req.guild.id) });
  });

  attach('post', 'shield', '/v15/shield/lockdown', async (req, res) => {
    const input = body(req);
    const minutes = Math.min(1_440, Math.max(1, Number.parseInt(input.minutes, 10) || 15));
    const result = await shieldLockdown(req.guild, { actorId: req.user.id, reason: text(input.reason, 300), minutes });
    log(req, 'moderation', `Started a raid lockdown for ${minutes} minutes`);
    res.json({ result, status: getShieldStatus(req.guild.id) });
  });

  attach('post', 'shield', '/v15/shield/lift', async (req, res) => {
    const result = await liftRaidMeasures(req.guild, { actorId: req.user.id });
    log(req, 'moderation', 'Lifted raid measures');
    res.json({ result, status: getShieldStatus(req.guild.id) });
  });

  attach('post', 'shield', '/v15/shield/snapshots', (req, res) => {
    const snapshot = captureStructureSnapshot(req.guild, { name: text(body(req).name, 80), actorId: req.user.id });
    log(req, 'settings', `Captured structure snapshot #${snapshot.id}`);
    res.json({ snapshot, snapshots: listStructureSnapshots(req.guild.id) });
  });

  attach('get', 'shield', '/v15/shield/snapshots/:id/diff', (req, res) => {
    res.json({ diff: diffStructureSnapshot(req.guild, req.params.id) });
  });

  attach('post', 'shield', '/v15/shield/snapshots/:id/restore', async (req, res) => {
    const input = body(req);
    const dryRun = input.dryRun !== false && input.confirm !== true;
    const result = await restoreStructureSnapshot(req.guild, req.params.id, { dryRun, actorId: req.user.id });
    if (!dryRun) log(req, 'settings', `Restored structure snapshot #${req.params.id}`);
    res.json({ result, dryRun });
  });

  attach('delete', 'shield', '/v15/shield/snapshots/:id', (req, res) => {
    deleteStructureSnapshot(req.guild.id, req.params.id);
    log(req, 'settings', `Deleted structure snapshot #${req.params.id}`);
    res.json({ deleted: true, snapshots: listStructureSnapshots(req.guild.id) });
  });

  attach('get', 'shield', '/v15/protection', (req, res) => {
    const guildId = req.guild.id;
    res.json({
      rolePersist: getRolePersistConfig(guildId),
      persisted: listPersistedRoles(guildId, page(req.query)),
      lockdowns: listActiveLockdowns(guildId),
    });
  });

  attach('patch', 'shield', '/v15/protection', (req, res) => {
    const config = saveRolePersistConfig(req.guild.id, body(req));
    log(req, 'settings', 'Saved role persistence settings');
    res.json({ rolePersist: config });
  });

  attach('post', 'shield', '/v15/protection/lock', async (req, res) => {
    const channelId = text(body(req).channelId, 32);
    const channel = channelId ? req.guild.channels.cache.get(channelId) : null;
    if (channelId && !channel) throw new UserError('That channel no longer exists.');
    const result = channel
      ? await lockChannel(channel, { actorId: req.user.id, reason: text(body(req).reason, 300) })
      : await toolsLockServer(req.guild, { actorId: req.user.id, reason: text(body(req).reason, 300) });
    log(req, 'moderation', channelId ? `Locked channel ${channelId}` : 'Locked the server');
    res.json({ result, lockdowns: listActiveLockdowns(req.guild.id) });
  });

  attach('post', 'shield', '/v15/protection/unlock', async (req, res) => {
    const channelId = text(body(req).channelId, 32);
    const channel = channelId ? req.guild.channels.cache.get(channelId) : null;
    if (channelId && !channel) throw new UserError('That channel no longer exists.');
    const result = channel
      ? await unlockChannel(channel, { actorId: req.user.id, reason: text(body(req).reason, 300) })
      : await unlockServer(req.guild, { actorId: req.user.id, reason: text(body(req).reason, 300) });
    log(req, 'moderation', channelId ? `Unlocked channel ${channelId}` : 'Unlocked the server');
    res.json({ result, lockdowns: listActiveLockdowns(req.guild.id) });
  });

  attach('delete', 'shield', '/v15/protection/persisted/:userId', (req, res) => {
    clearPersistedRoles(req.guild.id, text(req.params.userId, 32));
    log(req, 'settings', `Cleared saved roles for ${text(req.params.userId, 32)}`);
    res.json({ cleared: true, persisted: listPersistedRoles(req.guild.id, page(req.query)) });
  });

  // ---- Doctor, security and the media vault ---------------------------------------------------

  attach('get', 'doctor', '/v15/doctor', async (req, res) => {
    const { getFirstRunChecklist, runServerDoctor } = await import('../server-doctor.js');
    res.json({ doctor: runServerDoctor(req.guild), checklist: getFirstRunChecklist(req.guild) });
  });

  attach('post', 'doctor', '/v15/doctor/simulate', async (req, res) => {
    const { simulatePermissions } = await import('../server-doctor.js');
    const input = body(req);
    res.json({
      result: simulatePermissions(req.guild, {
        channelId: text(input.channelId, 32) || null,
        roleIds: Array.isArray(input.roleIds) ? input.roleIds.filter((id) => ID_RE.test(String(id))) : [],
        userId: ID_RE.test(String(input.userId ?? '')) ? String(input.userId) : null,
      }),
    });
  });

  attach('get', 'doctor', '/v15/security', (req, res) => {
    const guildId = req.guild.id;
    const scope = text(req.query.scope, 40) || undefined;
    res.json({
      guard: getSecretGuardConfig(guildId),
      chain: verifyHashChain(guildId, scope),
      entries: listHashChainEntries(guildId, { scope, limit: page(req.query).limit, offset: page(req.query).offset }),
      sessions: listUserSessions(req.user.id, req.sessionHash || null),
    });
  });

  attach('patch', 'doctor', '/v15/security', (req, res) => {
    const guard = saveSecretGuardConfig(req.guild.id, body(req));
    log(req, 'settings', 'Saved security guard settings');
    res.json({ guard });
  });

  attach('delete', 'doctor', '/v15/security/sessions/:id', (req, res) => {
    revokeSession(req.user.id, text(req.params.id, 128));
    log(req, 'settings', 'Revoked one of their own dashboard sessions');
    res.json({ revoked: true, sessions: listUserSessions(req.user.id, req.sessionHash || null) });
  });

  attach('post', 'doctor', '/v15/security/sessions/revoke-others', (req, res) => {
    const count = revokeOtherSessions(req.user.id, req.sessionHash || null);
    log(req, 'settings', 'Signed out their other dashboard sessions');
    res.json({ revokedCount: count, sessions: listUserSessions(req.user.id, req.sessionHash || null) });
  });

  attach('get', 'doctor', '/v15/vault', (req, res) => {
    res.json({
      stats: getVaultStats(req.guild.id),
      media: listVaultMedia(req.guild.id, { ...page(req.query, 50), mime: text(req.query.mime, 60) }),
      maxFileBytes: MAX_VAULT_FILE_BYTES,
    });
  });

  attach('post', 'doctor', '/v15/vault', express.raw({ type: 'application/octet-stream', limit: '9mb' }), (req, res) => {
    const input = body(req);
    const buffer = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(String(input.dataBase64 ?? input.data ?? ''), 'base64');
    if (!buffer.length) throw new UserError('That file is empty, so there is nothing to keep.');
    const media = storeVaultMedia(req.guild.id, {
      buffer,
      filename: text(req.query.name ?? input.filename, 120),
      mimeType: text(req.query.mime ?? input.mimeType, 60),
      uploaderId: req.user.id,
    });
    log(req, 'settings', `Added "${media.name}" to the media vault`);
    res.json({ media, stats: getVaultStats(req.guild.id) });
  });

  attach('post', 'doctor', '/v15/vault/from-url', async (req, res) => {
    const url = text(body(req).url, 2_048);
    if (!/^https?:\/\//i.test(url)) throw new UserError('Paste an http:// or https:// link.');
    const media = await storeVaultMediaFromUrl(req.guild.id, url, { uploaderId: req.user.id });
    log(req, 'settings', `Added "${media.name}" to the media vault from a link`);
    res.json({ media, stats: getVaultStats(req.guild.id) });
  });

  attach('get', 'doctor', '/v15/vault/:id', (req, res) => {
    const media = getVaultMedia(req.guild.id, req.params.id);
    if (!media) throw new UserError('There is no file with that number in the vault.');
    res.json({ media });
  });

  attach('get', 'doctor', '/v15/vault/:id/file', (req, res) => {
    const file = readVaultMediaFile(req.guild.id, req.params.id);
    const mime = String(file.mime ?? '');
    const inline = mime.startsWith('image/') || mime === 'text/plain';
    const name = String(file.name ?? 'file').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
    res.set({
      'Content-Type': mime || 'application/octet-stream',
      'Content-Length': String(file.buffer.length),
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${name}"`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=60',
    });
    res.end(file.buffer);
  });

  attach('delete', 'doctor', '/v15/vault/:id', (req, res) => {
    const result = deleteVaultMedia(req.guild.id, req.params.id);
    log(req, 'settings', `Deleted vault file #${req.params.id}`);
    res.json({ ...result, stats: getVaultStats(req.guild.id) });
  });

  // ---- Automation: jobs, events, workflows and webhooks ---------------------------------------

  attach('get', 'automation', '/v15/automation', (req, res) => {
    const guildId = req.guild.id;
    res.json({
      jobs: { stats: getJobStats(guildId), list: listJobs({ guildId, limit: page(req.query).limit }) },
      events: getRecentEvents(guildId, { limit: page(req.query, 25).limit }),
      bus: getBusStats(),
      gateway: webhookGatewayStatus(),
      incoming: listIncomingWebhooks(guildId),
      outgoing: listOutgoingWebhooks(guildId),
      community: {
        birthdays: getBirthdayConfig(guildId),
        upcoming: getUpcomingBirthdays(guildId, 30),
        badges: BADGE_CATALOG,
        forums: listForumConfigs(guildId),
        giveaways: giveawayOverview(guildId),
        sticky: stickyOverview(req.guild),
      },
    });
  });

  attach('get', 'automation', '/v15/events', (req, res) => {
    res.json({
      events: getRecentEvents(req.guild.id, {
        type: text(req.query.type, 60),
        limit: page(req.query, 50).limit,
        sinceId: Number.parseInt(req.query.sinceId, 10) || 0,
      }),
    });
  });

  // EventSource connects with the session cookie; subscribeGuildSse writes its own headers and keeps
  // the response open until the tab closes.
  attach('get', 'automation', '/v15/events/stream', (req, res) => {
    subscribeGuildSse(req.guild.id, res);
  });

  attach('get', 'automation', '/v15/jobs', (req, res) => {
    res.json({
      stats: getJobStats(req.guild.id),
      jobs: listJobs({
        guildId: req.guild.id,
        status: text(req.query.status, 20) || null,
        kind: text(req.query.kind, 60) || null,
        limit: page(req.query, 50).limit,
      }),
    });
  });

  attach('post', 'automation', '/v15/jobs', (req, res) => {
    const input = body(req);
    const kind = text(input.kind, 60);
    if (!kind) throw new UserError('Pick a job type.');
    const job = enqueueJob({
      guildId: req.guild.id,
      kind,
      payload: isObject(input.payload) ? input.payload : {},
      runAt: Number.isFinite(Number(input.runAt)) ? Number(input.runAt) : Date.now(),
      repeatMs: Number.isFinite(Number(input.repeatMs)) && Number(input.repeatMs) > 0 ? Number(input.repeatMs) : null,
    });
    log(req, 'settings', `Queued job #${job.id} (${kind})`);
    res.json({ job, stats: getJobStats(req.guild.id) });
  });

  attach('delete', 'automation', '/v15/jobs/:id', (req, res) => {
    const job = cancelJob(req.params.id, req.guild.id);
    log(req, 'settings', `Cancelled job #${req.params.id}`);
    res.json({ job, stats: getJobStats(req.guild.id) });
  });

  attach('get', 'automation', '/v15/workflows-v2', async (req, res) => {
    const wf = await import('../workflows-v2.js');
    res.json({
      workflows: wf.listWorkflowsV2(req.guild.id),
      runs: wf.listWorkflowRuns(req.guild.id, { workflowId: text(req.query.workflowId, 40) || null, limit: page(req.query, 20).limit }),
      triggers: wf.TRIGGERS_V2,
      conditions: wf.CONDITION_TYPES_V2,
      actions: wf.ACTION_TYPES_V2,
      limits: wf.WORKFLOW_V2_LIMITS,
      status: wf.workflowsV2Status(),
    });
  });

  attach('post', 'automation', '/v15/workflows-v2', async (req, res) => {
    const wf = await import('../workflows-v2.js');
    const workflow = wf.saveWorkflowV2(req.guild.id, body(req));
    log(req, 'settings', `Saved workflow "${String(workflow.name ?? workflow.id).slice(0, 80)}"`);
    res.json({ workflow, workflows: wf.listWorkflowsV2(req.guild.id) });
  });

  attach('delete', 'automation', '/v15/workflows-v2/:id', async (req, res) => {
    const wf = await import('../workflows-v2.js');
    wf.deleteWorkflowV2(req.guild.id, req.params.id);
    log(req, 'settings', `Deleted workflow ${req.params.id}`);
    res.json({ deleted: true, workflows: wf.listWorkflowsV2(req.guild.id) });
  });

  attach('post', 'automation', '/v15/workflows-v2/:id/simulate', async (req, res) => {
    const wf = await import('../workflows-v2.js');
    const workflow = wf.listWorkflowsV2(req.guild.id).find((item) => String(item.id) === String(req.params.id));
    if (!workflow) throw new UserError('That workflow no longer exists.');
    const input = body(req);
    res.json({ result: wf.simulateWorkflow(req.guild.id, workflow, isObject(input.sampleEvent) ? input.sampleEvent : {}) });
  });

  attach('get', 'automation', '/v15/webhooks', (req, res) => {
    res.json({
      incoming: listIncomingWebhooks(req.guild.id),
      outgoing: listOutgoingWebhooks(req.guild.id),
      gateway: webhookGatewayStatus(),
    });
  });

  attach('post', 'automation', '/v15/webhooks/incoming', (req, res) => {
    const input = body(req);
    const webhook = createIncomingWebhook(req.guild.id, {
      name: input.name,
      channelId: input.channelId,
      mode: input.mode,
      template: input.template,
      allowedIps: input.allowedIps,
      eventType: input.eventType,
      createdBy: req.user.id,
    });
    // The token is shown once; the audit entry deliberately leaves it out.
    log(req, 'settings', `Created incoming webhook "${webhook.name}"`);
    res.json({ webhook, incoming: listIncomingWebhooks(req.guild.id) });
  });

  attach('post', 'automation', '/v15/webhooks/incoming/:id/rotate', (req, res) => {
    const webhook = rotateIncomingWebhookToken(req.guild.id, req.params.id);
    log(req, 'settings', `Rotated the token for incoming webhook #${req.params.id}`);
    res.json({ webhook });
  });

  attach('delete', 'automation', '/v15/webhooks/incoming/:id', (req, res) => {
    deleteIncomingWebhook(req.guild.id, req.params.id);
    log(req, 'settings', `Deleted incoming webhook #${req.params.id}`);
    res.json({ deleted: true, incoming: listIncomingWebhooks(req.guild.id) });
  });

  attach('post', 'automation', '/v15/webhooks/outgoing', (req, res) => {
    const input = body(req);
    const webhook = createOutgoingWebhook(req.guild.id, {
      name: input.name,
      url: input.url,
      events: input.events,
      secret: input.secret,
      enabled: input.enabled,
    });
    log(req, 'settings', `Created outgoing webhook "${webhook.name}"`);
    res.json({ webhook, outgoing: listOutgoingWebhooks(req.guild.id) });
  });

  attach('patch', 'automation', '/v15/webhooks/outgoing/:id', (req, res) => {
    const webhook = updateOutgoingWebhook(req.guild.id, req.params.id, body(req));
    log(req, 'settings', `Updated outgoing webhook #${req.params.id}`);
    res.json({ webhook, outgoing: listOutgoingWebhooks(req.guild.id) });
  });

  attach('delete', 'automation', '/v15/webhooks/outgoing/:id', (req, res) => {
    deleteOutgoingWebhook(req.guild.id, req.params.id);
    log(req, 'settings', `Deleted outgoing webhook #${req.params.id}`);
    res.json({ deleted: true, outgoing: listOutgoingWebhooks(req.guild.id) });
  });

  attach('post', 'automation', '/v15/webhooks/outgoing/:id/test', async (req, res) => {
    const result = await testOutgoingWebhook(req.guild.id, req.params.id);
    log(req, 'settings', `Tested outgoing webhook #${req.params.id}`);
    res.json({ result, outgoing: listOutgoingWebhooks(req.guild.id) });
  });

  // ---- Automation: community extras -----------------------------------------------------------

  attach('patch', 'automation', '/v15/community/birthdays', (req, res) => {
    const config = saveBirthdayConfig(req.guild.id, body(req));
    log(req, 'settings', 'Saved birthday settings');
    res.json({ config, upcoming: getUpcomingBirthdays(req.guild.id, 30) });
  });

  attach('get', 'automation', '/v15/community/badges/:userId', (req, res) => {
    const userId = text(req.params.userId, 32);
    if (!ID_RE.test(userId)) throw new UserError('That member ID is not valid.');
    res.json({ badges: listUserBadges(req.guild.id, userId), catalog: BADGE_CATALOG });
  });

  attach('post', 'automation', '/v15/community/badges/:userId', (req, res) => {
    const userId = text(req.params.userId, 32);
    const badgeId = text(body(req).badgeId, 40);
    if (!ID_RE.test(userId) || !badgeId) throw new UserError('Pick a member and a badge.');
    awardBadge(req.guild.id, userId, badgeId, { awardedBy: req.user.id });
    log(req, 'settings', `Awarded badge ${badgeId} to ${userId}`);
    res.json({ badges: listUserBadges(req.guild.id, userId) });
  });

  attach('delete', 'automation', '/v15/community/badges/:userId/:badgeId', (req, res) => {
    const userId = text(req.params.userId, 32);
    revokeBadge(req.guild.id, userId, text(req.params.badgeId, 40));
    log(req, 'settings', `Revoked badge ${text(req.params.badgeId, 40)} from ${userId}`);
    res.json({ badges: listUserBadges(req.guild.id, userId) });
  });

  attach('patch', 'automation', '/v15/community/forums', (req, res) => {
    const config = saveForumConfig(req.guild.id, body(req));
    log(req, 'settings', 'Saved forum helper settings');
    res.json({ config, forums: listForumConfigs(req.guild.id) });
  });
}

export default { V15_ROUTE_PATTERNS, registerV15PublicRoutes, registerV15Routes };
