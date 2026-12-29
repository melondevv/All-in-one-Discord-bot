// Optional outbound HTTPS Hub Sync for deployments managed by an external host dashboard.
// Inactive unless both HUB_URL and HUB_BOT_KEY are configured in .env.
import { ChannelType } from 'discord.js';
import { activeProfile } from './profiles.js';
import { getBot, getGuild, patchBot, patchGuild } from './settings.js';
import { getLogs } from './diagnostics.js';
import { applyPresence } from './bot.js';
import { embed, theme } from './theme.js';

function hubConfig() {
  const url = (process.env.HUB_URL || '').trim().replace(/\/+$/, '');
  const key = (process.env.HUB_BOT_KEY || '').trim();
  return { url, key };
}

function serializeGuilds(client) {
  return [...client.guilds.cache.values()].map((g) => {
    const channels = [...g.channels.cache.values()]
      .filter((c) => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement || c.type === ChannelType.GuildCategory || c.type === ChannelType.GuildVoice)
      .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
      .slice(0, 120)
      .map((c) => ({
        id: c.id,
        name: c.name,
        type:
          c.type === ChannelType.GuildCategory
            ? 'category'
            : c.type === ChannelType.GuildVoice
              ? 'voice'
              : c.type === ChannelType.GuildAnnouncement
                ? 'announcement'
                : 'text',
      }));

    const roles = [...g.roles.cache.values()]
      .filter((r) => !r.managed && r.id !== g.id)
      .sort((a, b) => b.position - a.position)
      .slice(0, 100)
      .map((r) => ({
        id: r.id,
        name: r.name,
        color: r.hexColor,
        position: r.position,
      }));

    return {
      id: g.id,
      name: g.name,
      iconUrl: g.iconURL({ size: 128 }) || null,
      memberCount: g.memberCount,
      channels,
      roles,
      settings: getGuild(g.id),
    };
  });
}

async function executeAction(client, action, shutdown) {
  const { id, type, payload = {} } = action;
  try {
    if (type === 'update_settings') {
      const { guildId, patch, botPatch } = payload;
      if (guildId && patch && typeof patch === 'object') {
        patchGuild(guildId, patch);
      }
      if (botPatch && typeof botPatch === 'object') {
        patchBot(botPatch);
        applyPresence(client);
      }
      return { id, status: 'completed', result: { ok: true } };
    }

    if (type === 'send_embed') {
      const channel = await client.channels.fetch(payload.channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) {
        throw new Error('Target channel not found or not text-based.');
      }
      const t = theme(channel.guildId || null);
      const card = embed(t, {
        tone: payload.tone || 'primary',
        title: payload.title || undefined,
        text: payload.description || undefined,
        footer: true,
      });
      const msg = await channel.send({ embeds: [card] });
      return { id, status: 'completed', result: { messageId: msg.id, channelId: channel.id } };
    }

    if (type === 'publish_ticket_panel') {
      const ticketsMod = await import('./features/tickets.js');
      if (typeof ticketsMod.publishPanel === 'function') {
        const msg = await ticketsMod.publishPanel(client, payload.guildId, payload.channelId, payload.panel || {});
        return { id, status: 'completed', result: { messageId: msg?.id || null } };
      }
      const channel = await client.channels.fetch(payload.channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) throw new Error('Channel not found');
      const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = await import('discord.js');
      const t = theme(payload.guildId || channel.guildId);
      const card = embed(t, {
        tone: 'primary',
        title: payload.title || 'Support Tickets',
        text: payload.description || 'Click the button below to open a private ticket with staff.',
        footer: true,
      });
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('ticket:open')
          .setLabel(payload.buttonLabel || 'Open a ticket')
          .setStyle(ButtonStyle.Primary),
      );
      const msg = await channel.send({ embeds: [card], components: [row] });
      return { id, status: 'completed', result: { messageId: msg.id } };
    }

    if (type === 'update_presence') {
      patchBot({
        presence: {
          status: payload.status || 'online',
          type: payload.activityType || 'Watching',
          text: payload.text || activeProfile().presenceText,
        },
      });
      applyPresence(client);
      return { id, status: 'completed', result: { ok: true } };
    }

    if (type === 'restart') {
      setTimeout(() => shutdown?.(75), 500);
      return { id, status: 'completed', result: { restarting: true } };
    }

    return { id, status: 'failed', error: `Unknown action type: ${type}` };
  } catch (err) {
    return { id, status: 'failed', error: err?.message || 'Action execution failed' };
  }
}

export function startHubSync(client, { shutdown } = {}) {
  const { url, key } = hubConfig();
  if (!url || !key) return null;

  const profile = activeProfile();
  const hubProfile = profile.key === 'all' ? 'misc' : profile.key;
  let inFlight = false;
  let completedResults = [];

  async function tick() {
    if (inFlight || !client.isReady()) return;
    inFlight = true;
    try {
      const body = {
        profile: hubProfile,
        label: profile.label,
        botId: client.user.id,
        botTag: client.user.tag,
        avatarUrl: client.user.displayAvatarURL({ size: 128 }),
        pingMs: Math.round(client.ws.ping),
        uptimeSec: Math.round(process.uptime()),
        memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
        commandCount: client.commands?.size ?? 0,
        botSettings: getBot(),
        guilds: serializeGuilds(client),
        recentLogs: (getLogs?.() || []).slice(-25),
        actionResults: completedResults,
      };
      completedResults = [];

      const res = await fetch(`${url}/api/v1/hub/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'X-Bot-Profile': hubProfile,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(12_000),
      });

      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        console.warn(`[hub-sync] Heartbeat HTTP ${res.status}: ${txt.slice(0, 160)}`);
        return;
      }

      const data = await res.json();
      if (Array.isArray(data?.actions) && data.actions.length > 0) {
        for (const action of data.actions) {
          const outcome = await executeAction(client, action, shutdown);
          completedResults.push(outcome);
        }
      }
    } catch (err) {
      console.warn(`[hub-sync] Heartbeat failed: ${err?.message || err}`);
    } finally {
      inFlight = false;
    }
  }

  console.log(`[hub-sync] Connected profile "${profile.key}" (${profile.label}) -> ${url}`);
  const initial = setTimeout(() => void tick(), 2_500);
  initial.unref();
  const interval = setInterval(() => void tick(), 6_000);
  interval.unref();
  return () => {
    clearTimeout(initial);
    clearInterval(interval);
  };
}
