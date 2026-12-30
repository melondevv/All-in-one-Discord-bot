// Mass DM broadcasts: paced delivery queue and per-member opt-out command.
import { Events, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { stepBroadcastQueue, isBroadcastOptedOut, setBroadcastOptOut } from '../broadcasts.js';
import { ok } from '../theme.js';

const optoutCommand = {
  data: new SlashCommandBuilder()
    .setName('optout')
    .setDescription('Stop or resume receiving mass DMs from this server'),
  async run(interaction) {
    const current = isBroadcastOptedOut(interaction.guildId, interaction.user.id);
    const next = setBroadcastOptOut(interaction.guildId, interaction.user.id, !current);
    await ok(
      interaction,
      next
        ? 'You opted out. This server’s mass DMs will skip you. Use /optout again to opt back in.'
        : 'You opted back in. You will receive this server’s mass DMs again.',
      next ? 'lock' : 'unlock',
    );
  },
};

let busy = false;

export default {
  name: 'Mass DM',
  slot: 'send',
  module: 'broadcasts',
  commands: [optoutCommand],
  components: {},

  register(client) {
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        // Drain at most one DM per tick so a big audience is paced by the interval.
        await stepBroadcastQueue(client);
      } catch (error) {
        console.warn(`[broadcasts] Queue step failed: ${error.message}`);
      } finally {
        busy = false;
      }
    };
    client.once(Events.ClientReady, () => {
      const timer = setInterval(() => tick().catch(() => {}), 1800);
      timer.unref?.();
      const first = setTimeout(() => tick().catch(() => {}), 5_000);
      first.unref?.();
    });
  },
};
