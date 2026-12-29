// Optional split-bot profile registry for multi-bot or embedded deployments.
// Set BOT_PROFILE=mod | tickets | misc | all. Defaults to "all" (single all-in-one bot).

export const VALID_PROFILES = Object.freeze(['mod', 'tickets', 'misc', 'all']);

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

export const PROFILE_META = Object.freeze({
  mod: {
    key: 'mod',
    label: 'Moderation Bot',
    shortLabel: 'Moderation',
    description: 'Moderation, automod, honeypot trap, raid shield, logging, verification, reports, appeals, and staff accountability.',
    get presenceText() { return presenceFor('Moderation'); },
    featureKeys: new Set([
      'moderation',
      'temproles',
      'automod',
      'honeypot',
      'logging',
      'verification',
      'punishContext',
      'approvals',
      'accountability',
      'caseCapture',
      'reportsFeature',
      'appealsFeature',
      'protectionTools',
      'shieldFeature',
      'owner',
    ]),
    moduleKeys: new Set([
      'moderation',
      'automod',
      'honeypot',
      'logging',
      'verification',
      'accountability',
      'monitoring',
    ]),
    dashboardPages: [
      ...SHARED_DASHBOARD_PAGES,
      'moderation', 'modcenter', 'punishments', 'approvals', 'automod', 'honeypot',
      'logging', 'shield', 'accountability', 'members', 'monitoring', 'statuspages',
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
      'modmailFeature',
      'applications',
      'autoresponder',
    ]),
    moduleKeys: new Set([
      'tickets',
      'modmail',
      'applications',
      'autoresponder',
    ]),
    dashboardPages: [
      ...SHARED_DASHBOARD_PAGES,
      'tickets', 'inbox', 'applications', 'autoresponder', 'members',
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
      'welcome', 'invites', 'counting', 'leveling', 'starboard', 'rolemenus',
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
});

export function activeProfileKey(override) {
  const raw = (override ?? process.env.BOT_PROFILE ?? 'all').trim().toLowerCase();
  return VALID_PROFILES.includes(raw) ? raw : 'all';
}

export function activeProfile(override) {
  return PROFILE_META[activeProfileKey(override)];
}
