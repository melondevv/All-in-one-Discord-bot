// Platform dashboard routes: Customization Studio, Themes, White-Label Branding, Layout & 19 Widgets,
// Universal Response Editor, Module Studio, Command Builder v2, Staff Accountability, Granular Permissions,
// and owner-only Self-Hosting Control Center + 10-Scope Backups & Migration Wizard.
import { createReadStream, existsSync } from 'node:fs';
import { extname } from 'node:path';
import { canEditPage, canViewPage } from '../access.js';
import { recordAudit as defaultRecordAudit } from '../audit.js';
import {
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
import {
  THEME_PRESETS,
  compileThemeCss,
  getThemePreset,
  listThemePresets,
  validateThemeConfig,
} from '../themes-engine.js';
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
} from '../branding-engine.js';
import {
  WIDGET_REGISTRY,
  getNavigationConfig,
  getWidgetLayout,
  getWidgetsData,
  saveNavigationConfig,
  saveWidgetLayout,
} from '../layout-engine.js';
import {
  exportResponseTemplates,
  getPlaceholdersForKey,
  getResponseTemplate,
  importResponseTemplates,
  listAllResponseTemplates,
  renderResponseTemplate,
  resetResponseTemplate,
  sampleResponseVars,
  saveResponseTemplate,
  sendTestResponse,
  validatePlaceholders,
} from '../response-templates.js';
import {
  checkDependencyImpact,
  exportModuleConfig,
  getAllModuleHealth,
  getCommandConfig,
  getModuleCatalog,
  importModuleConfig,
  listActiveTasks,
  listCommandConfigs,
  resetCommandConfig,
  restoreModuleDefaults,
  saveCommandConfig,
} from '../module-manager.js';
import {
  ACTION_TYPES,
  ARG_TYPES,
  deleteCustomCommandV2,
  getCustomCommandV2,
  listCustomCommandsV2,
  saveCustomCommandV2,
} from '../custom-cmd-builder.js';
import {
  RULE_DEFINITIONS,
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
  saveAccountabilityConfig,
} from '../accountability.js';
import {
  ACTION_GROUPS,
  ACTION_PERMISSIONS,
  ROLE_PRESETS,
  deleteGranularRole,
  listGranularRoles,
  saveGranularRole,
} from '../granular-perms.js';
import {
  clearControlLogs,
  exportLogsText,
  exportRuntimeYaml,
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
import { getMigrationStatus, previewPendingMigrations } from '../migrations.js';
import { getGuild, patchGuild } from '../settings.js';
import { getUpdaterState } from '../updater.js';
import { ID_RE, UserError, givenRoleProblem } from '../util.js';

export const PLATFORM_ROUTE_PATTERNS = [
  [/^\/studio(?:\/.*)?$/, 'studio'],
  [/^\/platform\/navigation(?:\/.*)?$/, 'layout'],
  [/^\/platform\/widgets\/layout(?:\/.*)?$/, 'layout'],
  [/^\/platform\/widgets\/data(?:\/.*)?$/, 'overview'],
  [/^\/layout(?:\/.*)?$/, 'layout'],
  [/^\/widgets(?:\/.*)?$/, 'overview'],
  [/^\/responses(?:\/.*)?$/, 'responses'],
  [/^\/modules\/(?:studio|commands|export|import|reset)(?:\/.*)?$/, 'modulestudio'],
  [/^\/custom-commands-v2(?:\/.*)?$/, 'commandbuilder'],
  [/^\/accountability(?:\/.*)?$/, 'accountability'],
];

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asStr = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function scopeFromReq(req) {
  const src = { ...(req.query ?? {}), ...(isObject(req.body) ? req.body : {}) };
  let scope = asStr(src.scope, 20) || 'guild';
  if (scope === 'server') scope = 'guild';
  const namespace = asStr(src.namespace, 30) || 'theme';
  let scopeId = asStr(src.scopeId, 40) || null;
  if (scope === 'global') scopeId = null;
  else if (scope === 'guild') scopeId = req.guild?.id ?? null;
  else if (scope === 'user') scopeId = req.user?.id ?? null;
  return { scope, scopeId, namespace };
}

function assertScopeEditAllowed(req, scope) {
  if (scope === 'global' && !req.isOwner) {
    throw new UserError('Only bot owners can change global customization settings.');
  }
}

function resolveActiveTheme(guildId, userId = null) {
  try {
    const resolved = resolveEffectiveConfig({ namespace: 'theme', guildId, userId });
    return resolved?.config ?? resolved ?? {};
  } catch {
    return {};
  }
}

export function registerPlatformPublicRoutes(app, { client } = {}) {
  app.get('/theme.css', (req, res) => {
    const guildId = typeof req.query.guildId === 'string' && ID_RE.test(req.query.guildId) ? req.query.guildId : null;
    try {
      const cfg = resolveActiveTheme(guildId);
      const css = compileThemeCss(cfg);
      res.set({ 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache' }).send(css);
    } catch {
      res.set({ 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache' }).send('');
    }
  });

  app.get('/branding/asset/:slot', (req, res) => {
    const slot = asStr(req.params.slot, 30);
    if (!ASSET_SLOTS.includes(slot)) return res.status(404).type('text/plain').send('Not found');
    const guildId = typeof req.query.guildId === 'string' && ID_RE.test(req.query.guildId) ? req.query.guildId : null;
    const filePath = getBrandingAssetPath(slot, guildId);
    if (!filePath || !existsSync(filePath)) return res.status(404).type('text/plain').send('Not found');
    const mime = MIME_BY_EXT[extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.set({
      'Content-Type': mime,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=300',
    });
    return createReadStream(filePath).pipe(res);
  });

  // Maintenance gate helper: returns middleware that only blocks non-owners when active.
  return function maintenanceMiddleware(req, res, next) {
    if (!isMaintenanceActive()) return next();
    const p = req.path || '/';
    if (
      p === '/healthz' ||
      p === '/theme.css' ||
      p === '/custom.css' ||
      p.startsWith('/auth/') ||
      p.startsWith('/go/') ||
      p.startsWith('/branding/asset/') ||
      p.startsWith('/api/control/') ||
      p.startsWith('/api/me') ||
      p.startsWith('/status/') ||
      p.startsWith('/api/public/') ||
      p.startsWith('/api/hooks/in/')
    ) {
      return next();
    }
    if (req.isOwner) return next();
    if (p.startsWith('/api/')) {
      const state = getMaintenanceState();
      return res.status(503).json({ error: state.message || 'Maintenance mode is active.', maintenance: true });
    }
    const state = getMaintenanceState();
    const branding = getBrandingConfig(null);
    return res
      .status(503)
      .set('Cache-Control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(renderMaintenanceHtml({ branding, message: state.message, client }));
  };
}

export function registerPlatformRoutes(api, { client, recordAudit = defaultRecordAudit, ownerOnly } = {}) {
  const requireOwner = ownerOnly ?? ((req, res, next) => (req.isOwner ? next() : res.status(403).json({ error: 'Only bot owners can access this.' })));
  const requireView = (page) => (req, res, next) => (canViewPage(req.access, page) ? next() : res.status(403).json({ error: 'You do not have permission to view this page.' }));
  const requireEdit = (page) => (req, res, next) => (canEditPage(req.access, page) ? next() : res.status(403).json({ error: 'You do not have permission to edit this page.' }));
  const requireManager = (req, res, next) => (req.access?.manager ? next() : res.status(403).json({ error: 'You need the Manage Server permission for that.' }));

  // ---- Customization Studio, Themes & White-Label Branding -----------------------------------
  const sendStudioState = (req, res) => {
    const { scope, scopeId, namespace } = scopeFromReq(req);
    const entry = getScopeConfig(scope, scopeId, namespace);
    const effective = resolveEffectiveConfig({ namespace, guildId: req.guild.id, userId: req.user.id });
    const history = listHistory(scope, scopeId, namespace);
    const themes = listThemePresets();
    const customThemes = listCustomThemes(req.guild.id);
    const branding = getBrandingConfig(scope === 'global' ? null : req.guild.id);
    const botBranding = req.isOwner ? getBotBrandingConfig() : null;
    const domain = req.isOwner ? getDomainConfig() : null;
    res.json({
      scope,
      scopeId,
      namespace,
      entry,
      draft: entry?.draft ?? null,
      published: entry?.published ?? null,
      effective,
      history,
      presets: themes,
      themes,
      customThemes,
      branding,
      botBranding,
      domain,
      isOwner: req.isOwner,
    });
  };

  api.get('/guilds/:guildId/studio', requireView('studio'), sendStudioState);
  api.get('/guilds/:guildId/studio/state', requireView('studio'), sendStudioState);
  api.get('/guilds/:guildId/studio/config', requireView('studio'), sendStudioState);

  api.post('/guilds/:guildId/studio/draft', requireEdit('studio'), (req, res) => {
    const { scope, scopeId, namespace } = scopeFromReq(req);
    assertScopeEditAllowed(req, scope);
    const payload = req.body?.payload ?? req.body?.config ?? req.body?.draft ?? {};
    const clean = namespace === 'theme' ? validateThemeConfig(payload) : payload;
    const saved = saveDraft(scope, scopeId, namespace, clean, req.user);
    res.json({ saved, entry: getScopeConfig(scope, scopeId, namespace) });
  });

  api.post('/guilds/:guildId/studio/publish', requireEdit('studio'), (req, res) => {
    const { scope, scopeId, namespace } = scopeFromReq(req);
    assertScopeEditAllowed(req, scope);
    if (req.body?.payload || req.body?.config) {
      const payload = req.body.payload ?? req.body.config;
      const clean = namespace === 'theme' ? validateThemeConfig(payload) : payload;
      saveDraft(scope, scopeId, namespace, clean, req.user);
    }
    const published = publishConfig(scope, scopeId, namespace, req.user, asStr(req.body?.note, 200));
    recordAudit(req.guild.id, req.user, 'settings', `Published ${namespace} customization (${scope})`);
    res.json({ published, entry: getScopeConfig(scope, scopeId, namespace), history: listHistory(scope, scopeId, namespace) });
  });

  api.post('/guilds/:guildId/studio/discard', requireEdit('studio'), (req, res) => {
    const { scope, scopeId, namespace } = scopeFromReq(req);
    assertScopeEditAllowed(req, scope);
    const entry = discardDraft(scope, scopeId, namespace);
    res.json({ discarded: true, entry });
  });

  const handleRestoreDefaults = (req, res) => {
    const { scope, scopeId, namespace } = scopeFromReq(req);
    assertScopeEditAllowed(req, scope);
    const entry = restoreDefaults(scope, scopeId, namespace, req.user);
    recordAudit(req.guild.id, req.user, 'settings', `Restored default ${namespace} customization (${scope})`);
    res.json({ restored: true, entry });
  };
  api.post('/guilds/:guildId/studio/restore', requireEdit('studio'), handleRestoreDefaults);
  api.post('/guilds/:guildId/studio/defaults', requireEdit('studio'), handleRestoreDefaults);

  api.get('/guilds/:guildId/studio/history', requireView('studio'), (req, res) => {
    const { scope, scopeId, namespace } = scopeFromReq(req);
    res.json({ history: listHistory(scope, scopeId, namespace) });
  });

  api.post('/guilds/:guildId/studio/rollback', requireEdit('studio'), (req, res) => {
    const { scope, scopeId, namespace } = scopeFromReq(req);
    assertScopeEditAllowed(req, scope);
    const versionId = req.body?.versionId ?? req.body?.historyId ?? req.body?.id;
    const entry = rollbackToHistory(scope, scopeId, namespace, versionId, req.user);
    recordAudit(req.guild.id, req.user, 'settings', `Rolled back ${namespace} customization (${scope})`);
    res.json({ entry, history: listHistory(scope, scopeId, namespace) });
  });

  api.get('/guilds/:guildId/studio/export', requireView('studio'), (req, res) => {
    const { scope, scopeId } = scopeFromReq(req);
    const format = asStr(req.query.format, 10).toLowerCase() === 'yaml' ? 'yaml' : 'json';
    const exported = exportCustomizationBundle({ scope, scopeId, format });
    res.json({ format, content: exported });
  });

  api.post('/guilds/:guildId/studio/import', requireEdit('studio'), (req, res) => {
    const { scope, scopeId } = scopeFromReq(req);
    assertScopeEditAllowed(req, scope);
    const imported = validateAndImportBundle(req.body?.content ?? req.body?.bundle ?? req.body, {
      scope,
      scopeId,
      actor: req.user,
      apply: req.body?.dryRun !== true,
    });
    recordAudit(req.guild.id, req.user, 'settings', `Imported customization bundle (${scope})`);
    res.json({ imported });
  });

  // Theme presets & custom themes
  const sendThemes = (req, res) => {
    res.json({ presets: listThemePresets(), builtin: THEME_PRESETS, custom: listCustomThemes(req.guild.id) });
  };
  api.get('/guilds/:guildId/studio/themes', requireView('studio'), sendThemes);
  api.get('/guilds/:guildId/studio/presets', requireView('studio'), sendThemes);

  const saveThemeHandler = (req, res) => {
    const name = asStr(req.body?.name, 60);
    const config = validateThemeConfig(req.body?.config ?? req.body?.theme ?? req.body ?? {});
    const saved = saveCustomTheme(req.guild.id, { id: req.body?.id, name: name || 'Custom theme', config, actor: req.user });
    res.json({ theme: saved, custom: listCustomThemes(req.guild.id) });
  };
  api.post('/guilds/:guildId/studio/themes', requireEdit('studio'), saveThemeHandler);
  api.post('/guilds/:guildId/studio/presets', requireEdit('studio'), saveThemeHandler);

  const deleteThemeHandler = (req, res) => {
    deleteCustomTheme(req.guild.id, req.params.id);
    res.json({ deleted: true, custom: listCustomThemes(req.guild.id) });
  };
  api.delete('/guilds/:guildId/studio/themes/:id', requireEdit('studio'), deleteThemeHandler);
  api.delete('/guilds/:guildId/studio/presets/:id', requireEdit('studio'), deleteThemeHandler);

  // White-label branding & assets
  api.get('/guilds/:guildId/studio/branding', requireView('studio'), (req, res) => {
    const globalScope = req.query.scope === 'global';
    res.json({
      branding: getBrandingConfig(globalScope ? null : req.guild.id),
      bot: req.isOwner ? getBotBrandingConfig() : null,
      domain: req.isOwner ? getDomainConfig() : null,
      slots: ASSET_SLOTS,
    });
  });

  const saveBrandingHandler = (req, res) => {
    const globalScope = req.body?.scope === 'global';
    if (globalScope && !req.isOwner) return res.status(403).json({ error: 'Only bot owners can change global branding.' });
    const saved = saveBrandingConfig(globalScope ? null : req.guild.id, req.body?.branding ?? req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', `Updated ${globalScope ? 'global' : 'server'} branding`);
    return res.json({ branding: saved });
  };
  api.put('/guilds/:guildId/studio/branding', requireEdit('studio'), saveBrandingHandler);
  api.post('/guilds/:guildId/studio/branding', requireEdit('studio'), saveBrandingHandler);

  api.post('/guilds/:guildId/studio/branding/asset/:slot', requireEdit('studio'), (req, res) => {
    const slot = asStr(req.params.slot, 30);
    const globalScope = req.body?.scope === 'global';
    if (globalScope && !req.isOwner) return res.status(403).json({ error: 'Only bot owners can upload global branding assets.' });
    const dataUrl = req.body?.dataUrl ?? req.body?.data ?? '';
    const saved = saveBrandingAsset(slot, dataUrl, globalScope ? null : req.guild.id);
    recordAudit(req.guild.id, req.user, 'settings', `Uploaded branding asset (${slot})`);
    return res.json({ asset: saved, branding: getBrandingConfig(globalScope ? null : req.guild.id) });
  });

  const removeBrandingAsset = (req, res) => {
    const slot = asStr(req.params.slot, 30);
    const globalScope = req.query.scope === 'global' || req.body?.scope === 'global';
    if (globalScope && !req.isOwner) return res.status(403).json({ error: 'Only bot owners can remove global branding assets.' });
    deleteBrandingAsset(slot, globalScope ? null : req.guild.id);
    return res.json({ removed: true, branding: getBrandingConfig(globalScope ? null : req.guild.id) });
  };
  api.delete('/guilds/:guildId/studio/branding/asset/:slot', requireEdit('studio'), removeBrandingAsset);
  api.post('/guilds/:guildId/studio/branding/asset/:slot/remove', requireEdit('studio'), removeBrandingAsset);

  const saveBotBrandHandler = async (req, res) => {
    const saved = saveBotBrandingConfig(req.body?.bot ?? req.body ?? {});
    if (req.body?.applyToDiscord && client) {
      await applyDiscordBotProfile(client, saved).catch((err) => {
        throw new UserError(err?.message || 'Could not update Discord bot profile right now.');
      });
    }
    res.json({ bot: saved });
  };
  api.put('/guilds/:guildId/studio/branding/bot', requireOwner, saveBotBrandHandler);
  api.post('/guilds/:guildId/studio/branding/bot', requireOwner, saveBotBrandHandler);
  api.put('/guilds/:guildId/studio/bot', requireOwner, saveBotBrandHandler);
  api.post('/guilds/:guildId/studio/bot', requireOwner, saveBotBrandHandler);

  const saveDomainHandler = (req, res) => {
    const saved = saveDomainConfig(req.body?.domain ?? req.body ?? {});
    res.json({ domain: saved, diagnostics: diagnoseDomainConfig(saved) });
  };
  api.get('/guilds/:guildId/studio/domain', requireOwner, (req, res) => {
    const domain = getDomainConfig();
    res.json({ domain, diagnostics: diagnoseDomainConfig(domain) });
  });
  api.put('/guilds/:guildId/studio/domain', requireOwner, saveDomainHandler);
  api.post('/guilds/:guildId/studio/domain', requireOwner, saveDomainHandler);
  api.post('/guilds/:guildId/studio/domain/diagnose', requireOwner, (req, res) => {
    const cfg = isObject(req.body) && Object.keys(req.body).length ? req.body : getDomainConfig();
    res.json({ diagnostics: diagnoseDomainConfig(cfg) });
  });
  api.post('/guilds/:guildId/studio/domain/check', requireOwner, (req, res) => {
    const cfg = isObject(req.body) && Object.keys(req.body).length ? req.body : getDomainConfig();
    res.json({ diagnostics: diagnoseDomainConfig(cfg) });
  });

  // ---- Layout & 19 Modular Widgets -----------------------------------------------------------
  const getNavHandler = (req, res) => {
    res.json({ navigation: getNavigationConfig(req.guild.id) });
  };
  const putNavHandler = (req, res) => {
    const saved = saveNavigationConfig(req.guild.id, req.body?.navigation ?? req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', 'Updated dashboard navigation layout');
    res.json({ navigation: saved });
  };
  api.get('/guilds/:guildId/platform/navigation', requireView('layout'), getNavHandler);
  api.put('/guilds/:guildId/platform/navigation', requireEdit('layout'), putNavHandler);
  api.get('/guilds/:guildId/layout/navigation', requireView('layout'), getNavHandler);
  api.put('/guilds/:guildId/layout/navigation', requireEdit('layout'), putNavHandler);

  const getWidgetsLayoutHandler = (req, res) => {
    const scope = asStr(req.query.scope, 20) || 'user';
    const scopeId = scope === 'role' ? asStr(req.query.roleId ?? req.query.scopeId, 30) : req.user.id;
    const layout = getWidgetLayout(req.guild.id, { userId: req.user.id, scope, scopeId });
    res.json({ layout, registry: WIDGET_REGISTRY });
  };
  const putWidgetsLayoutHandler = (req, res) => {
    const scope = asStr(req.body?.scope, 20) || 'user';
    if (scope !== 'user' && !req.access?.manager) {
      return res.status(403).json({ error: 'Only server managers can save server or role widget layouts.' });
    }
    const scopeId = scope === 'role' ? asStr(req.body?.roleId ?? req.body?.scopeId, 30) : req.user.id;
    const saved = saveWidgetLayout(req.guild.id, req.body?.layout ?? req.body ?? {}, { userId: req.user.id, scope, scopeId });
    return res.json({ layout: saved });
  };
  api.get('/guilds/:guildId/platform/widgets/layout', requireView('overview'), getWidgetsLayoutHandler);
  api.put('/guilds/:guildId/platform/widgets/layout', requireView('overview'), putWidgetsLayoutHandler);
  api.get('/guilds/:guildId/layout/widgets', requireView('overview'), getWidgetsLayoutHandler);
  api.put('/guilds/:guildId/layout/widgets', requireView('overview'), putWidgetsLayoutHandler);

  const getWidgetsDataHandler = async (req, res) => {
    const data = await getWidgetsData(req.guild, {
      client,
      access: req.access,
      isOwner: req.isOwner,
      user: req.user,
    });
    res.json(data);
  };
  api.get('/guilds/:guildId/platform/widgets/data', requireView('overview'), getWidgetsDataHandler);
  api.get('/guilds/:guildId/widgets/data', requireView('overview'), getWidgetsDataHandler);

  // ---- Universal Bot Response Editor ---------------------------------------------------------
  api.get('/guilds/:guildId/responses', requireView('responses'), (req, res) => {
    res.json({ templates: listAllResponseTemplates(req.guild.id) });
  });

  api.get('/guilds/:guildId/responses/export', requireView('responses'), (req, res) => {
    const format = asStr(req.query.format, 10).toLowerCase() === 'yaml' ? 'yaml' : 'json';
    res.json({ format, content: exportResponseTemplates(req.guild.id, { format }) });
  });

  api.post('/guilds/:guildId/responses/import', requireEdit('responses'), (req, res) => {
    const result = importResponseTemplates(req.guild.id, req.body?.content ?? req.body?.data ?? req.body, {
      format: asStr(req.body?.format, 10) || 'auto',
    });
    recordAudit(req.guild.id, req.user, 'settings', 'Imported bot response templates');
    res.json({ result, templates: listAllResponseTemplates(req.guild.id) });
  });

  api.get('/guilds/:guildId/responses/:key', requireView('responses'), (req, res) => {
    const key = asStr(req.params.key, 120);
    const template = getResponseTemplate(req.guild.id, key);
    res.json({ template, placeholders: getPlaceholdersForKey(key) });
  });

  api.put('/guilds/:guildId/responses/:key', requireEdit('responses'), (req, res) => {
    const key = asStr(req.params.key, 120);
    const saved = saveResponseTemplate(req.guild.id, key, req.body?.template ?? req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', `Updated response template "${key}"`);
    res.json({ template: saved });
  });

  api.post('/guilds/:guildId/responses/:key/reset', requireEdit('responses'), (req, res) => {
    const key = asStr(req.params.key, 120);
    const reset = resetResponseTemplate(req.guild.id, key);
    recordAudit(req.guild.id, req.user, 'settings', `Reset response template "${key}" to default`);
    res.json({ template: reset });
  });

  api.post('/guilds/:guildId/responses/:key/preview', requireView('responses'), (req, res) => {
    const key = asStr(req.params.key, 120);
    const tpl = req.body?.template ?? getResponseTemplate(req.guild.id, key);
    const validation = validatePlaceholders(key, tpl);
    const vars = { ...sampleResponseVars(key, req.guild), ...(isObject(req.body?.vars) ? req.body.vars : {}) };
    const rendered = renderResponseTemplate(req.guild.id, key, vars, { templateOverride: tpl, strict: false });
    res.json({ validation, rendered, vars });
  });

  api.post('/guilds/:guildId/responses/:key/test', requireEdit('responses'), async (req, res) => {
    const key = asStr(req.params.key, 120);
    const channelId = asStr(req.body?.channelId, 30);
    if (!ID_RE.test(channelId)) throw new UserError('Pick a channel to send the test message.');
    const result = await sendTestResponse(req.guild, channelId, key, {
      templateOverride: req.body?.template,
      actor: req.user,
    });
    res.json({ sent: result });
  });

  // ---- Module Studio & Command Builder v2 ----------------------------------------------------
  api.get('/guilds/:guildId/modules/studio', requireView('modulestudio'), (req, res) => {
    res.json({
      modules: getModuleCatalog(req.guild.id),
      health: getAllModuleHealth(),
      tasks: listActiveTasks(),
      commands: listCommandConfigs(req.guild.id),
    });
  });

  api.post('/guilds/:guildId/modules/studio/:id/toggle', requireEdit('modulestudio'), (req, res) => {
    const id = asStr(req.params.id, 60);
    const enabled = Boolean(req.body?.enabled);
    const impact = checkDependencyImpact(req.guild.id, id, enabled);
    if (impact.blocked) return res.status(400).json({ error: impact.reason || 'This module cannot be disabled.', impact });
    if (!enabled && impact.dependents?.length && !req.body?.confirm) {
      return res.json({ needsConfirm: true, impact });
    }
    const current = getGuild(req.guild.id);
    if (Object.hasOwn(current.modules, id)) {
      patchGuild(req.guild.id, { modules: { [id]: enabled } });
    }
    recordAudit(req.guild.id, req.user, 'settings', `${enabled ? 'Enabled' : 'Disabled'} module "${id}"`);
    return res.json({ enabled, impact, modules: getModuleCatalog(req.guild.id) });
  });

  api.get('/guilds/:guildId/modules/commands', requireView('modulestudio'), (req, res) => {
    res.json({ commands: listCommandConfigs(req.guild.id) });
  });

  api.put('/guilds/:guildId/modules/commands/:name', requireEdit('modulestudio'), (req, res) => {
    const name = asStr(req.params.name, 40);
    const saved = saveCommandConfig(req.guild.id, name, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', `Updated command config for /${name}`);
    res.json({ command: saved });
  });

  api.post('/guilds/:guildId/modules/commands/:name/reset', requireEdit('modulestudio'), (req, res) => {
    const name = asStr(req.params.name, 40);
    const reset = resetCommandConfig(req.guild.id, name);
    res.json({ command: reset ?? getCommandConfig(req.guild.id, name) });
  });

  api.get('/guilds/:guildId/modules/export', requireView('modulestudio'), (req, res) => {
    res.json({ bundle: exportModuleConfig(req.guild.id) });
  });

  api.post('/guilds/:guildId/modules/import', requireEdit('modulestudio'), (req, res) => {
    const imported = importModuleConfig(req.guild.id, req.body?.bundle ?? req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', 'Imported module & command configuration');
    res.json({ imported, modules: getModuleCatalog(req.guild.id) });
  });

  api.post('/guilds/:guildId/modules/reset', requireEdit('modulestudio'), (req, res) => {
    const result = restoreModuleDefaults(req.guild.id);
    recordAudit(req.guild.id, req.user, 'settings', 'Restored default module & command settings');
    res.json({ result, modules: getModuleCatalog(req.guild.id) });
  });

  // Custom Command Builder v2
  api.get('/guilds/:guildId/custom-commands-v2', requireView('commandbuilder'), (req, res) => {
    res.json({
      commands: listCustomCommandsV2(req.guild.id),
      argTypes: ARG_TYPES,
      actionTypes: ACTION_TYPES,
    });
  });

  const validateCmdRoleSafety = (req, cmd) => {
    for (const action of cmd?.actions ?? []) {
      if ((action?.type === 'add_role' || action?.type === 'remove_role') && action.roleId) {
        const role = req.guild.roles.cache.get(action.roleId);
        const problem = role && givenRoleProblem(role, req.member);
        if (problem) throw new UserError(problem);
      }
    }
  };

  api.post('/guilds/:guildId/custom-commands-v2', requireEdit('commandbuilder'), (req, res) => {
    validateCmdRoleSafety(req, req.body);
    const saved = saveCustomCommandV2(req.guild.id, req.body ?? {}, req.user);
    recordAudit(req.guild.id, req.user, 'settings', `Created custom command /${saved.name}`);
    res.json({ command: saved, commands: listCustomCommandsV2(req.guild.id) });
  });

  api.put('/guilds/:guildId/custom-commands-v2/:id', requireEdit('commandbuilder'), (req, res) => {
    validateCmdRoleSafety(req, req.body);
    const saved = saveCustomCommandV2(req.guild.id, { ...(req.body ?? {}), id: req.params.id }, req.user);
    recordAudit(req.guild.id, req.user, 'settings', `Updated custom command /${saved.name}`);
    res.json({ command: saved, commands: listCustomCommandsV2(req.guild.id) });
  });

  api.delete('/guilds/:guildId/custom-commands-v2/:id', requireEdit('commandbuilder'), (req, res) => {
    const existing = getCustomCommandV2(req.guild.id, req.params.id);
    deleteCustomCommandV2(req.guild.id, req.params.id);
    recordAudit(req.guild.id, req.user, 'settings', `Deleted custom command ${existing ? `/${existing.name}` : req.params.id}`);
    res.json({ deleted: true, commands: listCustomCommandsV2(req.guild.id) });
  });

  // ---- Staff Accountability (100% Deterministic) ---------------------------------------------
  api.get('/guilds/:guildId/accountability/actions', requireView('accountability'), (req, res) => {
    const range = asStr(req.query.range, 20) || '30d';
    const staffId = asStr(req.query.staffId ?? req.query.userId, 30) || null;
    const action = asStr(req.query.action, 40) || null;
    const source = asStr(req.query.source, 30) || null;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const data = listStaffDirectory(req.guild.id, { range, includeActions: true, staffId, action, source, limit, offset });
    res.json({ ...data, labels: STAFF_ACTION_LABELS });
  });

  api.get('/guilds/:guildId/accountability/staff', requireView('accountability'), (req, res) => {
    const range = asStr(req.query.range, 20) || '30d';
    res.json({ staff: listStaffDirectory(req.guild.id, { range }), labels: STAFF_ACTION_LABELS });
  });

  api.get('/guilds/:guildId/accountability/staff/:userId', requireView('accountability'), (req, res) => {
    const userId = asStr(req.params.userId, 30);
    if (!ID_RE.test(userId)) throw new UserError('Invalid staff user ID.');
    const range = asStr(req.query.range, 20) || '30d';
    res.json({
      profile: getStaffProfile(req.guild.id, userId, { range }),
      notes: listStaffMgmtNotes(req.guild.id, userId),
    });
  });

  api.post('/guilds/:guildId/accountability/staff/:userId/notes', requireEdit('accountability'), (req, res) => {
    const userId = asStr(req.params.userId, 30);
    if (!ID_RE.test(userId)) throw new UserError('Invalid staff user ID.');
    const note = addStaffMgmtNote(req.guild.id, userId, req.user, asStr(req.body?.note, 2000));
    res.json({ note, notes: listStaffMgmtNotes(req.guild.id, userId) });
  });

  api.delete('/guilds/:guildId/accountability/staff/:userId/notes/:noteId', requireEdit('accountability'), (req, res) => {
    deleteStaffMgmtNote(req.guild.id, req.params.noteId);
    res.json({ deleted: true });
  });

  api.get('/guilds/:guildId/accountability/rules', requireView('accountability'), (req, res) => {
    res.json({ config: getAccountabilityConfig(req.guild.id), definitions: RULE_DEFINITIONS });
  });

  api.put('/guilds/:guildId/accountability/rules', requireEdit('accountability'), (req, res) => {
    const config = saveAccountabilityConfig(req.guild.id, req.body ?? {});
    recordAudit(req.guild.id, req.user, 'settings', 'Updated staff accountability rules');
    res.json({ config });
  });

  api.get('/guilds/:guildId/accountability/reviews', requireView('accountability'), (req, res) => {
    const status = asStr(req.query.status, 20) || 'all';
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    res.json({ cases: listAccountabilityCases(req.guild.id, { status, limit }) });
  });

  api.post('/guilds/:guildId/accountability/reviews/:id/resolve', requireEdit('accountability'), (req, res) => {
    const updated = actOnAccountabilityCase(req.guild.id, req.params.id, req.user, {
      action: asStr(req.body?.action ?? req.body?.status, 30) || 'resolved',
      note: asStr(req.body?.note ?? req.body?.reason, 2000),
    });
    recordAudit(req.guild.id, req.user, 'moderation', `Updated accountability review #${req.params.id}`);
    res.json({ case: updated });
  });

  api.get('/guilds/:guildId/accountability/export', requireView('accountability'), (req, res) => {
    const format = asStr(req.query.format, 10).toLowerCase() === 'csv' ? 'csv' : 'json';
    const range = asStr(req.query.range, 20) || '30d';
    const report = exportAccountabilityReport(req.guild.id, { format, range });
    if (format === 'csv') {
      res.set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="staff-accountability-${req.guild.id}.csv"`,
        'Cache-Control': 'no-store',
      }).send(typeof report === 'string' ? report : report.content);
      return;
    }
    res.json(report);
  });

  // ---- Granular Role Permissions (Manager-Only) ----------------------------------------------
  api.get('/guilds/:guildId/permissions/granular', requireManager, (req, res) => {
    res.json({
      roles: listGranularRoles(req.guild.id),
      presets: ROLE_PRESETS,
      actionGroups: ACTION_GROUPS,
      actions: ACTION_PERMISSIONS,
    });
  });

  api.put('/guilds/:guildId/permissions/granular', requireManager, (req, res) => {
    const entries = Array.isArray(req.body?.roles) ? req.body.roles : (req.body?.roleId ? [req.body] : []);
    for (const entry of entries) {
      if (!entry?.roleId || !ID_RE.test(entry.roleId)) throw new UserError('Select a valid Discord role.');
      const actions = Array.isArray(entry.actions) ? entry.actions.filter((a) => a !== 'hosting.control') : [];
      saveGranularRole(req.guild.id, entry.roleId, { ...entry, actions });
    }
    if (req.body?.deleteRoleId && ID_RE.test(req.body.deleteRoleId)) {
      deleteGranularRole(req.guild.id, req.body.deleteRoleId);
    }
    recordAudit(req.guild.id, req.user, 'settings', 'Updated granular role permissions');
    res.json({ roles: listGranularRoles(req.guild.id) });
  });

  // ---- Self-Hosting Control Center (STRICTLY INSTANCE OWNERS ONLY) ---------------------------
  api.get('/control/overview', requireOwner, (req, res) => {
    res.json({
      overview: getSystemOverview(client),
      maintenance: getMaintenanceState(),
      updater: getUpdaterState(),
      migrations: getMigrationStatus(),
    });
  });

  api.get('/control/logs', requireOwner, (req, res) => {
    const level = asStr(req.query.level, 16) || 'all';
    const search = asStr(req.query.search ?? req.query.q, 120);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 150));
    res.json({ logs: queryLogs({ level, search, limit }) });
  });

  api.get('/control/logs/export', requireOwner, (req, res) => {
    const text = exportLogsText({ level: asStr(req.query.level, 16) || 'all' });
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="melon-logs.txt"',
      'Cache-Control': 'no-store',
    }).send(text);
  });

  api.post('/control/logs/clear', requireOwner, (req, res) => {
    clearControlLogs();
    res.json({ cleared: true });
  });

  api.get('/control/config', requireOwner, (req, res) => {
    res.json({ config: getRuntimeConfig(), yaml: exportRuntimeYaml() });
  });

  api.put('/control/config', requireOwner, (req, res) => {
    const result = saveRuntimeConfig(req.body ?? {});
    res.json({ ...result, yaml: exportRuntimeYaml() });
  });

  api.get('/control/config/yaml', requireOwner, (req, res) => {
    res.json({ yaml: exportRuntimeYaml() });
  });

  api.post('/control/config/yaml', requireOwner, (req, res) => {
    const yaml = typeof req.body?.yaml === 'string' ? req.body.yaml : '';
    const check = validateRuntimeYaml(yaml);
    if (!check.valid) return res.status(400).json({ error: check.errors?.[0] || 'Invalid YAML config.', errors: check.errors });
    if (req.body?.apply !== false) {
      const saved = saveRuntimeConfig(check.parsed);
      return res.json({ applied: true, ...saved, yaml: exportRuntimeYaml() });
    }
    return res.json({ valid: true, parsed: check.parsed });
  });

  api.post('/control/maintenance', requireOwner, (req, res) => {
    const state = setMaintenanceState({
      enabled: Boolean(req.body?.enabled),
      message: asStr(req.body?.message, 400),
      actor: req.user?.username ?? req.user?.id ?? 'owner',
    });
    res.json({ maintenance: state });
  });

  api.post('/control/restart', requireOwner, (req, res) => {
    res.json(triggerSafeRestart({ actor: req.user?.username ?? req.user?.id ?? 'owner' }));
  });

  api.get('/control/migrations', requireOwner, (req, res) => {
    res.json({ status: getMigrationStatus(), pending: previewPendingMigrations() });
  });

  // 10-Scope Backups & Migration Wizard (Owner-only)
  api.get('/control/backups', requireOwner, (req, res) => {
    res.json({
      scopes: BACKUP_SCOPES,
      scopeLabels: SCOPE_LABELS,
      backups: listBackups(),
      schedule: getBackupSchedule(),
    });
  });

  api.post('/control/backups', requireOwner, (req, res) => {
    const created = createBackup({
      scopes: Array.isArray(req.body?.scopes) && req.body.scopes.length ? req.body.scopes : BACKUP_SCOPES,
      label: asStr(req.body?.label, 80),
      actor: req.user?.username ?? req.user?.id ?? 'owner',
      includeSecrets: Boolean(req.body?.includeSecrets),
    });
    res.json({ backup: created, backups: listBackups() });
  });

  api.get('/control/backups/:id/download', requireOwner, (req, res) => {
    const filePath = getBackupPath(req.params.id);
    if (!filePath || !existsSync(filePath)) return res.status(404).json({ error: 'Backup not found.' });
    res.set({
      'Content-Type': 'application/gzip',
      'Content-Disposition': `attachment; filename="${req.params.id.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
      'Cache-Control': 'no-store',
    });
    return createReadStream(filePath).pipe(res);
  });

  api.post('/control/backups/inspect', requireOwner, (req, res) => {
    const input = req.body?.id ? req.body.id : Buffer.from(String(req.body?.dataBase64 || ''), 'base64');
    res.json({ inspection: inspectBackup(input) });
  });

  api.post('/control/backups/:id/restore', requireOwner, (req, res) => {
    const result = restoreBackup(req.params.id, {
      scopes: Array.isArray(req.body?.scopes) ? req.body.scopes : undefined,
      mode: req.body?.mode === 'replace' ? 'replace' : 'merge',
      actor: req.user?.username ?? req.user?.id ?? 'owner',
    });
    res.json({ result, backups: listBackups() });
  });

  api.delete('/control/backups/:id', requireOwner, (req, res) => {
    deleteBackup(req.params.id);
    res.json({ deleted: true, backups: listBackups() });
  });

  api.get('/control/backups/schedule', requireOwner, (req, res) => {
    res.json({ schedule: getBackupSchedule() });
  });

  api.put('/control/backups/schedule', requireOwner, (req, res) => {
    res.json({ schedule: saveBackupSchedule(req.body ?? {}) });
  });

  api.post('/control/migration/export', requireOwner, (req, res) => {
    const bundle = exportMigrationBundle({
      scopes: Array.isArray(req.body?.scopes) && req.body.scopes.length ? req.body.scopes : BACKUP_SCOPES,
      actor: req.user?.username ?? req.user?.id ?? 'owner',
    });
    res.json({ migration: bundle });
  });

  api.post('/control/migration/validate', requireOwner, (req, res) => {
    const buf = Buffer.from(String(req.body?.dataBase64 || ''), 'base64');
    res.json({ validation: validateMigrationImport(buf) });
  });
}
