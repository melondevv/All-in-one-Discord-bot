// v1.5.0 Platform API & Public Routes: Unified Support Inbox (Tickets, Modmail, Reports, Appeals),
// Melon Shield (Raid, Anti-Nuke, Structure Snapshots, Role Persistence & Lockdown), Server Doctor &
// Permission Simulator, Security & Media Vault, Dashboard Sessions, Webhook Gateway, Workflows v2,
// Community Plus, Event Stream (SSE), and Persistent Job Queue.
import { createReadStream, existsSync } from 'node:fs';
import express from 'express';
import { canEditPage, canViewPage } from '../access.js';
import { recordAudit as defaultRecordAudit } from '../audit.js';
import { sql } from '../db.js';
import { getBusStats, getRecentEvents, subscribeGuildSse } from '../event-bus.js';
import { cancelJob, enqueueBulkAction, getJobStats, listJobs } from '../job-scheduler.js';
import {
  closeModmailThread,
  deleteSnippet,
  getModmailConfig,
  listModmailBlocks,
  listSnippets,
  listThreads,
  saveModmailConfig,
  saveSnippet,
  unblockModmailUser,
} from '../modmail.js';
import {
  getReportStats,
  getReportsConfig,
  listReports,
  saveReportsConfig,
  updateReportStatus,
} from '../reports.js';
import {
  getAppealsConfig,
  listAppeals,
  reviewAppeal,
  saveAppealsConfig,
  submitAppeal,
} from '../appeals.js';
import {
  captureStructureSnapshot,
  deleteStructureSnapshot,
  diffStructureSnapshot,
  getShieldConfig,
  getShieldStatus,
  listShieldIncidents,
  listStructureSnapshots,
  restoreStructureSnapshot,
  saveShieldConfig,
} from '../shield.js';
import {
  getRolePersistConfig,
  listActiveLockdowns,
  listPersistedRoles,
  lockServer,
  saveRolePersistConfig,
  unlockChannel,
  unlockServer,
} from '../features/protection-tools.js';
import { getFirstRunChecklist, runServerDoctor, simulatePermissions } from '../server-doctor.js';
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
  deleteVaultMedia,
  getVaultMedia,
  getVaultStats,
  listVaultMedia,
  storeVaultMedia,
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
} from '../webhook-gateway.js';
import {
  deleteWorkflowV2,
  listWorkflowRuns,
  listWorkflowsV2,
  saveWorkflowV2,
  simulateWorkflow,
} from '../workflows-v2.js';
import {
  BADGE_CATALOG,
  deleteForumConfig,
  getBirthdayConfig,
  getUpcomingBirthdays,
  listForumConfigs,
  saveBirthdayConfig,
  saveForumConfig,
} from '../features/community-plus.js';
import { addressKey, clientAddress } from './limits.js';
import { escapeHtml } from '../branding-engine.js';
import { ID_RE, UserError } from '../util.js';

export const V15_ROUTE_PATTERNS = [
  [/^\/v15\/inbox(?:\/.*)?$/, 'inbox'],
  [/^\/v15\/modmail(?:\/.*)?$/, 'inbox'],
  [/^\/v15\/reports(?:\/.*)?$/, 'inbox'],
  [/^\/v15\/appeals(?:\/.*)?$/, 'inbox'],
  [/^\/v15\/shield(?:\/.*)?$/, 'shield'],
  [/^\/v15\/protection(?:\/.*)?$/, 'shield'],
  [/^\/v15\/doctor(?:\/.*)?$/, 'doctor'],
  [/^\/v15\/security(?:\/.*)?$/, 'doctor'],
  [/^\/v15\/vault(?:\/.*)?$/, 'doctor'],
  [/^\/v15\/workflows-v2(?:\/.*)?$/, 'automation'],
  [/^\/v15\/webhooks(?:\/.*)?$/, 'automation'],
  [/^\/v15\/community(?:\/.*)?$/, 'automation'],
  [/^\/v15\/events(?:\/.*)?$/, 'automation'],
  [/^\/v15\/jobs(?:\/.*)?$/, 'automation'],
];

const asStr = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const PUBLIC_CSP = "default-src 'none'; style-src 'self'; script-src 'none'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

// Lightweight per-IP limiter for public hook & appeal endpoints.
function makeRateWindow(maxPerMinute) {
  const hits = new Map();
  return (req) => {
    const key = addressKey(clientAddress(req));
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < 60_000);
    arr.push(now);
    hits.set(key, arr);
    return arr.length <= maxPerMinute;
  };
}

export function registerV15PublicRoutes(app, { client } = {}) {
  const hookLimiter = makeRateWindow(120);
  const appealLimiter = makeRateWindow(15);

  app.post('/api/hooks/in/:slug', express.json({ limit: '128kb' }), async (req, res) => {
    if (!hookLimiter(req)) return res.status(429).json({ error: 'Too many requests.' });
    const slug = asStr(req.params.slug, 80);
    const auth = req.get('authorization') || '';
    const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : (req.get('x-melon-token') || '').trim();
    try {
      const result = await handleIncomingWebhook(slug, {
        token,
        body: req.body ?? {},
        ip: clientAddress(req),
        client,
      });
      return res.json({ ok: true, result });
    } catch (err) {
      const status = err?.status || (err instanceof UserError ? 401 : 400);
      return res.status(status).json({ error: err?.message || 'Webhook rejected.' });
    }
  });

  app.get('/appeals/:guildId', (req, res) => {
    const guildId = asStr(req.params.guildId, 24);
    if (!ID_RE.test(guildId)) return res.status(404).type('text/plain').send('Not found');
    const cfg = getAppealsConfig(guildId);
    if (!cfg?.enabled) return res.status(404).type('text/plain').send('Appeals are not open for this server.');
    const guildName = client?.guilds?.cache?.get?.(guildId)?.name || 'Discord Server';
    const fieldsHtml = (cfg.questions || []).map((q, idx) => `
      <label class="field">
        <span>${escapeHtml(q.label)}${q.required ? ' *' : ''}</span>
        <textarea name="q_${idx}" rows="3" maxlength="${Number(q.maxLength) || 1000}" ${q.required ? 'required' : ''}></textarea>
      </label>
    `).join('');
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Ban Appeal — ${escapeHtml(guildName)}</title>
      <link rel="stylesheet" href="/app.css"></head>
      <body class="signin"><main class="signin-panel">
      <h1 class="pixel">Ban Appeal · ${escapeHtml(guildName)}</h1>
      <p class="signin-text">Submit your Discord User ID and honest answers below. Staff will review your appeal.</p>
      <form method="POST" action="/api/public/appeals/${escapeHtml(guildId)}">
        <label class="field"><span>Your Discord User ID *</span><input class="input" name="userId" required pattern="[0-9]{17,20}" placeholder="123456789012345678"></label>
        <label class="field"><span>Your Username</span><input class="input" name="userTag" maxlength="64" placeholder="username"></label>
        ${fieldsHtml}
        <label class="field"><span>Additional context</span><textarea class="input" name="reason" rows="3" maxlength="1000"></textarea></label>
        <button class="btn btn-primary" type="submit">Submit Appeal</button>
      </form></main></body></html>`;
    return res.set({ 'Content-Security-Policy': PUBLIC_CSP, 'Cache-Control': 'no-store' }).type('text/html; charset=utf-8').send(html);
  });

  app.post('/api/public/appeals/:guildId', express.urlencoded({ extended: false, limit: '32kb' }), express.json({ limit: '32kb' }), (req, res) => {
    if (!appealLimiter(req)) return res.status(429).json({ error: 'Too many requests.' });
    const guildId = asStr(req.params.guildId, 24);
    if (!ID_RE.test(guildId)) return res.status(404).json({ error: 'Server not found.' });
    const cfg = getAppealsConfig(guildId);
    if (!cfg?.enabled) return res.status(403).json({ error: 'Appeals are currently closed for this server.' });
    const userId = asStr(req.body?.userId, 24);
    const userTag = asStr(req.body?.userTag, 64) || userId;
    const answers = Array.isArray(req.body?.answers)
      ? req.body.answers
      : (cfg.questions || []).map((q, idx) => ({
        id: q.id || `q${idx + 1}`,
        label: q.label,
        answer: asStr(req.body?.[`q_${idx}`], 1000),
      }));
    try {
      const appeal = submitAppeal({
        guildId,
        userId,
        userTag,
        caseId: req.body?.caseId ? Number(req.body.caseId) : null,
        answers,
        reason: asStr(req.body?.reason, 1000),
      });
      if (req.is('application/json')) return res.json({ appeal });
      return res.set('Content-Security-Policy', PUBLIC_CSP).type('text/html; charset=utf-8')
        .send(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><title>Appeal Submitted</title></head><body class="signin"><main class="signin-panel"><h1>Appeal #${appeal.id} Received</h1><p>Thank you. The moderation team will review your appeal.</p></main></body></html>`);
    } catch (err) {
      const msg = err instanceof UserError ? err.message : 'Could not submit your appeal.';
      return res.status(400).json({ error: msg });
    }
  });
}

export function registerV15Routes(api, { client, recordAudit = defaultRecordAudit } = {}) {
  const requireView = (page) => (req, res, next) => (canViewPage(req.access, page) ? next() : res.status(403).json({ error: 'You do not have permission to view this page.' }));
  const requireEdit = (page) => (req, res, next) => (canEditPage(req.access, page) ? next() : res.status(403).json({ error: 'You do not have permission to edit this page.' }));

  // ---- Unified Support Inbox (Tickets + Modmail + Reports + Appeals) -------------------------
  api.get('/guilds/:guildId/v15/inbox', requireView('inbox'), (req, res) => {
    const guildId = req.guild.id;
    const tickets = sql('SELECT * FROM tickets WHERE guild_id = ? ORDER BY created_at DESC LIMIT 40').all(guildId);
    const modmail = listThreads(guildId, { status: 'all', limit: 40 });
    const reports = listReports(guildId, { status: 'all', limit: 40 });
    const appeals = listAppeals(guildId, { status: 'all', limit: 40 });
    res.json({
      tickets,
      modmail,
      reports,
      appeals,
      reportStats: getReportStats(guildId),
      configs: {
        modmail: getModmailConfig(guildId),
        reports: getReportsConfig(guildId),
        appeals: getAppealsConfig(guildId),
      },
      snippets: listSnippets(guildId),
      modmailBlocks: listModmailBlocks(guildId),
    });
  });

  api.put('/guilds/:guildId/v15/modmail/config', requireEdit('inbox'), (req, res) => {
    const config = saveModmailConfig(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', 'Updated Modmail settings');
    res.json({ config });
  });

  api.post('/guilds/:guildId/v15/modmail/:id/close', requireEdit('inbox'), (req, res) => {
    const closed = closeModmailThread(req.guild.id, req.params.id, {
      closedBy: req.user.id,
      reason: asStr(req.body?.reason, 300),
    });
    recordAudit(req.guild.id, req.user, 'moderation', `Closed modmail thread #${req.params.id}`);
    res.json({ thread: closed });
  });

  api.post('/guilds/:guildId/v15/modmail/snippets', requireEdit('inbox'), (req, res) => {
    const snippet = saveSnippet(req.guild.id, {
      name: asStr(req.body?.name, 40),
      content: asStr(req.body?.content, 1800),
      createdBy: req.user.id,
    });
    res.json({ snippet, snippets: listSnippets(req.guild.id) });
  });

  api.delete('/guilds/:guildId/v15/modmail/snippets/:name', requireEdit('inbox'), (req, res) => {
    deleteSnippet(req.guild.id, asStr(req.params.name, 40));
    res.json({ deleted: true, snippets: listSnippets(req.guild.id) });
  });

  api.delete('/guilds/:guildId/v15/modmail/blocks/:userId', requireEdit('inbox'), (req, res) => {
    unblockModmailUser(req.guild.id, asStr(req.params.userId, 24));
    res.json({ unblocked: true, modmailBlocks: listModmailBlocks(req.guild.id) });
  });

  api.put('/guilds/:guildId/v15/reports/config', requireEdit('inbox'), (req, res) => {
    const config = saveReportsConfig(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', 'Updated Member Reports settings');
    res.json({ config });
  });

  api.post('/guilds/:guildId/v15/reports/:id/status', requireEdit('inbox'), (req, res) => {
    const updated = updateReportStatus(req.guild.id, req.params.id, {
      status: asStr(req.body?.status, 24),
      staffId: req.user.id,
      staffName: req.user.username,
      resolutionNote: asStr(req.body?.note, 500),
    });
    recordAudit(req.guild.id, req.user, 'moderation', `Marked report #${req.params.id} as ${updated.status}`);
    res.json({ report: updated });
  });

  api.put('/guilds/:guildId/v15/appeals/config', requireEdit('inbox'), (req, res) => {
    const config = saveAppealsConfig(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', 'Updated Ban Appeals settings');
    res.json({ config });
  });

  api.post('/guilds/:guildId/v15/appeals/:id/review', requireEdit('inbox'), async (req, res) => {
    const result = await reviewAppeal(req.guild, req.params.id, req.user, {
      decision: asStr(req.body?.decision, 24),
      reason: asStr(req.body?.reason, 1000),
      unban: req.body?.unban !== false,
    });
    recordAudit(req.guild.id, req.user, 'moderation', `Reviewed ban appeal #${req.params.id} (${req.body?.decision})`);
    res.json({ result });
  });

  // ---- Melon Shield, Snapshots, Role Persistence & Lockdown ----------------------------------
  api.get('/guilds/:guildId/v15/shield/status', requireView('shield'), (req, res) => {
    res.json({
      config: getShieldConfig(req.guild.id),
      status: getShieldStatus(req.guild.id),
      incidents: listShieldIncidents(req.guild.id),
      snapshots: listStructureSnapshots(req.guild.id),
      rolePersist: getRolePersistConfig(req.guild.id),
      persistedCount: listPersistedRoles(req.guild.id, { limit: 100 }).length,
      lockdowns: listActiveLockdowns(req.guild.id),
    });
  });

  api.put('/guilds/:guildId/v15/shield/config', requireEdit('shield'), (req, res) => {
    const config = saveShieldConfig(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', 'Updated Melon Shield settings');
    res.json({ config });
  });

  api.post('/guilds/:guildId/v15/shield/snapshots', requireEdit('shield'), (req, res) => {
    const snapshot = captureStructureSnapshot(req.guild, {
      name: asStr(req.body?.name, 80) || `Snapshot ${new Date().toISOString().slice(0, 10)}`,
      actorId: req.user.id,
    });
    recordAudit(req.guild.id, req.user, 'settings', `Captured server structure snapshot #${snapshot.id}`);
    res.json({ snapshot, snapshots: listStructureSnapshots(req.guild.id) });
  });

  api.get('/guilds/:guildId/v15/shield/snapshots/:id/diff', requireView('shield'), (req, res) => {
    res.json({ diff: diffStructureSnapshot(req.guild, req.params.id) });
  });

  api.post('/guilds/:guildId/v15/shield/snapshots/:id/restore', requireEdit('shield'), async (req, res) => {
    const dryRun = req.body?.dryRun !== false;
    const result = await restoreStructureSnapshot(req.guild, req.params.id, {
      dryRun,
      restoreRoles: req.body?.restoreRoles !== false,
      restoreChannels: req.body?.restoreChannels !== false,
    });
    if (!dryRun) recordAudit(req.guild.id, req.user, 'settings', `Restored server structure snapshot #${req.params.id}`);
    res.json({ dryRun, result });
  });

  api.delete('/guilds/:guildId/v15/shield/snapshots/:id', requireEdit('shield'), (req, res) => {
    deleteStructureSnapshot(req.guild.id, req.params.id);
    res.json({ deleted: true, snapshots: listStructureSnapshots(req.guild.id) });
  });

  api.put('/guilds/:guildId/v15/protection/role-persist', requireEdit('shield'), (req, res) => {
    const config = saveRolePersistConfig(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', 'Updated Role Persistence settings');
    res.json({ config });
  });

  api.post('/guilds/:guildId/v15/protection/lockdowns/lock', requireEdit('shield'), async (req, res) => {
    const result = await lockServer(req.guild, { actorId: req.user.id, reason: asStr(req.body?.reason, 300) || 'Dashboard lockdown' });
    recordAudit(req.guild.id, req.user, 'moderation', 'Started server lockdown');
    res.json({ result, lockdowns: listActiveLockdowns(req.guild.id) });
  });

  api.post('/guilds/:guildId/v15/protection/lockdowns/unlock', requireEdit('shield'), async (req, res) => {
    const channelId = asStr(req.body?.channelId, 24);
    let result;
    if (channelId && ID_RE.test(channelId)) {
      const ch = req.guild.channels.cache.get(channelId);
      if (!ch) throw new UserError('Channel not found.');
      result = await unlockChannel(ch, { actorId: req.user.id, reason: 'Dashboard unlock' });
    } else {
      result = await unlockServer(req.guild, { actorId: req.user.id, reason: 'Dashboard unlock' });
    }
    recordAudit(req.guild.id, req.user, 'moderation', 'Ended channel/server lockdown');
    res.json({ result, lockdowns: listActiveLockdowns(req.guild.id) });
  });

  // ---- Server Doctor, Permission Simulator, Security Guards, Vault & Sessions ----------------
  api.get('/guilds/:guildId/v15/doctor', requireView('doctor'), (req, res) => {
    res.json({
      doctor: runServerDoctor(req.guild),
      checklist: getFirstRunChecklist(req.guild),
      secretGuard: getSecretGuardConfig(req.guild.id),
      vaultStats: getVaultStats(req.guild.id),
      hashChain: verifyHashChain(req.guild.id, 'audit'),
    });
  });

  api.post('/guilds/:guildId/v15/doctor/simulate', requireView('doctor'), (req, res) => {
    const result = simulatePermissions(req.guild, {
      channelId: asStr(req.body?.channelId, 24) || null,
      roleIds: Array.isArray(req.body?.roleIds) ? req.body.roleIds : [],
      userId: asStr(req.body?.userId, 24) || null,
    });
    res.json({ simulation: result });
  });

  api.put('/guilds/:guildId/v15/security/secret-guard', requireEdit('doctor'), (req, res) => {
    const config = saveSecretGuardConfig(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', 'Updated Secret Leak Guard settings');
    res.json({ config });
  });

  api.get('/guilds/:guildId/v15/security/hash-chain/verify', requireView('doctor'), (req, res) => {
    const scope = asStr(req.query.scope, 30) || 'audit';
    res.json({
      verification: verifyHashChain(req.guild.id, scope),
      entries: listHashChainEntries(req.guild.id, { scope, limit: 30 }),
    });
  });

  api.get('/guilds/:guildId/v15/security/sessions', requireView('doctor'), (req, res) => {
    res.json({ sessions: listUserSessions(req.user.id, req.sessionHash || null) });
  });

  api.delete('/guilds/:guildId/v15/security/sessions/:id', requireEdit('doctor'), (req, res) => {
    revokeSession(req.user.id, asStr(req.params.id, 128));
    res.json({ revoked: true, sessions: listUserSessions(req.user.id, req.sessionHash || null) });
  });

  api.post('/guilds/:guildId/v15/security/sessions/revoke-others', requireEdit('doctor'), (req, res) => {
    const count = revokeOtherSessions(req.user.id, req.sessionHash || null);
    res.json({ revokedCount: count, sessions: listUserSessions(req.user.id, req.sessionHash || null) });
  });

  api.get('/guilds/:guildId/v15/vault', requireView('doctor'), (req, res) => {
    res.json({ items: listVaultMedia(req.guild.id, { limit: 60 }), stats: getVaultStats(req.guild.id) });
  });

  api.post('/guilds/:guildId/v15/vault', requireEdit('doctor'), (req, res) => {
    const buf = Buffer.from(String(req.body?.dataBase64 || ''), 'base64');
    const item = storeVaultMedia(req.guild.id, {
      buffer: buf,
      filename: asStr(req.body?.filename, 120) || 'evidence.png',
      mimeType: asStr(req.body?.mimeType, 40) || 'image/png',
      uploaderId: req.user.id,
    });
    res.json({ item, stats: getVaultStats(req.guild.id) });
  });

  api.get('/guilds/:guildId/v15/vault/:id/file', requireView('doctor'), (req, res) => {
    const media = getVaultMedia(req.guild.id, req.params.id);
    if (!media || !media.filePath || !existsSync(media.filePath)) return res.status(404).type('text/plain').send('Not found');
    res.set({
      'Content-Type': media.mime || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
      'Cache-Control': 'private, max-age=300',
    });
    return createReadStream(media.filePath).pipe(res);
  });

  api.delete('/guilds/:guildId/v15/vault/:id', requireEdit('doctor'), (req, res) => {
    deleteVaultMedia(req.guild.id, req.params.id);
    res.json({ deleted: true, stats: getVaultStats(req.guild.id) });
  });

  // ---- Workflows v2, Webhook Gateway, Community Plus, Events & Jobs --------------------------
  api.get('/guilds/:guildId/v15/workflows-v2', requireView('automation'), (req, res) => {
    res.json({
      workflows: listWorkflowsV2(req.guild.id),
      runs: listWorkflowRuns(req.guild.id, { limit: 40 }),
    });
  });

  api.post('/guilds/:guildId/v15/workflows-v2', requireEdit('automation'), (req, res) => {
    const saved = saveWorkflowV2(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', `Saved workflow v2 "${saved.name}"`);
    res.json({ workflow: saved, workflows: listWorkflowsV2(req.guild.id) });
  });

  api.delete('/guilds/:guildId/v15/workflows-v2/:id', requireEdit('automation'), (req, res) => {
    deleteWorkflowV2(req.guild.id, req.params.id);
    res.json({ deleted: true, workflows: listWorkflowsV2(req.guild.id) });
  });

  api.post('/guilds/:guildId/v15/workflows-v2/simulate', requireView('automation'), (req, res) => {
    const result = simulateWorkflow(req.guild.id, req.body?.workflow ?? {}, req.body?.sampleEvent ?? {});
    res.json({ simulation: result });
  });

  api.get('/guilds/:guildId/v15/webhooks', requireView('automation'), (req, res) => {
    res.json({
      incoming: listIncomingWebhooks(req.guild.id),
      outgoing: listOutgoingWebhooks(req.guild.id),
    });
  });

  api.post('/guilds/:guildId/v15/webhooks/incoming', requireEdit('automation'), (req, res) => {
    const created = createIncomingWebhook(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', `Created incoming webhook "${created.name || created.slug}"`);
    res.json({ webhook: created, incoming: listIncomingWebhooks(req.guild.id) });
  });

  api.post('/guilds/:guildId/v15/webhooks/incoming/:id/rotate', requireEdit('automation'), (req, res) => {
    const rotated = rotateIncomingWebhookToken(req.guild.id, req.params.id);
    res.json({ rotated });
  });

  api.delete('/guilds/:guildId/v15/webhooks/incoming/:id', requireEdit('automation'), (req, res) => {
    deleteIncomingWebhook(req.guild.id, req.params.id);
    res.json({ deleted: true, incoming: listIncomingWebhooks(req.guild.id) });
  });

  api.post('/guilds/:guildId/v15/webhooks/outgoing', requireEdit('automation'), (req, res) => {
    const created = createOutgoingWebhook(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', `Created outgoing webhook "${created.name || created.id}"`);
    res.json({ webhook: created, outgoing: listOutgoingWebhooks(req.guild.id) });
  });

  api.put('/guilds/:guildId/v15/webhooks/outgoing/:id', requireEdit('automation'), (req, res) => {
    const updated = updateOutgoingWebhook(req.guild.id, req.params.id, req.body ?? {});
    res.json({ webhook: updated, outgoing: listOutgoingWebhooks(req.guild.id) });
  });

  api.post('/guilds/:guildId/v15/webhooks/outgoing/:id/test', requireEdit('automation'), async (req, res) => {
    const result = await testOutgoingWebhook(req.guild.id, req.params.id);
    res.json({ result });
  });

  api.delete('/guilds/:guildId/v15/webhooks/outgoing/:id', requireEdit('automation'), (req, res) => {
    deleteOutgoingWebhook(req.guild.id, req.params.id);
    res.json({ deleted: true, outgoing: listOutgoingWebhooks(req.guild.id) });
  });

  api.get('/guilds/:guildId/v15/community', requireView('automation'), (req, res) => {
    res.json({
      birthdays: getBirthdayConfig(req.guild.id),
      upcomingBirthdays: getUpcomingBirthdays(req.guild.id, 30),
      forums: listForumConfigs(req.guild.id),
      badges: BADGE_CATALOG,
    });
  });

  api.put('/guilds/:guildId/v15/community/birthdays', requireEdit('automation'), (req, res) => {
    const config = saveBirthdayConfig(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', 'Updated Birthday settings');
    res.json({ config });
  });

  api.post('/guilds/:guildId/v15/community/forums', requireEdit('automation'), (req, res) => {
    const saved = saveForumConfig(req.guild.id, req.body ?? {});
    res.json({ forum: saved, forums: listForumConfigs(req.guild.id) });
  });

  api.delete('/guilds/:guildId/v15/community/forums/:channelId', requireEdit('automation'), (req, res) => {
    deleteForumConfig(req.guild.id, req.params.channelId);
    res.json({ deleted: true, forums: listForumConfigs(req.guild.id) });
  });

  api.get('/guilds/:guildId/v15/events', requireView('automation'), (req, res) => {
    res.json({
      events: getRecentEvents(req.guild.id, { limit: 50 }),
      stats: getBusStats(),
    });
  });

  api.get('/guilds/:guildId/v15/events/stream', requireView('automation'), (req, res) => {
    subscribeGuildSse(req.guild.id, req, res);
  });

  api.get('/guilds/:guildId/v15/jobs', requireView('automation'), (req, res) => {
    res.json({
      jobs: listJobs({ guildId: req.guild.id, limit: 50 }),
      stats: getJobStats(req.guild.id),
    });
  });

  api.post('/guilds/:guildId/v15/jobs/bulk', requireEdit('automation'), (req, res) => {
    const job = enqueueBulkAction(req.guild.id, { ...(req.body ?? {}), actorId: req.user.id });
    recordAudit(req.guild.id, req.user, 'moderation', `Queued bulk action job #${job.id}`);
    res.json({ job });
  });

  api.delete('/guilds/:guildId/v15/jobs/:id', requireEdit('automation'), (req, res) => {
    cancelJob(req.params.id, req.guild.id);
    res.json({ cancelled: true });
  });
}
