// Unified Support Inbox (tickets, modmail, reports, appeals) and Melon Shield (raid shield, anti-nuke,
// structure snapshots, role persistence and lockdowns).
//
// Strict CSP: a plain ES module, every node built with h() from /ui.js, every style set through CSSOM
// (the `style` object on h(), never a style attribute) and no inline script anywhere.
//
// Endpoint paths are relative: ctx.fetch() and ctx.patch() add /guilds/<id> in front, so
// '/v15/inbox' calls /api/guilds/<id>/v15/inbox. Shapes are documented on the handler in
// src/dashboard/v15-routes.js.
import { ago, alert, button, channelOptions, h, icon, number } from '/ui.js';

// ---- Shared helpers ---------------------------------------------------------------------------

const arr = (value) => (Array.isArray(value) ? value : []);
const int = (value, fallback = 0) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const text = (value, fallback = '') => (typeof value === 'string' && value.trim() ? value.trim() : fallback);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const badge = (label, tone = 'muted') => h('span', { class: `badge badge-${tone}` }, String(label));

const STATUS_TONES = {
  open: 'warning',
  claimed: 'info',
  pending: 'warning',
  info_requested: 'info',
  approved: 'success',
  denied: 'error',
  resolved: 'success',
  dismissed: 'muted',
  closed: 'muted',
  active: 'success',
  expired: 'muted',
};

function statusBadge(status) {
  const clean = text(status, 'unknown').toLowerCase();
  return badge(clean.replace(/_/g, ' '), STATUS_TONES[clean] ?? 'muted');
}

function when(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '—';
  return h('span', { title: new Date(value).toLocaleString() }, ago(value));
}

const S = {
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '16px' },
  metrics: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '12px', margin: '0 0 18px' },
  metric: { padding: '14px 16px', border: '1px solid var(--line)', background: 'var(--panel)' },
  metricLabel: { margin: '0 0 6px', color: 'var(--stone)', fontSize: '12px', letterSpacing: '0.04em', textTransform: 'uppercase' },
  metricValue: { margin: '0', fontFamily: 'var(--mono)', fontSize: '22px' },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' },
  between: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' },
  item: { padding: '12px 0', borderTop: '1px solid var(--line)' },
  muted: { color: 'var(--stone)', fontSize: '13px', margin: '2px 0 0' },
  mono: { fontFamily: 'var(--mono)', fontSize: '12px', overflowWrap: 'anywhere' },
  tabs: { margin: '0 0 16px' },
  stack: { display: 'flex', flexDirection: 'column', gap: '10px' },
  chips: { display: 'flex', flexWrap: 'wrap', gap: '6px', margin: '4px 0 0' },
};

let uid = 0;
const nextId = (prefix) => `v15-${prefix}-${(uid += 1)}`;

// A labelled control: the same field() from /ui.js keeps the label/hint layout of every other page.
function control(label, hint, node) {
  const id = node.id || nextId('field');
  node.id = id;
  return h('div', { class: 'field field-stacked' },
    h('div', { class: 'field-text' },
      h('label', { class: 'field-label', for: id }, label),
      hint && h('p', { class: 'field-hint' }, hint)),
    h('div', { class: 'field-control' }, node));
}

function numberInput(label, hint, value, { min, max, step = 1, unit, onChange } = {}) {
  const input = h('input', {
    type: 'number', class: 'input input-number mono', min, max, step, inputmode: 'numeric',
    value: Number.isFinite(Number(value)) ? Number(value) : 0,
    oninput: (event) => onChange(Number.isNaN(event.target.valueAsNumber) ? min ?? 0 : event.target.valueAsNumber),
  });
  return control(label, hint, unit ? h('div', { class: 'with-unit' }, input, h('span', { class: 'unit' }, unit)) : input);
}

function textInput(label, hint, value, { placeholder, maxlength = 400, mono, onChange } = {}) {
  const input = h('input', {
    type: 'text', class: `input${mono ? ' mono' : ''}`, value: text(value), placeholder, maxlength,
    autocomplete: 'off', spellcheck: 'false', oninput: (event) => onChange(event.target.value),
  });
  return control(label, hint, input);
}

function dropdown(label, hint, value, options, { none = 'Not set', onChange } = {}) {
  const select = h('select', { class: 'select', onchange: (event) => onChange(event.target.value || null) },
    none !== null && h('option', { value: '' }, none),
    options.map((option) => h('option', { value: option.value }, option.label)));
  select.value = text(value);
  return control(label, hint, select);
}

const channelList = (ctx) => channelOptions(ctx.data, ['text', 'announcement']);
const roleList = (ctx) => arr(ctx.data?.roles).map((role) => ({ value: role.id, label: role.name }));

// Chips for a list of IDs, each removable, with a dropdown that adds one more.
function idListEditor(label, hint, ids, options, { onChange, disabled }) {
  const values = arr(ids).filter(Boolean);
  const nameOf = (id) => options.find((option) => option.value === id)?.label ?? id;
  const available = options.filter((option) => !values.includes(option.value));
  const select = h('select', {
    class: 'select', disabled: disabled || available.length === 0,
    onchange: (event) => event.target.value && onChange([...values, event.target.value]),
  },
  h('option', { value: '' }, available.length ? 'Add…' : 'Nothing left to add'),
  available.map((option) => h('option', { value: option.value }, option.label)));

  return control(label, hint, h('div', null,
    values.length > 0
      ? h('ul', { class: 'chips', style: S.chips }, values.map((id) => h('li', { class: 'chip' },
        h('span', null, nameOf(id)),
        h('button', {
          type: 'button', class: 'chip-x', 'aria-label': `Remove ${nameOf(id)}`, disabled,
          onclick: () => onChange(values.filter((entry) => entry !== id)),
        }, icon('x', 'icon icon-xs')))))
      : h('p', { class: 'field-hint' }, 'None selected.'),
    select));
}

// ---- 1. Unified support inbox -----------------------------------------------------------------

const INBOX_TABS = [
  { key: 'all', label: 'All open' },
  { key: 'tickets', label: 'Tickets' },
  { key: 'modmail', label: 'Modmail' },
  { key: 'reports', label: 'Reports' },
  { key: 'appeals', label: 'Appeals' },
  { key: 'settings', label: 'Settings' },
];

function inboxState(ctx) {
  return (ctx.ui.v15Inbox ??= {
    loaded: false,
    loading: false,
    busy: false,
    tab: 'all',
    data: null,
    error: null,
    drafts: {},
  });
}

async function refreshInbox(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  try {
    st.data = await ctx.fetch('/v15/inbox?limit=25&reportStatus=all&appealStatus=open');
    st.loaded = true;
    st.error = null;
  } catch (error) {
    st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

// One action: mark busy, run it, toast the result, reload the inbox.
async function inboxAction(ctx, st, work, done) {
  if (st.busy) return;
  st.busy = true;
  ctx.refresh();
  try {
    await work();
    if (done) ctx.toast(done, 'success');
    st.loaded = false;
    await refreshInbox(ctx, st);
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

function draftFor(st, section) {
  return (st.drafts[section] ??= {});
}

function modmailPanel(ctx, st, d) {
  const threads = arr(d.threads);
  if (!threads.length) {
    return h('p', { class: 'empty' }, st.loaded ? 'No modmail conversations in this view.' : 'Loading modmail…');
  }
  return h('div', { style: S.stack }, threads.slice(0, 20).map((thread) => h('div', { style: S.item },
    h('div', { style: S.between },
      h('div', null,
        h('p', { style: { margin: '0' } },
          h('strong', null, thread.subject ? String(thread.subject) : `Conversation #${thread.id}`),
          ' ',
          statusBadge(thread.status)),
        h('p', { style: S.muted },
          `${text(thread.threadCode, `#${thread.id}`)} · ${thread.messageCount ?? 0} messages · started `,
          when(thread.createdAt))),
      h('div', { style: S.row },
        thread.channelId && h('a', {
          class: 'btn btn-ghost btn-small',
          href: `https://discord.com/channels/${ctx.data.guild.id}/${thread.channelId}`,
          target: '_blank', rel: 'noopener',
        }, icon('external-link', 'icon'), h('span', null, 'Channel')),
        thread.status === 'open' && button('Close', {
          kind: 'ghost', small: true, icon: 'check', disabled: ctx.readOnly || st.busy,
          onclick: () => inboxAction(ctx, st,
            () => ctx.post(`/v15/modmail/${thread.id}/close`, { reason: 'Closed from the support inbox' }),
            `Conversation #${thread.id} closed.`),
        }))))));
}

function ticketsPanel(ctx, st, d) {
  const tickets = d.tickets ?? {};
  const transcripts = arr(tickets.transcripts);
  const link = h('a', { class: 'btn btn-ghost btn-small', href: ctx.href('tickets') },
    icon('ticket', 'icon'), h('span', null, 'All tickets'));
  if (!transcripts.length) {
    return h('div', null,
      h('p', { class: 'empty' }, 'No saved ticket conversations yet.'),
      h('div', { style: S.row }, link));
  }
  return h('div', null,
    h('div', { style: S.between },
      h('p', { style: S.muted }, `${number(tickets.total ?? transcripts.length)} saved conversations.`),
      link),
    h('div', { style: S.stack }, transcripts.slice(0, 20).map((entry) => h('div', { style: S.item },
      h('div', { style: S.between },
        h('div', null,
          h('p', { style: { margin: '0' } },
            h('strong', null, `#${text(entry.channelName, 'ticket')}`),
            ' ',
            badge(text(entry.categoryName, 'No category'), 'muted')),
          h('p', { style: S.muted },
            `${text(entry.username, 'Unknown member')} · ${entry.messageCount ?? 0} messages · closed `,
            when(entry.closedAt))),
        h('div', { style: S.row },
          entry.claimedByName && badge(`Claimed by ${entry.claimedByName}`, 'info'),
          entry.rating != null && badge(`${entry.rating}/5`, 'muted')))))));
}

function reportsPanel(ctx, st, d) {
  const reports = arr(d.reports?.list);
  const stats = d.reports?.stats ?? {};
  if (!reports.length) return h('p', { class: 'empty' }, 'No member reports in this view.');
  return h('div', null,
    h('p', { style: S.muted },
      `${number(stats.open ?? 0)} open · ${number(stats.claimed ?? 0)} claimed · ${number(stats.total ?? 0)} all time`),
    h('div', { style: S.stack }, reports.slice(0, 25).map((report) => h('div', { style: S.item },
      h('div', { style: S.between },
        h('div', null,
          h('p', { style: { margin: '0' } },
            h('strong', null, `Report #${report.id}`),
            ' ',
            statusBadge(report.status)),
          h('p', { style: S.muted },
            `Target ${text(report.targetTag, text(report.targetId, 'unknown'))} · reported by `,
            text(report.reporterTag, report.reporterId ?? 'unknown'),
            report.createdAt ? ' · ' : '',
            report.createdAt ? when(report.createdAt) : ''),
          report.reason && h('p', { style: { margin: '6px 0 0' } }, String(report.reason))),
        ['open', 'claimed'].includes(text(report.status)) && h('div', { style: S.row },
          button('Resolve', {
            kind: 'primary', small: true, icon: 'check', disabled: ctx.readOnly || st.busy,
            onclick: () => inboxAction(ctx, st,
              () => ctx.post(`/v15/reports/${report.id}/status`, { status: 'resolved' }),
              `Report #${report.id} resolved.`),
          }),
          button('Dismiss', {
            kind: 'ghost', small: true, icon: 'x', disabled: ctx.readOnly || st.busy,
            onclick: () => inboxAction(ctx, st,
              () => ctx.post(`/v15/reports/${report.id}/status`, { status: 'dismissed' }),
              `Report #${report.id} dismissed.`),
          })))))));
}

function appealsPanel(ctx, st, d) {
  const appeals = arr(d.appeals?.list);
  if (!appeals.length) return h('p', { class: 'empty' }, 'No ban appeals in this view.');
  return h('div', { style: S.stack }, appeals.slice(0, 25).map((appeal) => h('div', { style: S.item },
    h('div', { style: S.between },
      h('div', null,
        h('p', { style: { margin: '0' } },
          h('strong', null, `Appeal #${appeal.id}`),
          ' ',
          statusBadge(appeal.status)),
        h('p', { style: S.muted },
          `${appeal.userId} · submitted `,
          when(appeal.createdAt),
          appeal.caseId ? ` · case #${appeal.caseId}` : ''),
        appeal.form?.reason && h('p', { style: { margin: '6px 0 0' } }, String(appeal.form.reason))),
      ['pending', 'info_requested'].includes(text(appeal.status)) && h('div', { style: S.row },
        button('Approve & unban', {
          kind: 'primary', small: true, icon: 'check', disabled: ctx.readOnly || st.busy,
          onclick: () => inboxAction(ctx, st,
            () => ctx.post(`/v15/appeals/${appeal.id}/review`, { decision: 'approved', unban: true }),
            `Appeal #${appeal.id} approved.`),
        }),
        button('Ask for more', {
          kind: 'secondary', small: true, icon: 'circle-help', disabled: ctx.readOnly || st.busy,
          onclick: () => inboxAction(ctx, st,
            () => ctx.post(`/v15/appeals/${appeal.id}/review`, { decision: 'info_requested' }),
            `Appeal #${appeal.id}: more information requested.`),
        }),
        button('Deny', {
          kind: 'ghost', small: true, icon: 'x', disabled: ctx.readOnly || st.busy,
          onclick: () => inboxAction(ctx, st,
            () => ctx.post(`/v15/appeals/${appeal.id}/review`, { decision: 'denied' }),
            `Appeal #${appeal.id} denied.`),
        }))))));
}

// The settings tab edits three configs; each save posts only its own fields.
function settingsPanel(ctx, st, d) {
  const modmail = draftFor(st, 'modmail');
  if (!Object.keys(modmail).length) Object.assign(modmail, d.modmail ?? {});
  const reports = draftFor(st, 'reports');
  if (!Object.keys(reports).length) Object.assign(reports, d.reports?.config ?? {});
  const appeals = draftFor(st, 'appeals');
  if (!Object.keys(appeals).length) Object.assign(appeals, d.appeals?.config ?? {});

  const save = (section, path, body) => inboxAction(ctx, st,
    () => ctx.patch(path, body),
    `${section} settings saved.`);

  const channels = channelList(ctx);
  const roles = roleList(ctx);

  return h('div', { style: S.grid },
    h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Modmail'),
        h('p', { class: 'group-intro' }, 'Direct messages to the bot become one staff conversation per member.')),
      h('div', { class: 'group-body' },
        h('label', { class: 'field' },
          h('div', { class: 'field-text' },
            h('span', { class: 'field-label' }, 'Modmail'),
            h('p', { class: 'field-hint' }, 'Turn member DMs into staff conversations.')),
          h('div', { class: 'field-control' }, h('input', {
            type: 'checkbox', role: 'switch', class: 'switch', checked: Boolean(modmail.enabled), disabled: ctx.readOnly,
            onchange: (event) => { modmail.enabled = event.target.checked; },
          }))),
        dropdown('Inbox channel', 'Where new conversations are announced.', modmail.inboxChannelId,
          channels, { none: 'Not set', onChange: (value) => { modmail.inboxChannelId = value; } }),
        dropdown('Category', 'Where the per-member channels are created.', modmail.categoryId,
          channelOptions(ctx.data, ['category']), { none: 'Not set', onChange: (value) => { modmail.categoryId = value; } }),
        idListEditor('Staff roles', 'Roles that can see and answer modmail.', modmail.staffRoleIds, roles, {
          disabled: ctx.readOnly, onChange: (ids) => { modmail.staffRoleIds = ids; ctx.refresh(); },
        }),
        numberInput('Close after', 'Hours of silence before a conversation closes itself. 0 keeps it open.', modmail.autoCloseHours,
          { min: 0, max: 720, unit: 'h', onChange: (value) => { modmail.autoCloseHours = value; } }),
        h('div', { class: 'action-row' },
          button('Save modmail', {
            kind: 'primary', icon: 'check', disabled: ctx.readOnly || st.busy,
            onclick: () => save('Modmail', '/v15/modmail', {
              enabled: Boolean(modmail.enabled),
              inboxChannelId: modmail.inboxChannelId || null,
              categoryId: modmail.categoryId || null,
              staffRoleIds: arr(modmail.staffRoleIds),
              autoCloseHours: clamp(int(modmail.autoCloseHours), 0, 720),
            }),
          })))),
    h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Member reports'),
        h('p', { class: 'group-intro' }, 'Members report each other with a message link; staff work the queue here.')),
      h('div', { class: 'group-body' },
        dropdown('Report channel', 'Where new reports are posted.', reports.channelId, channels,
          { none: 'Not set', onChange: (value) => { reports.channelId = value; } }),
        numberInput('Between reports', 'Seconds one member must wait before reporting again.', reports.cooldownSec,
          { min: 0, max: 86_400, unit: 's', onChange: (value) => { reports.cooldownSec = value; } }),
        h('div', { class: 'action-row' },
          button('Save reports', {
            kind: 'primary', icon: 'check', disabled: ctx.readOnly || st.busy,
            onclick: () => save('Report', '/v15/reports', {
              enabled: reports.enabled !== false,
              channelId: reports.channelId || null,
              cooldownSec: clamp(int(reports.cooldownSec), 0, 86_400),
            }),
          })))),
    h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Ban appeals'),
        h('p', { class: 'group-intro' }, 'A public page where banned members can ask to come back.')),
      h('div', { class: 'group-body' },
        h('label', { class: 'field' },
          h('div', { class: 'field-text' },
            h('span', { class: 'field-label' }, 'Appeals open'),
            h('p', { class: 'field-hint' }, 'When this is off, the public page answers as if it does not exist.')),
          h('div', { class: 'field-control' }, h('input', {
            type: 'checkbox', role: 'switch', class: 'switch', checked: Boolean(appeals.enabled), disabled: ctx.readOnly,
            onchange: (event) => { appeals.enabled = event.target.checked; },
          }))),
        dropdown('Review channel', 'Where new appeals are posted for staff.', appeals.reviewChannelId,
          channels, { none: 'Not set', onChange: (value) => { appeals.reviewChannelId = value; } }),
        numberInput('Cooldown', 'Days a member waits after a denial before appealing again.', appeals.cooldownDays,
          { min: 0, max: 365, unit: 'days', onChange: (value) => { appeals.cooldownDays = value; } }),
        h('p', { class: 'field-hint' },
          'Public page: ',
          h('a', { href: `/appeals/${ctx.data.guild.id}`, target: '_blank', rel: 'noopener' }, `/appeals/${ctx.data.guild.id}`)),
        h('div', { class: 'action-row' },
          button('Save appeals', {
            kind: 'primary', icon: 'check', disabled: ctx.readOnly || st.busy,
            onclick: () => save('Appeal', '/v15/appeals', {
              enabled: Boolean(appeals.enabled),
              reviewChannelId: appeals.reviewChannelId || null,
              cooldownDays: clamp(int(appeals.cooldownDays), 0, 365),
            }),
          })))));
}

export const supportInboxPage = {
  key: 'inbox',
  label: 'Support Inbox',
  icon: 'messages-square',
  group: 'Community',
  intro: 'One queue for tickets, modmail, member reports and ban appeals, with the settings that feed them.',
  render(ctx) {
    const st = inboxState(ctx);
    if (!st.loaded && !st.loading && !st.error) refreshInbox(ctx, st);

    const d = st.data ?? {};
    const tab = INBOX_TABS.some((entry) => entry.key === st.tab) ? st.tab : 'all';
    const threads = arr(d.threads);
    const reports = arr(d.reports?.list);
    const appeals = arr(d.appeals?.list);
    const transcripts = arr(d.tickets?.transcripts);

    const metrics = h('div', { style: S.metrics },
      [['Open modmail', threads.filter((thread) => thread.status === 'open').length, 'message-square-text'],
        ['Open reports', reports.filter((report) => ['open', 'claimed'].includes(report.status)).length, 'shield-alert'],
        ['Pending appeals', appeals.filter((appeal) => appeal.status === 'pending').length, 'gavel'],
        ['Saved tickets', Number(d.tickets?.total ?? transcripts.length), 'ticket']]
        .map(([label, value, iconName]) => h('div', { style: S.metric },
          h('p', { style: S.metricLabel }, label),
          h('p', { style: S.metricValue }, icon(iconName, 'icon icon-xs'), ' ', number(value)))));

    const panels = {
      all: () => h('div', null,
        h('section', { class: 'group' },
          h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Modmail')),
          h('div', { class: 'group-body' }, modmailPanel(ctx, st, d))),
        h('section', { class: 'group' },
          h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Reports')),
          h('div', { class: 'group-body' }, reportsPanel(ctx, st, d))),
        h('section', { class: 'group' },
          h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Ban appeals')),
          h('div', { class: 'group-body' }, appealsPanel(ctx, st, d)))),
      tickets: () => h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Ticket conversations')),
        h('div', { class: 'group-body' }, ticketsPanel(ctx, st, d))),
      modmail: () => h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Modmail')),
        h('div', { class: 'group-body' }, modmailPanel(ctx, st, d))),
      reports: () => h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Member reports')),
        h('div', { class: 'group-body' }, reportsPanel(ctx, st, d))),
      appeals: () => h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Ban appeals')),
        h('div', { class: 'group-body' }, appealsPanel(ctx, st, d))),
      settings: () => settingsPanel(ctx, st, d),
    };

    return h('div', { class: 'v15-inbox' },
      st.error && alert('error', 'triangle-alert', st.error,
        h('div', { class: 'action-row' }, button('Try again', {
          kind: 'secondary', small: true, icon: 'refresh-cw',
          onclick: () => refreshInbox(ctx, st),
        }))),
      metrics,
      h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Support inbox sections', style: S.tabs },
        INBOX_TABS.map((entry) => h('button', {
          type: 'button', role: 'tab', class: 'tab', id: `inbox-tab-${entry.key}`,
          'aria-selected': String(entry.key === tab),
          'aria-controls': `inbox-panel-${entry.key}`,
          tabindex: entry.key === tab ? '0' : '-1',
          onclick: () => { st.tab = entry.key; ctx.refresh(); },
        }, entry.label))),
      h('div', { role: 'tabpanel', id: `inbox-panel-${tab}`, 'aria-labelledby': `inbox-tab-${tab}` },
        !st.loaded && st.loading ? h('p', { class: 'empty' }, 'Loading the support inbox…') : panels[tab]()));
  },
};

// ---- 2. Melon Shield --------------------------------------------------------------------------

const SHIELD_TABS = [
  { key: 'raid', label: 'Raid shield' },
  { key: 'antinuke', label: 'Anti-nuke' },
  { key: 'snapshots', label: 'Structure snapshots' },
  { key: 'protection', label: 'Role persistence & lockdown' },
];

const RAID_ACTIONS = [
  ['alert', 'Alert staff only'],
  ['slowmode', 'Slowmode the channels'],
  ['kick_new', 'Kick the new accounts'],
  ['lockdown', 'Lock the server'],
];

const ANTINUKE_ACTIONS = [
  ['alert', 'Alert staff only'],
  ['strip_roles', 'Strip the dangerous roles'],
];

function shieldState(ctx) {
  return (ctx.ui.v15Shield ??= {
    loaded: false,
    loading: false,
    busy: false,
    tab: 'raid',
    shield: null,
    protection: null,
    error: null,
    drafts: {},
    diff: null,
    restorePlan: null,
    snapshotName: '',
  });
}

async function refreshShield(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  try {
    const [shield, protection] = await Promise.all([
      ctx.fetch('/v15/shield'),
      ctx.fetch('/v15/protection'),
    ]);
    st.shield = shield;
    st.protection = protection;
    st.loaded = true;
    st.error = null;
  } catch (error) {
    st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

async function shieldAction(ctx, st, work, done) {
  if (st.busy) return;
  st.busy = true;
  ctx.refresh();
  try {
    await work();
    if (done) ctx.toast(done, 'success');
    st.loaded = false;
    await refreshShield(ctx, st);
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

function raidDraft(st, config) {
  return (st.drafts.raid ??= { ...config });
}

function antinukeDraft(st, config) {
  return (st.drafts.antinuke ??= { ...config, trustedUserIds: arr(config.trustedUserIds) });
}

function raidTab(ctx, st, shield) {
  const config = shield.config?.raid ?? {};
  const status = shield.status?.raid ?? {};
  const draft = raidDraft(st, config);
  const lockdown = status.lockdown ?? {};
  const incidents = arr(shield.incidents).filter((entry) => entry.type === 'raid').slice(0, 8);

  const save = () => shieldAction(ctx, st,
    () => ctx.patch('/v15/shield', { raid: { ...draft } }),
    'Raid shield saved.');

  return h('div', { style: S.grid },
    h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Raid shield'),
        h('p', { class: 'group-intro' }, 'Counts joins inside a fixed window. When the window fills, the chosen action runs once.')),
      h('div', { class: 'group-body' },
        h('label', { class: 'field' },
          h('div', { class: 'field-text' },
            h('span', { class: 'field-label' }, 'Raid shield'),
            h('p', { class: 'field-hint' }, 'Off by default. Counters start from zero when it is switched on.')),
          h('div', { class: 'field-control' }, h('input', {
            type: 'checkbox', role: 'switch', class: 'switch', checked: Boolean(draft.enabled), disabled: ctx.readOnly,
            onchange: (event) => { draft.enabled = event.target.checked; },
          }))),
        numberInput('Joins in the window', 'How many joins make a raid.', draft.joinThreshold,
          { min: 2, max: 200, onChange: (value) => { draft.joinThreshold = value; } }),
        numberInput('Window', 'Seconds the joins are counted over.', draft.windowSec,
          { min: 3, max: 600, unit: 's', onChange: (value) => { draft.windowSec = value; } }),
        numberInput('New account age', 'Accounts younger than this count as new. 0 turns the check off.', draft.minAccountAgeHours,
          { min: 0, max: 720, unit: 'h', onChange: (value) => { draft.minAccountAgeHours = value; } }),
        dropdown('Action', 'What happens when the limit is reached.', draft.action,
          RAID_ACTIONS.map(([value, label]) => ({ value, label })), { none: null, onChange: (value) => { draft.action = value; } }),
        dropdown('Log channel', 'Where the shield reports what it did.', draft.logChannelId,
          channelList(ctx), { none: 'Not set', onChange: (value) => { draft.logChannelId = value; } }),
        numberInput('Lockdown lasts', 'Minutes a raid lockdown lifts itself after.', draft.autoLiftMinutes,
          { min: 1, max: 1_440, unit: 'min', onChange: (value) => { draft.autoLiftMinutes = value; } }),
        h('div', { class: 'action-row' },
          button('Save raid shield', { kind: 'primary', icon: 'check', disabled: ctx.readOnly || st.busy, onclick: save })))),
    h('div', { style: S.stack },
      h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Right now')),
        h('div', { class: 'group-body' },
          h('dl', { class: 'facts' },
            h('div', null, h('dt', null, 'Joins in window'), h('dd', null, number(status.joinsInWindow ?? 0))),
            h('div', null, h('dt', null, 'New accounts'), h('dd', null, number(status.newAccountsInWindow ?? 0))),
            h('div', null, h('dt', null, 'Incidents today'), h('dd', null, number(shield.status?.incidents?.last24h ?? 0)))),
          lockdown.active
            ? h('div', { style: { marginTop: '12px' } },
              alert('warning', 'lock', `Lockdown is on for ${number(lockdown.channelCount ?? 0)} channels.`,
                lockdown.expiresAt ? h('p', { class: 'field-hint' }, 'Lifts ', when(lockdown.expiresAt)) : null),
              h('div', { class: 'action-row' }, button('Lift lockdown now', {
                kind: 'secondary', icon: 'lock-open', disabled: ctx.readOnly || st.busy,
                onclick: () => shieldAction(ctx, st, () => ctx.post('/v15/shield/lift', {}), 'Raid measures lifted.'),
              })))
            : h('div', { class: 'action-row' },
              button('Lock the server', {
                kind: 'secondary', icon: 'lock', disabled: ctx.readOnly || st.busy,
                onclick: () => shieldAction(ctx, st, () => ctx.post('/v15/shield/lockdown', { minutes: int(draft.autoLiftMinutes, 15) }),
                  'Server locked. The exact overwrites are saved.'),
              }),
              h('p', { class: 'field-hint' }, 'Denies Send Messages for @everyone and remembers the exact previous state.')))),
      h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Recent incidents')),
        h('div', { class: 'group-body' },
          incidents.length === 0
            ? h('p', { class: 'empty' }, 'No raid incidents recorded.')
            : h('div', null, incidents.map((entry) => h('div', { style: S.item },
              h('p', { style: { margin: '0' } }, h('strong', null, text(entry.action, 'alert')), ' · ', when(entry.at)),
              h('p', { style: S.muted }, text(entry.summary, 'No summary.')))))))));
}

function antinukeTab(ctx, st, shield) {
  const config = shield.config?.antinuke ?? {};
  const status = shield.status?.antinuke ?? {};
  const draft = antinukeDraft(st, config);
  const incidents = arr(shield.incidents).filter((entry) => entry.type === 'antinuke').slice(0, 8);
  const roles = roleList(ctx);

  const save = () => shieldAction(ctx, st,
    () => ctx.patch('/v15/shield', {
      antinuke: {
        ...draft,
        trustedRoleIds: arr(draft.trustedRoleIds),
        trustedUserIds: String(draft.trustedUsersText ?? arr(draft.trustedUserIds).join(' '))
          .split(/[\s,]+/).map((id) => id.trim()).filter((id) => /^\d{17,20}$/.test(id)).slice(0, 50),
      },
    }),
    'Anti-nuke saved.');

  return h('div', { style: S.grid },
    h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Anti-nuke'),
        h('p', { class: 'group-intro' }, 'Counts destructive actions per moderator inside a window. The owner, bots and trusted roles are never counted.')),
      h('div', { class: 'group-body' },
        h('label', { class: 'field' },
          h('div', { class: 'field-text' },
            h('span', { class: 'field-label' }, 'Destructive burst guard'),
            h('p', { class: 'field-hint' }, 'Off by default.'),
          ),
          h('div', { class: 'field-control' }, h('input', {
            type: 'checkbox', role: 'switch', class: 'switch', checked: Boolean(draft.enabled), disabled: ctx.readOnly,
            onchange: (event) => { draft.enabled = event.target.checked; },
          }))),
        numberInput('Channel deletes', 'Deletes by one moderator before it triggers.', draft.maxChannelDeletes,
          { min: 1, max: 50, onChange: (value) => { draft.maxChannelDeletes = value; } }),
        numberInput('Role deletes', 'Role deletes by one moderator before it triggers.', draft.maxRoleDeletes,
          { min: 1, max: 50, onChange: (value) => { draft.maxRoleDeletes = value; } }),
        numberInput('Bans and kicks', 'Bans and kicks by one moderator before it triggers.', draft.maxBans,
          { min: 1, max: 50, onChange: (value) => { draft.maxBans = value; } }),
        numberInput('Window', 'Seconds the actions are counted over.', draft.windowSec,
          { min: 5, max: 600, unit: 's', onChange: (value) => { draft.windowSec = value; } }),
        dropdown('Action', 'What happens when a limit is reached.', draft.action,
          ANTINUKE_ACTIONS.map(([value, label]) => ({ value, label })), { none: null, onChange: (value) => { draft.action = value; } }),
        dropdown('Log channel', 'Where the guard reports what it did.', draft.logChannelId,
          channelList(ctx), { none: 'Not set', onChange: (value) => { draft.logChannelId = value; } }),
        idListEditor('Trusted roles', 'Members with one of these roles are never counted.', draft.trustedRoleIds, roles, {
          disabled: ctx.readOnly, onChange: (ids) => { draft.trustedRoleIds = ids; ctx.refresh(); },
        }),
        textInput('Trusted member IDs', 'Counted as never dangerous. Separate IDs with a space or a comma.',
          draft.trustedUsersText ?? arr(draft.trustedUserIds).join(' '), {
            mono: true, maxlength: 900,
            onChange: (value) => { draft.trustedUsersText = value; },
          }),
        h('div', { class: 'action-row' },
          button('Save anti-nuke', { kind: 'primary', icon: 'check', disabled: ctx.readOnly || st.busy, onclick: save })))),
    h('div', { style: S.stack },
      h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Counting now')),
        h('div', { class: 'group-body' },
          h('dl', { class: 'facts' },
            h('div', null, h('dt', null, 'Channel deletes'), h('dd', null, `${number(status.counts?.channel_delete ?? 0)} / ${number(draft.maxChannelDeletes ?? 0)}`)),
            h('div', null, h('dt', null, 'Role deletes'), h('dd', null, `${number(status.counts?.role_delete ?? 0)} / ${number(draft.maxRoleDeletes ?? 0)}`)),
            h('div', null, h('dt', null, 'Bans and kicks'), h('dd', null, `${number(status.counts?.member_ban ?? 0)} / ${number(draft.maxBans ?? 0)}`))))),
      h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Recent incidents')),
        h('div', { class: 'group-body' },
          incidents.length === 0
            ? h('p', { class: 'empty' }, 'No anti-nuke incidents recorded.')
            : h('div', null, incidents.map((entry) => h('div', { style: S.item },
              h('p', { style: { margin: '0' } }, h('strong', null, text(entry.action, 'alert')), ' · ', when(entry.at)),
              h('p', { style: S.muted }, text(entry.summary, 'No summary.')))))))));
}

function snapshotsTab(ctx, st, shield) {
  const snapshots = arr(shield.snapshots);
  const diff = st.diff;

  return h('div', { style: S.stack },
    h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Capture a snapshot'),
        h('p', { class: 'group-intro' }, 'Stores every role, category, channel and permission overwrite as plain JSON, so a later diff needs no cache.')),
      h('div', { class: 'group-body' },
        h('div', { style: S.row },
          h('input', {
            class: 'input', type: 'text', placeholder: 'Name this snapshot (optional)', maxlength: 80,
            value: st.snapshotName, oninput: (event) => { st.snapshotName = event.target.value; },
          }),
          button('Capture', {
            kind: 'primary', icon: 'plus', disabled: ctx.readOnly || st.busy,
            onclick: () => shieldAction(ctx, st,
              () => ctx.post('/v15/shield/snapshots', { name: st.snapshotName.trim() }).then(() => { st.snapshotName = ''; }),
              'Structure snapshot captured.'),
          })))),
    st.restorePlan && alert('info', 'activity', 'Restore preview ready.',
      h('p', { class: 'field-hint' },
        `${number(st.restorePlan.plan?.roles?.create?.length ?? 0)} roles to create, `,
        `${number(st.restorePlan.plan?.channels?.create?.length ?? 0)} channels to create, `,
        `${number(st.restorePlan.plan?.roles?.skipped?.length ?? 0) + number(st.restorePlan.plan?.channels?.skipped?.length ?? 0)} skipped.`),
      h('div', { class: 'action-row' }, button('Restore now', {
        kind: 'secondary', icon: 'rotate-ccw', disabled: ctx.readOnly || st.busy,
        onclick: () => shieldAction(ctx, st,
          () => ctx.post(`/v15/shield/snapshots/${st.restorePlan.snapshotId}/restore`, { dryRun: false, confirm: true })
            .then(() => { st.restorePlan = null; }),
          'Missing roles and channels restored.'),
      }))),
    diff && h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, `Diff against "${text(diff.name, 'snapshot')}"`),
        h('p', { class: 'group-intro' }, diff.hasChanges ? 'Anything created, renamed or changed since the capture is listed below.' : 'Nothing changed since this snapshot.')),
      h('div', { class: 'group-body' },
        h('dl', { class: 'facts' },
          h('div', null, h('dt', null, 'Missing roles'), h('dd', null, number(arr(diff.missingRoles).length))),
          h('div', null, h('dt', null, 'Changed roles'), h('dd', null, number(arr(diff.changedRoles).length))),
          h('div', null, h('dt', null, 'Missing channels'), h('dd', null, number(arr(diff.missingChannels).length))),
          h('div', null, h('dt', null, 'Changed channels'), h('dd', null, number(arr(diff.changedChannels).length)))),
        arr(diff.missingChannels).length > 0 && h('ul', { style: S.chips },
          arr(diff.missingChannels).map((channel) => h('li', { class: 'chip' }, text(channel.name, channel.id)))),
        h('div', { class: 'action-row' }, button('Close', { kind: 'ghost', small: true, onclick: () => { st.diff = null; ctx.refresh(); } })))),
    h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Saved snapshots'),
        h('p', { class: 'group-intro' }, 'A restore only creates what is missing and updates what changed. Nothing is deleted.')),
      h('div', { class: 'group-body' },
        snapshots.length === 0
          ? h('p', { class: 'empty' }, 'No snapshots yet.')
          : h('div', null, snapshots.map((snapshot) => h('div', { style: S.item },
            h('div', { style: S.between },
              h('div', null,
                h('p', { style: { margin: '0' } }, h('strong', null, text(snapshot.name, `Snapshot #${snapshot.id}`))),
                h('p', { style: S.muted },
                  `${number(snapshot.counts?.roles ?? 0)} roles · ${number(snapshot.counts?.categories ?? 0)} categories · `,
                  `${number(snapshot.counts?.channels ?? 0)} channels · captured `, when(snapshot.createdAt))),
              h('div', { style: S.row },
                button('Diff', {
                  kind: 'ghost', small: true, icon: 'history',
                  onclick: async () => {
                    try {
                      const result = await ctx.fetch(`/v15/shield/snapshots/${snapshot.id}/diff`);
                      st.diff = result.diff ?? null;
                      ctx.refresh();
                    } catch (error) {
                      ctx.toast(error.message, 'error');
                    }
                  },
                }),
                button('Preview restore', {
                  kind: 'secondary', small: true, icon: 'eye', disabled: ctx.readOnly || st.busy,
                  onclick: () => shieldAction(ctx, st,
                    () => ctx.post(`/v15/shield/snapshots/${snapshot.id}/restore`, { dryRun: true })
                      .then((result) => { st.restorePlan = result.result ?? null; })),
                }),
                button('Delete', {
                  kind: 'ghost', small: true, icon: 'trash-2', disabled: ctx.readOnly || st.busy,
                  onclick: () => shieldAction(ctx, st,
                    () => ctx.del(`/v15/shield/snapshots/${snapshot.id}`),
                    'Snapshot deleted.'),
                })))))))));
}

function protectionTab(ctx, st, protection) {
  const config = protection.rolePersist ?? {};
  const draft = (st.drafts.persist ??= { ...config, ignoredRoleIds: arr(config.ignoredRoleIds) });
  const persisted = arr(protection.persisted?.items);
  const lockdowns = arr(protection.lockdowns);
  const roles = roleList(ctx);

  const save = () => shieldAction(ctx, st,
    () => ctx.patch('/v15/protection', {
      enabled: Boolean(draft.enabled),
      restoreOnRejoin: draft.restoreOnRejoin !== false,
      maxAgeDays: clamp(int(draft.maxAgeDays), 0, 365),
      ignoredRoleIds: arr(draft.ignoredRoleIds),
    }),
    'Role persistence saved.');

  return h('div', { style: S.grid },
    h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Role persistence'),
        h('p', { class: 'group-intro' }, 'Saves the safe roles a member held, and gives them back when they return.')),
      h('div', { class: 'group-body' },
        h('label', { class: 'field' },
          h('div', { class: 'field-text' },
            h('span', { class: 'field-label' }, 'Remember roles'),
            h('p', { class: 'field-hint' }, 'Only roles the bot may hand out are stored.'),
          ),
          h('div', { class: 'field-control' }, h('input', {
            type: 'checkbox', role: 'switch', class: 'switch', checked: Boolean(draft.enabled), disabled: ctx.readOnly,
            onchange: (event) => { draft.enabled = event.target.checked; },
          }))),
        h('label', { class: 'field' },
          h('div', { class: 'field-text' },
            h('span', { class: 'field-label' }, 'Give them back on rejoin'),
            h('p', { class: 'field-hint' }, 'Restores the stored roles automatically when the member returns.'),
          ),
          h('div', { class: 'field-control' }, h('input', {
            type: 'checkbox', role: 'switch', class: 'switch', checked: draft.restoreOnRejoin !== false, disabled: ctx.readOnly,
            onchange: (event) => { draft.restoreOnRejoin = event.target.checked; },
          }))),
        numberInput('Keep for', 'Days a saved record stays usable. 0 keeps it forever.', draft.maxAgeDays,
          { min: 0, max: 365, unit: 'days', onChange: (value) => { draft.maxAgeDays = value; } }),
        idListEditor('Ignored roles', 'Roles that are never stored for this feature.', draft.ignoredRoleIds, roles, {
          disabled: ctx.readOnly, onChange: (ids) => { draft.ignoredRoleIds = ids; ctx.refresh(); },
        }),
        h('div', { class: 'action-row' },
          button('Save role persistence', { kind: 'primary', icon: 'check', disabled: ctx.readOnly || st.busy, onclick: save })))),
    h('div', { style: S.stack },
      h('section', { class: 'group' },
        h('header', { class: 'group-head' },
          h('h2', { class: 'group-title pixel' }, `Lockdowns (${lockdowns.length})`),
          h('p', { class: 'group-intro' }, 'Each locked channel keeps its exact @everyone overwrite, so unlocking puts back what was there.')),
        h('div', { class: 'group-body' },
          h('div', { class: 'action-row' },
            button('Lock the whole server', {
              kind: 'secondary', icon: 'lock', disabled: ctx.readOnly || st.busy,
              onclick: () => shieldAction(ctx, st, () => ctx.post('/v15/protection/lock', {}), 'Server locked.'),
            }),
            lockdowns.length > 0 && button('Unlock everything', {
              kind: 'primary', icon: 'lock-open', disabled: ctx.readOnly || st.busy,
              onclick: () => shieldAction(ctx, st, () => ctx.post('/v15/protection/unlock', {}), 'Previous permissions restored.'),
            })),
          lockdowns.length === 0
            ? h('p', { class: 'empty' }, 'No channel is locked.')
            : h('div', null, lockdowns.map((lockdown) => h('div', { style: S.item },
              h('div', { style: S.between },
                h('div', null,
                  h('p', { style: { margin: '0' } }, h('strong', null, `#${text(lockdown.channelName, lockdown.channelId)}`)),
                  h('p', { style: S.muted },
                    `${text(lockdown.mode, 'lock')} · started `, when(lockdown.startedAt),
                    lockdown.restorable ? '' : ' · saved by the raid shield')),
                button('Unlock', {
                  kind: 'ghost', small: true, icon: 'lock-open', disabled: ctx.readOnly || st.busy,
                  onclick: () => shieldAction(ctx, st,
                    () => ctx.post('/v15/protection/unlock', { channelId: lockdown.channelId }),
                    'Channel unlocked.'),
                }))))))),
      h('section', { class: 'group' },
        h('header', { class: 'group-head' },
          h('h2', { class: 'group-title pixel' }, `Saved members (${number(protection.persisted?.total ?? persisted.length)})`)),
        h('div', { class: 'group-body' },
          persisted.length === 0
            ? h('p', { class: 'empty' }, 'No roles saved yet.')
            : h('div', null, persisted.map((entry) => h('div', { style: S.item },
              h('div', { style: S.between },
                h('div', null,
                  h('p', { style: { margin: '0', ...S.mono } }, entry.userId),
                  h('p', { style: S.muted },
                    `${arr(entry.roleIds).length} roles · saved `, when(entry.updatedAt),
                    entry.expired ? ' · expired' : '')),
                button('Forget', {
                  kind: 'ghost', small: true, icon: 'trash-2', disabled: ctx.readOnly || st.busy,
                  onclick: () => shieldAction(ctx, st,
                    () => ctx.del(`/v15/protection/persisted/${entry.userId}`),
                    'Saved roles cleared.'),
                })))))))));
}

export const shieldPage = {
  key: 'shield',
  label: 'Melon Shield',
  icon: 'shield-alert',
  group: 'Safety',
  intro: 'Deterministic raid and anti-nuke guards, structure snapshots you can diff and restore, role persistence and exact lockdowns.',
  render(ctx) {
    const st = shieldState(ctx);
    if (!st.loaded && !st.loading && !st.error) refreshShield(ctx, st);

    const shield = st.shield ?? { config: { raid: {}, antinuke: {} }, status: {}, snapshots: [], incidents: [] };
    const protection = st.protection ?? { rolePersist: {}, persisted: { items: [] }, lockdowns: [] };
    const tab = SHIELD_TABS.some((entry) => entry.key === st.tab) ? st.tab : 'raid';

    const panels = {
      raid: () => raidTab(ctx, st, shield),
      antinuke: () => antinukeTab(ctx, st, shield),
      snapshots: () => snapshotsTab(ctx, st, shield),
      protection: () => protectionTab(ctx, st, protection),
    };

    const status = shield.status?.raid ?? {};
    const lockdown = status.lockdown ?? {};

    return h('div', { class: 'v15-shield' },
      st.error && alert('error', 'triangle-alert', st.error,
        h('div', { class: 'action-row' }, button('Try again', {
          kind: 'secondary', small: true, icon: 'refresh-cw',
          onclick: () => refreshShield(ctx, st),
        }))),
      lockdown.active && alert('warning', 'lock',
        `A lockdown is holding ${number(lockdown.channelCount ?? 0)} channels.`,
        lockdown.expiresAt ? h('p', { class: 'field-hint' }, 'It lifts ', when(lockdown.expiresAt), '.') : null),
      h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Melon Shield sections', style: S.tabs },
        SHIELD_TABS.map((entry) => h('button', {
          type: 'button', role: 'tab', class: 'tab', id: `shield-tab-${entry.key}`,
          'aria-selected': String(entry.key === tab),
          'aria-controls': `shield-panel-${entry.key}`,
          tabindex: entry.key === tab ? '0' : '-1',
          onclick: () => { st.tab = entry.key; ctx.refresh(); },
        }, entry.label))),
      h('div', { role: 'tabpanel', id: `shield-panel-${tab}`, 'aria-labelledby': `shield-tab-${tab}` },
        !st.loaded && st.loading ? h('p', { class: 'empty' }, 'Reading the shield state…') : panels[tab]()));
  },
};
