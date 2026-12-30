// Mass DM / event broadcast jobs: compose, filter members, rate-limited delivery queue, opt-outs.
import { db, sql } from './db.js';
import { theme } from './theme.js';
import { truncate, UserError } from './util.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS broadcast_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_by_name TEXT,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    embed_title TEXT NOT NULL DEFAULT '',
    embed_text TEXT NOT NULL DEFAULT '',
    filter_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'running',
    total INTEGER NOT NULL DEFAULT 0,
    sent INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    completed_at INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS broadcast_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    updated_at INTEGER NOT NULL,
    UNIQUE(job_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_broadcast_deliveries_job ON broadcast_deliveries (job_id, status, id);
  CREATE TABLE IF NOT EXISTS broadcast_optouts (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
`);

const ID_RE = /^\d{17,20}$/;
const cleanList = (list) => [...new Set((Array.isArray(list) ? list : []).map((id) => String(id ?? '').trim()).filter((id) => ID_RE.test(id)))].slice(0, 50);
const asTimestamp = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};

function mapJob(row) {
  if (!row) return null;
  let filters = {};
  try {
    const parsed = JSON.parse(row.filter_json || '{}');
    filters = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    filters = {};
  }
  const total = Number(row.total) || 0;
  const sent = Number(row.sent) || 0;
  const failed = Number(row.failed) || 0;
  const skipped = Number(row.skipped) || 0;
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    title: row.title,
    content: row.content || '',
    embedTitle: row.embed_title || '',
    embedText: row.embed_text || '',
    filters,
    status: row.status || 'running',
    total,
    sent,
    failed,
    skipped,
    done: sent + failed + skipped,
    createdAt: Number(row.created_at),
    startedAt: row.started_at ? Number(row.started_at) : null,
    completedAt: row.completed_at ? Number(row.completed_at) : null,
    updatedAt: Number(row.updated_at),
  };
}

export function listBroadcastJobs(guildId, limit = 25) {
  const n = Math.max(1, Math.min(100, Number(limit) || 25));
  return sql('SELECT * FROM broadcast_jobs WHERE guild_id = ? ORDER BY id DESC LIMIT ?').all(String(guildId), n).map(mapJob);
}

export function getBroadcastJob(guildId, id) {
  const numeric = Number(id);
  if (!Number.isInteger(numeric) || numeric <= 0) return null;
  return mapJob(sql('SELECT * FROM broadcast_jobs WHERE guild_id = ? AND id = ?').get(String(guildId), numeric));
}

export function normalizeBroadcastFilters(input = {}) {
  const roleIds = cleanList(input.roleIds ?? input.roles);
  const excludeRoleIds = cleanList(input.excludeRoleIds ?? input.excludeRoles);
  return {
    roleIds,
    excludeRoleIds,
    joinedAfter: asTimestamp(input.joinedAfter),
    joinedBefore: asTimestamp(input.joinedBefore),
  };
}

export function validateBroadcastInput(input = {}) {
  const title = String(input.title ?? '').trim().slice(0, 100);
  const content = String(input.content ?? '').trim().slice(0, 1800);
  const embedTitle = String(input.embedTitle ?? '').trim().slice(0, 256);
  const embedText = String(input.embedText ?? '').trim().slice(0, 2000);
  if (!content && !embedTitle && !embedText) throw new UserError('Write a message or embed for the broadcast.');
  const filters = normalizeBroadcastFilters(input.filters ?? input);
  return {
    title: title || (embedTitle || truncate(content.replace(/\s+/g, ' '), 80)),
    content,
    embedTitle,
    embedText,
    filters,
  };
}

export function isBroadcastOptedOut(guildId, userId) {
  return Boolean(sql('SELECT 1 AS x FROM broadcast_optouts WHERE guild_id = ? AND user_id = ?').get(String(guildId), String(userId)));
}

export function setBroadcastOptOut(guildId, userId, optedOut) {
  if (optedOut) {
    sql('INSERT OR IGNORE INTO broadcast_optouts (guild_id, user_id, created_at) VALUES (?, ?, ?)').run(String(guildId), String(userId), Date.now());
  } else {
    sql('DELETE FROM broadcast_optouts WHERE guild_id = ? AND user_id = ?').run(String(guildId), String(userId));
  }
  return Boolean(optedOut);
}

export function buildBroadcastPayload(job, guildId) {
  const t = theme(guildId);
  const content = String(job.content ?? '').trim();
  const embedTitle = String(job.embedTitle ?? '').trim();
  const embedText = String(job.embedText ?? '').trim();
  const payload = { allowedMentions: { parse: [] } };
  if (content) payload.content = truncate(content, 2000);
  if (embedTitle || embedText) {
    const embeds = [];
    const embed = { color: t.colors.primary };
    if (embedTitle) embed.title = truncate(embedTitle, 256);
    if (embedText) embed.description = truncate(embedText, 4000);
    embeds.push(embed);
    payload.embeds = embeds;
  }
  return payload;
}

export async function resolveBroadcastTargets(guild, filters = {}, { includeDetails = false } = {}) {
  const normalized = normalizeBroadcastFilters(filters);
  const optouts = new Set(sql('SELECT user_id FROM broadcast_optouts WHERE guild_id = ?').all(String(guild.id)).map((row) => String(row.user_id)));
  let members = [];
  try {
    const fetched = typeof guild.members?.fetch === 'function' ? await guild.members.fetch() : guild.members?.cache;
    members = [...(fetched?.values?.() ?? fetched ?? [])];
  } catch {
    members = [...(guild.members?.cache?.values?.() ?? [])];
  }
  const out = [];
  for (const member of members) {
    if (!member?.id || member.user?.bot) continue;
    if (optouts.has(String(member.id))) continue;
    const roles = member.roles?.cache;
    const hasRole = (id) => (roles?.has ? roles.has(id) : Array.isArray(member.roles) ? member.roles.includes(id) : false);
    if (normalized.roleIds.length && !normalized.roleIds.some(hasRole)) continue;
    if (normalized.excludeRoleIds.length && normalized.excludeRoleIds.some(hasRole)) continue;
    const joined = Number(member.joinedTimestamp ?? member.joinedAt?.getTime?.() ?? 0);
    if (normalized.joinedAfter && joined && joined < normalized.joinedAfter) continue;
    if (normalized.joinedBefore && joined && joined > normalized.joinedBefore) continue;
    const name = member.displayName || member.user?.globalName || member.user?.username || member.id;
    out.push(includeDetails ? { id: member.id, name } : member.id);
  }
  return out;
}

export async function previewBroadcast(guild, filters = {}) {
  const targets = await resolveBroadcastTargets(guild, filters, { includeDetails: true });
  return {
    count: targets.length,
    sample: targets.slice(0, 12),
    filters: normalizeBroadcastFilters(filters),
  };
}

export async function sendBroadcastTest(client, guild, user, input) {
  const data = validateBroadcastInput(input);
  const target = client.users?.cache?.get?.(user.id) ?? await client.users?.fetch?.(user.id).catch(() => null);
  if (!target?.send) throw new UserError('Could not open a DM with you.');
  try {
    await target.send({ ...buildBroadcastPayload(data, guild.id), content: `[Test] ${data.content || data.embedTitle || 'Broadcast'}`.slice(0, 2000) });
  } catch {
    throw new UserError('Your DMs are closed, so the test could not be sent.');
  }
  return { sent: true };
}

export async function createBroadcastJob(guild, actor, input = {}) {
  const data = validateBroadcastInput(input);
  const targets = await resolveBroadcastTargets(guild, data.filters);
  if (!targets.length) throw new UserError('No members matched that audience (remember bots and opted-out members are skipped).');
  const now = Date.now();
  const result = sql(
    `INSERT INTO broadcast_jobs (guild_id, created_by, created_by_name, title, content, embed_title, embed_text, filter_json, status, total, started_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
  ).run(
    String(guild.id), String(actor.id), actor.displayName || actor.username || actor.name || String(actor.id),
    data.title, data.content, data.embedTitle, data.embedText, JSON.stringify(data.filters), targets.length, now, now, now,
  );
  const jobId = Number(result.lastInsertRowid);
  db.exec('BEGIN');
  try {
    const insert = db.prepare('INSERT OR IGNORE INTO broadcast_deliveries (job_id, user_id, status, updated_at) VALUES (?, ?, \'pending\', ?)');
    for (const userId of targets) insert.run(jobId, String(userId), now);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    sql('DELETE FROM broadcast_jobs WHERE id = ?').run(jobId);
    throw error;
  }
  return getBroadcastJob(guild.id, jobId);
}

export function cancelBroadcastJob(guildId, id) {
  const job = getBroadcastJob(guildId, id);
  if (!job) throw new UserError('That broadcast no longer exists.');
  if (job.status !== 'running') return job;
  const now = Date.now();
  const pending = sql("SELECT COUNT(*) AS count FROM broadcast_deliveries WHERE job_id = ? AND status = 'pending'").get(job.id).count;
  sql("UPDATE broadcast_deliveries SET status = 'skipped', error = 'Cancelled', updated_at = ? WHERE job_id = ? AND status = 'pending'").run(now, job.id);
  sql("UPDATE broadcast_jobs SET status = 'cancelled', skipped = skipped + ?, completed_at = ?, updated_at = ? WHERE id = ?").run(Number(pending) || 0, now, now, job.id);
  return getBroadcastJob(guildId, job.id);
}

function finishJobIfDone(jobId) {
  const pending = sql("SELECT COUNT(*) AS count FROM broadcast_deliveries WHERE job_id = ? AND status = 'pending'").get(jobId).count;
  if (Number(pending) === 0) {
    const now = Date.now();
    sql("UPDATE broadcast_jobs SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ? AND status = 'running'").run(now, now, jobId);
  }
}

// Sends one pending DM. Returns true when work was found (used by the feature's interval).
export async function stepBroadcastQueue(client) {
  const row = sql(
    `SELECT j.* FROM broadcast_jobs j
     WHERE j.status = 'running'
       AND EXISTS (SELECT 1 FROM broadcast_deliveries d WHERE d.job_id = j.id AND d.status = 'pending')
     ORDER BY j.id ASC LIMIT 1`,
  ).get();
  if (!row) return false;
  const job = mapJob(row);
  const target = sql("SELECT * FROM broadcast_deliveries WHERE job_id = ? AND status = 'pending' ORDER BY id ASC LIMIT 1").get(job.id);
  if (!target) {
    finishJobIfDone(job.id);
    return true;
  }
  const now = Date.now();
  let status = 'sent';
  let error = null;
  if (isBroadcastOptedOut(job.guildId, target.user_id)) {
    status = 'skipped';
    error = 'Opted out';
  } else {
    try {
      const user = client.users?.cache?.get?.(target.user_id) ?? await client.users?.fetch?.(target.user_id);
      if (!user?.send) throw new Error('User not found');
      await user.send(buildBroadcastPayload(job, job.guildId));
    } catch (err) {
      status = 'failed';
      error = truncate(String(err?.message || err), 500);
    }
  }
  sql('UPDATE broadcast_deliveries SET status = ?, error = ?, updated_at = ? WHERE id = ?').run(status, error, now, target.id);
  const col = status === 'sent' ? 'sent' : status === 'failed' ? 'failed' : 'skipped';
  sql(`UPDATE broadcast_jobs SET ${col} = ${col} + 1, updated_at = ? WHERE id = ?`).run(now, job.id);
  finishJobIfDone(job.id);
  return true;
}

export function listBroadcastOptOuts(guildId) {
  return sql('SELECT user_id, created_at FROM broadcast_optouts WHERE guild_id = ? ORDER BY created_at DESC LIMIT 200').all(String(guildId))
    .map((row) => ({ userId: row.user_id, createdAt: Number(row.created_at) }));
}
