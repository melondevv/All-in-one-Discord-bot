// Encryption at rest and SSRF-safe target validation for monitoring features.
// Everything here is deliberately conservative: a value that cannot be proven public is
// treated as internal, so a bad target fails closed instead of reaching the local network.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { kv } from './db.js';
import { UserError } from './util.js';

// ---- Encryption at rest ----------------------------------------------------------------------

const ENC_PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const TAG_BYTES = 16;

let fallbackKey = null;

// MELON_SECRET_KEY lets an operator supply the key (hashed to 32 bytes), otherwise a random key is
// created once and kept in the kv table so encrypted values survive restarts.
function encryptionKey() {
  const fromEnv = process.env.MELON_SECRET_KEY;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) {
    return createHash('sha256').update(fromEnv, 'utf8').digest();
  }
  if (fallbackKey) return fallbackKey;
  let stored = kv.get('security:encKey');
  if (typeof stored !== 'string' || !/^[A-Za-z0-9_-]{43,}$/.test(stored)) {
    stored = randomBytes(KEY_BYTES).toString('base64url');
    kv.set('security:encKey', stored);
  }
  let key = Buffer.from(stored, 'base64url');
  if (key.length !== KEY_BYTES) key = createHash('sha256').update(key).digest();
  fallbackKey = key;
  return key;
}

// Returns '' for an empty secret, so an unset credential is never stored as a blob.
export function encryptSecret(plaintext) {
  if (plaintext === null || plaintext === undefined || plaintext === '') return '';
  const text = typeof plaintext === 'string' ? plaintext : String(plaintext);
  if (text === '') return '';
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv, { authTagLength: TAG_BYTES });
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

// Legacy plaintext values (stored before encryption existed) pass through unchanged.
export function decryptSecret(ciphertext) {
  if (ciphertext === null || ciphertext === undefined) return '';
  const text = String(ciphertext);
  if (text === '') return '';
  if (!text.startsWith(ENC_PREFIX)) return text;
  const parts = text.slice(ENC_PREFIX.length).split('.');
  if (parts.length !== 3) throw new UserError('Stored secret is malformed and cannot be read. Save it again.');
  const [ivPart, tagPart, dataPart] = parts;
  const iv = Buffer.from(ivPart, 'base64url');
  const tag = Buffer.from(tagPart, 'base64url');
  const data = Buffer.from(dataPart, 'base64url');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new UserError('Stored secret is malformed and cannot be read. Save it again.');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new UserError('Stored secret could not be decrypted. Was MELON_SECRET_KEY changed? Save the secret again.');
  }
}

// Bearer and ingest tokens are compared by hash, so the database never holds a usable token.
export function hashToken(token) {
  if (typeof token !== 'string' || token === '') return '';
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function verifyTokenHash(token, expectedHash) {
  if (typeof token !== 'string' || token === '') return false;
  if (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedHash)) return false;
  const left = Buffer.from(hashToken(token), 'utf8');
  const right = Buffer.from(expectedHash.toLowerCase(), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function generateToken(bytes = 24) {
  const size = Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 512 ? bytes : 24;
  return randomBytes(size).toString('base64url');
}

// ---- IP classification -----------------------------------------------------------------------

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const IPV4_BLOCKS = [
  ['0.0.0.0', 8], // "this" network / unspecified
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, includes AWS/GCP/Azure metadata at 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes 255.255.255.255
];

function ipv4ToInt(ip) {
  const parts = ip.split('.');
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

const IPV4_BLOCK_INTS = IPV4_BLOCKS.map(([base, bits]) => [ipv4ToInt(base), bits]);

function ipv4Private(ip) {
  const value = ipv4ToInt(ip);
  if (value === null) return true; // unparseable values fail closed
  for (const [base, bits] of IPV4_BLOCK_INTS) {
    const size = 2 ** (32 - bits);
    if (Math.floor(value / size) === Math.floor(base / size)) return true;
  }
  return false;
}

function ipv6ToBytes(ip) {
  let text = String(ip).trim().toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  if (!text.includes(':')) return null;

  // Rewrite a trailing dotted-quad (`::ffff:1.2.3.4`) as two hex groups.
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.');
    if (octets.length !== 4) return null;
    const numbers = [];
    for (const part of octets) {
      if (!/^\d{1,3}$/.test(part)) return null;
      const octet = Number(part);
      if (octet > 255) return null;
      numbers.push(octet);
    }
    const high = ((numbers[0] << 8) | numbers[1]).toString(16);
    const low = ((numbers[2] << 8) | numbers[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2) {
    if (missing < 1) return null;
  } else if (missing !== 0) {
    return null;
  }
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 8; index += 1) {
    const group = groups[index];
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }
  return bytes;
}

const IS_ZERO = (byte) => byte === 0;

function ipv6Private(bytes) {
  if (!bytes) return true;
  // :: (unspecified)
  if (bytes.every(IS_ZERO)) return true;
  // ::1 (loopback)
  if (bytes.slice(0, 15).every(IS_ZERO) && bytes[15] === 1) return true;
  // ::ffff:0:0/96, IPv4-mapped: check the embedded IPv4 address.
  if (bytes.slice(0, 10).every(IS_ZERO) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return ipv4Private(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
  }
  // ::/96, deprecated IPv4-compatible: check the embedded IPv4 address.
  if (bytes.slice(0, 12).every(IS_ZERO)) {
    return ipv4Private(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
  }
  // 64:ff9b::/96, NAT64: check the embedded IPv4 address.
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes.slice(4, 12).every(IS_ZERO)) {
    return ipv4Private(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
  }
  // 2002::/16, 6to4: check the embedded IPv4 address.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return ipv4Private(`${bytes[2]}.${bytes[3]}.${bytes[4]}.${bytes[5]}`);
  }
  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local, deprecated
  if (bytes[0] === 0xff) return true; // ff00::/8 multicast
  return false;
}

// True for every address a monitor must never reach. Non-IP input also returns true: callers
// should resolve host names first, and failing closed is the safe answer for anything unprovable.
export function isPrivateIp(ip) {
  const text = String(ip ?? '').trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!text) return true;
  const version = isIP(text);
  if (version === 4) return ipv4Private(text);
  if (version === 6) return ipv6Private(ipv6ToBytes(text));
  return true;
}

// ---- Target validation -----------------------------------------------------------------------

const MONITOR_TYPES = new Set([
  'http', 'https', 'rest_api', 'mc_java', 'mc_bedrock', 'tcp', 'icmp', 'dns', 'ssl', 'pterodactyl', 'vps', 'heartbeat',
]);

const URL_TYPES = new Set(['http', 'https', 'rest_api', 'ssl', 'pterodactyl', 'vps']);

const TYPE_LABELS = {
  http: 'HTTP',
  https: 'HTTPS',
  rest_api: 'REST API',
  mc_java: 'Minecraft (Java)',
  mc_bedrock: 'Minecraft (Bedrock)',
  tcp: 'TCP',
  icmp: 'Ping',
  dns: 'DNS',
  ssl: 'TLS',
  pterodactyl: 'Pterodactyl panel',
  vps: 'VPS agent',
  heartbeat: 'Heartbeat',
};

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'instance-data',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'metadata.azure.internal',
  'metadata.oraclecloud.com',
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.localdomain', '.internal', '.lan', '.home.arpa', '.intranet'];

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const permitPrivate = (allowPrivate) => allowPrivate === true || process.env.MONITOR_ALLOW_PRIVATE === '1';

function blockedHostname(host) {
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  return BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

// Host names written as numbers or hex (`2130706433`, `0x7f000001`, `0177.0.0.1`) are classic SSRF
// bypasses. They are refused outright: the dashboard asks for a normal name or IP instead.
function numericHostname(host) {
  const labels = host.split('.');
  if (labels.length > 4) return false;
  return labels.every((label) => /^(0x[0-9a-f]+|\d+)$/i.test(label));
}

function parsePort(value, { def = null, label = 'port' } = {}) {
  if (value === null || value === undefined || value === '') return def;
  const text = String(value).trim();
  if (!/^\d{1,5}$/.test(text)) throw new UserError(`The ${label} must be a whole number from 1 to 65535.`);
  const port = Number(text);
  if (port < 1 || port > 65535) throw new UserError(`The ${label} must be a whole number from 1 to 65535.`);
  return port;
}

function splitHostPort(input) {
  const text = String(input).trim();
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end < 0) throw new UserError('Close the IPv6 address with a bracket, like [::1]:25565.');
    const host = text.slice(1, end);
    const rest = text.slice(end + 1);
    if (rest === '') return { host, port: null };
    if (!rest.startsWith(':')) throw new UserError('Put an optional port straight after the closing bracket.');
    if (rest === ':') throw new UserError('Add the port after the colon, or leave it out.');
    return { host, port: rest.slice(1) };
  }
  const firstColon = text.indexOf(':');
  const lastColon = text.lastIndexOf(':');
  if (firstColon < 0) return { host: text, port: null };
  // More than one colon means a bare IPv6 address with no port.
  if (firstColon !== lastColon) return { host: text, port: null };
  if (lastColon === text.length - 1) throw new UserError('Add the port after the colon, or leave it out.');
  return { host: text.slice(0, lastColon), port: text.slice(lastColon + 1) };
}

function checkHost(input, allowPrivate) {
  let host = String(input ?? '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.length > 1 && host.endsWith('.')) host = host.slice(0, -1);
  if (host === '') throw new UserError('That address has no host name.');
  if (CONTROL_RE.test(host) || /\s/.test(host)) throw new UserError('The host name contains characters that are not allowed.');

  const version = isIP(host);
  if (version === 4 || version === 6) {
    if (!allowPrivate && isPrivateIp(host)) {
      throw new UserError(`${host} is a private or internal address, so it can't be monitored. The server owner can set MONITOR_ALLOW_PRIVATE=1 to allow it.`);
    }
    return host;
  }
  if (numericHostname(host)) throw new UserError('Write the host as a normal name or IP address, not as a plain number.');
  if (!allowPrivate && blockedHostname(host)) {
    throw new UserError(`${host} is a local or internal name, so it can't be monitored. The server owner can set MONITOR_ALLOW_PRIVATE=1 to allow it.`);
  }
  if (!HOSTNAME_RE.test(host)) throw new UserError(`"${host}" is not a valid host name.`);
  return host;
}

// Validates a monitor target without touching the network, so it is safe to call while saving.
// Call assertSafeHostDns before the first real request to block DNS rebinding.
export function validateMonitorTarget(type, target, { allowPrivate = false } = {}) {
  const kind = String(type ?? '').trim().toLowerCase();
  if (!MONITOR_TYPES.has(kind)) {
    throw new UserError(`Unknown monitor type "${type}". Use one of: ${[...MONITOR_TYPES].join(', ')}.`);
  }
  const allow = permitPrivate(allowPrivate);
  const raw = String(target ?? '').trim();
  if (raw === '') throw new UserError('Give the monitor a target, like status.example.com.');
  if (raw.length > 2048) throw new UserError('That target is too long.');
  if (CONTROL_RE.test(raw)) throw new UserError('The target contains characters that are not allowed.');

  if (kind === 'heartbeat') {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(raw)) {
      throw new UserError('A heartbeat target is the token or ID generated for it (letters, digits, - and _ only).');
    }
    return { host: null, port: null, url: null, protocol: 'heartbeat' };
  }

  if (URL_TYPES.has(kind)) {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
    const scheme = hasScheme ? raw.slice(0, raw.indexOf('://')).toLowerCase() : kind === 'http' ? 'http' : 'https';
    if (kind === 'https' || kind === 'ssl') {
      if (scheme !== 'https') throw new UserError('This monitor needs an https:// address.');
    } else if (scheme !== 'http' && scheme !== 'https') {
      throw new UserError('Only http:// and https:// addresses can be monitored.');
    }
    let url;
    try {
      url = new URL(hasScheme ? raw : `${scheme}://${raw}`);
    } catch {
      throw new UserError('That address is not a valid URL.');
    }
    if (url.username || url.password) {
      throw new UserError('Do not put a username or password in the address. Use the credential fields instead.');
    }
    if (url.protocol !== `${scheme}:`) throw new UserError('That address is not a valid URL.');
    const host = checkHost(url.hostname, allow);
    const port = parsePort(url.port || null, { def: scheme === 'https' ? 443 : 80, label: 'port' });
    url.hash = '';
    return { host, port, url: url.toString(), protocol: scheme };
  }

  if (kind === 'icmp' || kind === 'dns') {
    const { host, port } = splitHostPort(raw);
    const clean = checkHost(host, allow);
    if (kind === 'icmp' && port) throw new UserError('Ping monitors take only a host name, without a port.');
    return { host: clean, port: kind === 'dns' ? parsePort(port, { def: 53, label: 'port' }) : null, url: null, protocol: kind };
  }

  // Minecraft and raw TCP targets are host[:port].
  if (raw.includes('://')) throw new UserError('Give a host name and optional port, not a link.');
  if (/[/?#]/.test(raw)) throw new UserError('Give a host name and optional port, not a path.');
  const { host, port } = splitHostPort(raw);
  const clean = checkHost(host, allow);
  const fallback = kind === 'mc_java' ? 25565 : kind === 'mc_bedrock' ? 19132 : null;
  if (kind === 'tcp' && !port) throw new UserError('Add the port after the host, like example.com:443.');
  return {
    host: clean,
    port: parsePort(port, { def: fallback, label: 'port' }),
    url: null,
    protocol: kind === 'mc_bedrock' ? 'udp' : 'tcp',
  };
}

// Resolves the host name and refuses it when ANY address is internal. Checking every address (and
// doing it again before connecting) is what stops DNS rebinding from reaching the local network.
export async function assertSafeHostDns(hostname, { allowPrivate = false, timeoutMs = 5_000 } = {}) {
  const allow = permitPrivate(allowPrivate);
  let host = String(hostname ?? '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.length > 1 && host.endsWith('.')) host = host.slice(0, -1);
  if (host === '') throw new UserError('That address has no host name.');

  const version = isIP(host);
  if (version) {
    if (!allow && isPrivateIp(host)) {
      throw new UserError(`${host} is a private or internal address, so it can't be monitored.`);
    }
    return [{ address: host, family: version }];
  }
  if (!allow && blockedHostname(host)) throw new UserError(`${host} is a local or internal name, so it can't be monitored.`);
  if (numericHostname(host) || !HOSTNAME_RE.test(host)) throw new UserError(`"${host}" is not a valid host name.`);

  // A resolver that never answers must not stall the monitor loop, so the lookup is bounded.
  const wait = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 30_000) : 5_000;
  let timer;
  let addresses;
  try {
    addresses = await Promise.race([
      lookup(host, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new UserError(`Looking up ${host} took too long. Check the name and try again.`)), wait);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    if (error instanceof UserError) throw error;
    if (allow) return [];
    throw new UserError(`I couldn't look up ${host}. Check the name and try again.`);
  } finally {
    clearTimeout(timer);
  }
  const list = Array.isArray(addresses) ? addresses : [];
  if (list.length === 0) {
    if (allow) return [];
    throw new UserError(`I couldn't look up ${host}. Check the name and try again.`);
  }
  if (!allow) {
    const bad = list.find((entry) => isPrivateIp(entry.address));
    if (bad) {
      throw new UserError(`${host} points to a private or internal address (${bad.address}), so it can't be monitored.`);
    }
  }
  return list.map((entry) => ({ address: entry.address, family: entry.family }));
}

// ---- Public redaction ------------------------------------------------------------------------

// The host name of a target, or null when it is an IP literal (raw IPs are never shown publicly).
function publicHost(target) {
  const text = String(target ?? '').trim();
  if (text === '' || CONTROL_RE.test(text)) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  // An internal name is not public just because it is not an IP address.
  if (host === '' || isIP(host) || blockedHostname(host)) return null;
  return host;
}

function publicUrl(monitor) {
  const type = String(monitor.type ?? '').toLowerCase();
  if (!URL_TYPES.has(type)) return null;
  const text = String(monitor.target ?? '').trim();
  if (text === '' || CONTROL_RE.test(text)) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (host === '' || isIP(host) || blockedHostname(host)) return null;
  // origin drops credentials, path, query and fragment.
  return url.origin;
}

const finiteOrNull = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);

// A status page may show this and nothing else: no target, no credentials, no config, no tokens,
// no internal channel IDs and no raw IP addresses.
export function redactTargetForPublic(monitor) {
  if (!monitor || typeof monitor !== 'object') return null;
  const type = String(monitor.type ?? '').toLowerCase();
  const host = publicHost(monitor.target);
  const label = TYPE_LABELS[type] ?? 'Monitor';
  return {
    id: Number(monitor.id) || null,
    name: typeof monitor.name === 'string' ? monitor.name.slice(0, 100) : '',
    type,
    type_label: label,
    status: typeof monitor.status === 'string' ? monitor.status : 'unknown',
    enabled: monitor.enabled !== 0 && monitor.enabled !== false,
    interval_sec: finiteOrNull(monitor.interval_sec),
    timeout_ms: finiteOrNull(monitor.timeout_ms),
    latency_ms: finiteOrNull(monitor.last_latency_ms),
    last_checked_at: finiteOrNull(monitor.last_checked_at),
    consecutive_failures: finiteOrNull(monitor.consecutive_failures) ?? 0,
    failing: Boolean(monitor.last_error),
    target_label: host ? `${label}: ${host}` : label,
    url: publicUrl(monitor),
  };
}
