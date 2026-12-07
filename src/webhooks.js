// Webhook management: list, create, edit, delete and send through this server's own webhooks.
//
// SECURITY: a webhook's token is a permanent "post in this channel" pass, and the webhook URL holds
// that token. Anyone who sees it can send as the webhook forever. So no function in this file ever
// returns, logs or puts in an error message the token or the URL of a webhook. Every object handed
// back is built from scratch by sanitizeWebhook(), and webhooks are only ever looked up through
// guild.fetchWebhooks() - never from a URL or token a caller supplies.
import { ChannelType, DiscordAPIError, PermissionFlagsBits as P } from 'discord.js';
import { buildDiscordMultiMessage, validateMultiEmbedPayload } from './embed-payload.js';
import { ID_RE, UserError } from './util.js';

const MAX_NAME = 80;
const MAX_URL = 2048;
const MAX_AVATAR_DATA = 1_500_000; // 1.5 MB of data URI text.
const AVATAR_DATA_RE = /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/]+={0,2}$/i;
const AVATAR_HASH_RE = /^[a-z0-9_]+$/i;
const RESERVED_NAME_RE = /discord|clyde/i;
const WEBHOOK_CHANNEL_TYPES = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
const MAX_WEBHOOKS_PER_CHANNEL = 15;

// ---- Safe metadata ------------------------------------------------------------------------

function avatarFrom(webhook) {
  if (typeof webhook.avatarURL === 'function') {
    try {
      const url = webhook.avatarURL({ size: 128 });
      if (typeof url === 'string' && url) return url;
    } catch {
      // fall through to the CDN path below
    }
  }
  if (typeof webhook.avatar === 'string' && AVATAR_HASH_RE.test(webhook.avatar) && webhook.id) {
    return `https://cdn.discordapp.com/avatars/${webhook.id}/${webhook.avatar}.png?size=128`;
  }
  return null;
}

function ownerNameFrom(webhook, guild) {
  const ownerId = webhook.ownerId ?? webhook.owner?.id ?? null;
  if (!ownerId) return null;
  const member = guild?.members?.cache?.get?.(ownerId) ?? null;
  if (member) return member.displayName ?? member.user?.username ?? null;
  const owner = webhook.owner ?? null;
  if (owner?.user?.username) return owner.user.username;
  if (typeof owner?.username === 'string') return owner.username;
  if (typeof owner?.displayName === 'string') return owner.displayName;
  return null;
}

// The only shape a webhook may leave this module in. Built key by key on purpose: whatever else the
// Discord object carries (token, url) can never ride along.
export function sanitizeWebhook(webhook, guild = null) {
  if (!webhook || typeof webhook !== 'object') {
    throw new UserError('That webhook could not be read. Refresh the list and try again.');
  }

  const botId = guild?.client?.user?.id ?? guild?.members?.me?.id ?? null;
  const channelId = webhook.channelId ?? webhook.channel?.id ?? null;
  const channel = (channelId ? guild?.channels?.cache?.get?.(channelId) : null) ?? webhook.channel ?? null;
  const applicationId = webhook.applicationId ?? webhook.application?.id ?? null;
  const hasToken = Boolean(webhook.token);

  const safe = {
    id: String(webhook.id ?? ''),
    name: String(webhook.name ?? ''),
    channelId: channelId ? String(channelId) : null,
    channelName: typeof channel?.name === 'string' ? channel.name : null,
    avatarUrl: avatarFrom(webhook),
    ownerId: webhook.ownerId ? String(webhook.ownerId) : webhook.owner?.id ? String(webhook.owner.id) : null,
    ownerName: ownerNameFrom(webhook, guild),
    applicationId: applicationId ? String(applicationId) : null,
    type: Number.isInteger(webhook.type) ? webhook.type : null,
    isBotOwned: Boolean(botId && applicationId && String(applicationId) === String(botId)),
    hasToken,
    manageable: hasToken,
  };

  // Belt and braces: a future edit above can never leak these two.
  delete safe.token;
  delete safe.url;
  return safe;
}

// ---- Permissions --------------------------------------------------------------------------

// Throws a plain UserError when the bot may not manage webhooks, in the server or in `channel`.
export function ensureWebhookPerm(guild, channel = null) {
  const me = guild?.members?.me ?? null;
  if (!me?.permissions?.has?.(P.ManageWebhooks)) {
    throw new UserError(
      'I need the Manage Webhooks permission to do that. Give it to my role in Server Settings › Roles.',
    );
  }
  if (!channel) return;

  const perms = channel.permissionsFor?.(me) ?? null;
  if (!perms) return;
  if (!perms.has(P.ViewChannel)) {
    throw new UserError(`I can't see #${channel.name}. Check my View Channel permission there.`);
  }
  if (!perms.has(P.ManageWebhooks)) {
    throw new UserError(`I need the Manage Webhooks permission in #${channel.name}. Check my permissions there.`);
  }
}

// ---- Lookup helpers -----------------------------------------------------------------------

function discordError(error, map) {
  if (error instanceof DiscordAPIError && map[error.code] !== undefined) return new UserError(map[error.code]);
  return error;
}

function missingPermsMessage() {
  return 'I need the Manage Webhooks permission to do that. Give it to my role in Server Settings › Roles.';
}

async function fetchGuildWebhookList(guild) {
  try {
    return await guild.fetchWebhooks();
  } catch (error) {
    throw discordError(error, { 50013: missingPermsMessage(), 50001: 'I can no longer see this server.' });
  }
}

function valuesOf(collection) {
  if (!collection) return [];
  if (typeof collection.values === 'function') return [...collection.values()];
  return Array.isArray(collection) ? [...collection] : [];
}

function pickWebhook(collection, webhookId) {
  if (!collection) return null;
  if (typeof collection.get === 'function') {
    const found = collection.get(webhookId);
    if (found) return found;
  }
  return valuesOf(collection).find((webhook) => String(webhook?.id) === String(webhookId)) ?? null;
}

// Only webhooks that Discord says belong to this server are ever considered.
async function findGuildWebhook(guild, webhookId) {
  const collection = await fetchGuildWebhookList(guild);
  const webhook = pickWebhook(collection, webhookId);
  if (!webhook) throw new UserError('That webhook was not found in this server.');
  return webhook;
}

function requireWebhookId(webhookId, missing = 'Pick a webhook first.') {
  const id = typeof webhookId === 'string' ? webhookId.trim() : '';
  if (!ID_RE.test(id)) throw new UserError(missing);
  return id;
}

function isWebhookChannel(channel) {
  if (!channel) return false;
  if (WEBHOOK_CHANNEL_TYPES.has(channel.type)) return true;
  // Threads are text based but cannot hold their own webhooks.
  if (typeof channel.isThread === 'function' && channel.isThread()) return false;
  return Boolean(channel.isTextBased?.() && typeof channel.createWebhook === 'function');
}

async function fetchWebhookChannel(
  guild,
  channelId,
  missing = 'Webhooks need a text or announcement channel. Pick another one.',
) {
  const id = typeof channelId === 'string' ? channelId.trim() : '';
  let channel = ID_RE.test(id) ? guild?.channels?.cache?.get?.(id) ?? null : null;
  if (!channel && ID_RE.test(id)) {
    try {
      channel = await guild.channels.fetch(id);
    } catch {
      channel = null;
    }
  }
  if (!isWebhookChannel(channel)) throw new UserError(missing);
  return channel;
}

// ---- Validation ---------------------------------------------------------------------------

function cleanWebhookName(value, { label = 'Webhook name', reservedHint = 'Pick another name.' } = {}) {
  if (typeof value !== 'string') throw new UserError(`${label} must be text.`);
  const name = value.trim();
  if (name.length === 0) throw new UserError(`${label} cannot be empty.`);
  if (name.length > MAX_NAME) throw new UserError(`${label} must be ${MAX_NAME} characters or fewer.`);
  if (RESERVED_NAME_RE.test(name)) {
    throw new UserError(`${label} cannot contain "discord" or "clyde". ${reservedHint}`);
  }
  return name.slice(0, MAX_NAME);
}

function cleanAvatarLink(value) {
  if (typeof value !== 'string') {
    throw new UserError('The avatar must be a link starting with http:// or https://.');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_URL || /[\s<>"]/.test(trimmed)) {
    throw new UserError('The avatar must be a valid link starting with http:// or https://.');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UserError('The avatar must be a valid link starting with http:// or https://.');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new UserError('The avatar must start with http:// or https://.');
  }
  return trimmed;
}

function cleanAvatarData(value) {
  if (value.length > MAX_AVATAR_DATA) {
    throw new UserError('That avatar image is too big. Use an image smaller than 1.5 MB.');
  }
  if (!AVATAR_DATA_RE.test(value)) {
    throw new UserError('That image could not be read. Use a PNG, JPEG, WebP or GIF, or paste a link instead.');
  }
  return value;
}

function cleanAvatarValue(value, { allowData = true } = {}) {
  if (typeof value !== 'string') {
    throw new UserError('The avatar must be a link starting with http:// or https://.');
  }
  const trimmed = value.trim();
  if (trimmed.toLowerCase().startsWith('data:')) {
    if (!allowData) throw new UserError('The avatar must be a link starting with http:// or https://.');
    return cleanAvatarData(trimmed);
  }
  return cleanAvatarLink(trimmed);
}

function serverIcon(guild) {
  try {
    return guild?.iconURL?.({ extension: 'png', size: 256 }) ?? null;
  } catch {
    return null;
  }
}

// ---- Avatar input -------------------------------------------------------------------------

// What to pass as the avatar: null clears it, a string sets it, undefined leaves it alone.
export function resolveAvatarInput(guild, { avatarUrl, useServerProfile, clearAvatar } = {}) {
  if (clearAvatar) return null;
  if (useServerProfile) return serverIcon(guild);
  if (avatarUrl === null || avatarUrl === undefined) return undefined;
  if (typeof avatarUrl !== 'string') {
    throw new UserError('The avatar must be a link starting with http:// or https://.');
  }
  if (avatarUrl.trim() === '') return undefined;
  return cleanAvatarValue(avatarUrl);
}

// ---- Listing ------------------------------------------------------------------------------

export async function listGuildWebhooks(guild) {
  ensureWebhookPerm(guild);
  const collection = await fetchGuildWebhookList(guild);
  const list = valuesOf(collection).map((webhook) => sanitizeWebhook(webhook, guild));
  list.sort(
    (a, b) =>
      String(a.channelName ?? '').localeCompare(String(b.channelName ?? ''), 'en') ||
      String(a.name ?? '').localeCompare(String(b.name ?? ''), 'en'),
  );
  return list;
}

// ---- Create -------------------------------------------------------------------------------

export async function createGuildWebhook(
  guild,
  { channelId, name, avatarUrl, useServerProfile = false, reason } = {},
) {
  const channel = await fetchWebhookChannel(
    guild,
    channelId,
    'Pick a text or announcement channel to create the webhook in.',
  );
  ensureWebhookPerm(guild, channel);

  const requestedName = typeof name === 'string' ? name.trim() : '';
  let finalName;
  if (useServerProfile) {
    finalName = cleanWebhookName(guild.name, {
      label: "This server's name",
      reservedHint: 'Type a webhook name instead.',
    });
  } else {
    if (!requestedName) throw new UserError('Give the webhook a name.');
    finalName = cleanWebhookName(requestedName);
  }

  const avatar = resolveAvatarInput(guild, { avatarUrl, useServerProfile });
  const options = { name: finalName };
  if (typeof avatar === 'string') options.avatar = avatar;
  if (typeof reason === 'string' && reason.trim()) options.reason = reason.trim().slice(0, 512);

  const channelFull = `#${channel.name} already has ${MAX_WEBHOOKS_PER_CHANNEL} webhooks, Discord's limit.`;

  let created;
  try {
    created = await channel.createWebhook(options);
  } catch (error) {
    throw discordError(error, {
      50013: `I need the Manage Webhooks permission in #${channel.name} to create a webhook.`,
      30007: `${channelFull} Delete one there first.`,
      50035: 'Discord rejected that webhook name or avatar image. Try a shorter name or another image.',
    });
  }

  return sanitizeWebhook(created, guild);
}

// ---- Edit ---------------------------------------------------------------------------------

export async function editGuildWebhook(
  guild,
  webhookId,
  { name, channelId, avatarUrl, useServerProfile = false, clearAvatar = false, reason } = {},
) {
  const id = requireWebhookId(webhookId, 'Pick a webhook to edit.');
  ensureWebhookPerm(guild);
  const webhook = await findGuildWebhook(guild, id);

  const patch = {};

  if (name !== undefined && name !== null) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new UserError('The webhook name cannot be empty.');
    patch.name = cleanWebhookName(trimmed);
  } else if (useServerProfile) {
    patch.name = cleanWebhookName(guild.name, {
      label: "This server's name",
      reservedHint: 'Type a webhook name instead.',
    });
  }

  if (channelId !== undefined && channelId !== null && String(channelId).trim() !== '') {
    const channel = await fetchWebhookChannel(
      guild,
      channelId,
      'Pick a text or announcement channel to move the webhook to.',
    );
    ensureWebhookPerm(guild, channel);
    if (channel.id !== webhook.channelId) patch.channel = channel.id;
  }

  const avatar = resolveAvatarInput(guild, { avatarUrl, useServerProfile, clearAvatar });
  if (avatar === null) patch.avatar = null;
  else if (typeof avatar === 'string') patch.avatar = avatar;

  if (Object.keys(patch).length === 0) {
    throw new UserError('Change the name, channel or avatar first.');
  }
  if (typeof reason === 'string' && reason.trim()) patch.reason = reason.trim().slice(0, 512);

  let updated;
  try {
    updated = await webhook.edit(patch);
  } catch (error) {
    throw discordError(error, {
      50013: 'I need the Manage Webhooks permission to update that webhook.',
      30007: `That channel already has the maximum of ${MAX_WEBHOOKS_PER_CHANNEL} webhooks. Pick another channel.`,
      50035: 'Discord rejected that webhook name or avatar image. Try a shorter name or another image.',
      10015: 'That webhook was not found in this server. It may have been deleted.',
    });
  }

  return sanitizeWebhook(updated ?? webhook, guild);
}

// ---- Delete -------------------------------------------------------------------------------

export async function deleteGuildWebhook(guild, webhookId, reason) {
  const id = requireWebhookId(webhookId, 'Pick a webhook to delete.');
  ensureWebhookPerm(guild);
  const webhook = await findGuildWebhook(guild, id);

  const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 512) : undefined;
  try {
    await webhook.delete(cleanReason);
  } catch (error) {
    throw discordError(error, {
      50013: 'I need the Manage Webhooks permission to delete that webhook.',
      10015: 'That webhook was already deleted.',
    });
  }

  return {
    deleted: true,
    id: String(webhook.id ?? id),
    name: String(webhook.name ?? ''),
    channelId: webhook.channelId ? String(webhook.channelId) : null,
  };
}

// ---- Sending ------------------------------------------------------------------------------

// Throws when the webhook cannot be posted through: only webhooks with a token can.
function requireSendable(webhook) {
  if (!webhook?.token) {
    throw new UserError(
      'Discord does not let bots post through that kind of webhook. Create a normal webhook instead.',
    );
  }
}

function botCanUseComponents(guild, webhook) {
  const botId = guild?.client?.user?.id ?? guild?.members?.me?.id ?? null;
  return Boolean(botId && webhook.applicationId && String(webhook.applicationId) === String(botId));
}

function buildForWebhook(guild, payload, allowInteractiveComponents) {
  const cleanPayload = validateMultiEmbedPayload(payload);
  const messagePayload = buildDiscordMultiMessage(guild.id, payload, { isWebhook: true, allowInteractiveComponents });
  return { cleanPayload, messagePayload };
}

function sendErrorMap() {
  return {
    50013: "I can't post in that channel. Check my permissions there.",
    50027: 'That webhook no longer works. Delete it and create a new one.',
    50035: 'Discord rejected the message. Check image URLs, link URLs, and field lengths.',
    10015: 'That webhook no longer exists. It may have been deleted.',
    404: 'That webhook no longer exists. It may have been deleted.',
  };
}

export async function sendViaWebhook(
  guild,
  webhookId,
  payload,
  { username, avatarUrl, useServerProfile = false, label = '' } = {},
) {
  const id = requireWebhookId(webhookId, 'Pick a webhook to send through.');
  const webhook = await findGuildWebhook(guild, id);
  requireSendable(webhook);

  const allowInteractiveComponents = botCanUseComponents(guild, webhook);
  const { cleanPayload, messagePayload } = buildForWebhook(guild, payload, allowInteractiveComponents);

  let finalUsername;
  if (useServerProfile) {
    finalUsername = cleanWebhookName(guild.name, {
      label: "This server's name",
      reservedHint: 'Type a name instead.',
    });
  } else if (username !== undefined && username !== null && String(username).trim() !== '') {
    finalUsername = cleanWebhookName(username, { label: 'The webhook name shown on the message' });
  }

  const finalAvatar = useServerProfile
    ? serverIcon(guild) ?? undefined
    : avatarUrl !== undefined && avatarUrl !== null && String(avatarUrl).trim() !== ''
      ? cleanAvatarValue(avatarUrl, { allowData: false })
      : undefined;

  const options = { ...messagePayload };
  if (finalUsername) options.username = finalUsername;
  if (finalAvatar) options.avatarURL = finalAvatar;

  let sent;
  try {
    sent = await webhook.send(options);
  } catch (error) {
    throw discordError(error, sendErrorMap());
  }

  return {
    channelId: String(sent?.channelId ?? webhook.channelId ?? '') || null,
    messageId: sent?.id ? String(sent.id) : null,
    webhookId: String(webhook.id),
    webhookName: String(webhook.name ?? ''),
    label: String(label ?? '').trim().slice(0, 100),
    payload: cleanPayload,
    sentAt: Date.now(),
  };
}

// ---- Editing a sent webhook message -------------------------------------------------------

export async function editViaWebhook(guild, webhookId, messageId, payload) {
  const id = requireWebhookId(webhookId, 'Pick a webhook message to update.');
  const targetMessageId = typeof messageId === 'string' ? messageId.trim() : '';
  if (!ID_RE.test(targetMessageId)) throw new UserError('Pick a message to update.');

  const webhook = await findGuildWebhook(guild, id);
  requireSendable(webhook);

  const allowInteractiveComponents = botCanUseComponents(guild, webhook);
  const { cleanPayload, messagePayload } = buildForWebhook(guild, payload, allowInteractiveComponents);

  let edited;
  try {
    edited = await webhook.editMessage(targetMessageId, messagePayload);
  } catch (error) {
    throw discordError(error, {
      10008: 'That message was deleted, so there is nothing left to update.',
      50005: 'That message was not sent by this webhook, so I cannot update it.',
      50013: "I can't update that message. Check my permissions in its channel.",
      50027: 'That webhook no longer works. Delete it and create a new one.',
      50035: 'Discord rejected the message. Check image URLs, link URLs, and field lengths.',
    });
  }

  return {
    channelId: String(edited?.channelId ?? webhook.channelId ?? '') || null,
    messageId: edited?.id ? String(edited.id) : targetMessageId,
    webhookId: String(webhook.id),
    payload: cleanPayload,
    sentAt: Date.now(),
  };
}
