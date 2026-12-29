// Server Doctor: a read-only health report, a permission simulator and a first-run checklist.
// Everything here is deterministic: stored settings, live guild state and Discord permission
// bitfields only. Nothing calls a network service or a language model, so the same server always
// gets the same answer.
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { defaults, getGuild, guildSchema } from './settings.js';
import { roleGrants, UserError } from './util.js';

// ---- Permission bitfields -------------------------------------------------

// Discord shares one bit between ManageGuildExpressions and its old name. The last name wins, so
// the report never lists the same permission twice.
const FLAGS = (() => {
  const byBit = new Map();
  for (const [name, bit] of Object.entries(P)) if (typeof bit === 'bigint') byBit.set(bit, name);
  return [...byBit].map(([bit, name]) => ({ bit, name }));
})();

const ALL = FLAGS.reduce((out, flag) => out | flag.bit, 0n);

// Accepts a PermissionsBitField, a raw bitfield, a permission name or a list of any of those, so
// discord.js objects and plain mocks behave the same way.
function bits(value) {
  if (value === null || value === undefined || value === false) return 0n;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'string') {
    if (typeof P[value] === 'bigint') return P[value];
    try {
      return BigInt(value);
    } catch {
      return 0n;
    }
  }
  if (Array.isArray(value) || value instanceof Set) return [...value].reduce((out, item) => out | bits(item), 0n);
  if (typeof value === 'object') {
    if (typeof value.bitfield === 'bigint') return value.bitfield;
    if (typeof value.bitfield === 'number') return BigInt(value.bitfield);
  }
  return 0n;
}

const has = (value, flag) => typeof flag === 'bigint' && (bits(value) & flag) === flag;

// "ManageGuild" -> "Manage Guild".
const spaced = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2');

// Names of every bit that is set, in Discord's own flag order.
function names(value) {
  const permissions = bits(value);
  if (!permissions) return [];
  return FLAGS.filter((flag) => (permissions & flag.bit) === flag.bit).map((flag) => spaced(flag.name));
}

// ---- Guild helpers --------------------------------------------------------

const cacheOf = (manager) => {
  const cache = manager?.cache ?? manager;
  return typeof cache?.get === 'function' && typeof cache?.values === 'function' ? cache : null;
};

const byId = (manager, id) => (id === null || id === undefined ? null : cacheOf(manager)?.get(String(id)) ?? null);

const everyoneRole = (guild) => guild?.roles?.everyone ?? byId(guild?.roles, guild?.id);
const roleById = (guild, id) => (guild?.roles?.everyone?.id === id ? guild.roles.everyone : byId(guild?.roles, id));
const channelById = (guild, id) => byId(guild?.channels, id);

const memberById = (guild, id) => {
  if (!id) return null;
  if (guild?.members?.me?.id === id) return guild.members.me;
  return byId(guild?.members, id);
};

function roleIdsOf(member) {
  const roles = member?.roles;
  if (!roles) return [];
  if (Array.isArray(roles)) return roles.map((role) => (typeof role === 'string' ? role : role?.id)).filter(Boolean);
  const cache = cacheOf(roles);
  return cache ? [...cache.values()].map((role) => role?.id).filter(Boolean) : [];
}

function highestRoleOf(member) {
  if (member?.roles?.highest) return member.roles.highest;
  const cache = cacheOf(member?.roles);
  const roles = cache ? [...cache.values()].filter(Boolean) : [];
  return roles.reduce((best, role) => ((role?.position ?? -1) > (best?.position ?? -1) ? role : best), null);
}

const parentOf = (guild, channel) => channel?.parent ?? (channel?.parentId ? channelById(guild, channel.parentId) : null);

const overwriteFor = (channel, id) => byId(channel?.permissionOverwrites, id);

const channelLabel = (channel) => (channel?.name ? `#${channel.name}` : `channel ${channel?.id ?? 'unknown'}`);

const CHANNEL_KINDS = new Map([[0, 'text'], [2, 'voice'], [4, 'category'], [5, 'text'], [10, 'text'], [11, 'text'], [12, 'text'], [13, 'voice'], [14, 'text'], [15, 'text'], [16, 'text']]);

// 'text', 'voice', 'category' or null when the mock does not say.
function channelKind(channel) {
  const type = channel?.type;
  if (typeof type === 'number') return CHANNEL_KINDS.get(type) ?? 'other';
  if (typeof type === 'string') {
    if (/CATEGORY/i.test(type)) return 'category';
    if (/VOICE|STAGE/i.test(type)) return 'voice';
    if (/TEXT|ANNOUNCEMENT|FORUM|MEDIA|THREAD/i.test(type)) return 'text';
  }
  return null;
}

// Every value under `path`, expanding `*` across lists. Used to find the IDs saved in settings.
function valuesAt(source, path) {
  const parts = path.split('.');
  const walk = (value, index) => {
    if (index === parts.length) return Array.isArray(value) ? value : [value];
    if (value === null || value === undefined) return [];
    if (parts[index] === '*') return Array.isArray(value) ? value.flatMap((item) => walk(item, index + 1)) : [];
    return walk(value[parts[index]], index + 1);
  };
  return walk(source, 0).filter((value) => typeof value === 'string' && value !== '');
}

// The guild's settings, or defaults when the server has no row yet. The doctor must still describe
// a server whose settings cannot be read right now.
function settingsFor(guild) {
  try {
    return getGuild(guild.id);
  } catch {
    return defaults(guildSchema);
  }
}

// ---- Permission simulator -------------------------------------------------

// Discord's calculation, with a trace entry for every step that changed a bit. `effective` and
// `denied` are raw bitfields for bit math; the result also carries a toJSON() so an API can send it
// as it is (JSON cannot hold a BigInt).
const printable = (result) => ({
  ...result,
  toJSON() {
    return {
      effective: result.effective.toString(),
      denied: result.denied.toString(),
      isAdmin: result.isAdmin,
      isOwner: result.isOwner,
      permissions: new PermissionsBitField(result.effective).toArray(),
      deniedPermissions: new PermissionsBitField(result.denied).toArray(),
      trace: result.trace,
    };
  },
});

export function simulatePermissions(guild, { channelId, roleIds, userId } = {}) {
  if (!guild?.id) throw new UserError('Pick a server first.');
  const channel = channelId ? channelById(guild, channelId) : null;
  if (channelId && !channel) throw new UserError('That channel no longer exists. Pick another one.');

  const trace = [];
  const everyone = everyoneRole(guild);
  const everyoneId = everyone?.id ?? guild.id;
  const member = memberById(guild, userId);

  if (userId && guild.ownerId === userId) {
    trace.push({ step: 'owner', source: 'Server owner', added: names(ALL), removed: [] });
    return printable({ effective: ALL, denied: 0n, isAdmin: true, isOwner: true, trace });
  }

  const listed = Array.isArray(roleIds) ? roleIds.map((role) => (typeof role === 'string' ? role : role?.id)).filter(Boolean) : roleIdsOf(member);
  const roles = [];
  const seen = new Set([everyoneId]);
  for (const id of listed) {
    if (seen.has(id)) continue;
    const role = roleById(guild, id);
    if (!role) continue;
    seen.add(id);
    roles.push(role);
  }

  let effective = bits(everyone?.permissions);
  if (effective) trace.push({ step: 'base', source: '@everyone', added: names(effective), removed: [] });
  for (const role of roles) {
    const added = bits(role.permissions) & ~effective;
    if (!added) continue;
    effective |= added;
    trace.push({ step: 'role', source: role.name ?? role.id, added: names(added), removed: [] });
  }

  // Administrator at guild level bypasses every channel overwrite.
  if (has(effective, P.Administrator) && effective !== ALL) {
    trace.push({ step: 'administrator', source: 'Administrator', added: names(ALL & ~effective), removed: [] });
    effective = ALL;
  }
  const guildLevel = effective;

  if (!channel) return printable({ effective, denied: 0n, isAdmin: has(effective, P.Administrator), isOwner: false, trace });

  const apply = (step, source, allow, deny) => {
    if (!allow && !deny) return;
    const before = effective;
    effective = (effective & ~deny) | allow;
    const added = effective & ~before;
    const removed = before & ~effective;
    if (added || removed) trace.push({ step, source, added: names(added), removed: names(removed) });
  };

  // Categories first, then the channel: channel overwrites win, as on Discord.
  const parent = parentOf(guild, channel);
  const scopes = parent && parent.id !== channel.id ? [parent, channel] : [channel];

  for (const scope of scopes) {
    const overwrite = overwriteFor(scope, everyoneId);
    apply('everyone-overwrite', `@everyone in ${channelLabel(scope)}`, bits(overwrite?.allow), bits(overwrite?.deny));
  }

  for (const scope of scopes) {
    let allow = 0n;
    let deny = 0n;
    for (const id of seen) {
      if (id === everyoneId) continue;
      const overwrite = overwriteFor(scope, id);
      if (!overwrite) continue;
      allow |= bits(overwrite.allow);
      deny |= bits(overwrite.deny);
    }
    apply('role-overwrite', `Role overwrites in ${channelLabel(scope)}`, allow, deny);
  }

  if (userId) {
    for (const scope of scopes) {
      const overwrite = overwriteFor(scope, userId);
      apply('member-overwrite', `Member overwrite in ${channelLabel(scope)}`, bits(overwrite?.allow), bits(overwrite?.deny));
    }
  }

  if (has(effective, P.Administrator) && effective !== ALL) {
    trace.push({ step: 'administrator', source: 'Administrator', added: names(ALL & ~effective), removed: [] });
    effective = ALL;
  }

  return printable({ effective, denied: guildLevel & ~effective, isAdmin: has(effective, P.Administrator), isOwner: false, trace });
}

// ---- Server Doctor --------------------------------------------------------

// Every channel and role ID a server can set, with the feature that owns it. `optional` IDs only
// break a feature when they disappear; `access: false` marks IDs nothing is ever posted in.
const REFS = [
  { path: 'welcome.channel', label: 'welcome channel', page: 'welcome', module: 'welcome' },
  { path: 'welcome.leaveChannel', label: 'goodbye channel', page: 'welcome', module: 'welcome' },
  { path: 'logging.channel', label: 'log channel', page: 'logging', module: 'logging' },
  { path: 'logging.modChannel', label: 'moderation log channel', page: 'logging', module: 'logging' },
  { path: 'leveling.channel', label: 'level-up channel', page: 'leveling', module: 'leveling' },
  { path: 'tickets.logChannel', label: 'ticket log channel', page: 'tickets', module: 'tickets' },
  { path: 'tickets.panels.*.channel', label: 'ticket panel channel', page: 'tickets', module: 'tickets' },
  { path: 'tickets.panels.*.types.*.category', label: 'ticket category', page: 'tickets', module: 'tickets', kind: 'category' },
  { path: 'tempvoice.lobby', label: 'temp voice lobby', page: 'tempvoice', module: 'tempvoice', kind: 'voice' },
  { path: 'tempvoice.category', label: 'temp voice category', page: 'tempvoice', module: 'tempvoice', kind: 'category' },
  { path: 'stats.categoryId', label: 'stats category', page: 'stats', module: 'stats', kind: 'category' },
  { path: 'stats.counters.*.channelId', label: 'stats counter channel', page: 'stats', module: 'stats', kind: 'voice' },
  { path: 'autothreads.channels.*.channel', label: 'auto-thread channel', page: 'autothreads', module: 'autothreads' },
  { path: 'events.channel', label: 'event channel', page: 'events', module: 'events' },
  { path: 'workflows.items.*.channel', label: 'workflow channel', page: 'workflows', module: 'workflows' },
  { path: 'workflows.items.*.conditions.*.channel', label: 'workflow condition channel', page: 'workflows', module: 'workflows' },
  { path: 'workflows.items.*.actions.*.channel', label: 'workflow action channel', page: 'workflows', module: 'workflows' },
  { path: 'rolemenus.menus.*.channel', label: 'role menu channel', page: 'rolemenus', module: 'rolemenus' },
  { path: 'suggestions.channel', label: 'suggestions channel', page: 'suggestions', module: 'suggestions' },
  { path: 'starboard.channel', label: 'starboard channel', page: 'starboard', module: 'starboard' },
  { path: 'minecraft.servers.*.channel', label: 'Minecraft status channel', page: 'minecraft', module: 'minecraft' },
  { path: 'alerts.feeds.*.channel', label: 'alert channel', page: 'alerts', module: 'alerts' },
  { path: 'counting.channel', label: 'counting channel', page: 'counting', module: 'counting' },
  { path: 'games.scrambleChannel', label: 'scramble channel', page: 'games', module: 'games' },
  { path: 'verification.channel', label: 'verification channel', page: 'shield', module: 'verification' },
  { path: 'logging.ignoredChannels.*', label: 'ignored channel', page: 'logging', module: 'logging', access: false },
  { path: 'leveling.ignoredChannels.*', label: 'ignored channel', page: 'leveling', module: 'leveling', access: false },
  { path: 'starboard.ignoredChannels.*', label: 'ignored channel', page: 'starboard', module: 'starboard', access: false },
  { path: 'automod.exemptChannels.*', label: 'exempt channel', page: 'automod', module: 'automod', access: false },
  { path: 'welcome.autoroles.*', label: 'join role', page: 'welcome', module: 'welcome', kind: 'role' },
  { path: 'welcome.botRoles.*', label: 'bot join role', page: 'welcome', module: 'welcome', kind: 'role' },
  { path: 'leveling.rewards.*.role', label: 'level reward role', page: 'leveling', module: 'leveling', kind: 'role' },
  { path: 'invites.rewards.*.role', label: 'invite reward role', page: 'invites', module: 'invites', kind: 'role' },
  { path: 'tickets.supportRoles.*', label: 'support role', page: 'tickets', module: 'tickets', kind: 'role' },
  { path: 'rolemenus.menus.*.roles.*.role', label: 'menu role', page: 'rolemenus', module: 'rolemenus', kind: 'role' },
  { path: 'events.role', label: 'event role', page: 'events', module: 'events', kind: 'role' },
  { path: 'verification.role', label: 'verified role', page: 'shield', module: 'verification', kind: 'role' },
  { path: 'workflows.items.*.actions.*.role', label: 'workflow role', page: 'workflows', module: 'workflows', kind: 'role' },
  { path: 'staff.roles.*.role', label: 'staff role', page: 'staff', kind: 'role' },
  { path: 'leveling.ignoredRoles.*', label: 'ignored role', page: 'leveling', module: 'leveling', kind: 'role', optional: true },
  { path: 'music.djRole', label: 'DJ role', page: 'music', module: 'music', kind: 'role', optional: true },
  { path: 'rolemenus.menus.*.requiredRole', label: 'required role', page: 'rolemenus', module: 'rolemenus', kind: 'role', optional: true },
  { path: 'verification.removeRole', label: 'role removed on verify', page: 'shield', module: 'verification', kind: 'role', optional: true },
  { path: 'automod.exemptRoles.*', label: 'exempt role', page: 'automod', module: 'automod', kind: 'role', optional: true },
  { path: 'workflows.items.*.conditions.*.role', label: 'workflow condition role', page: 'workflows', module: 'workflows', kind: 'role', optional: true },
];

// Permissions the invite link asks for. Core ones are errors when missing, the rest warnings,
// because only some features need them.
const BOT_PERMISSIONS = [
  ['ViewChannel', true, 'Without it the bot cannot see its channels at all.'],
  ['SendMessages', true, 'Without it the bot cannot post messages, replies or panels.'],
  ['EmbedLinks', true, 'Almost every bot message is an embed.'],
  ['ReadMessageHistory', true, 'The bot needs it to edit, delete and reply to older messages.'],
  ['ManageRoles', true, 'Join roles, level rewards, invite rewards and role menus need it.'],
  ['ManageChannels', true, 'Tickets, temporary voice rooms, server stats and /lock need it.'],
  ['ManageMessages', false, 'Automod needs it to delete messages.'],
  ['ManageGuild', false, 'Server-wide features and invite handling use it.'],
  ['ManageWebhooks', false, 'The webhook features use it.'],
  ['ManageGuildExpressions', false, 'The emoji pack needs it.'],
  ['KickMembers', false, 'Kick and some automod actions need it.'],
  ['BanMembers', false, 'Ban and some automod actions need it.'],
  ['ModerateMembers', false, 'Timeouts need it.'],
  ['ViewAuditLog', false, 'The moderation log reads it.'],
  ['CreatePublicThreads', false, 'Auto threads, suggestions and tickets need it.'],
  ['SendMessagesInThreads', false, 'The bot answers in threads with it.'],
  ['AttachFiles', false, 'Transcripts and rank cards are uploaded files.'],
  ['AddReactions', false, 'Counting, suggestions and the starboard react with it.'],
  ['UseExternalEmojis', false, 'The bot posts its own emojis.'],
  ['Connect', false, 'Music and temporary voice need it.'],
  ['Speak', false, 'Music playback needs it.'],
  ['MoveMembers', false, 'Music and temp voice controls need it.'],
];

// What the bot needs in a text channel, and in a voice channel. The second value makes a missing
// permission an error rather than a warning.
const TEXT_ACCESS = [['ViewChannel', true], ['SendMessages', true], ['EmbedLinks', false], ['ReadMessageHistory', false]];
const VOICE_ACCESS = [['ViewChannel', true], ['Connect', true], ['Speak', false]];

// Permissions no @everyone role should carry. The second value is the severity to report.
const EVERYONE_RISKY = [
  ['Administrator', 'error'], ['ManageGuild', 'error'], ['ManageRoles', 'error'], ['ManageChannels', 'error'],
  ['ManageWebhooks', 'error'], ['BanMembers', 'error'], ['KickMembers', 'error'],
  ['ModerateMembers', 'warn'], ['MentionEveryone', 'warn'],
];

// The danger list from util.js, repeated as bits so plain role mocks can be checked too.
const ROLE_RISKY = [
  ['Administrator', P.Administrator], ['Manage Server', P.ManageGuild], ['Manage Roles', P.ManageRoles],
  ['Manage Channels', P.ManageChannels], ['Manage Webhooks', P.ManageWebhooks], ['Ban Members', P.BanMembers],
  ['Kick Members', P.KickMembers], ['Timeout Members', P.ModerateMembers],
];

const GRANT_META = {
  autoroles: { label: 'join roles', page: 'welcome', module: 'welcome' },
  botRoles: { label: 'bot join roles', page: 'welcome', module: 'welcome' },
  rewards: { label: 'level rewards', page: 'leveling', module: 'leveling' },
  inviteRewards: { label: 'invite rewards', page: 'invites', module: 'invites' },
  menus: { label: 'role menu roles', page: 'rolemenus', module: 'rolemenus' },
  workflows: { label: 'workflow roles', page: 'workflows', module: 'workflows' },
  verification: { label: 'verification role', page: 'shield', module: 'verification' },
};

// Why the bot cannot hand `role` out, or null when it can.
function grantProblem(role, botTop) {
  if (role?.managed) return 'it belongs to an integration or bot';
  if (botTop && (role?.position ?? 0) >= (botTop.position ?? 0)) return "the bot's own highest role is not above it";
  const risky = ROLE_RISKY.find(([, flag]) => has(role?.permissions, flag));
  return risky ? `it has the ${risky[0]} permission` : null;
}

// Read-only report on how well one server is set up.
export function runServerDoctor(guild) {
  if (!guild?.id) throw new UserError('Pick a server first.');
  const settings = settingsFor(guild);
  const checks = [];
  const add = (check) => checks.push({ detail: '', fixHint: '', page: 'overview', ...check });
  const on = (module) => !module || settings?.modules?.[module] !== false;

  const me = guild.members?.me ?? null;
  const botTop = highestRoleOf(me);
  const botBits = me ? simulatePermissions(guild, { roleIds: roleIdsOf(me), userId: me.id }).effective : 0n;
  const channelCache = cacheOf(guild.channels);
  const roleCache = cacheOf(guild.roles);

  // 1. The bot itself.
  if (!me) {
    add({
      id: 'bot.member', category: 'permissions', severity: 'error', title: 'The bot is not in this server',
      detail: 'Its member record is missing, so no permission can be checked.',
      fixHint: 'Re-invite the bot with the link from the setup check, then run the doctor again.',
    });
  } else {
    const missing = BOT_PERMISSIONS.filter(([name]) => !has(botBits, P[name]));
    for (const [name, core, why] of missing) {
      add({
        id: `permissions.${name}`, category: 'permissions', severity: core ? 'error' : 'warn',
        title: `The bot is missing ${spaced(name)}`, detail: why,
        fixHint: 'Re-invite the bot with the invite link, or turn the permission on for its role.',
      });
    }
    if (!missing.length) {
      add({
        id: 'permissions.all', category: 'permissions', severity: 'ok',
        title: 'The bot has every permission it asks for',
        detail: `All ${BOT_PERMISSIONS.length} permissions from the invite link are present.`,
      });
    }
  }

  // 2. Configured channel and role IDs that no longer exist or point at the wrong kind.
  const broken = [];
  const seenRefs = new Set();
  for (const ref of REFS) {
    if (!on(ref.module)) continue;
    if (!(ref.kind === 'role' ? roleCache : channelCache)) continue;
    for (const id of valuesAt(settings, ref.path)) {
      const key = `${ref.path}:${id}`;
      if (seenRefs.has(key)) continue;
      seenRefs.add(key);
      if (ref.kind === 'role') {
        if (roleById(guild, id)) continue;
        broken.push({ ref, id, title: `The ${ref.label} no longer exists`, detail: `Saved as ${id}, but no role with that ID is in this server.`, severity: ref.optional ? 'warn' : 'error' });
        continue;
      }
      const channel = channelById(guild, id);
      if (!channel) {
        broken.push({ ref, id, title: `The ${ref.label} no longer exists`, detail: `Saved as ${id}, but no channel with that ID is in this server.`, severity: ref.optional ? 'warn' : 'error' });
        continue;
      }
      const kind = channelKind(channel);
      const wanted = ref.kind ?? 'text';
      if (!kind || kind === wanted) continue;
      const actual = kind === 'category' ? 'a category' : kind === 'voice' ? 'a voice channel' : 'a text channel';
      broken.push({ ref, id, title: `The ${ref.label} is not a ${wanted === 'category' ? 'category' : wanted === 'voice' ? 'voice channel' : 'text channel'}`, detail: `${channelLabel(channel)} is ${actual}.`, severity: 'error' });
    }
  }
  for (const item of broken.slice(0, 12)) {
    add({
      id: `settings.${item.ref.path}.${item.id}`, category: 'settings', severity: item.severity,
      title: item.title, detail: item.detail,
      fixHint: `Pick a new one on the ${item.ref.page} page, or clear it to switch the notice off.`,
      page: item.ref.page,
    });
  }
  if (broken.length > 12) {
    add({
      id: 'settings.more', category: 'settings', severity: 'error',
      title: `${broken.length - 12} more saved IDs are broken`,
      detail: 'Fix the ones above first, then run the doctor again.',
      fixHint: 'Check each page that saves a channel or role.',
    });
  }
  if (!broken.length) {
    add({
      id: 'settings.refs', category: 'settings', severity: 'ok',
      title: 'Every saved channel and role still exists', detail: 'Nothing a feature points at has been deleted or moved.',
    });
  }

  // 3. Whether the bot can actually post where its features post.
  if (me) {
    const posting = new Map();
    for (const ref of REFS) {
      if (ref.access === false || ref.kind === 'role' || !on(ref.module) || !channelCache) continue;
      const wanted = ref.kind ?? 'text';
      if (wanted !== 'text' && wanted !== 'voice') continue;
      for (const id of valuesAt(settings, ref.path)) {
        const channel = channelById(guild, id);
        if (!channel) continue;
        const kind = channelKind(channel);
        if (kind !== wanted) continue;
        const entry = posting.get(channel.id) ?? { channel, page: ref.page, labels: new Set() };
        entry.labels.add(ref.label);
        posting.set(channel.id, entry);
      }
    }

    const problems = [];
    for (const { channel, page, labels } of posting.values()) {
      const effective = simulatePermissions(guild, { channelId: channel.id, roleIds: roleIdsOf(me), userId: me.id }).effective;
      const need = channelKind(channel) === 'voice' ? VOICE_ACCESS : TEXT_ACCESS;
      const lacking = need.filter(([name]) => !has(effective, P[name]));
      if (lacking.length) problems.push({ channel, page, labels, lacking, hard: lacking.some(([, core]) => core) });
    }

    for (const problem of problems.slice(0, 10)) {
      add({
        id: `channels.${problem.channel.id}`, category: 'channels', severity: problem.hard ? 'error' : 'warn',
        title: `The bot cannot use ${channelLabel(problem.channel)}`,
        detail: `Missing ${problem.lacking.map(([name]) => spaced(name)).join(', ')}, needed for ${[...problem.labels].join(', ')}.`,
        fixHint: `Give the bot's role access to ${channelLabel(problem.channel)} on that channel's Permissions tab.`,
        page: problem.page,
      });
    }
    if (!problems.length && posting.size) {
      add({
        id: 'channels.access', category: 'channels', severity: 'ok',
        title: 'The bot can post in every channel it was given',
        detail: `${posting.size} channel${posting.size === 1 ? '' : 's'} checked for view, send and embed access.`,
      });
    }
  }

  // 4. @everyone permissions no server should keep.
  const everyone = everyoneRole(guild);
  const everyoneBits = bits(everyone?.permissions);
  const riskyEveryone = EVERYONE_RISKY.filter(([name]) => has(everyoneBits, P[name]));
  for (const [name, severity] of riskyEveryone) {
    add({
      id: `everyone.${name}`, category: 'everyone', severity,
      title: `@everyone has ${spaced(name)}`,
      detail: 'Every member gets it, including anyone who joins later.',
      fixHint: 'Turn it off for @everyone in Server Settings, then Roles.',
      page: 'overview',
    });
  }
  if (!riskyEveryone.length) {
    add({
      id: 'everyone.safe', category: 'everyone', severity: 'ok',
      title: '@everyone has no dangerous permission',
      detail: 'New members cannot manage the server, kick, ban or mention everyone.',
    });
  }

  // 5. Role hierarchy traps: roles the bot must hand out but cannot reach.
  const grants = roleGrants(settings);
  const grantIssues = new Map();
  let grantCount = 0;
  for (const [key, grant] of Object.entries(grants)) {
    for (const id of new Set(grant.roles)) {
      if (!on(GRANT_META[key]?.module)) continue;
      const role = roleById(guild, id);
      if (!role) continue;
      grantCount += 1;
      const problem = grantProblem(role, botTop);
      if (!problem) continue;
      const group = grantIssues.get(key) ?? { label: GRANT_META[key]?.label ?? key, page: GRANT_META[key]?.page ?? 'overview', entries: [] };
      group.entries.push(`${role.name}: ${problem}`);
      grantIssues.set(key, group);
    }
  }
  for (const [key, group] of grantIssues) {
    add({
      id: `hierarchy.${key}`, category: 'hierarchy', severity: 'error',
      title: `The bot cannot hand out all its ${group.label}`,
      detail: `${group.entries.join('; ')}.`,
      fixHint: "Drag the bot's role above those roles in Server Settings, then Roles.",
      page: group.page,
    });
  }
  if (grantCount && !grantIssues.size && botTop) {
    add({
      id: 'hierarchy.ok', category: 'hierarchy', severity: 'ok',
      title: 'The bot can hand out every role it manages',
      detail: `Its highest role, ${botTop.name}, sits above all ${grantCount} of them.`,
    });
  }

  const summary = { ok: 0, warn: 0, error: 0 };
  for (const check of checks) summary[check.severity] += 1;
  const weighted = summary.ok + summary.warn * 0.4;
  const score = checks.length ? Math.round((100 * weighted) / checks.length) : 100;
  return { score, summary, checks };
}

// ---- First-run checklist --------------------------------------------------

const CHECKLIST = [
  ['permissions', 'Bot permissions', 'Give the bot every permission its invite link asks for.', 'overview'],
  ['hierarchy', "The bot's role", 'Move the bot above the roles it hands out, so join roles and rewards work.', 'overview'],
  ['owner', 'Server safety', 'Turn off dangerous @everyone permissions such as Administrator.', 'overview'],
  ['welcome', 'Welcome message', 'Pick a welcome channel so new members see a greeting.', 'welcome'],
  ['logging', 'Log channels', 'Pick where message and moderation logs go.', 'logging'],
  ['automod', 'Automod', 'Switch automod on to filter spam, invites and bad links.', 'automod'],
  ['roles', 'Roles new members get', 'Set a join role, level rewards or a role menu.', 'rolemenus'],
  ['tickets', 'Support path', 'Add a ticket panel or a suggestions channel for members to reach staff.', 'tickets'],
  ['leveling', 'Leveling', 'Keep level-up announcements on, or send them to their own channel.', 'leveling'],
  ['staff', 'Staff access', 'Give your staff roles the dashboard pages they need.', 'staff'],
];

// Deterministic readiness list, built from the same checks the doctor reports.
export function getFirstRunChecklist(guild) {
  if (!guild?.id) throw new UserError('Pick a server first.');
  const settings = settingsFor(guild);
  const doctor = runServerDoctor(guild);
  const failed = (category) => doctor.checks.some((check) => check.category === category && check.severity === 'error');
  const on = (module) => settings?.modules?.[module] !== false;
  const grants = roleGrants(settings);
  const granted = Object.values(grants).some((grant) => grant.roles.length > 0);

  const done = {
    permissions: !failed('permissions'),
    hierarchy: !failed('hierarchy'),
    owner: !failed('everyone'),
    welcome: on('welcome') && Boolean(settings.welcome.channel),
    logging: on('logging') && Boolean(settings.logging.channel ?? settings.logging.modChannel),
    automod: on('automod'),
    roles: granted || Boolean(settings.staff.roles.length),
    tickets: Boolean(settings.tickets.panels.length || settings.tickets.category || settings.suggestions.channel),
    leveling: on('leveling') && settings.leveling.announce !== 'off',
    staff: settings.staff.roles.length > 0,
  };

  const items = CHECKLIST.map(([id, title, detail, page]) => ({ id, title, detail, page, done: Boolean(done[id]) }));
  const completed = items.filter((item) => item.done).length;
  const percent = Math.round((100 * completed) / items.length);
  return { items, done: completed, total: items.length, percent, ready: completed === items.length };
}
