// Centralized customization store: per-scope configuration (global, guild, role, user) with a
// draft/publish workflow, version history, undo/redo, custom themes and validated import/export.
// Every table is created with IF NOT EXISTS, so importing this file twice changes nothing.
import { db, sql } from './db.js';
import { UserError } from './util.js';

export const VALID_SCOPES = ['global', 'guild', 'role', 'user'];
export const VALID_NAMESPACES = [
  'theme',
  'branding',
  'layout',
  'navigation',
  'widgets',
  'modules',
  'permissions',
  'runtime',
  'maintenance',
];

export const MAX_PAYLOAD_BYTES = 250 * 1024;
export const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;
export const MAX_THEME_BYTES = 64 * 1024;
export const MAX_CUSTOM_THEMES = 50;
export const HISTORY_LIMIT = 50;
export const BUNDLE_FORMAT = 'melon-customization';
export const BUNDLE_VERSION = 1;

const GLOBAL_SCOPE_ID = 'default';
const MAX_SCOPE_ID = 64;
const MAX_ROLE_LAYERS = 100;
const MAX_TEXT = 200;
const MAX_DEPTH = 32;
const MAX_READ_DEPTH = 64;
const MAX_NODES = 50_000;
const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BASE_PRESET_RE = /^[a-z0-9][a-z0-9 _-]{0,63}$/i;

db.exec(`
  CREATE TABLE IF NOT EXISTS customization_scopes (
    scope_type TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    namespace TEXT NOT NULL,
    published_json TEXT NOT NULL,
    draft_json TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope_type, scope_id, namespace)
  );

  CREATE TABLE IF NOT EXISTS customization_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_type TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    namespace TEXT NOT NULL,
    version INTEGER NOT NULL,
    snapshot_json TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT,
    summary TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS custom_themes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_type TEXT NOT NULL DEFAULT 'global',
    scope_id TEXT NOT NULL DEFAULT 'default',
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    base_preset TEXT NOT NULL DEFAULT 'default',
    tokens_json TEXT NOT NULL,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_customization_history_scope
    ON customization_history (scope_type, scope_id, namespace, id DESC);
  CREATE INDEX IF NOT EXISTS idx_custom_themes_scope
    ON custom_themes (scope_type, scope_id, updated_at DESC);
`);

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

// Copies JSON data without sharing references, dropping keys that could poison a prototype.
function cloneJson(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_READ_DEPTH) return null;
  if (Array.isArray(value)) return value.map((item) => cloneJson(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (BLOCKED_KEYS.has(key) || item === undefined) continue;
    out[key] = cloneJson(item, depth + 1);
  }
  return out;
}

// Parses a stored JSON column into a plain object; corrupt or non-object data reads as {}.
function parseObject(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? cloneJson(parsed) : {};
  } catch {
    return {};
  }
}

function jsonBytes(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new UserError('That data could not be read as JSON.');
  }
  return text === undefined ? 0 : Buffer.byteLength(text, 'utf8');
}

const formatBytes = (bytes) =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

// Recursively copies JSON-safe data, rejecting anything that cannot round-trip through JSON.
function cleanNode(value, label, depth, budget) {
  if (depth > MAX_DEPTH) throw new UserError(`${label} is nested too deeply.`);
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new UserError(`${label} contains a number that can't be saved.`);
    return value;
  }
  if (type === 'undefined') return undefined;
  if (type !== 'object') throw new UserError(`${label} contains a value that can't be saved.`);
  budget.left -= 1;
  if (budget.left < 0) throw new UserError(`${label} has too many entries to save.`);
  if (Array.isArray(value)) return value.map((item) => cleanNode(item, label, depth + 1, budget));
  if (!isPlainObject(value)) throw new UserError(`${label} must contain only plain JSON data.`);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (BLOCKED_KEYS.has(key) || item === undefined) continue;
    out[key] = cleanNode(item, label, depth + 1, budget);
  }
  return out;
}

function sanitizeConfig(data, label = 'Configuration', maxBytes = MAX_PAYLOAD_BYTES) {
  if (!isPlainObject(data)) throw new UserError(`${label} must be a JSON object.`);
  const clean = cleanNode(data, label, 0, { left: MAX_NODES });
  const bytes = jsonBytes(clean);
  if (bytes > maxBytes) {
    throw new UserError(`${label} is too large (${formatBytes(bytes)}, max ${formatBytes(maxBytes)}).`);
  }
  return clean;
}

// Structural comparison so key order never makes identical configs look different.
function sameJson(left, right, depth = 0) {
  if (left === right) return true;
  if (depth > MAX_READ_DEPTH) return false;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    if (left.length !== right.length) return false;
    return left.every((item, index) => sameJson(item, right[index], depth + 1));
  }
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key], depth + 1));
}

// Reports prototype-polluting keys so an import can be refused instead of silently cleaned.
function findBlockedKeys(value, path = '', found = [], depth = 0) {
  if (found.length >= 5 || value === null || typeof value !== 'object' || depth > MAX_DEPTH + 1) return found;
  for (const key of Object.getOwnPropertyNames(value)) {
    const next = path ? `${path}.${key}` : key;
    if (BLOCKED_KEYS.has(key)) {
      found.push(next);
      continue;
    }
    findBlockedKeys(value[key], next, found, depth + 1);
  }
  return found;
}

function cleanText(value, max) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

// Accepts a Discord user object, { id, name }, or a plain name, and never stores more than a ref.
function normalizeActor(actor) {
  if (typeof actor === 'string') {
    const name = actor.trim().slice(0, MAX_TEXT);
    return { id: null, name: name || null };
  }
  if (!isPlainObject(actor)) return { id: null, name: null };
  const rawId = actor.id ?? actor.userId ?? null;
  const rawName = actor.name ?? actor.username ?? actor.globalName ?? actor.tag ?? null;
  const id = rawId === null || rawId === undefined ? null : String(rawId).slice(0, MAX_SCOPE_ID);
  const name = rawName === null || rawName === undefined ? null : cleanText(rawName, MAX_TEXT) || null;
  return { id, name };
}

// The global scope is a singleton, so every global row shares the id "default".
function normalizeScope(scopeType, scopeId) {
  const type = typeof scopeType === 'string' ? scopeType.trim().toLowerCase() : '';
  if (!VALID_SCOPES.includes(type)) throw new UserError(`Unknown customization scope "${scopeType}".`);
  if (type === 'global') return { type, id: GLOBAL_SCOPE_ID };
  const id = typeof scopeId === 'string' || typeof scopeId === 'number' ? String(scopeId).trim() : '';
  if (!id) throw new UserError(`The ${type} scope needs an ID.`);
  if (id.length > MAX_SCOPE_ID) throw new UserError('That scope ID is too long.');
  return { type, id };
}

function normalizeNamespace(namespace) {
  const name = typeof namespace === 'string' ? namespace.trim().toLowerCase() : '';
  if (!VALID_NAMESPACES.includes(name)) throw new UserError(`Unknown customization namespace "${namespace}".`);
  return name;
}

function normalizeNamespaceList(namespaces) {
  if (namespaces === undefined || namespaces === null) return [...VALID_NAMESPACES];
  const list = Array.isArray(namespaces) ? namespaces : [namespaces];
  const out = [];
  for (const value of list) {
    const namespace = normalizeNamespace(value);
    if (!out.includes(namespace)) out.push(namespace);
  }
  if (!out.length) throw new UserError('Choose at least one namespace to export.');
  return out;
}

function normalizeRoleIds(roleIds) {
  if (!Array.isArray(roleIds)) return [];
  const out = [];
  for (const value of roleIds) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const id = String(value).trim();
    if (!id || id.length > MAX_SCOPE_ID || out.includes(id)) continue;
    out.push(id);
    if (out.length >= MAX_ROLE_LAYERS) break;
  }
  return out;
}

function scopeRow(scopeType, scopeId, namespace) {
  return (
    sql('SELECT * FROM customization_scopes WHERE scope_type = ? AND scope_id = ? AND namespace = ?').get(
      scopeType,
      scopeId,
      namespace,
    ) ?? null
  );
}

// Nested writes share one transaction; a failure rolls the whole group back.
let transactionDepth = 0;

function transaction(fn) {
  if (transactionDepth > 0) return fn();
  transactionDepth = 1;
  db.exec('BEGIN IMMEDIATE');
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

// Prototype-pollution-proof deep merge. Arrays and scalars replace; plain objects merge.
export function deepMerge(base, override) {
  if (!isPlainObject(override)) return override === undefined ? cloneJson(base) : cloneJson(override);
  const out = isPlainObject(base) ? cloneJson(base) : {};
  for (const [key, value] of Object.entries(override)) {
    if (BLOCKED_KEYS.has(key) || value === undefined) continue;
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : cloneJson(value);
  }
  return out;
}

export function getScopeConfig(scopeType, scopeId, namespace, { includeDraft = false } = {}) {
  const scope = normalizeScope(scopeType, scopeId);
  const ns = normalizeNamespace(namespace);
  const row = scopeRow(scope.type, scope.id, ns);
  if (!row) {
    return {
      published: {},
      draft: null,
      hasDraft: false,
      version: 0,
      updatedAt: null,
      updatedBy: null,
      exists: false,
    };
  }
  const hasDraft = Boolean(row.draft_json);
  return {
    published: parseObject(row.published_json),
    draft: includeDraft && hasDraft ? parseObject(row.draft_json) : null,
    hasDraft,
    version: Number(row.version) || 0,
    updatedAt: row.updated_at ? Number(row.updated_at) : null,
    updatedBy: row.updated_by ?? null,
    exists: true,
  };
}

// A global config may lock dot-paths (or a trailing "*") that lower scopes cannot override.
function lockedPaths(globalConfig) {
  const raw = globalConfig?._locked;
  const paths = new Set();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) paths.add(item.trim());
    }
  } else if (isPlainObject(raw)) {
    for (const [path, flag] of Object.entries(raw)) {
      if (flag && path.trim()) paths.add(path.trim());
    }
  }
  return [...paths];
}

function copyLockedStep(source, target, key, rest) {
  if (!Object.hasOwn(source, key)) return;
  if (!rest.length) {
    target[key] = cloneJson(source[key]);
    return;
  }
  const value = source[key];
  if (value === null || typeof value !== 'object') return;
  let next = target[key];
  if (next === null || typeof next !== 'object') {
    next = Array.isArray(value) ? [] : {};
    target[key] = next;
  }
  copyLockedPath(value, next, rest);
}

function copyLockedPath(source, target, segments) {
  if (!segments.length || source === null || typeof source !== 'object') return;
  if (target === null || typeof target !== 'object') return;
  const [head, ...rest] = segments;
  if (head === '*') {
    const keys = Array.isArray(source) ? source.map((_, index) => String(index)) : Object.keys(source);
    for (const key of keys) copyLockedStep(source, target, key, rest);
    return;
  }
  copyLockedStep(source, target, head, rest);
}

function withoutLock(layer) {
  if (!Object.hasOwn(layer, '_locked')) return layer;
  const copy = { ...layer };
  delete copy._locked;
  return copy;
}

function scopeLayer(scopeType, scopeId, namespace, includeDraft) {
  const config = getScopeConfig(scopeType, scopeId, namespace, { includeDraft });
  let value = cloneJson(config.published);
  if (includeDraft && config.hasDraft && config.draft) value = deepMerge(value, config.draft);
  return value;
}

// defaults -> global -> guild -> roles (in order) -> user, with global locked paths re-applied last.
export function resolveEffectiveConfig(
  namespace,
  { guildId, roleIds = [], userId, includeDraft = false, defaults = {} } = {},
) {
  const ns = normalizeNamespace(namespace);
  const layers = [scopeLayer('global', GLOBAL_SCOPE_ID, ns, includeDraft)];
  if (guildId) layers.push(scopeLayer('guild', guildId, ns, includeDraft));
  for (const roleId of normalizeRoleIds(roleIds)) layers.push(scopeLayer('role', roleId, ns, includeDraft));
  if (userId) layers.push(scopeLayer('user', userId, ns, includeDraft));

  let config = cloneJson(isPlainObject(defaults) ? defaults : {});
  for (const layer of layers) config = deepMerge(config, layer);

  const globalLayer = layers[0];
  const locks = lockedPaths(globalLayer);
  if (locks.length) {
    for (const path of locks) {
      const segments = path
        .split('.')
        .map((segment) => segment.trim())
        .filter(Boolean);
      copyLockedPath(globalLayer, config, segments);
    }
    config._locked = locks;
  } else {
    delete config._locked;
  }
  return config;
}

// Stores a draft without touching the published config or the version counter.
export function saveDraft(scopeType, scopeId, namespace, data, actor = null) {
  const scope = normalizeScope(scopeType, scopeId);
  const ns = normalizeNamespace(namespace);
  const who = normalizeActor(actor);
  const draft = sanitizeConfig(data, 'Configuration');
  const actorRef = who.id ?? who.name ?? null;
  const now = Date.now();

  return transaction(() => {
    const row = scopeRow(scope.type, scope.id, ns);
    if (row) {
      sql(
        `UPDATE customization_scopes SET draft_json = ?, updated_by = ?, updated_at = ?
         WHERE scope_type = ? AND scope_id = ? AND namespace = ?`,
      ).run(JSON.stringify(draft), actorRef, now, scope.type, scope.id, ns);
      return {
        scopeType: scope.type,
        scopeId: scope.id,
        namespace: ns,
        hasDraft: true,
        draft,
        version: Number(row.version) || 0,
        updatedAt: now,
        updatedBy: actorRef,
      };
    }
    sql(
      `INSERT INTO customization_scopes
         (scope_type, scope_id, namespace, published_json, draft_json, version, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(scope.type, scope.id, ns, '{}', JSON.stringify(draft), 0, actorRef, now);
    return {
      scopeType: scope.type,
      scopeId: scope.id,
      namespace: ns,
      hasDraft: true,
      draft,
      version: 0,
      updatedAt: now,
      updatedBy: actorRef,
    };
  });
}

export function discardDraft(scopeType, scopeId, namespace) {
  const scope = normalizeScope(scopeType, scopeId);
  const ns = normalizeNamespace(namespace);
  const result = sql(
    `UPDATE customization_scopes SET draft_json = NULL, updated_at = ?
     WHERE scope_type = ? AND scope_id = ? AND namespace = ? AND draft_json IS NOT NULL`,
  ).run(Date.now(), scope.type, scope.id, ns);
  return { scopeType: scope.type, scopeId: scope.id, namespace: ns, discarded: Number(result.changes ?? 0) > 0 };
}

function pruneHistory(scopeType, scopeId, namespace) {
  sql(
    `DELETE FROM customization_history
     WHERE scope_type = ? AND scope_id = ? AND namespace = ?
       AND id NOT IN (
         SELECT id FROM customization_history
         WHERE scope_type = ? AND scope_id = ? AND namespace = ?
         ORDER BY id DESC LIMIT ?
       )`,
  ).run(scopeType, scopeId, namespace, scopeType, scopeId, namespace, HISTORY_LIMIT);
}

// Publishes the given data (or the current draft), bumps the version, records a history snapshot
// and clears the draft. History keeps the newest HISTORY_LIMIT versions per scope and namespace.
export function publishConfig(
  scopeType,
  scopeId,
  namespace,
  { data = null, actor = null, summary = '' } = {},
) {
  const scope = normalizeScope(scopeType, scopeId);
  const ns = normalizeNamespace(namespace);
  const who = normalizeActor(actor);
  const explicit = data !== null && data !== undefined;
  const requestedSummary = cleanText(summary, MAX_TEXT) || null;

  return transaction(() => {
    const row = scopeRow(scope.type, scope.id, ns);
    const candidate = explicit
      ? sanitizeConfig(data, 'Configuration')
      : row?.draft_json
        ? parseObject(row.draft_json)
        : null;
    if (!candidate) throw new UserError(`There are no unpublished ${ns} changes to publish.`);

    const currentVersion = row ? Number(row.version) || 0 : 0;
    const version = currentVersion + 1;
    const now = Date.now();
    const actorRef = who.id ?? who.name ?? null;
    const snapshot = JSON.stringify(candidate);
    const historySummary = requestedSummary ?? `Published version ${version}`;

    sql(
      `INSERT INTO customization_scopes
         (scope_type, scope_id, namespace, published_json, draft_json, version, updated_by, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
       ON CONFLICT(scope_type, scope_id, namespace) DO UPDATE SET
         published_json = excluded.published_json,
         draft_json = NULL,
         version = excluded.version,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    ).run(scope.type, scope.id, ns, snapshot, version, actorRef, now);

    const history = sql(
      `INSERT INTO customization_history
         (scope_type, scope_id, namespace, version, snapshot_json, actor_id, actor_name, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(scope.type, scope.id, ns, version, snapshot, who.id, who.name, historySummary, now);

    pruneHistory(scope.type, scope.id, ns);

    return {
      scopeType: scope.type,
      scopeId: scope.id,
      namespace: ns,
      version,
      published: candidate,
      historyId: Number(history.lastInsertRowid),
      summary: historySummary,
      updatedAt: now,
      updatedBy: actorRef,
    };
  });
}

// Publishes an empty object, keeping the previous state reachable in history.
export function restoreDefaults(scopeType, scopeId, namespace, actor = null) {
  return publishConfig(scopeType, scopeId, namespace, {
    data: {},
    actor,
    summary: 'Reset to defaults',
  });
}

export function listHistory(scopeType, scopeId, namespace, limit = 30) {
  const scope = normalizeScope(scopeType, scopeId);
  const ns = normalizeNamespace(namespace);
  const requested = Number(limit);
  const safeLimit = Math.max(1, Math.min(HISTORY_LIMIT, Number.isFinite(requested) ? Math.floor(requested) : 30));
  const rows = sql(
    `SELECT * FROM customization_history
     WHERE scope_type = ? AND scope_id = ? AND namespace = ?
     ORDER BY id DESC LIMIT ?`,
  ).all(scope.type, scope.id, ns, safeLimit);

  return rows.map((row) => ({
    id: Number(row.id),
    version: Number(row.version) || 0,
    snapshot: parseObject(row.snapshot_json),
    actorId: row.actor_id ?? null,
    actorName: row.actor_name ?? null,
    summary: row.summary ?? '',
    createdAt: Number(row.created_at) || 0,
  }));
}

// Restores a past snapshot as a new version, so the rollback itself can be undone.
export function rollbackToHistory(scopeType, scopeId, namespace, historyId, actor = null) {
  const scope = normalizeScope(scopeType, scopeId);
  const ns = normalizeNamespace(namespace);
  const id = Number(historyId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new UserError('That version could not be found.');

  const row = sql(
    `SELECT * FROM customization_history
     WHERE id = ? AND scope_type = ? AND scope_id = ? AND namespace = ?`,
  ).get(id, scope.type, scope.id, ns);
  if (!row) throw new UserError('That version could not be found.');

  return publishConfig(scope.type, scope.id, ns, {
    data: parseObject(row.snapshot_json),
    actor,
    summary: `Rolled back to version ${Number(row.version) || 0}`,
  });
}

export function exportCustomizationBundle({ scopeType = 'global', scopeId = GLOBAL_SCOPE_ID, namespaces } = {}) {
  const scope = normalizeScope(scopeType, scopeId);
  const list = normalizeNamespaceList(namespaces);
  const entries = [];
  for (const namespace of list) {
    const config = getScopeConfig(scope.type, scope.id, namespace, { includeDraft: true });
    if (!config.exists && !config.hasDraft) continue;
    const entry = {
      namespace,
      version: config.version,
      updatedAt: config.updatedAt,
      updatedBy: config.updatedBy,
    };
    if (config.version > 0) entry.published = config.published;
    if (config.hasDraft) entry.draft = config.draft;
    entries.push(entry);
  }

  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exportedAt: Date.now(),
    scope: { type: scope.type, id: scope.id },
    entries,
  };
}

// Accepts { entries: [...] }, { namespaces: { theme: {...} } } or a bare namespace map.
function normalizeEntryShape(value) {
  if (value === undefined || value === null) return {};
  if (isPlainObject(value) && (Object.hasOwn(value, 'published') || Object.hasOwn(value, 'draft'))) {
    return { published: value.published, draft: value.draft };
  }
  return { published: value };
}

function readBundleEntries(bundle) {
  if (Array.isArray(bundle.entries)) return bundle.entries;
  if (Array.isArray(bundle.namespaces)) return bundle.namespaces;
  if (isPlainObject(bundle.namespaces)) {
    return Object.entries(bundle.namespaces).map(([namespace, value]) => ({ namespace, ...normalizeEntryShape(value) }));
  }
  return Object.entries(bundle)
    .filter(([key]) => VALID_NAMESPACES.includes(key))
    .map(([namespace, value]) => ({ namespace, ...normalizeEntryShape(value) }));
}

export function validateAndImportBundle(bundle, { scopeType, scopeId, actor = null, dryRun = false } = {}) {
  const target = normalizeScope(scopeType, scopeId);
  const who = normalizeActor(actor);

  if (!isPlainObject(bundle)) throw new UserError('Import data must be a JSON object.');
  const blocked = findBlockedKeys(bundle);
  if (blocked.length) {
    throw new UserError(`Import data contains a forbidden key (${blocked[0]}).`);
  }
  if (bundle.format !== undefined && bundle.format !== BUNDLE_FORMAT) {
    throw new UserError('Unrecognized customization export format.');
  }
  if (bundle.version !== undefined && Number(bundle.version) !== BUNDLE_VERSION) {
    throw new UserError(`Unsupported customization export version (${bundle.version}).`);
  }
  if (jsonBytes(bundle) > MAX_BUNDLE_BYTES) {
    throw new UserError(`That file is too large to import (max ${formatBytes(MAX_BUNDLE_BYTES)}).`);
  }

  if (isPlainObject(bundle.scope)) {
    const sourceType = bundle.scope.type ?? bundle.scope.scopeType;
    const sourceId = bundle.scope.id ?? bundle.scope.scopeId;
    if (sourceType !== undefined) {
      const source = normalizeScope(sourceType, sourceId);
      // Exporting from one guild (or one user) and importing into another is the point of the
      // bundle; only a different kind of scope is refused.
      if (source.type !== target.type) {
        throw new UserError('That export comes from a different kind of scope, so it cannot be imported here.');
      }
    }
  }

  const seen = new Set();
  const prepared = [];
  const issues = [];
  for (const raw of readBundleEntries(bundle)) {
    if (!isPlainObject(raw)) {
      issues.push('Every imported namespace must be an object.');
      continue;
    }
    const namespace = typeof raw.namespace === 'string' ? raw.namespace.trim().toLowerCase() : '';
    if (!VALID_NAMESPACES.includes(namespace)) {
      issues.push(`"${raw.namespace ?? ''}" is not a customization namespace.`);
      continue;
    }
    if (seen.has(namespace)) {
      issues.push(`The ${namespace} namespace appears twice.`);
      continue;
    }
    seen.add(namespace);

    const hasPublished = Object.hasOwn(raw, 'published') && raw.published !== undefined && raw.published !== null;
    const hasDraft = Object.hasOwn(raw, 'draft') && raw.draft !== undefined && raw.draft !== null;
    if (!hasPublished && !hasDraft) {
      issues.push(`The ${namespace} namespace has nothing to import.`);
      continue;
    }

    const item = { namespace };
    try {
      if (hasPublished) item.published = sanitizeConfig(raw.published, `Imported ${namespace} settings`);
      if (hasDraft) item.draft = sanitizeConfig(raw.draft, `Imported ${namespace} draft`);
    } catch (error) {
      issues.push(error instanceof UserError ? error.message : `The ${namespace} settings could not be imported.`);
      continue;
    }
    prepared.push(item);
  }

  if (issues.length) throw new UserError(issues.slice(0, 3).join(' '));
  if (!prepared.length) throw new UserError('There is nothing to import in that file.');

  const changes = prepared.map((item) => {
    const current = getScopeConfig(target.type, target.id, item.namespace, { includeDraft: true });
    const publish = item.published !== undefined && !sameJson(current.published, item.published);
    const draft =
      item.draft !== undefined &&
      (publish || !sameJson(current.hasDraft ? current.draft : {}, item.draft));
    return { namespace: item.namespace, publish, draft, changed: publish || draft, item };
  });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      scope: { type: target.type, id: target.id },
      imported: changes.filter((change) => change.changed).map((change) => change.namespace),
      skipped: changes.filter((change) => !change.changed).map((change) => change.namespace),
      changes: changes.map(({ namespace, publish, draft, changed }) => ({ namespace, publish, draft, changed })),
    };
  }

  const result = transaction(() => {
    const imported = [];
    const skipped = [];
    for (const change of changes) {
      // Publishing clears the draft, so a draft in the bundle is written afterwards, even when it
      // matches the draft that was already there.
      if (change.publish) {
        publishConfig(target.type, target.id, change.namespace, {
          data: change.item.published,
          actor: who,
          summary: 'Imported from an export',
        });
      }
      if (change.draft) {
        saveDraft(target.type, target.id, change.namespace, change.item.draft, who);
      }
      (change.changed ? imported : skipped).push(change.namespace);
    }
    return { imported, skipped };
  });

  return {
    ok: true,
    dryRun: false,
    scope: { type: target.type, id: target.id },
    imported: result.imported,
    skipped: result.skipped,
    changes: changes.map(({ namespace, publish, draft, changed }) => ({ namespace, publish, draft, changed })),
  };
}

function themeFromRow(row) {
  return {
    id: Number(row.id),
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    name: row.name,
    description: row.description ?? '',
    basePreset: row.base_preset ?? 'default',
    tokens: parseObject(row.tokens_json),
    createdBy: row.created_by ?? null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

export function listCustomThemes(scopeType = 'global', scopeId = GLOBAL_SCOPE_ID) {
  const scope = normalizeScope(scopeType, scopeId);
  return sql(
    'SELECT * FROM custom_themes WHERE scope_type = ? AND scope_id = ? ORDER BY updated_at DESC, id DESC',
  )
    .all(scope.type, scope.id)
    .map(themeFromRow);
}

// Creates a theme (no id) or updates one that belongs to the same scope (with id).
export function saveCustomTheme(scopeType, scopeId, themeData, actor = null) {
  const scope = normalizeScope(scopeType, scopeId);
  const who = normalizeActor(actor);
  if (!isPlainObject(themeData)) throw new UserError('Theme data must be an object.');

  let id = null;
  if (themeData.id !== undefined && themeData.id !== null && themeData.id !== '') {
    const parsed = Number(themeData.id);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new UserError('That custom theme ID is not valid.');
    id = parsed;
  }

  const name = cleanText(themeData.name, 64);
  if (!name) throw new UserError('Give the custom theme a name.');
  const description = cleanText(themeData.description, 300);

  const rawPreset = cleanText(themeData.basePreset ?? themeData.base_preset ?? 'default', 64);
  const basePreset = rawPreset || 'default';
  if (!BASE_PRESET_RE.test(basePreset)) throw new UserError('That base theme name is not valid.');

  const tokens = sanitizeConfig(themeData.tokens, 'Theme tokens', MAX_THEME_BYTES);
  const now = Date.now();
  const actorRef = who.id ?? who.name ?? null;

  return transaction(() => {
    const clash = sql(
      `SELECT id FROM custom_themes
       WHERE scope_type = ? AND scope_id = ? AND lower(name) = lower(?) AND id <> ?`,
    ).get(scope.type, scope.id, name, id ?? 0);
    if (clash) throw new UserError(`A custom theme named "${name}" already exists here.`);

    if (id) {
      const existing = sql('SELECT * FROM custom_themes WHERE id = ? AND scope_type = ? AND scope_id = ?').get(
        id,
        scope.type,
        scope.id,
      );
      if (!existing) throw new UserError('That custom theme no longer exists.');
      sql(
        `UPDATE custom_themes
         SET name = ?, description = ?, base_preset = ?, tokens_json = ?, created_by = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        name,
        description,
        basePreset,
        JSON.stringify(tokens),
        existing.created_by ?? actorRef,
        now,
        id,
      );
      return themeFromRow(sql('SELECT * FROM custom_themes WHERE id = ?').get(id));
    }

    const count = Number(
      sql('SELECT COUNT(*) AS count FROM custom_themes WHERE scope_type = ? AND scope_id = ?').get(
        scope.type,
        scope.id,
      ).count,
    );
    if (count >= MAX_CUSTOM_THEMES) {
      throw new UserError(`This scope already has ${MAX_CUSTOM_THEMES} custom themes. Delete one first.`);
    }

    const inserted = sql(
      `INSERT INTO custom_themes
         (scope_type, scope_id, name, description, base_preset, tokens_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(scope.type, scope.id, name, description, basePreset, JSON.stringify(tokens), actorRef, now, now);

    return themeFromRow(sql('SELECT * FROM custom_themes WHERE id = ?').get(Number(inserted.lastInsertRowid)));
  });
}

export function deleteCustomTheme(scopeType, scopeId, themeId) {
  const scope = normalizeScope(scopeType, scopeId);
  const id = Number(themeId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new UserError('That custom theme ID is not valid.');
  const result = sql('DELETE FROM custom_themes WHERE id = ? AND scope_type = ? AND scope_id = ?').run(
    id,
    scope.type,
    scope.id,
  );
  return Number(result.changes ?? 0) > 0;
}
