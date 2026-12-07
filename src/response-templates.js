// Universal response templates: one registry and one editor for every message the bot posts.
// The nineteen core messages come straight from bot-embeds.js, so there is a single source of truth
// for their defaults, and the extra system and module messages live here. Templates are stored in the
// same SQLite table as the core messages, a strict placeholder check runs before anything is saved,
// and every template can be exported, imported, previewed and test-sent.
import { BOT_EMBED_DEFS } from './bot-embeds.js';
import { sql } from './db.js';
import { MODULES } from './settings.js';
import { TONES, theme } from './theme.js';
import { UserError, truncate } from './util.js';
import {
  BUTTON_STYLES,
  MAX_EMBEDS,
  MAX_FIELDS,
  buildDiscordMultiMessage,
  emptySingleEmbed,
  hasAnyEmbedVisual,
  validateMultiEmbedPayload,
} from './embed-payload.js';
import { parseYaml, stringifyYaml } from './embed-yaml.js';
import { sendViaWebhook } from './webhooks.js';

const LIMITS = {
  content: 2000,
  title: 256,
  description: 4096,
  authorName: 256,
  footerText: 2048,
  fieldName: 256,
  fieldValue: 1024,
  buttonLabel: 80,
  webhookName: 80,
  url: 2048,
};

const TOKEN_RE = /\{([\w.]+)\}/g;
const TOKEN_ONLY_RE = /^\{[\w.]+\}$/;
const HTTP_RE = /^https?:\/\/[^\s<>"]+$/i;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
};
const isHttpUrl = (value) => HTTP_RE.test(value) && value.length <= LIMITS.url;

const EMBED_KEYS = [
  'title',
  'url',
  'description',
  'desc',
  'color',
  'colour',
  'author',
  'authorName',
  'author_name',
  'authorUrl',
  'author_url',
  'authorIcon',
  'author_icon',
  'footer',
  'footerText',
  'footer_text',
  'footerIcon',
  'footer_icon',
  'thumbnail',
  'thumbnail_url',
  'thumbnailUrl',
  'image',
  'image_url',
  'imageUrl',
  'timestamp',
  'fields',
];

const hasEmbedKeys = (value) => EMBED_KEYS.some((key) => value[key] !== undefined && value[key] !== null);

// ---- Placeholder and template authoring helpers ----------------------------------------------

const p = (token, desc, sample) => ({ token: `{${token}}`, desc, sample });
const field = (name, value, inline = false) => ({ name, value, inline });
const embed = (patch = {}) => ({ ...emptySingleEmbed(), ...patch });
const message = (patch = {}) => ({ content: '', embeds: [embed(patch)] });

// ---- Global placeholders ---------------------------------------------------------------------

// Every template can use these, whatever module it belongs to. Aliases share one value at render
// time, so {username} and {user.name} always say the same thing.
export const GLOBAL_PLACEHOLDERS = Object.freeze([
  p('user', 'The member, as a mention', '@Jamie'),
  p('username', 'The member’s name (same as user.name)', 'Jamie'),
  p('user.name', 'The member’s display name', 'Jamie'),
  p('user.tag', 'The member’s username without the @', 'jamie'),
  p('user_id', 'The member’s ID (same as user.id)', '123456789012345678'),
  p('user.id', 'The member’s ID', '123456789012345678'),
  p('user.avatar', 'The member’s avatar link', 'https://cdn.discordapp.com/avatars/…'),
  p('server', 'Server name', 'Melon'),
  p('server_icon', 'The server icon link (same as server.icon)', 'https://cdn.discordapp.com/icons/…'),
  p('server.icon', 'The server icon link', 'https://cdn.discordapp.com/icons/…'),
  p('member_count', 'Current member count (same as count)', '1,204'),
  p('count', 'Same as member_count', '1,204'),
  p('moderator', 'The staff member taking the action, as a mention', '@Alex'),
  p('reason', 'The reason given', 'Repeated spam'),
  p('punishment', 'The action taken, as a noun', 'Warning'),
  p('duration', 'How long something lasts', '1d 2h'),
  p('case_id', 'The moderation case number', '42'),
  p('ticket_id', 'The ticket number', '18'),
  p('application_id', 'The application number', '7'),
  p('channel', 'The channel, as a mention', '#general'),
  p('timestamp', 'The current time, as a Discord timestamp', '<t:1765000000:F>'),
]);

// ---- Extra response definitions --------------------------------------------------------------

// Messages the bot sends on its own, beyond the core embeds. Each one documents its own
// placeholders and gives a default that reads well out of the box.
export const EXTENDED_RESPONSE_DEFS = [
  {
    key: 'moderation.warn',
    module: 'moderation',
    category: 'Moderation',
    label: 'Warning notice',
    description: 'The notice a member gets when they are warned.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('user', 'The warned member, as a mention', '@Jamie'),
      p('user.name', 'The member’s display name', 'Jamie'),
      p('moderator', 'The moderator, as a mention', '@Alex'),
      p('reason', 'The reason given', 'Repeated spam'),
      p('punishment', 'The action, as a noun', 'Warning'),
      p('points', 'Their warning points after this one', '3'),
      p('case_id', 'The case number', '42'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: '{punishment}',
      description: '{user}, you have been warned by {moderator}.',
      fields: [
        field('Reason', '{reason}'),
        field('Case', '#{case_id}', true),
        field('Warning points', '{points}', true),
      ],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'moderation.timeout',
    module: 'moderation',
    category: 'Moderation',
    label: 'Timeout notice',
    description: 'The notice a member gets when they are timed out.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('user', 'The member, as a mention', '@Jamie'),
      p('user.name', 'The member’s display name', 'Jamie'),
      p('moderator', 'The moderator, as a mention', '@Alex'),
      p('reason', 'The reason given', 'Repeated spam'),
      p('punishment', 'The action, as a noun', 'Timeout'),
      p('duration', 'How long the timeout lasts', '10 minutes'),
      p('until', 'When the timeout ends', 'today at 20:15'),
      p('case_id', 'The case number', '42'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Timed out',
      description: '{user} was timed out by {moderator} for **{duration}**.',
      fields: [
        field('Reason', '{reason}'),
        field('Ends', '{until}', true),
        field('Case', '#{case_id}', true),
      ],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'moderation.kick',
    module: 'moderation',
    category: 'Moderation',
    label: 'Kick notice',
    description: 'The notice a member gets when they are kicked.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('user', 'The member, as a mention', '@Jamie'),
      p('user.name', 'The member’s display name', 'Jamie'),
      p('moderator', 'The moderator, as a mention', '@Alex'),
      p('reason', 'The reason given', 'Repeated spam'),
      p('punishment', 'The action, as a noun', 'Kick'),
      p('case_id', 'The case number', '42'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Kicked from {server}',
      description: '{user}, you were removed from **{server}** by {moderator}.',
      fields: [
        field('Reason', '{reason}'),
        field('Moderator', '{moderator}', true),
        field('Case', '#{case_id}', true),
      ],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'moderation.ban',
    module: 'moderation',
    category: 'Moderation',
    label: 'Ban notice',
    description: 'The notice a member gets when they are banned.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('user', 'The member, as a mention', '@Jamie'),
      p('user.name', 'The member’s display name', 'Jamie'),
      p('moderator', 'The moderator, as a mention', '@Alex'),
      p('reason', 'The reason given', 'Repeated spam'),
      p('punishment', 'The action, as a noun', 'Ban'),
      p('duration', 'How long the ban lasts', 'Permanent'),
      p('case_id', 'The case number', '42'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Banned from {server}',
      description: '{user}, you were banned from **{server}** by {moderator}.',
      fields: [
        field('Reason', '{reason}'),
        field('Duration', '{duration}', true),
        field('Case', '#{case_id}', true),
      ],
      footerText: 'Case #{case_id} · {server}',
      timestamp: true,
    }),
  },
  {
    key: 'moderation.approval_request',
    module: 'moderation',
    category: 'Moderation',
    label: 'Approval request',
    description: 'The message that asks an approver to confirm a punishment.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('user', 'The member the action targets, as a mention', '@Jamie'),
      p('user.name', 'That member’s display name', 'Jamie'),
      p('user.id', 'That member’s ID', '123456789012345678'),
      p('moderator', 'The moderator asking, as a mention', '@Alex'),
      p('action', 'The action, as a verb', 'ban'),
      p('punishment', 'The action, as a noun', 'Ban'),
      p('reason', 'The reason given', 'Repeated spam'),
      p('duration', 'How long the action lasts', 'Permanent'),
      p('case_id', 'The case number', '42'),
      p('approval_id', 'The approval request number', '5'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Approval needed · case #{case_id}',
      description: '{moderator} wants to **{action}** {user}.\n\nCheck the case, then approve or deny it.',
      fields: [
        field('Member', '{user.name}', true),
        field('Duration', '{duration}', true),
        field('Reason', '{reason}'),
      ],
      footerText: 'Request #{approval_id} · {server}',
      timestamp: true,
    }),
  },
  {
    key: 'tickets.closed',
    module: 'tickets',
    category: 'Tickets',
    label: 'Ticket closed message',
    description: 'The message left in a ticket when it is closed.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('user', 'The member who opened the ticket, as a mention', '@Jamie'),
      p('user.name', 'That member’s display name', 'Jamie'),
      p('closed_by', 'Who closed the ticket, as a mention', '@Alex'),
      p('ticket_id', 'The ticket number', '18'),
      p('category', 'The ticket category name', 'Support'),
      p('reason', 'The close reason', 'Solved'),
      p('channel', 'The ticket channel, as a mention', '#ticket-18'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Ticket #{ticket_id} closed',
      description: '{channel} was closed by {closed_by}.',
      fields: [
        field('Opened by', '{user.name}', true),
        field('Category', '{category}', true),
        field('Reason', '{reason}'),
      ],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'applications.panel',
    module: 'applications',
    category: 'Applications',
    label: 'Application panel',
    description: 'The message with the Apply button that opens an application form.',
    supportsLiveUpdate: true,
    supportsWebhook: true,
    placeholders: [
      p('title', 'The panel title set in the dashboard', 'Join the team'),
      p('description', 'The panel description set in the dashboard', 'We are hiring moderators.'),
      p('form', 'The application form name', 'Moderator application'),
      p('status', 'Whether applications are open', 'Open'),
      p('server', 'Server name', 'Melon'),
      p('member_count', 'Current member count', '1,204'),
    ],
    defaultTemplate: message({
      title: '{title}',
      description: '{description}\n\nClick **Apply** below to open **{form}**.',
      fields: [field('Status', '{status}', true)],
      footerText: '{server} · {member_count} members',
    }),
  },
  {
    key: 'applications.accepted',
    module: 'applications',
    category: 'Applications',
    label: 'Application accepted',
    description: 'The message a member gets when their application is accepted.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('user', 'The applicant, as a mention', '@Jamie'),
      p('user.name', 'The applicant’s display name', 'Jamie'),
      p('application_id', 'The application number', '7'),
      p('form', 'The form they applied with', 'Moderator application'),
      p('position', 'The position they applied for', 'Moderator'),
      p('reviewer', 'The reviewer, as a mention', '@Alex'),
      p('note', 'Any note the reviewer added', 'Start on Monday.'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Application accepted',
      description: 'Congratulations {user}, your application for **{form}** was accepted.',
      fields: [
        field('Reviewed by', '{reviewer}', true),
        field('Application', '#{application_id}', true),
        field('Note', '{note}'),
      ],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'applications.denied',
    module: 'applications',
    category: 'Applications',
    label: 'Application denied',
    description: 'The message a member gets when their application is denied.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('user', 'The applicant, as a mention', '@Jamie'),
      p('user.name', 'The applicant’s display name', 'Jamie'),
      p('application_id', 'The application number', '7'),
      p('form', 'The form they applied with', 'Moderator application'),
      p('position', 'The position they applied for', 'Moderator'),
      p('reviewer', 'The reviewer, as a mention', '@Alex'),
      p('reason', 'Why it was denied', 'Not enough activity yet.'),
      p('note', 'Any note the reviewer added', 'Apply again next month.'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Application update',
      description: 'Thanks for applying, {user.name}. Your application for **{form}** was not accepted this time.',
      fields: [
        field('Reviewed by', '{reviewer}', true),
        field('Application', '#{application_id}', true),
        field('Reason', '{reason}'),
      ],
      footerText: '{server} · Apply again any time',
      timestamp: true,
    }),
  },
  {
    key: 'music.now_playing',
    module: 'music',
    category: 'Music',
    label: 'Now playing',
    description: 'The message posted when a track starts playing.',
    supportsLiveUpdate: true,
    supportsWebhook: true,
    placeholders: [
      p('title', 'The track title', 'Blinding Lights'),
      p('artist', 'The track artist', 'The Weeknd'),
      p('url', 'A link to the track', 'https://example.com/track'),
      p('duration', 'The track length', '3:20'),
      p('position', 'How far into the track it is', '0:42'),
      p('requester', 'Who asked for it, as a mention', '@Jamie'),
      p('queue_size', 'How many tracks are queued', '4'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Now playing · {title}',
      description: '**{artist}**\nRequested by {requester}',
      fields: [field('Duration', '{duration}', true), field('Queued', '{queue_size}', true)],
      footerText: '{server}',
    }),
  },
  {
    key: 'music.error',
    module: 'music',
    category: 'Music',
    label: 'Music error',
    description: 'The message shown when a track or a playlist cannot be played.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('reason', 'What went wrong, in plain words', 'Nothing matched that search.'),
      p('query', 'What was searched for or linked', 'lofi beats'),
      p('channel', 'The channel the request came from, as a mention', '#music'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Could not play that',
      description: '{reason}',
      fields: [field('Search', '{query}')],
      footerText: '{server}',
    }),
  },
  {
    key: 'system.permission_denied',
    module: 'system',
    category: 'System',
    label: 'Permission denied',
    description: 'The reply when someone uses a command they are not allowed to use.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('user', 'The member, as a mention', '@Jamie'),
      p('permission', 'The permission they are missing', 'Manage Server'),
      p('command', 'The command they tried, without the slash', 'warn'),
      p('channel', 'The channel, as a mention', '#general'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Not allowed',
      description: '{user}, you need **{permission}** to use **/{command}**.',
      footerText: '{server}',
    }),
  },
  {
    key: 'system.error',
    module: 'system',
    category: 'System',
    label: 'Error reply',
    description: 'The reply when a command fails for a reason the member cannot fix.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('command', 'The command that failed, without the slash', 'play'),
      p('reason', 'What went wrong, in plain words', 'The music server is offline.'),
      p('error_id', 'A reference for the logs', '9f2c41'),
      p('channel', 'The channel, as a mention', '#general'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Something went wrong',
      description: 'I could not finish that. {reason}',
      fields: [field('Command', '/{command}', true), field('Reference', '{error_id}', true)],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'system.cooldown',
    module: 'system',
    category: 'System',
    label: 'Cooldown reply',
    description: 'The reply when someone uses a command again too soon.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('user', 'The member, as a mention', '@Jamie'),
      p('command', 'The command on cooldown, without the slash', 'suggest'),
      p('remaining', 'How long is left to wait', '8 seconds'),
      p('every', 'How often the command may be used', '30 seconds'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Slow down',
      description: 'Wait **{remaining}** before using **/{command}** again.\n\nThis command can be used once every {every}.',
      footerText: '{server}',
    }),
  },
  {
    key: 'system.command_response',
    module: 'system',
    category: 'System',
    label: 'Command response',
    description: 'The default reply for a command that only needs a short confirmation.',
    supportsLiveUpdate: false,
    supportsWebhook: false,
    placeholders: [
      p('command', 'The command, without the slash', 'ping'),
      p('result', 'What the command produced', 'Pong! 42 ms'),
      p('user', 'The member, as a mention', '@Jamie'),
      p('channel', 'The channel, as a mention', '#general'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: '/{command}',
      description: '{result}',
      footerText: '{server}',
    }),
  },
  {
    key: 'monitoring.alert_down',
    module: 'monitoring',
    category: 'Monitoring',
    label: 'Monitor down alert',
    description: 'The alert posted when a monitor starts failing.',
    supportsLiveUpdate: false,
    supportsWebhook: true,
    placeholders: [
      p('monitor', 'The monitor name', 'Main website'),
      p('target', 'What is being checked', 'melondev.shop'),
      p('check_type', 'The kind of check', 'HTTP'),
      p('status', 'The reported status', '503 Service Unavailable'),
      p('error', 'What went wrong', 'The server did not respond in 10 seconds.'),
      p('duration', 'How long it has been failing', '4 minutes'),
      p('url', 'A link to the monitor or status page', 'https://melondev.shop'),
      p('incident_id', 'The incident number', '31'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: '{monitor} is down',
      description: 'The **{check_type}** check on `{target}` failed.\n\n{error}',
      fields: [
        field('Status', '{status}', true),
        field('Failing for', '{duration}', true),
        field('Target', '{target}'),
      ],
      footerText: 'Incident #{incident_id} · {server}',
      timestamp: true,
    }),
  },
  {
    key: 'monitoring.alert_up',
    module: 'monitoring',
    category: 'Monitoring',
    label: 'Monitor recovered alert',
    description: 'The alert posted when a monitor is healthy again.',
    supportsLiveUpdate: false,
    supportsWebhook: true,
    placeholders: [
      p('monitor', 'The monitor name', 'Main website'),
      p('target', 'What is being checked', 'melondev.shop'),
      p('check_type', 'The kind of check', 'HTTP'),
      p('status', 'The reported status', '200 OK'),
      p('duration', 'How long it was down', '4 minutes'),
      p('url', 'A link to the monitor or status page', 'https://melondev.shop'),
      p('incident_id', 'The incident number', '31'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: '{monitor} is back up',
      description: 'The **{check_type}** check on `{target}` is healthy again after **{duration}**.',
      fields: [field('Status', '{status}', true), field('Target', '{target}')],
      footerText: 'Incident #{incident_id} · {server}',
      timestamp: true,
    }),
  },
  {
    key: 'monitoring.alert_ssl',
    module: 'monitoring',
    category: 'Monitoring',
    label: 'Certificate expiring alert',
    description: 'The alert posted when a TLS certificate is close to expiring.',
    supportsLiveUpdate: false,
    supportsWebhook: true,
    placeholders: [
      p('monitor', 'The monitor name', 'Main website'),
      p('target', 'The host being checked', 'melondev.shop'),
      p('days', 'Days left before it expires', '12'),
      p('expires', 'The expiry date', '19 December 2026'),
      p('issuer', 'Who issued the certificate', 'Let’s Encrypt'),
      p('url', 'A link to the monitor', 'https://melondev.shop'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Certificate expiring for {monitor}',
      description: 'The certificate for `{target}` expires on **{expires}**, in {days} days.',
      fields: [field('Issuer', '{issuer}', true), field('Days left', '{days}', true)],
      footerText: '{server}',
      timestamp: true,
    }),
  },
  {
    key: 'accountability.alert',
    module: 'accountability',
    category: 'Accountability',
    label: 'Accountability alert',
    description: 'The notice posted when a tracked commitment, deadline or threshold is reached.',
    supportsLiveUpdate: false,
    supportsWebhook: true,
    placeholders: [
      p('user', 'The member being tracked, as a mention', '@Jamie'),
      p('user.name', 'That member’s display name', 'Jamie'),
      p('user.id', 'That member’s ID', '123456789012345678'),
      p('subject', 'What the alert is about', 'Weekly check-in'),
      p('detail', 'What happened, in plain words', 'The weekly check-in is due today.'),
      p('metric', 'What is being measured', 'Check-ins'),
      p('value', 'The current value', '0 of 1'),
      p('threshold', 'The value that triggers the alert', '1 per week'),
      p('deadline', 'When it is due', 'today at 20:00'),
      p('server', 'Server name', 'Melon'),
    ],
    defaultTemplate: message({
      title: 'Accountability check · {subject}',
      description: '{detail}',
      fields: [
        field('Member', '{user.name}', true),
        field('Metric', '{metric}', true),
        field('Value', '{value}', true),
        field('Threshold', '{threshold}', true),
        field('Due', '{deadline}'),
      ],
      footerText: '{server}',
      timestamp: true,
    }),
  },
];

// Core messages that make sense posted through a webhook (panels, announcements, public posts).
const WEBHOOK_CORE_KEYS = new Set([
  'verification.panel',
  'tickets.panel',
  'rolemenus.panel',
  'announcements.event',
  'announcements.schedule',
  'suggestions.post',
  'starboard.post',
  'giveaways.active',
  'giveaways.winner',
]);

// The nineteen core messages, unchanged apart from the shape every editor reads: one list of embeds.
const CORE_RESPONSE_DEFS = BOT_EMBED_DEFS.map((def) => ({
  ...def,
  source: 'core',
  supportsWebhook: WEBHOOK_CORE_KEYS.has(def.key),
  defaultTemplate: normalizeTemplate(def.defaultTemplate),
}));

export const UNIVERSAL_RESPONSE_DEFS = Object.freeze([
  ...CORE_RESPONSE_DEFS,
  ...EXTENDED_RESPONSE_DEFS.map((def) => ({ ...def, source: 'extended' })),
]);

const defsByKey = new Map(UNIVERSAL_RESPONSE_DEFS.map((def) => [def.key, def]));
const allowedCache = new Map();

const EXTRA_MODULE_LABELS = {
  verification: 'Verification',
  applications: 'Applications',
  system: 'System',
  monitoring: 'Monitoring',
  accountability: 'Accountability',
};

export function responseTemplateKeys() {
  return UNIVERSAL_RESPONSE_DEFS.map((def) => def.key);
}

export function getResponseTemplateDef(key) {
  return defsByKey.get(String(key ?? ''));
}

function requireDef(key) {
  const def = defsByKey.get(String(key ?? ''));
  if (!def) throw new UserError(`There is no response template called "${key}".`);
  return def;
}

function moduleLabel(module) {
  if (!module) return 'Core';
  const label = MODULES[module]?.label ?? EXTRA_MODULE_LABELS[module];
  if (label) return label;
  return `${String(module).slice(0, 1).toUpperCase()}${String(module).slice(1)}`;
}

// ---- Template normalization ------------------------------------------------------------------

function normalizeTimestamp(value) {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return false;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return false;
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (Number.isFinite(Date.parse(trimmed))) return trimmed;
  }
  return false;
}

function normalizeColor(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    const number = Math.max(0, Math.min(0xffffff, Math.trunc(value)));
    return `#${number.toString(16).padStart(6, '0')}`;
  }
  return text(value).trim();
}

function normalizeFields(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (Array.isArray(entry)) {
        return { name: text(entry[0]), value: text(entry[1]), inline: Boolean(entry[2]) };
      }
      if (!isObject(entry)) return null;
      return { name: text(entry.name), value: text(entry.value), inline: Boolean(entry.inline) };
    })
    .filter(Boolean);
}

function readImage(value) {
  if (isObject(value)) return text(value.url ?? value.link).trim();
  return text(value).trim();
}

// Reads an embed written either the dashboard way (authorName, footerText) or the YAML way
// (author: { name, url, icon }, footer: { text, icon }), so both editors share one shape.
function normalizeEmbed(raw) {
  const source = isObject(raw) ? raw : {};
  const author = source.author;
  const footer = source.footer;
  return {
    title: text(source.title),
    url: text(source.url ?? source.title_url ?? source.titleUrl),
    description: text(source.description ?? source.desc),
    color: normalizeColor(source.color ?? source.colour),
    authorName: text(
      source.authorName ?? source.author_name ?? (isObject(author) ? (author.name ?? author.text) : author),
    ),
    authorUrl: text(source.authorUrl ?? source.author_url ?? (isObject(author) ? author.url : '')),
    authorIcon: text(
      source.authorIcon ?? source.author_icon ?? (isObject(author) ? (author.icon ?? author.iconURL ?? author.icon_url) : ''),
    ),
    footerText: text(source.footerText ?? source.footer_text ?? (isObject(footer) ? footer.text : footer)),
    footerIcon: text(
      source.footerIcon ?? source.footer_icon ?? (isObject(footer) ? (footer.icon ?? footer.iconURL ?? footer.icon_url) : ''),
    ),
    thumbnail: readImage(source.thumbnail ?? source.thumbnail_url ?? source.thumbnailUrl),
    image: readImage(source.image ?? source.image_url ?? source.imageUrl),
    timestamp: normalizeTimestamp(source.timestamp),
    fields: normalizeFields(source.fields),
  };
}

function normalizeButtons(value) {
  if (!Array.isArray(value)) return [];
  const used = new Set();
  const out = [];
  value.forEach((raw, index) => {
    if (!isObject(raw)) return;
    const url = text(raw.url ?? raw.link).trim();
    const declared = text(raw.style ?? raw.type).trim().toLowerCase();
    const style = BUTTON_STYLES.includes(declared) ? declared : url ? 'link' : 'secondary';
    const label = text(raw.label ?? raw.text);
    const emoji = text(raw.emoji).trim();
    let customId = style === 'link' ? '' : text(raw.customId ?? raw.custom_id ?? raw.id).trim();
    if (style !== 'link' && !customId) {
      // Generated IDs stay unique so one button never swallows another's click.
      customId = `resp_btn:${index}`;
      let suffix = 2;
      while (used.has(customId)) {
        customId = `resp_btn:${index}_${suffix}`;
        suffix += 1;
      }
    }
    if (!label.trim() && !emoji && !url) return;
    if (customId) used.add(customId);
    out.push({
      label,
      style,
      url: style === 'link' ? url : '',
      customId: style === 'link' ? '' : customId,
      emoji,
      disabled: Boolean(raw.disabled),
      row: Number.isInteger(raw.row) && raw.row >= 0 && raw.row < 5 ? raw.row : null,
    });
  });
  return out;
}

function normalizeWebhook(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!isObject(value)) {
    throw new UserError('Webhook settings must be an object with a username and an avatar link.');
  }
  const username = text(value.username ?? value.name).trim();
  const avatarUrl = text(value.avatarUrl ?? value.avatar ?? value.avatar_url).trim();
  if (!username && !avatarUrl) return null;
  if (username.length > LIMITS.webhookName) {
    throw new UserError(`The webhook name must be ${LIMITS.webhookName} characters or fewer.`);
  }
  // A single placeholder is allowed here; the filled-in value is checked when the message is built.
  if (avatarUrl && !TOKEN_ONLY_RE.test(avatarUrl) && !isHttpUrl(avatarUrl)) {
    throw new UserError('The webhook avatar must be a link starting with http:// or https://.');
  }
  return { username, avatarUrl };
}

// One internal shape for every template: { content, embeds, buttons, webhook }. Accepts the single
// embed form the core messages are written in, the multi-embed form, the legacy `embed` key and a
// plain string.
export function normalizeTemplate(input) {
  if (input === undefined || input === null || input === '') {
    return { content: '', embeds: [], buttons: [], webhook: null };
  }
  if (typeof input === 'string') {
    return { content: input, embeds: [], buttons: [], webhook: null };
  }
  if (!isObject(input)) throw new UserError('The message template must be an object.');
  const source = input;
  let rawEmbeds = [];
  if (Array.isArray(source.embeds)) rawEmbeds = source.embeds;
  else if (isObject(source.embed)) rawEmbeds = [source.embed];
  else if (hasEmbedKeys(source)) rawEmbeds = [source];
  return {
    content: text(source.content),
    embeds: rawEmbeds.map(normalizeEmbed).filter(hasAnyEmbedVisual).slice(0, MAX_EMBEDS),
    buttons: normalizeButtons(source.buttons),
    webhook: normalizeWebhook(source.webhook),
  };
}

// Stored as a single flat embed whenever there is only one, so bot-embeds.js keeps reading the same
// row (and posting the same message) it wrote itself.
function serializeTemplate(template) {
  const out = { content: template.content };
  if (template.embeds.length === 1) Object.assign(out, template.embeds[0]);
  else if (template.embeds.length > 1) out.embeds = template.embeds;
  if (template.buttons.length > 0) out.buttons = template.buttons;
  if (template.webhook) out.webhook = template.webhook;
  return out;
}

function presentTemplate(template) {
  return {
    content: template.content,
    embeds: template.embeds.map((entry) => ({ ...entry, fields: entry.fields.map((f) => ({ ...f })) })),
    buttons: template.buttons.map((entry) => ({ ...entry })),
    webhook: template.webhook ? { ...template.webhook } : null,
  };
}

const parseJson = (raw, fallback = null) => {
  if (!raw) return fallback;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : fallback;
  } catch {
    return fallback;
  }
};

// Stored rows are re-checked on read, so a hand-edited or outdated value cannot break a message.
function storedTemplate(raw, def) {
  try {
    const stored = parseJson(raw, null);
    if (!stored) return normalizeTemplate(def.defaultTemplate);
    return normalizeTemplate(stored);
  } catch {
    return normalizeTemplate(def.defaultTemplate);
  }
}

// ---- Placeholders ----------------------------------------------------------------------------

export function getPlaceholdersForKey(key) {
  const def = requireDef(key);
  const seen = new Set();
  const out = [];
  for (const entry of [...GLOBAL_PLACEHOLDERS, ...def.placeholders]) {
    if (seen.has(entry.token)) continue;
    seen.add(entry.token);
    out.push({ token: entry.token, desc: entry.desc, sample: entry.sample });
  }
  return out;
}

function allowedTokens(key) {
  let set = allowedCache.get(key);
  if (!set) {
    set = new Set(getPlaceholdersForKey(key).map((entry) => entry.token.slice(1, -1)));
    allowedCache.set(key, set);
  }
  return set;
}

const tokensIn = (value) => [...value.matchAll(TOKEN_RE)].map((match) => match[1]);

// Every piece of text a placeholder can appear in, with a label the dashboard can point at.
function textFieldsOf(input) {
  const template = normalizeTemplate(input);
  const fields = [];
  if (template.content) fields.push(['content', template.content]);
  template.embeds.forEach((entry, index) => {
    const prefix = template.embeds.length > 1 ? `Embed ${index + 1} ` : '';
    for (const [name, value] of [
      ['title', entry.title],
      ['url', entry.url],
      ['description', entry.description],
      ['authorName', entry.authorName],
      ['authorUrl', entry.authorUrl],
      ['authorIcon', entry.authorIcon],
      ['footerText', entry.footerText],
      ['footerIcon', entry.footerIcon],
      ['thumbnail', entry.thumbnail],
      ['image', entry.image],
    ]) {
      if (value) fields.push([`${prefix}${name}`, value]);
    }
    entry.fields.forEach((item, position) => {
      if (item.name) fields.push([`${prefix}field ${position + 1} name`, item.name]);
      if (item.value) fields.push([`${prefix}field ${position + 1} value`, item.value]);
    });
  });
  template.buttons.forEach((entry, index) => {
    if (entry.label) fields.push([`Button ${index + 1} label`, entry.label]);
    if (entry.url) fields.push([`Button ${index + 1} url`, entry.url]);
  });
  if (template.webhook?.username) fields.push(['Webhook name', template.webhook.username]);
  if (template.webhook?.avatarUrl) fields.push(['Webhook avatar', template.webhook.avatarUrl]);
  return fields;
}

// Reports every placeholder a template uses and every one this message cannot fill. Nothing is
// substituted here, so the editor can show the raw text next to the problem.
export function validatePlaceholders(key, template) {
  const allowed = allowedTokens(requireDef(key).key);
  const used = new Set();
  const unsupported = [];
  const seen = new Set();
  for (const [where, value] of textFieldsOf(template)) {
    for (const name of tokensIn(value)) {
      used.add(`{${name}}`);
      if (allowed.has(name)) continue;
      const signature = `${name}@${where}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      unsupported.push({ token: `{${name}}`, field: where });
    }
  }
  return { valid: unsupported.length === 0, used: [...used].sort(), unsupported };
}

function requireValidPlaceholders(def, template) {
  const result = validatePlaceholders(def.key, template);
  if (result.valid) return result;
  const shown = result.unsupported.slice(0, 5).map((entry) => `${entry.token} in ${entry.field}`);
  const rest = result.unsupported.length - shown.length;
  const available = getPlaceholdersForKey(def.key).map((entry) => entry.token);
  throw new UserError(
    `"${def.label}" cannot use ${shown.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}. `
    + `Available placeholders: ${available.join(' ')}.`,
  );
}

const ALIASES = [
  ['member_count', ['count']],
  ['count', ['member_count']],
  ['username', ['user.name', 'user.tag']],
  ['user.name', ['username']],
  ['user_id', ['user.id']],
  ['user.id', ['user_id']],
  ['server_icon', ['server.icon']],
  ['server.icon', ['server_icon']],
];

function formatTimestamp(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return `<t:${Math.floor(now / 1000)}:F>`;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? `<t:${Math.floor(time / 1000)}:F>` : `<t:${Math.floor(now / 1000)}:F>`;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const milliseconds = value > 1e12 ? value : value * 1000;
    return `<t:${Math.floor(milliseconds / 1000)}:F>`;
  }
  const raw = String(value).trim();
  if (/^<t:\d+(?::[tTdDfFR])?>$/.test(raw)) return raw;
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return `<t:${Math.floor(parsed / 1000)}:F>`;
  return raw;
}

// Fills the aliases first, so {username} <-> {user.name}, {user_id} <-> {user.id},
// {member_count} <-> {count} and {server_icon} <-> {server.icon} always agree.
function resolveVars(vars, now = Date.now()) {
  const values = {};
  for (const [key, value] of Object.entries(vars ?? {})) {
    if (value === undefined || value === null) continue;
    values[key] = value;
  }
  for (const [target, sources] of ALIASES) {
    if (Object.hasOwn(values, target)) continue;
    for (const source of sources) {
      if (Object.hasOwn(values, source)) {
        values[target] = values[source];
        break;
      }
    }
  }
  values.timestamp = formatTimestamp(values.timestamp, now);
  return values;
}

function substitute(value, values, known) {
  return String(value).replace(TOKEN_RE, (match, name) => {
    if (Object.hasOwn(values, name)) return String(values[name]);
    return known.has(name) ? '' : match;
  });
}

// ---- Sample data -----------------------------------------------------------------------------

// Realistic preview data: the documented sample for every placeholder, then what the guild and the
// member actually say, so a test message reads like the real thing.
export function sampleResponseVars(key, { guild = null, member = null } = {}) {
  const def = requireDef(key);
  const vars = {};
  for (const entry of [...GLOBAL_PLACEHOLDERS, ...def.placeholders]) {
    vars[entry.token.slice(1, -1)] = entry.sample;
  }
  if (guild) {
    if (guild.name) vars.server = guild.name;
    const icon = typeof guild.iconURL === 'function' ? guild.iconURL({ size: 256 }) : null;
    if (icon) {
      vars.server_icon = icon;
      vars['server.icon'] = icon;
    }
    const count = Number.isFinite(guild.memberCount) ? guild.memberCount : null;
    if (count !== null) {
      const formatted = count.toLocaleString('en-US');
      vars.member_count = formatted;
      vars.count = formatted;
    }
  }
  if (member) {
    const id = String(member.id ?? '');
    const display = member.displayName ?? member.user?.username ?? 'Jamie';
    const username = member.user?.username ?? 'jamie';
    if (id) {
      vars.user = `<@${id}>`;
      vars['user.id'] = id;
      vars.user_id = id;
    }
    vars['user.name'] = display;
    vars.username = display;
    vars['user.tag'] = username;
    const avatar = typeof member.displayAvatarURL === 'function'
      ? member.displayAvatarURL({ size: 128 })
      : text(member.user?.displayAvatarURL?.({ size: 128 }) ?? '');
    if (avatar) vars['user.avatar'] = avatar;
  }
  return vars;
}

// ---- Rendering -------------------------------------------------------------------------------

function toneColor(guildId, tone) {
  const safe = TONES.includes(tone) ? tone : 'primary';
  let palette;
  try {
    palette = theme(guildId || null).colors;
  } catch {
    palette = theme(null).colors;
  }
  const value = palette?.[safe] ?? palette?.primary ?? 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const number = Math.max(0, Math.min(0xffffff, Math.trunc(value)));
    return `#${number.toString(16).padStart(6, '0')}`;
  }
  const raw = String(value ?? '').trim().replace(/^#/, '');
  return /^[0-9a-f]{6}$/i.test(raw) ? `#${raw.toLowerCase()}` : '#8fd14f';
}

// Substitutes every placeholder, drops what came out empty and truncates to Discord's limits. The
// result is the plain payload both the bot and a webhook can send, or null when nothing is left.
function renderTemplatePayload(key, template, vars, { guildId = null, tone = 'primary' } = {}) {
  const known = allowedTokens(key);
  const values = resolveVars(vars);
  const fill = (value) => substitute(value, values, known);
  const color = toneColor(guildId, tone);

  const embeds = template.embeds.slice(0, MAX_EMBEDS).map((entry) => ({
    title: truncate(fill(entry.title), LIMITS.title),
    url: fill(entry.url).trim(),
    description: truncate(fill(entry.description), LIMITS.description),
    color: entry.color || color,
    authorName: truncate(fill(entry.authorName), LIMITS.authorName),
    authorUrl: fill(entry.authorUrl).trim(),
    authorIcon: fill(entry.authorIcon).trim(),
    footerText: truncate(fill(entry.footerText), LIMITS.footerText),
    footerIcon: fill(entry.footerIcon).trim(),
    thumbnail: fill(entry.thumbnail).trim(),
    image: fill(entry.image).trim(),
    timestamp: entry.timestamp,
    fields: entry.fields
      .map((item) => ({
        name: truncate(fill(item.name), LIMITS.fieldName),
        value: truncate(fill(item.value), LIMITS.fieldValue),
        inline: item.inline,
      }))
      .filter((item) => item.name.trim() && item.value.trim())
      .slice(0, MAX_FIELDS),
  })).filter(hasAnyEmbedVisual);

  const buttons = template.buttons
    .map((entry) => {
      const label = truncate(fill(entry.label), LIMITS.buttonLabel);
      const url = fill(entry.url).trim();
      const emoji = fill(entry.emoji).trim();
      if (!label.trim() && !emoji) return null;
      if (entry.style === 'link' && !url) return null;
      return {
        label,
        style: entry.style,
        url: entry.style === 'link' ? url : '',
        customId: entry.style === 'link' ? '' : entry.customId,
        emoji,
        disabled: entry.disabled,
        row: entry.row,
      };
    })
    .filter(Boolean);

  const content = truncate(fill(template.content), LIMITS.content);
  const webhook = template.webhook
    ? {
      username: truncate(fill(template.webhook.username).trim(), LIMITS.webhookName),
      avatarUrl: fill(template.webhook.avatarUrl).trim(),
    }
    : null;

  if (!content.trim() && embeds.length === 0) return null;
  return { payload: { content, embeds, buttons }, webhook };
}

// The message options for channel.send, or null when the server turned this message off and asked
// for nothing in its place.
export function renderResponseTemplate(guildId, key, vars = {}, { tone = 'primary', useDefault = false } = {}) {
  const def = requireDef(key);
  const row = guildId
    ? sql('SELECT enabled, template_json FROM bot_embed_overrides WHERE guild_id = ? AND embed_key = ?').get(guildId, key)
    : null;
  let template;
  if (row && row.enabled) template = storedTemplate(row.template_json, def);
  else if (useDefault) template = normalizeTemplate(def.defaultTemplate);
  else return null;

  const rendered = renderTemplatePayload(def.key, template, vars, { guildId, tone });
  if (!rendered) return null;
  const built = buildDiscordMultiMessage(guildId || null, rendered.payload);
  return {
    key: def.key,
    content: built.content,
    embeds: built.embeds,
    components: built.components,
    allowedMentions: { parse: ['users', 'roles'] },
    payload: rendered.payload,
    webhook: rendered.webhook,
  };
}

// ---- Storage ---------------------------------------------------------------------------------

function trackedCounts(guildId) {
  const rows = sql('SELECT embed_key, COUNT(*) AS count FROM bot_embed_messages WHERE guild_id = ? GROUP BY embed_key')
    .all(guildId);
  return new Map(rows.map((row) => [row.embed_key, row.count]));
}

function presentConfig(def, row, tracked) {
  const template = row ? storedTemplate(row.template_json, def) : normalizeTemplate(def.defaultTemplate);
  const presented = presentTemplate(template);
  return {
    key: def.key,
    module: def.module,
    moduleLabel: moduleLabel(def.module),
    category: def.category,
    label: def.label,
    description: def.description,
    source: def.source ?? 'extended',
    supportsLiveUpdate: Boolean(def.supportsLiveUpdate),
    supportsWebhook: Boolean(def.supportsWebhook),
    placeholders: getPlaceholdersForKey(def.key),
    customized: Boolean(row),
    enabled: row ? Boolean(row.enabled) : true,
    template: presented,
    defaultTemplate: presentTemplate(normalizeTemplate(def.defaultTemplate)),
    webhook: presented.webhook,
    trackedMessages: tracked,
    updatedAt: row?.updated_at ?? null,
  };
}

export function listAllResponseTemplates(guildId) {
  if (!guildId) return [];
  const rows = new Map(
    sql('SELECT * FROM bot_embed_overrides WHERE guild_id = ?').all(guildId).map((row) => [row.embed_key, row]),
  );
  const counts = trackedCounts(guildId);
  return UNIVERSAL_RESPONSE_DEFS.map((def) => presentConfig(def, rows.get(def.key), counts.get(def.key) ?? 0));
}

export function getResponseTemplate(guildId, key) {
  const def = requireDef(key);
  const row = guildId
    ? sql('SELECT * FROM bot_embed_overrides WHERE guild_id = ? AND embed_key = ?').get(guildId, key)
    : null;
  const tracked = guildId
    ? sql('SELECT COUNT(*) AS count FROM bot_embed_messages WHERE guild_id = ? AND embed_key = ?').get(guildId, key).count
    : 0;
  return presentConfig(def, row, tracked);
}

// Everything a save has to prove before it touches the database: known placeholders only, a webhook
// only where the message can use one, and a message Discord will accept once the sample data is in.
function prepareTemplate(guildId, key, { enabled = true, template: input, webhook = undefined, strict = true } = {}) {
  const def = requireDef(key);
  const clean = normalizeTemplate(input === undefined ? def.defaultTemplate : input);
  // Nothing else in this file checks placeholders, so a strict save can never store a typo.
  if (strict) requireValidPlaceholders(def, clean);
  const hook = webhook === undefined ? clean.webhook : normalizeWebhook(webhook);
  if (hook && !def.supportsWebhook) {
    throw new UserError(`"${def.label}" is posted by the bot itself, so it cannot go through a webhook.`);
  }
  const rendered = renderTemplatePayload(def.key, { ...clean, webhook: hook }, sampleResponseVars(def.key), { guildId });
  if (!rendered) {
    throw new UserError('Add message text or embed content before saving, so the message is not empty.');
  }
  if (hook?.avatarUrl && !isHttpUrl(rendered.webhook.avatarUrl)) {
    throw new UserError('The webhook avatar must be a link starting with http:// or https://.');
  }
  validateMultiEmbedPayload(rendered.payload);
  return { def, template: { ...clean, webhook: hook } };
}

export function saveResponseTemplate(guildId, key, { enabled = true, template: input, webhook = undefined, strict = true } = {}) {
  if (!guildId) throw new UserError('Pick a server first.');
  const { template } = prepareTemplate(guildId, key, { enabled, template: input, webhook, strict });
  sql(
    `INSERT INTO bot_embed_overrides (guild_id, embed_key, enabled, template_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, embed_key) DO UPDATE SET
       enabled = excluded.enabled, template_json = excluded.template_json, updated_at = excluded.updated_at`,
  ).run(guildId, key, enabled ? 1 : 0, JSON.stringify(serializeTemplate(template)), Date.now());
  return getResponseTemplate(guildId, key);
}

export function resetResponseTemplate(guildId, key) {
  const def = requireDef(key);
  if (!guildId) throw new UserError('Pick a server first.');
  sql('DELETE FROM bot_embed_overrides WHERE guild_id = ? AND embed_key = ?').run(guildId, key);
  return getResponseTemplate(guildId, def.key);
}

// ---- Export and import -----------------------------------------------------------------------

function normalizeFormat(value, { fallback = 'json', label = 'export' } = {}) {
  const format = String(value ?? fallback).trim().toLowerCase();
  if (format === 'json' || format === 'yaml' || format === 'yml') return format === 'yml' ? 'yaml' : format;
  throw new UserError(`That ${label} format is not supported. Use json or yaml.`);
}

function normalizeKeyList(keys) {
  if (keys === undefined || keys === null || keys === '') return null;
  const list = Array.isArray(keys) ? keys : String(keys).split(',');
  const cleaned = [...new Set(list.map((key) => String(key).trim()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : null;
}

// A JSON or YAML document holding the chosen templates. Without `keys` it exports what the server
// has customised, or every template when nothing is customised yet, so an export is never empty.
export function exportResponseTemplates(guildId, { keys = null, format = 'json' } = {}) {
  if (!guildId) throw new UserError('Pick a server first.');
  const mode = normalizeFormat(format);
  const table = listAllResponseTemplates(guildId);  const wanted = normalizeKeyList(keys);
  let chosen;
  if (wanted) {
    chosen = wanted.map((key) => {
      const found = table.find((entry) => entry.key === key);
      if (!found) throw new UserError(`There is no response template called "${key}".`);
      return found;
    });
  } else {
    const customised = table.filter((entry) => entry.customized);
    chosen = customised.length > 0 ? customised : table;
  }

  const document = {
    kind: 'melon-response-templates',
    version: 1,
    exportedAt: new Date().toISOString(),
    templates: chosen.map((entry) => ({
      key: entry.key,
      enabled: entry.enabled,
      customized: entry.customized,
      template: entry.template,
    })),
  };
  if (mode === 'yaml') return stringifyYaml(document);
  return `${JSON.stringify(document, null, 2)}\n`;
}

function parseImportDocument(rawText, format) {
  const source = typeof rawText === 'string' ? rawText : '';
  const declared = String(format ?? 'auto').trim().toLowerCase();
  const mode = declared === 'auto' || declared === ''
    ? (/^[\s\uFEFF]*[\[{]/.test(source) ? 'json' : 'yaml')
    : normalizeFormat(declared, { label: 'import' });
  if (mode === 'json') {
    try {
      return JSON.parse(source.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new UserError(`The JSON could not be read: ${error.message}`);
    }
  }
  try {
    return parseYaml(source);
  } catch (error) {
    if (error?.name === 'YamlError') {
      throw new UserError(`The YAML could not be read on line ${error.line}: ${error.message}`);
    }
    throw new UserError(`The YAML could not be read: ${error?.message ?? 'unknown error'}`);
  }
}

// Reads one entry in any of the shapes an export, a hand-written file or a settings backup can use.
function importEntry(value, fallbackKey = null) {
  if (!isObject(value)) {
    return { key: fallbackKey, template: value, enabled: true, webhook: undefined };
  }
  const key = typeof value.key === 'string' && value.key.trim() ? value.key.trim() : fallbackKey;
  const hasTemplate = value.template !== undefined || value.payload !== undefined;
  const template = hasTemplate
    ? (value.template ?? value.payload)
    : (hasEmbedKeys(value) || 'content' in value || 'embeds' in value || 'buttons' in value ? value : undefined);
  return {
    key,
    template,
    enabled: value.enabled === undefined ? true : Boolean(value.enabled),
    webhook: Object.hasOwn(value, 'webhook') ? value.webhook : undefined,
  };
}

const DOCUMENT_KEYS = new Set(['kind', 'version', 'exportedAt', 'templates']);

function importEntries(parsed) {
  if (Array.isArray(parsed)) return parsed.map((entry) => importEntry(entry));
  if (!isObject(parsed)) throw new UserError('That file does not contain any response templates.');
  if (Array.isArray(parsed.templates)) return parsed.templates.map((entry) => importEntry(entry));
  if (isObject(parsed.templates)) {
    return Object.entries(parsed.templates).map(([key, value]) => importEntry(value, key));
  }
  return Object.entries(parsed)
    .filter(([key]) => !DOCUMENT_KEYS.has(key))
    .map(([key, value]) => importEntry(value, key));
}

// Applies a JSON or YAML document. Each template is checked on its own, so one bad entry is reported
// by key and the rest still import. `dryRun` reports exactly what would happen without saving.
export function importResponseTemplates(guildId, rawText, { format = 'auto', dryRun = false } = {}) {
  if (!guildId) throw new UserError('Pick a server first.');
  const source = typeof rawText === 'string' ? rawText : '';
  if (!source.trim()) throw new UserError('Paste the templates to import first.');
  const parsed = parseImportDocument(source, format);
  const entries = importEntries(parsed);
  if (entries.length === 0) throw new UserError('That file does not contain any response templates.');

  const results = [];
  let applied = 0;
  for (const entry of entries) {
    const key = entry.key ?? '';
    try {
      if (!key) throw new UserError('One of the templates has no key.');
      if (dryRun) {
        prepareTemplate(guildId, key, {
          enabled: entry.enabled,
          template: entry.template,
          webhook: entry.webhook,
          strict: true,
        });
      } else {
        saveResponseTemplate(guildId, key, {
          enabled: entry.enabled,
          template: entry.template,
          webhook: entry.webhook,
          strict: true,
        });
        applied += 1;
      }
      results.push({ key, ok: true, errors: [] });
    } catch (error) {
      results.push({ key, ok: false, errors: [error instanceof Error ? error.message : String(error)] });
    }
  }

  const failed = results.filter((entry) => !entry.ok).length;
  return {
    ok: failed === 0,
    dryRun: Boolean(dryRun),
    applied,
    skipped: failed,
    total: results.length,
    results,
  };
}

// ---- Test send -------------------------------------------------------------------------------

// Posts one template with sample data, or with a real member's details. Without a webhook the message
// comes from the bot; with one it goes through the server's own webhook, name and avatar included.
export async function sendTestResponse(guild, channelId, key, { templateOverride = null, webhookId = null, member = null } = {}) {
  const def = requireDef(key);
  if (!guild?.id) throw new UserError('Pick a server first.');

  let template;
  if (templateOverride !== undefined && templateOverride !== null) {
    template = normalizeTemplate(templateOverride);
  } else {
    const row = sql('SELECT template_json FROM bot_embed_overrides WHERE guild_id = ? AND embed_key = ?')
      .get(guild.id, def.key);
    template = row ? storedTemplate(row.template_json, def) : normalizeTemplate(def.defaultTemplate);
  }

  const vars = sampleResponseVars(def.key, { guild, member });
  const rendered = renderTemplatePayload(def.key, template, vars, { guildId: guild.id });
  if (!rendered) throw new UserError('That template is empty, so there is nothing to send.');
  validateMultiEmbedPayload(rendered.payload);

  if (webhookId) {
    if (!def.supportsWebhook) {
      throw new UserError(`"${def.label}" is posted by the bot itself, so it cannot be tested through a webhook.`);
    }
    const sent = await sendViaWebhook(guild, webhookId, rendered.payload, {
      username: rendered.webhook?.username || undefined,
      avatarUrl: rendered.webhook?.avatarUrl || undefined,
    });
    return {
      ok: true,
      key: def.key,
      viaWebhook: true,
      webhookId: sent.webhookId,
      webhookName: sent.webhookName,
      channelId: sent.channelId,
      messageId: sent.messageId,
      payload: sent.payload,
    };
  }

  if (!channelId) throw new UserError('Pick a channel to send the test message to.');
  let channel = guild.channels?.cache?.get?.(channelId) ?? null;
  if (!channel && typeof guild.channels?.fetch === 'function') {
    channel = await guild.channels.fetch(channelId).catch(() => null);
  }
  if (!channel || typeof channel.send !== 'function' || channel.isTextBased?.() === false) {
    throw new UserError('Pick a text channel I can post in.');
  }

  let sent;
  try {
    // Built the same way as the real message, so the test shows the buttons and layout members get.
    const built = buildDiscordMultiMessage(guild.id, rendered.payload);
    sent = await channel.send({
      content: built.content.trim() ? built.content : undefined,
      embeds: built.embeds,
      components: built.components,
      allowedMentions: built.allowedMentions,
    });
  } catch (error) {
    throw new UserError(`Discord would not accept the test message: ${error?.message ?? 'unknown error'}`);
  }
  return {
    ok: true,
    key: def.key,
    viaWebhook: false,
    channelId: String(channel.id),
    messageId: sent?.id ? String(sent.id) : null,
    payload: rendered.payload,
  };
}
