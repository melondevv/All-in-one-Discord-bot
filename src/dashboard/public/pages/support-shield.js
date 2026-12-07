// Unified Support Inbox and Melon Shield dashboard pages for the v1.5 platform API.
// Strict CSP: plain ES module, DOM built with h() from /ui.js, no HTML injection or inline styles.
import { ago, alert, button, channelOptions, clone, field, group, h, icon, number, roleOptions } from '/ui.js';

// ---- Shared helpers -------------------------------------------------------------------------

let seq = 0;
const uid = (part) => `sm-${part}-${++seq}`;
const rows = (value) => (Array.isArray(value) ? value : []);
const when = (ms) => (ms ? ago(ms) : '—');
const textOr = (value, fallback = '—') => (value === null || value === undefined || value === '' ? fallback : String(value));
const badge = (label, tone = 'muted') => h('span', { class: `badge badge-${tone}` }, label);
const empty = (iconName, text) => h('div', { class: 'empty' }, icon(iconName, 'icon'), h('p', null, text));
const loading = (text) => h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), text);
const memberId = (id) => (id ? h('span', { class: 'mono' }, String(id)) : '—');

function tabBar(prefix, items, current, onPick) {
  const go = (key) => { if (key !== current) onPick(key); };
  return h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Views' },
    items.map(([key, label, iconName]) => h('button', {
      type: 'button', role: 'tab', class: 'tab', id: `${prefix}-tab-${key}`,
      'aria-selected': String(current === key), tabindex: current === key ? '0' : '-1',
      onclick: () => go(key),
      onkeydown: (event) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const at = items.findIndex(([value]) => value === current);
        go(items[(at + step + items.length) % items.length][0]);
      },
    }, icon(iconName, 'icon icon-xs'), h('span', null, label))));
}

function pageFrame(prefix, tabs, st, ctx, reload, label) {
  const toolbar = h('div', { class: 'action-row' },
    tabBar(prefix, tabs, st.tab, (key) => { st.tab = key; ctx.refresh({ focus: `${prefix}-tab-${key}` }); }),
    button(st.loading ? 'Refreshing…' : 'Refresh', {
      kind: 'ghost', small: true, icon: st.loading ? 'loader-circle' : 'refresh-cw', disabled: st.loading,
      onclick: () => { st.loaded = false; reload(ctx, st); },
    }));
  if (!st.loaded && st.loading) return { toolbar, blocked: h('div', null, toolbar, loading(`Loading ${label}…`)) };
  if (st.error && !st.data) {
    return {
      toolbar,
      blocked: h('div', null, toolbar, alert('error', 'triangle-alert', st.error),
        h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => reload(ctx, st) }))),
    };
  }
  return { toolbar, blocked: null };
}

function dataTable(headers, bodyRows) {
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, headers.map((label) => h('th', { scope: 'col' }, label)))),
    h('tbody', null, bodyRows.map((cells) => h('tr', null, cells.map((cell) => h('td', null, cell)))))));
}

function factsByName(entries) {
  return h('dl', { class: 'facts' }, entries.map(([label, value]) => h('div', null,
    h('dt', null, label), h('dd', null, typeof value === 'number' ? number(value) : value))));
}

function textBox(label, value, oninput, { hint, max = 200, placeholder, type = 'text' } = {}) {
  const id = uid('text');
  return field({ id, label, hint, control: h('input', { class: 'input', id, type, maxlength: max, placeholder, value: value ?? '', oninput: (event) => oninput(event.target.value) }) });
}

function numberBox(label, value, oninput, { hint, min = 0, max = 1000 } = {}) {
  const id = uid('number');
  return field({ id, label, hint, control: h('input', {
    class: 'input input-number mono', id, type: 'number', min, max, step: 1, inputmode: 'numeric', value: value ?? 0,
    oninput: (event) => oninput(Number.isNaN(event.target.valueAsNumber) ? min : event.target.valueAsNumber),
  }) });
}

function toggleBox(label, checked, onchange, hint) {
  const id = uid('toggle');
  return field({ id, label, hint, control: h('input', {
    type: 'checkbox', role: 'switch', class: 'switch', id, checked: Boolean(checked),
    onchange: (event) => onchange(event.target.checked),
  }) });
}

function optionNodes(options) {
  return options.map((option) => (option.group
    ? h('optgroup', { label: option.group }, option.options.map((item) => h('option', { value: item.value }, item.label)))
    : h('option', { value: option.value }, option.label)));
}

function selectBox(label, value, options, onchange, { hint, none } = {}) {
  const id = uid('select');
  const node = h('select', { class: 'select', id, onchange: (event) => onchange(event.target.value || null) },
    none !== undefined && h('option', { value: '' }, none), optionNodes(options));
  node.value = value ?? '';
  return field({ id, label, hint, control: node });
}

function rolesBox(ctx, label, selected, onchange, hint) {
  const id = uid('roles');
  const chosen = new Set(rows(selected));
  const options = roleOptions(ctx.data).map((option) => {
    const node = h('option', { value: option.value }, option.label);
    node.selected = chosen.has(option.value);
    return node;
  });
  return field({ id, label, hint, control: h('select', {
    class: 'select', id, multiple: true, size: Math.min(6, Math.max(3, options.length)),
    onchange: (event) => onchange([...event.target.selectedOptions].map((option) => option.value)),
  }, options) });
}

function discordChannel(ctx, channelId) {
  if (!channelId) return '—';
  const href = `https://discord.com/channels/${ctx.data.guild.id}/${channelId}`;
  return h('a', { class: 'more-link', href, target: '_blank', rel: 'noopener noreferrer' }, `#${ctx.channel(channelId) ?? channelId}`);
}

const STATUS_TONE = {
  open: 'warning', claimed: 'info', resolved: 'success', dismissed: 'muted', closed: 'muted',
  pending: 'warning', info_requested: 'info', approved: 'success', denied: 'error',
};
const statusBadge = (status) => badge(textOr(status, 'unknown').replaceAll('_', ' '), STATUS_TONE[status] ?? 'muted');

// ---- Support Inbox --------------------------------------------------------------------------

const INBOX_TABS = [
  ['open', 'All Open', 'message-square'],
  ['tickets', 'Tickets', 'ticket'],
  ['modmail', 'Modmail', 'messages-square'],
  ['reports', 'Member Reports', 'triangle-alert'],
  ['appeals', 'Ban Appeals', 'gavel'],
  ['settings', 'Settings', 'settings'],
];

function inboxState(ctx) {
  return (ctx.ui.supportInbox ??= {
    loaded: false, loading: false, error: null, data: null, drafts: null, tab: 'open', busy: null,
    snippetName: '', snippetBody: '',
  });
}

async function loadInbox(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  ctx.refresh();
  try {
    st.data = await ctx.fetch('/v15/inbox');
    st.drafts = clone(st.data.configs ?? {});
    st.loaded = true;
  } catch (error) {
    st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

async function runInbox(ctx, st, key, action, message) {
  if (st.busy) return;
  st.busy = key;
  ctx.refresh();
  try {
    await action();
    await loadInbox(ctx, st);
    if (message) ctx.toast(message, 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

function inboxOpen(ctx, data) {
  const tickets = rows(data.tickets);
  const threads = rows(data.modmail);
  const reports = rows(data.reports?.reports);
  const appeals = rows(data.appeals);
  const openReports = reports.filter((item) => item.status === 'open' || item.status === 'claimed');
  const openAppeals = appeals.filter((item) => item.status === 'pending' || item.status === 'info_requested');
  const recent = [
    ...tickets.map((item) => ['Ticket', item.category_name || 'Support ticket', item.user_id, item.claimed_by ? 'claimed' : 'open', item.created_at]),
    ...threads.filter((item) => item.status === 'open').map((item) => ['Modmail', item.subject || `Conversation #${item.id}`, item.userId, item.status, item.lastMessageAt ?? item.updatedAt]),
    ...openReports.map((item) => ['Report', item.reason, item.reporterId, item.status, item.createdAt]),
    ...openAppeals.map((item) => ['Appeal', item.form?.reason || `Appeal #${item.id}`, item.userId, item.status, item.createdAt]),
  ].sort((a, b) => (b[4] ?? 0) - (a[4] ?? 0)).slice(0, 12);

  return [
    factsByName([
      ['Open tickets', tickets.length],
      ['Open modmail', threads.filter((item) => item.status === 'open').length],
      ['Open reports', openReports.length],
      ['Pending appeals', openAppeals.length],
    ]),
    recent.length
      ? dataTable(['Type', 'Subject', 'From', 'Status', 'When'], recent.map(([kind, subject, who, status, at]) => [
        badge(kind, 'muted'), textOr(subject), memberId(who), statusBadge(status), when(at),
      ]))
      : empty('check', 'Nothing is waiting for an answer. New tickets, modmail, reports and appeals show up here.'),
  ];
}

function inboxTickets(ctx, data) {
  const tickets = rows(data.tickets);
  if (!tickets.length) return empty('ticket', 'No open tickets. Tickets opened from a panel appear here.');
  return dataTable(['Channel', 'Category', 'Opened by', 'Status', 'Created'], tickets.map((ticket) => [
    discordChannel(ctx, ticket.channel_id), textOr(ticket.category_name, 'No category'), memberId(ticket.user_id),
    statusBadge(ticket.claimed_by ? 'claimed' : 'open'), when(ticket.created_at),
  ]));
}

function snippetsPanel(ctx, st, data) {
  const snippets = rows(data.snippets);
  const busy = ctx.readOnly || Boolean(st.busy);
  return group('Saved replies', 'Staff paste these into a modmail thread with one command.',
    snippets.length
      ? dataTable(['Name', 'Text', 'Uses', ''], snippets.map((snippet) => [
        h('span', { class: 'mono' }, snippet.name), h('span', { class: 'muted' }, snippet.content), number(snippet.uses ?? 0),
        button('Delete', {
          kind: 'ghost', small: true, icon: 'trash-2', disabled: busy,
          onclick: () => {
            if (!confirm(`Delete the saved reply “${snippet.name}”?`)) return;
            runInbox(ctx, st, `snippet-${snippet.name}`, () => ctx.del(`/v15/modmail/snippets/${encodeURIComponent(snippet.name)}`), 'Saved reply deleted.');
          },
        }),
      ]))
      : h('p', { class: 'field-hint' }, 'No saved replies yet.'),
    textBox('Reply name', st.snippetName, (value) => { st.snippetName = value; }, { max: 40 }),
    textBox('Reply text', st.snippetBody, (value) => { st.snippetBody = value; }, { max: 1800 }),
    h('div', { class: 'action-row' }, button('Save reply', {
      kind: 'secondary', icon: 'plus', disabled: busy,
      onclick: () => runInbox(ctx, st, 'snippet', async () => {
        await ctx.post('/v15/modmail/snippets', { name: st.snippetName.trim(), content: st.snippetBody.trim() });
        st.snippetName = '';
        st.snippetBody = '';
      }, 'Saved reply added.'),
    })));
}

function blocksPanel(ctx, st, data) {
  const blocks = rows(data.modmailBlocks);
  return group('Blocked members', 'Blocked members cannot start a modmail conversation.',
    blocks.length
      ? dataTable(['Member', 'Reason', 'Blocked', ''], blocks.map((block) => [
        memberId(block.userId), textOr(block.reason, 'No reason'), when(block.createdAt),
        button('Unblock', {
          kind: 'ghost', small: true, icon: 'lock-open', disabled: ctx.readOnly || Boolean(st.busy),
          onclick: () => runInbox(ctx, st, `unblock-${block.userId}`, () => ctx.del(`/v15/modmail/blocks/${block.userId}`), 'Member unblocked.'),
        }),
      ]))
      : h('p', { class: 'field-hint' }, 'Nobody is blocked from modmail.'));
}

function inboxModmail(ctx, st, data) {
  const threads = rows(data.modmail);
  const close = (thread) => {
    if (!confirm(`Close modmail thread #${thread.id}? The member can open a new one later.`)) return;
    runInbox(ctx, st, `thread-${thread.id}`, () => ctx.post(`/v15/modmail/${thread.id}/close`, { reason: 'Closed from the dashboard' }), 'Thread closed.');
  };
  const threadTable = threads.length
    ? dataTable(['Thread', 'Member', 'Status', 'Messages', 'Last activity', ''], threads.map((thread) => [
      textOr(thread.subject, `Conversation #${thread.id}`), memberId(thread.userId), statusBadge(thread.status),
      number(thread.messageCount ?? 0), when(thread.lastMessageAt ?? thread.updatedAt),
      thread.status === 'open'
        ? button('Close', { kind: 'ghost', small: true, icon: 'x', disabled: ctx.readOnly || Boolean(st.busy), onclick: () => close(thread) })
        : '—',
    ]))
    : empty('messages-square', 'No modmail conversations yet.');
  return [
    group('Conversations', 'Direct messages from members, each with its own transcript.', threadTable),
    snippetsPanel(ctx, st, data),
    blocksPanel(ctx, st, data),
  ];
}

function inboxReports(ctx, st, data) {
  const reports = rows(data.reports?.reports);
  const stats = data.reportStats ?? {};
  const facts = factsByName([
    ['Total reports', stats.total ?? reports.length], ['Open', stats.openCount ?? 0],
    ['Resolved', stats.byStatus?.resolved ?? 0], ['Dismissed', stats.byStatus?.dismissed ?? 0],
  ]);
  if (!reports.length) return [facts, empty('triangle-alert', 'No member reports yet. Reports filed with /report appear here.')];

  const update = (report, status) => runInbox(ctx, st, `report-${report.id}`,
    () => ctx.post(`/v15/reports/${report.id}/status`, { status, note: `Marked ${status} from the dashboard` }),
    `Report #${report.id} marked ${status}.`);
  const actions = (report) => {
    if (report.status === 'resolved' || report.status === 'dismissed') return '—';
    const busy = ctx.readOnly || Boolean(st.busy);
    return h('div', { class: 'action-row' },
      report.status === 'open' && button('Claim', { kind: 'secondary', small: true, disabled: busy, onclick: () => update(report, 'claimed') }),
      button('Resolve', { kind: 'secondary', small: true, icon: 'check', disabled: busy, onclick: () => update(report, 'resolved') }),
      button('Dismiss', { kind: 'ghost', small: true, icon: 'x', disabled: busy, onclick: () => update(report, 'dismissed') }));
  };

  return [facts, dataTable(['Report', 'Target', 'Reporter', 'Status', 'When', ''], reports.map((report) => [
    textOr(report.reason, `Report #${report.id}`), textOr(report.targetTag, report.targetId),
    textOr(report.reporterTag, report.reporterId), statusBadge(report.status), when(report.createdAt), actions(report),
  ]))];
}

function inboxAppeals(ctx, st, data) {
  const appeals = rows(data.appeals);
  if (!appeals.length) return empty('gavel', 'No ban appeals yet. Appeals sent through the public form appear here.');
  const review = (appeal, decision) => {
    if (decision === 'approved' && !confirm(`Approve appeal #${appeal.id} and unban the member?`)) return;
    runInbox(ctx, st, `appeal-${appeal.id}`,
      () => ctx.post(`/v15/appeals/${appeal.id}/review`, { decision, reason: '', unban: decision === 'approved' }),
      `Appeal #${appeal.id} ${decision.replaceAll('_', ' ')}.`);
  };
  const actions = (appeal) => {
    if (appeal.status === 'approved' || appeal.status === 'denied') return '—';
    const busy = ctx.readOnly || Boolean(st.busy);
    return h('div', { class: 'action-row' },
      button('Approve', { kind: 'secondary', small: true, icon: 'check', disabled: busy, onclick: () => review(appeal, 'approved') }),
      button('Deny', { kind: 'ghost', small: true, icon: 'x', disabled: busy, onclick: () => review(appeal, 'denied') }),
      appeal.status === 'pending' && button('Ask for info', { kind: 'ghost', small: true, icon: 'circle-help', disabled: busy, onclick: () => review(appeal, 'info_requested') }));
  };
  return dataTable(['Appeal', 'Member', 'Case', 'Status', 'Reason', 'When', ''], appeals.map((appeal) => [
    h('span', { class: 'mono' }, `#${appeal.id}`), textOr(appeal.form?.userTag, appeal.userId),
    appeal.caseId ? h('span', { class: 'mono' }, `#${appeal.caseId}`) : '—', statusBadge(appeal.status),
    textOr(appeal.form?.reason, 'No reason given'), when(appeal.createdAt), actions(appeal),
  ]));
}

function inboxSettings(ctx, st, data) {
  const drafts = st.drafts ?? clone(data.configs ?? {});
  const config = (key) => (drafts[key] ??= {});
  const channels = channelOptions(ctx.data);
  const busy = ctx.readOnly || Boolean(st.busy);
  const modmail = config('modmail');
  const reports = config('reports');
  const appeals = config('appeals');
  const save = (key, path) => runInbox(ctx, st, `config-${key}`, () => ctx.put(path, drafts[key]), 'Settings saved.');
  const saveRow = (label, onclick) => h('div', { class: 'action-row' }, button(label, { kind: 'secondary', icon: 'check', disabled: busy, onclick }));

  return [
    group('Modmail', 'Members DM the bot to reach staff privately.',
      toggleBox('Modmail on', modmail.enabled, (value) => { modmail.enabled = value; }),
      selectBox('Inbox channel', modmail.inboxChannelId, channels, (value) => { modmail.inboxChannelId = value; }, { none: 'Not set' }),
      selectBox('Log channel', modmail.logChannelId, channels, (value) => { modmail.logChannelId = value; }, { none: 'Use the inbox channel' }),
      toggleBox('Anonymous replies', modmail.anonymousReplies, (value) => { modmail.anonymousReplies = value; }, 'Staff replies do not show the staff name.'),
      numberBox('Auto-close after', modmail.autoCloseHours, (value) => { modmail.autoCloseHours = value; }, { hint: 'Hours of silence. 0 keeps it open.', min: 0, max: 720 }),
      saveRow('Save modmail settings', () => save('modmail', '/v15/modmail/config'))),
    group('Member reports', 'Members report a message or a member from a context menu.',
      toggleBox('Reports on', reports.enabled, (value) => { reports.enabled = value; }),
      selectBox('Report channel', reports.channelId, channels, (value) => { reports.channelId = value; }, { none: 'Not set' }),
      toggleBox('Allow reporting yourself', reports.allowSelfReport, (value) => { reports.allowSelfReport = value; }),
      toggleBox('Hide the reporter name', reports.anonymousReporter, (value) => { reports.anonymousReporter = value; }),
      toggleBox('DM the reporter when resolved', reports.dmReporterOnResolve, (value) => { reports.dmReporterOnResolve = value; }),
      numberBox('Cooldown between reports', reports.cooldownSec, (value) => { reports.cooldownSec = value; }, { hint: 'Seconds. 0 removes the cooldown.', min: 0, max: 86_400 }),
      saveRow('Save report settings', () => save('reports', '/v15/reports/config'))),
    group('Ban appeals', 'A public form banned members use to ask for another look.',
      toggleBox('Appeals open', appeals.enabled, (value) => { appeals.enabled = value; }),
      selectBox('Review channel', appeals.reviewChannelId, channels, (value) => { appeals.reviewChannelId = value; }, { none: 'Not set' }),
      numberBox('Wait before appealing again', appeals.cooldownDays, (value) => { appeals.cooldownDays = value; }, { hint: 'Days after a denied appeal.', min: 0, max: 365 }),
      toggleBox('Allow appeals from unbanned members', appeals.allowUnbanned, (value) => { appeals.allowUnbanned = value; }),
      toggleBox('DM the decision', appeals.dmOnDecision, (value) => { appeals.dmOnDecision = value; }),
      textBox('Public invite link', appeals.inviteUrl, (value) => { appeals.inviteUrl = value; }, { hint: 'Shown to banned members after approval.', max: 200, placeholder: 'https://discord.gg/…' }),
      saveRow('Save appeal settings', () => save('appeals', '/v15/appeals/config'))),
  ];
}

export const supportInboxPage = {
  key: 'inbox',
  label: 'Support Inbox',
  icon: 'message-square',
  group: 'Community',
  intro: 'One queue for tickets, modmail, member reports and ban appeals.',
  render(ctx) {
    const st = inboxState(ctx);
    if (!st.loaded && !st.loading && !st.error) loadInbox(ctx, st);
    const { toolbar, blocked } = pageFrame('inbox', INBOX_TABS, st, ctx, loadInbox, 'the support inbox');
    if (blocked) return blocked;

    const data = st.data ?? {};
    let body;
    if (st.tab === 'tickets') body = inboxTickets(ctx, data);
    else if (st.tab === 'modmail') body = inboxModmail(ctx, st, data);
    else if (st.tab === 'reports') body = inboxReports(ctx, st, data);
    else if (st.tab === 'appeals') body = inboxAppeals(ctx, st, data);
    else if (st.tab === 'settings') body = inboxSettings(ctx, st, data);
    else body = inboxOpen(ctx, data);

    return h('div', { class: 'inbox-page' }, toolbar, st.error && alert('error', 'triangle-alert', st.error), body);
  },
};

// ---- Melon Shield ---------------------------------------------------------------------------

const SHIELD_TABS = [
  ['raid', 'Raid Shield', 'shield-alert'],
  ['antinuke', 'Anti-Nuke', 'shield-check'],
  ['snapshots', 'Structure Snapshots', 'history'],
  ['protection', 'Role Persistence & Lockdowns', 'users'],
];
const RAID_ACTIONS = [
  { value: 'alert', label: 'Alert staff' },
  { value: 'slowmode', label: 'Slowmode the channels' },
  { value: 'kick_new', label: 'Kick the new joins' },
  { value: 'lockdown', label: 'Lock the channels' },
];
const ANTINUKE_ACTIONS = [
  { value: 'alert', label: 'Alert staff' },
  { value: 'strip_roles', label: 'Strip the actor roles' },
];

function shieldState(ctx) {
  return (ctx.ui.shieldPage ??= {
    loaded: false, loading: false, error: null, data: null, drafts: null, tab: 'raid', busy: null,
    snapshotName: '', diff: null, restore: null, lockReason: '',
  });
}

async function loadShield(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  ctx.refresh();
  try {
    st.data = await ctx.fetch('/v15/shield/status');
    st.drafts = {
      raid: clone(st.data.config?.raid ?? {}),
      antinuke: clone(st.data.config?.antinuke ?? {}),
      rolePersist: clone(st.data.rolePersist ?? {}),
    };
    st.loaded = true;
  } catch (error) {
    st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

async function runShield(ctx, st, key, action, message) {
  if (st.busy) return;
  st.busy = key;
  ctx.refresh();
  try {
    await action();
    await loadShield(ctx, st);
    if (message) ctx.toast(message, 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

function incidentPanel(title, entries) {
  const list = rows(entries).slice(0, 10);
  return group(title, null, list.length
    ? dataTable(['When', 'Action', 'Summary'], list.map((entry) => [when(entry.at), badge(entry.action, 'warning'), textOr(entry.summary)]))
    : h('p', { class: 'field-hint' }, 'No incidents recorded.'));
}

function raidView(ctx, st, data) {
  const config = st.drafts.raid;
  const status = data.status?.raid ?? {};
  const channels = channelOptions(ctx.data);
  const busy = ctx.readOnly || Boolean(st.busy);
  return [
    factsByName([
      ['Joins in window', status.joinsInWindow ?? 0], ['New accounts', status.newAccountsInWindow ?? 0],
      ['Lockdown', status.lockdown?.active ? 'Active' : 'Off'], ['Incidents (24h)', data.status?.incidents?.last24h ?? 0],
    ]),
    group('Raid Shield', 'Watches joins and acts when too many arrive at once.',
      toggleBox('Raid Shield on', config.enabled, (value) => { config.enabled = value; }),
      numberBox('Joins before it acts', config.joinThreshold, (value) => { config.joinThreshold = value; }, { min: 2, max: 200 }),
      numberBox('Counting window', config.windowSec, (value) => { config.windowSec = value; }, { hint: 'Seconds.', min: 3, max: 600 }),
      numberBox('Minimum account age', config.minAccountAgeHours, (value) => { config.minAccountAgeHours = value; }, { hint: 'Hours. 0 counts every account.', min: 0, max: 720 }),
      selectBox('Action', config.action, RAID_ACTIONS, (value) => { config.action = value; }),
      selectBox('Log channel', config.logChannelId, channels, (value) => { config.logChannelId = value; }, { none: 'Use the server log' }),
      numberBox('Lift the action after', config.autoLiftMinutes, (value) => { config.autoLiftMinutes = value; }, { hint: 'Minutes.', min: 1, max: 1_440 }),
      h('div', { class: 'action-row' }, button('Save Raid Shield', {
        kind: 'secondary', icon: 'check', disabled: busy,
        onclick: () => runShield(ctx, st, 'save-raid', () => ctx.put('/v15/shield/config', { raid: st.drafts.raid }), 'Raid Shield saved.'),
      }))),
    incidentPanel('Recent raid incidents', rows(data.incidents).filter((entry) => entry.type === 'raid')),
  ];
}

function antinukeView(ctx, st, data) {
  const config = st.drafts.antinuke;
  const counts = data.status?.antinuke?.counts ?? {};
  const channels = channelOptions(ctx.data);
  const busy = ctx.readOnly || Boolean(st.busy);
  return [
    factsByName([
      ['Channel deletes', counts.channel_delete ?? 0], ['Role deletes', counts.role_delete ?? 0],
      ['Bans', counts.member_ban ?? 0], ['Kicks', counts.member_kick ?? 0],
    ]),
    group('Anti-Nuke', 'Watches a single member deleting channels, roles or members in a burst.',
      toggleBox('Anti-Nuke on', config.enabled, (value) => { config.enabled = value; }),
      numberBox('Channel deletes allowed', config.maxChannelDeletes, (value) => { config.maxChannelDeletes = value; }, { min: 1, max: 50 }),
      numberBox('Role deletes allowed', config.maxRoleDeletes, (value) => { config.maxRoleDeletes = value; }, { min: 1, max: 50 }),
      numberBox('Bans allowed', config.maxBans, (value) => { config.maxBans = value; }, { min: 1, max: 50 }),
      numberBox('Counting window', config.windowSec, (value) => { config.windowSec = value; }, { hint: 'Seconds.', min: 5, max: 600 }),
      selectBox('Action', config.action, ANTINUKE_ACTIONS, (value) => { config.action = value; }),
      rolesBox(ctx, 'Trusted roles', config.trustedRoleIds, (value) => { config.trustedRoleIds = value; }, 'Members with these roles are never treated as a nuke.'),
      selectBox('Log channel', config.logChannelId, channels, (value) => { config.logChannelId = value; }, { none: 'Use the server log' }),
      h('div', { class: 'action-row' }, button('Save Anti-Nuke', {
        kind: 'secondary', icon: 'check', disabled: busy,
        onclick: () => runShield(ctx, st, 'save-antinuke', () => ctx.put('/v15/shield/config', { antinuke: st.drafts.antinuke }), 'Anti-Nuke saved.'),
      }))),
    incidentPanel('Recent anti-nuke incidents', rows(data.incidents).filter((entry) => entry.type === 'antinuke')),
  ];
}

function diffPanel(diff) {
  if (!diff) return null;
  const line = (label, entries, describe) => (entries.length
    ? h('div', { class: 'field field-stacked' }, h('p', { class: 'field-label' }, `${label} (${entries.length})`),
      entries.slice(0, 10).map((entry) => h('p', { class: 'field-hint' }, describe(entry))))
    : null);
  return group(`Differences · ${textOr(diff.name, `Snapshot #${diff.snapshotId}`)}`, 'The server now compared with the saved snapshot.',
    diff.hasChanges
      ? alert('warn', 'triangle-alert', 'The server no longer matches this snapshot.')
      : alert('success', 'shield-check', 'No differences found. The server matches this snapshot.'),
    line('Missing roles', rows(diff.missingRoles), (entry) => textOr(entry.name)),
    line('Changed roles', rows(diff.changedRoles), (entry) => `${textOr(entry.name)} · ${rows(entry.changes).map((change) => change.field).join(', ') || 'changed'}`),
    line('Missing channels', rows(diff.missingChannels), (entry) => `${textOr(entry.typeName, 'Channel')} · ${textOr(entry.name)}`),
    line('Changed channels', rows(diff.changedChannels), (entry) => `${textOr(entry.name)} · ${rows(entry.changes).map((change) => change.field).join(', ') || 'changed'}`),
    line('Extra channels', rows(diff.extraChannels), (entry) => `${textOr(entry.typeName, 'Channel')} · ${textOr(entry.name)}`));
}

function restorePanel(result) {
  if (!result) return null;
  const summary = result.summary ?? {};
  const applied = result.applied ?? {};
  const failures = rows(applied.failures);
  return group(result.dryRun ? 'Dry run result' : 'Restore result', `${textOr(result.name, 'Snapshot')} · ${result.dryRun ? 'nothing was changed' : 'changes were applied'}`,
    factsByName([
      ['Roles to create', summary.rolesToCreate ?? 0], ['Roles to update', summary.rolesToUpdate ?? 0],
      ['Channels to create', (summary.categoriesToCreate ?? 0) + (summary.channelsToCreate ?? 0)],
      ['Channels to update', summary.channelsToUpdate ?? 0], ['Skipped', summary.skipped ?? 0],
    ]),
    result.dryRun
      ? alert('info', 'info', 'This was a dry run. Nothing in the server was changed.')
      : factsByName([
        ['Roles created', rows(applied.createdRoles).length], ['Roles updated', rows(applied.updatedRoles).length],
        ['Channels created', rows(applied.createdChannels).length], ['Channels updated', rows(applied.updatedChannels).length],
      ]),
    failures.length
      ? alert('error', 'triangle-alert', failures.map((failure) => h('p', { class: 'field-hint' }, `${textOr(failure.name, 'Item')}: ${textOr(failure.error, 'Unknown error')}`)))
      : null);
}

function snapshotsView(ctx, st, data) {
  const snapshots = rows(data.snapshots);
  const busy = ctx.readOnly || Boolean(st.busy);

  const showDiff = async (snapshot) => {
    if (st.busy) return;
    st.busy = `diff-${snapshot.id}`;
    ctx.refresh();
    try {
      st.diff = (await ctx.fetch(`/v15/shield/snapshots/${snapshot.id}/diff`)).diff;
      st.restore = null;
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.busy = null;
      ctx.refresh();
    }
  };

  const restore = (snapshot, dryRun) => {
    if (!dryRun && !confirm(`Restore “${snapshot.name}”? Missing roles and channels are recreated and changed ones updated. Nothing is deleted.`)) return;
    runShield(ctx, st, `restore-${snapshot.id}`, async () => {
      st.restore = (await ctx.post(`/v15/shield/snapshots/${snapshot.id}/restore`, { dryRun })).result;
      st.diff = null;
    }, dryRun ? 'Dry run ready. Nothing was changed.' : 'Structure restored.');
  };

  const remove = (snapshot) => {
    if (!confirm(`Delete snapshot “${snapshot.name}”? This cannot be undone.`)) return;
    runShield(ctx, st, `delete-${snapshot.id}`, async () => {
      await ctx.del(`/v15/shield/snapshots/${snapshot.id}`);
      if (String(st.diff?.snapshotId) === String(snapshot.id)) st.diff = null;
      if (String(st.restore?.snapshotId) === String(snapshot.id)) st.restore = null;
    }, 'Snapshot deleted.');
  };

  return [
    group('Capture a snapshot', 'Saves role and channel names, positions and permissions as a restorable copy.',
      textBox('Snapshot name', st.snapshotName, (value) => { st.snapshotName = value; }, { max: 80, placeholder: 'Before the rebuild' }),
      h('div', { class: 'action-row' }, button('Capture snapshot', {
        kind: 'primary', icon: 'plus', disabled: busy,
        onclick: () => runShield(ctx, st, 'capture', async () => {
          await ctx.post('/v15/shield/snapshots', { name: st.snapshotName.trim() || undefined });
          st.snapshotName = '';
          st.diff = null;
          st.restore = null;
        }, 'Snapshot captured.'),
      }))),
    snapshots.length
      ? group('Snapshots', 'Diff compares the saved copy with the server now. Restore only creates and updates; it never deletes.',
        dataTable(['Snapshot', 'Roles', 'Channels', 'Captured', ''], snapshots.map((snapshot) => [
          textOr(snapshot.name, `Snapshot #${snapshot.id}`), number(snapshot.counts?.roles ?? 0),
          number((snapshot.counts?.categories ?? 0) + (snapshot.counts?.channels ?? 0)), when(snapshot.createdAt),
          h('div', { class: 'action-row' },
            button('Diff', { kind: 'secondary', small: true, icon: 'search', disabled: Boolean(st.busy), onclick: () => showDiff(snapshot) }),
            button('Dry run', { kind: 'ghost', small: true, icon: 'play', disabled: busy, onclick: () => restore(snapshot, true) }),
            button('Restore', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: busy, onclick: () => restore(snapshot, false) }),
            button('', { kind: 'ghost', small: true, icon: 'trash-2', aria: `Delete snapshot ${snapshot.name}`, disabled: busy, onclick: () => remove(snapshot) })),
        ])))
      : empty('history', 'No snapshots yet. Capture one before a big change.'),
    diffPanel(st.diff),
    restorePanel(st.restore),
  ];
}

function protectionView(ctx, st, data) {
  const config = st.drafts.rolePersist;
  const lockdowns = rows(data.lockdowns);
  const busy = ctx.readOnly || Boolean(st.busy);
  const lock = () => {
    if (!confirm('Lock the server? @everyone loses Send Messages and similar permissions in every visible channel. The exact overwrites are saved and can be restored.')) return;
    runShield(ctx, st, 'lock', () => ctx.post('/v15/protection/lockdowns/lock', { reason: st.lockReason.trim() || 'Dashboard lockdown' }), 'Server locked.');
  };
  const unlock = (channelId) => runShield(ctx, st, `unlock-${channelId ?? 'all'}`,
    () => ctx.post('/v15/protection/lockdowns/unlock', channelId ? { channelId } : {}),
    channelId ? 'Channel unlocked.' : 'All lockdowns lifted.');

  return [
    factsByName([
      ['Persisted members', data.persistedCount ?? 0], ['Role persistence', data.rolePersist?.enabled ? 'On' : 'Off'],
      ['Active lockdowns', lockdowns.length],
    ]),
    group('Role persistence', 'Stores a member roles when they leave, so the same roles come back on rejoin.',
      toggleBox('Role persistence on', config.enabled, (value) => { config.enabled = value; }),
      toggleBox('Restore roles on rejoin', config.restoreOnRejoin, (value) => { config.restoreOnRejoin = value; }),
      numberBox('Keep saved roles for', config.maxAgeDays, (value) => { config.maxAgeDays = value; }, { hint: 'Days. 0 keeps them forever.', min: 0, max: 365 }),
      rolesBox(ctx, 'Ignored roles', config.ignoredRoleIds, (value) => { config.ignoredRoleIds = value; }, 'These roles are never saved or restored.'),
      h('div', { class: 'action-row' }, button('Save role persistence', {
        kind: 'secondary', icon: 'check', disabled: busy,
        onclick: () => runShield(ctx, st, 'save-rolepersist', () => ctx.put('/v15/protection/role-persist', st.drafts.rolePersist), 'Role persistence saved.'),
      }))),
    group('Active lockdowns', 'Exact @everyone overwrites are saved before a channel is locked, so unlocking puts them back.',
      lockdowns.length
        ? dataTable(['Channel', 'Mode', 'Reason', 'Started', ''], lockdowns.map((item) => [
          item.channelName ? `#${item.channelName}` : h('span', { class: 'mono' }, textOr(item.channelId)),
          badge(textOr(item.mode, 'lock'), item.restorable ? 'warning' : 'info'), textOr(item.reason, 'No reason'),
          when(item.startedAt),
          button('Unlock', { kind: 'ghost', small: true, icon: 'lock-open', disabled: busy, onclick: () => unlock(item.channelId) }),
        ]))
        : h('p', { class: 'field-hint' }, 'No active lockdowns.'),
      textBox('Lockdown reason', st.lockReason, (value) => { st.lockReason = value; }, { max: 300, placeholder: 'Why is the server locking?' }),
      h('div', { class: 'action-row' },
        button('Lock the server', { kind: 'secondary', icon: 'lock', disabled: busy, onclick: lock }),
        lockdowns.length > 0 && button('Unlock everything', { kind: 'primary', icon: 'lock-open', disabled: busy, onclick: () => unlock(null) }))),
  ];
}

export const shieldPage = {
  key: 'shield',
  label: 'Melon Shield',
  icon: 'shield-alert',
  group: 'Safety',
  intro: 'Raid detection, anti-nuke limits, restorable structure snapshots, role persistence and lockdowns.',
  render(ctx) {
    const st = shieldState(ctx);
    if (!st.loaded && !st.loading && !st.error) loadShield(ctx, st);
    const { toolbar, blocked } = pageFrame('shield', SHIELD_TABS, st, ctx, loadShield, 'Melon Shield');
    if (blocked) return blocked;

    const data = st.data ?? {};
    let body;
    if (st.tab === 'antinuke') body = antinukeView(ctx, st, data);
    else if (st.tab === 'snapshots') body = snapshotsView(ctx, st, data);
    else if (st.tab === 'protection') body = protectionView(ctx, st, data);
    else body = raidView(ctx, st, data);

    return h('div', null, toolbar, st.error && alert('error', 'triangle-alert', st.error), body);
  },
};
