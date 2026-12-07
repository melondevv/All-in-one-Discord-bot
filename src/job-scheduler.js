// Persistent job scheduler and bulk action queue.
//
// Every queued job is one row in `jobs` (migration v2 in migrations.js), so a restart never loses
// work. The worker claims a row atomically (pending -> running) before it runs, holds a lease on it
// while it runs, and re-queues a row whose lease expired: that is what makes a crash mid-job
// recoverable. Handlers are registered per kind and receive (payload, job, context); the bulk
// action kinds are built in and report their progress back into the row's payload.
//
// `repeat_ms` in the API is the `interval_ms` column: a repeating row stays `pending` and is moved
// to its next `run_at` after every successful run. Recurring jobs are identified by `key`, which
// lives in the payload as `_key` because the v2 table has no dedicated column for it.
import { randomUUID } from 'node:crypto';
import { db, sql } from './db.js';
import { emitEvent } from './event-bus.js';
import { ID_RE, UserError, givenRoleProblem, truncate } from './util.js';

// ---- Limits and defaults ----------------------------------------------------------------------

export const POLL_MS = 5_000;
export const LEASE_MS = 60_000;
export const CONCURRENCY = 3;
export const MAX_ATTEMPTS = 20;
export const BASE_BACKOFF_MS = 5_000;
export const MAX_BACKOFF_MS = 300_000;
export const MAX_BULK_TARGETS = 250;
export const BULK_CHUNK = 100;
export const BULK_PACE_MIN_MS = 150;
export const BULK_PACE_MAX_MS = 300;
export const MAX_JOB_ERRORS = 50;

export const JOB_STATUSES = Object.freeze(['pending', 'running', 'completed', 'failed', 'cancelled']);
export const BULK_ACTIONS = Object.freeze(['bulk.roles', 'bulk.cleanup']);

const MAX_KIND = 80;
const MAX_REASON = 512;
const MAX_ERROR_TEXT = 300;
const MAX_PAYLOAD_LENGTH = 64_000;
const MAX_LIST_LIMIT = 200;
const DEFAULT_LIST_LIMIT = 50;

const EVENT_WORDS = {
  'job.completed': 'completed',
  'job.failed': 'failed',
  'job.retry': 'will retry',
  'job.cancelled': 'was cancelled',
};

// ---- Schema -----------------------------------------------------------------------------------

// The v2 migration creates the same table with the same indexes. Repeating the DDL keeps this
// module usable on a database whose migrations have not run yet, and is a no-op afterwards.
let schemaReady = false;

function ensureSchema() {
  if (schemaReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      guild_id TEXT,
      payload TEXT NOT NULL DEFAULT '{}',
      run_at INTEGER NOT NULL,
      interval_ms INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      locked_by TEXT,
      locked_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs (status, run_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_guild ON jobs (guild_id, status, run_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_kind ON jobs (kind, status);
  `);
  schemaReady = true;
}

// ---- State ------------------------------------------------------------------------------------

const handlers = new Map(); // kind -> async (payload, job, context) => unknown
const instanceId = `melon-${process.pid}-${randomUUID().slice(0, 8)}`;
const options = { pollMs: POLL_MS, leaseMs: LEASE_MS, concurrency: CONCURRENCY };

let timer = null;
let activeClient = null;
let ticking = false;
let startedAt = 0;
let lastTickAt = 0;

// ---- Small helpers ----------------------------------------------------------------------------

const parseJson = (text) => {
  if (!text) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
};

function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name;
  return String(error ?? 'Unknown error');
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Jittered pause between two Discord calls, so a bulk run never bursts past the rate limit.
const pause = () => delay(BULK_PACE_MIN_MS + Math.round(Math.random() * (BULK_PACE_MAX_MS - BULK_PACE_MIN_MS)));

// 0 -> 5s, 1 -> 10s, 2 -> 20s ... capped at five minutes.
const backoffFor = (failedAttempts) =>
  Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, Number(failedAttempts) || 0));

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function normalizeGuildId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text || null;
}

function requireKind(kind) {
  const value = typeof kind === 'string' ? kind.trim() : '';
  if (!value) throw new UserError('A job needs a kind, such as "bulk.roles".');
  if (value.length > MAX_KIND) throw new UserError(`A job kind is at most ${MAX_KIND} characters.`);
  return value;
}

function requireInterval(repeatMs) {
  const interval = Number(repeatMs);
  if (!Number.isSafeInteger(interval) || interval <= 0) {
    throw new UserError('A repeating job needs an interval in milliseconds.');
  }
  return interval;
}

function timestamp(value) {
  const at = Number(value);
  return Number.isFinite(at) && at > 0 ? Math.floor(at) : Date.now();
}

function serializePayload(payload) {
  if (payload !== undefined && (payload === null || typeof payload !== 'object' || Array.isArray(payload))) {
    throw new UserError('A job payload must be an object.');
  }
  let text;
  try {
    text = JSON.stringify(payload ?? {});
  } catch {
    throw new UserError('That job payload cannot be stored, because it contains a loop or an invalid value.');
  }
  if (text === undefined) text = '{}';
  if (text.length > MAX_PAYLOAD_LENGTH) throw new UserError('That job payload is too large to store.');
  return text;
}

// Same as serializePayload but for internal writes: a payload that cannot be stored is skipped
// rather than failing the run that produced it.
function safeJson(value) {
  try {
    const text = JSON.stringify(value ?? {});
    if (typeof text !== 'string' || text.length > MAX_PAYLOAD_LENGTH) return null;
    return text;
  } catch {
    return null;
  }
}

function rowToJob(row) {
  if (!row) return null;
  const payload = parseJson(row.payload);
  const key = typeof payload._key === 'string' ? payload._key : null;
  delete payload._key;
  return {
    id: Number(row.id),
    guildId: row.guild_id ?? null,
    kind: row.kind,
    status: row.status,
    payload,
    key,
    runAt: Number(row.run_at),
    intervalMs: row.interval_ms === null || row.interval_ms === undefined ? null : Number(row.interval_ms),
    recurring: Boolean(row.interval_ms),
    attempts: Number(row.attempts) || 0,
    maxAttempts: Number(row.max_attempts) || 0,
    lastError: row.last_error ?? null,
    progress: payload.progress ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function getJobRow(id) {
  return sql('SELECT * FROM jobs WHERE id = ?').get(id) ?? null;
}

function getJobById(id) {
  return rowToJob(getJobRow(id));
}

function isCancelled(id) {
  return sql('SELECT status FROM jobs WHERE id = ?').get(id)?.status === 'cancelled';
}

// ---- Handler registry -------------------------------------------------------------------------

// Registers `fn(payload, job, context)` for one job kind. Registering the same kind again replaces
// the handler, which is how a feature can take over a built-in kind. Returns an undo function.
export function registerJobHandler(kind, fn) {
  const value = requireKind(kind);
  if (typeof fn !== 'function') throw new UserError(`The handler for "${value}" must be a function.`);
  handlers.set(value, fn);
  return () => {
    if (handlers.get(value) === fn) handlers.delete(value);
  };
}

export function listJobHandlers() {
  return [...handlers.keys()].sort();
}

// What a handler may do with the running job.
function createContext(client, job) {
  return {
    client,
    job,
    guild: job.guildId ? (client?.guilds?.cache?.get?.(job.guildId) ?? null) : null,
    resolveGuild: async () => {
      if (!job.guildId || !client?.guilds) return null;
      return client.guilds.cache?.get?.(job.guildId) ?? (await client.guilds.fetch?.(job.guildId)?.catch(() => null)) ?? null;
    },
    isCancelled: () => isCancelled(job.id),
    progress: (progress) => saveProgress(job.id, progress),
    updatePayload: (patch) => mergePayload(job.id, patch),
    log: (message) => console.log(`[jobs] #${job.id} ${job.kind}: ${message}`),
  };
}

// ---- Progress ---------------------------------------------------------------------------------

function normalizeProgress(progress, total) {
  const source = progress && typeof progress === 'object' ? progress : {};
  const errors = Array.isArray(source.errors) ? source.errors.slice(-MAX_JOB_ERRORS) : [];
  return {
    processed: Math.max(0, Math.floor(Number(source.processed) || 0)),
    succeeded: Math.max(0, Math.floor(Number(source.succeeded) || 0)),
    failed: Math.max(0, Math.floor(Number(source.failed) || 0)),
    total: Math.max(0, Math.floor(Number(total ?? source.total) || 0)),
    errors: errors.map((entry) => {
      if (!entry || typeof entry !== 'object') return { id: null, error: truncate(String(entry ?? ''), MAX_ERROR_TEXT) };
      return {
        id: entry.id ?? null,
        error: truncate(String(entry.error ?? entry.message ?? ''), MAX_ERROR_TEXT),
      };
    }),
  };
}

function emptyProgress(total) {
  return { processed: 0, succeeded: 0, failed: 0, total, errors: [] };
}

// Persists a progress snapshot inside the row's payload, so a restart or a retry can resume.
function saveProgress(jobId, progress) {
  const row = getJobRow(jobId);
  if (!row) return false;
  const payload = parseJson(row.payload);
  payload.progress = normalizeProgress(progress, progress?.total);
  const text = safeJson(payload);
  if (!text) return false;
  sql('UPDATE jobs SET payload = ?, updated_at = ? WHERE id = ?').run(text, Date.now(), jobId);
  return true;
}

function mergePayload(jobId, patch) {
  if (!patch || typeof patch !== 'object') return false;
  const row = getJobRow(jobId);
  if (!row) return false;
  const payload = { ...parseJson(row.payload), ...patch };
  const text = safeJson(payload);
  if (!text) return false;
  sql('UPDATE jobs SET payload = ?, updated_at = ? WHERE id = ?').run(text, Date.now(), jobId);
  return true;
}

// ---- Scheduling API ---------------------------------------------------------------------------

export function enqueueJob({ guildId = null, kind, payload = {}, runAt = Date.now(), repeatMs = null, maxAttempts = 5 } = {}) {
  ensureSchema();
  const jobKind = requireKind(kind);
  const guild = normalizeGuildId(guildId);
  const due = timestamp(runAt);
  const interval = repeatMs === null || repeatMs === undefined ? null : requireInterval(repeatMs);
  const attemptsLimit = Math.max(1, Math.min(MAX_ATTEMPTS, positiveInt(maxAttempts, 5)));
  const text = serializePayload(payload);
  const now = Date.now();

  const result = sql(
    `INSERT INTO jobs (kind, guild_id, payload, run_at, interval_ms, status, attempts, max_attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
  ).run(jobKind, guild, text, due, interval, attemptsLimit, now, now);

  return getJobById(Number(result.lastInsertRowid));
}

// Idempotent by (kind, guild, key): a restart can call this again without adding a second row. An
// existing pending row keeps its next run time, so a restart never re-runs every recurring job.
export function scheduleRecurring({ guildId = null, kind, key, payload = {}, repeatMs, runAt = Date.now() } = {}) {
  ensureSchema();
  const jobKind = requireKind(kind);
  const recurrenceKey = typeof key === 'string' ? key.trim() : '';
  if (!recurrenceKey) throw new UserError('A repeating job needs a key.');
  const guild = normalizeGuildId(guildId);
  const interval = requireInterval(repeatMs);
  const due = timestamp(runAt);
  const stored = { ...(payload && typeof payload === 'object' ? payload : {}), _key: recurrenceKey };
  const now = Date.now();

  const existing = findRecurringJobs(jobKind, guild, recurrenceKey);
  if (existing.length) {
    const [keep, ...duplicates] = existing;
    // Cancelling the extra copies repairs a database that already holds duplicates.
    for (const duplicate of duplicates) {
      sql(`UPDATE jobs SET status = 'cancelled', locked_by = NULL, locked_at = NULL, updated_at = ? WHERE id = ?`).run(now, duplicate.id);
    }
    // A run in progress belongs to another worker: leave it alone rather than run the same job twice.
    if (keep.status === 'running') return getJobById(Number(keep.id));

    // An already-queued job keeps its own next run time, overdue or not, so a restart changes nothing
    // about the schedule. A failed or cancelled job is re-armed at `runAt`.
    const nextRun = keep.status === 'pending' ? Number(keep.run_at) : due;
    sql(
      `UPDATE jobs
          SET payload = ?, interval_ms = ?, status = 'pending', run_at = ?, attempts = 0,
              max_attempts = ?, locked_by = NULL, locked_at = NULL, last_error = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(serializePayload(stored), interval, nextRun, Math.max(1, Math.min(MAX_ATTEMPTS, positiveInt(keep.max_attempts, 5))), now, keep.id);
    return getJobById(Number(keep.id));
  }

  return enqueueJob({ guildId: guild, kind: jobKind, payload: stored, runAt: due, repeatMs: interval });
}

function findRecurringJobs(kind, guildId, key) {
  const rows = sql(
    `SELECT * FROM jobs WHERE kind = ? AND guild_id IS ? AND status != 'completed' ORDER BY id ASC`,
  ).all(kind, guildId);
  return rows.filter((row) => parseJson(row.payload)._key === key);
}

export function cancelJob(id, guildId = null) {
  ensureSchema();
  const jobId = Number.parseInt(id, 10);
  if (!Number.isInteger(jobId) || jobId <= 0) return false;
  const guild = guildId === null || guildId === undefined ? null : String(guildId);
  const now = Date.now();
  const where = `WHERE id = ? AND status IN ('pending', 'running', 'failed')`;
  const result = guild
    ? sql(`UPDATE jobs SET status = 'cancelled', locked_by = NULL, locked_at = NULL, updated_at = ? ${where} AND guild_id = ?`).run(now, jobId, guild)
    : sql(`UPDATE jobs SET status = 'cancelled', locked_by = NULL, locked_at = NULL, updated_at = ? ${where}`).run(now, jobId);

  if (Number(result.changes) !== 1) return false;
  emitJobEvent('job.cancelled', getJobById(jobId));
  return true;
}

export function listJobs({ guildId = null, status = null, kind = null, limit = DEFAULT_LIST_LIMIT } = {}) {
  ensureSchema();
  const where = [];
  const params = [];

  if (guildId !== null && guildId !== undefined) {
    where.push('guild_id = ?');
    params.push(String(guildId));
  }
  if (status) {
    const value = String(status).trim();
    if (!JOB_STATUSES.includes(value)) throw new UserError(`Unknown job status "${value}".`);
    where.push('status = ?');
    params.push(value);
  }
  if (kind) {
    where.push('kind = ?');
    params.push(String(kind).trim());
  }

  const size = Math.max(1, Math.min(MAX_LIST_LIMIT, Number.parseInt(limit, 10) || DEFAULT_LIST_LIMIT));
  const rows = sql(
    `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY run_at ASC, id ASC LIMIT ?`,
  ).all(...params, size);
  return rows.map(rowToJob);
}

export function getJobStats(guildId = null) {
  ensureSchema();
  const rows = guildId === null || guildId === undefined
    ? sql('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status').all()
    : sql('SELECT status, COUNT(*) AS count FROM jobs WHERE guild_id = ? GROUP BY status').all(String(guildId));

  const stats = Object.fromEntries(JOB_STATUSES.map((status) => [status, 0]));
  let total = 0;
  for (const row of rows) {
    const count = Number(row.count) || 0;
    total += count;
    if (row.status in stats) stats[row.status] = count;
  }
  return { ...stats, total };
}

// ---- Execution engine -------------------------------------------------------------------------

function renewLease(id) {
  const now = Date.now();
  sql(`UPDATE jobs SET locked_at = ?, updated_at = ? WHERE id = ? AND status = 'running' AND locked_by = ?`).run(
    now,
    now,
    id,
    instanceId,
  );
}

// Claims up to `limit` due rows. The UPDATE's WHERE clause is the atomic part: two workers polling
// at once can both read a row, but only one of them changes `status` from pending.
function claimDueJobs(limit) {
  const now = Date.now();
  const rows = sql(
    `SELECT * FROM jobs WHERE status = 'pending' AND run_at <= ? ORDER BY run_at ASC, id ASC LIMIT ?`,
  ).all(now, limit);

  const claimed = [];
  for (const row of rows) {
    const result = sql(
      `UPDATE jobs SET status = 'running', locked_by = ?, locked_at = ?, updated_at = ?
        WHERE id = ? AND status = 'pending'`,
    ).run(instanceId, now, now, row.id);
    if (Number(result.changes) === 1) {
      claimed.push({ ...row, status: 'running', locked_by: instanceId, locked_at: now });
    }
  }
  return claimed;
}

// Re-queues rows whose worker stopped (crash, restart, a lease that was never renewed). A crash
// counts as one attempt, so a job that keeps taking the process down ends up `failed` instead of
// looping forever.
export function recoverStaleJobs({ leaseMs = options.leaseMs } = {}) {
  ensureSchema();
  const now = Date.now();
  const cutoff = now - Math.max(1_000, positiveInt(leaseMs, LEASE_MS));
  const expired = sql(
    `SELECT * FROM jobs WHERE status = 'running' AND (locked_at IS NULL OR locked_at < ?)`,
  ).all(cutoff);

  let requeued = 0;
  let failed = 0;
  for (const row of expired) {
    const attempts = Number(row.attempts) || 0;
    const maxAttempts = Number(row.max_attempts) || 5;
    const next = attempts + 1;

    if (next >= maxAttempts) {
      const result = sql(
        `UPDATE jobs SET status = 'failed', attempts = ?, locked_by = NULL, locked_at = NULL, last_error = ?, updated_at = ?
          WHERE id = ? AND status = 'running'`,
      ).run(next, 'The worker stopped before this job finished.', now, row.id);
      if (Number(result.changes) === 1) failed += 1;
      continue;
    }

    const result = sql(
      `UPDATE jobs SET status = 'pending', run_at = ?, attempts = ?, locked_by = NULL, locked_at = NULL,
              last_error = ?, updated_at = ?
        WHERE id = ? AND status = 'running'`,
    ).run(now, next, 'Recovered after an interrupted run.', now, row.id);
    if (Number(result.changes) === 1) {
      requeued += 1;
      emitJobEvent('job.retry', getJobById(Number(row.id)), { recovered: true });
    }
  }

  return { requeued, failed };
}

function finishCompleted(row) {
  const now = Date.now();
  const interval = Number(row.interval_ms) || 0;
  const guard = `WHERE id = ? AND status = 'running' AND locked_by = ?`;

  if (interval > 0) {
    sql(
      `UPDATE jobs SET status = 'pending', run_at = ?, attempts = 0, locked_by = NULL, locked_at = NULL,
              last_error = NULL, updated_at = ?
        ${guard}`,
    ).run(now + interval, now, row.id, instanceId);
    return 'rescheduled';
  }

  sql(
    `UPDATE jobs SET status = 'completed', attempts = 0, locked_by = NULL, locked_at = NULL, last_error = NULL, updated_at = ?
      ${guard}`,
  ).run(now, row.id, instanceId);
  return 'completed';
}

// A UserError is a problem the job cannot fix by trying again (a missing role, an invalid target),
// so it fails at once instead of burning through its attempts.
function finishFailed(row, error) {
  const now = Date.now();
  const message = truncate(errorMessage(error), 1_000);
  const attempts = Number(row.attempts) || 0;
  const maxAttempts = Math.max(1, Number(row.max_attempts) || 5);
  const next = attempts + 1;
  const permanent = error instanceof UserError;
  const guard = `WHERE id = ? AND status = 'running' AND locked_by = ?`;

  if (permanent || next >= maxAttempts) {
    sql(
      `UPDATE jobs SET status = 'failed', attempts = ?, locked_by = NULL, locked_at = NULL, last_error = ?, updated_at = ?
        ${guard}`,
    ).run(next, message, now, row.id, instanceId);
    return 'failed';
  }

  sql(
    `UPDATE jobs SET status = 'pending', run_at = ?, attempts = ?, locked_by = NULL, locked_at = NULL,
            last_error = ?, updated_at = ?
      ${guard}`,
  ).run(now + backoffFor(attempts), next, message, now, row.id, instanceId);
  return 'retried';
}

async function executeJob(row, client) {
  const job = rowToJob(row);
  const context = createContext(client, job);
  const startedAtMs = Date.now();
  // Keeps the lease fresh while the handler is running, so another poll never treats a slow job as
  // abandoned. The lease length is what a crashed run has to outlive before it is recovered.
  const heartbeat = setInterval(() => renewLease(job.id), Math.max(1_000, Math.floor(options.leaseMs / 3)));
  heartbeat.unref?.();

  try {
    const handler = handlers.get(job.kind);
    if (!handler) throw new UserError(`No handler is registered for the job kind "${job.kind}".`);
    await handler(job.payload, job, context);
    if (isCancelled(job.id)) return 'cancelled';
    const outcome = finishCompleted(row);
    // The row of a recurring job is already back to pending, so the outcome is reported explicitly.
    emitJobEvent('job.completed', getJobById(job.id), {
      durationMs: Date.now() - startedAtMs,
      status: outcome === 'rescheduled' ? 'pending' : 'completed',
    });
    return outcome;
  } catch (error) {
    if (isCancelled(job.id)) return 'cancelled';
    const outcome = finishFailed(row, error);
    const updated = getJobById(job.id);
    if (outcome === 'failed') {
      console.warn(`[jobs] #${job.id} ${job.kind} failed: ${errorMessage(error)}`);
      emitJobEvent('job.failed', updated, { error: truncate(errorMessage(error), MAX_ERROR_TEXT) });
    } else {
      console.warn(`[jobs] #${job.id} ${job.kind} will retry in ${Math.round(backoffFor(row.attempts ?? 0) / 1000)}s: ${errorMessage(error)}`);
      emitJobEvent('job.retry', updated, { error: truncate(errorMessage(error), MAX_ERROR_TEXT) });
    }
    return outcome;
  } finally {
    clearInterval(heartbeat);
  }
}

function zeroOutcomes() {
  return { completed: 0, rescheduled: 0, retried: 0, failed: 0, cancelled: 0 };
}

// One poll: recover abandoned leases, claim what is due, run it. Exported so tests can drive the
// scheduler without a timer.
export async function runDueJobsOnce(client = activeClient) {
  ensureSchema();
  if (ticking) {
    return { skipped: true, executed: 0, recovered: 0, ...zeroOutcomes(), lastTickAt };
  }

  ticking = true;
  try {
    const recovery = recoverStaleJobs();
    const claimed = claimDueJobs(options.concurrency);
    const outcomes = zeroOutcomes();

    if (claimed.length) {
      const results = await Promise.allSettled(claimed.map((row) => executeJob(row, client)));
      for (const result of results) {
        if (result.status === 'fulfilled' && outcomes[result.value] !== undefined) outcomes[result.value] += 1;
      }
    }

    lastTickAt = Date.now();
    return { skipped: false, executed: claimed.length, recovered: recovery.requeued, ...outcomes, lastTickAt };
  } finally {
    ticking = false;
  }
}

export function startJobScheduler(client, { pollMs = POLL_MS, leaseMs = LEASE_MS, concurrency = CONCURRENCY } = {}) {
  ensureSchema();
  if (client) activeClient = client;
  // A second call only refreshes the client; the running timer keeps the timing it started with.
  if (timer) return getSchedulerState();

  options.pollMs = Math.max(250, positiveInt(pollMs, POLL_MS));
  options.leaseMs = Math.max(5_000, positiveInt(leaseMs, LEASE_MS));
  options.concurrency = Math.max(1, Math.min(20, positiveInt(concurrency, CONCURRENCY)));

  timer = setInterval(() => {
    runDueJobsOnce(activeClient).catch((error) => console.error('[jobs]', errorMessage(error)));
  }, options.pollMs);
  timer.unref?.();
  startedAt = Date.now();
  console.log(`[jobs] Scheduler started (every ${options.pollMs} ms, ${options.concurrency} at a time).`);
  runDueJobsOnce(activeClient).catch((error) => console.error('[jobs]', errorMessage(error)));
  return getSchedulerState();
}

export function stopJobScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
  activeClient = null;
  return true;
}

export function getSchedulerState() {
  return {
    running: Boolean(timer),
    ticking,
    pollMs: options.pollMs,
    leaseMs: options.leaseMs,
    concurrency: options.concurrency,
    instanceId,
    startedAt,
    lastTickAt,
    handlerCount: handlers.size,
  };
}

// ---- Bulk action queue ------------------------------------------------------------------------

function normalizeBulkAction(action) {
  const value = typeof action === 'string' ? action.trim().toLowerCase() : '';
  const full = value.startsWith('bulk.') ? value : `bulk.${value}`;
  if (!BULK_ACTIONS.includes(full)) throw new UserError('That bulk action is not supported.');
  return full;
}

function dedupeTargets(targetIds) {
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(targetIds) ? targetIds : []) {
    const id = String(entry ?? '').trim();
    if (!id || seen.has(id)) continue;
    if (!ID_RE.test(id)) throw new UserError('Bulk actions only accept Discord IDs, and one of the targets is not an ID.');
    seen.add(id);
    out.push(id);
  }
  return out;
}

// Queues one bulk action. `targetIds` are member IDs for bulk.roles and message IDs for
// bulk.cleanup (which also needs `channelId`). Progress is stored in the job's payload, so the
// dashboard can follow it and a retry resumes where the interrupted run stopped.
export function enqueueBulkAction(guildId, {
  action,
  targetIds = [],
  roleId = null,
  reason = '',
  actorId = null,
  actorName = null,
  channelId = null,
  mode = null,
} = {}) {
  ensureSchema();
  const guild = normalizeGuildId(guildId);
  if (!guild) throw new UserError('A bulk action needs a server.');
  const kind = normalizeBulkAction(action);
  const targets = dedupeTargets(targetIds);
  if (!targets.length) throw new UserError('Pick at least one target for the bulk action.');
  if (targets.length > MAX_BULK_TARGETS) {
    throw new UserError(`A bulk action handles at most ${MAX_BULK_TARGETS} targets at a time, so split it into smaller batches.`);
  }

  const payload = {
    action: kind,
    mode: mode === 'remove' || mode === 'add' ? mode : null,
    targetIds: targets,
    roleId: null,
    channelId: null,
    reason: truncate(String(reason ?? ''), MAX_REASON),
    actorId: actorId === null || actorId === undefined ? null : String(actorId),
    actorName: actorName === null || actorName === undefined ? null : String(actorName).slice(0, 100),
    progress: emptyProgress(targets.length),
  };

  if (kind === 'bulk.roles') {
    const role = String(roleId ?? '').trim();
    if (!ID_RE.test(role)) throw new UserError('Pick the role this bulk action should use.');
    payload.roleId = role;
    payload.mode = payload.mode ?? 'add';
  } else {
    const channel = String(channelId ?? '').trim();
    if (!ID_RE.test(channel)) throw new UserError('Pick the channel whose messages should be cleaned up.');
    payload.channelId = channel;
  }

  return enqueueJob({ guildId: guild, kind, payload, maxAttempts: 3 });
}

function bulkAuditReason(payload) {
  const actor = payload.actorName || payload.actorId || 'Bulk action';
  return truncate(`${actor}: ${payload.reason || 'No reason given'}`, MAX_REASON);
}

async function bulkRolesHandler(payload, job, context) {
  const guild = await context.resolveGuild();
  if (!guild) throw new UserError('The bot is not in this server right now, so the role change cannot run.');

  const role = guild.roles?.cache?.get?.(payload.roleId) ?? await guild.roles?.fetch?.(payload.roleId)?.catch(() => null) ?? null;
  if (!role) throw new UserError('That role no longer exists in this server.');
  const problem = givenRoleProblem(role);
  if (problem) throw new UserError(problem);
  const botHighest = guild.members?.me?.roles?.highest ?? null;
  if (botHighest && role.comparePositionTo?.(botHighest) >= 0) {
    throw new UserError(`The bot's own top role must sit above ${role.name} before it can hand it out.`);
  }

  const mode = payload.mode === 'remove' ? 'remove' : 'add';
  const targets = Array.isArray(payload.targetIds) ? payload.targetIds : [];
  const progress = normalizeProgress(payload.progress, targets.length);
  const reason = bulkAuditReason(payload);
  let index = Math.min(progress.processed, targets.length);

  for (; index < targets.length; index += 1) {
    if (isCancelled(job.id)) return { status: 'cancelled', progress };
    const userId = targets[index];
    try {
      const member = guild.members?.cache?.get?.(userId) ?? await guild.members?.fetch?.(userId)?.catch(() => null) ?? null;
      if (!member) throw new Error('Not in the server');
      if (mode === 'remove') await member.roles.remove(role, reason);
      else await member.roles.add(role, reason);
      progress.succeeded += 1;
    } catch (error) {
      progress.failed += 1;
      progress.errors.push({ id: userId, error: truncate(errorMessage(error), MAX_ERROR_TEXT) });
      if (progress.errors.length > MAX_JOB_ERRORS) progress.errors.splice(0, progress.errors.length - MAX_JOB_ERRORS);
    }
    progress.processed = index + 1;
    saveProgress(job.id, progress);
    await pause();
  }

  return { status: 'completed', progress };
}

async function bulkCleanupHandler(payload, job, context) {
  const client = context.client;
  const channel = client?.channels?.cache?.get?.(payload.channelId)
    ?? await client?.channels?.fetch?.(payload.channelId)?.catch(() => null)
    ?? null;
  if (!channel?.bulkDelete) throw new UserError('That channel no longer exists, so there is nothing to clean up.');

  const targets = Array.isArray(payload.targetIds) ? payload.targetIds : [];
  const progress = normalizeProgress(payload.progress, targets.length);
  let index = Math.min(progress.processed, targets.length);

  while (index < targets.length) {
    if (isCancelled(job.id)) return { status: 'cancelled', progress };
    const chunk = targets.slice(index, index + BULK_CHUNK);
    try {
      await channel.bulkDelete(chunk, true);
      progress.succeeded += chunk.length;
    } catch {
      // Older than two weeks, already gone, or not in this channel: retry them one by one so one
      // bad message does not fail the whole chunk. Each single delete is paced like the bulk call.
      for (const messageId of chunk) {
        try {
          await channel.messages.delete(messageId);
          progress.succeeded += 1;
        } catch (error) {
          progress.failed += 1;
          progress.errors.push({ id: messageId, error: truncate(errorMessage(error), MAX_ERROR_TEXT) });
          if (progress.errors.length > MAX_JOB_ERRORS) progress.errors.splice(0, progress.errors.length - MAX_JOB_ERRORS);
        }
        await pause();
      }
    }
    index += chunk.length;
    progress.processed = index;
    saveProgress(job.id, progress);
    await pause();
  }

  return { status: 'completed', progress };
}

// ---- Events -----------------------------------------------------------------------------------

// Job events are fire-and-forget: a bus failure never changes a job's outcome. Jobs with no guild
// (a global schedule) are not emitted, because every event belongs to one server.
function emitJobEvent(type, job, extra = {}) {
  if (!job?.guildId) return;
  try {
    emitEvent(type, {
      guildId: job.guildId,
      actorId: job.payload?.actorId ?? null,
      actorName: job.payload?.actorName ?? null,
      targetId: null,
      summary: `${job.kind} job #${job.id} ${EVENT_WORDS[type] ?? 'changed'}`,
      data: {
        jobId: job.id,
        kind: job.kind,
        status: job.status,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        ...extra,
      },
    });
  } catch (error) {
    console.warn(`[jobs] could not emit ${type}: ${errorMessage(error)}`);
  }
}

// ---- Built-in handlers ------------------------------------------------------------------------

registerJobHandler('bulk.roles', bulkRolesHandler);
registerJobHandler('bulk.cleanup', bulkCleanupHandler);
