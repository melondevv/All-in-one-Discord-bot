// Creates the Discord client, loads every feature and routes interactions to them.
//
// A feature is a module in src/features that exports:
//   name, slot        display name and emoji slot for /help
//   module            key in settings MODULES that can switch it off per server, or null (always on)
//   commands          [{ data: SlashCommandBuilder, run(interaction), autocomplete?(interaction) }]
//   components        { prefix: handler(interaction, args) } for buttons, menus and modals whose
//                     customId is "prefix:arg1:arg2"
//   register(client)  attaches event listeners and timers
import { createHash } from 'node:crypto';
import {
  ActivityType,
  Client,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  InteractionContextType,
  Partials,
} from 'discord.js';
import config from '../config.js';
import { canOpenDashboard, dashboardLink, startAccess } from './access.js';
import { startAnalytics } from './analytics.js';
import { initAdvancedDb } from './advanced-db.js';
import { runMigrations } from './migrations.js';
import { kv } from './db.js';
import { getBot, getGuild, isModuleOwnedByMe, MODULES } from './settings.js';
import { activeProfile } from './profiles.js';
import { checkCommandGate, recordModuleError, recordModuleRun } from './module-manager.js';
import { executeCustomCommandV2, startCustomCommandScheduler } from './custom-cmd-builder.js';
import { startMonitoring } from './monitoring.js';
import { getBotBrandingConfig, resolvePresenceText, startPresenceRotator, stopPresenceRotator } from './branding-engine.js';
import { installConsoleHook } from './control-center.js';
import { startJobScheduler } from './job-scheduler.js';
import { registerSecretLeakGuard } from './security-guards.js';
import { startWebhookGateway } from './webhook-gateway.js';
import { startWorkflowsV2EventHooks } from './workflows-v2.js';
import { startBackupScheduler } from './backup-migration.js';
import { fail } from './theme.js';
import { UserError } from './util.js';

import utility from './features/utility.js';
import moderation from './features/moderation.js';
import modtools from './features/modtools.js';
import temproles from './features/temproles.js';
import automod from './features/automod.js';
import honeypot from './features/honeypot.js';
import logging from './features/logging.js';
import invites from './features/invites.js';
import welcome from './features/welcome.js';
import leveling from './features/leveling.js';
import music from './features/music.js';
import tickets from './features/tickets.js';
import partnerships from './features/partnerships.js';
import giveaways from './features/giveaways.js';
import tempvoice from './features/tempvoice.js';
import autoresponder from './features/autoresponder.js';
import rolemenus from './features/rolemenus.js';
import suggestions from './features/suggestions.js';
import sticky from './features/sticky.js';
import autothreads from './features/autothreads.js';
import events from './features/events.js';
import workflows from './features/workflows.js';
import counting from './features/counting.js';
import stats from './features/stats.js';
import starboard from './features/starboard.js';
import schedules from './features/schedules.js';
import customcommands, { handleCustomInteraction, syncGuildCommands } from './features/customcommands.js';
import minecraft from './features/minecraft.js';
import alerts from './features/alerts.js';
import fun from './features/fun.js';
import games from './features/games.js';
import emojis from './features/emoji.js';
import owner from './features/owner.js';
import verification from './features/verification.js';
import applications from './features/applications.js';
import punishContext from './features/punish-context.js';
import approvals from './features/approvals.js';
import accountability from './features/accountability.js';
import staffmgmt from './features/staffmgmt.js';
import caseCapture from './features/case-capture.js';
import modmailFeature from './features/modmail.js';
import reportsFeature from './features/reports.js';
import appealsFeature from './features/appeals.js';
import protectionTools from './features/protection-tools.js';
import shieldFeature from './features/shield.js';
import communityPlus from './features/community-plus.js';
import broadcasts from './features/broadcasts.js';
import newyear from './features/newyear.js';
import websiteBridge, { websiteBridgeEnabled } from './features/website-bridge.js';

const ALL_FEATURE_ENTRIES = [
  ['utility', utility],
  ['moderation', moderation],
  ['modtools', modtools],
  ['temproles', temproles],
  ['automod', automod],
  ['honeypot', honeypot],
  ['logging', logging],
  ['invites', invites],
  ['welcome', welcome],
  ['leveling', leveling],
  ['music', music],
  ['tickets', tickets],
  ['partnerships', partnerships],
  ['giveaways', giveaways],
  ['tempvoice', tempvoice],
  ['autoresponder', autoresponder],
  ['rolemenus', rolemenus],
  ['suggestions', suggestions],
  ['sticky', sticky],
  ['autothreads', autothreads],
  ['events', events],
  ['workflows', workflows],
  ['counting', counting],
  ['stats', stats],
  ['starboard', starboard],
  ['schedules', schedules],
  ['customcommands', customcommands],
  ['minecraft', minecraft],
  ['alerts', alerts],
  ['fun', fun],
  ['games', games],
  ['emojis', emojis],
  ['owner', owner],
  ['verification', verification],
  ['applications', applications],
  ['punishContext', punishContext],
  ['approvals', approvals],
  ['accountability', accountability],
  ['staffmgmt', staffmgmt],
  ['caseCapture', caseCapture],
  ['modmailFeature', modmailFeature],
  ['reportsFeature', reportsFeature],
  ['appealsFeature', appealsFeature],
  ['protectionTools', protectionTools],
  ['shieldFeature', shieldFeature],
  ['communityPlus', communityPlus],
  ['broadcasts', broadcasts],
  ['newyear', newyear],
  ...(websiteBridgeEnabled() ? [['websiteBridge', websiteBridge]] : []),
];

const STATIC_CORE_OWNERS = {
  utility: 'misc',
  emojis: 'misc',
  communityPlus: 'misc',
  websiteBridge: 'misc',
  owner: 'mod',
};

const _profile = activeProfile();
export const FEATURES = ALL_FEATURE_ENTRIES
  .filter(([key, mod]) => {
    if (_profile.key === 'all') return true;
    if (mod?.module) return true;
    const pinned = STATIC_CORE_OWNERS[key];
    return !pinned || pinned === _profile.key;
  })
  .map(([, mod]) => mod);

function extractGuildIdFromArgs(args) {
  for (const arg of args) {
    if (!arg || typeof arg !== 'object') continue;
    if (typeof arg.guildId === 'string' && arg.guildId) return arg.guildId;
    if (typeof arg.guild?.id === 'string' && arg.guild.id) return arg.guild.id;
    if (typeof arg.message?.guildId === 'string' && arg.message.guildId) return arg.message.guildId;
    if (typeof arg.channel?.guildId === 'string' && arg.channel.guildId) return arg.channel.guildId;
  }
  return null;
}

function scopeClientForFeature(client, feature) {
  if (!feature?.module || _profile.key === 'all') return client;
  const modKey = feature.module;
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'on' || prop === 'addListener') {
        return (eventName, listener) => {
          if (eventName === Events.ClientReady || eventName === Events.Raw || typeof listener !== 'function') {
            return target[prop](eventName, listener);
          }
          return target[prop](eventName, (...args) => {
            const guildId = extractGuildIdFromArgs(args);
            if (guildId && !isModuleOwnedByMe(guildId, modKey)) return;
            return listener(...args);
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// Collects commands and component handlers from every feature. Also used by scripts/check.js.
export function collect(features = FEATURES) {
  const commands = new Map();
  const components = new Map();
  for (const feature of features) {
    for (const command of feature.commands ?? []) {
      const name = command.data.name;
      if (commands.has(name)) throw new Error(`Two features define the /${name} command`);
      command.data.setContexts(InteractionContextType.Guild);
      commands.set(name, { command, feature });
    }
    for (const [prefix, handler] of Object.entries(feature.components ?? {})) {
      if (components.has(prefix)) throw new Error(`Two features handle the "${prefix}" component prefix`);
      components.set(prefix, { handler, feature });
    }
  }
  return { commands, components };
}

// Turns errors users can act on into a readable message. Returns null for real bugs.
function explain(error) {
  if (error instanceof UserError) return error.message;
  if (error instanceof DiscordAPIError) {
    if (error.code === 50013) return "I'm missing a permission for that. Check my role's permissions, and that my role is above the roles I need to manage.";
    if (error.code === 50001) return "I can't see that channel.";
    if (error.code === 10007) return 'That member is no longer in the server.';
    if (error.code === 50007) return "I can't send that user a direct message.";
  }
  return null;
}

// The dashboard link is only shown to members who can open it (the reply is private).
function disabledMessage(feature, interaction) {
  const link = canOpenDashboard(interaction.member) ? dashboardLink(`/servers/${interaction.guildId}/modules`) : null;
  const label = MODULES[feature.module]?.label ?? feature.name;
  return `The **${label}** module is turned off in this server.${link ? ` An admin can turn it on in the [dashboard](${link}).` : ''}`;
}

async function route(interaction, { commands, components }) {
  let feature;
  try {
    if (interaction.isAutocomplete()) {
      const entry = commands.get(interaction.commandName);
      await entry?.command.autocomplete?.(interaction);
      return;
    }

    let run;
    let currentCommand = null;
    if (interaction.isChatInputCommand()) {
      const entry = commands.get(interaction.commandName);
      if (!entry) {
        if (!interaction.inGuild()) return;
        feature = customcommands;
        const handledV2 = await executeCustomCommandV2(interaction).catch((err) => {
          if (err instanceof UserError) throw err;
          return false;
        });
        if (!handledV2) await handleCustomInteraction(interaction);
        return;
      }
      feature = entry.feature;
      currentCommand = entry.command;
      if (interaction.inGuild()) {
        const gate = checkCommandGate(interaction.guildId, interaction.commandName, {
          member: interaction.member,
          channelId: interaction.channelId,
          userId: interaction.user.id,
        });
        if (!gate.allowed) {
          await fail(interaction, gate.reason || 'You cannot use this command right now.');
          return;
        }
      }
      run = () => entry.command.run(interaction);
    } else if (interaction.isContextMenuCommand()) {
      const entry = commands.get(interaction.commandName);
      if (!entry) return;
      feature = entry.feature;
      run = () => entry.command.run(interaction);
    } else if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
      const [prefix, ...args] = interaction.customId.split(':');
      const entry = components.get(prefix);
      if (!entry) return;
      feature = entry.feature;
      run = () => entry.handler(interaction, args);
    } else {
      return;
    }

    if (!interaction.inGuild()) {
      const prefix = interaction.customId?.split(':')[0];
      if (!prefix || !feature?.allowDMComponents?.includes(prefix)) return;
      await run();
      return;
    }
    const allowedWhileOff = typeof currentCommand?.allowWhenDisabled === 'function'
      ? currentCommand.allowWhenDisabled(interaction)
      : Boolean(currentCommand?.allowWhenDisabled);
    if (feature.module && !isModuleOwnedByMe(interaction.guildId, feature.module)) {
      return;
    }
    if (feature.module && !allowedWhileOff && !getGuild(interaction.guildId).modules[feature.module]) {
      await fail(interaction, disabledMessage(feature, interaction));
      return;
    }
    await run();
    if (feature?.module) recordModuleRun(feature.module);
  } catch (error) {
    if (feature?.module) recordModuleError(feature.module, error);
    if (interaction.isAutocomplete()) {
      if (!interaction.responded) await interaction.respond([]).catch(() => {});
      return;
    }
    const message = explain(error);
    if (!message) {
      const where = (interaction.isChatInputCommand() || interaction.isContextMenuCommand()) ? `/${interaction.commandName}` : interaction.customId;
      console.error(`[${feature?.name ?? 'bot'}] ${where} failed in guild ${interaction.guildId}:`, error);
    }
    await fail(interaction, message ?? 'Something went wrong. The error was logged for the bot owner.').catch(() => {});
  }
}

// Registers slash commands with Discord when they change. Set DEV_GUILD_ID to register them
// instantly in one test server instead of globally.
async function deployCommands(client, commands) {
  const body = [...commands.values()].map(({ command }) => command.data.toJSON());
  const target = process.env.DEV_GUILD_ID || 'global';
  const key = `commands:${client.application.id}:${target}`;
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  if (kv.get(key) === hash) return;
  if (target === 'global') await client.application.commands.set(body);
  else await client.application.commands.set(body, target);
  kv.set(key, hash);
  console.log(`[bot] Registered ${body.length} slash commands (${target}).`);
}

export function applyPresence(client) {
  const p = getBot().presence;
  const status = p.status || config.presence.status;
  const type = p.type || config.presence.type;
  const rawText = p.text || config.presence.text;
  const text = rawText ? resolvePresenceText(rawText, client) : '';
  const activity = text ? { type: ActivityType[type] ?? ActivityType.Watching, name: text, ...(type === 'Custom' ? { state: text } : {}) } : null;
  client.user?.setPresence({ status, activities: activity ? [activity] : [] });
}

// Bot owners: the application owner (or every team member) plus OWNER_IDS from .env.
async function loadOwners(client) {
  const owners = new Set((process.env.OWNER_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean));
  const app = await client.application.fetch();
  if (app.owner?.members) app.owner.members.forEach((member) => owners.add(member.id));
  else if (app.owner) owners.add(app.owner.id);
  client.owners = owners;
}

export async function startBot() {
  installConsoleHook();
  runMigrations();
  initAdvancedDb();

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildModeration,
      GatewayIntentBits.GuildExpressions,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildScheduledEvents,
      GatewayIntentBits.GuildInvites,
    ],
    partials: [Partials.Message, Partials.Channel, Partials.GuildMember, Partials.Reaction, Partials.User],
    // Templates written by server admins may mention users and roles, never @everyone.
    allowedMentions: { parse: ['users', 'roles'], repliedUser: false },
  });

  client.setMaxListeners(50);

  const registry = collect();
  client.features = FEATURES;
  client.commands = registry.commands;
  client.owners = new Set();

  const isModOrAll = _profile.key === 'mod' || _profile.key === 'all';
  const isMiscOrAll = _profile.key === 'misc' || _profile.key === 'all';

  for (const feature of FEATURES) feature.register?.(scopeClientForFeature(client, feature));
  if (isModOrAll) registerSecretLeakGuard(client);
  startAnalytics(client);
  client.on(Events.InteractionCreate, (interaction) => route(interaction, registry));
  client.on(Events.Error, (error) => console.error('[discord]', error));

  const ready = new Promise((resolve) => client.once(Events.ClientReady, resolve));
  await client.login(process.env.DISCORD_TOKEN);
  await ready;

  console.log(`[bot] Logged in as ${client.user.tag} in ${client.guilds.cache.size} servers.`);
  await loadOwners(client);
  await startAccess(client);
  stopPresenceRotator();
  applyPresence(client);
  const brandingPresence = getBotBrandingConfig().presence;
  if (brandingPresence?.rotate && brandingPresence.activities?.length > 1) {
    startPresenceRotator(client);
  }
  if (isModOrAll) startMonitoring(client);
  if (isMiscOrAll) startCustomCommandScheduler(client);
  startJobScheduler(client);
  if (isModOrAll) startWebhookGateway();
  if (isMiscOrAll) startWorkflowsV2EventHooks(client);
  if (isModOrAll) startBackupScheduler();
  await deployCommands(client, registry.commands).catch((error) => console.error('[bot] Command registration failed:', error));
  for (const guild of client.guilds.cache.values()) {
    const cfg = getGuild(guild.id);
    if (cfg.customcommands.commands.length > 0 || process.env.DEV_GUILD_ID === guild.id) {
      await syncGuildCommands(guild, registry.commands).catch((error) =>
        console.warn(`[customcommands] Sync failed in ${guild.id}: ${error.message}`),
      );
    }
  }
  return client;
}
