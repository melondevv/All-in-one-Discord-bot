// Fine-grained dashboard permissions: instance hosting controls stay separate from server staff.
//
// A guild manager may hand a Discord role a small, explicit set of dashboard actions and pages.
// Hosting-level powers (logs, backups, updates, branding, the instance bot settings) are a tier of
// their own: `hosting.control` is only ever true for a bot owner. It is stripped on save and again
// on read, and the evaluator refuses it for every guild-derived tier, so no stored row can grant it.
//
// Tiers, highest first:
//   instance_owner  bot owner (`client.owners`): every action including hosting.control.
//   server_owner    the guild's owner: every guild action, no hosting.
//   server_admin    Manage Server or Administrator: every guild action, no hosting.
//   staff           union of the matching `granular_role_perms` rows plus legacy
//                   `settings.staff.roles` page grants plus any base access passed in.
//
// Table: granular_role_perms (guild_id, role_id, preset, actions_json, pages_json, updated_at).
// It is created here with IF NOT EXISTS, the same additive way the other feature tables are.
import { PermissionFlagsBits as P } from 'discord.js';
import { db, sql } from './db.js';
import { getGuild, STAFF_PAGE_KEYS } from './settings.js';
import { recordAudit } from './audit.js';
import { ID_RE, UserError } from './util.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS granular_role_perms (
    guild_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    preset TEXT NOT NULL DEFAULT 'custom',
    actions_json TEXT NOT NULL DEFAULT '[]',
    pages_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, role_id)
  );
`);

// ---- Action keys ----------------------------------------------------------------------------

const action = (label, group) => Object.freeze({ label, group });

// Every permission the dashboard can check. Keys are stable API: routes and pages refer to them.
export const ACTION_PERMISSIONS = Object.freeze({
  'cases.view': action('View moderation cases', 'cases'),
  'cases.edit': action('Edit moderation cases', 'cases'),
  'cases.revoke': action('Revoke punishments', 'cases'),

  'punishments.execute': action('Punish members', 'punishments'),
  'punishments.manage_presets': action('Manage punishment presets', 'punishments'),

  'approvals.view': action('View approval requests', 'approvals'),
  'approvals.act': action('Approve or deny requests', 'approvals'),
  'approvals.configure': action('Configure approval rules', 'approvals'),

  'applications.view': action('View applications', 'applications'),
  'applications.review': action('Review applications', 'applications'),
  'applications.manage': action('Manage application forms', 'applications'),

  'members.view': action('View member profiles', 'members'),
  'members.notes': action('Write member notes', 'members'),
  'members.roles': action('Give and remove member roles', 'members'),

  'tickets.view': action('View tickets', 'tickets'),
  'tickets.manage': action('Manage tickets', 'tickets'),

  'embeds.view': action('View embeds', 'embeds'),
  'embeds.edit': action('Send and edit embeds', 'embeds'),
  'embeds.webhooks': action('Use embed webhooks', 'embeds'),

  'monitoring.view': action('View monitors', 'monitoring'),
  'monitoring.manage': action('Manage monitors', 'monitoring'),
  'statuspages.manage': action('Manage status pages', 'monitoring'),

  'themes.manage': action('Change the theme', 'design'),
  'layout.manage': action('Change the dashboard layout', 'design'),
  'responses.edit': action('Edit auto responses', 'content'),
  'modules.manage': action('Turn modules on and off', 'content'),
  'commands.manage': action('Manage custom commands', 'content'),

  'accountability.view': action('View accountability reports', 'accountability'),
  'accountability.review': action('Review accountability reports', 'accountability'),
  'accountability.configure': action('Configure accountability settings', 'accountability'),

  'data.export': action('Export server data', 'data'),
  'audit.view': action('View the audit log', 'data'),

  // Instance tier. Never grantable from a guild.
  'hosting.control': action('Control hosting', 'hosting'),
});

export const ACTION_KEYS = Object.freeze(Object.keys(ACTION_PERMISSIONS));
const ACTION_KEY_SET = new Set(ACTION_KEYS);

// Everything a guild-side role may ever carry, in display order. Hosting is deliberately absent.
export const GUILD_ACTION_KEYS = Object.freeze(ACTION_KEYS.filter((key) => key !== 'hosting.control'));

export const ACTION_GROUPS = Object.freeze([
  { key: 'cases', label: 'Cases' },
  { key: 'punishments', label: 'Punishments' },
  { key: 'approvals', label: 'Approvals' },
  { key: 'applications', label: 'Applications' },
  { key: 'members', label: 'Members' },
  { key: 'tickets', label: 'Tickets' },
  { key: 'embeds', label: 'Embeds' },
  { key: 'monitoring', label: 'Monitoring' },
  { key: 'design', label: 'Theme and layout' },
  { key: 'content', label: 'Content' },
  { key: 'accountability', label: 'Accountability' },
  { key: 'data', label: 'Data and audit' },
  { key: 'hosting', label: 'Hosting' },
]);

// Implied actions: an editor can see, a manager can execute. Expanded on save and on evaluate.
const ACTION_IMPLIES = Object.freeze({
  'cases.edit': ['cases.view'],
  'cases.revoke': ['cases.view', 'cases.edit'],
  'punishments.manage_presets': ['punishments.execute'],
  'approvals.act': ['approvals.view'],
  'approvals.configure': ['approvals.view'],
  'applications.review': ['applications.view'],
  'applications.manage': ['applications.view', 'applications.review'],
  'members.notes': ['members.view'],
  'members.roles': ['members.view'],
  'tickets.manage': ['tickets.view'],
  'embeds.edit': ['embeds.view'],
  'embeds.webhooks': ['embeds.view', 'embeds.edit'],
  'monitoring.manage': ['monitoring.view'],
  'statuspages.manage': ['monitoring.view'],
  'accountability.review': ['accountability.view'],
  'accountability.configure': ['accountability.view', 'accountability.review'],
});

export const isActionKey = (key) => typeof key === 'string' && ACTION_KEY_SET.has(key);

// ---- Dashboard pages ------------------------------------------------------------------------

// Pages that only a bot owner can open. They mirror the hosting actions above.
export const INSTANCE_PAGE_KEYS = Object.freeze(['hosting', 'logs', 'backups', 'updates', 'branding', 'bot']);
const INSTANCE_PAGE_SET = new Set(INSTANCE_PAGE_KEYS);

// Pages added by the granular engine on top of the classic staff pages.
export const GRANULAR_PAGE_KEYS = Object.freeze([
  'members', 'applications', 'accountability', 'monitoring', 'statuspages',
  'webhooks', 'themes', 'layout', 'responses', 'commands',
  'hosting', 'logs', 'backups', 'updates', 'branding', 'permissions', 'bot',
]);

// Every page key the matrix accepts, classic staff pages first.
export const DASHBOARD_PAGE_KEYS = Object.freeze(
  [...new Set([...STAFF_PAGE_KEYS, ...GRANULAR_PAGE_KEYS])].filter((key) => typeof key === 'string'),
);
const PAGE_KEY_SET = new Set(DASHBOARD_PAGE_KEYS);

// Guild-side pages (everything a non-owner can open).
export const GUILD_PAGE_KEYS = Object.freeze(DASHBOARD_PAGE_KEYS.filter((key) => !INSTANCE_PAGE_SET.has(key)));

const page = (view = [], edit = []) => Object.freeze({ view: Object.freeze(view), edit: Object.freeze(edit) });

// Which actions a page grant implies. Used for legacy page-only staff rules and base access.
// Hosting actions are never produced here: pages map to guild actions only.
export const PAGE_PERMISSIONS = Object.freeze({
  overview: page(),
  insights: page(),
  appearance: page([], ['themes.manage']),
  modules: page([], ['modules.manage']),
  audit: page(['audit.view']),
  moderation: page(['cases.view'], ['cases.edit', 'punishments.execute']),
  modtools: page(['cases.view'], ['cases.edit']),
  automod: page(),
  honeypot: page(),
  logging: page(),
  welcome: page(),
  invites: page(),
  leveling: page(),
  starboard: page(),
  rolemenus: page(),
  suggestions: page(),
  autoresponder: page([], ['responses.edit']),
  autothreads: page(),
  events: page(),
  counting: page(),
  customcommands: page([], ['commands.manage']),
  alerts: page(),
  embeds: page(['embeds.view'], ['embeds.edit']),
  schedules: page(),
  minecraft: page(),
  music: page(),
  tickets: page(['tickets.view'], ['tickets.manage']),
  partnerships: page(['tickets.view'], ['tickets.manage']),
  tempvoice: page(),
  stats: page(),
  games: page(),
  broadcasts: page([], ['modules.manage']),
  newyear: page(),

  members: page(['members.view'], ['members.notes', 'members.roles']),
  applications: page(['applications.view'], ['applications.review', 'applications.manage']),
  accountability: page(['accountability.view'], ['accountability.review', 'accountability.configure']),
  monitoring: page(['monitoring.view'], ['monitoring.manage']),
  statuspages: page(['monitoring.view'], ['statuspages.manage']),
  webhooks: page(['embeds.view'], ['embeds.webhooks']),
  themes: page([], ['themes.manage']),
  layout: page([], ['layout.manage']),
  responses: page([], ['responses.edit']),
  commands: page([], ['commands.manage']),

  // Instance pages resolve to the hosting action, which is stripped for every guild rule.
  hosting: page([], ['hosting.control']),
  logs: page(['hosting.control'], ['hosting.control']),
  backups: page([], ['hosting.control']),
  updates: page([], ['hosting.control']),
  branding: page([], ['hosting.control']),
  permissions: page(),
  bot: page([], ['hosting.control']),
});

// ---- Helpers --------------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseJson(text, fallback) {
  if (typeof text !== 'string' || !text) return fallback;
  try {
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function sortedActions(set) {
  return ACTION_KEYS.filter((key) => set.has(key));
}

function expandActionSet(keys, { isOwner = false } = {}) {
  const out = new Set();
  const queue = [];
  for (const key of Array.isArray(keys) ? keys : []) {
    if (!ACTION_KEY_SET.has(key)) continue;
    if (key === 'hosting.control' && !isOwner) continue;
    if (out.has(key)) continue;
    out.add(key);
    queue.push(key);
  }
  while (queue.length) {
    const key = queue.pop();
    for (const implied of ACTION_IMPLIES[key] ?? []) {
      if (out.has(implied)) continue;
      out.add(implied);
      queue.push(implied);
    }
  }
  return out;
}

// Public preview of an action list after implication expansion, in display order.
export function expandActions(keys, { isOwner = false } = {}) {
  return sortedActions(expandActionSet(keys, { isOwner }));
}

// Drops unknown keys and `hosting.control` (unless isOwner), then expands implications.
export function sanitizeActions(input, { isOwner = false } = {}) {
  const requested = [];
  let strippedHosting = false;
  for (const key of Array.isArray(input) ? input : []) {
    if (typeof key !== 'string') continue;
    if (key === 'hosting.control') {
      strippedHosting = true;
      continue;
    }
    if (!ACTION_KEY_SET.has(key)) continue;
    requested.push(key);
  }
  return { actions: expandActions(requested, { isOwner }), strippedHosting };
}

function normalizePages(input) {
  const out = {};
  if (!isObject(input)) return out;
  for (const key of DASHBOARD_PAGE_KEYS) {
    if (!Object.hasOwn(input, key)) continue;
    const access = input[key];
    if (access === 'edit' || access === true) out[key] = 'edit';
    else if (access === 'view') out[key] = 'view';
  }
  return out;
}

export { normalizePages as sanitizePages };

function sortPages(pages) {
  const out = {};
  for (const key of DASHBOARD_PAGE_KEYS) {
    if (pages[key] === 'view' || pages[key] === 'edit') out[key] = pages[key];
  }
  return out;
}

// Guild rules may never reference an instance-only page, even as a stored no-op.
function guildPagesOnly(pages) {
  const out = {};
  for (const key of GUILD_PAGE_KEYS) if (pages[key]) out[key] = pages[key];
  return out;
}

// Edit wins over view when two roles grant the same page.
function mergePages(target, source) {
  for (const [key, access] of Object.entries(normalizePages(source))) {
    if (!PAGE_KEY_SET.has(key)) continue;
    if (access === 'edit' || !target[key]) target[key] = access;
  }
  return target;
}

function actionKeysFromPages(pages) {
  const keys = [];
  for (const [key, access] of Object.entries(pages)) {
    const mapping = PAGE_PERMISSIONS[key];
    if (!mapping) continue;
    keys.push(...mapping.view);
    if (access === 'edit') keys.push(...mapping.edit);
  }
  return keys.filter((key) => key !== 'hosting.control');
}

function pagesForScope({ includeInstance = false } = {}) {
  const source = includeInstance ? DASHBOARD_PAGE_KEYS : GUILD_PAGE_KEYS;
  return Object.fromEntries(source.map((key) => [key, 'edit']));
}

function legacyRulePages(rule) {
  const out = {};
  for (const entry of Array.isArray(rule?.pages) ? rule.pages : []) {
    const key = typeof entry === 'string' ? entry : entry?.page;
    if (!PAGE_KEY_SET.has(key)) continue;
    const access = typeof entry === 'string' ? 'view' : entry?.access;
    if (access === 'edit') out[key] = 'edit';
    else if (access === 'view' && out[key] !== 'edit') out[key] = 'view';
  }
  return out;
}

function memberRoleIds(member) {
  const roles = member?.roles;
  if (!roles) return [];
  if (roles.cache && typeof roles.cache.keys === 'function') return [...roles.cache.keys()].map(String);
  if (Array.isArray(roles)) return roles.map((role) => (typeof role === 'string' ? role : role?.id)).filter(Boolean).map(String);
  if (typeof roles.keys === 'function') return [...roles.keys()].map(String);
  return [];
}

function isGuildOwnerMember(member) {
  if (!member?.id) return false;
  const ownerId = member.guild?.ownerId;
  if (ownerId) return String(ownerId) === String(member.id);
  return Boolean(member.guild?.owner?.id && String(member.guild.owner.id) === String(member.id));
}

// ---- Role presets ---------------------------------------------------------------------------

function makePreset({ label, description, tier, grantable, actions = [], pages = {}, allPages = false, includeInstance = false }) {
  const pageMap = allPages
    ? pagesForScope({ includeInstance })
    : normalizePages(pages);
  const actionSet = expandActionSet([...actions, ...actionKeysFromPages(pageMap)], { isOwner: includeInstance });
  if (!includeInstance) actionSet.delete('hosting.control');
  return Object.freeze({
    label,
    description,
    tier,
    grantable: Boolean(grantable),
    actions: Object.freeze(sortedActions(actionSet)),
    pages: Object.freeze(sortPages(pageMap)),
  });
}

export const ROLE_PRESETS = Object.freeze({
  instance_owner: makePreset({
    label: 'Instance owner',
    description: 'Full control of the bot instance: hosting, logs, backups, updates and branding. Only bot owners get this.',
    tier: 'instance_owner',
    grantable: false,
    actions: ACTION_KEYS,
    allPages: true,
    includeInstance: true,
  }),
  server_owner: makePreset({
    label: 'Server owner',
    description: 'Full control of this server in the dashboard. Decided automatically by Discord.',
    tier: 'server_owner',
    grantable: false,
    actions: GUILD_ACTION_KEYS,
    allPages: true,
  }),
  server_admin: makePreset({
    label: 'Server admin',
    description: 'Every server setting, decided by Manage Server or Administrator.',
    tier: 'server_admin',
    grantable: false,
    actions: GUILD_ACTION_KEYS,
    allPages: true,
  }),
  senior_moderator: makePreset({
    label: 'Senior moderator',
    description: 'Cases, punishments, approvals and member notes, plus accountability view.',
    tier: 'staff',
    grantable: true,
    actions: [
      'cases.view', 'cases.edit', 'cases.revoke',
      'punishments.execute', 'punishments.manage_presets',
      'approvals.view', 'approvals.act',
      'members.view', 'members.notes',
      'accountability.view',
    ],
    pages: { overview: 'view', moderation: 'edit', members: 'view', accountability: 'view' },
  }),
  moderator: makePreset({
    label: 'Moderator',
    description: 'May view cases, run punishments and see members with notes.',
    tier: 'staff',
    grantable: true,
    actions: ['cases.view', 'punishments.execute', 'members.view', 'members.notes'],
    pages: { overview: 'view', moderation: 'view', members: 'view' },
  }),
  support_staff: makePreset({
    label: 'Support staff',
    description: 'Runs the ticket inbox and can look members up.',
    tier: 'staff',
    grantable: true,
    actions: ['tickets.view', 'tickets.manage', 'members.view'],
    pages: { overview: 'view', tickets: 'edit', members: 'view' },
  }),
  application_reviewer: makePreset({
    label: 'Application reviewer',
    description: 'Reads and answers applications, and can look members up.',
    tier: 'staff',
    grantable: true,
    actions: ['applications.view', 'applications.review', 'members.view'],
    pages: { overview: 'view', applications: 'view', members: 'view' },
  }),
  accountability_reviewer: makePreset({
    label: 'Accountability reviewer',
    description: 'Reads accountability reports and the audit log, and may export data.',
    tier: 'staff',
    grantable: true,
    actions: ['accountability.view', 'accountability.review', 'data.export', 'audit.view'],
    pages: { overview: 'view', accountability: 'view', audit: 'view' },
  }),
  custom: makePreset({
    label: 'Custom',
    description: 'Pick individual actions and pages.',
    tier: 'staff',
    grantable: true,
  }),
});

export const PRESET_KEYS = Object.freeze(Object.keys(ROLE_PRESETS));

// The presets a guild manager may assign to a role. Elevated tiers are decided by Discord.
export const GRANTABLE_PRESETS = Object.freeze([
  'senior_moderator',
  'moderator',
  'support_staff',
  'application_reviewer',
  'accountability_reviewer',
  'custom',
]);

const GRANTABLE_PRESET_SET = new Set(GRANTABLE_PRESETS);
export const isGrantablePreset = (preset) => typeof preset === 'string' && GRANTABLE_PRESET_SET.has(preset);

export const PERMISSION_TIERS = Object.freeze({
  instance_owner: 'Instance owner',
  server_owner: 'Server owner',
  server_admin: 'Server admin',
  staff: 'Staff',
});

// ---- Persistence ----------------------------------------------------------------------------

const MAX_RULES_PER_GUILD = 100;

function requireGuildId(guildId) {
  const gid = String(guildId ?? '').trim();
  if (!ID_RE.test(gid)) throw new UserError('That server could not be found.');
  return gid;
}

function ruleFromRow(row) {
  const rawPreset = typeof row.preset === 'string' ? row.preset : 'custom';
  return {
    guildId: String(row.guild_id),
    roleId: String(row.role_id),
    preset: isGrantablePreset(rawPreset) ? rawPreset : 'custom',
    actions: sanitizeActions(parseJson(row.actions_json, [])).actions,
    pages: sortPages(normalizePages(parseJson(row.pages_json, {}))),
    updatedAt: Number(row.updated_at) || 0,
  };
}

export function listGranularRoles(guildId) {
  const gid = String(guildId ?? '').trim();
  if (!ID_RE.test(gid)) return [];
  const rows = sql(
    'SELECT guild_id, role_id, preset, actions_json, pages_json, updated_at FROM granular_role_perms WHERE guild_id = ? ORDER BY role_id LIMIT ?',
  ).all(gid, MAX_RULES_PER_GUILD);
  return rows.map(ruleFromRow);
}

export function getGranularRole(guildId, roleId) {
  const gid = String(guildId ?? '').trim();
  const rid = String(roleId ?? '').trim();
  if (!ID_RE.test(gid) || !ID_RE.test(rid)) return null;
  const row = sql(
    'SELECT guild_id, role_id, preset, actions_json, pages_json, updated_at FROM granular_role_perms WHERE guild_id = ? AND role_id = ?',
  ).get(gid, rid);
  return row ? ruleFromRow(row) : null;
}

// Saves one role rule. `hosting.control` is always stripped, and an elevated preset is refused
// because instance and server owner access is never grantable from a guild.
export function saveGranularRole(guildId, { roleId, preset = 'custom', actions = [], pages = {} } = {}) {
  const gid = requireGuildId(guildId);
  const rid = String(roleId ?? '').trim();
  if (!ID_RE.test(rid)) throw new UserError('Choose a role to give these permissions to.');
  if (rid === gid) throw new UserError('The @everyone role cannot get dashboard permissions.');
  if (typeof preset === 'string' && Object.hasOwn(ROLE_PRESETS, preset) && !isGrantablePreset(preset)) {
    throw new UserError('Instance and server owner access is decided automatically and cannot be given to a role.');
  }

  const cleanPreset = isGrantablePreset(preset) ? preset : null;
  if (!cleanPreset) throw new UserError('Choose a role preset or the custom option.');

  const existing = sql(
    'SELECT role_id FROM granular_role_perms WHERE guild_id = ? AND role_id = ?',
  ).get(gid, rid);
  if (!existing) {
    const count = Number(sql('SELECT COUNT(*) AS count FROM granular_role_perms WHERE guild_id = ?').get(gid)?.count ?? 0);
    if (count >= MAX_RULES_PER_GUILD) {
      throw new UserError(`A server can give dashboard permissions to up to ${MAX_RULES_PER_GUILD} roles.`);
    }
  }

  const sanitized = sanitizeActions(actions);
  const suppliedPages = normalizePages(pages);
  let finalActions;
  let finalPages;

  if (cleanPreset === 'custom') {
    finalActions = sanitized.actions;
    finalPages = sortPages(guildPagesOnly(suppliedPages));
  } else {
    const definition = ROLE_PRESETS[cleanPreset];
    const set = expandActionSet(definition.actions, { isOwner: false });
    for (const key of sanitized.actions) set.add(key);
    set.delete('hosting.control');
    finalActions = sortedActions(set);
    finalPages = sortPages(guildPagesOnly(mergePages({ ...definition.pages }, suppliedPages)));
  }

  const strippedPages = Object.keys(suppliedPages).filter((key) => INSTANCE_PAGE_SET.has(key));
  const updatedAt = Date.now();
  sql(
    `INSERT INTO granular_role_perms (guild_id, role_id, preset, actions_json, pages_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, role_id) DO UPDATE SET
       preset = excluded.preset,
       actions_json = excluded.actions_json,
       pages_json = excluded.pages_json,
       updated_at = excluded.updated_at`,
  ).run(gid, rid, cleanPreset, JSON.stringify(finalActions), JSON.stringify(finalPages), updatedAt);

  return {
    guildId: gid,
    roleId: rid,
    preset: cleanPreset,
    actions: finalActions,
    pages: finalPages,
    updatedAt,
    strippedHosting: sanitized.strippedHosting,
    strippedPages,
  };
}

export function deleteGranularRole(guildId, roleId) {
  const gid = requireGuildId(guildId);
  const rid = String(roleId ?? '').trim();
  if (!ID_RE.test(rid)) return false;
  return sql('DELETE FROM granular_role_perms WHERE guild_id = ? AND role_id = ?').run(gid, rid).changes > 0;
}

// ---- Evaluator ------------------------------------------------------------------------------

function emptyResolution({ isOwner = false, guildId = null } = {}) {
  const owner = isOwner === true;
  return {
    allowed: owner,
    isOwner: owner,
    tier: owner ? 'instance_owner' : 'staff',
    guildId: guildId ?? null,
    userId: null,
    roleIds: [],
    manager: owner,
    actions: owner ? new Set(ACTION_KEYS) : new Set(),
    pages: owner ? pagesForScope({ includeInstance: true }) : {},
    sources: [],
  };
}

// The single backend authority for "what may this member do". It never trusts a stored row with
// hosting.control: non-owner tiers have it removed from both the action set and the page map.
export function resolveGranularPermissions({ member = null, isOwner = false, guildId = null, baseAccess = null, settings = null } = {}) {
  const owner = isOwner === true;
  const gid = String(guildId ?? member?.guild?.id ?? '').trim() || null;
  const roleIds = memberRoleIds(member);
  const permissions = member?.permissions;
  const manager = Boolean(baseAccess?.manager)
    || Boolean(permissions?.has?.(P.ManageGuild))
    || Boolean(permissions?.has?.(P.Administrator));
  const guildOwner = isGuildOwnerMember(member);

  const tier = owner
    ? 'instance_owner'
    : guildOwner
      ? 'server_owner'
      : manager
        ? 'server_admin'
        : 'staff';

  const actions = new Set();
  const pages = {};
  const sources = [];

  if (owner) {
    for (const key of ACTION_KEYS) actions.add(key);
    Object.assign(pages, pagesForScope({ includeInstance: true }));
  } else if (tier === 'server_owner' || tier === 'server_admin') {
    for (const key of GUILD_ACTION_KEYS) actions.add(key);
    Object.assign(pages, pagesForScope({ includeInstance: false }));
  } else {
    if (gid) {
      const roleSet = new Set(roleIds);

      // Granular rules saved from the dashboard, matched by any role the member has.
      for (const rule of listGranularRoles(gid)) {
        if (rule.roleId === gid || !roleSet.has(rule.roleId)) continue;
        const definition = ROLE_PRESETS[rule.preset];
        const ruleActions = rule.actions.length ? rule.actions : definition?.actions ?? [];
        const rulePages = Object.keys(rule.pages).length ? rule.pages : definition?.pages ?? {};
        for (const key of ruleActions) {
          if (key === 'hosting.control' || !ACTION_KEY_SET.has(key)) continue;
          actions.add(key);
        }
        mergePages(pages, rulePages);
        sources.push({ roleId: rule.roleId, preset: rule.preset, source: 'granular' });
      }

      // Legacy `settings.staff.roles`: page grants only, so map pages to their actions.
      let legacy = null;
      try {
        legacy = (settings ?? getGuild(gid))?.staff?.roles;
      } catch {
        legacy = null;
      }
      for (const rule of Array.isArray(legacy) ? legacy : []) {
        const roleId = String(rule?.role ?? '').trim();
        if (!roleId || roleId === gid || !roleSet.has(roleId)) continue;
        const granted = legacyRulePages(rule);
        mergePages(pages, granted);
        for (const key of actionKeysFromPages(granted)) actions.add(key);
        sources.push({ roleId, preset: 'legacy', source: 'legacy' });
      }
    }

    // Access already resolved elsewhere (src/access.js) is merged, never reduced.
    if (baseAccess?.allowed || baseAccess?.manager) {
      const basePages = normalizePages(baseAccess?.pages);
      mergePages(pages, basePages);
      for (const key of actionKeysFromPages(basePages)) actions.add(key);
      if (baseAccess?.manager) sources.push({ roleId: null, preset: 'server_admin', source: 'manager' });
    }
  }

  if (!owner) {
    actions.delete('hosting.control');
    for (const key of INSTANCE_PAGE_KEYS) delete pages[key];
  }

  const elevated = owner || tier === 'server_owner' || tier === 'server_admin';
  return {
    allowed: elevated || actions.size > 0 || Object.keys(pages).length > 0,
    isOwner: owner,
    tier,
    guildId: gid,
    userId: member?.id != null ? String(member.id) : null,
    roleIds,
    manager: elevated,
    actions,
    pages: sortPages(pages),
    sources,
  };
}

// `hosting.control` short-circuits to the owner flag, so a forged action set cannot grant it.
export function hasActionPermission(resolved, actionKey) {
  if (!resolved || typeof actionKey !== 'string' || !ACTION_KEY_SET.has(actionKey)) return false;
  if (actionKey === 'hosting.control') return resolved.isOwner === true;
  const granted = resolved.actions;
  if (granted instanceof Set) return granted.has(actionKey);
  if (Array.isArray(granted)) return granted.includes(actionKey);
  return Boolean(granted?.[actionKey]);
}

export function hasPagePermission(resolved, pageKey, level = 'view') {
  if (!resolved?.allowed || !PAGE_KEY_SET.has(pageKey)) return false;
  if (INSTANCE_PAGE_SET.has(pageKey) && resolved.isOwner !== true) return false;
  const access = resolved.pages?.[pageKey];
  const wantEdit = level === 'edit' || level === true;
  return wantEdit ? access === 'edit' : access === 'view' || access === 'edit';
}

export function serializeGranularPermissions(resolved) {
  if (!resolved) return { allowed: false, tier: 'staff', isOwner: false, manager: false, actions: [], pages: {} };
  return {
    allowed: Boolean(resolved.allowed),
    tier: resolved.tier,
    isOwner: resolved.isOwner === true,
    manager: Boolean(resolved.manager),
    actions: sortedActions(resolved.actions instanceof Set ? resolved.actions : new Set(resolved.actions ?? [])),
    pages: sortPages(resolved.pages ?? {}),
    sources: resolved.sources ?? [],
  };
}

// ---- Express middleware ---------------------------------------------------------------------

// Resolves the permission set for a request, caching it on req.granular. Reads the member, the
// owner flag, the guild and any access object set by the dashboard gate. Never throws.
export function granularPermissionsFor(req) {
  if (req?.granular) return req.granular;
  const guildId = req?.guild?.id ?? req?.params?.guildId ?? req?.member?.guild?.id ?? null;
  let resolved;
  try {
    resolved = resolveGranularPermissions({
      member: req?.member ?? null,
      isOwner: Boolean(req?.isOwner),
      guildId,
      baseAccess: req?.access ?? null,
    });
  } catch {
    resolved = emptyResolution({ isOwner: Boolean(req?.isOwner), guildId });
  }
  if (req) req.granular = resolved;
  return resolved;
}

// Populates req.granular without deciding anything; pair it with requireAction per route.
export function loadGranularPermissions() {
  return function granularPermissionLoader(req, res, next) {
    granularPermissionsFor(req);
    next();
  };
}

const DENY_FALLBACK = 'You do not have permission to do that.';
const HOSTING_DENIAL = 'Only the bot owner can control the hosting side of the bot.';

function denyMessage(actionKey) {
  if (actionKey === 'hosting.control') return HOSTING_DENIAL;
  const label = ACTION_PERMISSIONS[actionKey]?.label;
  if (!label) return DENY_FALLBACK;
  return `You do not have permission to ${label.charAt(0).toLowerCase()}${label.slice(1)}.`;
}

// Unauthorized attempts reach the audit log, throttled to one entry per member, guild and action
// per minute so a broken page cannot flood it. Logging problems never break the response.
const DENY_COOLDOWN_MS = 60_000;
const denySeen = new Map();

function requestUser(req) {
  const user = req?.user;
  if (!user) return null;
  const id = user.id ?? user.userId ?? user.user?.id;
  if (!id) return null;
  return {
    id: String(id),
    username: String(user.username ?? user.name ?? user.globalName ?? user.user?.username ?? 'Unknown').slice(0, 100),
  };
}

function recordDeniedAttempt(req, actionKey) {
  const guildId = req?.guild?.id ?? req?.member?.guild?.id ?? req?.params?.guildId ?? null;
  const user = requestUser(req);
  if (!guildId || !user) return;

  const key = `${guildId}:${user.id}:${actionKey}`;
  const now = Date.now();
  const last = denySeen.get(key);
  if (last !== undefined && now - last < DENY_COOLDOWN_MS) return;
  denySeen.set(key, now);

  if (denySeen.size > 500) {
    for (const [entry, at] of denySeen) if (now - at >= DENY_COOLDOWN_MS) denySeen.delete(entry);
    if (denySeen.size > 500) denySeen.delete(denySeen.keys().next().value);
  }

  try {
    recordAudit(guildId, user, 'permissions', `Blocked ${actionKey}`);
  } catch {
    // The audit log must never turn a 403 into a 500.
  }
}

function deny(res, actionKey) {
  if (typeof res?.status === 'function') return res.status(403).json({ error: denyMessage(actionKey) });
  if (typeof res?.sendStatus === 'function') return res.sendStatus(403);
  return undefined;
}

// Express middleware: requireAction('cases.view') answers 403 { error } when the member lacks it.
// `record: false` keeps the attempt out of the audit log.
export function requireAction(actionKey, { record = true } = {}) {
  if (!isActionKey(actionKey)) throw new UserError(`Unknown permission: ${actionKey}`);
  return function granularActionGate(req, res, next) {
    const resolved = granularPermissionsFor(req);
    if (hasActionPermission(resolved, actionKey)) return next();
    if (record) recordDeniedAttempt(req, actionKey);
    return deny(res, actionKey);
  };
}
