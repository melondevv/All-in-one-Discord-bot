// Optional split-bot profile registry for multi-bot or embedded deployments.
// Set BOT_PROFILE=mod | tickets | misc | all. Defaults to "all" (single all-in-one bot).
// Branding labels can be overridden without editing this file in `branding/profiles.json`.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VALID_PROFILES = Object.freeze(['mod', 'tickets', 'misc', 'all']);

const PROFILE_BRANDING_FIELDS = ['label', 'shortLabel', 'description', 'presenceText'];
const LOCAL_BRANDING_DIR = join(fileURLToPath(new URL('..', import.meta.url)), 'branding');

const SHARED_DASHBOARD_PAGES = [
  'overview', 'insights', 'appearance', 'modules', 'modulestudio', 'studio',
  'layout', 'responses', 'embeds', 'staff', 'permissions', 'audit', 'import', 'doctor',
];

function hubHost() {
  const raw = (process.env.HUB_URL || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function presenceFor(suffix) {
  const host = hubHost();
  return host ? `${host} • ${suffix}` : `/help • ${suffix}`;
}

const BASE_PROFILE_META = {
  mod: {
    key: 'mod',
    label: 'Moderation Bot',
    shortLabel: 'Moderation',
    description: 'Moderation, automod, honeypot trap, raid shield, logging, verification, reports, appeals, and staff accountability.',
    get presenceText() { return presenceFor('Moderation'); },
    featureKeys: new Set([
      'moderation',
      'modtools',
      'temproles',
      'automod',
      'honeypot',
      'logging',
      'verification',
      'punishContext',
      'approvals',
      'accountability',
      'staffmgmt',
      'caseCapture',
      'reportsFeature',
      'appealsFeature',
      'protectionTools',
      'shieldFeature',
      'owner',
    ]),
    moduleKeys: new Set([
      'moderation',
      'modtools',
      'approvals',
      'automod',
      'honeypot',
      'logging',
      'verification',
      'accountability',
      'staffmgmt',
      'monitoring',
    ]),
    dashboardPages: [
      ...SHARED_DASHBOARD_PAGES,
      'moderation', 'modtools', 'modcenter', 'punishments', 'approvals', 'automod', 'honeypot',
      'logging', 'shield', 'accountability', 'staffmgmt', 'members', 'monitoring', 'statuspages',
    ],
  },
  tickets: {
    key: 'tickets',
    label: 'Tickets Bot',
    shortLabel: 'Tickets',
    description: 'Support tickets, ticket panels, transcripts, modmail inbox, Discord applications, and auto-responses.',
    get presenceText() { return presenceFor('Support Tickets'); },
    featureKeys: new Set([
      'tickets',
      'partnerships',
      'modmailFeature',
      'applications',
      'autoresponder',
    ]),
    moduleKeys: new Set([
      'tickets',
      'partnerships',
      'modmail',
      'applications',
      'autoresponder',
    ]),
    dashboardPages: [
      ...SHARED_DASHBOARD_PAGES,
      'tickets', 'partnerships', 'inbox', 'applications', 'autoresponder', 'members',
    ],
  },
  misc: {
    key: 'misc',
    label: 'Event Bot',
    shortLabel: 'Event Bot',
    description: 'Website bridge, welcome & leave cards, invite tracker, counting, leveling, giveaways, role menus, temp voice, suggestions, schedules, Minecraft & games.',
    get presenceText() { return presenceFor('Events'); },
    featureKeys: new Set([
      'websiteBridge',
      'utility',
      'invites',
      'broadcasts',
      'newyear',
      'welcome',
      'leveling',
      'music',
      'giveaways',
      'tempvoice',
      'rolemenus',
      'suggestions',
      'sticky',
      'autothreads',
      'events',
      'workflows',
      'counting',
      'stats',
      'starboard',
      'schedules',
      'customcommands',
      'minecraft',
      'alerts',
      'fun',
      'games',
      'emojis',
      'communityPlus',
    ]),
    moduleKeys: new Set([
      'welcome',
      'invites',
      'broadcasts',
      'newyear',
      'leveling',
      'music',
      'giveaways',
      'tempvoice',
      'rolemenus',
      'suggestions',
      'stickies',
      'autothreads',
      'events',
      'workflows',
      'counting',
      'stats',
      'starboard',
      'schedules',
      'customcommands',
      'minecraft',
      'alerts',
      'fun',
      'games',
    ]),
    dashboardPages: [
      ...SHARED_DASHBOARD_PAGES,
      'welcome', 'invites', 'broadcasts', 'newyear', 'counting', 'leveling', 'starboard', 'rolemenus',
      'suggestions', 'autothreads', 'events', 'workflows', 'automation',
      'customcommands', 'commandbuilder', 'alerts', 'schedules', 'minecraft',
      'music', 'tempvoice', 'stats', 'games', 'members',
    ],
  },
  all: {
    key: 'all',
    label: 'All-in-One Bot',
    shortLabel: 'All-in-One',
    description: 'All-in-one Discord bot with moderation, honeypot trap, tickets, applications, leveling, role menus, music, games, and web dashboard.',
    get presenceText() { return presenceFor('Events'); },
    featureKeys: null,
    moduleKeys: null,
    dashboardPages: null,
  },
};

function cleanProfileText(value, max = 300) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

export function applyProfileOverrides(base, overrides) {
  const out = {};
  for (const [key, meta] of Object.entries(base)) {
    const raw = overrides && typeof overrides[key] === 'object' && !Array.isArray(overrides[key]) ? overrides[key] : null;
    if (!raw) {
      out[key] = meta;
      continue;
    }
    const next = { ...meta };
    for (const field of PROFILE_BRANDING_FIELDS) {
      const value = cleanProfileText(raw[field]);
      if (value) next[field] = value;
    }
    out[key] = next;
  }
  return out;
}

function loadProfileOverrides() {
  const file = join(LOCAL_BRANDING_DIR, 'profiles.json');
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (error) {
    console.warn(`[profiles] Ignoring branding/profiles.json: ${error.message}`);
    return {};
  }
}

export const PROFILE_META = Object.freeze(applyProfileOverrides(BASE_PROFILE_META, loadProfileOverrides()));

export function activeProfileKey(override) {
  const raw = (override ?? process.env.BOT_PROFILE ?? 'all').trim().toLowerCase();
  return VALID_PROFILES.includes(raw) ? raw : 'all';
}

export function activeProfile(override) {
  return PROFILE_META[activeProfileKey(override)];
}
