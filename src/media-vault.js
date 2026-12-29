// Media evidence vault: a per-guild, content-addressed store for screenshots and text evidence.
//
// Everything here fails closed. Only five MIME types are accepted, and none of them can run code:
// SVG, HTML and JavaScript are not on the list, so a stored file stays inert even if it is ever
// opened by something careless. Image bytes must carry the magic bytes of the type they claim, size
// is capped per file and per guild, and the name on disk is the SHA-256 of the bytes rather than
// anything a user typed. Downloads go through the SSRF guard in security-net.js, so a link can
// never reach the local network.
//
// Files live in `join(dataDir, 'vault', '<guild>', '<sha256>.<ext>')` and the row in `vault_media`
// (see migration v5) holds the metadata. Identical bytes are stored once and shared by every row
// that references them; the file is only removed when the last row pointing at it is deleted.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { db, dataDir, sql } from './db.js';
import { assertSafeHostDns } from './security-net.js';
import { UserError } from './util.js';

export const MAX_VAULT_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_VAULT_GUILD_BYTES = 100 * 1024 * 1024;

// The complete allowlist. `kind` is only used for presentation.
export const VAULT_MIME_TYPES = Object.freeze({
  'image/png': { extension: 'png', kind: 'image' },
  'image/jpeg': { extension: 'jpg', kind: 'image' },
  'image/webp': { extension: 'webp', kind: 'image' },
  'image/gif': { extension: 'gif', kind: 'image' },
  'text/plain': { extension: 'txt', kind: 'text' },
});

const MAX_NAME_LENGTH = 200;
const MAX_URL_LENGTH = 2048;
const GUILD_ID_RE = /^\d{1,32}$/;
const STORAGE_PATH_RE = /^\d{1,32}\/[0-9a-f]{64}\.[a-z0-9]{1,5}$/;
const DOWNLOAD_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;
const DOWNLOAD_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,text/plain;q=0.9';

const MIME_ALIASES = new Map([
  ['image/jpg', 'image/jpeg'],
  ['image/pjpeg', 'image/jpeg'],
  ['text/txt', 'text/plain'],
]);

// ---- Schema ------------------------------------------------------------------------------------
//
// The table itself is created by migration v5 in migrations.js. This is an exact copy of that DDL,
// kept so the module also works on a fresh database before the bot has run its migrations. It is
// CREATE TABLE IF NOT EXISTS only: it never alters or widens the table the migration owns.

let schemaReady = false;

function ensureSchema() {
  if (schemaReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_media (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime TEXT,
      size INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT,
      storage_path TEXT,
      url TEXT,
      uploaded_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_vault_media_guild ON vault_media (guild_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_vault_media_hash ON vault_media (guild_id, sha256);
  `);
  schemaReady = true;
}

// ---- Paths -------------------------------------------------------------------------------------

function requireGuildId(guildId) {
  const text = String(guildId ?? '').trim();
  if (!GUILD_ID_RE.test(text)) throw new UserError('Pick a server first.');
  return text;
}

function vaultRoot() {
  return resolve(dataDir, 'vault');
}

// The one place a path is built from parts. `resolve` collapses `..` before the boundary test, so a
// hostile guild ID or hash can never reach a file outside the folder.
function safeJoin(root, ...parts) {
  const base = resolve(root);
  const target = resolve(base, ...parts);
  if (target !== base && !target.startsWith(base + sep)) {
    throw new UserError('That file path is not allowed.');
  }
  return target;
}

function canonical(path) {
  const real = realpathSync(path);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

// Creates the guild folder and proves it really sits inside the vault, so a symlink planted where
// the folder should be cannot redirect writes somewhere else.
function prepareGuildFolder(guildId) {
  const root = vaultRoot();
  const folder = safeJoin(root, guildId);
  mkdirSync(folder, { recursive: true });
  const rootReal = canonical(root);
  const folderReal = canonical(folder);
  if (folderReal !== rootReal && !folderReal.startsWith(rootReal + sep)) {
    throw new UserError('That server folder is not allowed inside the media vault.');
  }
  return folder;
}

// ---- MIME and content checks -------------------------------------------------------------------

function normalizeMime(value) {
  const raw = String(value ?? '').split(';')[0].trim().toLowerCase();
  if (raw === '') return '';
  return MIME_ALIASES.get(raw) ?? raw;
}

function sniffMime(buffer) {
  if (!buffer || buffer.length < 4) return null;
  if (buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  const head = buffer.slice(0, 6).toString('latin1');
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (buffer.length >= 12 && buffer.slice(0, 4).toString('latin1') === 'RIFF'
    && buffer.slice(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

// True when the bytes really are the type they claim to be, so a renamed file never gets in.
function magicMatches(mime, buffer) {
  switch (mime) {
    case 'image/png':
      return buffer.length >= 8
        && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
        && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a;
    case 'image/jpeg':
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/gif': {
      const head = buffer.slice(0, 6).toString('latin1');
      return head === 'GIF87a' || head === 'GIF89a';
    }
    case 'image/webp':
      return buffer.length >= 12 && buffer.slice(0, 4).toString('latin1') === 'RIFF'
        && buffer.slice(8, 12).toString('latin1') === 'WEBP';
    case 'text/plain':
      return looksLikePlainText(buffer);
    default:
      return false;
  }
}

// Plain text only: valid UTF-8, no NUL and no control bytes, and not actually a markup document that
// a future page could mistake for content.
function looksLikePlainText(buffer) {
  if (buffer.includes(0)) return false;
  for (const byte of buffer) {
    if (byte < 0x09) return false;
    if (byte > 0x0d && byte < 0x20) return false;
    if (byte === 0x7f) return false;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return false;
  }
  return !/^\s*<(?:!doctype|html|svg|script|\?xml)/i.test(text);
}

// Works out which allowlisted type the bytes are, or refuses. The caller's declaration is preferred
// but never trusted on its own: the magic bytes always get the last word.
function resolveMime(declaredValue, buffer) {
  const declared = normalizeMime(declaredValue);
  const mime = VAULT_MIME_TYPES[declared] ? declared : sniffMime(buffer) ?? '';
  if (mime === '') {
    throw new UserError('I can only keep PNG, JPEG, WebP, GIF or plain text files, and this is none of those.');
  }
  if (!VAULT_MIME_TYPES[mime]) {
    throw new UserError(`I can only keep ${Object.keys(VAULT_MIME_TYPES).join(', ')} files, not ${mime}.`);
  }
  if (!magicMatches(mime, buffer)) {
    throw new UserError(`That file does not look like a real ${mime} file, so I did not keep it.`);
  }
  return mime;
}

// ---- Value helpers -----------------------------------------------------------------------------

function safeName(value, fallback) {
  const raw = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, ' ')
    .replace(/[<>:"|?*]/g, '')
    .trim();
  const cleaned = raw.replace(/^\.+/, '').trim();
  if (cleaned === '') return fallback;
  return cleaned.slice(0, MAX_NAME_LENGTH);
}

function optionalSnowflake(value) {
  const text = String(value ?? '').trim();
  return /^\d{1,32}$/.test(text) ? text : null;
}

function optionalSourceUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (text.length > MAX_URL_LENGTH) throw new UserError('The source link is too long.');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new UserError('The source link is not a valid address.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UserError('The source link must start with http:// or https://.');
  }
  if (url.username || url.password) throw new UserError('The source link must not contain a username or password.');
  return url.toString();
}

function requireBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  throw new UserError('The file contents are missing.');
}

function sizeLabel(bytes) {
  const mb = bytes / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

// ---- Reading rows ------------------------------------------------------------------------------

function filePathFor(storagePath) {
  if (typeof storagePath !== 'string' || !STORAGE_PATH_RE.test(storagePath)) return null;
  try {
    return safeJoin(vaultRoot(), ...storagePath.split('/'));
  } catch {
    return null;
  }
}

function present(row) {
  const mime = normalizeMime(row.mime);
  const filePath = filePathFor(row.storage_path);
  let exists = false;
  if (filePath) {
    try {
      exists = existsSync(filePath);
    } catch {
      exists = false;
    }
  }
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    name: row.name,
    mime: mime || null,
    kind: VAULT_MIME_TYPES[mime]?.kind ?? 'file',
    size: Number(row.size) || 0,
    sha256: row.sha256 ?? null,
    storagePath: row.storage_path ?? null,
    filePath,
    exists,
    url: row.url ?? null,
    uploadedBy: row.uploaded_by ?? null,
    createdAt: Number(row.created_at) || 0,
  };
}

function rowFor(guildId, id) {
  return sql('SELECT * FROM vault_media WHERE guild_id = ? AND id = ?').get(guildId, id) ?? null;
}

function requireId(id) {
  const number = Number(id);
  if (!Number.isSafeInteger(number) || number <= 0) throw new UserError('That vault file number is not valid.');
  return number;
}

// Stored bytes per guild. Rows that share a file (identical content) are counted once, so this is
// what the folder really costs rather than what the rows add up to.
function guildUsage(guildId) {
  const row = sql(
    `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM (
       SELECT storage_path, MAX(size) AS size FROM vault_media WHERE guild_id = ? GROUP BY storage_path
     )`,
  ).get(guildId);
  return { files: Number(row?.files ?? 0), bytes: Number(row?.bytes ?? 0) };
}

function rowCount(guildId) {
  const row = sql('SELECT COUNT(*) AS count FROM vault_media WHERE guild_id = ?').get(guildId);
  return Number(row?.count ?? 0);
}

// ---- Store -------------------------------------------------------------------------------------

export function storeVaultMedia(guildId, {
  buffer,
  filename = '',
  mimeType = '',
  sourceUrl = null,
  uploaderId = null,
} = {}) {
  const guild = requireGuildId(guildId);
  ensureSchema();

  const bytes = requireBuffer(buffer);
  if (bytes.length === 0) throw new UserError('That file is empty, so there is nothing to keep.');
  if (bytes.length > MAX_VAULT_FILE_BYTES) {
    throw new UserError(`That file is larger than ${sizeLabel(MAX_VAULT_FILE_BYTES)} per file.`);
  }

  const mime = resolveMime(mimeType, bytes);
  const url = optionalSourceUrl(sourceUrl);
  const uploader = optionalSnowflake(uploaderId);

  const digest = createHash('sha256').update(bytes).digest('hex');
  const extension = VAULT_MIME_TYPES[mime].extension;
  const storagePath = `${guild}/${digest}.${extension}`;
  const filePath = safeJoin(vaultRoot(), guild, `${digest}.${extension}`);
  const name = safeName(filename, `${digest.slice(0, 12)}.${extension}`);

  let deduplicated = existsSync(filePath);
  if (!deduplicated) {
    const usage = guildUsage(guild);
    if (usage.bytes + bytes.length > MAX_VAULT_GUILD_BYTES) {
      throw new UserError(
        `This server is using ${sizeLabel(usage.bytes)} of its ${sizeLabel(MAX_VAULT_GUILD_BYTES)} media vault. `
        + 'Delete some old files before adding more.',
      );
    }
    prepareGuildFolder(guild);
    try {
      // 'wx' makes a race with a second upload of the same bytes harmless: whoever loses reuses the file.
      writeFileSync(filePath, bytes, { flag: 'wx', mode: 0o640 });
    } catch (error) {
      if (error && error.code === 'EEXIST') deduplicated = true;
      else throw new UserError('That file could not be saved to the media vault. Check the disk and try again.');
    }
  }

  const result = sql(
    `INSERT INTO vault_media (guild_id, name, mime, size, sha256, storage_path, url, uploaded_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(guild, name, mime, bytes.length, digest, storagePath, url, uploader, Date.now());

  const stored = getVaultMedia(guild, Number(result?.lastInsertRowid ?? 0));
  if (!stored) throw new UserError('The file was saved but its record could not be read back.');
  return { ...stored, deduplicated };
}

// ---- Store from a link -------------------------------------------------------------------------

// One hop, checked without trusting the previous hop: a redirect is just a new target that has to
// pass the same guard. assertSafeHostDns resolves the name and refuses any internal address.
async function assertDownloadTarget(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UserError('Only http:// and https:// links can be downloaded.');
  }
  if (url.username || url.password) {
    throw new UserError('The link must not contain a username or password.');
  }
  const host = url.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (host === '') throw new UserError('That link has no host name.');
  try {
    await assertSafeHostDns(host);
  } catch (error) {
    if (error instanceof UserError) {
      throw new UserError('That link points at a private or internal address, so it cannot be downloaded.');
    }
    throw error;
  }
}

async function fetchWithGuard(input) {
  let current = input;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertDownloadTarget(current);
    let response;
    try {
      response = await fetch(current, {
        redirect: 'manual',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        headers: { accept: DOWNLOAD_ACCEPT },
      });
    } catch {
      throw new UserError('I could not reach that link.');
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      try {
        await response.body?.cancel();
      } catch {
        // the body may already be closed
      }
      if (!location) throw new UserError('That link redirected without saying where to.');
      if (hop === MAX_REDIRECTS) throw new UserError('That link redirects too many times.');
      try {
        current = new URL(location, current);
      } catch {
        throw new UserError('That link redirects to an address I could not read.');
      }
      continue;
    }
    if (!response.ok) throw new UserError(`I could not download that file (the server said ${response.status}).`);
    return response;
  }
  throw new UserError('That link redirects too many times.');
}

// Reads the body while stopping the moment it grows past the per-file cap, so a huge or endless
// response can never fill memory or the disk.
async function readCapped(response) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_VAULT_FILE_BYTES) {
    throw new UserError(`That file is larger than ${sizeLabel(MAX_VAULT_FILE_BYTES)} per file.`);
  }
  if (!response.body) {
    const whole = Buffer.from(await response.arrayBuffer());
    if (whole.length > MAX_VAULT_FILE_BYTES) {
      throw new UserError(`That file is larger than ${sizeLabel(MAX_VAULT_FILE_BYTES)} per file.`);
    }
    return whole;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_VAULT_FILE_BYTES) {
      try {
        await reader.cancel();
      } catch {
        // already closed
      }
      throw new UserError(`That file is larger than ${sizeLabel(MAX_VAULT_FILE_BYTES)} per file.`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

function filenameFromUrl(url, extension) {
  try {
    const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
    const decoded = decodeURIComponent(last);
    return decoded === '' ? `download.${extension}` : decoded;
  } catch {
    return `download.${extension}`;
  }
}

export async function storeVaultMediaFromUrl(guildId, url, meta = {}) {
  const guild = requireGuildId(guildId);
  ensureSchema();

  if (typeof url !== 'string' || url.trim() === '') throw new UserError('Give me a link to download.');
  if (url.trim().length > MAX_URL_LENGTH) throw new UserError('That link is too long.');
  let target;
  try {
    target = new URL(url.trim());
  } catch {
    throw new UserError('That link is not a valid address.');
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new UserError('Only http:// and https:// links can be downloaded.');
  }

  const response = await fetchWithGuard(target);
  let bytes;
  try {
    bytes = await readCapped(response);
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError('The download stopped before the file was complete.');
  }
  if (bytes.length === 0) throw new UserError('That link returned an empty file.');

  // The server's own Content-Type is a hint only; resolveMime verifies the bytes either way.
  const mime = resolveMime(response.headers.get('content-type'), bytes);
  const extension = VAULT_MIME_TYPES[mime].extension;

  return storeVaultMedia(guild, {
    buffer: bytes,
    filename: meta.filename ?? filenameFromUrl(target, extension),
    mimeType: mime,
    sourceUrl: meta.sourceUrl ?? target.toString(),
    uploaderId: meta.uploaderId ?? null,
  });
}

// ---- Read --------------------------------------------------------------------------------------

export function listVaultMedia(guildId, { caseId = null, limit = 50, offset = 0, mime = '' } = {}) {
  const guild = requireGuildId(guildId);
  ensureSchema();

  const requested = Number(limit);
  const size = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), 200) : 50;
  const from = Number.isFinite(Number(offset)) && Number(offset) > 0 ? Math.trunc(Number(offset)) : 0;

  const where = ['guild_id = ?'];
  const params = [guild];
  const wanted = normalizeMime(mime);
  if (wanted !== '') {
    where.push('mime = ?');
    params.push(wanted);
  }

  return sql(
    `SELECT * FROM vault_media WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`,
  ).all(...params, size, from).map(present);
}

export function getVaultMedia(guildId, id) {
  const guild = requireGuildId(guildId);
  ensureSchema();
  const row = rowFor(guild, requireId(id));
  return row ? present(row) : null;
}

export function getVaultStats(guildId) {
  const guild = requireGuildId(guildId);
  ensureSchema();
  const usage = guildUsage(guild);
  return {
    count: rowCount(guild),
    files: usage.files,
    bytes: usage.bytes,
    quotaBytes: MAX_VAULT_GUILD_BYTES,
    remainingBytes: Math.max(0, MAX_VAULT_GUILD_BYTES - usage.bytes),
    maxFileBytes: MAX_VAULT_FILE_BYTES,
  };
}

// Returns the stored bytes, so callers never build a path themselves.
export function readVaultMediaFile(guildId, id) {
  const media = getVaultMedia(guildId, id);
  if (!media) throw new UserError('There is no file with that number in the vault.');
  if (!media.filePath || !media.exists) throw new UserError('That file is missing from the vault folder.');
  return { ...media, buffer: readFileSync(media.filePath), sizeOnDisk: statSync(media.filePath).size };
}

// ---- Delete ------------------------------------------------------------------------------------

export function deleteVaultMedia(guildId, id) {
  const guild = requireGuildId(guildId);
  ensureSchema();
  const number = requireId(id);

  const row = rowFor(guild, number);
  if (!row) throw new UserError('There is no file with that number in the vault.');

  sql('DELETE FROM vault_media WHERE guild_id = ? AND id = ?').run(guild, number);

  // The shared file goes only when no row anywhere still points at it.
  let fileRemoved = false;
  const storagePath = row.storage_path;
  const stillUsed = typeof storagePath === 'string'
    ? sql('SELECT COUNT(*) AS count FROM vault_media WHERE storage_path = ?').get(storagePath)
    : null;

  if (storagePath && Number(stillUsed?.count ?? 0) === 0) {
    const filePath = filePathFor(storagePath);
    if (filePath) {
      try {
        unlinkSync(filePath);
        fileRemoved = true;
      } catch {
        // The row is gone; a file that cannot be removed is reported, not thrown.
        fileRemoved = false;
      }
    }
  }

  return { deleted: true, id: number, fileRemoved };
}
