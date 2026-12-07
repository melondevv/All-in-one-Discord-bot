// Security guards for Melon v1.5.0: the secret leak guard, the tamper-evident audit hash chain and
// the dashboard session manager.
//
// Three small guards share one module because they answer the same question — "did somebody do
// something the owner has to know about?" — and because each one stays useful on its own.
//
// Rules that hold everywhere in this file:
//   * A detected secret is described by kind, label and a redacted preview. The raw value never
//     leaves `detectSecrets`: it is not returned, not logged, not stored and not sent to Discord.
//   * The hash chain stores the exact canonical JSON string it hashed, so a later edit to a stored
//     payload breaks verification instead of slipping through a re-parse.
//   * A dashboard session is addressed by the SHA-256 of its cookie token. The token itself is
//     never stored here and never returned by any function in this module.
import { createHash } from 'node:crypto';
import { Events } from 'discord.js';
import { db, kv, sql } from './db.js';
import { emitEvent } from './event-bus.js';
import { embed, theme } from './theme.js';
import { ID_RE, UserError, truncate } from './util.js';

// ---------------------------------------------------------------------------------------------
// Schema
//
// Both platform tables normally arrive with migrations v5 and v6. They are repeated here with the
// same columns and IF NOT EXISTS, so this module also works when it is imported on its own (the
// update preview, a check script, a test) without changing the schema anyone else reads.

function ensureTables() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hash_chain (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'audit',
        sequence INTEGER NOT NULL,
        prev_hash TEXT,
        hash TEXT NOT NULL,
        payload TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        UNIQUE (guild_id, scope, sequence)
      );
      CREATE INDEX IF NOT EXISTS idx_hash_chain_lookup ON hash_chain (guild_id, scope, sequence DESC);
      CREATE INDEX IF NOT EXISTS idx_hash_chain_time ON hash_chain (guild_id, created_at);

      CREATE TABLE IF NOT EXISTS dashboard_sessions_meta (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        guild_id TEXT,
        ip_hash TEXT,
        user_agent TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_dashboard_sessions_user ON dashboard_sessions_meta (user_id, id);
      CREATE INDEX IF NOT EXISTS idx_dashboard_sessions_expiry ON dashboard_sessions_meta (expires_at);
    `);
  } catch (error) {
    console.warn(`[security-guards] could not create its tables: ${error?.message ?? error}`);
  }
}

ensureTables();

// ---------------------------------------------------------------------------------------------
// Shared helpers

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function requiredId(value, what) {
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!text || text.length > 100) throw new UserError(`${what} is needed.`);
  return text;
}

function parseJson(text, fallback) {
  if (typeof text !== 'string' || text === '') return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

// Nested writes share one transaction; a failure rolls the whole group back. A call made while a
// caller already holds a transaction joins it instead of opening a second one.
let transactionDepth = 0;

function inTransaction(fn) {
  if (transactionDepth > 0) return fn();
  transactionDepth = 1;
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    // A transaction is already open on this connection (another module's write). The write runs
    // inside it, and the UNIQUE (guild_id, scope, sequence) constraint still rejects a duplicate.
    if (!/within a transaction/i.test(String(error?.message ?? ''))) {
      transactionDepth = 0;
      throw error;
    }
    try {
      return fn();
    } finally {
      transactionDepth = 0;
    }
  }
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // the transaction was already gone
    }
    throw error;
  } finally {
    transactionDepth = 0;
  }
}

// ---------------------------------------------------------------------------------------------
// Secret leak guard (#44): configuration

const CONFIG_PREFIX = 'secretguard:config:';
const MAX_EXEMPT_CHANNELS = 100;

const DEFAULT_SECRET_GUARD_CONFIG = Object.freeze({
  enabled: true,
  deleteMessage: true,
  notifyAuthor: true,
  logChannelId: null,
  exemptChannelIds: [],
});

const CONFIG_KEYS = new Set(Object.keys(DEFAULT_SECRET_GUARD_CONFIG));

const configKey = (guildId) => `${CONFIG_PREFIX}${requiredId(guildId, 'A server ID')}`;

function booleanSetting(value, fallback) {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

function channelIdOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  return ID_RE.test(text) ? text : null;
}

function channelIdList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    const text = String(entry ?? '').trim();
    if (ID_RE.test(text) && !out.includes(text)) out.push(text);
    if (out.length >= MAX_EXEMPT_CHANNELS) break;
  }
  return out;
}

function normalizeSecretGuardConfig(raw) {
  const source = isPlainObject(raw) ? raw : {};
  return {
    enabled: booleanSetting(source.enabled, DEFAULT_SECRET_GUARD_CONFIG.enabled),
    deleteMessage: booleanSetting(source.deleteMessage, DEFAULT_SECRET_GUARD_CONFIG.deleteMessage),
    notifyAuthor: booleanSetting(source.notifyAuthor, DEFAULT_SECRET_GUARD_CONFIG.notifyAuthor),
    logChannelId: channelIdOrNull(source.logChannelId),
    exemptChannelIds: channelIdList(source.exemptChannelIds),
  };
}

// The stored settings merged over the defaults, always in the documented shape. A read without a
// server answers the defaults rather than throwing, so a caller can check "is this on?" first.
export function getSecretGuardConfig(guildId) {
  if (!guildId) return normalizeSecretGuardConfig(null);
  return normalizeSecretGuardConfig(kv.get(configKey(guildId)));
}

// Saves only the keys in `patch` and returns the complete, stored configuration. Values are
// checked here rather than trusted, because the dashboard posts JSON straight into this function.
export function saveSecretGuardConfig(guildId, patch) {
  const key = configKey(guildId);
  if (!isPlainObject(patch)) throw new UserError('Send the secret guard settings as an object.');

  const unknown = Object.keys(patch).filter((name) => !CONFIG_KEYS.has(name));
  if (unknown.length) throw new UserError(`Unknown secret guard setting: ${unknown.join(', ')}.`);

  const current = getSecretGuardConfig(guildId);
  const next = { ...current };

  for (const name of ['enabled', 'deleteMessage', 'notifyAuthor']) {
    if (!Object.hasOwn(patch, name)) continue;
    const value = patch[name];
    const normalized = booleanSetting(value, null);
    if (normalized === null) throw new UserError(`The "${name}" setting must be on or off.`);
    next[name] = normalized;
  }

  if (Object.hasOwn(patch, 'logChannelId')) {
    const value = patch.logChannelId;
    if (value === null || value === undefined || value === '') {
      next.logChannelId = null;
    } else {
      const text = String(value).trim();
      if (!ID_RE.test(text)) throw new UserError('The log channel must be a channel ID, or empty for none.');
      next.logChannelId = text;
    }
  }

  if (Object.hasOwn(patch, 'exemptChannelIds')) {
    if (!Array.isArray(patch.exemptChannelIds)) {
      throw new UserError('The exempt channels must be a list of channel IDs.');
    }
    const text = patch.exemptChannelIds.map((entry) => String(entry ?? '').trim());
    const invalid = text.find((entry) => !ID_RE.test(entry));
    if (invalid !== undefined) throw new UserError(`"${invalid}" is not a channel ID.`);
    if (text.length > MAX_EXEMPT_CHANNELS) {
      throw new UserError(`At most ${MAX_EXEMPT_CHANNELS} channels can be exempt.`);
    }
    next.exemptChannelIds = channelIdList(text);
  }

  kv.set(key, next);
  return next;
}

// ---------------------------------------------------------------------------------------------
// Secret leak guard (#44): detection
//
// One fixed list, in confidence order. A later, broader pattern never re-reports a span that a
// sharper pattern already claimed, so `DISCORD_TOKEN=MTIz…` is reported once, as a bot token.

const MAX_SCANNED_CHARS = 20_000;
const MAX_FINDINGS = 25;

// `NAME=value` and `NAME: value` lines, the shape of a pasted .env file. The value charset keeps
// quotes, spaces and template syntax out, so a documented `<your token>` never matches.
const ENV_ASSIGNMENT_RE = /(?:^|[\s;&|"'`])([A-Z][A-Z0-9_]{2,40})\s*[=:]\s*["']?([A-Za-z0-9._~+/=-]{16,})/g;

// Only names that say what they hold: a plain `DISCORD_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `API_KEY`.
const SECRET_NAME_RE = /(?:^|_)(?:TOKEN|SECRET|APIKEY|API_KEY|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIALS?|ACCESS_KEY|AUTH_KEY)(?:_|$)/;

// A pasted example must not be treated as a real credential: it would train people to ignore us.
const PLACEHOLDER_RE = /^(?:your|my|example|sample|placeholder|changeme|replace|redacted|xxx|todo|dummy|fake|insert)/i;

const DETECTORS = Object.freeze([
  {
    kind: 'discord_webhook_url',
    label: 'Discord webhook URL',
    re: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/g,
  },
  {
    kind: 'discord_bot_token',
    label: 'Discord bot token',
    re: /[MN][A-Za-z\d]{23,28}\.[\w-]{6}\.[\w-]{27,}/g,
  },
  {
    kind: 'github_token',
    label: 'GitHub access token',
    re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  },
  {
    kind: 'aws_access_key_id',
    label: 'AWS access key ID',
    re: /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])/g,
  },
  {
    kind: 'stripe_secret_key',
    label: 'Stripe secret key',
    re: /(?<![A-Za-z0-9])sk_(?:live|test)_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g,
  },
  {
    kind: 'pem_private_key',
    label: 'PEM private key',
    re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
  },
  {
    kind: 'bearer_token',
    label: 'Bearer token',
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
  },
  {
    kind: 'env_secret',
    label: 'Credential in an environment line',
    re: ENV_ASSIGNMENT_RE,
  },
]);

// What a finding may say about the value: its kind, its length and how the secret is masked. No
// character of the secret itself is ever included.
function redactedPreview(kind, length) {
  if (kind === 'pem_private_key') return `-----BEGIN PRIVATE KEY----- (${length} characters, key body hidden)`;
  if (kind === 'discord_webhook_url') {
    return `https://discord.com/api/webhooks/…/… (${length} characters, id and token hidden)`;
  }
  return `•••••••• (${length} characters)`;
}

function looksLikePlaceholder(value) {
  if (PLACEHOLDER_RE.test(value)) return true;
  // A single repeated character is filler, not a credential.
  return /^(.)\1+$/.test(value);
}

// Scans `text` and returns one entry per detected credential, in the order they appear.
// Every entry is `{ kind, label, redactedPreview }`; the raw value never leaves this function.
export function detectSecrets(text) {
  const source = typeof text === 'string' ? text : '';
  if (source === '') return [];

  const scan = source.length > MAX_SCANNED_CHARS ? source.slice(0, MAX_SCANNED_CHARS) : source;
  const spans = [];

  for (const detector of DETECTORS) {
    if (spans.length >= MAX_FINDINGS) break;
    detector.re.lastIndex = 0;
    for (const match of scan.matchAll(detector.re)) {
      if (spans.length >= MAX_FINDINGS) break;
      const start = match.index ?? 0;
      const end = start + match[0].length;

      // Already claimed by a sharper pattern.
      if (spans.some((span) => start < span.end && end > span.start)) continue;

      let length = match[0].length;
      if (detector.kind === 'env_secret') {
        const [, name, value] = match;
        if (!SECRET_NAME_RE.test(name) || looksLikePlaceholder(value)) continue;
        length = value.length;
      }
      if (detector.kind === 'bearer_token') {
        const value = match[0].replace(/^Bearer\s+/, '');
        if (looksLikePlaceholder(value)) continue;
        length = value.length;
      }

      spans.push({ kind: detector.kind, label: detector.label, start, end, length });
    }
  }

  spans.sort((a, b) => a.start - b.start);
  return spans.slice(0, MAX_FINDINGS).map(({ kind, label, length }) => ({
    kind,
    label,
    redactedPreview: redactedPreview(kind, length),
  }));
}

// ---------------------------------------------------------------------------------------------
// Secret leak guard (#44): listener

const HANDLED_MEMORY = 1_000;

function isExemptChannel(config, message) {
  if (!config.exemptChannelIds.length) return false;
  const ids = [message.channelId, message.channel?.id, message.channel?.parentId].filter(Boolean).map(String);
  return ids.some((id) => config.exemptChannelIds.includes(id));
}

function uniqueLabels(findings) {
  const labels = [];
  for (const finding of findings) if (!labels.includes(finding.label)) labels.push(finding.label);
  return labels;
}

function warningEmbed(t, findings, { channelName, author, deleted }) {
  const labels = uniqueLabels(findings);
  return embed(t, {
    tone: 'error',
    title: 'Secret removed from this server',
    text: deleted
      ? `A message in ${channelName} contained a credential, so I deleted it.`
      : `A message in ${channelName} contained a credential, but I could not delete it. Remove it by hand.`,
    fields: [
      { name: 'Detected', value: truncate(labels.join('\n'), 1024), inline: false },
      { name: 'Posted by', value: truncate(author, 1024), inline: true },
      { name: 'What to do', value: 'Treat the credential as leaked: revoke it and issue a new one.', inline: true },
    ],
    footer: true,
  }).setTimestamp();
}

function rotationNotice(t, guildName, channelName, labels, deleted) {
  return embed(t, {
    tone: 'warning',
    title: 'Your message was removed',
    text: [
      `Your message in **${guildName}** (${channelName}) contained ${labels.join(' and ')}.`,
      deleted
        ? 'I deleted it so the credential could not be copied.'
        : 'I could not delete it, so please remove it yourself.',
      '',
      'Assume it is leaked: revoke it where it was issued and create a new one. Anyone who saw the message may already have saved it.',
    ].join('\n'),
    footer: true,
  });
}

// Wires the guard to a Discord client. Returns a function that removes the listeners again.
export function registerSecretLeakGuard(client) {
  if (!client || typeof client.on !== 'function') {
    throw new TypeError('registerSecretLeakGuard needs a Discord client.');
  }

  // messageId -> signature of the findings already acted on, so editing a message back and forth
  // does not DM the author or post a log entry twice.
  const handled = new Map();
  const signature = (findings) => findings.map((finding) => finding.kind).join(',');
  const remember = (messageId, sign) => {
    if (handled.size >= HANDLED_MEMORY) handled.delete(handled.keys().next().value);
    handled.set(messageId, sign);
  };

  const examine = async (message, { edited = false } = {}) => {
    if (!message || message.system) return null;
    if (typeof message.content !== 'string' || message.content === '') return null;

    const guildId = message.guildId ?? message.guild?.id;
    if (!guildId) return null; // per-server settings only; direct messages have none
    if (message.author?.id && message.author.id === client.user?.id) return null;

    const config = getSecretGuardConfig(guildId);
    if (!config.enabled || isExemptChannel(config, message)) return null;

    const findings = detectSecrets(message.content);
    if (!findings.length) return null;

    const sign = signature(findings);
    if (handled.get(message.id) === sign) return null;
    remember(message.id, sign);

    const guild = message.guild ?? client.guilds?.cache?.get(guildId) ?? null;
    const t = theme(guildId);
    const channelName = message.channel?.name ? `#${message.channel.name}` : 'a channel';
    const authorName = message.author?.username ?? 'A member';

    let deleted = false;
    if (config.deleteMessage && message.deletable !== false) {
      try {
        await message.delete();
        deleted = true;
      } catch (error) {
        console.warn(`[secretguard] could not delete ${message.id} in ${guildId}: ${error?.message ?? error}`);
      }
    }

    let notified = false;
    if (config.notifyAuthor && message.author?.send) {
      try {
        await message.author.send({
          embeds: [rotationNotice(t, guild?.name ?? 'the server', channelName, uniqueLabels(findings), deleted)],
        });
        notified = true;
      } catch {
        // Closed DMs are normal: the log entry still tells the staff.
      }
    }

    if (config.logChannelId && guild) {
      try {
        const channel = guild.channels?.cache?.get(config.logChannelId)
          ?? (await guild.channels?.fetch?.(config.logChannelId).catch(() => null));
        await channel?.send({
          embeds: [
            warningEmbed(t, findings, {
              channelName,
              author: `${authorName} (${message.author?.id ?? 'unknown'})`,
              deleted,
            }),
          ],
        });
      } catch (error) {
        console.warn(`[secretguard] could not post to the log channel of ${guildId}: ${error?.message ?? error}`);
      }
    }

    try {
      emitEvent('security.secret_leak', {
        guildId,
        actorId: message.author?.id ?? null,
        actorName: authorName,
        targetId: message.channelId ?? null,
        summary: `${authorName} posted a secret in ${channelName}; ${deleted ? 'the message was removed' : 'the message was kept'}`,
        data: {
          channelId: message.channelId ?? null,
          messageId: message.id,
          kinds: findings.map((finding) => finding.kind),
          labels: uniqueLabels(findings),
          count: findings.length,
          deleted,
          notified,
          edited,
        },
      });
    } catch (error) {
      console.warn(`[secretguard] could not record the event: ${error?.message ?? error}`);
    }

    return { findings, deleted, notified };
  };

  const run = (message, options) => {
    examine(message, options).catch((error) => console.warn(`[secretguard] ${error?.message ?? error}`));
  };

  const onMessage = (message) => run(message, { edited: false });
  const onMessageUpdate = (before, after) => {
    const message = after ?? before;
    // An edit to an uncached message arrives as a partial with no content until it is fetched.
    if (message?.partial && typeof message.fetch === 'function') {
      try {
        message
          .fetch()
          .then((full) => run(full, { edited: true }))
          .catch(() => {});
      } catch {
        // A partial that cannot be fetched is left alone; the edit event carries no content.
      }
      return;
    }
    if (before?.content !== undefined && before.content === message?.content) return;
    run(message, { edited: true });
  };

  client.on(Events.MessageCreate, onMessage);
  client.on(Events.MessageUpdate, onMessageUpdate);

  return () => {
    client.removeListener?.(Events.MessageCreate, onMessage);
    client.removeListener?.(Events.MessageUpdate, onMessageUpdate);
    handled.clear();
  };
}

// ---------------------------------------------------------------------------------------------
// Tamper-evident audit hash chain (#47)
//
// Each entry hashes its own content together with the hash before it, so changing any stored row
// changes every hash after it. `verifyHashChain` is the only thing that decides whether a chain is
// intact: it recomputes every hash from stored values and checks every link.

const GENESIS = 'GENESIS';
const MAX_CANONICAL_DEPTH = 12;
const MAX_CHAIN_LIMIT = 200;
const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,40}$/;

const DEFAULT_SCOPE = 'audit';

function normalizeScope(scope) {
  const text = typeof scope === 'string' && scope.trim() !== '' ? scope.trim() : DEFAULT_SCOPE;
  if (!SCOPE_RE.test(text)) throw new UserError('A chain scope may only use letters, digits, _ . : and -.');
  return text;
}

// JSON with sorted keys and no whitespace: same object, same bytes, same hash, on every machine.
// Values that JSON would drop (undefined, functions) are dropped here too, so the hash is stable.
export function canonicalJson(value, depth = 0, seen = new Set()) {
  if (depth > MAX_CANONICAL_DEPTH) throw new UserError('That audit record is nested too deeply to hash.');
  if (value === null || value === undefined) return 'null';

  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'bigint') return JSON.stringify(value.toString());
  if (type !== 'object') return 'null';

  // A Date follows JSON: an ISO string, not the empty object JSON.stringify would also produce.
  if (value instanceof Date) return JSON.stringify(Number.isNaN(value.getTime()) ? null : value.toISOString());

  if (seen.has(value)) throw new UserError('That audit record contains a loop, so it cannot be hashed.');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = Array.from(value, (item) => canonicalJson(item, depth + 1, seen));
      return `[${items.join(',')}]`;
    }
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined && typeof value[key] !== 'function' && typeof value[key] !== 'symbol')
      .sort();
    const pairs = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1, seen)}`);
    return `{${pairs.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

// SHA-256(guildId | scope | sequence | prevHash | canonicalJson(payload) | createdAt)
function chainHash({ guildId, scope, sequence, prevHash, payloadJson, createdAt }) {
  return createHash('sha256')
    .update(`${guildId}|${scope}|${sequence}|${prevHash}|${payloadJson}|${createdAt}`, 'utf8')
    .digest('hex');
}

const chainEntry = (row) => ({
  id: Number(row.id),
  guildId: row.guild_id,
  scope: row.scope,
  sequence: Number(row.sequence),
  prevHash: row.prev_hash ?? GENESIS,
  hash: row.hash,
  payload: parseJson(row.payload, null),
  createdAt: Number(row.created_at),
});

// Adds one entry and returns it. The read of the previous hash and the insert share a transaction,
// so two writers can never claim the same sequence number.
export function appendHashChainEntry(guildId, scope, payload) {
  const guild = requiredId(guildId, 'A server ID');
  const chainScope = normalizeScope(scope);
  const payloadJson = canonicalJson(payload ?? {});
  const createdAt = Date.now();

  return inTransaction(() => {
    const previous = sql(
      'SELECT sequence, hash FROM hash_chain WHERE guild_id = ? AND scope = ? ORDER BY sequence DESC LIMIT 1',
    ).get(guild, chainScope);

    const sequence = Number(previous?.sequence ?? 0) + 1;
    const prevHash = previous?.hash ? String(previous.hash) : GENESIS;
    const hash = chainHash({ guildId: guild, scope: chainScope, sequence, prevHash, payloadJson, createdAt });

    const result = sql(
      `INSERT INTO hash_chain (guild_id, scope, sequence, prev_hash, hash, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(guild, chainScope, sequence, prevHash, hash, payloadJson, createdAt);

    return {
      id: Number(result.lastInsertRowid),
      guildId: guild,
      scope: chainScope,
      sequence,
      prevHash,
      hash,
      payload: parseJson(payloadJson, {}),
      createdAt,
    };
  });
}

// Walks the whole chain in sequence order and recomputes it. The stored payload text is hashed as
// it stands, so an edit that still parses as JSON is still a broken entry.
export function verifyHashChain(guildId, scope = DEFAULT_SCOPE) {
  const guild = requiredId(guildId, 'A server ID');
  const chainScope = normalizeScope(scope);

  const rows = sql(
    `SELECT id, guild_id, scope, sequence, prev_hash, hash, payload, created_at
       FROM hash_chain WHERE guild_id = ? AND scope = ? ORDER BY sequence ASC`,
  ).all(guild, chainScope);

  let expectedSequence = 1;
  let previousHash = GENESIS;
  let verifiedEntries = 0;
  let brokenAtSequence = null;
  let reason = null;

  for (const row of rows) {
    const sequence = Number(row.sequence);

    if (sequence !== expectedSequence) {
      brokenAtSequence = sequence;
      reason = `Entry ${sequence} is out of place; entry ${expectedSequence} is missing.`;
      break;
    }

    const storedPrev = row.prev_hash ?? GENESIS;
    if (storedPrev !== previousHash) {
      brokenAtSequence = sequence;
      reason = `Entry ${sequence} does not link to the entry before it.`;
      break;
    }

    const expectedHash = chainHash({
      guildId: row.guild_id,
      scope: row.scope,
      sequence,
      prevHash: storedPrev,
      payloadJson: row.payload,
      createdAt: Number(row.created_at),
    });
    if (expectedHash !== row.hash) {
      brokenAtSequence = sequence;
      reason = `Entry ${sequence} was changed after it was written.`;
      break;
    }

    verifiedEntries += 1;
    previousHash = String(row.hash);
    expectedSequence += 1;
  }

  const valid = reason === null;
  return {
    valid,
    totalEntries: rows.length,
    verifiedEntries,
    brokenAtSequence: valid ? null : brokenAtSequence,
    reason,
    // The newest trustworthy hash: the tip when the chain is intact, otherwise the last entry that
    // still verified (null when the very first entry is already broken).
    latestHash: valid ? (rows.at(-1)?.hash ?? null) : (verifiedEntries > 0 ? previousHash : null),
  };
}

// Newest first, for the dashboard. Payloads are returned parsed, next to the hash that covers them.
export function listHashChainEntries(guildId, { scope = DEFAULT_SCOPE, limit = 50, offset = 0 } = {}) {
  const guild = requiredId(guildId, 'A server ID');
  const chainScope = normalizeScope(scope);

  const safeLimit = Math.max(
    1,
    Math.min(MAX_CHAIN_LIMIT, Number.isInteger(limit) ? limit : Number.parseInt(limit, 10) || 50),
  );
  const safeOffset = Math.max(0, Number.isInteger(offset) ? offset : Number.parseInt(offset, 10) || 0);

  const total = Number(
    sql('SELECT COUNT(*) AS count FROM hash_chain WHERE guild_id = ? AND scope = ?').get(guild, chainScope)?.count ?? 0,
  );
  const rows = sql(
    `SELECT id, guild_id, scope, sequence, prev_hash, hash, payload, created_at
       FROM hash_chain WHERE guild_id = ? AND scope = ? ORDER BY sequence DESC LIMIT ? OFFSET ?`,
  ).all(guild, chainScope, safeLimit, safeOffset);

  return { entries: rows.map(chainEntry), total, limit: safeLimit, offset: safeOffset };
}

// ---------------------------------------------------------------------------------------------
// Dashboard session manager (#46)
//
// `sessions` (db.js) holds id = SHA-256 of the cookie token, the user JSON and the expiry.
// `dashboard_sessions_meta` (migrations v6) adds what the owner needs to recognise a session:
// which server it was opened for, a masked IP preview and a parsed browser/OS label.

const SESSION_HASH_RE = /^[0-9a-f]{64}$/;
const MAX_SESSIONS_LISTED = 500;

function sessionHash(sessionIdHash, { required = true } = {}) {
  const text = typeof sessionIdHash === 'string' ? sessionIdHash.trim().toLowerCase() : '';
  if (text === '') {
    if (required) throw new UserError('A dashboard session handle is needed.');
    return null;
  }
  if (!SESSION_HASH_RE.test(text)) throw new UserError('That dashboard session handle is not valid.');
  return text;
}

function userIdText(userId) {
  const text = typeof userId === 'string' || typeof userId === 'number' ? String(userId).trim() : '';
  if (!text || text.length > 64) throw new UserError('A user ID is needed.');
  return text;
}

// The owner of a session is the user the session row itself names.
function sessionOwner(userJson) {
  const user = parseJson(userJson, null);
  const id = user && typeof user === 'object' ? user.id : null;
  return id === null || id === undefined ? null : String(id);
}

// Keeps the network while dropping the part that identifies one connection: an IPv4 address keeps
// three octets, an IPv6 address keeps its first two groups.
export function maskIp(ip) {
  const text = typeof ip === 'string' ? ip.trim() : '';
  if (text === '') return null;
  const bare = text.replace(/^\[/, '').replace(/\]$/, '');
  if (bare.includes(':')) {
    const groups = bare.split(':').filter((group) => group !== '');
    return `${groups.slice(0, 2).join(':')}::…`;
  }
  const octets = bare.split('.');
  if (octets.length === 4 && octets.every((octet) => /^\d{1,3}$/.test(octet))) {
    return `${octets[0]}.${octets[1]}.${octets[2]}.*`;
  }
  return 'masked';
}

// ip_hash holds a small JSON object: the hash for correlating repeat sign-ins, and the masked
// preview the dashboard shows. A bare hash written by another writer is still read correctly.
function encodeIp(ip) {
  const text = typeof ip === 'string' ? ip.trim() : '';
  if (text === '') return null;
  return JSON.stringify({
    h: createHash('sha256').update(text, 'utf8').digest('hex'),
    p: maskIp(text),
  });
}

function decodeIp(stored) {
  if (typeof stored !== 'string' || stored === '') return { hash: null, preview: null };
  if (stored.startsWith('{')) {
    const parsed = parseJson(stored, null);
    if (parsed && typeof parsed === 'object') {
      return {
        hash: typeof parsed.h === 'string' ? parsed.h : null,
        preview: typeof parsed.p === 'string' ? parsed.p : null,
      };
    }
  }
  return { hash: SESSION_HASH_RE.test(stored) ? stored : null, preview: null };
}

// Browser and operating system from a user agent string. The version number is kept because it is
// what makes an unfamiliar session recognisable; the raw string is not stored.
export function describeUserAgent(userAgent) {
  const ua = typeof userAgent === 'string' ? userAgent.slice(0, 500) : '';
  if (ua.trim() === '') return { browser: null, os: null, label: 'Unknown device' };

  const pick = (name, re) => {
    const match = ua.match(re);
    return match ? `${name} ${match[1]}` : null;
  };

  // Order matters: every Chromium browser claims Chrome, and Chrome claims Safari.
  const browser = pick('Edge', /Edg(?:A|iOS)?\/(\d+)/)
    ?? pick('Opera', /(?:OPR|Opera)\/(\d+)/)
    ?? pick('Samsung Internet', /SamsungBrowser\/(\d+)/)
    ?? pick('Firefox', /Firefox\/(\d+)/)
    ?? pick('Chrome', /(?:Chrome|Chromium)\/(\d+)/)
    ?? pick('Safari', /Version\/(\d+)[\d.]* (?:Mobile\/[\w]+ )?Safari/)
    ?? (/^(?:curl|Wget|PostmanRuntime|python-requests)\//i.test(ua) ? 'Command line' : null);

  let os = null;
  if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/Android/i.test(ua)) os = pick('Android', /Android (\d+)/) ?? 'Android';
  else if (/(?:iPhone|iPad|iPod)/i.test(ua)) os = 'iOS';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return { browser, os, label: [browser, os].filter(Boolean).join(' · ') || 'Unknown device' };
}

function splitDeviceLabel(label) {
  const text = typeof label === 'string' ? label.trim() : '';
  if (text === '' || text === 'Unknown device') return { browser: null, os: null };
  const [browser, os] = text.split(' · ');
  return { browser: browser || null, os: os || null };
}

const metaRow = (row) => {
  const ip = decodeIp(row.ip_hash);
  return {
    sessionId: row.id,
    userId: row.user_id,
    guildId: row.guild_id ?? null,
    ipPreview: ip.preview,
    device: row.user_agent || 'Unknown device',
    createdAt: Number(row.created_at),
    lastSeenAt: Number(row.last_seen_at),
    expiresAt: Number(row.expires_at),
  };
};

// Stores the metadata for one dashboard session. Called right after the session row is inserted,
// with the SHA-256 of its token (never the token).
export function recordSessionMeta(sessionIdHash, { userId, ip = null, userAgent = null, guildId = null } = {}) {
  const id = sessionHash(sessionIdHash);
  const user = userIdText(userId);

  const guild = guildId === null || guildId === undefined || guildId === '' ? null : String(guildId).trim() || null;
  if (guild !== null && !ID_RE.test(guild)) throw new UserError('The server ID for a session must be a server ID.');

  const now = Date.now();
  const session = sql('SELECT expires_at FROM sessions WHERE id = ?').get(id);
  if (!session) throw new UserError('That dashboard session is not signed in, so it has no metadata to store.');
  const expiresAt = Number(session.expires_at);
  const label = truncate(describeUserAgent(userAgent).label, 120);

  sql(
    `INSERT INTO dashboard_sessions_meta
       (id, user_id, guild_id, ip_hash, user_agent, created_at, last_seen_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(id) DO UPDATE SET
       user_id = excluded.user_id,
       guild_id = COALESCE(excluded.guild_id, dashboard_sessions_meta.guild_id),
       ip_hash = COALESCE(excluded.ip_hash, dashboard_sessions_meta.ip_hash),
       user_agent = COALESCE(excluded.user_agent, dashboard_sessions_meta.user_agent),
       last_seen_at = excluded.last_seen_at,
       expires_at = excluded.expires_at,
       revoked_at = NULL`,
  ).run(id, user, guild, encodeIp(ip), label, now, now, expiresAt);

  const row = sql('SELECT * FROM dashboard_sessions_meta WHERE id = ?').get(id);
  return metaRow(row);
}

// Marks the session as used. Returns false when no metadata row exists for it.
export function touchSessionMeta(sessionIdHash) {
  const id = sessionHash(sessionIdHash);
  const result = sql('UPDATE dashboard_sessions_meta SET last_seen_at = ? WHERE id = ?').run(Date.now(), id);
  return Number(result.changes) > 0;
}

// The sessions this user can end from the dashboard. `id` is the SHA-256 handle, which is what
// `revokeSession` takes; it is not the cookie token and cannot be used to sign in.
export function listUserSessions(userId, currentSessionIdHash = null) {
  const user = userIdText(userId);
  const current = sessionHash(currentSessionIdHash, { required: false });
  const now = Date.now();

  const rows = sql(
    `SELECT s.id, s.user, s.expires_at,
            m.user_id AS meta_user_id, m.guild_id, m.ip_hash, m.user_agent,
            m.created_at AS meta_created_at, m.last_seen_at, m.revoked_at
       FROM sessions s
       LEFT JOIN dashboard_sessions_meta m ON m.id = s.id
      WHERE s.expires_at > ?
      ORDER BY s.expires_at DESC
      LIMIT ?`,
  ).all(now, MAX_SESSIONS_LISTED);

  const sessions = [];
  for (const row of rows) {
    // The session row names its owner; the metadata row is only a fallback for a session that
    // predates it.
    const owner = sessionOwner(row.user) ?? row.meta_user_id ?? null;
    if (owner !== user) continue;
    if (row.revoked_at !== null && row.revoked_at !== undefined) continue;

    const ip = decodeIp(row.ip_hash);
    const device = row.user_agent
      ? splitDeviceLabel(row.user_agent)
      : { browser: null, os: null };

    sessions.push({
      id: row.id,
      current: current !== null && row.id === current,
      guildId: row.guild_id ?? null,
      ipPreview: ip.preview,
      device: row.user_agent || 'Unknown device',
      browser: device.browser,
      os: device.os,
      createdAt: Number(row.meta_created_at) || null,
      lastSeenAt: Number(row.last_seen_at) || null,
      expiresAt: Number(row.expires_at),
    });
  }

  sessions.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
  return sessions;
}

// Ends one session. The ownership check is the point: a handle alone never ends somebody else's
// session, and the error says nothing about who owns it.
export function revokeSession(userId, sessionIdHash) {
  const user = userIdText(userId);
  const id = sessionHash(sessionIdHash);

  const row = sql(
    `SELECT s.id, s.user, m.user_id AS meta_user_id
       FROM sessions s
       LEFT JOIN dashboard_sessions_meta m ON m.id = s.id
      WHERE s.id = ?`,
  ).get(id);

  if (!row) {
    // No live session, but a metadata row may be left over from an earlier sign-out.
    const meta = sql('SELECT user_id FROM dashboard_sessions_meta WHERE id = ?').get(id);
    if (!meta) return false;
    if (String(meta.user_id) !== user) throw new UserError('That session does not belong to this user.');
    inTransaction(() => sql('DELETE FROM dashboard_sessions_meta WHERE id = ?').run(id));
    return false;
  }

  const owner = sessionOwner(row.user) ?? row.meta_user_id ?? null;
  if (owner !== user) throw new UserError('That session does not belong to this user.');

  inTransaction(() => {
    sql('DELETE FROM sessions WHERE id = ?').run(id);
    sql('DELETE FROM dashboard_sessions_meta WHERE id = ?').run(id);
  });
  return true;
}

// Ends every other session this user has, keeping the one making the request. The current handle is
// required: without it "every other" would mean "all", which is never what a button should do.
export function revokeOtherSessions(userId, currentSessionIdHash) {
  const user = userIdText(userId);
  const current = sessionHash(currentSessionIdHash);

  const rows = sql(
    `SELECT s.id, s.user, s.expires_at, m.user_id AS meta_user_id
       FROM sessions s
       LEFT JOIN dashboard_sessions_meta m ON m.id = s.id
      WHERE s.expires_at > ?`,
  ).all(Date.now());

  const ids = [];
  for (const row of rows) {
    if (row.id === current) continue;
    const owner = sessionOwner(row.user) ?? row.meta_user_id ?? null;
    if (owner === user) ids.push(row.id);
  }

  if (ids.length) {
    inTransaction(() => {
      for (const id of ids) {
        sql('DELETE FROM sessions WHERE id = ?').run(id);
        sql('DELETE FROM dashboard_sessions_meta WHERE id = ?').run(id);
      }
    });
  }

  return { revoked: ids.length, ids };
}
