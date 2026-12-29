// Dashboard API and public routes for the platform surfaces: Customization Studio, Theme Editor,
// White-Label Branding, Layout & Widgets, Universal Response Editor, Module Studio, Command
// Builder v2, Staff Accountability, Granular Permissions, and the Self-Hosting Control Center with
// Backups & Migration. Staged outside the repo, then copied in: an external writer keeps reverting
// src/dashboard/platform-routes.js, so the copy and its verification run together.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { canEditPage, canViewPage } from '../access.js';
import {
  CASE_ACTIONS,
  RULE_DEFINITIONS,
  SOURCES,
  STAFF_ACTIONS,
  STAFF_ACTION_LABELS,
  actOnAccountabilityCase,
  addStaffMgmtNote,
  deleteStaffMgmtNote,
  exportAccountabilityReport,
  getAccountabilityConfig,
  getStaffProfile,
  listAccountabilityCases,
  listStaffDirectory,
  listStaffMgmtNotes,
  resolveRange,
  saveAccountabilityConfig,
} from '../accountability.js';
import { recordAudit as defaultRecordAudit } from '../audit.js';
import {
  BACKUP_SCOPES,
  SCOPE_LABELS,
  createBackup,
  deleteBackup,
  exportMigrationBundle,
  getBackupPath,
  getBackupSchedule,
  inspectBackup,
  listBackups,
  restoreBackup,
  saveBackupSchedule,
  validateMigrationImport,
} from '../backup-migration.js';
import {
  ASSET_SLOTS,
  applyDiscordBotProfile,
  deleteBrandingAsset,
  diagnoseDomainConfig,
  getBotBrandingConfig,
  getBrandingAssetPath,
  getBrandingConfig,
  getDomainConfig,
  renderMaintenanceHtml,
  saveBotBrandingConfig,
  saveBrandingAsset,
  saveBrandingConfig,
  saveDomainConfig,
  startPresenceRotator,
} from '../branding-engine.js';
import {
  canRestart,
  clearControlLogs,
  exportLogsText,
  exportRuntimeYaml,
  getLogRetention,
  getMaintenanceState,
  getRuntimeConfig,
  getSystemOverview,
  isMaintenanceActive,
  queryLogs,
  saveRuntimeConfig,
  setMaintenanceState,
  triggerSafeRestart,
  validateRuntimeYaml,
} from '../control-center.js';
import {
  ACTION_TYPES,
  ARG_TYPES,
  deleteCustomCommandV2,
  getCustomCommandV2,
  listCustomCommandsV2,
  saveCustomCommandV2,
} from '../custom-cmd-builder.js';
import {
  deepMerge,
  deleteCustomTheme,
  discardDraft,
  exportCustomizationBundle,
  getScopeConfig,
  listCustomThemes,
  listHistory,
  publishConfig,
  resolveEffectiveConfig,
  restoreDefaults,
  rollbackToHistory,
  saveCustomTheme,
  saveDraft,
  validateAndImportBundle,
} from '../customization-store.js';
import { sql } from '../db.js';
import {
  ACTION_GROUPS,
  ACTION_PERMISSIONS,
  GRANULAR_PAGE_KEYS,
  GUILD_ACTION_KEYS,
  ROLE_PRESETS,
  deleteGranularRole,
  listGranularRoles,
  saveGranularRole,
} from '../granular-perms.js';
import {
  DEFAULT_WIDGET_LAYOUT,
  WIDGET_REGISTRY,
  getNavigationConfig,
  getWidgetLayout,
  getWidgetsData,
  saveNavigationConfig,
  saveWidgetLayout,
} from '../layout-engine.js';
import { getMigrationStatus, previewPendingMigrations } from '../migrations.js';
import {
  checkDependencyImpact,
  exportModuleConfig,
  getAllModuleHealth,
  getCommandConfig,
  getModuleCatalog,
  getModuleMeta,
  importModuleConfig,
  listActiveTasks,
  listCommandConfigs,
  resetCommandConfig,
  restoreModuleDefaults,
  saveCommandConfig,
} from '../module-manager.js';
import {
  exportResponseTemplates,
  getPlaceholdersForKey,
  getResponseTemplate,
  importResponseTemplates,
  listAllResponseTemplates,
  normalizeTemplate,
  renderResponseTemplate,
  resetResponseTemplate,
  sampleResponseVars,
  saveResponseTemplate,
  sendTestResponse,
  validatePlaceholders,
} from '../response-templates.js';
import { MODULES, getGuild, patchGuild } from '../settings.js';
import {
  DEFAULT_THEME_ID,
  THEME_PRESETS,
  ThemeError,
  compileThemeCss,
  exportTheme,
  getThemePreset,
  importTheme,
  listThemePresets,
  validateThemeConfig,
} from '../themes-engine.js';
import { getUpdaterState } from '../updater.js';
import { ID_RE, UserError, givenRoleProblem } from '../util.js';

// Staff pages that may reach these surfaces. src/access.js spreads these into its ROUTE_PAGES, so a
// missing entry fails closed (manager only) rather than opening a page to every staff role.
export const PLATFORM_ROUTE_PATTERNS = [
  [/^\/studio(?:\/.*)?$/, 'studio'],
  [/^\/layout(?:\/.*)?$/, 'layout'],
  [/^\/platform\/navigation(?:\/.*)?$/, 'layout'],
  [/^\/platform\/widgets\/layout(?:\/.*)?$/, 'layout'],
  [/^\/platform\/widgets\/data(?:\/.*)?$/, 'overview'],
  [/^\/widgets(?:\/.*)?$/, 'overview'],
  [/^\/responses(?:\/.*)?$/, 'responses'],
  [/^\/modules\/(?:studio|commands|export|import|reset)(?:\/.*)?$/, 'modulestudio'],
  [/^\/custom-commands-v2(?:\/.*)?$/, 'commandbuilder'],
  [/^\/accountability(?:\/.*)?$/, 'accountability'],
  // 'permissions' is not a grantable staff page, so canViewPage/canEditPage stay false for staff and
  // the granular matrix remains manager-only.
  [/^\/permissions\/granular(?:\/.*)?$/, 'permissions'],
];

const SESSION_COOKIE = 'melon_session';
const THEME_NAMESPACE = 'theme';
const THEME_FORMATS = new Set(['json', 'yaml']);
const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
});
const ASSET_FILE_RE = new RegExp(
  `^(?:${ASSET_SLOTS.map((slot) => slot.replace(/-/g, '\\-')).join('|')})\\.(?:png|jpg|jpeg|webp|ico)$`,
);
const MAX_NAME = 64;
const MAX_LABEL = 80;
const MAX_BODY_TEXT = 200_000;
const STACK_LIMIT = 20;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 200) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
const clampInt = (value, min, max, fallback) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
};
const pickFormat = (value) => {
  const format = text(value, 10).toLowerCase();
  return THEME_FORMATS.has(format) ? format : 'json';
};
const fileId = (value) => String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'file';

// A theme as it is actually stored: either the theme itself or a layer wrapping one.
function readThemeConfig(raw) {
  const source = isObject(raw) ? raw : {};
  const nested = isObject(source.theme) ? source.theme : isObject(source.custom) ? source.custom : source;
  const named = ['id', 'themeId', 'presetId']
    .map((key) => nested[key])
    .find((value) => typeof value === 'string' && value.trim());
  return validateThemeConfig(named ? { ...nested, id: named } : nested);
}

// Converts the engine's ThemeError (not a UserError) into a 400 the dashboard can show.
function asUserError(error) {
  return error instanceof ThemeError ? new UserError(error.message) : error;
}

function withThemeErrors(fn) {
  try {
    return fn();
  } catch (error) {
    throw asUserError(error);
  }
}

// ---- Standalone stylesheet for the maintenance and error pages --------------------------------

const PAGE_CSS = `
*, *::before, *::after { box-sizing: border-box; }
body.page {
  margin: 0;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 20px;
  padding: 32px 20px;
  background: var(--soil, #0b0f0c);
  color: var(--bone, #f7faf8);
  font-family: var(--sans, system-ui, -apple-system, "Segoe UI", sans-serif);
  font-size: var(--theme-font-size, 16px);
  line-height: 1.55;
}
.page__card {
  width: 100%;
  max-width: 560px;
  padding: 32px;
  background: var(--panel, #141a15);
  border: 1px solid var(--line, #25302a);
  border-radius: var(--theme-radius, 12px);
  box-shadow: var(--theme-shadow, none);
}
.page__logo { display: block; max-width: 200px; max-height: 96px; margin: 0 0 20px; object-fit: contain; }
.page__eyebrow {
  margin: 0 0 6px;
  color: var(--stone, #9aa8a0);
  font-family: var(--mono, ui-monospace, monospace);
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.page__title { margin: 0 0 12px; font-size: 24px; line-height: 1.2; color: var(--bone, #f7faf8); }
.page__text { margin: 0 0 10px; color: var(--stone, #9aa8a0); }
.page__text--muted { font-size: 13px; }
.page__button {
  display: inline-block;
  margin-top: 8px;
  padding: 10px 18px;
  background: var(--rind-pale, #8fd14f);
  color: var(--ink, #0a0d0b);
  border-radius: var(--theme-radius-sm, 8px);
  font-weight: 600;
  text-decoration: none;
}
.page__button:hover { background: var(--rind-hover, #a5e267); }
.page__footer {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  justify-content: center;
  color: var(--stone-dim, #78857d);
  font-size: 12px;
}
.page__footer a { color: inherit; text-decoration: underline; }
.page__license { color: inherit; }
`;

// ---- Owner detection for the maintenance gate -------------------------------------------------

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function cookieValue(req, name) {
  for (const part of String(req.headers?.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

// The session row holds the Discord user; ownership is checked against the live client. A database
// hiccup means "not an owner", so maintenance mode stays on.
function isSessionOwner(req, client) {
  const owners = client?.owners;
  if (!owners || typeof owners.has !== 'function') return false;
  const token = cookieValue(req, SESSION_COOKIE);
  if (!token) return false;
  try {
    const row = sql('SELECT user, expires_at FROM sessions WHERE id = ?').get(sha256(token));
    if (!row || Number(row.expires_at) <= Date.now()) return false;
    const user = JSON.parse(row.user);
    return typeof user?.id === 'string' && owners.has(user.id);
  } catch {
    return false;
  }
}

// Paths that must keep working while the dashboard is in maintenance: signing in, health checks, the
// stylesheets the maintenance page needs, uploaded branding, push webhooks, and the owner's own control
// routes (so a bypass can be turned off and a restart requested).
function isExemptPath(path) {
  if (!path) return false;
  return (
    path === '/healthz' ||
    path === '/theme.css' ||
    path === '/custom.css' ||
    path.startsWith('/auth/') ||
    path.startsWith('/go/') ||
    path.startsWith('/branding/') ||
    path.startsWith('/webhooks/') ||
    path.startsWith('/api/control/') ||
    path.startsWith('/status/') ||
    path.startsWith('/api/public/') ||
    path.startsWith('/api/hooks/in/')
  );
}

// Blocks non-owner dashboard traffic while maintenance mode is active. Export this and `app.use()` it
// early, or let registerPlatformPublicRoutes place it for the routes registered after it.
export function maintenanceMiddleware(client) {
  return function maintenanceGate(req, res, next) {
    let active = false;
    let state = null;
    try {
      active = isMaintenanceActive();
      if (active) state = getMaintenanceState();
    } catch {
      active = false;
    }
    if (!active) return next();
    if (isExemptPath(String(req.path ?? '/'))) return next();

    let owner = req.isOwner === true;
    if (!owner) owner = isSessionOwner(req, client);
    // Owners bypass by default, and can be blocked on purpose by turning the bypass off.
    if (owner && state?.allowOwnersBypass !== false) return next();

    const retryAfter = Number.isFinite(state?.endsInMs) && state.endsInMs > 0 ? Math.ceil(state.endsInMs / 1000) : null;
    const headers = { 'Cache-Control': 'no-store', 'Retry-After': String(retryAfter ?? 300) };
    if (String(req.path ?? '').startsWith('/api/')) {
      return res
        .status(503)
        .set({ ...headers, 'Content-Type': 'application/json; charset=utf-8' })
        .json({ error: state?.message || 'Maintenance mode is on.', maintenance: true, retryAfter });
    }
    let html;
    try {
      html = renderMaintenanceHtml(getBrandingConfig(), {
        title: state?.title,
        message: state?.message,
        retryAfterSec: retryAfter,
      });
    } catch {
      html = '<!doctype html><meta charset="utf-8"><title>Maintenance</title><p>Maintenance in progress.</p>';
    }
    return res.status(503).set({ ...headers, 'Content-Type': 'text/html; charset=utf-8' }).send(html);
  };
}

// ---- Public routes ----------------------------------------------------------------------------

export function registerPlatformPublicRoutes(app, { client } = {}) {
  if (!app || typeof app.get !== 'function' || typeof app.use !== 'function') {
    throw new Error('registerPlatformPublicRoutes needs the dashboard app.');
  }

  // The gate goes first so every route registered after it is covered. It exempts the paths above.
  app.use(maintenanceMiddleware(client));

  // The active theme as plain CSS. A guild may narrow the theme; only the published theme is served,
  // so an editor's unpublished draft never reaches other people's browsers.
  app.get('/theme.css', (req, res) => {
    const requested = typeof req.query.guildId === 'string' && ID_RE.test(req.query.guildId) ? req.query.guildId : null;
    const guildId = requested && client?.guilds?.cache?.has?.(requested) ? requested : null;
    let themed = '';
    try {
      const raw = guildId
        ? resolveEffectiveConfig(THEME_NAMESPACE, { guildId })
        : resolveEffectiveConfig(THEME_NAMESPACE, {});
      themed = withThemeErrors(() => compileThemeCss(readThemeConfig(raw)));
    } catch {
      // A broken or half-written theme must never take the stylesheet down: the base look stays.
      themed = '';
    }
    res
      .set({ 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache' })
      .send(`${themed}${PAGE_CSS}`);
  });

  const sendAsset = (res, slot) => {
    const filePath = getBrandingAssetPath(slot);
    if (!filePath || !existsSync(filePath)) return res.status(404).type('text/plain').send('Not found');
    const mime = MIME_BY_EXT[extname(filePath).toLowerCase()];
    if (!mime) return res.status(404).type('text/plain').send('Not found');
    res.set({
      'Content-Type': mime,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    return createReadStream(filePath).pipe(res);
  };

  // Slot names are checked against the fixed list, so the request can never reach another file.
  app.get('/branding/asset/:slot', (req, res) => {
    const slot = text(req.params.slot, 30);
    if (!ASSET_SLOTS.includes(slot)) return res.status(404).type('text/plain').send('Not found');
    return sendAsset(res, slot);
  });

  // The URLs the branding config stores are /branding/<slot>.<ext>; serve those too, from the same
  // slot lookup, without ever joining a client-provided path.
  app.get('/branding/:file', (req, res) => {
    const file = text(req.params.file, 80);
    if (!ASSET_FILE_RE.test(file)) return res.status(404).type('text/plain').send('Not found');
    const slot = basename(file, extname(file));
    if (!ASSET_SLOTS.includes(slot)) return res.status(404).type('text/plain').send('Not found');
    const stored = getBrandingAssetPath(slot);
    if (!stored || basename(stored) !== file) return res.status(404).type('text/plain').send('Not found');
    return sendAsset(res, slot);
  });
}

// ---- API routes -------------------------------------------------------------------------------

export function registerPlatformRoutes(api, { client, recordAudit = defaultRecordAudit, ownerOnly } = {}) {
  if (!api || typeof api.get !== 'function' || typeof api.post !== 'function') {
    throw new Error('registerPlatformRoutes needs the dashboard API router.');
  }
  const audit = typeof recordAudit === 'function' ? recordAudit : defaultRecordAudit;

  const log = (req, action, summary) => {
    if (!req.guild?.id) return;
    try {
      audit(req.guild.id, req.user, action, summary);
    } catch (error) {
      console.warn(`[dashboard] Could not record an audit entry: ${error.message}`);
    }
  };

  const requireOwner =
    typeof ownerOnly === 'function'
      ? ownerOnly
      : (req, res, next) => (req.isOwner ? next() : res.status(403).json({ error: 'Only bot owners can do that.' }));
  const requireView = (page) => (req, res, next) =>
    canViewPage(req.access, page) ? next() : res.status(403).json({ error: 'You do not have permission to view this page.' });
  const requireEdit = (page) => (req, res, next) =>
    canEditPage(req.access, page) ? next() : res.status(403).json({ error: 'You do not have permission to edit this page.' });
  const requireManager = (req, res, next) =>
    req.access?.manager ? next() : res.status(403).json({ error: 'You need the Manage Server permission for that.' });

  // Wraps a handler so a throw reaches the API error handler as JSON, never as a hung request. The
  // promise is returned so an async handler can be awaited (Express ignores the return value).
  const wrap = (handler) => (req, res, next) => {
    try {
      const result = handler(req, res, next);
      if (result && typeof result.then === 'function') return result.catch(next);
      return result;
    } catch (error) {
      next(error);
    }
  };

  // A guild route: verb + path under /guilds/:guildId, with the page grant re-checked here.
  const guild = (verb, path, guard, handler) => {
    api[verb](`/guilds/:guildId${path}`, guard, wrap(handler));
  };
  // A bot-wide route under /bot/studio: owner only, always the global scope.
  const bot = (verb, path, handler) => {
    api[verb](`/bot/studio${path}`, requireOwner, wrap(handler));
  };

  const send = (res, body, status = 200) => res.status(status).json(body);
  const notFound = (res, what = 'entry') =>
    res.status(404).json({ error: `That ${what} no longer exists. Refresh the page and try again.` });

  const namespaceOf = (req) => {
    const raw = { ...(req.query ?? {}), ...(isObject(req.body) ? req.body : {}) };
    return text(raw.namespace, 30) || THEME_NAMESPACE;
  };

  // Where a customization write lands. Guild routes never write the bot-wide scope: "global" from a
  // manager means this server's own default. That is what makes `/bot/studio/*` the only global door.
  function studioScope(req, { write = false } = {}) {
    if (!req.guild) return { type: 'global', id: null };
    const raw = { ...(req.query ?? {}), ...(isObject(req.body) ? req.body : {}) };
    let type = text(raw.scope, 20).toLowerCase() || 'guild';
    if (type === 'server') type = 'guild';
    if (type === 'personal' || type === 'self' || type === 'me') type = 'user';
    const manager = Boolean(req.access?.manager);

    if (type === 'global' || type === 'guild') {
      if (write && !manager) throw new UserError('Only managers can change this server’s customization.');
      return { type: 'guild', id: req.guild.id };
    }
    if (type === 'role') {
      if (write && !manager) throw new UserError('Only managers can save a role-specific setup.');
      const roleId = text(raw.scopeId ?? raw.roleId, 32);
      if (!ID_RE.test(roleId) || !req.guild.roles.cache.has(roleId)) {
        throw new UserError('Choose a role in this server.');
      }
      return { type: 'role', id: roleId };
    }
    if (type === 'user') {
      const self = String(req.user?.id ?? '');
      const id = text(raw.scopeId, 32) || self;
      if (id !== self) throw new UserError('You can only change your own view.');
      if (!ID_RE.test(id)) throw new UserError('That member ID is not valid.');
      return { type: 'user', id };
    }
    throw new UserError('Choose where to save this: this server, a role or yourself.');
  }

  // Layout scopes use the engine's own ids: a role or a person is always scoped to the server.
  function layoutScope(req, { write = false } = {}) {
    const raw = { ...(req.query ?? {}), ...(isObject(req.body) ? req.body : {}) };
    let type = text(raw.scope, 20).toLowerCase() || 'guild';
    if (type === 'server') type = 'guild';
    if (type === 'personal' || type === 'self' || type === 'me') type = 'user';
    const manager = Boolean(req.access?.manager);
    const guildId = req.guild.id;

    if (type === 'global') {
      if (!req.isOwner) throw new UserError('Only bot owners can change the bot-wide layout.');
      return { type: 'global', id: 'global' };
    }
    if (type === 'guild') {
      if (write && !manager) throw new UserError('Only managers can change this server’s layout.');
      return { type: 'guild', id: guildId };
    }
    if (type === 'role') {
      if (!manager) throw new UserError('Only managers can change a role layout.');
      const roleId = text(raw.roleId ?? raw.scopeId, 32);
      if (!ID_RE.test(roleId) || !req.guild.roles.cache.has(roleId)) throw new UserError('Choose a role in this server.');
      return { type: 'role', id: `${guildId}:${roleId}` };
    }
    const self = String(req.user?.id ?? '');
    if (!ID_RE.test(self)) throw new UserError('That member ID is not valid.');
    return { type: 'user', id: `${guildId}:${self}` };
  }

  // Draft undo/redo lives for the life of the process, per scope and namespace. The published history
  // is the durable record; this only walks back through edits made in this session.
  const editStacks = new Map();
  const stackKey = (scope, id, ns) => `${scope}:${id}:${ns}`;
  const stackState = (stack) => ({ canUndo: stack.undo.length > 0, canRedo: stack.redo.length > 0 });
  function stackFor(key) {
    let stack = editStacks.get(key);
    if (!stack) {
      stack = { undo: [], redo: [] };
      editStacks.set(key, stack);
    }
    return stack;
  }
  function currentValue(scope, id, ns) {
    const entry = getScopeConfig(scope, id, ns, { includeDraft: true });
    return entry.hasDraft ? deepMerge(entry.published, entry.draft) : (entry.published ?? {});
  }
  const sameJson = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

  // ---- Customization Studio -----------------------------------------------------------------

  const sendStudioState = (req, res) => {
    const { type, id } = studioScope(req, { write: false });
    const namespace = namespaceOf(req);
    const entry = getScopeConfig(type, id, namespace, { includeDraft: true });
    const effective = resolveEffectiveConfig(namespace, {
      guildId: req.guild?.id ?? null,
      roleIds: type === 'role' ? [id] : [],
      userId: type === 'user' ? id : (req.user?.id ?? null),
      includeDraft: false,
    });
    send(res, {
      scope: type,
      scopeId: id,
      namespace,
      published: entry.published,
      draft: entry.draft,
      hasDraft: entry.hasDraft,
      version: entry.version,
      updatedAt: entry.updatedAt,
      updatedBy: entry.updatedBy,
      exists: entry.exists,
      state: entry,
      effective,
      presets: listThemePresets(),
      themes: listThemePresets(),
      customThemes: listCustomThemes(type, id),
    });
  };

  const saveStudioDraft = (req, res) => {
    const { type, id } = studioScope(req, { write: true });
    const namespace = namespaceOf(req);
    const body = req.body ?? {};
    const payload = body.data ?? body.payload ?? body.config ?? body.draft ?? body.theme;
    if (!isObject(payload)) throw new UserError('Send the settings to save as an object.');
    const data = namespace === THEME_NAMESPACE ? withThemeErrors(() => validateThemeConfig(payload)) : payload;

    const stack = stackFor(stackKey(type, id, namespace));
    const before = currentValue(type, id, namespace);
    const saved = saveDraft(type, id, namespace, data, req.user);
    if (!sameJson(before, data)) {
      stack.undo.push(before);
      if (stack.undo.length > STACK_LIMIT) stack.undo.shift();
      stack.redo.length = 0;
    }
    log(req, 'settings', `Saved a ${namespace} draft (${type})`);
    send(res, { saved, ...stackState(stack), state: getScopeConfig(type, id, namespace, { includeDraft: true }) });
  };

  const publishStudio = (req, res) => {
    const { type, id } = studioScope(req, { write: true });
    const namespace = namespaceOf(req);
    const body = req.body ?? {};
    const payload = body.data ?? body.payload ?? body.config ?? body.theme;
    const data =
      payload !== undefined && payload !== null
        ? namespace === THEME_NAMESPACE
          ? withThemeErrors(() => validateThemeConfig(payload))
          : payload
        : null;
    const summary = text(body.summary ?? body.note, 200);
    const published = publishConfig(type, id, namespace, { data, actor: req.user, summary });
    const stack = stackFor(stackKey(type, id, namespace));
    stack.undo.length = 0;
    stack.redo.length = 0;
    log(req, 'settings', `Published the ${namespace} customization (${type})`);
    send(res, {
      published,
      version: published.version,
      state: getScopeConfig(type, id, namespace, { includeDraft: true }),
      history: listHistory(type, id, namespace),
    });
  };

  const discardStudio = (req, res) => {
    const { type, id } = studioScope(req, { write: true });
    const namespace = namespaceOf(req);
    const entry = discardDraft(type, id, namespace);
    const stack = stackFor(stackKey(type, id, namespace));
    stack.undo.length = 0;
    stack.redo.length = 0;
    send(res, { discarded: true, entry, state: getScopeConfig(type, id, namespace, { includeDraft: true }) });
  };

  const restoreStudio = (req, res) => {
    const { type, id } = studioScope(req, { write: true });
    const namespace = namespaceOf(req);
    const published = restoreDefaults(type, id, namespace, req.user);
    const stack = stackFor(stackKey(type, id, namespace));
    stack.undo.length = 0;
    stack.redo.length = 0;
    log(req, 'settings', `Restored the default ${namespace} customization (${type})`);
    send(res, { restored: true, published, state: getScopeConfig(type, id, namespace, { includeDraft: true }) });
  };

  const rollbackStudio = (req, res) => {
    const { type, id } = studioScope(req, { write: true });
    const namespace = namespaceOf(req);
    let historyId = req.body?.historyId ?? req.body?.versionId;
    if (historyId === undefined || historyId === null) {
      const version = Number(req.body?.version);
      if (Number.isSafeInteger(version)) {
        const match = listHistory(type, id, namespace, 50).find((entry) => entry.version === version);
        if (!match) throw new UserError('That version is no longer in the history.');
        historyId = match.id;
      }
    }
    const published = rollbackToHistory(type, id, namespace, historyId, req.user);
    log(req, 'settings', `Rolled back the ${namespace} customization (${type})`);
    send(res, {
      published,
      version: published.version,
      state: getScopeConfig(type, id, namespace, { includeDraft: true }),
      history: listHistory(type, id, namespace),
    });
  };

  const stepStudio = (direction) => (req, res) => {
    const { type, id } = studioScope(req, { write: true });
    const namespace = namespaceOf(req);
    const stack = stackFor(stackKey(type, id, namespace));
    const from = direction === 'undo' ? stack.undo : stack.redo;
    const to = direction === 'undo' ? stack.redo : stack.undo;
    if (!from.length) throw new UserError(direction === 'undo' ? 'There is nothing to undo.' : 'There is nothing to redo.');
    const next = from.pop();
    const current = currentValue(type, id, namespace);
    to.push(current);
    if (to.length > STACK_LIMIT) to.shift();
    saveDraft(type, id, namespace, next, req.user);
    send(res, { data: next, ...stackState(stack), state: getScopeConfig(type, id, namespace, { includeDraft: true }) });
  };

  const exportStudio = (req, res) => {
    const { type, id } = studioScope(req, { write: false });
    const namespace = namespaceOf(req);
    const format = pickFormat(req.query.format);
    const entry = getScopeConfig(type, id, namespace, { includeDraft: true });
    const merged = entry.hasDraft ? deepMerge(entry.published ?? {}, entry.draft ?? {}) : (entry.published ?? {});

    if (namespace === THEME_NAMESPACE) {
      const content = withThemeErrors(() => exportTheme(readThemeConfig(merged), format));
      res
        .set({
          'Content-Type': format === 'yaml' ? 'text/yaml; charset=utf-8' : 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        })
        .send(content);
      return;
    }
    if (format === 'yaml') throw new UserError('YAML export is only available for themes. Choose JSON.');
    const bundle = exportCustomizationBundle({ scopeType: type, scopeId: id, namespaces: [namespace] });
    res
      .set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      .send(`${JSON.stringify(bundle, null, 2)}\n`);
  };

  const importStudio = (req, res) => {
    const { type, id } = studioScope(req, { write: true });
    const body = req.body ?? {};
    const namespace = namespaceOf(req);
    const dryRun = body.dryRun === true;
    const format = text(body.format, 10).toLowerCase() || 'auto';

    // A full bundle goes through the store's own checks, which cover the scope kind and version.
    const bundle = isObject(body.bundle) ? body.bundle : null;
    if (bundle) {
      const result = validateAndImportBundle(bundle, { scopeType: type, scopeId: id, actor: req.user, dryRun });
      if (!dryRun) log(req, 'import', `Imported a customization bundle (${type})`);
      send(res, { imported: result.imported ?? [], skipped: result.skipped ?? [], dryRun, result });
      return;
    }

    const rawText = typeof body.text === 'string' ? body.text.slice(0, MAX_BODY_TEXT) : '';
    let parsed = isObject(body.data) ? body.data : null;
    if (!parsed) {
      if (!rawText) throw new UserError('Paste the settings to import first.');
      if (namespace === THEME_NAMESPACE) {
        parsed = withThemeErrors(() => importTheme(rawText, format === 'auto' ? 'auto' : format));
      } else if (format === 'yaml') {
        throw new UserError('YAML import is only available for themes. Paste JSON instead.');
      } else {
        try {
          parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
        } catch (error) {
          throw new UserError(`That file is not valid JSON: ${error.message}`);
        }
      }
    }
    if (!isObject(parsed)) throw new UserError('That file does not contain settings to import.');

    const data = namespace === THEME_NAMESPACE ? withThemeErrors(() => validateThemeConfig(parsed)) : parsed;
    if (sameJson(currentValue(type, id, namespace), data)) {
      send(res, { imported: [], skipped: [namespace], unchanged: true, dryRun });
      return;
    }
    if (!dryRun) {
      saveDraft(type, id, namespace, data, req.user);
      log(req, 'import', `Imported the ${namespace} customization (${type})`);
    }
    send(res, {
      imported: [namespace],
      skipped: [],
      dryRun,
      state: getScopeConfig(type, id, namespace, { includeDraft: true }),
    });
  };

  // ---- Studio registrations -----------------------------------------------------------------

  for (const path of ['', '/state', '/config']) {
    guild('get', `/studio${path}`, requireView('studio'), sendStudioState);
    bot('get', path, sendStudioState);
  }
  for (const verb of ['post', 'put']) {
    guild(verb, '/studio/draft', requireEdit('studio'), saveStudioDraft);
    bot(verb, '/draft', saveStudioDraft);
  }
  guild('delete', '/studio/draft', requireEdit('studio'), discardStudio);
  bot('delete', '/draft', discardStudio);

  guild('post', '/studio/publish', requireEdit('studio'), publishStudio);
  guild('post', '/studio/discard', requireEdit('studio'), discardStudio);
  guild('post', '/studio/restore', requireEdit('studio'), restoreStudio);
  guild('post', '/studio/defaults', requireEdit('studio'), restoreStudio);
  guild('post', '/studio/rollback', requireEdit('studio'), rollbackStudio);
  guild('post', '/studio/undo', requireEdit('studio'), stepStudio('undo'));
  guild('post', '/studio/redo', requireEdit('studio'), stepStudio('redo'));
  guild('get', '/studio/export', requireView('studio'), exportStudio);
  guild('post', '/studio/import', requireEdit('studio'), importStudio);

  bot('post', '/publish', publishStudio);
  bot('post', '/discard', discardStudio);
  bot('post', '/restore', restoreStudio);
  bot('post', '/defaults', restoreStudio);
  bot('post', '/rollback', rollbackStudio);
  bot('post', '/undo', stepStudio('undo'));
  bot('post', '/redo', stepStudio('redo'));
  bot('get', '/export', exportStudio);
  bot('post', '/import', importStudio);

  guild('get', '/studio/history', requireView('studio'), (req, res) => {
    const { type, id } = studioScope(req, { write: false });
    const namespace = namespaceOf(req);
    const stack = stackFor(stackKey(type, id, namespace));
    send(res, { history: listHistory(type, id, namespace), ...stackState(stack) });
  });
  bot('get', '/history', (req, res) => {
    const namespace = namespaceOf(req);
    send(res, { history: listHistory('global', null, namespace), canUndo: false, canRedo: false });
  });

  // ---- Themes: built-in presets plus the saved custom themes for this scope -------------------

  const sendThemes = (req, res) => {
    const { type, id } = studioScope(req, { write: false });
    send(res, { presets: listThemePresets(), builtin: THEME_PRESETS, custom: listCustomThemes(type, id) });
  };
  const saveTheme = (req, res) => {
    const { type, id } = studioScope(req, { write: true });
    const body = req.body ?? {};
    const tokens = body.tokens ?? body.config ?? body.theme ?? {};
    const themeData = {
      id: body.id,
      name: text(body.name, MAX_NAME),
      description: text(body.description, 300),
      basePreset: text(body.basePreset, MAX_NAME) || DEFAULT_THEME_ID,
      tokens,
    };
    if (!themeData.name) throw new UserError('Give the custom theme a name.');
    withThemeErrors(() => validateThemeConfig(isObject(tokens) ? tokens : {}));
    const saved = saveCustomTheme(type, id, themeData, req.user);
    log(req, 'settings', `Saved the custom theme "${saved.name}"`);
    send(res, { theme: saved, custom: listCustomThemes(type, id) });
  };
  const deleteTheme = (req, res) => {
    const { type, id } = studioScope(req, { write: true });
    deleteCustomTheme(type, id, req.params.id);
    log(req, 'settings', `Deleted the custom theme #${text(req.params.id, 20)}`);
    send(res, { deleted: true, custom: listCustomThemes(type, id) });
  };
  const getTheme = (req, res) => {
    const { type, id } = studioScope(req, { write: false });
    const key = text(req.params.id, MAX_NAME);
    const custom = listCustomThemes(type, id).find((entry) => String(entry.id) === key);
    if (custom) return send(res, { theme: custom });
    const preset = getThemePreset(key);
    if (preset) return send(res, { theme: preset, preset: true });
    return notFound(res, 'theme');
  };

  guild('get', '/studio/themes', requireView('studio'), sendThemes);
  guild('get', '/studio/themes/presets', requireView('studio'), sendThemes);
  guild('get', '/studio/presets', requireView('studio'), sendThemes);
  guild('post', '/studio/themes', requireEdit('studio'), saveTheme);
  guild('put', '/studio/themes', requireEdit('studio'), saveTheme);
  guild('post', '/studio/themes/presets', requireEdit('studio'), saveTheme);
  guild('put', '/studio/themes/presets', requireEdit('studio'), saveTheme);
  guild('post', '/studio/presets', requireEdit('studio'), saveTheme);
  guild('put', '/studio/presets', requireEdit('studio'), saveTheme);
  guild('get', '/studio/themes/:id', requireView('studio'), getTheme);
  guild('delete', '/studio/themes/presets/:id', requireEdit('studio'), deleteTheme);
  guild('delete', '/studio/themes/:id', requireEdit('studio'), deleteTheme);
  guild('delete', '/studio/presets/:id', requireEdit('studio'), deleteTheme);
  bot('get', '/themes', sendThemes);
  bot('post', '/themes', saveTheme);
  bot('put', '/themes', saveTheme);
  bot('post', '/themes/presets', saveTheme);
  bot('get', '/themes/:id', getTheme);
  bot('delete', '/themes/presets/:id', deleteTheme);
  bot('delete', '/themes/:id', deleteTheme);

  // ---- White-label branding, bot profile and domain ------------------------------------------
  // Branding is bot-wide by nature, so every write is owner-only even from a server page.

  const sendBranding = (req, res) => {
    send(res, {
      branding: getBrandingConfig(),
      slots: ASSET_SLOTS,
      bot: req.isOwner ? getBotBrandingConfig() : null,
      domain: req.isOwner ? getDomainConfig() : null,
    });
  };
  const saveBranding = (req, res) => {
    const body = isObject(req.body?.branding) ? req.body.branding : (req.body ?? {});
    const draft = body.draft === true;
    const patch = { ...body };
    delete patch.draft;
    const branding = saveBrandingConfig(patch, req.user, { draft });
    log(req, 'settings', draft ? 'Saved a branding draft' : 'Saved the dashboard branding');
    send(res, { branding });
  };
  const uploadAsset = (req, res) => {
    const slot = text(req.params.slot, 30);
    if (!ASSET_SLOTS.includes(slot)) throw new UserError(`Unknown branding image. Use one of: ${ASSET_SLOTS.join(', ')}.`);
    const asset = saveBrandingAsset(slot, {
      dataUrl: typeof req.body?.dataUrl === 'string' ? req.body.dataUrl : '',
      filename: text(req.body?.filename, 200) || undefined,
    });
    log(req, 'settings', `Uploaded the branding image "${slot}"`);
    send(res, { asset, url: asset.url, branding: getBrandingConfig() });
  };
  const removeAsset = (req, res) => {
    const slot = text(req.params.slot, 30);
    if (!ASSET_SLOTS.includes(slot)) throw new UserError(`Unknown branding image. Use one of: ${ASSET_SLOTS.join(', ')}.`);
    const removed = deleteBrandingAsset(slot);
    log(req, 'settings', `Removed the branding image "${slot}"`);
    send(res, { removed, branding: getBrandingConfig() });
  };
  const saveBotBranding = async (req, res) => {
    const body = req.body ?? {};
    const bot = saveBotBrandingConfig(isObject(body.bot) ? body.bot : body);
    if (client && body.applyToDiscord !== false) {
      const applied = await applyDiscordBotProfile(client, {
        username: bot.username,
        avatarDataUrl: typeof body.avatarDataUrl === 'string' ? body.avatarDataUrl : '',
        description: bot.description,
      }).catch(() => null);
      try {
        startPresenceRotator(client);
      } catch {
        // The profile is saved either way; Discord may simply refuse a status change.
      }
      send(res, { bot, applied });
      return;
    }
    send(res, { bot });
  };
  const sendDomain = (req, res) => send(res, { domain: getDomainConfig(), diagnostic: diagnoseDomainConfig() });
  const saveDomain = (req, res) => {
    const domain = saveDomainConfig(isObject(req.body?.domain) ? req.body.domain : (req.body ?? {}));
    log(req, 'settings', 'Saved the dashboard domain settings');
    send(res, { domain, diagnostic: diagnoseDomainConfig() });
  };
  const diagnoseDomain = (req, res) => send(res, { diagnostic: diagnoseDomainConfig() });

  guild('get', '/studio/branding', requireView('studio'), sendBranding);
  guild('put', '/studio/branding', requireOwner, saveBranding);
  guild('post', '/studio/branding', requireOwner, saveBranding);
  guild('post', '/studio/branding/asset/:slot', requireOwner, uploadAsset);
  guild('put', '/studio/branding/asset/:slot', requireOwner, uploadAsset);
  guild('delete', '/studio/branding/asset/:slot', requireOwner, removeAsset);
  guild('post', '/studio/branding/asset/:slot/remove', requireOwner, removeAsset);
  guild('get', '/studio/branding/bot', requireOwner, (req, res) => send(res, { bot: getBotBrandingConfig() }));
  guild('put', '/studio/branding/bot', requireOwner, saveBotBranding);
  guild('post', '/studio/branding/bot', requireOwner, saveBotBranding);
  guild('get', '/studio/bot', requireOwner, (req, res) => send(res, { bot: getBotBrandingConfig() }));
  guild('put', '/studio/bot', requireOwner, saveBotBranding);
  guild('get', '/studio/domain', requireOwner, sendDomain);
  guild('put', '/studio/domain', requireOwner, saveDomain);
  guild('post', '/studio/domain', requireOwner, saveDomain);
  guild('post', '/studio/domain/diagnose', requireOwner, diagnoseDomain);
  guild('post', '/studio/domain/check', requireOwner, diagnoseDomain);

  bot('get', '/branding', sendBranding);
  bot('put', '/branding', saveBranding);
  bot('post', '/branding', saveBranding);
  bot('post', '/branding/asset/:slot', uploadAsset);
  bot('put', '/branding/asset/:slot', uploadAsset);
  bot('delete', '/branding/asset/:slot', removeAsset);
  bot('get', '/branding/bot', (req, res) => send(res, { bot: getBotBrandingConfig() }));
  bot('put', '/branding/bot', saveBotBranding);
  bot('get', '/domain', sendDomain);
  bot('put', '/domain', saveDomain);
  bot('post', '/domain/diagnose', diagnoseDomain);

  // ---- Layout, navigation and the 19 widgets -------------------------------------------------

  const sendNavigation = (req, res) => {
    const navigation = getNavigationConfig(req.guild.id, req.user?.id ?? null);
    send(res, { navigation, mode: navigation.layoutMode, landing: navigation.defaultLandingPage });
  };
  const saveNavigation = (req, res) => {
    const { type, id } = layoutScope(req, { write: true });
    const body = req.body ?? {};
    const incoming = isObject(body.navigation) ? body.navigation : body;
    // The Layout page names these `mode` and `landing`; the engine names them in full.
    const config = {
      ...incoming,
      layoutMode: incoming.layoutMode ?? incoming.mode,
      defaultLandingPage: incoming.defaultLandingPage ?? incoming.landing,
    };
    delete config.scope;
    delete config.scopeId;
    delete config.roleId;
    const saved = saveNavigationConfig(type, id, config, req.user);
    log(req, 'settings', `Updated the dashboard navigation (${type})`);
    send(res, {
      navigation: getNavigationConfig(req.guild.id, req.user?.id ?? null),
      scope: saved.scope,
      updatedAt: saved.updatedAt,
    });
  };

  for (const base of ['/platform/navigation', '/layout/navigation']) {
    guild('get', base, requireView('layout'), sendNavigation);
    guild('put', base, requireEdit('layout'), saveNavigation);
  }

  const sendWidgetLayout = (req, res) => {
    const { type } = layoutScope(req, { write: false });
    const raw = { ...(req.query ?? {}), ...(isObject(req.body) ? req.body : {}) };
    const roleId = type === 'role' ? text(raw.roleId ?? raw.scopeId, 32) : null;
    const layout = getWidgetLayout({ guildId: req.guild.id, userId: req.user?.id ?? null, roleId });
    send(res, {
      layout: { columns: layout.columns, items: layout.items, widgets: layout.items },
      source: layout.source,
      registry: WIDGET_REGISTRY,
      defaults: DEFAULT_WIDGET_LAYOUT,
    });
  };

  const saveWidgetLayoutHandler = (req, res) => {
    const { type, id } = layoutScope(req, { write: true });
    const body = req.body ?? {};
    const layout = isObject(body.layout) ? body.layout : body;
    const list = Array.isArray(layout.items) ? layout.items : Array.isArray(layout.widgets) ? layout.widgets : null;
    if (!list) throw new UserError('Send the widget layout as a list of widgets.');
    if (list.length > 60) throw new UserError('That layout has too many widgets.');
    const items = list.map((raw) => {
      if (!isObject(raw)) throw new UserError('Every widget must be an object.');
      const item = { ...raw };
      // The Layout page calls the width `cols`; the engine calls it `w`.
      if (item.w === undefined && item.cols !== undefined) item.w = item.cols;
      if (item.h === undefined) item.h = 1;
      delete item.cols;
      return item;
    });
    const saved = saveWidgetLayout(type, id, { columns: layout.columns, items }, req.user);
    log(req, 'settings', `Saved the widget layout (${type})`);
    send(res, { layout: { columns: saved.columns, items: saved.items, widgets: saved.items }, scope: saved.scope });
  };

  for (const base of ['/platform/widgets/layout', '/layout/widgets']) {
    guild('get', base, requireView('overview'), sendWidgetLayout);
    guild('put', base, requireView('overview'), saveWidgetLayoutHandler);
  }
  guild('post', '/layout/widgets/reset', requireEdit('layout'), (req, res) => {
    const { type, id } = layoutScope(req, { write: true });
    const saved = saveWidgetLayout(
      type,
      id,
      { columns: DEFAULT_WIDGET_LAYOUT.columns, items: DEFAULT_WIDGET_LAYOUT.items },
      req.user,
    );
    log(req, 'settings', `Reset the widget layout (${type})`);
    send(res, { layout: { columns: saved.columns, items: saved.items, widgets: saved.items } });
  });

  // Live widget data. getWidgetsData answers `denied` for a widget the caller may not see; those
  // entries are dropped here so the response never even names them.
  const sendWidgetData = (req, res) => {
    const requested = text(req.query.types, 400);
    const types = requested
      ? requested
          .split(',')
          .map((entry) => text(entry, 40))
          .filter(Boolean)
          .slice(0, 40)
      : null;
    const result = getWidgetsData(client ?? null, req.guild, req.member, req.access, req.isOwner, types);
    const data = {};
    for (const [key, value] of Object.entries(result ?? {})) {
      if (isObject(value) && value.denied === true) continue;
      data[key] = value;
    }
    send(res, { data, generatedAt: Date.now(), registry: WIDGET_REGISTRY.map((widget) => widget.id) });
  };
  for (const base of ['/platform/widgets/data', '/widgets/data']) {
    guild('get', base, requireView('overview'), sendWidgetData);
  }

  // ---- Universal Response Editor -------------------------------------------------------------

  guild('get', '/responses', requireView('responses'), (req, res) => {
    send(res, { templates: listAllResponseTemplates(req.guild.id) });
  });

  // Registered before /responses/:key so the literal paths win.
  guild('get', '/responses/export', requireView('responses'), (req, res) => {
    const format = pickFormat(req.query.format);
    const keys = text(req.query.keys, 500);
    const body = exportResponseTemplates(req.guild.id, {
      format,
      keys: keys ? keys.split(',').map((key) => text(key, 120)).filter(Boolean) : null,
    });
    res
      .set({
        'Content-Type': format === 'yaml' ? 'text/yaml; charset=utf-8' : 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(body);
  });

  guild('post', '/responses/import', requireEdit('responses'), (req, res) => {
    const body = req.body ?? {};
    const rawText =
      typeof body.text === 'string'
        ? body.text.slice(0, MAX_BODY_TEXT)
        : isObject(body.data) || Array.isArray(body.data)
          ? JSON.stringify(body.data)
          : '';
    const result = importResponseTemplates(req.guild.id, rawText, {
      format: text(body.format, 10) || 'auto',
      dryRun: body.dryRun === true,
    });
    if (body.dryRun !== true && result.applied) {
      log(req, 'import', `Imported ${result.applied} response template${result.applied === 1 ? '' : 's'}`);
    }
    send(res, { result, templates: listAllResponseTemplates(req.guild.id) });
  });

  guild('get', '/responses/:key', requireView('responses'), (req, res) => {
    const key = text(req.params.key, 120);
    send(res, { template: getResponseTemplate(req.guild.id, key), placeholders: getPlaceholdersForKey(key) });
  });

  guild('put', '/responses/:key', requireEdit('responses'), (req, res) => {
    const key = text(req.params.key, 120);
    const body = req.body ?? {};
    // Strict: a placeholder this message cannot use is refused, never silently dropped.
    const saved = saveResponseTemplate(req.guild.id, key, {
      enabled: body.enabled === undefined ? true : body.enabled === true,
      template: body.template ?? body,
      webhook: body.webhook ?? undefined,
      strict: body.strict !== false,
    });
    log(req, 'settings', `Updated the response template "${key}"`);
    send(res, { template: saved });
  });

  guild('post', '/responses/:key/reset', requireEdit('responses'), (req, res) => {
    const key = text(req.params.key, 120);
    const template = resetResponseTemplate(req.guild.id, key);
    log(req, 'settings', `Reset the response template "${key}"`);
    send(res, { template });
  });

  // Preview validates a draft without saving it, and renders what is currently saved so the editor can
  // compare. Placeholder problems come back as data, not as a failed request.
  guild('post', '/responses/:key/preview', requireView('responses'), (req, res) => {
    const key = text(req.params.key, 120);
    const body = req.body ?? {};
    const draft = body.template !== undefined ? normalizeTemplate(body.template) : null;
    const validation = draft ? validatePlaceholders(key, draft) : null;
    const vars = {
      ...sampleResponseVars(key, { guild: req.guild, member: req.member }),
      ...(isObject(body.vars) ? body.vars : {}),
    };
    let rendered = null;
    try {
      rendered = renderResponseTemplate(req.guild.id, key, vars, {
        tone: text(body.tone, 20) || 'primary',
        useDefault: true,
      });
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
    }
    send(res, { validation, template: draft, rendered, vars, saved: getResponseTemplate(req.guild.id, key) });
  });

  guild('post', '/responses/:key/test', requireEdit('responses'), async (req, res) => {
    const key = text(req.params.key, 120);
    const channelId = text(req.body?.channelId, 32);
    if (!ID_RE.test(channelId)) throw new UserError('Pick a channel to send the test message in.');
    const channel = req.guild.channels.cache.get(channelId);
    if (!channel) throw new UserError('That channel is not in this server.');
    const sent = await sendTestResponse(req.guild, channelId, key, {
      templateOverride: req.body?.template,
      webhookId: text(req.body?.webhookId, 32) || null,
      member: req.member,
    });
    log(req, 'settings', `Sent a test of the response template "${key}" to #${channel.name}`);
    send(res, { sent });
  });

  // ---- Module Studio and Command Builder v2 --------------------------------------------------

  guild('get', '/modules/studio', requireView('modulestudio'), (req, res) => {
    send(res, {
      modules: getModuleCatalog(req.guild.id),
      health: getAllModuleHealth(),
      tasks: listActiveTasks(),
      commands: listCommandConfigs(req.guild.id, client?.commands),
      settings: { modules: getGuild(req.guild.id).modules },
    });
  });

  guild('post', '/modules/studio/:id/toggle', requireEdit('modulestudio'), (req, res) => {
    const id = text(req.params.id, 60);
    const meta = getModuleMeta(id);
    if (!meta) throw new UserError('That module does not exist.');
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') throw new UserError('Say whether the module should be on or off.');
    if (!Object.hasOwn(MODULES, id)) throw new UserError(`${meta.label} cannot be switched on or off per server yet.`);

    const impact = checkDependencyImpact(req.guild.id, id, enabled);
    if (impact.blocked) throw new UserError(impact.warnings[0] ?? `${meta.label} cannot be switched off.`);
    if (impact.requiresConfirmation && req.body?.confirm !== true) {
      send(res, { needsConfirm: true, impact, enabled: !enabled });
      return;
    }
    patchGuild(req.guild.id, { modules: { [id]: enabled } });
    log(req, 'settings', `${enabled ? 'Enabled' : 'Disabled'} the ${meta.label} module`);
    send(res, { enabled, impact, module: getModuleCatalog(req.guild.id).find((entry) => entry.id === id) ?? null });
  });

  guild('get', '/modules/commands', requireView('modulestudio'), (req, res) => {
    send(res, { commands: listCommandConfigs(req.guild.id, client?.commands) });
  });
  guild('put', '/modules/commands/:name', requireEdit('modulestudio'), (req, res) => {
    const name = text(req.params.name, 40);
    const command = saveCommandConfig(req.guild.id, name, req.body ?? {});
    log(req, 'settings', `Updated the /${name} command settings`);
    send(res, { command });
  });
  guild('delete', '/modules/commands/:name', requireEdit('modulestudio'), (req, res) => {
    const name = text(req.params.name, 40);
    resetCommandConfig(req.guild.id, name);
    log(req, 'settings', `Reset the /${name} command settings`);
    send(res, { command: getCommandConfig(req.guild.id, name) });
  });
  guild('post', '/modules/commands/:name/reset', requireEdit('modulestudio'), (req, res) => {
    const name = text(req.params.name, 40);
    resetCommandConfig(req.guild.id, name);
    log(req, 'settings', `Reset the /${name} command settings`);
    send(res, { command: getCommandConfig(req.guild.id, name) });
  });

  // One module, or every module when `moduleId` is left out.
  const moduleBundle = (guildId, moduleId) => {
    if (moduleId) {
      if (!getModuleMeta(moduleId)) throw new UserError('That module does not exist.');
      return exportModuleConfig(guildId, moduleId);
    }
    const modules = {};
    for (const meta of getModuleCatalog(guildId)) modules[meta.id] = exportModuleConfig(guildId, meta.id);
    return { format: 'melon-module-studio', version: 1, exportedAt: new Date().toISOString(), modules };
  };

  guild('get', '/modules/export', requireView('modulestudio'), (req, res) => {
    const moduleId = text(req.query.moduleId, 60);
    send(res, { bundle: moduleBundle(req.guild.id, moduleId), moduleId: moduleId || null });
  });

  guild('post', '/modules/import', requireEdit('modulestudio'), (req, res) => {
    const body = req.body ?? {};
    const bundle = isObject(body.bundle) ? body.bundle : body;
    const dryRun = body.dryRun === true;
    const results = [];
    if (isObject(bundle.modules)) {
      for (const [moduleId, entry] of Object.entries(bundle.modules)) {
        if (!getModuleMeta(moduleId)) {
          results.push({ moduleId, ok: false, error: 'That module does not exist.' });
          continue;
        }
        try {
          results.push({ moduleId, ok: true, result: importModuleConfig(req.guild.id, moduleId, entry, { dryRun }) });
        } catch (error) {
          results.push({ moduleId, ok: false, error: error.message });
        }
      }
    } else {
      const moduleId = text(body.moduleId ?? bundle.moduleId, 60);
      if (!moduleId) throw new UserError('Say which module this file belongs to.');
      results.push({ moduleId, ok: true, result: importModuleConfig(req.guild.id, moduleId, bundle, { dryRun }) });
    }
    if (!dryRun) log(req, 'import', `Imported settings for ${results.filter((entry) => entry.ok).length} module(s)`);
    send(res, { dryRun, results, modules: getModuleCatalog(req.guild.id) });
  });

  guild('post', '/modules/reset', requireEdit('modulestudio'), (req, res) => {
    const moduleId = text(req.body?.moduleId, 60);
    const results = [];
    if (moduleId) {
      if (!getModuleMeta(moduleId)) throw new UserError('That module does not exist.');
      results.push(restoreModuleDefaults(req.guild.id, moduleId));
    } else {
      for (const meta of getModuleCatalog(req.guild.id)) {
        try {
          results.push(restoreModuleDefaults(req.guild.id, meta.id));
        } catch (error) {
          results.push({ moduleId: meta.id, ok: false, error: error.message });
        }
      }
    }
    log(req, 'settings', moduleId ? `Restored the ${moduleId} module defaults` : 'Restored every module default');
    send(res, { results, modules: getModuleCatalog(req.guild.id) });
  });

  // Custom commands. Any role the command hands out is checked against the role hierarchy first, so an
  // editor can never grant a role at or above their own, or one carrying Administrator.
  const checkCommandRoles = (req, input) => {
    const actions = Array.isArray(input?.actions) ? input.actions : [];
    for (const action of actions) {
      if (!isObject(action)) continue;
      if (action.type !== 'add_role' && action.type !== 'remove_role') continue;
      const roleId = text(action.roleId, 32);
      if (!ID_RE.test(roleId)) continue;
      const role = req.guild.roles.cache.get(roleId);
      if (!role) throw new UserError('One of the command actions names a role that is not in this server.');
      const problem = givenRoleProblem(role, req.member);
      if (problem) throw new UserError(problem);
    }
  };
  const commandOptions = (req) => ({
    builtInCommands: client?.commands ?? null,
    guild: req.guild,
    actorMember: req.member,
  });

  guild('get', '/custom-commands-v2', requireView('commandbuilder'), (req, res) => {
    send(res, {
      commands: listCustomCommandsV2(req.guild.id),
      argTypes: ARG_TYPES,
      actionTypes: ACTION_TYPES,
    });
  });
  guild('get', '/custom-commands-v2/:id', requireView('commandbuilder'), (req, res) => {
    const command = getCustomCommandV2(req.guild.id, req.params.id);
    if (!command) return notFound(res, 'custom command');
    return send(res, { command });
  });
  guild('post', '/custom-commands-v2', requireEdit('commandbuilder'), (req, res) => {
    const body = req.body ?? {};
    checkCommandRoles(req, body);
    const command = saveCustomCommandV2(req.guild.id, body, commandOptions(req));
    log(req, 'settings', `Created the custom command /${command.name}`);
    send(res, { command, commands: listCustomCommandsV2(req.guild.id) });
  });
  guild('put', '/custom-commands-v2/:id', requireEdit('commandbuilder'), (req, res) => {
    const existing = getCustomCommandV2(req.guild.id, req.params.id);
    if (!existing) return notFound(res, 'custom command');
    const body = req.body ?? {};
    checkCommandRoles(req, body);
    const command = saveCustomCommandV2(
      req.guild.id,
      { ...body, id: existing.id },
      { ...commandOptions(req), id: existing.id },
    );
    log(req, 'settings', `Updated the custom command /${command.name}`);
    return send(res, { command, commands: listCustomCommandsV2(req.guild.id) });
  });
  guild('delete', '/custom-commands-v2/:id', requireEdit('commandbuilder'), (req, res) => {
    const existing = getCustomCommandV2(req.guild.id, req.params.id);
    if (!existing) return notFound(res, 'custom command');
    deleteCustomCommandV2(req.guild.id, existing.id);
    log(req, 'settings', `Deleted the custom command /${existing.name}`);
    send(res, { deleted: true, commands: listCustomCommandsV2(req.guild.id) });
  });

  // ---- Staff Accountability ------------------------------------------------------------------

  const rangeOf = (source) => ({
    range: text(source.range, 20) || '30d',
    from: source.from ?? null,
    to: source.to ?? null,
  });

  // The raw activity feed. accountability.js records these rows but has no public list export, so the
  // read is one parameterised SELECT over its own table, mapped to the same camelCase shape its other
  // rows use.
  guild('get', '/accountability/actions', requireView('accountability'), (req, res) => {
    const bounds = resolveRange(rangeOf(req.query).range, req.query.from, req.query.to);
    const limit = clampInt(req.query.limit, 1, 200, 50);
    const offset = clampInt(req.query.offset, 0, 1_000_000, 0);
    const where = ['guild_id = ?', 'created_at >= ?', 'created_at <= ?'];
    const params = [req.guild.id, bounds.from, bounds.to];
    const staffId = text(req.query.staffId ?? req.query.userId, 32);
    if (ID_RE.test(staffId)) {
      where.push('actor_id = ?');
      params.push(staffId);
    }
    const action = text(req.query.action, 40);
    if (STAFF_ACTIONS.includes(action)) {
      where.push('action = ?');
      params.push(action);
    }
    const source = text(req.query.source, 20);
    if (SOURCES.includes(source)) {
      where.push('source = ?');
      params.push(source);
    }
    const clause = where.join(' AND ');
    const total = Number(sql(`SELECT COUNT(*) AS count FROM staff_activity WHERE ${clause}`).get(...params)?.count ?? 0);
    const rows = sql(`SELECT * FROM staff_activity WHERE ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset)
      .map((row) => {
        let details = null;
        try {
          details = row.details_json ? JSON.parse(row.details_json) : null;
        } catch {
          details = null;
        }
        return {
          id: Number(row.id),
          guildId: row.guild_id,
          actorId: row.actor_id,
          actorName: row.actor_name,
          action: row.action,
          source: row.source,
          targetId: row.target_id ?? null,
          targetName: row.target_name ?? null,
          details,
          createdAt: Number(row.created_at),
        };
      });
    send(res, {
      actions: rows,
      total,
      limit,
      offset,
      range: bounds,
      labels: STAFF_ACTION_LABELS,
      actionsAvailable: STAFF_ACTIONS,
    });
  });

  guild('get', '/accountability/staff', requireView('accountability'), async (req, res) => {
    const bounds = rangeOf(req.query);
    const directory = await listStaffDirectory(req.guild, bounds);
    send(res, { ...directory, range: bounds, labels: STAFF_ACTION_LABELS });
  });

  guild('get', '/accountability/staff/:userId', requireView('accountability'), async (req, res) => {
    const userId = text(req.params.userId, 32);
    if (!ID_RE.test(userId)) throw new UserError('That member ID is not valid.');
    const bounds = rangeOf(req.query);
    const profile = await getStaffProfile(req.guild, userId, bounds);
    if (!profile) return notFound(res, 'staff member');
    return send(res, { profile, notes: listStaffMgmtNotes(req.guild.id, userId, { limit: 50 }), range: bounds });
  });

  guild('post', '/accountability/staff/:userId/notes', requireEdit('accountability'), (req, res) => {
    const userId = text(req.params.userId, 32);
    if (!ID_RE.test(userId)) throw new UserError('That member ID is not valid.');
    const note = addStaffMgmtNote(req.guild.id, userId, req.user, req.body?.note);
    log(req, 'settings', `Added a staff note for ${userId}`);
    send(res, { note, notes: listStaffMgmtNotes(req.guild.id, userId, { limit: 50 }) }, 201);
  });

  guild('delete', '/accountability/staff/:userId/notes/:noteId', requireEdit('accountability'), (req, res) => {
    const removed = deleteStaffMgmtNote(req.guild.id, req.params.noteId);
    if (!removed) return notFound(res, 'staff note');
    log(req, 'settings', `Deleted the staff note #${text(req.params.noteId, 20)}`);
    return send(res, { deleted: true });
  });

  guild('get', '/accountability/rules', requireView('accountability'), (req, res) => {
    const config = getAccountabilityConfig(req.guild.id);
    send(res, { config, rules: config.rules, definitions: RULE_DEFINITIONS });
  });

  guild('put', '/accountability/rules', requireEdit('accountability'), (req, res) => {
    const config = saveAccountabilityConfig(req.guild.id, req.body ?? {});
    log(req, 'settings', 'Updated the staff accountability rules');
    send(res, { config, rules: config.rules });
  });

  guild('get', '/accountability/reviews', requireView('accountability'), (req, res) => {
    const listed = listAccountabilityCases(req.guild.id, {
      status: text(req.query.status, 20) || 'all',
      severity: text(req.query.severity, 20) || 'all',
      staffId: text(req.query.staffId ?? req.query.userId, 32) || null,
      limit: clampInt(req.query.limit, 1, 100, 25),
      offset: clampInt(req.query.offset, 0, 1_000_000, 0),
    });
    send(res, { ...listed, caseActions: CASE_ACTIONS });
  });

  guild('post', '/accountability/reviews/:id/resolve', requireEdit('accountability'), (req, res) => {
    const action = text(req.body?.action, 30) || 'resolve';
    if (!CASE_ACTIONS.includes(action)) throw new UserError(`Unknown review action "${action}".`);
    const updated = actOnAccountabilityCase(req.guild.id, req.params.id, req.user, {
      action,
      note: text(req.body?.note ?? req.body?.reason, 2000) || null,
      assigneeId: text(req.body?.assigneeId, 32) || null,
      assigneeName: text(req.body?.assigneeName, 100) || null,
    });
    if (!updated) return notFound(res, 'review');
    log(req, 'settings', `Recorded "${action}" on the accountability review #${text(req.params.id, 20)}`);
    return send(res, { case: updated });
  });

  guild('get', '/accountability/export', requireView('accountability'), async (req, res) => {
    const format = text(req.query.format, 10).toLowerCase() === 'csv' ? 'csv' : 'json';
    const bounds = rangeOf(req.query);
    const report = await exportAccountabilityReport(req.guild, { ...bounds, format });
    res.set({
      'Content-Type': report?.mimeType ?? (format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8'),
      'Content-Disposition': `attachment; filename="${fileId(report?.filename ?? `accountability-report.${format}`)}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (format === 'csv') return res.send(String(report?.data ?? ''));
    return res.send(`${JSON.stringify(report?.data ?? {}, null, 2)}\n`);
  });

  // ---- Granular Permissions (managers only) --------------------------------------------------

  guild('get', '/permissions/granular', requireManager, (req, res) => {
    send(res, {
      roles: listGranularRoles(req.guild.id),
      presets: ROLE_PRESETS,
      actions: ACTION_PERMISSIONS,
      actionGroups: ACTION_GROUPS,
      actionKeys: GUILD_ACTION_KEYS,
      pageKeys: GRANULAR_PAGE_KEYS,
    });
  });

  guild('put', '/permissions/granular', requireManager, (req, res) => {
    const entries = Array.isArray(req.body?.roles) ? req.body.roles : isObject(req.body) && req.body.roleId ? [req.body] : [];
    if (!entries.length) throw new UserError('Send the role permissions to save.');

    const managerTop = req.member?.roles?.highest ?? null;
    let strippedHosting = false;
    const saved = [];

    for (const entry of entries) {
      if (!isObject(entry)) throw new UserError('Every role permission must be an object.');
      const roleId = text(entry.roleId, 32);
      if (!ID_RE.test(roleId) || !req.guild.roles.cache.has(roleId)) throw new UserError('Choose a role in this server.');

      // Editing permissions is itself privileged: a non-owner may not touch a role at or above their
      // own, and only an instance owner may ever grant hosting control.
      if (!req.isOwner && managerTop) {
        const role = req.guild.roles.cache.get(roleId);
        if (role && managerTop.comparePositionTo(role) <= 0) {
          throw new UserError('You cannot change permissions for a role at or above your own.');
        }
      }
      const actions = Array.isArray(entry.actions) ? entry.actions.filter((key) => typeof key === 'string') : [];
      if (actions.includes('hosting.control')) {
        if (!req.isOwner) throw new UserError('Only bot owners can give hosting control.');
        strippedHosting = true;
      }

      if (entry.remove === true) {
        deleteGranularRole(req.guild.id, roleId);
        continue;
      }
      saved.push(
        saveGranularRole(req.guild.id, {
          roleId,
          preset: text(entry.preset, 30) || 'custom',
          actions: actions.filter((key) => key !== 'hosting.control'),
          pages: isObject(entry.pages) ? entry.pages : {},
        }),
      );
    }

    if (req.body?.deleteRoleId && ID_RE.test(String(req.body.deleteRoleId))) {
      deleteGranularRole(req.guild.id, String(req.body.deleteRoleId));
    }

    log(req, 'settings', `Updated granular permissions for ${saved.length} role${saved.length === 1 ? '' : 's'}`);
    send(res, {
      roles: listGranularRoles(req.guild.id),
      saved,
      stripped: strippedHosting ? ['hosting.control'] : [],
      strippedHosting,
    });
  });

  // ---- Self-Hosting Control Center (every route owner-only) ----------------------------------

  api.get(
    '/control/overview',
    requireOwner,
    wrap((req, res) => {
      send(res, {
        overview: getSystemOverview(client ?? null),
        maintenance: getMaintenanceState(),
        restart: canRestart(),
        updater: getUpdaterState(),
        migrations: getMigrationStatus(),
      });
    }),
  );

  api.get(
    '/control/logs',
    requireOwner,
    wrap((req, res) => {
      send(res, {
        logs: queryLogs({
          level: text(req.query.level, 16) || 'all',
          module: text(req.query.module, 32),
          q: text(req.query.q ?? req.query.search, 120),
          sinceId: clampInt(req.query.sinceId, 0, Number.MAX_SAFE_INTEGER, 0),
          limit: clampInt(req.query.limit, 1, 500, 200),
        }),
        retention: getLogRetention(),
      });
    }),
  );

  api.get(
    '/control/logs/export',
    requireOwner,
    wrap((req, res) => {
      const body = exportLogsText({
        level: text(req.query.level, 16) || 'all',
        module: text(req.query.module, 32),
        q: text(req.query.q ?? req.query.search, 120),
      });
      res
        .set({
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': 'attachment; filename="melon-logs.txt"',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        })
        .send(body);
    }),
  );

  api.post(
    '/control/logs/clear',
    requireOwner,
    wrap((req, res) => {
      send(res, { cleared: clearControlLogs() });
    }),
  );

  api.get(
    '/control/config',
    requireOwner,
    wrap((req, res) => {
      send(res, { config: getRuntimeConfig(), yaml: exportRuntimeYaml() });
    }),
  );

  // A flat patch of setting keys; saveRuntimeConfig rejects anything it does not own, including the
  // bootstrap secrets that only .env may set.
  api.put(
    '/control/config',
    requireOwner,
    wrap((req, res) => {
      const patch = isObject(req.body?.settings) ? req.body.settings : (req.body ?? {});
      send(res, { config: saveRuntimeConfig(patch), yaml: exportRuntimeYaml() });
    }),
  );

  api.get(
    '/control/config/yaml',
    requireOwner,
    wrap((req, res) => {
      res
        .set({ 'Content-Type': 'text/yaml; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
        .send(exportRuntimeYaml());
    }),
  );

  api.post(
    '/control/config/yaml',
    requireOwner,
    wrap((req, res) => {
      const checked = validateRuntimeYaml(typeof req.body?.yaml === 'string' ? req.body.yaml : '');
      if (!checked.ok) {
        return res.status(400).json({
          error: checked.errors?.[0]?.message ?? 'That settings file could not be read.',
          errors: checked.errors,
        });
      }
      if (req.body?.apply === false) return send(res, { valid: true, ...checked });
      const config = Object.keys(checked.patch ?? {}).length ? saveRuntimeConfig(checked.patch) : getRuntimeConfig();
      return send(res, { valid: true, applied: true, config, yaml: exportRuntimeYaml() });
    }),
  );

  // Only the documented maintenance fields are forwarded: an unknown key is refused by the module, and
  // the request's own metadata (an actor name, say) is not a maintenance setting.
  api.post(
    '/control/maintenance',
    requireOwner,
    wrap((req, res) => {
      const body = req.body ?? {};
      const patch = {};
      for (const key of [
        'enabled',
        'title',
        'message',
        'scheduledStart',
        'scheduledEnd',
        'disabledFeatures',
        'allowOwnersBypass',
      ]) {
        if (body[key] !== undefined) patch[key] = body[key];
      }
      if (!Object.keys(patch).length) throw new UserError('Send the maintenance settings to change.');
      send(res, { maintenance: setMaintenanceState(patch) });
    }),
  );

  api.post(
    '/control/restart',
    requireOwner,
    wrap((req, res) => {
      send(res, triggerSafeRestart());
    }),
  );

  api.get(
    '/control/migrations',
    requireOwner,
    wrap((req, res) => {
      send(res, { status: getMigrationStatus(), pending: previewPendingMigrations() });
    }),
  );

  // Backups and migration. Both write files and rows, so both stay behind the owner guard; a restore
  // always keeps a safety snapshot first (handled by the module itself).
  api.get(
    '/control/backups',
    requireOwner,
    wrap((req, res) => {
      send(res, {
        scopes: BACKUP_SCOPES,
        scopeLabels: SCOPE_LABELS,
        backups: listBackups(),
        schedule: getBackupSchedule(),
      });
    }),
  );

  api.post(
    '/control/backups',
    requireOwner,
    wrap((req, res) => {
      const scopes = Array.isArray(req.body?.scopes) && req.body.scopes.length ? req.body.scopes : BACKUP_SCOPES;
      const backup = createBackup({
        scopes,
        label: text(req.body?.label, MAX_LABEL),
        actor: req.user,
        includeSecrets: req.body?.includeSecrets === true,
      });
      send(res, { backup, backups: listBackups() }, 201);
    }),
  );

  api.get(
    '/control/backups/schedule',
    requireOwner,
    wrap((req, res) => {
      send(res, { schedule: getBackupSchedule() });
    }),
  );

  api.put(
    '/control/backups/schedule',
    requireOwner,
    wrap((req, res) => {
      send(res, { schedule: saveBackupSchedule(req.body ?? {}) });
    }),
  );

  api.get(
    '/control/backups/:id/download',
    requireOwner,
    wrap((req, res) => {
      const filePath = getBackupPath(req.params.id);
      if (!filePath || !existsSync(filePath)) return notFound(res, 'backup');
      res.set({
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${fileId(basename(filePath))}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return createReadStream(filePath).pipe(res);
    }),
  );

  api.post(
    '/control/backups/inspect',
    requireOwner,
    wrap((req, res) => {
      const id = text(req.body?.id, 120);
      const buffer =
        typeof req.body?.dataBase64 === 'string' && req.body.dataBase64
          ? Buffer.from(req.body.dataBase64, 'base64')
          : null;
      if (!id && !buffer) throw new UserError('Choose a saved backup, or upload one to inspect.');
      send(res, { inspection: inspectBackup(id || buffer) });
    }),
  );

  api.post(
    '/control/backups/:id/restore',
    requireOwner,
    wrap((req, res) => {
      const result = restoreBackup(req.params.id, {
        scopes: Array.isArray(req.body?.scopes) && req.body.scopes.length ? req.body.scopes : undefined,
        mode: text(req.body?.mode, 10) === 'replace' ? 'replace' : 'merge',
        actor: req.user,
      });
      send(res, { result, backups: listBackups() });
    }),
  );

  api.delete(
    '/control/backups/:id',
    requireOwner,
    wrap((req, res) => {
      deleteBackup(req.params.id);
      send(res, { deleted: true, backups: listBackups() });
    }),
  );

  // The migration bundle is a gzipped archive; it comes back base64 so a page can save the exact bytes
  // without the API having to stream an attachment from a POST.
  api.post(
    '/control/migration/export',
    requireOwner,
    wrap((req, res) => {
      const scopes = Array.isArray(req.body?.scopes) && req.body.scopes.length ? req.body.scopes : BACKUP_SCOPES;
      const bundle = exportMigrationBundle({ scopes, actor: req.user });
      send(res, {
        migration: {
          filename: bundle.filename,
          bytes: bundle.bytes,
          manifest: bundle.manifest,
          scopes: bundle.scopes,
          envVars: bundle.envVars,
          checklist: bundle.checklist,
        },
        dataBase64: bundle.buffer.toString('base64'),
      });
    }),
  );

  api.post(
    '/control/migration/validate',
    requireOwner,
    wrap((req, res) => {
      const raw = typeof req.body?.dataBase64 === 'string' ? req.body.dataBase64 : '';
      if (!raw) throw new UserError('Upload a migration bundle to check.');
      send(res, { validation: validateMigrationImport(Buffer.from(raw, 'base64')) });
    }),
  );
}
