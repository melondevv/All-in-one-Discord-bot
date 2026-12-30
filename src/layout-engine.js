// Dashboard navigation, widget layouts and the live data behind every widget.
//
// A saved navigation changes labels, icons, order and visibility only. It never changes who may
// open a page: the API still checks that separately. Critical pages (security, permissions, staff
// and the bot's own controls) can never be hidden.
//
// Every widget passes two gates: the page grant from access.js, and, for host-only widgets, the bot
// owner. A widget that fails either gate answers with { denied: true } and nothing else, so a
// layout can never be used to read data the member could not open the page for.
//
// Layouts are stored per scope in the key/value table:
//   user   -> "guildId:userId"   (that member, in that server)
//   role   -> "guildId:roleId"
//   guild  -> guild ID
//   global -> "global"
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { canViewPage } from './access.js';
import { getDailySeries } from './analytics.js';
import { kv, sql } from './db.js';
import { getLogs } from './diagnostics.js';
import { ICONS } from './icons.js';
import { formatDuration, truncate, UserError } from './util.js';

const DAY_MS = 86_400_000;
const SCOPE_VERSION = 1;
const LAYOUT_COLUMNS = 3;
const MAX_WIDGETS = 24;
const MAX_LINKS = 12;
const MAX_ACTIONS = 12;
const MAX_CATEGORIES = 12;
const MAX_LABEL = 40;
const MAX_TITLE = 60;
const MAX_NOTE = 2000;

export const LAYOUT_MODES = Object.freeze(['sidebar', 'compact', 'topbar']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (message) => {
  throw new UserError(message);
};

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

function cleanText(value, max, what) {
  if (typeof value !== 'string') fail(`The ${what} must be text.`);
  const clean = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) fail(`The ${what} cannot be empty.`);
  if (clean.length > max) fail(`The ${what} can be at most ${max} characters.`);
  return clean;
}

function noteText(value) {
  if (typeof value !== 'string') fail('The note must be text.');
  const clean = value
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .trim();
  if (clean.length > MAX_NOTE) fail(`The note can be at most ${MAX_NOTE} characters.`);
  return clean;
}

function iconName(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !Object.hasOwn(ICONS, value.trim())) fail('Pick an icon from the icon list.');
  return value.trim();
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

// A full web address the dashboard may link to. Only https, and never one that hides its host
// behind a username or password.
function httpsUrl(value, what) {
  if (typeof value !== 'string') fail(`${what} must be a web address starting with https://.`);
  const raw = value.trim();
  if (raw.length > 200) fail(`${what} can be at most 200 characters.`);
  if (/\s/.test(raw)) fail(`${what} cannot contain spaces.`);
  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== 'https:' || !parsed.hostname) fail(`${what} must be a full address starting with https://.`);
  if (parsed.username || parsed.password) fail(`${what} cannot contain a username or password.`);
  return raw;
}

function referenceId(value, index, prefix, used) {
  let id = typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,23}$/i.test(value.trim()) ? value.trim().toLowerCase() : `${prefix}-${index + 1}`;
  while (used.has(id)) id = `${id}-${index + 1}`;
  used.add(id);
  return id;
}

// ---- Pages -----------------------------------------------------------------------------------

// Every dashboard page, in the order it appears when nothing is customised. `group` is a menu
// group ID from NAV_GROUPS below.
export const NAV_GROUPS = Object.freeze([
  { id: 'server', label: 'Server', icon: 'layout-dashboard', order: 0 },
  { id: 'safety', label: 'Safety', icon: 'shield-check', order: 1 },
  { id: 'community', label: 'Community', icon: 'users', order: 2 },
  { id: 'tools', label: 'Tools', icon: 'settings', order: 3 },
]);

export const NAV_PAGES = Object.freeze([
  { key: 'overview', label: 'Overview', icon: 'layout-dashboard', group: 'server' },
  { key: 'insights', label: 'Insights', icon: 'activity', group: 'server' },
  { key: 'appearance', label: 'Appearance', icon: 'palette', group: 'server' },
  { key: 'renamer', label: 'Bulk Rename', icon: 'pencil', group: 'server' },
  { key: 'modules', label: 'Modules', icon: 'sliders-horizontal', group: 'server' },
  { key: 'audit', label: 'Audit log', icon: 'history', group: 'server' },
  { key: 'staff', label: 'Staff access', icon: 'shield-check', group: 'server' },
  { key: 'bot', label: 'Bot settings', icon: 'bot', group: 'server' },
  { key: 'moderation', label: 'Moderation', icon: 'gavel', group: 'safety' },
  { key: 'modtools', label: 'Moderation tools', icon: 'shield-alert', group: 'safety' },
  { key: 'automod', label: 'Automod', icon: 'shield-alert', group: 'safety' },
  { key: 'honeypot', label: 'Honeypot trap', icon: 'shield-alert', group: 'safety' },
  { key: 'logging', label: 'Logging', icon: 'scroll-text', group: 'safety' },
  { key: 'welcome', label: 'Welcome', icon: 'hand', group: 'community' },
  { key: 'invites', label: 'Invite tracker', icon: 'user-plus', group: 'community' },
  { key: 'leveling', label: 'Leveling', icon: 'chevrons-up', group: 'community' },
  { key: 'starboard', label: 'Starboard', icon: 'star', group: 'community' },
  { key: 'rolemenus', label: 'Role menus', icon: 'mouse-pointer-click', group: 'community' },
  { key: 'suggestions', label: 'Suggestions', icon: 'lightbulb', group: 'community' },
  { key: 'autoresponder', label: 'Auto responses', icon: 'message-square-text', group: 'community' },
  { key: 'autothreads', label: 'Auto threads', icon: 'messages-square', group: 'community' },
  { key: 'events', label: 'Event announcements', icon: 'calendar', group: 'community' },
  { key: 'counting', label: 'Counting', icon: 'hash', group: 'community' },
  { key: 'games', label: 'Games', icon: 'gamepad-2', group: 'community' },
  { key: 'customcommands', label: 'Custom commands', icon: 'code', group: 'community' },
  { key: 'alerts', label: 'Social alerts', icon: 'radio', group: 'community' },
  { key: 'broadcasts', label: 'Mass DM', icon: 'send', group: 'community' },
  { key: 'newyear', label: 'New Year countdown', icon: 'calendar', group: 'community' },
  { key: 'embeds', label: 'Embed builder', icon: 'layout-template', group: 'tools' },
  { key: 'schedules', label: 'Schedules', icon: 'calendar-clock', group: 'tools' },
  { key: 'minecraft', label: 'Minecraft', icon: 'gamepad-2', group: 'tools' },
  { key: 'music', label: 'Music', icon: 'music', group: 'tools' },
  { key: 'tickets', label: 'Tickets', icon: 'ticket', group: 'tools' },
  { key: 'partnerships', label: 'Partnerships', icon: 'users', group: 'tools' },
  { key: 'tempvoice', label: 'Temp voice', icon: 'mic', group: 'tools' },
  { key: 'stats', label: 'Server stats', icon: 'chart-column', group: 'tools' },
  { key: 'permissions', label: 'Permissions', icon: 'shield-check', group: 'tools' },
  { key: 'workflows', label: 'Workflows', icon: 'zap', group: 'tools' },
  { key: 'import', label: 'Import', icon: 'download', group: 'tools' },
]);

const PAGE_BY_KEY = new Map(NAV_PAGES.map((page) => [page.key, page]));
const GROUP_BY_ID = new Map(NAV_GROUPS.map((group) => [group.id, group]));

// Pages that stay in the menu whatever a saved navigation says. Hiding a security page would let
// a layout make a permissions editor look like it does not exist, so these are always shown.
export const CRITICAL_PAGE_KEYS = Object.freeze(['overview', 'moderation', 'audit', 'staff', 'permissions', 'import', 'bot']);

export const isNavPageKey = (key) => PAGE_BY_KEY.has(String(key ?? ''));

function navPageKey(value, what) {
  const key = String(value ?? '').trim();
  if (!PAGE_BY_KEY.has(key)) fail(`${what} must point at one of the dashboard pages.`);
  return key;
}

// ---- Default navigation ----------------------------------------------------------------------

const DEFAULT_CATEGORIES = NAV_GROUPS.map((group) => ({
  id: group.id,
  label: group.label,
  icon: group.icon,
  order: group.order,
}));

const DEFAULT_NAV_ITEMS = NAV_PAGES.map((page, index) => ({
  key: page.key,
  label: page.label,
  icon: page.icon,
  category: page.group,
  order: index,
  hidden: false,
}));

export const DEFAULT_NAV_CONFIG = deepFreeze({
  layoutMode: 'sidebar',
  defaultLandingPage: 'overview',
  collapsedCategories: [],
  categories: DEFAULT_CATEGORIES,
  items: DEFAULT_NAV_ITEMS,
  customLinks: [],
});

export function defaultNavigationConfig() {
  return { ...structuredClone(DEFAULT_NAV_CONFIG), source: 'default' };
}

// ---- Navigation validation -------------------------------------------------------------------

const CATEGORY_ID = /^[a-z0-9][a-z0-9-]{0,23}$/;
const CUSTOM_CATEGORY_ID = /^custom-[a-z0-9][a-z0-9-]{0,16}$/;
const BUILT_IN_CATEGORY_IDS = new Set(NAV_GROUPS.map((group) => group.id));

function validateCategories(value) {
  if (value === undefined) return structuredClone(DEFAULT_CATEGORIES);
  if (!Array.isArray(value) || value.length > MAX_CATEGORIES) fail(`You can have up to ${MAX_CATEGORIES} menu groups.`);

  const byId = new Map();
  for (const [index, raw] of value.entries()) {
    if (!isObject(raw)) fail(`Menu group ${index + 1} is not valid.`);
    const id = String(raw.id ?? '').trim().toLowerCase();
    if (!CATEGORY_ID.test(id)) fail('Menu group IDs can only use lowercase letters, numbers and dashes.');
    const builtIn = BUILT_IN_CATEGORY_IDS.has(id);
    if (!builtIn && !CUSTOM_CATEGORY_ID.test(id)) fail('Custom menu groups need an ID that starts with custom-.');
    if (byId.has(id)) fail('Two menu groups have the same ID.');
    const fallback = builtIn ? GROUP_BY_ID.get(id) : null;
    byId.set(id, {
      id,
      label: cleanText(raw.label ?? fallback?.label ?? '', MAX_LABEL, `name of menu group ${index + 1}`),
      icon: iconName(raw.icon, fallback?.icon ?? 'tag'),
      order: clampInt(raw.order, 0, 999, index),
    });
  }

  // The four built-in groups always exist, even when an older saved navigation leaves one out.
  for (const category of DEFAULT_CATEGORIES) {
    if (!byId.has(category.id)) byId.set(category.id, structuredClone(category));
  }
  return [...byId.values()]
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    .map((category, index) => ({ ...category, order: index }));
}

function validateNavItems(value, categoryIds) {
  const provided = new Map();
  if (value !== undefined) {
    if (!Array.isArray(value) || value.length > NAV_PAGES.length) fail('The menu has too many entries.');
    for (const [index, raw] of value.entries()) {
      if (!isObject(raw)) fail(`Menu entry ${index + 1} is not valid.`);
      const key = navPageKey(raw.key ?? raw.page, `Menu entry ${index + 1}`);
      if (provided.has(key)) fail(`The ${PAGE_BY_KEY.get(key).label} page appears twice in the menu.`);
      provided.set(key, raw);
    }
  }

  const items = NAV_PAGES.map((page, index) => {
    const raw = provided.get(page.key) ?? {};
    const category = raw.category === undefined ? page.group : String(raw.category);
    if (!categoryIds.has(category)) fail(`Pick one of your menu groups for ${page.label}.`);
    return {
      key: page.key,
      label: cleanText(raw.label ?? page.label, MAX_LABEL, `${page.label} label`),
      icon: iconName(raw.icon, page.icon),
      category,
      order: clampInt(raw.order, 0, 999, index),
      // A critical page is always shown, whatever the request asked for.
      hidden: CRITICAL_PAGE_KEYS.includes(page.key) ? false : raw.hidden === true,
    };
  });

  return items
    .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
    .map((item, index) => ({ ...item, order: index }));
}

function validateLandingPage(value, items) {
  if (value === undefined || value === null || value === '') return DEFAULT_NAV_CONFIG.defaultLandingPage;
  const key = navPageKey(value, 'The start page');
  const item = items.find((entry) => entry.key === key);
  if (item?.hidden) fail(`The ${PAGE_BY_KEY.get(key).label} page is hidden. Show it first, or pick another start page.`);
  return key;
}

function validateCollapsed(value, categoryIds) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('The list of closed menu groups is not valid.');
  const out = [];
  for (const entry of value) {
    if (typeof entry === 'string' && categoryIds.has(entry) && !out.includes(entry)) out.push(entry);
    if (out.length >= MAX_CATEGORIES) break;
  }
  return out;
}

function validateLinks(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LINKS) fail(`You can add up to ${MAX_LINKS} links.`);

  const usedIds = new Set();
  return value.map((raw, index) => {
    if (!isObject(raw)) fail(`Link ${index + 1} is not valid.`);
    const label = cleanText(raw.label ?? '', MAX_LABEL, `name of link ${index + 1}`);
    const icon = iconName(raw.icon, 'link');
    const external = raw.url === undefined || raw.url === null || raw.url === '' ? null : httpsUrl(raw.url, `Link ${index + 1}`);
    const internal = external ? null : navPageKey(raw.page, `Link ${index + 1}`);
    if (!external && !internal) fail(`Link ${index + 1} needs a web address starting with https:// or a dashboard page.`);
    return {
      id: referenceId(raw.id, index, 'link', usedIds),
      label,
      icon,
      ...(external ? { url: external } : { page: internal }),
    };
  });
}

function validateActions(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ACTIONS) fail(`You can add up to ${MAX_ACTIONS} shortcuts.`);

  const usedIds = new Set();
  return value.map((raw, index) => {
    if (!isObject(raw)) fail(`Shortcut ${index + 1} is not valid.`);
    const page = navPageKey(raw.page, `Shortcut ${index + 1}`);
    return {
      id: referenceId(raw.id, index, 'action', usedIds),
      label: cleanText(raw.label ?? '', MAX_LABEL, `name of shortcut ${index + 1}`),
      page,
      icon: iconName(raw.icon, PAGE_BY_KEY.get(page).icon),
    };
  });
}

function pickLayoutMode(value) {
  if (value === undefined) return DEFAULT_NAV_CONFIG.layoutMode;
  if (!LAYOUT_MODES.includes(value)) fail('The menu layout must be sidebar, compact or top bar.');
  return value;
}

// Checks a complete navigation config and returns its cleaned form. Missing fields fall back to
// the defaults, so a partial save can never delete a page from the menu.
export function validateNavigationConfig(input) {
  if (!isObject(input)) fail('The navigation settings are not valid.');
  const categories = validateCategories(input.categories);
  const categoryIds = new Set(categories.map((category) => category.id));
  const items = validateNavItems(input.items, categoryIds);
  return {
    layoutMode: pickLayoutMode(input.layoutMode),
    defaultLandingPage: validateLandingPage(input.defaultLandingPage, items),
    collapsedCategories: validateCollapsed(input.collapsedCategories, categoryIds),
    categories,
    items,
    customLinks: validateLinks(input.customLinks),
  };
}

// ---- Navigation persistence ------------------------------------------------------------------

const SCOPE_TYPES = new Set(['global', 'guild', 'role', 'user']);
const SCOPE_ID = /^[A-Za-z0-9:_-]{1,64}$/;
const DISCORD_ID = /^[A-Za-z0-9_-]{1,32}$/;

function normalizeScope(scopeType, scopeId) {
  const type = String(scopeType ?? '').trim().toLowerCase();
  if (!SCOPE_TYPES.has(type)) fail('Choose where to save this: the dashboard, this server, a role or yourself.');
  if (type === 'global') return { type, id: 'global' };
  const id = String(scopeId ?? '').trim();
  if (!SCOPE_ID.test(id)) fail('That is not a valid place to save this layout.');
  return { type, id };
}

// A user scope is always "guildId:userId", so the same member can arrange each server differently.
function userScopeId(guildId, userId) {
  const guild = String(guildId ?? '').trim();
  const user = String(userId ?? '').trim();
  if (!DISCORD_ID.test(guild) || !DISCORD_ID.test(user)) return null;
  return `${guild}:${user}`;
}

const cleanId = (value) => (DISCORD_ID.test(String(value ?? '').trim()) ? String(value).trim() : null);

function scopeKey(kind, scopeType, scopeId) {
  return `dashboard:${kind}:${scopeType}:${scopeId}`;
}

function actorId(actor) {
  if (!actor) return null;
  const id = typeof actor === 'string' ? actor : actor.id;
  return typeof id === 'string' && DISCORD_ID.test(id) ? id : null;
}

function readNavigationScope(type, id) {
  const record = kv.get(scopeKey('nav', type, id));
  if (!isObject(record) || record.version !== SCOPE_VERSION) return null;
  try {
    return validateNavigationConfig(record.config);
  } catch {
    return null;
  }
}

// The navigation for one member: their own choices, then the server's, then the bot-wide default.
export function getNavigationConfig(guildId = null, userId = null) {
  const guild = cleanId(guildId);
  const scopes = [
    ['user', userScopeId(guild, userId)],
    ['guild', guild],
    ['global', 'global'],
  ];
  for (const [type, id] of scopes) {
    if (!id) continue;
    const config = readNavigationScope(type, id);
    if (config) return { ...config, source: type };
  }
  return defaultNavigationConfig();
}

export function saveNavigationConfig(scopeType, scopeId, config, actor = null) {
  const scope = normalizeScope(scopeType, scopeId);
  const clean = validateNavigationConfig(config);
  const updatedAt = Date.now();
  kv.set(scopeKey('nav', scope.type, scope.id), {
    version: SCOPE_VERSION,
    config: clean,
    updatedAt,
    actorId: actorId(actor),
  });
  return { scope, config: clean, updatedAt };
}

// ---- Widget registry -------------------------------------------------------------------------

const CONFIG_FIELDS = {
  title: (value) => cleanText(value, MAX_TITLE, 'widget title'),
  icon: (value) => iconName(value, 'activity'),
  range: (value) => (value === '30d' ? '30d' : '7d'),
  limit: (value) => clampInt(value, 1, 20, 5),
  level: (value) => (value === 'error' || value === 'warn' ? value : 'all'),
  text: noteText,
  links: validateLinks,
  actions: validateActions,
};

export const WIDGET_REGISTRY = deepFreeze([
  {
    id: 'total_members',
    type: 'stat',
    title: 'Members',
    description: 'How many members the server has, split into people and bots.',
    defaultW: 1,
    defaultH: 1,
    requiredPage: 'overview',
    ownerOnly: false,
    configurableFields: ['title', 'icon'],
  },
  {
    id: 'online_members',
    type: 'stat',
    title: 'Online now',
    description: 'Members the bot currently sees online, idle or busy.',
    defaultW: 1,
    defaultH: 1,
    requiredPage: 'overview',
    ownerOnly: false,
    configurableFields: ['title', 'icon'],
  },
  {
    id: 'member_growth',
    type: 'chart',
    title: 'Member growth',
    description: 'Joins against leaves for the last 7 or 30 days.',
    defaultW: 2,
    defaultH: 1,
    requiredPage: 'overview',
    ownerOnly: false,
    configurableFields: ['title', 'range'],
  },
  {
    id: 'active_tickets',
    type: 'stat',
    title: 'Open tickets',
    description: 'Tickets that are open right now, and how many nobody has claimed.',
    defaultW: 1,
    defaultH: 1,
    requiredPage: 'tickets',
    ownerOnly: false,
    configurableFields: ['title', 'icon'],
  },
  {
    id: 'recent_cases',
    type: 'list',
    title: 'Recent cases',
    description: 'The newest moderation cases with the action, member and reason.',
    defaultW: 2,
    defaultH: 1,
    requiredPage: 'moderation',
    ownerOnly: false,
    configurableFields: ['title', 'limit'],
  },
  {
    id: 'pending_approvals',
    type: 'list',
    title: 'Waiting for approval',
    description: 'Punishment requests still waiting for a staff decision.',
    defaultW: 1,
    defaultH: 1,
    requiredPage: 'moderation',
    ownerOnly: false,
    configurableFields: ['title', 'limit'],
  },
  {
    id: 'pending_applications',
    type: 'list',
    title: 'Pending applications',
    description: 'Applications submitted through a form that nobody has reviewed yet.',
    defaultW: 1,
    defaultH: 1,
    requiredPage: 'moderation',
    ownerOnly: false,
    configurableFields: ['title', 'limit'],
  },
  {
    id: 'staff_activity',
    type: 'list',
    title: 'Staff activity',
    description: 'The last dashboard actions by staff, from the audit log.',
    defaultW: 2,
    defaultH: 1,
    requiredPage: 'audit',
    ownerOnly: false,
    configurableFields: ['title', 'limit', 'range'],
  },
  {
    id: 'monitoring_status',
    type: 'status',
    title: 'Monitor status',
    description: 'How many of the server monitors are up, down or still unknown.',
    defaultW: 1,
    defaultH: 1,
    requiredPage: 'stats',
    ownerOnly: false,
    configurableFields: ['title', 'limit'],
  },
  {
    id: 'bot_uptime',
    type: 'stat',
    title: 'Uptime',
    description: 'How long the Discord connection and the bot process have been running.',
    defaultW: 1,
    defaultH: 1,
    requiredPage: 'overview',
    ownerOnly: false,
    configurableFields: ['title', 'icon'],
  },
  {
    id: 'cpu_usage',
    type: 'stat',
    title: 'CPU load',
    description: 'Host load average and the share this process uses. Owner only.',
    defaultW: 1,
    defaultH: 1,
    requiredPage: 'bot',
    ownerOnly: true,
    configurableFields: ['title', 'icon'],
  },
  {
    id: 'ram_usage',
    type: 'stat',
    title: 'Memory',
    description: 'Memory used by the bot process and by the host machine.',
    defaultW: 1,
    defaultH: 1,
    requiredPage: 'overview',
    ownerOnly: false,
    configurableFields: ['title', 'icon'],
  },
  {
    id: 'recent_logs',
    type: 'list',
    title: 'Recent warnings',
    description: 'Recent warnings and errors, with secrets already removed. Owner only.',
    defaultW: 2,
    defaultH: 1,
    requiredPage: 'bot',
    ownerOnly: true,
    configurableFields: ['title', 'limit', 'level'],
  },
  {
    id: 'recent_announcements',
    type: 'list',
    title: 'Announcements',
    description: 'Scheduled messages and server events that are coming up.',
    defaultW: 2,
    defaultH: 1,
    requiredPage: 'events',
    ownerOnly: false,
    configurableFields: ['title', 'limit'],
  },
  {
    id: 'quick_actions',
    type: 'actions',
    title: 'Quick actions',
    description: 'Shortcuts to the pages a member may open.',
    defaultW: 2,
    defaultH: 1,
    requiredPage: 'overview',
    ownerOnly: false,
    configurableFields: ['title', 'actions'],
  },
  {
    id: 'security_alerts',
    type: 'list',
    title: 'Security alerts',
    description: 'Open accountability cases, or recent permission changes when there are none.',
    defaultW: 2,
    defaultH: 1,
    requiredPage: 'moderation',
    ownerOnly: false,
    configurableFields: ['title', 'limit'],
  },
  {
    id: 'custom_text',
    type: 'text',
    title: 'Note',
    description: 'A note for whoever opens the dashboard: plain text or Markdown.',
    defaultW: 2,
    defaultH: 1,
    requiredPage: 'overview',
    ownerOnly: false,
    configurableFields: ['title', 'text', 'icon'],
  },
  {
    id: 'custom_links',
    type: 'links',
    title: 'Links',
    description: 'A short list of web addresses or dashboard pages.',
    defaultW: 1,
    defaultH: 1,
    requiredPage: 'overview',
    ownerOnly: false,
    configurableFields: ['title', 'links', 'icon'],
  },
  {
    id: 'charts_stats',
    type: 'chart',
    title: 'Activity',
    description: 'Messages, commands and voice minutes for the last 7 or 30 days.',
    defaultW: 2,
    defaultH: 1,
    requiredPage: 'insights',
    ownerOnly: false,
    configurableFields: ['title', 'range'],
  },
]);

export const WIDGET_TYPES = new Map(WIDGET_REGISTRY.map((widget) => [widget.id, widget]));

export const WIDGET_IDS = Object.freeze(WIDGET_REGISTRY.map((widget) => widget.id));

// ---- Widget layout validation ----------------------------------------------------------------

const DEFAULT_LAYOUT_ITEMS = deepFreeze([
  { instanceId: 'w-members', type: 'total_members', title: 'Members', x: 0, y: 0, w: 1, h: 1, order: 0, config: {} },
  { instanceId: 'w-online', type: 'online_members', title: 'Online now', x: 1, y: 0, w: 1, h: 1, order: 1, config: {} },
  { instanceId: 'w-uptime', type: 'bot_uptime', title: 'Uptime', x: 2, y: 0, w: 1, h: 1, order: 2, config: {} },
  { instanceId: 'w-growth', type: 'member_growth', title: 'Member growth', x: 0, y: 1, w: 2, h: 1, order: 3, config: { range: '7d' } },
  { instanceId: 'w-tickets', type: 'active_tickets', title: 'Open tickets', x: 2, y: 1, w: 1, h: 1, order: 4, config: {} },
  { instanceId: 'w-activity', type: 'charts_stats', title: 'Activity', x: 0, y: 2, w: 2, h: 1, order: 5, config: { range: '7d' } },
  { instanceId: 'w-actions', type: 'quick_actions', title: 'Quick actions', x: 2, y: 2, w: 1, h: 1, order: 6, config: {} },
  { instanceId: 'w-cases', type: 'recent_cases', title: 'Recent cases', x: 0, y: 3, w: 3, h: 1, order: 7, config: { limit: 5 } },
]);

export const DEFAULT_WIDGET_LAYOUT = deepFreeze({ columns: LAYOUT_COLUMNS, items: DEFAULT_LAYOUT_ITEMS });

export const MAX_WIDGET_INSTANCES = MAX_WIDGETS;

function widgetConfig(widget, value) {
  if (!isObject(value)) return {};
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!widget.configurableFields.includes(key)) continue;
    const field = CONFIG_FIELDS[key];
    if (!field) continue;
    out[key] = field(raw);
  }
  return out;
}

// Checks up to 24 widget instances and returns them in grid order. Coordinates that fall outside
// the three-column grid are pulled back in, so a stale layout still opens instead of failing.
export function validateWidgetLayout(input) {
  const list = Array.isArray(input) ? input : input?.items;
  if (!Array.isArray(list)) fail('The widget layout is not valid.');
  if (list.length > MAX_WIDGETS) fail(`A dashboard can hold up to ${MAX_WIDGETS} widgets.`);

  const instanceIds = new Set();
  const items = list.map((raw, index) => {
    if (!isObject(raw)) fail(`Widget ${index + 1} is not valid.`);
    const widget = WIDGET_TYPES.get(String(raw.type ?? ''));
    if (!widget) fail(`Widget ${index + 1} is not one of the available widgets.`);

    const width = clampInt(raw.w, 1, 3, widget.defaultW);
    const height = clampInt(raw.h, 1, 2, widget.defaultH);
    const x = clampInt(raw.x, 0, LAYOUT_COLUMNS - width, 0);
    const y = clampInt(raw.y, 0, 200, 0);
    const title = raw.title === undefined || raw.title === null || raw.title === '' ? widget.title : cleanText(raw.title, MAX_TITLE, 'widget title');

    return {
      instanceId: referenceId(raw.instanceId, index, `w-${widget.id}`, instanceIds),
      type: widget.id,
      title,
      x,
      y,
      w: width,
      h: height,
      order: clampInt(raw.order, 0, 999, index),
      config: widgetConfig(widget, raw.config),
    };
  });

  return items
    .sort((a, b) => a.order - b.order || a.y - b.y || a.x - b.x)
    .map((item, index) => ({ ...item, order: index }));
}

// ---- Widget layout persistence ---------------------------------------------------------------

function readWidgetScope(type, id) {
  const record = kv.get(scopeKey('widgets', type, id));
  if (!isObject(record) || record.version !== SCOPE_VERSION) return null;
  try {
    return validateWidgetLayout(record.items);
  } catch {
    return null;
  }
}

// The layout for one member: their own, then their roles (highest first), then the server, then
// the bot-wide default.
export function getWidgetLayout({ guildId = null, roleIds = [], userId = null, roleId = null } = {}) {
  const guild = cleanId(guildId);
  const roles = [];
  const addRole = (value) => {
    const id = cleanId(value);
    if (id && !roles.includes(id)) roles.push(id);
  };
  if (roleId) addRole(roleId);
  for (const value of Array.isArray(roleIds) ? roleIds : roleIds ? [roleIds] : []) addRole(value);

  const scopes = [];
  const user = userScopeId(guild, userId);
  if (user) scopes.push(['user', user]);
  for (const id of roles.slice(0, 250)) if (guild) scopes.push(['role', `${guild}:${id}`]);
  if (guild) scopes.push(['guild', guild]);
  scopes.push(['global', 'global']);

  for (const [type, id] of scopes) {
    const items = readWidgetScope(type, id);
    if (items) return { columns: LAYOUT_COLUMNS, items, source: type };
  }
  return { columns: LAYOUT_COLUMNS, items: structuredClone(DEFAULT_LAYOUT_ITEMS), source: 'default' };
}

export function saveWidgetLayout(scopeType, scopeId, layout, actor = null) {
  const scope = normalizeScope(scopeType, scopeId);
  const items = validateWidgetLayout(layout);
  const updatedAt = Date.now();
  kv.set(scopeKey('widgets', scope.type, scope.id), {
    version: SCOPE_VERSION,
    columns: LAYOUT_COLUMNS,
    items,
    updatedAt,
    actorId: actorId(actor),
  });
  return { scope, columns: LAYOUT_COLUMNS, items, updatedAt };
}

// ---- Live widget data ------------------------------------------------------------------------

const configLimit = (value, fallback) => clampInt(value, 1, 20, fallback);

const guildIdOf = (guild) => cleanId(guild?.id);

function zeroSeries(days) {
  const out = [];
  const today = Date.now();
  for (let index = days - 1; index >= 0; index -= 1) {
    out.push({
      day: new Date(today - index * DAY_MS).toISOString().slice(0, 10),
      joins: 0,
      leaves: 0,
      messages: 0,
      voiceMinutes: 0,
      commands: 0,
    });
  }
  return out;
}

function safeSeries(guildId, days) {
  if (!guildId) return zeroSeries(days);
  try {
    return getDailySeries(guildId, days).series;
  } catch {
    return zeroSeries(days);
  }
}

function memberCounts(guild) {
  const cache = guild?.members?.cache;
  const total = Number(guild?.memberCount) || cache?.size || 0;
  const cached = cache?.size ?? 0;
  let humans = 0;
  let bots = 0;
  // Counting every cached member is fine for normal servers; skip absurd caches.
  if (cache && cached <= 20_000) {
    for (const member of cache.values()) {
      if (member?.user?.bot) bots += 1;
      else humans += 1;
    }
  }
  return {
    total,
    humans,
    bots,
    cached,
    approximate: !cache || cached < total,
  };
}

function presenceCounts(guild) {
  const cache = guild?.presences?.cache;
  const byStatus = { online: 0, idle: 0, dnd: 0, offline: 0 };
  if (!cache) return { count: 0, byStatus, approximate: true };
  for (const presence of cache.values()) {
    const status = presence?.status === 'invisible' ? 'offline' : presence?.status;
    if (status && Object.hasOwn(byStatus, status)) byStatus[status] += 1;
  }
  return {
    count: byStatus.online + byStatus.idle + byStatus.dnd,
    byStatus,
    approximate: cache.size < (Number(guild?.memberCount) || 0),
  };
}

// Process CPU share needs two samples to mean anything; the first call reports null.
let lastCpuSample = null;

function processCpuPercent(cores) {
  const sample = { usage: process.cpuUsage(), at: Date.now() };
  if (!lastCpuSample) {
    lastCpuSample = sample;
    return null;
  }
  const elapsedUs = (sample.at - lastCpuSample.at) * 1000;
  const usedUs =
    sample.usage.user -
    lastCpuSample.usage.user +
    (sample.usage.system - lastCpuSample.usage.system);
  lastCpuSample = sample;
  if (elapsedUs <= 0 || usedUs < 0) return null;
  return Math.min(100, Math.round((usedUs / (elapsedUs * cores)) * 1000) / 10);
}

const round1 = (value) => Math.round(Number(value) * 10) / 10;
const megabytes = (bytes) => Math.round((Number(bytes) || 0) / 1_048_576);

const QUICK_ACTION_PAGES = ['moderation', 'tickets', 'welcome', 'leveling', 'stats', 'appearance'];

const DEFAULT_QUICK_ACTIONS = QUICK_ACTION_PAGES.map((page) => ({
  label: PAGE_BY_KEY.get(page).label,
  page,
  icon: PAGE_BY_KEY.get(page).icon,
}));

function optionalCount(query, ...args) {
  try {
    return Number(sql(query).get(...args)?.count ?? 0);
  } catch {
    return null;
  }
}

function optionalRows(query, ...args) {
  try {
    return sql(query).all(...args) ?? [];
  } catch {
    return null;
  }
}

const WIDGET_DATA = {
  total_members: ({ guild }) => memberCounts(guild),

  online_members: ({ guild }) => presenceCounts(guild),

  member_growth: ({ guild, config }) => {
    const range = config.range === '30d' ? '30d' : '7d';
    const days = range === '30d' ? 30 : 7;
    const series = safeSeries(guildIdOf(guild), days * 2);
    const current = series.slice(-days);
    const previous = series.slice(0, Math.max(0, series.length - days));
    const sum = (rows) => rows.reduce((totals, row) => ({ joins: totals.joins + row.joins, leaves: totals.leaves + row.leaves }), { joins: 0, leaves: 0 });
    const latest = sum(current);
    const earlier = sum(previous);
    return {
      range,
      joins: latest.joins,
      leaves: latest.leaves,
      net: latest.joins - latest.leaves,
      previous: { joins: earlier.joins, leaves: earlier.leaves, net: earlier.joins - earlier.leaves },
      series: current.map((row) => ({ day: row.day, joins: row.joins, leaves: row.leaves })),
    };
  },

  active_tickets: ({ guild, config }) => {
    const guildId = guildIdOf(guild);
    if (!guildId) return { count: 0, unclaimed: 0, oldest: null, items: [] };
    try {
      const limit = configLimit(config.limit, 5);
      const row = sql(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN claimed_by IS NULL THEN 1 ELSE 0 END), 0) AS unclaimed,
                MIN(created_at) AS oldest
           FROM tickets WHERE guild_id = ?`,
      ).get(guildId);
      const items = sql(
        `SELECT channel_id, user_id, category_name, claimed_by, created_at
           FROM tickets WHERE guild_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
        .all(guildId, limit)
        .map((ticket) => ({
          channelId: ticket.channel_id,
          userId: ticket.user_id,
          category: ticket.category_name ?? null,
          claimedBy: ticket.claimed_by ?? null,
          at: ticket.created_at,
        }));
      return {
        count: Number(row?.total ?? 0),
        unclaimed: Number(row?.unclaimed ?? 0),
        oldest: row?.oldest ?? null,
        items,
      };
    } catch {
      return { count: 0, unclaimed: 0, oldest: null, items: [] };
    }
  },

  recent_cases: ({ guild, config }) => {
    const guildId = guildIdOf(guild);
    if (!guildId) return { count: 0, items: [] };
    try {
      const limit = configLimit(config.limit, 5);
      const items = sql(
        `SELECT id, user_id, mod_id, action, reason, created_at
           FROM cases WHERE guild_id = ? ORDER BY id DESC LIMIT ?`,
      )
        .all(guildId, limit)
        .map((entry) => ({
          id: entry.id,
          userId: entry.user_id,
          moderatorId: entry.mod_id,
          action: entry.action,
          reason: entry.reason ? truncate(String(entry.reason), 120) : null,
          at: entry.created_at,
        }));
      return { count: optionalCount('SELECT COUNT(*) AS count FROM cases WHERE guild_id = ?', guildId) ?? items.length, items };
    } catch {
      return { count: 0, items: [] };
    }
  },

  pending_approvals: ({ guild, config }) => {
    const guildId = guildIdOf(guild);
    if (!guildId) return { available: false, count: 0, oldest: null, items: [] };
    try {
      const limit = configLimit(config.limit, 5);
      const row = sql(
        `SELECT COUNT(*) AS count, MIN(created_at) AS oldest
           FROM punishment_approvals WHERE guild_id = ? AND status = 'pending'`,
      ).get(guildId);
      const items = sql(
        `SELECT id, target_id, requester_id, reason, created_at
           FROM punishment_approvals WHERE guild_id = ? AND status = 'pending'
          ORDER BY id DESC LIMIT ?`,
      )
        .all(guildId, limit)
        .map((entry) => ({
          id: entry.id,
          targetId: entry.target_id,
          requesterId: entry.requester_id,
          reason: entry.reason ? truncate(String(entry.reason), 120) : null,
          at: entry.created_at,
        }));
      return { available: true, count: Number(row?.count ?? 0), oldest: row?.oldest ?? null, items };
    } catch {
      return { available: false, count: 0, oldest: null, items: [] };
    }
  },

  pending_applications: ({ guild, config }) => {
    const guildId = guildIdOf(guild);
    if (!guildId) return { available: false, count: 0, items: [] };
    try {
      const limit = configLimit(config.limit, 5);
      const items = sql(
        `SELECT id, app_code, user_id, user_tag, submitted_at
           FROM application_submissions WHERE guild_id = ? AND status = 'pending'
          ORDER BY id DESC LIMIT ?`,
      )
        .all(guildId, limit)
        .map((entry) => ({
          id: entry.id,
          code: entry.app_code,
          userId: entry.user_id,
          userTag: entry.user_tag,
          at: entry.submitted_at,
        }));
      const count = optionalCount(
        "SELECT COUNT(*) AS count FROM application_submissions WHERE guild_id = ? AND status = 'pending'",
        guildId,
      );
      return { available: count !== null, count: count ?? items.length, items };
    } catch {
      return { available: false, count: 0, items: [] };
    }
  },

  staff_activity: ({ guild, config }) => {
    const guildId = guildIdOf(guild);
    if (!guildId) return { actions24h: 0, actionsInRange: 0, staff: 0, range: '7d', items: [] };
    const range = config.range === '30d' ? '30d' : '7d';
    const days = range === '30d' ? 30 : 7;
    const limit = configLimit(config.limit, 5);
    const since = Date.now() - days * DAY_MS;
    const dayAgo = Date.now() - DAY_MS;
    try {
      const actions24h = optionalCount('SELECT COUNT(*) AS count FROM audit_log WHERE guild_id = ? AND created_at >= ?', guildId, dayAgo) ?? 0;
      const actionsInRange = optionalCount('SELECT COUNT(*) AS count FROM audit_log WHERE guild_id = ? AND created_at >= ?', guildId, since) ?? 0;
      const staff = optionalCount('SELECT COUNT(DISTINCT user_id) AS count FROM audit_log WHERE guild_id = ? AND created_at >= ?', guildId, since) ?? 0;
      const items = sql(
        `SELECT id, user_id, username, action, summary, created_at
           FROM audit_log WHERE guild_id = ? AND created_at >= ?
          ORDER BY id DESC LIMIT ?`,
      )
        .all(guildId, since, limit)
        .map((entry) => ({
          id: entry.id,
          userId: entry.user_id,
          username: entry.username,
          action: entry.action,
          summary: entry.summary ? truncate(String(entry.summary), 140) : '',
          at: entry.created_at,
        }));
      // The dedicated staff activity table is optional; it only adds a total when it exists.
      const logged = optionalCount('SELECT COUNT(*) AS count FROM staff_activity WHERE guild_id = ?', guildId);
      return { range, actions24h, actionsInRange, staff, logged, items };
    } catch {
      return { range, actions24h: 0, actionsInRange: 0, staff: 0, logged: null, items: [] };
    }
  },

  monitoring_status: ({ guild, config }) => {
    const guildId = guildIdOf(guild);
    const empty = { available: false, total: 0, up: 0, down: 0, degraded: 0, unknown: 0, items: [] };
    if (!guildId) return empty;
    try {
      const limit = configLimit(config.limit, 5);
      const counts = { up: 0, down: 0, degraded: 0, unknown: 0 };
      for (const row of sql('SELECT status, COUNT(*) AS count FROM status_monitors WHERE guild_id = ? GROUP BY status').all(guildId)) {
        const key = Object.hasOwn(counts, row.status) ? row.status : 'unknown';
        counts[key] += Number(row.count ?? 0);
      }
      const items = sql(
        `SELECT id, name, type, status, last_latency_ms, last_checked_at
           FROM status_monitors WHERE guild_id = ? ORDER BY id LIMIT ?`,
      )
        .all(guildId, limit)
        .map((monitor) => ({
          id: monitor.id,
          name: monitor.name,
          type: monitor.type,
          status: monitor.status,
          latencyMs: monitor.last_latency_ms ?? null,
          checkedAt: monitor.last_checked_at ?? null,
        }));
      const total = counts.up + counts.down + counts.degraded + counts.unknown;
      return { available: true, total, ...counts, items };
    } catch {
      return empty;
    }
  },

  bot_uptime: ({ client }) => {
    const clientMs = Math.max(0, Number(client?.uptime) || 0);
    const processMs = Math.round(process.uptime() * 1000);
    return {
      clientMs,
      clientText: formatDuration(clientMs),
      processMs,
      processText: formatDuration(processMs),
      ready: Boolean(client?.isReady?.()),
    };
  },

  cpu_usage: () => {
    const processors = cpus();
    const cores = Math.max(1, Array.isArray(processors) ? processors.length : 1);
    const loads = loadavg();
    const [load1 = 0, load5 = 0, load15 = 0] = loads;
    const loadAvailable = loads.some((value) => value > 0);
    return {
      cores,
      load1: round1(load1),
      load5: round1(load5),
      load15: round1(load15),
      loadPercent: loadAvailable ? round1((load1 / cores) * 100) : null,
      processPercent: processCpuPercent(cores),
      loadAvailable,
    };
  },

  ram_usage: () => {
    const memory = process.memoryUsage();
    const total = totalmem();
    const free = freemem();
    const used = Math.max(0, total - free);
    return {
      rssMb: megabytes(memory.rss),
      heapUsedMb: megabytes(memory.heapUsed),
      heapTotalMb: megabytes(memory.heapTotal),
      systemTotalMb: megabytes(total),
      systemUsedMb: megabytes(used),
      systemUsedPercent: total > 0 ? round1((used / total) * 100) : 0,
    };
  },

  recent_logs: ({ config }) => {
    const level = config.level === 'error' || config.level === 'warn' ? config.level : 'all';
    const limit = configLimit(config.limit, 10);
    return { level, items: getLogs({ level, limit }) };
  },

  recent_announcements: ({ guild, config }) => {
    const guildId = guildIdOf(guild);
    const limit = configLimit(config.limit, 5);
    const empty = { scheduled: 0, upcoming: [], recent: [], events: [] };
    if (!guildId) return empty;

    let rows = optionalRows(
      `SELECT id, name, channel_id, schedule_type, next_run_at, last_run_at, enabled
         FROM scheduled_messages WHERE guild_id = ?`,
      guildId,
    );
    rows ??= [];

    const now = Date.now();
    const map = (row) => ({
      id: row.id,
      name: row.name,
      channelId: row.channel_id,
      scheduleType: row.schedule_type,
      nextRunAt: row.next_run_at ?? null,
      lastRunAt: row.last_run_at ?? null,
      enabled: Boolean(row.enabled),
    });

    const upcoming = rows
      .filter((row) => row.enabled && row.next_run_at && row.next_run_at > now)
      .sort((a, b) => a.next_run_at - b.next_run_at)
      .slice(0, limit)
      .map(map);
    const recent = rows
      .filter((row) => row.last_run_at)
      .sort((a, b) => b.last_run_at - a.last_run_at)
      .slice(0, limit)
      .map(map);

    // Discord's own scheduled events, when the bot can see them.
    const events = [...(guild?.scheduledEvents?.cache?.values?.() ?? [])]
      .filter((event) => (event?.scheduledStartTimestamp ?? 0) > now)
      .sort((a, b) => a.scheduledStartTimestamp - b.scheduledStartTimestamp)
      .slice(0, limit)
      .map((event) => ({
        id: event.id,
        name: event.name,
        startsAt: event.scheduledStartTimestamp,
        userCount: event.userCount ?? null,
      }));

    return { scheduled: rows.length, upcoming, recent, events };
  },

  quick_actions: ({ access, config }) => {
    const source = Array.isArray(config.actions) && config.actions.length ? config.actions : DEFAULT_QUICK_ACTIONS;
    const items = source
      .filter((action) => canViewPage(access, action.page))
      .map((action) => ({ label: action.label, page: action.page, icon: action.icon }));
    return { items, count: items.length };
  },

  security_alerts: ({ guild, config }) => {
    const guildId = guildIdOf(guild);
    if (!guildId) return { source: 'none', open: 0, items: [] };
    const limit = configLimit(config.limit, 5);

    // Accountability cases exist once that module is installed; before that, audit warnings are
    // the best signal the dashboard has.
    const cases = optionalRows('SELECT * FROM accountability_cases WHERE guild_id = ? ORDER BY id DESC LIMIT ?', guildId, limit);
    if (cases) {
      const open = optionalCount(
        "SELECT COUNT(*) AS count FROM accountability_cases WHERE guild_id = ? AND status NOT IN ('resolved', 'closed', 'dismissed')",
        guildId,
      );
      return {
        source: 'accountability',
        open: open ?? 0,
        items: cases.map((entry) => ({
          id: entry.id ?? null,
          title: truncate(String(entry.title ?? entry.kind ?? entry.action ?? entry.summary ?? `Case ${entry.id ?? ''}`), 140),
          severity: entry.severity ?? entry.level ?? 'warning',
          status: entry.status ?? 'open',
          at: entry.created_at ?? entry.createdAt ?? null,
        })),
      };
    }

    let items = [];
    try {
      items = sql(
        `SELECT id, action, summary, username, created_at
           FROM audit_log
          WHERE guild_id = ?
            AND (action LIKE '%security%' OR action LIKE '%permission%' OR action LIKE '%role%'
                 OR summary LIKE '%warning%' OR summary LIKE '%failed%')
          ORDER BY id DESC LIMIT ?`,
      )
        .all(guildId, limit)
        .map((entry) => ({
          id: entry.id,
          title: truncate(String(entry.summary || entry.action || 'Audit entry'), 140),
          severity: 'warning',
          status: 'logged',
          action: entry.action,
          username: entry.username,
          at: entry.created_at,
        }));
    } catch {
      items = [];
    }
    return { source: 'audit', open: 0, items };
  },

  custom_text: ({ config }) => ({
    text: typeof config.text === 'string' ? config.text : '',
    icon: typeof config.icon === 'string' ? config.icon : 'file-text',
  }),

  custom_links: ({ access, config }) => {
    const links = (Array.isArray(config.links) ? config.links : [])
      .filter((link) => !link.page || canViewPage(access, link.page))
      .map((link) =>
        link.url
          ? { label: link.label, icon: link.icon ?? 'external-link', url: link.url }
          : { label: link.label, icon: link.icon ?? 'link', page: link.page },
      );
    return { links, count: links.length };
  },

  charts_stats: ({ guild, config }) => {
    const range = config.range === '30d' ? '30d' : '7d';
    const days = range === '30d' ? 30 : 7;
    const series = safeSeries(guildIdOf(guild), days);
    const totals = series.reduce(
      (sum, row) => ({
        messages: sum.messages + row.messages,
        commands: sum.commands + row.commands,
        voiceMinutes: sum.voiceMinutes + row.voiceMinutes,
        joins: sum.joins + row.joins,
        leaves: sum.leaves + row.leaves,
      }),
      { messages: 0, commands: 0, voiceMinutes: 0, joins: 0, leaves: 0 },
    );
    return {
      range,
      totals,
      series: series.map((row) => ({
        day: row.day,
        messages: row.messages,
        commands: row.commands,
        voiceMinutes: row.voiceMinutes,
        joins: row.joins,
        leaves: row.leaves,
      })),
      maxMessages: Math.max(1, ...series.map((row) => row.messages)),
    };
  },
};

// Whether one member may see one widget. Owner-only widgets need the bot owner; every other
// widget needs the page grant for the page it summarizes.
export function canViewWidget(widget, access, isOwner) {
  if (!widget) return false;
  if (widget.ownerOnly) return Boolean(isOwner);
  return canViewPage(access, widget.requiredPage);
}

function normalizeWidgetRequests(widgetTypes) {
  if (widgetTypes === undefined || widgetTypes === null) return WIDGET_REGISTRY.map((widget) => ({ type: widget.id }));
  const list = Array.isArray(widgetTypes) ? widgetTypes : [widgetTypes];
  const requests = [];
  for (const entry of list.slice(0, MAX_WIDGETS)) {
    if (typeof entry === 'string') {
      requests.push({ type: entry, instanceId: null, config: {} });
      continue;
    }
    if (!isObject(entry) || typeof entry.type !== 'string') continue;
    requests.push({
      type: entry.type,
      instanceId: typeof entry.instanceId === 'string' ? entry.instanceId : null,
      config: isObject(entry.config) ? entry.config : {},
    });
  }
  return requests;
}

// Live data for the widgets a member asked for. Each value is keyed by the widget instance when
// the request names one, and by widget type otherwise. A widget the member may not see answers
// with { denied: true } and nothing else.
export function getWidgetsData(client, guild, member, access, isOwner, widgetTypes = null) {
  const result = {};
  for (const request of normalizeWidgetRequests(widgetTypes)) {
    const widget = WIDGET_TYPES.get(request.type);
    const key = request.instanceId || request.type;
    if (!widget) {
      result[key] = { unknown: true };
      continue;
    }
    if (!canViewWidget(widget, access, isOwner)) {
      result[key] = { denied: true };
      continue;
    }
    const config = widgetConfig(widget, request.config);
    try {
      result[key] = { type: widget.id, ...WIDGET_DATA[widget.id]({ client, guild, member, access, isOwner, config }) };
    } catch {
      result[key] = { type: widget.id, error: true };
    }
  }
  return result;
}
