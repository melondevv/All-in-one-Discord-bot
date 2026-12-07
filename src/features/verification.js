// Verification: a panel with a Verify button that gives members access to the server by handing
// them a role. The panel is posted or edited in place, so republishing never leaves duplicates.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  DiscordAPIError,
  MessageFlags,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
} from 'discord.js';
import { kv, sql } from '../db.js';
import { getGuild, patchGuild, SettingsError } from '../settings.js';
import { embed, note, reply, theme } from '../theme.js';
import { givenRoleProblem, truncate, UserError } from '../util.js';
import { fillBotVars, guildEmbedVars, renderBotEmbed, trackBotEmbedMessage } from '../bot-embeds.js';

// What an unconfigured server gets. Kept here rather than in settings.js so /verify setup works the
// same whether or not the settings schema has grown a verification group yet.
export const VERIFICATION_DEFAULTS = Object.freeze({
  channel: null,
  role: null,
  removeRole: null,
  messageId: null,
  title: 'Server Verification',
  description: 'Click **Verify** below to gain access to **{server}**.',
  buttonLabel: 'Verify',
  buttonStyle: 'success',
});

const BUTTON_STYLES = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
};

// Settings live in the server settings when the schema has a verification group. Until it does, the
// same values are kept in the key/value store so the command still works end to end.
const KV_PREFIX = 'verification:';

export function getVerificationSettings(guildId) {
  const stored = getGuild(guildId).verification;
  const local = kv.get(`${KV_PREFIX}${guildId}`);
  const source = { ...(stored && typeof stored === 'object' ? stored : {}) };
  if (local && typeof local === 'object') Object.assign(source, local);
  return { ...VERIFICATION_DEFAULTS, ...source };
}

function saveVerificationSettings(guildId, patch) {
  const next = { ...getVerificationSettings(guildId), ...patch };
  if (getGuild(guildId).verification !== undefined) {
    try {
      patchGuild(guildId, { verification: patch });
      sql('DELETE FROM kv WHERE key = ?').run(`${KV_PREFIX}${guildId}`);
      return next;
    } catch (error) {
      if (!(error instanceof SettingsError)) throw error;
    }
  }
  kv.set(`${KV_PREFIX}${guildId}`, next);
  return next;
}

// Why the bot cannot give `role` out, or null. The dangerous-permissions check runs first.
function botRoleProblem(guild, role) {
  if (!role) return null;
  if (role.managed) return `The ${role.name} role is managed by an integration, so I can't give it out.`;
  const me = guild.members.me;
  if (me && me.roles.highest.comparePositionTo(role) <= 0) {
    return `I can't give out the ${role.name} role. Move my role above it in Server Settings → Roles.`;
  }
  return null;
}

const styleFor = (value) => BUTTON_STYLES[value] ?? ButtonStyle.Success;

// The panel payload: the server's custom embed when there is one, otherwise the configured title and
// description, always with the Verify button.
export function buildVerificationPayload(guild, settings = getVerificationSettings(guild.id)) {
  const vars = {
    ...guildEmbedVars(guild),
    role: settings.role ? `<@&${settings.role}>` : '',
  };
  const custom = renderBotEmbed(guild.id, 'verification.panel', vars, { tone: 'primary' });
  const t = theme(guild.id);
  const panelEmbed = custom?.embed ?? (() => {
    const title = settings.title?.trim() || VERIFICATION_DEFAULTS.title;
    const description = settings.description ?? VERIFICATION_DEFAULTS.description;
    return embed(t, {
      title: fillBotVars(title, vars) || VERIFICATION_DEFAULTS.title,
      text: fillBotVars(description, vars),
      thumbnail: guild.iconURL({ size: 256 }) ?? undefined,
      footer: true,
    }).setTimestamp();
  })();
  const button = new ButtonBuilder()
    .setCustomId('verify:confirm')
    .setLabel(truncate(settings.buttonLabel?.trim() || VERIFICATION_DEFAULTS.buttonLabel, 80))
    .setStyle(styleFor(settings.buttonStyle));

  return {
    content: custom?.content ?? '',
    embeds: [panelEmbed],
    components: [new ActionRowBuilder().addComponents(button)],
    allowedMentions: { parse: ['users', 'roles'] },
  };
}

// Posts the panel, or edits the message it was posted as before. Returns where it lives now.
// `member` is the admin publishing it: they may only hand out roles below their own highest role.
export async function publishVerificationPanel(guild, member = null) {
  const settings = getVerificationSettings(guild.id);
  const channel = guild.channels.cache.get(settings.channel)
    ?? await guild.channels.fetch(settings.channel).catch(() => null);
  if (!channel?.isTextBased()) {
    throw new UserError('Pick the channel where the verification panel should be posted.');
  }
  if (!settings.role) throw new UserError('Pick the role members should get when they verify.');
  const role = guild.roles.cache.get(settings.role)
    ?? await guild.roles.fetch(settings.role).catch(() => null);
  if (!role) throw new UserError('The verified role no longer exists. Pick a role again.');

  const permissionProblem = givenRoleProblem(role, member) ?? botRoleProblem(guild, role);
  if (permissionProblem) throw new UserError(permissionProblem);

  const payload = buildVerificationPayload(guild, settings);
  try {
    let message = null;
    let updated = false;
    if (settings.messageId) {
      const existing = await channel.messages.fetch(settings.messageId).catch(() => null);
      if (existing && existing.author?.id === guild.members.me?.id) {
        message = await existing.edit(payload);
        updated = true;
      }
    }
    if (!message) message = await channel.send(payload);
    trackBotEmbedMessage(guild.id, 'verification.panel', channel.id, message.id);
    saveVerificationSettings(guild.id, { channel: channel.id, messageId: message.id });
    return { channelId: channel.id, messageId: message.id, updated };
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === 50013) {
      throw new UserError(`I can't post in #${channel.name}. Check my permissions there.`);
    }
    if (error instanceof DiscordAPIError && error.code === 50035) {
      throw new UserError('Discord refused the verification panel. Check the panel text and links.');
    }
    throw error;
  }
}

const verify = {
  data: new SlashCommandBuilder()
    .setName('verify')
    .setDescription('Set up member verification')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand((sub) => sub
      .setName('setup')
      .setDescription('Choose the panel channel and the role members get')
      .addChannelOption((o) => o
        .setName('channel')
        .setDescription('Channel for the verification panel')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true))
      .addRoleOption((o) => o
        .setName('role')
        .setDescription('Role members get when they verify')
        .setRequired(true))
      .addRoleOption((o) => o
        .setName('remove_role')
        .setDescription('Role to take away when they verify (optional)')))
    .addSubcommand((sub) => sub
      .setName('panel')
      .setDescription('Post the verification panel again or refresh it')),

  async run(interaction) {
    const sub = interaction.options.getSubcommand();
    if (sub === 'panel') {
      const result = await publishVerificationPanel(interaction.guild, interaction.member);
      const text = result.updated
        ? `Updated the verification panel in <#${result.channelId}>.`
        : `Posted the verification panel in <#${result.channelId}>.`;
      await reply(interaction, { embeds: [note(theme(interaction.guildId), 'success', text, 'success')], flags: MessageFlags.Ephemeral });
      return;
    }

    const current = getVerificationSettings(interaction.guildId);
    const channel = interaction.options.getChannel('channel', true);
    if (!channel.isTextBased()) throw new UserError('Pick a text channel for the verification panel.');
    const role = interaction.options.getRole('role', true);
    const removeRole = interaction.options.getRole('remove_role');

    const problem = givenRoleProblem(role, interaction.member) ?? botRoleProblem(interaction.guild, role);
    if (problem) throw new UserError(problem);
    if (removeRole) {
      if (removeRole.id === role.id) throw new UserError('The role to remove cannot be the verified role.');
      if (removeRole.managed) throw new UserError(`The ${removeRole.name} role is managed by an integration, so I can't remove it.`);
      const me = interaction.guild.members.me;
      if (me && me.roles.highest.comparePositionTo(removeRole) <= 0) {
        throw new UserError(`I can't remove the ${removeRole.name} role. Move my role above it in Server Settings → Roles.`);
      }
    }

    saveVerificationSettings(interaction.guildId, {
      channel: channel.id,
      role: role.id,
      removeRole: removeRole?.id ?? current.removeRole ?? null,
      messageId: current.channel === channel.id ? current.messageId : null,
    });
    const result = await publishVerificationPanel(interaction.guild, interaction.member);
    const text = result.updated
      ? `Verification is set up: the panel in <#${result.channelId}> now gives ${role}.`
      : `Verification is set up: the panel is in <#${result.channelId}> and gives ${role}.`;
    await reply(interaction, { embeds: [note(theme(interaction.guildId), 'success', text, 'success')], flags: MessageFlags.Ephemeral });
  },
};

// The Verify button. Everyone can press it, so every check is repeated here: the role may have gained
// dangerous permissions or moved above the bot since the panel was posted.
async function confirmVerification(interaction) {
  const guild = interaction.guild;
  const member = interaction.member;
  if (!guild || !member) throw new UserError('Use the Verify button inside the server.');
  // Only an explicit "off" blocks verification; a server whose settings have no switch yet keeps it on.
  if (getGuild(guild.id).modules?.verification === false) {
    throw new UserError('Verification is turned off in this server.');
  }

  const settings = getVerificationSettings(guild.id);
  if (!settings.role) throw new UserError('Verification is not set up here yet. Ask an admin to run /verify setup.');
  const role = guild.roles.cache.get(settings.role);
  if (!role) throw new UserError('The verified role no longer exists. Ask an admin to run /verify setup again.');
  const problem = givenRoleProblem(role) ?? botRoleProblem(guild, role);
  if (problem) throw new UserError(problem);

  if (member.roles.cache.has(role.id)) {
    await reply(interaction, {
      embeds: [note(theme(guild.id), 'success', 'You are already verified.', 'info')],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  try {
    const remove = settings.removeRole && settings.removeRole !== role.id
      ? guild.roles.cache.get(settings.removeRole)
      : null;
    const me = guild.members.me;
    if (remove && member.roles.cache.has(remove.id) && !remove.managed && (!me || me.roles.highest.comparePositionTo(remove) > 0)) {
      await member.roles.remove(remove, 'Verification');
    }
    await member.roles.add(role, 'Verification');
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === 50013) {
      throw new UserError("I don't have permission to give you the verified role. Ask an admin to check my role position.");
    }
    throw error;
  }

  await reply(interaction, {
    embeds: [note(theme(guild.id), 'success', `You are now verified. Welcome to **${guild.name}**!`, 'success')],
    flags: MessageFlags.Ephemeral,
  });
}

export default {
  name: 'Verification',
  slot: 'success',
  module: 'verification',
  commands: [verify],
  components: {
    verify: (interaction, [action]) => (action && action !== 'confirm' ? undefined : confirmVerification(interaction)),
  },
};
