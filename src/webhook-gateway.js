// Incoming and outgoing webhook gateway (#66/#67) for Melon v1.5.0.
//
// Incoming: a random slug is the address and a random bearer token is the credential. Only the
// token's SHA-256 hash is stored, so the database never holds a usable token; the raw token is
// returned once, when it is created or rotated. A received body is untrusted: it can never ping
// anyone, it cannot choose its own username or build its own embeds, and it is capped in size and
// in rate.
//
// Outgoing: the endpoint URL passes the same SSRF guard monitors use (validateMonitorTarget) and
// its host is resolved and checked again before every delivery, so DNS rebinding cannot reach the
// local network. The signing secret is encrypted with encryptSecret() and is never returned by a
// read function: the list shape reports only `hasSecret`. Every request carries
// X-Melon-Signature: sha256=<HMAC-SHA256 of the exact body>.
//
// The tables come from migration v6 (incoming_webhooks, outgoing_webhooks). They are also created
// here, with the same DDL, so the module works on its own and only ever adds tables. Slugs, the
// message template and the IP allow list have no column in v6, so they live in the kv table as a
// side index keyed by webhook id.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { db, kv, sql } from './db.js';
import { emitEvent, onEvent } from './event-bus.js';
import {
  assertSafeHostDns,
  decryptSecret,
  encryptSecret,
  generateToken,
  validateMonitorTarget,
  verifyTokenHash,
} from './security-net.js';
import { ID_RE, truncate, UserError } from './util.js';

// ---------------------------------------------------------------------------------------------
// Schema (identical to migration v6; additive only)

db.exec(`
  CREATE TABLE IF NOT EXISTS incoming_webhooks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'embed',
    username TEXT,
    avatar_url TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    uses INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER,
    created_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_incoming_webhooks_token ON incoming_webhooks (token_hash);
  CREATE INDEX IF NOT EXISTS idx_incoming_webhooks_guild ON incoming_webhooks (guild_id, id DESC);

  CREATE TABLE IF NOT EXISTS outgoing_webhooks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    secret TEXT,
    events TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    failures INTEGER NOT NULL DEFAULT 0,
    last_status INTEGER,
    last_attempt_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_outgoing_webhooks_guild ON outgoing_webhooks (guild_id, enabled, id);
`);

// ---------------------------------------------------------------------------------------------
// Limits

const MAX_NAME = 80;
const MAX_INCOMING_PER_GUILD = 25;
const MAX_OUTGOING_PER_GUILD = 25;
const MAX_EVENTS = 50;
const MAX_TEMPLATE = 2_000;
const MAX_ALLOWED_IPS = 20;
const MAX_BODY_BYTES = 16_000;
const MAX_CONTENT = 2_000;
const MAX_EMBED_DESCRIPTION = 4_000;
const MAX_TITLE = 256;
const MAX_ATTEMPTS = 4; // one attempt plus three retries
const DELIVERY_BACKOFF_MS = [300, 900, 1_800];
const DELIVERY_TIMEOUT_MS = 10_000;
const INCOMING_WINDOW_MS = 60_000;
const INCOMING_MAX_PER_WINDOW = 60;
const MAX_SECRET = 200;

const NO_MENTIONS = Object.freeze({ parse: [], users: [], roles: [], repliedUser: false });

const SLUG_PREFIX = 'webhook_gateway:slug:';
const META_PREFIX = 'webhook_gateway:meta:';

// ---------------------------------------------------------------------------------------------
// Small helpers

function warn(where, error) {
  console.warn(`[webhook-gateway] ${where}: ${error?.message ?? error}`);
}

function cleanGuildId(value) {
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!text) throw new UserError('Pick a server first.');
  if (text.length > 32) throw new UserError('That server ID is not valid.');
  return text;
}

function requireRowId(value, message) {
  const id = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(id) || id < 1) throw new UserError(message);
  return id;
}

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const controlChars = new RegExp(CONTROL_RE.source, 'g');

function cleanText(value, max = MAX_CONTENT) {
  if (value === null || value === undefined) return '';
  return String(value).replace(controlChars, '').slice(0, max);
}

function cleanName(value, fallback = '') {
  const name = cleanText(value, MAX_NAME).trim();
  if (name) return name;
  if (fallback) return fallback;
  throw new UserError('Give the webhook a name.');
}

// @everyone and @here render as plain text instead of a ping, even if allowedMentions ever changes.
function neutralizeMentions(text) {
  return String(text ?? '').replace(/@(everyone|here)\b/gi, (match, word) => `@\u200b${word}`);
}

function parseJsonArray(text) {
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function safeJson(value) {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '{}';
  }
}

function requireFetch() {
  if (typeof fetch !== 'function') {
    throw new UserError('This Node version cannot send web requests. Use Node 22 or newer.');
  }
  return fetch;
}

function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

// ---------------------------------------------------------------------------------------------
// Slugs and the kv side index

function newSlug() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const slug = randomBytes(9).toString('base64url');
    if (!kv.get(SLUG_PREFIX + slug)) return slug;
  }
  throw new UserError('Could not create a unique webhook link. Try again.');
}

function readMeta(id) {
  const meta = kv.get(META_PREFIX + id);
  return meta && typeof meta === 'object' ? meta : {};
}

function writeMeta(id, patch) {
  const next = { ...readMeta(id), ...patch };
  kv.set(META_PREFIX + id, next);
  return next;
}

function dropMeta(id, slug) {
  kv.set(META_PREFIX + id, null);
  if (slug) kv.set(SLUG_PREFIX + slug, null);
}

// ---------------------------------------------------------------------------------------------
// Incoming webhooks (#66)

function cleanIncomingMode(value) {
  const mode = cleanText(value, 20).trim().toLowerCase();
  if (!mode) return 'embed';
  if (mode !== 'embed' && mode !== 'text') {
    throw new UserError('Choose how the message looks: as an embed, or as plain text.');
  }
  return mode;
}

function cleanChannelId(value) {
  const text = cleanText(value, 32).trim();
  if (!ID_RE.test(text)) throw new UserError('Pick the channel that receives this webhook.');
  return text;
}

function cleanTemplate(value) {
  if (value === null || value === undefined || value === '') return '';
  const template = String(value);
  if (template.length > MAX_TEMPLATE) {
    throw new UserError(`The message template must be ${MAX_TEMPLATE} characters or fewer.`);
  }
  if (CONTROL_RE.test(template)) {
    throw new UserError('The message template contains characters that are not allowed.');
  }
  return template;
}

function ipv4ToInt(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function cleanIpEntry(value) {
  let text = cleanText(value, 64).trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  if (!text) throw new UserError('An allowed address cannot be empty.');
  if (isIP(text)) return text; // exact IPv4 or IPv6 address
  const range = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(text);
  if (range) {
    const bits = Number(range[2]);
    if (ipv4ToInt(range[1]) === null || bits > 32) {
      throw new UserError(`"${text}" is not a valid IPv4 range. Use something like 203.0.113.0/24.`);
    }
    return `${range[1]}/${bits}`;
  }
  throw new UserError(
    'Each allowed address must be an IP address (203.0.113.10) or an IPv4 range (203.0.113.0/24).',
  );
}

function cleanAllowedIps(value) {
  if (value === null || value === undefined || value === '') return [];
  const list = Array.isArray(value) ? value : [value];
  if (list.length > MAX_ALLOWED_IPS) {
    throw new UserError(`An allow list can have at most ${MAX_ALLOWED_IPS} addresses.`);
  }
  const out = [];
  for (const entry of list) {
    const clean = cleanIpEntry(entry);
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

function ipAllowed(ip, allowed) {
  if (!Array.isArray(allowed) || !allowed.length) return true;
  let address = cleanText(ip, 64).trim().toLowerCase();
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1);
  if (!address) return false;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  const candidates = [address];
  if (mapped) candidates.push(mapped[1]);

  for (const entry of allowed) {
    if (candidates.includes(entry)) return true;
    const range = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(entry);
    if (!range) continue;
    const base = ipv4ToInt(range[1]);
    const bits = Number(range[2]);
    if (base === null) continue;
    const size = 2 ** (32 - bits);
    for (const candidate of candidates) {
      const value = ipv4ToInt(candidate);
      if (value !== null && Math.floor(value / size) === Math.floor(base / size)) return true;
    }
  }
  return false;
}

function incomingView(row) {
  const meta = readMeta(row.id);
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    name: row.name,
    slug: meta.slug ?? null,
    path: meta.slug ? `/webhooks/in/${meta.slug}` : null,
    channelId: row.channel_id,
    mode: row.mode,
    eventType: meta.eventType ?? 'webhook.incoming',
    template: meta.template ?? '',
    allowedIps: Array.isArray(meta.allowedIps) ? meta.allowedIps : [],
    enabled: Boolean(row.enabled),
    uses: Number(row.uses) || 0,
    lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
    createdBy: row.created_by ?? null,
    createdAt: Number(row.created_at),
    hasToken: true, // the hash is present; the token itself is never stored
  };
}

// One raw token, shown once. The row keeps only its SHA-256 hash.
export function createIncomingWebhook(guildId, options = {}) {
  const guild = cleanGuildId(guildId);
  const { count } = sql('SELECT COUNT(*) AS count FROM incoming_webhooks WHERE guild_id = ?').get(guild);
  if (Number(count) >= MAX_INCOMING_PER_GUILD) {
    throw new UserError(`This server already has ${MAX_INCOMING_PER_GUILD} incoming webhooks. Delete one first.`);
  }

  const name = cleanName(options.name, 'Incoming webhook');
  const channelId = cleanChannelId(options.channelId);
  const mode = cleanIncomingMode(options.mode);
  const template = cleanTemplate(options.template);
  const allowedIps = cleanAllowedIps(options.allowedIps);
  const eventType = cleanText(options.eventType, 80).trim() || 'webhook.incoming';
  const createdBy = cleanText(options.createdBy, 32).trim() || null;

  const slug = newSlug();
  const token = generateToken(32);
  const createdAt = Date.now();

  const result = sql(
    `INSERT INTO incoming_webhooks (guild_id, name, token_hash, channel_id, mode, enabled, uses, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)`,
  ).run(guild, name, sha256Hex(token), channelId, mode, createdBy, createdAt);

  const id = Number(result.lastInsertRowid);
  writeMeta(id, { slug, template, allowedIps, eventType });
  kv.set(SLUG_PREFIX + slug, { id, guildId: guild });

  return {
    id,
    guildId: guild,
    name,
    slug,
    path: `/webhooks/in/${slug}`,
    channelId,
    mode,
    eventType,
    template,
    allowedIps,
    enabled: true,
    createdAt,
    token,
    notice: 'Copy the token now. It is stored only as a hash and cannot be shown again.',
  };
}

// The one place a raw token is turned into a stored value. Nothing else hashes tokens here, so the
// raw string has no other path to SQL.
function sha256Hex(token) {
  return createHash('sha256').update(String(token), 'utf8').digest('hex');
}

export function listIncomingWebhooks(guildId) {
  const guild = cleanGuildId(guildId);
  const rows = sql('SELECT * FROM incoming_webhooks WHERE guild_id = ? ORDER BY id DESC').all(guild);
  return rows.map(incomingView);
}

export function deleteIncomingWebhook(guildId, id) {
  const guild = cleanGuildId(guildId);
  const webhookId = requireRowId(id, 'Pick an incoming webhook to delete.');
  const row = sql('SELECT id FROM incoming_webhooks WHERE guild_id = ? AND id = ?').get(guild, webhookId);
  if (!row) throw new UserError('That incoming webhook was not found.');
  const meta = readMeta(webhookId);
  sql('DELETE FROM incoming_webhooks WHERE guild_id = ? AND id = ?').run(guild, webhookId);
  dropMeta(webhookId, meta.slug);
  return { deleted: true, id: webhookId };
}

// Rotates the credential and keeps the address, so a leaked token can be replaced without
// re-pasting the link into the sending service.
export function rotateIncomingWebhookToken(guildId, id) {
  const guild = cleanGuildId(guildId);
  const webhookId = requireRowId(id, 'Pick an incoming webhook to rotate.');
  const row = sql('SELECT id, name FROM incoming_webhooks WHERE guild_id = ? AND id = ?').get(guild, webhookId);
  if (!row) throw new UserError('That incoming webhook was not found.');

  const token = generateToken(32);
  sql('UPDATE incoming_webhooks SET token_hash = ? WHERE id = ?').run(sha256Hex(token), webhookId);
  const meta = readMeta(webhookId);
  return {
    id: webhookId,
    name: row.name,
    slug: meta.slug ?? null,
    token,
    rotatedAt: Date.now(),
    notice: 'Copy the new token now. The old token stopped working.',
  };
}

function readIncomingBody(body) {
  if (body === null || body === undefined) return {};
  if (typeof body === 'object' && !Buffer.isBuffer(body)) return body;
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
  if (text.length > MAX_BODY_BYTES) throw new UserError('That request body is too large.');
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new UserError('The request body is not valid JSON.');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new UserError('The request body must be a JSON object.');
    }
    return parsed;
  }
  return { content: trimmed };
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function bodyVars(body, webhook) {
  const content =
    firstString(body.content, body.message, body.text, body.body) ||
    (Object.keys(body).length ? safeJson(body) : '');
  const title = firstString(body.title, body.subject, body.heading) || webhook.name;
  const author = firstString(body.author, body.username, body.user?.username, body.sender);
  const event = firstString(body.event, body.type, body.action) || readMeta(webhook.id).eventType || 'webhook.incoming';
  return {
    message: neutralizeMentions(cleanText(content, MAX_EMBED_DESCRIPTION)),
    title: cleanText(title, MAX_TITLE),
    author: cleanText(author, 100),
    event: cleanText(event, 80),
    server: '',
    now: new Date().toISOString(),
  };
}

// Known placeholders only. An unknown one disappears instead of leaking `{name}` to the channel.
function renderTemplate(template, vars) {
  return String(template).replace(/\{([\w.]+)\}/g, (match, key) =>
    Object.hasOwn(vars, key) ? String(vars[key] ?? '') : '',
  );
}

const incomingWindows = new Map(); // webhook id -> { startedAt, count }

function takeRateSlot(id) {
  const now = Date.now();
  const slot = incomingWindows.get(id);
  if (!slot || now - slot.startedAt >= INCOMING_WINDOW_MS) {
    incomingWindows.set(id, { startedAt: now, count: 1 });
    if (incomingWindows.size > 500) {
      for (const [key, value] of incomingWindows) {
        if (now - value.startedAt >= INCOMING_WINDOW_MS) incomingWindows.delete(key);
      }
    }
    return;
  }
  if (slot.count >= INCOMING_MAX_PER_WINDOW) {
    throw new UserError('This webhook is receiving too many requests. Try again in a minute.');
  }
  slot.count += 1;
}

async function postIncoming(client, row, payload, label) {
  const channel = client?.channels?.cache?.get?.(row.channel_id) ?? null;
  if (!channel) return { delivered: false, messageId: null, error: 'The channel for this webhook was not found.' };
  if (channel.guildId && String(channel.guildId) !== String(row.guild_id)) {
    return { delivered: false, messageId: null, error: 'The channel belongs to another server.' };
  }
  if (typeof channel.isTextBased === 'function' && !channel.isTextBased()) {
    return { delivered: false, messageId: null, error: 'The channel for this webhook is not a text channel.' };
  }
  try {
    const sent = await channel.send(payload);
    return { delivered: true, messageId: sent?.id ? String(sent.id) : null, error: null };
  } catch (error) {
    warn(`${label} could not post`, error);
    return { delivered: false, messageId: null, error: 'I could not post in the channel for this webhook.' };
  }
}

// One incoming request: authenticate, check the address and rate, format, post, report on the bus.
//
// `options.ip` is the caller's address. When the webhook has an allow list, an unknown address is
// refused instead of guessed at, so a reverse proxy that forgets to pass it fails closed.
export async function handleIncomingWebhook(slug, options = {}) {
  const cleanSlug = cleanText(slug, 64).trim();
  if (!cleanSlug) throw new UserError('That webhook link is not valid.');
  const link = kv.get(SLUG_PREFIX + cleanSlug);
  if (!link || !link.id) throw new UserError('That webhook link is not valid.');

  const row = sql('SELECT * FROM incoming_webhooks WHERE id = ? AND guild_id = ?').get(link.id, link.guildId);
  if (!row) throw new UserError('That webhook was deleted. Ask for a new link.');
  if (!row.enabled) throw new UserError('This webhook is switched off.');

  if (!verifyTokenHash(options.token, row.token_hash)) {
    throw new UserError('That webhook token is not valid.');
  }

  const meta = readMeta(row.id);
  const allowed = Array.isArray(meta.allowedIps) ? meta.allowedIps : [];
  if (allowed.length) {
    if (!options.ip) {
      throw new UserError('This webhook only accepts known addresses, and the request address was not provided.');
    }
    if (!ipAllowed(options.ip, allowed)) {
      throw new UserError('This webhook does not accept requests from that address.');
    }
  }

  takeRateSlot(row.id);

  const body = readIncomingBody(options.body);
  const vars = bodyVars(body, row);
  if (options.client?.guilds?.cache?.get?.(row.guild_id)?.name) {
    vars.server = options.client.guilds.cache.get(row.guild_id).name;
  }
  const rendered = meta.template ? renderTemplate(meta.template, vars) : '';

  const payload =
    row.mode === 'text'
      ? {
          content: neutralizeMentions(cleanText(rendered || vars.message, MAX_CONTENT)) || '(empty webhook message)',
          allowedMentions: NO_MENTIONS,
        }
      : {
          embeds: [
            {
              title: truncate(vars.title, MAX_TITLE),
              description: truncate(neutralizeMentions(cleanText(rendered || vars.message, MAX_EMBED_DESCRIPTION)), MAX_EMBED_DESCRIPTION),
              timestamp: new Date().toISOString(),
              footer: { text: vars.author ? truncate(`From ${vars.author}`, 100) : 'Incoming webhook' },
            },
          ],
          // No content, so the body can never smuggle a second message or a ping.
          allowedMentions: NO_MENTIONS,
        };

  const delivery = await postIncoming(options.client, row, payload, `webhook ${row.id}`);
  const usedAt = Date.now();
  sql('UPDATE incoming_webhooks SET uses = uses + 1, last_used_at = ? WHERE id = ?').run(usedAt, row.id);

  const event = emitEvent('webhook.incoming', {
    guildId: row.guild_id,
    summary: truncate(`Incoming webhook "${row.name}": ${vars.message || '(no text)'}`, 500),
    data: {
      webhookId: row.id,
      webhookName: row.name,
      channelId: row.channel_id,
      messageId: delivery.messageId,
      delivered: delivery.delivered,
      sourceEvent: vars.event,
      source: vars.author || null,
    },
  });

  return {
    id: Number(row.id),
    guildId: row.guild_id,
    name: row.name,
    slug: cleanSlug,
    channelId: row.channel_id,
    eventType: meta.eventType ?? 'webhook.incoming',
    delivered: delivery.delivered,
    messageId: delivery.messageId,
    error: delivery.error,
    uses: Number(row.uses) + 1,
    lastUsedAt: usedAt,
    eventId: event?.id ?? 0,
    bodyEvent: vars.event,
  };
}

// ---------------------------------------------------------------------------------------------
// Outgoing webhooks (#67)

function cleanEvents(value) {
  if (value === null || value === undefined || value === '') return ['*'];
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of list) {
    const text = typeof item === 'string' ? item.trim() : '';
    if (!text) continue;
    if (!/^[A-Za-z0-9_.*-]{1,80}$/.test(text)) {
      throw new UserError('Event names can use letters, digits, dot, dash, underscore and *.');
    }
    if (!out.includes(text)) out.push(text);
  }
  if (!out.length) throw new UserError('Pick at least one event, or use * for every event.');
  if (out.length > MAX_EVENTS) throw new UserError(`A webhook can listen to at most ${MAX_EVENTS} events.`);
  return out;
}

// The same guard monitors use. Only https is accepted, private and internal addresses are refused,
// and credentials in the URL are refused. The host is checked again, over DNS, before each delivery.
function cleanOutgoingUrl(value) {
  let checked;
  try {
    checked = validateMonitorTarget('https', value);
  } catch (error) {
    throw new UserError(`That webhook address was refused: ${error?.message ?? 'it is not a valid https address.'}`);
  }
  if (!checked?.url) throw new UserError('Give the webhook an https:// address.');
  return checked.url;
}

function cleanSecret(value) {
  if (value === null || value === undefined) return { present: false, value: '' };
  const text = String(value);
  if (text.length > MAX_SECRET) {
    throw new UserError(`The signing secret must be ${MAX_SECRET} characters or fewer.`);
  }
  if (CONTROL_RE.test(text)) {
    throw new UserError('The signing secret contains characters that are not allowed.');
  }
  return { present: text !== '', value: text };
}

function outgoingView(row) {
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    name: row.name,
    url: row.url,
    events: parseJsonArray(row.events),
    enabled: Boolean(row.enabled),
    hasSecret: Boolean(row.secret),
    failures: Number(row.failures) || 0,
    lastStatus: row.last_status === null || row.last_status === undefined ? null : Number(row.last_status),
    lastAttemptAt: row.last_attempt_at ? Number(row.last_attempt_at) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function createOutgoingWebhook(guildId, options = {}) {
  const guild = cleanGuildId(guildId);
  const { count } = sql('SELECT COUNT(*) AS count FROM outgoing_webhooks WHERE guild_id = ?').get(guild);
  if (Number(count) >= MAX_OUTGOING_PER_GUILD) {
    throw new UserError(`This server already has ${MAX_OUTGOING_PER_GUILD} outgoing webhooks. Delete one first.`);
  }

  const name = cleanName(options.name, 'Outgoing webhook');
  const url = cleanOutgoingUrl(options.url);
  const events = cleanEvents(options.events);
  const secret = cleanSecret(options.secret);
  const enabled = options.enabled === false ? 0 : 1;
  const now = Date.now();

  const result = sql(
    `INSERT INTO outgoing_webhooks (guild_id, name, url, secret, events, enabled, failures, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(guild, name, url, encryptSecret(secret.value), JSON.stringify(events), enabled, now, now);

  const id = Number(result.lastInsertRowid);
  return {
    ...outgoingView(sql('SELECT * FROM outgoing_webhooks WHERE id = ?').get(id)),
    notice: secret.present
      ? 'The signing secret is stored encrypted and will never be shown again.'
      : 'No signing secret was set, so deliveries are not signed.',
  };
}

export function listOutgoingWebhooks(guildId) {
  const guild = cleanGuildId(guildId);
  const rows = sql('SELECT * FROM outgoing_webhooks WHERE guild_id = ? ORDER BY id DESC').all(guild);
  // Built by outgoingView(), which copies known columns only: secret and its ciphertext never leave.
  return rows.map(outgoingView);
}

export function getOutgoingWebhook(guildId, id) {
  const guild = cleanGuildId(guildId);
  const webhookId = requireRowId(id, 'Pick an outgoing webhook.');
  const row = sql('SELECT * FROM outgoing_webhooks WHERE guild_id = ? AND id = ?').get(guild, webhookId);
  if (!row) throw new UserError('That outgoing webhook was not found.');
  return outgoingView(row);
}

export function updateOutgoingWebhook(guildId, id, patch = {}) {
  const guild = cleanGuildId(guildId);
  const webhookId = requireRowId(id, 'Pick an outgoing webhook to update.');
  const row = sql('SELECT * FROM outgoing_webhooks WHERE guild_id = ? AND id = ?').get(guild, webhookId);
  if (!row) throw new UserError('That outgoing webhook was not found.');

  const next = {
    name: row.name,
    url: row.url,
    events: row.events,
    secret: row.secret,
    enabled: row.enabled,
  };

  if (patch.name !== undefined) next.name = cleanName(patch.name, row.name);
  if (patch.url !== undefined) next.url = cleanOutgoingUrl(patch.url);
  if (patch.events !== undefined) next.events = JSON.stringify(cleanEvents(patch.events));
  if (patch.enabled !== undefined) next.enabled = patch.enabled ? 1 : 0;
  if (patch.secret !== undefined) {
    // null or '' clears the secret; a new string replaces it (encrypted again).
    next.secret = encryptSecret(cleanSecret(patch.secret).value);
  }

  sql(
    'UPDATE outgoing_webhooks SET name = ?, url = ?, events = ?, secret = ?, enabled = ?, updated_at = ? WHERE id = ?',
  ).run(next.name, next.url, next.events, next.secret, next.enabled, Date.now(), webhookId);

  return outgoingView(sql('SELECT * FROM outgoing_webhooks WHERE id = ?').get(webhookId));
}

export function deleteOutgoingWebhook(guildId, id) {
  const guild = cleanGuildId(guildId);
  const webhookId = requireRowId(id, 'Pick an outgoing webhook to delete.');
  const row = sql('SELECT id FROM outgoing_webhooks WHERE guild_id = ? AND id = ?').get(guild, webhookId);
  if (!row) throw new UserError('That outgoing webhook was not found.');
  sql('DELETE FROM outgoing_webhooks WHERE guild_id = ? AND id = ?').run(guild, webhookId);
  return { deleted: true, id: webhookId };
}

function signBody(secret, rawBody) {
  return `sha256=${createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
}

function deliveryPayload(event, deliveryId) {
  return {
    delivery: deliveryId,
    event: event?.type ?? 'unknown',
    guildId: event?.guildId ?? null,
    id: Number(event?.id) || 0,
    actorId: event?.actorId ?? null,
    targetId: event?.targetId ?? null,
    summary: event?.summary ?? '',
    data: event?.data ?? {},
    createdAt: Number(event?.createdAt) || Date.now(),
    sentAt: Date.now(),
    source: 'melon',
  };
}

function recordAttempt(row, { ok, status, error }) {
  const now = Date.now();
  if (ok) {
    sql('UPDATE outgoing_webhooks SET failures = 0, last_status = ?, last_attempt_at = ? WHERE id = ?').run(
      status ?? null,
      now,
      row.id,
    );
    return;
  }
  sql(
    'UPDATE outgoing_webhooks SET failures = failures + 1, last_status = ?, last_attempt_at = ? WHERE id = ?',
  ).run(status ?? null, now, row.id);
}

// Signs and POSTs one payload. Retries on a 5xx answer or a network error only: a 4xx is a
// permanent answer from the receiver, so sending it again would be noise. The row's last status,
// last attempt and failure count are updated either way.
async function deliverOne(row, event, options = {}) {
  const attempts = Math.max(1, Math.min(MAX_ATTEMPTS, Number(options.attempts) || MAX_ATTEMPTS));
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DELIVERY_TIMEOUT_MS;
  const backoff = options.backoffMs === 0 ? 0 : Number(options.backoffMs) > 0 ? Number(options.backoffMs) : null;
  const doFetch = options.fetchImpl ?? requireFetch();

  let secret = null;
  try {
    secret = row.secret ? decryptSecret(row.secret) : null;
  } catch (error) {
    recordAttempt(row, { ok: false, status: null, error: error.message });
    return { webhookId: Number(row.id), ok: false, status: null, attempts: 0, error: error.message };
  }

  const deliveryId = randomUUID();
  const payload = deliveryPayload(event, deliveryId);
  const rawBody = safeJson(payload);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'user-agent': 'Melon-Webhooks/1.0',
    'x-melon-event': String(payload.event).slice(0, 100),
    'x-melon-delivery': deliveryId,
    'x-melon-guild': String(payload.guildId ?? ''),
  };
  if (secret) headers['x-melon-signature'] = signBody(secret, rawBody);

  let lastStatus = null;
  let lastError = null;
  let used = 0;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    used = attempt;
    let retry = false;
    try {
      // Resolve and check the host again: the guard at save time cannot stop DNS rebinding.
      await assertSafeHostDns(new URL(row.url).hostname);
      const response = await doFetch(row.url, {
        method: 'POST',
        headers,
        body: rawBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = response.status;
      try {
        await response.body?.cancel?.();
      } catch {
        // body already closed
      }
      if (response.status >= 200 && response.status < 300) {
        recordAttempt(row, { ok: true, status: lastStatus, error: null });
        return {
          webhookId: Number(row.id),
          ok: true,
          status: lastStatus,
          attempts: used,
          deliveryId,
          signed: Boolean(secret),
          error: null,
        };
      }
      lastError = `The receiver answered HTTP ${response.status}.`;
      retry = response.status >= 500;
    } catch (error) {
      lastStatus = null;
      lastError = error?.message ?? String(error);
      retry = true; // network error, timeout or blocked host
    }
    if (!retry || attempt >= attempts) break;
    const wait = backoff ?? DELIVERY_BACKOFF_MS[Math.min(attempt - 1, DELIVERY_BACKOFF_MS.length - 1)];
    await sleep(wait);
  }

  recordAttempt(row, { ok: false, status: lastStatus, error: lastError });
  return {
    webhookId: Number(row.id),
    ok: false,
    status: lastStatus,
    attempts: used,
    deliveryId,
    signed: Boolean(secret),
    error: lastError,
  };
}

function subscribedTo(row, type) {
  const events = parseJsonArray(row.events);
  return events.includes('*') || events.includes(type);
}

// Delivers one bus event to every enabled webhook of its guild that listens to its type.
// Awaited by tests and by testOutgoingWebhook(); startWebhookGateway() calls it detached.
export async function deliverOutgoingEvent(event, options = {}) {
  const guildId = typeof event?.guildId === 'string' || typeof event?.guildId === 'number' ? String(event.guildId) : '';
  if (!guildId || !event?.type) return { delivered: 0, failed: 0, results: [] };

  const rows = sql('SELECT * FROM outgoing_webhooks WHERE guild_id = ? AND enabled = 1').all(guildId);
  const targets = rows.filter((row) => subscribedTo(row, event.type));
  if (!targets.length) return { delivered: 0, failed: 0, results: [] };

  const results = await Promise.all(targets.map((row) => deliverOne(row, event, options)));
  return {
    delivered: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
    results,
  };
}

// Sends a marked test payload through one webhook, so an operator can see the real answer.
export async function testOutgoingWebhook(guildId, id, options = {}) {
  const guild = cleanGuildId(guildId);
  const webhookId = requireRowId(id, 'Pick an outgoing webhook to test.');
  const row = sql('SELECT * FROM outgoing_webhooks WHERE guild_id = ? AND id = ?').get(guild, webhookId);
  if (!row) throw new UserError('That outgoing webhook was not found.');

  const result = await deliverOne(
    row,
    {
      id: 0,
      type: 'webhook.test',
      guildId: guild,
      actorId: null,
      targetId: null,
      summary: 'Test delivery from Melon',
      data: { test: true },
      createdAt: Date.now(),
    },
    options,
  );
  return { ...result, testedAt: Date.now() };
}

// ---------------------------------------------------------------------------------------------
// Gateway

let unsubscribe = null;

// Subscribes the outgoing side to every domain event once. Returns a stop function; calling it, or
// calling this again, is safe.
export function startWebhookGateway() {
  if (unsubscribe) return stopWebhookGateway;
  unsubscribe = onEvent('*', (event) => {
    deliverOutgoingEvent(event).catch((error) => warn(`delivery for ${event?.type}`, error));
  });
  return stopWebhookGateway;
}

export function stopWebhookGateway() {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
}

// For tests and for the dashboard: whether the gateway is listening.
export function webhookGatewayStatus() {
  return { running: Boolean(unsubscribe) };
}

// Re-exported so callers can show an allow-list entry exactly as it is stored.
export { ipAllowed, signBody };
export const INCOMING_LIMITS = Object.freeze({
  perWindow: INCOMING_MAX_PER_WINDOW,
  windowMs: INCOMING_WINDOW_MS,
  maxBodyBytes: MAX_BODY_BYTES,
  maxPerGuild: MAX_INCOMING_PER_GUILD,
});
export const OUTGOING_LIMITS = Object.freeze({
  maxAttempts: MAX_ATTEMPTS,
  timeoutMs: DELIVERY_TIMEOUT_MS,
  maxPerGuild: MAX_OUTGOING_PER_GUILD,
});
