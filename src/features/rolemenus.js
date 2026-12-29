// Role menus: messages with buttons, a dropdown, or reactions that give or take a role.
// Built and published from the dashboard. A menu can be one-role-at-a-time (color roles)
// and can require a role to use it.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  DiscordAPIError,
  Events,
  MessageFlags,
  PermissionFlagsBits as P,
  StringSelectMenuBuilder,
} from 'discord.js';
import { getGuild, moduleOn } from '../settings.js';
import { renderBotEmbed, trackBotEmbedMessage } from '../bot-embeds.js';
import { embed, note, reply, theme } from '../theme.js';
import { givenRoleProblem, UserError } from '../util.js';

// The colors "Add a color menu" creates, as [name, color].
export const COLORS = [
  ['Red', 0xe74c3c], ['Orange', 0xe67e22], ['Yellow', 0xf1c40f], ['Green', 0x2ecc71], ['Teal', 0x1abc9c],
  ['Blue', 0x3498db], ['Purple', 0x9b59b6], ['Pink', 0xe91e63], ['White', 0xf2f3f5], ['Gray', 0x95a5a6],
];

const CUSTOM_EMOJI_RE = /^<(a?):(\w{1,32}):(\d{17,20})>$/;

export function parseEmoji(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return null;
  const custom = CUSTOM_EMOJI_RE.exec(clean);
  if (custom) {
    return {
      raw: clean,
      id: custom[3],
      name: custom[2],
      animated: Boolean(custom[1]),
      reactKey: custom[3],
      norm: `id:${custom[3]}`,
    };
  }
  const stripped = clean.replace(/\uFE0F/g, '');
  return {
    raw: clean,
    id: null,
    name: clean,
    animated: false,
    reactKey: clean,
    norm: `u:${stripped}`,
  };
}

export function emojiMatches(configuredRaw, reactionEmoji) {
  const parsed = parseEmoji(configuredRaw);
  if (!parsed || !reactionEmoji) return false;
  if (parsed.id) return reactionEmoji.id === parsed.id;
  if (reactionEmoji.id) return false;
  const reacted = String(reactionEmoji.name || '').replace(/\uFE0F/g, '');
  return `u:${reacted}` === parsed.norm;
}

function components(menu, roles) {
  if (menu.style === 'reactions') return [];
  if (menu.style === 'dropdown') {
    const select = new StringSelectMenuBuilder()
      .setCustomId('rrs')
      .setPlaceholder(menu.single ? 'Pick one…' : 'Pick roles…')
      .setMinValues(1)
      .setMaxValues(menu.single ? 1 : roles.length)
      .addOptions(roles.map((entry) => {
        const option = { label: (entry.label || entry.role.name).slice(0, 100), value: entry.role.id };
        if (entry.emoji) option.emoji = entry.emoji;
        return option;
      }));
    return [new ActionRowBuilder().addComponents(select)];
  }
  const rows = [];
  for (let i = 0; i < roles.length; i += 5) {
    rows.push(new ActionRowBuilder().addComponents(roles.slice(i, i + 5).map((entry) => {
      const button = new ButtonBuilder()
        .setCustomId(`rr:${entry.role.id}`)
        .setStyle(ButtonStyle.Secondary)
        .setLabel((entry.label || entry.role.name).slice(0, 80));
      if (entry.emoji) button.setEmoji(entry.emoji);
      return button;
    })));
  }
  return rows;
}

function buildReactionDescription(menu, roles) {
  const base = (menu.description || '').trim();
  const legend = roles
    .map((entry) => `${entry.emoji} — ${entry.label ? `**${entry.label}** (<@&${entry.role.id}>)` : `<@&${entry.role.id}>`}`)
    .join('\n');
  if (!base) return legend;
  const alreadyListed = roles.every((entry) => base.includes(`<@&${entry.role.id}>`) || base.includes(entry.emoji));
  return alreadyListed ? base : `${base}\n\n${legend}`;
}

// Posts the menu, or edits the message it was posted as before. Returns the message ID.
// For reaction role menus, automatically reacts to the message with each configured emoji.
// `member` is the person publishing: every role must be one they may hand out.
export async function publishMenu(guild, menu, member) {
  const channel = guild.channels.cache.get(menu.channel);
  if (!channel?.isTextBased()) throw new UserError('Pick a text channel for this role menu.');
  const roles = menu.roles
    .map((entry) => ({ ...entry, role: guild.roles.cache.get(entry.role) }))
    .filter((entry) => entry.role);
  if (!roles.length) throw new UserError('Add at least one role to the menu.');

  const isReactions = menu.style === 'reactions';
  if (isReactions) {
    if (roles.length > 20) {
      throw new UserError('Discord allows up to 20 reactions per message. Remove extra roles or switch to Buttons/Dropdown.');
    }
    const seen = new Set();
    for (const entry of roles) {
      const parsed = parseEmoji(entry.emoji);
      if (!parsed) throw new UserError(`Pick an emoji for the ${entry.role.name} reaction role.`);
      if (seen.has(parsed.norm)) throw new UserError('Each reaction role in a menu needs a different emoji.');
      seen.add(parsed.norm);
    }
    const perms = channel.permissionsFor(guild.members.me);
    if (!perms?.has(P.AddReactions) || !perms?.has(P.ReadMessageHistory)) {
      throw new UserError(`I need Add Reactions and Read Message History in #${channel.name} to post reaction roles.`);
    }
  }

  const top = guild.members.me.roles.highest;
  const blocked = roles.find((entry) => entry.role.managed || top.comparePositionTo(entry.role) <= 0);
  if (blocked) throw new UserError(`I can't give out the ${blocked.role.name} role. Move my role above it in Server Settings → Roles.`);
  const problem = roles.map((entry) => givenRoleProblem(entry.role, member)).find(Boolean);
  if (problem) throw new UserError(problem);

  const descriptionText = isReactions ? buildReactionDescription(menu, roles) : (menu.description || '');
  const custom = renderBotEmbed(guild.id, 'rolemenus.panel', {
    title: menu.title,
    description: descriptionText,
    server: guild.name,
    member_count: guild.memberCount,
  });
  const payload = {
    ...(custom?.content ? { content: custom.content } : {}),
    embeds: [custom?.embed ?? embed(theme(guild.id), { title: menu.title, text: descriptionText || undefined })],
    components: components(menu, roles),
  };

  try {
    let targetMessage = null;
    let wasEdited = false;
    if (menu.messageId) {
      const existing = await channel.messages.fetch(menu.messageId).catch(() => null);
      if (existing) {
        targetMessage = await existing.edit(payload);
        wasEdited = true;
      }
    }
    if (!targetMessage) {
      targetMessage = await channel.send(payload);
    }
    trackBotEmbedMessage(guild.id, 'rolemenus.panel', channel.id, targetMessage.id, { title: menu.title });

    if (isReactions) {
      if (wasEdited) {
        for (const existingReaction of targetMessage.reactions.cache.values()) {
          const stillConfigured = roles.some((entry) => emojiMatches(entry.emoji, existingReaction.emoji));
          if (!stillConfigured) {
            await existingReaction.users.remove(guild.client.user.id).catch(() => {});
          }
        }
      }
      for (const entry of roles) {
        const parsed = parseEmoji(entry.emoji);
        if (!parsed) continue;
        await targetMessage.react(parsed.reactKey);
      }
    }

    return targetMessage.id;
  } catch (error) {
    if (error instanceof DiscordAPIError && (error.code === 50035 || error.code === 10014)) {
      throw new UserError('One of the emojis is not a valid emoji I can use. Pick a standard emoji or an emoji from a server I am in.');
    }
    if (error instanceof DiscordAPIError && error.code === 50013) {
      throw new UserError(`I can't post or react in #${channel.name}. Check my permissions there.`);
    }
    throw error;
  }
}

// Creates the color roles just under the bot's highest role, or under the highest role of `member`
// (who asked for them) when that is lower, reusing any that already exist there with the same name.
// Returns a one-at-a-time dropdown menu for them, ready to publish.
export async function createColorRoles(guild, member) {
  const me = guild.members.me;
  if (!me.permissions.has(P.ManageRoles)) throw new UserError('I need the Manage Roles permission to create color roles.');
  const owner = !member || member.id === guild.ownerId;
  const ceiling = owner || me.roles.highest.comparePositionTo(member.roles.highest) < 0 ? me.roles.highest : member.roles.highest;
  const roles = [];
  for (const [name, color] of COLORS) {
    const existing = guild.roles.cache.find((r) => r.name === name && !r.managed && ceiling.comparePositionTo(r) > 0 && !givenRoleProblem(r));
    roles.push(existing ?? await guild.roles.create({ name, color, permissions: [], position: ceiling.position, reason: 'Color roles from the dashboard' }));
  }
  return {
    channel: null, title: 'Pick a name color', description: 'Choose one color. Pick it again to remove it.', messageId: null,
    style: 'dropdown', single: true, requiredRole: null,
    roles: roles.map((r) => ({ role: r.id, label: r.name, emoji: '' })),
  };
}

// Toggles each picked role. In a one-at-a-time menu, adding a role takes the menu's other roles away.
// Returns the role IDs added and removed.
export function planPicks(menu, memberRoleIds, picked) {
  const has = (id) => memberRoleIds.has(id);
  let add = picked.filter((id) => !has(id));
  const remove = picked.filter(has);
  if (menu.single && add.length) {
    add = add.slice(0, 1);
    for (const entry of menu.roles) if (entry.role && entry.role !== add[0] && has(entry.role) && !remove.includes(entry.role)) remove.push(entry.role);
  }
  return { add, remove };
}

async function applyPicks(interaction, picked) {
  // Only a currently published menu counts, so removing a role from the menu takes effect even if an
  // old copy of the message is still around.
  const menu = getGuild(interaction.guildId).rolemenus.menus.find((m) => m.messageId === interaction.message.id);
  if (!menu || !picked.every((id) => menu.roles.some((entry) => entry.role === id))) {
    throw new UserError('This role menu is out of date. Ask an admin to publish it again from the dashboard.');
  }
  const member = interaction.member;
  if (menu.requiredRole && !member.roles.cache.has(menu.requiredRole)) throw new UserError(`Only members with <@&${menu.requiredRole}> can use this menu.`);
  if (picked.some((id) => !interaction.guild.roles.cache.has(id))) throw new UserError('That role no longer exists.');

  const { add, remove } = planPicks(menu, new Set(member.roles.cache.keys()), picked);
  // Checked again here: someone may have given the role admin powers after the menu was made.
  const problem = add.map((id) => givenRoleProblem(interaction.guild.roles.cache.get(id))).find(Boolean);
  if (problem) throw new UserError(problem);
  if (remove.length) await member.roles.remove(remove, 'Role menu');
  if (add.length) await member.roles.add(add, 'Role menu');
  const list = (ids) => ids.map((id) => `<@&${id}>`).join(', ');
  const text = [add.length && `You now have ${list(add)}.`, remove.length && `Removed ${list(remove)}.`].filter(Boolean).join(' ') || 'Nothing changed.';
  await reply(interaction, { embeds: [note(theme(interaction.guildId), 'role', text, 'success')], flags: MessageFlags.Ephemeral });
}

export async function handleReaction(reaction, user, added) {
  try {
    if (user?.bot) return;
    if (reaction.partial) await reaction.fetch();
    if (reaction.message?.partial) await reaction.message.fetch();
    if (user?.partial) await user.fetch();
    if (user?.bot) return;

    const message = reaction.message;
    const guild = message?.guild;
    if (!guild || !moduleOn(guild.id, 'rolemenus')) return;

    const menu = getGuild(guild.id).rolemenus.menus.find(
      (m) => m.style === 'reactions' && m.messageId === message.id,
    );
    if (!menu) return;

    const entry = menu.roles.find((r) => r.role && r.emoji && emojiMatches(r.emoji, reaction.emoji));
    if (!entry) return;

    const role = guild.roles.cache.get(entry.role);
    if (!role) return;

    const member = await guild.members.fetch(user.id).catch(() => null);
    if (!member) return;

    if (added) {
      if (menu.requiredRole && !member.roles.cache.has(menu.requiredRole)) {
        await reaction.users.remove(user.id).catch(() => {});
        return;
      }
      if (givenRoleProblem(role)) return;

      if (!member.roles.cache.has(role.id)) {
        await member.roles.add(role.id, `Reaction role (${menu.title})`);
      }

      if (menu.single) {
        const otherRoleIds = menu.roles
          .map((r) => r.role)
          .filter((id) => id && id !== role.id && member.roles.cache.has(id));
        if (otherRoleIds.length) {
          await member.roles.remove(otherRoleIds, `Reaction role single-select (${menu.title})`).catch(() => {});
        }
        for (const otherReaction of message.reactions.cache.values()) {
          if (emojiMatches(entry.emoji, otherReaction.emoji)) continue;
          const isMenuEmoji = menu.roles.some((r) => r.emoji && emojiMatches(r.emoji, otherReaction.emoji));
          if (isMenuEmoji) {
            await otherReaction.users.remove(user.id).catch(() => {});
          }
        }
      }
    } else if (member.roles.cache.has(role.id)) {
      const me = guild.members.me;
      if (me && !role.managed && me.roles.highest.comparePositionTo(role) > 0) {
        await member.roles.remove(role.id, `Reaction role removed (${menu.title})`);
      }
    }
  } catch (error) {
    console.warn(`[rolemenus] Reaction role ${added ? 'add' : 'remove'} failed:`, error.message);
  }
}

export default {
  name: 'Role menus',
  slot: 'role',
  module: 'rolemenus',
  commands: [],
  components: {
    rr: (interaction, [roleId]) => applyPicks(interaction, [roleId]),
    rrs: (interaction) => applyPicks(interaction, interaction.values),
  },
  register(client) {
    client.on(Events.MessageReactionAdd, (reaction, user) => {
      void handleReaction(reaction, user, true);
    });
    client.on(Events.MessageReactionRemove, (reaction, user) => {
      void handleReaction(reaction, user, false);
    });
  },
};
