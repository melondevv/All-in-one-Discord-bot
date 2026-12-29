// White-label branding for the dashboard and for the bot's own Discord profile.
//
// Three separate pieces live here, all owner-only:
//   - Dashboard branding: names, colors, links, Open Graph tags and uploaded images. Every value is
//     validated on save and escaped again when it is rendered, so a bad value can never inject HTML.
//   - Uploaded images: raster PNG/JPEG/WebP/ICO only (SVG can carry script), checked by magic bytes
//     and size, written under data/branding with a fixed name per slot (no path traversal).
//   - Bot profile: username, avatar, description and a rotating status with placeholders.
// Plus the custom-domain settings and an honest diagnostic that only reports what the bot can see.
//
// The dashboard's HTML is built without any inline script or style, so the existing Content
// Security Policy still holds. Downloaded images are served from this site, so the CSP needs no
// third-party host beyond Discord's CDN.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActivityType, DiscordAPIError } from 'discord.js';
import config from '../config.js';
import { dataDir, kv } from './db.js';
import { getScopeConfig, publishConfig, saveDraft } from './customization-store.js';
import { sanitizeCss } from './dashboard/branding.js';
import { SettingsError } from './settings.js';
import { dashboardPort, UserError } from './util.js';

// Root-level `branding/` files are local overrides that the updater never overwrites.
export const LOCAL_BRANDING_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)), 'branding');
const LOCAL_CSS_LIMIT = 200_000;

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const LICENSE_URL = 'https://www.gnu.org/licenses/gpl-3.0.html';

// ---------------------------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function fail(path, message) {
  throw new SettingsError(`${path}: ${message}`);
}

// Control characters and bidi overrides are removed: they can hide text or reverse it.
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

function cleanText(value) {
  return value.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '').trim();
}

function checkText(value, path, max, min = 0) {
  if (typeof value !== 'string') fail(path, 'must be text');
  const clean = cleanText(value);
  if (clean.length > max) fail(path, `must be ${max} characters or fewer`);
  if (clean.length < min) fail(path, min === 1 ? 'cannot be empty' : `must be at least ${min} characters`);
  return clean;
}

const checkBool = (value, path) => (typeof value === 'boolean' ? value : fail(path, 'must be on or off'));

function checkInt(value, path, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) fail(path, `must be a whole number from ${min} to ${max}`);
  return value;
}

function checkPick(value, path, values) {
  if (typeof value !== 'string' || !values.includes(value)) fail(path, `must be one of: ${values.join(', ')}`);
  return value;
}

const BAD_URL_CHARS = /[\s<>"'`\\]/;

function checkUrl(value, path, { httpsOnly = true, max = 500 } = {}) {
  if (typeof value !== 'string') fail(path, 'must be a link');
  const clean = value.trim();
  if (!clean) return '';
  if (clean.length > max) fail(path, `must be ${max} characters or fewer`);
  if (BAD_URL_CHARS.test(clean)) fail(path, 'must be a link without spaces');
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    fail(path, 'must be a full link like https://example.com');
  }
  if (httpsOnly ? parsed.protocol !== 'https:' : !['http:', 'https:'].includes(parsed.protocol)) {
    fail(path, httpsOnly ? 'must start with https://' : 'must start with http:// or https://');
  }
  if (parsed.username || parsed.password) fail(path, 'must not include a username or password');
  if (!parsed.hostname) fail(path, 'must include a host name');
  return clean.replace(/\/+$/, '') || clean;
}

const CDN_IMAGE = /^https:\/\/cdn\.discordapp\.com\/[^\s<>"'`\\]+$/i;
// An image uploaded through the asset store. The name is fixed per slot, never user input.
const LOCAL_IMAGE = /^\/branding\/(?:logo|favicon|login-logo|login-bg|og-image)\.(?:png|jpg|jpeg|webp|ico)$/;
// A same-origin static image, either from the public folder or a preserved branding/ file.
const LOCAL_STATIC_IMAGE = /^\/(?:local-branding\/)?[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpg|jpeg|webp|ico)$/i;

// Images may only come from Discord's CDN or from this site's own upload folder. No other host,
// and never a data: URL, because the dashboard's CSP allows nothing else.
function checkImageUrl(value, path) {
  if (typeof value !== 'string') fail(path, 'must be a link');
  const clean = value.trim();
  if (!clean) return '';
  if (LOCAL_IMAGE.test(clean)) return clean;
  if (LOCAL_STATIC_IMAGE.test(clean) && !clean.includes('..')) return clean;
  if (CDN_IMAGE.test(clean) && clean.length <= 500) return clean;
  fail(path, 'must be an https link on cdn.discordapp.com, an uploaded /branding/ image or a local image');
}

const checkColor = (value, path) =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim().toLowerCase() : fail(path, 'must be a hex color like #3fb950');

// ---------------------------------------------------------------------------------------------
// Dashboard branding schema
// ---------------------------------------------------------------------------------------------

export const LOADING_STYLES = Object.freeze(['skeleton', 'spinner', 'bar', 'pulse']);

// Defaults are neutral so a rebranded copy never shows another product's name. The dashboard name
// falls back to config.js brand name through brandingDefaults().
export const BRANDING_DEFAULTS = Object.freeze({
  dashboardName: 'Dashboard',
  siteTitle: '',
  siteDescription: '',
  logoUrl: '',
  faviconUrl: '',
  loginLogoUrl: '',
  loginBgUrl: '',
  loginWelcome: '',
  loadingText: 'Loading…',
  loadingStyle: 'skeleton',
  footerText: '',
  footerLinks: [],
  supportUrl: '',
  docsUrl: '',
  contactInfo: '',
  errorPageTitle: 'Something went wrong',
  errorPageMessage: 'This page could not be shown. Try again, or ask the bot owner for help.',
  maintenanceTitle: 'Back soon',
  maintenanceMessage: 'The dashboard is being updated. Try again in a few minutes.',
  themeColor: '#070a08',
  ogTitle: '',
  ogDescription: '',
  ogImageUrl: '',
  // The GPL-3.0 notice is part of the license, so it is always kept.
  preserveLicenseNotice: true,
});

function brandingDefaults() {
  const name = typeof config.brand?.name === 'string' && config.brand.name ? config.brand.name : 'Melon';
  return {
    ...BRANDING_DEFAULTS,
    dashboardName: `${name} Dashboard`,
    siteDescription: `Dashboard for your ${name} Discord bot.`,
    footerLinks: [],
  };
}

function checkFooterLinks(value, path) {
  if (!Array.isArray(value) || value.length > 6) fail(path, 'must be a list of up to 6 links');
  const seen = new Set();
  const links = [];
  value.forEach((item, index) => {
    const at = `${path}[${index + 1}]`;
    if (!isObject(item)) fail(at, 'must have a label and a url');
    for (const key of Object.keys(item)) {
      if (key !== 'label' && key !== 'url') fail(`${at}.${key}`, 'is not a link setting');
    }
    const label = checkText(item.label, `${at}.label`, 40, 1);
    const url = checkUrl(item.url, `${at}.url`);
    if (!url) fail(`${at}.url`, 'cannot be empty');
    if (seen.has(url)) return;
    seen.add(url);
    links.push({ label, url });
  });
  return links;
}

const BRANDING_CHECKS = {
  dashboardName: (value, path) => checkText(value, path, 60, 1),
  siteTitle: (value, path) => checkText(value, path, 80),
  siteDescription: (value, path) => checkText(value, path, 300),
  logoUrl: (value, path) => checkImageUrl(value, path),
  faviconUrl: (value, path) => checkImageUrl(value, path),
  loginLogoUrl: (value, path) => checkImageUrl(value, path),
  loginBgUrl: (value, path) => checkImageUrl(value, path),
  loginWelcome: (value, path) => checkText(value, path, 200),
  loadingText: (value, path) => checkText(value, path, 80),
  loadingStyle: (value, path) => checkPick(value, path, LOADING_STYLES),
  footerText: (value, path) => checkText(value, path, 200),
  footerLinks: checkFooterLinks,
  supportUrl: (value, path) => checkUrl(value, path),
  docsUrl: (value, path) => checkUrl(value, path),
  contactInfo: (value, path) => checkText(value, path, 200),
  errorPageTitle: (value, path) => checkText(value, path, 80, 1),
  errorPageMessage: (value, path) => checkText(value, path, 500),
  maintenanceTitle: (value, path) => checkText(value, path, 80, 1),
  maintenanceMessage: (value, path) => checkText(value, path, 1000),
  themeColor: checkColor,
  ogTitle: (value, path) => checkText(value, path, 80),
  ogDescription: (value, path) => checkText(value, path, 300),
  ogImageUrl: (value, path) => checkImageUrl(value, path),
  preserveLicenseNotice: (value, path) => {
    if (value !== true) fail(path, 'the GPL-3.0 license notice must stay on the dashboard');
    return true;
  },
};

const cloneBranding = (branding) => ({ ...branding, footerLinks: branding.footerLinks.map((link) => ({ ...link })) });

// Validates a partial update. Unknown keys and bad values are refused with a field path.
export function validateBrandingConfig(input) {
  if (!isObject(input)) fail('branding', 'must be an object');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    const check = BRANDING_CHECKS[key];
    if (!check) fail(key, 'is not a dashboard branding setting');
    out[key] = check(value, key);
  }
  return out;
}

// Optional local defaults from `branding/branding.json`, kept across updates. Saved dashboard
// settings still take priority over these.
export function localBrandingDefaults(dir = LOCAL_BRANDING_DIR) {
  const file = join(dir, 'branding.json');
  if (!existsSync(file)) return {};
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.warn(`[branding] Ignoring branding/branding.json: ${error.message}`);
    return {};
  }
  if (!isObject(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const check = BRANDING_CHECKS[key];
    if (!check) continue;
    try {
      out[key] = check(value, key);
    } catch (error) {
      console.warn(`[branding] Ignoring branding/branding.json (${error.message})`);
    }
  }
  return out;
}

// Extra same-origin CSS from `branding/dashboard.css`, served after /theme.css at /custom.css.
export function getLocalBrandingCss(dir = LOCAL_BRANDING_DIR) {
  const file = join(dir, 'dashboard.css');
  if (!existsSync(file)) return '';
  try {
    const raw = readFileSync(file, 'utf8');
    if (!raw.trim()) return '';
    if (raw.length > LOCAL_CSS_LIMIT) console.warn(`[branding] branding/dashboard.css is larger than ${LOCAL_CSS_LIMIT} bytes; extra CSS was trimmed.`);
    return sanitizeCss(raw, LOCAL_CSS_LIMIT).trim();
  } catch (error) {
    console.warn(`[branding] Could not read branding/dashboard.css: ${error.message}`);
    return '';
  }
}

// Resolves a file inside the preserved root `branding/` directory, never outside it.
export function getLocalBrandingFile(name, dir = LOCAL_BRANDING_DIR) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes('..')) return null;
  const root = resolve(dir);
  const full = resolve(root, name);
  if (!full.startsWith(`${root}${sep}`)) return null;
  return existsSync(full) ? full : null;
}

// Stored data is re-checked field by field: a bad or outdated value falls back to its default
// instead of breaking the page.
function loadBranding(stored) {
  const branding = { ...brandingDefaults(), ...localBrandingDefaults() };
  for (const [key, value] of Object.entries(stored)) {
    const check = BRANDING_CHECKS[key];
    if (!check) continue;
    try {
      branding[key] = check(value, key);
    } catch {
      // Keep the default.
    }
  }
  branding.preserveLicenseNotice = true;
  return branding;
}

export function getBrandingConfig() {
  return cloneBranding(loadBranding(readScope(SCOPES.branding)));
}

export function saveBrandingConfig(input, actor, { draft = false } = {}) {
  const patch = validateBrandingConfig(input);
  const next = { ...getBrandingConfig(), ...patch, preserveLicenseNotice: true };
  writeScope(SCOPES.branding, next, actor, draft);
  return cloneBranding(next);
}

// ---------------------------------------------------------------------------------------------
// Shared persistence
// ---------------------------------------------------------------------------------------------
// The customization store keeps drafts, published versions and the audit trail. A local copy in
// the database is written too, so this module still works (and still reads the last saved values)
// if the store is unavailable or its scope is unknown.

const SCOPES = Object.freeze({ branding: 'branding', bot: 'bot', domain: 'domain' });
const readWarnings = new Set();

function unwrapScope(value) {
  if (!isObject(value)) return null;
  const inner = isObject(value.published) ? value.published : isObject(value.config) ? value.config : isObject(value.values) ? value.values : value;
  return isObject(inner) && Object.keys(inner).length > 0 ? inner : null;
}

function readScope(scope) {
  let stored;
  try {
    stored = getScopeConfig?.(scope);
  } catch (error) {
    if (!readWarnings.has(scope)) {
      readWarnings.add(scope);
      console.warn(`[branding] Could not read the ${scope} customization config (${error.message}); using the local copy.`);
    }
  }
  const fromStore = unwrapScope(stored);
  if (fromStore) return fromStore;
  const local = kv.get(`branding:${scope}`);
  return isObject(local) ? local : {};
}

function writeScope(scope, value, actor, draft) {
  kv.set(draft ? `branding:${scope}:draft` : `branding:${scope}`, value);
  const save = draft ? saveDraft : publishConfig;
  if (typeof save !== 'function') return;
  try {
    const pending = save(scope, value, actor);
    if (pending && typeof pending.catch === 'function') {
      pending.catch((error) => console.warn(`[branding] The customization store did not accept the ${scope} config: ${error.message}`));
    }
  } catch (error) {
    console.warn(`[branding] The customization store did not accept the ${scope} config: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Uploaded images
// ---------------------------------------------------------------------------------------------

export const ASSET_SLOTS = Object.freeze(['logo', 'favicon', 'login-logo', 'login-bg', 'og-image']);

const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_ASSET_DIMENSION = 4096;
const MIME_EXT = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/x-icon': 'ico' });
const ASSET_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'ico']);
const DATA_URL = /^data:([a-z0-9.+/-]+);base64,([a-z0-9+/=\r\n]+)$/i;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function brandingDir() {
  const dir = join(dataDir, 'branding');
  mkdirSync(dir, { recursive: true });
  return dir;
}

// The slot is checked against the fixed list, so it can never reach outside data/branding.
function assertSlot(slot) {
  if (typeof slot !== 'string' || !ASSET_SLOTS.includes(slot)) {
    throw new UserError(`Unknown branding image. Use one of: ${ASSET_SLOTS.join(', ')}.`);
  }
  return slot;
}

function jpegSize(buffer) {
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9) return null;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    const isStartOfFrame =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isStartOfFrame) {
      if (offset + 9 > buffer.length) return null;
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

function webpSize(buffer) {
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buffer.length >= 30) {
    return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  }
  if (chunk === 'VP8 ' && buffer.length >= 30) {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && buffer.length >= 25) {
    const b = buffer[21];
    const c = buffer[22];
    const d = buffer[23];
    const e = buffer[24];
    return {
      width: 1 + (((c & 0x3f) << 8) | b),
      height: 1 + ((e & 0x0f) << 10 | d << 2 | ((c & 0xc0) >> 6)),
    };
  }
  return null;
}

// Detects the real format from magic bytes and reads its size. Returns null for anything that is
// not one of the four accepted raster formats.
function detectImage(buffer) {
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE) && buffer.toString('ascii', 12, 16) === 'IHDR') {
    return { mime: 'image/png', ext: 'png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    const size = jpegSize(buffer);
    return size ? { mime: 'image/jpeg', ext: 'jpg', ...size } : null;
  }
  if (buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const size = webpSize(buffer);
    return size ? { mime: 'image/webp', ext: 'webp', ...size } : null;
  }
  if (buffer.length >= 6 && buffer.readUInt16LE(0) === 0 && buffer.readUInt16LE(2) === 1) {
    const count = buffer.readUInt16LE(4);
    if (count === 0 || buffer.length < 6 + count * 16) return null;
    let width = 0;
    let height = 0;
    for (let index = 0; index < count; index += 1) {
      width = Math.max(width, buffer[6 + index * 16] || 256);
      height = Math.max(height, buffer[7 + index * 16] || 256);
    }
    return { mime: 'image/x-icon', ext: 'ico', width, height };
  }
  return null;
}

// Decodes a data: URL and refuses anything that is not a real raster image within the limits.
function decodeRasterDataUrl(dataUrl, label = 'image') {
  const article = /^[aeiou]/i.test(label) ? 'an' : 'a';
  if (typeof dataUrl !== 'string' || !dataUrl.trim()) throw new UserError(`Choose ${article} ${label} to upload.`);
  const match = DATA_URL.exec(dataUrl.trim());
  if (!match) throw new UserError(`That ${label} could not be read. Upload a PNG, JPEG, WebP or ICO file.`);
  const mime = match[1].toLowerCase();
  if (mime === 'image/svg+xml') throw new UserError('SVG images are not allowed, because they can run script. Upload a PNG, JPEG, WebP or ICO file.');
  if (!MIME_EXT[mime]) throw new UserError('That file type is not allowed. Upload a PNG, JPEG, WebP or ICO file.');
  const base64 = match[2].replace(/\s+/g, '');
  if (base64.length > Math.ceil((MAX_ASSET_BYTES * 4) / 3) + 4) throw new UserError(`That ${label} is larger than 2 MB. Use a smaller file.`);
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) throw new UserError(`That ${label} is empty or damaged. Try another file.`);
  if (buffer.length > MAX_ASSET_BYTES) throw new UserError(`That ${label} is larger than 2 MB. Use a smaller file.`);
  const detected = detectImage(buffer);
  if (!detected) throw new UserError(`That file is not a real image. Upload a PNG, JPEG, WebP or ICO file.`);
  if (detected.mime !== mime) throw new UserError('The file type does not match the image. Upload the image again.');
  if (detected.width > MAX_ASSET_DIMENSION || detected.height > MAX_ASSET_DIMENSION) {
    throw new UserError(`That ${label} is ${detected.width} x ${detected.height} pixels. Use an image at most ${MAX_ASSET_DIMENSION} x ${MAX_ASSET_DIMENSION}.`);
  }
  return { ...detected, buffer, bytes: buffer.length };
}

export function saveBrandingAsset(slot, { dataUrl, filename } = {}) {
  const name = assertSlot(slot);
  // The file name is only checked, never used for the path: the slot decides the name.
  if (filename !== undefined && (typeof filename !== 'string' || filename.length > 200)) {
    throw new UserError('The file name is not valid.');
  }
  const image = decodeRasterDataUrl(dataUrl, 'branding image');
  const dir = brandingDir();
  const target = join(dir, `${name}.${image.ext}`);
  const temporary = join(dir, `.upload-${name}-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(temporary, image.buffer, { mode: 0o644 });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new UserError(`The image could not be saved: ${error.message}`);
  }
  // Only once the new file is in place are older copies in another format removed.
  for (const extension of ASSET_EXTENSIONS) {
    if (extension !== image.ext) rmSync(join(dir, `${name}.${extension}`), { force: true });
  }
  return {
    slot: name,
    url: `/branding/${basename(target)}`,
    mime: image.mime,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
  };
}

export function getBrandingAssetPath(slot) {
  const name = assertSlot(slot);
  const dir = brandingDir();
  for (const extension of ASSET_EXTENSIONS) {
    const file = join(dir, `${name}.${extension}`);
    if (existsSync(file)) return file;
  }
  return null;
}

export function getBrandingAssetUrl(slot) {
  const file = getBrandingAssetPath(slot);
  return file ? `/branding/${basename(file)}` : '';
}

export function deleteBrandingAsset(slot) {
  const name = assertSlot(slot);
  const dir = brandingDir();
  let removed = false;
  for (const extension of ASSET_EXTENSIONS) {
    const file = join(dir, `${name}.${extension}`);
    if (!existsSync(file)) continue;
    rmSync(file, { force: true });
    removed = true;
  }
  return removed;
}

// ---------------------------------------------------------------------------------------------
// HTML rendering
// ---------------------------------------------------------------------------------------------

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]);
}

// Text that arrives at render time is trusted no more than saved text: clean and cut it first.
function renderText(value, max) {
  return typeof value === 'string' ? cleanText(value).slice(0, max) : '';
}

function anchor(url, label, className = '') {
  const safeClass = className ? ` class="${escapeHtml(className)}"` : '';
  return `<a href="${escapeHtml(url)}"${safeClass} rel="noopener noreferrer" target="_blank">${escapeHtml(label)}</a>`;
}

// Re-validates whatever the caller passes, so an invalid value can never reach the page. The GPL
// notice stays on no matter what the input says.
function coerceBranding(branding) {
  const value = brandingDefaults();
  if (isObject(branding)) {
    for (const [key, item] of Object.entries(branding)) {
      const check = BRANDING_CHECKS[key];
      if (!check) continue;
      try {
        value[key] = check(item, key);
      } catch {
        // Keep the default.
      }
    }
  }
  value.preserveLicenseNotice = true;
  return value;
}

function themeColorFrom(theme, fallback) {
  const isColor = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim());
  if (isColor(theme)) return theme.trim().toLowerCase();
  if (isObject(theme)) {
    for (const key of ['color', 'themeColor', 'background']) {
      if (isColor(theme[key])) return theme[key].trim().toLowerCase();
    }
  }
  return fallback;
}

// GPL-3.0 asks that the license notice is kept. This stays inside the footer, never replacing the
// owner's own footer text.
export function renderLicenseNotice() {
  return `<span class="page__license">Licensed under the <a href="${LICENSE_URL}" rel="license noopener noreferrer" target="_blank">GNU GPL-3.0</a>.</span>`;
}

function renderFooter(branding) {
  const items = [];
  if (branding.footerText) items.push(`<span>${escapeHtml(branding.footerText)}</span>`);
  if (branding.supportUrl) items.push(anchor(branding.supportUrl, 'Support'));
  if (branding.docsUrl) items.push(anchor(branding.docsUrl, 'Documentation'));
  for (const link of branding.footerLinks.slice(0, 6)) items.push(anchor(link.url, link.label));
  if (branding.contactInfo) items.push(`<span>${escapeHtml(branding.contactInfo)}</span>`);
  items.push(renderLicenseNotice());
  return `<footer class="page__footer">${items.join(' ')}</footer>`;
}

function pageDocument({ branding, title, description, color, body }) {
  const favicon = branding.faviconUrl ? `<link rel="icon" href="${escapeHtml(branding.faviconUrl)}">` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="robots" content="noindex">
<meta name="theme-color" content="${escapeHtml(color)}">
${description ? `<meta name="description" content="${escapeHtml(description)}">` : ''}
<title>${escapeHtml(title)}</title>
${favicon}
<link rel="stylesheet" href="/theme.css">
<link rel="license" href="${LICENSE_URL}" title="GNU GPL-3.0">
</head>
<body class="page">
${body}
</body>
</html>
`;
}

// Absolute URL for Open Graph tags. A relative /branding/ path only works when the public address
// is known; otherwise the tag is left out rather than pointing at nothing.
function absoluteImage(image, baseUrl) {
  if (!image) return '';
  if (!image.startsWith('/')) return image;
  if (!baseUrl) return '';
  return `${baseUrl.replace(/\/+$/, '')}${image}`;
}

// Injects the branding into the dashboard's index.html. Only head tags and data attributes are
// added: no inline script, no inline style, so the Content Security Policy keeps working.
export function renderDashboardHtml(baseHtml, { branding, theme, maintenance, publicUrl = '' } = {}) {
  const b = coerceBranding(branding);
  const title = b.siteTitle || b.dashboardName || 'Dashboard';
  const description = b.siteDescription;
  const ogTitle = b.ogTitle || title;
  const ogDescription = b.ogDescription || description;
  const color = themeColorFrom(theme, b.themeColor);
  let base = '';
  try {
    base = publicUrl ? new URL(publicUrl).toString().replace(/\/+$/, '') : '';
  } catch {
    base = '';
  }
  const ogImage = absoluteImage(b.ogImageUrl || b.logoUrl, base);

  const tags = [
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="application-name" content="${escapeHtml(b.dashboardName)}">`,
  ];
  if (description) tags.push(`<meta name="description" content="${escapeHtml(description)}">`);
  tags.push(`<meta name="theme-color" content="${escapeHtml(color)}">`);
  tags.push('<meta property="og:type" content="website">');
  tags.push(`<meta property="og:site_name" content="${escapeHtml(b.dashboardName)}">`);
  tags.push(`<meta property="og:title" content="${escapeHtml(ogTitle)}">`);
  if (ogDescription) tags.push(`<meta property="og:description" content="${escapeHtml(ogDescription)}">`);
  if (ogImage) tags.push(`<meta property="og:image" content="${escapeHtml(ogImage)}">`);
  if (!/<link\b[^>]*href=["']\/theme\.css["']/i.test(String(baseHtml ?? ''))) {
    tags.push('<link rel="stylesheet" href="/theme.css">');
  }
  tags.push(`<link rel="license" href="${LICENSE_URL}" title="GNU GPL-3.0">`);
  if (b.faviconUrl) tags.push(`<link rel="icon" href="${escapeHtml(b.faviconUrl)}">`);

  let html = String(baseHtml ?? '');
  html = html.replace(/<title>[\s\S]*?<\/title>\s*/i, '');
  html = html.replace(/<meta\s+name=["']theme-color["'][^>]*>\s*/gi, '');
  if (b.faviconUrl) {
    html = html.replace(/<link\b[^>]*>/gi, (tag) => (/\brel=["'](?:shortcut\s+)?icon["']/i.test(tag) ? '' : tag));
  }

  const block = `\n    ${tags.join('\n    ')}\n  `;
  if (/<\/head>/i.test(html)) html = html.replace(/<\/head>/i, `${block}</head>`);
  else html = `${tags.join('\n')}\n${html}`;

  const attributes = [];
  if (b.loadingStyle) attributes.push(`data-loading-style="${escapeHtml(b.loadingStyle)}"`);
  if (b.loadingText) attributes.push(`data-loading-text="${escapeHtml(b.loadingText)}"`);
  if (maintenance === true || (isObject(maintenance) && maintenance.enabled !== false)) attributes.push('data-maintenance="on"');
  if (attributes.length) {
    html = html.replace(/<body\b([^>]*)>/i, (match, rest) => `<body${rest} ${attributes.join(' ')}>`);
  }

  return html;
}

export function renderMaintenanceHtml(branding, maintenanceInfo = {}) {
  const b = coerceBranding(branding);
  const info = isObject(maintenanceInfo) ? maintenanceInfo : {};
  const title = info.title === undefined ? b.maintenanceTitle : renderText(info.title, 120) || b.maintenanceTitle;
  const message = info.message === undefined ? b.maintenanceMessage : renderText(info.message, 1200);
  const eta = typeof info.eta === 'string' ? renderText(info.eta, 160) : '';
  const retryAfter = Number(info.retryAfterSec);
  const logo = b.loginLogoUrl || b.logoUrl;
  const parts = [
    '<main class="page__card">',
    logo ? `<img class="page__logo" src="${escapeHtml(logo)}" alt="${escapeHtml(b.dashboardName)}">` : '',
    '<p class="page__eyebrow">Maintenance</p>',
    `<h1 class="page__title">${escapeHtml(title)}</h1>`,
    message ? `<p class="page__text">${escapeHtml(message)}</p>` : '',
    eta ? `<p class="page__text page__text--muted">${escapeHtml(eta)}</p>` : '',
    Number.isFinite(retryAfter) && retryAfter > 0
      ? `<p class="page__text page__text--muted">Try again in about ${Math.ceil(retryAfter)} seconds.</p>`
      : '',
    '<p><a class="page__button" href="/">Reload</a></p>',
    '</main>',
    renderFooter(b),
  ];
  return pageDocument({
    branding: b,
    title: `${title} • ${b.dashboardName}`,
    description: message,
    color: b.themeColor,
    body: parts.filter(Boolean).join('\n'),
  });
}

export function renderErrorHtml(branding, status, message) {
  const b = coerceBranding(branding);
  const parsed = Number.isInteger(status) ? status : Number.parseInt(status, 10);
  const safeStatus = Number.isInteger(parsed) && parsed >= 100 && parsed <= 599 ? parsed : 500;
  const title = b.errorPageTitle || `Error ${safeStatus}`;
  const detail = message === undefined || message === null || message === '' ? b.errorPageMessage : renderText(String(message), 600);
  const logo = b.loginLogoUrl || b.logoUrl;
  const parts = [
    '<main class="page__card">',
    logo ? `<img class="page__logo" src="${escapeHtml(logo)}" alt="${escapeHtml(b.dashboardName)}">` : '',
    `<p class="page__eyebrow">Error ${safeStatus}</p>`,
    `<h1 class="page__title">${escapeHtml(title)}</h1>`,
    detail ? `<p class="page__text">${escapeHtml(detail)}</p>` : '',
    b.supportUrl ? `<p>${anchor(b.supportUrl, 'Contact support')}</p>` : '',
    '<p><a class="page__button" href="/">Back to the dashboard</a></p>',
    '</main>',
    renderFooter(b),
  ];
  return pageDocument({
    branding: b,
    title: `${safeStatus} • ${title} • ${b.dashboardName}`,
    description: detail,
    color: b.themeColor,
    body: parts.filter(Boolean).join('\n'),
  });
}

// ---------------------------------------------------------------------------------------------
// Bot profile and rotating presence
// ---------------------------------------------------------------------------------------------

export const PRESENCE_STATUSES = Object.freeze(['online', 'idle', 'dnd', 'invisible']);
export const ACTIVITY_TYPES = Object.freeze(['Playing', 'Listening', 'Watching', 'Competing', 'Custom']);

const RESERVED_USERNAMES = new Set(['discord', 'everyone', 'here', 'clyde', 'safety']);
const USERNAME_RE = /^[a-z0-9._]{2,32}$/i;

function checkUsername(value, path) {
  const clean = checkText(value, path, 32);
  if (!clean) return '';
  if (!USERNAME_RE.test(clean)) fail(path, 'must be 2-32 letters, numbers, dots or underscores');
  if (clean.startsWith('.') || clean.endsWith('.')) fail(path, 'cannot start or end with a dot');
  if (clean.includes('..')) fail(path, 'cannot contain two dots in a row');
  if (RESERVED_USERNAMES.has(clean.toLowerCase())) fail(path, 'is reserved by Discord');
  return clean;
}

function presenceDefaults() {
  const presence = config.presence ?? {};
  const text = typeof presence.text === 'string' ? presence.text.slice(0, 128) : '';
  return {
    status: PRESENCE_STATUSES.includes(presence.status) ? presence.status : 'online',
    rotate: false,
    intervalSec: 120,
    activities: text ? [{ type: ACTIVITY_TYPES.includes(presence.type) ? presence.type : 'Custom', text }] : [],
  };
}

function checkActivities(value, path) {
  if (!Array.isArray(value) || value.length > 10) fail(path, 'must be a list of up to 10 activities');
  return value.map((item, index) => {
    const at = `${path}[${index + 1}]`;
    if (!isObject(item)) fail(at, 'must have a type and text');
    for (const key of Object.keys(item)) {
      if (key !== 'type' && key !== 'text') fail(`${at}.${key}`, 'is not an activity setting');
    }
    return {
      type: checkPick(item.type, `${at}.type`, ACTIVITY_TYPES),
      text: checkText(item.text, `${at}.text`, 128, 1),
    };
  });
}

function checkPresence(value, path, base = presenceDefaults()) {
  if (!isObject(value)) fail(path, 'must be an object');
  const presence = { ...base, activities: base.activities.map((activity) => ({ ...activity })) };
  for (const [key, item] of Object.entries(value)) {
    if (key === 'status') presence.status = checkPick(item, `${path}.status`, PRESENCE_STATUSES);
    else if (key === 'rotate') presence.rotate = checkBool(item, `${path}.rotate`);
    else if (key === 'intervalSec') presence.intervalSec = checkInt(item, `${path}.intervalSec`, 30, 3600);
    else if (key === 'activities') presence.activities = checkActivities(item, `${path}.activities`);
    else fail(`${path}.${key}`, 'is not a presence setting');
  }
  return presence;
}

const cloneBotBranding = (value) => ({
  ...value,
  presence: { ...value.presence, activities: value.presence.activities.map((activity) => ({ ...activity })) },
});

export function getBotBrandingConfig() {
  const stored = readScope(SCOPES.bot);
  const value = { username: '', description: '', presence: presenceDefaults() };
  if (stored.username !== undefined) {
    try {
      value.username = checkUsername(stored.username, 'username');
    } catch {
      // Keep the default.
    }
  }
  if (stored.description !== undefined) {
    try {
      value.description = checkText(stored.description, 'description', 400);
    } catch {
      // Keep the default.
    }
  }
  if (stored.presence !== undefined) {
    try {
      value.presence = checkPresence(stored.presence, 'presence');
    } catch {
      // Keep the default.
    }
  }
  return cloneBotBranding(value);
}

export function saveBotBrandingConfig(input) {
  if (!isObject(input)) fail('bot', 'must be an object');
  const current = getBotBrandingConfig();
  const next = cloneBotBranding(current);
  for (const [key, item] of Object.entries(input)) {
    if (key === 'username') next.username = checkUsername(item, 'username');
    else if (key === 'description') next.description = checkText(item, 'description', 400);
    else if (key === 'presence') {
      if (!isObject(item)) fail('presence', 'must be an object');
      next.presence = checkPresence({ ...current.presence, ...item }, 'presence', current.presence);
    } else fail(key, 'is not a bot branding setting');
  }
  writeScope(SCOPES.bot, next, null, false);
  return next;
}

function buildActivity(type, text) {
  if (!text) return null;
  const kind = ACTIVITY_TYPES.includes(type) ? type : 'Custom';
  // Custom Status carries the text in `state`; the other types show it as the activity name.
  return kind === 'Custom'
    ? { type: ActivityType.Custom, name: text, state: text }
    : { type: ActivityType[kind], name: text };
}

// Fills {servers}, {members} and {version} from the live client. The 128 character limit is
// Discord's.
export function resolvePresenceText(text, client) {
  let members = 0;
  client?.guilds?.cache?.forEach((guild) => {
    members += Number(guild.memberCount ?? guild.members?.cache?.size ?? 0);
  });
  const servers = client?.guilds?.cache?.size ?? 0;
  return String(text ?? '')
    .replaceAll('{servers}', String(servers))
    .replaceAll('{members}', String(members))
    .replaceAll('{version}', VERSION)
    .slice(0, 128);
}

let presenceTimer = null;
let presenceState = null;

function applyActivity(client, status, activity) {
  try {
    const text = activity ? resolvePresenceText(activity.text, client) : '';
    const built = buildActivity(activity?.type, text);
    client.user?.setPresence({ status, activities: built ? [built] : [] });
  } catch (error) {
    console.warn('[branding] Could not update the bot status:', error.message);
  }
}

// Applies the first status at once, then rotates through the list every intervalSec. The timer is
// unref'd, so a status rotation never keeps the process alive.
export function startPresenceRotator(client) {
  stopPresenceRotator();
  if (!client?.user) throw new UserError('The bot is not connected to Discord yet. Try again once it is online.');
  const presence = getBotBrandingConfig().presence;
  const activities = presence.activities;
  presenceState = { presence, activities, index: 0 };
  applyActivity(client, presence.status, activities[0]);
  if (presence.rotate && activities.length > 1) {
    presenceTimer = setInterval(() => {
      if (!presenceState) return;
      presenceState.index = (presenceState.index + 1) % presenceState.activities.length;
      applyActivity(client, presenceState.presence.status, presenceState.activities[presenceState.index]);
    }, presence.intervalSec * 1000);
    presenceTimer.unref?.();
  }
  return { rotating: presenceTimer !== null, intervalSec: presence.intervalSec, activities: activities.length };
}

export function stopPresenceRotator() {
  const wasRotating = presenceTimer !== null;
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = null;
  presenceState = null;
  return wasRotating;
}

function rateLimitError(label) {
  return label === 'username'
    ? new UserError('Discord allows only 2 username changes per hour. Wait an hour and try again.')
    : new UserError(`Discord is limiting ${label} changes. Wait a few minutes and try again.`);
}

function profileError(label, error) {
  const field = label === 'description' ? 'description' : label;
  if (error instanceof DiscordAPIError) {
    if (error.code === 50035) {
      return label === 'username'
        ? new UserError('Discord refused that username. Use 2-32 letters, numbers, dots or underscores, and pick a name nobody else has.')
        : new UserError(`Discord refused the new ${field}. Check it and try again.`);
    }
    if (error.code === 50013) return new UserError(`Discord did not allow changing the ${field}. Check what the bot application may edit.`);
    if (error.status === 429 || String(error.message ?? '').toLowerCase().includes('rate limit')) return rateLimitError(label);
    return new UserError(`Discord could not change the ${field}: ${error.message}`);
  }
  if (error?.status === 429 || error?.name === 'RateLimitError') return rateLimitError(label);
  return new UserError(`Could not change the ${field}. ${error?.message ?? 'Try again.'}`);
}

// Applies what Discord's API allows a bot to change about itself. Empty values are skipped, so the
// caller can send only the fields it changed. Username changes are limited by Discord to 2 per hour.
export async function applyDiscordBotProfile(client, { username = '', avatarDataUrl = '', description } = {}) {
  if (!client?.user) throw new UserError('The bot is not connected to Discord yet. Try again once it is online.');
  const applied = { username: false, avatar: false, description: false };

  if (username) {
    const name = checkUsername(username, 'username');
    try {
      await client.user.setUsername(name);
      applied.username = true;
    } catch (error) {
      throw profileError('username', error);
    }
  }

  if (avatarDataUrl) {
    const image = decodeRasterDataUrl(avatarDataUrl, 'avatar');
    try {
      await client.user.setAvatar(image.buffer);
      applied.avatar = true;
    } catch (error) {
      throw profileError('avatar', error);
    }
  }

  if (description !== undefined && description !== null) {
    const text = checkText(description, 'description', 400);
    if (typeof client.application?.edit !== 'function') {
      throw new UserError('This version of discord.js cannot change the bot description. Update discord.js and try again.');
    }
    try {
      await client.application.edit({ description: text });
      applied.description = true;
    } catch (error) {
      throw profileError('description', error);
    }
  }

  return applied;
}

// ---------------------------------------------------------------------------------------------
// Custom domain and reverse proxy
// ---------------------------------------------------------------------------------------------

export const REVERSE_PROXIES = Object.freeze(['none', 'cloudflare', 'nginx', 'caddy', 'traefik']);
const PROXY_LABELS = Object.freeze({
  none: 'No reverse proxy',
  cloudflare: 'Cloudflare',
  nginx: 'nginx',
  caddy: 'Caddy',
  traefik: 'Traefik',
});

const DOMAIN_CHECKS = {
  publicUrl: (value, path) => checkUrl(value, path, { httpsOnly: false }),
  reverseProxy: (value, path) => checkPick(value, path, REVERSE_PROXIES),
  trustProxyHops: (value, path) => checkInt(value, path, 0, 5),
  customDomainNote: (value, path) => checkText(value, path, 500),
};

const domainDefaults = () => ({ publicUrl: '', reverseProxy: 'none', trustProxyHops: 0, customDomainNote: '' });

function loadDomain(stored) {
  const value = domainDefaults();
  for (const [key, check] of Object.entries(DOMAIN_CHECKS)) {
    if (stored[key] === undefined) continue;
    try {
      value[key] = check(stored[key], key);
    } catch {
      // Keep the default.
    }
  }
  return value;
}

export function validateDomainConfig(input) {
  if (!isObject(input)) fail('domain', 'must be an object');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    const check = DOMAIN_CHECKS[key];
    if (!check) fail(key, 'is not a domain setting');
    out[key] = check(value, key);
  }
  return out;
}

export function getDomainConfig() {
  return loadDomain(readScope(SCOPES.domain));
}

export function saveDomainConfig(input) {
  const patch = validateDomainConfig(input);
  const next = { ...getDomainConfig(), ...patch };
  writeScope(SCOPES.domain, next, null, false);
  return next;
}

const normalizeUrl = (value) => {
  try {
    const parsed = new URL(String(value ?? '').trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
};

const isLoopback = (host) => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);

// Reports only what the bot can actually see: its own settings. DNS, the proxy and the certificate
// must be checked from outside, and the guidance says so instead of claiming they work.
export function diagnoseDomainConfig() {
  const saved = getDomainConfig();
  const envRaw = String(process.env.DASHBOARD_URL ?? '').trim();
  const envUrl = normalizeUrl(envRaw);
  const savedUrl = normalizeUrl(saved.publicUrl);
  const effectiveUrl = savedUrl || envUrl;
  let parsed = null;
  try {
    parsed = effectiveUrl ? new URL(effectiveUrl) : null;
  } catch {
    parsed = null;
  }
  const port = dashboardPort();
  const proxy = saved.reverseProxy;
  const hops = saved.trustProxyHops;
  const httpsAddress = parsed?.protocol === 'https:';
  const urlPort = parsed ? Number(parsed.port || (httpsAddress ? 443 : 80)) : 0;
  const redirectUri = effectiveUrl ? `${effectiveUrl}/auth/callback` : '';
  const host = parsed?.hostname ?? '';

  const envDetail = !envRaw
    ? 'DASHBOARD_URL is not set in .env. The dashboard stays off until it is set.'
    : !envUrl
      ? 'DASHBOARD_URL in .env is not a valid http:// or https:// address.'
      : savedUrl
        ? savedUrl === envUrl
          ? 'DASHBOARD_URL matches the saved address.'
          : `DASHBOARD_URL is ${envUrl} but the saved address is ${savedUrl}. Discord login uses DASHBOARD_URL, so both must match.`
        : `DASHBOARD_URL is set to ${envUrl} and is used as the public address.`;

  const checks = [
    {
      id: 'public-url',
      ok: Boolean(parsed),
      label: 'Public address',
      detail: parsed ? `The dashboard uses ${effectiveUrl}.` : 'No public address is set. Save one here, or set DASHBOARD_URL in .env.',
    },
    {
      id: 'https-address',
      ok: httpsAddress,
      label: 'HTTPS address',
      detail: httpsAddress
        ? 'The saved address starts with https://. This does not prove the certificate works; open the address in a browser to check.'
        : parsed
          ? 'The saved address uses http://, so pages and sign-in cookies can be read on the network.'
          : 'Set an https:// address.',
    },
    {
      id: 'env-match',
      ok: Boolean(envUrl) && (savedUrl ? savedUrl === envUrl : true),
      label: 'DASHBOARD_URL',
      detail: envDetail,
    },
    {
      id: 'port',
      ok: !parsed || proxy !== 'none' || urlPort === port,
      label: 'Port',
      detail: !parsed
        ? 'Set a public address first.'
        : proxy !== 'none'
          ? `The proxy forwards to the dashboard on port ${port}; the public port ${urlPort} can differ.`
          : urlPort === port
            ? `The public port matches the dashboard port ${port}.`
            : `The address uses port ${urlPort} but the dashboard listens on ${port}. Without a reverse proxy this cannot work.`,
    },
    {
      id: 'proxy',
      ok: (proxy === 'none' && hops === 0) || (proxy !== 'none' && hops >= 1),
      label: 'Reverse proxy',
      detail:
        proxy === 'none'
          ? hops === 0
            ? 'No reverse proxy is configured, so forwarded headers are ignored.'
            : 'Trust proxy hops is above 0 even though no reverse proxy is configured. A visitor can fake X-Forwarded-For.'
          : hops === 0
            ? `${PROXY_LABELS[proxy]} is configured but no proxy hops are trusted, so the dashboard sees the proxy's address.`
            : `${PROXY_LABELS[proxy]} is configured and ${hops} proxy hop${hops === 1 ? '' : 's'} are trusted.`,
    },
    {
      id: 'redirect',
      ok: Boolean(redirectUri),
      label: 'OAuth2 redirect',
      detail: redirectUri
        ? `Add this exact address in the Discord Developer Portal under OAuth2 > Redirects: ${redirectUri}`
        : 'Set a public address to get the redirect address.',
    },
  ];

  const warnings = [];
  if (!parsed) warnings.push('No public address is set, so dashboard links and Discord login cannot work.');
  if (envRaw && !envUrl) warnings.push('DASHBOARD_URL in .env is not a valid address, so the dashboard stays off until it is fixed.');
  if (parsed && !httpsAddress) {
    warnings.push('The public address is plain http://. Anyone on the same network can read sign-ins. Put HTTPS in front of the dashboard.');
  }
  if (parsed && proxy === 'none' && urlPort !== port) {
    warnings.push(`The public address uses port ${urlPort} but the dashboard listens on port ${port}. Change PORT, or put a reverse proxy in front.`);
  }
  if (savedUrl && !envUrl) warnings.push(`DASHBOARD_URL is not set in .env. Set it to ${savedUrl} and restart the bot, or the dashboard stays off.`);
  if (savedUrl && envUrl && savedUrl !== envUrl) {
    warnings.push(`DASHBOARD_URL is ${envUrl} but the saved address is ${savedUrl}. Login fails until they match.`);
  }
  if (proxy === 'cloudflare' && hops === 0) {
    warnings.push('Cloudflare forwards the visitor address in X-Forwarded-For. Set trust proxy hops to 1, or more if another proxy is in front.');
  }
  if (proxy === 'none' && hops > 0) warnings.push('Trust proxy hops is above 0 with no reverse proxy, so a visitor can fake their address.');
  if (proxy !== 'none' && hops === 0) {
    warnings.push(`${PROXY_LABELS[proxy]} is configured but trust proxy hops is 0, so rate limits and logs see the proxy's address.`);
  }
  if (parsed && !isLoopback(host) && isIP(host)) {
    warnings.push('The address is an IP, not a domain. Anyone with a link to it can reach the server directly.');
  }
  if (parsed && isLoopback(host)) {
    warnings.push('The address points at this machine, so it only works locally. Use a public domain for real sign-ins.');
  }
  if (parsed && !isLoopback(host)) {
    warnings.push('Keep this address out of Discord messages. Anyone who sees it can find the server.');
  }

  const externalStepsRequired = [];
  if (redirectUri) {
    externalStepsRequired.push(`Discord Developer Portal > your application > OAuth2 > Redirects: add ${redirectUri} and save.`);
  } else {
    externalStepsRequired.push('Set a public address here (or DASHBOARD_URL in .env) to get the OAuth2 redirect address.');
  }
  if (parsed) {
    externalStepsRequired.push(`Point the DNS record for ${host} at the server or proxy, and make sure a valid certificate is served. The bot cannot check DNS or certificates.`);
  }
  if (!httpsAddress) {
    externalStepsRequired.push('Put HTTPS in front of the dashboard: Cloudflare Tunnel (free, and it hides the server IP), Caddy with automatic certificates, nginx with a certificate, or Traefik.');
  }
  if (parsed && proxy === 'none' && urlPort !== port) {
    externalStepsRequired.push(`Make the public port ${urlPort} reach the dashboard port ${port}: change PORT in .env, or put a reverse proxy in front.`);
  }
  if (proxy !== 'none') {
    externalStepsRequired.push(`Forward ${PROXY_LABELS[proxy]} to http://127.0.0.1:${port}, pass the Host, X-Forwarded-Proto and X-Forwarded-For headers, and set trust proxy hops to match (currently ${hops}).`);
  }
  if (savedUrl && savedUrl !== envUrl) {
    externalStepsRequired.push(`Set DASHBOARD_URL=${savedUrl} in .env, restart the bot, then update the redirect in the Discord Developer Portal.`);
  }
  if (process.env.CLOUDFLARE_TUNNEL_TOKEN) {
    externalStepsRequired.push('The Cloudflare Tunnel token is set. Run cloudflared with it and point the public hostname at the dashboard port.');
  }

  return {
    ok: checks.every((check) => check.ok),
    effectiveUrl,
    redirectUri,
    envUrl,
    httpsAddress,
    dashboardPort: port,
    reverseProxy: proxy,
    trustProxyHops: hops,
    checks,
    warnings,
    externalStepsRequired,
    restartRequired: Boolean(savedUrl) && savedUrl !== envUrl,
    limitations: ['This check reads the bot configuration only. DNS, the reverse proxy and the TLS certificate can only be confirmed from outside the bot.'],
  };
}
