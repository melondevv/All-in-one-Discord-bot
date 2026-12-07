// Server status monitoring: monitor storage, ingest endpoints, the check scheduler, incident and
// notification engine, Discord status panels, public status pages and the VPS agent helper.
//
// Secrets never leave this module: `secret_enc` and `ingest_token_hash` are only ever read through
// the store helpers, and public reads expose booleans instead of the values.
import net from 'node:net';
import { initAdvancedDb, runRetentionCleanup } from './advanced-db.js';
import { db, sql } from './db.js';
import { monitorConfig, runMonitorCheck, validateMonitorInput } from './monitor-checks.js';
import {
  decryptSecret,
  encryptSecret,
  generateToken,
  hashToken,
  redactTargetForPublic,
  verifyTokenHash,
} from './security-net.js';
import { embed, theme } from './theme.js';
import { UserError, formatDuration, truncate } from './util.js';

// ---- Limits -----------------------------------------------------------------------------------

export const MAX_MONITORS_PER_GUILD = 30;
export const MAX_STATUS_PANELS_PER_GUILD = 10;
export const MAX_STATUS_PAGES_PER_GUILD = 3;
export const MIN_INTERVAL_SEC = 30;
export const MIN_HEARTBEAT_INTERVAL_SEC = 15;
export const MAX_INTERVAL_SEC = 86_400;
export const MAX_RETRIES = 5;
export const TICK_MS = 10_000;
export const MAX_CONCURRENT_CHECKS = 5;
export const STATUS_PANEL_REFRESH_MS = 60_000;
export const CHECK_RETENTION_DAYS = 90;
export const MIN_COOLDOWN_SEC = 60;
export const MAX_COOLDOWN_SEC = 86_400;

export const MONITOR_TYPES = Object.freeze([
  'http', 'https', 'rest_api', 'mc_java', 'mc_bedrock', 'tcp', 'vps', 'dns', 'ssl', 'icmp',
  'pterodactyl', 'heartbeat',
]);

export const MONITOR_TYPE_LABELS = Object.freeze({
  http: 'Website',
  https: 'Website',
  rest_api: 'REST API',
  mc_java: 'Minecraft server',
  mc_bedrock: 'Minecraft server',
  tcp: 'TCP service',
  vps: 'VPS',
  dns: 'DNS',
  ssl: 'TLS certificate',
  icmp: 'Ping',
  pterodactyl: 'Pterodactyl server',
  heartbeat: 'Heartbeat',
});

const STATUS_LABELS = { up: 'Up', degraded: 'Degraded', down: 'Down', maintenance: 'Maintenance', unknown: 'Unknown' };
const DNS_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT', 'SRV'];
const SECRET_KEYS = ['bearerToken', 'basicUser', 'basicPass', 'headerName', 'headerValue', 'apiKey', 'metricsToken'];
const PRIVATE_SUFFIXES = ['.local', '.internal', '.lan', '.home', '.corp', '.localdomain', '.intranet', '.private'];

// ---- Schema -----------------------------------------------------------------------------------

db.exec(`
  CREATE TABLE IF NOT EXISTS monitors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    port INTEGER,
    interval_sec INTEGER NOT NULL DEFAULT 60,
    timeout_ms INTEGER NOT NULL DEFAULT 10000,
    retries INTEGER NOT NULL DEFAULT 1,
    cooldown_sec INTEGER NOT NULL DEFAULT 900,
    enabled INTEGER NOT NULL DEFAULT 1,
    config TEXT NOT NULL DEFAULT '{}',
    secret_enc TEXT,
    ingest_token_hash TEXT,
    ingest_token_prefix TEXT,
    channel_id TEXT,
    status TEXT NOT NULL DEFAULT 'unknown',
    last_checked_at INTEGER,
    last_run_at INTEGER,
    last_status_change_at INTEGER,
    last_latency_ms INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    players_online INTEGER,
    players_max INTEGER,
    last_heartbeat_at INTEGER,
    last_agent_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_monitors_guild ON monitors (guild_id, id);
  CREATE INDEX IF NOT EXISTS idx_monitors_due ON monitors (enabled, last_run_at);
  CREATE INDEX IF NOT EXISTS idx_monitors_token ON monitors (ingest_token_prefix);

  CREATE TABLE IF NOT EXISTS monitor_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    monitor_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    checked_at INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    status TEXT NOT NULL,
    latency_ms INTEGER,
    status_code INTEGER,
    players_online INTEGER,
    players_max INTEGER,
    meta TEXT,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_monitor_checks_monitor ON monitor_checks (monitor_id, checked_at DESC);
  CREATE INDEX IF NOT EXISTS idx_monitor_checks_time ON monitor_checks (checked_at);

  CREATE TABLE IF NOT EXISTS monitor_incidents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    monitor_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    resolved_at INTEGER,
    duration_sec INTEGER,
    cause TEXT,
    notified_start INTEGER NOT NULL DEFAULT 0,
    last_notified_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_monitor_incidents_open ON monitor_incidents (monitor_id, resolved_at);
  CREATE INDEX IF NOT EXISTS idx_monitor_incidents_guild ON monitor_incidents (guild_id, id DESC);

  CREATE TABLE IF NOT EXISTS monitor_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    monitor_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    sent_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_monitor_notifications_lookup ON monitor_notifications (monitor_id, kind, id DESC);

  CREATE TABLE IF NOT EXISTS status_panels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT,
    monitor_ids TEXT NOT NULL DEFAULT '[]',
    title TEXT,
    description TEXT,
    color TEXT,
    thumbnail TEXT,
    image TEXT,
    show_players INTEGER NOT NULL DEFAULT 1,
    show_uptime INTEGER NOT NULL DEFAULT 1,
    show_latency INTEGER NOT NULL DEFAULT 1,
    show_incidents INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_updated_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_status_panels_guild ON status_panels (guild_id, id);

  CREATE TABLE IF NOT EXISTS status_pages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT,
    monitor_ids TEXT NOT NULL DEFAULT '[]',
    announcement TEXT,
    show_players INTEGER NOT NULL DEFAULT 1,
    show_uptime INTEGER NOT NULL DEFAULT 1,
    show_latency INTEGER NOT NULL DEFAULT 0,
    brand_color TEXT,
    logo_url TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_status_pages_guild ON status_pages (guild_id, id);

  CREATE TABLE IF NOT EXISTS monitor_maintenance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    monitor_ids TEXT,
    title TEXT NOT NULL,
    details TEXT,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_monitor_maintenance_guild ON monitor_maintenance (guild_id, starts_at, ends_at);
`);

// The shared advanced database module also owns long-lived tables. A conflicting older schema must
// not break monitoring, so every column this module writes is added when missing.
function ensureColumns(table, columns) {
  let existing;
  try {
    existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
  } catch {
    return;
  }
  for (const [name, definition] of columns) {
    if (existing.has(name)) continue;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    } catch {
      // Column appeared concurrently, or the table was replaced.
    }
  }
}

ensureColumns('monitors', [
  ['name', 'TEXT'],
  ['target', "TEXT NOT NULL DEFAULT ''"],
  ['port', 'INTEGER'],
  ['interval_sec', 'INTEGER NOT NULL DEFAULT 60'],
  ['timeout_ms', 'INTEGER NOT NULL DEFAULT 10000'],
  ['retries', 'INTEGER NOT NULL DEFAULT 1'],
  ['cooldown_sec', 'INTEGER NOT NULL DEFAULT 900'],
  ['enabled', 'INTEGER NOT NULL DEFAULT 1'],
  ['config', "TEXT NOT NULL DEFAULT '{}'"],
  ['secret_enc', 'TEXT'],
  ['ingest_token_hash', 'TEXT'],
  ['ingest_token_prefix', 'TEXT'],
  ['channel_id', 'TEXT'],
  ['status', "TEXT NOT NULL DEFAULT 'unknown'"],
  ['last_checked_at', 'INTEGER'],
  ['last_run_at', 'INTEGER'],
  ['last_status_change_at', 'INTEGER'],
  ['last_latency_ms', 'INTEGER'],
  ['consecutive_failures', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_error', 'TEXT'],
  ['players_online', 'INTEGER'],
  ['players_max', 'INTEGER'],
  ['last_heartbeat_at', 'INTEGER'],
  ['last_agent_at', 'INTEGER'],
  ['created_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
]);

ensureColumns('status_panels', [
  ['monitor_ids', "TEXT NOT NULL DEFAULT '[]'"],
  ['show_players', 'INTEGER NOT NULL DEFAULT 1'],
  ['show_uptime', 'INTEGER NOT NULL DEFAULT 1'],
  ['show_latency', 'INTEGER NOT NULL DEFAULT 1'],
  ['show_incidents', 'INTEGER NOT NULL DEFAULT 1'],
  ['enabled', 'INTEGER NOT NULL DEFAULT 1'],
  ['last_updated_at', 'INTEGER'],
]);

ensureColumns('status_pages', [
  ['monitor_ids', "TEXT NOT NULL DEFAULT '[]'"],
  ['announcement', 'TEXT'],
  ['show_players', 'INTEGER NOT NULL DEFAULT 1'],
  ['show_uptime', 'INTEGER NOT NULL DEFAULT 1'],
  ['show_latency', 'INTEGER NOT NULL DEFAULT 0'],
  ['brand_color', 'TEXT'],
  ['logo_url', 'TEXT'],
  ['enabled', 'INTEGER NOT NULL DEFAULT 1'],
]);

try {
  const result = initAdvancedDb();
  if (result && typeof result.catch === 'function') {
    result.catch((error) => console.error('[monitoring] advanced database init failed:', error?.message ?? error));
  }
} catch (error) {
  console.error('[monitoring] advanced database init failed:', error?.message ?? error);
}

// ---- Small helpers ----------------------------------------------------------------------------

function requireGuildId(guildId) {
  const value = String(guildId ?? '').trim();
  if (!value) throw new UserError('Missing server.');
  return value;
}

function toId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new UserError('That page or monitor no longer exists.');
  return id;
}

function parseJson(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function parseJsonArray(raw) {
  const parsed = parseJson(raw, []);
  return Array.isArray(parsed) ? parsed : [];
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function serializeMeta(meta) {
  try {
    const text = JSON.stringify(meta ?? {});
    return text.length <= 8192 ? text : JSON.stringify({ truncated: true, note: 'Check details were too large to store.' });
  } catch {
    return '{}';
  }
}

function guildIdOf(guild) {
  if (typeof guild === 'string') return requireGuildId(guild);
  const id = String(guild?.id ?? '').trim();
  if (!id) throw new UserError('Missing server.');
  return id;
}

function normalizeChannelId(value) {
  const text = String(value ?? '').trim();
  if (!/^\d{5,25}$/.test(text)) throw new UserError('Pick a text channel.');
  return text;
}

function normalizeHex(value, fallback = null) {
  if (value == null || value === '') return fallback;
  const text = String(value).trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(text)) throw new UserError('Colors must look like #5865f2.');
  return text.toLowerCase();
}

function normalizeUrl(value, label) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new UserError(`${label} must be a full http or https URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UserError(`${label} must be a full http or https URL.`);
  }
  return url.toString();
}

// ---- Secrets and ingest tokens ----------------------------------------------------------------

async function sealSecret(secret) {
  if (!secret || typeof secret !== 'object' || Object.keys(secret).length === 0) return null;
  const sealed = await encryptSecret(JSON.stringify(secret));
  return sealed == null ? null : String(sealed);
}

async function openSecret(sealed) {
  if (!sealed) return {};
  try {
    const opened = await decryptSecret(sealed);
    if (!opened) return {};
    if (typeof opened === 'string') {
      const parsed = JSON.parse(opened);
      return parsed && typeof parsed === 'object' ? parsed : {};
    }
    return typeof opened === 'object' ? opened : {};
  } catch {
    return {};
  }
}

function pickSecret(input) {
  const source = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const key of SECRET_KEYS) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (value == null || value === '') continue;
    out[key] = String(value).slice(0, 4000);
  }
  return out;
}

function mergeSecret(current, input) {
  const source = input && typeof input === 'object' ? input : {};
  const merged = { ...current };
  for (const key of SECRET_KEYS) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (value == null || value === '') delete merged[key];
    else merged[key] = String(value).slice(0, 4000);
  }
  return merged;
}

async function tokenDigest(raw) {
  const digest = await hashToken(raw);
  return digest == null ? '' : String(digest);
}

async function tokenMatches(raw, hash) {
  if (!raw || !hash) return false;
  try {
    return Boolean(await verifyTokenHash(raw, hash));
  } catch {
    return false;
  }
}

async function newIngestToken() {
  const raw = await generateToken();
  const token = String(raw ?? '').trim();
  if (!token) throw new UserError('The ingest token could not be generated. Try again.');
  return { raw: token, hash: await tokenDigest(token), prefix: token.slice(0, 8) };
}

// ---- Validation -------------------------------------------------------------------------------

function normalizeName(value, type) {
  const text = String(value ?? '').trim();
  if (!text) return MONITOR_TYPE_LABELS[type] ?? 'Monitor';
  if (text.length > 100) throw new UserError('Monitor names can be up to 100 characters.');
  return text;
}

function normalizeInterval(value, type) {
  const minimum = type === 'heartbeat' ? MIN_HEARTBEAT_INTERVAL_SEC : MIN_INTERVAL_SEC;
  const raw = value == null || value === '' ? 60 : Number(value);
  if (!Number.isFinite(raw)) throw new UserError('The check interval must be a number of seconds.');
  const seconds = Math.round(raw);
  if (seconds < minimum) throw new UserError(`The check interval must be at least ${minimum} seconds.`);
  if (seconds > MAX_INTERVAL_SEC) throw new UserError(`The check interval can be at most ${MAX_INTERVAL_SEC} seconds.`);
  return seconds;
}

function normalizeTimeout(value) {
  const raw = value == null || value === '' ? 10_000 : Number(value);
  if (!Number.isFinite(raw)) throw new UserError('The check timeout must be a number of milliseconds.');
  const ms = Math.round(raw);
  if (ms < 1_000) throw new UserError('The check timeout must be at least 1000 ms.');
  if (ms > 30_000) throw new UserError('The check timeout can be at most 30000 ms.');
  return ms;
}

function normalizeRetries(value) {
  const raw = value == null || value === '' ? 1 : Number(value);
  if (!Number.isFinite(raw)) throw new UserError('Retries must be a number.');
  const retries = Math.round(raw);
  if (retries < 0 || retries > MAX_RETRIES) throw new UserError(`Retries must be between 0 and ${MAX_RETRIES}.`);
  return retries;
}

function normalizeCooldown(value) {
  const raw = value == null || value === '' ? 900 : Number(value);
  if (!Number.isFinite(raw)) throw new UserError('The notification cooldown must be a number of seconds.');
  const seconds = Math.round(raw);
  if (seconds < MIN_COOLDOWN_SEC || seconds > MAX_COOLDOWN_SEC) {
    throw new UserError(`The notification cooldown must be between ${MIN_COOLDOWN_SEC} and ${MAX_COOLDOWN_SEC} seconds.`);
  }
  return seconds;
}

function toTime(value) {
  if (value == null || value === '') return Number.NaN;
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  const text = String(value).trim();
  if (/^\d{10,}$/.test(text)) return Number(text);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function normalizeWindow(value) {
  if (!value || typeof value !== 'object') return null;
  const start = toTime(value.start ?? value.from ?? value.startsAt);
  const end = toTime(value.end ?? value.to ?? value.endsAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new UserError('Maintenance windows need a start and an end time.');
  }
  if (end <= start) throw new UserError('A maintenance window must end after it starts.');
  return { start, end, label: value.label ? String(value.label).slice(0, 100) : null };
}

function normalizeWindows(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new UserError('Maintenance windows must be a list.');
  if (value.length > 20) throw new UserError('A monitor can have at most 20 maintenance windows.');
  return value.map(normalizeWindow).filter(Boolean);
}

function normalizeConfig(input, base = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const config = { ...base, ...source };

  const number = (key, min, max, label, round = 100) => {
    if (config[key] == null || config[key] === '') return;
    const value = Number(config[key]);
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new UserError(`${label} must be between ${min} and ${max}.`);
    }
    config[key] = Math.round(value * round) / round;
  };

  number('latencyThresholdMs', 0, 600_000, 'The latency threshold');
  number('sslWarnDays', 1, 365, 'The certificate warning window', 1);
  number('graceSec', 0, 86_400, 'The heartbeat grace period', 1);
  number('cpuThreshold', 1, 100, 'The CPU alert threshold', 1);
  number('ramThreshold', 1, 100, 'The RAM alert threshold', 1);
  number('diskThreshold', 1, 100, 'The disk alert threshold', 1);
  number('temperatureThreshold', -100, 200, 'The temperature alert threshold', 1);
  number('tpsThreshold', 0, 20, 'The TPS threshold', 100);

  if (config.expectedStatus != null && config.expected_status == null) config.expected_status = config.expectedStatus;
  if (config.expectedBody != null && config.expected_body == null) config.expected_body = config.expectedBody;

  if (config.expected_status != null) {
    const text = String(config.expected_status).trim();
    if (text.length > 100) throw new UserError('The expected status list is too long.');
    config.expected_status = text;
  }
  if (config.expected_body != null) {
    const text = String(config.expected_body);
    if (text.length > 1000) throw new UserError('The expected text can be up to 1000 characters.');
    config.expected_body = text;
  }
  if (config.recordType != null) {
    const type = String(config.recordType).toUpperCase();
    if (!DNS_RECORD_TYPES.includes(type)) throw new UserError(`DNS record type must be one of ${DNS_RECORD_TYPES.join(', ')}.`);
    config.recordType = type;
  }
  if (config.method != null) {
    const method = String(config.method).toUpperCase();
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)) {
      throw new UserError('That HTTP method cannot be used for a monitor.');
    }
    config.method = method;
  }
  if (config.protocol != null && !['http', 'https'].includes(String(config.protocol))) {
    throw new UserError('The protocol must be http or https.');
  }
  if (config.metricsUrl != null && String(config.metricsUrl).trim()) {
    config.metricsUrl = normalizeUrl(config.metricsUrl, 'The metrics URL');
  } else if (config.metricsUrl != null) {
    config.metricsUrl = '';
  }
  if (config.publicLabel != null) config.publicLabel = truncate(String(config.publicLabel).trim(), 100);

  if (source.maintenanceWindows !== undefined) {
    config.maintenanceWindows = normalizeWindows(source.maintenanceWindows);
  } else if (Array.isArray(config.maintenanceWindows)) {
    config.maintenanceWindows = normalizeWindows(config.maintenanceWindows);
  }
  if (source.maintenance !== undefined) {
    config.maintenance = source.maintenance == null ? null : normalizeWindow(source.maintenance);
  }

  const text = JSON.stringify(config);
  if (text.length > 16 * 1024) throw new UserError('The monitor settings are too large.');
  return JSON.parse(text);
}

function validateMonitorIds(guildId, value, max, { required = false, label = 'monitors' } = {}) {
  const list = Array.isArray(value) ? value : [];
  const ids = [...new Set(list.map((item) => Number(item)).filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length > max) throw new UserError(`You can pick at most ${max} ${label}.`);
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(', ');
    const found = sql(`SELECT id FROM monitors WHERE guild_id = ? AND id IN (${placeholders})`).all(guildId, ...ids);
    if (found.length !== ids.length) throw new UserError('One of those monitors no longer exists.');
  }
  if (required && !ids.length) throw new UserError(`Pick at least one of the ${label}.`);
  return ids;
}

// ---- Monitor rows -----------------------------------------------------------------------------

function publicMonitor(row) {
  return {
    id: row.id,
    guildId: row.guild_id,
    name: row.name,
    type: row.type,
    typeLabel: MONITOR_TYPE_LABELS[row.type] ?? row.type,
    target: row.target,
    port: row.port ?? null,
    intervalSec: row.interval_sec,
    timeoutMs: row.timeout_ms,
    retries: row.retries,
    cooldownSec: row.cooldown_sec,
    enabled: Boolean(row.enabled),
    channelId: row.channel_id ?? null,
    config: parseJson(row.config, {}),
    status: row.status,
    statusLabel: STATUS_LABELS[row.status] ?? row.status,
    lastCheckedAt: row.last_checked_at ?? null,
    lastRunAt: row.last_run_at ?? null,
    lastStatusChangeAt: row.last_status_change_at ?? null,
    lastLatencyMs: row.last_latency_ms ?? null,
    consecutiveFailures: row.consecutive_failures ?? 0,
    lastError: row.last_error ?? null,
    playersOnline: row.players_online ?? null,
    playersMax: row.players_max ?? null,
    lastHeartbeatAt: row.last_heartbeat_at ?? null,
    lastAgentAt: row.last_agent_at ?? null,
    hasSecret: Boolean(row.secret_enc),
    hasIngestToken: Boolean(row.ingest_token_hash),
    ingestTokenPrefix: row.ingest_token_prefix ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireMonitorRow(guildId, id) {
  const row = sql('SELECT * FROM monitors WHERE guild_id = ? AND id = ?').get(requireGuildId(guildId), toId(id));
  if (!row) throw new UserError('That monitor no longer exists.');
  return row;
}

export function listMonitors(guildId) {
  return sql('SELECT * FROM monitors WHERE guild_id = ? ORDER BY id').all(requireGuildId(guildId)).map(publicMonitor);
}

export function getMonitor(guildId, id) {
  return publicMonitor(requireMonitorRow(guildId, id));
}

// ---- Monitor CRUD -----------------------------------------------------------------------------

export async function createMonitor(guildId, data = {}) {
  const gid = requireGuildId(guildId);
  const count = sql('SELECT COUNT(*) AS total FROM monitors WHERE guild_id = ?').get(gid)?.total ?? 0;
  if (Number(count) >= MAX_MONITORS_PER_GUILD) {
    throw new UserError(`A server can have at most ${MAX_MONITORS_PER_GUILD} monitors.`);
  }

  const type = String(data.type ?? '').trim().toLowerCase();
  if (!MONITOR_TYPES.includes(type)) throw new UserError('Pick a monitor type.');

  const intervalSec = normalizeInterval(data.intervalSec ?? data.interval_sec, type);
  const timeoutMs = normalizeTimeout(data.timeoutMs ?? data.timeout_ms);
  const retries = normalizeRetries(data.retries);
  const cooldownSec = normalizeCooldown(data.cooldownSec ?? data.cooldown_sec);

  const configInput = { ...(data.config && typeof data.config === 'object' ? data.config : {}) };
  for (const key of ['metricsUrl', 'recordType', 'expected_status', 'expected_body', 'method', 'protocol', 'graceSec', 'publicLabel']) {
    if (data[key] !== undefined && configInput[key] === undefined) configInput[key] = data[key];
  }
  if (data.serverId !== undefined) configInput.serverId = String(data.serverId).trim();
  if (data.identifier !== undefined) configInput.identifier = String(data.identifier).trim();
  const config = normalizeConfig(configInput, {});
  const validated = await validateMonitorInput({ ...data, type, config });

  const name = normalizeName(data.name, type);
  const rawChannel = data.channelId ?? data.channel_id;
  const channelId = rawChannel ? normalizeChannelId(rawChannel) : null;
  const secret = pickSecret(data.secret ?? data.credentials);
  const secretEnc = await sealSecret(secret);

  let rawToken = null;
  let tokenHash = null;
  let tokenPrefix = null;
  if (type === 'heartbeat' || type === 'vps') {
    const token = await newIngestToken();
    rawToken = token.raw;
    tokenHash = token.hash;
    tokenPrefix = token.prefix;
  }

  const now = Date.now();
  const info = sql(`
    INSERT INTO monitors (
      guild_id, name, type, target, port, interval_sec, timeout_ms, retries, cooldown_sec, enabled,
      config, secret_enc, ingest_token_hash, ingest_token_prefix, channel_id, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?)
  `).run(
    gid,
    name,
    type,
    validated.target,
    validated.port ?? null,
    intervalSec,
    timeoutMs,
    retries,
    cooldownSec,
    data.enabled === false ? 0 : 1,
    JSON.stringify(config),
    secretEnc,
    tokenHash,
    tokenPrefix,
    channelId,
    now,
    now,
  );

  const row = sql('SELECT * FROM monitors WHERE id = ?').get(info.lastInsertRowid);
  return { ...publicMonitor(row), createdIngestToken: rawToken };
}

export async function updateMonitor(guildId, id, data = {}) {
  const row = requireMonitorRow(guildId, id);
  const type = data.type !== undefined ? String(data.type).trim().toLowerCase() : row.type;
  if (!MONITOR_TYPES.includes(type)) throw new UserError('Pick a monitor type.');

  const existingConfig = parseJson(row.config, {});
  const configInput = {
    ...existingConfig,
    ...(data.config && typeof data.config === 'object' ? data.config : {}),
  };
  for (const key of ['metricsUrl', 'recordType', 'expected_status', 'expected_body', 'method', 'protocol', 'graceSec', 'publicLabel']) {
    if (data[key] !== undefined) configInput[key] = data[key];
  }
  if (data.serverId !== undefined) configInput.serverId = String(data.serverId).trim();
  if (data.identifier !== undefined) configInput.identifier = String(data.identifier).trim();
  const config = normalizeConfig(configInput, {});

  const target = data.target !== undefined ? String(data.target) : row.target;
  const port = data.port !== undefined ? data.port : row.port;
  const validated = await validateMonitorInput({ ...data, type, target, port, config });

  const intervalSec = data.intervalSec !== undefined || data.interval_sec !== undefined
    ? normalizeInterval(data.intervalSec ?? data.interval_sec, type)
    : row.interval_sec;
  const timeoutMs = data.timeoutMs !== undefined || data.timeout_ms !== undefined
    ? normalizeTimeout(data.timeoutMs ?? data.timeout_ms)
    : row.timeout_ms;
  const retries = data.retries !== undefined ? normalizeRetries(data.retries) : row.retries;
  const cooldownSec = data.cooldownSec !== undefined || data.cooldown_sec !== undefined
    ? normalizeCooldown(data.cooldownSec ?? data.cooldown_sec)
    : row.cooldown_sec;
  const name = data.name !== undefined ? normalizeName(data.name, type) : row.name;
  const rawChannel = data.channelId !== undefined ? data.channelId : data.channel_id;
  const channelId = rawChannel !== undefined
    ? (rawChannel ? normalizeChannelId(rawChannel) : null)
    : row.channel_id;
  const enabled = data.enabled !== undefined ? (data.enabled ? 1 : 0) : row.enabled;

  let ingestTokenHash = row.ingest_token_hash;
  let ingestTokenPrefix = row.ingest_token_prefix;
  let createdIngestToken = null;
  if ((type === 'heartbeat' || type === 'vps') && !row.ingest_token_hash) {
    const token = await newIngestToken();
    ingestTokenHash = token.hash;
    ingestTokenPrefix = token.prefix;
    createdIngestToken = token.raw;
  }

  let secretEnc = row.secret_enc;
  if (Object.hasOwn(data, 'secret') || Object.hasOwn(data, 'credentials')) {
    const provided = data.secret ?? data.credentials;
    if (provided === null) {
      secretEnc = null;
    } else {
      const current = await openSecret(row.secret_enc);
      secretEnc = await sealSecret(mergeSecret(current, provided));
    }
  }

  const changedTarget = validated.target !== row.target || (validated.port ?? null) !== (row.port ?? null) || type !== row.type;
  const now = Date.now();

  sql(`
    UPDATE monitors SET
      name = ?, type = ?, target = ?, port = ?, interval_sec = ?, timeout_ms = ?, retries = ?,
      cooldown_sec = ?, enabled = ?, config = ?, secret_enc = ?, channel_id = ?,
      ingest_token_hash = ?, ingest_token_prefix = ?,
      consecutive_failures = ?, last_error = ?, updated_at = ?
    WHERE id = ?
  `).run(
    name,
    type,
    validated.target,
    validated.port ?? null,
    intervalSec,
    timeoutMs,
    retries,
    cooldownSec,
    enabled,
    JSON.stringify(config),
    secretEnc,
    channelId,
    ingestTokenHash,
    ingestTokenPrefix,
    changedTarget ? 0 : row.consecutive_failures,
    changedTarget ? null : row.last_error,
    now,
    row.id,
  );

  return {
    ...publicMonitor(sql('SELECT * FROM monitors WHERE id = ?').get(row.id)),
    createdIngestToken,
  };
}

export function deleteMonitor(guildId, id) {
  const row = requireMonitorRow(guildId, id);
  sql('DELETE FROM monitor_checks WHERE monitor_id = ?').run(row.id);
  sql('DELETE FROM monitor_incidents WHERE monitor_id = ?').run(row.id);
  sql('DELETE FROM monitor_notifications WHERE monitor_id = ?').run(row.id);
  sql('DELETE FROM monitors WHERE id = ?').run(row.id);

  // Remove the monitor from panels, pages and maintenance windows that reference it.
  for (const table of ['status_panels', 'status_pages']) {
    for (const entry of sql(`SELECT id, monitor_ids FROM ${table} WHERE guild_id = ?`).all(row.guild_id)) {
      const ids = parseJsonArray(entry.monitor_ids);
      if (!ids.includes(row.id)) continue;
      const next = ids.filter((value) => value !== row.id);
      sql(`UPDATE ${table} SET monitor_ids = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(next), Date.now(), entry.id);
    }
  }
  for (const entry of sql('SELECT id, monitor_ids FROM monitor_maintenance WHERE guild_id = ?').all(row.guild_id)) {
    if (entry.monitor_ids == null) continue;
    const ids = parseJsonArray(entry.monitor_ids);
    if (!ids.includes(row.id)) continue;
    const next = ids.filter((value) => value !== row.id);
    sql('UPDATE monitor_maintenance SET monitor_ids = ? WHERE id = ?').run(next.length ? JSON.stringify(next) : null, entry.id);
  }

  return { deleted: true, id: row.id };
}

export async function rotateIngestToken(guildId, id) {
  const row = requireMonitorRow(guildId, id);
  if (row.type !== 'heartbeat' && row.type !== 'vps') {
    throw new UserError('Only heartbeat and VPS monitors use an ingest token.');
  }
  const token = await newIngestToken();
  sql('UPDATE monitors SET ingest_token_hash = ?, ingest_token_prefix = ?, updated_at = ? WHERE id = ?').run(
    token.hash,
    token.prefix,
    Date.now(),
    row.id,
  );
  const updated = sql('SELECT * FROM monitors WHERE id = ?').get(row.id);
  return { ...publicMonitor(updated), createdIngestToken: token.raw, ingestToken: token.raw };
}

// ---- Ingest -----------------------------------------------------------------------------------

async function monitorForToken(rawToken, types) {
  const token = String(rawToken ?? '').trim();
  if (token.length < 8 || token.length > 512) throw new UserError('That ingest token is not valid.');
  const prefix = token.slice(0, 8);
  let candidates = sql('SELECT * FROM monitors WHERE ingest_token_prefix = ? AND ingest_token_hash IS NOT NULL').all(prefix);
  if (!candidates.length) {
    // Older rows may predate the prefix column; scan a bounded set instead.
    candidates = sql('SELECT * FROM monitors WHERE ingest_token_hash IS NOT NULL LIMIT 500').all();
  }
  for (const row of candidates) {
    if (!types.includes(row.type)) continue;
    if (await tokenMatches(token, row.ingest_token_hash)) return row;
  }
  throw new UserError('That ingest token is not valid.');
}

function insertCheck(row, check, checkedAt) {
  sql(`
    INSERT INTO monitor_checks (
      monitor_id, guild_id, checked_at, ok, status, latency_ms, status_code, players_online, players_max, meta, error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    row.guild_id,
    checkedAt,
    check.ok ? 1 : 0,
    check.status,
    Number.isFinite(check.latencyMs) ? Math.round(check.latencyMs) : null,
    Number.isInteger(check.statusCode) ? check.statusCode : null,
    Number.isFinite(check.playersOnline) ? Math.round(check.playersOnline) : null,
    Number.isFinite(check.playersMax) ? Math.round(check.playersMax) : null,
    serializeMeta(check.meta),
    check.error ? truncate(String(check.error), 400) : null,
  );
}

function markMonitorRun(id, at = Date.now()) {
  sql('UPDATE monitors SET last_run_at = ? WHERE id = ?').run(at, id);
}

function toMetric(value, { min = 0, max = Number.MAX_SAFE_INTEGER, label }) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new UserError(`${label} must be a number between ${min} and ${max}.`);
  }
  return Math.round(number * 100) / 100;
}

function normalizeVpsMetrics(input) {
  const source = input && typeof input === 'object' ? input : {};
  const metrics = {
    cpuPercent: toMetric(source.cpuPercent, { min: 0, max: 100, label: 'cpuPercent' }),
    ramUsedBytes: toMetric(source.ramUsedBytes, { min: 0, max: 1e15, label: 'ramUsedBytes' }),
    ramTotalBytes: toMetric(source.ramTotalBytes, { min: 0, max: 1e15, label: 'ramTotalBytes' }),
    diskUsedBytes: toMetric(source.diskUsedBytes, { min: 0, max: 1e15, label: 'diskUsedBytes' }),
    diskTotalBytes: toMetric(source.diskTotalBytes, { min: 0, max: 1e15, label: 'diskTotalBytes' }),
    netRxBytes: toMetric(source.netRxBytes, { min: 0, max: 1e18, label: 'netRxBytes' }),
    netTxBytes: toMetric(source.netTxBytes, { min: 0, max: 1e18, label: 'netTxBytes' }),
    uptimeSec: toMetric(source.uptimeSec, { min: 0, max: 1e10, label: 'uptimeSec' }),
    temperatureC: toMetric(source.temperatureC, { min: -100, max: 200, label: 'temperatureC' }),
  };

  const load = source.loadAvg;
  if (load == null) {
    metrics.loadAvg = null;
  } else if (Array.isArray(load)) {
    if (load.length > 5) throw new UserError('loadAvg can have at most 5 values.');
    metrics.loadAvg = load.map((value) => toMetric(value, { min: 0, max: 1e6, label: 'loadAvg' }));
  } else {
    metrics.loadAvg = [toMetric(load, { min: 0, max: 1e6, label: 'loadAvg' })];
  }

  if (source.services != null) {
    if (!Array.isArray(source.services)) throw new UserError('services must be a list.');
    if (source.services.length > 50) throw new UserError('services can list at most 50 entries.');
    metrics.services = source.services.map((service) => {
      const entry = service && typeof service === 'object' ? service : {};
      const name = truncate(String(entry.name ?? entry.unit ?? 'service'), 60);
      const active = typeof entry.active === 'boolean' ? entry.active : String(entry.active ?? entry.status ?? 'unknown').slice(0, 30);
      return { name, active };
    });
  } else {
    metrics.services = null;
  }

  return metrics;
}

function percentOf(used, total) {
  const usedNumber = Number(used);
  const totalNumber = Number(total);
  if (!Number.isFinite(usedNumber) || !Number.isFinite(totalNumber) || totalNumber <= 0) return null;
  return Math.round((usedNumber / totalNumber) * 1000) / 10;
}

function resourceAlerts(metrics, config) {
  const cpuLimit = clamp(Number(config.cpuThreshold ?? 90), 1, 100);
  const ramLimit = clamp(Number(config.ramThreshold ?? 90), 1, 100);
  const diskLimit = clamp(Number(config.diskThreshold ?? 90), 1, 100);
  const alerts = [];
  if (metrics.cpuPercent != null && metrics.cpuPercent >= cpuLimit) {
    alerts.push({ key: 'cpu', label: 'CPU', value: metrics.cpuPercent, limit: cpuLimit });
  }
  const ramPercent = percentOf(metrics.ramUsedBytes, metrics.ramTotalBytes);
  if (ramPercent != null && ramPercent >= ramLimit) {
    alerts.push({ key: 'ram', label: 'RAM', value: ramPercent, limit: ramLimit });
  }
  const diskPercent = percentOf(metrics.diskUsedBytes, metrics.diskTotalBytes);
  if (diskPercent != null && diskPercent >= diskLimit) {
    alerts.push({ key: 'disk', label: 'Disk', value: diskPercent, limit: diskLimit });
  }
  const tempLimit = Number(config.temperatureThreshold);
  if (Number.isFinite(tempLimit) && metrics.temperatureC != null && metrics.temperatureC >= tempLimit) {
    alerts.push({ key: 'temperature', label: 'Temperature', value: metrics.temperatureC, limit: tempLimit });
  }
  return alerts;
}

function publicCheckRow(row) {
  return {
    at: row.checked_at,
    status: row.status,
    ok: Boolean(row.ok),
    latencyMs: row.latency_ms ?? null,
    statusCode: row.status_code ?? null,
    playersOnline: row.players_online ?? null,
    playersMax: row.players_max ?? null,
    error: row.error ?? null,
  };
}

export async function recordHeartbeat(rawToken, meta = {}) {
  const row = await monitorForToken(rawToken, ['heartbeat', 'vps']);
  const now = Date.now();
  const details = meta && typeof meta === 'object' ? meta : {};
  const check = {
    ok: true,
    status: 'up',
    latencyMs: 0,
    statusCode: null,
    playersOnline: null,
    playersMax: null,
    meta: { heartbeat: true, ...details },
    error: null,
  };
  insertCheck(row, check, now);
  const changed = row.status !== 'up';
  sql(`
    UPDATE monitors SET
      status = 'up', last_checked_at = ?, last_heartbeat_at = ?, last_agent_at = ?, consecutive_failures = 0,
      last_error = NULL, last_status_change_at = ?, updated_at = ?
    WHERE id = ?
  `).run(now, now, now, changed ? now : row.last_status_change_at, now, row.id);

  const updated = sql('SELECT * FROM monitors WHERE id = ?').get(row.id);
  const resolved = await resolveIncidents(updated, { notify: false });
  if (resolved.count && row.status !== 'up') {
    await sendRecoveredNotice(updated, resolved.longestSec);
  }
  return { ok: true, status: 'up', receivedAt: now, monitor: publicMonitor(updated) };
}

export async function recordVpsMetrics(rawToken, input = {}) {
  const row = await monitorForToken(rawToken, ['vps']);
  const metrics = normalizeVpsMetrics(input);
  const config = parseConfigForMonitor(row);
  const alerts = resourceAlerts(metrics, config);
  const now = Date.now();
  const status = alerts.length ? 'degraded' : 'up';
  const check = {
    ok: true,
    status,
    latencyMs: 0,
    statusCode: null,
    playersOnline: null,
    playersMax: null,
    meta: {
      agent: true,
      receivedAt: now,
      ...metrics,
      ramPercent: percentOf(metrics.ramUsedBytes, metrics.ramTotalBytes),
      diskPercent: percentOf(metrics.diskUsedBytes, metrics.diskTotalBytes),
      alerts,
    },
    error: null,
  };
  insertCheck(row, check, now);
  sql(`
    UPDATE monitors SET
      status = ?, last_checked_at = ?, last_agent_at = ?, consecutive_failures = 0,
      last_error = NULL, last_status_change_at = ?, updated_at = ?
    WHERE id = ?
  `).run(status, now, now, status !== row.status ? now : row.last_status_change_at, now, row.id);

  const updated = sql('SELECT * FROM monitors WHERE id = ?').get(row.id);
  if (status === 'degraded') {
    const cause = alerts.map((alert) => `${alert.label} at ${alert.value}%`).join(', ');
    ensureIncident(updated, 'degraded', cause);
    await sendResourceNotice(updated, alerts);
  } else {
    const resolved = await resolveIncidents(updated, { notify: false });
    if (resolved.count && row.status !== 'up') await sendRecoveredNotice(updated, resolved.longestSec);
  }

  return { ok: true, status, alerts, receivedAt: now, monitor: publicMonitor(updated) };
}

function parseConfigForMonitor(row) {
  return parseJson(row.config, {});
}

// ---- Incidents --------------------------------------------------------------------------------

function openIncidents(monitorId) {
  return sql('SELECT * FROM monitor_incidents WHERE monitor_id = ? AND resolved_at IS NULL ORDER BY id').all(monitorId);
}

function ensureIncident(row, kind, cause) {
  const existing = sql(`
    SELECT * FROM monitor_incidents
    WHERE monitor_id = ? AND kind = ? AND resolved_at IS NULL
    ORDER BY id DESC LIMIT 1
  `).get(row.id, kind);
  const text = cause ? truncate(String(cause), 300) : null;
  if (existing) {
    if (text && text !== existing.cause) {
      sql('UPDATE monitor_incidents SET cause = ? WHERE id = ?').run(text, existing.id);
    }
    return { incident: existing, created: false };
  }
  const now = Date.now();
  const info = sql(`
    INSERT INTO monitor_incidents (monitor_id, guild_id, kind, started_at, cause)
    VALUES (?, ?, ?, ?, ?)
  `).run(row.id, row.guild_id, kind, now, text);
  return { incident: sql('SELECT * FROM monitor_incidents WHERE id = ?').get(info.lastInsertRowid), created: true };
}

async function resolveIncidents(row, { notify = false, exceptKinds = [] } = {}) {
  const open = openIncidents(row.id).filter((incident) => !exceptKinds.includes(incident.kind));
  if (!open.length) return { count: 0, longestSec: 0 };
  const now = Date.now();
  let longestSec = 0;
  for (const incident of open) {
    const durationSec = Math.max(0, Math.round((now - incident.started_at) / 1000));
    longestSec = Math.max(longestSec, durationSec);
    sql('UPDATE monitor_incidents SET resolved_at = ?, duration_sec = ? WHERE id = ?').run(now, durationSec, incident.id);
  }
  if (notify) await sendRecoveredNotice(row, longestSec);
  return { count: open.length, longestSec };
}

// ---- Discord notifications --------------------------------------------------------------------

let activeClient = null;

async function resolveChannel(client, channelId) {
  if (!client || !channelId) return null;
  const cached = client.channels?.cache?.get?.(channelId);
  if (cached) return cached;
  const fetched = await client.channels?.fetch?.(channelId)?.catch(() => null);
  return fetched ?? null;
}

function notificationReady(row, kind, cooldownOverride) {
  const cooldown = Number(cooldownOverride ?? row.cooldown_sec ?? 900);
  const last = sql(`
    SELECT sent_at FROM monitor_notifications
    WHERE monitor_id = ? AND kind = ?
    ORDER BY id DESC LIMIT 1
  `).get(row.id, kind);
  return !last || Date.now() - last.sent_at >= cooldown * 1000;
}

async function sendNotification(row, kind, options = {}) {
  const channelId = row.channel_id;
  if (!channelId) return false;
  if (!notificationReady(row, kind, options.cooldownSec)) return false;
  const channel = await resolveChannel(activeClient, channelId);
  if (!channel?.isTextBased?.()) return false;

  const t = theme(row.guild_id);
  const builder = embed(t, {
    tone: options.tone ?? 'warning',
    title: options.title,
    text: options.text,
    fields: options.fields,
  });
  builder.setTimestamp(new Date());

  try {
    await channel.send({ embeds: [builder], allowedMentions: { parse: [] } });
  } catch (error) {
    console.error('[monitoring] notification failed:', error?.message ?? error);
    return false;
  }
  sql('INSERT INTO monitor_notifications (guild_id, monitor_id, kind, sent_at) VALUES (?, ?, ?, ?)').run(
    row.guild_id,
    row.id,
    kind,
    Date.now(),
  );
  return true;
}

function monitorLabel(row) {
  return MONITOR_TYPE_LABELS[row.type] ?? 'Monitor';
}

async function sendRecoveredNotice(row, downtimeSec) {
  const t = theme(row.guild_id);
  return sendNotification(row, 'recovered', {
    tone: 'success',
    title: `${monitorLabel(row)} back online: ${row.name}`,
    text: downtimeSec > 0
      ? `Recovered after ${formatDuration(downtimeSec * 1000)} of downtime.`
      : 'The service is responding normally again.',
    fields: [
      { name: 'Status', value: `${t.e('success')} Up`, inline: true },
      { name: 'Checked', value: `<t:${Math.floor(Date.now() / 1000)}:R>`, inline: true },
    ],
  });
}

async function sendDownNotice(row, check, incident) {
  const t = theme(row.guild_id);
  const kind = row.type === 'heartbeat' ? 'heartbeat_missed' : 'down';
  const text = row.type === 'heartbeat'
    ? `No heartbeat was received in time. ${check.error ? truncate(check.error, 200) : ''}`.trim()
    : (check.error ? truncate(check.error, 280) : 'The check failed.');
  const sent = await sendNotification(row, kind, {
    tone: 'error',
    title: `${monitorLabel(row)} down: ${row.name}`,
    text,
    fields: [
      { name: 'Status', value: `${t.e('error')} Down`, inline: true },
      { name: 'Since', value: `<t:${Math.floor((incident?.started_at ?? Date.now()) / 1000)}:R>`, inline: true },
      { name: 'Target', value: `\`${truncate(String(row.target || '—').replaceAll('`', "'"), 100)}\``, inline: false },
    ],
  });
  if (sent) {
    sql('UPDATE monitor_incidents SET notified_start = 1, last_notified_at = ? WHERE id = ?').run(Date.now(), incident.id);
  }
  return sent;
}

async function sendDegradedNotice(row, check, incident) {
  const t = theme(row.guild_id);
  const slow = Boolean(check.meta?.slow);
  const cause = check.meta?.slowReason ?? check.error ?? 'The service answered with degraded results.';
  const fields = [
    { name: 'Status', value: `${t.e('warning')} Degraded`, inline: true },
  ];
  if (Number.isFinite(Number(check.latencyMs)) && Number(check.latencyMs) > 0) {
    fields.push({ name: 'Latency', value: `${Math.round(check.latencyMs)} ms`, inline: true });
  }
  const sent = await sendNotification(row, slow ? 'high_latency' : 'degraded', {
    tone: 'warning',
    title: `${monitorLabel(row)} is degraded: ${row.name}`,
    text: truncate(String(cause), 280),
    fields,
  });
  if (sent) {
    sql('UPDATE monitor_incidents SET notified_start = 1, last_notified_at = ? WHERE id = ?').run(Date.now(), incident.id);
  }
  return sent;
}

async function sendSslNotice(row, check, incident) {
  const t = theme(row.guild_id);
  const days = Number(check.meta?.daysRemaining);
  const sent = await sendNotification(row, 'ssl_expiring', {
    tone: 'warning',
    title: `${monitorLabel(row)} certificate expiring: ${row.name}`,
    text: `The TLS certificate for \`${truncate(String(row.target), 100)}\` expires in **${days} day${days === 1 ? '' : 's'}**.`,
    fields: [
      { name: 'Status', value: `${t.e('warning')} Renewal needed`, inline: true },
      { name: 'Expires', value: `<t:${Math.floor(Date.now() / 1000) + days * 86_400}:R>`, inline: true },
    ],
    cooldownSec: 86_400,
  });
  if (sent) {
    sql('UPDATE monitor_incidents SET notified_start = 1, last_notified_at = ? WHERE id = ?').run(Date.now(), incident.id);
  }
  return sent;
}

async function sendResourceNotice(row, alerts) {
  if (!alerts.length) return false;
  const t = theme(row.guild_id);
  const text = alerts
    .map((alert) => `**${alert.label}** is at ${alert.value}${alert.key === 'temperature' ? '°C' : '%'} (limit ${alert.limit}${alert.key === 'temperature' ? '°C' : '%'}).`)
    .join('\n');
  return sendNotification(row, 'resource', {
    tone: 'warning',
    title: `${monitorLabel(row)} high resource use: ${row.name}`,
    text,
    fields: [{ name: 'Status', value: `${t.e('warning')} Above threshold`, inline: true }],
  });
}

// ---- Scheduler --------------------------------------------------------------------------------

function resolveMonitorRow(monitor) {
  if (monitor && typeof monitor === 'object' && Number.isInteger(monitor.id) && monitor.guild_id) return monitor;
  const id = typeof monitor === 'object' ? monitor?.id : monitor;
  const row = sql('SELECT * FROM monitors WHERE id = ?').get(toId(id));
  return row ?? null;
}

export function isInMaintenance(monitor, at = Date.now()) {
  if (!monitor) return false;
  const config = monitorConfig(monitor);
  const windows = [];
  if (Array.isArray(config.maintenanceWindows)) windows.push(...config.maintenanceWindows);
  if (config.maintenance && typeof config.maintenance === 'object') windows.push(config.maintenance);
  for (const window of windows) {
    const start = Number(window?.start ?? window?.from);
    const end = Number(window?.end ?? window?.to);
    if (Number.isFinite(start) && Number.isFinite(end) && at >= start && at <= end) return true;
  }
  if (monitor.guild_id && monitor.id) {
    for (const row of sql('SELECT * FROM monitor_maintenance WHERE guild_id = ? AND ends_at >= ?').all(monitor.guild_id, at)) {
      if (at < row.starts_at) continue;
      const ids = row.monitor_ids == null ? [] : parseJsonArray(row.monitor_ids);
      if (!ids.length || ids.includes(Number(monitor.id))) return true;
    }
  }
  return false;
}

async function handleOutcome(client, row, check) {
  const previousStatus = row.previousStatus;
  const previous = previousStatus ?? row.status;

  // Certificate warnings run alongside the normal status, since a site can be up with a soon-to-
  // expire certificate.
  const days = Number(check.meta?.daysRemaining);
  const warnDays = Number(check.meta?.warningDays) || 14;
  const sslDue = check.status !== 'down' && Number.isFinite(days) && days <= warnDays;
  if (sslDue) {
    const incident = ensureIncident(row, 'ssl_expiring', `The certificate expires in ${days} day(s).`);
    if (incident.created && !incident.incident.notified_start) await sendSslNotice(row, check, incident.incident);
  }

  if (check.status === 'down') {
    const incident = ensureIncident(row, 'outage', check.error);
    if (incident.created && !incident.incident.notified_start) await sendDownNotice(row, check, incident.incident);
    return;
  }

  // Anything not down resolves stale outage incidents; open degraded/SSL incidents stay put so a
  // long outage produces one incident, not one per check.
  const keepKinds = ['degraded'];
  if (sslDue) keepKinds.push('ssl_expiring');
  await resolveIncidents(row, { notify: false, exceptKinds: keepKinds });

  if (check.status === 'degraded') {
    const cause = check.meta?.slowReason ?? check.error ?? 'Degraded performance';
    const incident = ensureIncident(row, 'degraded', cause);
    if (incident.created && !incident.incident.notified_start) await sendDegradedNotice(row, check, incident.incident);
    if (Array.isArray(check.meta?.alerts) && check.meta.alerts.length) await sendResourceNotice(row, check.meta.alerts);
    return;
  }

  if (previous !== 'up') {
    const downtimeSec = row.last_status_change_at
      ? Math.max(0, Math.round((Date.now() - row.last_status_change_at) / 1000))
      : 0;
    await sendRecoveredNotice(row, downtimeSec);
  }
}

export async function executeMonitorCycle(client, monitor) {
  const row = resolveMonitorRow(monitor);
  if (!row) return null;
  if (client) activeClient = client;
  const now = Date.now();

  if (!row.enabled) {
    markMonitorRun(row.id, now);
    return { skipped: 'disabled', monitor: publicMonitor(row) };
  }
  if (isInMaintenance(row, now)) {
    markMonitorRun(row.id, now);
    return { skipped: 'maintenance', monitor: publicMonitor(row) };
  }

  const retries = Math.min(MAX_RETRIES, Math.max(0, Number(row.retries) || 0));
  let check = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    check = await runMonitorCheck(row);
    if (check.status !== 'down' || attempt === retries) break;
    await sleep(Math.min(3000, 750 * (attempt + 1)));
  }
  if (!check) return null;

  const checkedAt = Date.now();
  const synthetic = row.type === 'heartbeat' || row.type === 'vps';
  if (synthetic && row.status === 'up' && check.status === 'up') {
    // Ingest already stores the real heartbeats and metric readings; the loop only needs to act on
    // a change of state.
    markMonitorRun(row.id, checkedAt);
    return { skipped: 'steady', monitor: publicMonitor(row) };
  }

  const failures = check.status === 'down' ? (Number(row.consecutive_failures) || 0) + 1 : 0;
  const changed = check.status !== row.status;
  sql(`
    UPDATE monitors SET
      status = ?, last_checked_at = ?, last_run_at = ?, last_latency_ms = ?, consecutive_failures = ?,
      last_error = ?, last_status_change_at = ?, players_online = ?, players_max = ?, updated_at = ?
    WHERE id = ?
  `).run(
    check.status,
    checkedAt,
    checkedAt,
    Number.isFinite(check.latencyMs) && check.latencyMs > 0 ? Math.round(check.latencyMs) : null,
    failures,
    check.error ? truncate(String(check.error), 400) : null,
    changed ? checkedAt : row.last_status_change_at,
    Number.isFinite(check.playersOnline) ? Math.round(check.playersOnline) : null,
    Number.isFinite(check.playersMax) ? Math.round(check.playersMax) : null,
    checkedAt,
    row.id,
  );
  insertCheck(row, check, checkedAt);

  const updated = sql('SELECT * FROM monitors WHERE id = ?').get(row.id);
  updated.previousStatus = row.status;
  await handleOutcome(client, updated, check);

  if (changed) {
    refreshGuildPanelsForRow(updated).catch((error) => {
      console.error('[monitoring] panel refresh failed:', error?.message ?? error);
    });
  }

  return { monitor: publicMonitor(updated), check, previousStatus: row.status };
}

async function refreshGuildPanelsForRow(row) {
  const client = activeClient;
  if (!client?.guilds?.cache) return;
  const guild = client.guilds.cache.get(row.guild_id) ?? await client.guilds.fetch(row.guild_id).catch(() => null);
  if (!guild) return;
  await refreshGuildStatusPanels(guild);
}

let tickTimer = null;
let ticking = false;
let lastTickAt = null;
let lastRetentionDay = null;

function pruneHistory() {
  const cutoff = Date.now() - CHECK_RETENTION_DAYS * 86_400_000;
  sql('DELETE FROM monitor_checks WHERE checked_at < ?').run(cutoff);
  sql('DELETE FROM monitor_incidents WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(cutoff);
  sql('DELETE FROM monitor_notifications WHERE sent_at < ?').run(cutoff);
}

async function dailyMaintenance() {
  const day = new Date().toISOString().slice(0, 10);
  if (lastRetentionDay === day) return;
  lastRetentionDay = day;
  pruneHistory();
  try {
    await runRetentionCleanup();
  } catch (error) {
    console.error('[monitoring] retention cleanup failed:', error?.message ?? error);
  }
}

async function refreshPanelsForClient(client) {
  if (!client?.guilds?.cache) return;
  const guildIds = sql('SELECT DISTINCT guild_id FROM status_panels WHERE enabled = 1').all().map((row) => row.guild_id);
  for (const guildId of guildIds.slice(0, 200)) {
    const due = sql(`
      SELECT COUNT(*) AS total FROM status_panels
      WHERE guild_id = ? AND enabled = 1 AND COALESCE(last_updated_at, 0) < ?
    `).get(guildId, Date.now() - STATUS_PANEL_REFRESH_MS);
    if (!Number(due?.total)) continue;
    const guild = client.guilds.cache.get(guildId) ?? await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) continue;
    await refreshGuildStatusPanels(guild).catch((error) => {
      console.error('[monitoring] panel refresh failed:', error?.message ?? error);
    });
  }
}

export async function runMonitoringTick() {
  if (ticking) return { skipped: 'busy' };
  ticking = true;
  try {
    const now = Date.now();
    const due = sql(`
      SELECT * FROM monitors
      WHERE enabled = 1 AND COALESCE(last_run_at, 0) + (interval_sec * 1000) <= ?
      ORDER BY COALESCE(last_run_at, 0) ASC
      LIMIT 100
    `).all(now);

    let index = 0;
    const workers = Array.from({ length: Math.min(MAX_CONCURRENT_CHECKS, due.length) }, async () => {
      while (index < due.length) {
        const row = due[index];
        index += 1;
        try {
          await executeMonitorCycle(activeClient, row);
        } catch (error) {
          console.error('[monitoring] check failed:', error?.message ?? error);
        }
      }
    });
    await Promise.all(workers);

    await dailyMaintenance();
    await refreshPanelsForClient(activeClient);

    lastTickAt = Date.now();
    return { checked: due.length };
  } finally {
    ticking = false;
  }
}

export function startMonitoring(client) {
  activeClient = client ?? activeClient;
  if (tickTimer) return true;
  console.log(`[monitoring] Scheduler started (every ${TICK_MS / 1000}s).`);
  tickTimer = setInterval(() => {
    runMonitoringTick().catch((error) => console.error('[monitoring]', error));
  }, TICK_MS);
  tickTimer.unref?.();
  runMonitoringTick().catch((error) => console.error('[monitoring]', error));
  return true;
}

export function stopMonitoring() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
  activeClient = null;
  return true;
}

export function getMonitoringState() {
  return {
    running: Boolean(tickTimer),
    ticking,
    lastTickAt,
    tickMs: TICK_MS,
    maxConcurrentChecks: MAX_CONCURRENT_CHECKS,
  };
}

// ---- Statistics and exports -------------------------------------------------------------------

function uptimePercent(monitorId, sinceMs) {
  const row = sql(`
    SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ('up', 'degraded') THEN 1 ELSE 0 END) AS available
    FROM monitor_checks WHERE monitor_id = ? AND checked_at >= ?
  `).get(monitorId, sinceMs);
  const total = Number(row?.total) || 0;
  if (!total) return null;
  const available = Number(row?.available) || 0;
  return Math.round((available / total) * 1000) / 10;
}

function latencyStats(monitorId, sinceMs) {
  const values = sql(`
    SELECT latency_ms FROM monitor_checks
    WHERE monitor_id = ? AND checked_at >= ? AND latency_ms IS NOT NULL AND latency_ms > 0
    ORDER BY latency_ms
  `).all(monitorId, sinceMs).map((row) => Number(row.latency_ms));
  if (!values.length) return { avg: null, p95: null, min: null, max: null, samples: 0 };
  const total = values.reduce((sum, value) => sum + value, 0);
  const index = Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * 0.95) - 1));
  return {
    avg: Math.round(total / values.length),
    p95: Math.round(values[index]),
    min: Math.round(values[0]),
    max: Math.round(values[values.length - 1]),
    samples: values.length,
  };
}

function dailyUptimeBars(monitorId, days) {
  const todayStart = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  const start = todayStart - (days - 1) * 86_400_000;
  const rows = sql(`
    SELECT CAST((checked_at - ?) / 86400000 AS INTEGER) AS bucket,
           COUNT(*) AS total,
           SUM(CASE WHEN status IN ('up', 'degraded') THEN 1 ELSE 0 END) AS available
    FROM monitor_checks WHERE monitor_id = ? AND checked_at >= ?
    GROUP BY bucket
  `).all(start, monitorId, start);
  const byBucket = new Map(rows.map((row) => [Number(row.bucket), row]));
  const bars = [];
  for (let index = 0; index < days; index += 1) {
    const at = start + index * 86_400_000;
    const bucket = byBucket.get(index);
    bars.push({
      day: new Date(at).toISOString().slice(0, 10),
      uptime: bucket && Number(bucket.total) ? Math.round((Number(bucket.available) / Number(bucket.total)) * 1000) / 10 : null,
      checks: bucket ? Number(bucket.total) : 0,
    });
  }
  return bars;
}

function publicIncident(row) {
  return {
    id: row.id,
    kind: row.kind,
    startedAt: row.started_at,
    resolvedAt: row.resolved_at ?? null,
    durationSec: row.duration_sec ?? null,
    cause: row.cause ?? null,
  };
}

export function getMonitorStats(guildId, monitorId) {
  const row = requireMonitorRow(guildId, monitorId);
  const now = Date.now();
  const windows = {
    h24: now - 86_400_000,
    d7: now - 7 * 86_400_000,
    d30: now - 30 * 86_400_000,
  };

  const uptime = {
    h24: uptimePercent(row.id, windows.h24),
    d7: uptimePercent(row.id, windows.d7),
    d30: uptimePercent(row.id, windows.d30),
  };
  const latency = {
    h24: latencyStats(row.id, windows.h24),
    d7: latencyStats(row.id, windows.d7),
    d30: latencyStats(row.id, windows.d30),
  };

  const checks = sql(`
    SELECT * FROM monitor_checks WHERE monitor_id = ? ORDER BY id DESC LIMIT 200
  `).all(row.id).reverse().map(publicCheckRow);

  const players = sql(`
    SELECT checked_at, players_online, players_max FROM monitor_checks
    WHERE monitor_id = ? AND players_online IS NOT NULL AND players_online >= 0
    ORDER BY id DESC LIMIT 200
  `).all(row.id).reverse().map((entry) => ({
    at: entry.checked_at,
    online: entry.players_online,
    max: entry.players_max,
  }));

  const incidents = sql(`
    SELECT * FROM monitor_incidents WHERE monitor_id = ? ORDER BY id DESC LIMIT 50
  `).all(row.id).map(publicIncident);

  return {
    monitor: publicMonitor(row),
    uptime,
    latency,
    recentChecks: checks,
    players,
    incidents,
    generatedAt: now,
  };
}

function csvCell(value) {
  if (value == null) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function exportMonitorHistory(guildId, monitorId, { format = 'json', days = 30 } = {}) {
  const row = requireMonitorRow(guildId, monitorId);
  const windowDays = Math.round(clamp(Number(days) || 30, 1, 365));
  const since = Date.now() - windowDays * 86_400_000;
  const checks = sql(`
    SELECT checked_at, ok, status, latency_ms, status_code, players_online, players_max, meta, error
    FROM monitor_checks WHERE monitor_id = ? AND checked_at >= ?
    ORDER BY checked_at ASC LIMIT 50000
  `).all(row.id, since);
  const incidents = sql(`
    SELECT * FROM monitor_incidents WHERE monitor_id = ? AND started_at >= ? ORDER BY id ASC
  `).all(row.id, since);

  if (String(format).toLowerCase() === 'csv') {
    const lines = ['time,iso,status,ok,latency_ms,status_code,players_online,players_max,error'];
    for (const check of checks) {
      lines.push([
        check.checked_at,
        new Date(check.checked_at).toISOString(),
        check.status,
        check.ok ? 'true' : 'false',
        check.latency_ms ?? '',
        check.status_code ?? '',
        check.players_online ?? '',
        check.players_max ?? '',
        check.error ?? '',
      ].map(csvCell).join(','));
    }
    return lines.join('\n');
  }

  return JSON.stringify({
    exportedAt: Date.now(),
    days: windowDays,
    monitor: publicMonitor(row),
    checks: checks.map((check) => ({
      at: check.checked_at,
      iso: new Date(check.checked_at).toISOString(),
      ok: Boolean(check.ok),
      status: check.status,
      latencyMs: check.latency_ms ?? null,
      statusCode: check.status_code ?? null,
      playersOnline: check.players_online ?? null,
      playersMax: check.players_max ?? null,
      meta: parseJson(check.meta, {}),
      error: check.error ?? null,
    })),
    incidents: incidents.map(publicIncident),
  }, null, 2);
}

// ---- Discord status panels --------------------------------------------------------------------

function publicPanel(row) {
  return {
    id: row.id,
    guildId: row.guild_id,
    name: row.name,
    channelId: row.channel_id,
    messageId: row.message_id ?? null,
    monitorIds: parseJsonArray(row.monitor_ids),
    title: row.title ?? null,
    description: row.description ?? null,
    color: row.color ?? null,
    thumbnail: row.thumbnail ?? null,
    image: row.image ?? null,
    showPlayers: Boolean(row.show_players),
    showUptime: Boolean(row.show_uptime),
    showLatency: Boolean(row.show_latency),
    showIncidents: Boolean(row.show_incidents),
    enabled: Boolean(row.enabled),
    lastUpdatedAt: row.last_updated_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function statusIndicator(t, status) {
  if (status === 'up') return t.e('success');
  if (status === 'degraded') return t.e('warning');
  if (status === 'maintenance') return t.e('settings');
  if (status === 'down') return t.e('error');
  return t.e('info');
}

export function listStatusPanels(guildId) {
  return sql('SELECT * FROM status_panels WHERE guild_id = ? ORDER BY id').all(requireGuildId(guildId)).map(publicPanel);
}

export function saveStatusPanel(guildId, data = {}) {
  const gid = requireGuildId(guildId);
  const id = data.id != null && data.id !== '' ? toId(data.id) : null;
  const now = Date.now();
  const existing = id ? sql('SELECT * FROM status_panels WHERE guild_id = ? AND id = ?').get(gid, id) : null;
  if (id && !existing) throw new UserError('That status panel no longer exists.');

  const channelSource = data.channelId !== undefined ? data.channelId : data.channel_id;
  const channelId = channelSource !== undefined
    ? normalizeChannelId(channelSource)
    : existing?.channel_id;
  if (!channelId) throw new UserError('Pick a text channel for this status panel.');
  const name = (data.name !== undefined ? truncate(String(data.name).trim(), 100) : existing?.name) || 'Status panel';
  const monitorSource = data.monitorIds !== undefined ? data.monitorIds : data.monitor_ids;
  const monitorIds = monitorSource !== undefined || !existing
    ? validateMonitorIds(gid, monitorSource, 20, { label: 'monitors' })
    : parseJsonArray(existing.monitor_ids);
  const rawTitle = data.title !== undefined ? data.title : existing?.title;
  const title = rawTitle == null || rawTitle === '' ? null : truncate(String(rawTitle), 256);
  const rawDescription = data.description !== undefined ? data.description : existing?.description;
  const description = rawDescription == null || rawDescription === '' ? null : truncate(String(rawDescription), 2000);
  const color = data.color !== undefined ? normalizeHex(data.color) : existing?.color ?? null;
  const thumbnail = data.thumbnail !== undefined ? normalizeUrl(data.thumbnail, 'The thumbnail URL') : existing?.thumbnail ?? null;
  const image = data.image !== undefined ? normalizeUrl(data.image, 'The image URL') : existing?.image ?? null;
  const flag = (key, column) => {
    if (data[key] !== undefined) return data[key] === false ? 0 : 1;
    return existing ? existing[column] : 1;
  };

  if (id) {
    sql(`
      UPDATE status_panels SET
        name = ?, channel_id = ?, monitor_ids = ?, title = ?, description = ?, color = ?,
        thumbnail = ?, image = ?, show_players = ?, show_uptime = ?, show_latency = ?,
        show_incidents = ?, enabled = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name,
      channelId,
      JSON.stringify(monitorIds),
      title,
      description,
      color,
      thumbnail,
      image,
      flag('showPlayers', 'show_players'),
      flag('showUptime', 'show_uptime'),
      flag('showLatency', 'show_latency'),
      flag('showIncidents', 'show_incidents'),
      data.enabled !== undefined ? (data.enabled ? 1 : 0) : existing.enabled,
      now,
      id,
    );
    return publicPanel(sql('SELECT * FROM status_panels WHERE id = ?').get(id));
  }

  const count = sql('SELECT COUNT(*) AS total FROM status_panels WHERE guild_id = ?').get(gid)?.total ?? 0;
  if (Number(count) >= MAX_STATUS_PANELS_PER_GUILD) {
    throw new UserError(`A server can have at most ${MAX_STATUS_PANELS_PER_GUILD} status panels.`);
  }
  const info = sql(`
    INSERT INTO status_panels (
      guild_id, name, channel_id, monitor_ids, title, description, color, thumbnail, image,
      show_players, show_uptime, show_latency, show_incidents, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    gid,
    name,
    channelId,
    JSON.stringify(monitorIds),
    title,
    description,
    color,
    thumbnail,
    image,
    flag('showPlayers', 'show_players'),
    flag('showUptime', 'show_uptime'),
    flag('showLatency', 'show_latency'),
    flag('showIncidents', 'show_incidents'),
    data.enabled === false ? 0 : 1,
    now,
    now,
  );
  return publicPanel(sql('SELECT * FROM status_panels WHERE id = ?').get(info.lastInsertRowid));
}

export function deleteStatusPanel(guildId, panelId) {
  const gid = requireGuildId(guildId);
  const row = sql('SELECT * FROM status_panels WHERE guild_id = ? AND id = ?').get(gid, toId(panelId));
  if (!row) throw new UserError('That status panel no longer exists.');
  sql('DELETE FROM status_panels WHERE id = ?').run(row.id);
  return { deleted: true, id: row.id };
}

function panelMonitorRows(guildId, panel) {
  const ids = Array.isArray(panel.monitorIds) ? panel.monitorIds : parseJsonArray(panel.monitor_ids);
  const rows = sql('SELECT * FROM monitors WHERE guild_id = ? AND enabled = 1 ORDER BY id').all(guildId);
  if (!ids.length) return rows.slice(0, 20);
  return rows.filter((row) => ids.includes(row.id)).slice(0, 20);
}

export function buildStatusPanelPayload(guild, panel) {
  const gid = guildIdOf(guild);
  const t = theme(gid);
  const rows = panelMonitorRows(gid, panel);
  const showPlayers = panel.showPlayers !== undefined ? Boolean(panel.showPlayers) : Boolean(panel.show_players);
  const showUptime = panel.showUptime !== undefined ? Boolean(panel.showUptime) : Boolean(panel.show_uptime);
  const showLatency = panel.showLatency !== undefined ? Boolean(panel.showLatency) : Boolean(panel.show_latency);
  const showIncidents = panel.showIncidents !== undefined ? Boolean(panel.showIncidents) : Boolean(panel.show_incidents);

  const worst = rows.some((row) => row.status === 'down')
    ? 'error'
    : rows.some((row) => row.status === 'degraded') ? 'warning' : 'success';
  const openIncidentCount = rows.reduce(
    (total, row) => total + (openIncidents(row.id).length ? 1 : 0),
    0,
  );

  const description = panel.description
    ? String(panel.description)
    : `${t.e(worst === 'error' ? 'error' : worst === 'warning' ? 'warning' : 'success')} ${rows.length} service${rows.length === 1 ? '' : 's'} monitored${openIncidentCount ? ` • ${openIncidentCount} active incident${openIncidentCount === 1 ? '' : 's'}` : ''}.`;

  const fields = rows.map((row) => {
    const uptime = showUptime ? uptimePercent(row.id, Date.now() - 86_400_000) : null;
    const parts = [`${statusIndicator(t, row.status)} **${STATUS_LABELS[row.status] ?? row.status}**`];
    if (showLatency && Number.isFinite(row.last_latency_ms) && row.last_latency_ms > 0) parts.push(`${row.last_latency_ms} ms`);
    if (showUptime && uptime != null) parts.push(`${uptime}% 24h`);
    if (showPlayers && row.players_online != null) parts.push(`${row.players_online}/${row.players_max ?? '?'} players`);
    if (showIncidents) {
      const latest = openIncidents(row.id)[0];
      if (latest) parts.push(`down since <t:${Math.floor(latest.started_at / 1000)}:R>`);
    }
    return { name: truncate(row.name, 240), value: parts.join(' • '), inline: false };
  });

  if (!fields.length) fields.push({ name: 'No monitors', value: 'Add a monitor to show it here.', inline: false });

  const builder = embed(t, {
    tone: worst,
    title: panel.title ? String(panel.title) : `${t.brand.name} status`,
    text: description,
    fields,
  });

  const color = normalizeHex(panel.color, null);
  if (color) builder.setColor(Number.parseInt(color.slice(1), 16));
  const thumbnail = panel.thumbnail ?? null;
  if (thumbnail) builder.setThumbnail(thumbnail);
  const image = panel.image ?? null;
  if (image) builder.setImage(image);
  builder.setFooter({ text: `${t.brand.footer} • Live status` }).setTimestamp(new Date());

  return { embeds: [builder] };
}

export async function publishStatusPanel(guild, panelId, { force = true } = {}) {
  const gid = guildIdOf(guild);
  const row = sql('SELECT * FROM status_panels WHERE guild_id = ? AND id = ?').get(gid, toId(panelId));
  if (!row) throw new UserError('That status panel no longer exists.');
  if (!row.enabled) return { skipped: 'disabled', panel: publicPanel(row) };
  if (!force && row.message_id && Date.now() - (row.last_updated_at ?? 0) < STATUS_PANEL_REFRESH_MS) {
    return { skipped: 'throttled', panel: publicPanel(row) };
  }

  const channel = guild.channels?.cache?.get?.(row.channel_id)
    ?? await guild.channels?.fetch?.(row.channel_id)?.catch(() => null);
  if (!channel?.isTextBased?.()) throw new UserError('Pick a text channel for this status panel.');

  const payload = buildStatusPanelPayload(guild, row);
  let message = null;
  if (row.message_id) {
    message = await channel.messages?.fetch?.(row.message_id)?.catch(() => null) ?? null;
  }
  if (message) {
    await message.edit(payload);
  } else {
    message = await channel.send({ ...payload, allowedMentions: { parse: [] } });
    sql('UPDATE status_panels SET message_id = ?, channel_id = ? WHERE id = ?').run(String(message.id), String(channel.id), row.id);
  }
  const updatedAt = Date.now();
  sql('UPDATE status_panels SET last_updated_at = ? WHERE id = ?').run(updatedAt, row.id);
  return {
    panel: publicPanel(sql('SELECT * FROM status_panels WHERE id = ?').get(row.id)),
    messageId: String(message.id),
    channelId: String(channel.id),
    updatedAt,
  };
}

export async function refreshGuildStatusPanels(guild) {
  const gid = guildIdOf(guild);
  const panels = sql('SELECT * FROM status_panels WHERE guild_id = ? AND enabled = 1').all(gid);
  let updated = 0;
  for (const panel of panels) {
    if (panel.message_id && Date.now() - (panel.last_updated_at ?? 0) < STATUS_PANEL_REFRESH_MS) continue;
    try {
      const result = await publishStatusPanel(guild, panel.id, { force: true });
      if (result?.messageId) updated += 1;
    } catch (error) {
      console.error('[monitoring] panel publish failed:', error?.message ?? error);
    }
  }
  return { updated };
}

// ---- Public status pages ----------------------------------------------------------------------

function slugify(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function publicPage(row) {
  return {
    id: row.id,
    guildId: row.guild_id,
    slug: row.slug,
    title: row.title,
    description: row.description ?? null,
    monitorIds: parseJsonArray(row.monitor_ids),
    announcement: row.announcement ?? null,
    showPlayers: Boolean(row.show_players),
    showUptime: Boolean(row.show_uptime),
    showLatency: Boolean(row.show_latency),
    brandColor: row.brand_color ?? null,
    logoUrl: row.logo_url ?? null,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listStatusPages(guildId) {
  return sql('SELECT * FROM status_pages WHERE guild_id = ? ORDER BY id').all(requireGuildId(guildId)).map(publicPage);
}

export function saveStatusPage(guildId, data = {}) {
  const gid = requireGuildId(guildId);
  const id = data.id != null && data.id !== '' ? toId(data.id) : null;
  const now = Date.now();
  const existing = id ? sql('SELECT * FROM status_pages WHERE guild_id = ? AND id = ?').get(gid, id) : null;
  if (id && !existing) throw new UserError('That status page no longer exists.');

  const title = (data.title !== undefined ? truncate(String(data.title).trim(), 100) : existing?.title) || 'Server status';
  const rawSlug = String(data.slug ?? existing?.slug ?? '').trim().toLowerCase();
  const slug = rawSlug || slugify(title) || 'status';
  if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(slug)) {
    throw new UserError('The page address can only use lowercase letters, numbers and dashes.');
  }
  const clash = sql('SELECT id FROM status_pages WHERE slug = ? AND id != ?').get(slug, id ?? 0);
  if (clash) throw new UserError('That page address is already used by another status page.');

  const monitorSource = data.monitorIds !== undefined ? data.monitorIds : data.monitor_ids;
  const monitorIds = monitorSource !== undefined || !existing
    ? validateMonitorIds(gid, monitorSource, 25, { label: 'monitors' })
    : parseJsonArray(existing.monitor_ids);
  const rawDescription = data.description !== undefined ? data.description : existing?.description;
  const description = rawDescription == null || rawDescription === '' ? null : truncate(String(rawDescription), 1000);
  const rawAnnouncement = data.announcement !== undefined ? data.announcement : existing?.announcement;
  const announcement = rawAnnouncement == null || rawAnnouncement === '' ? null : truncate(String(rawAnnouncement), 500);
  const brandSource = data.brandColor !== undefined ? data.brandColor : data.brand_color;
  const brandColor = brandSource !== undefined ? normalizeHex(brandSource) : existing?.brand_color ?? null;
  const logoSource = data.logoUrl !== undefined ? data.logoUrl : data.logo_url;
  const logoUrl = logoSource !== undefined ? normalizeUrl(logoSource, 'The logo URL') : existing?.logo_url ?? null;
  const flag = (key, column, fallback = 1) => {
    if (data[key] !== undefined) return data[key] ? 1 : 0;
    return existing ? existing[column] : fallback;
  };

  if (id) {
    sql(`
      UPDATE status_pages SET
        slug = ?, title = ?, description = ?, monitor_ids = ?, announcement = ?,
        show_players = ?, show_uptime = ?, show_latency = ?, brand_color = ?, logo_url = ?,
        enabled = ?, updated_at = ?
      WHERE id = ?
    `).run(
      slug,
      title,
      description,
      JSON.stringify(monitorIds),
      announcement,
      flag('showPlayers', 'show_players'),
      flag('showUptime', 'show_uptime'),
      flag('showLatency', 'show_latency', 0),
      brandColor,
      logoUrl,
      data.enabled !== undefined ? (data.enabled ? 1 : 0) : existing.enabled,
      now,
      id,
    );
    return publicPage(sql('SELECT * FROM status_pages WHERE id = ?').get(id));
  }

  const count = sql('SELECT COUNT(*) AS total FROM status_pages WHERE guild_id = ?').get(gid)?.total ?? 0;
  if (Number(count) >= MAX_STATUS_PAGES_PER_GUILD) {
    throw new UserError(`A server can have at most ${MAX_STATUS_PAGES_PER_GUILD} status pages.`);
  }
  const info = sql(`
    INSERT INTO status_pages (
      guild_id, slug, title, description, monitor_ids, announcement, show_players, show_uptime,
      show_latency, brand_color, logo_url, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    gid,
    slug,
    title,
    description,
    JSON.stringify(monitorIds),
    announcement,
    flag('showPlayers', 'show_players'),
    flag('showUptime', 'show_uptime'),
    flag('showLatency', 'show_latency', 0),
    brandColor,
    logoUrl,
    data.enabled === false ? 0 : 1,
    now,
    now,
  );
  return publicPage(sql('SELECT * FROM status_pages WHERE id = ?').get(info.lastInsertRowid));
}

export function deleteStatusPage(guildId, pageId) {
  const gid = requireGuildId(guildId);
  const row = sql('SELECT * FROM status_pages WHERE guild_id = ? AND id = ?').get(gid, toId(pageId));
  if (!row) throw new UserError('That status page no longer exists.');
  sql('DELETE FROM status_pages WHERE id = ?').run(row.id);
  return { deleted: true, id: row.id };
}

// Never leaks a target: any IP, bare hostname or private suffix becomes the service type, unless the
// owner set a public label.
function looksPrivate(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return true;
  if (net.isIP(text)) return true;
  if (!text.includes('.')) return true;
  return PRIVATE_SUFFIXES.some((suffix) => text.endsWith(suffix));
}

function publicServiceLabel(monitor) {
  const config = parseJson(monitor.config, {});
  const custom = String(config.publicLabel ?? '').trim();
  if (custom) return truncate(custom, 100);
  let redacted = '';
  const redact = redactTargetForPublic;
  if (typeof redact === 'function') {
    try {
      const result = redact.length >= 2 ? redact(monitor.type, monitor.target) : redact(monitor.target, monitor.type);
      if (typeof result === 'string') redacted = result;
      else if (result && typeof result === 'object') redacted = String(result.display ?? result.label ?? '');
    } catch {
      redacted = '';
    }
  }
  const text = redacted.trim();
  if (text && !looksPrivate(text)) return truncate(text, 100);
  return MONITOR_TYPE_LABELS[monitor.type] ?? 'Monitored service';
}

function overallStatus(statuses) {
  if (!statuses.length) return 'operational';
  if (statuses.includes('down')) return 'outage';
  if (statuses.includes('degraded')) return 'degraded';
  if (statuses.includes('maintenance')) return 'maintenance';
  return 'operational';
}

const PUBLIC_INCIDENT_LABELS = {
  outage: 'Service outage',
  degraded: 'Degraded performance',
  ssl_expiring: 'TLS certificate renewal',
};

export function getPublicStatusPageData(slug) {
  const clean = String(slug ?? '').trim().toLowerCase();
  if (!clean) throw new UserError('That status page no longer exists.');
  const page = sql('SELECT * FROM status_pages WHERE slug = ? AND enabled = 1').get(clean);
  if (!page) throw new UserError('That status page no longer exists.');

  const gid = page.guild_id;
  const ids = parseJsonArray(page.monitor_ids);
  const rows = sql('SELECT * FROM monitors WHERE guild_id = ? AND enabled = 1 ORDER BY id').all(gid);
  const selected = ids.length ? rows.filter((row) => ids.includes(row.id)) : rows;

  const monitors = selected.map((row) => ({
    id: row.id,
    name: truncate(row.name, 100),
    label: publicServiceLabel(row),
    type: row.type,
    typeLabel: MONITOR_TYPE_LABELS[row.type] ?? row.type,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status] ?? row.status,
    latencyMs: page.show_latency && Number.isFinite(row.last_latency_ms) ? row.last_latency_ms : null,
    playersOnline: page.show_players ? row.players_online ?? null : null,
    playersMax: page.show_players ? row.players_max ?? null : null,
    uptime: page.show_uptime ? {
      h24: uptimePercent(row.id, Date.now() - 86_400_000),
      d7: uptimePercent(row.id, Date.now() - 7 * 86_400_000),
      d30: uptimePercent(row.id, Date.now() - 30 * 86_400_000),
    } : null,
    bars: page.show_uptime ? dailyUptimeBars(row.id, 30) : [],
    lastCheckedAt: row.last_checked_at ?? null,
  }));

  const monitorIds = selected.map((row) => row.id);
  let incidents = [];
  if (monitorIds.length) {
    const placeholders = monitorIds.map(() => '?').join(', ');
    const incidentRows = sql(`
      SELECT * FROM monitor_incidents
      WHERE guild_id = ? AND monitor_id IN (${placeholders})
        AND (resolved_at IS NULL OR started_at >= ?)
      ORDER BY started_at DESC LIMIT 50
    `).all(gid, ...monitorIds, Date.now() - 30 * 86_400_000);
    const names = new Map(selected.map((row) => [row.id, truncate(row.name, 100)]));
    incidents = incidentRows.map((row) => ({
      id: row.id,
      name: names.get(row.monitor_id) ?? 'Service',
      kind: row.kind,
      summary: PUBLIC_INCIDENT_LABELS[row.kind] ?? 'Service issue',
      startedAt: row.started_at,
      resolvedAt: row.resolved_at ?? null,
      durationSec: row.duration_sec ?? null,
      active: row.resolved_at == null,
    }));
  }

  const now = Date.now();
  const maintenance = sql(`
    SELECT * FROM monitor_maintenance
    WHERE guild_id = ? AND ends_at >= ? AND starts_at <= ?
    ORDER BY starts_at ASC LIMIT 25
  `).all(gid, now - 86_400_000, now + 14 * 86_400_000).map((row) => ({
    id: row.id,
    title: truncate(row.title, 120),
    details: row.details ? truncate(row.details, 500) : null,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    active: now >= row.starts_at && now <= row.ends_at,
  }));

  return {
    page: {
      slug: page.slug,
      title: page.title,
      description: page.description ?? null,
      announcement: page.announcement ?? null,
      brandColor: page.brand_color ?? null,
      logoUrl: page.logo_url ?? null,
      showUptime: Boolean(page.show_uptime),
      showPlayers: Boolean(page.show_players),
      showLatency: Boolean(page.show_latency),
      updatedAt: page.updated_at,
    },
    status: overallStatus(monitors.map((monitor) => monitor.status)),
    monitors,
    incidents,
    maintenance,
    updatedAt: now,
  };
}

// ---- Maintenance windows (bonus CRUD used by status pages and the scheduler) -------------------

function publicMaintenance(row) {
  return {
    id: row.id,
    guildId: row.guild_id,
    monitorIds: row.monitor_ids == null ? [] : parseJsonArray(row.monitor_ids),
    title: row.title,
    details: row.details ?? null,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    createdAt: row.created_at,
    active: Date.now() >= row.starts_at && Date.now() <= row.ends_at,
  };
}

export function listMaintenance(guildId) {
  return sql('SELECT * FROM monitor_maintenance WHERE guild_id = ? ORDER BY starts_at DESC').all(requireGuildId(guildId)).map(publicMaintenance);
}

export function saveMaintenance(guildId, data = {}) {
  const gid = requireGuildId(guildId);
  const title = truncate(String(data.title ?? '').trim(), 120);
  if (!title) throw new UserError('Give this maintenance window a title.');
  const window = normalizeWindow(data);
  if (!window) throw new UserError('Maintenance windows need a start and an end time.');
  const monitorIds = data.monitorIds === undefined && data.monitor_ids === undefined
    ? []
    : validateMonitorIds(gid, data.monitorIds ?? data.monitor_ids, 30, { label: 'monitors' });
  const details = data.details == null || data.details === '' ? null : truncate(String(data.details), 1000);
  const now = Date.now();
  const id = data.id != null && data.id !== '' ? toId(data.id) : null;

  if (id) {
    const existing = sql('SELECT * FROM monitor_maintenance WHERE guild_id = ? AND id = ?').get(gid, id);
    if (!existing) throw new UserError('That maintenance window no longer exists.');
    sql(`
      UPDATE monitor_maintenance SET monitor_ids = ?, title = ?, details = ?, starts_at = ?, ends_at = ?
      WHERE id = ?
    `).run(monitorIds.length ? JSON.stringify(monitorIds) : null, title, details, window.start, window.end, id);
    return publicMaintenance(sql('SELECT * FROM monitor_maintenance WHERE id = ?').get(id));
  }

  const info = sql(`
    INSERT INTO monitor_maintenance (guild_id, monitor_ids, title, details, starts_at, ends_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(gid, monitorIds.length ? JSON.stringify(monitorIds) : null, title, details, window.start, window.end, now);
  return publicMaintenance(sql('SELECT * FROM monitor_maintenance WHERE id = ?').get(info.lastInsertRowid));
}

export function deleteMaintenance(guildId, maintenanceId) {
  const gid = requireGuildId(guildId);
  const row = sql('SELECT * FROM monitor_maintenance WHERE guild_id = ? AND id = ?').get(gid, toId(maintenanceId));
  if (!row) throw new UserError('That maintenance window no longer exists.');
  sql('DELETE FROM monitor_maintenance WHERE id = ?').run(row.id);
  return { deleted: true, id: row.id };
}

// ---- VPS agent script -------------------------------------------------------------------------

function bashQuote(value) {
  return String(value ?? '').replace(/[\\"`$]/g, (character) => `\\${character}`);
}

export function generateVpsAgentSnippet(dashboardBaseUrl, rawToken, intervalSec = 60) {
  const base = String(dashboardBaseUrl ?? '').trim().replace(/\/+$/, '') || 'https://your-dashboard.example.com';
  const endpoint = `${base}/api/monitoring/vps`;
  const token = bashQuote(rawToken);
  const interval = Math.round(clamp(Number(intervalSec) || 60, 15, 3600));

  return `#!/usr/bin/env bash
# Melon VPS agent: posts real CPU, memory, disk, network and uptime metrics to your dashboard.
# Install it on the VPS this monitor watches, then run it with systemd or nohup.
set -euo pipefail

ENDPOINT="${bashQuote(endpoint)}"
TOKEN="${token}"
INTERVAL=${interval}
SERVICES=""   # space separated systemd units to report, like "nginx docker"

if [ ! -r /proc/stat ]; then
  echo "[melon-agent] /proc/stat is not readable; this agent runs on Linux only." >&2
  exit 1
fi

cpu_sample() {
  awk '/^cpu / { idle=$5+$6; total=0; for (i=2; i<=NF; i++) total+=$i; print idle, total; exit }' /proc/stat
}

read -r prev_idle prev_total <<<"$(cpu_sample)"

while true; do
  sleep "$INTERVAL"

  read -r idle total <<<"$(cpu_sample)"
  d_total=$((total - prev_total))
  d_idle=$((idle - prev_idle))
  prev_idle=$idle
  prev_total=$total

  cpu="null"
  if [ "$d_total" -gt 0 ]; then
    cpu=$(awk -v idle="$d_idle" -v total="$d_total" 'BEGIN { printf "%.1f", (1 - idle / total) * 100 }')
  fi

  mem_total=$(awk '/^MemTotal:/ { print $2 * 1024; exit }' /proc/meminfo)
  mem_available=$(awk '/^MemAvailable:/ { print $2 * 1024; exit }' /proc/meminfo)
  mem_used=$((mem_total - mem_available))

  read -r disk_used_kb disk_total_kb <<<"$(df -Pk / | awk 'NR == 2 { print $3, $2 }')"
  disk_used=$((disk_used_kb * 1024))
  disk_total=$((disk_total_kb * 1024))

  read -r net_rx net_tx <<<"$(awk -F'[: ]+' 'NR > 2 { rx += $3; tx += $11 } END { print rx + 0, tx + 0 }' /proc/net/dev)"

  uptime_sec=$(awk '{ printf "%d", $1 }' /proc/uptime)
  load_avg=$(awk '{ printf "%.2f,%.2f,%.2f", $1, $2, $3 }' /proc/loadavg)

  temp="null"
  if [ -r /sys/class/thermal/thermal_zone0/temp ]; then
    temp=$(awk '{ printf "%.1f", $1 / 1000 }' /sys/class/thermal/thermal_zone0/temp)
  fi

  services=""
  for unit in $SERVICES; do
    state=$(systemctl is-active "$unit" 2>/dev/null || true)
    [ -n "$state" ] || state="unknown"
    [ -n "$services" ] && services="$services,"
    services="$services{\\"name\\":\\"$unit\\",\\"active\\":\\"$state\\"}"
  done

  payload=$(printf '{"cpuPercent":%s,"ramUsedBytes":%s,"ramTotalBytes":%s,"diskUsedBytes":%s,"diskTotalBytes":%s,"netRxBytes":%s,"netTxBytes":%s,"uptimeSec":%s,"loadAvg":[%s],"temperatureC":%s,"services":[%s]}' \\
    "$cpu" "$mem_used" "$mem_total" "$disk_used" "$disk_total" "$net_rx" "$net_tx" "$uptime_sec" "$load_avg" "$temp" "$services")

  if ! curl -fsS --max-time 10 -X POST \\
      -H "Authorization: Bearer $TOKEN" \\
      -H "Content-Type: application/json" \\
      --data "$payload" "$ENDPOINT" >/dev/null; then
    echo "[melon-agent] could not reach $ENDPOINT" >&2
  fi
done
`;
}
