// Staff Accountability and Role Permissions pages.
//
// Everything shown here is deterministic: counts come from stored rows, thresholds come from the
// saved rule set, and nothing is scored, predicted or judged. A metric the server does not report
// is printed as "Unavailable" rather than guessed.
//
// Strict CSP: this is a plain ES module, the DOM is built with h() from /ui.js, and dynamic styles go
// through CSSOM (style: { ... }) — strictly DOM nodes and safe style objects only.
//
// API used (all guild-scoped, prefixed by the dashboard context):
//   GET  /accountability/actions?range&from&to&staffId&action&source&limit&offset
//        -> { actions|activity|entries: [...], total? }   rows: { id, actorId, actorName, action,
//           source: 'bot'|'discord_audit', targetId, targetName, details, createdAt }
//   GET  /accountability/staff?range&from&to               -> { staff: [...], totals, range, note }
//   GET  /accountability/staff/:userId?range&from&to       -> profile (staff directory entry + timeline)
//   GET  /accountability/rules                             -> { rules: { key: rule } } or the config
//   PUT  /accountability/rules                             <- { rules: { key: rule } }
//   GET  /accountability/reviews?status&severity&limit     -> { cases: [...], total }
//   POST /accountability/reviews/:id/resolve               <- { action, note }
//   GET  /accountability/export?format=csv|json&range      -> file
//   GET  /permissions/granular                             -> { roles: [...], presets? }
//   PUT  /permissions/granular                             <- { roles: [{ roleId, preset, actions, pages }] }
import { alert, button, h, icon } from '/ui.js';

// ---- Shared helpers -------------------------------------------------------------------------

const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
const asArray = (value) => (Array.isArray(value) ? value : []);

function pick(source, ...keys) {
  const record = asObject(source);
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

function listFrom(payload, ...keys) {
  if (Array.isArray(payload)) return payload;
  for (const key of keys) {
    const value = pick(payload, key);
    if (Array.isArray(value)) return value;
  }
  return [];
}

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const numberText = (value) => (isNumber(value) ? value.toLocaleString() : 'Unavailable');
const text = (value, fallback = 'Unavailable') => {
  if (value === null || value === undefined || value === '') return fallback;
  return String(value);
};

function stamp(ms, fallback = 'Unavailable') {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return new Date(value).toLocaleString();
}

const STACK = { display: 'flex', flexDirection: 'column', gap: '16px' };
const ROW = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px 12px' };
const BAR = { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: '12px 16px' };

const stack = (...children) => h('div', { style: STACK }, children);
const bar = (...children) => h('div', { style: ROW }, children);

function badge(label, tone = 'muted') {
  return h('span', { class: `badge badge-${tone}` }, label);
}

function chip(label, iconName) {
  return h('span', { class: 'chip', style: { padding: '0 10px' } },
    iconName && icon(iconName, 'icon icon-xs'),
    h('span', null, label));
}

function facts(items) {
  return h('dl', { class: 'facts', style: { marginBottom: '0' } },
    items.map(([label, value, sub]) => h('div', null,
      h('dt', null, label),
      h('dd', { class: 'mono' }, value),
      sub && h('p', { class: 'field-hint' }, sub))));
}

function empty(message) {
  return h('p', { class: 'empty' }, message);
}

function loadingRow(message) {
  return h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), h('span', null, message));
}

function errorBox(message, retry) {
  return h('div', { style: STACK }, alert('error', 'triangle-alert', message),
    retry && h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: retry })));
}

function toolbar(...children) {
  return h('div', { class: 'group' },
    h('div', { class: 'group-body' }, h('div', { class: 'field field-stacked' }, bar(...children))));
}

function table(headers, rows) {
  return h('div', { class: 'table-wrap' },
    h('table', { class: 'table' },
      h('thead', null, h('tr', null, headers.map(([label, cls]) => h('th', { scope: 'col', class: cls }, label)))),
      h('tbody', null, rows)));
}

function dropdown(value, options, onchange, { id, aria, disabled } = {}) {
  const node = h('select', { class: 'select', id, 'aria-label': aria, disabled, onchange: (event) => onchange(event.target.value) },
    options.map(([optionValue, label]) => h('option', { value: optionValue }, label)));
  node.value = value === null || value === undefined ? '' : String(value);
  return node;
}

function switchInput(checked, onchange, { id, aria, disabled } = {}) {
  return h('input', {
    type: 'checkbox',
    role: 'switch',
    class: 'switch',
    id,
    'aria-label': aria,
    checked: Boolean(checked),
    disabled,
    onchange: (event) => onchange(event.target.checked),
  });
}

function numberInput(value, onchange, { id, min, max, aria, disabled } = {}) {
  return h('input', {
    type: 'number',
    class: 'input input-number mono',
    id,
    'aria-label': aria,
    min,
    max,
    step: 1,
    value: isNumber(Number(value)) ? Number(value) : '',
    disabled,
    oninput: (event) => onchange(event.target.valueAsNumber),
  });
}

function rangeButtons(current, options, onpick) {
  return h('div', { class: 'insights-ranges', role: 'group', 'aria-label': 'Date range' },
    options.map(([value, label]) => h('button', {
      type: 'button',
      class: `btn btn-small ${current === value ? 'btn-secondary' : 'btn-ghost'}`,
      'aria-pressed': String(current === value),
      onclick: () => onpick(value),
    }, h('span', null, label))));
}

function tabBar(tab, tabs, onpick) {
  return h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Staff accountability sections' },
    tabs.map(([key, label, iconName], index) => h('button', {
      type: 'button',
      role: 'tab',
      class: 'tab',
      id: `acc-tab-${key}`,
      'aria-selected': String(tab === key),
      tabindex: tab === key ? '0' : '-1',
      style: { display: 'inline-flex', alignItems: 'center', gap: '6px' },
      onclick: () => onpick(key),
      onkeydown: (event) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        onpick(tabs[(index + step + tabs.length) % tabs.length][0]);
      },
    }, icon(iconName, 'icon icon-xs'), h('span', null, label))));
}

// ---- Vocabulary (mirrors src/accountability.js) ----------------------------------------------

const ACTION_LABELS = {
  warn: 'Warning issued',
  timeout: 'Timeout applied',
  kick: 'Member kicked',
  ban: 'Member banned',
  punishment_request: 'Punishment requested',
  approval_approved: 'Punishment approved',
  approval_denied: 'Punishment denied',
  punishment_reversed: 'Punishment reversed',
  message_deleted: 'Message deleted',
  ticket_claimed: 'Ticket claimed',
  ticket_closed: 'Ticket closed',
  application_reviewed: 'Application reviewed',
  role_modified: 'Roles modified',
  channel_modified: 'Channel modified',
  dashboard_config_changed: 'Dashboard setting changed',
  case_edited: 'Moderation case edited',
  unauthorized_attempt: 'Unauthorized attempt',
  approval_bypass_attempt: 'Approval bypass attempt',
};
const ACTION_ORDER = Object.keys(ACTION_LABELS);
const actionLabel = (key) => ACTION_LABELS[key] ?? text(key, 'Unknown action');

const SOURCE_INFO = {
  bot: { label: 'Bot', tone: 'info', title: 'Recorded by the bot while running a command or feature.' },
  discord_audit: { label: 'Discord audit log', tone: 'warning', title: "Read from Discord's audit log. The bot did not run this action itself." },
  discord_audit_log: { label: 'Discord audit log', tone: 'warning', title: "Read from Discord's audit log. The bot did not run this action itself." },
};

function sourceBadge(source) {
  const info = SOURCE_INFO[source] ?? { label: text(source, 'Unknown source'), tone: 'muted', title: 'The record did not name a source.' };
  return h('span', { class: `badge badge-${info.tone}`, title: info.title }, info.label);
}

const STATUS_INFO = {
  open: { label: 'Open', tone: 'warning' },
  acknowledged: { label: 'Investigating', tone: 'info' },
  assigned: { label: 'Assigned', tone: 'info' },
  evidence_requested: { label: 'Evidence requested', tone: 'info' },
  escalated: { label: 'Escalated', tone: 'error' },
  resolved: { label: 'Resolved', tone: 'success' },
  dismissed: { label: 'Dismissed', tone: 'muted' },
};

function statusBadge(status) {
  const info = STATUS_INFO[status] ?? { label: text(status, 'Unknown'), tone: 'muted' };
  return badge(info.label, info.tone);
}

const SEVERITY_TONE = { low: 'muted', medium: 'info', high: 'warning', critical: 'error' };
const severityBadge = (severity) => badge(text(severity, 'Unknown'), SEVERITY_TONE[severity] ?? 'muted');

const RULE_META = {
  excessive_punishments: {
    label: 'Excessive punishments in a short window',
    description: 'Counts warnings, timeouts, kicks and bans by one staff member inside the window.',
  },
  repeated_target: {
    label: 'Repeated punishments against one member',
    description: 'Counts punishments aimed at the same member inside the window.',
  },
  high_reversals: {
    label: 'High number of reversed punishments',
    description: 'Counts punishments this staff member reversed inside the window.',
  },
  mass_deletions: {
    label: 'Mass message deletions',
    description: 'Counts messages deleted by one staff member inside the window.',
  },
  mass_bans_kicks: {
    label: 'Mass bans or kicks',
    description: 'Counts bans and kicks by one staff member inside the window.',
  },
  suspicious_role_changes: {
    label: 'Rapid role modifications',
    description: 'Counts role changes made by one staff member inside the window.',
  },
  unauthorized_attempts: {
    label: 'Repeated unauthorized attempts',
    description: 'Counts actions refused because the staff member lacked permission.',
  },
  approval_bypass_attempt: {
    label: 'Approval bypass attempts',
    description: 'Counts attempts to act without the approval the server requires.',
  },
  critical_config_changes: {
    label: 'Rapid critical configuration changes',
    description: 'Counts dashboard setting changes made by one staff member inside the window.',
  },
};

const RULE_ORDER = Object.keys(RULE_META);

function ruleMeta(key) {
  const meta = RULE_META[key];
  const pretty = String(key ?? 'rule').replace(/[_-]+/g, ' ').replace(/^\w/, (letter) => letter.toUpperCase());
  return meta ?? { label: pretty, description: 'A custom rule reported by this server.' };
}

const SEVERITY_OPTIONS = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['critical', 'Critical']];

// ---- Page state ------------------------------------------------------------------------------

const TAB_KEYS = [
  ['feed', 'Activity Feed', 'activity'],
  ['staff', 'Staff Profiles', 'users'],
  ['rules', 'Abuse Rules', 'shield-alert'],
  ['reviews', 'Review Cases', 'gavel'],
  ['export', 'Export Reports', 'download'],
];

function stateOf(ctx) {
  return (ctx.ui.accountability ??= {
    tab: 'feed',
    feed: {
      loaded: false,
      loading: false,
      error: null,
      payload: null,
      entries: [],
      directory: [],
      labels: null,
      total: null,
      limit: 50,
      offset: 0,
      staff: '',
      action: '',
      source: '',
      range: '30d',
      from: '',
      to: '',
      options: null,
      optionsLoading: false,
    },
    staff: {
      loaded: false,
      loading: false,
      error: null,
      payload: null,
      range: '30d',
      selected: null,
      profile: null,
      profileLoading: false,
      profileError: null,
    },
    rules: {
      loaded: false,
      loading: false,
      error: null,
      config: null,
      draft: null,
      saving: false,
      savedAt: null,
    },
    reviews: {
      loaded: false,
      loading: false,
      error: null,
      payload: null,
      cases: [],
      status: 'all',
      severity: 'all',
      openId: null,
      notes: {},
      busy: false,
    },
    exporting: { range: '30d', preview: null, loading: false, error: null },
  });
}

// ---- Feed ------------------------------------------------------------------------------------

function feedQuery(feed) {
  const params = new URLSearchParams();
  params.set('limit', String(feed.limit));
  params.set('offset', String(feed.offset));
  if (feed.staff) params.set('staffId', feed.staff);
  if (feed.action) params.set('action', feed.action);
  if (feed.source) params.set('source', feed.source);
  if (feed.range) params.set('range', feed.range);
  if (feed.from) params.set('from', feed.from);
  if (feed.to) params.set('to', feed.to);
  return params.toString();
}

async function loadFeed(ctx, state, { quiet = false } = {}) {
  const feed = state.feed;
  if (feed.loading) return;
  feed.loading = true;
  feed.error = null;
  if (!quiet) ctx.refresh();
  try {
    const payload = await ctx.fetch(`/accountability/actions?${feedQuery(feed)}`);
    feed.payload = payload;
    feed.entries = listFrom(payload, 'actions', 'activity', 'entries', 'items', 'rows');
    feed.directory = listFrom(payload, 'staff').filter((entry) => entry && typeof entry === 'object');
    feed.labels = asObject(pick(payload, 'labels')) ?? feed.labels;
    feed.total = Number(pick(payload, 'total', 'count') ?? (feed.entries.length || feed.directory.length));
    feed.loaded = true;
  } catch (error) {
    feed.error = error.message;
  } finally {
    feed.loading = false;
    ctx.refresh();
  }
}

async function loadStaffOptions(ctx, state) {
  const feed = state.feed;
  if (feed.options || feed.optionsLoading) return;
  feed.optionsLoading = true;
  try {
    const payload = await ctx.fetch('/accountability/staff?range=all');
    const directory = asObject(pick(payload, 'staff'));
    feed.options = listFrom(directory ?? payload, 'staff', 'entries', 'items');
    ctx.refresh();
  } catch {
    // The filter stays usable with "All staff"; this is only a convenience list.
    feed.options = [];
  } finally {
    feed.optionsLoading = false;
  }
}

function feedFilters(ctx, state) {
  const feed = state.feed;
  const rerun = () => {
    feed.offset = 0;
    loadFeed(ctx, state);
  };

  const staffOptions = [['', 'All staff'], ...(feed.options ?? []).map((entry) => [String(entry.id), text(entry.name, `Unknown (${entry.id})`)])];

  return h('div', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Filters'),
      h('p', { class: 'group-intro' }, 'Bot actions and Discord audit-log actions carry their own badge below. A row from one source is never shown as the other.')),
    h('div', { class: 'group-body' },
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'acc-feed-staff' }, 'Staff member')),
        h('div', { class: 'field-control' },
          dropdown(feed.staff, staffOptions, (value) => {
            feed.staff = value;
            rerun();
          }, { id: 'acc-feed-staff', aria: 'Filter by staff member' }))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'acc-feed-action' }, 'Action type')),
        h('div', { class: 'field-control' },
          dropdown(feed.action, [['', 'All action types'], ...ACTION_ORDER.map((key) => [key, ACTION_LABELS[key]])], (value) => {
            feed.action = value;
            rerun();
          }, { id: 'acc-feed-action', aria: 'Filter by action type' }))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'acc-feed-source' }, 'Source')),
        h('div', { class: 'field-control' },
          dropdown(feed.source, [['', 'All sources'], ['bot', 'Bot actions'], ['discord_audit', 'Discord audit log']], (value) => {
            feed.source = value;
            rerun();
          }, { id: 'acc-feed-source', aria: 'Filter by source' }))),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'field-text' },
          h('span', { class: 'field-label' }, 'Date range'),
          h('p', { class: 'field-hint' }, 'Pick a named range or give an exact start and end date.'),
          h('div', { style: { marginTop: '8px' } }, rangeButtons(feed.range, [['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days'], ['all', 'All time']], (value) => {
            feed.range = value;
            feed.from = '';
            feed.to = '';
            rerun();
          }))),
        h('div', { style: { ...ROW, marginTop: '10px' } },
          h('label', { class: 'field-label', for: 'acc-feed-from', style: { marginRight: '6px' } }, 'From'),
          h('input', {
            type: 'date',
            class: 'input',
            id: 'acc-feed-from',
            value: feed.from,
            onchange: (event) => {
              feed.from = event.target.value;
              rerun();
            },
          }),
          h('label', { class: 'field-label', for: 'acc-feed-to', style: { marginRight: '6px' } }, 'To'),
          h('input', {
            type: 'date',
            class: 'input',
            id: 'acc-feed-to',
            value: feed.to,
            onchange: (event) => {
              feed.to = event.target.value;
              rerun();
            },
          }),
          button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: feed.loading, onclick: () => loadFeed(ctx, state) })))));
}

function detailSummary(details) {
  const record = asObject(details);
  if (!record) return text(details, 'No details');
  const parts = [];
  for (const [key, value] of Object.entries(record).slice(0, 4)) {
    if (value === null || value === undefined || value === '') continue;
    const shown = typeof value === 'object' ? JSON.stringify(value) : String(value);
    parts.push(`${key}: ${shown.length > 80 ? `${shown.slice(0, 77)}…` : shown}`);
  }
  return parts.length ? parts.join(' · ') : 'No details';
}

function feedSummary(state) {
  const feed = state.feed;
  const rows = feed.directory.map((entry) => {
    const activity = asObject(pick(entry, 'activity')) ?? {};
    const bySource = asObject(pick(activity, 'bySource')) ?? {};
    const byAction = asObject(pick(activity, 'byAction')) ?? {};
    return h('tr', null,
      h('td', null,
        h('div', { style: { display: 'flex', flexDirection: 'column' } },
          h('span', null, text(pick(entry, 'name'), 'Unknown staff member')),
          h('span', { class: 'field-hint mono' }, text(pick(entry, 'id'), '')))),
      h('td', { class: 'num' }, numberText(Number(activity.total) || 0)),
      h('td', null, badge(`${numberText(Number(bySource.bot) || 0)} bot`, 'info')),
      h('td', null, badge(`${numberText(Number(bySource.discord_audit) || 0)} audit log`, 'warning')),
      h('td', { class: 'num' }, numberText(punishmentCount(byAction))),
      h('td', { class: 'num' }, stamp(pick(activity, 'lastActivityAt'))));
  });
  return h('div', { style: STACK },
    alert('info', 'activity',
      h('p', null, 'This endpoint returned per-staff totals rather than individual rows. Counts are shown exactly as recorded, with bot actions and Discord audit-log actions kept apart.'),
      h('p', { class: 'field-hint' }, 'Open Staff Profiles for one member to see their full action breakdown and timeline.')),
    table([['Staff member', ''], ['Recorded', 'num'], ['From the bot', ''], ['From the audit log', ''], ['Punishments', 'num'], ['Last recorded', 'num']], rows));
}

function feedTable(ctx, state) {
  const feed = state.feed;
  if (feed.error) return errorBox(feed.error, () => loadFeed(ctx, state));
  if (!feed.loaded) return loadingRow('Loading recorded actions…');
  if (!feed.entries.length && feed.directory.length) return feedSummary(state);
  if (!feed.entries.length) {
    return empty('No staff actions match these filters. When staff use moderation, tickets, applications or dashboard tools, the recorded actions appear here.');
  }
  const rows = feed.entries.map((entry) => h('tr', null,
    h('td', { class: 'num' }, stamp(pick(entry, 'createdAt', 'created_at', 'at'))),
    h('td', null,
      h('div', { style: { display: 'flex', flexDirection: 'column' } },
        h('span', null, text(pick(entry, 'actorName', 'actor_name', 'staffName'), 'Unknown staff member')),
        h('span', { class: 'field-hint mono' }, text(pick(entry, 'actorId', 'actor_id', 'staffId'), '')))),
    h('td', null, actionLabel(pick(entry, 'action', 'type'))),
    h('td', null, pick(entry, 'targetName', 'target_name')
      ? h('span', null, pick(entry, 'targetName', 'target_name'), h('span', { class: 'field-hint mono' }, ` ${text(pick(entry, 'targetId', 'target_id'), '')}`))
      : h('span', { class: 'muted' }, 'No target')),
    h('td', null, sourceBadge(pick(entry, 'source'))),
    h('td', { class: 'field-hint' }, detailSummary(pick(entry, 'details', 'details_json')))));

  return h('div', { style: STACK },
    h('div', { class: 'table-wrap' },
      h('table', { class: 'table' },
        h('thead', null, h('tr', null,
          ['When', 'Staff member', 'Action', 'Target', 'Source', 'Details'].map((label) => h('th', { scope: 'col' }, label)))),
        h('tbody', null, rows))),
    h('div', { style: { ...ROW, justifyContent: 'space-between' } },
      h('p', { class: 'field-hint' },
        `${numberText(feed.total)} recorded action${feed.total === 1 ? '' : 's'} in this view. Showing ${numberText(feed.entries.length)}.`),
      h('div', { class: 'action-row' },
        button('Newer', {
          kind: 'ghost',
          small: true,
          icon: 'arrow-left',
          disabled: feed.loading || feed.offset === 0,
          onclick: () => {
            feed.offset = Math.max(0, feed.offset - feed.limit);
            loadFeed(ctx, state);
          },
        }),
        button('Older', {
          kind: 'ghost',
          small: true,
          icon: 'chevron-right',
          disabled: feed.loading || feed.entries.length < feed.limit,
          onclick: () => {
            feed.offset += feed.limit;
            loadFeed(ctx, state);
          },
        }))));
}

// ---- Staff profiles --------------------------------------------------------------------------

async function loadDirectory(ctx, state) {
  const staff = state.staff;
  if (staff.loading) return;
  staff.loading = true;
  staff.error = null;
  ctx.refresh();
  try {
    const payload = await ctx.fetch(`/accountability/staff?range=${encodeURIComponent(staff.range)}`);
    staff.payload = asObject(pick(payload, 'staff')) ?? payload;
    staff.loaded = true;
  } catch (error) {
    staff.error = error.message;
  } finally {
    staff.loading = false;
    ctx.refresh();
  }
}

async function loadProfile(ctx, state, id) {
  const staff = state.staff;
  if (!id) return;
  staff.selected = id;
  staff.profile = null;
  staff.profileError = null;
  staff.profileLoading = true;
  ctx.refresh();
  try {
    const payload = await ctx.fetch(`/accountability/staff/${encodeURIComponent(id)}?range=${encodeURIComponent(staff.range)}`);
    staff.profile = asObject(pick(payload, 'profile')) ?? payload;
  } catch (error) {
    staff.profileError = error.message;
  } finally {
    staff.profileLoading = false;
    ctx.refresh();
  }
}

function punishmentCount(byAction) {
  const record = asObject(byAction) ?? {};
  return ['warn', 'timeout', 'kick', 'ban'].reduce((sum, key) => sum + (Number(record[key]) || 0), 0);
}

function staffList(ctx, state) {
  const staff = state.staff;
  const entries = listFrom(staff.payload, 'staff', 'entries', 'items');
  if (staff.error) return errorBox(staff.error, () => loadDirectory(ctx, state));
  if (!staff.loaded) return loadingRow('Loading the staff directory…');
  if (!entries.length) {
    return empty('No staff are listed yet. Give staff roles in the accountability settings, or wait for the first recorded action.');
  }
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    entries.map((entry) => {
      const id = String(pick(entry, 'id', 'userId', 'staffId') ?? '');
      const name = text(pick(entry, 'name', 'displayName'), `Unknown (${id})`);
      const activity = asObject(pick(entry, 'activity'));
      const alerts = asObject(pick(entry, 'alerts'));
      const avatar = pick(entry, 'avatarUrl');
      return h('button', {
        type: 'button',
        class: `staff-page-row${state.staff.selected === id ? ' is-granted' : ''}`,
        style: { width: '100%', cursor: 'pointer', textAlign: 'left' },
        onclick: () => loadProfile(ctx, state, id),
      },
      h('span', { style: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: '0' } },
        avatar ? h('img', { class: 'avatar-sm', src: avatar, alt: '' }) : h('span', { class: 'avatar-sm' }, icon('user', 'icon icon-xs')),
        h('span', { style: { display: 'flex', flexDirection: 'column', minWidth: '0' } },
          h('span', null, name),
          h('span', { class: 'field-hint mono' }, id))),
      h('span', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
        h('span', { class: 'field-hint' }, `${numberText(Number(activity?.total) || 0)} actions`),
        Number(alerts?.open) > 0 ? badge(`${numberText(Number(alerts.open))} open`, 'warning') : null));
    }));
}

function actionBreakdown(byAction) {
  const record = asObject(byAction) ?? {};
  const entries = Object.entries(record).filter(([, value]) => Number(value) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  if (!entries.length) return h('p', { class: 'field-hint' }, 'No actions were recorded for this period.');
  return table([['Action', ''], ['Recorded', 'num']], entries.map(([key, value]) => h('tr', null,
    h('td', null, actionLabel(key)),
    h('td', { class: 'num' }, numberText(Number(value))))));
}

function timelineTable(timeline) {
  const entries = asArray(timeline);
  if (!entries.length) return h('p', { class: 'field-hint' }, 'No activity rows in this period.');
  return table([['When', ''], ['Action', ''], ['Target', ''], ['Source', '']], entries.map((entry) => h('tr', null,
    h('td', { class: 'num' }, stamp(pick(entry, 'createdAt', 'created_at'))),
    h('td', null, actionLabel(pick(entry, 'action'))),
    h('td', null, text(pick(entry, 'targetName', 'target_name'), 'No target')),
    h('td', null, sourceBadge(pick(entry, 'source'))))));
}

function profilePanel(ctx, state) {
  const staff = state.staff;
  if (!staff.selected) return empty('Pick a staff member to see their recorded activity, approvals and review history.');
  if (staff.profileError) return errorBox(staff.profileError, () => loadProfile(ctx, state, staff.selected));
  if (staff.profileLoading) return loadingRow('Loading this staff profile…');
  const profile = asObject(staff.profile);
  if (!profile) return empty('That staff member has no recorded activity in this period.');
  const user = asObject(pick(profile, 'user')) ?? {};
  const activity = asObject(pick(profile, 'activity')) ?? {};
  const approvals = asObject(pick(profile, 'approvals')) ?? {};
  const alerts = asObject(pick(profile, 'alerts')) ?? {};
  const byAction = asObject(pick(activity, 'byAction')) ?? {};
  const bySource = asObject(pick(activity, 'bySource')) ?? {};
  const tickets = asObject(pick(profile, 'tickets')) ?? {};
  const applications = asObject(pick(profile, 'applications')) ?? {};
  const notes = asArray(pick(profile, 'notes'));
  const recentCases = asArray(pick(alerts, 'recent'));
  const roles = asArray(pick(profile, 'staffRoles'));

  return stack(
    h('div', { class: 'group' },
      h('header', { class: 'group-head' },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px' } },
          pick(user, 'avatarUrl')
            ? h('img', { class: 'avatar-sm', src: pick(user, 'avatarUrl'), alt: '' })
            : h('span', { class: 'avatar-sm' }, icon('user', 'icon icon-xs')),
          h('div', null,
            h('h2', { class: 'group-title pixel' }, text(pick(user, 'displayName', 'username'), 'Staff member')),
            h('p', { class: 'group-intro mono' }, text(pick(user, 'id', 'username'), '')))),
        h('p', { class: 'group-intro' }, text(pick(profile, 'note'), 'Recorded activity only. This is not an evaluation or a finding of abuse.'))),
      h('div', { class: 'group-body' },
        h('div', { class: 'field field-stacked' },
          h('div', { class: 'action-row' },
            badge(pick(user, 'inServer') ? 'In this server' : 'Not in this server', pick(user, 'inServer') ? 'success' : 'muted'),
            pick(user, 'bot') ? badge('Bot account', 'muted') : null,
            roles.map((role) => chip(text(role?.name, 'Role'))))),
        facts([
          ['Recorded actions', numberText(Number(activity.total) || 0)],
          ['From the bot', numberText(Number(bySource.bot) || 0)],
          ['From the audit log', numberText(Number(bySource.discord_audit) || 0)],
          ['Punishments', numberText(punishmentCount(byAction))],
          ['Reversals', numberText(Number(pick(profile, 'reversals')) || 0)],
          ['Approved', numberText(Number(approvals.approved) || 0)],
          ['Denied', numberText(Number(approvals.denied) || 0)],
          ['Open reviews', numberText(Number(alerts.open) || 0)],
          ['Tickets claimed', numberText(Number(tickets.claimed) || 0)],
          ['Applications reviewed', numberText(Number(applications.reviewed) || 0)],
        ]))),
    h('div', { class: 'group' },
      h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Action breakdown')),
      h('div', { class: 'group-body' }, h('div', { class: 'field field-stacked' }, actionBreakdown(byAction)))),
    h('div', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Approvals'),
        h('p', { class: 'group-intro' }, 'Requests this staff member made, and how they were answered.')),
      h('div', { class: 'group-body' },
        facts([
          ['Requested', numberText(Number(approvals.requested) || 0)],
          ['Approved', numberText(Number(approvals.approved) || 0)],
          ['Denied', numberText(Number(approvals.denied) || 0)],
          ['Bypass attempts', numberText(Number(approvals.bypassAttempts) || 0)],
        ]))),
    h('div', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Activity timeline'),
        h('p', { class: 'group-intro' }, 'The 40 most recent recorded actions in this period.')),
      h('div', { class: 'group-body' }, h('div', { class: 'field field-stacked' }, timelineTable(pick(profile, 'timeline'))))),
    h('div', { class: 'group' },
      h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Review cases')),
      h('div', { class: 'group-body' }, h('div', { class: 'field field-stacked' },
        recentCases.length
          ? table([['Case', ''], ['Rule', ''], ['Severity', ''], ['Status', '']], recentCases.map((entry) => h('tr', null,
            h('td', { class: 'mono' }, text(pick(entry, 'caseCode', 'case_code'))),
            h('td', null, text(pick(entry, 'ruleLabel', 'rule_label'), 'Unknown rule')),
            h('td', null, severityBadge(pick(entry, 'severity'))),
            h('td', null, statusBadge(pick(entry, 'status'))))))
          : h('p', { class: 'field-hint' }, 'No review cases for this staff member.')))),
    h('div', { class: 'group' },
      h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Management notes')),
      h('div', { class: 'group-body' }, h('div', { class: 'field field-stacked' },
        notes.length
          ? h('ul', { style: { display: 'flex', flexDirection: 'column', gap: '10px', margin: 0, padding: 0, listStyle: 'none' } },
            notes.map((note) => h('li', { style: { padding: '10px 12px', border: '1px solid var(--line)' } },
              h('p', null, text(pick(note, 'note'))),
              h('p', { class: 'field-hint' }, `${text(pick(note, 'authorName'), 'Staff')} · ${stamp(pick(note, 'createdAt', 'created_at'))}`))))
          : h('p', { class: 'field-hint' }, 'No notes about this staff member yet.')))));
}

function staffTab(ctx, state) {
  const staff = state.staff;
  if (!staff.loaded && !staff.loading && !staff.error) loadDirectory(ctx, state);
  if (staff.selected && !staff.profile && !staff.profileLoading && !staff.profileError) {
    loadProfile(ctx, state, staff.selected);
  }
  const totals = asObject(pick(staff.payload, 'totals')) ?? {};
  const panel = profilePanel(ctx, state);

  return stack(
    toolbar(
      rangeButtons(staff.range, [['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days'], ['all', 'All time']], (value) => {
        staff.range = value;
        staff.loaded = false;
        staff.profile = null;
        staff.profileError = null;
        loadDirectory(ctx, state);
        if (staff.selected) loadProfile(ctx, state, staff.selected);
      }),
      button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: staff.loading, onclick: () => loadDirectory(ctx, state) })),
    facts([
      ['Staff listed', numberText(Number(totals.staff) || 0)],
      ['Recorded actions', numberText(Number(totals.activity) || 0)],
      ['Open reviews', numberText(Number(totals.openAlerts) || 0)],
      ['Range', text(pick(asObject(staff.payload?.range), 'label'), staff.range)],
    ]),
    h('p', { class: 'field-hint' }, text(pick(staff.payload, 'note'), 'Staff are listed alphabetically. Counts describe recorded activity and are not a ranking or a score.')),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(220px, 300px) minmax(0, 1fr)', gap: '16px', alignItems: 'start' } },
      h('div', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Staff')),
        h('div', { class: 'group-body' }, h('div', { class: 'field field-stacked' }, staffList(ctx, state)))),
      panel));
}

// ---- Abuse rules -----------------------------------------------------------------------------

function normaliseRules(payload) {
  const config = asObject(pick(payload, 'config')) ?? asObject(payload) ?? {};
  const rules = asObject(pick(config, 'rules')) ?? {};
  return { config, rules };
}

function ruleDraft(rules) {
  const draft = {};
  for (const key of RULE_ORDER) {
    const source = asObject(rules[key]) ?? {};
    draft[key] = {
      enabled: source.enabled !== false,
      threshold: Number(source.threshold) > 0 ? Number(source.threshold) : 1,
      windowMinutes: Number(source.windowMinutes) > 0 ? Number(source.windowMinutes) : 10,
      severity: ['low', 'medium', 'high', 'critical'].includes(source.severity) ? source.severity : 'medium',
    };
  }
  for (const [key, value] of Object.entries(rules)) {
    if (draft[key] || !asObject(value)) continue;
    const source = asObject(value);
    draft[key] = {
      enabled: source.enabled !== false,
      threshold: Number(source.threshold) > 0 ? Number(source.threshold) : 1,
      windowMinutes: Number(source.windowMinutes) > 0 ? Number(source.windowMinutes) : 10,
      severity: ['low', 'medium', 'high', 'critical'].includes(source.severity) ? source.severity : 'medium',
    };
  }
  return draft;
}

async function loadRules(ctx, state) {
  const rules = state.rules;
  if (rules.loading) return;
  rules.loading = true;
  rules.error = null;
  ctx.refresh();
  try {
    const payload = await ctx.fetch('/accountability/rules');
    const { config, rules: saved } = normaliseRules(payload);
    rules.config = config;
    rules.draft = ruleDraft(saved);
    rules.loaded = true;
  } catch (error) {
    rules.error = error.message;
  } finally {
    rules.loading = false;
    ctx.refresh();
  }
}

async function saveRules(ctx, state) {
  const rules = state.rules;
  if (!rules.draft || rules.saving) return;
  rules.saving = true;
  ctx.refresh();
  try {
    await ctx.put('/accountability/rules', { rules: rules.draft });
    rules.savedAt = Date.now();
    ctx.toast('Saved. New activity is counted against these thresholds from now on.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    rules.saving = false;
    ctx.refresh();
  }
}

function ruleEnabledNote(config, key) {
  const exemptions = asArray(pick(asObject(config), 'exemptRoles'));
  if (!exemptions.length) return null;
  return `${exemptions.length} exempt role${exemptions.length === 1 ? '' : 's'} configured server-wide.`;
}

function ruleCard(ctx, state, key) {
  const rules = state.rules;
  const rule = rules.draft[key];
  const meta = ruleMeta(key);
  const update = (patch) => {
    rules.draft[key] = { ...rules.draft[key], ...patch };
    ctx.refresh();
  };
  const exemptNote = ruleEnabledNote(rules.config, key);

  return h('div', { class: 'group' },
    h('header', { class: 'group-head' },
      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
        h('h2', { class: 'group-title pixel' }, meta.label),
        badge(rule.enabled ? 'On' : 'Off', rule.enabled ? 'success' : 'muted')),
      h('p', { class: 'group-intro' }, meta.description)),
    h('div', { class: 'group-body' },
      h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('label', { class: 'field-label', for: `acc-rule-${key}-enabled` }, 'Rule on'),
          h('p', { class: 'field-hint' }, 'Off means this pattern opens no review case.')),
        h('div', { class: 'field-control' },
          switchInput(rule.enabled, (value) => update({ enabled: value }), { id: `acc-rule-${key}-enabled`, aria: `${meta.label} on` }))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('label', { class: 'field-label', for: `acc-rule-${key}-threshold` }, 'Threshold'),
          h('p', { class: 'field-hint' }, 'How many matching recorded actions open a case.')),
        h('div', { class: 'field-control' },
          numberInput(rule.threshold, (value) => {
            if (Number.isFinite(value) && value >= 1) update({ threshold: Math.round(value) });
          }, { id: `acc-rule-${key}-threshold`, min: 1, max: 500, aria: `${meta.label} threshold` }))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('label', { class: 'field-label', for: `acc-rule-${key}-window` }, 'Window'),
          h('p', { class: 'field-hint' }, 'Minutes of recorded activity counted together.')),
        h('div', { class: 'field-control' },
          numberInput(rule.windowMinutes, (value) => {
            if (Number.isFinite(value) && value >= 1) update({ windowMinutes: Math.round(value) });
          }, { id: `acc-rule-${key}-window`, min: 1, max: 43200, aria: `${meta.label} window in minutes` }))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('label', { class: 'field-label', for: `acc-rule-${key}-severity` }, 'Severity'),
          h('p', { class: 'field-hint' }, 'Shown on the review case. Escalating a case raises it one step.')),
        h('div', { class: 'field-control' },
          dropdown(rule.severity, SEVERITY_OPTIONS, (value) => update({ severity: value }), { id: `acc-rule-${key}-severity`, aria: `${meta.label} severity` }))),
      exemptNote && h('div', { class: 'field field-stacked' }, h('p', { class: 'field-hint' }, exemptNote))));
}

function rulesTab(ctx, state) {
  const rules = state.rules;
  if (!rules.loaded && !rules.loading && !rules.error) loadRules(ctx, state);

  if (rules.error) return stack(errorBox(rules.error, () => loadRules(ctx, state)));
  if (!rules.loaded || !rules.draft) return stack(loadingRow('Loading the abuse detection rules…'));

  const config = asObject(rules.config) ?? {};
  const extraKeys = Object.keys(rules.draft).filter((key) => !RULE_ORDER.includes(key));
  const saved = rules.savedAt ? `Rules saved ${stamp(rules.savedAt)}.` : null;

  return stack(
    alert('info', 'shield-check',
      h('p', null, 'These rules count stored rows only. A case means "management may want to look at this"; it never decides that someone abused their position.'),
      h('p', { class: 'field-hint' }, 'Every threshold below is a plain count inside a window. No model, score or prediction is involved.')),
    toolbar(
      button(rules.saving ? 'Saving…' : 'Save rules', { kind: 'primary', icon: 'check', disabled: rules.saving, onclick: () => saveRules(ctx, state) }),
      button('Reload', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: rules.loading, onclick: () => loadRules(ctx, state) }),
      saved && h('span', { class: 'field-hint' }, saved)),
    h('div', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'What this server records'),
        h('p', { class: 'group-intro' }, 'Flags the server reports about its own record keeping. A flag it does not report stays unavailable rather than assumed.')),
      h('div', { class: 'group-body' },
        h('div', { class: 'field' },
          h('div', { class: 'field-text' },
            h('span', { class: 'field-label' }, 'Self-directed actions'),
            h('p', { class: 'field-hint' }, 'A staff member acting on their own member record is stored like any other action and is visible in the feed.')),
          h('div', { class: 'field-control' },
            typeof pick(config, 'selfActions', 'selfActionFlags') === 'boolean'
              ? badge(pick(config, 'selfActions', 'selfActionFlags') ? 'Flagged' : 'Not flagged', pick(config, 'selfActions', 'selfActionFlags') ? 'warning' : 'muted')
              : badge('Unavailable', 'muted'))),
        h('div', { class: 'field' },
          h('div', { class: 'field-text' },
            h('span', { class: 'field-label' }, 'Unapproved actions'),
            h('p', { class: 'field-hint' }, 'Covered by the approval bypass and unauthorized attempt rules above.')),
          h('div', { class: 'field-control' },
            rules.draft.approval_bypass_attempt?.enabled || rules.draft.unauthorized_attempts?.enabled
              ? badge('Tracked', 'success')
              : badge('Not tracked', 'muted'))),
        h('div', { class: 'field' },
          h('div', { class: 'field-text' },
            h('span', { class: 'field-label' }, 'Retention'),
            h('p', { class: 'field-hint' }, 'Old activity rows and closed cases age out; open cases are never deleted by retention.')),
          h('div', { class: 'field-control' },
            badge(Number(pick(config, 'retentionDays')) > 0 ? `${numberText(Number(pick(config, 'retentionDays')))} days` : 'Unavailable', 'muted'))))),
    ...RULE_ORDER.map((key) => ruleCard(ctx, state, key)),
    ...extraKeys.map((key) => ruleCard(ctx, state, key)));
}

// ---- Review cases ----------------------------------------------------------------------------

async function loadReviews(ctx, state) {
  const reviews = state.reviews;
  if (reviews.loading) return;
  reviews.loading = true;
  reviews.error = null;
  ctx.refresh();
  const params = new URLSearchParams({ limit: '50' });
  if (reviews.status !== 'all') params.set('status', reviews.status);
  if (reviews.severity !== 'all') params.set('severity', reviews.severity);
  try {
    const payload = await ctx.fetch(`/accountability/reviews?${params.toString()}`);
    const container = asObject(pick(payload, 'cases')) ?? payload;
    reviews.payload = container;
    reviews.cases = listFrom(container, 'cases', 'reviews', 'items', 'entries');
    reviews.loaded = true;
  } catch (error) {
    reviews.error = error.message;
  } finally {
    reviews.loading = false;
    ctx.refresh();
  }
}

async function actOnCase(ctx, state, id, action) {
  const reviews = state.reviews;
  if (reviews.busy) return;
  const note = reviews.notes[id] ?? '';
  if (action === 'note' && !note.trim()) {
    ctx.toast('Write the note first.', 'error');
    return;
  }
  reviews.busy = true;
  ctx.refresh();
  try {
    await ctx.post(`/accountability/reviews/${encodeURIComponent(id)}/resolve`, { action, note: note.trim() || undefined });
    reviews.notes[id] = '';
    ctx.toast(action === 'note' ? 'Note added.' : 'Review case updated.', 'success');
    await loadReviews(ctx, state);
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    reviews.busy = false;
    ctx.refresh();
  }
}

function evidenceBlock(evidence) {
  const data = asObject(evidence);
  if (!data) return h('p', { class: 'field-hint' }, 'No evidence was stored with this case.');
  const observations = asArray(pick(data, 'observations', 'sample'));
  return h('div', { style: STACK },
    h('p', { class: 'field-hint' }, text(pick(data, 'notice'), 'Recorded activity for management review. It is not proof of abuse.')),
    facts([
      ['Observed', numberText(Number(pick(data, 'observed', 'count')))],
      ['Threshold', numberText(Number(pick(data, 'threshold')))],
      ['Window', Number(pick(data, 'windowMinutes')) > 0 ? `${numberText(Number(pick(data, 'windowMinutes')))} min` : 'Unavailable'],
      ['Rule', text(pick(data, 'ruleLabel'), 'Unknown rule')],
    ]),
    observations.length
      ? table([['When', ''], ['Action', ''], ['Target', ''], ['Source', '']], observations.map((entry) => h('tr', null,
        h('td', { class: 'num' }, stamp(pick(entry, 'createdAt', 'created_at'))),
        h('td', null, actionLabel(pick(entry, 'action'))),
        h('td', null, text(pick(entry, 'targetName', 'target_name'), 'No target')),
        h('td', null, sourceBadge(pick(entry, 'source'))))))
      : h('p', { class: 'field-hint' }, 'The case did not include individual rows.'));
}

function notesList(notes) {
  const entries = asArray(notes);
  if (!entries.length) return h('p', { class: 'field-hint' }, 'No notes on this case yet.');
  return h('ul', { style: { display: 'flex', flexDirection: 'column', gap: '8px', margin: 0, padding: 0, listStyle: 'none' } },
    entries.map((entry) => h('li', { style: { padding: '9px 12px', border: '1px solid var(--line)' } },
      h('p', null, text(pick(entry, 'text', 'note'))),
      h('p', { class: 'field-hint' }, `${text(pick(entry, 'reviewerName'), 'Staff')} · ${stamp(pick(entry, 'at', 'createdAt'))}${pick(entry, 'kind') === 'evidence_request' ? ' · evidence requested' : ''}`))));
}

function auditTable(audit) {
  const entries = asArray(audit);
  if (!entries.length) return h('p', { class: 'field-hint' }, 'No audit events on this case yet.');
  return table([['When', ''], ['Action', ''], ['By', ''], ['Status', '']], entries.map((entry) => h('tr', null,
    h('td', { class: 'num' }, stamp(pick(entry, 'at', 'createdAt'))),
    h('td', null, String(pick(entry, 'action') ?? 'note').replace(/[_-]+/g, ' ')),
    h('td', null, text(pick(entry, 'reviewerName'), 'System')),
    h('td', { class: 'field-hint' },
      pick(entry, 'statusBefore') || pick(entry, 'statusAfter')
        ? `${text(pick(entry, 'statusBefore'), '—')} → ${text(pick(entry, 'statusAfter'), '—')}`
        : '—'))));
}

function reviewCard(ctx, state, entry) {
  const reviews = state.reviews;
  const id = String(pick(entry, 'id', '_id', 'caseId') ?? '');
  const open = reviews.openId === id;
  const status = pick(entry, 'status');
  const closed = status === 'resolved' || status === 'dismissed';

  return h('div', { class: 'group' },
    h('header', { class: 'group-head' },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h('h2', { class: 'group-title pixel' }, text(pick(entry, 'caseCode', 'case_code'), 'Review case')),
        severityBadge(pick(entry, 'severity')),
        statusBadge(status)),
      h('p', { class: 'group-intro' },
        `${text(pick(entry, 'staffName', 'staff_name'), 'Unknown staff member')} · ${text(pick(entry, 'ruleLabel', 'rule_label'), 'Unknown rule')} · ${stamp(pick(entry, 'createdAt', 'created_at'))}`)),
    h('div', { class: 'group-body' },
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row' },
          button(open ? 'Hide details' : 'View evidence', {
            kind: 'ghost',
            small: true,
            icon: open ? 'chevron-up' : 'chevron-down',
            onclick: () => {
              reviews.openId = open ? null : id;
              ctx.refresh();
            },
          }),
          h('span', { class: 'field-hint' },
            `Reviewer: ${text(pick(entry, 'reviewerName'), 'Not assigned yet')}`,
            pick(entry, 'resolvedAt') ? ` · Closed ${stamp(pick(entry, 'resolvedAt'))}` : ''))),
      open && h('div', { class: 'field field-stacked' },
        h('p', { class: 'staff-group-label' }, 'Triggering evidence'),
        evidenceBlock(pick(entry, 'evidence')),
        h('p', { class: 'staff-group-label' }, 'Notes'),
        notesList(pick(entry, 'notes')),
        h('p', { class: 'staff-group-label' }, 'Audit trail'),
        auditTable(pick(entry, 'audit')),
        h('div', { class: 'field field-stacked' },
          h('label', { class: 'field-label', for: `acc-note-${id}` }, 'Review note'),
          h('textarea', {
            class: 'input',
            id: `acc-note-${id}`,
            rows: 3,
            maxlength: 1000,
            placeholder: 'What did you check, and what did you decide?',
            value: reviews.notes[id] ?? '',
            oninput: (event) => {
              reviews.notes[id] = event.target.value;
            },
          }),
          h('div', { class: 'action-row', style: { marginTop: '10px' } },
            button('Mark investigating', {
              kind: 'secondary',
              small: true,
              icon: 'eye',
              disabled: reviews.busy || closed || status === 'acknowledged',
              onclick: () => actOnCase(ctx, state, id, 'acknowledge'),
            }),
            button('Resolve', {
              kind: 'primary',
              small: true,
              icon: 'check',
              disabled: reviews.busy || closed,
              onclick: () => actOnCase(ctx, state, id, 'resolve'),
            }),
            button('Dismiss', {
              kind: 'ghost',
              small: true,
              icon: 'x',
              disabled: reviews.busy || closed,
              onclick: () => actOnCase(ctx, state, id, 'dismiss'),
            }),
            button('Add note', {
              kind: 'ghost',
              small: true,
              icon: 'file-text',
              disabled: reviews.busy,
              onclick: () => actOnCase(ctx, state, id, 'note'),
            })),
          h('p', { class: 'field-hint' }, 'Every action is appended to the audit trail. Resolved and dismissed cases stay readable.')))));
}

function reviewsTab(ctx, state) {
  const reviews = state.reviews;
  if (!reviews.loaded && !reviews.loading && !reviews.error) loadReviews(ctx, state);
  if (reviews.error) return stack(errorBox(reviews.error, () => loadReviews(ctx, state)));

  const filters = h('div', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Filters'),
      h('p', { class: 'group-intro' }, 'Cases are opened automatically when a rule threshold is crossed. They wait here for a person to review them.')),
    h('div', { class: 'group-body' },
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'acc-review-status' }, 'Status')),
        h('div', { class: 'field-control' },
          dropdown(reviews.status, [
            ['all', 'All statuses'],
            ['open', 'Open'],
            ['acknowledged', 'Investigating'],
            ['assigned', 'Assigned'],
            ['evidence_requested', 'Evidence requested'],
            ['escalated', 'Escalated'],
            ['resolved', 'Resolved'],
            ['dismissed', 'Dismissed'],
          ], (value) => {
            reviews.status = value;
            reviews.loaded = false;
            loadReviews(ctx, state);
          }, { id: 'acc-review-status', aria: 'Filter reviews by status' }))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'acc-review-severity' }, 'Severity')),
        h('div', { class: 'field-control' },
          dropdown(reviews.severity, [['all', 'All severities'], ...SEVERITY_OPTIONS], (value) => {
            reviews.severity = value;
            reviews.loaded = false;
            loadReviews(ctx, state);
          }, { id: 'acc-review-severity', aria: 'Filter reviews by severity' }))),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row' },
          button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: reviews.loading, onclick: () => loadReviews(ctx, state) }),
          h('span', { class: 'field-hint' },
            `${numberText(Number(pick(reviews.payload, 'total') ?? reviews.cases.length))} case${reviews.cases.length === 1 ? '' : 's'} in this view.`)))));

  if (!reviews.loaded && reviews.loading) return stack(filters, loadingRow('Loading review cases…'));
  if (!reviews.cases.length) {
    return stack(filters, empty('No review cases match this view. Cases appear here when a rule above is crossed by recorded activity.'));
  }
  return stack(filters, ...reviews.cases.map((entry) => reviewCard(ctx, state, entry)));
}

// ---- Export ----------------------------------------------------------------------------------

function exportUrl(ctx, format, range) {
  const guildId = ctx.data?.guild?.id;
  if (!guildId) return null;
  const params = new URLSearchParams({ format, range });
  return `/api/guilds/${encodeURIComponent(guildId)}/accountability/export?${params.toString()}`;
}

async function previewExport(ctx, state) {
  const exporting = state.exporting;
  if (exporting.loading) return;
  exporting.loading = true;
  exporting.error = null;
  ctx.refresh();
  try {
    const payload = await ctx.fetch(`/accountability/export?format=json&range=${encodeURIComponent(exporting.range)}`);
    exporting.preview = asObject(pick(payload, 'data')) ?? asObject(payload) ?? null;
    if (!exporting.preview) exporting.error = 'The server answered without a report body. Use a download link instead.';
  } catch (error) {
    exporting.error = error.message;
  } finally {
    exporting.loading = false;
    ctx.refresh();
  }
}

function exportTab(ctx, state) {
  const exporting = state.exporting;
  const csv = exportUrl(ctx, 'csv', exporting.range);
  const json = exportUrl(ctx, 'json', exporting.range);
  const preview = asObject(exporting.preview);
  const summary = asObject(pick(preview, 'summary')) ?? {};
  const bySource = asObject(pick(summary, 'activityBySource')) ?? {};
  const download = (href, label, iconName) => h('a', {
    class: 'btn btn-secondary',
    href: href ?? '#',
    download: true,
    'aria-disabled': href ? null : 'true',
    style: href ? null : { pointerEvents: 'none', opacity: '0.6' },
  }, icon(iconName), h('span', null, label));

  const reportGroup = h('div', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Report'),
      h('p', { class: 'group-intro' }, 'CSV opens in a spreadsheet. JSON keeps the full structure, including every case and evidence row.')),
    h('div', { class: 'group-body' },
      h('div', { class: 'field field-stacked' },
        h('span', { class: 'field-label' }, 'Date range'),
        rangeButtons(exporting.range, [['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days'], ['all', 'All time']], (value) => {
          exporting.range = value;
          exporting.preview = null;
          exporting.error = null;
          ctx.refresh();
        })),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row' },
          download(csv, 'Download CSV', 'download'),
          download(json, 'Download JSON', 'download'),
          button(exporting.loading ? 'Loading…' : 'Preview summary', {
            kind: 'ghost',
            small: true,
            icon: 'chart-column',
            disabled: exporting.loading,
            onclick: () => previewExport(ctx, state),
          })),
        !csv && h('p', { class: 'field-hint' }, 'Open this page from a server to get download links.')),
      h('div', { class: 'field field-stacked' },
        h('p', { class: 'staff-group-label' }, 'What the report contains'),
        h('ul', { style: { display: 'flex', flexDirection: 'column', gap: '4px', margin: 0, paddingLeft: '18px' } },
          h('li', null, 'Every staff member with recorded activity in the period, with counts by action and source.'),
          h('li', null, 'Every review case, its severity, status, evidence and audit trail.'),
          h('li', null, 'Totals split by source, so bot actions and Discord audit-log actions stay separate.')))));

  const previewGroup = summary.staffCount !== undefined && h('div', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Preview'),
      h('p', { class: 'group-intro' }, `Generated ${stamp(pick(preview, 'generatedAt'))} for ${text(pick(asObject(preview.range), 'label'), exporting.range)}.`)),
    h('div', { class: 'group-body' },
      facts([
        ['Staff', numberText(Number(summary.staffCount))],
        ['Recorded actions', numberText(Number(summary.activityCount))],
        ['Bot actions', numberText(Number(bySource.bot))],
        ['Audit-log actions', numberText(Number(bySource.discord_audit))],
        ['Open cases', numberText(Number(summary.openAlerts))],
        ['Cases in range', numberText(Number(summary.alertsInRange))],
      ]),
      h('p', { class: 'field-hint' }, text(pick(preview, 'note'), ''))));

  return stack(
    alert('info', 'file-text',
      h('p', null, 'A report lists recorded activity and review cases for the chosen period. It describes what happened; it does not judge a staff member.')),
    reportGroup,
    exporting.error && alert('error', 'triangle-alert', exporting.error),
    previewGroup);
}

// ---- Page ------------------------------------------------------------------------------------

export const accountabilityPage = {
  key: 'accountability',
  label: 'Staff Accountability',
  icon: 'shield-alert',
  group: 'Safety',
  intro: 'A deterministic record of what staff do with their tools: recorded actions, plain counted rules, and review cases for management. Nothing here is scored or guessed.',
  render(ctx) {
    const state = stateOf(ctx);
    const tab = state.tab;
    if (tab === 'feed' && !state.feed.loaded && !state.feed.loading && !state.feed.error) loadFeed(ctx, state);
    if (tab === 'feed' && !state.feed.options && !state.feed.optionsLoading) loadStaffOptions(ctx, state);

    const tabs = tabBar(tab, TAB_KEYS, (key) => {
      if (state.tab === key) return;
      state.tab = key;
      ctx.refresh({ focus: `acc-tab-${key}` });
    });

    let body;
    if (tab === 'feed') body = [feedFilters(ctx, state), feedTable(ctx, state)];
    else if (tab === 'staff') body = staffTab(ctx, state);
    else if (tab === 'rules') body = rulesTab(ctx, state);
    else if (tab === 'reviews') body = reviewsTab(ctx, state);
    else body = exportTab(ctx, state);

    return stack(tabs, body);
  },
};

// =============================================================================================
// Role Permissions (granular dashboard permissions for Discord roles)
//
// A manager gives one role a small set of dashboard actions. `hosting.control` is never grantable
// here: it is true only for instance owners, and the server strips it from every guild rule.
// =============================================================================================

const PERMISSION_CATEGORIES = [
  { key: 'moderation', label: 'Moderation' },
  { key: 'applications', label: 'Applications' },
  { key: 'monitoring', label: 'Monitoring' },
  { key: 'customization', label: 'Customization' },
  { key: 'modules', label: 'Modules' },
  { key: 'accountability', label: 'Accountability' },
  { key: 'security', label: 'Security' },
];

// Mirrors ACTION_PERMISSIONS in src/granular-perms.js, in display order.
const ACTION_CATALOG = [
  ['cases.view', 'View moderation cases', 'moderation'],
  ['cases.edit', 'Edit moderation cases', 'moderation'],
  ['cases.revoke', 'Revoke punishments', 'moderation'],
  ['punishments.execute', 'Punish members', 'moderation'],
  ['punishments.manage_presets', 'Manage punishment presets', 'moderation'],
  ['approvals.view', 'View approval requests', 'moderation'],
  ['approvals.act', 'Approve or deny requests', 'moderation'],
  ['approvals.configure', 'Configure approval rules', 'moderation'],
  ['members.view', 'View member profiles', 'moderation'],
  ['members.notes', 'Write member notes', 'moderation'],
  ['members.roles', 'Give and remove member roles', 'moderation'],
  ['tickets.view', 'View tickets', 'moderation'],
  ['tickets.manage', 'Manage tickets', 'moderation'],
  ['applications.view', 'View applications', 'applications'],
  ['applications.review', 'Review applications', 'applications'],
  ['applications.manage', 'Manage application forms', 'applications'],
  ['monitoring.view', 'View monitors', 'monitoring'],
  ['monitoring.manage', 'Manage monitors', 'monitoring'],
  ['statuspages.manage', 'Manage status pages', 'monitoring'],
  ['themes.manage', 'Change the theme', 'customization'],
  ['layout.manage', 'Change the dashboard layout', 'customization'],
  ['embeds.view', 'View embeds', 'customization'],
  ['embeds.edit', 'Send and edit embeds', 'customization'],
  ['embeds.webhooks', 'Use embed webhooks', 'customization'],
  ['modules.manage', 'Turn modules on and off', 'modules'],
  ['commands.manage', 'Manage custom commands', 'modules'],
  ['responses.edit', 'Edit auto responses', 'modules'],
  ['accountability.view', 'View accountability reports', 'accountability'],
  ['accountability.review', 'Review accountability reports', 'accountability'],
  ['accountability.configure', 'Configure accountability settings', 'accountability'],
  ['audit.view', 'View the audit log', 'accountability'],
  ['data.export', 'Export server data', 'security'],
  ['hosting.control', 'Control hosting', 'security'],
];

const ACTION_KEYS = ACTION_CATALOG.map(([key]) => key);
const ACTION_BY_KEY = new Map(ACTION_CATALOG.map(([key, label, category]) => [key, { key, label, category }]));

// The five one-click presets the page offers, mapped onto the server's preset keys.
const QUICK_PRESETS = [
  {
    key: 'instance_owner',
    label: 'Owner',
    grantable: false,
    note: 'Instance owners only. Includes hosting control.',
    actions: null,
  },
  {
    key: 'server_admin',
    label: 'Admin',
    grantable: false,
    note: 'Decided by Manage Server. Cannot be given to a role.',
    actions: null,
  },
  {
    key: 'moderator',
    label: 'Moderator',
    grantable: true,
    note: 'Run punishments, view cases, see member profiles.',
    actions: ['cases.view', 'punishments.execute', 'members.view', 'members.notes'],
    pages: { overview: 'view', moderation: 'view', members: 'view' },
  },
  {
    key: 'support_staff',
    label: 'Support',
    grantable: true,
    note: 'Run the ticket inbox and look members up.',
    actions: ['tickets.view', 'tickets.manage', 'members.view'],
    pages: { overview: 'view', tickets: 'edit', members: 'view' },
  },
  {
    key: 'viewer',
    label: 'Viewer',
    grantable: true,
    note: 'Read-only: view cases, members, tickets, applications, monitors and reports.',
    actions: ['cases.view', 'members.view', 'tickets.view', 'applications.view', 'monitoring.view', 'accountability.view', 'accountability.review', 'audit.view'],
    pages: { overview: 'view', moderation: 'view', members: 'view', tickets: 'view', applications: 'view', accountability: 'view', audit: 'view' },
  },
];

const ROLE_PRESET_OPTIONS = [
  ['senior_moderator', 'Senior moderator'],
  ['moderator', 'Moderator'],
  ['support_staff', 'Support staff'],
  ['application_reviewer', 'Application reviewer'],
  ['accountability_reviewer', 'Accountability reviewer'],
  ['custom', 'Custom'],
];

function permState(ctx) {
  return (ctx.ui.granularperms ??= {
    loaded: false,
    loading: false,
    error: null,
    saving: false,
    saved: null,
    draft: [],
    presetRole: '',
    savedAt: null,
    notice: null,
  });
}

function normaliseRoleRule(entry) {
  const roleId = String(pick(entry, 'roleId', 'role_id', 'role', 'id') ?? '');
  const actions = asArray(pick(entry, 'actions')).map(String).filter((key) => ACTION_BY_KEY.has(key));
  return {
    roleId,
    preset: String(pick(entry, 'preset') ?? 'custom'),
    actions,
    pages: asObject(pick(entry, 'pages')) ?? {},
  };
}

async function loadGranular(ctx, state) {
  if (state.loading) return;
  state.loading = true;
  state.error = null;
  ctx.refresh();
  try {
    const payload = await ctx.fetch('/permissions/granular');
    const rules = listFrom(payload, 'roles', 'rules', 'permissions', 'entries').map(normaliseRoleRule).filter((rule) => rule.roleId);
    state.draft = rules;
    state.saved = JSON.stringify(rules);
    state.loaded = true;
    state.notice = null;
  } catch (error) {
    state.error = error.message;
  } finally {
    state.loading = false;
    ctx.refresh();
  }
}

function dirtyPerms(state) {
  return state.saved !== JSON.stringify(state.draft);
}

function ruleFor(state, roleId) {
  let rule = state.draft.find((entry) => entry.roleId === roleId);
  if (!rule) {
    rule = { roleId, preset: 'custom', actions: [], pages: {} };
    state.draft = [...state.draft, rule];
  }
  return rule;
}

function setRule(state, roleId, patch) {
  state.draft = state.draft.map((entry) => (entry.roleId === roleId ? { ...entry, ...patch } : entry));
}

function toggleAction(state, roleId, key, on) {
  const rule = ruleFor(state, roleId);
  const actions = new Set(rule.actions);
  if (on) actions.add(key);
  else actions.delete(key);
  setRule(state, roleId, { actions: ACTION_KEYS.filter((candidate) => actions.has(candidate)), preset: 'custom' });
}

function applyPreset(state, roleId, presetKey) {
  const quick = QUICK_PRESETS.find((entry) => entry.key === presetKey);
  if (quick) {
    if (!quick.grantable) return;
    setRule(state, roleId, {
      preset: quick.key === 'viewer' ? 'custom' : quick.key,
      actions: (quick.actions ?? []).filter((key) => ACTION_BY_KEY.has(key)),
      pages: quick.pages ?? {},
    });
    return;
  }
  setRule(state, roleId, { preset: presetKey });
}

async function saveGranular(ctx, state) {
  if (state.saving || !dirtyPerms(state)) return;
  state.saving = true;
  ctx.refresh();
  try {
    const payload = await ctx.put('/permissions/granular', {
      roles: state.draft.map((entry) => ({
        roleId: entry.roleId,
        preset: entry.preset,
        actions: entry.actions,
        pages: entry.pages,
      })),
    });
    const saved = listFrom(payload, 'roles', 'rules', 'permissions');
    if (saved.length || payload) {
      state.draft = saved.length ? saved.map(normaliseRoleRule).filter((rule) => rule.roleId) : state.draft;
    }
    state.saved = JSON.stringify(state.draft);
    state.savedAt = Date.now();
    const stripped = asArray(pick(payload, 'stripped'));
    ctx.toast(stripped.includes('hosting.control') || pick(payload, 'strippedHosting')
      ? 'Saved. Hosting control was left out: only instance owners have it.'
      : 'Saved the role permissions.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    state.saving = false;
    ctx.refresh();
  }
}

function permissionGroup(ctx, state, rule, category) {
  const entries = ACTION_CATALOG.filter(([, , group]) => group === category.key);
  if (!entries.length) return null;
  return h('div', { class: 'field field-stacked staff-group' },
    h('p', { class: 'staff-group-label' }, category.label),
    h('div', { class: 'staff-pages', style: { gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' } },
      entries.map(([key, label]) => {
        const checked = rule.actions.includes(key);
        const restricted = key === 'hosting.control';
        const id = `gp-${rule.roleId}-${key.replace(/\./g, '-')}`;
        return h('label', { class: `staff-page-row${checked && !restricted ? ' is-granted' : ''}`, for: id, title: restricted ? 'Only instance owners have hosting control' : null },
          h('span', { class: 'staff-page-name' },
            icon(restricted ? 'lock' : checked ? 'check' : 'square', 'icon icon-xs'),
            h('span', null, label)),
          h('input', {
            type: 'checkbox',
            id,
            checked: checked && !restricted,
            disabled: restricted,
            'aria-label': `${label} for this role`,
            onchange: (event) => {
              toggleAction(state, rule.roleId, key, event.target.checked);
              ctx.refresh();
            },
          }));
      })));
}

function roleCard(ctx, state, rule) {
  const role = ctx.data?.roles?.find((entry) => entry.id === rule.roleId) ?? null;
  const name = role?.name ?? `Deleted role (${rule.roleId})`;
  const pageViews = Object.values(rule.pages ?? {}).filter((access) => access === 'view').length;
  const pageEdits = Object.values(rule.pages ?? {}).filter((access) => access === 'edit').length;

  return h('div', { class: 'group' },
    h('header', { class: 'group-head' },
      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
          role?.color && h('span', { class: 'chip-dot', style: { '--dot': role.color } }),
          h('h2', { class: 'group-title pixel' }, name)),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          dropdown(rule.preset, ROLE_PRESET_OPTIONS, (value) => {
            applyPreset(state, rule.roleId, value);
            ctx.refresh();
          }, { aria: `Preset for ${name}` }),
          button('Remove', {
            kind: 'ghost',
            small: true,
            icon: 'trash-2',
            onclick: () => {
              state.draft = state.draft.filter((entry) => entry.roleId !== rule.roleId);
              ctx.refresh();
            },
          }))),
      h('p', { class: 'group-intro' },
        `${rule.actions.length} action${rule.actions.length === 1 ? '' : 's'} · ${pageViews} page${pageViews === 1 ? '' : 's'} view-only · ${pageEdits} editable. Page access is granted on the Staff access page.`)),
    h('div', { class: 'group-body' },
      PERMISSION_CATEGORIES.map((category) => permissionGroup(ctx, state, rule, category))));
}

function presetBar(ctx, state) {
  const options = state.draft.map((entry) => {
    const role = ctx.data?.roles?.find((candidate) => candidate.id === entry.roleId);
    return [entry.roleId, role?.name ?? `Deleted role (${entry.roleId})`];
  });
  if (!options.length) return null;
  const target = options.some(([value]) => value === state.presetRole) ? state.presetRole : options[0][0];

  return h('div', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Role presets'),
      h('p', { class: 'group-intro' }, 'Apply a starting point to a role, then fine-tune the actions below. Presets are only a starting point: the server enforces every action individually.')),
    h('div', { class: 'group-body' },
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'gp-preset-role' }, 'Apply to role')),
        h('div', { class: 'field-control' },
          dropdown(target, options, (value) => {
            state.presetRole = value;
            ctx.refresh();
          }, { id: 'gp-preset-role', aria: 'Role to apply a preset to' }))),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row' },
          QUICK_PRESETS.map((preset) => button(preset.label, {
            kind: preset.grantable ? 'secondary' : 'ghost',
            small: true,
            icon: preset.grantable ? 'shield-check' : 'lock',
            title: preset.grantable ? preset.note : `${preset.note} It stays off.`,
            disabled: !preset.grantable,
            onclick: () => {
              applyPreset(state, target, preset.key);
              ctx.refresh();
            },
          }))),
        h('ul', { style: { display: 'flex', flexDirection: 'column', gap: '4px', margin: '10px 0 0', paddingLeft: '18px' } },
          QUICK_PRESETS.map((preset) => h('li', { class: 'field-hint' }, h('strong', null, `${preset.label}: `), preset.note))))));
}

export const granularPermsPage = {
  key: 'granularperms',
  label: 'Role Permissions',
  icon: 'lock',
  group: 'Server',
  managerOnly: true,
  intro: 'Give a Discord role a small, explicit set of dashboard actions. Nothing is inherited unless you grant it, and hosting control stays with instance owners only.',
  render(ctx) {
    const state = permState(ctx);
    if (!state.loaded && !state.loading && !state.error) loadGranular(ctx, state);
    if (state.error) return stack(errorBox(state.error, () => loadGranular(ctx, state)));
    if (!state.loaded) return stack(loadingRow('Loading role permissions…'));

    const assigned = new Set(state.draft.map((entry) => entry.roleId));
    const available = (ctx.data?.roles ?? []).filter((role) => !assigned.has(role.id) && role.id !== ctx.data?.guild?.id);

    const addBar = h('div', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Roles'),
        h('p', { class: 'group-intro' }, 'Only roles listed here get these actions. Members with Manage Server or Administrator always have full access to this server.')),
      h('div', { class: 'group-body' },
        h('div', { class: 'field field-stacked' },
          h('div', { class: 'action-row' },
            dropdown('', [['', 'Add a role…'], ...available.map((role) => [role.id, role.name])], (value) => {
              if (!value) return;
              ruleFor(state, value);
              state.presetRole = value;
              ctx.refresh();
            }, { id: 'gp-add-role', aria: 'Add a role to the permission matrix', disabled: available.length === 0 }),
            h('span', { class: 'field-hint' }, available.length ? 'Picking a role adds it with no actions selected.' : 'Every role already has a row.')),
        ),
        h('div', { class: 'field field-stacked' },
          h('p', { class: 'field-hint' }, 'hosting.control is restricted strictly to instance owners. It cannot be granted to a server role, and the server strips it on save even if a request asks for it.'))));

    const toolbarRow = toolbar(
      button(state.saving ? 'Saving…' : 'Save changes', {
        kind: 'primary',
        icon: 'check',
        disabled: state.saving || !dirtyPerms(state),
        onclick: () => saveGranular(ctx, state),
      }),
      button('Reload', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: state.loading || state.saving, onclick: () => loadGranular(ctx, state) }),
      button('Reset', {
        kind: 'ghost',
        small: true,
        icon: 'rotate-ccw',
        disabled: state.saving || !dirtyPerms(state),
        onclick: () => {
          state.draft = JSON.parse(state.saved);
          ctx.refresh();
        },
      }),
      h('span', { class: 'field-hint' },
        !dirtyPerms(state) && state.savedAt
          ? `Saved ${stamp(state.savedAt)}.`
          : dirtyPerms(state) ? 'Unsaved changes.' : 'No unsaved changes.'));

    return stack(
      alert('info', 'lock',
        h('p', null, 'Hosting control, logs, backups and updates belong to the bot instance, not to a server. No server role can ever hold them.')),
      toolbarRow,
      presetBar(ctx, state),
      state.draft.length ? stack(...state.draft.map((rule) => roleCard(ctx, state, rule))) : empty('No roles have dashboard actions yet. Add a role above to get started.'),
      addBar);
  },
};
