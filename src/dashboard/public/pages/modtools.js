// Dashboard page for Moderation tools: ghost ping catcher, keyword alerts, cleaner help, inactive report.
// Strict CSP: plain ES module, DOM via h() from /ui.js, styles via CSSOM only.
import {
  alert, button, channelOptions, count, group, h, icon, multi, number, roleOptions, select, text, toggle,
} from '/ui.js';

const bot = (ctx, props) => {
  return h('article', { class: 'dc-msg' },
    h('div', { class: 'dc-row' },
      h('img', { class: 'dc-avatar', src: ctx.bot.avatar, alt: '' }),
      h('div', { class: 'dc-body' },
        h('p', { class: 'dc-head' }, h('span', { class: 'dc-name' }, ctx.bot.name), h('span', { class: 'dc-tag' }, 'APP')),
        props.embed && h('div', { class: 'dc-embed' },
          h('p', { class: 'dc-embed-title' }, props.embed.title),
          props.embed.text && h('p', { class: 'dc-embed-desc' }, props.embed.text),
          ...(props.embed.fields ?? []).map((f) => h('p', { class: 'dc-embed-field' }, h('strong', null, f.name), ': ', f.value))))));
};

function moduleOff(ctx) {
  if (ctx.get('modules.modtools')) return null;
  return alert('warn', 'power', 'Moderation tools is off in this server. Switch it on next to the page title to use it.');
}

function inactiveBlock(ctx) {
  const body = h('div', null, h('p', { class: 'field-hint' }, 'Load a report of members with no recorded messages, voice or commands in the selected period. This is a report only — nobody is kicked automatically.'));
  let loaded = false;
  const load = async () => {
    if (ctx.dirty()) {
      ctx.toast('Save changes first so the inactive days setting is up to date.', 'error');
      return;
    }
    body.replaceChildren(h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Finding inactive members…'));
    try {
      const days = Number(ctx.get('modtools.inactiveDays')) || 30;
      const res = await ctx.fetch(`/modtools/inactive?days=${encodeURIComponent(days)}&limit=100`);
      const list = Array.isArray(res?.members) ? res.members : [];
      if (!list.length) {
        body.replaceChildren(h('p', { class: 'empty' }, `No inactive members found for ${days}+ days.`));
        return;
      }
      body.replaceChildren(
        h('p', { class: 'field-hint' }, `${number(res.total)} inactive member${res.total === 1 ? '' : 's'} for ${days}+ days${res.total > list.length ? ` (showing first ${list.length})` : ''}.`),
        h('div', { class: 'table-wrap' },
          h('table', { class: 'table' },
            h('thead', null, h('tr', null,
              h('th', { scope: 'col' }, 'Member'),
              h('th', { scope: 'col' }, 'Joined'),
              h('th', { scope: 'col' }, 'Last activity'),
              h('th', { scope: 'col', class: 'num' }, 'Days inactive'))),
            h('tbody', null, list.map((m) => h('tr', null,
              h('td', null, `${m.name} (${m.id})`),
              h('td', null, m.joinedAt ? new Date(m.joinedAt).toLocaleDateString() : '—'),
              h('td', null, m.lastActivityAt ? new Date(m.lastActivityAt).toLocaleString() : 'No activity tracked'),
              h('td', { class: 'num' }, number(m.daysInactive ?? 0))))))));
    } catch (error) {
      body.replaceChildren(alert('error', 'triangle-alert', error.message));
    }
  };
  const section = h('section', { class: 'block' },
    h('header', { class: 'block-head' },
      h('h2', { class: 'pixel' }, 'Inactive member report'),
      h('p', { class: 'group-intro' }, 'Use /inactive in Discord too. Activity tracking starts after this update; members who never speak afterwards show as “No activity tracked”.')),
    h('div', { class: 'action-row', style: { marginBottom: '12px' } },
      button('Load inactive report', { kind: 'secondary', icon: 'eye', onclick: load })),
    body);
  return section;
}

export const modtoolsPage = {
  key: 'modtools',
  module: 'modtools',
  label: 'Moderation tools',
  icon: 'shield-alert',
  group: 'Safety',
  intro: 'Ghost ping catcher, keyword alerts (DM or channel), bulk channel cleaner (/clean), and inactive member reports (/inactive).',

  form(ctx) {
    const cfg = {
      ghostPings: ctx.get('modtools.ghostPings'),
      ghostChannel: ctx.get('modtools.ghostChannel'),
      keywordAlertUser: ctx.get('modtools.keywordAlertUser') ?? '',
      keywordAlerts: ctx.get('modtools.keywordAlerts') ?? [],
      inactiveDays: ctx.get('modtools.inactiveDays'),
    };
    const rules = Array.isArray(cfg.keywordAlerts) ? cfg.keywordAlerts : [];
    return [
      moduleOff(ctx),
      group('Ghost ping catcher', 'Warns the channel when a message that pinged someone is deleted or edited to remove the ping.',
        toggle(ctx, 'modtools.ghostPings', 'Catch ghost pings', 'Posts an alert when a ping is removed by deleting or editing the message.'),
        select(ctx, 'modtools.ghostChannel', 'Post ghost ping alerts in', 'Leave empty to post in the channel where the message was sent.', channelOptions(ctx.data), { none: 'Same channel' })),
      group('Keyword alerts', 'When a message contains a configured keyword, the bot DMs the chosen user and/or posts in the rule’s channel.',
        text(ctx, 'modtools.keywordAlertUser', 'DM this user ID', 'Optional Discord user ID to DM when a keyword is said.', { max: 20, mono: true, placeholder: '123456789012345678' }),
        rules.length > 0
          ? rules.map((rule, i) => h('div', { class: 'field field-stacked', style: { borderTop: '1px solid var(--line)', paddingTop: '12px' } },
            h('div', { class: 'action-row' },
              h('div', { class: 'field-control', style: { flex: '1 1 220px' } },
                h('input', {
                  class: 'input',
                  id: `f-modtools-keywordAlerts-${i}-keyword`,
                  type: 'text',
                  maxlength: 80,
                  placeholder: 'Keyword or phrase',
                  'aria-label': `Keyword alert ${i + 1} keyword`,
                  value: rule.keyword ?? '',
                  oninput: (e) => ctx.set(`modtools.keywordAlerts.${i}.keyword`, e.target.value),
                })),
              button(null, {
                kind: 'ghost',
                icon: 'trash-2',
                aria: `Remove keyword alert ${i + 1}`,
                onclick: () => ctx.set('modtools.keywordAlerts', rules.filter((_, j) => j !== i), { refresh: true }),
              })),
            select(ctx, `modtools.keywordAlerts.${i}.channel`, 'Post alert in channel (optional)', 'Pings the role below if set.', channelOptions(ctx.data), { none: 'Do not post in a channel' }),
            select(ctx, `modtools.keywordAlerts.${i}.role`, 'Ping role in alert post', 'Role mentioned when the alert is posted in the channel.', roleOptions(ctx.data), { none: 'No role ping' })))
          : h('p', { class: 'empty' }, 'No keyword alerts yet.'),
        h('div', { class: 'action-row' },
          button('Add keyword alert', {
            icon: 'plus',
            disabled: rules.length >= 50,
            onclick: () => ctx.set('modtools.keywordAlerts', [...rules, { keyword: '', channel: null, role: null }], { refresh: true }),
          })),
        channelHints(ctx)),
      group('Exceptions', 'Ignored channels and roles skip keyword alerts and are excluded from inactive reports.',
        multi(ctx, 'modtools.ignoredChannels', 'Ignored channels', 'Pick channels to skip keyword alerts in.', channelOptions(ctx.data), { max: 25 }),
        multi(ctx, 'modtools.ignoredRoles', 'Ignored roles', 'Members with these roles are skipped in keyword alerts and inactive reports.', roleOptions(ctx.data), { max: 25 })),
      group('Bulk channel cleaner', 'Run /clean in any channel. Filters: limit (1-1000), user, bots, humans, contains, regex, before and after (message ID or date), dry_run. Messages older than 14 days are deleted individually; pinned messages are skipped.',
        h('p', { class: 'field-hint' }, 'Example: /clean limit:500 bots:false contains:scam dry_run:true — then remove dry_run to delete.')),
      group('Inactive members', 'Report members with no recorded activity for this many days. Use /inactive or the report button below.',
        count(ctx, 'modtools.inactiveDays', 'Inactive after', 'Default number of days used by /inactive and the dashboard report.', { min: 1, max: 3650, unit: 'days' })),
    ];
  },

  preview(ctx) {
    const ghostChannel = ctx.get('modtools.ghostChannel');
    const user = ctx.get('modtools.keywordAlertUser');
    const rules = ctx.get('modtools.keywordAlerts') ?? [];
    const first = rules.find((rule) => rule.keyword?.trim());
    return [
      bot(ctx, {
        embed: {
          title: '👻 Ghost ping detected',
          text: '**member** deleted a message that pinged **@someone** in #general.',
          fields: [{ name: 'Message', value: 'hey @someone check this out' }],
        },
      }),
      first && bot(ctx, {
        embed: {
          title: '🔔 Keyword alert',
          text: `A message matched \`${first.keyword}\` in #general.`,
          fields: [
            { name: 'Author', value: 'member' },
            { name: 'Alert goes to', value: [first.channel ? `#${ctx.channel(first.channel) ?? 'channel'}` : null, user ? `DM ${user}` : null].filter(Boolean).join(' + ') || 'no destination yet' },
          ],
        },
      }),
    ].filter(Boolean);
  },

  extra: (ctx) => inactiveBlock(ctx),
};

function channelHints() {
  return h('p', { class: 'field-hint' }, 'Type a keyword like “nitro” or a phrase like “free robux”. Matching is case-insensitive.');
}
