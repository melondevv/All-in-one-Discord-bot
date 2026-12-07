// Backend for the instance owner's control center: redacted live logs, real system metrics, runtime
// settings, maintenance mode and a safe restart. Every caller must already have proved the person is
// the instance owner (src/access.js); nothing here takes a guild or user, and bootstrap secrets stay
// in .env where they can never be read back or overwritten from the dashboard.
import { readFileSync, statfsSync } from 'node:fs';
import * as os from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import { format } from 'node:util';
import { db, dbPath, dbSizeBytes, dataDir, kv, sql } from './db.js';
import { parseYaml, stringifyYaml } from './embed-yaml.js';
import { MODULES } from './settings.js';
import { getUpdaterConfig, requestRestart } from './updater.js';
import { dashboardPort, UserError } from './util.js';

// ---- Secrets ----------------------------------------------------------------------------------
// Live values of these are replaced anywhere a log line, export or error is produced. Values that
// are empty (or too short to be a real key) are skipped so common words are not mangled.
export const SECRET_ENV_KEYS = Object.freeze([
  'DISCORD_TOKEN',
  'DISCORD_CLIENT_SECRET',
  'LAVALINK_PASSWORD',
  'CLOUDFLARE_TUNNEL_TOKEN',
  'UPDATE_TOKEN',
  'UPDATE_WEBHOOK_SECRET',
  'MELON_SECRET_KEY',
  'TWITCH_CLIENT_SECRET',
]);

const PATTERNS = [
  // Discord webhook URL, with or without protocol.
  [
    /(?:https?:\/\/)?(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/gi,
    'https://discord.com/api/webhooks/[redacted]',
  ],
  // Discord bot token: the three parts Discord shows in the Developer Portal.
  [/\b[MN][A-Za-z\d]{23,28}\.[\w-]{6}\.[\w-]{27,}\b/g, '[redacted discord token]'],
  // Authorization header values.
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]'],
  // GitHub tokens, which may end up in updater errors.
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[redacted github token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[redacted github token]'],
];

const ASSIGNMENTS = SECRET_ENV_KEYS.map((key) => [
  new RegExp(`\\b${key}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"',;]+)`, 'gi'),
  `${key}=[redacted]`,
]);

// Replaces secrets in any text. Never throws: logging must survive an odd input.
export function redactSensitive(text) {
  let out = typeof text === 'string' ? text : String(text ?? '');
  if (!out) return out;
  try {
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
    for (const [pattern, replacement] of ASSIGNMENTS) out = out.replace(pattern, replacement);
    for (const key of SECRET_ENV_KEYS) {
      const value = process.env[key];
      if (value && value.length >= 8) out = out.split(value).join('[redacted]');
    }
  } catch {
    // A redaction failure must never stop the caller from logging.
  }
  return out;
}

// ---- Live log store ---------------------------------------------------------------------------

export const LOG_LEVELS = Object.freeze(['error', 'warn', 'info', 'debug']);
const LOG_RETENTION_KEY = 'control:logRetention';
const MIN_RETENTION = 200;
const MAX_RETENTION = 5000;
const DEFAULT_RETENTION = 1000;
const MAX_MESSAGE = 2000;
const MAX_QUERY = 1000;

const logs = [];
let nextLogId = 1;
let retentionCache;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function retentionValue(raw) {
  const number = Number(raw);
  if (!Number.isInteger(number) || number < MIN_RETENTION || number > MAX_RETENTION) return DEFAULT_RETENTION;
  return number;
}

export function getLogRetention() {
  if (retentionCache === undefined) retentionCache = retentionValue(kv.get(LOG_RETENTION_KEY));
  return retentionCache;
}

function trimLogs() {
  const cap = getLogRetention();
  if (logs.length > cap) logs.splice(0, logs.length - cap);
}

function normalizeLevel(level) {
  return LOG_LEVELS.includes(level) ? level : 'info';
}

function normalizeModule(module) {
  const text = String(module ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
  return text || 'bot';
}

function clampMessage(text) {
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE - 1)}…` : text;
}

function splitTag(text, module) {
  if (module) return { module: normalizeModule(module), message: text };
  const match = /^\[([A-Za-z0-9_-]{1,32})\]\s*([\s\S]*)$/.exec(text);
  if (!match) return { module: 'bot', message: text };
  return { module: normalizeModule(match[1]), message: match[2] || text };
}

// Adds one entry. The message is always redacted and capped, so the buffer cannot hold a secret.
export function pushLog(level, module, rawMessage) {
  const text = redactSensitive(String(rawMessage ?? '')).trim();
  if (!text) return null;
  const { module: tag, message } = splitTag(text, module);
  const entry = {
    id: nextLogId++,
    ts: Date.now(),
    level: normalizeLevel(level),
    module: tag,
    message: clampMessage(message),
  };
  logs.push(entry);
  trimLogs();
  return { ...entry };
}

// Matches one entry against a filter set. Level 'all' (or anything unknown) matches every level.
function matchesFilter(entry, wantedLevel, wantedModule, needle) {
  if (wantedLevel && entry.level !== wantedLevel) return false;
  if (wantedModule && entry.module !== wantedModule) return false;
  if (needle && !entry.message.toLowerCase().includes(needle) && !entry.module.includes(needle)) return false;
  return true;
}

function normalFilters({ level = 'all', module = '', q = '' } = {}) {
  return {
    wantedLevel: LOG_LEVELS.includes(level) ? level : null,
    wantedModule: String(module ?? '').trim().toLowerCase(),
    needle: String(q ?? '').trim().toLowerCase(),
  };
}

// Queries newest-first by default. With sinceId it returns older-to-newer entries after that id, so
// a dashboard can poll for new lines without duplicates or gaps.
export function queryLogs({ level = 'all', module = '', q = '', sinceId = 0, limit = 200 } = {}) {
  const cap = clamp(Math.trunc(Number(limit) || 200), 1, MAX_QUERY);
  const { wantedLevel, wantedModule, needle } = normalFilters({ level, module, q });
  const after = Number(sinceId) > 0 ? Number(sinceId) : 0;

  const out = [];
  if (after) {
    for (const entry of logs) {
      if (entry.id <= after) continue;
      if (!matchesFilter(entry, wantedLevel, wantedModule, needle)) continue;
      out.push({ ...entry });
      if (out.length >= cap) break;
    }
    return out;
  }
  for (let index = logs.length - 1; index >= 0 && out.length < cap; index -= 1) {
    if (matchesFilter(logs[index], wantedLevel, wantedModule, needle)) out.push({ ...logs[index] });
  }
  return out;
}

// Chronological plain-text export of every matching entry, redacted again in case an entry predates
// a redaction rule. Not capped, so a 5000-entry buffer exports completely.
export function exportLogsText({ level = 'all', module = '', q = '' } = {}) {
  const { wantedLevel, wantedModule, needle } = normalFilters({ level, module, q });
  return logs
    .filter((entry) => matchesFilter(entry, wantedLevel, wantedModule, needle))
    .map((entry) => `${new Date(entry.ts).toISOString()} ${entry.level.toUpperCase().padEnd(5)} [${entry.module}] ${redactSensitive(entry.message)}`)
    .join('\n');
}

export function clearControlLogs() {
  const cleared = logs.length;
  logs.length = 0;
  return cleared;
}

// Forwards console output into the ring buffer. Idempotent and keeps stdout unchanged: the original
// function runs after the entry is stored, and a failure to store never swallows output.
let consoleHooked = false;

export function installConsoleHook() {
  if (consoleHooked) return { installed: false, alreadyInstalled: true };
  consoleHooked = true;
  const levels = { log: 'info', info: 'info', warn: 'warn', error: 'error', debug: 'debug' };
  for (const [name, level] of Object.entries(levels)) {
    const original = console[name];
    if (typeof original !== 'function') continue;
    console[name] = function controlCenterConsole(...args) {
      try {
        pushLog(level, null, format(...args));
      } catch {
        // Never break console output.
      }
      return original.apply(this, args);
    };
  }
  return { installed: true, alreadyInstalled: false };
}

// ---- Background task registry -----------------------------------------------------------------

const taskRegistry = new Map();
let nextTaskId = 1;

// Visibility hook for features that own a timer: register it, then call the returned function when
// the timer stops. Nothing is cancelled here; callers stay responsible for their own handles.
export function registerTask({ name, module = 'bot', kind = 'interval', intervalMs = 0 } = {}) {
  const label = String(name ?? '').trim();
  if (!label) throw new UserError('A background task needs a name.');
  const id = nextTaskId++;
  const interval = Number(intervalMs);
  taskRegistry.set(id, {
    id,
    name: label.slice(0, 64),
    module: normalizeModule(module),
    kind: String(kind ?? 'interval').slice(0, 24) || 'interval',
    intervalMs: Number.isFinite(interval) ? Math.max(0, Math.round(interval)) : 0,
    registeredAt: Date.now(),
  });
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    taskRegistry.delete(id);
  };
}

export function listActiveTasks() {
  return [...taskRegistry.values()].map((task) => ({ ...task }));
}

function readNodeResources() {
  try {
    if (typeof process.getActiveResourcesInfo !== 'function') return { available: false, total: 0, counts: {} };
    const info = process.getActiveResourcesInfo();
    const counts = {};
    for (const type of info) counts[type] = (counts[type] ?? 0) + 1;
    const sorted = Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
    return { available: true, total: info.length, counts: sorted };
  } catch {
    return { available: false, total: 0, counts: {} };
  }
}

// ---- Metrics ----------------------------------------------------------------------------------

const BOT_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
})();

let cpuSample = { usage: process.cpuUsage(), at: Date.now() };
let lastCpuUsagePercent = 0;
const MIN_CPU_SAMPLE_MS = 250;
const round1 = (value) => Math.round(value * 10) / 10;

function sampleCpu() {
  const now = Date.now();
  const elapsedMs = now - cpuSample.at;
  const cores = os.cpus().length || 1;
  // Too short a window reports noise (hundreds of percent on startup), so keep the previous value
  // and leave the baseline alone until a real interval has passed.
  if (elapsedMs < MIN_CPU_SAMPLE_MS) {
    return {
      usagePercent: lastCpuUsagePercent,
      perCorePercent: round1(lastCpuUsagePercent / cores),
      cores,
      sampleWindowMs: elapsedMs,
      warmingUp: true,
    };
  }
  const delta = process.cpuUsage(cpuSample.usage);
  cpuSample = { usage: process.cpuUsage(), at: now };
  const usedMs = (delta.user + delta.system) / 1000;
  const usagePercent = round1((usedMs / elapsedMs) * 100);
  lastCpuUsagePercent = usagePercent;
  return {
    usagePercent,
    perCorePercent: round1(usagePercent / cores),
    cores,
    sampleWindowMs: elapsedMs,
    warmingUp: false,
  };
}

function displayPath(target) {
  const rel = relative(process.cwd(), target);
  const shown = rel && !isAbsolute(rel) && !rel.startsWith('..') ? rel : target;
  return shown.split(sep).join('/');
}

// Real filesystem numbers from Node's statfs. Null when the platform or filesystem has no answer.
function readDisk() {
  if (typeof statfsSync !== 'function') return null;
  try {
    const stat = statfsSync(dataDir);
    const blockSize = Number(stat.bsize);
    const totalBytes = Number(stat.blocks) * blockSize;
    const freeBytes = Number(stat.bavail) * blockSize;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes)) return null;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    return {
      path: displayPath(dataDir),
      totalBytes,
      freeBytes,
      usedBytes,
      usedPercent: round1((usedBytes / totalBytes) * 100),
    };
  } catch {
    return null;
  }
}

function readDatabase() {
  const base = { path: displayPath(dbPath) };
  try {
    const mode = String(sql('PRAGMA journal_mode').get()?.journal_mode ?? 'unknown').toLowerCase();
    const tables = Number(sql("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get()?.n) || 0;
    sql('SELECT 1 AS ok').get();
    return { ...base, sizeBytes: dbSizeBytes(), journalMode: mode, tablesCount: tables, healthy: true };
  } catch (error) {
    return {
      ...base,
      sizeBytes: 0,
      journalMode: 'unknown',
      tablesCount: 0,
      healthy: false,
      error: redactSensitive(error?.message ?? 'The database did not answer.'),
    };
  }
}

// @discordjs/ws status codes, mapped to the words the dashboard shows.
const WS_STATUS = {
  0: 'ready',
  1: 'connecting',
  2: 'reconnecting',
  3: 'idle',
  4: 'nearly',
  5: 'disconnected',
  6: 'waiting_for_guilds',
  7: 'identifying',
  8: 'resuming',
};

function readDiscord(client) {
  const status = client?.ws?.status;
  const code = typeof status === 'number' ? status : null;
  let guildsCount = 0;
  let usersEstimate = 0;
  try {
    guildsCount = client?.guilds?.cache?.size ?? 0;
    usersEstimate = client?.guilds?.cache?.reduce((sum, guild) => sum + (guild.memberCount ?? 0), 0) ?? 0;
  } catch {
    // Cache may be mid-sweep; the counts stay zero rather than failing the whole overview.
  }
  const ping = client?.ws?.ping;
  return {
    ready: Boolean(client?.isReady?.()),
    wsStatus: code === null ? 'unknown' : (WS_STATUS[code] ?? `unknown_${code}`),
    wsStatusCode: code,
    pingMs: typeof ping === 'number' && Number.isFinite(ping) && ping >= 0 ? Math.round(ping) : -1,
    guildsCount,
    usersEstimate,
  };
}

// Module switches are per server, so "active" means enabled in at least one server.
export function getModuleHealth() {
  const keys = Object.keys(MODULES);
  const enabledCounts = Object.fromEntries(keys.map((key) => [key, 0]));
  let guilds = 0;
  try {
    const rows = sql('SELECT data FROM guild_settings').all();
    guilds = rows.length;
    for (const row of rows) {
      let data;
      try {
        data = JSON.parse(row.data);
      } catch {
        continue;
      }
      const modules = data?.modules ?? {};
      for (const key of keys) {
        if (modules[key] === true) enabledCounts[key] += 1;
      }
    }
  } catch {
    // A database problem is already reported by the database section of the overview.
  }
  const active = keys.filter((key) => enabledCounts[key] > 0);
  const unused = keys.filter((key) => enabledCounts[key] === 0);
  const maintenance = getMaintenanceState();
  return {
    totalModules: keys.length,
    guilds,
    activeModules: active.length,
    active,
    unused,
    enabledCounts,
    maintenanceDisabled: maintenance.disabledFeatures,
    healthy: guilds === 0 || unused.length === 0,
  };
}

// Real metrics only. Disk and Discord values are null/false when they cannot be read, never faked.
export function getSystemOverview(client = null) {
  const cpu = sampleCpu();
  const memory = process.memoryUsage();
  const loadAvg = os.loadavg();
  const cores = cpu.cores;
  const totalMemory = os.totalmem();
  const freeMemory = os.freemem();
  const registered = listActiveTasks();

  return {
    generatedAt: Date.now(),
    botVersion: BOT_VERSION,
    appUptimeSec: Math.floor(process.uptime()),
    discordUptimeMs: typeof client?.uptime === 'number' ? client.uptime : 0,
    os: {
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      cpus: cores,
      loadAvg: loadAvg.map((value) => Math.round(value * 100) / 100),
    },
    runtime: {
      node: process.version,
      pid: process.pid,
      supervised: process.env.MELON_SUPERVISED === '1',
      docker: process.env.MELON_DOCKER === '1',
      dataDir: displayPath(dataDir),
    },
    cpu: {
      ...cpu,
      loadAvg: {
        one: Math.round(loadAvg[0] * 100) / 100,
        five: Math.round(loadAvg[1] * 100) / 100,
        fifteen: Math.round(loadAvg[2] * 100) / 100,
      },
      loadPercent: round1((loadAvg[0] / cores) * 100),
    },
    memory: {
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external ?? 0,
      sysTotalBytes: totalMemory,
      sysFreeBytes: freeMemory,
      sysUsedPercent: totalMemory > 0 ? round1(((totalMemory - freeMemory) / totalMemory) * 100) : null,
    },
    disk: readDisk(),
    database: readDatabase(),
    discord: readDiscord(client),
    activeTasks: {
      registered,
      registeredCount: registered.length,
      nodeResources: readNodeResources(),
    },
    activeModules: getModuleHealth(),
    recentErrors: logs.filter((entry) => entry.level === 'error').slice(-10).reverse(),
    logStore: { retention: getLogRetention(), entries: logs.length, levels: [...LOG_LEVELS] },
  };
}

// ---- Runtime configuration --------------------------------------------------------------------

// Each setting declares where it takes effect. Bootstrap secrets are absent by design: they are
// read from .env and can be neither read back nor written here.
const RUNTIME_SETTINGS = {
  logRetention: {
    kind: 'immediate',
    type: 'int',
    min: MIN_RETENTION,
    max: MAX_RETENTION,
    default: DEFAULT_RETENTION,
    label: 'Log retention',
    hint: 'How many log entries the control center keeps in memory.',
  },
  dashboardRateLimitScale: {
    kind: 'immediate',
    type: 'number',
    min: 0.25,
    max: 4,
    default: 1,
    label: 'Dashboard rate limit scale',
    hint: 'Multiplies the dashboard request limits. 1 is the shipped default; lower is stricter.',
  },
  monitoringDefaultRetentionDays: {
    kind: 'immediate',
    type: 'int',
    min: 1,
    max: 365,
    default: 30,
    label: 'Monitoring retention (days)',
    hint: 'Default age of uptime checks kept by new monitors.',
  },
  presenceRotateIntervalSec: {
    kind: 'immediate',
    type: 'int',
    min: 0,
    max: 86_400,
    default: 0,
    label: 'Presence rotation interval (seconds)',
    hint: 'How often to rotate the status text. 0 turns rotation off.',
  },
  maintenanceMode: {
    kind: 'immediate',
    type: 'bool',
    default: false,
    label: 'Maintenance mode',
    hint: 'Pauses member-facing features while you maintain the instance.',
  },
  dashboardPort: {
    kind: 'restart_required',
    type: 'int',
    min: 1,
    max: 65_535,
    default: () => {
      const port = dashboardPort();
      return Number.isInteger(port) && port > 0 ? port : 3000;
    },
    env: ['PORT', 'SERVER_PORT'],
    label: 'Dashboard port',
    hint: 'The port the dashboard listens on. Takes effect after a restart.',
  },
  updateMode: {
    kind: 'restart_required',
    type: 'pick',
    options: ['off', 'notify', 'auto'],
    default: () => getUpdaterConfig().mode,
    env: ['UPDATE_MODE'],
    label: 'Update mode',
    hint: 'off, notify or auto. Takes effect after a restart.',
  },
  updateChannel: {
    kind: 'restart_required',
    type: 'pick',
    options: ['main', 'releases'],
    default: () => getUpdaterConfig().channel,
    env: ['UPDATE_CHANNEL'],
    label: 'Update channel',
    hint: 'Track main branch commits or GitHub releases. Takes effect after a restart.',
  },
  updateIntervalMinutes: {
    kind: 'restart_required',
    type: 'int',
    min: 1,
    max: 1440,
    default: () => getUpdaterConfig().intervalMinutes,
    env: ['UPDATE_INTERVAL'],
    label: 'Update check interval (minutes)',
    hint: 'How often to check for updates. Takes effect after a restart.',
  },
  dashboardUrl: {
    kind: 'external_required',
    type: 'text',
    default: () => (process.env.DASHBOARD_URL || '').replace(/\/+$/, '') || null,
    env: ['DASHBOARD_URL'],
    label: 'Dashboard address',
    hint: 'Change DASHBOARD_URL in .env, then add <address>/auth/callback under OAuth2 > Redirects in the Discord Developer Portal and point DNS or the proxy at this machine.',
  },
  cloudflareTunnel: {
    kind: 'external_required',
    type: 'bool',
    default: () => Boolean(process.env.CLOUDFLARE_TUNNEL_TOKEN),
    env: ['CLOUDFLARE_TUNNEL_TOKEN'],
    label: 'Cloudflare Tunnel',
    hint: 'Needs CLOUDFLARE_TUNNEL_TOKEN in .env and the tunnel/DNS route in the Cloudflare dashboard.',
  },
  lavalink: {
    kind: 'external_required',
    type: 'object',
    default: () => ({
      host: process.env.LAVALINK_HOST || '',
      port: Number.parseInt(process.env.LAVALINK_PORT ?? '', 10) || 2333,
      secure: process.env.LAVALINK_SECURE === 'true',
      passwordConfigured: Boolean(process.env.LAVALINK_PASSWORD),
    }),
    env: ['LAVALINK_HOST', 'LAVALINK_PORT', 'LAVALINK_PASSWORD', 'LAVALINK_SECURE'],
    label: 'Lavalink server',
    hint: 'Run a Lavalink v4 server and set LAVALINK_HOST, LAVALINK_PORT and LAVALINK_PASSWORD in .env.',
  },
};

const RESTART_KEYS = Object.entries(RUNTIME_SETTINGS).filter(([, spec]) => spec.kind === 'restart_required').map(([key]) => key);
const IMMEDIATE_KEYS = Object.entries(RUNTIME_SETTINGS).filter(([, spec]) => spec.kind === 'immediate').map(([key]) => key);
const EXTERNAL_KEYS = Object.entries(RUNTIME_SETTINGS).filter(([, spec]) => spec.kind === 'external_required').map(([key]) => key);

function defaultValue(spec) {
  return typeof spec.default === 'function' ? spec.default() : structuredClone(spec.default);
}

// Values already stored in kv that no longer fit the schema fall back to the default.
function sanitizeStored(spec, raw) {
  try {
    return checkValue(spec, raw);
  } catch {
    return defaultValue(spec);
  }
}

function checkValue(spec, raw) {
  if (spec.type === 'bool') {
    if (typeof raw === 'boolean') return raw;
    if (raw === 'true' || raw === 1 || raw === '1') return true;
    if (raw === 'false' || raw === 0 || raw === '0') return false;
    throw new UserError(`${spec.label} must be true or false.`);
  }
  if (spec.type === 'int' || spec.type === 'number') {
    const text = typeof raw === 'string' ? raw.trim() : raw;
    if (text === '' || text === null || text === undefined) {
      throw new UserError(`${spec.label} needs a number.`);
    }
    const number = Number(text);
    if (!Number.isFinite(number)) throw new UserError(`${spec.label} needs a number.`);
    if (spec.type === 'int' && !Number.isInteger(number)) {
      throw new UserError(`${spec.label} must be a whole number.`);
    }
    if (number < spec.min || number > spec.max) {
      throw new UserError(`${spec.label} must be between ${spec.min} and ${spec.max}.`);
    }
    return number;
  }
  if (spec.type === 'pick') {
    const text = String(raw ?? '').trim();
    if (!spec.options.includes(text)) {
      throw new UserError(`${spec.label} must be one of: ${spec.options.join(', ')}.`);
    }
    return text;
  }
  return raw;
}

// What this process actually started with. Restart-only settings are compared against it, so the
// dashboard can say "saved, restart required" and stop saying it once the value matches again.
let bootBaseline;
function restartBaseline() {
  if (!bootBaseline) {
    bootBaseline = {};
    for (const key of RESTART_KEYS) {
      const spec = RUNTIME_SETTINGS[key];
      let value;
      try {
        value = checkValue(spec, defaultValue(spec));
      } catch {
        value = defaultValue(spec);
      }
      bootBaseline[key] = value;
    }
  }
  return bootBaseline;
}

function settingValue(key) {
  const spec = RUNTIME_SETTINGS[key];
  if (key === 'maintenanceMode') {
    return { value: getMaintenanceState().enabled, source: 'maintenance' };
  }
  if (spec.kind === 'immediate') {
    const stored = kv.get(`control:${key}`);
    if (stored === undefined) return { value: defaultValue(spec), source: 'default' };
    return { value: sanitizeStored(spec, stored), source: 'saved' };
  }
  if (spec.kind === 'restart_required') {
    const overrides = kv.get('control:runtime');
    const override = overrides && typeof overrides === 'object' ? overrides[key] : undefined;
    if (override === undefined) return { value: restartBaseline()[key], source: 'running' };
    return { value: sanitizeStored(spec, override), source: 'saved' };
  }
  return { value: defaultValue(spec), source: 'environment' };
}

export function getRuntimeConfig() {
  const settings = {};
  const pendingRestartChanges = [];
  for (const [key, spec] of Object.entries(RUNTIME_SETTINGS)) {
    const { value, source } = settingValue(key);
    const restartRequired = spec.kind === 'restart_required';
    if (restartRequired && source === 'saved' && value !== restartBaseline()[key]) pendingRestartChanges.push(key);
    settings[key] = {
      key,
      label: spec.label,
      kind: spec.kind,
      type: spec.type,
      value,
      default: defaultValue(spec),
      editable: spec.kind !== 'external_required',
      restartRequired,
      applied: !restartRequired || source !== 'saved',
      source,
      hint: spec.hint,
      env: spec.env ?? [],
      ...(spec.min !== undefined ? { min: spec.min } : {}),
      ...(spec.max !== undefined ? { max: spec.max } : {}),
      ...(spec.options ? { options: [...spec.options] } : {}),
    };
  }
  return {
    generatedAt: Date.now(),
    settings,
    groups: {
      immediate: [...IMMEDIATE_KEYS],
      restart_required: [...RESTART_KEYS],
      external_required: [...EXTERNAL_KEYS],
    },
    pendingRestartChanges,
    needsRestart: pendingRestartChanges.length > 0,
    maintenance: getMaintenanceState(),
    restart: canRestart(),
    // Names only. The values are never serialised, read back or accepted from a client.
    bootstrapSecrets: {
      managedInEnv: [...SECRET_ENV_KEYS],
      editable: false,
    },
  };
}

// Validates every key first, then writes, so a bad value cannot leave half a patch saved.
export function saveRuntimeConfig(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new UserError('Send the runtime settings as an object.');
  }
  const keys = Object.keys(patch);
  if (!keys.length) throw new UserError('No runtime settings were changed.');

  const accepted = {};
  for (const key of keys) {
    if (SECRET_ENV_KEYS.includes(key)) {
      throw new UserError(`${key} is a bootstrap secret and can only be set in .env.`);
    }
    if (!Object.hasOwn(RUNTIME_SETTINGS, key)) throw new UserError(`"${key}" is not a runtime setting.`);
    const spec = RUNTIME_SETTINGS[key];
    if (spec.kind === 'external_required') {
      throw new UserError(`${spec.label} needs an infrastructure or .env change, not a runtime save. ${spec.hint}`);
    }
    accepted[key] = checkValue(spec, patch[key]);
  }

  const changed = [];
  const overrides = { ...(kv.get('control:runtime') ?? {}) };
  for (const [key, value] of Object.entries(accepted)) {
    const spec = RUNTIME_SETTINGS[key];
    const before = settingValue(key).value;
    if (key === 'maintenanceMode') {
      if (before !== value) {
        setMaintenanceState({ enabled: value });
        changed.push(key);
      }
      continue;
    }
    if (spec.kind === 'immediate') {
      const current = before;
      if (key === 'logRetention') {
        kv.set(LOG_RETENTION_KEY, value);
        retentionCache = value;
        trimLogs();
      } else {
        kv.set(`control:${key}`, value);
      }
      if (current !== value) changed.push(key);
      continue;
    }
    // Restart-only: keep an override until it matches what this process started with again.
    if (value === restartBaseline()[key]) delete overrides[key];
    else overrides[key] = value;
    if (before !== value) changed.push(key);
  }
  kv.set('control:runtime', overrides);
  if (changed.length) {
    pushLog('info', 'control', `Runtime settings changed: ${changed.join(', ')}.`);
  }
  return { ...getRuntimeConfig(), changed };
}

export function exportRuntimeYaml() {
  const config = getRuntimeConfig();
  const values = { version: 1 };
  for (const key of [...IMMEDIATE_KEYS, ...RESTART_KEYS]) values[key] = config.settings[key].value;
  return stringifyYaml(values);
}

// Parses and checks an uploaded file without saving it. Returns the values that a follow-up
// saveRuntimeConfig(values.patch) would write.
export function validateRuntimeYaml(yamlText) {
  const errors = [];
  const warnings = [];
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    return {
      ok: false,
      errors: [{ path: '', message: 'Paste a runtime settings file first.' }],
      warnings,
      patch: {},
      values: {},
      pendingRestartChanges: [],
      needsRestart: false,
    };
  }
  let parsed;
  try {
    parsed = parseYaml(yamlText);
  } catch (error) {
    return {
      ok: false,
      errors: [{ path: error?.line ? `line ${error.line}` : '', message: redactSensitive(error?.message ?? 'That file is not valid YAML.') }],
      warnings,
      patch: {},
      values: {},
      pendingRestartChanges: [],
      needsRestart: false,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      errors: [{ path: '', message: 'The file must be a mapping of setting names to values.' }],
      warnings,
      patch: {},
      values: {},
      pendingRestartChanges: [],
      needsRestart: false,
    };
  }

  const patch = {};
  for (const [key, raw] of Object.entries(parsed)) {
    if (key === 'version') {
      if (Number(raw) !== 1) errors.push({ path: key, message: 'Only version 1 files are supported.' });
      continue;
    }
    if (SECRET_ENV_KEYS.includes(key)) {
      errors.push({ path: key, message: `${key} is a bootstrap secret and can only be set in .env.` });
      continue;
    }
    if (!Object.hasOwn(RUNTIME_SETTINGS, key)) {
      warnings.push({ path: key, message: 'Not a runtime setting, so it was ignored.' });
      continue;
    }
    const spec = RUNTIME_SETTINGS[key];
    if (spec.kind === 'external_required') {
      warnings.push({ path: key, message: `${spec.label} needs an environment change, so it was read but not imported.` });
      continue;
    }
    try {
      patch[key] = checkValue(spec, raw);
    } catch (error) {
      errors.push({ path: key, message: error.message });
    }
  }

  const config = getRuntimeConfig();
  const values = Object.fromEntries(Object.entries(config.settings).map(([key, entry]) => [key, entry.value]));
  Object.assign(values, patch);
  const pendingRestartChanges = RESTART_KEYS.filter(
    (key) => Object.hasOwn(patch, key) && patch[key] !== restartBaseline()[key],
  );
  return { ok: errors.length === 0, errors, warnings, patch, values, pendingRestartChanges, needsRestart: pendingRestartChanges.length > 0 };
}

// ---- Maintenance mode -------------------------------------------------------------------------

const MAINTENANCE_KEY = 'control:maintenance';
const MAINTENANCE_DEFAULTS = Object.freeze({
  enabled: false,
  title: 'Maintenance in progress',
  message: 'Melon is being maintained. Commands will work again shortly.',
  scheduledStart: null,
  scheduledEnd: null,
  disabledFeatures: [],
  allowOwnersBypass: true,
});
const MAINTENANCE_FIELDS = new Set([...Object.keys(MAINTENANCE_DEFAULTS), 'updatedAt']);

function parseScheduleTime(value, label) {
  if (value === null || value === undefined || value === '') return null;
  let number;
  if (typeof value === 'number') number = value;
  else {
    const text = String(value).trim();
    if (!text) return null;
    const asNumber = Number(text);
    number = Number.isFinite(asNumber) ? asNumber : Date.parse(text);
  }
  if (!Number.isFinite(number)) throw new UserError(`${label} must be a date, for example 2026-01-31T18:00:00Z.`);
  // Accept epoch seconds as well as milliseconds.
  if (number > 0 && number < 100_000_000_000) number *= 1000;
  if (number < 0) throw new UserError(`${label} cannot be in the past before 1970.`);
  return Math.round(number);
}

function validateDisabledFeatures(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new UserError('Disabled features must be a list of module names.');
  if (raw.length > 40) throw new UserError('Pick at most 40 disabled features.');
  const keys = new Set(Object.keys(MODULES));
  const out = [];
  for (const item of raw) {
    const name = String(item ?? '').trim().toLowerCase();
    if (!name) continue;
    if (!keys.has(name)) throw new UserError(`"${name}" is not a module that can be paused.`);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

// Tolerant read for stored data: a bad kv value can never stop the dashboard from loading.
function readMaintenance() {
  const stored = kv.get(MAINTENANCE_KEY);
  const state = { ...MAINTENANCE_DEFAULTS, disabledFeatures: [], updatedAt: null };
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return state;
  if (typeof stored.enabled === 'boolean') state.enabled = stored.enabled;
  if (typeof stored.title === 'string' && stored.title.trim()) state.title = stored.title.trim().slice(0, 100);
  if (typeof stored.message === 'string' && stored.message.trim()) state.message = stored.message.trim().slice(0, 2000);
  if (typeof stored.allowOwnersBypass === 'boolean') state.allowOwnersBypass = stored.allowOwnersBypass;
  for (const field of ['scheduledStart', 'scheduledEnd']) {
    try {
      const parsed = parseScheduleTime(stored[field], 'That date');
      state[field] = parsed;
    } catch {
      state[field] = null;
    }
  }
  try {
    state.disabledFeatures = validateDisabledFeatures(stored.disabledFeatures);
  } catch {
    state.disabledFeatures = [];
  }
  if (Number.isFinite(stored.updatedAt)) state.updatedAt = stored.updatedAt;
  return state;
}

function maintenanceSnapshot() {
  const state = readMaintenance();
  const now = Date.now();
  const activeNow =
    state.enabled && (state.scheduledStart === null || now >= state.scheduledStart) && (state.scheduledEnd === null || now < state.scheduledEnd);
  const scheduled = state.enabled && state.scheduledStart !== null && now < state.scheduledStart;
  const expired = state.enabled && state.scheduledEnd !== null && now >= state.scheduledEnd;
  return {
    ...state,
    activeNow,
    scheduled,
    expired,
    startsInMs: scheduled ? state.scheduledStart - now : null,
    endsInMs: activeNow && state.scheduledEnd !== null ? state.scheduledEnd - now : null,
  };
}

export function getMaintenanceState() {
  return maintenanceSnapshot();
}

export function setMaintenanceState(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new UserError('Send the maintenance settings as an object.');
  }
  for (const key of Object.keys(patch)) {
    if (!MAINTENANCE_FIELDS.has(key)) throw new UserError(`"${key}" is not a maintenance setting.`);
  }
  const current = readMaintenance();
  const next = { ...current };

  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw new UserError('Maintenance mode must be on or off.');
    next.enabled = patch.enabled;
  }
  if (patch.title !== undefined) {
    const title = String(patch.title ?? '').trim();
    if (!title) throw new UserError('Give the maintenance notice a title.');
    if (title.length > 100) throw new UserError('The maintenance title can be up to 100 characters.');
    next.title = title;
  }
  if (patch.message !== undefined) {
    const message = String(patch.message ?? '').trim();
    if (!message) throw new UserError('Give the maintenance notice a message.');
    if (message.length > 2000) throw new UserError('The maintenance message can be up to 2000 characters.');
    next.message = message;
  }
  if (patch.scheduledStart !== undefined) next.scheduledStart = parseScheduleTime(patch.scheduledStart, 'The start time');
  if (patch.scheduledEnd !== undefined) next.scheduledEnd = parseScheduleTime(patch.scheduledEnd, 'The end time');
  if (next.scheduledStart !== null && next.scheduledEnd !== null && next.scheduledEnd <= next.scheduledStart) {
    throw new UserError('The maintenance end time must be after the start time.');
  }
  if (patch.disabledFeatures !== undefined) next.disabledFeatures = validateDisabledFeatures(patch.disabledFeatures);
  if (patch.allowOwnersBypass !== undefined) {
    if (typeof patch.allowOwnersBypass !== 'boolean') throw new UserError('Owner bypass must be on or off.');
    next.allowOwnersBypass = patch.allowOwnersBypass;
  }

  const state = { ...next, updatedAt: Date.now() };
  kv.set(MAINTENANCE_KEY, state);
  pushLog('info', 'control', `Maintenance mode ${state.enabled ? 'enabled' : 'disabled'}${state.enabled ? `: ${state.title}` : ''}.`);
  return maintenanceSnapshot();
}

export function isMaintenanceActive(at = Date.now()) {
  const state = readMaintenance();
  if (!state.enabled) return false;
  if (state.scheduledStart !== null && at < state.scheduledStart) return false;
  if (state.scheduledEnd !== null && at >= state.scheduledEnd) return false;
  return true;
}

// ---- Restart ----------------------------------------------------------------------------------

let restartRequested = false;

export function canRestart() {
  if (process.env.MELON_SUPERVISED === '1') {
    return { supported: true, reason: 'Melon runs under the node index.js supervisor, so it can restart itself cleanly.' };
  }
  if (process.env.MELON_DOCKER === '1') {
    return {
      supported: false,
      reason: 'This container runs without the supervisor. Restart it from the host, for example docker compose restart.',
    };
  }
  return {
    supported: false,
    reason: 'A restart needs Melon started with `node index.js`, without --no-supervisor.',
  };
}

// Truncates the WAL so the next process opens a clean database. A busy checkpoint falls back to a
// passive one and the restart still proceeds, because SQLite's WAL is crash-safe by design.
function checkpointDatabase() {
  try {
    const row = sql('PRAGMA wal_checkpoint(TRUNCATE)').get();
    return {
      ok: Number(row?.busy ?? 0) === 0,
      mode: 'truncate',
      busy: Number(row?.busy ?? 0),
      logFrames: Number(row?.log ?? 0),
      checkpointedFrames: Number(row?.checkpointed ?? 0),
    };
  } catch (error) {
    try {
      const row = sql('PRAGMA wal_checkpoint(PASSIVE)').get();
      return {
        ok: false,
        mode: 'passive',
        busy: Number(row?.busy ?? 0),
        error: redactSensitive(error?.message ?? 'The full checkpoint did not finish.'),
      };
    } catch (fallbackError) {
      return {
        ok: false,
        mode: 'none',
        busy: null,
        error: redactSensitive(fallbackError?.message ?? 'The database could not checkpoint.'),
      };
    }
  }
}

export function triggerSafeRestart() {
  const restart = canRestart();
  if (!restart.supported) throw new UserError(restart.reason);
  if (restartRequested) throw new UserError('A restart is already scheduled.');

  const checkpoint = checkpointDatabase();
  restartRequested = true;
  try {
    if (!checkpoint.ok) {
      pushLog('warn', 'control', `Restarting with a ${checkpoint.mode} database checkpoint: ${checkpoint.error ?? 'the WAL was still busy'}.`);
    }
    const result = requestRestart();
    pushLog('info', 'control', 'Restarting Melon from the control center.');
    return { ...result, checkpoint, pendingRestartChanges: getRuntimeConfig().pendingRestartChanges };
  } catch (error) {
    restartRequested = false;
    throw error;
  }
}
