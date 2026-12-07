// Dashboard API routes for multi-embed messages, webhooks, bot message templates and verification.
//
// Everything here is mounted on the dashboard's authenticated API router, so `req.guild`,
// `req.member`, `req.access` and `req.user` are already resolved by server.js. The route file only
// validates its own inputs and delegates the Discord work to the feature modules.
//
// SECURITY: webhook tokens and URLs are never returned, logged or written to the audit log. Only a
// webhook's id, name and channel are ever mentioned, and every webhook lookup goes through the
// guild's own webhook list inside src/webhooks.js.
import { PermissionFlagsBits as P } from 'discord.js';
import { recordAudit as defaultRecordAudit } from '../audit.js';
import { db, sql } from '../db.js';
import { EMBED_PRESETS, normalizeMultiPayload } from '../embed-payload.js';
import { clearCachedScan, filterAndSortScannedEmbeds, getCachedScan, scanGuildEmbeds } from '../embed-scanner.js';
import { AI_EMBED_PROMPT, payloadToYaml, validateYamlEmbed } from '../embed-yaml.js';
import { listBotEmbedConfigs, resetBotEmbedConfig, saveBotEmbedConfig, updateLiveBotEmbeds } from '../bot-embeds.js';
import { deleteTemplate, editSentEmbed, listSentEmbeds, listTemplates, saveTemplate, sendEmbed } from '../features/embeds.js';
import { publishVerificationPanel } from '../features/verification.js';
import { createGuildWebhook, deleteGuildWebhook, editGuildWebhook, listGuildWebhooks, sendViaWebhook, editViaWebhook } from '../webhooks.js';
import { ID_RE, UserError } from '../util.js';

// Staff pages that may reach the embed surfaces. src/access.js spreads these into ROUTE_PAGES.
export const EMBED_ROUTE_PATTERNS = [
  [/^\/embeds(?:\/(?:draft|send|edit|scan|templates(?:\/\d+)?|yaml\/(?:parse|export)))?$/, 'embeds'],
  [/^\/webhooks(?:\/\d+)?$/, 'embeds'],
  [/^\/bot-embeds(?:\/[\w.-]+(?:\/sync)?)?$/, 'embeds'],
  [/^\/verification\/publish$/, 'embeds'],
];

const MAX_DRAFT_BYTES = 100 * 1024;
const MAX_SENT_EMBEDS = 50;
const MAX_SCAN_CHANNELS = 100;
const AUTHOR_TYPES = new Set(['all', 'user', 'bot', 'webhook']);
const SCAN_SORTS = new Set(['newest', 'oldest', 'channel', 'embeds']);
const BOT_EMBED_KEY_RE = /^[\w.-]{1,120}$/;

// One scan per server at a time: two overlapping scans would double the Discord traffic for no gain.
const scansInFlight = new Set();

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const queryText = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

function byteLength(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value ?? null), 'utf8');
}

function guildIdentity(req, guildPayload) {
  if (typeof guildPayload === 'function') {
    try {
      const payload = guildPayload(req.guild, req.access ?? null);
      const guild = payload?.guild;
      if (guild && typeof guild.name === 'string') {
        return { guildName: guild.name, guildIcon: guild.icon ?? null };
      }
    } catch {
      // The identity is cosmetic; fall back to the live guild object.
    }
  }
  let guildIcon = null;
  try {
    guildIcon = req.guild?.iconURL?.({ size: 128 }) ?? null;
  } catch {
    guildIcon = null;
  }
  return { guildName: req.guild?.name ?? '', guildIcon };
}

function channelNameOf(guild, channelId) {
  const channel = channelId ? guild?.channels?.cache?.get?.(channelId) : null;
  return typeof channel?.name === 'string' && channel.name ? `#${channel.name}` : 'that channel';
}

// A human label for the sent-message history, without ever quoting message content.
function fallbackLabel(payload, clean) {
  const title = clean?.embeds?.[0]?.title ?? payload?.embeds?.[0]?.title;
  if (typeof title === 'string' && title.trim()) return title.trim().slice(0, 80);
  const content = clean?.content ?? payload?.content;
  if (typeof content === 'string' && content.trim()) return content.trim().slice(0, 80);
  return 'Embed message';
}

// Mirrors the sent-message history kept by src/features/embeds.js so webhook posts appear in the
// same list and age out the same way.
function trackSentEmbed(guildId, { channelId, messageId, label, payload }) {
  if (!channelId || !messageId) return null;
  const cleanLabel = String(label ?? '').trim().slice(0, 80) || 'Embed message';
  const sentAt = Date.now();
  const res = sql(
    'INSERT INTO sent_embeds (guild_id, channel_id, message_id, label, payload, sent_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(guildId, channelId, messageId, cleanLabel, JSON.stringify(payload ?? {}), sentAt);
  sql(
    `DELETE FROM sent_embeds
     WHERE guild_id = ?
       AND id NOT IN (
         SELECT id FROM sent_embeds WHERE guild_id = ? ORDER BY id DESC LIMIT ?
       )`,
  ).run(guildId, guildId, MAX_SENT_EMBEDS);
  return {
    id: Number(res.lastInsertRowid),
    channelId,
    messageId,
    label: cleanLabel,
    payload: payload ?? {},
    sentAt,
  };
}

function scanOptions(body) {
  const options = {};
  if (body?.channelIds !== undefined) {
    if (!Array.isArray(body.channelIds)) throw new UserError('Pick the channels to scan as a list.');
    if (body.channelIds.length > MAX_SCAN_CHANNELS) {
      throw new UserError(`Pick at most ${MAX_SCAN_CHANNELS} channels to scan at once.`);
    }
    options.channelIds = body.channelIds.map((id) => {
      const value = typeof id === 'string' ? id.trim() : '';
      if (!ID_RE.test(value)) throw new UserError('That list of channels contains an invalid channel.');
      return value;
    });
  }
  for (const [field, min] of [['limitPerChannel', 1], ['maxTotal', 1]]) {
    if (body?.[field] === undefined) continue;
    const value = Number(body[field]);
    if (!Number.isInteger(value) || value < min) {
      throw new UserError(`The scan's ${field === 'maxTotal' ? 'message limit' : 'per-channel limit'} must be a whole number of at least ${min}.`);
    }
    options[field] = value;
  }
  return options;
}

function readDraftPayload(body) {
  const raw = isObject(body) && Object.hasOwn(body, 'payload') ? body.payload : body;
  if (raw === undefined || raw === null) throw new UserError('There is no draft to save.');
  if (!isObject(raw)) throw new UserError('The draft must be a payload object.');
  if (byteLength(raw) > MAX_DRAFT_BYTES) {
    throw new UserError('That draft is too large to save. Keep it under 100 KB.');
  }
  return normalizeMultiPayload(raw);
}

function ensureDraftTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS embed_drafts (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );
  `);
}

/**
 * Registers the multi-embed API on the dashboard router.
 *
 * @param {import('express').Router} api The authenticated /api router.
 * @param {{ recordAudit?: Function, guildPayload?: Function }} [hooks]
 *   `recordAudit` and `guildPayload` come from server.js so the route bundle never imports its
 *   parent module. Both are optional; the defaults keep the routes testable on their own.
 */
export function registerEmbedRoutes(api, { recordAudit, guildPayload } = {}) {
  if (!api || typeof api.get !== 'function') throw new Error('registerEmbedRoutes needs the dashboard API router.');
  const audit = typeof recordAudit === 'function' ? recordAudit : defaultRecordAudit;
  ensureDraftTable();

  const log = (req, summary, action = 'embeds') => {
    try {
      audit(req.guild.id, req.user, action, summary);
    } catch (error) {
      console.warn(`[dashboard] Could not record the embed audit entry: ${error.message}`);
    }
  };

  const readDraft = (guildId, userId) => {
    const row = sql('SELECT payload, updated_at FROM embed_drafts WHERE guild_id = ? AND user_id = ?').get(guildId, userId);
    if (!row) return null;
    try {
      return { payload: normalizeMultiPayload(JSON.parse(row.payload)), updatedAt: row.updated_at };
    } catch {
      return null;
    }
  };

  // ---- Embed builder data --------------------------------------------------------------------

  api.get('/guilds/:guildId/embeds', (req, res) => {
    res.json({
      templates: listTemplates(req.guild.id),
      sent: listSentEmbeds(req.guild.id),
      draft: readDraft(req.guild.id, req.user.id),
      presets: EMBED_PRESETS,
      aiPrompt: AI_EMBED_PROMPT,
    });
  });

  api.put('/guilds/:guildId/embeds/draft', (req, res) => {
    const draft = readDraftPayload(req.body);
    const updatedAt = Date.now();
    sql(
      `INSERT INTO embed_drafts (guild_id, user_id, payload, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    ).run(req.guild.id, req.user.id, JSON.stringify(draft), updatedAt);
    res.json({ ok: true, updatedAt });
  });

  api.delete('/guilds/:guildId/embeds/draft', (req, res) => {
    sql('DELETE FROM embed_drafts WHERE guild_id = ? AND user_id = ?').run(req.guild.id, req.user.id);
    res.json({ ok: true });
  });

  api.post('/guilds/:guildId/embeds/templates', (req, res) => {
    const template = saveTemplate(req.guild.id, req.body ?? {});
    log(req, `Saved embed template "${String(template?.name ?? '').slice(0, 80)}"`);
    res.json({ template, templates: listTemplates(req.guild.id) });
  });

  api.delete('/guilds/:guildId/embeds/templates/:id', (req, res) => {
    deleteTemplate(req.guild.id, req.params.id);
    log(req, `Deleted embed template #${req.params.id}`);
    res.json({ deleted: true, templates: listTemplates(req.guild.id) });
  });

  api.post('/guilds/:guildId/embeds/send', async (req, res) => {
    const { mode, payload, channelId, label, webhookId } = req.body ?? {};
    if (!isObject(payload)) throw new UserError('Write the message before sending it.');

    if (mode === 'webhook') {
      if (typeof webhookId !== 'string' || !ID_RE.test(webhookId.trim())) {
        throw new UserError('Pick a webhook to send through.');
      }
      const posted = await sendViaWebhook(req.guild, webhookId.trim(), payload, {
        username: req.body?.username,
        avatarUrl: req.body?.avatarUrl,
        useServerProfile: Boolean(req.body?.useServerProfile),
        label: typeof label === 'string' ? label : '',
      });
      const clean = posted.payload;
      const sent = trackSentEmbed(req.guild.id, {
        channelId: posted.channelId,
        messageId: posted.messageId,
        label: posted.label || fallbackLabel(payload, clean),
        payload: clean,
      }) ?? posted;
      log(req, `Sent a message through webhook "${posted.webhookName || posted.webhookId}" to ${channelNameOf(req.guild, posted.channelId)}`);
      return res.json({ sent, sentList: listSentEmbeds(req.guild.id) });
    }

    const sent = await sendEmbed(req.guild, channelId, payload, label);
    log(req, `Sent embed "${sent.label}" to ${channelNameOf(req.guild, sent.channelId)}`);
    return res.json({ sent, sentList: listSentEmbeds(req.guild.id) });
  });

  api.post('/guilds/:guildId/embeds/edit', async (req, res) => {
    const { payload, channelId, messageId, webhookId } = req.body ?? {};
    if (!isObject(payload)) throw new UserError('Write the message before saving it.');

    let edited;
    if (typeof webhookId === 'string' && webhookId.trim() !== '') {
      if (typeof messageId !== 'string' || !ID_RE.test(messageId.trim())) {
        throw new UserError('Pick a webhook message to update.');
      }
      edited = await editViaWebhook(req.guild, webhookId.trim(), messageId.trim(), payload);
      if (edited.channelId && edited.messageId) {
        sql(
          'UPDATE sent_embeds SET payload = ?, sent_at = ? WHERE guild_id = ? AND channel_id = ? AND message_id = ?',
        ).run(JSON.stringify(edited.payload), edited.sentAt, req.guild.id, edited.channelId, edited.messageId);
      }
    } else {
      edited = await editSentEmbed(req.guild, { channelId, messageId }, payload);
    }

    // The cached scan still holds the old text; drop it so the next list is fresh.
    clearCachedScan(req.guild.id);
    log(req, `Edited embed message ${String(edited?.messageId ?? messageId ?? '').slice(0, 32)}`);
    res.json({ edited, sent: listSentEmbeds(req.guild.id) });
  });

  // ---- YAML import and export ----------------------------------------------------------------

  api.post('/guilds/:guildId/embeds/yaml/parse', (req, res) => {
    const yaml = req.body?.yaml;
    if (typeof yaml !== 'string' || yaml.trim() === '') throw new UserError('Paste the YAML first.');
    if (byteLength(yaml) > MAX_DRAFT_BYTES) throw new UserError('That YAML is too large. Keep it under 100 KB.');
    const result = validateYamlEmbed(yaml);
    res.json(result ?? { ok: false, errors: ['That YAML could not be read.'] });
  });

  api.post('/guilds/:guildId/embeds/yaml/export', (req, res) => {
    const payload = req.body?.payload;
    if (!isObject(payload)) throw new UserError('Write the message before exporting it.');
    if (byteLength(payload) > MAX_DRAFT_BYTES) throw new UserError('That message is too large to export. Keep it under 100 KB.');
    const yaml = payloadToYaml(payload);
    res.json({ yaml: typeof yaml === 'string' ? yaml : String(yaml ?? '') });
  });

  // ---- Existing message scanner ---------------------------------------------------------------

  api.get('/guilds/:guildId/embeds/scan', (req, res) => {
    const scan = getCachedScan(req.guild.id);
    if (!scan) return res.json({ cached: null });

    const authorType = queryText(req.query.authorType, 20).toLowerCase();
    const sort = queryText(req.query.sort, 20).toLowerCase();
    const items = filterAndSortScannedEmbeds(scan.items ?? [], {
      q: queryText(req.query.q, 200),
      channelId: queryText(req.query.channelId, 32),
      authorType: AUTHOR_TYPES.has(authorType) ? authorType : 'all',
      editableOnly: req.query.editableOnly === 'true' || req.query.editableOnly === '1',
      sort: SCAN_SORTS.has(sort) ? sort : 'newest',
    });
    return res.json({ cached: { ...scan, items, total: items.length } });
  });

  api.post('/guilds/:guildId/embeds/scan', async (req, res) => {
    const guildId = req.guild.id;
    if (scansInFlight.has(guildId)) {
      throw new UserError('A scan is already running for this server. Wait for it to finish, then try again.');
    }
    const options = scanOptions(req.body);
    scansInFlight.add(guildId);
    try {
      const scan = await scanGuildEmbeds(req.guild, options);
      res.json({ scan });
    } finally {
      scansInFlight.delete(guildId);
    }
  });

  // ---- Webhooks -------------------------------------------------------------------------------

  api.get('/guilds/:guildId/webhooks', async (req, res) => {
    const identity = guildIdentity(req, guildPayload);
    const me = req.guild.members?.me;
    const canManage = Boolean(me?.permissions?.has?.(P.ManageWebhooks));
    if (!canManage) return res.json({ webhooks: [], canManage: false, ...identity });
    const webhooks = await listGuildWebhooks(req.guild);
    return res.json({ webhooks, canManage: true, ...identity });
  });

  api.post('/guilds/:guildId/webhooks', async (req, res) => {
    const webhook = await createGuildWebhook(req.guild, req.body ?? {});
    log(req, `Created webhook "${String(webhook.name ?? '').slice(0, 80)}" in ${channelNameOf(req.guild, webhook.channelId)}`);
    res.json({ webhook, webhooks: await listGuildWebhooks(req.guild) });
  });

  api.patch('/guilds/:guildId/webhooks/:webhookId', async (req, res) => {
    const webhook = await editGuildWebhook(req.guild, req.params.webhookId, req.body ?? {});
    log(req, `Updated webhook "${String(webhook.name ?? '').slice(0, 80)}"`);
    res.json({ webhook, webhooks: await listGuildWebhooks(req.guild) });
  });

  api.delete('/guilds/:guildId/webhooks/:webhookId', async (req, res) => {
    const removed = await deleteGuildWebhook(req.guild, req.params.webhookId);
    log(req, `Deleted webhook "${String(removed.name ?? '').slice(0, 80)}"`);
    res.json({ deleted: true, webhooks: await listGuildWebhooks(req.guild) });
  });

  // ---- Bot message templates ------------------------------------------------------------------

  api.get('/guilds/:guildId/bot-embeds', (req, res) => {
    res.json({ defs: listBotEmbedConfigs(req.guild.id) });
  });

  api.put('/guilds/:guildId/bot-embeds/:key', (req, res) => {
    const key = String(req.params.key ?? '');
    if (!BOT_EMBED_KEY_RE.test(key)) throw new UserError('Unknown message template.');
    const body = req.body ?? {};
    if (body.template !== undefined && !isObject(body.template)) {
      throw new UserError('The message template must be an object.');
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      throw new UserError('The template must be marked on or off.');
    }
    const config = saveBotEmbedConfig(req.guild.id, key, {
      enabled: body.enabled === undefined ? true : body.enabled,
      template: body.template,
    });
    log(req, `Saved the "${String(config.label ?? key).slice(0, 80)}" message template`);
    res.json({ config, defs: listBotEmbedConfigs(req.guild.id) });
  });

  api.delete('/guilds/:guildId/bot-embeds/:key', (req, res) => {
    const key = String(req.params.key ?? '');
    if (!BOT_EMBED_KEY_RE.test(key)) throw new UserError('Unknown message template.');
    const config = resetBotEmbedConfig(req.guild.id, key);
    log(req, `Reset the "${String(config.label ?? key).slice(0, 80)}" message template to the default`);
    res.json({ reset: true, defs: listBotEmbedConfigs(req.guild.id) });
  });

  api.post('/guilds/:guildId/bot-embeds/:key/sync', async (req, res) => {
    const key = String(req.params.key ?? '');
    if (!BOT_EMBED_KEY_RE.test(key)) throw new UserError('Unknown message template.');
    if (!listBotEmbedConfigs(req.guild.id).some((def) => def.key === key)) {
      throw new UserError('Unknown message template.');
    }
    const result = await updateLiveBotEmbeds(req.guild, key);
    log(req, `Updated ${result.updated} posted message${result.updated === 1 ? '' : 's'} for the "${key}" template`);
    res.json({ ...result, defs: listBotEmbedConfigs(req.guild.id) });
  });

  // ---- Verification panel ---------------------------------------------------------------------

  api.post('/guilds/:guildId/verification/publish', async (req, res) => {
    const result = await publishVerificationPanel(req.guild, req.member);
    log(
      req,
      `${result?.updated ? 'Updated' : 'Published'} the verification panel in ${channelNameOf(req.guild, result?.channelId)}`,
      'settings',
    );
    res.json(result);
  });
}

export default { EMBED_ROUTE_PATTERNS, registerEmbedRoutes };
