// Real network checks for the uptime monitoring engine, plus the validation helpers monitoring.js
// uses when saving a monitor.
//
// Nothing in this file is simulated. Every runner opens the connection it reports on, and every
// target is validated and screened by security-net.js before it is contacted, so a monitor can
// never be pointed at localhost, a link-local address or another internal service.
import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { connect as tlsConnect } from 'node:tls';
import { parseAddress, pingMinecraft } from './minecraft-ping.js';
import { assertSafeHostDns, decryptSecret, validateMonitorTarget } from './security-net.js';
import { UserError } from './util.js';

export const CHECK_TYPES = [
  'http',
  'https',
  'rest_api',
  'mc_java',
  'mc_bedrock',
  'tcp',
  'vps',
  'dns',
  'ssl',
  'icmp',
  'pterodactyl',
  'heartbeat',
];

const URL_TYPES = new Set(['http', 'https', 'rest_api', 'ssl', 'pterodactyl', 'vps']);
const PORTED_TYPES = new Set(['tcp', 'mc_java', 'mc_bedrock', 'dns', 'ssl']);
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 262_144;
const MAX_REDIRECTS = 5;
const DAY_MS = 86_400_000;
const USER_AGENT = 'MelonMonitor/1.0 (+https://melondev.shop)';

const DNS_LOOKUPS = {
  A: 'resolve4',
  AAAA: 'resolve6',
  CNAME: 'resolveCname',
  MX: 'resolveMx',
  TXT: 'resolveTxt',
  NS: 'resolveNs',
  SRV: 'resolveSrv',
};

// ---- Saving helpers -----------------------------------------------------------------------

// Reads a monitor's config, whether the row holds JSON text (as stored) or an object.
export function monitorConfig(monitor) {
  const raw = monitor?.config;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Validates a monitor target for storage. Only security-net has the final say on what is public:
// it rejects loopback, private, link-local and metadata addresses before anything is saved.
export function validateMonitorInput(input = {}) {
  const data = input && typeof input === 'object' ? input : {};
  const type = String(data.type ?? '').trim().toLowerCase();
  const target = String(data.target ?? '').trim();
  const overridePort = data.port === null || data.port === undefined || data.port === ''
    ? null
    : Number(data.port);

  if (overridePort !== null && (!Number.isInteger(overridePort) || overridePort < 1 || overridePort > 65535)) {
    throw new UserError('Port must be a number from 1 to 65535.');
  }

  let info;
  try {
    info = validateMonitorTarget(type, target);
  } catch (error) {
    // A separate port field may supply the port the target leaves out.
    if (overridePort !== null && PORTED_TYPES.has(type) && !target.includes(':')) {
      info = validateMonitorTarget(type, `${target}:${overridePort}`);
    } else {
      throw error;
    }
  }

  // For URL monitors the normalised absolute URL is stored, so the protocol is never guessed twice.
  const storedTarget = URL_TYPES.has(type) && info?.url ? info.url : target;
  const port = overridePort ?? (Number.isInteger(info?.port) ? info.port : null);

  return {
    target: storedTarget,
    port,
    host: info?.host ?? null,
    url: info?.url ?? null,
    protocol: info?.protocol ?? null,
  };
}

// ---- Result shape -------------------------------------------------------------------------

export function checkResult(overrides = {}) {
  return {
    ok: false,
    status: 'down',
    latencyMs: 0,
    statusCode: null,
    playersOnline: null,
    playersMax: null,
    meta: {},
    error: null,
    ...overrides,
  };
}

// ---- Small helpers ------------------------------------------------------------------------

const configOf = (monitor) => monitorConfig(monitor);

// Reads a config value under either spelling, so camelCase from the dashboard and snake_case
// written by an older client both work.
function cfg(monitor, ...names) {
  const config = configOf(monitor);
  for (const name of names) {
    const value = config[name];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function intBetween(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function timeoutOf(monitor) {
  const raw = cfg(monitor, 'timeoutMs', 'timeout_ms') ?? monitor?.timeout_ms;
  return intBetween(raw, 1000, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
}

function latencyThresholdOf(monitor) {
  return intBetween(cfg(monitor, 'latencyThresholdMs', 'latency_threshold_ms'), 0, 600_000, 0);
}

const elapsed = (started) => Math.max(0, Math.round(performance.now() - started));

function clip(value, max = 240) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Plain English for a failed check. Never includes credentials: error objects from fetch carry the
// URL, not the headers, and we trim to a short line anyway.
export function describeError(error) {
  if (error instanceof UserError) return error.message;
  const name = String(error?.name ?? '');
  if (name === 'TimeoutError' || name === 'AbortError') return 'The check timed out.';
  const code = String(error?.code ?? error?.cause?.code ?? '');
  switch (code) {
    case 'ENOTFOUND':
      return 'The hostname could not be resolved.';
    case 'EAI_AGAIN':
      return 'The DNS lookup failed temporarily.';
    case 'ECONNREFUSED':
      return 'The connection was refused.';
    case 'ECONNRESET':
      return 'The connection was reset.';
    case 'ETIMEDOUT':
      return 'The connection timed out.';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'The host is unreachable.';
    case 'EPIPE':
      return 'The connection closed before a response.';
    case 'ERR_INVALID_URL':
      return 'That address is not a valid link.';
    case 'CERT_HAS_EXPIRED':
      return 'The TLS certificate has expired.';
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
      return 'The TLS certificate is self-signed.';
    default:
      break;
  }
  return clip(error?.message ?? error ?? 'The check failed.');
}

async function assertSafeHost(hostname) {
  const host = String(hostname ?? '').replace(/^\[|\]$/g, '');
  if (!host) throw new UserError('This monitor has no host to check.');
  await assertSafeHostDns(host);
}

// Decrypts the stored credentials, tolerating a missing or unreadable secret.
function secretOf(monitor, secret) {
  if (secret && typeof secret === 'object') return secret;
  if (!monitor?.secret_enc) return {};
  try {
    const raw = decryptSecret(monitor.secret_enc);
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function targetUrl(monitor) {
  const raw = String(monitor?.target ?? '').trim();
  const fallbackScheme = String(monitor?.type ?? '').toLowerCase() === 'http' ? 'http://' : 'https://';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `${fallbackScheme}${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new UserError('That address is not a valid link. Use something like `https://example.com`.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UserError('Only http:// and https:// addresses can be checked.');
  }
  const port = Number(monitor?.port);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) url.port = String(port);
  url.hash = '';
  return url;
}

// "host", "host:port", "[::1]:port" through the Minecraft address parser, which already enforces
// sane hostname characters. URL targets (ssl, vps) contribute their host and port.
function hostPortOf(monitor, defaultPort) {
  const raw = String(monitor?.target ?? '').trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new UserError('That address is not a valid link.');
    }
    const override = Number(monitor?.port);
    const port = Number.isInteger(override) && override >= 1 && override <= 65535
      ? override
      : Number(url.port) || defaultPort;
    return { host: url.hostname.replace(/^\[|\]$/g, ''), port, explicitPort: Boolean(url.port) };
  }
  const parsed = parseAddress(raw, defaultPort);
  const override = Number(monitor?.port);
  if (!parsed.explicitPort && Number.isInteger(override) && override >= 1 && override <= 65535) {
    parsed.port = override;
  }
  return parsed;
}

const addressOf = (parsed) => (parsed.host.includes(':') ? `[${parsed.host}]:${parsed.port}` : `${parsed.host}:${parsed.port}`);

// A TCP fallback target for a monitor whose target is a URL.
function tcpFallbackOf(monitor) {
  const raw = String(monitor?.target ?? '').trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const override = Number(monitor?.port);
  const port = Number.isInteger(override) && override >= 1 && override <= 65535
    ? override
    : Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) return null;
  return { host, port };
}

// "200-299", "200,204" or "200-204,301" -> [[200,299]]. Defaults to a 2xx range.
export function parseStatusSpec(spec) {
  const ranges = [];
  for (const part of String(spec ?? '').split(',')) {
    const match = /^\s*(\d{3})(?:\s*-\s*(\d{3}))?\s*$/.exec(part);
    if (!match) continue;
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (from <= to) ranges.push([from, to]);
  }
  return ranges.length ? ranges : [[200, 299]];
}

export const statusMatches = (code, spec) =>
  Number.isInteger(code) && parseStatusSpec(spec).some(([from, to]) => code >= from && code <= to);

function authHeaders(credentials, monitor) {
  const headers = { 'user-agent': USER_AGENT, accept: '*/*' };
  const extra = cfg(monitor, 'headers');
  if (Array.isArray(extra)) {
    for (const item of extra.slice(0, 20)) {
      const name = String(item?.name ?? item?.key ?? '').trim();
      const value = String(item?.value ?? '');
      if (!/^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/i.test(name)) continue;
      if (/[\r\n]/.test(value) || value.length > 1000) continue;
      headers[name] = value;
    }
  }
  if (typeof credentials.bearerToken === 'string' && credentials.bearerToken.trim()) {
    headers.authorization = `Bearer ${credentials.bearerToken.trim()}`;
  } else if (typeof credentials.basicUser === 'string' && credentials.basicUser.trim()) {
    const pass = typeof credentials.basicPass === 'string' ? credentials.basicPass : '';
    headers.authorization = `Basic ${Buffer.from(`${credentials.basicUser.trim()}:${pass}`, 'utf8').toString('base64')}`;
  }
  if (typeof credentials.headerName === 'string' && typeof credentials.headerValue === 'string') {
    const name = credentials.headerName.trim();
    const value = credentials.headerValue;
    if (/^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/i.test(name) && value && !/[\r\n]/.test(value) && value.length <= 1000) {
      headers[name] = value;
    }
  }
  return headers;
}

function withTimeout(promise, ms, message = 'The check timed out.') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

// ---- HTTP / REST --------------------------------------------------------------------------

export async function checkHttp(monitor, secret) {
  const started = performance.now();
  const credentials = secretOf(monitor, secret);
  const timeoutMs = timeoutOf(monitor);

  let url;
  try {
    validateMonitorTarget(monitor?.type ?? 'http', monitor?.target);
    url = targetUrl(monitor);
  } catch (error) {
    return checkResult({ latencyMs: elapsed(started), error: describeError(error) });
  }

  const expectedBody = String(cfg(monitor, 'expectedBody', 'expected_body') ?? '').trim();
  const expectedStatus = cfg(monitor, 'expectedStatus', 'expected_status') ?? '200-299';
  const method = String(cfg(monitor, 'method') ?? 'GET').toUpperCase().slice(0, 10) || 'GET';
  const headers = authHeaders(credentials, monitor);
  const threshold = latencyThresholdOf(monitor);
  const redirects = [];

  let response = null;
  let finalUrl = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      await assertSafeHost(url.hostname);
      response = await fetch(url, {
        method,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        if (hop === MAX_REDIRECTS) break;
        const next = new URL(location, url);
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          throw new UserError('That link redirects to something other than http:// or https://.');
        }
        redirects.push(next.toString());
        try {
          await response.body?.cancel?.();
        } catch {
          // body already closed
        }
        url = next;
        finalUrl = next;
        continue;
      }
      break;
    }
  } catch (error) {
    return checkResult({ latencyMs: elapsed(started), error: describeError(error), meta: { url: url.toString() } });
  }

  const latencyMs = elapsed(started);
  const statusCode = response?.status ?? null;
  const meta = {
    url: finalUrl.toString(),
    redirects: redirects.length,
    contentType: response?.headers?.get('content-type') ?? null,
  };

  if (!statusMatches(statusCode, expectedStatus)) {
    return checkResult({
      latencyMs,
      statusCode,
      meta,
      error: `Returned HTTP ${statusCode}, expected ${String(expectedStatus)}.`,
    });
  }

  if (expectedBody) {
    let body = '';
    try {
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES * 20) {
        meta.bodySkipped = true;
      } else {
        body = await withTimeout(response.text(), timeoutMs, 'The response body took too long.');
      }
    } catch (error) {
      return checkResult({ latencyMs, statusCode, meta, error: describeError(error) });
    }
    if (!body.includes(expectedBody)) {
      return checkResult({
        latencyMs,
        statusCode,
        meta,
        error: `The response did not contain “${clip(expectedBody, 80)}”.`,
      });
    }
    meta.bodyMatched = true;
  }

  const slow = threshold > 0 && latencyMs > threshold;
  return checkResult({
    ok: true,
    status: slow ? 'degraded' : 'up',
    latencyMs,
    statusCode,
    meta: slow ? { ...meta, slow: true, slowReason: `Answered in ${latencyMs} ms, above the ${threshold} ms limit.` } : meta,
    error: slow ? `Slow response: ${latencyMs} ms, above the ${threshold} ms limit.` : null,
  });
}

// ---- Minecraft ----------------------------------------------------------------------------

// Keeps only the metrics the game server actually reported. Values that are missing stay null so a
// panel never shows a made-up TPS or RAM figure.
export function normalizeGameMetrics(input) {
  const source = input && typeof input === 'object' ? (input.metrics && typeof input.metrics === 'object' ? input.metrics : input) : {};
  const num = (...keys) => {
    for (const key of keys) {
      const value = Number(source[key]);
      if (Number.isFinite(value) && value >= 0) return value;
    }
    return null;
  };
  return {
    tps: num('tps'),
    mspt: num('mspt'),
    ramUsedMb: num('ramUsedMb', 'ram_used_mb'),
    ramMaxMb: num('ramMaxMb', 'ram_max_mb'),
    cpuPercent: num('cpuPercent', 'cpu_percent', 'cpu'),
  };
}

// Agent/VPS telemetry. Every field is optional and stays null when it was not reported, so nothing
// is invented for a machine that only sends CPU.
export function normalizeVpsMetrics(input) {
  const source = input && typeof input === 'object' ? (input.metrics && typeof input.metrics === 'object' ? input.metrics : input) : {};
  const num = (...keys) => {
    for (const key of keys) {
      const value = Number(source[key]);
      if (Number.isFinite(value) && value >= 0) return value;
    }
    return null;
  };
  const ramUsedBytes = num('ramUsedBytes', 'ram_used_bytes');
  const ramTotalBytes = num('ramTotalBytes', 'ram_total_bytes');
  const diskUsedBytes = num('diskUsedBytes', 'disk_used_bytes');
  const diskTotalBytes = num('diskTotalBytes', 'disk_total_bytes');
  const percent = (used, total) => (used !== null && total !== null && total > 0 ? Math.min(100, Math.round((used / total) * 1000) / 10) : null);
  const rawLoad = source.loadAvg ?? source.load_avg;
  const loadAvg = Array.isArray(rawLoad)
    ? rawLoad.slice(0, 3).map((value) => (Number.isFinite(Number(value)) ? Number(value) : 0))
    : null;
  const services = Array.isArray(source.services)
    ? source.services
        .slice(0, 40)
        .map((item) => ({
          name: String(item?.name ?? item?.service ?? '').slice(0, 60),
          active: item?.active === true || String(item?.state ?? '').toLowerCase() === 'active' || String(item?.active) === 'true',
          detail: item?.detail ? String(item.detail).slice(0, 120) : null,
        }))
        .filter((item) => item.name)
    : null;
  const uptime = num('uptimeSec', 'uptime_sec', 'uptime');

  return {
    cpuPercent: num('cpuPercent', 'cpu_percent', 'cpu'),
    ramUsedBytes,
    ramTotalBytes,
    ramPercent: percent(ramUsedBytes, ramTotalBytes),
    diskUsedBytes,
    diskTotalBytes,
    diskPercent: percent(diskUsedBytes, diskTotalBytes),
    netRxBytes: num('netRxBytes', 'net_rx_bytes', 'rxBytes'),
    netTxBytes: num('netTxBytes', 'net_tx_bytes', 'txBytes'),
    uptimeSec: uptime === null ? null : Math.round(uptime),
    loadAvg,
    services,
    temperatureC: num('temperatureC', 'temperature_c', 'tempC'),
  };
}

const VPS_METRIC_KEYS = [
  'cpuPercent',
  'ramUsedBytes',
  'ramTotalBytes',
  'ramPercent',
  'diskUsedBytes',
  'diskTotalBytes',
  'diskPercent',
  'netRxBytes',
  'netTxBytes',
  'uptimeSec',
  'loadAvg',
  'services',
  'temperatureC',
];

export function hasVpsMetrics(metrics) {
  return Boolean(metrics) && VPS_METRIC_KEYS.some((key) => {
    const value = metrics[key];
    if (value === null || value === undefined) return false;
    if (Array.isArray(value)) return value.length > 0;
    return true;
  });
}

// Resource alerts in the shape monitoring.js turns into notifications.
function vpsAlerts(monitor, metrics) {
  const alerts = [];
  const check = (key, value, limit, label) => {
    if (value === null || value === undefined) return;
    const threshold = Number(limit);
    if (!Number.isFinite(threshold)) return;
    if (Number(value) >= threshold) alerts.push({ key, label, value: Math.round(Number(value) * 10) / 10, limit: threshold });
  };
  check('cpu', metrics.cpuPercent, cfg(monitor, 'cpuThreshold') ?? 90, 'CPU');
  check('ram', metrics.ramPercent, cfg(monitor, 'ramThreshold') ?? 90, 'RAM');
  check('disk', metrics.diskPercent, cfg(monitor, 'diskThreshold') ?? 90, 'Disk');
  check('temperature', metrics.temperatureC, cfg(monitor, 'temperatureThreshold') ?? 85, 'Temperature');
  return alerts;
}

async function fetchMetrics(urlText, token, timeoutMs) {
  const raw = String(urlText ?? '').trim();
  if (!raw) return null;
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UserError('The metrics address must be an http(s) link.');
  await assertSafeHost(url.hostname);
  const headers = { 'user-agent': USER_AGENT, accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${String(token).trim()}`;
  const response = await fetch(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`The metrics endpoint returned HTTP ${response.status}.`);
  const json = await response.json();
  return normalizeGameMetrics(json);
}

export async function checkMinecraft(monitor, secret) {
  const started = performance.now();
  const edition = String(monitor?.type ?? '').toLowerCase() === 'mc_bedrock' ? 'bedrock' : 'java';
  const timeoutMs = timeoutOf(monitor);
  const credentials = secretOf(monitor, secret);

  let parsed;
  try {
    parsed = hostPortOf(monitor, edition === 'bedrock' ? 19132 : 25565);
    await assertSafeHost(parsed.host);
  } catch (error) {
    return checkResult({ latencyMs: elapsed(started), error: describeError(error), meta: { edition } });
  }

  const address = addressOf(parsed);
  let ping;
  try {
    ping = await pingMinecraft(address, edition, { timeoutMs });
  } catch (error) {
    return checkResult({ latencyMs: elapsed(started), error: describeError(error), meta: { edition } });
  }

  const latencyMs = elapsed(started);
  const meta = {
    edition,
    address,
    version: ping.version ?? null,
    motd: clip(ping.motd ?? '', 300),
    sample: Array.isArray(ping.players?.sample) ? ping.players.sample.slice(0, 20) : [],
    metrics: null,
    metricsError: null,
  };

  // Optional authenticated metrics endpoint (a plugin bridge or the VPS agent). When it is not
  // configured, or fails, metrics stay null rather than being invented.
  const metricsUrl = cfg(monitor, 'metricsUrl');
  if (metricsUrl) {
    const token = credentials.metricsToken ?? credentials.metrics_token ?? credentials.bearerToken ?? '';
    try {
      meta.metrics = await fetchMetrics(metricsUrl, token, timeoutMs);
    } catch (error) {
      meta.metrics = null;
      meta.metricsError = describeError(error);
    }
  }

  if (!ping.online) {
    return checkResult({
      latencyMs,
      meta,
      error: `The ${edition === 'bedrock' ? 'Bedrock' : 'Java'} server did not answer a status ping.`,
    });
  }

  const threshold = latencyThresholdOf(monitor);
  const slow = threshold > 0 && latencyMs > threshold;
  if (slow) {
    meta.slow = true;
    meta.slowReason = `Status answered in ${latencyMs} ms, above the ${threshold} ms limit.`;
  }
  return checkResult({
    ok: true,
    status: slow ? 'degraded' : 'up',
    latencyMs,
    playersOnline: Number.isFinite(ping.players?.online) ? ping.players.online : 0,
    playersMax: Number.isFinite(ping.players?.max) ? ping.players.max : 0,
    meta,
    error: slow ? `Slow response: ${latencyMs} ms, above the ${threshold} ms limit.` : null,
  });
}

// ---- TCP ----------------------------------------------------------------------------------

export async function checkTcp(monitor) {
  const started = performance.now();
  const timeoutMs = timeoutOf(monitor);

  let parsed;
  try {
    parsed = hostPortOf(monitor, 80);
    await assertSafeHost(parsed.host);
  } catch (error) {
    return checkResult({ latencyMs: elapsed(started), error: describeError(error) });
  }

  const connectStart = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host: parsed.host, port: parsed.port });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(
      () => finish(checkResult({ latencyMs: elapsed(started), meta: { address: addressOf(parsed) }, error: `No handshake within ${timeoutMs} ms.` })),
      timeoutMs,
    );
    timer.unref?.();

    socket.once('connect', () => {
      const latencyMs = Math.max(1, Math.round(performance.now() - connectStart));
      const threshold = latencyThresholdOf(monitor);
      const slow = threshold > 0 && latencyMs > threshold;
      finish(
        checkResult({
          ok: true,
          status: slow ? 'degraded' : 'up',
          latencyMs,
          statusCode: null,
          meta: slow
            ? { address: addressOf(parsed), remoteAddress: socket.remoteAddress ?? null, slow: true, slowReason: `Handshake took ${latencyMs} ms, above the ${threshold} ms limit.` }
            : { address: addressOf(parsed), remoteAddress: socket.remoteAddress ?? null },
          error: slow ? `Slow handshake: ${latencyMs} ms, above the ${threshold} ms limit.` : null,
        }),
      );
    });

    socket.once('error', (error) => {
      finish(checkResult({ latencyMs: elapsed(started), meta: { address: addressOf(parsed) }, error: describeError(error) }));
    });
  });
}

// ---- DNS ----------------------------------------------------------------------------------

function flattenDnsRecords(type, records) {
  const list = Array.isArray(records) ? records : [];
  const out = [];
  for (const record of list.slice(0, 50)) {
    if (typeof record === 'string') out.push(record);
    else if (Array.isArray(record)) out.push(record.join(''));
    else if (record && typeof record === 'object') {
      if (type === 'MX') out.push(`${record.priority} ${record.exchange}`);
      else if (type === 'SRV') out.push(`${record.priority} ${record.weight} ${record.port} ${record.name}`);
      else if (record.address) out.push(String(record.address));
      else out.push(JSON.stringify(record).slice(0, 200));
    }
  }
  return out;
}

export async function checkDns(monitor) {
  const started = performance.now();
  const type = String(cfg(monitor, 'recordType', 'record_type') ?? 'A').toUpperCase();
  const method = DNS_LOOKUPS[type];
  if (!method) {
    return checkResult({ latencyMs: elapsed(started), error: `Unsupported DNS record type "${clip(type, 12)}".` });
  }

  let parsed;
  try {
    parsed = hostPortOf(monitor, 53);
    await assertSafeHost(parsed.host);
  } catch (error) {
    return checkResult({ latencyMs: elapsed(started), error: describeError(error), meta: { recordType: type } });
  }

  let records;
  try {
    records = await withTimeout(dns[method](parsed.host), timeoutOf(monitor), 'The DNS lookup timed out.');
  } catch (error) {
    const code = String(error?.code ?? '');
    const message = code === 'ENOTFOUND' || code === 'ENODATA'
      ? `No ${type} records were found for that host.`
      : describeError(error);
    return checkResult({ latencyMs: elapsed(started), error: message, meta: { recordType: type, host: parsed.host } });
  }

  const values = flattenDnsRecords(type, records);
  const latencyMs = elapsed(started);
  const meta = { recordType: type, host: parsed.host, records: values.slice(0, 20), count: values.length };

  if (!values.length) {
    return checkResult({ latencyMs, meta, error: `No ${type} records were found for that host.` });
  }

  const expected = String(cfg(monitor, 'expectedBody', 'expected_body') ?? '').trim();
  if (expected && !values.some((value) => value.toLowerCase().includes(expected.toLowerCase()))) {
    return checkResult({ latencyMs, meta, error: `None of the ${type} records contain “${clip(expected, 80)}”.` });
  }

  return checkResult({ ok: true, status: 'up', latencyMs, meta });
}

// ---- TLS certificate ----------------------------------------------------------------------

export async function checkSsl(monitor) {
  const started = performance.now();
  const timeoutMs = timeoutOf(monitor);
  const warnDays = intBetween(cfg(monitor, 'sslWarnDays', 'ssl_warn_days'), 0, 365, 14);

  let parsed;
  try {
    parsed = hostPortOf(monitor, 443);
    await assertSafeHost(parsed.host);
  } catch (error) {
    return checkResult({ latencyMs: elapsed(started), error: describeError(error) });
  }

  return new Promise((resolve) => {
    let settled = false;
    const connectStart = performance.now();
    const socket = tlsConnect({
      host: parsed.host,
      port: parsed.port,
      servername: net.isIP(parsed.host) ? undefined : parsed.host,
      rejectUnauthorized: false,
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(
      () => finish(checkResult({ latencyMs: elapsed(started), error: `The TLS handshake did not finish within ${timeoutMs} ms.` })),
      timeoutMs,
    );
    timer.unref?.();

    socket.once('error', (error) => {
      finish(checkResult({ latencyMs: elapsed(started), meta: { host: parsed.host, port: parsed.port }, error: describeError(error) }));
    });

    socket.once('secureConnect', () => {
      const latencyMs = Math.max(1, Math.round(performance.now() - connectStart));
      let cert = {};
      try {
        cert = socket.getPeerCertificate(true) ?? {};
      } catch {
        cert = {};
      }
      const validTo = cert.valid_to ? new Date(cert.valid_to) : null;
      const validFrom = cert.valid_from ? new Date(cert.valid_from) : null;
      const daysRemaining = validTo && !Number.isNaN(validTo.getTime())
        ? Math.floor((validTo.getTime() - Date.now()) / DAY_MS)
        : null;
      const issuer = cert.issuer ?? {};
      const meta = {
        host: parsed.host,
        port: parsed.port,
        subject: cert.subject?.CN ?? null,
        issuer: issuer.O ?? issuer.CN ?? null,
        issuerCn: issuer.CN ?? null,
        authorized: Boolean(socket.authorized),
        authorizationError: socket.authorizationError ? String(socket.authorizationError) : null,
        validFrom: validFrom && !Number.isNaN(validFrom.getTime()) ? validFrom.toISOString() : null,
        validTo: validTo && !Number.isNaN(validTo.getTime()) ? validTo.toISOString() : null,
        daysRemaining,
        warningDays: warnDays,
      };

      if (daysRemaining === null) {
        finish(checkResult({ latencyMs, meta, error: 'The server did not present a certificate.' }));
        return;
      }
      if (daysRemaining < 0) {
        finish(checkResult({ latencyMs, meta, error: `The certificate expired ${Math.abs(daysRemaining)} day(s) ago.` }));
        return;
      }
      if (daysRemaining <= warnDays) {
        finish(
          checkResult({
            ok: true,
            status: 'degraded',
            latencyMs,
            meta,
            error: `The certificate expires in ${daysRemaining} day(s).`,
          }),
        );
        return;
      }
      finish(checkResult({ ok: true, status: 'up', latencyMs, meta }));
    });
  });
}

// ---- ICMP ---------------------------------------------------------------------------------

// Hostnames and IPs only: no spaces, no shell metacharacters, so the argument handed to ping can
// never be read as a flag or a second command.
const ICMP_TARGET_RE = /^[a-zA-Z0-9.-]+$/;

function parsePingLatency(output) {
  const match = /time[=<]\s*([\d.]+)\s*ms/i.exec(output);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? Math.max(1, Math.round(value)) : null;
}

function execPing(host, timeoutMs) {
  const args = process.platform === 'win32'
    ? ['-n', '1', '-w', String(timeoutMs)]
    : ['-c', '1', '-W', String(process.platform === 'darwin' ? timeoutMs : Math.max(1, Math.round(timeoutMs / 1000)))];
  return new Promise((resolve) => {
    execFile('ping', [...args, host], { timeout: timeoutMs + 2000, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export async function checkIcmp(monitor) {
  const started = performance.now();
  const timeoutMs = timeoutOf(monitor);
  const host = String(monitor?.target ?? '').trim().replace(/^\[|\]$/g, '');

  if (!host || host.length > 253 || !ICMP_TARGET_RE.test(host)) {
    return checkResult({
      latencyMs: elapsed(started),
      error: 'Enter a hostname or IP address using only letters, digits, dots and dashes.',
    });
  }

  try {
    await assertSafeHost(host);
  } catch (error) {
    return checkResult({ latencyMs: elapsed(started), error: describeError(error) });
  }

  const { error, stdout, stderr } = await execPing(host, timeoutMs);
  const latencyMs = elapsed(started);
  const meta = { host, output: clip(`${stdout}\n${stderr}`.trim(), 300) };

  if (error && error.code === 'ENOENT') {
    return checkResult({
      latencyMs,
      meta,
      error: 'ICMP ping is not available on this host. Install ping, or monitor the server over TCP instead.',
    });
  }

  const reply = parsePingLatency(stdout);
  const success = !error && reply !== null;
  if (!success) {
    const failure = error?.killed
      ? `No reply within ${timeoutMs} ms.`
      : clip(stderr.trim() || stdout.trim() || error?.message || 'The host did not reply to the ping.', 200);
    return checkResult({ latencyMs, meta, error: failure });
  }

  const threshold = latencyThresholdOf(monitor);
  const slow = threshold > 0 && reply > threshold;
  if (slow) {
    meta.slow = true;
    meta.slowReason = `Replied in ${reply} ms, above the ${threshold} ms limit.`;
  }
  return checkResult({
    ok: true,
    status: slow ? 'degraded' : 'up',
    latencyMs: reply,
    meta,
    error: slow ? `Slow reply: ${reply} ms, above the ${threshold} ms limit.` : null,
  });
}

// ---- Pterodactyl panel --------------------------------------------------------------------

const PTERO_STATES = {
  running: 'up',
  starting: 'degraded',
  stopping: 'degraded',
  offline: 'down',
};

export async function checkPterodactyl(monitor, secret) {
  const started = performance.now();
  const timeoutMs = timeoutOf(monitor);
  const credentials = secretOf(monitor, secret);
  const apiKey = String(credentials.apiKey ?? credentials.api_key ?? credentials.bearerToken ?? '').trim();
  const serverId = String(cfg(monitor, 'serverId', 'server_id', 'identifier') ?? '').trim();

  if (!apiKey) {
    return checkResult({ latencyMs: elapsed(started), error: 'Add a Pterodactyl client API key for this monitor.' });
  }
  if (!/^[a-z0-9-]{1,64}$/i.test(serverId)) {
    return checkResult({ latencyMs: elapsed(started), error: 'Enter the Pterodactyl server identifier, like `1a2b3c4d`.' });
  }

  let endpoint;
  try {
    const base = targetUrl(monitor);
    await assertSafeHost(base.hostname);
    endpoint = new URL(`/api/client/servers/${encodeURIComponent(serverId)}/resources`, base);
  } catch (error) {
    return checkResult({ latencyMs: elapsed(started), error: describeError(error) });
  }

  let response;
  try {
    response = await fetch(endpoint, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'user-agent': USER_AGENT },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return checkResult({ latencyMs: elapsed(started), error: describeError(error), meta: { serverId } });
  }

  const latencyMs = elapsed(started);
  if (response.status === 401 || response.status === 403) {
    return checkResult({
      latencyMs,
      statusCode: response.status,
      meta: { serverId },
      error: 'The Pterodactyl API key was rejected. Check that it is a Client API key for this panel.',
    });
  }
  if (!response.ok) {
    return checkResult({
      latencyMs,
      statusCode: response.status,
      meta: { serverId },
      error: `The panel returned HTTP ${response.status}.`,
    });
  }

  let body;
  try {
    body = await response.json();
  } catch (error) {
    return checkResult({ latencyMs, statusCode: response.status, meta: { serverId }, error: describeError(error) });
  }

  const attributes = body?.attributes ?? {};
  const resources = attributes.resources ?? {};
  const state = String(attributes.current_state ?? '').toLowerCase();
  const status = PTERO_STATES[state] ?? 'down';
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
  const meta = {
    serverId,
    serverName: attributes.name ? clip(attributes.name, 100) : null,
    state: state || 'unknown',
    suspended: Boolean(attributes.is_suspended),
    cpuPercent: num(resources.cpu_absolute),
    ramBytes: num(resources.memory_bytes),
    diskBytes: num(resources.disk_bytes),
    netRxBytes: num(resources.network_rx_bytes),
    netTxBytes: num(resources.network_tx_bytes),
    uptimeMs: num(resources.uptime),
  };

  if (status === 'down') {
    const reason = meta.suspended ? 'The server is suspended.' : `The server is ${state || 'offline'}.`;
    return checkResult({ status, statusCode: response.status, latencyMs, meta, error: reason });
  }

  const threshold = latencyThresholdOf(monitor);
  const slow = threshold > 0 && latencyMs > threshold;
  const degraded = status === 'degraded';
  if (degraded || slow) {
    meta.slow = slow;
    meta.slowReason = degraded ? `The server is ${state}.` : `Panel replied in ${latencyMs} ms, above the ${threshold} ms limit.`;
  }
  return checkResult({
    ok: true,
    status: degraded || slow ? 'degraded' : 'up',
    latencyMs,
    statusCode: response.status,
    meta,
    error: degraded ? `The server is ${state}.` : slow ? `Slow panel response: ${latencyMs} ms.` : null,
  });
}

// ---- Heartbeat and VPS agent --------------------------------------------------------------

function agentLastSeen(monitor) {
  // Only a heartbeat or agent push counts. last_checked_at moves on every loop run, so using it
  // here would mean a monitor that never reports could still look fresh.
  const stamps = [Number(monitor?.last_heartbeat_at) || 0, Number(monitor?.last_agent_at) || 0];
  return Math.max(0, ...stamps);
}

function heartbeatState(monitor, now = Date.now()) {
  const interval = intBetween(monitor?.interval_sec, 15, 86_400, 60);
  const grace = intBetween(cfg(monitor, 'graceSec', 'grace_sec'), 0, 86_400, Math.max(30, Math.round(interval / 2)));
  const last = agentLastSeen(monitor);
  const ageMs = last ? Math.max(0, now - last) : null;
  const allowedMs = (interval + grace) * 1000;
  return { interval, grace, last, ageMs, allowedMs, fresh: ageMs !== null && ageMs <= allowedMs };
}

export function checkHeartbeat(monitor, now = Date.now()) {
  const state = heartbeatState(monitor, now);
  const meta = {
    lastHeartbeatAt: state.last || null,
    ageSec: state.ageMs === null ? null : Math.round(state.ageMs / 1000),
    allowedSec: Math.round(state.allowedMs / 1000),
    intervalSec: state.interval,
    graceSec: state.grace,
  };
  if (state.ageMs === null) {
    return checkResult({ meta, error: 'No heartbeat has been received yet.' });
  }
  if (!state.fresh) {
    return checkResult({
      meta,
      error: `No heartbeat for ${Math.round(state.ageMs / 1000)}s (limit ${meta.allowedSec}s).`,
    });
  }
  return checkResult({ ok: true, status: 'up', latencyMs: 0, meta });
}

export async function checkVps(monitor) {
  // Agent telemetry wins while it is fresh; otherwise fall back to a real TCP handshake so a dead
  // agent still shows as offline instead of silently staying green.
  const state = heartbeatState(monitor);
  if (state.fresh) {
    const metrics = normalizeVpsMetrics(monitor);
    const alerts = vpsAlerts(monitor, metrics);
    const meta = {
      source: 'agent',
      lastAgentAt: state.last,
      ageSec: state.ageMs === null ? null : Math.round(state.ageMs / 1000),
      ...metrics,
      alerts,
    };
    if (!hasVpsMetrics(metrics)) {
      return checkResult({ ok: true, status: 'up', latencyMs: 0, meta });
    }
    if (alerts.length) {
      return checkResult({
        ok: true,
        status: 'degraded',
        latencyMs: 0,
        meta,
        error: alerts.map((alert) => `${alert.label} at ${alert.value}${alert.key === 'temperature' ? '°C' : '%'}`).join(', '),
      });
    }
    return checkResult({ ok: true, status: 'up', latencyMs: 0, meta });
  }

  const fallback = tcpFallbackOf(monitor);
  const result = fallback
    ? await checkTcp({ ...monitor, target: addressOf(fallback), port: fallback.port })
    : checkResult({ error: 'The agent has not reported in, and this monitor has no address to reach over TCP.' });
  return {
    ...result,
    meta: {
      ...result.meta,
      source: 'tcp',
      agentAgeSec: state.ageMs === null ? null : Math.round(state.ageMs / 1000),
    },
  };
}

// ---- Dispatch -----------------------------------------------------------------------------

export async function runMonitorCheck(monitor) {
  if (!monitor || typeof monitor !== 'object') {
    return checkResult({ error: 'Monitor not found.' });
  }
  const type = String(monitor.type ?? '').toLowerCase();
  try {
    switch (type) {
      case 'http':
      case 'https':
      case 'rest_api':
        return await checkHttp(monitor);
      case 'mc_java':
      case 'mc_bedrock':
        return await checkMinecraft(monitor);
      case 'tcp':
        return await checkTcp(monitor);
      case 'vps':
        return await checkVps(monitor);
      case 'dns':
        return await checkDns(monitor);
      case 'ssl':
        return await checkSsl(monitor);
      case 'icmp':
        return await checkIcmp(monitor);
      case 'pterodactyl':
        return await checkPterodactyl(monitor);
      case 'heartbeat':
        return checkHeartbeat(monitor);
      default:
        return checkResult({ error: `Unknown monitor type "${clip(type, 24)}".` });
    }
  } catch (error) {
    return checkResult({ error: describeError(error) });
  }
}
