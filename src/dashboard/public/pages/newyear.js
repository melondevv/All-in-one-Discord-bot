// Dashboard page for New Year countdown and midnight announcements.
import { alert, channelOptions, count, group, h, message, roleOptions, select, text, toggle } from '/ui.js';

function moduleOff(ctx) {
  if (ctx.get('modules.newyear')) return null;
  return alert('warn', 'power', 'New Year countdown is off in this server. Switch it on next to the page title to use it.');
}

export const newyearPage = {
  key: 'newyear',
  module: 'newyear',
  label: 'New Year countdown',
  icon: 'calendar',
  group: 'Community',
  intro: 'Automatically posts a New Year countdown shortly before midnight (optional) and a Happy New Year message at midnight in your server timezone. Each message posts once per year.',

  form(ctx) {
    return [
      moduleOff(ctx),
      group('Destination', 'Pick where the New Year messages are posted and which timezone decides midnight.',
        select(ctx, 'newyear.channel', 'Announcement channel', 'Countdown and midnight messages are posted here.', channelOptions(ctx.data)),
        text(ctx, 'newyear.timezone', 'Timezone', 'IANA timezone like UTC, America/New_York or Europe/London. Invalid values fall back to UTC.', { max: 64, mono: true, placeholder: 'UTC' }),
        select(ctx, 'newyear.role', 'Ping role', 'Optional role mentioned on the countdown and midnight messages.', roleOptions(ctx.data), { none: 'No ping' })),
      group('Messages', 'Placeholders: {server}, {year}, {countdown}.',
        text(ctx, 'newyear.message', 'Midnight message', 'Posted at 00:00 on January 1 local time.', { multiline: true, rows: 3, max: 1000, tokens: ['server', 'year'] }),
        count(ctx, 'newyear.countdownMinutes', 'Countdown before midnight', 'Post the countdown once when this many minutes remain. 0 turns the countdown off.', { min: 0, max: 120, unit: 'minutes' }),
        text(ctx, 'newyear.countdownMessage', 'Countdown message', 'Uses {countdown} like “10 minutes” and {year} like 2027.', { multiline: true, rows: 2, max: 500, tokens: ['server', 'year', 'countdown'] })),
    ];
  },

  preview(ctx) {
    const channel = ctx.get('newyear.channel');
    if (!channel) return h('p', { class: 'dc-empty' }, 'Pick a channel to preview the New Year messages.');
    const fill = (tpl, vars) => String(tpl || '').replace(/\{([\w.]+)\}/g, (m, k) => (Object.hasOwn(vars, k) ? vars[k] : m));
    const vars = { server: ctx.data.guild.name, year: '2027', countdown: '10 minutes' };
    const role = ctx.get('newyear.role');
    const ping = role ? `<@&${role}> ` : '';
    const items = [];
    const minutes = Number(ctx.get('newyear.countdownMinutes')) || 0;
    if (minutes > 0) {
      items.push(message({
        author: ctx.bot,
        names: ctx.names,
        content: `${ping}${fill(ctx.get('newyear.countdownMessage'), vars)}`,
        embeds: [{ color: ctx.color('primary'), title: '⏳ New Year countdown', text: fill(ctx.get('newyear.countdownMessage'), vars), footer: ctx.me.brand.footer }],
      }));
    }
    items.push(message({
      author: ctx.bot,
      names: ctx.names,
      content: `${ping}${fill(ctx.get('newyear.message'), vars)}`,
      embeds: [{ color: ctx.color('primary'), title: '🎉 Happy New Year!', text: fill(ctx.get('newyear.message'), vars), footer: ctx.me.brand.footer }],
    }));
    return items;
  },
};
