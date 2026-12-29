// Auto-updating system: checks GitHub (main branch commits or releases), backs up SQLite and
// config.js, applies updates for both git clones and release/tarball installs, and restarts
// cleanly through the supervisor (index.js) with automatic rollback on boot failure.
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { backupDatabase, dataDir, dbPath, kv } from './db.js';
import { brand } from './theme.js';
import { musicStatus } from './features/music.js';
import {
  clearPendingUpdate,
  clearRollbackReport,
  copyCodeTree,
  pendingFilePath,
  PRESERVED_PATHS,
  PRESERVE_ENTRIES,
  readJsonFile,
  readRollbackReport,
  RESTART_CODE,
  rollbackPendingUpdate,
  ROOT,
  writeJsonFile,
} from './rollback.js';
import { getBot } from './settings.js';
import { migrateGitOriginIfLegacy, normalizeUpdateRepo } from './updater-compat.js';
import { UserError } from './util.js';

export const DEFAULT_REPO = 'melondevv/All-in-one-Discord-bot';
const MAX_BACKUPS = 5;
const MAX_TARBALL_BYTES = 50 * 1024 * 1024;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const MANIFEST_PATH = join(dataDir, 'updater-manifest.json');

export function isValidRepo(repo) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) return false;
  const [owner, name] = repo.split('/');
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..';
}

export function parseSemver(input) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\da-z.-]+))?/i.exec(String(input ?? '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  };
}

// Returns 1 if a > b, -1 if a < b, 0 if equal (or unparseable).
export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return 0;
  for (const part of ['major', 'minor', 'patch']) {
    if (left[part] !== right[part]) return left[part] > right[part] ? 1 : -1;
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  const len = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < len; i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

export function verifyWebhookSignature(rawBody, signatureHeader, secret) {
  if (!secret || typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const left = Buffer.from(signatureHeader);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseOctal(buf, start, end) {
  const raw = buf.subarray(start, end).toString('utf8').replace(/\0.*$/, '').trim();
  return raw ? Number.parseInt(raw, 8) : 0;
}

function parsePaxPath(buf) {
  const text = buf.toString('utf8');
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(' ', offset);
    if (space < 0) break;
    const len = Number.parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(space + 1, offset + len - 1);
    const eq = record.indexOf('=');
    if (eq > 0 && record.slice(0, eq) === 'path') return record.slice(eq + 1);
    offset += len;
  }
  return null;
}

// Extracts a GitHub `.tar.gz` buffer into `destDir`, stripping the top-level repo folder and
// rejecting any symlinks or path traversal entries. Zero external binary or package dependencies.
export function extractTarGz(gzBuffer, destDir) {
  const tar = gunzipSync(gzBuffer);
  const root = resolve(destDir);
  mkdirSync(root, { recursive: true });
  const files = [];

  let offset = 0;
  let paxPath = null;
  let gnuLongName = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const size = parseOctal(header, 124, 136);
    const typeFlag = String.fromCharCode(header[156]);
    const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 'x') {
      paxPath = parsePaxPath(data);
      continue;
    }
    if (typeFlag === 'g') continue;
    if (typeFlag === 'L') {
      gnuLongName = data.toString('utf8').replace(/\0.*$/, '');
      continue;
    }

    const fullPath = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${nameRaw}` : nameRaw);
    paxPath = null;
    gnuLongName = null;

    // Only allow regular files and directories (never symlinks, hardlinks, or devices).
    if (typeFlag !== '0' && typeFlag !== '\0' && typeFlag !== '5') continue;

    // Reject traversal, backslashes, and absolute paths before normalizing.
    if (!fullPath || fullPath.startsWith('/') || fullPath.includes('\\')) continue;
    const rawParts = fullPath.split('/');
    if (rawParts.some((part) => part === '..')) continue;

    // Strip leading `<owner>-<repo>-<sha>/` directory from GitHub tarballs.
    const clean = posix.normalize(fullPath).replace(/^\/+/, '');
    const slash = clean.indexOf('/');
    if (slash < 0) continue;
    const rel = clean.slice(slash + 1).replace(/\/+$/, '');
    if (!rel || rel === '.' || rel.startsWith('..') || rel.includes('/../')) continue;

    const top = rel.split('/')[0];
    if (PRESERVE_ENTRIES.has(top)) continue;

    const outPath = resolve(root, ...rel.split('/'));
    if (!outPath.startsWith(`${root}${sep}`)) continue;

    if (typeFlag === '5') {
      mkdirSync(outPath, { recursive: true });
    } else {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, data);
      files.push(rel);
    }
  }
  return files;
}

function fileHash(path) {
  if (!existsSync(path)) return null;
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// Hashes every path in `files` (relative POSIX paths) under `dir`.
export function hashFiles(dir, files) {
  const root = resolve(dir);
  const out = {};
  for (const rel of files ?? []) {
    const full = resolve(root, ...String(rel).split('/'));
    if (!full.startsWith(`${root}${sep}`) || !existsSync(full)) continue;
    try {
      out[rel] = fileHash(full);
    } catch {
      // Unreadable or vanished file: leave it out of the manifest.
    }
  }
  return out;
}

// Files that the updater must keep instead of overwriting: anything the owner explicitly listed
// (nested paths in .git/info/exclude), plus files that differ from both the previous upstream
// release and the incoming one when a hash baseline is available.
export function detectLocalOverrides({ rootDir = ROOT, files = [], incomingHashes = {}, baselineHashes = null, explicit = PRESERVED_PATHS } = {}) {
  const root = resolve(rootDir);
  const explicitSet = explicit instanceof Set ? explicit : new Set(explicit ?? []);
  const keep = new Set();
  for (const rel of files) {
    const local = resolve(root, ...String(rel).split('/'));
    if (!local.startsWith(`${root}${sep}`) || !existsSync(local)) continue;
    const localHash = fileHash(local);
    const incoming = incomingHashes[rel] ?? null;
    if (incoming && localHash === incoming) continue;
    if (explicitSet.has(rel)) {
      keep.add(rel);
      continue;
    }
    if (baselineHashes && typeof baselineHashes === 'object') {
      const baseline = baselineHashes[rel] ?? null;
      if (!baseline || localHash !== baseline) keep.add(rel);
    }
  }
  return keep;
}

function isLocallyModified(rel, rootDir, baselineHashes) {
  if (!baselineHashes || typeof baselineHashes !== 'object') return false;
  const root = resolve(rootDir);
  const full = resolve(root, ...String(rel).split('/'));
  if (!full.startsWith(`${root}${sep}`) || !existsSync(full)) return false;
  const baseline = baselineHashes[rel] ?? null;
  return !baseline || fileHash(full) !== baseline;
}

// When an older install has a manifest without hashes, fetch the exact release it is running to
// learn which local files were customised. Failure simply means no automatic baseline.
async function fetchBaselineHashes(cfg, current, token) {
  const ref = current?.sha || current?.tag;
  if (!ref || current?.installType !== 'tarball') return null;
  try {
    const res = await fetch(`https://api.github.com/repos/${cfg.repo}/tarball/${encodeURIComponent(ref)}`, {
      headers: githubHeaders(),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_TARBALL_BYTES) return null;
    const dir = mkdtempSync(join(tmpdir(), 'melon-baseline-'));
    try {
      const files = extractTarGz(buf, dir);
      return hashFiles(dir, files);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    return null;
  }
}

function git(args, { cwd = ROOT, token = null } = {}) {
  const full = [];
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    full.push('-c', `http.extraHeader=Authorization: Basic ${basic}`);
  }
  full.push(...args);
  return execFileSync('git', full, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function listFilesRecursive(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relTop = relative(base, join(dir, entry.name)).split(sep)[0];
    if (PRESERVE_ENTRIES.has(relTop)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listFilesRecursive(full, base, out);
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join('/'));
  }
  return out;
}

export function getUpdaterConfig() {
  const saved = getBot().updater;
  const envMode = ['off', 'notify', 'auto'].includes(process.env.UPDATE_MODE) ? process.env.UPDATE_MODE : 'notify';
  const envChannel = ['main', 'releases'].includes(process.env.UPDATE_CHANNEL) ? process.env.UPDATE_CHANNEL : 'main';
  const rawEnvRepo = normalizeUpdateRepo(process.env.UPDATE_REPO);
  const envRepo = isValidRepo(rawEnvRepo) ? rawEnvRepo : DEFAULT_REPO;

  // In Docker the code lives in the image, so updates are a rebuild: the updater only notifies.
  const chosen = saved.mode || envMode;
  const mode = process.env.MELON_DOCKER === '1' && chosen === 'auto' ? 'notify' : chosen;
  const channel = saved.channel || envChannel;
  const rawSavedRepo = normalizeUpdateRepo(saved.repo);
  const repo = isValidRepo(rawSavedRepo) ? rawSavedRepo : envRepo;
  const branch = (process.env.UPDATE_BRANCH || 'main').trim() || 'main';
  const envInterval = Number.parseInt(process.env.UPDATE_INTERVAL ?? '', 10);
  const defaultInterval = channel === 'main' ? 15 : 360;
  const intervalMinutes = saved.intervalMinutes > 0
    ? saved.intervalMinutes
    : Number.isInteger(envInterval) && envInterval >= 1 && envInterval <= 1440
      ? envInterval
      : defaultInterval;

  return {
    mode,
    channel,
    repo,
    branch,
    intervalMinutes,
    deferDuringMusic: saved.deferDuringMusic,
    dmOwners: saved.dmOwners,
    notifyUsers: saved.notifyUsers ?? [],
    notifyChannel: saved.notifyChannel ?? null,
    notifyTemplate: saved.notifyTemplate ?? '',
    appliedTemplate: saved.appliedTemplate ?? '',
    quietHourUtc: saved.quietHourUtc,
    webhookConfigured: Boolean(process.env.UPDATE_WEBHOOK_SECRET),
    tokenConfigured: Boolean(process.env.UPDATE_TOKEN),
    defaults: { mode: envMode, channel: envChannel, repo: envRepo, intervalMinutes: defaultInterval },
  };
}

export function getCurrentBuild(rootDir = ROOT) {
  const pkg = readJsonFile(join(rootDir, 'package.json')) ?? {};
  const version = pkg.version || '1.0.0';

  if (existsSync(join(rootDir, '.git'))) {
    try {
      const sha = git(['rev-parse', 'HEAD'], { cwd: rootDir });
      const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rootDir });
      const commitMessage = git(['log', '-1', '--format=%s'], { cwd: rootDir });
      const commitDate = git(['log', '-1', '--format=%cI'], { cwd: rootDir });
      let tag = null;
      try {
        tag = git(['describe', '--tags', '--exact-match'], { cwd: rootDir });
      } catch {
        // HEAD is not on a tag
      }
      return {
        installType: 'git',
        version,
        sha,
        shortSha: sha.slice(0, 7),
        branch,
        tag,
        label: tag || sha.slice(0, 7),
        commitMessage,
        commitDate,
      };
    } catch {
      // git binary missing or repo broken; fall back to tarball metadata
    }
  }

  const saved = kv.get('updater:installed') ?? null;
  return {
    installType: 'tarball',
    version,
    sha: saved?.sha ?? null,
    shortSha: saved?.sha ? saved.sha.slice(0, 7) : null,
    branch: null,
    tag: saved?.tag ?? null,
    label: saved?.tag || (saved?.sha ? saved.sha.slice(0, 7) : `v${version}`),
    commitMessage: saved?.message ?? null,
    commitDate: saved?.date ?? null,
  };
}

function githubHeaders() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Melon-Bot-Updater',
  };
  if (process.env.UPDATE_TOKEN) headers.Authorization = `Bearer ${process.env.UPDATE_TOKEN}`;
  return headers;
}

async function githubJson(path) {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: githubHeaders(),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0') {
    throw new UserError('GitHub API rate limit reached. Add UPDATE_TOKEN in .env or try again later.');
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new UserError(`GitHub answered ${res.status} while checking for updates.`);
  return res.json();
}

const state = {
  client: null,
  shutdown: null,
  pollTimer: null,
  deferTimer: null,
  updating: false,
  restarting: false,
  deferredReason: null,
  lastCheck: kv.get('updater:lastCheck') ?? null,
  lastError: null,
};

function pruneBackups(backupsDir) {
  if (!existsSync(backupsDir)) return;
  const entries = readdirSync(backupsDir)
    .map((name) => {
      const full = join(backupsDir, name);
      try {
        return { name, full, mtime: statSync(full).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);

  for (const stale of entries.slice(MAX_BACKUPS)) {
    rmSync(stale.full, { recursive: true, force: true });
  }
}

export function listBackups() {
  const backupsDir = join(dataDir, 'backups');
  if (!existsSync(backupsDir)) return [];
  return readdirSync(backupsDir)
    .map((name) => {
      const full = join(backupsDir, name);
      try {
        const info = statSync(full);
        if (!info.isDirectory()) return null;
        const hasDb = existsSync(join(full, 'melon.db')) || existsSync(join(full, basename(dbPath)));
        return { name, createdAt: info.mtimeMs, hasDb };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function resolveUpdateRecipients(cfg = getUpdaterConfig(), client = state.client) {
  const explicit = Array.isArray(cfg?.notifyUsers) ? cfg.notifyUsers.filter(Boolean) : [];
  if (explicit.length) return [...new Set(explicit)];
  return [...new Set(client?.owners ?? [])];
}

// Renders a configurable update notification template. Empty leaves the default text; unknown
// placeholders are kept as typed so mistakes are visible, and Discord's 2000-character limit holds.
export function renderUpdateTemplate(template, vars = {}, fallback = '') {
  const source = typeof template === 'string' && template.trim() ? template : String(fallback ?? '');
  const out = source.replace(/\{(\w+)\}/g, (match, key) => (Object.hasOwn(vars, key) ? String(vars[key] ?? '') : match));
  return out.slice(0, 2000);
}

export async function sendUpdateMessage(text, { cfg = getUpdaterConfig(), client = state.client } = {}) {
  const result = { attempted: 0, sent: 0, failed: 0, channelSent: false };
  if (!client) return result;

  if (cfg.dmOwners) {
    const recipients = resolveUpdateRecipients(cfg, client);
    result.attempted = recipients.length;
    for (const id of recipients) {
      const user = await client.users.fetch(id).catch(() => null);
      if (!user) {
        result.failed += 1;
        continue;
      }
      const ok = await user.send({ content: text, allowedMentions: { parse: [] } })
        .then(() => {
          console.log(`[updater] Sent update notification DM to ${user.tag} (${id}).`);
          return true;
        })
        .catch((err) => {
          console.warn(`[updater] Could not DM ${id}: ${err.message}`);
          return false;
        });
      if (ok) result.sent += 1;
      else result.failed += 1;
    }
  }

  if (cfg.notifyChannel) {
    const ch = client.channels?.cache?.get(cfg.notifyChannel)
      ?? await client.channels?.fetch?.(cfg.notifyChannel).catch(() => null);
    if (ch?.isTextBased?.()) {
      result.channelSent = await ch.send({ content: text, allowedMentions: { parse: [] } })
        .then(() => true)
        .catch((err) => {
          console.warn(`[updater] Could not post update notification in channel ${cfg.notifyChannel}: ${err.message}`);
          return false;
        });
    }
  }
  return result;
}

export async function sendTestUpdateNotification() {
  const cfg = getUpdaterConfig();
  if (!cfg.dmOwners && !cfg.notifyChannel) {
    throw new UserError('Turn on update notifications or pick a notification channel first, then save your changes.');
  }
  const botName = brand().name || 'Melon';
  const current = getCurrentBuild();
  const fallback = `Test update notification for **${botName}** (\`v${current.version}\` · \`${current.label}\`). You will receive a message here when a new update is ready.`;
  const text = renderUpdateTemplate(cfg.notifyTemplate, {
    bot: botName,
    from: current.label,
    to: 'new-version',
    title: 'Test update title',
    url: `https://github.com/${cfg.repo}`,
    repo: cfg.repo,
    trigger: 'test',
  }, fallback);
  const res = await sendUpdateMessage(text, { cfg, client: state.client });
  if (res.sent === 0 && !res.channelSent) {
    throw new UserError('Could not deliver the test notification. Make sure the bot shares a server with the selected user(s) and their DMs are open, or check the notification channel permissions.');
  }
  return res;
}

export async function notifyOwners(check, { client = state.client } = {}) {
  if (!client || !check?.available || !check.latest?.ref) return { skipped: true };
  if (kv.get('updater:notifiedRef') === check.latest.ref) return { alreadyNotified: true };
  const cfg = getUpdaterConfig();
  const botName = brand().name || 'Melon';
  const headline = `A new GitHub update is available for **${botName}**: \`${check.current.label}\` → \`${check.latest.label}\``;
  const detail = check.latest.title ? `\n> ${check.latest.title}` : '';
  const link = check.latest.url ? `\n${check.latest.url}` : '';
  const fallback = `${headline}${detail}${link}\nRun \`/bot update\` or open **Bot settings → Updates** in the dashboard to install it.`;
  const text = renderUpdateTemplate(cfg.notifyTemplate, {
    bot: botName,
    from: check.current.label,
    to: check.latest.label,
    title: check.latest.title || '',
    url: check.latest.url || '',
    repo: cfg.repo,
    trigger: '',
  }, fallback);
  const res = await sendUpdateMessage(text, { cfg, client });
  if (res.sent > 0 || res.channelSent) {
    kv.set('updater:notifiedRef', check.latest.ref);
  }
  return res;
}

async function notifyOwnersApplied(fromLabel, toLabel, url, trigger) {
  if (!state.client) return;
  const cfg = getUpdaterConfig();
  const botName = brand().name || 'Melon';
  const link = url ? `\n${url}` : '';
  const fallback = `Updated **${botName}** from \`${fromLabel}\` → \`${toLabel}\` (${trigger}). Restarting now!${link}`;
  const text = renderUpdateTemplate(cfg.appliedTemplate, {
    bot: botName,
    from: fromLabel,
    to: toLabel,
    title: '',
    url: url || '',
    repo: cfg.repo,
    trigger,
  }, fallback);
  await sendUpdateMessage(text, { cfg });
}

export async function checkForUpdates({ notify = false } = {}) {
  const cfg = getUpdaterConfig();
  if (!isValidRepo(cfg.repo)) throw new UserError('Update repository must be in the format owner/repo.');

  const current = getCurrentBuild();
  let latest = null;
  let available = false;
  let behindBy = 0;
  let commits = [];
  let note = null;

  if (cfg.channel === 'releases') {
    const rel = await githubJson(`/repos/${cfg.repo}/releases/latest`);
    if (!rel) {
      note = 'No GitHub releases have been published yet. Switch the channel to main to track commits directly.';
    } else {
      latest = {
        ref: rel.tag_name,
        tag: rel.tag_name,
        label: rel.tag_name,
        title: rel.name || rel.tag_name,
        body: (rel.body || '').slice(0, 4000),
        date: rel.published_at,
        url: rel.html_url,
        tarballUrl: rel.tarball_url,
      };
      const localTag = current.tag || current.version;
      available = compareSemver(rel.tag_name, localTag) > 0;
    }
  } else {
    const data = await githubJson(`/repos/${cfg.repo}/commits/${encodeURIComponent(cfg.branch)}`);
    if (!data?.sha) throw new UserError(`Branch "${cfg.branch}" was not found in ${cfg.repo}.`);
    const firstLine = (data.commit?.message || '').split('\n')[0];
    latest = {
      ref: data.sha,
      tag: null,
      label: data.sha.slice(0, 7),
      title: firstLine,
      body: (data.commit?.message || '').slice(0, 2000),
      author: data.commit?.author?.name || data.author?.login || null,
      date: data.commit?.author?.date || null,
      url: data.html_url,
      tarballUrl: `https://api.github.com/repos/${cfg.repo}/tarball/${data.sha}`,
    };

    if (!current.sha) {
      available = true;
      note = 'Installed without git metadata. Updating once will record the commit and track future updates accurately.';
    } else if (current.sha !== latest.ref) {
      const cmp = await githubJson(`/repos/${cfg.repo}/compare/${current.sha}...${latest.ref}`).catch(() => null);
      if (cmp) {
        behindBy = cmp.ahead_by ?? 0;
        available = behindBy > 0;
        if (cmp.status === 'behind') note = 'Your local checkout is ahead of GitHub.';
        commits = (cmp.commits ?? []).slice(-8).reverse().map((c) => ({
          sha: c.sha.slice(0, 7),
          message: (c.commit?.message || '').split('\n')[0],
          author: c.commit?.author?.name || c.author?.login || '',
        }));
      } else {
        available = true;
      }
    }
  }

  const result = {
    checkedAt: Date.now(),
    repo: cfg.repo,
    channel: cfg.channel,
    branch: cfg.branch,
    current,
    latest,
    available,
    behindBy,
    commits,
    note,
  };
  state.lastCheck = result;
  state.lastError = null;
  kv.set('updater:lastCheck', result);

  if (notify && available && (cfg.dmOwners || cfg.notifyChannel)) {
    await notifyOwners(result);
  }
  return result;
}

function scheduleRestart(delayMs = 1500) {
  if (state.restarting) return;
  state.restarting = true;
  setTimeout(async () => {
    try {
      if (state.shutdown) await state.shutdown(RESTART_CODE);
      else process.exit(RESTART_CODE);
    } catch {
      process.exit(RESTART_CODE);
    }
  }, delayMs);
}

export function requestRestart() {
  if (process.env.MELON_SUPERVISED !== '1') {
    throw new UserError('Restart requires starting Melon with `node index.js` (without --no-supervisor).');
  }
  scheduleRestart(1200);
  return { restarting: true };
}

function scheduleDeferRetry() {
  clearTimeout(state.deferTimer);
  state.deferTimer = setTimeout(async () => {
    state.deferTimer = null;
    if (musicStatus().activePlayers > 0) {
      scheduleDeferRetry();
      return;
    }
    state.deferredReason = null;
    try {
      await applyUpdate({ trigger: 'deferred' });
    } catch (error) {
      state.lastError = error.message;
      console.error('[updater] Deferred update failed:', error.message);
    }
  }, 60_000);
  state.deferTimer.unref();
}

export async function applyUpdate({ force = false, trigger = 'manual' } = {}) {
  if (state.updating) throw new UserError('An update is already running.');
  if (process.env.MELON_DOCKER === '1') throw new UserError('This bot runs in Docker. Update it on the host: git pull, then docker compose up -d --build.');
  const cfg = getUpdaterConfig();
  if (!isValidRepo(cfg.repo)) throw new UserError('Update repository must be in the format owner/repo.');

  if (!force && cfg.deferDuringMusic && musicStatus().activePlayers > 0) {
    state.deferredReason = 'Waiting for active music playback to finish before updating.';
    scheduleDeferRetry();
    return { status: 'deferred', reason: state.deferredReason };
  }

  state.updating = true;
  state.deferredReason = null;
  state.lastError = null;

  try {
    const check = await checkForUpdates({ notify: false });
    if (!check.available && !force) {
      return { status: 'up-to-date', check };
    }
    if (!check.latest) {
      throw new UserError(check.note || 'No remote version is available to install.');
    }

    const current = check.current;
    const latest = check.latest;
    const token = process.env.UPDATE_TOKEN || null;

    // Pre-flight check for git working tree cleanliness before creating backups.
    let configDirty = false;
    if (current.installType === 'git') {
      const status = git(['status', '--porcelain']);
      const modified = status
        .split('\n')
        .filter((line) => line && !line.startsWith('??'))
        .map((line) => line.slice(3).trim());
      configDirty = modified.includes('config.js');
      const blockers = modified.filter((file) => file !== 'config.js');
      if (blockers.length) {
        throw new UserError(
          `Local edits in ${blockers.slice(0, 4).join(', ')}${blockers.length > 4 ? '…' : ''} would be overwritten. Commit, stash, or revert them before updating.`,
        );
      }

      migrateGitOriginIfLegacy(ROOT, (args, opts) => git(args, opts));

      const fetchRef = cfg.channel === 'releases' ? `refs/tags/${latest.tag}` : `refs/heads/${cfg.branch}`;
      const remoteUrl = `https://github.com/${cfg.repo}.git`;
      git(['fetch', '--no-tags', remoteUrl, fetchRef], { token });

      const ahead = Number.parseInt(git(['rev-list', '--count', 'FETCH_HEAD..HEAD']), 10) || 0;
      if (ahead > 0 && !force) {
        throw new UserError(`This checkout has ${ahead} unpushed local commit${ahead === 1 ? '' : 's'}. Push them first or force the update.`);
      }
    }

    // Backup SQLite + config.js (and code snapshot for tarball installs).
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = join(dataDir, 'backups', `${stamp}-${current.label.replace(/[^\w.-]/g, '_')}`);
    mkdirSync(backupDir, { recursive: true });
    const dbBackup = join(backupDir, basename(dbPath));
    backupDatabase(dbBackup);

    let configBackup = null;
    if (existsSync(join(ROOT, 'config.js'))) {
      configBackup = join(backupDir, 'config.js');
      copyFileSync(join(ROOT, 'config.js'), configBackup);
    }

    const beforeLockHash = fileHash(join(ROOT, 'package-lock.json')) || fileHash(join(ROOT, 'package.json'));
    const pending = {
      installType: current.installType,
      fromRef: current.sha || current.tag || current.version,
      fromBranch: current.branch,
      fromLabel: current.label,
      toRef: latest.ref,
      toLabel: latest.label,
      trigger,
      appliedAt: Date.now(),
      backupDir,
      dbBackup,
      dbPath,
      configBackup,
      codeBackupDir: null,
      addedFiles: [],
      depsChanged: false,
    };

    let mutated = false;
    try {
      if (current.installType === 'git') {
        writeJsonFile(pendingFilePath(dataDir), pending);
        mutated = true;
        if (configDirty) git(['checkout', '--', 'config.js']);
        if (cfg.channel === 'releases') git(['checkout', '--detach', 'FETCH_HEAD']);
        else git(['checkout', '-B', cfg.branch, 'FETCH_HEAD']);
        if (configDirty && configBackup) copyFileSync(configBackup, join(ROOT, 'config.js'));
      } else {
        const res = await fetch(latest.tarballUrl, {
          headers: githubHeaders(),
          signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw new UserError(`Failed to download update archive (${res.status}).`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_TARBALL_BYTES) throw new UserError('Update archive exceeded the safety size limit.');

        const staging = mkdtempSync(join(tmpdir(), 'melon-update-'));
        try {
          const extracted = extractTarGz(buf, staging);
          if (!existsSync(join(staging, 'package.json')) || !existsSync(join(staging, 'index.js'))) {
            throw new UserError('Downloaded archive is missing package.json or index.js.');
          }

          const codeBackupDir = join(backupDir, 'code');
          mkdirSync(codeBackupDir, { recursive: true });
          copyCodeTree(ROOT, codeBackupDir, { skipConfig: false });
          pending.codeBackupDir = codeBackupDir;

          const existingBefore = new Set(listFilesRecursive(ROOT));
          const previousManifest = readJsonFile(MANIFEST_PATH) ?? {};
          const previousFiles = previousManifest.files ?? [];
          const newSet = new Set(extracted);
          pending.addedFiles = extracted.filter((rel) => !existingBefore.has(rel));

          const incomingHashes = hashFiles(staging, extracted);
          const baselineHashes = previousManifest.hashes && typeof previousManifest.hashes === 'object'
            ? previousManifest.hashes
            : await fetchBaselineHashes(cfg, current, token);
          const preserved = detectLocalOverrides({
            rootDir: ROOT,
            files: extracted,
            incomingHashes,
            baselineHashes,
            explicit: PRESERVED_PATHS,
          });

          writeJsonFile(pendingFilePath(dataDir), pending);
          mutated = true;

          // Remove files that belonged to the previous managed release and were deleted upstream.
          for (const oldRel of previousFiles) {
            if (newSet.has(oldRel) || oldRel === 'config.js') continue;
            const top = oldRel.split('/')[0];
            if (PRESERVE_ENTRIES.has(top) || PRESERVED_PATHS.has(oldRel)) continue;
            if (isLocallyModified(oldRel, ROOT, baselineHashes)) continue;
            const target = resolve(ROOT, ...oldRel.split('/'));
            if (target.startsWith(`${ROOT}${sep}`)) rmSync(target, { force: true });
          }

          if (preserved.size) {
            const list = [...preserved].sort();
            console.log(`[updater] Keeping ${list.length} locally modified file${list.length === 1 ? '' : 's'}: ${list.slice(0, 12).join(', ')}${list.length > 12 ? '…' : ''}`);
            kv.set('updater:preserved', { at: Date.now(), files: list });
          } else {
            kv.set('updater:preserved', null);
          }
          copyCodeTree(staging, ROOT, { skipConfig: true, preserve: preserved });
          writeJsonFile(MANIFEST_PATH, {
            updatedAt: Date.now(),
            ref: latest.ref,
            files: extracted,
            hashes: incomingHashes,
            preserved: [...preserved].sort(),
          });
          kv.set('updater:installed', {
            sha: cfg.channel === 'main' ? latest.ref : null,
            tag: latest.tag,
            message: latest.title,
            date: latest.date,
            updatedAt: Date.now(),
          });
        } finally {
          rmSync(staging, { recursive: true, force: true });
        }
      }
    } catch (swapError) {
      if (mutated) {
        rollbackPendingUpdate(pending, { rootDir: ROOT, dataDir, reason: `Update failed mid-install: ${swapError.message}` });
      } else {
        clearPendingUpdate(dataDir);
      }
      throw swapError;
    }

    const afterLockHash = fileHash(join(ROOT, 'package-lock.json')) || fileHash(join(ROOT, 'package.json'));
    pending.depsChanged = beforeLockHash !== afterLockHash;
    writeJsonFile(pendingFilePath(dataDir), pending);

    // Quick syntax verification before handing off to the supervisor.
    try {
      execFileSync(process.execPath, ['--check', join(ROOT, 'src/main.js')], { stdio: 'pipe' });
    } catch (error) {
      console.error('[updater] Syntax check failed on updated code, rolling back immediately.');
      rollbackPendingUpdate(pending, { rootDir: ROOT, dataDir, reason: 'Syntax check failed after download' });
      throw new UserError(`Update failed syntax verification and was rolled back: ${error.message}`);
    }

    clearRollbackReport(dataDir);
    pruneBackups(join(dataDir, 'backups'));
    console.log(`[updater] Updated ${current.label} → ${latest.label} (${trigger}).`);
    if (cfg.dmOwners || cfg.notifyChannel) {
      await notifyOwnersApplied(current.label, latest.label, latest.url, trigger).catch(() => {});
    }

    if (process.env.MELON_SUPERVISED === '1') {
      scheduleRestart(1500);
      return { status: 'restarting', from: current.label, to: latest.label, depsChanged: pending.depsChanged };
    }
    return { status: 'applied-manual-restart', from: current.label, to: latest.label, depsChanged: pending.depsChanged };
  } catch (error) {
    state.lastError = error.message;
    throw error;
  } finally {
    state.updating = false;
  }
}

async function pollTick() {
  const cfg = getUpdaterConfig();
  if (cfg.mode === 'off') return;
  try {
    const check = await checkForUpdates({ notify: true });
    if (!check.available || cfg.mode !== 'auto') return;
    if (cfg.quietHourUtc >= 0 && new Date().getUTCHours() !== cfg.quietHourUtc) return;
    await applyUpdate({ trigger: 'scheduled' });
  } catch (error) {
    state.lastError = error.message;
    console.warn(`[updater] Check failed: ${error.message}`);
  }
}

export function rescheduleUpdater({ runNow = false, clearNotified = false } = {}) {
  clearInterval(state.pollTimer);
  state.pollTimer = null;
  if (clearNotified) kv.set('updater:notifiedRef', null);
  const cfg = getUpdaterConfig();
  if (cfg.mode === 'off') return;
  const ms = cfg.intervalMinutes * 60_000;
  state.pollTimer = setInterval(() => {
    pollTick().catch(() => {});
  }, ms);
  state.pollTimer.unref();
  if (runNow && state.client) {
    setTimeout(() => {
      pollTick().catch(() => {});
    }, 250).unref();
  }
}

export function startUpdater({ client, shutdown }) {
  state.client = client;
  state.shutdown = shutdown;
  const rollback = readRollbackReport(dataDir);
  if (rollback) {
    console.warn(`[updater] Previous update (${rollback.fromLabel} → ${rollback.toLabel}) was rolled back: ${rollback.reason}`);
  }
  rescheduleUpdater();
  const cfg = getUpdaterConfig();
  if (cfg.mode !== 'off') {
    const bootTimer = setTimeout(() => {
      pollTick().catch(() => {});
    }, 15_000);
    bootTimer.unref();
  }
}

export function handleWebhook({ event, rawBody, signature }) {
  const secret = process.env.UPDATE_WEBHOOK_SECRET;
  if (!secret) return { status: 404, body: { error: 'GitHub webhook is not enabled.' } };
  if (!verifyWebhookSignature(rawBody, signature, secret)) {
    return { status: 401, body: { error: 'Invalid webhook signature.' } };
  }
  if (event === 'ping') return { status: 200, body: { ok: true, message: 'Webhook connected.' } };

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { status: 400, body: { error: 'Invalid JSON payload.' } };
  }

  const cfg = getUpdaterConfig();
  const repoName = normalizeUpdateRepo(payload.repository?.full_name || '');
  if (!repoName || repoName.toLowerCase() !== cfg.repo.toLowerCase()) {
    return { status: 200, body: { ok: true, ignored: true, reason: 'Repository does not match.' } };
  }

  const matchesPush = event === 'push' && cfg.channel === 'main' && payload.ref === `refs/heads/${cfg.branch}`;
  const matchesRelease = event === 'release' && cfg.channel === 'releases' && payload.action === 'published';
  if (!matchesPush && !matchesRelease) {
    return { status: 200, body: { ok: true, ignored: true, reason: 'Event does not match configured update channel.' } };
  }

  if (cfg.mode === 'off') {
    return { status: 200, body: { ok: true, ignored: true, reason: 'Updater is turned off.' } };
  }

  setImmediate(async () => {
    try {
      const check = await checkForUpdates({ notify: true });
      if (check.available && cfg.mode === 'auto') {
        await applyUpdate({ trigger: 'webhook' });
      }
    } catch (error) {
      state.lastError = error.message;
      console.error('[updater] Webhook update failed:', error.message);
    }
  });

  return { status: 202, body: { ok: true, action: cfg.mode === 'auto' ? 'updating' : 'checking' } };
}

export function dismissRollbackReport() {
  clearRollbackReport(dataDir);
}

export function getUpdaterState() {
  return {
    config: getUpdaterConfig(),
    current: getCurrentBuild(),
    lastCheck: state.lastCheck,
    updating: state.updating,
    restarting: state.restarting,
    deferredReason: state.deferredReason,
    lastError: state.lastError,
    rollback: readRollbackReport(dataDir),
    backups: listBackups(),
    preservedFiles: kv.get('updater:preserved')?.files ?? [],
    supervised: process.env.MELON_SUPERVISED === '1',
  };
}
