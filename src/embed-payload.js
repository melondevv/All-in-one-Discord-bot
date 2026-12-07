// Multi-embed message engine: payload validation, Discord message construction, and starter presets.
// A payload is { content, embeds, buttons }. The old single-embed shape { content, embed, buttons } is
// still accepted everywhere, so existing templates and stored messages keep working unchanged.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import { theme } from './theme.js';
import { UserError } from './util.js';

export const MAX_EMBEDS = 10;
export const MAX_EMBED_CHARS = 6000;
export const MAX_FIELDS = 25;
export const MAX_BUTTONS_PER_ROW = 5;
export const MAX_ACTION_ROWS = 5;
export const MAX_BUTTONS = 25;
export const BUTTON_STYLES = ['primary', 'secondary', 'success', 'danger', 'link'];

const HEX_RE = /^#[0-9a-f]{6}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
// Same shape the settings schema accepts for custom emojis.
const CUSTOM_EMOJI_RE = /^<a?:\w{2,32}:\d{17,20}>$/;
const CUSTOM_ID_RE = /^[\w:.-]{1,100}$/;

const STYLE_MAP = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
  link: ButtonStyle.Link,
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Strings out of stored JSON, without throwing on nulls, numbers or objects.
const text = (value) => (typeof value === 'string' ? value : '');

function cleanString(value, label, { max, required = false } = {}) {
  if (value === null || value === undefined) {
    if (required) throw new UserError(`${label} cannot be empty.`);
    return '';
  }
  if (typeof value !== 'string') throw new UserError(`${label} must be text.`);
  if (required && value.trim().length === 0) throw new UserError(`${label} cannot be empty.`);
  if (max !== undefined && value.length > max) throw new UserError(`${label} must be ${max} characters or fewer.`);
  return value;
}

function cleanUrl(value, label, { required = false } = {}) {
  if (value === null || value === undefined || value === '') {
    if (required) throw new UserError(`${label} must be a link starting with http:// or https://.`);
    return '';
  }
  if (typeof value !== 'string') throw new UserError(`${label} must be a link starting with http:// or https://.`);
  const trimmed = value.trim();
  if (trimmed === '') {
    if (required) throw new UserError(`${label} must be a link starting with http:// or https://.`);
    return '';
  }
  if (trimmed.length > 2048 || /[\s<>"]/.test(trimmed)) {
    throw new UserError(`${label} must be a valid link starting with http:// or https://.`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UserError(`${label} must be a valid link starting with http:// or https://.`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new UserError(`${label} must start with http:// or https://.`);
  }
  return trimmed;
}

function cleanColor(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !HEX_RE.test(value.trim())) {
    throw new UserError('Embed color must be a hex color like #8fd14f.');
  }
  return value.trim().toLowerCase();
}

// false, true, or an ISO date string such as 2026-01-31T18:00:00Z.
function cleanTimestamp(value, label) {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return false;
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (ISO_DATE_RE.test(trimmed) && Number.isFinite(Date.parse(trimmed))) return trimmed;
  }
  throw new UserError(`${label} must be on or off, or an ISO date like 2026-01-31T18:00:00Z.`);
}

function cleanEmoji(value, label) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') throw new UserError(`${label} must be one emoji.`);
  const trimmed = value.trim();
  if (trimmed === '' || CUSTOM_EMOJI_RE.test(trimmed)) return trimmed;
  if (trimmed.length > 32 || /[\s<>@]/.test(trimmed)) {
    throw new UserError(`${label} must be a unicode emoji or a custom emoji like <:name:123456789012345678>.`);
  }
  return trimmed;
}

function cleanCustomId(value, label) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') throw new UserError(`${label} must be text.`);
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (!CUSTOM_ID_RE.test(trimmed)) {
    throw new UserError(`${label} can use letters, numbers, - _ . and : only, up to 100 characters.`);
  }
  return trimmed;
}

function cleanBoolean(value, label) {
  if (value === null || value === undefined) return false;
  if (typeof value !== 'boolean') throw new UserError(`${label} must be on or off.`);
  return value;
}

export function emptySingleEmbed() {
  return {
    title: '',
    url: '',
    description: '',
    color: null,
    authorName: '',
    authorUrl: '',
    authorIcon: '',
    footerText: '',
    footerIcon: '',
    thumbnail: '',
    image: '',
    timestamp: false,
    fields: [],
  };
}

export function emptyMultiPayload() {
  return { content: '', embeds: [emptySingleEmbed()], buttons: [] };
}

// Discord counts embed text as title + description + author name + footer text + every field name and value.
export function countEmbedChars(embed) {
  const e = isObject(embed) ? embed : {};
  const fields = Array.isArray(e.fields) ? e.fields : [];
  return (
    text(e.title).length +
    text(e.description).length +
    text(e.authorName).length +
    text(e.footerText).length +
    fields.reduce((sum, field) => sum + text(field?.name).length + text(field?.value).length, 0)
  );
}

export function countTotalEmbedChars(embeds) {
  if (!Array.isArray(embeds)) return 0;
  return embeds.reduce((sum, embed) => sum + countEmbedChars(embed), 0);
}

export function hasAnyEmbedVisual(e) {
  if (!isObject(e)) return false;
  const fields = Array.isArray(e.fields) ? e.fields : [];
  return Boolean(
    text(e.title).trim() ||
    text(e.description).trim() ||
    fields.length > 0 ||
    text(e.image) ||
    text(e.thumbnail) ||
    text(e.authorName).trim() ||
    text(e.footerText).trim(),
  );
}

// ---- Load (never throws) ---------------------------------------------------------------------

function normalizeEmbedValue(value) {
  const raw = isObject(value) ? value : {};
  const fields = Array.isArray(raw.fields) ? raw.fields : [];
  return {
    title: text(raw.title),
    url: text(raw.url),
    description: text(raw.description),
    color: typeof raw.color === 'string' && raw.color.trim() ? raw.color.trim() : null,
    authorName: text(raw.authorName),
    authorUrl: text(raw.authorUrl),
    authorIcon: text(raw.authorIcon),
    footerText: text(raw.footerText),
    footerIcon: text(raw.footerIcon),
    thumbnail: text(raw.thumbnail),
    image: text(raw.image),
    timestamp: normalizeTimestamp(raw.timestamp),
    fields: fields
      .filter(isObject)
      .map((field) => ({
        name: text(field.name),
        value: text(field.value),
        inline: Boolean(field.inline),
      })),
  };
}

function normalizeTimestamp(value) {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return false;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === 'true') return true;
    if (trimmed === 'false' || trimmed === '') return false;
    if (ISO_DATE_RE.test(trimmed) && Number.isFinite(Date.parse(trimmed))) return trimmed;
  }
  return false;
}

function normalizeButtonValue(raw, index) {
  if (!isObject(raw)) return null;
  const url = text(raw.url);
  const style = BUTTON_STYLES.includes(raw.style) ? raw.style : url ? 'link' : 'secondary';
  const row = Number.isInteger(raw.row) && raw.row >= 0 && raw.row < MAX_ACTION_ROWS
    ? raw.row
    : Math.min(MAX_ACTION_ROWS - 1, Math.floor(index / MAX_BUTTONS_PER_ROW));
  return {
    label: text(raw.label),
    style,
    url: style === 'link' ? url : '',
    customId: style === 'link' ? '' : text(raw.customId),
    emoji: text(raw.emoji),
    disabled: Boolean(raw.disabled),
    row,
  };
}

// Reads a stored or half-edited payload without complaining: missing fields become blanks.
// Accepts both the legacy single-embed shape and the multi-embed shape.
export function normalizeMultiPayload(raw) {
  const input = isObject(raw) ? raw : {};
  const listed = Array.isArray(input.embeds) ? input.embeds.map(normalizeEmbedValue) : [];
  const embeds = listed.length > 0
    ? listed
    : isObject(input.embed)
      ? [normalizeEmbedValue(input.embed)]
      : listed;
  const buttons = Array.isArray(input.buttons)
    ? input.buttons.map(normalizeButtonValue).filter(Boolean)
    : [];
  return {
    content: text(input.content),
    embeds: embeds.length > 0 ? embeds : [emptySingleEmbed()],
    buttons,
  };
}

// ---- Validate (strict) -----------------------------------------------------------------------

function validateEmbedValue(rawEmbed, label, single) {
  if (!isObject(rawEmbed)) throw new UserError('Embed data must be an object.');

  const fieldBase = (index) => (single ? `Field ${index}` : `${label} field ${index}`);

  const rawFields = rawEmbed.fields;
  let fields = [];
  if (rawFields !== undefined && rawFields !== null) {
    if (!Array.isArray(rawFields)) throw new UserError(`${label} fields must be a list.`);
    if (rawFields.length > MAX_FIELDS) {
      throw new UserError(`An embed can have at most ${MAX_FIELDS} fields.`);
    }
    fields = rawFields.map((field, index) => {
      if (!isObject(field)) throw new UserError(`${fieldBase(index + 1)} must be an object.`);
      return {
        name: cleanString(field.name, `${fieldBase(index + 1)} name`, { max: 256, required: true }),
        value: cleanString(field.value, `${fieldBase(index + 1)} value`, { max: 1024, required: true }),
        inline: cleanBoolean(field.inline, `${fieldBase(index + 1)} inline`),
      };
    });
  }

  return {
    title: cleanString(rawEmbed.title, `${label} title`, { max: 256 }),
    url: cleanUrl(rawEmbed.url, `${label} title URL`),
    description: cleanString(rawEmbed.description, `${label} description`, { max: 4096 }),
    color: cleanColor(rawEmbed.color),
    authorName: cleanString(rawEmbed.authorName, `${label} author name`, { max: 256 }),
    authorUrl: cleanUrl(rawEmbed.authorUrl, `${label} author URL`),
    authorIcon: cleanUrl(rawEmbed.authorIcon, `${label} author icon URL`),
    footerText: cleanString(rawEmbed.footerText, `${label} footer text`, { max: 2048 }),
    footerIcon: cleanUrl(rawEmbed.footerIcon, `${label} footer icon URL`),
    thumbnail: cleanUrl(rawEmbed.thumbnail, `${label} thumbnail URL`),
    image: cleanUrl(rawEmbed.image, `${label} image URL`),
    timestamp: cleanTimestamp(rawEmbed.timestamp, `${label} timestamp`),
    fields,
  };
}

function validateButtonsValue(rawButtons) {
  if (rawButtons === undefined || rawButtons === null) return [];
  if (!Array.isArray(rawButtons)) throw new UserError('Buttons must be a list.');
  if (rawButtons.length > MAX_BUTTONS) {
    throw new UserError(`A message can have at most ${MAX_BUTTONS} buttons.`);
  }

  const rows = Array.from({ length: MAX_ACTION_ROWS }, () => []);
  const usedIds = new Set();
  const pending = [];

  rawButtons.forEach((raw, index) => {
    const label = `Button ${index + 1}`;
    if (!isObject(raw)) throw new UserError(`${label} must be an object.`);

    let style = raw.style;
    if (style === undefined || style === null || style === '') {
      style = text(raw.url).trim() ? 'link' : 'secondary';
    }
    if (typeof style !== 'string' || !BUTTON_STYLES.includes(style)) {
      throw new UserError(`${label} style must be one of: ${BUTTON_STYLES.join(', ')}.`);
    }

    const buttonLabel = cleanString(raw.label, `${label} label`, { max: 80 });
    const emoji = cleanEmoji(raw.emoji, `${label} emoji`);
    if (!buttonLabel.trim() && !emoji) {
      throw new UserError(`${label} needs a label or an emoji.`);
    }

    let url = '';
    let customId = '';
    if (style === 'link') {
      url = cleanUrl(raw.url, `${label} URL`, { required: true });
    } else {
      const suppliedId = cleanCustomId(raw.customId, `${label} custom ID`);
      if (suppliedId) {
        if (usedIds.has(suppliedId)) {
          throw new UserError(`${label} custom ID is already used by another button.`);
        }
        customId = suppliedId;
      } else {
        // Auto-generated IDs stay unique so a duplicate never swallows another button's click.
        customId = `embed_btn:${index}`;
        let suffix = 2;
        while (usedIds.has(customId)) {
          customId = `embed_btn:${index}_${suffix}`;
          suffix += 1;
        }
      }
      usedIds.add(customId);
    }

    let row = null;
    if (raw.row !== undefined && raw.row !== null && raw.row !== '') {
      if (!Number.isInteger(raw.row) || raw.row < 0 || raw.row >= MAX_ACTION_ROWS) {
        throw new UserError(`${label} row must be a whole number from 0 to ${MAX_ACTION_ROWS - 1}.`);
      }
      row = raw.row;
    }

    pending.push({
      button: {
        label: buttonLabel.trim(),
        style,
        url,
        customId,
        emoji,
        disabled: cleanBoolean(raw.disabled, `${label} disabled`),
        row: 0,
      },
      row,
    });
  });

  const buttons = [];
  for (const item of pending) {
    let row = item.row;
    if (row === null) {
      row = rows.findIndex((cells) => cells.length < MAX_BUTTONS_PER_ROW);
      if (row === -1) {
        throw new UserError(`A message can have at most ${MAX_ACTION_ROWS} rows of ${MAX_BUTTONS_PER_ROW} buttons.`);
      }
    } else if (rows[row].length >= MAX_BUTTONS_PER_ROW) {
      throw new UserError(`Row ${row + 1} already has ${MAX_BUTTONS_PER_ROW} buttons.`);
    }
    rows[row].push(item.button);
    buttons.push({ ...item.button, row });
  }

  return buttons;
}

// Checks every field and Discord limit. Returns a clean payload with both `embeds` and the legacy
// `embed` key, so callers written against the single-embed builder keep working unchanged.
export function validateMultiEmbedPayload(input) {
  if (!isObject(input)) throw new UserError('Embed payload must be an object.');

  const content = cleanString(input.content, 'Message content', { max: 2000 });

  let rawEmbeds;
  if (Array.isArray(input.embeds) && input.embeds.length > 0) {
    rawEmbeds = input.embeds;
  } else if (input.embeds !== undefined && input.embeds !== null && !Array.isArray(input.embeds)) {
    throw new UserError('Embeds must be a list.');
  } else if (input.embed !== undefined && input.embed !== null) {
    rawEmbeds = [input.embed];
  } else {
    rawEmbeds = [];
  }
  if (rawEmbeds.length > MAX_EMBEDS) {
    throw new UserError(`A message can have at most ${MAX_EMBEDS} embeds.`);
  }

  const single = rawEmbeds.length <= 1;
  const embeds = rawEmbeds.map((rawEmbed, index) =>
    validateEmbedValue(rawEmbed, single ? 'Embed' : `Embed ${index + 1}`, single),
  );

  const totalChars = countTotalEmbedChars(embeds);
  if (totalChars > MAX_EMBED_CHARS) {
    const scope = embeds.length > 1 ? ' across all embeds' : '';
    throw new UserError(
      `Embed text exceeds Discord's ${MAX_EMBED_CHARS}-character limit (${totalChars} characters${scope}).`,
    );
  }

  const buttons = validateButtonsValue(input.buttons);

  const hasContent = content.trim().length > 0;
  const hasVisual = embeds.some(hasAnyEmbedVisual);
  if (!hasContent && !hasVisual) {
    throw new UserError('Add message text or embed content (a title, description, field or image) before saving or sending.');
  }

  return {
    content,
    embeds,
    embed: embeds[0] ?? emptySingleEmbed(),
    buttons,
  };
}

// ---- Build -----------------------------------------------------------------------------------

function buildEmbedBuilder(e, t) {
  const builder = new EmbedBuilder().setColor(e.color ? Number.parseInt(e.color.slice(1), 16) : t.colors.primary);
  if (e.title.trim()) {
    builder.setTitle(e.title);
    if (e.url) builder.setURL(e.url);
  }
  if (e.description.trim()) builder.setDescription(e.description);
  if (e.authorName.trim()) {
    builder.setAuthor({
      name: e.authorName,
      ...(e.authorUrl ? { url: e.authorUrl } : {}),
      ...(e.authorIcon ? { iconURL: e.authorIcon } : {}),
    });
  }
  if (e.footerText.trim()) {
    builder.setFooter({ text: e.footerText, ...(e.footerIcon ? { iconURL: e.footerIcon } : {}) });
  }
  if (e.thumbnail) builder.setThumbnail(e.thumbnail);
  if (e.image) builder.setImage(e.image);
  if (e.timestamp === true) builder.setTimestamp();
  else if (typeof e.timestamp === 'string' && e.timestamp) builder.setTimestamp(new Date(e.timestamp));
  if (e.fields.length > 0) {
    builder.addFields(e.fields.map((f) => ({ name: f.name, value: f.value, inline: f.inline })));
  }
  return builder;
}

function buildButtonBuilder(button) {
  const builder = new ButtonBuilder().setStyle(STYLE_MAP[button.style]).setDisabled(button.disabled);
  if (button.style === 'link') builder.setURL(button.url);
  else builder.setCustomId(button.customId);
  if (button.label) builder.setLabel(button.label);
  if (button.emoji) builder.setEmoji(button.emoji);
  return builder;
}

// Message options for channel.send/edit and webhook execution. Mentions never include @everyone.
export function buildDiscordMultiMessage(
  guildId,
  payload,
  { isWebhook = false, allowInteractiveComponents = true } = {},
) {
  const clean = validateMultiEmbedPayload(payload);
  const t = theme(guildId);

  const embeds = clean.embeds.filter(hasAnyEmbedVisual).map((e) => buildEmbedBuilder(e, t));

  let buttons = clean.buttons;
  if (isWebhook && !allowInteractiveComponents) {
    buttons = clean.buttons.filter((b) => b.style === 'link');
    if (buttons.length !== clean.buttons.length) {
      throw new UserError(
        'This webhook is not owned by the bot, so it can only send link buttons. Use a link button, or post the message as the bot.',
      );
    }
  }

  const byRow = new Map();
  for (const button of buttons) {
    if (!byRow.has(button.row)) byRow.set(button.row, []);
    byRow.get(button.row).push(button);
  }
  const components = [...byRow.keys()]
    .sort((a, b) => a - b)
    .filter((row) => byRow.get(row).length > 0)
    .map((row) => new ActionRowBuilder().addComponents(byRow.get(row).map(buildButtonBuilder)));

  return {
    content: clean.content,
    embeds,
    components,
    allowedMentions: { parse: ['users', 'roles'] },
  };
}

// ---- Presets ---------------------------------------------------------------------------------

const presetEmbed = (overrides = {}) => ({ ...emptySingleEmbed(), ...overrides });
const presetButton = (label, url, overrides = {}) => ({
  label,
  style: 'link',
  url,
  customId: '',
  emoji: '',
  disabled: false,
  row: 0,
  ...overrides,
});

export const EMBED_PRESETS = [
  {
    id: 'announcement',
    name: 'Announcement',
    category: 'Announcements',
    description: 'A headline card with the details on a second card, for news worth pinning.',
    payload: {
      content: '',
      embeds: [
        presetEmbed({
          title: 'Something big just landed',
          description: 'Say what happened in one or two sentences. The second card carries the details.',
          color: '#8fd14f',
          authorName: 'Melon',
          footerText: 'Announcements',
          timestamp: true,
        }),
        presetEmbed({
          title: 'The details',
          fields: [
            { name: 'What', value: 'A short summary of the change and who it affects.', inline: false },
            { name: 'When', value: 'Live now.', inline: true },
            { name: 'What you need to do', value: 'Nothing, it is already on.', inline: true },
          ],
          footerText: 'Questions? Ask in the support channel.',
        }),
      ],
      buttons: [presetButton('Read more', 'https://melondev.shop')],
    },
  },
  {
    id: 'rules',
    name: 'Server rules',
    category: 'Community',
    description: 'A short rules card with the full list underneath, easy to trim to your own rules.',
    payload: {
      content: '',
      embeds: [
        presetEmbed({
          title: 'Server rules',
          description: 'By staying here you agree to these. Staff may warn, timeout or remove anyone who breaks them.',
          color: '#f2b544',
          footerText: 'Last updated today',
          timestamp: true,
        }),
        presetEmbed({
          title: 'The short version',
          fields: [
            { name: '1 - Be decent', value: 'No harassment, hate speech, slurs or personal attacks.', inline: false },
            { name: '2 - Stay on topic', value: 'Use the channel that matches what you are posting.', inline: false },
            { name: '3 - No spam', value: 'No repeated messages, mass mentions or unsolicited advertising.', inline: false },
            { name: '4 - Keep it safe', value: 'No NSFW, gore or shock content anywhere in the server.', inline: false },
            { name: '5 - Follow Discord', value: 'The Discord Terms of Service apply on top of these rules.', inline: false },
          ],
        }),
      ],
      buttons: [presetButton('Discord guidelines', 'https://discord.com/guidelines')],
    },
  },
  {
    id: 'welcome',
    name: 'Welcome',
    category: 'Community',
    description: 'A warm hello plus three first steps, so new members know where to go.',
    payload: {
      content: '',
      embeds: [
        presetEmbed({
          title: 'Welcome aboard',
          description: 'Glad you made it. Take a minute to get set up, and ask if anything is unclear.',
          color: '#8fd14f',
          footerText: 'Enjoy your stay',
        }),
        presetEmbed({
          title: 'Start here',
          fields: [
            { name: 'Say hello', value: 'Drop a message in the general channel so we know you are here.', inline: false },
            { name: 'Pick your roles', value: 'Open the roles channel and grab the ones you want.', inline: false },
            { name: 'Need a hand?', value: 'Ask in the support channel and someone will jump in.', inline: false },
          ],
        }),
      ],
      buttons: [presetButton('Read the rules', 'https://discord.com/guidelines')],
    },
  },
  {
    id: 'support',
    name: 'Support panel',
    category: 'Support',
    description: 'Where to get help, what to include, and two links people ask for most.',
    payload: {
      content: '',
      embeds: [
        presetEmbed({
          title: 'Need a hand?',
          description: 'Ask in this channel and a human will answer. Include enough detail for us to help on the first reply.',
          color: '#5aa9f2',
        }),
        presetEmbed({
          title: 'Before you ask',
          fields: [
            { name: 'Check the docs', value: 'Most setup questions are already answered on the website.', inline: false },
            { name: 'Search first', value: 'Someone may have asked the same thing last week.', inline: false },
            { name: 'Include details', value: 'What you tried, what you expected, and any error text.', inline: false },
          ],
          footerText: 'Never share your token or password.',
        }),
      ],
      buttons: [
        presetButton('Documentation', 'https://melondev.shop', { row: 0 }),
        presetButton('Source code', 'https://github.com/melondevv/All-in-one-Discord-bot', { row: 0 }),
      ],
    },
  },
  {
    id: 'event',
    name: 'Event post',
    category: 'Events',
    description: 'A dated event card with when, where and what to bring.',
    payload: {
      content: '',
      embeds: [
        presetEmbed({
          title: 'Community game night',
          description: 'Everyone is welcome. Drop in for one round or stay for the whole evening.',
          color: '#b183f2',
          fields: [
            { name: 'Starts', value: 'Add your date and time here.', inline: true },
            { name: 'Where', value: 'The Lounge voice channel.', inline: true },
            { name: 'What to bring', value: 'A working microphone and a good attitude.', inline: false },
          ],
          footerText: 'No sign-up needed',
          timestamp: true,
        }),
        presetEmbed({
          title: 'How it works',
          description: 'We rotate through a short list of games so nobody is stuck waiting. Latecomers can join between rounds.',
          fields: [
            { name: 'Late arrivals', value: 'Join the lounge and wait for the next round to start.', inline: false },
            { name: 'Behaviour', value: 'The server rules apply the whole evening.', inline: false },
          ],
        }),
      ],
      buttons: [presetButton('Event details', 'https://melondev.shop')],
    },
  },
  {
    id: 'changelog',
    name: 'Changelog',
    category: 'Updates',
    description: 'A release card with new, improved and fixed sections on a second card.',
    payload: {
      content: '',
      embeds: [
        presetEmbed({
          title: 'Update 1.4.0',
          description: 'The short version: multi-embed messages, per-server presets, and a faster dashboard.',
          color: '#8fd14f',
          authorName: 'Melon',
          footerText: 'Melon 1.4.0',
          timestamp: true,
        }),
        presetEmbed({
          title: 'What changed',
          fields: [
            { name: 'New', value: 'Up to ten embeds per message, with button rows.', inline: false },
            { name: 'Improved', value: 'Previews now match what the bot sends, exactly.', inline: false },
            { name: 'Fixed', value: 'Long footers no longer overflow the embed limit.', inline: false },
          ],
        }),
      ],
      buttons: [presetButton('Full changelog', 'https://github.com/melondevv/All-in-one-Discord-bot/releases')],
    },
  },
];

export default {
  MAX_EMBEDS,
  MAX_EMBED_CHARS,
  MAX_FIELDS,
  MAX_BUTTONS_PER_ROW,
  MAX_ACTION_ROWS,
  MAX_BUTTONS,
  BUTTON_STYLES,
  emptySingleEmbed,
  emptyMultiPayload,
  countEmbedChars,
  countTotalEmbedChars,
  normalizeMultiPayload,
  validateMultiEmbedPayload,
  hasAnyEmbedVisual,
  buildDiscordMultiMessage,
  EMBED_PRESETS,
};
