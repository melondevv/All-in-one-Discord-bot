// Bulk channel/category renamer: inventory + ChatGPT prompt, plan parser, paced rename apply,
// and undo history.
import { ChannelType, PermissionFlagsBits as P } from 'discord.js';
import { db, sql } from './db.js';
import { UserError } from './util.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS channel_rename_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT,
    changes_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    undone_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_rename_history_guild ON channel_rename_history (guild_id, id DESC);
`);

export const CHANNEL_KINDS = Object.freeze({
  [ChannelType.GuildText]: 'text',
  [ChannelType.GuildAnnouncement]: 'announcement',
  [ChannelType.GuildForum]: 'forum',
  [ChannelType.GuildVoice]: 'voice',
  [ChannelType.GuildStageVoice]: 'stage',
  [ChannelType.GuildCategory]: 'category',
});

export const KIND_LABELS = Object.freeze({
  category: 'Category',
  text: 'Text',
  announcement: 'Announcement',
  forum: 'Forum',
  voice: 'Voice',
  stage: 'Stage',
});

export function channelKind(type) {
  return CHANNEL_KINDS[type] ?? null;
}

export function checkChannelName(value) {
  if (typeof value !== 'string') return { ok: false, error: 'Name must be text.' };
  let name = value.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s{2,}/g, ' ');
  name = name.replace(/@(?:everyone|here)\b/gi, '').trim();
  name = name.replace(/^#\s*/, '');
  if (!name) return { ok: false, error: 'Name cannot be empty.' };
  if (name.length > 100) return { ok: false, error: 'Name must be 100 characters or fewer.' };
  return { ok: true, name };
}

export function orderedChannels(guild) {
  const all = [...(guild.channels?.cache?.values?.() ?? [])]
    .map((channel) => ({ channel, kind: channelKind(channel.type) }))
    .filter((item) => item.kind && item.channel.id !== guild.id);
  const categories = all
    .filter((item) => item.kind === 'category')
    .sort((a, b) => (a.channel.rawPosition ?? 0) - (b.channel.rawPosition ?? 0));
  const categoryIds = new Set(categories.map((item) => item.channel.id));
  const byParent = new Map();
  for (const item of all) {
    if (item.kind === 'category') continue;
    const parent = item.channel.parentId && categoryIds.has(item.channel.parentId) ? item.channel.parentId : null;
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(item);
  }
  for (const list of byParent.values()) list.sort((a, b) => (a.channel.rawPosition ?? 0) - (b.channel.rawPosition ?? 0));
  const ordered = [];
  const push = (item, parentName) => ordered.push({
    id: item.channel.id,
    name: item.channel.name,
    kind: item.kind,
    parentId: item.channel.parentId ?? null,
    parentName: parentName ?? null,
    position: Number(item.channel.rawPosition ?? 0),
  });
  for (const category of categories) {
    push(category, null);
    for (const child of byParent.get(category.channel.id) ?? []) push(child, category.channel.name);
  }
  for (const child of byParent.get(null) ?? []) push(child, null);
  return ordered;
}

export function buildRenamePrompt(guildName, channels) {
  const lines = [
    `Help me theme my Discord server "${guildName}" so every category and channel follows one clean, consistent style.`,
    'Rename every item below. Keep each channel recognizable so members still know what it is for.',
    'Rules:',
    '- Keep every name between 1 and 100 characters, on a single line.',
    '- Keep the server family-friendly.',
    '- You may use matching emoji, prefixes and separators like "・" or "┃" to create one cohesive theme.',
    '- Do not use @everyone or @here.',
    '',
    'Put your final answer in ONE plain copyable markdown code block and nothing else outside it.',
    'Inside the code block, return ONLY one line per item in this exact format, with no explanations, numbering, bullets, slashes or extra lines:',
    '<channelId> | <new name>',
    '',
    'Items:',
    ...channels.map((c) => `${c.id} | ${KIND_LABELS[c.kind] ?? c.kind}${c.parentName ? ` in ${c.parentName}` : ''} | ${c.name}`),
  ];
  return `${lines.join('\n')}\n`;
}

function mapPlanEntries(entries, errors) {
  const plan = {};
  for (const entry of entries) {
    const id = String(entry?.id ?? entry?.channelId ?? entry?.channel_id ?? '').trim();
    const rawName = entry?.name ?? entry?.newName ?? entry?.new_name ?? entry?.value ?? '';
    if (!/^\d{17,20}$/.test(id)) {
      errors.push(`Invalid channel ID "${id || '(empty)'}".`);
      continue;
    }
    const check = checkChannelName(String(rawName));
    if (!check.ok) {
      errors.push(`${id}: ${check.error}`);
      continue;
    }
    plan[id] = check.name;
  }
  return plan;
}

// Parses pasted ChatGPT output. Supports `id | name`, `id => name`, `id: name`, tabs/commas,
// markdown bullets/fences, JSON objects and arrays.
export function parseRenamePlan(text) {
  const errors = [];
  let raw = String(text ?? '').trim();
  if (!raw) return { plan: {}, errors: ['Paste some channel names first.'] };
  raw = raw.replace(/^```[a-z0-9_-]*\s*$/gim, '').replace(/^```\s*$/gm, '').trim();
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const data = JSON.parse(raw);
      let entries = [];
      if (Array.isArray(data)) {
        entries = data.map((item) => (typeof item === 'string' ? null : item));
      } else if (data && typeof data === 'object') {
        entries = Object.entries(data).map(([id, name]) => ({ id, name: typeof name === 'object' && name ? name.name ?? name.newName ?? '' : name }));
      }
      const plan = mapPlanEntries(entries.filter(Boolean), errors);
      if (!Object.keys(plan).length && !errors.length) errors.push('No channel names found in the JSON.');
      return { plan, errors };
    } catch (error) {
      return { plan: {}, errors: [`That JSON is not valid: ${error.message}`] };
    }
  }
  const entries = [];
  for (const lineRaw of raw.split(/\r?\n/)) {
    const line = lineRaw.trim().replace(/^[-*•]\s+/, '');
    if (!line) continue;
    const match = /^\/?[`"']?(\d{17,20})[`"']?\s*(?:\||=>|->|—|–|:|=|\t|,)\s*(.+)$/.exec(line);
    if (!match) continue;
    const name = match[2].trim().replace(/^`+|`+$/g, '').trim();
    entries.push({ id: match[1], name });
  }
  if (!entries.length) return { plan: {}, errors: ['No lines matched the format: <channelId> | <new name>.'] };
  const plan = mapPlanEntries(entries, errors);
  return { plan, errors };
}

export async function applyChannelRenames(guild, actor, rawChanges) {
  if (!Array.isArray(rawChanges)) throw new UserError('Send a list of channel renames.');
  if (rawChanges.length > 500) throw new UserError('Too many channel renames at once (max 500).');
  if (!guild.members?.me?.permissions?.has?.(P.ManageChannels)) {
    throw new UserError('The bot needs the Manage Channels permission to rename channels.');
  }
  const actorName = actor?.displayName || actor?.name || actor?.username || 'staff';
  const seen = new Set();
  const results = [];
  const applied = [];
  let skipped = 0;
  let failed = 0;
  for (const [index, change] of rawChanges.entries()) {
    const id = String(change?.id ?? '').trim();
    const check = checkChannelName(String(change?.name ?? ''));
    if (!/^\d{17,20}$/.test(id)) {
      failed += 1;
      results.push({ id, ok: false, error: 'Invalid channel ID.' });
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const channel = guild.channels?.cache?.get?.(id);
    if (!channel || !channelKind(channel.type)) {
      failed += 1;
      results.push({ id, ok: false, error: 'Channel or category no longer exists.' });
      continue;
    }
    if (!check.ok) {
      failed += 1;
      results.push({ id, ok: false, error: check.error });
      continue;
    }
    const from = channel.name;
    if (from === check.name) {
      skipped += 1;
      results.push({ id, name: check.name, ok: true, skipped: true });
      continue;
    }
    try {
      if (typeof channel.setName !== 'function') throw new Error('This channel type cannot be renamed.');
      await channel.setName(check.name, `Bulk rename by ${actorName}`);
      applied.push({ id, from, to: check.name });
      results.push({ id, ok: true, from, to: check.name });
    } catch (error) {
      failed += 1;
      results.push({ id, ok: false, from, error: error?.message || 'Discord refused the rename.' });
    }
    if (index < rawChanges.length - 1) await new Promise((resolve) => setTimeout(resolve, 150));
  }
  let historyId = null;
  if (applied.length) {
    const res = sql(
      'INSERT INTO channel_rename_history (guild_id, actor_id, actor_name, changes_json, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(String(guild.id), actor?.id ? String(actor.id) : null, actorName, JSON.stringify(applied), Date.now());
    historyId = Number(res.lastInsertRowid);
  }
  return { applied: applied.length, skipped, failed, results, historyId };
}

export function mapRenameHistory(row) {
  if (!row) return null;
  let changes = [];
  try {
    const parsed = JSON.parse(row.changes_json || '[]');
    changes = Array.isArray(parsed) ? parsed : [];
  } catch {
    changes = [];
  }
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    actorId: row.actor_id,
    actorName: row.actor_name || 'Staff',
    changes,
    createdAt: Number(row.created_at),
    undoneAt: row.undone_at ? Number(row.undone_at) : null,
  };
}

export function listRenameHistory(guildId, limit = 10) {
  const n = Math.max(1, Math.min(50, Number(limit) || 10));
  return sql('SELECT * FROM channel_rename_history WHERE guild_id = ? ORDER BY id DESC LIMIT ?').all(String(guildId), n).map(mapRenameHistory);
}

export async function undoRenameHistory(guild, historyId, actor) {
  const numeric = Number(historyId);
  if (!Number.isInteger(numeric) || numeric <= 0) throw new UserError('That rename history entry does not exist.');
  if (!guild.members?.me?.permissions?.has?.(P.ManageChannels)) {
    throw new UserError('The bot needs the Manage Channels permission to undo renames.');
  }
  const row = sql('SELECT * FROM channel_rename_history WHERE id = ? AND guild_id = ?').get(numeric, String(guild.id));
  if (!row) throw new UserError('That rename history entry no longer exists.');
  const entry = mapRenameHistory(row);
  if (entry.undoneAt) throw new UserError('That bulk rename was already undone.');
  const actorName = actor?.displayName || actor?.name || actor?.username || 'staff';
  let applied = 0;
  let skipped = 0;
  let failed = 0;
  const results = [];
  for (const change of entry.changes) {
    const channel = guild.channels?.cache?.get?.(change.id);
    if (!channel || !channelKind(channel.type)) {
      failed += 1;
      results.push({ id: change.id, ok: false, error: 'Channel no longer exists.' });
      continue;
    }
    if (channel.name !== change.to) {
      skipped += 1;
      results.push({ id: change.id, name: change.to, ok: true, skipped: true, error: 'Renamed again since the bulk rename.' });
      continue;
    }
    try {
      await channel.setName(change.from, `Undo bulk rename by ${actorName}`);
      applied += 1;
      results.push({ id: change.id, ok: true, from: change.to, to: change.from });
    } catch (error) {
      failed += 1;
      results.push({ id: change.id, ok: false, error: error?.message || 'Discord refused the rename.' });
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  sql('UPDATE channel_rename_history SET undone_at = ? WHERE id = ?').run(Date.now(), numeric);
  return { applied, skipped, failed, results };
}
