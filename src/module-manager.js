// Module and per-command management: the dependency graph that keeps one switch from breaking
// another feature, runtime health and background-task registries, per-command configuration and
// gating, and portable module configuration bundles.
//
// Module switches themselves live in settings.js (`modules`). This file only reads them, except
// when importing a bundle or restoring defaults, where it writes through patchGuild so the normal
// schema validation still applies.
//
// Server scoped: command configs, gates, bundles, dependency reports.
// Process wide: module health, background tasks and command cooldowns (reset on restart).
import { PermissionFlagsBits as P } from 'discord.js';
import { db, sql } from './db.js';
import { defaults, getGuild, guildSchema, MODULES, patchGuild, SettingsError, validate } from './settings.js';
import { ID_RE, UserError } from './util.js';

// ---------------------------------------------------------------------------------------------
// Per-command configuration storage
// ---------------------------------------------------------------------------------------------

db.exec(`
  CREATE TABLE IF NOT EXISTS command_configs (
    guild_id TEXT NOT NULL,
    command_name TEXT NOT NULL,
    config_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, command_name)
  );
`);

// Discord slash command names: lowercase letters, digits, hyphens and underscores, 1-32 long.
const COMMAND_NAME_RE = /^[\da-z_-]{1,32}$/;

export const COMMAND_LIMITS = Object.freeze({
  cooldownSec: Object.freeze({ min: 0, max: 86_400 }),
  allowedChannels: 50,
  blockedChannels: 50,
  requiredRoles: 25,
  exemptRoles: 25,
  customDescription: 100,
  customAlias: 32,
  customResponse: 2000,
});

export const COMMAND_CONFIG_DEFAULTS = Object.freeze({
  enabled: true,
  cooldownSec: 0,
  allowedChannels: Object.freeze([]),
  blockedChannels: Object.freeze([]),
  requiredRoles: Object.freeze([]),
  exemptRoles: Object.freeze([]),
  customDescription: '',
  customAlias: '',
  customResponse: '',
});

const COMMAND_CONFIG_KEYS = Object.freeze(Object.keys(COMMAND_CONFIG_DEFAULTS));

const cloneCommandConfig = (config) => ({
  ...config,
  allowedChannels: [...config.allowedChannels],
  blockedChannels: [...config.blockedChannels],
  requiredRoles: [...config.requiredRoles],
  exemptRoles: [...config.exemptRoles],
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// ---------------------------------------------------------------------------------------------
// Protected infrastructure and module metadata
// ---------------------------------------------------------------------------------------------

// These modules are part of how the bot works. They are never switchable per server, so nothing in
// this file may turn them off, and per-command configs can never disable their commands.
export const PROTECTED_MODULES = new Set(['core', 'auth', 'permissions', 'access', 'security', 'owner']);

// Commands that must keep working or an admin could lock themselves (and everyone) out.
export const PROTECTED_COMMANDS = new Set(['bot', 'dashboard', 'setup', 'verify', 'apply']);

const MODULE_CATEGORIES = Object.freeze({
  infrastructure: 'Infrastructure',
  moderation: 'Moderation',
  community: 'Community',
  engagement: 'Engagement',
  staff: 'Staff',
  utility: 'Utility',
});

// Builds one frozen metadata entry. `settingsKey` defaults to the module id when the guild schema
// has a group of the same name, otherwise null (those modules keep their settings elsewhere).
function define(id, label, category, description, options = {}) {
  const dependencies = Object.freeze([...(options.dependencies ?? [])]);
  const commands = Object.freeze([...(options.commands ?? [])]);
  return Object.freeze({
    id,
    label,
    category: MODULE_CATEGORIES[category] ?? category,
    description,
    dependencies,
    hasBackgroundTasks: Boolean(options.background),
    critical: Boolean(options.critical),
    protected: PROTECTED_MODULES.has(id),
    settingsKey: options.settingsKey === undefined ? (Object.hasOwn(guildSchema, id) ? id : null) : options.settingsKey,
    commands,
    defaultEnabled: PROTECTED_MODULES.has(id) ? true : MODULES[id]?.on === true,
  });
}

export const MODULE_META = Object.freeze({
  // Core infrastructure: always on.
  core: define('core', 'Core runtime', 'infrastructure', 'The command router, startup checks and shared services every feature needs.', {
    critical: true, background: true,
  }),
  auth: define('auth', 'Authentication', 'infrastructure', 'Dashboard sign-in, sessions and signed dashboard passes.', {
    dependencies: ['core'], critical: true,
  }),
  permissions: define('permissions', 'Permissions', 'infrastructure', 'Who may open the dashboard and what each staff role may see or edit.', {
    dependencies: ['core', 'auth'], critical: true,
  }),
  access: define('access', 'Access control', 'infrastructure', 'The allowed-server list and the dashboard gate.', {
    dependencies: ['core', 'auth', 'permissions'], critical: true,
  }),
  security: define('security', 'Security', 'infrastructure', 'Rate limits, input checks and the guarantees the dashboard relies on.', {
    dependencies: ['core'], critical: true, background: true,
  }),
  owner: define('owner', 'Owner controls', 'infrastructure', 'Bot-owner commands, updates, restarts and bot-wide settings.', {
    dependencies: ['core', 'auth'], critical: true,
  }),

  // Switchable feature modules, in the same order as settings.MODULES.
  moderation: define('moderation', 'Moderation', 'moderation', 'Bans, kicks, timeouts, warnings, cases and temporary roles.', {
    critical: true, background: true,
    commands: [
      'ban', 'unban', 'kick', 'timeout', 'untimeout', 'warn', 'unwarn', 'cases', 'purge', 'slowmode',
      'lock', 'unlock', 'role', 'temprole',
    ],
  }),
  modtools: define('modtools', 'Moderation tools', 'moderation', 'Ghost ping catcher, keyword alerts, bulk channel cleaner and inactive member reports.', {
    dependencies: ['moderation'], commands: ['clean', 'inactive'],
  }),
  approvals: define('approvals', 'Approval requests', 'moderation', 'Punishment requests that wait for enough staff approvals before they run.', {
    dependencies: ['moderation'],
  }),
  automod: define('automod', 'Automod', 'moderation', 'Scam links, invites, bad words, spam, caps and mention limits, plus account-age checks.', {
    dependencies: ['moderation'], background: true,
  }),
  honeypot: define('honeypot', 'Honeypot trap', 'moderation', 'Decoy channel that traps compromised accounts, purges spam, and sends a recovery DM.', {
    dependencies: ['moderation'],
    commands: ['honeypot'],
  }),
  logging: define('logging', 'Logging', 'moderation', 'Log channels for messages, members, moderation, roles and voice.', {}),
  welcome: define('welcome', 'Welcome', 'community', 'Join and leave messages, welcome cards and automatic roles for new members.', {}),
  invites: define('invites', 'Invite tracker', 'community', 'Tracks who invited each member, fake joins and invite rewards.', {
    background: true, commands: ['invites'],
  }),
  leveling: define('leveling', 'Leveling', 'community', 'Chat and voice XP, levels, rank cards and level rewards.', {
    background: true, commands: ['rank', 'leaderboard', 'xp'],
  }),
  music: define('music', 'Music', 'utility', 'Lavalink playback, queues, filters and now-playing.', {
    background: true,
    commands: [
      'play', 'pause', 'skip', 'stop', 'volume', 'loop', 'shuffle', 'seek', 'remove', 'filter',
      'nowplaying', 'queue',
    ],
  }),
  tickets: define('tickets', 'Tickets', 'community', 'Support ticket panels, private channels, claims and transcripts.', {
    commands: ['ticket'],
  }),
  partnerships: define('partnerships', 'Partnerships', 'community', 'Partnership applications with private ticket threads, staff approval, ping negotiation and automatic ad posts.', {
    commands: ['partner'],
  }),
  giveaways: define('giveaways', 'Giveaways', 'engagement', 'Timed giveaways, entries, rerolls and winners.', {
    background: true, commands: ['giveaway'],
  }),
  tempvoice: define('tempvoice', 'Temp voice', 'community', 'Join-to-create voice rooms that disappear when everyone leaves.', {
    commands: ['voice'],
  }),
  autoresponder: define('autoresponder', 'Auto responses', 'engagement', 'Reply automatically when a message matches a rule.', {}),
  rolemenus: define('rolemenus', 'Role menus', 'engagement', 'Button and dropdown role pickers, including colour menus.', {}),
  suggestions: define('suggestions', 'Suggestions', 'community', 'Member suggestions with votes and threads.', {
    commands: ['suggest'],
  }),
  stickies: define('stickies', 'Sticky messages', 'community', 'Keeps one message at the bottom of a channel.', {
    background: true, commands: ['sticky'],
  }),
  autothreads: define('autothreads', 'Auto threads', 'community', 'Creates a thread for every message in chosen channels.', {}),
  events: define('events', 'Event announcements', 'community', 'Announces scheduled events, reminders and starts.', {
    background: true,
  }),
  workflows: define('workflows', 'Workflows', 'engagement', 'If-this-then-that rules for messages, joins, reactions and schedules.', {
    background: true,
  }),
  counting: define('counting', 'Counting', 'engagement', 'A counting channel with a high score and wrong-number handling.', {}),
  stats: define('stats', 'Server stats', 'community', 'Member, boost, channel and role counters as channel names.', {
    background: true,
  }),
  starboard: define('starboard', 'Starboard', 'engagement', 'Pins the most reacted messages to a starboard channel.', {}),
  schedules: define('schedules', 'Schedules', 'utility', 'Recurring and one-off messages with time zones.', {
    background: true,
  }),
  customcommands: define('customcommands', 'Custom commands', 'utility', 'Server-made slash commands with their own responses.', {
    critical: true,
  }),
  minecraft: define('minecraft', 'Minecraft', 'utility', 'Live Minecraft server status panels and player lookups.', {
    background: true, commands: ['mc'],
  }),
  alerts: define('alerts', 'Social alerts', 'engagement', 'Posts when a YouTube channel or Twitch streamer goes live.', {
    background: true,
  }),
  fun: define('fun', 'Fun', 'engagement', 'Quick commands like /8ball, /roll and /choose.', {
    commands: ['8ball', 'coinflip', 'roll', 'rps', 'choose'],
  }),
  games: define('games', 'Games', 'engagement', 'Wordle, hangman, 2048, blackjack and more, plus scramble rounds.', {
    dependencies: ['leveling'], background: true, commands: ['game'],
  }),

  // Modules that ship with the bot but are not part of settings.MODULES yet. They still get
  // metadata and per-command control; their on/off switch is reported as off until they join it.
  verification: define('verification', 'Verification', 'moderation', 'A verification panel that grants a role after a member confirms.', {
    commands: ['verify'],
  }),
  applications: define('applications', 'Applications', 'community', 'Staff application forms with drafts, reviews and decisions.', {
    commands: ['apply'],
  }),
  monitoring: define('monitoring', 'Monitoring', 'staff', 'Health, error rates and background-task visibility for the whole bot.', {
    dependencies: ['logging'], background: true,
  }),
  accountability: define('accountability', 'Accountability', 'staff', 'Who did what, with staff actions tied back to moderation cases.', {
    dependencies: ['moderation'], background: true,
  }),
  staffmgmt: define('staffmgmt', 'Staff management', 'staff', 'Staff warnings, promotions, performance reviews, applications and a points leaderboard.', {
    commands: ['staff'],
  }),
  modmail: define('modmail', 'Modmail', 'community', 'Private member-to-staff DM threads with snippets, internal notes and transcripts.', {
    commands: ['modmail'],
  }),
  broadcasts: define('broadcasts', 'Mass DM', 'community', 'Mass DM broadcasts with member filters, test previews, paced delivery and opt-outs.', {
    background: true, commands: ['optout'],
  }),
  newyear: define('newyear', 'New Year countdown', 'community', 'Automatic New Year countdown and midnight announcements in your server timezone.', {}),
});

// Every switchable module in settings must have metadata; a missing entry would hide it from the
// dependency graph. Failing at import time is better than a silent hole.
for (const id of Object.keys(MODULES)) {
  if (!MODULE_META[id]) throw new Error(`module-manager.js has no metadata for the "${id}" module`);
}

// Commands that belong to no switchable module (shared utilities and owner controls).
const CORE_COMMANDS = Object.freeze([
  'help', 'ping', 'botinfo', 'serverinfo', 'userinfo', 'avatar', 'dashboard', 'invite', 'remind', 'afk',
  'emoji', 'bot',
]);

// command name -> module id. Built once so exports and imports agree on ownership.
export const COMMAND_MODULES = (() => {
  const map = Object.create(null);
  for (const meta of Object.values(MODULE_META)) {
    for (const name of meta.commands) {
      if (map[name] && map[name] !== meta.id) throw new Error(`/${name} is listed under two modules`);
      map[name] = meta.id;
    }
  }
  for (const name of CORE_COMMANDS) map[name] = 'core';
  return Object.freeze(map);
})();

// Reverse index used by checkDependencyImpact: module -> modules that depend on it.
const DEPENDENTS = (() => {
  const map = new Map();
  for (const meta of Object.values(MODULE_META)) {
    for (const dependency of meta.dependencies) {
      if (!map.has(dependency)) map.set(dependency, []);
      map.get(dependency).push(meta.id);
    }
  }
  return map;
})();

export const getModuleMeta = (moduleId) => MODULE_META[moduleId] ?? null;

export const isProtectedModule = (moduleId) => PROTECTED_MODULES.has(moduleId);

export const isProtectedCommand = (commandName) =>
  PROTECTED_COMMANDS.has(String(commandName ?? '').trim().toLowerCase());

function requireModule(moduleId) {
  const meta = MODULE_META[moduleId];
  if (!meta) throw new UserError(`There is no module called "${moduleId}".`);
  return meta;
}

// A module's on/off state. Core infrastructure counts as on everywhere. Without a guild id this
// falls back to the default for a new server, so previews work before any settings are read.
export function isModuleEnabled(guildId, moduleId) {
  if (PROTECTED_MODULES.has(moduleId)) return true;
  if (!MODULE_META[moduleId]) return false;
  if (!guildId) return MODULES[moduleId]?.on === true;
  return getGuild(guildId).modules?.[moduleId] === true;
}

// Metadata plus current state, ready for a module list in the dashboard.
export function getModuleCatalog(guildId) {
  return Object.values(MODULE_META).map((meta) => ({
    ...meta,
    enabled: isModuleEnabled(guildId, meta.id),
  }));
}

// ---------------------------------------------------------------------------------------------
// Dependency impact
// ---------------------------------------------------------------------------------------------

// Every module that (directly or through another module) depends on `moduleId`.
function findDependents(moduleId) {
  const found = new Map();
  const queue = [{ id: moduleId, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const dependentId of DEPENDENTS.get(current.id) ?? []) {
      if (dependentId === moduleId || found.has(dependentId)) continue;
      const meta = MODULE_META[dependentId];
      if (!meta) continue;
      found.set(dependentId, {
        id: dependentId,
        label: meta.label,
        direct: current.depth === 0,
        dependsOn: current.id,
      });
      queue.push({ id: dependentId, depth: current.depth + 1 });
    }
  }
  return [...found.values()];
}

// Every dependency of `moduleId`, and their dependencies, that is currently off.
function findMissingDependencies(guildId, moduleId) {
  const missing = [];
  const seen = new Set([moduleId]);
  const queue = [moduleId];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const dependency of MODULE_META[current]?.dependencies ?? []) {
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      queue.push(dependency);
      const meta = MODULE_META[dependency];
      if (meta && !isModuleEnabled(guildId, dependency)) {
        missing.push({ id: dependency, label: meta.label, requiredBy: current });
      }
    }
  }
  return missing;
}

// Answers "what happens if this module is switched on or off?" without changing anything.
// Disabling reports currently enabled modules that rely on it; enabling lists dependencies that
// are still off, including indirect ones.
export function checkDependencyImpact(guildId, moduleId, enabled) {
  const meta = requireModule(moduleId);
  if (typeof enabled !== 'boolean') throw new UserError('Say whether the module should be on or off.');
  const warnings = [];

  if (!enabled) {
    if (PROTECTED_MODULES.has(moduleId)) {
      warnings.push(`${meta.label} is part of the bot's core infrastructure and can never be turned off.`);
      return {
        moduleId,
        label: meta.label,
        enabled,
        blocked: true,
        requiresConfirmation: false,
        dependents: [],
        missingDependencies: [],
        warnings,
      };
    }

    // Modules that are off anyway will not be affected, so only report the ones still running.
    const dependents = findDependents(moduleId).filter((dependent) => isModuleEnabled(guildId, dependent.id));
    for (const dependent of dependents) {
      const how = dependent.direct ? 'relies on' : `relies on ${MODULE_META[dependent.dependsOn]?.label ?? dependent.dependsOn}, which relies on`;
      warnings.push(`${dependent.label} ${how} ${meta.label} and may stop working.`);
    }
    if (dependents.length > 0) {
      warnings.push(`Turn off ${meta.label} only if you are sure those modules can be without it.`);
    }
    return {
      moduleId,
      label: meta.label,
      enabled,
      blocked: false,
      requiresConfirmation: dependents.length > 0,
      dependents,
      missingDependencies: [],
      warnings,
    };
  }

  const missingDependencies = findMissingDependencies(guildId, moduleId);
  for (const dependency of missingDependencies) {
    warnings.push(`Turn on ${dependency.label} too; ${meta.label} uses it.`);
  }
  return {
    moduleId,
    label: meta.label,
    enabled,
    blocked: false,
    requiresConfirmation: false,
    dependents: [],
    missingDependencies,
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------
// Module health
// ---------------------------------------------------------------------------------------------

const HEALTH_WINDOW_ERROR_MS = 5 * 60_000;
const HEALTH_WINDOW_DEGRADED_MS = 60 * 60_000;
const HEALTH_RING_SIZE = 25;

const healthByModule = new Map();

function healthState(moduleId) {
  let state = healthByModule.get(moduleId);
  if (!state) {
    state = { totalRuns: 0, errorCount: 0, lastRunAt: null, lastErrorAt: null, errors: [] };
    healthByModule.set(moduleId, state);
  }
  return state;
}

function describeError(error) {
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: String(error.message || error).slice(0, 500),
      stack: typeof error.stack === 'string' ? error.stack.split('\n').slice(0, 6).join('\n') : null,
    };
  }
  return { name: 'Error', message: String(error).slice(0, 500), stack: null };
}

// Counts one successful (or at least completed) run of a module's work.
export function recordModuleRun(moduleId) {
  const id = String(moduleId ?? '').trim();
  if (!id) return;
  const state = healthState(id);
  state.totalRuns += 1;
  state.lastRunAt = Date.now();
}

// Records a module failure. Kept in a small ring buffer so a noisy bug cannot grow memory.
export function recordModuleError(moduleId, guildId, error) {
  const id = String(moduleId ?? '').trim() || 'unknown';
  const state = healthState(id);
  const now = Date.now();
  const described = describeError(error);
  state.errorCount += 1;
  state.lastErrorAt = now;
  state.errors.push({
    guildId: guildId ? String(guildId) : null,
    name: described.name,
    message: described.message,
    stack: described.stack,
    at: now,
  });
  if (state.errors.length > HEALTH_RING_SIZE) state.errors.splice(0, state.errors.length - HEALTH_RING_SIZE);
}

// `error` means a failure in the last five minutes, `degraded` means one in the last hour,
// `healthy` means none recently. Recent errors are newest first.
export function getModuleHealth(moduleId) {
  const id = String(moduleId ?? '').trim();
  const meta = MODULE_META[id] ?? null;
  const state = healthByModule.get(id);
  const now = Date.now();
  const lastErrorAt = state?.lastErrorAt ?? null;
  let status = 'healthy';
  if (lastErrorAt !== null && now - lastErrorAt <= HEALTH_WINDOW_ERROR_MS) status = 'error';
  else if (lastErrorAt !== null && now - lastErrorAt <= HEALTH_WINDOW_DEGRADED_MS) status = 'degraded';
  return {
    moduleId: id,
    label: meta?.label ?? id,
    status,
    totalRuns: state?.totalRuns ?? 0,
    errorCount: state?.errorCount ?? 0,
    lastRunAt: state?.lastRunAt ?? null,
    lastErrorAt,
    recentErrors: [...(state?.errors ?? [])].reverse(),
  };
}

export function getAllModuleHealth() {
  const ids = new Set([...Object.keys(MODULE_META), ...healthByModule.keys()]);
  return [...ids].map((id) => getModuleHealth(id));
}

export function resetModuleHealth(moduleId) {
  if (moduleId === undefined) {
    healthByModule.clear();
    return;
  }
  healthByModule.delete(String(moduleId).trim());
}

// ---------------------------------------------------------------------------------------------
// Background task registry
// ---------------------------------------------------------------------------------------------

const moduleTasks = new Map();

// A module registers each interval it owns. The registry never runs the timer itself; it asks the
// module to start or stop, so disabling a module across every server can pause its work.
export function registerModuleTask(moduleId, name, handlers) {
  requireModule(moduleId);
  const taskName = String(name ?? '').trim();
  if (!taskName) throw new Error('A module background task needs a name.');
  if (!handlers || typeof handlers.start !== 'function' || typeof handlers.stop !== 'function') {
    throw new Error(`The "${taskName}" task for ${moduleId} needs start and stop functions.`);
  }
  const key = `${moduleId}:${taskName}`;
  if (moduleTasks.has(key)) throw new Error(`The ${moduleId} module already registers a "${taskName}" task.`);
  const token = Symbol(key);
  moduleTasks.set(key, {
    key,
    token,
    moduleId,
    name: taskName,
    start: handlers.start,
    stop: handlers.stop,
    running: false,
  });
  return function unregisterModuleTask() {
    const current = moduleTasks.get(key);
    if (current?.token === token) moduleTasks.delete(key);
  };
}

export function listActiveTasks() {
  return [...moduleTasks.values()].map((task) => ({
    moduleId: task.moduleId,
    moduleLabel: MODULE_META[task.moduleId]?.label ?? task.moduleId,
    name: task.name,
    running: task.running,
  }));
}

// True when at least one server still has the module on (core infrastructure always counts).
function moduleEnabledAnywhere(client, moduleId) {
  if (PROTECTED_MODULES.has(moduleId)) return true;
  const guilds = client?.guilds?.cache;
  if (!guilds || typeof guilds.values !== 'function') return false;
  for (const guild of guilds.values()) {
    try {
      if (getGuild(guild.id).modules?.[moduleId] === true) return true;
    } catch {
      // A guild whose settings cannot be read must not stop every other guild's timers.
    }
  }
  return false;
}

// Starts tasks for modules that are on somewhere and stops the rest. Safe to call whenever module
// settings change; tasks already in the right state are left alone.
export async function syncModuleTasks(client) {
  const report = { started: [], stopped: [], failed: [], total: moduleTasks.size, skipped: false };
  if (!client) {
    report.skipped = true;
    return report;
  }
  const enabledByModule = new Map();
  for (const task of moduleTasks.values()) {
    if (!enabledByModule.has(task.moduleId)) {
      enabledByModule.set(task.moduleId, moduleEnabledAnywhere(client, task.moduleId));
    }
    const shouldRun = enabledByModule.get(task.moduleId);
    if (shouldRun === task.running) continue;
    try {
      if (shouldRun) {
        await task.start();
        task.running = true;
        report.started.push({ moduleId: task.moduleId, name: task.name });
      } else {
        await task.stop();
        task.running = false;
        report.stopped.push({ moduleId: task.moduleId, name: task.name });
      }
    } catch (error) {
      report.failed.push({
        moduleId: task.moduleId,
        name: task.name,
        action: shouldRun ? 'start' : 'stop',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return report;
}

// Stops every running task, for shutdown or a full restart.
export async function stopAllModuleTasks() {
  const stopped = [];
  for (const task of moduleTasks.values()) {
    if (!task.running) continue;
    try {
      await task.stop();
      task.running = false;
      stopped.push({ moduleId: task.moduleId, name: task.name });
    } catch {
      // Already gone; nothing useful to do while shutting down.
    }
  }
  return stopped;
}

// ---------------------------------------------------------------------------------------------
// Command config validation
// ---------------------------------------------------------------------------------------------

function cleanCommandName(commandName) {
  const name = String(commandName ?? '').trim().toLowerCase();
  if (!COMMAND_NAME_RE.test(name)) {
    throw new UserError(`"${String(commandName ?? '').slice(0, 64)}" is not a valid command name.`);
  }
  return name;
}

function checkIdList(value, path, max) {
  if (!Array.isArray(value)) throw new SettingsError(`${path}: must be a list of IDs`);
  if (value.length > max) throw new SettingsError(`${path}: can have up to ${max} IDs`);
  const out = [];
  for (const id of value) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new SettingsError(`${path}: must only contain Discord IDs`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

// Checks a partial command config on top of `base` and returns the complete, cleaned config.
// Message paths match setting paths so the dashboard can label the field that failed.
function checkCommandConfig(input, base = COMMAND_CONFIG_DEFAULTS, prefix = '') {
  if (!isObject(input)) throw new SettingsError(`${prefix || 'config'}: must be an object`);
  const out = cloneCommandConfig(base);
  for (const [key, value] of Object.entries(input)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!COMMAND_CONFIG_KEYS.includes(key)) throw new SettingsError(`${path}: is not a command setting`);
    switch (key) {
      case 'enabled':
        if (typeof value !== 'boolean') throw new SettingsError(`${path}: must be on or off`);
        out.enabled = value;
        break;
      case 'cooldownSec':
        if (!Number.isInteger(value) || value < 0 || value > COMMAND_LIMITS.cooldownSec.max) {
          throw new SettingsError(`${path}: must be a whole number from 0 to ${COMMAND_LIMITS.cooldownSec.max}`);
        }
        out.cooldownSec = value;
        break;
      case 'allowedChannels':
        out.allowedChannels = checkIdList(value, path, COMMAND_LIMITS.allowedChannels);
        break;
      case 'blockedChannels':
        out.blockedChannels = checkIdList(value, path, COMMAND_LIMITS.blockedChannels);
        break;
      case 'requiredRoles':
        out.requiredRoles = checkIdList(value, path, COMMAND_LIMITS.requiredRoles);
        break;
      case 'exemptRoles':
        out.exemptRoles = checkIdList(value, path, COMMAND_LIMITS.exemptRoles);
        break;
      case 'customDescription': {
        if (typeof value !== 'string') throw new SettingsError(`${path}: must be text`);
        const text = value.trim();
        if (text.length > COMMAND_LIMITS.customDescription) {
          throw new SettingsError(`${path}: must be ${COMMAND_LIMITS.customDescription} characters or fewer`);
        }
        if (/[\r\n]/.test(text)) throw new SettingsError(`${path}: must be a single line`);
        out.customDescription = text;
        break;
      }
      case 'customAlias': {
        if (typeof value !== 'string') throw new SettingsError(`${path}: must be text`);
        const alias = value.trim().toLowerCase();
        if (alias !== '' && !COMMAND_NAME_RE.test(alias)) {
          throw new SettingsError(`${path}: must be 1-32 lowercase letters, digits, hyphens or underscores`);
        }
        if (alias !== '' && PROTECTED_COMMANDS.has(alias)) {
          throw new SettingsError(`${path}: cannot be the name of a protected command`);
        }
        if (alias !== '' && COMMAND_MODULES[alias]) {
          throw new SettingsError(`${path}: "${alias}" is already a command`);
        }
        out.customAlias = alias;
        break;
      }
      case 'customResponse': {
        if (typeof value !== 'string') throw new SettingsError(`${path}: must be text`);
        const text = value.trim();
        if (text.length > COMMAND_LIMITS.customResponse) {
          throw new SettingsError(`${path}: must be ${COMMAND_LIMITS.customResponse} characters or fewer`);
        }
        out.customResponse = text;
        break;
      }
      default:
        throw new SettingsError(`${path}: is not a command setting`);
    }
  }
  return out;
}

// Reads a stored config leniently: a value that no longer fits its rule falls back to its default
// instead of breaking every command in the server.
function coerceStoredConfig(raw) {
  if (!isObject(raw)) return cloneCommandConfig(COMMAND_CONFIG_DEFAULTS);
  let out = cloneCommandConfig(COMMAND_CONFIG_DEFAULTS);
  for (const key of COMMAND_CONFIG_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    try {
      out = checkCommandConfig({ [key]: raw[key] }, out);
    } catch {
      // Keep the default for this key.
    }
  }
  return out;
}

function readStoredConfig(guildId, commandName) {
  const row = sql(
    'SELECT config_json, updated_at FROM command_configs WHERE guild_id = ? AND command_name = ?',
  ).get(guildId, commandName);
  if (!row) return null;
  let parsed;
  try {
    parsed = JSON.parse(row.config_json);
  } catch {
    parsed = {};
  }
  return { config: coerceStoredConfig(parsed), updatedAt: Number(row.updated_at) || 0 };
}

function finalizeConfig(commandName, config) {
  if (!PROTECTED_COMMANDS.has(commandName)) return config;
  return { ...config, enabled: true };
}

function writeStoredConfig(guildId, commandName, config) {
  const final = finalizeConfig(commandName, config);
  sql(
    `INSERT INTO command_configs (guild_id, command_name, config_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(guild_id, command_name)
     DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
  ).run(guildId, commandName, JSON.stringify(final), Date.now());
  return final;
}

// ---------------------------------------------------------------------------------------------
// Command config API
// ---------------------------------------------------------------------------------------------

export function getCommandConfig(guildId, commandName) {
  const name = cleanCommandName(commandName);
  const stored = readStoredConfig(guildId, name);
  return finalizeConfig(name, stored?.config ?? cloneCommandConfig(COMMAND_CONFIG_DEFAULTS));
}

// Lists every registered command with its current config. `registeredCommands` is the bot's
// command map (`name -> { command, feature }`); plain names or command objects also work. When it
// is omitted only commands with stored overrides are returned.
export function listCommandConfigs(guildId, registeredCommands) {
  const rows = new Map();
  for (const row of sql(
    'SELECT command_name, config_json, updated_at FROM command_configs WHERE guild_id = ?',
  ).all(guildId)) {
    let parsed;
    try {
      parsed = JSON.parse(row.config_json);
    } catch {
      parsed = {};
    }
    rows.set(row.command_name, {
      config: coerceStoredConfig(parsed),
      updatedAt: Number(row.updated_at) || 0,
    });
  }

  let names;
  if (registeredCommands === undefined || registeredCommands === null) {
    names = [...rows.keys()];
  } else if (registeredCommands instanceof Map) {
    names = [...registeredCommands.keys()];
  } else if (Array.isArray(registeredCommands)) {
    names = registeredCommands.map((entry) => {
      if (typeof entry === 'string') return entry;
      return entry?.name ?? entry?.command?.data?.name ?? entry?.data?.name ?? null;
    });
  } else if (isObject(registeredCommands)) {
    names = Object.keys(registeredCommands);
  } else {
    names = [];
  }

  const seen = new Set();
  const out = [];
  for (const rawName of names) {
    if (typeof rawName !== 'string') continue;
    let name;
    try {
      name = cleanCommandName(rawName);
    } catch {
      continue;
    }
    if (seen.has(name)) continue;
    seen.add(name);
    const stored = rows.get(name);
    const moduleId = COMMAND_MODULES[name] ?? 'core';
    out.push({
      name,
      module: moduleId,
      moduleLabel: MODULE_META[moduleId]?.label ?? moduleId,
      protected: PROTECTED_COMMANDS.has(name),
      customized: Boolean(stored),
      config: finalizeConfig(name, stored?.config ?? cloneCommandConfig(COMMAND_CONFIG_DEFAULTS)),
      updatedAt: stored?.updatedAt ?? null,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// Saves a partial change and returns the full config. Protected commands may change their meta
// (description, alias, cooldown, channel rules) but can never be switched off.
export function saveCommandConfig(guildId, commandName, patch) {
  const name = cleanCommandName(commandName);
  if (patch !== undefined && !isObject(patch)) throw new SettingsError('config: must be an object');
  if (isProtectedCommand(name) && patch?.enabled === false) {
    throw new UserError(`/${name} is a protected command and cannot be turned off.`);
  }
  const current = getCommandConfig(guildId, name);
  const next = checkCommandConfig(patch ?? {}, current, '');
  return writeStoredConfig(guildId, name, next);
}

// Removes the overrides for one command. Returns true when a stored config existed.
export function resetCommandConfig(guildId, commandName) {
  const name = cleanCommandName(commandName);
  const changes = sql('DELETE FROM command_configs WHERE guild_id = ? AND command_name = ?').run(guildId, name).changes;
  clearCommandCooldowns(guildId, name);
  return changes > 0;
}

function clearStoredConfigs(guildId, names) {
  let cleared = 0;
  for (const name of names) {
    cleared += sql('DELETE FROM command_configs WHERE guild_id = ? AND command_name = ?').run(guildId, name).changes;
  }
  return cleared;
}

// ---------------------------------------------------------------------------------------------
// Runtime command gate
// ---------------------------------------------------------------------------------------------

// Cooldowns are per server, command and member, and live only in memory: a restart clears them.
const cooldowns = new Map();
const COOLDOWN_SWEEP_AT = 5000;

const cooldownKey = (guildId, commandName, userId) => `${guildId}:${commandName}:${userId}`;

function sweepCooldowns(now) {
  if (cooldowns.size < COOLDOWN_SWEEP_AT) return;
  for (const [key, until] of cooldowns) {
    if (until <= now) cooldowns.delete(key);
  }
  if (cooldowns.size >= COOLDOWN_SWEEP_AT) cooldowns.clear();
}

export function clearCommandCooldowns(guildId, commandName) {
  const prefix = commandName ? `${guildId}:${commandName}:` : `${guildId}:`;
  let cleared = 0;
  for (const key of cooldowns.keys()) {
    if (key.startsWith(prefix)) {
      cooldowns.delete(key);
      cleared += 1;
    }
  }
  return cleared;
}

function memberHasAnyRole(member, roleIds) {
  if (!member || roleIds.length === 0) return false;
  if (typeof member.roles?.cache?.has === 'function') return roleIds.some((id) => member.roles.cache.has(id));
  if (Array.isArray(member.roles)) return roleIds.some((id) => member.roles.includes(id));
  if (typeof member.roles?.has === 'function') return roleIds.some((id) => member.roles.has(id));
  return false;
}

function memberHasManageGuild(interaction) {
  if (typeof interaction?.memberPermissions?.has === 'function') {
    return interaction.memberPermissions.has(P.ManageGuild);
  }
  if (typeof interaction?.member?.permissions?.has === 'function') {
    return interaction.member.permissions.has(P.ManageGuild);
  }
  return false;
}

const deny = (code, reason, retryAfterSec = 0) => ({ allowed: false, reason, code, retryAfterSec });

// Called by the command router before running a slash command. Never throws for ordinary rules;
// it answers with a reason the router can show privately.
export function checkCommandGate(interaction, commandName) {
  const guildId = interaction?.guildId ?? interaction?.guild?.id ?? null;
  if (!guildId) return { allowed: true };
  const name = String(commandName ?? interaction?.commandName ?? '').trim().toLowerCase();
  if (!COMMAND_NAME_RE.test(name)) return { allowed: true };

  const config = getCommandConfig(guildId, name);
  const protectedCommand = PROTECTED_COMMANDS.has(name);
  const manageGuild = memberHasManageGuild(interaction);

  if (!config.enabled && !protectedCommand) {
    return deny('disabled', `/${name} is turned off in this server.`);
  }

  const channelId = interaction?.channelId ?? interaction?.channel?.id ?? null;
  if (channelId && config.blockedChannels.includes(channelId)) {
    return deny('channel', `/${name} is not allowed in this channel.`);
  }
  if (config.allowedChannels.length > 0 && (!channelId || !config.allowedChannels.includes(channelId))) {
    return deny('channel', `/${name} only works in specific channels.`);
  }

  if (config.requiredRoles.length > 0 && !manageGuild) {
    if (!memberHasAnyRole(interaction?.member, config.requiredRoles)) {
      return deny('role', `You need one of the roles allowed to use /${name}.`);
    }
  }

  if (config.cooldownSec > 0 && !manageGuild && !memberHasAnyRole(interaction?.member, config.exemptRoles)) {
    const userId = interaction?.user?.id ?? interaction?.member?.id ?? null;
    if (userId) {
      const now = Date.now();
      const key = cooldownKey(guildId, name, userId);
      const until = cooldowns.get(key) ?? 0;
      if (until > now) {
        const retryAfterSec = Math.max(1, Math.ceil((until - now) / 1000));
        return deny('cooldown', `/${name} is on cooldown. Try again in ${retryAfterSec} second${retryAfterSec === 1 ? '' : 's'}.`, retryAfterSec);
      }
      cooldowns.set(key, now + config.cooldownSec * 1000);
      sweepCooldowns(now);
    }
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------------------------
// Module config bundles
// ---------------------------------------------------------------------------------------------

const BUNDLE_FORMAT = 'melon.module-config';
const BUNDLE_VERSION = 1;

function commandsOfModule(meta) {
  return meta.commands;
}

function exportCommandConfigs(guildId, names) {
  const commands = {};
  const responses = [];
  for (const name of names) {
    const stored = readStoredConfig(guildId, name);
    if (!stored) continue;
    const config = finalizeConfig(name, stored.config);
    commands[name] = config;
    if (config.customResponse) responses.push({ command: name, response: config.customResponse });
  }
  return { commands, responses };
}

// A portable, self-contained slice of one module's server settings: the settings group, the on/off
// switch, the per-command overrides and their custom responses.
export function exportModuleConfig(guildId, moduleId) {
  const meta = requireModule(moduleId);
  const settings = meta.settingsKey ? structuredClone(getGuild(guildId)[meta.settingsKey]) : null;
  const { commands, responses } = exportCommandConfigs(guildId, commandsOfModule(meta));
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    moduleId,
    label: meta.label,
    exportedAt: new Date().toISOString(),
    enabled: isModuleEnabled(guildId, moduleId),
    settings,
    commands,
    responses,
  };
}

function compareValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function changedSettingsFields(before, patch) {
  return Object.keys(patch).filter((key) => !compareValue(before?.[key], patch[key]));
}

// Validates and applies a bundle from exportModuleConfig. Everything is checked before the first
// write, so a bad file changes nothing. `dryRun` returns the same report without writing.
export function importModuleConfig(guildId, moduleId, bundle, { dryRun = false } = {}) {
  const meta = requireModule(moduleId);
  if (!isObject(bundle)) throw new UserError('That file does not contain a module configuration.');
  if (bundle.format !== undefined && bundle.format !== BUNDLE_FORMAT) {
    throw new UserError('That file is not a Melon module configuration.');
  }
  if (bundle.version !== undefined && bundle.version !== BUNDLE_VERSION) {
    throw new UserError(`That file uses module format ${String(bundle.version)}, not ${BUNDLE_VERSION}.`);
  }
  if (bundle.moduleId !== undefined && bundle.moduleId !== moduleId) {
    throw new UserError(`That file holds the "${String(bundle.moduleId)}" module, not "${moduleId}".`);
  }

  const warnings = [];

  // Settings group.
  let settingsPatch = null;
  if (bundle.settings !== undefined && bundle.settings !== null) {
    if (!meta.settingsKey) {
      warnings.push(`${meta.label} has no settings group, so its settings were skipped.`);
    } else {
      if (!isObject(bundle.settings)) throw new SettingsError('settings: must be an object');
      settingsPatch = validate(guildSchema[meta.settingsKey], bundle.settings);
    }
  }
  const beforeSettings = meta.settingsKey ? getGuild(guildId)[meta.settingsKey] : null;
  const settingsFields = settingsPatch ? changedSettingsFields(beforeSettings, settingsPatch) : [];

  // On/off switch. Modules outside settings.MODULES cannot be switched per server yet.
  const beforeEnabled = isModuleEnabled(guildId, moduleId);
  let enabledAfter = beforeEnabled;
  let enabledPatch = null;
  if (typeof bundle.enabled === 'boolean') {
    if (PROTECTED_MODULES.has(moduleId)) {
      if (bundle.enabled === false) warnings.push(`${meta.label} is core infrastructure and cannot be turned off.`);
      enabledAfter = true;
    } else if (Object.hasOwn(MODULES, moduleId)) {
      enabledPatch = bundle.enabled;
      enabledAfter = bundle.enabled;
      if (bundle.enabled === false) {
        const impact = checkDependencyImpact(guildId, moduleId, false);
        for (const warning of impact.warnings) warnings.push(warning);
      }
    } else if (bundle.enabled !== beforeEnabled) {
      warnings.push(`${meta.label} cannot be switched on or off per server yet.`);
    }
  }

  // Per-command overrides. Explicit commands win over the responses list (which is derived from
  // them, but older files may only carry the list).
  const rawCommandPatches = new Map();
  if (bundle.commands !== undefined) {
    if (!isObject(bundle.commands)) throw new SettingsError('commands: must be an object');
    for (const [rawName, patch] of Object.entries(bundle.commands)) {
      const name = cleanCommandName(rawName);
      if (!isObject(patch)) throw new SettingsError(`commands.${name}: must be an object`);
      rawCommandPatches.set(name, patch);
    }
  }
  if (bundle.responses !== undefined) {
    if (!Array.isArray(bundle.responses)) throw new SettingsError('responses: must be a list');
    if (bundle.responses.length > 200) throw new SettingsError('responses: can have up to 200 entries');
    bundle.responses.forEach((item, index) => {
      const path = `responses[${index + 1}]`;
      if (!isObject(item) || typeof item.command !== 'string' || typeof item.response !== 'string') {
        throw new SettingsError(`${path}: needs a command and a response`);
      }
      const name = cleanCommandName(item.command);
      const existing = rawCommandPatches.get(name) ?? {};
      if (!Object.hasOwn(existing, 'customResponse')) {
        rawCommandPatches.set(name, { ...existing, customResponse: item.response });
      }
    });
  }

  const commandChanges = [];
  const commandWrites = [];
  for (const [name, patch] of rawCommandPatches) {
    const owner = COMMAND_MODULES[name];
    if (owner && owner !== moduleId) {
      throw new SettingsError(`commands.${name}: belongs to the ${MODULE_META[owner]?.label ?? owner} module`);
    }
    if (!owner && !meta.commands.includes(name)) {
      throw new SettingsError(`commands.${name}: is not a command of the ${meta.label} module`);
    }
    if (isProtectedCommand(name) && patch.enabled === false) {
      throw new UserError(`/${name} is a protected command and the file tries to turn it off.`);
    }
    const current = getCommandConfig(guildId, name);
    const next = checkCommandConfig(patch, current, `commands.${name}`);
    if (isProtectedCommand(name)) next.enabled = true;
    if (compareValue(current, next)) continue;
    commandChanges.push(name);
    commandWrites.push({ name, config: next });
  }

  const result = {
    moduleId,
    label: meta.label,
    dryRun: Boolean(dryRun),
    enabled: { before: beforeEnabled, after: enabledAfter, changed: beforeEnabled !== enabledAfter },
    settings: {
      available: Boolean(meta.settingsKey),
      changed: settingsFields.length > 0,
      fields: settingsFields,
      applied: settingsPatch,
    },
    commands: { total: rawCommandPatches.size, changed: commandChanges },
    warnings,
  };

  if (dryRun) return result;

  const patch = {};
  if (settingsPatch && settingsFields.length > 0) patch[meta.settingsKey] = settingsPatch;
  if (enabledPatch !== null && enabledPatch !== beforeEnabled) patch.modules = { [moduleId]: enabledPatch };
  if (Object.keys(patch).length > 0) patchGuild(guildId, patch);
  for (const write of commandWrites) {
    writeStoredConfig(guildId, write.name, write.config);
    clearCommandCooldowns(guildId, write.name);
  }
  return result;
}

// Restores a module's settings group to schema defaults and drops its command overrides. The
// module's on/off switch is deliberately left alone: an admin may want defaults while it is off.
export function restoreModuleDefaults(guildId, moduleId) {
  const meta = requireModule(moduleId);
  const result = {
    moduleId,
    label: meta.label,
    settingsReset: false,
    clearedCommands: 0,
    enabledUnchanged: true,
    warnings: [],
  };
  if (meta.settingsKey) {
    patchGuild(guildId, { [meta.settingsKey]: structuredClone(defaults(guildSchema[meta.settingsKey])) });
    result.settingsReset = true;
  } else {
    result.warnings.push(`${meta.label} keeps its settings outside the server settings schema, so only command overrides were reset.`);
  }
  const cleared = clearStoredConfigs(guildId, commandsOfModule(meta));
  for (const name of commandsOfModule(meta)) clearCommandCooldowns(guildId, name);
  result.clearedCommands = cleared;
  return result;
}

// ---------------------------------------------------------------------------------------------
// Guild command overrides
// ---------------------------------------------------------------------------------------------

// Accepts the bot's command map (name -> { command, feature }), a plain list of command objects,
// or raw command JSON, and normalises each entry to { name, json }.
function normalizeCommandEntries(globalCommands) {
  const raw = [];
  if (globalCommands instanceof Map) {
    for (const [name, entry] of globalCommands) raw.push([name, entry]);
  } else if (Array.isArray(globalCommands)) {
    for (const entry of globalCommands) raw.push([null, entry]);
  } else if (isObject(globalCommands)) {
    for (const [name, entry] of Object.entries(globalCommands)) raw.push([name, entry]);
  }

  const entries = [];
  const seen = new Set();
  for (const [mapName, entry] of raw) {
    const candidate = entry?.command?.data ?? entry?.data ?? entry?.command ?? entry;
    let json;
    try {
      json = typeof candidate?.toJSON === 'function' ? candidate.toJSON() : candidate;
    } catch {
      json = null;
    }
    if (!isObject(json)) continue;
    const name = String(json.name ?? mapName ?? '').trim().toLowerCase();
    if (!COMMAND_NAME_RE.test(name) || seen.has(name)) continue;
    if (json.name !== name) json = { ...json, name };
    seen.add(name);
    entries.push({ name, json: structuredClone(json) });
  }
  return entries;
}

// Guild-side command JSON for every command with a custom description or alias. Guild commands
// shadow the global ones, so the global description changes in this server only. Aliases become
// extra guild commands. Stays inside Discord's 100 guild command limit and never reuses a name.
export function buildGuildCommandOverrides(guildId, globalCommands) {
  const entries = normalizeCommandEntries(globalCommands);
  const usedNames = new Set(entries.map((entry) => entry.name));
  const overrides = [];

  for (const entry of entries) {
    if (overrides.length >= 100) break;
    const stored = readStoredConfig(guildId, entry.name);
    if (!stored) continue;
    const config = finalizeConfig(entry.name, stored.config);
    const description = config.customDescription
      ? config.customDescription.slice(0, COMMAND_LIMITS.customDescription)
      : null;
    const alias = config.customAlias && config.customAlias !== entry.name ? config.customAlias : null;
    if (!description && !alias) continue;

    if (description) {
      overrides.push({ ...structuredClone(entry.json), description });
    }

    if (alias && !usedNames.has(alias) && overrides.length < 100) {
      const globalDescription = String(entry.json.description ?? '').slice(0, COMMAND_LIMITS.customDescription);
      const aliasDescription = description ?? (globalDescription || `/${entry.name}`);
      overrides.push({ ...structuredClone(entry.json), name: alias, description: aliasDescription });
      usedNames.add(alias);
    }
  }

  return overrides.slice(0, 100);
}
