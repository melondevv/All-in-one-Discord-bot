// Customizable bot messages. Every embed the bot posts comes from a definition here, and a server
// can replace the content, title, description, colours, icons, footer and fields with its own text.
// Overrides live in SQLite so they survive restarts; tracked messages let a saved change reach the
// copies already posted (panels, giveaway messages, verification panels) without reposting them.
import { EmbedBuilder } from 'discord.js';
import { db, sql } from './db.js';
import { getGuild } from './settings.js';
import { theme, TONES } from './theme.js';
import { fill, truncate, UserError } from './util.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS bot_embed_overrides (
    guild_id TEXT NOT NULL,
    embed_key TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    template_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, embed_key)
  );
  CREATE TABLE IF NOT EXISTS bot_embed_messages (
    guild_id TEXT NOT NULL,
    embed_key TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    meta_json TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, embed_key, channel_id, message_id)
  );
  CREATE INDEX IF NOT EXISTS idx_bot_embed_messages_key ON bot_embed_messages (guild_id, embed_key);
`);

const MAX = { content: 2000, title: 256, description: 4096, authorName: 256, footerText: 2048, fieldName: 256, fieldValue: 1024 };
const MAX_URL = 1024;
const MAX_FIELDS = 25;
const HEX_RE = /^#[0-9a-f]{6}$/i;

const template = (patch = {}) => ({
  content: '',
  title: '',
  url: '',
  description: '',
  color: '',
  authorName: '',
  authorIcon: '',
  footerText: '',
  footerIcon: '',
  thumbnail: '',
  image: '',
  timestamp: false,
  fields: [],
  ...patch,
});

const p = (token, desc, sample) => ({ token: `{${token}}`, desc, sample });

const field = (name, value, inline = false) => ({ name, value, inline });

// Every message the bot posts that can be customized, grouped the way the dashboard lists them.
export const BOT_EMBED_DEFS = [
  {
    key: 'verification.panel',
    module: 'verification',
    category: 'Verification',
    label: 'Verification panel',
    description: 'The message with the Verify button that gives members access.',
    supportsLiveUpdate: true,
    placeholders: [
      p('server', 'Server name', 'Melon'),
      p('member_count', 'Current member count', '1,204'),
      p('role', 'The role members receive, as a mention', '@Verified'),
      p('user', 'The member reading the panel', '@Jamie'),
      p('server.icon', 'The server icon link', 'https://cdn.discordapp.com/icons/…'),
    ],
    defaultTemplate: template({
      title: 'Server Verification',
      description: 'Click **Verify** below to gain access to **{server}**.\n\nMembers: **{member_count}**',
      footerText: 'Verified members get {role}',
    }),
  },
  {
    key: 'tickets.panel',
    module: 'tickets',
    category: 'Tickets',
    label: 'Ticket panel',
    description: 'The message members use to open a support ticket.',
    supportsLiveUpdate: true,
    placeholders: [
      p('server', 'Server name', 'Melon'),
      p('title', 'The panel title set in the dashboard', 'Need help?'),
      p('description', 'The panel description set in the dashboard', 'Pick a category below.'),
      p('member_count', 'Current member count', '1,204'),
    ],
    defaultTemplate: template({
      title: '{title}',
      description: '{description}\n\nClick a button below to open a private ticket.',
      footerText: '{server} · {member_count} members',
    }),
  },
  {
    key: 'tickets.welcome',
    module: 'tickets',
    category: 'Tickets',
    label: 'Ticket welcome message',
    description: 'The first message inside a freshly opened ticket.',
    supportsLiveUpdate: false,
    placeholders: [
      p('user', 'The member who opened the ticket, as a mention', '@Jamie'),
      p('user.name', 'The member’s display name', 'Jamie'),
      p('server', 'Server name', 'Melon'),
      p('category', 'The ticket category name', 'Support'),
      p('member_count', 'Current member count', '1,204'),
    ],
    defaultTemplate: template({
      title: 'Ticket opened',
      description: 'Thanks for reaching out, {user}. Describe what you need and the team will be with you shortly.',
      fields: [field('Category', '{category}', true), field('Server', '{server}', true)],
      footerText: '{server} · {member_count} members',
      timestamp: true,
    }),
  },
  {
    key: 'welcome.join',
    module: 'welcome',
    category: 'Welcome',
    label: 'Welcome message',
    description: 'The embed posted when a member joins.',
    supportsLiveUpdate: false,
    placeholders: [
      p('user', 'The new member, as a mention', '@Jamie'),
      p('user.name', 'The new member’s display name', 'Jamie'),
      p('user.tag', 'The new member’s username', 'jamie'),
      p('user.id', 'The new member’s ID', '123456789012345678'),
      p('server', 'Server name', 'Melon'),
      p('member_count', 'Current member count', '1,204'),
      p('count', 'The join number (same as member_count)', '1,204'),
      p('inviter', 'Who invited them, when known', '@Alex'),
      p('invites', 'How many invites the inviter has', '12'),
    ],
    defaultTemplate: template({
      title: 'Welcome to {server}!',
      description: '{user} joined the server. You are member **#{count}**.',
      authorName: '{user.name}',
      footerText: 'Member #{count} · {server}',
      timestamp: true,
    }),
  },
  {
    key: 'welcome.leave',
    module: 'welcome',
    category: 'Welcome',
    label: 'Goodbye message',
    description: 'The embed posted when a member leaves.',
    supportsLiveUpdate: false,
    placeholders: [
      p('user', 'The member who left, as a mention', '@Jamie'),
      p('user.name', 'Their display name', 'Jamie'),
      p('user.tag', 'Their username', 'jamie'),
      p('server', 'Server name', 'Melon'),
      p('member_count', 'Current member count', '1,204'),
      p('count', 'Member count after they left', '1,204'),
    ],
    defaultTemplate: template({
      title: 'Goodbye',
      description: '**{user.name}** left **{server}**. We now have **{member_count}** members.',
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'moderation.case',
    module: 'moderation',
    category: 'Moderation',
    label: 'Moderation case log',
    description: 'The case embed posted to the moderation log channel.',
    supportsLiveUpdate: false,
    placeholders: [
      p('case_id', 'The case number', '42'),
      p('action', 'The action taken', 'Ban'),
      p('user', 'The member acted on, as a mention', '@Jamie'),
      p('user.name', 'The member’s username', 'jamie'),
      p('user.id', 'The member’s ID', '123456789012345678'),
      p('moderator', 'The moderator, as a mention', '@Alex'),
      p('reason', 'The reason given', 'Repeated spam'),
      p('duration', 'How long the action lasts', '1d 2h'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: template({
      title: 'Case #{case_id} · {action}',
      description: '{moderator} took action against {user}.',
      fields: [
        field('User', '{user}', true),
        field('Moderator', '{moderator}', true),
        field('Reason', '{reason}'),
        field('Duration', '{duration}', true),
      ],
      footerText: 'User ID {user.id} · {server}',
      timestamp: true,
    }),
  },
  {
    key: 'moderation.dm',
    module: 'moderation',
    category: 'Moderation',
    label: 'Moderation DM',
    description: 'The direct message a member gets when they are moderated.',
    supportsLiveUpdate: false,
    placeholders: [
      p('action', 'The action taken', 'Ban'),
      p('verb', 'The action as a phrase', 'banned from'),
      p('server', 'Server name', 'Melon'),
      p('reason', 'The reason given', 'Repeated spam'),
      p('duration', 'How long the action lasts', '1d 2h'),
      p('user', 'The member, as a mention', '@Jamie'),
    ],
    defaultTemplate: template({
      title: 'You were {verb} {server}',
      description: 'An action was taken against your account.',
      fields: [field('Reason', '{reason}'), field('Duration', '{duration}', true)],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'giveaways.active',
    module: 'giveaways',
    category: 'Giveaways',
    label: 'Running giveaway',
    description: 'The embed on a giveaway message while it is running.',
    supportsLiveUpdate: true,
    placeholders: [
      p('prize', 'The prize', 'Nitro Classic'),
      p('host', 'Who started the giveaway, as a mention', '@Alex'),
      p('winners', 'How many winners', '1'),
      p('entries', 'How many entries so far', '48'),
      p('ends', 'When it ends', 'in 2 days'),
      p('giveaway_id', 'The giveaway number', '7'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: template({
      title: 'Giveaway · {prize}',
      description: 'Click **Enter** to join.\nEnds {ends}',
      fields: [
        field('Hosted by', '{host}', true),
        field('Winners', '{winners}', true),
        field('Entries', '{entries}', true),
      ],
      footerText: 'Giveaway #{giveaway_id} · {server}',
    }),
  },
  {
    key: 'giveaways.winner',
    module: 'giveaways',
    category: 'Giveaways',
    label: 'Giveaway winner',
    description: 'The announcement posted when a giveaway ends.',
    supportsLiveUpdate: false,
    placeholders: [
      p('prize', 'The prize', 'Nitro Classic'),
      p('winners_list', 'The winners, as mentions', '@Jamie, @Sam'),
      p('giveaway_id', 'The giveaway number', '7'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: template({
      title: 'Giveaway ended · {prize}',
      description: 'Congratulations {winners_list}! You won **{prize}**.',
      footerText: 'Giveaway #{giveaway_id} · {server}',
      timestamp: true,
    }),
  },
  {
    key: 'leveling.levelup',
    module: 'leveling',
    category: 'Leveling',
    label: 'Level-up message',
    description: 'The announcement posted when a member levels up.',
    supportsLiveUpdate: false,
    placeholders: [
      p('user', 'The member, as a mention', '@Jamie'),
      p('user.name', 'The member’s display name', 'Jamie'),
      p('level', 'Their new level', '12'),
      p('xp', 'Their total XP', '4,820'),
      p('server', 'Server name', 'Melon'),
      p('member_count', 'Current member count', '1,204'),
    ],
    defaultTemplate: template({
      title: 'Level up!',
      description: '{user} reached **level {level}**!',
      fields: [field('Total XP', '{xp}', true), field('Members', '{member_count}', true)],
      footerText: '{server}',
    }),
  },
  {
    key: 'logging.message_delete',
    module: 'logging',
    category: 'Logging',
    label: 'Deleted message log',
    description: 'The embed posted when a message is deleted.',
    supportsLiveUpdate: false,
    placeholders: [
      p('user', 'The author, as a mention', '@Jamie'),
      p('user.name', 'The author’s username', 'jamie'),
      p('channel', 'The channel, as a mention', '#general'),
      p('content', 'What the message said', 'Hello everyone'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: template({
      title: 'Message deleted',
      description: 'A message by **{user.name}** was deleted in {channel}.',
      fields: [field('Content', '{content}')],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'logging.message_edit',
    module: 'logging',
    category: 'Logging',
    label: 'Edited message log',
    description: 'The embed posted when a message is edited.',
    supportsLiveUpdate: false,
    placeholders: [
      p('user', 'The author, as a mention', '@Jamie'),
      p('user.name', 'The author’s username', 'jamie'),
      p('channel', 'The channel, as a mention', '#general'),
      p('before', 'What the message said before', 'Hello everyone'),
      p('after', 'What the message says now', 'Hello all'),
      p('url', 'A link to the message', 'https://discord.com/channels/…'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: template({
      title: 'Message edited',
      description: '**{user.name}** edited a message in {channel}. [Jump to message]({url})',
      fields: [field('Before', '{before}'), field('After', '{after}')],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'logging.member_join',
    module: 'logging',
    category: 'Logging',
    label: 'Member join log',
    description: 'The embed posted when a member joins the server.',
    supportsLiveUpdate: false,
    placeholders: [
      p('user', 'The new member, as a mention', '@Jamie'),
      p('user.name', 'Their username', 'jamie'),
      p('user.id', 'Their ID', '123456789012345678'),
      p('member_count', 'Current member count', '1,204'),
      p('account_age', 'How old their account is', '3 years'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: template({
      title: 'Member joined',
      description: '{user} joined the server. We now have **{member_count}** members.',
      fields: [field('Account age', '{account_age}', true), field('User ID', '{user.id}', true)],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'logging.member_leave',
    module: 'logging',
    category: 'Logging',
    label: 'Member leave log',
    description: 'The embed posted when a member leaves the server.',
    supportsLiveUpdate: false,
    placeholders: [
      p('user', 'The member, as a mention', '@Jamie'),
      p('user.name', 'Their username', 'jamie'),
      p('user.id', 'Their ID', '123456789012345678'),
      p('roles', 'The roles they had', '@Member, @Gamer'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: template({
      title: 'Member left',
      description: '**{user.name}** left the server.',
      fields: [field('Roles', '{roles}'), field('User ID', '{user.id}', true)],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'announcements.event',
    module: 'events',
    category: 'Announcements',
    label: 'Event announcement',
    description: 'The embed posted for a scheduled server event.',
    supportsLiveUpdate: false,
    placeholders: [
      p('event', 'The event name', 'Game night'),
      p('description', 'The event description', 'Bring your best controller.'),
      p('when', 'When the event starts', 'Friday at 20:00'),
      p('where', 'Where the event happens', 'Voice channel 1'),
      p('time', 'A Discord timestamp', '<t:1765000000:F>'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: template({
      title: '{event}',
      description: '{description}\n\n**When:** {when}\n**Where:** {where}',
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'announcements.schedule',
    module: 'schedules',
    category: 'Announcements',
    label: 'Scheduled announcement',
    description: 'The default embed for messages posted by a schedule.',
    supportsLiveUpdate: false,
    placeholders: [
      p('name', 'The schedule name', 'Weekly news'),
      p('server', 'Server name', 'Melon'),
      p('member_count', 'Current member count', '1,204'),
      p('channel', 'The channel, as a mention', '#announcements'),
    ],
    defaultTemplate: template({
      title: '{name}',
      description: 'Posted in {channel} for **{server}**.',
      footerText: '{server} · {member_count} members',
      timestamp: true,
    }),
  },
  {
    key: 'suggestions.post',
    module: 'suggestions',
    category: 'Community',
    label: 'Suggestion',
    description: 'The embed posted by /suggest.',
    supportsLiveUpdate: false,
    placeholders: [
      p('user', 'The author, as a mention', '@Jamie'),
      p('user.name', 'The author’s display name', 'Jamie'),
      p('suggestion', 'The suggestion text', 'Add a movie night.'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: template({
      title: 'Suggestion',
      description: '{suggestion}',
      authorName: '{user.name}',
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'starboard.post',
    module: 'starboard',
    category: 'Community',
    label: 'Starboard highlight',
    description: 'The embed posted when a message collects enough stars.',
    supportsLiveUpdate: false,
    placeholders: [
      p('user', 'The author, as a mention', '@Jamie'),
      p('user.name', 'The author’s display name', 'Jamie'),
      p('channel', 'The source channel, as a mention', '#general'),
      p('content', 'What the message said', 'This is great'),
      p('stars', 'How many stars it has', '5'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: template({
      title: 'Starred message',
      description: '{content}',
      fields: [
        field('Author', '{user}', true),
        field('Channel', '{channel}', true),
        field('Stars', '{stars}', true),
      ],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'rolemenus.panel',
    module: 'rolemenus',
    category: 'Role menus',
    label: 'Role menu panel',
    description: 'The embed above a role menu’s buttons or dropdown.',
    supportsLiveUpdate: true,
    placeholders: [
      p('title', 'The menu title set in the dashboard', 'Pick your roles'),
      p('description', 'The menu description set in the dashboard', 'Click a button to add a role.'),
      p('server', 'Server name', 'Melon'),
      p('member_count', 'Current member count', '1,204'),
    ],
    defaultTemplate: template({
      title: '{title}',
      description: '{description}',
      footerText: '{server} · {member_count} members',
    }),
  },
];

const byKey = new Map(BOT_EMBED_DEFS.map((def) => [def.key, def]));
const KNOWN_TOKENS = new Set(
  BOT_EMBED_DEFS.flatMap((def) => def.placeholders.map((entry) => entry.token.slice(1, -1))),
);

export function getBotEmbedDef(key) {
  return byKey.get(key);
}

// Replaces {token} placeholders. Unknown placeholders stay as written; tokens we know but were given
// no value for become empty, so a missing enricher never leaves "{inviter}" in a message.
// {member_count} and {count} mean the same thing and fill each other in.
export function fillBotVars(text, vars = {}) {
  if (typeof text !== 'string' || !text) return '';
  const values = {};
  for (const [key, value] of Object.entries(vars ?? {})) {
    if (value === undefined || value === null) continue;
    values[key] = value;
  }
  if (values.member_count === undefined && values.count !== undefined) values.member_count = values.count;
  if (values.count === undefined && values.member_count !== undefined) values.count = values.member_count;
  return fill(text, values).replace(/\{([\w.]+)\}/g, (match, key) => (KNOWN_TOKENS.has(key) ? '' : match));
}

// Server-wide variables every message can use.
export function guildEmbedVars(guild) {
  const count = guild?.memberCount ?? 0;
  return {
    server: guild?.name ?? '',
    'server.icon': guild?.iconURL?.({ size: 256 }) ?? '',
    member_count: count,
    count,
  };
}

const asText = (value, label, max) => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new UserError(`${label} must be text.`);
  if (value.length > max) throw new UserError(`${label} must be ${max} characters or fewer.`);
  return value;
};

// A link must be absolute http(s); anything else is refused rather than handed to Discord.
const asUrl = (value, label) => {
  const text = asText(value, label, MAX_URL).trim();
  if (text === '') return '';
  if (!/^https?:\/\/[^\s<>"]+$/i.test(text)) throw new UserError(`${label} must be a link starting with http:// or https://.`);
  return text;
};

const asColor = (value) => {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || !HEX_RE.test(value.trim())) throw new UserError('Color must be a hex color like #3fb950.');
  return value.trim().toLowerCase();
};

const asFields = (value) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new UserError('Fields must be a list.');
  if (value.length > MAX_FIELDS) throw new UserError(`An embed can have up to ${MAX_FIELDS} fields.`);
  return value.map((entry, index) => {
    const position = `Field ${index + 1}`;
    if (!entry || typeof entry !== 'object') throw new UserError(`${position} is incomplete.`);
    const name = asText(entry.name, `${position} name`, MAX.fieldName).trim();
    const text = asText(entry.value, `${position} text`, MAX.fieldValue).trim();
    if (!name) throw new UserError(`${position} needs a name.`);
    if (!text) throw new UserError(`${position} needs some text.`);
    return { name, value: text, inline: Boolean(entry.inline) };
  });
};

// Validates and normalises a template. Every key is filled in, so callers never meet undefined.
export function cleanBotEmbedTemplate(input) {
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) {
    throw new UserError('The message template must be an object.');
  }
  const source = input ?? {};
  const clean = {
    content: asText(source.content, 'Message content', MAX.content),
    title: asText(source.title, 'Title', MAX.title).trim(),
    url: asUrl(source.url, 'Title link'),
    description: asText(source.description, 'Description', MAX.description),
    color: asColor(source.color),
    authorName: asText(source.authorName, 'Author name', MAX.authorName).trim(),
    authorIcon: asUrl(source.authorIcon, 'Author icon'),
    footerText: asText(source.footerText, 'Footer text', MAX.footerText),
    footerIcon: asUrl(source.footerIcon, 'Footer icon'),
    thumbnail: asUrl(source.thumbnail, 'Thumbnail'),
    image: asUrl(source.image, 'Image'),
    timestamp: Boolean(source.timestamp),
    fields: asFields(source.fields),
  };
  const hasEmbed = Boolean(
    clean.title || clean.description || clean.fields.length || clean.authorName || clean.footerText
    || clean.image || clean.thumbnail,
  );
  if (!clean.content.trim() && !hasEmbed) {
    throw new UserError('Add a title, a description or a field so the message is not empty.');
  }
  return clean;
}

const parseJson = (raw, fallback) => {
  if (!raw) return fallback;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : fallback;
  } catch {
    return fallback;
  }
};

// Stored rows are re-checked on read too, so a hand-edited or outdated value cannot break a message.
function storedTemplate(raw, def) {
  try {
    return cleanBotEmbedTemplate({ ...structuredClone(def.defaultTemplate), ...parseJson(raw, {}) });
  } catch {
    return structuredClone(def.defaultTemplate);
  }
}

function presentConfig(def, row, tracked) {
  return {
    key: def.key,
    module: def.module,
    category: def.category,
    label: def.label,
    description: def.description,
    supportsLiveUpdate: def.supportsLiveUpdate,
    placeholders: def.placeholders.map((entry) => ({ ...entry })),
    customized: Boolean(row),
    enabled: row ? Boolean(row.enabled) : true,
    template: row ? storedTemplate(row.template_json, def) : structuredClone(def.defaultTemplate),
    defaultTemplate: structuredClone(def.defaultTemplate),
    trackedMessages: tracked,
    updatedAt: row?.updated_at ?? null,
  };
}

function trackedCounts(guildId) {
  const rows = sql('SELECT embed_key, COUNT(*) AS count FROM bot_embed_messages WHERE guild_id = ? GROUP BY embed_key').all(guildId);
  return new Map(rows.map((row) => [row.embed_key, row.count]));
}

export function listBotEmbedConfigs(guildId) {
  const rows = new Map(
    sql('SELECT * FROM bot_embed_overrides WHERE guild_id = ?').all(guildId).map((row) => [row.embed_key, row]),
  );
  const counts = trackedCounts(guildId);
  return BOT_EMBED_DEFS.map((def) => presentConfig(def, rows.get(def.key), counts.get(def.key) ?? 0));
}

export function getBotEmbedConfig(guildId, key) {
  const def = byKey.get(key);
  if (!def) throw new UserError(`There is no message called "${key}".`);
  const row = sql('SELECT * FROM bot_embed_overrides WHERE guild_id = ? AND embed_key = ?').get(guildId, key);
  const tracked = sql('SELECT COUNT(*) AS count FROM bot_embed_messages WHERE guild_id = ? AND embed_key = ?')
    .get(guildId, key).count;
  return presentConfig(def, row, tracked);
}

export function saveBotEmbedConfig(guildId, key, { enabled = true, template: input } = {}) {
  const def = byKey.get(key);
  if (!def) throw new UserError(`There is no message called "${key}".`);
  if (!guildId) throw new UserError('Pick a server first.');
  const clean = cleanBotEmbedTemplate(input ?? def.defaultTemplate);
  sql(
    `INSERT INTO bot_embed_overrides (guild_id, embed_key, enabled, template_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, embed_key) DO UPDATE SET
       enabled = excluded.enabled, template_json = excluded.template_json, updated_at = excluded.updated_at`,
  ).run(guildId, key, enabled ? 1 : 0, JSON.stringify(clean), Date.now());
  return getBotEmbedConfig(guildId, key);
}

export function resetBotEmbedConfig(guildId, key) {
  const def = byKey.get(key);
  if (!def) throw new UserError(`There is no message called "${key}".`);
  sql('DELETE FROM bot_embed_overrides WHERE guild_id = ? AND embed_key = ?').run(guildId, key);
  return getBotEmbedConfig(guildId, key);
}

// Builds an EmbedBuilder from a clean or stored template, or null when nothing would be left.
function buildEmbed(guildId, clean, vars, tone) {
  const t = theme(guildId);
  const safeTone = TONES.includes(tone) ? tone : 'primary';
  const e = new EmbedBuilder().setColor(clean.color ? Number.parseInt(clean.color.slice(1), 16) : t.colors[safeTone]);
  const title = truncate(fillBotVars(clean.title, vars), MAX.title);
  const description = truncate(fillBotVars(clean.description, vars), MAX.description);
  const authorName = truncate(fillBotVars(clean.authorName, vars), MAX.authorName);
  const footerText = truncate(fillBotVars(clean.footerText, vars), MAX.footerText);
  const fields = clean.fields
    .map((entry) => ({
      name: truncate(fillBotVars(entry.name, vars), MAX.fieldName),
      value: truncate(fillBotVars(entry.value, vars), MAX.fieldValue),
      inline: entry.inline,
    }))
    .filter((entry) => entry.name && entry.value)
    .slice(0, MAX_FIELDS);

  if (title) e.setTitle(title);
  if (clean.url) e.setURL(clean.url);
  if (description) e.setDescription(description);
  if (authorName) e.setAuthor(clean.authorIcon ? { name: authorName, iconURL: clean.authorIcon } : { name: authorName });
  if (footerText) e.setFooter(clean.footerIcon ? { text: footerText, iconURL: clean.footerIcon } : { text: footerText });
  if (clean.thumbnail) e.setThumbnail(clean.thumbnail);
  if (clean.image) e.setImage(clean.image);
  if (fields.length) e.addFields(fields);
  if (clean.timestamp) e.setTimestamp();
  if (!e.data.title && !e.data.description && !e.data.fields?.length && !e.data.author && !e.data.footer
    && !clean.image && !clean.thumbnail) return null;
  return e;
}

// The payload for one bot message, or `fallback` (null by default) when the server has not customised
// it. Pass `useDefault: true` to build the built-in template instead of nothing.
export function renderBotEmbed(guildId, key, vars = {}, { tone = 'primary', fallback = null, useDefault = false } = {}) {
  const def = byKey.get(key);
  if (!def) return fallback;
  const row = sql('SELECT enabled, template_json FROM bot_embed_overrides WHERE guild_id = ? AND embed_key = ?').get(guildId, key);
  let clean;
  if (row && row.enabled) clean = storedTemplate(row.template_json, def);
  else if (useDefault) clean = cleanBotEmbedTemplate(def.defaultTemplate);
  else return fallback;

  const embed = buildEmbed(guildId, clean, vars, tone);
  if (!embed) return fallback;
  const content = truncate(fillBotVars(clean.content, vars), MAX.content);
  return { content, embed, allowedMentions: { parse: ['users', 'roles'] } };
}

export function trackBotEmbedMessage(guildId, key, channelId, messageId, meta = {}) {
  if (!guildId || !key || !channelId || !messageId) return;
  let metaJson = null;
  try {
    metaJson = JSON.stringify(meta ?? {});
  } catch {
    metaJson = null;
  }
  sql(
    `INSERT INTO bot_embed_messages (guild_id, embed_key, channel_id, message_id, meta_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, embed_key, channel_id, message_id) DO UPDATE SET
       meta_json = excluded.meta_json, updated_at = excluded.updated_at`,
  ).run(guildId, key, channelId, messageId, metaJson, Date.now());
}

export function listTrackedBotMessages(guildId, key) {
  return sql('SELECT * FROM bot_embed_messages WHERE guild_id = ? AND embed_key = ?').all(guildId, key).map((row) => ({
    channelId: row.channel_id,
    messageId: row.message_id,
    meta: parseJson(row.meta_json, {}),
    updatedAt: row.updated_at,
  }));
}

// Where the bot posted a message for this key, beyond the ones it recorded itself: panels keep their
// message ID in the server settings, and running giveaways keep it in their row.
function knownMessages(guild, key) {
  const found = [];
  const settings = getGuild(guild.id);
  if (key === 'verification.panel' && settings.verification?.messageId) {
    found.push({ channelId: settings.verification.channel, messageId: settings.verification.messageId, meta: {} });
  }
  if (key === 'tickets.panel') {
    for (const panel of settings.tickets?.panels ?? []) {
      if (panel?.messageId) found.push({ channelId: panel.channel, messageId: panel.messageId, meta: {} });
    }
  }
  if (key === 'rolemenus.panel') {
    for (const menu of settings.rolemenus?.menus ?? []) {
      if (menu?.messageId) found.push({ channelId: menu.channel, messageId: menu.messageId, meta: {} });
    }
  }
  if (key === 'giveaways.active') {
    const rows = sql('SELECT id, channel_id, message_id FROM giveaways WHERE guild_id = ? AND ended = 0 AND message_id IS NOT NULL')
      .all(guild.id);
    for (const row of rows) found.push({ channelId: row.channel_id, messageId: row.message_id, meta: { giveawayId: row.id } });
  }
  return found;
}

// The rows a payload can be built from, deduplicated across the tracked table and the settings.
function liveMessageEntries(guild, key) {
  const entries = [...listTrackedBotMessages(guild.id, key), ...knownMessages(guild, key)];
  const seen = new Set();
  return entries.filter((entry) => {
    if (!entry?.channelId || !entry?.messageId) return false;
    const id = `${entry.channelId}:${entry.messageId}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const asPayload = (built) => {
  if (!built) return null;
  if (built.embed) {
    return { content: built.content ?? '', embeds: [built.embed], allowedMentions: built.allowedMentions };
  }
  return built;
};

// Edits every posted copy of a message, keeping each one's buttons and dropdowns in place.
// `buildForMessage(entry)` may return its own payload; otherwise the message is rebuilt from the
// server's template (or the built-in one when it has none).
export async function updateLiveBotEmbeds(guild, key, { buildForMessage } = {}) {
  const result = { updated: 0, skipped: 0, failed: 0, errors: [] };
  if (!guild?.id) return result;
  const botId = guild.members?.me?.id ?? guild.client?.user?.id;
  for (const entry of liveMessageEntries(guild, key)) {
    const fail = (reason) => {
      result.failed += 1;
      result.errors.push({ channelId: entry.channelId, messageId: entry.messageId, reason });
    };
    try {
      const channel = guild.channels.cache.get(entry.channelId)
        ?? await guild.channels.fetch(entry.channelId).catch(() => null);
      if (!channel?.isTextBased?.()) {
        fail('That channel no longer exists.');
        continue;
      }
      const message = await channel.messages.fetch(entry.messageId).catch(() => null);
      if (!message) {
        result.skipped += 1;
        continue;
      }
      if (!botId || message.author?.id !== botId) {
        result.skipped += 1;
        continue;
      }
      const built = buildForMessage
        ? await buildForMessage(entry)
        : renderBotEmbed(guild.id, key, guildEmbedVars(guild), { useDefault: true });
      const payload = asPayload(built);
      if (!payload) {
        result.skipped += 1;
        continue;
      }
      const components = (message.components ?? []).map((row) => (typeof row?.toJSON === 'function' ? row.toJSON() : row));
      await message.edit({ ...payload, components });
      result.updated += 1;
    } catch (error) {
      fail(error?.message ?? 'Discord refused the edit.');
    }
  }
  return result;
}
