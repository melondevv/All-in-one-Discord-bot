// Dashboard page for auto-partnerships: config, live panel preview, panel posting and history.
// Strict CSP: plain ES module importing only from /ui.js; DOM via h(), styles via CSSOM only.
import {
  ago, alert, button, channelOptions, count, dcEmpty, group, h, icon, message, multi, number,
  roleOptions, select, text,
} from '/ui.js';

const bot = (ctx, props) => message({ author: ctx.bot, names: ctx.names, ...props });
const where = (ctx, channelId, missing) => (
  channelId ? { text: `#${ctx.channel(channelId) ?? 'deleted-channel'}` } : { icon: 'triangle-alert', text: missing }
);

const PING_OPTIONS = [
  { value: 'none', label: 'No ping' },
  { value: 'here', label: '@here' },
  { value: 'everyone', label: '@everyone' },
  { value: 'custom', label: 'Custom partner ping role' },
];

const PING_LABELS = { none: 'No ping', here: '@here', everyone: '@everyone', custom: 'Custom role' };
const STATUS_TONE = { open: 'info', review: 'warning', approved: 'success', denied: 'error', closed: 'muted' };
const STATUS_LABELS = { open: 'Open', review: 'Waiting for staff', approved: 'Approved', denied: 'Denied', closed: 'Closed' };

function moduleOff(ctx) {
  if (ctx.get('modules.partnerships')) return null;
  return alert('warn', 'power', 'Partnerships is off in this server. Switch it on next to the page title to use it.');
}

function applicationsBlock(ctx) {
  const body = h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Loading applications…');
  const section = h('section', { class: 'block' },
    h('header', { class: 'block-head' },
      h('h2', { class: 'pixel' }, 'Recent partnerships'),
      h('p', { class: 'group-intro' }, 'Applications opened from the panel or /partner apply. Approve or deny inside the ticket thread.')),
    body);

  const load = () => {
    body.replaceChildren(h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Loading applications…'));
    ctx.fetch('/partnerships/applications').then((res) => {
      const list = Array.isArray(res?.applications) ? res.applications : [];
      if (!list.length) {
        body.replaceWith(h('p', { class: 'empty' }, 'No partnership applications yet. Post the panel and members can apply from there.'));
        return;
      }
      const rows = list.slice(0, 50).map((app) => {
        const status = String(app.status ?? 'open');
        const channelLink = app.channelId && app.channelId !== 'pending'
          ? h('a', { href: `https://discord.com/channels/${app.guildId}/${app.channelId}`, target: '_blank', rel: 'noopener' }, h('span', null, 'Open ticket'), icon('external-link', 'icon icon-xs'))
          : h('span', { class: 'muted' }, '—');
        return h('tr', null,
          h('td', { class: 'mono' }, `#${app.id}`),
          h('td', null, app.applicantName || `<@${app.applicantId}>`),
          h('td', null, app.partnerName || '—'),
          h('td', { class: 'num' }, app.partnerMembers === null || app.partnerMembers === undefined ? '—' : number(app.partnerMembers)),
          h('td', null, h('span', { class: `badge badge-${STATUS_TONE[status] ?? 'muted'}` }, STATUS_LABELS[status] ?? status)),
          h('td', null, PING_LABELS[app.pingOurs] ?? app.pingOurs ?? '—'),
          h('td', null, app.pingTheirs === 'custom' ? (app.pingTheirsCustom || 'Custom ping') : (PING_LABELS[app.pingTheirs] ?? '—')),
          h('td', null, app.acceptedByName || app.deniedByName || '—'),
          h('td', null, app.createdAt ? ago(app.createdAt) : '—'),
          h('td', null, channelLink));
      });
      body.replaceWith(h('div', { class: 'table-wrap' },
        h('table', { class: 'table' },
          h('thead', null, h('tr', null,
            h('th', { scope: 'col' }, 'ID'),
            h('th', { scope: 'col' }, 'Applicant'),
            h('th', { scope: 'col' }, 'Partner server'),
            h('th', { scope: 'col', class: 'num' }, 'Members'),
            h('th', { scope: 'col' }, 'Status'),
            h('th', { scope: 'col' }, 'Ping here'),
            h('th', { scope: 'col' }, 'Ping there'),
            h('th', { scope: 'col' }, 'Handled by'),
            h('th', { scope: 'col' }, 'Opened'),
            h('th', { scope: 'col' }, 'Ticket'))),
          h('tbody', null, rows)),
        h('div', { class: 'action-row' }, button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', onclick: load }))));
    }, (error) => body.replaceWith(alert('error', 'triangle-alert', error.message)));
  };

  load();
  return section;
}

export const partnershipsPage = {
  key: 'partnerships',
  module: 'partnerships',
  label: 'Partnerships',
  icon: 'users',
  group: 'Tools',
  intro: 'Automatic server partnerships: members apply from a panel, a private ticket thread opens, pings are negotiated, staff accept once, and the partner ad is posted automatically.',

  form(ctx) {
    return [
      moduleOff(ctx),
      group('Channels', 'Where the workflow lives. The private thread opens in the support/tickets channel.',
        select(ctx, 'partnerships.channel', 'Partnership ads channel', 'Approved partner ads are posted here automatically, once per partnership.', channelOptions(ctx.data)),
        select(ctx, 'partnerships.ticketsChannel', 'Support / tickets channel', 'Each application opens a private thread here that only the applicant and staff can see.', channelOptions(ctx.data)),
        select(ctx, 'partnerships.panelChannel', 'Panel channel', 'Where the "Partner with us" panel message lives.', channelOptions(ctx.data)),
        select(ctx, 'partnerships.category', 'Fallback category', 'Used only if Discord will not let the bot create a private thread in the tickets channel.', channelOptions(ctx.data, ['category']), { none: 'No category' })),
      group('Approval & requirements', 'Staff can accept or deny inside the ticket thread. The approval posts the partner ad in the ads channel.',
        multi(ctx, 'partnerships.staffRoles', 'Partnership staff roles', 'These roles can approve or deny applications (Manage Server and admins can too).', roleOptions(ctx.data), { max: 10 }),
        count(ctx, 'partnerships.minMembers', 'Minimum member count', 'Partners below this member count are rejected automatically.', { min: 0, max: 10_000_000 }),
        text(ctx, 'partnerships.requirementsNote', 'Panel requirements note', 'Shown under the member requirement on the panel and in Step 1.', { max: 200, placeholder: 'Pings can be negotiated in the ticket.' })),
      group('Ping negotiation', 'Both servers can choose a ping for the ad posted in their own server, and negotiate in the thread before accepting. Each server can choose No ping.',
        select(ctx, 'partnerships.pingDefault', 'Default ping in our server', 'Pre-selected when staff accept; staff can change it in the Approve dialog.', PING_OPTIONS),
        select(ctx, 'partnerships.pingRole', 'Custom partner ping role', 'Mentioned when the agreed ping in our server is Custom.', roleOptions(ctx.data), { none: 'No custom role' })),
      group('Our server ad', 'Partners post this in their server and upload a screenshot as proof. Placeholders: {server}, {members}, {invite}.',
        text(ctx, 'partnerships.ourAd', 'Our ad text', 'Shown in Step 2 for the applicant to post in their server. Links and pings are stripped from their ad, not ours.', { multiline: true, rows: 5, max: 1800, placeholder: 'Welcome to {server}!\nWe are a friendly community with {members} members.' }),
        text(ctx, 'partnerships.ourInvite', 'Our permanent invite', 'Added to our ad for partners to post in their server. Use an invite that never expires.', { max: 200, placeholder: 'https://discord.gg/...' })),
    ];
  },

  preview(ctx) {
    const min = Number(ctx.get('partnerships.minMembers')) || 0;
    const note = String(ctx.get('partnerships.requirementsNote') ?? '').trim();
    const panelChannel = ctx.get('partnerships.panelChannel') || ctx.get('partnerships.ticketsChannel');
    const desc = [
      'Press the button and the bot opens a ticket for you. You post our ad, we post yours.',
      '',
      '📌 Requirements',
      `Minimum members: ${min}`,
      note,
    ].filter(Boolean).join('\n');
    return [
      bot(ctx, {
        where: where(ctx, panelChannel, 'Pick a panel channel to see the panel here.'),
        embeds: [{ color: ctx.color('primary'), title: `🤝 Partner with ${ctx.data.guild.name}`, text: desc }],
        buttons: [{ label: 'Partner with us', emoji: '🤝', style: 'success' }],
        footnote: 'Customer clicks the button → private thread opens → ad + permanent invite → ping negotiation → screenshot → staff accept → auto post.',
      }),
    ];
  },

  extra(ctx) {
    const publish = async () => {
      if (ctx.dirty()) {
        ctx.toast('Save your changes first before posting the panel.', 'error');
        return;
      }
      ctx.ui.partnershipPublishing = true;
      ctx.refresh();
      try {
        const res = await ctx.post('/partnerships/panel', {});
        if (res?.settings) ctx.applySaved(res.settings);
        ctx.toast(res?.updated ? `Partnership panel updated in #${res.channel?.name ?? 'channel'}.` : `Partnership panel posted in #${res.channel?.name ?? 'channel'}.`, 'success');
      } catch (error) {
        ctx.toast(error.message, 'error');
      } finally {
        ctx.ui.partnershipPublishing = null;
        ctx.refresh();
      }
    };
    const panelChannel = ctx.get('partnerships.panelChannel') || ctx.get('partnerships.ticketsChannel');
    const blocked = ctx.dirty() ? 'Save your changes first.' : !panelChannel ? 'Pick a panel channel first.' : null;
    const panelGroup = group('Partnership panel', 'The panel has a single "Partner with us" button. Posting again updates the existing message.',
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row' },
          button(ctx.ui.partnershipPublishing ? 'Posting…' : 'Post / update partnership panel', {
            kind: 'primary',
            icon: 'send',
            disabled: Boolean(ctx.ui.partnershipPublishing) || Boolean(blocked),
            onclick: publish,
          }),
          blocked && h('p', { class: 'field-hint' }, blocked))));
    return h('div', null, panelGroup, applicationsBlock(ctx));
  },
};
