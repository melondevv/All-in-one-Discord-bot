// Modmail storage: per-member DM conversations with staff, snippets and the blocklist.
//
// One row in modmail_threads is one conversation; the member's messages, the staff replies and the
// internal notes live in a kv transcript per thread, so a closed conversation is still readable
// after its Discord channel is gone (and survives restarts).
//
// modmail_blocks (from migration v4) has no expiry column, so a timed block keeps its `expires_at`
// in kv next to the row. The row stays the source of truth for who is blocked.
import { kv, sql } from './db.js';
import { emitEvent } from './event-bus.js';
import { ID_RE, UserError } from './util.js';

export const MAX_TRANSCRIPT_MESSAGES = 500;
export const MAX_STAFF_ROLES = 25;
export const MAX_SNIPPETS = 100;

const configKey = (guildId) => `modmail:config:${guildId}`;
const transcriptKey = (guildId, threadId) => `modmail:thread:${guildId}:${threadId}`;
const blockExpiryKey = (guildId, userId) => `modmail:block-expiry:${guildId}:${userId}`;

const THREAD_COLUMNS =
  'id, guild_id, user_id, channel_id, thread_code, subject, status, assigned_to, message_count, ' +
  'last_message_at, created_at, updated_at, closed_at';

// ---- Small helpers -----------------------------------------------------------------------------

const isId = (value) => typeof value === 'string' && ID_RE.test(value);

function snowflake(value, what) {
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!isId(text)) throw new UserError(`${what} needs a Discord ID.`);
  return text;
}

const asId = (value) => (isId(value) ? value : null);
const asBool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
const asText = (value, fallback, max) => (typeof value === 'string' ? value.slice(0, max) : fallback);
const asIds = (value, max = MAX_STAFF_ROLES) =>
  Array.isArray(value) ? [...new Set(value.filter(isId))].slice(0, max) : [];
const asHours = (value, fallback) =>
  Number.isInteger(value) && value >= 0 && value <= 720 ? value : fallback;

function cleanReason(reason, max = 500) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  return text ? text.slice(0, max) : null;
}

// ---- Config ------------------------------------------------------------------------------------

// `autoRelay` is not one of the settings the dashboard form owns; it is written here and preserved
// by partial saves, because a server that prefers explicit replies can turn the relay off.
export const DEFAULT_MODMAIL_CONFIG = Object.freeze({
  enabled: false,
  inboxChannelId: null,
  categoryId: null,
  staffRoleIds: [],
  anonymousReplies: false,
  greetingMessage: '',
  closeMessage: '',
  logChannelId: null,
  autoCloseHours: 0,
  autoRelay: true,
});

// Drops unknown keys and falls back to the default for any value that no longer makes sense, so a
// hand-edited or outdated kv entry can never break an incoming DM.
function cleanConfig(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_MODMAIL_CONFIG;
  return {
    enabled: asBool(value.enabled, d.enabled),
    inboxChannelId: asId(value.inboxChannelId),
    categoryId: asId(value.categoryId),
    staffRoleIds: asIds(value.staffRoleIds),
    anonymousReplies: asBool(value.anonymousReplies, d.anonymousReplies),
    greetingMessage: asText(value.greetingMessage, d.greetingMessage, 2000),
    closeMessage: asText(value.closeMessage, d.closeMessage, 2000),
    logChannelId: asId(value.logChannelId),
    autoCloseHours: asHours(value.autoCloseHours, d.autoCloseHours),
    autoRelay: asBool(value.autoRelay, d.autoRelay),
  };
}

export function getModmailConfig(guildId) {
  return cleanConfig(kv.get(configKey(String(guildId))));
}

// Strict on the way in: a bad value is reported in plain words instead of being silently dropped.
function checkConfigPatch(patch) {
  const out = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(DEFAULT_MODMAIL_CONFIG, key)) {
      throw new UserError(`"${key}" is not a modmail setting.`);
    }
    switch (key) {
      case 'enabled':
      case 'anonymousReplies':
      case 'autoRelay':
        if (typeof value !== 'boolean') throw new UserError(`${key} must be on or off.`);
        out[key] = value;
        break;
      case 'inboxChannelId':
      case 'categoryId':
      case 'logChannelId':
        if (value === null || value === '') out[key] = null;
        else if (!isId(value)) throw new UserError(`${key} must be a channel.`);
        else out[key] = value;
        break;
      case 'staffRoleIds':
        if (!Array.isArray(value) || !value.every(isId)) {
          throw new UserError('Staff roles must be a list of role IDs.');
        }
        if (value.length > MAX_STAFF_ROLES) {
          throw new UserError(`Pick at most ${MAX_STAFF_ROLES} staff roles.`);
        }
        out[key] = [...new Set(value)];
        break;
      case 'greetingMessage':
      case 'closeMessage':
        if (typeof value !== 'string') throw new UserError(`${key} must be text.`);
        if (value.length > 2000) throw new UserError('That message is longer than 2000 characters.');
        out[key] = value;
        break;
      case 'autoCloseHours':
        if (!Number.isInteger(value) || value < 0 || value > 720) {
          throw new UserError('Auto close must be a whole number of hours from 0 to 720 (0 turns it off).');
        }
        out[key] = value;
        break;
      default:
        break;
    }
  }
  return out;
}

export function saveModmailConfig(guildId, patch = {}) {
  const gid = String(guildId);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new UserError('Modmail settings must be a set of named values.');
  }
  const next = { ...getModmailConfig(gid), ...checkConfigPatch(patch) };
  kv.set(configKey(gid), next);
  return next;
}

// ---- Threads -----------------------------------------------------------------------------------

function toThread(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    userId: row.user_id,
    channelId: row.channel_id ?? null,
    threadCode: row.thread_code ?? null,
    subject: row.subject ?? null,
    status: row.status,
    assignedTo: row.assigned_to ?? null,
    messageCount: Number(row.message_count ?? 0),
    lastMessageAt: row.last_message_at ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    closedAt: row.closed_at ?? null,
  };
}

function readTranscript(guildId, threadId) {
  const stored = kv.get(transcriptKey(String(guildId), Number(threadId)));
  const messages = Array.isArray(stored?.messages) ? stored.messages : [];
  return {
    userTag: typeof stored?.userTag === 'string' ? stored.userTag : '',
    subject: typeof stored?.subject === 'string' ? stored.subject : null,
    closedReason: typeof stored?.closedReason === 'string' ? stored.closedReason : null,
    closedBy: typeof stored?.closedBy === 'string' ? stored.closedBy : null,
    closedByName: typeof stored?.closedByName === 'string' ? stored.closedByName : null,
    closedAt: Number.isFinite(stored?.closedAt) ? stored.closedAt : null,
    nextSeq: Number.isInteger(stored?.nextSeq) && stored.nextSeq > 0 ? stored.nextSeq : messages.length + 1,
    messages,
  };
}

function writeTranscript(guildId, threadId, transcript) {
  kv.set(transcriptKey(String(guildId), Number(threadId)), transcript);
}

// Every conversation of one member in one server, newest first. `status: 'all'` lists every status.
export function listThreads(guildId, { status = 'open', limit = 50, offset = 0 } = {}) {
  const gid = String(guildId);
  const wanted = typeof status === 'string' ? status.trim().toLowerCase() : 'open';
  const filter = ['open', 'closed', 'all'].includes(wanted) ? wanted : 'open';
  const size = Math.max(1, Math.min(200, Number.parseInt(limit, 10) || 50));
  const from = Math.max(0, Number.parseInt(offset, 10) || 0);

  const rows = filter === 'all'
    ? sql(`SELECT ${THREAD_COLUMNS} FROM modmail_threads WHERE guild_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(gid, size, from)
    : sql(
        `SELECT ${THREAD_COLUMNS} FROM modmail_threads WHERE guild_id = ? AND status = ? ORDER BY id DESC LIMIT ? OFFSET ?`,
      ).all(gid, filter, size, from);
  return rows.map(toThread);
}

export function getThread(guildId, id) {
  const threadId = Number(id);
  if (!Number.isInteger(threadId) || threadId <= 0) return null;
  return toThread(
    sql(`SELECT ${THREAD_COLUMNS} FROM modmail_threads WHERE id = ? AND guild_id = ?`).get(threadId, String(guildId)),
  );
}

export function getOpenThreadForUser(guildId, userId) {
  if (!isId(String(guildId)) || !isId(String(userId))) return null;
  return toThread(
    sql(
      `SELECT ${THREAD_COLUMNS} FROM modmail_threads
       WHERE guild_id = ? AND user_id = ? AND status = 'open'
       ORDER BY id DESC LIMIT 1`,
    ).get(String(guildId), String(userId)),
  );
}

export function getThreadByChannel(channelId) {
  const id = String(channelId ?? '').trim();
  if (!isId(id)) return null;
  return toThread(
    sql(`SELECT ${THREAD_COLUMNS} FROM modmail_threads WHERE channel_id = ? ORDER BY id DESC LIMIT 1`).get(id),
  );
}

// Creates the conversation row and its (empty) transcript. Refuses a blocked member and a member
// who already has an open conversation, so the one-open-thread index is never hit as a crash.
export function createModmailThread({ guildId, userId, userTag = '', channelId = null, subject = null } = {}) {
  const gid = snowflake(guildId, 'A server');
  const uid = snowflake(userId, 'A member');

  if (isModmailBlocked(gid, uid)) {
    throw new UserError('This member is blocked from modmail in this server.');
  }
  if (getOpenThreadForUser(gid, uid)) {
    throw new UserError('That member already has an open modmail conversation.');
  }

  const now = Date.now();
  const cleanSubject = typeof subject === 'string' && subject.trim() ? subject.trim().slice(0, 200) : null;
  const cleanChannel = isId(String(channelId ?? '')) ? String(channelId) : null;
  const cleanTag = typeof userTag === 'string' ? userTag.slice(0, 100) : '';

  let threadId;
  try {
    const result = sql(
      `INSERT INTO modmail_threads (guild_id, user_id, channel_id, thread_code, subject, status, message_count, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, 'open', 0, ?, ?)`,
    ).run(gid, uid, cleanChannel, cleanSubject, now, now);
    threadId = Number(result.lastInsertRowid);
  } catch (error) {
    // The unique open-thread index caught a create that raced another DM handler.
    if (/unique|constraint/i.test(String(error?.message))) {
      throw new UserError('That member already has an open modmail conversation.');
    }
    throw error;
  }

  const threadCode = `MM-${String(threadId).padStart(4, '0')}`;
  sql('UPDATE modmail_threads SET thread_code = ? WHERE id = ?').run(threadCode, threadId);
  writeTranscript(gid, threadId, {
    userTag: cleanTag,
    subject: cleanSubject,
    closedReason: null,
    closedBy: null,
    closedByName: null,
    closedAt: null,
    nextSeq: 1,
    messages: [],
  });

  const thread = getThread(gid, threadId);
  emitEvent('modmail.opened', {
    guildId: gid,
    actorId: uid,
    actorName: cleanTag || null,
    targetId: uid,
    summary: `Modmail ${threadCode} opened by ${cleanTag || uid}`,
    data: { threadId, threadCode, channelId: cleanChannel },
  });
  return thread;
}

function cleanAttachments(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw.values === 'function' ? [...raw.values()] : [];
  return list
    .slice(0, 10)
    .map((item) => ({
      name: String(item?.name ?? item?.filename ?? 'attachment').slice(0, 200),
      url: String(item?.url ?? '').slice(0, 500),
      size: Number.isFinite(item?.size) ? item.size : null,
      contentType: item?.contentType ? String(item.contentType).slice(0, 100) : null,
    }))
    .filter((item) => item.url);
}

// Appends one message to the transcript and bumps the thread counters. `internal` notes are stored
// with direction 'note' so a transcript can never mistake one for something the member saw.
export function appendThreadMessage(
  guildId,
  threadId,
  {
    authorId = null,
    authorName = '',
    direction = 'in',
    anonymous = false,
    internal = false,
    content = '',
    attachments = [],
  } = {},
) {
  const gid = String(guildId);
  const thread = getThread(gid, threadId);
  if (!thread) throw new UserError('That modmail conversation no longer exists.');
  if (thread.status !== 'open') throw new UserError('That modmail conversation is already closed.');

  const transcript = readTranscript(gid, thread.id);
  const at = Date.now();
  const message = {
    seq: transcript.nextSeq,
    authorId: authorId ? String(authorId) : null,
    authorName: String(authorName || 'Unknown').slice(0, 100),
    direction: internal ? 'note' : direction === 'out' ? 'out' : 'in',
    anonymous: Boolean(anonymous),
    internal: Boolean(internal),
    content: String(content ?? ''),
    attachments: cleanAttachments(attachments),
    at,
  };

  transcript.nextSeq += 1;
  transcript.messages.push(message);
  if (transcript.messages.length > MAX_TRANSCRIPT_MESSAGES) {
    transcript.messages.splice(0, transcript.messages.length - MAX_TRANSCRIPT_MESSAGES);
  }
  writeTranscript(gid, thread.id, transcript);

  sql(
    `UPDATE modmail_threads SET message_count = message_count + 1, last_message_at = ?, updated_at = ?
     WHERE id = ? AND guild_id = ?`,
  ).run(at, at, thread.id, gid);

  return { thread: getThread(gid, thread.id), message };
}

export function getThreadTranscript(guildId, threadId) {
  const thread = getThread(guildId, threadId);
  if (!thread) throw new UserError('That modmail conversation no longer exists.');
  const transcript = readTranscript(thread.guildId, thread.id);
  return { thread, ...transcript };
}

// Points a conversation at its channel (used when the old channel was deleted and a new one made).
export function setThreadChannel(guildId, threadId, channelId) {
  const gid = String(guildId);
  const thread = getThread(gid, threadId);
  if (!thread) throw new UserError('That modmail conversation no longer exists.');
  const clean = isId(String(channelId ?? '')) ? String(channelId) : null;
  sql('UPDATE modmail_threads SET channel_id = ?, updated_at = ? WHERE id = ? AND guild_id = ?').run(
    clean,
    Date.now(),
    thread.id,
    gid,
  );
  return getThread(gid, thread.id);
}

// Records who owns the conversation. Passing null releases the claim.
export function assignModmailThread(guildId, threadId, staffId = null) {
  const gid = String(guildId);
  const thread = getThread(gid, threadId);
  if (!thread) throw new UserError('That modmail conversation no longer exists.');
  sql('UPDATE modmail_threads SET assigned_to = ?, updated_at = ? WHERE id = ? AND guild_id = ?').run(
    staffId ? String(staffId) : null,
    Date.now(),
    thread.id,
    gid,
  );
  return getThread(gid, thread.id);
}

// Closes the conversation, keeps its transcript, and reports modmail.closed once on the event bus.
export function closeModmailThread(guildId, threadId, { closedBy = null, closedByName = '', reason = '' } = {}) {
  const gid = String(guildId);
  const thread = getThread(gid, threadId);
  if (!thread) throw new UserError('That modmail conversation no longer exists.');
  if (thread.status !== 'open') throw new UserError('That modmail conversation is already closed.');

  const now = Date.now();
  sql(
    `UPDATE modmail_threads SET status = 'closed', closed_at = ?, updated_at = ?
     WHERE id = ? AND guild_id = ?`,
  ).run(now, now, thread.id, gid);

  const transcript = readTranscript(gid, thread.id);
  transcript.closedReason = cleanReason(reason);
  transcript.closedBy = closedBy ? String(closedBy) : null;
  transcript.closedByName = typeof closedByName === 'string' && closedByName.trim()
    ? closedByName.trim().slice(0, 100)
    : null;
  transcript.closedAt = now;
  writeTranscript(gid, thread.id, transcript);

  const closed = getThread(gid, thread.id);
  emitEvent('modmail.closed', {
    guildId: gid,
    actorId: transcript.closedBy,
    actorName: transcript.closedByName,
    targetId: thread.userId,
    summary: `Modmail ${thread.threadCode ?? thread.id} closed${transcript.closedReason ? `: ${transcript.closedReason}` : ''}`,
    data: {
      threadId: thread.id,
      threadCode: thread.threadCode,
      messages: transcript.messages.length,
      reason: transcript.closedReason,
    },
  });

  return {
    thread: closed,
    messages: transcript.messages,
    userTag: transcript.userTag,
    closedBy: transcript.closedBy,
    closedByName: transcript.closedByName,
    reason: transcript.closedReason,
    closedAt: now,
  };
}

// ---- Snippets ----------------------------------------------------------------------------------

function toSnippet(row) {
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    name: row.name,
    content: row.content,
    createdBy: row.created_by ?? null,
    uses: Number(row.uses ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listSnippets(guildId) {
  return sql('SELECT * FROM modmail_snippets WHERE guild_id = ? ORDER BY name COLLATE NOCASE ASC')
    .all(String(guildId))
    .map(toSnippet);
}

export function getSnippet(guildId, name) {
  const clean = typeof name === 'string' ? name.trim() : '';
  if (!clean) return null;
  const row = sql('SELECT * FROM modmail_snippets WHERE guild_id = ? AND name = ? COLLATE NOCASE').get(
    String(guildId),
    clean,
  );
  return row ? toSnippet(row) : null;
}

export function saveSnippet(guildId, { name, content, createdBy = null } = {}) {
  const gid = snowflake(guildId, 'A server');
  const cleanName = typeof name === 'string' ? name.trim().slice(0, 32) : '';
  const cleanContent = typeof content === 'string' ? content.trim() : '';
  if (!cleanName) throw new UserError('Give the snippet a name.');
  if (!/^[\w .-]+$/.test(cleanName)) {
    throw new UserError('Snippet names can use letters, numbers, spaces, dots, dashes and underscores.');
  }
  if (!cleanContent) throw new UserError('A snippet needs text.');
  if (cleanContent.length > 2000) throw new UserError('A snippet is at most 2000 characters.');

  const existing = getSnippet(gid, cleanName);
  if (!existing && listSnippets(gid).length >= MAX_SNIPPETS) {
    throw new UserError(`This server already has ${MAX_SNIPPETS} snippets. Delete one first.`);
  }

  const now = Date.now();
  sql(
    `INSERT INTO modmail_snippets (guild_id, name, content, created_by, uses, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(guild_id, name) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
  ).run(gid, existing?.name ?? cleanName, cleanContent, createdBy ? String(createdBy) : null, now, now);

  return getSnippet(gid, existing?.name ?? cleanName);
}

export function deleteSnippet(guildId, name) {
  const clean = typeof name === 'string' ? name.trim() : '';
  if (!clean) throw new UserError('Name the snippet to delete.');
  const result = sql('DELETE FROM modmail_snippets WHERE guild_id = ? AND name = ? COLLATE NOCASE').run(
    String(guildId),
    clean,
  );
  return result.changes > 0;
}

// Counts one use, so staff can see which snippets actually get used.
export function useSnippet(guildId, name) {
  sql('UPDATE modmail_snippets SET uses = uses + 1 WHERE guild_id = ? AND name = ? COLLATE NOCASE').run(
    String(guildId),
    String(name ?? '').trim(),
  );
}

// ---- Blocklist ---------------------------------------------------------------------------------

function blockExpiry(guildId, userId) {
  const stored = kv.get(blockExpiryKey(String(guildId), String(userId)));
  return Number.isFinite(stored) ? stored : null;
}

function toBlock(row) {
  return {
    guildId: row.guild_id,
    userId: row.user_id,
    reason: row.reason ?? null,
    blockedBy: row.blocked_by ?? null,
    createdAt: Number(row.created_at),
    expiresAt: blockExpiry(row.guild_id, row.user_id),
  };
}

// A timed block lifts itself the first time the member is checked after it ran out.
export function isModmailBlocked(guildId, userId) {
  const gid = String(guildId);
  const uid = String(userId);
  const row = sql('SELECT created_at FROM modmail_blocks WHERE guild_id = ? AND user_id = ?').get(gid, uid);
  if (!row) return false;
  const expiresAt = blockExpiry(gid, uid);
  if (expiresAt !== null && expiresAt <= Date.now()) {
    unblockModmailUser(gid, uid);
    return false;
  }
  return true;
}

export function blockModmailUser(guildId, userId, { moderatorId = null, reason = '', expiresAt = null } = {}) {
  const gid = snowflake(guildId, 'A server');
  const uid = snowflake(userId, 'A member');
  const now = Date.now();
  const expiry = Number.isFinite(expiresAt) && expiresAt > now ? Math.trunc(expiresAt) : null;

  sql(
    `INSERT INTO modmail_blocks (guild_id, user_id, reason, blocked_by, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, user_id) DO UPDATE SET
       reason = excluded.reason, blocked_by = excluded.blocked_by, created_at = excluded.created_at`,
  ).run(gid, uid, cleanReason(reason), moderatorId ? String(moderatorId) : null, now);

  if (expiry) kv.set(blockExpiryKey(gid, uid), expiry);
  else sql('DELETE FROM kv WHERE key = ?').run(blockExpiryKey(gid, uid));

  return { guildId: gid, userId: uid, reason: cleanReason(reason), blockedBy: moderatorId ? String(moderatorId) : null, createdAt: now, expiresAt: expiry };
}

export function unblockModmailUser(guildId, userId) {
  const gid = String(guildId);
  const uid = String(userId);
  const result = sql('DELETE FROM modmail_blocks WHERE guild_id = ? AND user_id = ?').run(gid, uid);
  sql('DELETE FROM kv WHERE key = ?').run(blockExpiryKey(gid, uid));
  return result.changes > 0;
}

export function listModmailBlocks(guildId) {
  return sql('SELECT * FROM modmail_blocks WHERE guild_id = ? ORDER BY created_at DESC')
    .all(String(guildId))
    .map(toBlock);
}

// ---- Transcript export -------------------------------------------------------------------------

// Plain-text transcript: header, then every message oldest first. Internal notes are marked so a
// staff member reading the file knows the member never saw them.
export function modmailTranscriptText(transcript) {
  const thread = transcript?.thread ?? {};
  const messages = Array.isArray(transcript?.messages) ? transcript.messages : [];
  const openedAt = Number(thread.createdAt ?? 0);
  const closedAt = Number(transcript?.closedAt ?? thread.closedAt ?? Date.now());

  const lines = [
    `Modmail Transcript ${thread.threadCode ?? `#${thread.id ?? ''}`}`,
    `Member: ${transcript?.userTag || 'Unknown'} (${thread.userId ?? 'unknown'})`,
  ];
  if (thread.channelId) lines.push(`Channel ID: ${thread.channelId}`);
  if (thread.subject) lines.push(`Subject: ${thread.subject}`);
  lines.push(`Status: ${thread.status ?? 'open'}`);
  lines.push(`Opened at: ${new Date(openedAt || closedAt).toISOString()}`);
  lines.push(`Closed at: ${new Date(closedAt).toISOString()}`);
  lines.push(`Messages: ${messages.length}`);
  if (transcript?.closedByName || transcript?.closedBy) {
    lines.push(`Closed by: ${transcript.closedByName || 'Unknown'}${transcript.closedBy ? ` (${transcript.closedBy})` : ''}`);
  }
  if (transcript?.reason) lines.push(`Reason: ${transcript.reason}`);
  if (thread.assignedTo) lines.push(`Claimed by: ${thread.assignedTo}`);

  lines.push('', `--- Messages (${messages.length}) ---`);
  for (const message of messages) {
    const iso = new Date(Number(message.at) || 0).toISOString();
    const files = (message.attachments ?? []).map((a) => a.url).filter(Boolean);
    const filesPart = files.length ? ` [files: ${files.join(' ')}]` : '';
    const body = String(message.content ?? '');
    let line;
    if (message.direction === 'note' || message.internal) {
      line = `[${iso}] NOTE ${message.authorName}: ${body}`;
    } else if (message.direction === 'out') {
      const who = message.anonymous ? 'Staff (anonymous)' : message.authorName;
      line = `[${iso}] → staff ${who}: ${body}`;
    } else {
      line = `[${iso}] ← ${message.authorName} (member): ${body}`;
    }
    lines.push(`${line}${filesPart}`);
  }

  return lines.join('\n');
}
