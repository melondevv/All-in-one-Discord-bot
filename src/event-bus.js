// Central internal event bus: every feature reports what it did once, here.
//
// One emit reaches three consumers: the `domain_events` table (recent history for the dashboard),
// an in-memory ring buffer (instant reads without touching SQLite) and live subscribers. Dashboard
// tabs listen over Server-Sent Events, scoped to their own guild. Handlers are fire-and-forget: a
// listener that throws or rejects is logged and never stops the other listeners or the emit itself.
import { db, sql } from './db.js';
import { truncate } from './util.js';

// Every type the bot emits. Anything outside this list is still accepted, so a new feature can
// emit before this list is updated, but the list is what the dashboard offers as a filter.
export const EVENT_TYPES = Object.freeze([
  'case.created',
  'case.edited',
  'case.revoked',
  'approval.requested',
  'approval.decided',
  'ticket.opened',
  'ticket.claimed',
  'ticket.closed',
  'application.submitted',
  'application.reviewed',
  'member.joined',
  'member.left',
  'automod.triggered',
  'workflow.ran',
  'monitor.down',
  'monitor.up',
  'accountability.alert',
  'modmail.opened',
  'modmail.closed',
  'report.created',
  'appeal.submitted',
  'appeal.decided',
  'raid.detected',
  'antinuke.triggered',
  'lockdown.changed',
  'snapshot.created',
  'badge.unlocked',
]);

const MAX_PERSISTED_PER_GUILD = 500;
const MAX_BUFFERED_PER_GUILD = 100;
const MAX_SUMMARY = 500;
const MAX_NAME = 100;
const MAX_TYPE = 80;
const MAX_PAYLOAD_JSON = 16_000;
const MAX_QUERY_LIMIT = 200;
const DEFAULT_QUERY_LIMIT = 50;
const PRUNE_INTERVAL_MS = 30_000;
const PRUNE_EVERY_EMITS = 100;
const SSE_KEEPALIVE_MS = 25_000;
const SSE_RETRY_MS = 3_000;
const SSE_MAX_CLIENTS_PER_GUILD = 50;
const SSE_SLOW_CLIENT_BYTES = 1_000_000;

const COLUMNS = 'id, guild_id, type, actor_id, actor_name, target_id, summary, payload_json, created_at';

// ---- Table -----------------------------------------------------------------------------------

let tableReady = false;

// Idempotent and cheap after the first call, so an import alone is enough to make the bus usable.
function ensureTable() {
  if (tableReady) return;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS domain_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        type TEXT NOT NULL,
        actor_id TEXT,
        actor_name TEXT,
        target_id TEXT,
        summary TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_domain_events_guild ON domain_events (guild_id, id DESC);
    `);
    const cols = new Set(db.prepare('PRAGMA table_info(domain_events)').all().map((c) => c.name));
    if (!cols.has('actor_name')) db.exec('ALTER TABLE domain_events ADD COLUMN actor_name TEXT');
    if (!cols.has('summary')) db.exec("ALTER TABLE domain_events ADD COLUMN summary TEXT NOT NULL DEFAULT ''");
    if (!cols.has('payload_json')) db.exec("ALTER TABLE domain_events ADD COLUMN payload_json TEXT NOT NULL DEFAULT '{}'");
    tableReady = true;
  } catch (error) {
    console.warn(`[event-bus] could not create domain_events: ${error.message}`);
  }
}

ensureTable();

// ---- State -----------------------------------------------------------------------------------

const subscribers = new Map(); // type (or '*') -> Set<handler>
const buffers = new Map(); // guildId -> oldest-first ring of the last 100 events
const sseClients = new Map(); // guildId -> Set<client>, insertion order is oldest connection first
const lastPrunedAt = new Map(); // guildId -> timestamp of the last prune attempt
const pendingPrune = new Map(); // guildId -> emits since the last prune attempt
let totalEmitted = 0;

// ---- Small helpers ---------------------------------------------------------------------------

function warn(where, error) {
  console.warn(`[event-bus] ${where}: ${error?.message ?? error}`);
}

function normalizedType(type) {
  const value = typeof type === 'string' ? type.trim() : '';
  if (!value) throw new TypeError('An event type is required.');
  if (value.length > MAX_TYPE) throw new TypeError(`Event types are at most ${MAX_TYPE} characters.`);
  return value;
}

const idOrNull = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.slice(0, 100) : null;
};

const nameOrNull = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.slice(0, MAX_NAME) : null;
};

function safeJson(value) {
  try {
    const text = JSON.stringify(value ?? {});
    if (typeof text !== 'string') return '{}';
    return text.length > MAX_PAYLOAD_JSON ? '{"truncated":true}' : text;
  } catch {
    // Circular or otherwise unserialisable data must not lose the event itself.
    return '{}';
  }
}

function parseJson(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function rowToEvent(row) {
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    type: row.type,
    actorId: row.actor_id ?? null,
    actorName: row.actor_name ?? null,
    targetId: row.target_id ?? null,
    summary: row.summary ?? '',
    data: parseJson(row.payload_json),
    createdAt: Number(row.created_at),
  };
}

// ---- Pub/Sub ---------------------------------------------------------------------------------

// Registers `handler` for one type, or for every event with '*'. Returns the unsubscribe function.
export function onEvent(type, handler) {
  const key = normalizedType(type);
  if (typeof handler !== 'function') throw new TypeError('onEvent needs a handler function.');

  let handlers = subscribers.get(key);
  if (!handlers) {
    handlers = new Set();
    subscribers.set(key, handlers);
  }
  handlers.add(handler);

  return () => {
    const current = subscribers.get(key);
    if (!current) return;
    current.delete(handler);
    if (!current.size) subscribers.delete(key);
  };
}

// Same as onEvent, but the handler is removed before it runs, so it fires at most once.
export function onceEvent(type, handler) {
  if (typeof handler !== 'function') throw new TypeError('onceEvent needs a handler function.');
  const off = onEvent(type, (event) => {
    off();
    return handler(event);
  });
  return off;
}

function invoke(handler, event) {
  try {
    const result = handler(event);
    // Async handlers run detached: the emit must never wait on, or fail with, a listener.
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch((error) => warn(`handler for ${event.type} failed`, error));
    }
  } catch (error) {
    warn(`handler for ${event.type} failed`, error);
  }
}

function notify(event) {
  for (const key of [event.type, '*']) {
    const handlers = subscribers.get(key);
    if (!handlers?.size) continue;
    // Snapshot, so a handler that unsubscribes itself or another does not skip a listener.
    for (const handler of [...handlers]) invoke(handler, event);
  }
}

// ---- Emit ------------------------------------------------------------------------------------

// Records one event: persists it, buffers it, then notifies subscribers and live SSE clients.
// Returns the stored event; `id` is 0 only when the write failed and the event is memory-only.
export function emitEvent(type, options = {}) {
  const eventType = normalizedType(type);
  const {
    guildId,
    actorId = null,
    actorName = null,
    targetId = null,
    summary = '',
    data = {},
  } = options ?? {};

  const guild = typeof guildId === 'string' || typeof guildId === 'number' ? String(guildId).trim() : '';
  if (!guild) throw new TypeError('emitEvent needs a guildId.');

  ensureTable();

  const createdAt = Date.now();
  const payloadJson = safeJson(data);
  const event = {
    id: 0,
    guildId: guild,
    type: eventType,
    actorId: idOrNull(actorId),
    actorName: nameOrNull(actorName),
    targetId: idOrNull(targetId),
    summary: truncate(String(summary ?? ''), MAX_SUMMARY),
    data: parseJson(payloadJson),
    createdAt,
  };

  try {
    const result = sql(
      `INSERT INTO domain_events (guild_id, type, actor_id, actor_name, target_id, summary, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(guild, event.type, event.actorId, event.actorName, event.targetId, event.summary, payloadJson, createdAt);
    event.id = Number(result.lastInsertRowid);
    maybePrune(guild, createdAt);
  } catch (error) {
    // The bus stays useful without the table: history falls back to the ring buffer.
    warn('could not store event', error);
  }

  totalEmitted += 1;
  remember(event);
  notify(event);
  broadcast(event);
  return event;
}

// Keeps the newest 500 rows for a guild. The OFFSET subquery yields no row until the guild is over
// the limit. Checking every emit would read 501 index entries each time, so a prune runs every 100
// emits or every 30 seconds, whichever comes first: that caps the overshoot at 100 rows.
function maybePrune(guildId, now) {
  const pending = (pendingPrune.get(guildId) ?? 0) + 1;
  const due = now - (lastPrunedAt.get(guildId) ?? 0) >= PRUNE_INTERVAL_MS;
  if (pending < PRUNE_EVERY_EMITS && !due) {
    pendingPrune.set(guildId, pending);
    return;
  }
  pendingPrune.set(guildId, 0);
  lastPrunedAt.set(guildId, now);
  try {
    sql(
      `DELETE FROM domain_events
       WHERE guild_id = ?
         AND id < (
           SELECT id FROM domain_events WHERE guild_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
         )`,
    ).run(guildId, guildId, MAX_PERSISTED_PER_GUILD);
  } catch (error) {
    warn('could not prune events', error);
  }
}

function remember(event) {
  let list = buffers.get(event.guildId);
  if (!list) {
    list = [];
    buffers.set(event.guildId, list);
  }
  list.push(event);
  if (list.length > MAX_BUFFERED_PER_GUILD) list.splice(0, list.length - MAX_BUFFERED_PER_GUILD);
}

// ---- Queries ---------------------------------------------------------------------------------

// Newest first. `type` accepts one type, '' or 'all' for every type. `sinceId` returns what came
// after that id, which is how a dashboard reconciles events it missed between SSE reconnects.
export function getRecentEvents(guildId, { type = '', limit = DEFAULT_QUERY_LIMIT, sinceId = 0 } = {}) {
  const guild = typeof guildId === 'string' || typeof guildId === 'number' ? String(guildId).trim() : '';
  if (!guild) return [];

  const wanted = typeof type === 'string' ? type.trim() : '';
  const filterType = wanted && wanted !== '*' && wanted !== 'all' ? wanted : null;
  const size = Math.max(1, Math.min(MAX_QUERY_LIMIT, Number.parseInt(limit, 10) || DEFAULT_QUERY_LIMIT));
  const after = Number.parseInt(sinceId, 10) || 0;

  ensureTable();
  try {
    const where = ['guild_id = ?'];
    const params = [guild];
    if (filterType) {
      where.push('type = ?');
      params.push(filterType);
    }
    if (after > 0) {
      where.push('id > ?');
      params.push(after);
    }
    const rows = sql(
      `SELECT ${COLUMNS} FROM domain_events WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`,
    ).all(...params, size);
    return rows.map(rowToEvent);
  } catch (error) {
    warn('could not read events', error);
    return fromBuffer(guild, { type: filterType, size, after });
  }
}

function fromBuffer(guildId, { type, size, after }) {
  const list = buffers.get(guildId) ?? [];
  const out = [];
  for (let i = list.length - 1; i >= 0 && out.length < size; i -= 1) {
    const event = list[i];
    if (type && event.type !== type) continue;
    if (after > 0 && event.id <= after) continue;
    out.push(event);
  }
  return out;
}

// ---- Server-Sent Events ----------------------------------------------------------------------

// Streams this guild's events only. The connection is removed on close, on error, or when it stops
// reading (a slow client cannot be allowed to grow the process's write buffer without limit).
export function subscribeGuildSse(guildId, res) {
  const guild = typeof guildId === 'string' || typeof guildId === 'number' ? String(guildId).trim() : '';
  if (!guild) throw new TypeError('subscribeGuildSse needs a guildId.');
  if (!res || typeof res.write !== 'function' || typeof res.on !== 'function') {
    throw new TypeError('subscribeGuildSse needs a writable response.');
  }

  const headers = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };
  if (typeof res.writeHead === 'function' && !res.headersSent) {
    try {
      res.writeHead(200, headers);
    } catch {
      for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    }
  } else {
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  }
  if (typeof res.flushHeaders === 'function') {
    try {
      res.flushHeaders();
    } catch {
      // headers already flushed
    }
  }
  try {
    // No server-side idle timeout in the middle of an open stream.
    res.socket?.setTimeout?.(0);
    res.socket?.setNoDelay?.(true);
  } catch {
    // a non-socket response is fine
  }

  const client = { guildId: guild, res, timer: null, closed: false };

  let clients = sseClients.get(guild);
  if (!clients) {
    clients = new Set();
    sseClients.set(guild, clients);
  }
  if (clients.size >= SSE_MAX_CLIENTS_PER_GUILD) {
    // Evict the oldest tab rather than let one guild hold connections without bound.
    const oldest = clients.values().next().value;
    if (oldest) closeClient(oldest);
    clients = sseClients.get(guild) ?? new Set();
    if (!sseClients.has(guild)) sseClients.set(guild, clients);
  }
  clients.add(client);

  res.on('close', () => closeClient(client));
  res.on('error', () => closeClient(client));

  client.timer = setInterval(() => writeClient(client, `: ping ${Date.now()}\n\n`), SSE_KEEPALIVE_MS);
  // The heartbeat must never keep the process alive on its own.
  client.timer.unref?.();

  writeClient(client, `retry: ${SSE_RETRY_MS}\n\n`);
  writeClient(client, `event: ready\ndata: ${JSON.stringify({ guildId: guild, at: Date.now() })}\n\n`);
  writeClient(client, ': connected\n\n');

  return () => closeClient(client);
}

function broadcast(event) {
  const clients = sseClients.get(event.guildId);
  if (!clients?.size) return;
  const frame = eventFrame(event);
  for (const client of [...clients]) writeClient(client, frame);
}

function eventFrame(event) {
  const lines = [];
  if (event.id) lines.push(`id: ${event.id}`);
  lines.push('event: domain');
  lines.push(`data: ${JSON.stringify(event)}`);
  return `${lines.join('\n')}\n\n`;
}

function writeClient(client, chunk) {
  if (client.closed) return;
  const { res } = client;
  if (res.writableEnded || res.destroyed) {
    closeClient(client);
    return;
  }
  try {
    res.write(chunk);
    if ((res.writableLength ?? 0) > SSE_SLOW_CLIENT_BYTES) closeClient(client);
  } catch {
    closeClient(client);
  }
}

// Idempotent: 'close', 'error' and a failed write can all arrive for the same connection.
function closeClient(client) {
  if (client.closed) return;
  client.closed = true;
  if (client.timer) {
    clearInterval(client.timer);
    client.timer = null;
  }
  const clients = sseClients.get(client.guildId);
  if (clients) {
    clients.delete(client);
    if (!clients.size) sseClients.delete(client.guildId);
  }
  try {
    if (!client.res.writableEnded) client.res.end();
  } catch {
    // already gone
  }
}

// ---- Stats -----------------------------------------------------------------------------------

export function getBusStats() {
  let subscriberCount = 0;
  for (const handlers of subscribers.values()) subscriberCount += handlers.size;

  let activeSseClients = 0;
  for (const clients of sseClients.values()) activeSseClients += clients.size;

  return { subscriberCount, activeSseClients, totalEmitted };
}
