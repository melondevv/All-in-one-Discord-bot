// Web dashboard: Discord login, the settings API, and the dashboard app itself.
// Runs in the same process as the bot so it can read live server data.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { ChannelType, DiscordAPIError, PermissionFlagsBits as P } from 'discord.js';
import config from '../../config.js';
import { activeProfile } from '../profiles.js';
import { authorizeGuildRequest, isAllowed, isPrivate, makePass, readPass, resolveDashboardAccess } from '../access.js';
import { getAnalytics } from '../analytics.js';
import { getAdvancedAnalytics } from '../analytics-advanced.js';
import { addressKey, clientAddress, createLimiter, guardServer, isLoopback, isProxied } from './limits.js';
import { sanitizeCss } from './branding.js';
import { applyPermissionPlan, channelPermissions } from './permissions.js';
import { diffSettings, exportGuildSettings, importGuildSettings, listAudit, recordAudit } from '../audit.js';
import { applyPresence } from '../bot.js';
import {
  getBrandingConfig,
  getLocalBrandingCss,
  getLocalBrandingFile,
  renderDashboardHtml,
  saveBotBrandingConfig,
  stopPresenceRotator,
} from '../branding-engine.js';
import { renderRankCard, renderWelcomeCard } from '../cards.js';
import { initAdvancedDb } from '../advanced-db.js';
import { sql } from '../db.js';
import { runMigrations } from '../migrations.js';
import { clearLogs, getHealth, getLogs } from '../diagnostics.js';
import { formatEmoji, importGuildEmojis, installApplicationEmojis, SLOTS } from '../emojis.js';
import { installTiles, isTileName, tileStatus } from '../games/tiles.js';
import { BOT_PROFILES, DEFAULT_MODULE_BOTS, defaults, getBot, getGuild, guildSchema, MODULES, patchBot, patchGuild, SettingsError } from '../settings.js';
import { brand, emojiFor, palette } from '../theme.js';
import {
  applyUpdate,
  checkForUpdates,
  dismissRollbackReport,
  getUpdaterState,
  handleWebhook,
  requestRestart,
  rescheduleUpdater,
  sendTestUpdateNotification,
} from '../updater.js';
import { dashboardPort, dashboardUrl, fill, givenRoleProblem, inviteUrl, memberVars, roleGrants, UserError } from '../util.js';
import { resolveFeedTarget, sendTestAlert, twitchConfigured } from '../features/alerts.js';
import { getCountingState } from '../features/counting.js';
import { syncGuildCommands, validateCustomCommands } from '../features/customcommands.js';
import { deleteTemplate, editSentEmbed, listSentEmbeds, listTemplates, saveTemplate, sendEmbed } from '../features/embeds.js';
import { postHoneypotWarning, setupHoneypotChannel } from '../features/honeypot.js';
import { listApplications as listPartnershipApplications, publishPartnershipPanel } from '../partnerships.js';
import { findInactiveMembers } from '../modtools.js';
import {
  applyChannelRenames,
  buildRenamePrompt,
  listRenameHistory,
  orderedChannels,
  undoRenameHistory,
} from '../renamer.js';
import {
  cancelBroadcastJob,
  createBroadcastJob,
  listBroadcastJobs,
  listBroadcastOptOuts,
  previewBroadcast,
  sendBroadcastTest,
} from '../broadcasts.js';
import { inviteLeaderboard, syncGuildInvites } from '../features/invites.js';
import { leaderboard, levelInfo } from '../features/leveling.js';
import { publishMinecraftPanel } from '../features/minecraft.js';
import { createColorRoles, publishMenu } from '../features/rolemenus.js';
import { createSchedule, deleteSchedule, listSchedules, sendScheduleNow, updateSchedule } from '../features/schedules.js';
import { createStatsChannels, removeStatsChannels, validateStatsTemplates } from '../features/stats.js';
import { publishTicketPanel } from '../features/tickets.js';
import { sendWelcome } from '../features/welcome.js';
import { validateWorkflows } from '../features/workflows.js';
import { importMee6Levels } from '../mee6.js';
import { deleteTranscript, formatTranscriptText, getTranscript, listTranscripts } from '../ticket-store.js';
import { registerEmbedRoutes } from './embed-routes.js';
import { registerAdvancedRoutes, registerPublicStatusRoutes } from './advanced-routes.js';
import { registerPlatformPublicRoutes, registerPlatformRoutes } from './platform-routes.js';
import { registerV15PublicRoutes, registerV15Routes } from './v15-routes.js';
import { registerStaffRoutes } from './staff-routes.js';
import { recordSessionMeta, touchSessionMeta } from '../security-guards.js';

const API = 'https://discord.com/api/v10';
const SESSION_COOKIE = 'melon_session';
const STATE_COOKIE = 'melon_login';
const PASS_COOKIE = 'melon_pass';
const PASS_TTL = 30 * 86_400_000;
const SESSION_TTL = 7 * 86_400_000;
const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));
const INDEX_HTML = (() => {
  try {
    return readFileSync(fileURLToPath(new URL('./public/index.html', import.meta.url)), 'utf8');
  } catch {
    return null;
  }
})();
const ICONS_FILE = fileURLToPath(new URL('../icons.js', import.meta.url));
const EMBED_YAML_FILE = fileURLToPath(new URL('../embed-yaml.js', import.meta.url));
const TEMPLATE_EXPR_FILE = fileURLToPath(new URL('../template-expr.js', import.meta.url));

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function readCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    try {
      out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      // ignore malformed cookies
    }
  }
  return out;
}

function sameText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

async function discordGet(path, token) {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Discord ${path} answered ${res.status}`);
  return res.json();
}

// Only servers the user can manage are listed.
function canManage(guild) {
  const perms = BigInt(guild.permissions ?? 0);
  return guild.owner || (perms & P.Administrator) === P.Administrator || (perms & P.ManageGuild) === P.ManageGuild;
}

const CHANNEL_KINDS = {
  [ChannelType.GuildText]: 'text',
  [ChannelType.GuildAnnouncement]: 'announcement',
  [ChannelType.GuildForum]: 'forum',
  [ChannelType.GuildVoice]: 'voice',
  [ChannelType.GuildStageVoice]: 'stage',
  [ChannelType.GuildCategory]: 'category',
};

// Discord channel names: lowercase, dashes instead of spaces, at most 100 characters.
function channelName(value) {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

function guildPayload(guild, access = null) {
  const me = guild.members.me;
  const count = (query, ...args) => sql(query).get(guild.id, ...args).count;
  const rawSettings = getGuild(guild.id);
  const botP = getBot().presence;
  const gp = rawSettings.appearance?.presence || { status: '', type: '', text: '' };
  const mergedAppearance = {
    ...rawSettings.appearance,
    presence: {
      status: gp.status || botP.status || '',
      type: gp.type || botP.type || '',
      text: gp.text || botP.text || '',
    },
  };
  const withPresence = { ...rawSettings, appearance: mergedAppearance };
  const settings = access && !access.manager ? { ...withPresence, staff: { roles: [] } } : withPresence;
  return {
    guild: {
      id: guild.id,
      name: guild.name,
      icon: guild.iconURL({ size: 128 }),
      memberCount: guild.memberCount,
      premiumTier: guild.premiumTier,
      premiumSubscriptionCount: guild.premiumSubscriptionCount ?? 0,
    },
    channels: guild.channels.cache
      .filter((c) => CHANNEL_KINDS[c.type])
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .map((c) => ({ id: c.id, name: c.name, kind: CHANNEL_KINDS[c.type], parentId: c.parentId })),
    roles: guild.roles.cache
      .filter((r) => r.id !== guild.id)
      .sort((a, b) => b.position - a.position)
      .map((r) => ({ id: r.id, name: r.name, color: r.color ? r.hexColor : null, managed: r.managed, assignable: !r.managed && me.roles.highest.comparePositionTo(r) > 0 })),
    emojis: guild.emojis.cache.map((e) => ({ id: e.id, name: e.name, url: e.imageURL({ size: 64 }), code: formatEmoji(e) })),
    botPermissions: {
      manageGuild: me.permissions.has(P.ManageGuild),
      manageRoles: me.permissions.has(P.ManageRoles),
      manageChannels: me.permissions.has(P.ManageChannels),
      manageWebhooks: me.permissions.has(P.ManageWebhooks),
      manageExpressions: me.permissions.has(P.ManageGuildExpressions),
      createInvite: me.permissions.has(P.CreateInstantInvite),
      moderate: me.permissions.has([P.BanMembers, P.KickMembers, P.ModerateMembers]),
    },
    settings,
    ...(access ? { access: { manager: access.manager, pages: access.pages } } : {}),
    counting: getCountingState(guild.id),
    stats: {
      cases: count('SELECT COUNT(*) AS count FROM cases WHERE guild_id = ?'),
      ranked: count('SELECT COUNT(*) AS count FROM levels WHERE guild_id = ?'),
      tickets: count('SELECT COUNT(*) AS count FROM tickets WHERE guild_id = ?'),
      giveaways: count('SELECT COUNT(*) AS count FROM giveaways WHERE guild_id = ? AND ended = 0'),
    },
  };
}

const userName = (client, id) => client.users.cache.get(id)?.username ?? `Unknown (${id})`;

// What /healthz reports: no names, IDs or addresses.
function health(client) {
  const up = Boolean(client.isReady?.()) && client.ws?.status === 0;
  return { up, body: { status: up ? 'ok' : 'down', uptime: Math.round(process.uptime()) } };
}

// With the dashboard off, /healthz still answers, on this machine only (for Docker's health check).
function healthOnly(client) {
  const server = createServer((req, res) => {
    if (req.url !== '/healthz') return res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Error');
    const { up, body } = health(client);
    return res.writeHead(up ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
  });
  server.on('error', (error) => console.warn(`[dashboard] The health check could not start: ${error.message}`));
  return server.listen(dashboardPort(), '127.0.0.1');
}

export function startDashboard(client) {
  runMigrations();
  initAdvancedDb();
  const secret = process.env.DISCORD_CLIENT_SECRET || '';
  const hubSecret = (process.env.HUB_BOT_KEY || '').trim();
  const base = dashboardUrl() || (hubSecret ? (process.env.HUB_URL || 'http://127.0.0.1').replace(/\/+$/, '') : '');
  if ((!secret && !hubSecret) || !base) {
    console.log('[dashboard] Off. Set DISCORD_CLIENT_SECRET and DASHBOARD_URL (or HUB_BOT_KEY) in .env to turn it on.');
    return healthOnly(client);
  }
  const origin = new URL(base).origin;
  const secure = base.startsWith('https://');
  const redirectUri = `${base}/auth/callback`;
  const cookie = (name, value, maxAgeMs) =>
    `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? '; Secure' : ''}`;

  const app = express();
  app.disable('x-powered-by');

  // Optional Trusted Hub Auth: when HUB_BOT_KEY is set and requests arrive from an authorized
  // host proxy carrying a matching X-Jcrimzy-Hub-Secret header, authenticate via forwarded headers.
  app.use((req, _res, next) => {
    const incomingHub = req.get('x-jcrimzy-hub-secret') || '';
    if (hubSecret && incomingHub && sameText(incomingHub, hubSecret)) {
      req.isHubAuthenticated = true;
      let decodedName = 'Admin';
      const rawName = req.get('x-jcrimzy-user-name') || 'Admin';
      try {
        decodedName = decodeURIComponent(rawName);
      } catch {
        decodedName = rawName;
      }
      req.hubUser = {
        id: req.get('x-jcrimzy-user-id') || '0',
        username: req.get('x-jcrimzy-user-username') || 'admin',
        name: decodedName,
        avatar: null,
        avatarUrl: req.get('x-jcrimzy-user-avatar') || null,
      };
    }
    next();
  });

  // Hidden by default: without a session, a pass cookie, or trusted hub auth, every page answers
  // a bare "Error", so the address looks like a dead site. Passes are sent privately via /dashboard.
  const limiter = createLimiter();
  setInterval(() => limiter.sweep(), 60_000).unref();
  const hidden = (res) => {
    limiter.miss(res.locals.visitor);
    return res.status(404).set('Cache-Control', 'no-store').type('text/plain').send('Error');
  };
  const hasSession = (req) => {
    if (req.isHubAuthenticated) return true;
    const token = readCookies(req)[SESSION_COOKIE];
    const row = token && sql('SELECT expires_at FROM sessions WHERE id = ?').get(sha256(token));
    return Boolean(row && row.expires_at > Date.now());
  };
  app.use((req, res, next) => {
    if (req.isHubAuthenticated) return next();
    res.locals.visitor = addressKey(clientAddress(req));
    const wait = limiter.hit(res.locals.visitor, req.path);
    if (!wait) return next();
    return res.status(429).set({ 'Retry-After': String(wait), 'Cache-Control': 'no-store' }).type('text/plain').send('Too many requests');
  });

  // Public status pages, ingest hooks, theme stylesheet, branding assets, and public appeals
  // are mounted before the hidden gate while keeping all dashboard routes dark without a pass/session.
  registerPublicStatusRoutes(app, { client, publicDir: PUBLIC_DIR });
  const maintenanceGate = registerPlatformPublicRoutes(app, { client });
  registerV15PublicRoutes(app, { client });

  app.use((req, res, next) => {
    if (req.isHubAuthenticated) return next();
    if (req.path === '/healthz') {
      // Tunnel traffic also arrives from this machine, but carries the visitor's address in a header.
      if (!isLoopback(req.socket.remoteAddress) || isProxied(req)) return hidden(res);
      const { up, body } = health(client);
      return res.status(up ? 200 : 503).set('Cache-Control', 'no-store').json(body);
    }
    if (req.path.startsWith('/go/')) {
      const pass = readPass(req.path.slice(4));
      if (!pass) return hidden(res);
      const path = /^\/(?!\/)[\w\-/]*$/.test(pass.p) ? pass.p : '/';
      res.append('Set-Cookie', cookie(PASS_COOKIE, makePass('', PASS_TTL), PASS_TTL));
      return res.redirect(hasSession(req) ? path : `/auth/login?next=${encodeURIComponent(path)}`);
    }
    if ((req.method === 'POST' && req.path === '/webhooks/github') || hasSession(req) || readPass(readCookies(req)[PASS_COOKIE])) return next();
    return hidden(res);
  });
  app.use((req, res, next) => {
    const csp = req.isHubAuthenticated
      ? "default-src 'self'; img-src 'self' data: https://cdn.discordapp.com https://media.discordapp.net; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'"
      : "default-src 'self'; img-src 'self' data: https://cdn.discordapp.com; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
    res.set({
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
    next();
  });

  // ---- Login with Discord -------------------------------------------------------------------
  app.get('/auth/login', (req, res) => {
    const state = randomBytes(16).toString('hex');
    const next = typeof req.query.next === 'string' && /^\/(?!\/)[\w\-/]*$/.test(req.query.next) ? req.query.next : '/';
    res.append('Set-Cookie', cookie(STATE_COOKIE, `${state}|${next}`, 600_000));
    const url = new URL('https://discord.com/oauth2/authorize');
    url.search = new URLSearchParams({ client_id: client.application.id, redirect_uri: redirectUri, response_type: 'code', scope: 'identify guilds', state, prompt: 'none' });
    res.redirect(url.toString());
  });

  app.get('/auth/callback', async (req, res) => {
    const [expected, next = '/'] = (readCookies(req)[STATE_COOKIE] ?? '').split('|');
    res.append('Set-Cookie', cookie(STATE_COOKIE, '', 0));
    const { code, state } = req.query;
    if (typeof code !== 'string' || typeof state !== 'string' || !expected || !sameText(state, expected)) return res.redirect('/?error=login');

    const tokenRes = await fetch(`${API}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.application.id, client_secret: secret, grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
    });
    if (!tokenRes.ok) {
      console.warn(`[dashboard] Login failed: Discord answered ${tokenRes.status}. Check DISCORD_CLIENT_SECRET and that ${redirectUri} is listed under OAuth2 > Redirects in the Developer Portal.`);
      return res.redirect('/?error=login');
    }
    const { access_token: accessToken } = await tokenRes.json();
    const [user, guilds] = await Promise.all([discordGet('/users/@me', accessToken), discordGet('/users/@me/guilds', accessToken)]);
    // The access token is only needed for those two calls, so it is revoked straight away.
    fetch(`${API}/oauth2/token/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.application.id, client_secret: secret, token: accessToken }),
    }).catch(() => {});

    // Only managers or granted staff of allowed servers (and bot owners) get in. Anyone else gets
    // the bare error and loses the pass, so the site stays dark for them.
    const accessible = [];
    for (const g of guilds) {
      if (!isAllowed(g.id)) continue;
      if (canManage(g)) {
        accessible.push({ id: g.id, name: g.name, icon: g.icon, managed: true });
        continue;
      }
      const botGuild = client.guilds.cache.get(g.id);
      if (!botGuild || !getGuild(g.id).staff.roles.length) continue;
      const member = await botGuild.members.fetch(user.id).catch(() => null);
      if (member && resolveDashboardAccess(member).allowed) {
        accessible.push({ id: g.id, name: g.name, icon: g.icon, managed: false });
      }
    }
    if (!accessible.length && !client.owners.has(user.id)) {
      res.append('Set-Cookie', cookie(PASS_COOKIE, '', 0));
      return hidden(res);
    }

    const token = randomBytes(32).toString('base64url');
    const sessionHash = sha256(token);
    sql('INSERT INTO sessions (id, user, guilds, expires_at) VALUES (?, ?, ?, ?)').run(
      sessionHash,
      JSON.stringify({ id: user.id, username: user.username, name: user.global_name ?? user.username, avatar: user.avatar }),
      JSON.stringify(accessible),
      Date.now() + SESSION_TTL,
    );
    try {
      recordSessionMeta(sessionHash, { userId: user.id, ip: clientAddress(req), userAgent: req.get('user-agent') || '' });
    } catch {}
    res.append('Set-Cookie', cookie(SESSION_COOKIE, token, SESSION_TTL));
    return res.redirect(next);
  });

  app.post('/auth/logout', (req, res) => {
    const token = readCookies(req)[SESSION_COOKIE];
    if (token) sql('DELETE FROM sessions WHERE id = ?').run(sha256(token));
    res.append('Set-Cookie', cookie(SESSION_COOKIE, '', 0));
    res.status(204).end();
  });

  // ---- GitHub Push Webhook (optional, verified with UPDATE_WEBHOOK_SECRET) -------------------
  app.post('/webhooks/github', express.raw({ type: 'application/json', limit: '256kb' }), (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const result = handleWebhook({
      event: req.get('x-github-event') || '',
      rawBody,
      signature: req.get('x-hub-signature-256') || '',
    });
    if (result.status >= 400) return hidden(res);
    return res.status(result.status).json(result.body);
  });

  // ---- API ------------------------------------------------------------------------------------
  const api = express.Router();
  api.use(express.json({ limit: '256kb' }));

  // Every API call needs a session or trusted hub auth. Changes must be JSON.
  api.use((req, res, next) => {
    if (req.isHubAuthenticated) {
      if (req.method !== 'GET' && !req.is('application/json')) {
        return res.status(415).json({ error: 'Send JSON.' });
      }
      req.user = req.hubUser;
      req.userGuilds = [...client.guilds.cache.values()]
        .filter((g) => isAllowed(g.id))
        .map((g) => ({ id: g.id, name: g.name, icon: g.icon, managed: true }));
      req.isOwner = true;
      return next();
    }
    if (req.method !== 'GET') {
      const from = req.get('origin');
      if (from && from !== origin) return res.status(403).json({ error: 'Blocked a request from another site.' });
      if (!req.is('application/json')) return res.status(415).json({ error: 'Send JSON.' });
    }
    const token = readCookies(req)[SESSION_COOKIE];
    const sessionHash = token ? sha256(token) : null;
    const row = sessionHash && sql('SELECT * FROM sessions WHERE id = ?').get(sessionHash);
    if (!row || row.expires_at < Date.now()) return res.status(401).json({ error: 'Please sign in again.' });
    req.sessionHash = sessionHash;
    try { touchSessionMeta(sessionHash); } catch {}
    req.user = JSON.parse(row.user);
    req.userGuilds = JSON.parse(row.guilds);
    req.isOwner = client.owners.has(req.user.id);
    if (maintenanceGate) return maintenanceGate(req, res, next);
    return next();
  });

  // Checked live on every request: the bot must be in the server and the user must have Manage Server or a granted staff role.
  api.param('guildId', async (req, res, next, guildId) => {
    const guild = client.guilds.cache.get(guildId);
    if (!guild || !isAllowed(guildId)) return res.status(404).json({ error: "The bot isn't in that server." });
    const member = await guild.members.fetch(req.user.id).catch(() => null);
    if (req.isHubAuthenticated) {
      req.guild = guild;
      req.member = member;
      req.access = { allowed: true, manager: true, pages: {} };
      return next();
    }
    const access = resolveDashboardAccess(member);
    if (!access.allowed) return res.status(403).json({ error: 'You need the Manage Server permission in that server.' });
    req.guild = guild;
    req.member = member;
    req.access = access;
    return next();
  });

  // Enforces granular per-page access on every /api/guilds/:guildId route (fail-closed for unmapped routes).
  api.use('/guilds/:guildId', (req, res, next) => {
    if (req.access?.manager) return next();
    const check = authorizeGuildRequest(req.access, req.method, req.path, {
      settings: getGuild(req.guild.id),
      body: req.body,
    });
    if (!check.ok) return res.status(403).json({ error: check.error });
    return next();
  });

  // Settings that hand out roles (join roles, level rewards, role menus) may only change if the
  // person saving could hand out every role in them, so Manage Server can't be turned into Admin.
  function checkRoleGrants(req, before, after) {
    if (req.isHubAuthenticated && !req.member) return;
    const was = roleGrants(before);
    for (const [key, grant] of Object.entries(roleGrants(after))) {
      if (JSON.stringify(grant.who) === JSON.stringify(was[key]?.who)) continue;
      for (const id of grant.roles) {
        const role = req.guild.roles.cache.get(id);
        const problem = role && givenRoleProblem(role, req.member);
        if (problem) throw new UserError(problem);
      }
    }
  }

  const ownerOnly = (req, res, next) => (req.isOwner ? next() : res.status(403).json({ error: 'Only bot owners can change bot settings.' }));
  const busy = new Set(); // one emoji upload at a time per target

  let appEmojis = { at: 0, list: [] };
  async function applicationEmojis() {
    if (Date.now() - appEmojis.at > 60_000) {
      const fetched = await client.application.emojis.fetch().catch(() => null);
      appEmojis = { at: Date.now(), list: fetched ? fetched.filter((e) => !isTileName(e.name)).map((e) => ({ id: e.id, name: e.name, url: e.imageURL({ size: 64 }), code: formatEmoji(e) })) : appEmojis.list };
    }
    return appEmojis.list;
  }

  api.get('/me', async (req, res) => {
    const upd = req.isOwner ? getUpdaterState() : null;
    const prof = activeProfile();
    res.json({
      user: {
        ...req.user,
        avatarUrl: req.user.avatarUrl
          || (req.user.avatar ? `https://cdn.discordapp.com/avatars/${req.user.id}/${req.user.avatar}.png?size=64` : null),
      },
      owner: req.isOwner,
      hubAuthenticated: Boolean(req.isHubAuthenticated),
      botProfile: prof.key,
      allowedDashboardPages: prof.dashboardPages || null,
      bot: { id: client.user.id, name: client.user.username, avatarUrl: client.user.displayAvatarURL({ size: 128 }), invite: !isPrivate() || req.isOwner ? inviteUrl(client) : null },
      brand: brand(),
      dashboard: { name: getBot().dashboard.name, logo: getBot().dashboard.logo, accent: getBot().dashboard.accent },
      modules: MODULES,
      botProfiles: BOT_PROFILES,
      defaultModuleBots: DEFAULT_MODULE_BOTS,
      slots: SLOTS,
      defaults: defaults(guildSchema),
      botPalette: palette(null),
      botEmojis: Object.fromEntries(Object.keys(SLOTS).map((key) => [key, emojiFor(null, key)])),
      botPresence: {
        status: getBot().presence.status || config.presence.status,
        type: getBot().presence.type || config.presence.type,
        text: getBot().presence.text || config.presence.text,
        defaultStatus: config.presence.status,
        defaultType: config.presence.type,
        defaultText: config.presence.text,
      },
      appEmojis: await applicationEmojis(),
      gameEmojis: req.isOwner ? tileStatus() : null,
      twitchConfigured: twitchConfigured(),
      update: upd?.lastCheck?.available && upd.lastCheck.latest
        ? { current: upd.current.label, latest: upd.lastCheck.latest.label, title: upd.lastCheck.latest.title }
        : null,
    });
  });

  api.get('/guilds', async (req, res) => {
    const byId = new Map();
    for (const g of req.userGuilds) {
      if (!isAllowed(g.id)) continue;
      if (!client.guilds.cache.has(g.id)) {
        if (g.managed !== false) {
          byId.set(g.id, {
            id: g.id,
            name: g.name,
            icon: g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=128` : null,
            hasBot: false,
            manager: true,
            invite: !isPrivate() || req.isOwner ? inviteUrl(client, g.id) : null,
          });
        }
        continue;
      }
      byId.set(g.id, null);
    }

    for (const guild of client.guilds.cache.values()) {
      if (!isAllowed(guild.id)) continue;
      if (req.isHubAuthenticated) {
        byId.set(guild.id, {
          id: guild.id,
          name: guild.name,
          icon: guild.iconURL({ size: 128 }),
          hasBot: true,
          manager: true,
          invite: inviteUrl(client, guild.id),
        });
        continue;
      }
      const inSession = byId.has(guild.id);
      const hasStaffRules = getGuild(guild.id).staff.roles.length > 0;
      if (!inSession && !hasStaffRules) continue;
      const member = await guild.members.fetch(req.user.id).catch(() => null);
      const access = resolveDashboardAccess(member);
      if (access.allowed) {
        byId.set(guild.id, {
          id: guild.id,
          name: guild.name,
          icon: guild.iconURL({ size: 128 }),
          hasBot: true,
          manager: access.manager,
          invite: !isPrivate() || req.isOwner ? inviteUrl(client, guild.id) : null,
        });
      } else {
        byId.delete(guild.id);
      }
    }

    const list = [...byId.values()].filter(Boolean);
    list.sort((a, b) => Number(b.hasBot) - Number(a.hasBot) || a.name.localeCompare(b.name));
    res.json(list);
  });

  api.get('/guilds/:guildId', (req, res) => res.json(guildPayload(req.guild, req.access)));

  api.get('/guilds/:guildId/analytics', (req, res) => {
    const days = Number.parseInt(req.query.days, 10);
    res.json({
      ...getAnalytics(req.guild, { days }),
      advanced: getAdvancedAnalytics(req.guild, { days }),
    });
  });

  api.patch('/guilds/:guildId/settings', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? { ...req.body } : req.body;
    if (body?.customcommands?.commands !== undefined) {
      body.customcommands = {
        ...body.customcommands,
        commands: validateCustomCommands(body.customcommands.commands, client.commands),
      };
    }
    if (body?.stats !== undefined) validateStatsTemplates(body.stats);
    if (body?.workflows?.items !== undefined) validateWorkflows(body.workflows.items);
    const before = getGuild(req.guild.id);
    checkRoleGrants(req, before, body);
    const settings = patchGuild(req.guild.id, body);
    if (body?.appearance?.presence !== undefined) {
      const nextP = settings.appearance.presence;
      patchBot({ presence: nextP });
      const effStatus = nextP.status || config.presence.status || 'online';
      const effType = nextP.type || config.presence.type || 'Watching';
      const effText = nextP.text || config.presence.text || '';
      try {
        saveBotBrandingConfig({
          presence: {
            status: effStatus,
            rotate: false,
            activities: effText ? [{ type: effType, text: effText }] : [],
          },
        });
      } catch {
        // non-fatal branding mirror sync
      }
      stopPresenceRotator();
      applyPresence(client);
    }
    const changes = diffSettings(before, settings);
    if (changes.length) {
      const summary = `Updated ${changes.length} setting${changes.length === 1 ? '' : 's'}`;
      recordAudit(req.guild.id, req.user, 'settings', summary, changes);
    }
    if (body?.customcommands !== undefined || body?.modules?.customcommands !== undefined) {
      await syncGuildCommands(req.guild, client.commands);
    }
    if (body?.modules?.invites === true) {
      await syncGuildInvites(req.guild).catch(() => {});
    }
    res.json({ settings: req.access?.manager ? settings : { ...settings, staff: { roles: [] } } });
  });

  // ---- Setup wizard and visual permission editor ----------------------------------------------
  // Creates a text channel for the first-run checklist. A plain UserError names the missing
  // permission, so the wizard can say what to fix instead of failing quietly.
  api.post('/guilds/:guildId/channels', async (req, res) => {
    const name = channelName(req.body?.name);
    if (!name) throw new UserError('Type a channel name, like welcome or mod-log.');
    if (!req.guild.members.me?.permissions?.has(P.ManageChannels)) {
      throw new UserError('The bot needs the Manage Channels permission to create a channel. Give its role that permission in Server Settings › Roles.');
    }
    const channel = await req.guild.channels.create({
      name,
      type: ChannelType.GuildText,
      reason: `Created from the dashboard by ${req.user.username}`,
    });
    recordAudit(req.guild.id, req.user, 'settings', `Created the channel #${channel.name}`);
    res.status(201).json({
      channel: { id: channel.id, name: channel.name, parentId: channel.parentId ?? null },
      channels: guildPayload(req.guild).channels,
    });
  });

  api.get('/guilds/:guildId/permissions', (req, res) => {
    const channelId = typeof req.query.channelId === 'string' ? req.query.channelId : '';
    if (!channelId) throw new UserError('Pick a channel first.');
    res.json(channelPermissions(req.guild, req.member, channelId));
  });

  api.put('/guilds/:guildId/permissions/:channelId', async (req, res) => {
    const channelId = req.params.channelId;
    const { applied, refused } = await applyPermissionPlan(req.guild, req.member, channelId, req.body?.roles ?? []);
    if (applied) {
      const name = req.guild.channels.cache.get(channelId)?.name ?? channelId;
      recordAudit(req.guild.id, req.user, 'settings', `Changed ${applied} permission${applied === 1 ? '' : 's'} in #${name}`);
    }
    res.json({ ...channelPermissions(req.guild, req.member, channelId), applied, refused });
  });

  // ---- Phase 2: Audit log, Export/Import & Embed builder --------------------------------------
  api.get('/guilds/:guildId/audit', (req, res) => {
    const action = typeof req.query.action === 'string' ? req.query.action : 'all';
    const limit = Number.parseInt(req.query.limit, 10) || 50;
    const offset = Number.parseInt(req.query.offset, 10) || 0;
    res.json(listAudit(req.guild.id, { action, limit, offset }));
  });

  api.get('/guilds/:guildId/export', (req, res) => {
    res.json(exportGuildSettings(req.guild.id));
  });

  api.post('/guilds/:guildId/import', async (req, res) => {
    const { payload, stripIds = false, dryRun = false } = req.body ?? {};
    const preview = importGuildSettings(req.guild.id, payload, { stripIds: Boolean(stripIds), dryRun: true });
    checkRoleGrants(req, getGuild(req.guild.id), preview.settings);
    const result = dryRun ? preview : importGuildSettings(req.guild.id, payload, { stripIds: Boolean(stripIds) });
    if (!dryRun) {
      recordAudit(
        req.guild.id,
        req.user,
        'import',
        `Imported settings (${result.changes.length} change${result.changes.length === 1 ? '' : 's'}${stripIds ? ', IDs stripped' : ''})`,
        result.changes,
      );
      if (result.changes.some((c) => c.path.startsWith('customcommands') || c.path === 'modules.customcommands')) {
        await syncGuildCommands(req.guild, client.commands).catch(() => {});
      }
      if (result.changes.some((c) => c.path === 'modules.invites' && c.after === true)) {
        await syncGuildInvites(req.guild).catch(() => {});
      }
    }
    res.json(result);
  });

  // Embed Studio, Webhooks, Bot Embeds, Verification, Applications, Members, Punishments, Approvals,
  // Monitoring, Customization Studio, Layout/Widgets, Responses, Module Studio, Accountability, Control Center & v1.5 Platform
  registerEmbedRoutes(api, { recordAudit, guildPayload });
  registerAdvancedRoutes(api, { recordAudit, dashboardBaseUrl: base });
  registerPlatformRoutes(api, { client, recordAudit, ownerOnly });
  registerV15Routes(api, { client, recordAudit });
  registerStaffRoutes(api, { client, recordAudit });

  // ---- Phase 3: Live PNG Card Previews --------------------------------------------------------
  const hexOr = (value, fallback) => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : fallback);

  api.get('/guilds/:guildId/cards/welcome.png', async (req, res) => {
    const saved = getGuild(req.guild.id).welcome;
    const baseColors = palette(req.guild.id);
    const colors = { ...baseColors, primary: hexOr(req.query.color, baseColors.primary) };
    const displayName = req.member?.displayName ?? req.user.name;
    const vars = req.member
      ? { ...memberVars(req.member), user: displayName, inviter: displayName, invites: 12 }
      : { user: displayName, 'user.name': displayName, 'user.tag': req.user.username, 'user.id': req.user.id, server: req.guild.name, count: req.guild.memberCount, inviter: displayName, invites: 12 };
    const rawTitle = typeof req.query.title === 'string' ? req.query.title.slice(0, 80) : saved.cardTitle;
    const rawSubtitle = typeof req.query.subtitle === 'string' ? req.query.subtitle.slice(0, 120) : saved.cardSubtitle;
    const style = ['minimal', 'accent', 'pixel'].includes(req.query.style) ? req.query.style : saved.cardStyle;
    const png = await renderWelcomeCard({
      username: displayName,
      memberCount: req.guild.memberCount,
      serverName: req.guild.name,
      title: fill(rawTitle, vars),
      subtitle: fill(rawSubtitle, vars),
      style,
      avatarUrl: req.member?.user?.displayAvatarURL?.({ extension: 'png', size: 256 }) ?? req.user.avatarUrl ?? null,
      colors,
    });
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }).send(png);
  });

  api.get('/guilds/:guildId/cards/rank.png', async (req, res) => {
    const baseColors = palette(req.guild.id);
    const colors = { ...baseColors, primary: hexOr(req.query.color, baseColors.primary) };
    const png = await renderRankCard({
      username: req.member?.displayName ?? req.user.name,
      rank: 1,
      level: 5,
      currentXp: 145,
      neededXp: 245,
      totalXp: 1120,
      avatarUrl: req.member?.user?.displayAvatarURL?.({ extension: 'png', size: 256 }) ?? req.user.avatarUrl ?? null,
      colors,
    });
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }).send(png);
  });

  // ---- Phase 4: Scheduled Announcements -------------------------------------------------------
  api.get('/guilds/:guildId/schedules', (req, res) => {
    res.json(listSchedules(req.guild.id));
  });

  api.post('/guilds/:guildId/schedules', (req, res) => {
    const schedule = createSchedule(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', `Created schedule "${schedule.name}"`);
    res.status(201).json(schedule);
  });

  api.patch('/guilds/:guildId/schedules/:id', (req, res) => {
    const schedule = updateSchedule(req.guild.id, req.params.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', `Updated schedule "${schedule.name}"`);
    res.json(schedule);
  });

  api.delete('/guilds/:guildId/schedules/:id', (req, res) => {
    const result = deleteSchedule(req.guild.id, req.params.id);
    recordAudit(req.guild.id, req.user, 'settings', `Deleted schedule #${req.params.id}`);
    res.json(result);
  });

  api.post('/guilds/:guildId/schedules/:id/send', async (req, res) => {
    res.json(await sendScheduleNow(req.guild, req.params.id));
  });

  // ---- Phase 5: Minecraft Panels & Social Alerts ----------------------------------------------
  api.post('/guilds/:guildId/minecraft/:index/publish', async (req, res) => {
    const servers = getGuild(req.guild.id).minecraft.servers;
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || !servers[index]) throw new UserError('That Minecraft server no longer exists. Save your changes and try again.');
    const messageId = await publishMinecraftPanel(req.guild, servers[index]);
    const next = servers.map((server, i) => (i === index ? { ...server, messageId } : server));
    res.json({ settings: patchGuild(req.guild.id, { minecraft: { servers: next } }) });
  });

  api.post('/guilds/:guildId/alerts/resolve', async (req, res) => {
    const { platform, handle } = req.body ?? {};
    res.json(await resolveFeedTarget(platform, handle));
  });

  api.post('/guilds/:guildId/alerts/:index/test', async (req, res) => {
    const feeds = getGuild(req.guild.id).alerts.feeds;
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || !feeds[index]) throw new UserError('That alert feed no longer exists. Save your changes and try again.');
    await sendTestAlert(req.guild, feeds[index]);
    res.json({ ok: true });
  });

  api.post('/guilds/:guildId/welcome/test', async (req, res) => {
    await sendWelcome(req.member);
    res.json({ ok: true });
  });

  api.post('/guilds/:guildId/stats/create', async (req, res) => {
    const result = await createStatsChannels(req.guild);
    recordAudit(req.guild.id, req.user, 'settings', 'Created or synced server stats channels');
    res.json({ ...result, channels: guildPayload(req.guild).channels });
  });

  api.post('/guilds/:guildId/stats/remove', async (req, res) => {
    const result = await removeStatsChannels(req.guild);
    recordAudit(req.guild.id, req.user, 'settings', 'Removed server stats channels');
    res.json({ ...result, channels: guildPayload(req.guild).channels });
  });

  // Creates color roles under the bot's role and adds a one-at-a-time dropdown menu for them.
  api.post('/guilds/:guildId/rolemenus/colors', async (req, res) => {
    const menus = getGuild(req.guild.id).rolemenus.menus;
    if (menus.length >= 20) throw new UserError('This server already has 20 role menus. Delete one first.');
    const menu = await createColorRoles(req.guild, req.member);
    recordAudit(req.guild.id, req.user, 'rolemenus', 'Created color roles and a color menu');
    res.json({
      settings: patchGuild(req.guild.id, { rolemenus: { menus: [...menus, menu] } }),
      roles: guildPayload(req.guild).roles,
    });
  });

  api.post('/guilds/:guildId/rolemenus/:index/publish', async (req, res) => {
    const menus = getGuild(req.guild.id).rolemenus.menus;
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || !menus[index]) throw new UserError('That role menu no longer exists. Save your changes and try again.');
    const messageId = await publishMenu(req.guild, menus[index], req.member);
    const next = menus.map((menu, i) => (i === index ? { ...menu, messageId } : menu));
    recordAudit(req.guild.id, req.user, 'rolemenus', `Published role menu "${menus[index].title}"`);
    res.json({ settings: patchGuild(req.guild.id, { rolemenus: { menus: next } }) });
  });

  // ---- Tickets v2: Panels & Transcript Viewer -------------------------------------------------
  api.post('/guilds/:guildId/tickets/panels/:index/publish', async (req, res) => {
    const panels = getGuild(req.guild.id).tickets.panels;
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || !panels[index]) throw new UserError('That ticket panel no longer exists. Save your changes and try again.');
    const messageId = await publishTicketPanel(req.guild, panels[index], index);
    const next = panels.map((panel, i) => (i === index ? { ...panel, messageId } : panel));
    recordAudit(req.guild.id, req.user, 'settings', `Published ticket panel "${panels[index].title}"`);
    res.json({ settings: patchGuild(req.guild.id, { tickets: { panels: next } }) });
  });

  api.get('/guilds/:guildId/tickets/transcripts', (req, res) => {
    const limit = Number.parseInt(req.query.limit, 10) || 50;
    const offset = Number.parseInt(req.query.offset, 10) || 0;
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const category = typeof req.query.category === 'string' ? req.query.category : '';
    res.json(listTranscripts(req.guild.id, { limit, offset, q, category }));
  });

  api.get('/guilds/:guildId/tickets/transcripts/:id', (req, res) => {
    const transcript = getTranscript(req.guild.id, req.params.id);
    if (!transcript) return res.status(404).json({ error: 'Transcript not found.' });
    return res.json(transcript);
  });

  api.get('/guilds/:guildId/tickets/transcripts/:id/text', (req, res) => {
    const transcript = getTranscript(req.guild.id, req.params.id);
    if (!transcript) return res.status(404).json({ error: 'Transcript not found.' });
    const safeName = String(transcript.channelName || `ticket-${transcript.id}`).replace(/[^a-zA-Z0-9._-]/g, '-');
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safeName}.txt"`,
      'Cache-Control': 'no-store',
    }).send(formatTranscriptText(transcript));
  });

  api.delete('/guilds/:guildId/tickets/transcripts/:id', (req, res) => {
    const result = deleteTranscript(req.guild.id, req.params.id);
    recordAudit(req.guild.id, req.user, 'settings', `Deleted ticket transcript #${req.params.id}`);
    res.json(result);
  });

  api.post('/guilds/:guildId/emojis/import', async (req, res) => {
    const keys = Array.isArray(req.body.slots) ? req.body.slots.filter((key) => Object.hasOwn(SLOTS, key)) : [];
    if (!keys.length) throw new UserError('Pick at least one emoji to import.');
    if (busy.has(req.guild.id)) throw new UserError('An emoji import is already running for this server.');
    busy.add(req.guild.id);
    try {
      const { emojis, error } = await importGuildEmojis(req.guild, palette(req.guild.id), keys);
      const settings = Object.keys(emojis).length ? patchGuild(req.guild.id, { appearance: { emojis } }) : getGuild(req.guild.id);
      res.json({ settings, imported: Object.values(emojis).filter(Boolean).length, error: error?.message ?? null, emojis: guildPayload(req.guild).emojis });
    } finally {
      busy.delete(req.guild.id);
    }
  });

  api.get('/guilds/:guildId/leaderboard', (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const rows = leaderboard(req.guild.id, 25, (page - 1) * 25);
    res.json(rows.map((row, i) => {
      const member = req.guild.members.cache.get(row.user_id);
      return {
        rank: (page - 1) * 25 + i + 1,
        userId: row.user_id,
        name: member?.displayName ?? userName(client, row.user_id),
        avatarUrl: member?.displayAvatarURL({ size: 64 }) ?? null,
        xp: row.xp,
        level: levelInfo(row.xp).level,
      };
    }));
  });

  const mee6Busy = new Set();
  api.post('/guilds/:guildId/import/mee6', async (req, res) => {
    if (mee6Busy.has(req.guild.id)) throw new UserError('A MEE6 import is already running for this server.');
    mee6Busy.add(req.guild.id);
    try {
      const summary = await importMee6Levels(req.guild.id);
      recordAudit(req.guild.id, req.user, 'import', `Imported MEE6 levels: ${summary.raised} raised, ${summary.kept} already higher`);
      res.json({ summary });
    } finally {
      mee6Busy.delete(req.guild.id);
    }
  });

  // Direct JSON XP backup importer (supports flat { xp: { userId: { xp } | number } } and nested guild buckets).
  api.post('/guilds/:guildId/import/json', express.json({ limit: '10mb' }), (req, res) => {
    const raw = req.body && typeof req.body === 'object' ? req.body : null;
    if (!raw) throw new UserError('Paste or upload a valid JSON backup.');
    let xpRoot = raw.xp && typeof raw.xp === 'object' ? raw.xp : (raw.levels && typeof raw.levels === 'object' ? raw.levels : null);
    if (!xpRoot) throw new UserError('Could not find an "xp" or "levels" object in the JSON file.');

    let isLegacyCurve = Boolean(raw.convertLegacyCurve);
    if (xpRoot[req.guild.id] && typeof xpRoot[req.guild.id] === 'object' && !('xp' in xpRoot[req.guild.id])) {
      xpRoot = xpRoot[req.guild.id];
      isLegacyCurve = true;
    } else {
      const firstVal = Object.values(xpRoot)[0];
      if (firstVal && typeof firstVal === 'object' && !('xp' in firstVal)) {
        const innerKeys = Object.keys(firstVal);
        if (innerKeys.length > 0 && /^\d{17,20}$/.test(innerKeys[0])) {
          xpRoot = firstVal;
          isLegacyCurve = true;
        }
      } else if (firstVal && typeof firstVal === 'object' && 'lastMessageAt' in firstVal) {
        isLegacyCurve = true;
      }
    }

    const oldXpNeeded = (lvl) => (lvl <= 0 ? 0 : Math.floor(80 * (lvl ** 1.8)));
    const newXpToNext = (lvl) => 5 * (lvl ** 2) + 50 * lvl + 100;
    const convertLegacyXp = (oldXp) => {
      if (oldXp <= 0) return 0;
      let lvl = 0;
      while (lvl < 500 && oldXp >= oldXpNeeded(lvl + 1)) lvl += 1;
      const floor = oldXpNeeded(lvl);
      const ceil = oldXpNeeded(lvl + 1);
      const progress = ceil > floor ? Math.max(0, Math.min(1, (oldXp - floor) / (ceil - floor))) : 0;
      let total = 0;
      for (let i = 0; i < lvl; i += 1) total += newXpToNext(i);
      return total + Math.round(progress * newXpToNext(lvl));
    };

    const summary = { players: 0, raised: 0, kept: 0, skipped: 0, convertedCurve: isLegacyCurve };
    const upsert = sql(
      'INSERT INTO levels (guild_id, user_id, xp) VALUES (?, ?, ?) ON CONFLICT(guild_id, user_id) DO UPDATE SET xp = excluded.xp WHERE excluded.xp > levels.xp',
    );
    const readCur = sql('SELECT xp FROM levels WHERE guild_id = ? AND user_id = ?');
    for (const [userId, val] of Object.entries(xpRoot)) {
      summary.players += 1;
      if (!/^\d{17,20}$/.test(userId)) {
        summary.skipped += 1;
        continue;
      }
      const rawXp = typeof val === 'number' ? Math.floor(val) : Math.floor(Number(val?.xp ?? NaN));
      if (!Number.isFinite(rawXp) || rawXp < 0) {
        summary.skipped += 1;
        continue;
      }
      const xp = isLegacyCurve ? convertLegacyXp(rawXp) : rawXp;
      const cur = readCur.get(req.guild.id, userId);
      if (cur && cur.xp >= xp) {
        summary.kept += 1;
        continue;
      }
      upsert.run(req.guild.id, userId, xp);
      summary.raised += 1;
    }
    recordAudit(req.guild.id, req.user, 'import', `Imported JSON levels: ${summary.raised} raised, ${summary.kept} kept`);
    res.json({ summary });
  });

  api.get('/guilds/:guildId/invites/leaderboard', (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(50, Number.parseInt(req.query.limit, 10) || 10));
    const rows = inviteLeaderboard(req.guild.id, limit, (page - 1) * limit);
    res.json(rows.map((row, i) => {
      const member = req.guild.members.cache.get(row.user_id);
      return {
        rank: (page - 1) * limit + i + 1,
        userId: row.user_id,
        name: member?.displayName ?? userName(client, row.user_id),
        avatarUrl: member?.displayAvatarURL?.({ size: 64 }) ?? client.users.cache.get(row.user_id)?.displayAvatarURL?.({ size: 64 }) ?? null,
        total: row.total,
        regular: row.regular,
        leaves: row.leaves,
        fakes: row.fakes,
      };
    }));
  });

  api.get('/guilds/:guildId/cases', (req, res) => {
    const rows = sql('SELECT * FROM cases WHERE guild_id = ? ORDER BY id DESC LIMIT 50').all(req.guild.id);
    res.json(rows.map((c) => ({
      id: c.id,
      action: c.action,
      user: userName(client, c.user_id),
      userId: c.user_id,
      moderator: userName(client, c.mod_id),
      reason: c.reason,
      duration: c.duration,
      active: Boolean(c.active),
      createdAt: c.created_at,
    })));
  });

  // ---- Honeypot trap channel ------------------------------------------------------------------
  api.post('/guilds/:guildId/honeypot/setup', async (req, res) => {
    if (req.body?.honeypot && typeof req.body.honeypot === 'object') {
      const patch = { ...req.body.honeypot };
      delete patch.channel;
      delete patch.messageId;
      if (Object.keys(patch).length) patchGuild(req.guild.id, { honeypot: patch });
    }
    const requestedChannel = typeof req.body?.channel === 'string' && req.body.channel
      ? req.guild.channels.cache.get(req.body.channel) ?? null
      : null;
    if (req.body?.channel && !requestedChannel) {
      throw new UserError('That channel no longer exists in this server.');
    }
    const channelName = typeof req.body?.channelName === 'string' ? req.body.channelName : null;
    const action = typeof req.body?.action === 'string' ? req.body.action : null;
    const result = await setupHoneypotChannel(req.guild, {
      channel: requestedChannel,
      channelName,
      action,
      actorName: req.user.username,
    });
    recordAudit(
      req.guild.id,
      req.user,
      'settings',
      `${result.created ? 'Created' : 'Configured'} honeypot trap channel #${result.channel.name}`,
    );
    res.json({
      channel: { id: result.channel.id, name: result.channel.name, parentId: result.channel.parentId ?? null },
      messageId: result.messageId,
      created: result.created,
      settings: result.settings,
      channels: guildPayload(req.guild).channels,
    });
  });

  api.post('/guilds/:guildId/honeypot/post', async (req, res) => {
    if (req.body?.honeypot && typeof req.body.honeypot === 'object') {
      const patch = { ...req.body.honeypot };
      delete patch.messageId;
      if (Object.keys(patch).length) patchGuild(req.guild.id, { honeypot: patch });
    }
    const result = await postHoneypotWarning(req.guild);
    recordAudit(req.guild.id, req.user, 'settings', `Posted honeypot warning embed in #${result.channel.name}`);
    res.json({ messageId: result.messageId, settings: result.settings });
  });

  // ---- Bulk channel renamer --------------------------------------------------------------------
  const canManageChannels = (req) => Boolean(
    req.isHubAuthenticated
    || req.member?.id === req.guild?.ownerId
    || req.member?.permissions?.has?.(P.ManageChannels),
  );
  api.get('/guilds/:guildId/renamer', (req, res) => {
    const channels = orderedChannels(req.guild);
    res.json({
      channels,
      prompt: buildRenamePrompt(req.guild.name, channels),
      botCanRename: Boolean(req.guild.members?.me?.permissions?.has?.(P.ManageChannels)),
      canRename: canManageChannels(req),
      history: listRenameHistory(req.guild.id, 10),
    });
  });
  api.post('/guilds/:guildId/renamer/apply', async (req, res) => {
    if (!canManageChannels(req)) throw new UserError('You need the Manage Channels permission to rename channels.');
    const actor = { id: req.user.id, username: req.user.username, name: req.user.name || req.user.username };
    const result = await applyChannelRenames(req.guild, actor, req.body?.changes ?? []);
    if (result.applied > 0) recordAudit(req.guild.id, req.user, 'settings', `Bulk renamed ${result.applied} channel${result.applied === 1 ? '' : 's'}`);
    res.json({ ...result, history: listRenameHistory(req.guild.id, 10) });
  });
  api.post('/guilds/:guildId/renamer/undo/:id', async (req, res) => {
    if (!canManageChannels(req)) throw new UserError('You need the Manage Channels permission to undo renames.');
    const actor = { id: req.user.id, username: req.user.username, name: req.user.name || req.user.username };
    const result = await undoRenameHistory(req.guild, req.params.id, actor);
    recordAudit(req.guild.id, req.user, 'settings', `Undid a bulk rename (${result.applied} channel${result.applied === 1 ? '' : 's'} restored)`);
    res.json({ ...result, history: listRenameHistory(req.guild.id, 10) });
  });

  // ---- Moderation tools ------------------------------------------------------------------------
  api.get('/guilds/:guildId/modtools/inactive', async (req, res) => {
    const days = Math.max(1, Math.min(3650, Number.parseInt(req.query.days, 10) || getGuild(req.guild.id).modtools.inactiveDays || 30));
    const limit = Math.max(1, Math.min(500, Number.parseInt(req.query.limit, 10) || 100));
    const cfg = getGuild(req.guild.id).modtools;
    const report = await findInactiveMembers(req.guild, days, { limit, ignoreRoleIds: cfg.ignoredRoles ?? [] });
    res.json(report);
  });

  // ---- Mass DM broadcasts ----------------------------------------------------------------------
  const requireBroadcasts = (req) => {
    if (!getGuild(req.guild.id).modules.broadcasts) throw new UserError('Turn on the Mass DM module in Modules first.');
  };
  api.get('/guilds/:guildId/broadcasts', (req, res) => {
    res.json({
      enabled: Boolean(getGuild(req.guild.id).modules.broadcasts),
      jobs: listBroadcastJobs(req.guild.id),
      optouts: listBroadcastOptOuts(req.guild.id),
    });
  });
  api.post('/guilds/:guildId/broadcasts/preview', async (req, res) => {
    requireBroadcasts(req);
    res.json(await previewBroadcast(req.guild, req.body?.filters ?? req.body ?? {}));
  });
  api.post('/guilds/:guildId/broadcasts/test', async (req, res) => {
    requireBroadcasts(req);
    res.json(await sendBroadcastTest(client, req.guild, { id: req.user.id, username: req.user.username }, req.body ?? {}));
  });
  api.post('/guilds/:guildId/broadcasts', async (req, res) => {
    requireBroadcasts(req);
    const job = await createBroadcastJob(
      req.guild,
      { id: req.user.id, username: req.user.username, displayName: req.user.name || req.user.username },
      req.body ?? {},
    );
    recordAudit(req.guild.id, req.user, 'settings', `Started mass DM broadcast #${job.id} (${job.total} recipients)`);
    res.status(201).json({ job });
  });
  api.post('/guilds/:guildId/broadcasts/:id/cancel', (req, res) => {
    requireBroadcasts(req);
    const job = cancelBroadcastJob(req.guild.id, req.params.id);
    recordAudit(req.guild.id, req.user, 'settings', `Cancelled mass DM broadcast #${job.id}`);
    res.json({ job });
  });

  // ---- Partnerships ----------------------------------------------------------------------------
  api.post('/guilds/:guildId/partnerships/panel', async (req, res) => {
    const result = await publishPartnershipPanel(req.guild, null);
    recordAudit(req.guild.id, req.user, 'settings', `${result.updated ? 'Updated' : 'Posted'} the partnership panel in #${result.channel.name}`);
    res.json({
      updated: result.updated,
      messageId: result.messageId,
      channel: { id: result.channel.id, name: result.channel.name },
      settings: result.settings,
    });
  });

  api.get('/guilds/:guildId/partnerships/applications', (req, res) => {
    res.json({ applications: listPartnershipApplications(req.guild.id, 100) });
  });

  // ---- Bot-wide settings (owners only) --------------------------------------------------------
  async function buildUpdateNotificationTargets() {
    const candidates = new Map();
    const putCandidate = (user, { isOwner = false, isAdmin = false } = {}) => {
      if (!user || user.bot || !user.id) return;
      const existing = candidates.get(user.id);
      const name = user.globalName || user.displayName || user.username || user.id;
      const username = user.username || name;
      candidates.set(user.id, {
        id: user.id,
        name,
        username,
        isOwner: Boolean(existing?.isOwner || isOwner),
        isAdmin: Boolean(existing?.isAdmin || isAdmin),
      });
    };

    const ownerIds = [...(client.owners ?? [])];
    const savedNotifyIds = getBot().updater.notifyUsers ?? [];
    for (const id of new Set([...ownerIds, ...savedNotifyIds])) {
      const cached = client.users?.cache?.get(id)
        ?? (typeof client.users?.fetch === 'function' ? await client.users.fetch(id).catch(() => null) : null);
      if (cached) {
        putCandidate(cached, { isOwner: client.owners?.has(id) });
      } else {
        candidates.set(id, { id, name: `User ${id}`, username: id, isOwner: Boolean(client.owners?.has(id)), isAdmin: false });
      }
    }

    const notifyChannels = [];
    for (const guild of client.guilds.cache.values()) {
      if (!isAllowed(guild.id)) continue;
      for (const member of guild.members.cache.values()) {
        if (member.user?.bot) continue;
        const isAdmin = Boolean(member.id === guild.ownerId || member.permissions?.has?.(P.Administrator) || member.permissions?.has?.(P.ManageGuild));
        putCandidate(member.user, { isOwner: Boolean(client.owners?.has(member.id)), isAdmin });
      }
      const textChannels = [...guild.channels.cache.values()]
        .filter((c) => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
        .sort((a, b) => a.rawPosition - b.rawPosition)
        .map((c) => ({ value: c.id, label: `# ${c.name}` }));
      if (textChannels.length) notifyChannels.push({ group: guild.name, options: textChannels });
    }

    const notifyCandidates = [...candidates.values()]
      .sort((a, b) => Number(b.isOwner) - Number(a.isOwner) || Number(b.isAdmin) - Number(a.isAdmin) || a.name.localeCompare(b.name))
      .slice(0, 150);

    return { notifyCandidates, notifyChannels };
  }

  api.get('/bot', ownerOnly, async (req, res) => {
    const { notifyCandidates, notifyChannels } = await buildUpdateNotificationTargets();
    res.json({
      settings: getBot(),
      config: { brand: config.brand, colors: config.colors, presence: config.presence },
      stats: {
        servers: client.guilds.cache.size,
        members: client.guilds.cache.reduce((sum, g) => sum + g.memberCount, 0),
        uptime: client.uptime,
        ping: client.ws.ping,
      },
      updater: getUpdaterState(),
      notifyCandidates,
      notifyChannels,
      health: getHealth(client),
      logs: getLogs({ limit: 100 }),
      webhookUrl: `${base}/webhooks/github`,
    });
  });

  api.patch('/bot', ownerOnly, (req, res) => {
    const settings = patchBot(req.body);
    if (req.body.presence) {
      const nextP = settings.presence;
      const effStatus = nextP.status || config.presence.status || 'online';
      const effType = nextP.type || config.presence.type || 'Watching';
      const effText = nextP.text || config.presence.text || '';
      try {
        saveBotBrandingConfig({
          presence: {
            status: effStatus,
            rotate: false,
            activities: effText ? [{ type: effType, text: effText }] : [],
          },
        });
      } catch {
        // non-fatal branding mirror sync
      }
      stopPresenceRotator();
      applyPresence(client);
    }
    if (req.body.updater) {
      const notifyChanged = req.body.updater.dmOwners !== undefined
        || req.body.updater.notifyUsers !== undefined
        || req.body.updater.notifyChannel !== undefined
        || req.body.updater.mode !== undefined;
      rescheduleUpdater({ runNow: notifyChanged, clearNotified: notifyChanged });
    }
    res.json({ settings, updater: getUpdaterState() });
  });

  api.post('/bot/update/test-notify', ownerOnly, async (req, res) => {
    const result = await sendTestUpdateNotification();
    res.json({ ok: true, result });
  });

  api.post('/bot/update/check', ownerOnly, async (req, res) => {
    const check = await checkForUpdates({ notify: false });
    res.json({ check, updater: getUpdaterState() });
  });

  api.post('/bot/update/apply', ownerOnly, async (req, res) => {
    const result = await applyUpdate({ force: Boolean(req.body?.force), trigger: 'dashboard' });
    res.json({ result, updater: getUpdaterState() });
  });

  api.post('/bot/update/dismiss-rollback', ownerOnly, (req, res) => {
    dismissRollbackReport();
    res.json({ updater: getUpdaterState() });
  });

  api.post('/bot/restart', ownerOnly, (req, res) => {
    res.json(requestRestart());
  });

  api.get('/bot/health', ownerOnly, (req, res) => {
    const level = typeof req.query.level === 'string' ? req.query.level : 'all';
    res.json({
      health: getHealth(client),
      logs: getLogs({ level, limit: 100 }),
      updater: getUpdaterState(),
    });
  });

  api.post('/bot/logs/clear', ownerOnly, (req, res) => {
    clearLogs();
    res.json({ logs: [], health: getHealth(client) });
  });

  api.post('/bot/emojis/install', ownerOnly, async (req, res) => {
    const keys = Array.isArray(req.body.slots) ? req.body.slots.filter((key) => Object.hasOwn(SLOTS, key)) : Object.keys(SLOTS);
    if (busy.has('app')) throw new UserError('The emoji pack is already being installed.');
    busy.add('app');
    try {
      const { emojis, error } = await installApplicationEmojis(client, palette(null), keys);
      const settings = Object.keys(emojis).length ? patchBot({ emojis }) : getBot();
      appEmojis.at = 0;
      res.json({ settings, installed: Object.values(emojis).filter(Boolean).length, error: error?.message ?? null, appEmojis: await applicationEmojis() });
    } finally {
      busy.delete('app');
    }
  });

  // The game emojis upload in the background; the dashboard polls the status.
  api.get('/bot/game-emojis', ownerOnly, (req, res) => res.json(tileStatus()));
  api.post('/bot/game-emojis/install', ownerOnly, (req, res) => {
    installTiles(client);
    res.json(tileStatus());
  });

  api.use((req, res) => res.status(404).json({ error: 'Not found.' }));

  // Turns known problems into a readable message for the dashboard.
  api.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof SettingsError || error instanceof UserError) return res.status(400).json({ error: error.message });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'That request was not valid JSON.' });
    if (error instanceof DiscordAPIError && error.code === 50013) return res.status(400).json({ error: 'The bot is missing a permission for that in this server.' });
    console.error(`[dashboard] ${req.method} ${req.originalUrl} failed:`, error);
    return res.status(500).json({ error: 'Something went wrong. The error was logged for the bot owner.' });
  });

  app.use('/api', api);

  // ---- The dashboard app ----------------------------------------------------------------------
  // Owner-added CSS, served as a normal same-origin stylesheet after the gate and cleaned of
  // anything that would load another site or escape the stylesheet. A preserved branding/ file is
  // appended last so custom branding survives updates.
  app.get('/custom.css', (req, res) => {
    const css = [sanitizeCss(getBot().dashboard.css), getLocalBrandingCss()].filter(Boolean).join('\n');
    res.set({ 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache' }).send(css);
  });
  // Images saved in the preserved root branding/ directory.
  app.get('/local-branding/:file', (req, res) => {
    const full = getLocalBrandingFile(req.params.file);
    if (!full || !/\.(?:png|jpe?g|webp|ico)$/i.test(full)) return res.status(404).type('text/plain').send('Not found');
    return res.set('Cache-Control', 'no-cache').sendFile(full);
  });
  app.get('/icons.js', (req, res) => res.type('text/javascript').sendFile(ICONS_FILE));
  app.get('/embed-yaml.js', (req, res) => res.type('text/javascript').sendFile(EMBED_YAML_FILE));
  app.get('/template-expr.js', (req, res) => res.type('text/javascript').sendFile(TEMPLATE_EXPR_FILE));
  // The browser checks every file again (a quick 304 when unchanged). The file names stay the same
  // across updates, so a long cache would keep running the old dashboard after an update.
  app.use(express.static(PUBLIC_DIR, { index: false, setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api/') || req.path.startsWith('/auth/')) return next();
    if (INDEX_HTML) {
      const html = renderDashboardHtml(INDEX_HTML, { branding: getBrandingConfig(), publicUrl: process.env.DASHBOARD_URL || '' });
      return res.status(200).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }).send(html);
    }
    return res.sendFile('index.html', { root: PUBLIC_DIR, headers: { 'Cache-Control': 'no-cache' } });
  });

  // Anything that slips through still looks like a dead site: no stack traces, no page.
  app.use((error, req, res, next) => {
    console.error(`[dashboard] ${req.method} ${req.path} failed:`, error);
    hidden(res);
  });

  // Expired sessions are removed hourly.
  const sweep = () => sql('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  sweep();
  setInterval(sweep, 3_600_000).unref();

  const port = dashboardPort();
  // With Cloudflare Tunnel the dashboard only listens on this machine, so IP:port answers nothing.
  const tunnel = Boolean(process.env.CLOUDFLARE_TUNNEL_TOKEN);
  const server = app.listen(port, tunnel ? '127.0.0.1' : '0.0.0.0', () =>
    console.log(`[dashboard] Listening on port ${port}${tunnel ? ' (this machine only, for the tunnel)' : ''}. Sign in with the link from /dashboard in your server.`),
  );
  return guardServer(server);
}
