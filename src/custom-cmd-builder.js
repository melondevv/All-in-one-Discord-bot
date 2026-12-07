// Custom Slash Command Builder: per-server slash commands assembled from safe, pre-built actions.
//
// SECURITY MODEL: a stored command is plain JSON. Nothing here evaluates code, imports modules,
// runs shell commands or calls the Discord API with a caller-supplied webhook URL. Every action is
// one of a fixed list, and every channel, role and webhook is resolved against the guild the
// command belongs to. Roles are checked with givenRoleProblem() when the command is saved and
// again when it runs, so a role edited to carry Administrator later can never be handed out.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Events,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
} from 'discord.js';
import { db, sql } from './db.js';
import { buildDiscordMultiMessage, validateMultiEmbedPayload } from './embed-payload.js';
import { runActions as runWorkflowActions } from './features/workflows.js';
import { getGuild } from './settings.js';
import { embed, reply, theme } from './theme.js';
import { fill, givenRoleProblem, ID_RE, UserError } from './util.js';
import { sendViaWebhook } from './webhooks.js';

export const MAX_COMMANDS_PER_GUILD = 50;
export const MAX_ARGS = 10;
export const MAX_ACTIONS = 10;
export const MAX_COOLDOWN_SEC = 86_400;
export const MIN_SCHEDULE_MINUTES = 5;
export const MAX_SCHEDULE_MINUTES = 10_080;
export const ARG_TYPES = ['user', 'text', 'number', 'channel', 'role'];
export const ACTION_TYPES = [
  'reply_text',
  'reply_embed',
  'send_channel',
  'add_role',
  'remove_role',
  'send_webhook',
  'publish_announcement',
  'create_ticket',
  'trigger_workflow',
];

const NAME_RE = /^[\da-z_-]{1,32}$/;
const ARG_NAME_RE = /^[\da-z_-]{1,32}$/;
const MAX_ARGS_OPTIONS = MAX_ARGS;
const MAX_REQUIRED_ROLES = 10;
const MAX_CHANNEL_LISTS = 20;
const MAX_MESSAGE_CHARS = 2000;
const TICKET_ACCESS = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
const TICK_MS = 60_000;

db.exec(`
  CREATE TABLE IF NOT EXISTS custom_commands_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    args_json TEXT NOT NULL DEFAULT '[]',
    actions_json TEXT NOT NULL DEFAULT '[]',
    restrictions_json TEXT NOT NULL DEFAULT '{}',
    ephemeral INTEGER NOT NULL DEFAULT 0,
    schedule_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (guild_id, name)
  );
`);

// ---- Small helpers ---------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value : '');

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function cleanId(value, label) {
  const id = text(value).trim();
  if (!ID_RE.test(id)) throw new UserError(`${label} is not valid. Pick it again.`);
  return id;
}

function cleanOptionalId(value, label) {
  const id = text(value).trim();
  if (!id) return '';
  return cleanId(id, label);
}

function cleanBool(value, label, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new UserError(`${label} must be on or off.`);
  return value;
}

function reservedNames(list) {
  if (!list) return new Set();
  const entries =
    typeof list.keys === 'function' && typeof list.get === 'function'
      ? [...list.keys()]
      : Array.isArray(list) || list instanceof Set
        ? [...list]
        : [];
  return new Set(entries.map((name) => String(name).toLowerCase()));
}

// ---- Argument validation ---------------------------------------------------------------------

function normalizeArgs(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new UserError('Command options must be a list.');
  if (raw.length > MAX_ARGS_OPTIONS) {
    throw new UserError(`A command can have up to ${MAX_ARGS_OPTIONS} options.`);
  }

  const seen = new Set();
  const args = raw.map((rawArg, index) => {
    const label = `Option ${index + 1}`;
    if (!isObject(rawArg)) throw new UserError(`${label} must be an object.`);

    const name = text(rawArg.name).trim().toLowerCase();
    if (!ARG_NAME_RE.test(name)) {
      throw new UserError(
        `${label} name must be 1–32 characters using only lowercase letters, numbers, hyphens or underscores.`,
      );
    }
    if (seen.has(name)) throw new UserError(`Two options are both named "${name}". Option names must be unique.`);
    seen.add(name);

    const description = text(rawArg.description).trim();
    if (!description) throw new UserError(`${label} needs a description.`);
    if (description.length > 100) throw new UserError(`${label} description must be 100 characters or fewer.`);

    if (!ARG_TYPES.includes(rawArg.type)) {
      throw new UserError(`${label} type must be one of: ${ARG_TYPES.join(', ')}.`);
    }

    return {
      name,
      description,
      type: rawArg.type,
      required: rawArg.required === true,
    };
  });

  // Discord requires required options before optional ones. Sorting here keeps every stored
  // command deployable no matter what order the editor sent them in.
  return [...args.filter((arg) => arg.required), ...args.filter((arg) => !arg.required)];
}

// ---- Restriction validation ------------------------------------------------------------------

function cleanIdList(value, label, max) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new UserError(`${label} must be a list.`);
  if (value.length > max) throw new UserError(`${label} can have up to ${max} entries.`);
  return [...new Set(value.map((id, index) => cleanId(id, `${label} entry ${index + 1}`)))];
}

function normalizeRestrictions(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (!isObject(raw)) throw new UserError('Command restrictions must be an object.');

  const cooldownSec = raw.cooldownSec === undefined || raw.cooldownSec === null ? 0 : Number(raw.cooldownSec);
  if (!Number.isInteger(cooldownSec) || cooldownSec < 0 || cooldownSec > MAX_COOLDOWN_SEC) {
    throw new UserError(`Cooldown must be a whole number of seconds from 0 to ${MAX_COOLDOWN_SEC}.`);
  }

  const requiredRoles = cleanIdList(raw.requiredRoles, 'Required roles', MAX_REQUIRED_ROLES);
  const allowedChannels = cleanIdList(raw.allowedChannels, 'Allowed channels', MAX_CHANNEL_LISTS);
  const blockedChannels = cleanIdList(raw.blockedChannels, 'Blocked channels', MAX_CHANNEL_LISTS);

  const both = allowedChannels.find((id) => blockedChannels.includes(id));
  if (both) throw new UserError('A channel cannot be both allowed and blocked.');

  return { cooldownSec, requiredRoles, allowedChannels, blockedChannels };
}

// ---- Schedule validation ---------------------------------------------------------------------

function normalizeSchedule(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) throw new UserError('The schedule must be an object.');

  const enabled = cleanBool(raw.enabled, 'Schedule enabled', false);
  const intervalMinutes = Number(raw.intervalMinutes);
  if (
    !Number.isInteger(intervalMinutes) ||
    intervalMinutes < MIN_SCHEDULE_MINUTES ||
    intervalMinutes > MAX_SCHEDULE_MINUTES
  ) {
    throw new UserError(
      `Schedule interval must be a whole number of minutes from ${MIN_SCHEDULE_MINUTES} to ${MAX_SCHEDULE_MINUTES}.`,
    );
  }

  const channelId = cleanOptionalId(raw.channelId, 'Schedule channel');
  if (enabled && !channelId) throw new UserError('Pick the channel the scheduled command should post in.');

  return { enabled, intervalMinutes, channelId };
}

// ---- Action validation -----------------------------------------------------------------------

function cleanPayloadValue(value, label) {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) throw new UserError(`${label} must be a message payload.`);
  const clean = validateMultiEmbedPayload(value);
  return { content: clean.content, embeds: clean.embeds, buttons: clean.buttons };
}

function cleanContentValue(value, label) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new UserError(`${label} must be text.`);
  if (value.length > MAX_MESSAGE_CHARS) {
    throw new UserError(`${label} must be ${MAX_MESSAGE_CHARS} characters or fewer.`);
  }
  return value;
}

function normalizeAction(raw, index, ctx) {
  const label = `Action ${index + 1}`;
  if (!isObject(raw)) throw new UserError(`${label} must be an object.`);

  const type = text(raw.type).trim();
  if (!ACTION_TYPES.includes(type)) {
    throw new UserError(`${label} type must be one of: ${ACTION_TYPES.join(', ')}.`);
  }

  if (type === 'reply_text') {
    const content = cleanContentValue(raw.content, `${label} text`);
    if (!content.trim()) throw new UserError(`${label}: type the message to reply with.`);
    return { type, content };
  }

  if (type === 'reply_embed') {
    const payload = cleanPayloadValue(raw.payload, `${label} message`);
    if (!payload) throw new UserError(`${label}: add the embed to reply with.`);
    return { type, payload };
  }

  if (type === 'send_channel' || type === 'send_webhook') {
    const content = cleanContentValue(raw.content, `${label} text`);
    const payload = cleanPayloadValue(raw.payload, `${label} message`);
    if (!content.trim() && !payload) throw new UserError(`${label}: add message text or an embed to send.`);

    if (type === 'send_channel') {
      return { type, channelId: cleanId(raw.channelId, `${label} channel`), content, payload };
    }
    return { type, webhookId: cleanId(raw.webhookId, `${label} webhook`), content, payload };
  }

  if (type === 'add_role' || type === 'remove_role') {
    const roleId = cleanId(raw.roleId, `${label} role`);
    const target = raw.target === undefined || raw.target === null || raw.target === '' ? 'invoker' : raw.target;
    if (target !== 'invoker' && target !== 'arg') {
      throw new UserError(`${label} must give the role to the person who ran the command, or to a user option.`);
    }

    let argName = '';
    if (target === 'arg') {
      argName = text(raw.argName).trim();
      const arg = ctx.args.find((option) => option.name === argName);
      if (!arg) throw new UserError(`${label}: pick one of this command's user options.`);
      if (arg.type !== 'user') throw new UserError(`${label}: only a user option can receive a role.`);
    }

    // Save-time role checks. The role object comes from this guild, never from the request, and
    // givenRoleProblem() refuses admin-level roles and roles at or above the editor's own.
    if (ctx.guild?.roles?.cache) {
      const role = ctx.guild.roles.cache.get(roleId);
      if (!role) throw new UserError(`${label}: that role is not in this server.`);
      const actor = ctx.actorMember?.roles?.highest ? ctx.actorMember : null;
      const problem = givenRoleProblem(role, actor) ?? botRoleProblem(ctx.guild, role);
      if (problem) throw new UserError(`${label}: ${problem}`);
    }

    return { type, roleId, target, argName };
  }

  if (type === 'publish_announcement') {
    const channelId = cleanId(raw.channelId, `${label} channel`);
    const title = text(raw.title).trim();
    if (!title) throw new UserError(`${label}: type an announcement title.`);
    if (title.length > 256) throw new UserError(`${label} title must be 256 characters or fewer.`);

    const description = text(raw.description).trim();
    if (!description) throw new UserError(`${label}: type the announcement text.`);
    if (description.length > 4096) throw new UserError(`${label} text must be 4096 characters or fewer.`);

    const pingRoleId = cleanOptionalId(raw.pingRoleId, `${label} ping role`);
    return { type, channelId, title, description, pingRoleId };
  }

  if (type === 'create_ticket') {
    const categoryLabel = text(raw.categoryLabel).trim();
    if (!categoryLabel) throw new UserError(`${label}: type the ticket category name.`);
    if (categoryLabel.length > 80) throw new UserError(`${label} category name must be 80 characters or fewer.`);
    return { type, categoryLabel };
  }

  // trigger_workflow
  const workflowName = text(raw.workflowName).trim();
  if (!workflowName) throw new UserError(`${label}: type the workflow name.`);
  if (workflowName.length > 80) throw new UserError(`${label} workflow name must be 80 characters or fewer.`);

  if (ctx.guildId) {
    const items = getGuild(ctx.guildId).workflows?.items ?? [];
    const found = items.some(
      (workflow) => text(workflow?.name).trim().toLowerCase() === workflowName.toLowerCase(),
    );
    if (!found) throw new UserError(`${label}: there is no workflow named "${workflowName}".`);
  }

  return { type, workflowName };
}

function normalizeActions(raw, ctx) {
  if (!Array.isArray(raw)) throw new UserError('Command actions must be a list.');
  if (raw.length === 0) throw new UserError('Add at least one action to the command.');
  if (raw.length > MAX_ACTIONS) throw new UserError(`A command can have up to ${MAX_ACTIONS} actions.`);
  return raw.map((action, index) => normalizeAction(action, index, ctx));
}

// ---- Public validation -----------------------------------------------------------------------

// Validates and normalizes a command. Throws UserError with plain words on the first problem.
// `builtInCommands` is the client's command map (or any list of names) so custom commands can
// never shadow a built-in. `guild` may be a real guild (enables role checks) or `{ id }`.
export function validateCustomCommandV2(input, builtInCommands = null, guild = null, actorMember = null) {
  if (!isObject(input)) throw new UserError('Custom command data must be an object.');

  const guildId = text(guild?.id).trim() || null;
  const existingId = Number.isInteger(input.id) && input.id > 0 ? input.id : null;

  const name = text(input.name).trim().toLowerCase();
  if (!NAME_RE.test(name)) {
    throw new UserError(
      'Command name must be 1–32 characters using only lowercase letters, numbers, hyphens or underscores.',
    );
  }
  if (reservedNames(builtInCommands).has(name)) {
    throw new UserError(`"/${name}" is already a built-in command. Choose a different name.`);
  }

  const description = text(input.description).trim();
  if (!description) throw new UserError('Command description cannot be empty.');
  if (description.length > 100) throw new UserError('Command description must be 100 characters or fewer.');

  const enabled = cleanBool(input.enabled, 'Enabled', true);
  const ephemeral = cleanBool(input.ephemeral, 'Ephemeral replies', false);

  const args = normalizeArgs(input.args);
  const restrictions = normalizeRestrictions(input.restrictions);
  const schedule = normalizeSchedule(input.schedule);
  const actions = normalizeActions(input.actions, {
    args,
    guild,
    guildId,
    actorMember,
  });

  if (guildId) {
    if (!existingId) {
      const row = sql('SELECT COUNT(*) AS n FROM custom_commands_v2 WHERE guild_id = ?').get(guildId);
      if (Number(row?.n ?? 0) >= MAX_COMMANDS_PER_GUILD) {
        throw new UserError(`You can have up to ${MAX_COMMANDS_PER_GUILD} custom commands.`);
      }
    }

    const clash = sql('SELECT id FROM custom_commands_v2 WHERE guild_id = ? AND name = ?').get(guildId, name);
    if (clash && Number(clash.id) !== existingId) {
      throw new UserError(`"/${name}" already exists in this server. Choose a different name.`);
    }
  }

  return { name, description, enabled, args, actions, restrictions, ephemeral, schedule };
}

// ---- Slash command builder -------------------------------------------------------------------

// Turns a stored command into a real SlashCommandBuilder with typed options.
export function buildSlashCommandV2(cmd) {
  if (!isObject(cmd)) throw new UserError('Custom command data is missing.');

  const name = text(cmd.name).trim().toLowerCase();
  if (!NAME_RE.test(name)) throw new UserError('That command name is not valid.');

  const builder = new SlashCommandBuilder()
    .setName(name)
    .setDescription(text(cmd.description).trim().slice(0, 100) || 'Custom command')
    .setContexts(InteractionContextType.Guild);

  const args = [...(Array.isArray(cmd.args) ? cmd.args : [])]
    .filter(isObject)
    .sort((a, b) => Number(Boolean(b.required)) - Number(Boolean(a.required)));

  for (const arg of args) {
    const optionName = text(arg.name).trim().toLowerCase();
    if (!ARG_NAME_RE.test(optionName)) continue;
    const optionDescription = text(arg.description).trim().slice(0, 100) || 'Option';
    const required = arg.required === true;

    if (arg.type === 'user') {
      builder.addUserOption((option) =>
        option.setName(optionName).setDescription(optionDescription).setRequired(required),
      );
    } else if (arg.type === 'number') {
      builder.addNumberOption((option) =>
        option.setName(optionName).setDescription(optionDescription).setRequired(required),
      );
    } else if (arg.type === 'channel') {
      builder.addChannelOption((option) =>
        option.setName(optionName).setDescription(optionDescription).setRequired(required),
      );
    } else if (arg.type === 'role') {
      builder.addRoleOption((option) =>
        option.setName(optionName).setDescription(optionDescription).setRequired(required),
      );
    } else {
      builder.addStringOption((option) =>
        option.setName(optionName).setDescription(optionDescription).setRequired(required),
      );
    }
  }

  return builder;
}

// ---- Placeholders ----------------------------------------------------------------------------

function buildVars({ guild, member, channelId, argValues = [] }) {
  const botId = guild?.members?.me?.id ?? guild?.client?.user?.id ?? '';
  const userId = member?.id ?? member?.user?.id ?? botId;
  const userName = member?.displayName ?? member?.user?.username ?? guild?.client?.user?.username ?? 'Member';
  const memberCount = Number.isFinite(Number(guild?.memberCount)) ? String(guild.memberCount) : '';

  const vars = {
    user: userId ? `<@${userId}>` : '',
    'user.name': userName,
    'user.tag': member?.user?.username ?? userName,
    'user.id': userId ? String(userId) : '',
    server: guild?.name ?? 'Server',
    member_count: memberCount,
    count: memberCount,
    channel: channelId ? `<#${channelId}>` : '',
  };

  for (const arg of argValues) {
    vars[`arg.${arg.name}`] = arg.value ?? '';
    vars[`arg.${arg.name}.id`] = arg.id ?? '';
    vars[`arg.${arg.name}.mention`] = arg.mention ?? '';
  }

  return vars;
}

function readArgValues(interaction, args) {
  const values = [];
  for (const arg of args ?? []) {
    const name = text(arg?.name);
    if (!name || !interaction?.options) continue;

    if (arg.type === 'user') {
      const member = interaction.options.getMember?.(name) ?? null;
      const user = member?.user ?? interaction.options.getUser?.(name) ?? null;
      const id = user?.id ? String(user.id) : '';
      values.push({ name, value: id ? `<@${id}>` : '', id, mention: id ? `<@${id}>` : '' });
    } else if (arg.type === 'channel') {
      const channel = interaction.options.getChannel?.(name) ?? null;
      const id = channel?.id ? String(channel.id) : '';
      values.push({ name, value: id ? `<#${id}>` : '', id, mention: id ? `<#${id}>` : '' });
    } else if (arg.type === 'role') {
      const role = interaction.options.getRole?.(name) ?? null;
      const id = role?.id ? String(role.id) : '';
      values.push({ name, value: id ? `<@&${id}>` : '', id, mention: id ? `<@&${id}>` : '' });
    } else if (arg.type === 'number') {
      const number = interaction.options.getNumber?.(name);
      values.push({ name, value: number === null || number === undefined ? '' : String(number), id: '', mention: '' });
    } else {
      const string = interaction.options.getString?.(name) ?? '';
      values.push({ name, value: String(string), id: '', mention: '' });
    }
  }
  return values;
}

// Fills {placeholders} anywhere inside a payload, including nested embeds and buttons.
function fillDeep(value, vars) {
  if (typeof value === 'string') return fill(value, vars);
  if (Array.isArray(value)) return value.map((item) => fillDeep(item, vars));
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillDeep(item, vars)]));
  }
  return value;
}

// ---- Execution -------------------------------------------------------------------------------

const cooldowns = new Map(); // "guildId:commandId:userId" -> expiresAtMs

function memberHasRole(member, roleId) {
  if (!member?.roles) return false;
  if (typeof member.roles.cache?.has === 'function') return member.roles.cache.has(roleId);
  if (Array.isArray(member.roles)) return member.roles.includes(roleId);
  if (typeof member.roles.has === 'function') return member.roles.has(roleId);
  return false;
}

function canManageGuild(interaction, member) {
  if (typeof interaction?.memberPermissions?.has === 'function' && interaction.memberPermissions.has(P.ManageGuild)) {
    return true;
  }
  if (typeof member?.permissions?.has === 'function' && member.permissions.has(P.ManageGuild)) return true;
  return false;
}

function botRoleProblem(guild, role) {
  const me = guild?.members?.me ?? null;
  if (!me?.roles?.highest) return null;
  if (me.roles.highest.comparePositionTo(role) <= 0) {
    return `The ${role.name} role needs to be below my own highest role.`;
  }
  return null;
}

function enforceRestrictions(cmd, interaction, member, userId, guildId) {
  const restrictions = cmd.restrictions ?? {};
  const channelId = interaction.channelId;

  if (Array.isArray(restrictions.blockedChannels) && restrictions.blockedChannels.includes(channelId)) {
    throw new UserError(`\`/${cmd.name}\` is not allowed in this channel.`);
  }
  if (Array.isArray(restrictions.allowedChannels) && restrictions.allowedChannels.length > 0) {
    if (!restrictions.allowedChannels.includes(channelId)) {
      throw new UserError(
        `\`/${cmd.name}\` only works in ${restrictions.allowedChannels.map((id) => `<#${id}>`).join(', ')}.`,
      );
    }
  }
  if (Array.isArray(restrictions.requiredRoles) && restrictions.requiredRoles.length > 0) {
    const allowed =
      canManageGuild(interaction, member) ||
      restrictions.requiredRoles.some((roleId) => memberHasRole(member, roleId));
    if (!allowed) throw new UserError("You don't have a role this command requires.");
  }

  const cooldownSec = Number(restrictions.cooldownSec) || 0;
  if (cooldownSec > 0 && userId) {
    if (cooldowns.size > 10_000) {
      const now = Date.now();
      for (const [key, expiresAt] of cooldowns) {
        if (expiresAt <= now) cooldowns.delete(key);
      }
    }
    const key = `${guildId}:${cmd.id}:${userId}`;
    const now = Date.now();
    const expiresAt = cooldowns.get(key) ?? 0;
    if (expiresAt > now) {
      const remaining = Math.ceil((expiresAt - now) / 1000);
      throw new UserError(`Please wait **${remaining}s** before using \`/${cmd.name}\` again.`);
    }
    cooldowns.set(key, now + cooldownSec * 1000);
  }
}

async function resolveChannel(guild, channelId) {
  const id = text(channelId).trim();
  if (!ID_RE.test(id)) throw new UserError('That channel is not set up correctly.');
  let channel = guild?.channels?.cache?.get?.(id) ?? null;
  if (!channel) {
    try {
      channel = await guild.channels.fetch(id);
    } catch {
      channel = null;
    }
  }
  if (!channel) throw new UserError('That channel no longer exists in this server.');
  if (typeof channel.isTextBased === 'function' && !channel.isTextBased()) {
    throw new UserError(`#${channel.name ?? id} is not a text channel.`);
  }
  return channel;
}

async function resolveRole(guild, roleId) {
  const id = text(roleId).trim();
  let role = guild?.roles?.cache?.get?.(id) ?? null;
  if (!role) {
    try {
      role = await guild.roles.fetch(id);
    } catch {
      role = null;
    }
  }
  if (!role) throw new UserError('That role no longer exists in this server.');
  return role;
}

// Post the payload to the interaction (reply or follow-up) or, for a scheduled run, to the channel.
async function respond(ctx, payload) {
  const final = { allowedMentions: { parse: ['users', 'roles'] }, ...payload };
  if (ctx.cmd?.ephemeral && ctx.interaction) {
    final.flags = (final.flags ?? 0) | MessageFlags.Ephemeral;
  }
  if (ctx.interaction) return reply(ctx.interaction, final);
  if (!ctx.channel) throw new UserError('That scheduled command has no channel to post in.');
  return ctx.channel.send(final);
}

function actionPayload(action, vars) {
  const stored = action.payload ?? null;
  const source = stored
    ? {
        content: action.content?.trim() ? action.content : (stored.content ?? ''),
        embeds: Array.isArray(stored.embeds) ? stored.embeds : [],
        buttons: Array.isArray(stored.buttons) ? stored.buttons : [],
      }
    : { content: action.content ?? '' };
  return fillDeep(source, vars);
}

async function sendActionMessage(ctx, action, vars) {
  const filled = actionPayload(action, vars);
  const clean = validateMultiEmbedPayload(filled);
  return buildDiscordMultiMessage(ctx.guildId, clean);
}

async function resolveTargetMember(ctx, action) {
  if (action.target === 'arg') {
    if (!ctx.interaction) throw new UserError('This command needs someone to run it.');
    const name = action.argName;
    let member = ctx.interaction.options?.getMember?.(name) ?? null;
    if (!member) {
      const user = ctx.interaction.options?.getUser?.(name) ?? null;
      if (user?.id) member = await fetchMember(ctx.guild, user.id);
    }
    member = await asGuildMember(ctx.guild, member);
    if (!member) throw new UserError('That member is no longer in the server.');
    return member;
  }

  const member = await asGuildMember(ctx.guild, ctx.member);
  if (!member) throw new UserError('This command needs someone to run it.');
  return member;
}

async function fetchMember(guild, userId) {
  try {
    return await guild.members.fetch(userId);
  } catch {
    return null;
  }
}

// A raw interaction member cannot change roles; fetch the full GuildMember when needed.
async function asGuildMember(guild, member) {
  if (!member) return null;
  if (typeof member.roles?.add === 'function') return member;
  const id = member.id ?? member.user?.id ?? null;
  if (!id) return null;
  return fetchMember(guild, id);
}

async function runRoleAction(ctx, action) {
  const role = await resolveRole(ctx.guild, action.roleId);

  // Re-checked at runtime, never trusted from storage: the role may have gained permissions or
  // moved above the bot since the command was saved.
  const problem = givenRoleProblem(role) ?? botRoleProblem(ctx.guild, role);
  if (problem) throw new UserError(problem);

  const member = await resolveTargetMember(ctx, action);
  const has = memberHasRole(member, role.id);
  const reason = `Custom command /${ctx.cmd.name}`.slice(0, 512);

  if (action.type === 'add_role' && !has) await member.roles.add(role, reason);
  if (action.type === 'remove_role' && has) await member.roles.remove(role, reason);
}

async function runAnnouncement(ctx, action, vars) {
  const channel = await resolveChannel(ctx.guild, action.channelId);
  const t = theme(ctx.guildId);
  const payload = {
    embeds: [
      embed(t, {
        title: fill(action.title, vars),
        text: fill(action.description, vars),
      }),
    ],
    allowedMentions: { parse: ['users', 'roles'] },
  };
  if (action.pingRoleId) payload.content = `<@&${action.pingRoleId}>`;

  const message = await channel.send(payload);
  if (channel.type === ChannelType.GuildAnnouncement && typeof message?.crosspost === 'function') {
    await message.crosspost().catch(() => {});
  }
}

function ticketSlug(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function ticketControlRow(guildId) {
  const t = theme(guildId);
  const claim = new ButtonBuilder().setCustomId('ticket:claim').setLabel('Claim').setStyle(ButtonStyle.Secondary);
  const close = new ButtonBuilder().setCustomId('ticket:close').setLabel('Close ticket').setStyle(ButtonStyle.Danger);
  const claimEmoji = t.e('user');
  const closeEmoji = t.e('lock');
  if (claimEmoji) claim.setEmoji(claimEmoji);
  if (closeEmoji) close.setEmoji(closeEmoji);
  return new ActionRowBuilder().addComponents(claim, close);
}

// Opens a private ticket channel for the person who ran the command, using the same settings,
// layout and control buttons as the Tickets feature. The buttons are handled by tickets.js.
async function openTicket(ctx, categoryLabel) {
  const guild = ctx.guild;
  const user = ctx.user ?? ctx.member?.user ?? ctx.interaction?.user ?? null;
  if (!user?.id) throw new UserError('This command needs someone to run it.');

  const settings = getGuild(guild.id).tickets ?? {};
  const types = (settings.panels ?? []).flatMap((panel) => panel?.types ?? []);
  const wanted = categoryLabel.trim().toLowerCase();
  const type = types.find((item) => text(item?.label).trim().toLowerCase() === wanted) ?? null;

  const categoryName = type?.label?.trim() || categoryLabel.trim();
  const limit = Number(settings.limit) >= 1 ? Number(settings.limit) : 1;
  const open = sql('SELECT channel_id FROM tickets WHERE guild_id = ? AND user_id = ?')
    .all(guild.id, user.id)
    .filter((row) => guild.channels?.cache?.has?.(row.channel_id));
  if (open.length >= limit) {
    const links = open.map((row) => `<#${row.channel_id}>`).join(', ');
    throw new UserError(
      limit === 1
        ? `You already have an open ticket: ${links}`
        : `You already have the maximum of ${limit} open tickets: ${links}`,
    );
  }

  const categoryId = type?.category || settings.category;
  const category = categoryId ? guild.channels?.cache?.get?.(categoryId) : null;
  const rawSupportRoles = type?.supportRoles?.length ? type.supportRoles : (settings.supportRoles ?? []);
  const supportRoles = rawSupportRoles.filter((id) => guild.roles?.cache?.has?.(id));
  const template = type?.message?.trim() ? type.message : settings.message || '';
  const prefix = ticketSlug(categoryName).slice(0, 30) || 'ticket';
  const userSlug = ticketSlug(user.username).slice(0, 40) || user.id.slice(-6);

  let channel;
  try {
    channel = await guild.channels.create({
      name: `${prefix}-${userSlug}`.slice(0, 90),
      type: ChannelType.GuildText,
      parent: category?.type === ChannelType.GuildCategory ? category.id : null,
      topic: `${categoryName} ticket for ${user.username} (${user.id})`.slice(0, 1024),
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
        { id: user.id, allow: TICKET_ACCESS },
        ...supportRoles.map((id) => ({ id, allow: TICKET_ACCESS })),
        ...(guild.members.me?.id
          ? [{ id: guild.members.me.id, allow: [...TICKET_ACCESS, P.ManageChannels] }]
          : []),
      ],
    });
  } catch (error) {
    throw new UserError(
      `I couldn't open a ticket channel. Check my Manage Channels permission. (${error.message})`,
    );
  }

  sql(
    `INSERT INTO tickets (channel_id, guild_id, user_id, created_at, category_name, claimed_by, answers_json, panel_message_id)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL)`,
  ).run(channel.id, guild.id, user.id, Date.now(), categoryName);

  const t = theme(guild.id);
  const vars = ctx.vars ?? buildVars({ guild, member: ctx.member, channelId: channel.id });
  const opening = await channel.send({
    content: [ `<@${user.id}>`, ...supportRoles.map((id) => `<@&${id}>`) ].join(' '),
    embeds: [
      embed(t, {
        title: `${t.e('ticket')} ${categoryName ? `${categoryName} ticket` : 'Ticket'}`,
        text: fill(template, vars),
        fields: [
          { name: 'Opened by', value: `<@${user.id}>`, inline: true },
          { name: 'Status', value: 'Unclaimed', inline: true },
        ],
      }),
    ],
    components: [ticketControlRow(guild.id)],
    allowedMentions: { parse: ['users', 'roles'] },
  });
  if (opening?.id) {
    sql('UPDATE tickets SET panel_message_id = ? WHERE channel_id = ?').run(opening.id, channel.id);
  }

  return channel;
}

async function runAction(ctx, action) {
  const { guild, vars } = ctx;

  if (action.type === 'reply_text') {
    const content = fill(action.content, vars);
    if (!content.trim()) throw new UserError('That reply is empty after filling in the placeholders.');
    await respond(ctx, { content });
    return;
  }

  if (action.type === 'reply_embed') {
    await respond(ctx, await sendActionMessage(ctx, action, vars));
    return;
  }

  if (action.type === 'send_channel') {
    const channel = await resolveChannel(guild, action.channelId);
    await channel.send(await sendActionMessage(ctx, action, vars));
    return;
  }

  if (action.type === 'add_role' || action.type === 'remove_role') {
    await runRoleAction(ctx, action);
    return;
  }

  if (action.type === 'send_webhook') {
    const filled = actionPayload(action, vars);
    const clean = validateMultiEmbedPayload(filled);
    await sendViaWebhook(guild, action.webhookId, clean, { label: `/${ctx.cmd.name}` });
    return;
  }

  if (action.type === 'publish_announcement') {
    await runAnnouncement(ctx, action, vars);
    return;
  }

  if (action.type === 'create_ticket') {
    if (ctx.scheduled || !ctx.interaction) throw new UserError('Opening a ticket needs someone to run it.');
    const channel = await openTicket(ctx, action.categoryLabel);
    await respond(ctx, { content: `Your ticket is open: <#${channel.id}>` });
    return;
  }

  if (action.type === 'trigger_workflow') {
    const workflow = (getGuild(ctx.guildId).workflows?.items ?? []).find(
      (item) => text(item?.name).trim().toLowerCase() === action.workflowName.toLowerCase(),
    );
    if (!workflow) throw new UserError(`There is no workflow named "${action.workflowName}" any more.`);
    await runWorkflowActions(guild, workflow, {
      member: ctx.member ?? undefined,
      channelId: ctx.channel?.id,
      content: '',
      vars,
    });
    return;
  }

  throw new UserError(`Action "${action.type}" is not supported.`);
}

async function runAll(ctx) {
  let ran = 0;
  const errors = [];

  for (const action of ctx.cmd.actions ?? []) {
    try {
      await runAction(ctx, action);
      ran += 1;
    } catch (error) {
      const message = error instanceof UserError ? error.message : `${action.type} failed.`;
      errors.push(message);
      console.warn(`[custom-commands] ${ctx.guildId} /${ctx.cmd.name} ${action.type}: ${error.message}`);
    }
  }

  // Nothing worked at all: tell the person who ran the command the first plain-words reason.
  if (ctx.interaction && errors.length > 0 && ran === 0) throw new UserError(errors[0]);

  return { command: ctx.cmd.name, actions: ran, errors };
}

// Runs one stored command for a slash command interaction. Throws UserError for expected problems
// (switched off, wrong channel, missing role, cooldown) so the router can show them in plain words.
export async function executeCustomCommandV2(interaction, cmd) {
  const guild = interaction?.guild ?? null;
  const guildId = text(interaction?.guildId ?? guild?.id ?? cmd?.guildId).trim();
  if (!guild || !guildId) throw new UserError('Custom commands only work inside a server.');
  if (!cmd) throw new UserError('That custom command does not exist.');
  if (String(cmd.guildId ?? guildId) !== guildId) {
    throw new UserError('That custom command does not belong to this server.');
  }
  if (!cmd.enabled) throw new UserError(`\`/${cmd.name}\` is switched off.`);

  const member =
    interaction.member ??
    (interaction.user ? { id: interaction.user.id, user: interaction.user, roles: [] } : null);
  const userId = interaction.user?.id ?? member?.id ?? member?.user?.id ?? null;
  enforceRestrictions(cmd, interaction, member, userId, guildId);

  const vars = buildVars({
    guild,
    member,
    channelId: interaction.channelId,
    argValues: readArgValues(interaction, cmd.args),
  });

  const ctx = {
    interaction,
    guild,
    guildId,
    member,
    user: interaction.user ?? member?.user ?? null,
    channel: interaction.channel ?? null,
    cmd,
    scheduled: false,
    vars,
  };

  const summary = await runAll(ctx);

  // A command made only of side effects still needs an answer to close the interaction.
  if (!interaction.replied && !interaction.deferred) {
    await reply(interaction, { content: 'Done.', flags: MessageFlags.Ephemeral });
  }

  return summary;
}

// ---- CRUD ------------------------------------------------------------------------------------

function storedRestrictions(raw) {
  const value = isObject(raw) ? raw : {};
  const ids = (list) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
  return {
    cooldownSec: Number.isInteger(value.cooldownSec) && value.cooldownSec >= 0 ? value.cooldownSec : 0,
    requiredRoles: ids(value.requiredRoles),
    allowedChannels: ids(value.allowedChannels),
    blockedChannels: ids(value.blockedChannels),
  };
}

function rowToCommand(row) {
  if (!row) return null;
  const args = parseJson(row.args_json, []);
  const actions = parseJson(row.actions_json, []);
  const schedule = parseJson(row.schedule_json, null);
  return {
    id: Number(row.id),
    guildId: String(row.guild_id),
    name: String(row.name),
    description: String(row.description),
    enabled: Boolean(row.enabled),
    args: Array.isArray(args) ? args : [],
    actions: Array.isArray(actions) ? actions : [],
    restrictions: storedRestrictions(parseJson(row.restrictions_json, {})),
    ephemeral: Boolean(row.ephemeral),
    schedule: isObject(schedule) ? schedule : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listCustomCommandsV2(guildId) {
  const gid = text(guildId).trim();
  if (!gid) return [];
  return sql('SELECT * FROM custom_commands_v2 WHERE guild_id = ? ORDER BY name COLLATE NOCASE ASC')
    .all(gid)
    .map(rowToCommand);
}

export function getCustomCommandV2(guildId, idOrName) {
  const gid = text(guildId).trim();
  const key = idOrName === null || idOrName === undefined ? '' : String(idOrName).trim();
  if (!gid || !key) return null;

  if (/^\d+$/.test(key)) {
    const row = sql('SELECT * FROM custom_commands_v2 WHERE id = ? AND guild_id = ?').get(Number(key), gid);
    if (row) return rowToCommand(row);
  }

  const row = sql('SELECT * FROM custom_commands_v2 WHERE guild_id = ? AND name = ?').get(gid, key.toLowerCase());
  return rowToCommand(row);
}

// Creates or updates a command. `opts`: { id, builtInCommands, guild, actorMember }.
export function saveCustomCommandV2(guildId, input, opts = {}) {
  const gid = text(guildId).trim();
  if (!gid) throw new UserError('A server is required to save a custom command.');

  const existingId = Number.isInteger(opts.id) ? opts.id : Number.isInteger(input?.id) ? input.id : null;
  const clean = validateCustomCommandV2(
    { ...input, id: existingId ?? undefined },
    opts.builtInCommands ?? null,
    opts.guild ?? { id: gid },
    opts.actorMember ?? null,
  );

  const now = Date.now();
  const values = [
    clean.name,
    clean.description,
    clean.enabled ? 1 : 0,
    JSON.stringify(clean.args),
    JSON.stringify(clean.actions),
    JSON.stringify(clean.restrictions),
    clean.ephemeral ? 1 : 0,
    clean.schedule ? JSON.stringify(clean.schedule) : null,
    now,
  ];

  if (existingId) {
    const existing = sql('SELECT id FROM custom_commands_v2 WHERE id = ? AND guild_id = ?').get(existingId, gid);
    if (!existing) throw new UserError('That custom command no longer exists.');

    sql(
      `UPDATE custom_commands_v2
       SET name = ?, description = ?, enabled = ?, args_json = ?, actions_json = ?, restrictions_json = ?,
           ephemeral = ?, schedule_json = ?, updated_at = ?
       WHERE id = ? AND guild_id = ?`,
    ).run(...values, existingId, gid);

    return getCustomCommandV2(gid, existingId);
  }

  const result = sql(
    `INSERT INTO custom_commands_v2
       (guild_id, name, description, enabled, args_json, actions_json, restrictions_json, ephemeral, schedule_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(gid, ...values, now);

  return getCustomCommandV2(gid, Number(result.lastInsertRowid));
}

export function deleteCustomCommandV2(guildId, id) {
  const gid = text(guildId).trim();
  const numeric = Number(id);
  if (!gid || !Number.isInteger(numeric) || numeric <= 0) return false;
  const result = sql('DELETE FROM custom_commands_v2 WHERE id = ? AND guild_id = ?').run(numeric, gid);
  return Number(result.changes) > 0;
}

// ---- Scheduled action runner -----------------------------------------------------------------

const scheduleState = new Map(); // "guildId:commandId" -> last run ms
let schedulerTimer = null;

// Runs every scheduled command that is due. Exported so tests and the dashboard can trigger a tick.
export async function runScheduledCommands(client, nowMs = Date.now()) {
  const rows = sql('SELECT * FROM custom_commands_v2 WHERE enabled = 1 AND schedule_json IS NOT NULL').all();
  const liveKeys = new Set();

  for (const row of rows) {
    const cmd = rowToCommand(row);
    const schedule = cmd.schedule;
    if (!schedule?.enabled) continue;

    const key = `${cmd.guildId}:${cmd.id}`;
    liveKeys.add(key);

    const intervalMs = Number(schedule.intervalMinutes) * 60_000;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) continue;

    // First tick after a restart waits one full interval, so a restart never spams a channel.
    const lastRun = scheduleState.get(key) ?? cmd.updatedAt ?? 0;
    if (nowMs - lastRun < intervalMs) continue;
    scheduleState.set(key, nowMs);

    const guild = client?.guilds?.cache?.get?.(cmd.guildId) ?? null;
    if (!guild) continue;

    const channel = guild.channels?.cache?.get?.(schedule.channelId) ?? null;
    if (!channel || (typeof channel.isTextBased === 'function' && !channel.isTextBased())) {
      console.warn(`[custom-commands] ${cmd.guildId} /${cmd.name}: the schedule channel is gone.`);
      continue;
    }

    const me = guild.members?.me ?? null;
    const ctx = {
      interaction: null,
      guild,
      guildId: cmd.guildId,
      member: me,
      user: me?.user ?? null,
      channel,
      cmd,
      scheduled: true,
      vars: buildVars({ guild, member: me, channelId: channel.id }),
    };

    try {
      const summary = await runAll(ctx);
      if (summary.errors.length > 0) {
        console.warn(
          `[custom-commands] ${cmd.guildId} /${cmd.name}: ${summary.errors.length} action(s) failed.`,
        );
      }
    } catch (error) {
      console.warn(`[custom-commands] ${cmd.guildId} /${cmd.name} schedule: ${error.message}`);
    }
  }

  // Forget commands that were deleted or switched off.
  for (const key of scheduleState.keys()) {
    if (!liveKeys.has(key)) scheduleState.delete(key);
  }
}

// Starts the one-minute tick. Safe to call twice: only one timer ever exists, and it never keeps
// the process alive on its own (.unref()).
export function startCustomCommandScheduler(client) {
  if (!client || schedulerTimer) return schedulerTimer;

  const begin = () => {
    if (schedulerTimer) return;
    schedulerTimer = setInterval(() => {
      runScheduledCommands(client).catch((error) =>
        console.warn(`[custom-commands] schedule tick: ${error.message}`),
      );
    }, TICK_MS);
    schedulerTimer.unref?.();
  };

  if (typeof client.isReady === 'function' && client.isReady()) begin();
  else client.once(Events.ClientReady, begin);

  return schedulerTimer;
}

export default {
  MAX_COMMANDS_PER_GUILD,
  MAX_ARGS,
  MAX_ACTIONS,
  ARG_TYPES,
  ACTION_TYPES,
  validateCustomCommandV2,
  buildSlashCommandV2,
  executeCustomCommandV2,
  listCustomCommandsV2,
  getCustomCommandV2,
  saveCustomCommandV2,
  deleteCustomCommandV2,
  runScheduledCommands,
  startCustomCommandScheduler,
};
