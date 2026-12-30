// Every dashboard page: the settings form and the live Discord preview beside it.
// Previews use the bot's real message formats (see src/features/*) with the draft settings.
import {
  ago, alert, button, channelOptions, color, count, dcEmpty, discord, duration, emoji, fid, field, fill, group, h,
  icon, message, multi, number, pickEmoji, roleOptions, segmented, select, text, toggle, withApiBase, words,
} from '/ui.js';
import { auditPage, exportImportGroup } from '/pages/phase2.js';
import { embedsStudioPage } from '/pages/embeds-studio.js';
import { applicationsPage } from '/pages/applications.js';
import { membersPage } from '/pages/members.js';
import { approvalRequestsPage, moderationCenterPage, punishmentPresetsPage } from '/pages/moderation-center.js';
import { modtoolsPage } from '/pages/modtools.js';
import { broadcastsPage } from '/pages/broadcasts.js';
import { newyearPage } from '/pages/newyear.js';
import { renamerPage } from '/pages/renamer.js';
import { monitoringPage, statusPagesPage } from '/pages/monitoring.js';
import { customizationStudioPage } from '/pages/customization-studio.js';
import { layoutBuilderPage } from '/pages/layout-widgets.js';
import { responseEditorPage } from '/pages/response-editor.js';
import { commandBuilderPage, moduleStudioPage } from '/pages/module-studio.js';
import { accountabilityPage, granularPermsPage } from '/pages/accountability.js';
import { CONTROL_CENTER_PAGE } from '/pages/control-center.js';
import { shieldPage, supportInboxPage } from '/pages/support-shield.js';
import { automationToolsPage, serverDoctorPage } from '/pages/doctor-tools.js';
import { customCommandsPage, schedulesPage, starboardPage } from '/pages/phase4.js';
import { alertsPage, minecraftPage } from '/pages/phase5.js';
import { ticketsPage } from '/pages/tickets-v2.js';
import { partnershipsPage } from '/pages/partnerships.js';
import { autothreadsPage, eventsPage } from '/pages/community.js';
import { countingPage, statsPage } from '/pages/counting.js';
import { gamesPage } from '/pages/games.js';
import { invitesPage } from '/pages/invites.js';
import { permissionsPage } from '/pages/permissions.js';
import { setupWizard } from '/pages/wizard.js';
import { importPage } from '/pages/import.js';
import { workflowsPage } from '/pages/workflows.js';
import { insightsPage } from '/pages/insights.js';
import { staffPage } from '/pages/staff.js';
import { staffMgmtPage } from '/pages/staffmgmt.js';

export const GROUPS = ['Server', 'Customize', 'Safety', 'Community', 'Tools'];

export const MODULE_INFO = {
  moderation: ['gavel', 'Ban, kick, time out and warn members. Every action gets a numbered case.'],
  modtools: ['shield-alert', 'Ghost ping catcher, keyword alerts, bulk channel cleaner and inactive member reports.'],
  approvals: ['shield-check', 'Punishment requests that wait for staff approval before they run.'],
  automod: ['shield-alert', 'Removes invites, links, banned words, mass mentions, caps and spam.'],
  honeypot: ['shield-alert', 'Decoy channel that traps compromised accounts, purges spam, and sends a recovery DM.'],
  logging: ['scroll-text', 'Posts deleted and edited messages, joins, leaves, role changes and bans to a channel.'],
  welcome: ['hand', 'Greets new members, gives join roles and says goodbye.'],
  invites: ['user-plus', 'Tracks who invited each new member, counts leaves and fake accounts, and hands out reward roles.'],
  leveling: ['chevrons-up', 'Members earn XP by chatting and unlock reward roles.'],
  music: ['music', 'Plays music in voice channels. Needs a Lavalink server.'],
  tickets: ['ticket', 'Multi-category support tickets with intake forms, claim controls, ratings and transcripts.'],
  partnerships: ['users', 'Partnership tickets, staff approval, ping negotiation and automatic partner ad posts.'],
  broadcasts: ['send', 'Mass DM broadcasts with audience filters, paced delivery and opt-outs.'],
  newyear: ['calendar', 'Automatic New Year countdown and midnight messages in your server timezone.'],
  giveaways: ['gift', 'Giveaways members enter with a button. Start one with /giveaway start.'],
  tempvoice: ['mic', 'Joining a lobby channel creates a voice room the member controls.'],
  autoresponder: ['message-square-text', 'Replies automatically when a message matches a trigger.'],
  rolemenus: ['mouse-pointer-click', 'Messages with buttons, dropdowns, or reaction roles that give and remove roles.'],
  suggestions: ['lightbulb', 'Members post ideas with /suggest and vote on them.'],
  stickies: ['pin', 'Keeps a message at the bottom of a channel. Set one with /sticky create.'],
  autothreads: ['messages-square', 'Every message in chosen channels gets its own thread.'],
  events: ['calendar', 'Posts when Discord events are created, about to start, and starting.'],
  workflows: ['zap', 'When something happens, check conditions, then post, reply, DM or change a role.'],
  counting: ['hash', 'Count up one number at a time with reactions, high scores and edit/delete notices.'],
  stats: ['chart-column', 'Locked voice channels in a Server stats category showing live server counts.'],
  starboard: ['star', 'Highlights popular messages when they reach a reaction threshold.'],
  schedules: ['calendar-clock', 'Posts one-off or recurring announcements in any channel on a schedule.'],
  customcommands: ['code', 'Server-specific slash commands configured right from the dashboard.'],
  minecraft: ['gamepad-2', 'Live auto-updating Java and Bedrock server status embeds plus /mc lookup.'],
  alerts: ['radio', 'Automatic YouTube upload and Twitch live notifications.'],
  fun: ['dices', '8ball, coinflip, roll, rock paper scissors and choose.'],
  games: ['gamepad-2', 'Button games, party games, a daily Wordle and word scramble rounds.'],
  verification: ['check', 'Verification panel that grants a member role after confirmation.'],
  applications: ['file-text', 'Custom application forms, drafts, staff reviews and auto-role grants.'],
  monitoring: ['activity', 'Real-time uptime checks, incidents, Discord status panels and public status pages.'],
  accountability: ['shield-alert', 'Deterministic staff action tracking, abuse rules and management review cases.'],
  staffmgmt: ['users', 'Staff warnings, promotions with automatic announcements, performance reviews, applications and a points leaderboard.'],
  modmail: ['message-square', 'Private DM-to-thread support bridge with snippets, internal notes and transcripts.'],
};

const TONES = [
  ['primary', 'Main', 'Most embeds'],
  ['success', 'Success', 'Confirmations, joins and unbans'],
  ['error', 'Error', 'Errors, bans, kicks and deleted messages'],
  ['warning', 'Warning', 'Warnings, timeouts and automod'],
  ['info', 'Info', 'Information'],
];

const ACTIONS = {
  ban: ['Ban', 'error'], softban: ['Softban', 'error'], unban: ['Unban', 'success'], kick: ['Kick', 'error'],
  timeout: ['Timeout', 'warning'], untimeout: ['Timeout removed', 'success'], warn: ['Warning', 'warning'],
};

const PRESENCE = { online: ['Online', '#23a55a'], idle: ['Idle', '#f0b232'], dnd: ['Do not disturb', '#f23f43'], invisible: ['Invisible', '#80848e'] };
const ACTIVITY = { Playing: 'Playing ', Listening: 'Listening to ', Watching: 'Watching ', Competing: 'Competing in ', Custom: '' };

// ---- Preview helpers ------------------------------------------------------------------------

const bot = (ctx, props) => message({ author: ctx.bot, names: ctx.names, ...props });
const member = (ctx, props) => message({ author: ctx.member, names: ctx.names, ...props });
const note = (ctx, slot, words_, tone = 'primary') => ({ color: ctx.color(tone), text: `${ctx.e(slot)} ${words_}` });
const where = (ctx, channelId, missing) => (channelId ? { text: `#${ctx.channel(channelId) ?? 'deleted-channel'}` } : { icon: 'triangle-alert', text: missing });
const me = (ctx) => `<@${ctx.me.user.id}>`;
const bar = (position, total, size = 14) => {
  const filled = Math.min(size - 1, Math.round((position / total) * (size - 1)));
  return `${'▬'.repeat(filled)}●${'▬'.repeat(size - 1 - filled)}`;
};

// What `messagePayload` in src/features/welcome.js sends for a template.
function templateMessage(ctx, template, asEmbed) {
  const filled = fill(template, ctx.vars);
  if (!asEmbed) return { content: filled };
  return { content: template.includes('{user}') ? me(ctx) : null, embeds: [{ color: ctx.color('primary'), text: filled, thumbnail: ctx.member.avatar }] };
}

// ---- Shared groups --------------------------------------------------------------------------

function moduleOff(ctx, key) {
  if (ctx.get(`modules.${key}`)) return null;
  return alert('warn', 'power', `${ctx.me.modules[key].label} is off in this server. Switch it on next to the page title to use it.`);
}

export function colorsGroup(ctx, base, fallback) {
  return group('Colors', 'The stripe down the side of each embed. Empty fields use the default shown.',
    TONES.map(([tone, label, hint]) => color(ctx, `${base}.${tone}`, label, hint, fallback(tone))));
}

export function emojiGroup(ctx, base, { fallback, serverEmojis, appEmojis, intro }) {
  const { slots } = ctx.me;
  const groups = [...new Set(Object.values(slots).map((s) => s.group))];
  const current = groups.includes(ctx.ui.emojiTab) ? ctx.ui.emojiTab : groups[0];
  const show = (name) => {
    ctx.ui.emojiTab = name;
    ctx.refresh({ focus: `tab-${name}` });
  };
  const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Emoji groups',
    onkeydown: (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (step) show(groups[(groups.indexOf(current) + step + groups.length) % groups.length]);
    } },
  groups.map((name) => h('button', { type: 'button', role: 'tab', class: 'tab', id: `tab-${name}`, 'aria-selected': String(name === current), 'aria-controls': 'slot-panel', tabindex: name === current ? '0' : '-1', onclick: () => show(name) }, name)));
  const panel = h('div', { class: 'slots', id: 'slot-panel', role: 'tabpanel', 'aria-labelledby': `tab-${current}` },
    Object.entries(slots).filter(([, s]) => s.group === current).map(([key, s]) => {
      const path = `${base}.${key}`;
      const own = ctx.get(path);
      const id = fid(path);
      ctx.label(path, `${s.label} emoji`);
      return h('button', { type: 'button', class: 'slot', id, 'aria-label': `${s.label}: ${own ? 'custom emoji' : 'default emoji'}. Change it`,
        onclick: (e) => pickEmoji(e.currentTarget, { title: `${s.label} emoji`, serverEmojis, appEmojis, onPick: (code) => ctx.set(path, code, { refresh: true, focus: id }) }) },
      emoji(own || fallback(key)),
      h('span', { class: 'slot-text' }, h('span', { class: 'slot-label' }, s.label), h('span', { class: `slot-state${own ? ' custom' : ''}` }, own ? 'Custom' : 'Default')));
    }));
  return group('Emojis', intro, tabs, panel);
}

// Group checkboxes for picking which part of the emoji pack to upload.
function packPicker(ctx, chosen) {
  const { slots } = ctx.me;
  const groups = [...new Set(Object.values(slots).map((s) => s.group))];
  return h('div', { class: 'checks', role: 'group', 'aria-label': 'Emoji groups' }, groups.map((name) => h('label', { class: 'check' },
    h('input', { type: 'checkbox', id: `pack-${name}`, checked: chosen.has(name), onchange: (e) => {
      if (e.target.checked) chosen.add(name);
      else chosen.delete(name);
      ctx.refresh({ focus: `pack-${name}` });
    } }),
    h('span', null, name), h('span', { class: 'check-count' }, String(Object.values(slots).filter((s) => s.group === name).length)))));
}
const packKeys = (ctx, chosen) => Object.entries(ctx.me.slots).filter(([, s]) => chosen.has(s.group)).map(([key]) => key);
const plural = (n, word) => `${number(n)} ${word}${n === 1 ? '' : 's'}`;

function importGroup(ctx) {
  const { data } = ctx;
  const chosen = (ctx.ui.packGroups ??= new Set(['Status']));
  const keys = packKeys(ctx, chosen);
  const limit = [50, 100, 150, 250][data.guild.premiumTier] ?? 50;
  const statics = data.emojis.filter((e) => !e.code.startsWith('<a:'));
  const replacing = keys.filter((key) => statics.some((e) => e.name === `ui_${key}`)).length;
  const free = limit - statics.length;
  let blocked = null;
  if (!data.botPermissions.manageExpressions) blocked = 'The bot needs the Manage Expressions permission to upload emojis.';
  else if (ctx.dirty()) blocked = 'Save or reset your changes first. The pack is drawn in your saved colors.';
  else if (keys.length - replacing > free) blocked = `That needs ${keys.length - replacing} free emoji slots and this server has ${free}.`;
  const run = async (e) => {
    e.currentTarget.disabled = true;
    ctx.toast(`Drawing and uploading ${plural(keys.length, 'emoji')}. This can take a minute.`, 'info', 'loader-circle');
    try {
      const res = await ctx.post('/emojis/import', { slots: keys });
      data.emojis = res.emojis;
      ctx.applySaved(res.settings);
      if (res.error) ctx.toast(`Imported ${res.imported} of ${keys.length}, then Discord refused one: ${res.error}`, 'error');
      else ctx.toast(`Imported ${plural(res.imported, 'emoji')}. The bot uses them in this server now.`, 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
      ctx.refresh();
    }
  };
  return group('Emoji pack', `Draws the bot's icon set in this server's colors and uploads it as server emojis named ui_…, then uses them here. Importing again replaces the old copies. ${free} of ${limit} emoji slots are free.`,
    h('div', { class: 'field field-stacked' },
      packPicker(ctx, chosen),
      h('div', { class: 'action-row' },
        button(`Import ${plural(keys.length, 'emoji')}`, { kind: 'primary', icon: 'wand-sparkles', disabled: !keys.length || Boolean(blocked), onclick: run }),
        blocked && h('p', { class: 'field-hint' }, blocked))));
}

function themePreview(ctx) {
  return [
    bot(ctx, { embeds: [note(ctx, 'success', 'Your suggestion was posted in #suggestions.', 'success')] }),
    bot(ctx, { embeds: [{ color: ctx.color('error'), title: `${ctx.e('ban')} Case #42 · Ban`, footer: 'User ID 400000000000000042', fields: [
      { name: 'User', value: '@spammer (spammer)', inline: true }, { name: 'Moderator', value: me(ctx), inline: true }, { name: 'Reason', value: 'Posting scam links' }] }] }),
    bot(ctx, { content: '@new_member', embeds: [note(ctx, 'automod', 'Invite links are not allowed here.', 'warning')] }),
    bot(ctx, { embeds: [{ color: ctx.color('primary'), title: `${ctx.e('music')} Now playing`, text: `**[Night Drive](https://example.com)**\nSynthwave Radio\n\n\`1:24\` ${bar(84, 225)} \`3:45\`` }],
      buttons: [['pause'], ['skip'], ['stop', 'danger'], ['loop'], ['shuffle']].map(([slot, style]) => ({ emoji: ctx.e(slot), style })) }),
    bot(ctx, { embeds: [note(ctx, 'error', 'You need the Manage Server permission for that.', 'error')] }),
  ];
}

// ---- Cases and leaderboard ------------------------------------------------------------------

export function casesTable(cases) {
  if (!cases.length) return h('p', { class: 'empty' }, 'No cases yet. They appear here when a moderator uses /ban, /kick, /timeout or /warn.');
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, ['Case', 'Action', 'Member', 'Moderator', 'Reason', 'When'].map((name, i) => h('th', { scope: 'col', class: i === 0 ? 'num' : null }, name)))),
    h('tbody', null, cases.map((c) => {
      const [label, tone] = ACTIONS[c.action] ?? [c.action, 'muted'];
      return h('tr', { class: c.active ? null : 'revoked' },
        h('td', { class: 'num' }, `#${c.id}`),
        h('td', { class: 'nowrap' }, h('span', { class: `badge badge-${tone}` }, label), !c.active && h('span', { class: 'revoked-tag' }, 'Revoked')),
        h('td', null, c.user),
        h('td', null, c.moderator),
        h('td', { class: 'case-reason' }, c.reason || 'No reason given', c.duration && h('span', { class: 'muted' }, ` · ${duration(c.duration)}`)),
        h('td', { class: 'nowrap muted', title: new Date(c.createdAt).toLocaleString() }, ago(c.createdAt)));
    }))));
}

function loader(ctx, title, intro, load) {
  const body = h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Loading…');
  const section = h('section', { class: 'block' }, h('header', { class: 'block-head' }, h('h2', { class: 'pixel' }, title), intro && h('p', { class: 'group-intro' }, intro)), body);
  load(ctx).then((node) => body.replaceWith(node), (error) => body.replaceWith(alert('error', 'triangle-alert', error.message)));
  return section;
}

function leaderboard(ctx) {
  let page = 1;
  const rows = h('tbody');
  const more = button('Show more', { small: true });
  const add = (list) => {
    for (const r of list) {
      rows.append(h('tr', null,
        h('td', { class: 'num' }, `#${r.rank}`),
        h('td', null, h('span', { class: 'who' }, h('img', { class: 'avatar-sm', src: r.avatarUrl ?? 'https://cdn.discordapp.com/embed/avatars/0.png', alt: '', loading: 'lazy' }), r.name)),
        h('td', { class: 'num' }, number(r.level)),
        h('td', { class: 'num' }, number(r.xp))));
    }
    more.hidden = list.length < 25;
  };
  more.addEventListener('click', async () => {
    more.disabled = true;
    try {
      page += 1;
      add(await ctx.fetch(`/leaderboard?page=${page}`));
    } catch (error) {
      ctx.toast(error.message, 'error');
    }
    more.disabled = false;
  });
  return loader(ctx, 'Leaderboard', null, async () => {
    const first = await ctx.fetch('/leaderboard?page=1');
    if (!first.length) return h('p', { class: 'empty' }, 'Nobody has earned XP yet. Members earn it by chatting.');
    add(first);
    return h('div', null, h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, h('th', { scope: 'col', class: 'num' }, 'Rank'), h('th', { scope: 'col' }, 'Member'), h('th', { scope: 'col', class: 'num' }, 'Level'), h('th', { scope: 'col', class: 'num' }, 'XP'))),
      rows)), h('div', { class: 'action-row' }, more));
  });
}

// ---- Server pages ---------------------------------------------------------------------------

const fact = (label, value) => h('div', null, h('dt', null, label), h('dd', { class: 'mono' }, value));

const overview = {
  key: 'overview', label: 'Overview', icon: 'layout-dashboard', group: 'Server',
  render(ctx) {
    const { guild, stats, botPermissions: p, settings } = ctx.data;
    const perms = [
      [p.moderate, 'Ban, kick and time out members', 'For moderation commands and automod timeouts.'],
      [p.manageRoles, 'Manage roles', 'For join roles, level rewards, invite rewards and role menus.'],
      [p.manageGuild, 'Manage server', 'For tracking which invite each new member used.'],
      [p.manageChannels, 'Manage channels', 'For tickets, temporary voice rooms, /lock and /slowmode.'],
      [p.manageExpressions, 'Manage expressions', 'For the emoji pack and /emoji add.'],
    ];
    const missing = perms.filter(([has]) => !has).length;
    return [
      setupWizard(ctx),
      h('dl', { class: 'facts' },
        fact('Members', number(guild.memberCount)),
        fact('Cases', number(stats.cases)),
        fact('Members with XP', number(stats.ranked)),
        fact('Open tickets', number(stats.tickets)),
        fact('Running giveaways', number(stats.giveaways))),
      h('div', { class: 'overview-grid' },
        group('Permissions', missing ? `The bot is missing ${plural(missing, 'permission')}. Give its role ${missing === 1 ? 'it' : 'them'} in Server Settings › Roles.` : 'The bot has every permission it needs.',
          perms.map(([has, name, why]) => h('div', { class: 'check-row' },
            h('span', { class: has ? 'check-ok' : 'check-missing' }, icon(has ? 'check' : 'triangle-alert')),
            h('div', null, h('p', { class: 'check-name' }, name, h('span', { class: 'check-state' }, has ? 'Allowed' : 'Missing')), h('p', { class: 'field-hint' }, why))))),
        group('Modules', null, h('ul', { class: 'module-list' }, Object.entries(ctx.me.modules).map(([key, m]) => {
          const on = ctx.get(`modules.${key}`);
          const target = SECTION_KEYS.has(key) ? key : 'modules';
          const content = [icon(MODULE_INFO[key][0]), h('span', null, m.label), h('span', { class: `state ${on ? 'state-on' : 'state-off'}` }, on ? 'On' : 'Off')];
          return h('li', null, ctx.canView(target)
            ? h('a', { class: 'module-link', href: ctx.href(target) }, ...content)
            : h('span', { class: 'module-link module-link-static' }, ...content));
        })))),
      ctx.isManager && exportImportGroup(ctx),
      ctx.canView('moderation') && loader(ctx, 'Latest cases', null, async () => {
        const cases = await ctx.fetch('/cases');
        return h('div', null, casesTable(cases.slice(0, 8)), cases.length > 8 && h('p', { class: 'more-link' }, h('a', { href: ctx.href('moderation') }, `All ${cases.length} recent cases`)));
      }),
    ];
  },
};

const appearance = {
  key: 'appearance', label: 'Appearance', icon: 'palette', group: 'Server',
  intro: 'Customize the bot\'s live Discord status, colors, and emojis for this server. Anything left on default follows the bot-wide settings.',
  form: (ctx) => {
    const defP = ctx.me.botPresence || { defaultStatus: 'online', defaultType: 'Watching', defaultText: '' };
    return [
      group('Bot status & activity', 'What members see under the bot\'s name in Discord (Watching, Playing, Listening, Competing, or Custom). Supports {members} and {servers}.',
        select(ctx, 'appearance.presence.status', 'Online status', null,
          Object.entries(PRESENCE).map(([value, [label]]) => ({ value, label })),
          { none: `Default (${PRESENCE[defP.defaultStatus]?.[0] ?? defP.defaultStatus})`, empty: '' }),
        select(ctx, 'appearance.presence.type', 'Activity type', null,
          Object.keys(ACTIVITY).map((value) => ({ value, label: value === 'Custom' ? 'Custom status' : value })),
          { none: `Default (${defP.defaultType})`, empty: '' }),
        text(ctx, 'appearance.presence.text', 'Activity text', 'Shown right next to Watching / Playing / Listening, or by itself for Custom status.',
          { max: 128, placeholder: defP.defaultText || '/help · {members} members' })),
      colorsGroup(ctx, 'appearance.colors', (tone) => ctx.me.botPalette[tone]),
      emojiGroup(ctx, 'appearance.emojis', {
        fallback: (key) => ctx.me.botEmojis[key],
        serverEmojis: ctx.data.emojis,
        appEmojis: ctx.me.appEmojis,
        intro: 'Pick any emoji from this server or the bot, or paste one. Bots can use emojis from servers they are in.',
      }),
      importGroup(ctx),
    ];
  },
  preview: (ctx) => {
    const defP = ctx.me.botPresence || { defaultStatus: 'online', defaultType: 'Watching', defaultText: '' };
    const status = ctx.get('appearance.presence.status') || defP.defaultStatus || 'online';
    const type = ctx.get('appearance.presence.type') || defP.defaultType || 'Watching';
    const rawActivity = ctx.get('appearance.presence.text') || defP.defaultText || '';
    const activity = rawActivity
      .replaceAll('{members}', String(ctx.data?.guild?.memberCount ?? 100))
      .replaceAll('{servers}', '1');
    return [
      h('div', { class: 'dc dc-member' },
        h('span', { class: 'dc-member-avatar' },
          h('img', { src: ctx.bot.avatar, alt: '' }),
          h('span', { class: 'dc-status', style: { '--status': PRESENCE[status]?.[1] ?? '#80848e' }, title: PRESENCE[status]?.[0] })),
        h('span', null,
          h('span', { class: 'dc-member-name' }, ctx.bot.name, h('span', { class: 'dc-tag' }, 'APP')),
          activity && h('span', { class: 'dc-member-activity' }, `${ACTIVITY[type] ?? ''}${activity}`))),
      discord(...themePreview(ctx)),
    ];
  },
};

const modules = {
  key: 'modules', label: 'Modules', icon: 'sliders-horizontal', group: 'Server',
  intro: 'Switch whole features on or off for this server. Commands of a module that is off tell members it is turned off.',
  form: (ctx) => group(null, null, Object.entries(ctx.me.modules).map(([key, m]) => {
    const path = `modules.${key}`;
    const id = ctx.label(path, m.label);
    return h('div', { class: 'field module-row' },
      h('span', { class: 'module-icon' }, icon(MODULE_INFO[key][0])),
      h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: id }, m.label), h('p', { class: 'field-hint', id: `${id}-hint` }, MODULE_INFO[key][1])),
      h('div', { class: 'field-control field-inline' },
        SECTION_KEYS.has(key) && ctx.canView(key) && h('a', { class: 'btn btn-ghost btn-small', href: ctx.href(key) }, 'Settings'),
        h('input', { type: 'checkbox', role: 'switch', class: 'switch', id, checked: ctx.get(path), 'aria-describedby': `${id}-hint`, onchange: (e) => ctx.set(path, e.target.checked) })));
  })),
};

const moderation = {
  key: 'moderation', module: 'moderation', label: 'Moderation', icon: 'gavel', group: 'Safety',
  intro: 'Moderators use /ban, /kick, /timeout, /warn, /purge, /lock and /slowmode. Every punishment gets a numbered case.',
  form: (ctx) => [moduleOff(ctx, 'moderation'), group(null, null,
    toggle(ctx, 'moderation.dmOnAction', 'Message members when they are punished', 'They get a DM with the reason and duration just before it happens.'),
    toggle(ctx, 'moderation.requireReason', 'Require a reason', 'Moderators must give a reason for every ban, kick, timeout and warning.'))],
  preview(ctx) {
    const log = ctx.get('logging.modChannel') || ctx.get('logging.channel');
    return [
      bot(ctx, { where: where(ctx, log, 'No log channel. Pick one on the Logging page.'), embeds: [{ color: ctx.color('warning'), title: `${ctx.e('timeout')} Case #12 · Timeout`, footer: 'User ID 400000000000000042', fields: [
        { name: 'User', value: '@spammer (spammer)', inline: true }, { name: 'Moderator', value: me(ctx), inline: true }, { name: 'Duration', value: '1h', inline: true }, { name: 'Reason', value: 'Spamming in #general' }] }] }),
      ctx.get('moderation.dmOnAction') && bot(ctx, { where: { icon: 'message-square', text: 'Direct message to the member' }, embeds: [{ color: ctx.color('warning'), text: `${ctx.e('timeout')} You were timed out in **${ctx.vars.server}**.`, fields: [
        { name: 'Reason', value: 'Spamming in #general' }, { name: 'Duration', value: '1h' }] }] }),
    ];
  },
  extra: (ctx) => loader(ctx, 'Recent cases', 'The last 50. Revoked warnings stay listed, struck through.', async () => casesTable(await ctx.fetch('/cases'))),
};

const automod = {
  key: 'automod', module: 'automod', label: 'Automod', icon: 'shield-alert', group: 'Safety',
  intro: 'Deletes rule-breaking messages as they are sent or edited. Members with Manage Messages are only checked for scam links.',
  form(ctx) {
    const a = ctx.get('automod');
    return [moduleOff(ctx, 'automod'),
      group('Filters', null,
        toggle(ctx, 'automod.scamLinks', 'Scam links', 'Delete links to known phishing sites, like fake Nitro or Steam gifts. Uses a public list that updates every 6 hours. Applies to everyone, staff too, because scams come from hacked accounts.'),
        toggle(ctx, 'automod.invites', 'Server invites', 'Delete discord.gg invite links.'),
        toggle(ctx, 'automod.links', 'Links', 'Delete messages with links.', { refresh: true }),
        a.links && words(ctx, 'automod.allowedDomains', 'Allowed sites', 'One domain per line. Subdomains are allowed too, so github.com also allows docs.github.com.', { placeholder: 'youtube.com\ngithub.com', rows: 3 }),
        words(ctx, 'automod.words', 'Banned words', 'One per line. Only whole words match, so "ass" does not catch "class".', { placeholder: 'one word per line' }),
        count(ctx, 'automod.mentions', 'Mention limit', 'Delete messages that mention more people or roles than this. 0 turns it off.', { min: 0, max: 50 }),
        toggle(ctx, 'automod.caps', 'All caps', 'Delete messages of 12 or more letters that are mostly capitals.'),
        toggle(ctx, 'automod.spam', 'Spam', 'Delete the 6th message a member sends within 5 seconds.')),
      group('Punishment', null,
        segmented(ctx, 'automod.action', 'After deleting', 'Warnings and timeouts create a case.', [['delete', 'Only delete'], ['warn', 'Warn'], ['timeout', 'Time out']], { refresh: true }),
        a.action === 'timeout' && count(ctx, 'automod.timeoutMinutes', 'Timeout length', null, { min: 1, max: 40_320, unit: 'minutes' }),
        count(ctx, 'automod.minAccountAgeDays', 'Minimum account age', 'Kick accounts younger than this when they join. 0 turns it off.', { min: 0, max: 365, unit: 'days' })),
      group('Exceptions', null,
        multi(ctx, 'automod.exemptRoles', 'Ignored roles', 'Members with any of these roles are not checked.', roleOptions(ctx.data)),
        multi(ctx, 'automod.exemptChannels', 'Ignored channels', null, channelOptions(ctx.data, ['text', 'announcement', 'forum', 'voice']))),
    ];
  },
  preview(ctx) {
    const a = ctx.get('automod');
    const rule = [
      [a.invites, 'Come hang out: discord.gg/abc123', 'Invite links are not allowed here.'],
      [a.links, 'free stuff https://example.com', 'Links are not allowed here.'],
      [a.words.length > 0, `you are a ${a.words[0] ?? ''}`, 'That word is not allowed here.'],
      [a.mentions > 0, Array.from({ length: Math.min(a.mentions, 6) }, (_, i) => `@user${i + 1}`).join(' '), 'Too many mentions in one message.'],
      [a.caps, 'WHY IS NOBODY ANSWERING ME', "Please don't write in all caps."],
      [a.spam, 'spam spam spam', 'Slow down, you are sending messages too fast.'],
    ].find(([on]) => on);
    const items = [];
    if (!rule) items.push(dcEmpty('shield', 'Every filter is off, so automod has nothing to delete.'));
    else {
      items.push(member(ctx, { content: rule[1], footnote: 'Deleted by automod' }));
      items.push(bot(ctx, { content: me(ctx), embeds: [note(ctx, 'automod', rule[2], 'warning')], footnote: 'Removed after 6 seconds' }));
    }
    if (a.minAccountAgeDays > 0) {
      items.push(bot(ctx, { where: { icon: 'message-square', text: 'Direct message to a new account' }, embeds: [note(ctx, 'automod', `Your account is too new to join **${ctx.vars.server}**. Accounts must be at least ${a.minAccountAgeDays} days old.`, 'warning')] }));
    }
    return items;
  },
};

const HONEYPOT_PURGE_OPTIONS = [
  ['0', "Don't delete older messages"],
  ['3600', 'Last 1 hour'],
  ['21600', 'Last 6 hours'],
  ['86400', 'Last 24 hours (recommended)'],
  ['604800', 'Last 7 days'],
];

const HONEYPOT_ACTION_VERBS = {
  softban: 'softbanned',
  kick: 'kicked',
  timeout: 'timed out',
  ban: 'banned',
};

const honeypot = {
  key: 'honeypot', module: 'honeypot', label: 'Honeypot trap', icon: 'shield-alert', group: 'Safety',
  intro: 'Catches compromised accounts and spam bots (such as fake giveaway or scam image spammers) in a decoy channel like #dont-send-messages, DMs them a password-reset warning with a rejoin invite, and softbans them to purge their spam.',
  form(ctx) {
    const hp = ctx.get('honeypot');
    const enabled = Boolean(ctx.get('modules.honeypot'));
    const busy = Boolean(ctx.ui.honeypotBusy);
    const canRejoin = hp.action === 'softban' || hp.action === 'kick';
    const pickedChannelName = hp.channel ? ctx.channel(hp.channel) : null;
    const savedChannelId = ctx.data?.settings?.honeypot?.channel ?? null;
    const cleanNewName = (hp.channelName || 'dont-send-messages').replace(/^#/, '').trim() || 'dont-send-messages';

    const createChannel = async () => {
      const latest = ctx.get('honeypot');
      const nameToCreate = (latest.channelName || 'dont-send-messages').replace(/^#/, '').trim() || 'dont-send-messages';
      ctx.ui.honeypotBusy = true;
      ctx.refresh();
      try {
        const res = await ctx.post('/honeypot/setup', {
          channelName: nameToCreate,
          action: latest.action,
          honeypot: latest,
        });
        if (res.channels) ctx.data.channels = res.channels;
        ctx.applySaved(res.settings);
        ctx.toast(`Created #${res.channel.name}, posted the warning embed, and turned Honeypot trap on.`, 'success');
      } catch (error) {
        ctx.toast(error.message, 'error');
      } finally {
        ctx.ui.honeypotBusy = false;
        ctx.refresh();
      }
    };

    const configureExistingChannel = async () => {
      const latest = ctx.get('honeypot');
      if (!latest.channel) {
        ctx.toast('Pick a channel first or create a new one.', 'error');
        return;
      }
      ctx.ui.honeypotBusy = true;
      ctx.refresh();
      try {
        const res = await ctx.post('/honeypot/setup', {
          channel: latest.channel,
          action: latest.action,
          honeypot: latest,
        });
        if (res.channels) ctx.data.channels = res.channels;
        ctx.applySaved(res.settings);
        ctx.toast(`Configured #${res.channel.name}, posted the warning embed, and turned Honeypot trap on.`, 'success');
      } catch (error) {
        ctx.toast(error.message, 'error');
      } finally {
        ctx.ui.honeypotBusy = false;
        ctx.refresh();
      }
    };

    const purgeId = ctx.label('honeypot.deleteMessageSeconds', 'Purge recent messages');
    const purgeSelect = h('select', {
      class: 'select',
      id: purgeId,
      onchange: (e) => ctx.set('honeypot.deleteMessageSeconds', Number.parseInt(e.target.value, 10)),
    }, HONEYPOT_PURGE_OPTIONS.map(([val, label]) => h('option', { value: val }, label)));
    const knownPurge = HONEYPOT_PURGE_OPTIONS.some(([val]) => val === String(hp.deleteMessageSeconds));
    if (!knownPurge) purgeSelect.append(h('option', { value: String(hp.deleteMessageSeconds) }, `${hp.deleteMessageSeconds} seconds`));
    purgeSelect.value = String(hp.deleteMessageSeconds);

    const createBlocked = !ctx.data.botPermissions.manageChannels
      ? 'The bot needs Manage Channels to create a new channel automatically (you can still pick an existing text channel above).'
      : null;
    const isSamePostedChannel = Boolean(hp.channel && hp.channel === savedChannelId && hp.messageId);
    const postButtonLabel = isSamePostedChannel
      ? 'Save & update warning embed'
      : pickedChannelName
        ? `Use #${pickedChannelName} & post warning`
        : 'Post warning embed';

    return [
      moduleOff(ctx, 'honeypot'),
      group('Setup & trap channel', 'Set up the honeypot directly from the dashboard in one click — create a new decoy channel (like #dont-send-messages) or select an existing channel to post the warning embed and activate protection.',
        h('div', { class: 'field field-stacked' },
          savedChannelId && enabled
            ? alert('info', 'shield-check', `Honeypot trap is active in #${ctx.channel(savedChannelId) ?? 'deleted-channel'}. Anyone who types there will be ${HONEYPOT_ACTION_VERBS[hp.action] ?? 'softbanned'}.`)
            : alert('warn', 'shield-alert', 'Not set up yet. Click the button below to create #dont-send-messages (or pick an existing channel), post the warning embed, and enable the trap.')),
        text(ctx, 'honeypot.channelName', 'New trap channel name', 'Used when creating a brand-new decoy channel with one click.', { max: 100, placeholder: 'dont-send-messages', refresh: false }),
        select(ctx, 'honeypot.channel', 'Or use an existing text channel', 'Pick an existing channel instead of creating a new one.', channelOptions(ctx.data, ['text']), { none: 'Create new channel instead', refresh: true }),
        h('div', { class: 'field field-stacked' },
          h('div', { class: 'action-row' },
            button(busy ? 'Setting up…' : `Create #${cleanNewName} & enable trap`, {
              kind: hp.channel ? 'secondary' : 'primary',
              icon: busy ? 'loader-circle' : 'plus',
              disabled: busy || Boolean(createBlocked),
              onclick: createChannel,
            }),
            hp.channel && button(busy ? 'Posting…' : postButtonLabel, {
              kind: 'primary',
              icon: busy ? 'loader-circle' : 'upload',
              disabled: busy,
              onclick: configureExistingChannel,
            })),
          createBlocked && h('p', { class: 'field-hint' }, createBlocked),
          !createBlocked && h('p', { class: 'field-hint' }, 'Automatically saves your trap text, DM, and punishment settings before creating the channel and posting the warning embed.'))),
      group('Punishment', 'Softban bans the account briefly to wipe all of its spam messages across the server, then immediately unbans it so real users can rejoin after securing their account.',
        segmented(ctx, 'honeypot.action', 'Action on message', null, [
          ['softban', 'Softban'],
          ['kick', 'Kick'],
          ['timeout', 'Timeout'],
          ['ban', 'Ban'],
        ], { refresh: true }),
        (hp.action === 'softban' || hp.action === 'ban') && field({
          id: purgeId,
          label: 'Purge recent messages',
          hint: 'Deletes the account\'s spam messages across every channel in the server.',
          control: purgeSelect,
        }),
        hp.action === 'timeout' && count(ctx, 'honeypot.timeoutMinutes', 'Timeout length', null, { min: 1, max: 40_320, unit: 'minutes' })),
      group('Recovery DM', 'Sent right before the member is removed so anyone whose account was hacked knows to reset their password and how to come back.',
        toggle(ctx, 'honeypot.sendDm', 'DM trapped members', 'Sends a private message explaining what happened before kicking/softbanning them.', { refresh: true }),
        hp.sendDm && canRejoin && toggle(ctx, 'honeypot.includeInvite', 'Include a rejoin server invite', 'Creates a single-use 24h invite automatically (or uses your custom invite link below).', { refresh: true }),
        hp.sendDm && canRejoin && hp.includeInvite && !hp.inviteUrl && ctx.data.botPermissions.createInvite === false && h('div', { class: 'field field-stacked' },
          alert('warn', 'triangle-alert', 'The bot is missing the Create Instant Invite permission, so it cannot auto-generate recovery invites. Grant that permission or paste a custom invite link below.')),
        hp.sendDm && canRejoin && hp.includeInvite && text(ctx, 'honeypot.inviteUrl', 'Custom invite link (optional)', 'Leave empty to automatically create a single-use invite from your server.', { type: 'url', max: 200, placeholder: 'https://discord.gg/…' }),
        hp.sendDm && text(ctx, 'honeypot.dmTitle', 'DM title', null, { max: 256, tokens: ['user.name', 'server', 'channel', 'action'] }),
        hp.sendDm && text(ctx, 'honeypot.dmMessage', 'DM message', 'Tell the member to change their password, enable 2FA, and check Authorized Apps.', { multiline: true, rows: 5, max: 2000, tokens: ['user', 'user.name', 'server', 'channel', 'action', 'invite'] })),
      group('Channel warning embed', 'The warning message posted inside the trap channel so real humans do not type there.',
        text(ctx, 'honeypot.embedTitle', 'Warning title', null, { max: 256 }),
        text(ctx, 'honeypot.embedDescription', 'Warning description', 'Edit the warning text, then click "Save & update warning embed" above to refresh it in Discord.', { multiline: true, rows: 4, max: 2000 })),
      group('Exceptions & logging', 'Control who is skipped and where catches are logged.',
        toggle(ctx, 'honeypot.ignoreStaff', 'Ignore server staff', 'Skips members with Administrator, Manage Server, or Manage Messages. Turn off to also catch hacked staff accounts (role hierarchy still applies).'),
        multi(ctx, 'honeypot.exemptRoles', 'Exempt roles', 'Members with any of these roles will never trigger the trap.', roleOptions(ctx.data)),
        select(ctx, 'honeypot.logChannel', 'Log channel override', 'Leave empty to use your Moderation log channel from Logging.', channelOptions(ctx.data), { none: 'Use Moderation log channel' })),
    ];
  },
  preview(ctx) {
    const hp = ctx.get('honeypot');
    const trapName = ctx.channel(hp.channel) ?? (hp.channelName || 'dont-send-messages');
    const actionVerb = HONEYPOT_ACTION_VERBS[hp.action] ?? 'softbanned';
    const canRejoin = hp.action === 'softban' || hp.action === 'kick';
    const sampleInvite = hp.includeInvite && canRejoin ? (hp.inviteUrl || 'https://discord.gg/recover-invite') : '';
    const dmVars = { ...ctx.vars, channel: trapName, action: actionVerb, invite: sampleInvite };
    const dmTitle = fill(hp.dmTitle || 'You were {action} from {server}', dmVars);
    const dmText = fill(hp.dmMessage || '', dmVars).replace(/\n{3,}/g, '\n\n').trim();
    const dmFields = [];
    if (sampleInvite && !(hp.dmMessage || '').includes('{invite}')) {
      dmFields.push({ name: 'Rejoin after securing your account', value: `Once you have reset your password and enabled 2FA, you can rejoin here:\n${sampleInvite}` });
    }
    if (hp.action === 'timeout') {
      dmFields.push({ name: 'Timeout length', value: duration((hp.timeoutMinutes || 60) * 60_000), inline: true });
    }
    const logChannelId = hp.logChannel || ctx.get('logging.modChannel') || ctx.get('logging.channel');
    const items = [
      bot(ctx, {
        where: hp.channel ? where(ctx, hp.channel) : { text: `#${trapName} (not created yet)` },
        embeds: [{
          color: ctx.color('error'),
          title: `${ctx.e('warning')} ${hp.embedTitle || 'DO NOT SEND MESSAGES HERE'}`,
          text: hp.embedDescription || 'Anyone who sends a message here will be automatically removed.',
        }],
      }),
      hp.sendDm && bot(ctx, {
        where: { icon: 'message-square', text: 'Direct message to trapped member' },
        content: sampleInvite || null,
        embeds: [{
          color: ctx.color('error'),
          title: `${ctx.e('warning')} ${dmTitle}`,
          text: dmText,
          fields: dmFields,
        }],
      }),
      bot(ctx, {
        where: where(ctx, logChannelId, 'No log channel. Pick one here or on Logging.'),
        embeds: [{
          color: ctx.color('error'),
          title: `${ctx.e('automod')} Honeypot trap triggered`,
          fields: [
            { name: 'User', value: '@compromised_user (compromised_user)', inline: true },
            { name: 'Action', value: `${ACTIONS[hp.action]?.[0] ?? 'Softban'} (Case #43)`, inline: true },
            { name: 'Channel', value: `#${trapName}`, inline: true },
            { name: 'DM Sent', value: hp.sendDm ? (sampleInvite ? 'Yes (with rejoin invite)' : 'Yes') : 'Off', inline: true },
            { name: 'Message Sent', value: 'CLAIM FREE GIFT NOW!! Attachments: promo.png' },
          ],
          footer: 'User ID 400000000000000043',
        }],
      }),
    ];
    return items.filter(Boolean);
  },
  extra: (ctx) => loader(ctx, 'Recent honeypot catches', 'Compromised or spam accounts caught by the trap channel.', async () => {
    const all = await ctx.fetch('/cases');
    const trapped = all.filter((c) => c.action === 'softban' || String(c.reason ?? '').startsWith('Honeypot trap'));
    if (!trapped.length) return h('p', { class: 'empty' }, 'No accounts have triggered the honeypot trap yet.');
    return casesTable(trapped);
  }),
};

const logging = {
  key: 'logging', module: 'logging', label: 'Logging', icon: 'scroll-text', group: 'Safety',
  intro: 'Keeps a record of what happens in the server. Only admins should be able to see the log channels.',
  form: (ctx) => [moduleOff(ctx, 'logging'),
    group('Channels', null,
      select(ctx, 'logging.channel', 'Log channel', 'Where every event goes.', channelOptions(ctx.data)),
      select(ctx, 'logging.modChannel', 'Moderation log', 'Cases, bans and automod go here instead, if set.', channelOptions(ctx.data), { none: 'Same as the log channel' })),
    group('Events', null,
      toggle(ctx, 'logging.messages', 'Messages', 'Deleted, edited and bulk deleted messages.'),
      toggle(ctx, 'logging.members', 'Joins and leaves'),
      toggle(ctx, 'logging.moderation', 'Moderation', 'Cases, bans, unbans and automod actions.'),
      toggle(ctx, 'logging.roles', 'Members', 'Nickname and role changes.'),
      toggle(ctx, 'logging.voice', 'Voice', 'Joining, leaving and moving between voice channels.'),
      multi(ctx, 'logging.ignoredChannels', 'Ignored channels', 'Message events from these channels are not logged.', channelOptions(ctx.data, ['text', 'announcement', 'forum', 'voice'])))],
  preview(ctx) {
    const l = ctx.get('logging');
    if (!l.channel && !l.modChannel) return dcEmpty('scroll-text', 'Pick a log channel to start logging.');
    const at = where(ctx, l.channel, 'No log channel');
    const items = [
      l.messages && bot(ctx, { where: at, embeds: [{ color: ctx.color('error'), text: `${ctx.e('purge')} **Message deleted** in #general\n\nhas anyone seen the patch notes`, author: { name: ctx.member.name, icon: ctx.member.avatar } }] }),
      l.members && bot(ctx, { where: at, embeds: [{ color: ctx.color('success'), text: `${ctx.e('join')} ${me(ctx)} (${ctx.me.user.username}) **joined** · member #${number(ctx.vars.count)}`, footer: `ID ${ctx.me.user.id}` }] }),
      l.moderation && bot(ctx, { where: where(ctx, l.modChannel || l.channel, 'No log channel'), embeds: [{ color: ctx.color('error'), text: `${ctx.e('ban')} @spammer (spammer) **was banned** by ${me(ctx)}` }] }),
    ].filter(Boolean);
    return items.length ? items : dcEmpty('scroll-text', 'Every event is switched off.');
  },
};

const MEMBER_TOKENS = ['user', 'user.name', 'user.tag', 'server', 'count'];
const WELCOME_TOKENS = [...MEMBER_TOKENS, 'inviter', 'invites'];

const welcome = {
  key: 'welcome', module: 'welcome', label: 'Welcome', icon: 'hand', group: 'Community',
  intro: 'Greets new members, gives them roles and posts a goodbye when they leave.',
  form(ctx) {
    const w = ctx.get('welcome');
    const blocked = ctx.dirty() ? 'Save your changes first.' : !w.channel ? 'Pick a welcome channel first.' : null;
    const test = async (e) => {
      e.currentTarget.disabled = true;
      try {
        await ctx.post('/welcome/test', {});
        ctx.toast(`Sent a test welcome to #${ctx.channel(w.channel)}, as if you just joined.`, 'success');
      } catch (error) {
        ctx.toast(error.message, 'error');
      }
      ctx.refresh();
    };
    return [moduleOff(ctx, 'welcome'),
      group('Welcome message', null,
        select(ctx, 'welcome.channel', 'Channel', null, channelOptions(ctx.data), { none: 'Off' }),
        text(ctx, 'welcome.message', 'Message', 'Placeholders are filled in for each member. {inviter} (display name, no ping) and {invites} require the Invite tracker module.', { multiline: true, max: 2000, tokens: WELCOME_TOKENS }),
        toggle(ctx, 'welcome.embed', 'Send as an embed', "Shows the member's avatar. Welcome and goodbye messages both use this."),
        toggle(ctx, 'welcome.card', 'Attach a welcome image card', "Renders a PNG banner styled in this server's theme colors.", { refresh: true }),
        w.card && segmented(ctx, 'welcome.cardStyle', 'Card style', null, [['accent', 'Accent'], ['minimal', 'Minimal'], ['pixel', 'Pixel']], { refresh: true }),
        w.card && text(ctx, 'welcome.cardTitle', 'Card title', null, { max: 80, tokens: WELCOME_TOKENS }),
        w.card && text(ctx, 'welcome.cardSubtitle', 'Card subtitle', null, { max: 120, tokens: WELCOME_TOKENS }),
        text(ctx, 'welcome.dm', 'Private message', 'Sent to new members in their DMs. Leave empty to send none.', { multiline: true, max: 2000, tokens: WELCOME_TOKENS, placeholder: 'Read #rules to get started!' }),
        h('div', { class: 'field field-stacked' }, h('div', { class: 'action-row' },
          button('Send a test', { icon: 'message-square', disabled: Boolean(blocked), onclick: test }),
          h('p', { class: 'field-hint' }, blocked ?? 'Posts the welcome message for you in the welcome channel.')))),
      group('Goodbye message', null,
        select(ctx, 'welcome.leaveChannel', 'Channel', null, channelOptions(ctx.data), { none: 'Off' }),
        text(ctx, 'welcome.leaveMessage', 'Message', null, { multiline: true, max: 2000, tokens: MEMBER_TOKENS })),
      group('Join roles', 'Roles above the bot\'s own role can\'t be given, so they are greyed out.',
        multi(ctx, 'welcome.autoroles', 'Roles for new members', 'Given when they join, or once they accept the rules if the server uses membership screening.', roleOptions(ctx.data, { assignable: true }), { max: 10 }),
        multi(ctx, 'welcome.botRoles', 'Roles for new bots', null, roleOptions(ctx.data, { assignable: true }), { max: 5 })),
    ];
  },
  preview(ctx) {
    const w = ctx.get('welcome');
    let welcomeNode;
    if (!w.channel) {
      welcomeNode = dcEmpty('hand', 'The welcome message is off. Pick a channel to turn it on.');
    } else if (w.card) {
      const qs = new URLSearchParams({
        style: w.cardStyle,
        title: w.cardTitle,
        subtitle: w.cardSubtitle,
        color: ctx.color('primary'),
      });
      const nextUrl = ctx.asset(`/api/guilds/${ctx.data.guild.id}/cards/welcome.png?${qs}`);
      if (!ctx.ui.welcomeCardUrl) ctx.ui.welcomeCardUrl = nextUrl;
      else if (ctx.ui.welcomeCardPending !== nextUrl) {
        ctx.ui.welcomeCardPending = nextUrl;
        clearTimeout(ctx.ui.welcomeCardTimer);
        ctx.ui.welcomeCardTimer = setTimeout(() => {
          ctx.ui.welcomeCardUrl = nextUrl;
          const img = document.querySelector('.stage .dc-card-welcome');
          if (img) img.src = nextUrl;
        }, 300);
      }
      const filled = fill(w.message, ctx.vars);
      welcomeNode = w.embed
        ? bot(ctx, {
          where: where(ctx, w.channel),
          content: w.message.includes('{user}') ? me(ctx) : null,
          embeds: [{ color: ctx.color('primary'), text: filled, image: ctx.ui.welcomeCardUrl }],
        })
        : bot(ctx, {
          where: where(ctx, w.channel),
          content: filled,
          attachments: [{ url: ctx.ui.welcomeCardUrl, alt: 'Welcome card preview' }],
        });
      const img = welcomeNode.querySelector('.dc-embed-img, .dc-attachment');
      img?.classList.add('dc-card-welcome');
    } else {
      welcomeNode = bot(ctx, { where: where(ctx, w.channel), ...templateMessage(ctx, w.message, w.embed) });
    }
    return [
      welcomeNode,
      w.dm.trim() && bot(ctx, { where: { icon: 'message-square', text: 'Direct message to the new member' }, ...templateMessage(ctx, w.dm, w.embed) }),
      w.leaveChannel && bot(ctx, { where: where(ctx, w.leaveChannel), ...templateMessage(ctx, w.leaveMessage, w.embed) }),
    ];
  },
};

const leveling = {
  key: 'leveling', module: 'leveling', label: 'Leveling', icon: 'chevrons-up', group: 'Community',
  intro: 'Members earn XP for chatting and for time in voice. /rank shows progress and /leaderboard the top members.',
  form(ctx) {
    const l = ctx.get('leveling');
    const roles = roleOptions(ctx.data, { assignable: true });
    return [moduleOff(ctx, 'leveling'),
      group('Level-up message', null,
        toggle(ctx, 'leveling.rankCard', 'Show visual PNG rank card for /rank', "Renders a custom rank card in this server's colors instead of a plain embed.", { refresh: true }),
        segmented(ctx, 'leveling.announce', 'Announce in', null, [['current', 'Same channel'], ['channel', 'One channel'], ['dm', 'DM'], ['off', 'Nowhere']], { refresh: true }),
        l.announce === 'channel' && select(ctx, 'leveling.channel', 'Channel', null, channelOptions(ctx.data)),
        l.announce !== 'off' && text(ctx, 'leveling.message', 'Message', null, { multiline: true, rows: 2, max: 1000, tokens: [...MEMBER_TOKENS, 'level'] })),
      group('XP', null,
        count(ctx, 'leveling.xpMin', 'Least XP per message', null, { min: 1, max: 500 }),
        count(ctx, 'leveling.xpMax', 'Most XP per message', 'Each message gives a random amount between the two.', { min: 1, max: 500 }),
        count(ctx, 'leveling.cooldown', 'Cooldown', 'Messages sent sooner than this after the last rewarded one give no XP.', { min: 0, max: 3600, unit: 'seconds' }),
        multi(ctx, 'leveling.ignoredChannels', 'No XP in these channels', null, channelOptions(ctx.data, ['text', 'announcement', 'forum', 'voice'])),
        multi(ctx, 'leveling.ignoredRoles', 'No XP for these roles', null, roleOptions(ctx.data))),
      group('Voice XP', 'Members earn XP for the time they spend in a voice channel with someone else.',
        toggle(ctx, 'leveling.voiceXp', 'Earn XP in voice', 'Self-muted members still earn. Deafened members, bots, the AFK channel and anyone alone in a channel do not.', { refresh: true }),
        l.voiceXp && count(ctx, 'leveling.voiceXpAmount', 'XP per minute', 'Given for each minute in voice. Level-ups use the same message and reward roles.', { min: 1, max: 100 })),
      group('Reward roles', 'Roles given when a member reaches a level.',
        l.rewards.map((r, i) => h('div', { class: 'item item-reward' },
          count(ctx, `leveling.rewards.${i}.level`, 'Level', null, { min: 1, max: 1000, compact: true }),
          select(ctx, `leveling.rewards.${i}.role`, 'Role', null, roles, { none: 'Pick a role', compact: true }),
          button(null, { kind: 'ghost', icon: 'trash-2', aria: `Remove the level ${r.level} reward`, onclick: () => ctx.set('leveling.rewards', l.rewards.filter((_, j) => j !== i), { refresh: true }) }))),
        h('div', { class: 'field field-stacked' }, h('div', { class: 'action-row' },
          button('Add a reward', { icon: 'plus', disabled: l.rewards.length >= 50, onclick: () => ctx.set('leveling.rewards', [...l.rewards, { level: (l.rewards.at(-1)?.level ?? 0) + 5, role: null }], { refresh: true, focus: fid(`leveling.rewards.${l.rewards.length}.level`) }) }))),
        l.rewards.length > 0 && toggle(ctx, 'leveling.stackRewards', 'Keep earlier rewards', 'When off, members only keep the role for their highest reward.')),
    ];
  },
  preview(ctx) {
    const l = ctx.get('leveling');
    const items = [];
    if (l.announce === 'off') {
      items.push(dcEmpty('chevrons-up', 'Level-ups are not announced. Members can still check /rank.'));
    } else {
      const at = { current: { text: 'In the channel where they chatted' }, dm: { icon: 'message-square', text: 'Direct message to the member' } }[l.announce] ?? where(ctx, l.channel, 'Pick a channel');
      items.push(
        member(ctx, { content: 'gg everyone, that was a close one' }),
        bot(ctx, { where: at, embeds: [{ color: ctx.color('primary'), text: `${ctx.e('level')} ${fill(l.message, { ...ctx.vars, level: 5 })}` }] }),
      );
    }
    if (l.rankCard) {
      const rankUrl = ctx.asset(`/api/guilds/${ctx.data.guild.id}/cards/rank.png?color=${encodeURIComponent(ctx.color('primary'))}`);
      items.push(bot(ctx, {
        attachments: [{ url: rankUrl, alt: 'Rank card preview' }],
        footnote: 'Reply to /rank',
      }));
    }
    return items;
  },
  extra: (ctx) => leaderboard(ctx),
};

const rolemenus = {
  key: 'rolemenus', module: 'rolemenus', label: 'Role menus', icon: 'mouse-pointer-click', group: 'Community',
  intro: 'Messages with buttons, a dropdown, or reaction roles. Picking or reacting gives the role; picking again or unreacting removes it.',
  form(ctx) {
    const menus = ctx.get('rolemenus.menus');
    const roles = roleOptions(ctx.data, { assignable: true });
    const publish = async (i, e) => {
      e.currentTarget.disabled = true;
      try {
        const res = await ctx.post(`/rolemenus/${i}/publish`, {});
        ctx.applySaved(res.settings);
        ctx.toast(`Posted the menu in #${ctx.channel(menus[i].channel)}.`, 'success');
      } catch (error) {
        ctx.toast(error.message, 'error');
        ctx.refresh();
      }
    };
    const addColors = async (e) => {
      e.currentTarget.disabled = true;
      try {
        const res = await ctx.post('/rolemenus/colors', {});
        if (res.roles) ctx.data.roles = res.roles;
        ctx.applySaved(res.settings);
        ctx.toast('Created 10 color roles and a color menu. Pick a channel and post it.', 'success');
      } catch (error) {
        ctx.toast(error.message, 'error');
        ctx.refresh();
      }
    };
    return [moduleOff(ctx, 'rolemenus'),
      ...menus.map((menu, i) => {
        const base = `rolemenus.menus.${i}`;
        const isReactions = menu.style === 'reactions';
        const maxItems = isReactions ? 20 : 25;
        const itemKind = menu.style === 'dropdown' ? 'Option' : isReactions ? 'Reaction' : 'Button';
        const addLabel = menu.style === 'dropdown' ? 'Add an option' : isReactions ? 'Add a reaction role' : 'Add a button';
        const missingReactionEmoji = isReactions && menu.roles.some((r) => r.role && !String(r.emoji || '').trim());
        const blocked = ctx.dirty()
          ? 'Save your changes first.'
          : !menu.channel
            ? 'Pick a channel first.'
            : !menu.roles.some((r) => r.role)
              ? 'Add a role first.'
              : missingReactionEmoji
                ? 'Pick an emoji for every reaction role before posting.'
                : null;
        return group(menu.title || `Menu ${i + 1}`, menu.messageId ? 'Posted. Publishing again updates the same message.' : 'Not posted yet.',
          select(ctx, `${base}.channel`, 'Channel', null, channelOptions(ctx.data)),
          text(ctx, `${base}.title`, 'Title', null, { max: 256, required: true }),
          text(ctx, `${base}.description`, 'Description', null, { multiline: true, rows: 2, max: 2000 }),
          segmented(ctx, `${base}.style`, 'Shown as', isReactions ? 'Members react with an emoji on the message to get or remove the role. The bot auto-reacts when published.' : null,
            [['buttons', 'Buttons'], ['dropdown', 'Dropdown'], ['reactions', 'Reactions']], { refresh: true }),
          toggle(ctx, `${base}.single`, 'One role at a time', 'Picking a role takes the menu\'s other roles away. Good for name colors.', { refresh: true }),
          select(ctx, `${base}.requiredRole`, 'Who can use it', 'For example your server booster role, to make colors a booster perk.', roleOptions(ctx.data), { none: 'Everyone' }),
          menu.roles.map((r, j) => h('div', { class: 'item item-role' },
            select(ctx, `${base}.roles.${j}.role`, `${itemKind} ${j + 1} role`, null, roles, { none: 'Pick a role', compact: true, refresh: true }),
            text(ctx, `${base}.roles.${j}.label`, 'Label', null, { max: 80, placeholder: ctx.role(r.role) ?? 'Role name', compact: true }),
            emojiButton(ctx, `${base}.roles.${j}.emoji`),
            button(null, { kind: 'ghost', icon: 'trash-2', aria: `Remove ${itemKind.toLowerCase()} ${j + 1}`, onclick: () => ctx.set(`${base}.roles`, menu.roles.filter((_, k) => k !== j), { refresh: true }) }))),
          h('div', { class: 'field field-stacked' }, h('div', { class: 'action-row' },
            button(addLabel, { icon: 'plus', disabled: menu.roles.length >= maxItems, onclick: () => ctx.set(`${base}.roles`, [...menu.roles, { role: null, label: '', emoji: '' }], { refresh: true, focus: fid(`${base}.roles.${menu.roles.length}.role`) }) }),
            button(menu.messageId ? 'Update the message' : 'Post the menu', { kind: 'primary', icon: 'upload', disabled: Boolean(blocked), onclick: (e) => publish(i, e) }),
            button('Delete menu', { kind: 'ghost', icon: 'trash-2', onclick: () => ctx.set('rolemenus.menus', menus.filter((_, k) => k !== i), { refresh: true }) }),
            blocked && h('p', { class: 'field-hint' }, blocked))));
      }),
      h('div', { class: 'action-row' }, button('New role menu', { icon: 'plus', disabled: menus.length >= 20, onclick: () => ctx.set('rolemenus.menus', [...menus, { channel: null, title: 'Pick your roles', description: 'React or click to add or remove a role.', messageId: null, style: 'buttons', single: false, requiredRole: null, roles: [] }], { refresh: true }) }),
        button('Add a color menu', { icon: 'palette', disabled: menus.length >= 20 || ctx.dirty(), onclick: (e) => addColors(e) }),
        ctx.dirty() ? h('p', { class: 'field-hint' }, 'Save your changes before adding a color menu.') : menus.length === 0 && h('p', { class: 'field-hint' }, 'No role menus yet. Create buttons, a dropdown, or reaction roles — or add a color menu.')),
    ];
  },
  preview(ctx) {
    const menus = ctx.get('rolemenus.menus');
    if (!menus.length) return dcEmpty('mouse-pointer-click', 'Create a menu to see it here.');
    return menus.slice(0, 3).map((menu) => {
      const picks = menu.roles.filter((r) => r.role).map((r) => ({ roleId: r.role, label: r.label || ctx.role(r.role) || 'Role', emoji: r.emoji }));
      const dropdown = menu.style === 'dropdown';
      const reactions = menu.style === 'reactions';
      let embedText = menu.description || '';
      if (reactions && picks.length) {
        const legend = picks.map((p) => `${p.emoji || '✨'} — **${p.label}** (<@&${p.roleId}>)`).join('\n');
        embedText = embedText ? `${embedText}\n\n${legend}` : legend;
      }
      return bot(ctx, {
        where: where(ctx, menu.channel, 'No channel picked'),
        embeds: [{ color: ctx.color('primary'), title: menu.title, text: embedText }],
        buttons: dropdown || reactions ? [] : picks,
        select: dropdown ? { placeholder: menu.single ? 'Pick one…' : 'Pick roles…', options: picks } : null,
        reactions: reactions ? picks.filter((p) => p.emoji).map((p) => ({ emoji: p.emoji, count: 1 })) : [],
        footnote: [reactions && 'Bot auto-reacts on publish', menu.single && 'One at a time', menu.requiredRole && `Only for @${ctx.role(menu.requiredRole) ?? 'deleted-role'}`].filter(Boolean).join(' · ') || null,
      });
    });
  },
};

// A small emoji button for role menu buttons (stores a unicode or custom emoji code).
function emojiButton(ctx, path) {
  const id = ctx.label(path, 'Emoji');
  const value = ctx.get(path);
  return h('div', { class: 'field field-stacked field-compact' },
    h('div', { class: 'field-text' }, h('span', { class: 'field-label', id: `${id}-label` }, 'Emoji')),
    h('div', { class: 'field-control' }, h('button', { type: 'button', class: 'emoji-pick', id, 'aria-label': value ? 'Change the emoji' : 'Add an emoji',
      onclick: (e) => pickEmoji(e.currentTarget, { title: 'Button emoji', serverEmojis: ctx.data.emojis, appEmojis: ctx.me.appEmojis, onPick: (code) => ctx.set(path, code, { refresh: true, focus: id }) }) },
    value ? emoji(value) : icon('smile'))));
}

const suggestions = {
  key: 'suggestions', module: 'suggestions', label: 'Suggestions', icon: 'lightbulb', group: 'Community',
  intro: 'Members post ideas with /suggest. The bot adds vote reactions so everyone can weigh in.',
  form: (ctx) => [moduleOff(ctx, 'suggestions'), group(null, null,
    select(ctx, 'suggestions.channel', 'Suggestions channel', null, channelOptions(ctx.data)),
    toggle(ctx, 'suggestions.threads', 'Open a thread for each suggestion', 'Keeps the discussion out of the channel.'))],
  preview(ctx) {
    const s = ctx.get('suggestions');
    if (!s.channel) return dcEmpty('lightbulb', 'Pick a channel so /suggest has somewhere to post.');
    return bot(ctx, {
      where: where(ctx, s.channel),
      embeds: [{ color: ctx.color('primary'), author: { name: ctx.me.user.username, icon: ctx.member.avatar }, title: `${ctx.e('suggestion')} Suggestion`, text: 'A movie night every Friday, with a vote on the film.' }],
      reactions: [{ emoji: ctx.e('upvote'), count: 12 }, { emoji: ctx.e('downvote'), count: 2 }],
      footnote: s.threads ? 'A thread opens under it for the discussion.' : null,
    });
  },
};

const autoresponder = {
  key: 'autoresponder', module: 'autoresponder', label: 'Auto responses', icon: 'message-square-text', group: 'Community',
  intro: 'The bot answers when a message matches a trigger. Each rule waits 3 seconds per channel before it answers again.',
  form(ctx) {
    const rules = ctx.get('autoresponder.rules');
    return [moduleOff(ctx, 'autoresponder'),
      ...rules.map((rule, i) => {
        const base = `autoresponder.rules.${i}`;
        return group(rule.trigger ? `“${rule.trigger}”` : `Rule ${i + 1}`, null,
          text(ctx, `${base}.trigger`, 'Trigger', null, { max: 100, required: true, placeholder: 'how do i join' }),
          segmented(ctx, `${base}.match`, 'Matches when the message', null, [['contains', 'Contains it'], ['word', 'Has the word'], ['starts', 'Starts with it'], ['exact', 'Is exactly it']]),
          text(ctx, `${base}.response`, 'Response', null, { multiline: true, rows: 3, max: 2000, required: true, tokens: [...MEMBER_TOKENS, 'channel'] }),
          toggle(ctx, `${base}.reply`, 'Reply to the message', 'When off, the bot posts a normal message instead.'),
          h('div', { class: 'field field-stacked' }, h('div', { class: 'action-row' },
            button('Delete rule', { kind: 'ghost', icon: 'trash-2', onclick: () => ctx.set('autoresponder.rules', rules.filter((_, k) => k !== i), { refresh: true }) }))));
      }),
      h('div', { class: 'action-row' }, button('Add a rule', { icon: 'plus', disabled: rules.length >= 50, onclick: () => ctx.set('autoresponder.rules', [...rules, { trigger: '', match: 'contains', response: '', reply: true }], { refresh: true, focus: fid(`autoresponder.rules.${rules.length}.trigger`) }) }),
        rules.length === 0 && h('p', { class: 'field-hint' }, 'No rules yet.')),
    ];
  },
  preview(ctx) {
    const rules = ctx.get('autoresponder.rules').filter((r) => r.trigger.trim() && r.response.trim());
    if (!rules.length) return dcEmpty('message-square-text', 'Add a rule with a trigger and a response to see it here.');
    return rules.slice(0, 2).flatMap((rule) => [
      member(ctx, { content: rule.match === 'exact' || rule.match === 'starts' ? rule.trigger : `hey, ${rule.trigger}?` }),
      bot(ctx, { content: fill(rule.response, { ...ctx.vars, channel: '<#0>' }), footnote: rule.reply ? 'Sent as a reply' : null }),
    ]);
  },
};

const music = {
  key: 'music', module: 'music', label: 'Music', icon: 'music', group: 'Tools',
  intro: 'Members queue songs with /play. Music needs a Lavalink server: see the README to set one up.',
  form: (ctx) => [moduleOff(ctx, 'music'), group(null, null,
    select(ctx, 'music.djRole', 'DJ role', 'If set, only DJs and members with Manage Server can skip, stop or change the queue, unless they are alone with the bot.', roleOptions(ctx.data), { none: 'Anyone' }),
    count(ctx, 'music.defaultVolume', 'Starting volume', null, { min: 1, max: 150, unit: '%' }),
    count(ctx, 'music.maxQueue', 'Queue limit', null, { min: 1, max: 5000, unit: 'songs' }),
    toggle(ctx, 'music.announce', 'Post "Now playing"', 'A message with controls each time a song starts.'))],
  preview(ctx) {
    const m = ctx.get('music');
    return [
      m.announce ? bot(ctx, {
        embeds: [{ color: ctx.color('primary'), title: `${ctx.e('music')} Now playing`, text: `**[Night Drive](https://example.com)**\nSynthwave Radio\n\n\`0:00\` ${bar(0, 225)} \`3:45\`` }],
        buttons: [['pause'], ['skip'], ['stop', 'danger'], ['loop'], ['shuffle']].map(([slot, style]) => ({ emoji: ctx.e(slot), style })),
      }) : dcEmpty('music', 'Songs start without a message.'),
      bot(ctx, { embeds: [note(ctx, 'volume', `Volume set to **${m.defaultVolume}%**.`)], footnote: 'Reply to /volume' }),
    ];
  },
};

const tempvoice = {
  key: 'tempvoice', module: 'tempvoice', label: 'Temp voice', icon: 'mic', group: 'Tools',
  intro: 'Joining the lobby creates a voice room for the member. They manage it with /voice, and it is deleted once empty.',
  form: (ctx) => [moduleOff(ctx, 'tempvoice'), group(null, null,
    select(ctx, 'tempvoice.lobby', 'Lobby channel', 'The voice channel members join to get a room.', channelOptions(ctx.data, ['voice', 'stage']), { none: 'Off' }),
    select(ctx, 'tempvoice.category', 'Category', 'Rooms are created here. Its permissions are copied to each room.', channelOptions(ctx.data, ['category']), { none: "The lobby's category" }),
    text(ctx, 'tempvoice.name', 'Room name', null, { max: 100, required: true, tokens: ['user', 'user.name', 'user.tag'] }),
    count(ctx, 'tempvoice.limit', 'Member limit', '0 means no limit. Owners can change it with /voice limit.', { min: 0, max: 99 }))],
  preview(ctx) {
    const v = ctx.get('tempvoice');
    if (!v.lobby) return dcEmpty('mic', 'Pick a lobby channel to turn temp voice on.');
    const room = fill(v.name, { ...ctx.vars, user: ctx.member.name }).slice(0, 100);
    const category = ctx.channel(v.category) ?? ctx.channel(ctx.data.channels.find((c) => c.id === v.lobby)?.parentId) ?? 'Voice';
    return h('div', { class: 'dc dc-sidebar' },
      h('p', { class: 'dc-category' }, icon('chevron-down', 'icon icon-xs'), category),
      h('p', { class: 'dc-channel' }, icon('volume-2', 'icon icon-xs'), h('span', null, ctx.channel(v.lobby) ?? 'lobby')),
      h('p', { class: 'dc-channel dc-channel-new' }, icon('volume-2', 'icon icon-xs'), h('span', null, room), v.limit > 0 && h('span', { class: 'dc-limit' }, `01/${String(v.limit).padStart(2, '0')}`)),
      h('p', { class: 'dc-voice-user' }, h('img', { src: ctx.member.avatar, alt: '' }), ctx.member.name));
  },
};

export const SECTIONS = [
  overview, insightsPage, serverDoctorPage, appearance, renamerPage, modules, moduleStudioPage, auditPage, staffPage, granularPermsPage,
  customizationStudioPage, layoutBuilderPage, responseEditorPage,
  moderation, modtoolsPage, moderationCenterPage, punishmentPresetsPage, approvalRequestsPage, accountabilityPage, staffMgmtPage, shieldPage, automod, honeypot, logging,
  membersPage, applicationsPage, supportInboxPage, welcome, invitesPage, leveling, starboardPage, rolemenus, suggestions, autoresponder, autothreadsPage, eventsPage, countingPage, gamesPage, customCommandsPage, alertsPage, broadcastsPage, newyearPage,
  embedsStudioPage, commandBuilderPage, automationToolsPage, monitoringPage, statusPagesPage, schedulesPage, minecraftPage, music, ticketsPage, partnershipsPage, tempvoice, statsPage,
  permissionsPage, workflowsPage, importPage,
];
export const SECTION_KEYS = new Set(SECTIONS.map((s) => s.key));
export { CONTROL_CENTER_PAGE };

// ---- Bot-wide settings (owners) -------------------------------------------------------------

function installGroup(ctx) {
  const chosen = (ctx.ui.installGroups ??= new Set(Object.values(ctx.me.slots).map((s) => s.group)));
  const keys = packKeys(ctx, chosen);
  const blocked = ctx.dirty() ? 'Save or reset your changes first. The pack is drawn in your saved colors.' : null;
  const run = async (e) => {
    e.currentTarget.disabled = true;
    ctx.toast(`Drawing and uploading ${plural(keys.length, 'emoji')}. This can take a few minutes.`, 'info', 'loader-circle');
    try {
      const res = await ctx.post('/bot/emojis/install', { slots: keys });
      ctx.me.appEmojis = res.appEmojis;
      ctx.applySaved(res.settings);
      if (res.error) ctx.toast(`Installed ${res.installed} of ${keys.length}, then Discord refused one: ${res.error}`, 'error');
      else ctx.toast(`Installed ${plural(res.installed, 'emoji')}. Every server without its own emojis uses them now.`, 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
      ctx.refresh();
    }
  };
  return group('Emoji pack', 'Draws the icon set in the bot-wide colors and uploads it as app emojis. App emojis work in every server and use none of their emoji slots. Installing again replaces the old copies.',
    h('div', { class: 'field field-stacked' },
      packPicker(ctx, chosen),
      h('div', { class: 'action-row' },
        button(`Install ${plural(keys.length, 'emoji')}`, { kind: 'primary', icon: 'wand-sparkles', disabled: !keys.length || Boolean(blocked), onclick: run }),
        blocked && h('p', { class: 'field-hint' }, blocked))));
}

// The game emojis (letter tiles, cards, Minesweeper numbers) upload in the background, so this
// polls the status until the upload is done.
function gameEmojiGroup(ctx) {
  const status = ctx.me.gameEmojis;
  if (!status) return null;
  const line = h('p', { class: 'field-hint' });
  let wasRunning = false;
  const show = (s) => {
    ctx.me.gameEmojis = s;
    line.textContent = s.running ? `Uploading: ${s.installed} of ${s.total} done. You can leave this page.`
      : s.error ? `Stopped at ${s.installed} of ${s.total}. Discord said: ${s.error}`
        : s.installed >= s.total ? `All ${s.total} are installed. The games use them now.` : `${s.installed} of ${s.total} installed.`;
    install.disabled = s.running || s.installed >= s.total;
    if (wasRunning && !s.running) ctx.toast(s.error ? 'The game emojis stopped uploading.' : 'The game emojis are installed.', s.error ? 'error' : 'success');
    wasRunning = s.running;
  };
  const poll = async () => {
    if (!line.isConnected) return;
    try {
      const s = await ctx.fetch('/bot/game-emojis');
      show(s);
      if (s.running) setTimeout(poll, 3000);
    } catch (error) {
      ctx.toast(error.message, 'error');
    }
  };
  const install = button('Install game emojis', {
    kind: 'primary',
    icon: 'dices',
    onclick: async () => {
      install.disabled = true;
      try {
        show(await ctx.post('/bot/game-emojis/install', {}));
        setTimeout(poll, 3000);
      } catch (error) {
        ctx.toast(error.message, 'error');
        install.disabled = false;
      }
    },
  });
  show(status);
  if (status.running) setTimeout(poll, 3000);
  return group('Game emojis', `Letter tiles for Wordle, playing cards for Blackjack and Higher or Lower, and Minesweeper numbers: ${status.total} app emojis. They upload once, in the background, and are hidden from the emoji pickers. Until they are installed, the games use plain emojis and text.`,
    h('div', { class: 'field' }, h('div', { class: 'action-row' }, install, line)));
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

function waitForReconnect(ctx, label) {
  ctx.toast(`${label} Waiting for Melon to come back online…`, 'info', 'loader-circle');
  const started = Date.now();
  const poll = async () => {
    if (Date.now() - started > 90_000) {
      ctx.toast('Still waiting for the bot to come back. Reload the page in a moment.', 'error');
      return;
    }
    try {
      const res = await fetch(withApiBase('/api/me'), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
      if (res.ok) {
        location.reload();
        return;
      }
    } catch {
      // still restarting
    }
    setTimeout(poll, 2000);
  };
  setTimeout(poll, 3500);
}

function quietHourField(ctx) {
  const path = 'updater.quietHourUtc';
  const id = ctx.label(path, 'Auto-apply window (UTC)');
  const value = ctx.get(path);
  const control = h('select', {
    class: 'select',
    id,
    'aria-describedby': `${id}-hint`,
    onchange: (e) => ctx.set(path, Number.parseInt(e.target.value, 10)),
  },
  h('option', { value: '-1' }, 'Anytime'),
  ...Array.from({ length: 24 }, (_, hr) => {
    const label = `${String(hr).padStart(2, '0')}:00–${String(hr).padStart(2, '0')}:59 UTC`;
    return h('option', { value: String(hr) }, label);
  }));
  control.value = String(value);
  return h('div', { class: 'field' },
    h('div', { class: 'field-text' },
      h('label', { class: 'field-label', for: id }, 'Auto-apply window (UTC)'),
      h('p', { class: 'field-hint', id: `${id}-hint` }, 'Limit scheduled auto-updates to one UTC hour. Manual updates and push webhooks run right away.')),
    h('div', { class: 'field-control' }, control));
}

function updateRecipientsField(ctx) {
  const path = 'updater.notifyUsers';
  const id = ctx.label(path, 'Update notification recipients');
  const values = ctx.get(path) ?? [];
  const candidates = ctx.botData.notifyCandidates ?? [];
  const byId = new Map(candidates.map((c) => [c.id, c]));

  const owners = candidates.filter((c) => c.isOwner && !values.includes(c.id));
  const admins = candidates.filter((c) => !c.isOwner && c.isAdmin && !values.includes(c.id));
  const others = candidates.filter((c) => !c.isOwner && !c.isAdmin && !values.includes(c.id));

  const formatUser = (c) => (c.name !== c.username ? `${c.name} (@${c.username})` : `@${c.username}`);
  const groupedOptions = [
    owners.length && { group: 'Bot owners', options: owners.map((c) => ({ value: c.id, label: `${formatUser(c)} · Owner` })) },
    admins.length && { group: 'Server admins', options: admins.map((c) => ({ value: c.id, label: formatUser(c) })) },
    others.length && { group: 'Members', options: others.map((c) => ({ value: c.id, label: formatUser(c) })) },
  ].filter(Boolean);

  const chips = values.length > 0 && h('ul', { class: 'chips', 'aria-label': 'Update notification recipients' }, values.map((uid) => {
    const info = byId.get(uid);
    const label = info ? `${formatUser(info)}${info.isOwner ? ' · Owner' : ''}` : `User ID ${uid}`;
    return h('li', { class: 'chip' },
      h('span', null, label),
      h('button', {
        type: 'button',
        class: 'chip-x',
        'aria-label': `Remove ${label}`,
        onclick: () => ctx.set(path, values.filter((x) => x !== uid), { refresh: true, focus: id }),
      }, icon('x', 'icon icon-xs')));
  }));

  const full = values.length >= 25;
  const picker = h('select', {
    class: 'select',
    id,
    disabled: full,
    'aria-describedby': `${id}-hint`,
    onchange: (e) => {
      if (e.target.value && !values.includes(e.target.value)) {
        ctx.set(path, [...values, e.target.value], { refresh: true, focus: id });
      }
    },
  },
  h('option', { value: '' }, full ? 'Limit of 25 recipients reached' : 'Pick a person to notify…'),
  groupedOptions.map((g) => h('optgroup', { label: g.group }, g.options.map((o) => h('option', { value: o.value }, o.label)))));

  const manualInput = h('input', {
    type: 'text',
    class: 'input mono',
    placeholder: 'Or paste a Discord User ID (17-20 digits)',
    maxlength: 20,
    disabled: full,
    value: ctx.ui.notifyManualId ?? '',
    'aria-label': 'Add recipient by Discord User ID',
    oninput: (e) => { ctx.ui.notifyManualId = e.target.value; },
    onkeydown: (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addManual();
      }
    },
  });

  const addManual = () => {
    const raw = (ctx.ui.notifyManualId ?? '').trim();
    if (!/^\d{17,20}$/.test(raw)) {
      ctx.toast('Paste a valid Discord User ID (17 to 20 digits).', 'error');
      return;
    }
    if (values.includes(raw)) {
      ctx.toast('That user is already in the update notification list.', 'info');
      return;
    }
    ctx.ui.notifyManualId = '';
    ctx.set(path, [...values, raw], { refresh: true, focus: id });
  };

  return field({
    id,
    label: 'Who receives update notifications',
    hint: values.length
      ? 'Only the selected people above will receive update DMs.'
      : 'Leave empty to notify all bot owners automatically. Pick specific people (or paste a Discord User ID) to control exactly who gets notified.',
    stacked: true,
    control: [
      chips,
      picker,
      h('div', { class: 'notify-add-row' },
        manualInput,
        button('Add ID', { kind: 'secondary', small: true, icon: 'plus', disabled: full, onclick: addManual })),
    ],
  });
}

function updatesGroup(ctx) {
  const upd = ctx.botData.updater;
  const cfg = upd.config;
  const check = upd.lastCheck;
  const available = Boolean(check?.available && check?.latest);
  const busy = Boolean(ctx.ui.updateBusy);

  const runCheck = async () => {
    ctx.ui.updateBusy = true;
    ctx.refresh();
    try {
      const res = await ctx.post('/bot/update/check', {});
      ctx.botData.updater = res.updater;
      if (res.check.available && res.check.latest) {
        ctx.toast(`Update ready: ${res.check.current.label} → ${res.check.latest.label}`, 'info');
      } else {
        ctx.toast(`Already up to date on ${res.check.current.label}.`, 'success');
      }
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      ctx.ui.updateBusy = false;
      ctx.refresh();
    }
  };

  const runApply = async (force = false) => {
    if (ctx.dirty()) {
      ctx.toast('Save or reset your pending settings changes before updating.', 'error');
      return;
    }
    ctx.ui.updateBusy = true;
    ctx.refresh();
    try {
      const res = await ctx.post('/bot/update/apply', { force });
      ctx.botData.updater = res.updater;
      if (res.result.status === 'restarting') {
        waitForReconnect(ctx, `Updated ${res.result.from} → ${res.result.to}.`);
      } else if (res.result.status === 'deferred') {
        ctx.toast(res.result.reason, 'info');
      } else if (res.result.status === 'up-to-date') {
        ctx.toast('Already up to date.', 'success');
      } else {
        ctx.toast(`Updated ${res.result.from} → ${res.result.to} on disk. Restart the bot manually (supervisor is off).`, 'info');
      }
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      ctx.ui.updateBusy = false;
      ctx.refresh();
    }
  };

  const runRestart = async () => {
    if (!confirm('Restart the bot now? Active connections will briefly disconnect.')) return;
    ctx.ui.updateBusy = true;
    ctx.refresh();
    try {
      await ctx.post('/bot/restart', {});
      waitForReconnect(ctx, 'Restarting Melon.');
    } catch (error) {
      ctx.ui.updateBusy = false;
      ctx.toast(error.message, 'error');
      ctx.refresh();
    }
  };

  const dismissRollback = async () => {
    try {
      const res = await ctx.post('/bot/update/dismiss-rollback', {});
      ctx.botData.updater = res.updater;
      ctx.refresh();
    } catch (error) {
      ctx.toast(error.message, 'error');
    }
  };

  const copyWebhook = async () => {
    try {
      await navigator.clipboard.writeText(ctx.botData.webhookUrl);
      ctx.toast('Copied webhook URL.', 'success');
    } catch {
      ctx.toast('Copy the URL from the box.', 'info');
    }
  };

  const summary = h('div', { class: 'field field-stacked' },
    upd.rollback && alert('warn', 'rotate-ccw',
      h('p', null, h('strong', null, 'Automatic rollback: '), `Update ${upd.rollback.fromLabel} → ${upd.rollback.toLabel} failed on startup (${upd.rollback.reason}) and was reverted.`),
      h('div', { class: 'action-row' }, button('Dismiss notice', { kind: 'ghost', small: true, onclick: dismissRollback }))),
    upd.lastError && alert('error', 'triangle-alert', upd.lastError),
    upd.deferredReason && alert('warn', 'clock',
      h('p', null, upd.deferredReason),
      h('div', { class: 'action-row' }, button('Update anyway', { kind: 'secondary', small: true, disabled: busy, onclick: () => runApply(true) }))),
    h('div', { class: 'update-head' },
      h('div', null,
        h('p', { class: 'field-label' },
          `v${upd.current.version} `,
          h('span', { class: 'mono muted' }, upd.current.label),
          ' ',
          h('span', { class: `badge ${available ? 'badge-warning' : 'badge-success'}` }, available ? 'Update ready' : 'Up to date')),
        h('p', { class: 'field-hint' },
          `${upd.current.installType === 'git' ? 'Git checkout' : 'Archive install'} · Supervisor ${upd.supervised ? 'active' : 'off'}`,
          check ? ` · Checked ${ago(check.checkedAt)}` : ' · Not checked yet',
          upd.backups.length ? ` · ${plural(upd.backups.length, 'DB backup')}` : '')),
      h('div', { class: 'action-row' },
        available && button(`Update to ${check.latest.label}`, { kind: 'primary', icon: 'download', disabled: busy, onclick: () => runApply(false) }),
        button(busy ? 'Working…' : 'Check now', { kind: 'secondary', icon: 'refresh-cw', disabled: busy, onclick: runCheck }),
        button('Restart', { kind: 'ghost', icon: 'rotate-ccw', disabled: busy || !upd.supervised, title: upd.supervised ? 'Restart the bot process' : 'Start with node index.js to enable in-app restart', onclick: runRestart }))),
    available && check.latest && h('div', { class: 'update-box' },
      h('p', { class: 'update-title' },
        h('strong', null, check.latest.title || check.latest.label),
        check.latest.url && h('a', { href: check.latest.url, target: '_blank', rel: 'noopener', class: 'update-link' }, 'View on GitHub', icon('external-link', 'icon icon-xs'))),
      check.commits?.length > 0 && h('ul', { class: 'update-commits' },
        check.commits.slice(0, 6).map((c) => h('li', null, h('code', { class: 'mono' }, c.sha), ' ', c.message)))),
    !available && check?.note && h('p', { class: 'field-hint' }, check.note));

  const webhookRow = h('div', { class: 'field field-stacked' },
    h('div', { class: 'field-text' },
      h('span', { class: 'field-label' },
        'Instant GitHub push webhook ',
        h('span', { class: `badge ${cfg.webhookConfigured ? 'badge-success' : 'badge-muted'}` }, cfg.webhookConfigured ? 'Active' : 'Optional')),
      h('p', { class: 'field-hint' },
        cfg.webhookConfigured
          ? 'Point a GitHub repository webhook (application/json, push events) here with your UPDATE_WEBHOOK_SECRET to update seconds after you push.'
          : 'Set UPDATE_WEBHOOK_SECRET in .env and point a GitHub webhook here to update immediately on git push instead of waiting for polling.')),
    h('div', { class: 'webhook-row' },
      h('input', { class: 'input mono', type: 'text', value: ctx.botData.webhookUrl, readonly: true, 'aria-label': 'GitHub webhook URL' }),
      button('Copy URL', { kind: 'secondary', icon: 'copy', onclick: copyWebhook })));

  const sendTestNotify = async () => {
    if (ctx.dirty()) {
      ctx.toast('Save your changes first before sending a test update notification.', 'error');
      return;
    }
    ctx.ui.updateBusy = true;
    ctx.refresh();
    try {
      const res = await ctx.post('/bot/update/test-notify', {});
      const r = res.result ?? {};
      const parts = [];
      if (r.sent > 0) parts.push(`DM sent to ${plural(r.sent, 'recipient')}`);
      if (r.channelSent) parts.push('posted to channel');
      if (r.failed > 0) parts.push(`${r.failed} could not be reached`);
      ctx.toast(`Test update notification sent (${parts.join(' · ') || 'delivered'}).`, 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      ctx.ui.updateBusy = false;
      ctx.refresh();
    }
  };

  const dmOn = ctx.get('updater.dmOwners');
  const notifyChannelId = ctx.get('updater.notifyChannel');
  const notifyChannels = ctx.botData.notifyChannels ?? [];

  return group('Updates', 'Automatically back up the database, pull updates from GitHub, install changed packages, and restart with automatic rollback if startup fails.',
    summary,
    select(ctx, 'updater.mode', 'Update mode', 'Notify shows a banner and lets you click Update. Auto-apply installs updates automatically.', [
      { value: 'off', label: 'Off' },
      { value: 'notify', label: 'Notify only' },
      { value: 'auto', label: 'Auto-apply' },
    ], { none: `From .env (${cfg.defaults.mode})`, empty: '' }),
    select(ctx, 'updater.channel', 'Update channel', 'Main tracks every commit pushed to main; Releases tracks published GitHub tags.', [
      { value: 'main', label: 'Main branch (commits)' },
      { value: 'releases', label: 'GitHub Releases (tags)' },
    ], { none: `From .env (${cfg.defaults.channel})`, empty: '' }),
    text(ctx, 'updater.repo', 'GitHub repository', 'Leave empty to use the default Melon repository, or point to your own fork.', { max: 120, mono: true, pattern: '[\\w.-]+/[\\w.-]+', placeholder: cfg.defaults.repo }),
    count(ctx, 'updater.intervalMinutes', 'Check interval', `0 uses the default (${cfg.defaults.intervalMinutes} min).`, { min: 0, max: 1440, unit: 'min' }),
    quietHourField(ctx),
    toggle(ctx, 'updater.deferDuringMusic', 'Wait for active music to finish', 'Delays auto-restarts while a server has an active music queue.'),
    toggle(ctx, 'updater.dmOwners', 'Send update notification DMs', 'DMs the selected recipients (or all bot owners if none picked) when a new update is ready or installed.', { refresh: true }),
    dmOn && updateRecipientsField(ctx),
    select(ctx, 'updater.notifyChannel', 'Also post update notifications in a channel (optional)', 'Optionally post update alerts to a Discord text channel in addition to DMs.', notifyChannels, { none: 'DM only (no channel)', refresh: true }),
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'field-text' },
        h('label', { class: 'field-label', for: ctx.label('updater.notifyTemplate', 'Update notification message') }, 'Update notification message (optional)'),
        h('p', { class: 'field-hint', id: `${ctx.label('updater.notifyTemplate', 'Update notification message')}-hint` }, 'Custom text sent when an update is available. Leave empty for the default message. Placeholders: {bot}, {from}, {to}, {title}, {url}, {repo}.')),
      h('div', { class: 'field-control' },
        h('textarea', {
          class: 'input',
          id: `f-updater-notifyTemplate`,
          rows: 3,
          maxlength: 1800,
          placeholder: 'A new update is ready for **{bot}**: `{from}` → `{to}`\n{title}\n{url}',
          value: ctx.get('updater.notifyTemplate'),
          oninput: (e) => ctx.set('updater.notifyTemplate', e.target.value),
        }))),
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'field-text' },
        h('label', { class: 'field-label', for: ctx.label('updater.appliedTemplate', 'Update installed message') }, 'Update installed message (optional)'),
        h('p', { class: 'field-hint', id: `${ctx.label('updater.appliedTemplate', 'Update installed message')}-hint` }, 'Custom text sent after the bot installs an update and restarts. Leave empty for the default message. Placeholders: {bot}, {from}, {to}, {trigger}, {url}, {repo}.')),
      h('div', { class: 'field-control' },
        h('textarea', {
          class: 'input',
          id: `f-updater-appliedTemplate`,
          rows: 3,
          maxlength: 1800,
          placeholder: 'Updated **{bot}** from `{from}` → `{to}` ({trigger}). Restarting now!\n{url}',
          value: ctx.get('updater.appliedTemplate'),
          oninput: (e) => ctx.set('updater.appliedTemplate', e.target.value),
        }))),
    (dmOn || notifyChannelId) && h('div', { class: 'field field-stacked' },
      h('div', { class: 'action-row' },
        button('Send test notification', {
          kind: 'secondary',
          icon: 'bell',
          disabled: busy || ctx.dirty(),
          onclick: sendTestNotify,
        }),
        h('p', { class: 'field-hint' }, ctx.dirty() ? 'Save your changes first to test the new recipients.' : 'Sends a test update message to the recipients and/or channel selected above.'))),
    webhookRow);
}

function healthGroup(ctx) {
  const health = ctx.botData.health;
  const allLogs = ctx.botData.logs ?? [];
  const filter = (ctx.ui.logFilter ??= 'all');
  const shown = filter === 'all' ? allLogs : allLogs.filter((entry) => entry.level === filter);
  const lavalink = !health.lavalink.configured
    ? 'Off'
    : health.lavalink.connected
      ? `Online (${health.lavalink.activePlayers} playing)`
      : 'Offline';

  const refreshHealth = async () => {
    try {
      const res = await ctx.fetch('/bot/health');
      ctx.botData.health = res.health;
      ctx.botData.logs = res.logs;
      ctx.botData.updater = res.updater;
      ctx.refresh();
    } catch (error) {
      ctx.toast(error.message, 'error');
    }
  };

  const clearAll = async () => {
    try {
      const res = await ctx.post('/bot/logs/clear', {});
      ctx.botData.logs = res.logs;
      ctx.botData.health = res.health;
      ctx.refresh();
    } catch (error) {
      ctx.toast(error.message, 'error');
    }
  };

  return group('Health & logs', 'Live process metrics and recent warnings or errors captured since startup.',
    h('div', { class: 'field field-stacked' },
      h('dl', { class: 'facts facts-compact' },
        fact('Memory (RSS)', formatBytes(health.memory.rss)),
        fact('Database', formatBytes(health.dbBytes)),
        fact('Lavalink', lavalink),
        fact('Runtime', `${health.node} · ${health.supervised ? 'Supervised' : 'Direct'}`))),
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'log-bar' },
        h('div', { class: 'action-row' },
          button(`All (${allLogs.length})`, { kind: filter === 'all' ? 'secondary' : 'ghost', small: true, onclick: () => { ctx.ui.logFilter = 'all'; ctx.refresh(); } }),
          button(`Errors (${health.counts.errors})`, { kind: filter === 'error' ? 'secondary' : 'ghost', small: true, onclick: () => { ctx.ui.logFilter = 'error'; ctx.refresh(); } }),
          button(`Warnings (${health.counts.warns})`, { kind: filter === 'warn' ? 'secondary' : 'ghost', small: true, onclick: () => { ctx.ui.logFilter = 'warn'; ctx.refresh(); } })),
        h('div', { class: 'action-row' },
          button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', onclick: refreshHealth }),
          button('Clear', { kind: 'ghost', small: true, icon: 'trash-2', disabled: !allLogs.length, onclick: clearAll }))),
      shown.length
        ? h('ul', { class: 'log-list' }, shown.slice(0, 60).map((entry) => h('li', { class: 'log-row' },
          h('span', { class: `badge ${entry.level === 'error' ? 'badge-error' : 'badge-warning'}` }, entry.level === 'error' ? 'ERR' : 'WRN'),
          h('span', { class: 'log-source mono' }, `[${entry.source}]`),
          h('span', { class: 'log-msg mono' }, entry.message),
          h('span', { class: 'log-time muted nowrap' }, ago(entry.ts)))))
        : h('p', { class: 'empty' }, filter === 'all' ? 'No warnings or errors recorded since startup.' : `No ${filter} entries recorded.`)));
}

export const BOT_PAGE = {
  key: 'bot', label: 'Bot settings', icon: 'bot',
  intro: 'Branding, status, colors, emojis, auto-updates and health for the whole bot. Servers can still pick their own colors and emojis on their Appearance page.',
  anchors: [
    ['branding', 'Branding'],
    ['dashboard', 'Dashboard'],
    ['status', 'Status'],
    ['colors', 'Colors'],
    ['emojis', 'Emojis'],
    ['pack', 'Emoji pack'],
    ['updates', 'Updates'],
    ['health', 'Health & logs'],
  ],
  form(ctx) {
    const cfg = ctx.botData.config;
    const stats = ctx.botData.stats;
    const withId = (id, node) => {
      node.id = id;
      return node;
    };
    return [
      h('dl', { class: 'facts' },
        fact('Servers', number(stats.servers)),
        fact('Members', number(stats.members)),
        fact('Uptime', duration(stats.uptime ?? 0)),
        fact('Gateway ping', stats.ping >= 0 ? `${stats.ping} ms` : '…')),
      withId('branding', group('Branding', 'Empty fields use config.js, shown greyed out.',
        text(ctx, 'brand.name', 'Name', 'Shown in /help, /botinfo and this dashboard.', { max: 32, placeholder: cfg.brand.name }),
        text(ctx, 'brand.footer', 'Footer', 'The small line under /help and ticket panels.', { max: 100, placeholder: cfg.brand.footer }),
        text(ctx, 'brand.website', 'Website', null, { type: 'url', max: 200, pattern: 'https?://.+', placeholder: cfg.brand.website || 'https://' }),
        text(ctx, 'brand.support', 'Support server', 'An invite link, shown as a button under /help.', { type: 'url', max: 200, pattern: 'https?://.+', placeholder: cfg.brand.support || 'https://discord.gg/' }))),
      withId('dashboard', group('Dashboard', 'How this dashboard looks to everyone who signs in. Empty fields keep the defaults.',
        text(ctx, 'dashboard.name', 'Dashboard name', 'Shown in the browser tab and the side panel. Empty uses the bot name.', { max: 32, placeholder: cfg.brand.name }),
        text(ctx, 'dashboard.logo', 'Logo link', 'An image on cdn.discordapp.com, like a server icon link. Other hosts are refused because the dashboard only loads images from Discord.', { max: 300, type: 'url', pattern: 'https://cdn\\.discordapp\\.com/.+', placeholder: 'https://cdn.discordapp.com/icons/…' }),
        color(ctx, 'dashboard.accent', 'Accent color', 'The main button color. Empty uses the Melon green.', ctx.botData.config.colors.primary),
        h('div', { class: 'field field-stacked' },
          h('div', { class: 'field-text' },
            h('label', { class: 'field-label', for: ctx.label('dashboard.css', 'Custom CSS') }, 'Custom CSS'),
            h('p', { class: 'field-hint' }, 'Extra CSS for the dashboard, up to 20 KB. It is served from /custom.css. @import and images from other sites are removed.')),
          h('div', { class: 'field-control' },
            h('textarea', { class: 'input mono', id: fid('dashboard.css'), rows: 10, maxlength: 20000, spellcheck: 'false', placeholder: '.savebar { --accent: #8fd14f; }', value: ctx.get('dashboard.css'), oninput: (e) => ctx.set('dashboard.css', e.target.value) }))))),
      withId('status', group('Status', 'What members see under the bot\'s name. Changes apply as soon as you save.',
        select(ctx, 'presence.status', 'Online status', null, Object.entries(PRESENCE).map(([value, [label]]) => ({ value, label })), { none: `From config.js (${PRESENCE[cfg.presence.status]?.[0] ?? cfg.presence.status})`, empty: '' }),
        select(ctx, 'presence.type', 'Activity', null, Object.keys(ACTIVITY).map((value) => ({ value, label: value === 'Custom' ? 'Custom status' : value })), { none: `From config.js (${cfg.presence.type})`, empty: '' }),
        text(ctx, 'presence.text', 'Activity text', null, { max: 128, placeholder: cfg.presence.text }))),
      withId('colors', colorsGroup(ctx, 'colors', (tone) => cfg.colors[tone])),
      withId('emojis', emojiGroup(ctx, 'emojis', {
        fallback: (key) => ctx.me.slots[key].unicode,
        serverEmojis: [],
        appEmojis: ctx.me.appEmojis,
        intro: 'The default for every server. Pick an app emoji or paste any emoji.',
      })),
      withId('pack', installGroup(ctx)),
      gameEmojiGroup(ctx),
      withId('updates', updatesGroup(ctx)),
      withId('health', healthGroup(ctx)),
    ];
  },
  preview(ctx) {
    const cfg = ctx.botData.config;
    const status = ctx.get('presence.status') || cfg.presence.status;
    const type = ctx.get('presence.type') || cfg.presence.type;
    const activity = ctx.get('presence.text') || cfg.presence.text;
    const name = ctx.get('brand.name') || cfg.brand.name;
    const footer = ctx.get('brand.footer') || cfg.brand.footer;
    const links = [['Website', ctx.get('brand.website') || cfg.brand.website], ['Support', ctx.get('brand.support') || cfg.brand.support]].filter(([, url]) => url);
    return [
      h('div', { class: 'dc dc-member' },
        h('span', { class: 'dc-member-avatar' }, h('img', { src: ctx.bot.avatar, alt: '' }), h('span', { class: 'dc-status', style: { '--status': PRESENCE[status]?.[1] ?? '#80848e' }, title: PRESENCE[status]?.[0] })),
        h('span', null, h('span', { class: 'dc-member-name' }, ctx.bot.name, h('span', { class: 'dc-tag' }, 'APP')), activity && h('span', { class: 'dc-member-activity' }, `${ACTIVITY[type] ?? ''}${activity}`))),
      discord(
        bot(ctx, { embeds: [{ color: ctx.color('primary'), title: `${name} commands`, text: 'Type `/` and pick a command. Server admins can change every setting in the dashboard.', footer }],
          buttons: [['Dashboard'], ...links].map(([label]) => ({ label, link: true })) }),
        ...themePreview(ctx).slice(1, 4)),
    ];
  },
};
