// Optional external Website Events Bridge.
// Only loaded by src/bot.js when WEBSITE_API_KEY (or JCRIMZY_API_KEY) is set in .env.
// Handles:
//   - /whitelist: generates a standard Minecraft Java whitelist.json from accepted event players
//   - /jcrimzy-sync: triggers an immediate application decision DM & Discord event role sync pass
//   - Background polling for wave-safe application decision DMs & Discord role grants
import {
  AttachmentBuilder,
  MessageFlags,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
} from 'discord.js';
import { brand, embed, fail, reply, theme } from '../theme.js';

export function websiteBridgeEnabled() {
  return Boolean((process.env.WEBSITE_API_KEY || process.env.JCRIMZY_API_KEY || '').trim());
}

function websiteConfig() {
  const baseUrl = (process.env.JCRIMZY_API_URL || process.env.HUB_URL || '').trim().replace(/\/+$/, '');
  const apiKey = (process.env.WEBSITE_API_KEY || process.env.JCRIMZY_API_KEY || '').trim();
  return { baseUrl, apiKey };
}

async function apiGet(path) {
  const { baseUrl, apiKey } = websiteConfig();
  if (!baseUrl) throw new Error('HUB_URL or JCRIMZY_API_URL is not configured in .env');
  if (!apiKey) throw new Error('WEBSITE_API_KEY is not configured in .env');
  const res = await fetch(`${baseUrl}${path}`, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  if (!res.ok) {
    throw new Error(json?.error?.message || `Website API ${res.status}`);
  }
  return json;
}

async function apiPost(path, body) {
  const { baseUrl, apiKey } = websiteConfig();
  if (!baseUrl) throw new Error('HUB_URL or JCRIMZY_API_URL is not configured in .env');
  if (!apiKey) throw new Error('WEBSITE_API_KEY is not configured in .env');
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  if (!res.ok) {
    throw new Error(json?.error?.message || `Website API ${res.status}`);
  }
  return json;
}

async function deliverPendingDecisions(client) {
  const { baseUrl, apiKey } = websiteConfig();
  if (!baseUrl || !apiKey) return { processed: 0, sent: 0 };

  const data = await apiGet('/api/v1/bot/applications?status=reviewed&unnotified=true&limit=20');
  const items = Array.isArray(data?.applications) ? data.applications : [];
  const siteName = brand().name || 'Events';
  let sent = 0;

  for (const item of items) {
    const discordUserId = item.applicantDiscordId;
    if (!discordUserId || (item.status !== 'accepted' && item.status !== 'denied')) continue;

    let dmSent = false;
    let roleAction = 'not_applicable';
    let note = null;

    try {
      if (item.status === 'accepted' && item.eventDiscordRoleId) {
        roleAction = 'skipped';
        for (const guild of client.guilds.cache.values()) {
          const member = await guild.members.fetch(discordUserId).catch(() => null);
          if (member && guild.roles.cache.has(item.eventDiscordRoleId)) {
            if (member.roles.cache.has(item.eventDiscordRoleId)) {
              roleAction = 'already_had_role';
            } else {
              await member.roles.add(item.eventDiscordRoleId, 'Accepted event applicant');
              roleAction = 'granted';
            }
            break;
          }
        }
      }

      const user = await client.users.fetch(discordUserId).catch(() => null);
      if (user) {
        const tone = item.status === 'accepted' ? 'success' : 'error';
        const statusLabel = item.status.toUpperCase();
        const t = theme(null);
        const card = embed(t, {
          tone,
          title: `Application ${statusLabel}`,
          text:
            item.applicantFeedback
            || (item.status === 'accepted'
              ? `Congratulations! Your application for **${item.formTitle || siteName}** has been accepted.`
              : `Thank you for applying to **${item.formTitle || siteName}**. Unfortunately, your application was not accepted this round.`),
          footer: true,
        });
        await user.send({ embeds: [card] });
        dmSent = true;
        sent++;
      } else {
        note = 'Could not resolve Discord user for DM';
      }
    } catch (err) {
      note = (err?.message || 'DM delivery failed').slice(0, 280);
    }

    await apiPost(`/api/v1/bot/applications/${encodeURIComponent(item.id)}/notified`, {
      status: item.status,
      roleAction,
      dmSent,
      ...(note ? { note } : {}),
    }).catch((err) => console.warn('[website-bridge] ACK failed:', err.message));
  }

  return { processed: items.length, sent };
}

export default {
  name: 'Website Events',
  slot: 'minecraft',
  module: null,
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('whitelist')
        .setDescription('Generate a Minecraft Java whitelist.json file for an event')
        .setDefaultMemberPermissions(P.ManageGuild)
        .addStringOption((opt) =>
          opt
            .setName('event')
            .setDescription('Event slug or ID (leave blank for the next upcoming event)')
            .setRequired(false),
        ),
      async run(interaction) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          let eventRef = interaction.options.getString('event')?.trim();
          if (!eventRef) {
            const evRes = await apiGet('/api/v1/bot/events?limit=5');
            const first = evRes?.events?.[0];
            if (!first) return fail(interaction, 'No events were found on the connected website.');
            eventRef = first.slug || first.id;
          }

          const wl = await apiGet(`/api/v1/bot/events/${encodeURIComponent(eventRef)}/whitelist`);
          const entries = Array.isArray(wl?.whitelist) ? wl.whitelist : [];
          const unresolved = Array.isArray(wl?.unresolved) ? wl.unresolved : [];
          const jsonBuf = Buffer.from(`${JSON.stringify(entries, null, 2)}\n`, 'utf8');
          const fileName = `whitelist-${wl?.event?.slug || eventRef}.json`;
          const attachment = new AttachmentBuilder(jsonBuf, { name: fileName });

          const t = theme(interaction.guildId);
          const card = embed(t, {
            tone: 'primary',
            title: `Minecraft Whitelist — ${wl?.event?.title || eventRef}`,
            text: `Generated **${entries.length}** valid Minecraft Java whitelist entries.${
              unresolved.length > 0
                ? `\n\n**Skipped / unresolved (${unresolved.length}):** ${unresolved
                  .slice(0, 10)
                  .map((u) => `\`${u.minecraftUsername || u.discordUsername}\` (${u.reason})`)
                  .join(', ')}`
                : ''
            }`,
            footer: true,
          });
          await reply(interaction, { embeds: [card], files: [attachment] });
        } catch (err) {
          await fail(interaction, `Could not generate whitelist: ${err.message}`);
        }
      },
    },
    {
      data: new SlashCommandBuilder()
        .setName('jcrimzy-sync')
        .setDescription('Immediately deliver pending website application DMs & event roles')
        .setDefaultMemberPermissions(P.ManageGuild),
      async run(interaction) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          const res = await deliverPendingDecisions(interaction.client);
          const t = theme(interaction.guildId);
          await reply(interaction, {
            embeds: [
              embed(t, {
                tone: 'success',
                title: 'Website Events Sync Complete',
                text: `Checked **${res.processed}** pending decisions and delivered **${res.sent}** wave-safe DMs.`,
                footer: true,
              }),
            ],
          });
        } catch (err) {
          await fail(interaction, `Sync failed: ${err.message}`);
        }
      },
    },
  ],
  register(client) {
    const { baseUrl, apiKey } = websiteConfig();
    if (!baseUrl || !apiKey) return;
    const timer = setInterval(() => {
      deliverPendingDecisions(client).catch((err) =>
        console.warn('[website-bridge] Notification poll failed:', err.message),
      );
    }, 30_000);
    timer.unref();
  },
};
