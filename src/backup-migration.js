// Backup, restoration and migration for the ten data scopes a server owner cares about.
//
// A backup is one gzip-compressed JSON file in data/backups. Its manifest carries the format
// version, the app version, the label, the scopes, a SHA-256 over the data, per-scope checksums and
// row counts, so a file can be checked before anything is written back.
//
// What is never in an archive: live secrets from .env (they are never read here at all), and monitor
// credentials (`secret_enc`, `ingest_token_hash`) unless the caller explicitly asks for them with
// includeSecrets: true. Restoring a redacted archive in merge mode keeps the credentials already on
// this host.
//
// Restoring always writes a safety backup first, checks every row, and runs inside one SQLite
// transaction, so a failure leaves the database exactly as it was. Scopes can be restored one by one
// and per scope either merged into the current data or used to replace it.
//
// The migration helpers produce a portable bundle plus a checklist and the names of the environment
// variables the new host needs. Values are never included: a host move must never copy a token.
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { dataDir, db, kv, sql } from './db.js';
import { ID_RE, UserError } from './util.js';

const APP_VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0');
  } catch {
    return '0.0.0';
  }
})();

export const BACKUP_FORMAT = 'melon-backup';
export const BACKUP_FORMAT_VERSION = 1;
export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
const MAX_INFLATED_BYTES = 256 * 1024 * 1024;
const MAX_SCOPE_ROWS = 1_000_000;
const MAX_LISTED_BACKUPS = 500;
const MAX_LABEL = 80;
const MAX_ROWS_SCANNED = 200_000;
const BACKUP_EXTENSION = '.json.gz';
const BACKUP_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;

// Environment variables a new host needs. Names only, never values.
export const MIGRATION_ENV_VARS = Object.freeze([
  'DISCORD_TOKEN',
  'DISCORD_CLIENT_SECRET',
  'ALLOWED_GUILDS',
  'OWNER_IDS',
  'DASHBOARD_URL',
  'PORT',
  'DATA_DIR',
  'LAVALINK_HOST',
  'LAVALINK_PORT',
  'LAVALINK_PASSWORD',
  'MELON_SECRET_KEY',
  'UPDATE_TOKEN',
  'UPDATE_WEBHOOK_SECRET',
  'CLOUDFLARE_TUNNEL_TOKEN',
  'TWITCH_CLIENT_ID',
  'TWITCH_CLIENT_SECRET',
]);

// ---- Scopes -----------------------------------------------------------------------------------
// Every scope names the tables it owns. A table appears in exactly one scope, so restoring two
// scopes never fights over the same rows. `where` narrows a shared table to its own rows; `params`
// fills the placeholders in that filter. `secretColumns` are blanked unless secrets are requested.
export const BACKUP_SCOPES = Object.freeze([
  'settings',
  'themes',
  'branding',
  'embeds',
  'responses',
  'modules',
  'permissions',
  'moderation',
  'community',
  'monitoring',
]);

export const SCOPE_LABELS = Object.freeze({
  settings: 'Server and bot settings',
  themes: 'Dashboard themes and customization',
  branding: 'Branding and images',
  embeds: 'Embed templates and drafts',
  responses: 'Universal response templates',
  modules: 'Modules, commands and custom commands',
  permissions: 'Staff roles and permission rules',
  moderation: 'Moderation cases, presets, approvals and notes',
  community: 'Levels, invites, tickets, giveaways and applications',
  monitoring: 'Monitors and status pages',
});

const SCOPE_DEFS = Object.freeze({
  settings: {
    tables: [{ table: 'guild_settings' }, { table: 'kv', where: 'key = ?', params: ['bot_settings'] }],
  },
  themes: {
    // Only the visual namespaces, so replacing themes never drops a branding, module or staff rule.
    tables: [
      {
        table: 'customization_scopes',
        where: "namespace IN ('theme', 'layout', 'navigation', 'widgets', 'runtime', 'maintenance')",
      },
      {
        table: 'customization_history',
        where: "namespace IN ('theme', 'layout', 'navigation', 'widgets', 'runtime', 'maintenance')",
      },
      { table: 'custom_themes' },
      { table: 'kv', where: "key LIKE 'dashboard:nav:%' OR key LIKE 'dashboard:widgets:%'" },
    ],
  },
  branding: {
    tables: [
      { table: 'customization_scopes', where: 'namespace = ?', params: ['branding'] },
      { table: 'customization_history', where: 'namespace = ?', params: ['branding'] },
      { table: 'kv', where: 'key LIKE ?', params: ['branding:%'] },
    ],
    assets: true,
  },
  embeds: {
    tables: [{ table: 'embed_templates' }, { table: 'embed_drafts' }],
  },
  responses: {
    tables: [{ table: 'bot_embed_overrides' }],
  },
  modules: {
    tables: [{ table: 'command_configs' }, { table: 'custom_commands_v2' }],
  },
  permissions: {
    tables: [{ table: 'granular_role_perms' }],
    staffRoles: true,
  },
  moderation: {
    tables: [
      { table: 'cases' },
      { table: 'case_history' },
      { table: 'punishment_presets' },
      { table: 'punishment_approvals' },
      { table: 'warning_points' },
      { table: 'member_notes' },
      { table: 'member_activity' },
    ],
  },
  community: {
    tables: [
      { table: 'levels' },
      { table: 'voice_time' },
      { table: 'invite_joins' },
      { table: 'giveaways' },
      { table: 'giveaway_entries' },
      { table: 'tickets' },
      { table: 'partnership_applications' },
      { table: 'ticket_transcripts' },
      { table: 'application_forms' },
      { table: 'application_panels' },
      { table: 'application_drafts' },
      { table: 'application_submissions' },
      { table: 'birthdays' },
      { table: 'user_badges' },
      { table: 'broadcast_jobs' },
      { table: 'broadcast_deliveries' },
      { table: 'broadcast_optouts' },
      { table: 'channel_rename_history' },
    ],
  },
  monitoring: {
    tables: [
      { table: 'monitors', secretColumns: ['secret_enc', 'ingest_token_hash'], preserveColumns: ['secret_enc', 'ingest_token_hash'] },
      { table: 'status_panels' },
      { table: 'status_pages' },
      { table: 'monitor_maintenance' },
    ],
  },
});

// ---- Small helpers ----------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

// Stable JSON for checksums: key order never changes the hash.
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

const cleanText = (value, max) =>
  String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

// Accepts a Discord user object or a plain name and keeps only a reference.
function normalizeActor(actor) {
  if (typeof actor === 'string') return { id: null, name: cleanText(actor, 100) || null };
  if (!isObject(actor)) return { id: null, name: null };
  const id = actor.id ?? actor.userId ?? null;
  const name = actor.name ?? actor.username ?? actor.globalName ?? null;
  return {
    id: id === null || id === undefined ? null : String(id).slice(0, 32),
    name: name === null || name === undefined ? null : cleanText(name, 100) || null,
  };
}

function normalizeLabel(label, fallback) {
  const text = cleanText(label, MAX_LABEL);
  return text || fallback;
}

function normalizeScopes(scopes) {
  if (scopes === undefined || scopes === null) return [...BACKUP_SCOPES];
  const list = Array.isArray(scopes) ? scopes : [scopes];
  const chosen = [];
  for (const value of list) {
    const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!BACKUP_SCOPES.includes(key)) {
      throw new UserError(`"${value ?? ''}" is not a backup scope. Choose from: ${BACKUP_SCOPES.join(', ')}.`);
    }
    if (!chosen.includes(key)) chosen.push(key);
  }
  if (!chosen.length) throw new UserError('Choose at least one scope to include.');
  return BACKUP_SCOPES.filter((scope) => chosen.includes(scope));
}

// ---- Database access --------------------------------------------------------------------------

function quote(identifier) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) throw new UserError('That table or column name is not valid.');
  return `"${identifier}"`;
}

function tableExists(table) {
  return Boolean(sql("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

const columnCache = new Map();

function tableColumns(table) {
  let columns = columnCache.get(table);
  if (!columns) {
    columns = sql(`PRAGMA table_info(${quote(table)})`)
      .all()
      .map((column) => ({ name: column.name, pk: Number(column.pk) || 0, notNull: Number(column.notnull) === 1 }));
    columnCache.set(table, columns);
  }
  return columns;
}

function primaryKeyColumns(table) {
  return tableColumns(table)
    .filter((column) => column.pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map((column) => column.name);
}

function selectTable(tableDef) {
  const filter = tableDef.where ? ` WHERE ${tableDef.where}` : '';
  return sql(`SELECT * FROM ${quote(tableDef.table)}${filter}`).all(...(tableDef.params ?? []));
}

function toSqlValue(value, table, column) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'bigint') return value;
  throw new UserError(`The backup has a value in ${table}.${column} that cannot be restored.`);
}

// ---- Collecting -------------------------------------------------------------------------------

function brandingAssets() {
  const dir = join(dataDir, 'branding');
  if (!existsSync(dir)) return [];
  const assets = [];
  for (const name of readdirSync(dir)) {
    if (!/^[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|ico)$/i.test(name)) continue;
    try {
      const info = statSync(join(dir, name));
      if (!info.isFile()) continue;
      assets.push({ file: basename(name), bytes: info.size, modifiedAt: Math.round(info.mtimeMs) });
    } catch {
      // A file that disappeared mid-scan is simply left out.
    }
  }
  return assets.sort((left, right) => left.file.localeCompare(right.file));
}

// Staff role grants live inside the guild settings document, so they are lifted out here and put
// back into the same key after a restore.
function staffRoles() {
  const out = [];
  for (const row of sql('SELECT guild_id, data FROM guild_settings').all()) {
    let data;
    try {
      data = JSON.parse(row.data);
    } catch {
      continue;
    }
    if (Array.isArray(data?.staff?.roles) && data.staff.roles.length) {
      out.push({ guildId: String(row.guild_id), staff: data.staff });
    }
  }
  return out;
}

function collectScope(scope, includeSecrets, warnings) {
  const def = SCOPE_DEFS[scope];
  const tables = {};
  for (const tableDef of def.tables) {
    if (!tableExists(tableDef.table)) {
      warnings.push(`This instance has no ${tableDef.table} table yet, so the ${scope} scope left it out.`);
      continue;
    }
    const rows = selectTable(tableDef);
    if (rows.length > MAX_SCOPE_ROWS) {
      throw new UserError(`The ${SCOPE_LABELS[scope]} scope has too many rows to back up. Leave it out and back it up another way.`);
    }
    tables[tableDef.table] = rows.map((row) => {
      const copy = { ...row };
      if (!includeSecrets) for (const column of tableDef.secretColumns ?? []) copy[column] = null;
      return copy;
    });
  }

  const payload = { tables };
  if (def.assets) payload.assets = brandingAssets();
  if (def.staffRoles) payload.staffRoles = staffRoles();
  return payload;
}

function countRows(payload) {
  let total = 0;
  for (const rows of Object.values(payload.tables ?? {})) total += Array.isArray(rows) ? rows.length : 0;
  return total;
}

// ---- Archive files ----------------------------------------------------------------------------

function backupsDirectory() {
  const dir = join(dataDir, 'backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// Strict check before any file operation: only a plain id, never a path.
function normalizeBackupId(id) {
  if (typeof id !== 'string' && typeof id !== 'number') throw new UserError('That backup ID is not valid.');
  let text = String(id).trim();
  if (text.endsWith(BACKUP_EXTENSION)) text = text.slice(0, -BACKUP_EXTENSION.length);
  if (!BACKUP_ID_RE.test(text) || text === '.' || text === '..' || text.includes('..')) {
    throw new UserError('That backup ID is not valid.');
  }
  return text;
}

function backupPath(id) {
  const normalized = normalizeBackupId(id);
  const dir = resolve(backupsDirectory());
  const full = resolve(dir, `${normalized}${BACKUP_EXTENSION}`);
  // The resolved file must sit directly in the backups folder, so no id can reach outside it.
  if (dirname(full) !== dir || !full.startsWith(dir + sep)) {
    throw new UserError('That backup path is not allowed.');
  }
  return { id: normalized, path: full };
}

function writeAtomically(path, buffer) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(temporary, buffer, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new UserError(`The backup could not be saved: ${error.message}`);
  }
}

function timestampId(purpose) {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const prefix = purpose === 'automatic' ? 'auto' : purpose === 'pre-restore' ? 'safety' : 'melon';
  return `${prefix}-${stamp}-${randomBytes(3).toString('hex')}`;
}

function parseArchive(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new UserError('That backup file is empty.');
  if (buffer.length > MAX_BACKUP_BYTES) throw new UserError('That backup file is too large to read.');
  if (buffer[0] !== 0x1f || buffer[1] !== 0x8b) {
    throw new UserError('That file is not a Melon backup. Backups are .json.gz files created by Melon.');
  }
  let text;
  try {
    text = gunzipSync(buffer, { maxOutputLength: MAX_INFLATED_BYTES }).toString('utf8');
  } catch (error) {
    throw new UserError(
      /too large|buffer/i.test(String(error?.message))
        ? 'That backup expands to far more data than Melon can read, so it was refused.'
        : 'That backup could not be unpacked. It may be damaged or only partly copied.',
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UserError('That backup is not valid JSON, so it cannot be read.');
  }
  if (!isObject(parsed) || !isObject(parsed.manifest) || !isObject(parsed.data)) {
    throw new UserError('That file is not a Melon backup. It is missing its manifest.');
  }
  const manifest = parsed.manifest;
  if (manifest.format !== undefined && manifest.format !== BACKUP_FORMAT) {
    throw new UserError('That file is not a Melon backup.');
  }
  const formatVersion = Number(manifest.formatVersion);
  if (!Number.isInteger(formatVersion) || formatVersion < 1) {
    throw new UserError('That backup does not say which format version it uses.');
  }
  const expected = typeof manifest.sha256 === 'string' ? manifest.sha256 : '';
  return {
    manifest,
    data: parsed.data,
    formatVersion,
    checksumValid: expected.length === 64 && sha256(canonicalJson(parsed.data)) === expected,
  };
}

function loadBackupSource(bufferOrId) {
  if (Buffer.isBuffer(bufferOrId) || bufferOrId instanceof Uint8Array) {
    return { buffer: Buffer.from(bufferOrId), id: null, filename: null, bytes: bufferOrId.length };
  }
  if (typeof bufferOrId === 'string' || typeof bufferOrId === 'number') {
    const { id, path } = backupPath(bufferOrId);
    let info;
    try {
      info = statSync(path);
    } catch {
      throw new UserError('That backup was not found. It may have been deleted.');
    }
    if (info.size > MAX_BACKUP_BYTES) throw new UserError('That backup file is too large to read.');
    return { buffer: readFileSync(path), id, filename: basename(path), bytes: info.size };
  }
  throw new UserError('Choose a saved backup or an uploaded backup file.');
}

// ---- Inspection -------------------------------------------------------------------------------

function knownScopes(manifest) {
  const listed = Array.isArray(manifest.scopes) ? manifest.scopes : [];
  return listed.filter((scope) => typeof scope === 'string' && BACKUP_SCOPES.includes(scope));
}

function buildReport(archive, source) {
  const manifest = archive.manifest;
  const errors = [];
  const warnings = [];
  if (Array.isArray(manifest.warnings)) {
    for (const warning of manifest.warnings) if (typeof warning === 'string') warnings.push(warning);
  }

  if (archive.formatVersion > BACKUP_FORMAT_VERSION) {
    errors.push(`This backup uses format ${archive.formatVersion}. This version of Melon reads format ${BACKUP_FORMAT_VERSION}; update Melon first.`);
  } else if (archive.formatVersion < BACKUP_FORMAT_VERSION) {
    errors.push(`This backup uses format ${archive.formatVersion}, which this version of Melon no longer reads.`);
  }
  if (!archive.checksumValid) {
    errors.push('This backup did not pass its integrity check, so it will not be restored.');
  }

  const listed = Array.isArray(manifest.scopes) ? manifest.scopes : [];
  const scopes = knownScopes(manifest);
  const unknown = listed.filter((scope) => !BACKUP_SCOPES.includes(scope));
  if (unknown.length) warnings.push(`This backup holds data this version does not know: ${unknown.join(', ')}. It was ignored.`);
  if (!scopes.length) errors.push('This backup does not contain any data scopes.');

  if (manifest.appVersion && String(manifest.appVersion) !== APP_VERSION) {
    warnings.push(`This backup was made with Melon ${manifest.appVersion}. This host runs ${APP_VERSION}.`);
  }
  if (scopes.includes('monitoring') && manifest.includeSecrets !== true) {
    warnings.push('Monitor credentials are not in this backup. Restoring it in merge mode keeps the ones already on this host.');
  }
  if (scopes.includes('branding')) {
    warnings.push('Branding images are not part of a backup. Upload the logo, favicon and other images again after a move.');
  }
  if (scopes.includes('settings') || scopes.includes('permissions')) {
    warnings.push('Restart Melon after restoring, so the bot reloads the restored settings.');
  }

  const counts = isObject(manifest.counts) ? manifest.counts : {};
  const previewScopes = [];
  let totalRows = 0;
  for (const scope of scopes) {
    const payload = archive.data[scope];
    if (!isObject(payload) || !isObject(payload.tables)) {
      warnings.push(`The ${scope} data is empty in this backup.`);
      continue;
    }
    const tables = [];
    let scopeRows = 0;
    for (const [table, rows] of Object.entries(payload.tables)) {
      if (!Array.isArray(rows)) continue;
      const present = tableExists(table);
      tables.push({ table, rows: rows.length, present });
      scopeRows += rows.length;
      if (!present) warnings.push(`This host has no ${table} table yet, so ${scope} data for it will be skipped.`);
    }
    if (payload.assets !== undefined && !Array.isArray(payload.assets)) {
      warnings.push(`The ${scope} image list is unreadable and was ignored.`);
    }
    totalRows += scopeRows;
    previewScopes.push({ scope, label: SCOPE_LABELS[scope], rows: scopeRows, tables });
    if (Number(counts[scope]) !== scopeRows) {
      warnings.push(`The ${scope} row count in the manifest (${counts[scope] ?? 'none'}) does not match the data (${scopeRows}).`);
    }
  }

  return {
    ok: errors.length === 0,
    id: source.id,
    filename: source.filename,
    bytes: source.bytes,
    manifest,
    formatVersion: archive.formatVersion,
    compatible: archive.formatVersion === BACKUP_FORMAT_VERSION,
    checksum: { expected: String(manifest.sha256 ?? ''), valid: archive.checksumValid },
    scopes,
    counts: Object.fromEntries(previewScopes.map((entry) => [entry.scope, entry.rows])),
    preview: { scopes: previewScopes, totalRows },
    warnings,
    errors,
  };
}

// Reads a saved backup or an uploaded file and reports what a restore would do. Never writes.
export function inspectBackup(bufferOrId) {
  const source = loadBackupSource(bufferOrId);
  let archive;
  try {
    archive = parseArchive(source.buffer);
  } catch (error) {
    return {
      ok: false,
      id: source.id,
      filename: source.filename,
      bytes: source.bytes,
      manifest: null,
      formatVersion: null,
      compatible: false,
      checksum: { expected: '', valid: false },
      scopes: [],
      counts: {},
      preview: { scopes: [], totalRows: 0 },
      warnings: [],
      errors: [error instanceof UserError ? error.message : 'That backup could not be read.'],
    };
  }
  return buildReport(archive, source);
}

// ---- Creating ---------------------------------------------------------------------------------

function buildArchive({ scopes, label, actor, includeSecrets, purpose }) {
  const warnings = [];
  const data = {};
  const counts = {};
  for (const scope of scopes) {
    data[scope] = collectScope(scope, includeSecrets, warnings);
    counts[scope] = countRows(data[scope]);
  }
  const checksums = Object.fromEntries(scopes.map((scope) => [scope, sha256(canonicalJson(data[scope]))]));
  const manifest = {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    appVersion: APP_VERSION,
    createdAt: Date.now(),
    label,
    scopes,
    sha256: sha256(canonicalJson(data)),
    counts,
    checksums,
    includeSecrets: includeSecrets === true,
    purpose,
    actor: normalizeActor(actor),
    warnings,
  };
  const buffer = gzipSync(Buffer.from(JSON.stringify({ manifest, data }), 'utf8'), { level: 6 });
  return { manifest, data, buffer };
}

export function createBackup({ scopes, label, actor = null, includeSecrets = false, purpose = 'manual' } = {}) {
  const scopeList = normalizeScopes(scopes);
  if (typeof includeSecrets !== 'boolean') throw new UserError('Include secrets must be on or off.');
  const cleanLabel = normalizeLabel(label, purpose === 'automatic' ? 'Automatic backup' : 'Manual backup');
  const archive = buildArchive({
    scopes: scopeList,
    label: cleanLabel,
    actor,
    includeSecrets,
    purpose: ['manual', 'automatic', 'pre-restore'].includes(purpose) ? purpose : 'manual',
  });

  const dir = backupsDirectory();
  let id = timestampId(purpose);
  let target = backupPath(id);
  for (let attempt = 0; attempt < 5 && existsSync(target.path); attempt += 1) {
    id = timestampId(purpose);
    target = backupPath(id);
  }
  if (existsSync(target.path)) throw new UserError('A backup with that ID already exists. Try again.');
  writeAtomically(target.path, archive.buffer);

  return {
    id: target.id,
    filename: basename(target.path),
    path: target.path,
    bytes: archive.buffer.length,
    createdAt: archive.manifest.createdAt,
    scopes: scopeList,
    counts: archive.manifest.counts,
    includeSecrets: archive.manifest.includeSecrets,
    manifest: archive.manifest,
    directory: dir,
  };
}

// Newest first. A backup that cannot be read is still listed, marked as unusable, so nobody wonders
// where it went.
export function listBackups() {
  const dir = backupsDirectory();
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }

  const files = [];
  for (const name of names) {
    if (!name.endsWith(BACKUP_EXTENSION) || name.startsWith('.')) continue;
    const id = name.slice(0, -BACKUP_EXTENSION.length);
    if (!BACKUP_ID_RE.test(id) || id.includes('..')) continue;
    const full = join(dir, name);
    try {
      const info = statSync(full);
      if (!info.isFile()) continue;
      files.push({ id, name, full, bytes: info.size, modifiedAt: info.mtimeMs });
    } catch {
      // Vanished between listing and reading.
    }
  }
  files.sort((left, right) => right.modifiedAt - left.modifiedAt);

  return files.slice(0, MAX_LISTED_BACKUPS).map((file) => backupMeta(file)).sort((left, right) => right.createdAt - left.createdAt);
}

// Reading a manifest means unpacking the file, so the last result is kept per file and reused
// while its size and modification time stay the same. A list request stays cheap after the first.
const metaCache = new Map();

function backupMeta(file) {
  const cached = metaCache.get(file.full);
  if (cached && cached.bytes === file.bytes && cached.modifiedAt === file.modifiedAt) return structuredClone(cached.entry);

  const entry = {
    id: file.id,
    filename: file.name,
    bytes: file.bytes,
    createdAt: Math.round(file.modifiedAt),
    label: '',
    scopes: [],
    counts: {},
    includeSecrets: false,
    purpose: 'unknown',
    appVersion: null,
    formatVersion: null,
    checksumValid: false,
    readable: false,
  };
  try {
    const archive = parseArchive(readFileSync(file.full));
    entry.createdAt = Number(archive.manifest.createdAt) || entry.createdAt;
    entry.label = cleanText(archive.manifest.label, MAX_LABEL);
    entry.scopes = knownScopes(archive.manifest);
    entry.counts = isObject(archive.manifest.counts) ? archive.manifest.counts : {};
    entry.includeSecrets = archive.manifest.includeSecrets === true;
    entry.purpose = cleanText(archive.manifest.purpose, 24) || 'manual';
    entry.appVersion = archive.manifest.appVersion ?? null;
    entry.formatVersion = archive.formatVersion;
    entry.checksumValid = archive.checksumValid;
    entry.readable = true;
  } catch {
    // Keep the file in the list so it can be deleted.
  }

  metaCache.set(file.full, { bytes: file.bytes, modifiedAt: file.modifiedAt, entry });
  if (metaCache.size > MAX_LISTED_BACKUPS * 2) {
    for (const key of metaCache.keys()) if (!existsSync(key)) metaCache.delete(key);
    if (metaCache.size > MAX_LISTED_BACKUPS * 2) metaCache.clear();
  }
  return structuredClone(entry);
}

export function getBackupPath(id) {
  const target = backupPath(id);
  if (!existsSync(target.path)) throw new UserError('That backup was not found. It may have been deleted.');
  return target.path;
}

export function deleteBackup(id) {
  const target = backupPath(id);
  if (!existsSync(target.path)) throw new UserError('That backup was not found. It may have been deleted.');
  try {
    rmSync(target.path, { force: true });
  } catch (error) {
    throw new UserError(`That backup could not be deleted: ${error.message}`);
  }
  metaCache.delete(target.path);
  return { id: target.id, deleted: true };
}

// ---- Restoring --------------------------------------------------------------------------------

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
      // The transaction was already gone.
    }
    throw error;
  } finally {
    transactionDepth = 0;
  }
}

function normalizeMode(mode) {
  const allowed = ['merge', 'replace'];
  if (mode === undefined || mode === null) return () => 'merge';
  if (typeof mode === 'string') {
    const value = mode.trim().toLowerCase();
    if (!allowed.includes(value)) throw new UserError('Restore mode must be "merge" or "replace".');
    return () => value;
  }
  if (!isObject(mode)) throw new UserError('Restore mode must be "merge", "replace", or a choice per scope.');
  const perScope = {};
  for (const [key, value] of Object.entries(mode)) {
    if (!BACKUP_SCOPES.includes(key)) throw new UserError(`"${key}" is not a backup scope.`);
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!allowed.includes(text)) throw new UserError(`The restore mode for ${key} must be "merge" or "replace".`);
    perScope[key] = text;
  }
  return (scope) => perScope[scope] ?? 'merge';
}

// Checks every row before anything is written, so a bad file is refused while the database is still
// untouched.
function validatePayload(data, scopes) {
  for (const scope of scopes) {
    const payload = data[scope];
    if (!isObject(payload) || !isObject(payload.tables)) {
      throw new UserError(`The ${scope} data in this backup is unreadable, so nothing was restored.`);
    }
    for (const [table, rows] of Object.entries(payload.tables)) {
      if (!Array.isArray(rows)) {
        throw new UserError(`The ${scope} data for ${table} is not a list of rows, so nothing was restored.`);
      }
      if (rows.length > MAX_SCOPE_ROWS) {
        throw new UserError(`The ${scope} data for ${table} is too large to restore.`);
      }
      for (const row of rows) {
        if (!isObject(row)) throw new UserError(`The ${scope} data for ${table} has an unreadable row, so nothing was restored.`);
        for (const [column, value] of Object.entries(row)) toSqlValue(value, table, column);
      }
    }
    if (scope === 'permissions' && payload.staffRoles !== undefined && !Array.isArray(payload.staffRoles)) {
      throw new UserError('The staff role data in this backup is unreadable, so nothing was restored.');
    }
  }
}

function statementFor(table, columns, pk, mode) {
  const quotedColumns = columns.map(quote).join(', ');
  const placeholders = columns.map(() => '?').join(', ');
  const head = `INSERT ${mode === 'replace' ? 'OR REPLACE ' : ''}INTO ${quote(table)} (${quotedColumns})`;
  if (mode === 'replace' || !pk || !pk.length) return `${head} VALUES (${placeholders})`;
  const changes = columns.filter((column) => !pk.includes(column)).map((column) => `${quote(column)} = excluded.${quote(column)}`);
  if (!changes.length) return `${head} VALUES (${placeholders}) ON CONFLICT(${pk.map(quote).join(', ')}) DO NOTHING`;
  return `${head} VALUES (${placeholders}) ON CONFLICT(${pk.map(quote).join(', ')}) DO UPDATE SET ${changes.join(', ')}`;
}

function writeRows(tableDef, rows, mode, warnings) {
  const table = tableDef.table;
  const existingColumns = new Set(tableColumns(table).map((column) => column.name));
  const pk = primaryKeyColumns(table);
  const skippedColumns = new Set();
  let written = 0;

  for (const row of rows) {
    const columns = Object.keys(row).filter((column) => existingColumns.has(column));
    for (const column of Object.keys(row)) if (!existingColumns.has(column)) skippedColumns.add(column);
    if (!columns.length) continue;

    const canUpsert = pk.length > 0 && pk.every((column) => columns.includes(column));
    const values = columns.map((column) => toSqlValue(row[column], table, column));

    if (mode === 'merge' && canUpsert && Array.isArray(tableDef.preserveColumns)) {
      // A redacted archive carries null credentials. Merge mode must not wipe the real ones.
      const preserved = columns
        .map((column, index) => ({ column, index }))
        .filter(({ column, index }) => tableDef.preserveColumns.includes(column) && values[index] === null);
      if (preserved.length) {
        const where = pk.map((column) => `${quote(column)} = ?`).join(' AND ');
        const current = sql(
          `SELECT ${preserved.map(({ column }) => quote(column)).join(', ')} FROM ${quote(table)} WHERE ${where}`,
        ).get(...pk.map((column) => toSqlValue(row[column], table, column)));
        if (current) {
          for (const { column, index } of preserved) {
            if (current[column] !== null && current[column] !== undefined) values[index] = current[column];
          }
        }
      }
    }

    const statement = sql(statementFor(table, columns, canUpsert ? pk : null, mode));
    try {
      statement.run(...values);
    } catch (error) {
      if (mode === 'merge' && canUpsert && /UNIQUE constraint/i.test(String(error?.message))) {
        // A second unique key (a command name, a status page slug) is held by another row. Replace it.
        sql(statementFor(table, columns, null, 'replace')).run(...values);
      } else {
        throw new UserError(`${table} could not be restored: ${error?.message ?? 'the row was refused'}. Nothing was changed.`);
      }
    }
    written += 1;
  }

  if (skippedColumns.size) {
    warnings.push(`${table} has columns this version does not know (${[...skippedColumns].slice(0, 5).join(', ')}); they were skipped.`);
  }
  return written;
}

function restoreStaffRoles(entries, mode, warnings) {
  const incoming = new Map();
  for (const entry of entries) {
    if (!isObject(entry) || !ID_RE.test(String(entry.guildId ?? '')) || !isObject(entry.staff) || !Array.isArray(entry.staff.roles)) {
      warnings.push('One staff role entry in this backup was unreadable and was skipped.');
      continue;
    }
    incoming.set(String(entry.guildId), entry.staff);
  }

  if (mode === 'replace') {
    for (const row of sql('SELECT guild_id, data FROM guild_settings').all()) {
      if (incoming.has(String(row.guild_id))) continue;
      let data;
      try {
        data = JSON.parse(row.data);
      } catch {
        continue;
      }
      if (!Array.isArray(data?.staff?.roles) || !data.staff.roles.length) continue;
      data.staff = { roles: [] };
      sql('UPDATE guild_settings SET data = ? WHERE guild_id = ?').run(JSON.stringify(data), row.guild_id);
    }
  }

  let written = 0;
  for (const [guildId, staff] of incoming) {
    const row = sql('SELECT data FROM guild_settings WHERE guild_id = ?').get(guildId);
    let data = {};
    if (row) {
      try {
        data = JSON.parse(row.data);
      } catch {
        data = {};
      }
      if (!isObject(data)) data = {};
    }
    data.staff = staff;
    if (row) sql('UPDATE guild_settings SET data = ? WHERE guild_id = ?').run(JSON.stringify(data), guildId);
    else sql('INSERT INTO guild_settings (guild_id, data) VALUES (?, ?)').run(guildId, JSON.stringify(data));
    written += 1;
  }
  return written;
}

function restoreBrandingAssets(assets, warnings) {
  if (!Array.isArray(assets)) return;
  const dir = join(dataDir, 'branding');
  for (const asset of assets) {
    if (!isObject(asset) || typeof asset.file !== 'string') continue;
    const name = basename(asset.file);
    if (!existsSync(join(dir, name))) {
      warnings.push(`The branding image ${name} is not on this host. Upload it again in Branding.`);
    }
  }
}

function applyScope(scope, payload, mode, warnings) {
  const def = SCOPE_DEFS[scope];
  let written = 0;
  for (const tableDef of def.tables) {
    if (!tableExists(tableDef.table)) {
      warnings.push(`This host has no ${tableDef.table} table yet, so the ${scope} data for it was skipped.`);
      continue;
    }
    const rows = payload.tables?.[tableDef.table];
    if (!Array.isArray(rows) || !rows.length) continue;
    if (mode === 'replace') {
      const filter = tableDef.where ? ` WHERE ${tableDef.where}` : '';
      sql(`DELETE FROM ${quote(tableDef.table)}${filter}`).run(...(tableDef.params ?? []));
    }
    written += writeRows(tableDef, rows, mode, warnings);
  }
  if (scope === 'permissions') {
    if (Array.isArray(payload.staffRoles)) written += restoreStaffRoles(payload.staffRoles, mode, warnings);
    else warnings.push('This backup has no staff role data, so only the permission rules were restored.');
  }
  if (scope === 'branding') restoreBrandingAssets(payload.assets, warnings);
  return written;
}

export function restoreBackup(bufferOrId, { scopes, mode = 'merge', actor = null } = {}) {
  const source = loadBackupSource(bufferOrId);
  const archive = parseArchive(source.buffer);
  const report = buildReport(archive, source);
  if (!report.ok) throw new UserError(report.errors[0] ?? 'That backup cannot be restored.');

  const available = knownScopes(archive.manifest);
  const requested = scopes === undefined || scopes === null ? available : normalizeScopes(scopes);
  const selected = requested.filter((scope) => available.includes(scope));
  const warnings = [];
  for (const scope of requested) {
    if (!available.includes(scope)) warnings.push(`This backup has no ${scope} data, so that scope was skipped.`);
  }
  if (!selected.length) throw new UserError('This backup does not contain any of the scopes you chose.');

  const modeFor = normalizeMode(mode);
  validatePayload(archive.data, selected);

  if (selected.includes('monitoring') && archive.manifest.includeSecrets !== true) {
    warnings.push(
      modeFor('monitoring') === 'replace'
        ? 'This backup has no monitor credentials. Replace mode cleared the ones on this host, so add them again in Monitoring.'
        : 'This backup has no monitor credentials. The ones already on this host were kept.',
    );
  }

  // ALWAYS a full safety snapshot first. If it cannot be written, nothing is restored.
  const safety = createBackup({
    scopes: BACKUP_SCOPES,
    label: `Before restoring ${source.id ?? 'an uploaded backup'}`,
    actor,
    includeSecrets: false,
    purpose: 'pre-restore',
  });

  const rowsByScope = {};
  try {
    transaction(() => {
      for (const scope of selected) {
        rowsByScope[scope] = applyScope(scope, archive.data[scope], modeFor(scope), warnings);
      }
    });
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError(`Nothing was restored: ${error?.message ?? 'the database refused the change'}. Your data is unchanged.`);
  }

  if (selected.includes('settings') || selected.includes('permissions')) {
    warnings.push('Restart Melon to load the restored settings.');
  }

  return {
    ok: true,
    restoredAt: Date.now(),
    backup: {
      id: source.id,
      label: cleanText(archive.manifest.label, MAX_LABEL),
      createdAt: Number(archive.manifest.createdAt) || null,
      bytes: source.bytes,
      scopes: available,
    },
    scopes: selected.map((scope) => ({
      scope,
      label: SCOPE_LABELS[scope],
      mode: modeFor(scope),
      rows: rowsByScope[scope] ?? 0,
    })),
    restartRecommended: selected.includes('settings') || selected.includes('permissions'),
    safetyBackup: {
      id: safety.id,
      filename: safety.filename,
      bytes: safety.bytes,
      createdAt: safety.createdAt,
    },
    warnings,
  };
}

// ---- Migration wizard -------------------------------------------------------------------------

// A bundle is a normal archive with a migration purpose. It never carries credentials, so a file
// that ends up on a shared drive or a USB stick cannot leak a token.
export function exportMigrationBundle({ scopes, actor = null } = {}) {
  const scopeList = normalizeScopes(scopes);
  const archive = buildArchive({
    scopes: scopeList,
    label: 'Migration bundle',
    actor,
    includeSecrets: false,
    purpose: 'migration',
  });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const warnings = [...archive.manifest.warnings];
  if (scopeList.includes('monitoring')) {
    warnings.push('Monitor credentials stay on this host. On the new host, add them again in Monitoring.');
  }
  return {
    filename: `melon-migration-${stamp}.json.gz`,
    buffer: archive.buffer,
    bytes: archive.buffer.length,
    manifest: archive.manifest,
    scopes: scopeList.map((scope) => ({ scope, label: SCOPE_LABELS[scope], rows: archive.manifest.counts[scope] ?? 0 })),
    envVars: [...MIGRATION_ENV_VARS],
    checklist: [
      'Keep this bundle private. It holds server settings, not tokens.',
      'Install Node.js 22.13 or newer on the new host and run npm install.',
      'Start Melon once so it creates data/melon.db, then stop it.',
      'Open the Backups page in the dashboard and restore this bundle.',
      'Set each environment variable below in the new .env. The bundle has names, never values.',
      'Keep MELON_SECRET_KEY the same, or monitor credentials cannot be read on the new host.',
      'Add the new dashboard address to OAuth2 redirects in the Discord Developer Portal.',
      'Invite the bot to each server again with the invite link Melon prints on start.',
      'Upload the branding images again in Branding. Images are not part of a bundle.',
      'Open the dashboard and run one command in Discord to confirm everything works.',
    ],
    notes: [
      'Restoring this bundle writes the selected scopes and keeps a safety backup of the current data.',
      'Settings are restored as saved. Discord channel, role and message IDs must still exist on the servers.',
    ],
    warnings,
  };
}

// Reports how an imported bundle would land: what is new, what would be updated and what is missing
// on this host. Writes nothing.
export function validateMigrationImport(buffer) {
  const report = inspectBackup(buffer);
  if (!report.ok) {
    return { ok: false, compatible: report.compatible, summary: null, conflicts: [], warnings: report.warnings, errors: report.errors };
  }

  const conflicts = [];
  let inserts = 0;
  let updates = 0;

  // The preview above already lists row counts per table. Overlap is measured table by table.
  const source = loadBackupSource(buffer);
  const archive = parseArchive(source.buffer);
  for (const scope of report.scopes) {
    const tables = archive.data[scope]?.tables;
    if (!isObject(tables)) continue;
    for (const [table, rows] of Object.entries(tables)) {
      if (!Array.isArray(rows) || !rows.length) continue;
      const entry = { scope, table, incomingRows: rows.length, currentRows: 0, updates: 0, inserts: rows.length, scanned: false, missingTable: false };
      if (!tableExists(table)) {
        entry.missingTable = true;
        conflicts.push(entry);
        continue;
      }
      const pk = primaryKeyColumns(table);
      if (!pk.length) {
        entry.currentRows = Number(sql(`SELECT COUNT(*) AS n FROM ${quote(table)}`).get()?.n) || 0;
        conflicts.push(entry);
        continue;
      }
      entry.currentRows = Number(sql(`SELECT COUNT(*) AS n FROM ${quote(table)}`).get()?.n) || 0;
      const current = new Set();
      const scanned = sql(`SELECT ${pk.map(quote).join(', ')} FROM ${quote(table)} LIMIT ${MAX_ROWS_SCANNED + 1}`).all();
      entry.scanned = scanned.length <= MAX_ROWS_SCANNED;
      for (const row of scanned) current.add(pk.map((column) => String(row[column])).join('\u0000'));
      for (const row of rows) {
        if (!pk.every((column) => Object.hasOwn(row, column))) continue;
        const key = pk.map((column) => String(row[column])).join('\u0000');
        if (current.has(key)) entry.updates += 1;
      }
      entry.inserts = entry.incomingRows - entry.updates;
      updates += entry.updates;
      inserts += entry.inserts;
      conflicts.push(entry);
    }
  }

  return {
    ok: true,
    compatible: report.compatible,
    bundle: {
      label: cleanText(report.manifest?.label, MAX_LABEL),
      appVersion: report.manifest?.appVersion ?? null,
      createdAt: Number(report.manifest?.createdAt) || null,
      scopes: report.scopes,
      includeSecrets: report.manifest?.includeSecrets === true,
    },
    summary: { scopes: report.scopes.length, rows: report.preview.totalRows, inserts, updates },
    conflicts,
    warnings: report.warnings,
    errors: [],
  };
}

// ---- Scheduled automatic backups --------------------------------------------------------------

const SCHEDULE_KEY = 'backup:schedule';
const SCHEDULE_TICK_MS = 60_000;
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 24 * 30;
const MAX_RETENTION = 100;

const SCHEDULE_DEFAULTS = Object.freeze({
  enabled: false,
  intervalHours: 24,
  retention: 7,
  scopes: BACKUP_SCOPES,
  includeSecrets: false,
  label: 'Automatic backup',
  lastRunAt: null,
  lastBackupId: null,
  lastError: null,
  nextRunAt: null,
});

const SCHEDULE_INPUT_KEYS = new Set(['enabled', 'intervalHours', 'retention', 'scopes', 'includeSecrets', 'label']);

function scheduleInterval(schedule) {
  return Math.max(MIN_INTERVAL_HOURS, Math.min(MAX_INTERVAL_HOURS, schedule.intervalHours));
}

function sanitizeSchedule(raw) {
  const schedule = { ...SCHEDULE_DEFAULTS, scopes: [...BACKUP_SCOPES] };
  if (isObject(raw)) {
    if (typeof raw.enabled === 'boolean') schedule.enabled = raw.enabled;
    if (Number.isInteger(raw.intervalHours) && raw.intervalHours >= MIN_INTERVAL_HOURS && raw.intervalHours <= MAX_INTERVAL_HOURS) {
      schedule.intervalHours = raw.intervalHours;
    }
    if (Number.isInteger(raw.retention) && raw.retention >= 1 && raw.retention <= MAX_RETENTION) {
      schedule.retention = raw.retention;
    }
    try {
      if (raw.scopes !== undefined) schedule.scopes = normalizeScopes(raw.scopes);
    } catch {
      schedule.scopes = [...BACKUP_SCOPES];
    }
    if (typeof raw.includeSecrets === 'boolean') schedule.includeSecrets = raw.includeSecrets;
    if (typeof raw.label === 'string') schedule.label = normalizeLabel(raw.label, SCHEDULE_DEFAULTS.label);
    if (Number.isFinite(raw.lastRunAt) && raw.lastRunAt > 0) schedule.lastRunAt = Math.round(raw.lastRunAt);
    if (typeof raw.lastBackupId === 'string' && BACKUP_ID_RE.test(raw.lastBackupId)) schedule.lastBackupId = raw.lastBackupId;
    if (typeof raw.lastError === 'string' && raw.lastError.trim()) schedule.lastError = cleanText(raw.lastError, 300);
    if (Number.isFinite(raw.nextRunAt) && raw.nextRunAt > 0) schedule.nextRunAt = Math.round(raw.nextRunAt);
  }

  const intervalMs = scheduleInterval(schedule) * 3_600_000;
  if (!schedule.enabled) schedule.nextRunAt = null;
  else if (!Number.isFinite(schedule.nextRunAt) || schedule.nextRunAt <= 0) {
    schedule.nextRunAt = (schedule.lastRunAt ?? Date.now()) + intervalMs;
  }
  return { ...schedule, scopes: [...schedule.scopes] };
}

export function getBackupSchedule() {
  const stored = kv.get(SCHEDULE_KEY);
  return sanitizeSchedule(stored);
}

function writeSchedule(schedule) {
  kv.set(SCHEDULE_KEY, {
    enabled: schedule.enabled,
    intervalHours: schedule.intervalHours,
    retention: schedule.retention,
    scopes: [...schedule.scopes],
    includeSecrets: schedule.includeSecrets,
    label: schedule.label,
    lastRunAt: schedule.lastRunAt,
    lastBackupId: schedule.lastBackupId,
    lastError: schedule.lastError,
    nextRunAt: schedule.nextRunAt,
  });
  return sanitizeSchedule(schedule);
}

export function saveBackupSchedule(patch = {}) {
  if (!isObject(patch)) throw new UserError('Send the backup schedule as an object.');
  const keys = Object.keys(patch);
  if (!keys.length) throw new UserError('No schedule settings were changed.');
  for (const key of keys) {
    if (!SCHEDULE_INPUT_KEYS.has(key)) throw new UserError(`"${key}" is not a backup schedule setting.`);
  }

  const current = getBackupSchedule();
  const next = { ...current, scopes: [...current.scopes] };
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw new UserError('Scheduled backups must be on or off.');
    next.enabled = patch.enabled;
  }
  if (patch.intervalHours !== undefined) {
    if (!Number.isInteger(patch.intervalHours) || patch.intervalHours < MIN_INTERVAL_HOURS || patch.intervalHours > MAX_INTERVAL_HOURS) {
      throw new UserError(`The interval must be a whole number of hours from ${MIN_INTERVAL_HOURS} to ${MAX_INTERVAL_HOURS}.`);
    }
    next.intervalHours = patch.intervalHours;
  }
  if (patch.retention !== undefined) {
    if (!Number.isInteger(patch.retention) || patch.retention < 1 || patch.retention > MAX_RETENTION) {
      throw new UserError(`Keep between 1 and ${MAX_RETENTION} automatic backups.`);
    }
    next.retention = patch.retention;
  }
  if (patch.scopes !== undefined) next.scopes = normalizeScopes(patch.scopes);
  if (patch.includeSecrets !== undefined) {
    if (typeof patch.includeSecrets !== 'boolean') throw new UserError('Include secrets must be on or off.');
    next.includeSecrets = patch.includeSecrets;
  }
  if (patch.label !== undefined) next.label = normalizeLabel(patch.label, SCHEDULE_DEFAULTS.label);

  if (next.enabled && (patch.enabled === true || patch.intervalHours !== undefined)) {
    next.nextRunAt = (next.lastRunAt ?? Date.now()) + next.intervalHours * 3_600_000;
  }
  if (!next.enabled) next.nextRunAt = null;
  return writeSchedule(next);
}

// Only automatic backups are pruned; a manual or safety backup is never deleted by the scheduler.
export function pruneAutomaticBackups(keep) {
  const retention = Number.isInteger(keep) ? Math.max(1, Math.min(MAX_RETENTION, keep)) : getBackupSchedule().retention;
  const automatic = listBackups().filter((entry) => entry.purpose === 'automatic');
  const removed = [];
  for (const stale of automatic.slice(retention)) {
    try {
      deleteBackup(stale.id);
      removed.push(stale.id);
    } catch (error) {
      console.warn(`[backup] Could not prune ${stale.id}: ${error.message}`);
    }
  }
  return removed;
}

export function runScheduledBackupNow() {
  const schedule = getBackupSchedule();
  const backup = createBackup({
    scopes: schedule.scopes,
    label: schedule.label,
    actor: 'scheduler',
    includeSecrets: schedule.includeSecrets,
    purpose: 'automatic',
  });
  const pruned = pruneAutomaticBackups(schedule.retention);
  writeSchedule({
    ...schedule,
    lastRunAt: backup.createdAt,
    lastBackupId: backup.id,
    lastError: null,
    nextRunAt: backup.createdAt + schedule.intervalHours * 3_600_000,
  });
  return {
    backup: { id: backup.id, filename: backup.filename, bytes: backup.bytes, createdAt: backup.createdAt, scopes: backup.scopes },
    pruned,
  };
}

let schedulerTimer = null;
let schedulerBusy = false;

function schedulerTick() {
  if (schedulerBusy) return;
  const schedule = getBackupSchedule();
  if (!schedule.enabled) return;
  if (Number.isFinite(schedule.nextRunAt) && Date.now() < schedule.nextRunAt) return;

  schedulerBusy = true;
  try {
    const result = runScheduledBackupNow();
    console.log(`[backup] Automatic backup ${result.backup.id} saved (${result.backup.bytes} bytes).`);
  } catch (error) {
    const message = cleanText(error?.message ?? 'The automatic backup failed.', 300);
    console.warn(`[backup] Automatic backup failed: ${message}`);
    // Try again in an hour even if the normal interval is longer, so a temporary problem heals.
    writeSchedule({ ...schedule, lastError: message, nextRunAt: Date.now() + 3_600_000 });
  } finally {
    schedulerBusy = false;
  }
}

export function startBackupScheduler() {
  if (schedulerTimer) {
    const schedule = getBackupSchedule();
    return { running: true, enabled: schedule.enabled, nextRunAt: schedule.nextRunAt };
  }
  schedulerTimer = setInterval(schedulerTick, SCHEDULE_TICK_MS);
  schedulerTimer.unref?.();
  const schedule = getBackupSchedule();
  return { running: true, enabled: schedule.enabled, nextRunAt: schedule.nextRunAt };
}

export function stopBackupScheduler() {
  if (!schedulerTimer) return { running: false };
  clearInterval(schedulerTimer);
  schedulerTimer = null;
  return { running: false };
}

export default {
  BACKUP_SCOPES,
  BACKUP_FORMAT_VERSION,
  MIGRATION_ENV_VARS,
  createBackup,
  listBackups,
  getBackupPath,
  deleteBackup,
  inspectBackup,
  restoreBackup,
  exportMigrationBundle,
  validateMigrationImport,
  getBackupSchedule,
  saveBackupSchedule,
  startBackupScheduler,
  stopBackupScheduler,
  runScheduledBackupNow,
  pruneAutomaticBackups,
};
