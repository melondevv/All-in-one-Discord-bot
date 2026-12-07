// Scans a server's channels for messages that carry embeds, so the dashboard can list, search and
// edit them. The result of a scan is cached in memory per server for 15 minutes; nothing is stored
// on disk. Discord rate limits are handled by pacing channel reads and retrying a 429 once.
import { ButtonStyle, ChannelType, PermissionFlagsBits as P } from 'discord.js';
import { UserError } from './util.js';

const CACHE_TTL_MS = 15 * 60_000;
const MAX_BACKOFF_MS = 5_000;
const DEFAULT_LIMIT_PER_CHANNEL = 50;
const DEFAULT_MAX_TOTAL = 250;
const DEFAULT_DELAY_MS = 120;
const MAX_CACHE_ENTRIES = 200;

const BUTTON_STYLES = new Map([
  [ButtonStyle.Primary, 'primary'],
  [ButtonStyle.Secondary, 'secondary'],
  [ButtonStyle.Success, 'success'],
  [ButtonStyle.Danger, 'danger'],
  [ButtonStyle.Link, 'link'],
]);
const STYLE_NAMES = new Set(['primary', 'secondary', 'success', 'danger', 'link']);

const TEXT_CHANNEL_TYPES = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
const THREAD_TYPES = new Set([ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread]);

// guildId -> { scan, expiresAt }
const scans = new Map();

// ---- Payload conversion ---------------------------------------------------------------------

const text = (value) => (typeof value === 'string' ? value : '');

function integerColor(value) {
  const clamped = Math.max(0, Math.min(0xffffff, Math.trunc(value)));
  return `#${clamped.toString(16).padStart(6, '0')}`;
}

function hexColor(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? integerColor(value) : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  if (/^[0-9a-f]{6}$/i.test(trimmed)) return `#${trimmed.toLowerCase()}`;
  if (/^\d+$/.test(trimmed)) {
    const number = Number(trimmed);
    return Number.isFinite(number) ? integerColor(number) : null;
  }
  return null;
}

function embedColor(embed) {
  const raw = rawEmbedData(embed);
  for (const candidate of [embed?.color, embed?.hexColor, raw?.color]) {
    const color = hexColor(candidate);
    if (color) return color;
  }
  return null;
}

// discord.js Embeds expose getters that may not exist on the raw objects tests pass in, so read
// both shapes and prefer whichever one has the value.
function rawEmbedData(embed) {
  const data = embed?.data;
  return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string') return value;
  }
  return '';
}

function embedAuthor(embed) {
  const raw = rawEmbedData(embed);
  const author = embed?.author ?? raw?.author ?? null;
  if (!author || typeof author !== 'object') return { name: '', url: '', icon: '' };
  return {
    name: text(author.name),
    url: text(author.url),
    icon: text(author.iconURL ?? author.icon_url),
  };
}

function embedFooter(embed) {
  const raw = rawEmbedData(embed);
  const footer = embed?.footer ?? raw?.footer ?? null;
  if (!footer || typeof footer !== 'object') return { text: '', icon: '' };
  return {
    text: text(footer.text),
    icon: text(footer.iconURL ?? footer.icon_url),
  };
}

function embedMedia(embed, key) {
  const raw = rawEmbedData(embed);
  const value = embed?.[key] ?? raw?.[key] ?? null;
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return text(value.url ?? value.proxyURL ?? value.proxy_url);
  return '';
}

function embedFields(embed) {
  const raw = rawEmbedData(embed);
  const list = embed?.fields ?? raw?.fields;
  if (!Array.isArray(list)) return [];
  return list
    .filter((field) => field && typeof field === 'object')
    .map((field) => ({
      name: text(field.name),
      value: text(field.value),
      inline: Boolean(field.inline),
    }));
}

function toIso(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const date = new Date(value.trim());
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return null;
}

function embedTimestamp(embed) {
  const raw = rawEmbedData(embed);
  return toIso(firstString(embed?.timestamp, raw?.timestamp)) ?? false;
}

function buttonEmoji(emoji) {
  if (!emoji) return null;
  if (typeof emoji === 'string') return emoji || null;
  if (typeof emoji !== 'object') return null;
  const name = text(emoji.name);
  const id = text(emoji.id);
  if (!id) return name || null;
  return `${emoji.animated ? '<a' : '<'}:${name}:${id}>`;
}

function buttonStyleName(style, url) {
  if (typeof style === 'string') {
    const name = style.trim().toLowerCase();
    return STYLE_NAMES.has(name) ? name : null;
  }
  const mapped = BUTTON_STYLES.get(style) ?? null;
  if (mapped) return mapped;
  return url ? 'link' : 'secondary';
}

// Builders keep their values in `data`, while components on a received message expose getters.
const componentData = (component) => (
  component?.data && typeof component.data === 'object' && !Array.isArray(component.data) ? component.data : null
);

function messageButtons(message) {
  const rows = Array.isArray(message?.components) ? message.components : [];
  const buttons = [];
  rows.forEach((row, rowIndex) => {
    if (!row || typeof row !== 'object') return;
    // A flat list of buttons is also accepted, for hand-built mocks.
    const children = Array.isArray(row.components) ? row.components : row.type === 2 ? [row] : [];
    for (const component of children) {
      if (!component || typeof component !== 'object') continue;
      const data = componentData(component);
      const type = component.type ?? data?.type;
      if (type !== undefined && type !== 2) continue;
      const url = text(component.url ?? data?.url);
      buttons.push({
        label: text(component.label ?? data?.label),
        style: buttonStyleName(component.style ?? data?.style, url),
        url,
        customId: text(component.customId ?? data?.custom_id ?? component.custom_id),
        emoji: buttonEmoji(component.emoji ?? data?.emoji),
        disabled: Boolean(component.disabled ?? data?.disabled),
        row: rowIndex,
      });
    }
  });
  return buttons;
}

// A Message (or a plain mock of one) as the normalized payload the dashboard edits.
export function discordMessageToPayload(message) {
  if (!message || typeof message !== 'object') return { content: '', embeds: [], buttons: [] };

  const list = Array.isArray(message.embeds) ? message.embeds : [];
  const embeds = list
    .filter((embed) => embed && typeof embed === 'object')
    .map((embed) => {
      const raw = rawEmbedData(embed);
      const author = embedAuthor(embed);
      const footer = embedFooter(embed);
      return {
        title: firstString(embed.title, raw?.title),
        url: firstString(embed.url, raw?.url),
        description: firstString(embed.description, raw?.description),
        color: embedColor(embed),
        authorName: author.name,
        authorUrl: author.url,
        authorIcon: author.icon,
        footerText: footer.text,
        footerIcon: footer.icon,
        thumbnail: embedMedia(embed, 'thumbnail'),
        image: embedMedia(embed, 'image'),
        timestamp: embedTimestamp(embed),
        fields: embedFields(embed),
      };
    });

  return {
    content: text(message.content),
    embeds,
    buttons: messageButtons(message),
  };
}

// ---- Scan helpers ---------------------------------------------------------------------------

const clampNumber = (value, min, max, fallback) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
};

function normalizeChannelIds(value) {
  if (!Array.isArray(value)) return null;
  const ids = new Set(
    value.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()),
  );
  return ids.size > 0 ? ids : null;
}

function channelListOf(guild) {
  const channels = guild?.channels;
  if (Array.isArray(channels)) return channels;
  const source = channels?.cache ?? channels;
  if (source && typeof source.values === 'function') return [...source.values()];
  return [];
}

function collectionListOf(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value.values === 'function') return [...value.values()];
  return [];
}

const channelPosition = (channel) => {
  if (Number.isFinite(channel?.rawPosition)) return channel.rawPosition;
  if (Number.isFinite(channel?.position)) return channel.position;
  return 0;
};

function listScanChannels(guild, { channelIds, includeThreads }) {
  return channelListOf(guild)
    .filter((channel) => {
      if (!channel || typeof channel !== 'object' || !channel.id) return false;
      if (channelIds && !channelIds.has(String(channel.id))) return false;
      if (TEXT_CHANNEL_TYPES.has(channel.type)) return true;
      const thread = THREAD_TYPES.has(channel.type) || (typeof channel.isThread === 'function' && channel.isThread());
      if (!thread) {
        return channel.type === undefined && typeof channel.isTextBased === 'function' && channel.isTextBased();
      }
      // Threads are only scanned when asked for, or when picked by ID on purpose.
      return includeThreads || Boolean(channelIds);
    })
    .sort((a, b) => channelPosition(a) - channelPosition(b) || text(a.name).localeCompare(text(b.name)));
}

function canReadChannel(channel, me) {
  if (!channel) return false;
  if (typeof channel.isTextBased === 'function' && !channel.isTextBased()) return false;
  if (channel.viewable === false) return false;
  if (!me || typeof channel.permissionsFor !== 'function') return true;
  const permissions = channel.permissionsFor(me);
  if (!permissions) return false;
  if (typeof permissions.has !== 'function') return true;
  return permissions.has(P.ViewChannel) && permissions.has(P.ReadMessageHistory);
}

function sleep(ms, signal) {
  const delay = Number(ms);
  if (!Number.isFinite(delay) || delay <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, delay);
    signal?.addEventListener?.('abort', finish, { once: true });
  });
}

// How long Discord wants us to wait, in ms, or null when the error is not a rate limit.
function rateLimitDelay(error) {
  if (!error || typeof error !== 'object') return null;
  const rawSeconds = error.rawError?.retry_after;
  if (Number.isFinite(rawSeconds)) return Math.max(0, rawSeconds * 1000);
  const retryAfter = error.retryAfter;
  if (Number.isFinite(retryAfter)) return Math.max(0, retryAfter < 100 ? retryAfter * 1000 : retryAfter);
  if (error.status === 429 || error.httpStatus === 429) return 1_000;
  return null;
}

// Runs one Discord request. A rate limit is waited out (at most 5s) and retried once; anything else
// is reported back so the scan can skip that channel and carry on.
async function attemptWithRateLimitRetry(run, { signal, warnings, subject }) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) return { ok: false, aborted: true };
    try {
      return { ok: true, value: await run() };
    } catch (error) {
      if (signal?.aborted) return { ok: false, aborted: true };
      const delay = rateLimitDelay(error);
      if (delay === null) return { ok: false, error };
      if (attempt === 1) return { ok: false, error, rateLimited: true };
      const wait = Math.min(Math.max(delay, 250), MAX_BACKOFF_MS);
      warnings.push(
        `Discord rate limited ${subject}. I waited ${Math.max(1, Math.round(wait / 1000))}s and tried once more.`,
      );
      await sleep(wait, signal);
    }
  }
  return { ok: false, error: new Error('Rate limit retry finished without a result.') };
}

function readFailureWarning(subject, outcome) {
  if (outcome.rateLimited) {
    return `Discord is still rate limiting ${subject}, so the scan skipped it. Try again in a minute.`;
  }
  const code = outcome.error?.code;
  if (code === 50001 || code === 50013) return `I can't read the messages in ${subject}.`;
  if (code === 10003) return `${subject} no longer exists.`;
  return `Couldn't read ${subject}.`;
}

async function fetchGuildWebhooks(guild, { me, signal, warnings }) {
  if (typeof guild.fetchWebhooks !== 'function') return [];
  const permissions = me?.permissions;
  if (permissions && typeof permissions.has === 'function' && !permissions.has(P.ManageWebhooks)) return [];

  const outcome = await attemptWithRateLimitRetry(() => guild.fetchWebhooks(), {
    signal,
    warnings,
    subject: "this server's webhooks",
  });
  if (outcome.aborted) return [];
  if (!outcome.ok) {
    warnings.push("Couldn't read this server's webhooks, so messages posted by webhooks can't be edited here.");
    return [];
  }
  return collectionListOf(outcome.value);
}

function providedWebhooks(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value.values === 'function') return [...value.values()];
  return null;
}

async function editableWebhookIdsFor(guild, { provided, me, signal, warnings }) {
  const hooks = providedWebhooks(provided) ?? await fetchGuildWebhooks(guild, { me, signal, warnings });
  const ids = new Set();
  // Only a webhook whose token we hold (so Manage Webhooks or ownership) can edit its messages.
  for (const hook of hooks) {
    if (hook && hook.id && hook.token) ids.add(String(hook.id));
  }
  return ids;
}

// ---- Scan -----------------------------------------------------------------------------------

function displayNameOf(author, member) {
  const fromMember = text(member?.displayName);
  if (fromMember) return fromMember;
  return text(author?.globalName) || text(author?.displayName) || text(author?.username);
}

function avatarUrlOf(author, member) {
  for (const holder of [member, author]) {
    if (!holder || typeof holder !== 'object') continue;
    for (const key of ['displayAvatarURL', 'avatarURL', 'avatarUrl']) {
      const value = holder[key];
      if (typeof value === 'function') {
        try {
          const url = value.call(holder, { size: 64, extension: 'png' });
          if (typeof url === 'string' && url) return url;
        } catch {
          // Try the next candidate.
        }
      } else if (typeof value === 'string' && value) {
        return value;
      }
    }
  }
  return null;
}

function buildScannedItem({ guild, channel, message, botId, editableWebhookIds }) {
  const author = message.author && typeof message.author === 'object' ? message.author : {};
  const member = message.member && typeof message.member === 'object' ? message.member : null;
  const webhookId = message.webhookId ? String(message.webhookId) : null;
  const payload = discordMessageToPayload(message);
  const displayName = displayNameOf(author, member);
  const editableByBot = Boolean(botId && !webhookId && String(author.id ?? '') === botId);
  const editableByWebhook = Boolean(webhookId && editableWebhookIds.has(webhookId));

  return {
    id: `${channel.id}:${message.id}`,
    channelId: String(channel.id),
    channelName: text(channel.name),
    messageId: String(message.id),
    jumpUrl: `https://discord.com/channels/${guild.id}/${channel.id}/${message.id}`,
    author: {
      id: author.id ? String(author.id) : null,
      username: text(author.username) || displayName,
      displayName,
      avatarUrl: avatarUrlOf(author, member),
      bot: Boolean(author.bot),
      isWebhook: Boolean(webhookId),
      webhookId,
    },
    createdAt: toIso(message.createdAt) ?? toIso(message.createdTimestamp),
    editedAt: toIso(message.editedAt) ?? toIso(message.editedTimestamp),
    content: text(message.content),
    embedCount: payload.embeds.length,
    payload,
    editableByBot,
    editableByWebhook,
    editable: editableByBot || editableByWebhook,
    webhookId,
  };
}

// Reads the newest messages of every readable text channel and keeps the ones with embeds.
export async function scanGuildEmbeds(guild, options = {}) {
  if (!guild || typeof guild !== 'object' || !guild.id) {
    throw new UserError('That server is not available to the bot right now.');
  }

  const channelIds = normalizeChannelIds(options.channelIds);
  const limitPerChannel = clampNumber(options.limitPerChannel, 1, 100, DEFAULT_LIMIT_PER_CHANNEL);
  const maxTotal = clampNumber(options.maxTotal, 1, 500, DEFAULT_MAX_TOTAL);
  const delayMs = clampNumber(options.delayMs, 0, MAX_BACKOFF_MS, DEFAULT_DELAY_MS);
  const includeThreads = Boolean(options.includeThreads);
  const signal = options.signal ?? null;
  const me = guild.members?.me ?? null;
  const botId = guild.client?.user?.id ? String(guild.client.user.id) : me?.id ? String(me.id) : null;

  const warnings = [];
  const items = [];

  if (signal?.aborted) {
    warnings.push('The scan was stopped before it started.');
    return { scannedAt: Date.now(), totalScannedMessages: 0, scannedChannels: 0, skippedChannels: 0, warnings, items };
  }

  const channels = listScanChannels(guild, { channelIds, includeThreads });
  if (channels.length === 0) warnings.push('No text channels were found to scan.');

  const editableWebhookIds = await editableWebhookIdsFor(guild, { provided: options.webhooks, me, signal, warnings });
  if (signal?.aborted) {
    warnings.push('The scan was stopped before it finished.');
    return { scannedAt: Date.now(), totalScannedMessages: 0, scannedChannels: 0, skippedChannels: 0, warnings, items };
  }

  let totalScannedMessages = 0;
  let scannedChannels = 0;
  let skippedChannels = 0;
  let stopped = false;
  let reachedLimit = false;
  let requested = false;

  for (let index = 0; index < channels.length; index += 1) {
    if (signal?.aborted) {
      stopped = true;
      break;
    }
    if (totalScannedMessages >= maxTotal) {
      reachedLimit = true;
      break;
    }

    const channel = channels[index];
    if (!canReadChannel(channel, me)) {
      skippedChannels += 1;
      continue;
    }
    if (typeof channel.messages?.fetch !== 'function') {
      skippedChannels += 1;
      continue;
    }

    if (requested && delayMs > 0) {
      await sleep(delayMs, signal);
      if (signal?.aborted) {
        stopped = true;
        break;
      }
    }
    requested = true;

    const subject = `#${text(channel.name) || 'channel'}`;
    const limit = Math.min(limitPerChannel, maxTotal - totalScannedMessages);
    const outcome = await attemptWithRateLimitRetry(() => channel.messages.fetch({ limit }), {
      signal,
      warnings,
      subject,
    });

    if (outcome.aborted) {
      stopped = true;
      break;
    }
    if (!outcome.ok) {
      skippedChannels += 1;
      warnings.push(readFailureWarning(subject, outcome));
      continue;
    }

    scannedChannels += 1;
    for (const message of collectionListOf(outcome.value)) {
      if (signal?.aborted) {
        stopped = true;
        break;
      }
      totalScannedMessages += 1;
      if (!Array.isArray(message?.embeds) || message.embeds.length === 0) continue;
      items.push(buildScannedItem({ guild, channel, message, botId, editableWebhookIds }));
    }
    if (stopped) break;
  }

  if (stopped) warnings.push('The scan was stopped before it finished.');
  else if (reachedLimit) {
    warnings.push(`The scan stopped after ${maxTotal} messages. Pick fewer channels to cover the rest.`);
  }

  const scan = {
    scannedAt: Date.now(),
    totalScannedMessages,
    scannedChannels,
    skippedChannels,
    warnings,
    items,
  };
  if (!stopped) cacheScan(guild.id, scan);
  return scan;
}

// ---- Cache ----------------------------------------------------------------------------------

function cacheScan(guildId, scan) {
  scans.set(String(guildId), { scan, expiresAt: Date.now() + CACHE_TTL_MS });
  if (scans.size > MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [id, entry] of scans) {
      if (entry.expiresAt <= now) scans.delete(id);
    }
  }
  return scan;
}

export function getCachedScan(guildId) {
  const key = String(guildId);
  const entry = scans.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    scans.delete(key);
    return null;
  }
  return entry.scan;
}

export function clearCachedScan(guildId) {
  return scans.delete(String(guildId));
}

export function findScannedMessage(guildId, channelId, messageId) {
  const scan = getCachedScan(guildId);
  if (!scan) return null;
  const message = String(messageId ?? '');
  if (!message) return null;
  const channel = String(channelId ?? '');
  return scan.items.find((item) => (
    item.messageId === message && (channel === '' || item.channelId === channel)
  )) ?? null;
}

// ---- Filtering and sorting ------------------------------------------------------------------

function searchText(item) {
  const parts = [
    item.messageId,
    item.channelName,
    item.author?.username,
    item.author?.displayName,
    item.content,
  ];
  const embeds = Array.isArray(item.payload?.embeds) ? item.payload.embeds : [];
  for (const embed of embeds) {
    if (!embed || typeof embed !== 'object') continue;
    parts.push(embed.title, embed.description, embed.authorName, embed.footerText);
    if (Array.isArray(embed.fields)) {
      for (const field of embed.fields) {
        if (!field || typeof field !== 'object') continue;
        parts.push(field.name, field.value);
      }
    }
  }
  return parts.filter((part) => typeof part === 'string' && part).join('\n').toLowerCase();
}

const createdTime = (item) => {
  const time = Date.parse(item?.createdAt ?? '');
  return Number.isFinite(time) ? time : 0;
};

const snowflakeSort = (a, b) => String(b?.messageId ?? '').localeCompare(String(a?.messageId ?? ''));

function sortItems(list, sort) {
  const sorted = list.slice();
  switch (sort) {
    case 'oldest':
      sorted.sort((a, b) => createdTime(a) - createdTime(b));
      break;
    case 'channel':
      sorted.sort((a, b) => (
        text(a.channelName).localeCompare(text(b.channelName))
        || createdTime(b) - createdTime(a)
        || snowflakeSort(a, b)
      ));
      break;
    case 'embeds':
      sorted.sort((a, b) => (
        (b.embedCount ?? 0) - (a.embedCount ?? 0)
        || createdTime(b) - createdTime(a)
        || snowflakeSort(a, b)
      ));
      break;
    case 'newest':
    default:
      sorted.sort((a, b) => createdTime(b) - createdTime(a) || snowflakeSort(a, b));
  }
  return sorted;
}

export function filterAndSortScannedEmbeds(items, {
  q = '',
  channelId = '',
  authorType = 'all',
  editableOnly = false,
  sort = 'newest',
} = {}) {
  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : [];
  const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
  const channel = typeof channelId === 'string' ? channelId.trim() : '';
  const type = typeof authorType === 'string' ? authorType.toLowerCase() : 'all';
  const sortKey = typeof sort === 'string' ? sort.toLowerCase() : 'newest';

  const filtered = list.filter((item) => {
    if (channel && String(item.channelId ?? '') !== channel) return false;
    if (editableOnly && !item.editable) return false;

    const isWebhook = Boolean(item.author?.isWebhook);
    const isBot = Boolean(item.author?.bot);
    if (type === 'webhook' && !isWebhook) return false;
    if (type === 'bot' && (!isBot || isWebhook)) return false;
    if (type === 'user' && isBot) return false;

    if (needle && !searchText(item).includes(needle)) return false;
    return true;
  });

  return sortItems(filtered, sortKey);
}
