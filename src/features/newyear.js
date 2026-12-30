// New Year countdown and midnight announcements in each server's configured timezone.
import { Events } from 'discord.js';
import { kv } from '../db.js';
import { getGuild } from '../settings.js';
import { embed, theme } from '../theme.js';
import { fill, truncate, UserError } from '../util.js';

const formatterCache = new Map();

export function validTimeZone(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value.trim() });
    return true;
  } catch {
    return false;
  }
}

function formatterFor(timeZone) {
  const zone = validTimeZone(timeZone) ? timeZone.trim() : 'UTC';
  let fmt = formatterCache.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(zone, fmt);
  }
  return fmt;
}

export function zonedClock(timeZone, now = new Date()) {
  const parts = Object.fromEntries(formatterFor(timeZone).formatToParts(now).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

export function formatCountdown(minutesLeft) {
  const totalSeconds = Math.max(1, Math.ceil(Number(minutesLeft) * 60));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (mins <= 0) return `${secs} second${secs === 1 ? '' : 's'}`;
  return `${mins} minute${mins === 1 ? '' : 's'}${secs ? ` ${secs} second${secs === 1 ? '' : 's'}` : ''}`;
}

// Returns the New Year event that should be posted right now, or null.
export function evaluateNewYear(clock, cfg, now = new Date()) {
  if (!clock) return null;
  // Midnight announcement: first 15 minutes of January 1 local time (catches restarts).
  if (clock.month === 1 && clock.day === 1 && clock.hour === 0 && clock.minute < 15) {
    return { kind: 'midnight', year: clock.year, countdown: '' };
  }
  const countdownMinutes = Math.max(0, Math.min(120, Number(cfg?.countdownMinutes) || 0));
  if (countdownMinutes > 0 && clock.month === 12 && clock.day === 31 && clock.hour === 23) {
    const minutesLeft = (59 - clock.minute) + (60 - clock.second) / 60;
    if (minutesLeft <= countdownMinutes + 1 / 60) {
      return { kind: 'countdown', year: clock.year + 1, countdown: formatCountdown(minutesLeft) };
    }
  }
  return null;
}

export function buildNewYearPayload(guildId, guild, cfg, event) {
  const t = theme(guildId);
  const template = event.kind === 'countdown' ? cfg.countdownMessage : cfg.message;
  const text = fill(String(template || (event.kind === 'countdown' ? '🎉 {countdown} until {year}!' : 'Happy New Year {server}! 🎉')), {
    server: guild.name,
    year: String(event.year),
    countdown: event.countdown || '',
  });
  const card = embed(t, {
    tone: 'primary',
    title: event.kind === 'countdown' ? '⏳ New Year countdown' : '🎉 Happy New Year!',
    text: truncate(text, 4000),
    footer: true,
  });
  const mention = cfg.role && /^\d{17,20}$/.test(String(cfg.role)) ? `<@&${cfg.role}>` : '';
  return {
    ...(mention ? { content: mention } : {}),
    embeds: [card],
    allowedMentions: { parse: [], roles: cfg.role ? [cfg.role] : [] },
  };
}

export async function runNewYearTick(client, now = new Date()) {
  let posted = 0;
  for (const guild of client.guilds?.cache?.values?.() ?? []) {
    const settings = getGuild(guild.id);
    if (!settings.modules.newyear || !settings.newyear.channel) continue;
    const cfg = settings.newyear;
    const clock = zonedClock(cfg.timezone, now);
    const event = evaluateNewYear(clock, cfg, now);
    if (!event) continue;
    const key = `newyear:posted:${guild.id}:${event.kind}:${event.year}`;
    if (kv.get(key)) continue;
    const channel = guild.channels?.cache?.get?.(cfg.channel) ?? await guild.channels?.fetch?.(cfg.channel).catch(() => null);
    if (!channel?.isTextBased?.()) continue;
    try {
      await channel.send(buildNewYearPayload(guild.id, guild, cfg, event));
      kv.set(key, Date.now());
      posted += 1;
    } catch (error) {
      console.warn(`[newyear] Could not post in ${guild.id}: ${error.message}`);
    }
  }
  return posted;
}

export default {
  name: 'New Year countdown',
  slot: 'calendar',
  module: 'newyear',
  commands: [],
  components: {},
  register(client) {
    client.once(Events.ClientReady, () => {
      const tick = () => runNewYearTick(client).catch((error) => console.warn(`[newyear] ${error.message}`));
      const timer = setInterval(tick, 30_000);
      timer.unref?.();
      const first = setTimeout(tick, 10_000);
      first.unref?.();
    });
  },
};
