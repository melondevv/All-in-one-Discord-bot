// Layout & Widgets: a modular homepage canvas (drag, resize, duplicate, configure) plus the
// navigation editor. Every widget is drawn with live data from the server.
// Strict CSP: plain ES module, all DOM through h() from /ui.js, dynamic styles through CSSOM only.
//
// API contract (guild-scoped, reached through ctx.fetch → /api/guilds/:id/...):
//   GET    /platform/widgets/data                     → { data: { members, tickets, cases, … } }
//   GET    /platform/widgets/layout?scope=&roleId=    → { layout } | { scope, roleId, layout }
//   PUT    /platform/widgets/layout                   ← { scope, roleId, layout: { columns, widgets } }
//   GET    /platform/navigation                       → { navigation } | navigation
//   PUT    /platform/navigation                       ← { mode, landing, categories, items }
import { ago, alert, button, clone, duration, h, icon, md, number } from '/ui.js';

// ---- Shared styles --------------------------------------------------------------------------

const S = {
  card: { background: 'var(--panel)', border: '1px solid var(--line)' },
  stack: { display: 'flex', flexDirection: 'column', gap: '16px' },
  row: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
  spaced: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
  muted: { color: 'var(--stone)', fontSize: '13px' },
  tiny: { color: 'var(--stone-dim)', fontSize: '12px' },
  mono: { fontFamily: 'var(--mono)', fontSize: '12px', overflowWrap: 'anywhere' },
  pad: { padding: '14px 16px' },
  big: { fontFamily: 'var(--mono)', fontSize: '30px', lineHeight: '1.05', fontVariantNumeric: 'tabular-nums' },
  kicker: { color: 'var(--stone)', font: '11px/16px var(--mono)', letterSpacing: '0.08em', textTransform: 'uppercase' },
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const str = (value) => (value === null || value === undefined ? '' : String(value));
const numeric = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const pctOf = (value) => {
  const n = numeric(value);
  if (n === null) return null;
  return clamp(n <= 1 ? n * 100 : n, 0, 100);
};
const listOf = (value) => (Array.isArray(value) ? value.filter(Boolean) : []);
const objectOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const first = (...values) => values.find((value) => value !== undefined && value !== null && value !== '');
const isHttps = (value) => /^https:\/\/[^\s<>"']+$/i.test(str(value).trim());
const agoText = (value) => {
  const stamp = new Date(value ?? NaN).getTime();
  return Number.isFinite(stamp) ? ago(stamp) : '';
};
const getId = (() => {
  let seq = 0;
  return (type) => `w-${type}-${Date.now().toString(36)}-${(seq += 1).toString(36)}`;
})();

// ---- Widget catalogue (the 19 widget types) -------------------------------------------------

const WIDGET_TYPES = [
  { type: 'members_total', label: 'Total members', icon: 'users', group: 'Community', cols: 1, hint: 'Everyone in the server, bots included.' },
  { type: 'members_online', label: 'Online members', icon: 'radio', group: 'Community', cols: 1, hint: 'Members currently online, with the share of the server.' },
  { type: 'members_growth', label: 'Member growth', icon: 'chevrons-up', group: 'Community', cols: 1, hint: 'Net joins for the last few days.' },
  { type: 'tickets_active', label: 'Active tickets', icon: 'ticket', group: 'Staff', cols: 1, hint: 'Open tickets waiting on staff.' },
  { type: 'cases_recent', label: 'Recent cases', icon: 'gavel', group: 'Staff', cols: 2, hint: 'The latest moderation actions.' },
  { type: 'approvals_pending', label: 'Pending approvals', icon: 'hourglass', group: 'Staff', cols: 1, hint: 'Members waiting for a staff decision.' },
  { type: 'applications_pending', label: 'Pending applications', icon: 'file-text', group: 'Staff', cols: 1, hint: 'Applications that need a review.' },
  { type: 'staff_activity', label: 'Staff activity', icon: 'users', group: 'Staff', cols: 2, hint: 'Who handled the most cases recently.' },
  { type: 'monitoring', label: 'Server monitoring', icon: 'activity', group: 'System', cols: 1, hint: 'Live checks for the services you watch.' },
  { type: 'uptime', label: 'Bot uptime', icon: 'clock', group: 'System', cols: 1, hint: 'How long the bot has been running.' },
  { type: 'cpu', label: 'CPU', icon: 'activity', group: 'System', cols: 1, hint: 'Processor load on the host.' },
  { type: 'ram', label: 'RAM', icon: 'chart-column', group: 'System', cols: 1, hint: 'Memory used by the bot process.' },
  { type: 'logs_recent', label: 'Recent logs', icon: 'scroll-text', group: 'System', cols: 2, hint: 'The newest log lines from the bot.' },
  { type: 'announcements', label: 'Recent announcements', icon: 'megaphone', group: 'Community', cols: 1, hint: 'The latest posts from your announcement channels.' },
  { type: 'quick_actions', label: 'Quick actions', icon: 'zap', group: 'Community', cols: 2, hint: 'Shortcuts you pick yourself.' },
  { type: 'security_alerts', label: 'Security alerts', icon: 'shield-alert', group: 'System', cols: 1, hint: 'Raids, suspicious joins and automod spikes.' },
  { type: 'custom_text', label: 'Custom text', icon: 'file-text', group: 'Custom', cols: 1, hint: 'A note or rules summary written with Discord markdown.' },
  { type: 'custom_links', label: 'Custom links', icon: 'link', group: 'Custom', cols: 1, hint: 'Your own https:// links.' },
  { type: 'stats_chart', label: 'Charts & stats', icon: 'chart-column', group: 'Community', cols: 2, hint: 'A small bar chart for the metric you choose.' },
];

const TYPE_BY_ID = new Map(WIDGET_TYPES.map((w) => [w.type, w]));
const GROUPS = ['All', 'Community', 'Staff', 'System', 'Custom'];

const DEFAULT_WIDGETS = [
  { type: 'members_total', cols: 1 },
  { type: 'members_online', cols: 1 },
  { type: 'members_growth', cols: 1 },
  { type: 'quick_actions', cols: 2 },
  { type: 'tickets_active', cols: 1 },
  { type: 'cases_recent', cols: 2 },
  { type: 'announcements', cols: 1 },
  { type: 'monitoring', cols: 1 },
  { type: 'uptime', cols: 1 },
  { type: 'stats_chart', cols: 2 },
];

const DEFAULT_CONFIG = {
  members_growth: () => ({ showBars: true }),
  custom_text: () => ({ title: 'About this server', text: 'Write a short note here. Discord markdown such as **bold** and lists works.' }),
  custom_links: () => ({ links: [{ label: 'Website', url: 'https://example.com' }] }),
  quick_actions: () => ({ links: [] }),
  stats_chart: () => ({ metric: 'members' }),
};

function defaultConfig(type) {
  return { title: '', ...(DEFAULT_CONFIG[type]?.() ?? {}) };
}

function makeWidget(type, cols) {
  const info = TYPE_BY_ID.get(type) ?? WIDGET_TYPES[0];
  return { id: getId(info.type), type: info.type, cols: clamp(cols ?? info.cols, 1, 3), config: defaultConfig(info.type) };
}

function defaultLayout() {
  const seen = new Map();
  return {
    columns: 3,
    widgets: DEFAULT_WIDGETS.map((w) => {
      const n = (seen.get(w.type) ?? 0) + 1;
      seen.set(w.type, n);
      return { ...makeWidget(w.type, w.cols), id: `w-${w.type}-${n}` };
    }),
  };
}

function normalizeLayout(raw) {
  const source = objectOf(raw);
  const widgets = listOf(source.widgets)
    .map((entry) => {
      const item = objectOf(entry);
      const info = TYPE_BY_ID.get(str(item.type));
      if (!info) return null;
      const config = { ...defaultConfig(info.type), ...objectOf(item.config) };
      return {
        id: str(item.id) || getId(info.type),
        type: info.type,
        cols: clamp(Math.round(numeric(item.cols) ?? info.cols), 1, 3),
        config,
      };
    })
    .filter(Boolean);
  return { columns: clamp(Math.round(numeric(source.columns) ?? 3), 1, 3), widgets };
}

// ---- Live data ------------------------------------------------------------------------------

function seriesFrom(raw) {
  const source = objectOf(raw);
  if (Array.isArray(source)) {
    return source
      .map((row) => (typeof row === 'number' ? { label: '', value: row } : { label: str(row?.label ?? row?.day ?? row?.name), value: numeric(row?.value ?? row?.count) ?? 0 }))
      .filter((row) => Number.isFinite(row.value));
  }
  if (Array.isArray(source.labels) && Array.isArray(source.datasets) && source.datasets.length > 0) {
    const data = listOf(source.datasets[0].data).map((v) => numeric(v) ?? 0);
    return source.labels.map((label, i) => ({ label: str(label), value: data[i] ?? 0 }));
  }
  if (Array.isArray(source.series)) return seriesFrom(source.series);
  return [];
}

// Accepts the documented shape, the common aliases other routes use, and a bare payload.
function readWidgetData(ctx, raw) {
  const data = objectOf(objectOf(raw).data ?? raw);
  const guild = ctx.data?.guild ?? {};
  const stats = objectOf(ctx.data?.stats);
  const system = objectOf(data.system);
  const memory = objectOf(system.memory ?? data.memory);
  const members = objectOf(data.members);
  const growth = members.growth ?? data.memberGrowth ?? data.growth;
  const growthSeries = seriesFrom(growth);
  const growthDelta = numeric(growth) ?? (growthSeries.length ? growthSeries.reduce((sum, row) => sum + row.value, 0) : null);
  const cases = listOf(data.cases?.recent ?? data.recentCases ?? data.cases);
  const logs = listOf(data.logs?.recent ?? data.recentLogs ?? data.logs);
  const announcements = listOf(data.announcements?.recent ?? data.recentAnnouncements ?? data.announcements);
  const approvals = numeric(data.approvals?.pending ?? data.pendingApprovals ?? data.approvals);
  const applications = numeric(data.applications?.pending ?? data.pendingApplications ?? data.applications);
  const tickets = numeric(data.tickets?.active ?? data.tickets?.open ?? data.activeTickets ?? data.tickets);
  const staff = listOf(data.staff?.top ?? data.staffActivity ?? data.staff);
  const services = listOf(data.monitoring?.services ?? data.services);
  const security = listOf(data.security?.alerts ?? data.securityAlerts ?? data.security);
  const series = seriesFrom(data.charts ?? data.series ?? data.stats?.series);
  const chartSeries = series.length ? series : growthSeries;

  const totalMembers = numeric(first(members.total, members.count, data.memberCount, guild.memberCount));
  const onlineMembers = numeric(first(members.online, data.onlineMembers, data.presence?.online));
  const ramPercent = pctOf(first(memory.percent, memory.usedPercent, data.ram?.percent, data.ram));
  const ramUsed = numeric(first(memory.used, data.ram?.used));
  const ramTotal = numeric(first(memory.total, data.ram?.total));
  const uptimeSeconds = numeric(first(system.uptimeSeconds, data.uptime?.seconds, data.uptimeSeconds, system.uptime));
  const startedAt = first(system.startedAt, data.uptime?.startedAt, data.startedAt);

  return {
    totalMembers,
    onlineMembers,
    growthDelta,
    growthSeries,
    tickets,
    cases,
    approvals: approvals ?? numeric(stats.approvals),
    applications: applications ?? numeric(stats.applications),
    staff,
    services,
    security,
    logs,
    announcements,
    series: chartSeries,
    cpu: pctOf(first(system.cpu, system.cpuPercent, data.cpu?.percent, data.cpu)),
    ram: ramPercent,
    ramUsed,
    ramTotal,
    uptimeSeconds,
    startedAt,
    version: str(first(data.version, system.version)),
  };
}

// ---- Small chart pieces ---------------------------------------------------------------------

function meter(percent, color = 'var(--rind-pale)') {
  const safe = clamp(percent ?? 0, 0, 100);
  return h('div', { style: { height: '6px', background: 'var(--line)', overflow: 'hidden' } },
    h('span', { style: { display: 'block', height: '100%', width: `${safe}%`, background: color, transition: 'width 0.4s var(--ease-out)' } }));
}

function bars(values, { color = 'var(--rind-mid)', height = 38 } = {}) {
  const clean = values.map((v) => Math.abs(numeric(v) ?? 0)).slice(-14);
  const max = Math.max(1, ...clean);
  return h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: '3px', height: `${height}px`, marginTop: '8px' }, 'aria-hidden': 'true' },
    clean.map((v) => h('span', { style: { flex: '1', minWidth: '2px', height: `${Math.max(4, (v / max) * 100)}%`, background: color } })));
}

function emptyLine(text) {
  return h('p', { style: S.muted }, text);
}

function valueLine(value, unit) {
  return h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '6px' } },
    h('span', { style: S.big }, value),
    unit && h('span', { style: S.kicker }, unit));
}

function rowList(rows, renderRow, empty) {
  if (!rows.length) return emptyLine(empty);
  return h('ul', { style: { display: 'flex', flexDirection: 'column', gap: '7px', margin: 0, padding: 0, listStyle: 'none' } },
    rows.map(renderRow));
}

const LEVEL_TONE = {
  error: 'var(--flesh-lite)', fatal: 'var(--flesh-lite)', warn: 'var(--gold)', warning: 'var(--gold)',
  info: 'var(--sky)', debug: 'var(--stone-dim)', trace: 'var(--stone-dim)',
};

function toneDot(color) {
  return h('span', { style: { width: '7px', height: '7px', flex: 'none', borderRadius: '50%', background: color }, 'aria-hidden': 'true' });
}

// ---- Widget bodies --------------------------------------------------------------------------

const BODIES = {
  members_total(ctx, st, widget, view) {
    return [
      valueLine(view.totalMembers === null ? '—' : number(view.totalMembers), 'members'),
      view.growthDelta !== null && h('p', { style: { ...S.muted, marginTop: '6px' } },
        view.growthDelta >= 0 ? `+${number(view.growthDelta)}` : number(view.growthDelta), ' in the tracked period'),
    ];
  },
  members_online(ctx, st, widget, view) {
    const share = view.onlineMembers !== null && view.totalMembers ? (view.onlineMembers / view.totalMembers) * 100 : null;
    return [
      valueLine(view.onlineMembers === null ? '—' : number(view.onlineMembers), 'online'),
      share !== null && meter(share),
      h('p', { style: { ...S.muted, marginTop: '6px' } }, share === null ? 'Live presence is not available.' : `${share.toFixed(0)}% of ${number(view.totalMembers)} members`),
    ];
  },
  members_growth(ctx, st, widget, view) {
    const showBars = widget.config.showBars !== false;
    return [
      h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '8px' } },
        h('span', { style: S.big }, view.growthDelta === null ? '—' : view.growthDelta >= 0 ? `+${number(view.growthDelta)}` : number(view.growthDelta)),
        h('span', { style: S.kicker }, 'net joins')),
      showBars && (view.growthSeries.length
        ? bars(view.growthSeries.map((row) => row.value))
        : emptyLine('No daily growth recorded yet.')),
    ];
  },
  tickets_active(ctx, st, widget, view) {
    return [
      valueLine(view.tickets === null ? '—' : number(view.tickets), 'open'),
      h('p', { style: { ...S.muted, marginTop: '6px' } }, view.tickets ? 'Waiting on staff replies.' : 'Nothing is waiting. Good place to be.'),
    ];
  },
  cases_recent(ctx, st, widget, view) {
    const cases = view.cases.slice(0, 4);
    return rowList(cases, (entry) => {
      const action = str(entry.action ?? entry.type ?? 'Case');
      const target = str(entry.targetName ?? entry.target ?? entry.user ?? entry.userId ?? '');
      return h('li', { style: { display: 'flex', alignItems: 'baseline', gap: '8px' } },
        h('span', { class: 'badge badge-muted' }, action.slice(0, 12)),
        h('span', { style: { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, target || `Case ${str(entry.id ?? entry.case ?? '')}`),
        h('span', { style: S.tiny }, agoText(entry.at ?? entry.createdAt ?? entry.time)));
    }, 'No cases logged yet.');
  },
  approvals_pending(ctx, st, widget, view) {
    return [
      valueLine(view.approvals === null ? '—' : number(view.approvals), 'pending'),
      h('p', { style: { ...S.muted, marginTop: '6px' } }, view.approvals ? 'Members are waiting for a decision.' : 'No approvals are waiting.'),
    ];
  },
  applications_pending(ctx, st, widget, view) {
    return [
      valueLine(view.applications === null ? '—' : number(view.applications), 'to review'),
      h('p', { style: { ...S.muted, marginTop: '6px' } }, view.applications ? 'Open them in Applications.' : 'No applications are waiting.'),
    ];
  },
  staff_activity(ctx, st, widget, view) {
    const staff = view.staff.slice(0, 5);
    return rowList(staff, (entry, index) => {
      const name = str(entry.name ?? entry.userName ?? entry.staff ?? entry.user ?? `Staff ${index + 1}`);
      const count = numeric(first(entry.cases, entry.actions, entry.count, entry.total));
      return h('li', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
        h('span', { style: S.mono }, String(index + 1).padStart(2, '0')),
        h('span', { style: { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, name),
        h('span', { style: S.kicker }, count === null ? '—' : `${number(count)} actions`));
    }, 'No staff activity in the tracked period.');
  },
  monitoring(ctx, st, widget, view) {
    const services = view.services;
    const healthy = services.filter((s) => ['up', 'online', 'healthy', 'ok'].includes(str(s.status ?? s.state).toLowerCase())).length;
    return [
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
        toneDot(services.length && healthy === services.length ? 'var(--rind-pale)' : healthy ? 'var(--gold)' : 'var(--flesh-lite)'),
        h('span', { style: S.big }, services.length ? `${healthy}/${services.length}` : '—'),
        h('span', { style: S.kicker }, 'healthy')),
      services.length > 0 && h('ul', { style: { display: 'flex', flexDirection: 'column', gap: '6px', margin: '10px 0 0', padding: 0, listStyle: 'none' } },
        services.slice(0, 4).map((service) => h('li', { style: { display: 'flex', alignItems: 'center', gap: '7px' } },
          toneDot(['up', 'online', 'healthy', 'ok'].includes(str(service.status ?? service.state).toLowerCase()) ? 'var(--rind-pale)' : 'var(--flesh-lite)'),
          h('span', { style: { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, str(service.name ?? service.label ?? 'Service')),
          h('span', { style: S.tiny }, str(service.latencyMs ? `${Math.round(service.latencyMs)} ms` : service.status ?? ''))))),
    ];
  },
  uptime(ctx, st, widget, view) {
    const text = view.uptimeSeconds === null ? '—' : duration(Math.max(0, view.uptimeSeconds) * 1000);
    return [
      valueLine(text, 'since the last restart'),
      view.startedAt && h('p', { style: { ...S.muted, marginTop: '6px' } }, `Started ${agoText(view.startedAt) || 'recently'}.`),
      view.version && h('p', { style: S.tiny }, `Version ${view.version}`),
    ];
  },
  cpu(ctx, st, widget, view) {
    return [
      valueLine(view.cpu === null ? '—' : `${view.cpu.toFixed(0)}%`, 'processor'),
      view.cpu !== null && meter(view.cpu, view.cpu > 85 ? 'var(--flesh-lite)' : view.cpu > 60 ? 'var(--gold)' : 'var(--rind-pale)'),
      h('p', { style: { ...S.muted, marginTop: '6px' } }, 'Live load on the host running the bot.'),
    ];
  },
  ram(ctx, st, widget, view) {
    const used = view.ramUsed;
    const total = view.ramTotal;
    const size = (bytes) => {
      const n = numeric(bytes);
      if (n === null) return null;
      const mb = n / (1024 * 1024);
      return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
    };
    return [
      valueLine(view.ram === null ? '—' : `${view.ram.toFixed(0)}%`, 'memory'),
      view.ram !== null && meter(view.ram, view.ram > 90 ? 'var(--flesh-lite)' : 'var(--sky)'),
      h('p', { style: { ...S.muted, marginTop: '6px' } }, used !== null && total !== null ? `${size(used)} of ${size(total)}` : 'Resident memory of the bot process.'),
    ];
  },
  logs_recent(ctx, st, widget, view) {
    const logs = view.logs.slice(0, 6);
    return rowList(logs, (entry) => {
      const level = str(entry.level ?? entry.severity ?? 'info').toLowerCase();
      return h('li', { style: { display: 'flex', alignItems: 'baseline', gap: '8px' } },
        h('span', { style: { ...S.mono, color: LEVEL_TONE[level] ?? 'var(--stone)', minWidth: '44px' } }, level.toUpperCase().slice(0, 6)),
        h('span', { style: { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, str(entry.message ?? entry.text ?? entry.line)),
        h('span', { style: S.tiny }, agoText(entry.at ?? entry.time ?? entry.timestamp)));
    }, 'No log lines yet.');
  },
  announcements(ctx, st, widget, view) {
    const items = view.announcements.slice(0, 4);
    return rowList(items, (entry) => h('li', null,
      h('p', { style: { fontWeight: 500 } }, str(entry.title ?? entry.content ?? entry.text)),
      h('p', { style: S.tiny }, [entry.channel ? `#${str(entry.channel)}` : null, agoText(entry.at ?? entry.createdAt)].filter(Boolean).join(' · '))),
    'No announcements posted yet.');
  },
  quick_actions(ctx, st, widget, view) {
    const configured = listOf(widget.config.links).filter((link) => isHttps(link?.url));
    const fallback = [
      { label: 'Overview', href: '#', page: 'overview', icon: 'house' },
      { label: 'Members', href: '#', page: 'members', icon: 'users' },
      { label: 'Audit log', href: '#', page: 'audit', icon: 'history' },
    ];
    const canView = (key) => (typeof ctx.canView === 'function' ? ctx.canView(key) : true);
    const links = configured.length
      ? configured.map((link) => ({ label: str(link.label), href: str(link.url), icon: str(link.icon) || 'link', external: true }))
      : fallback.filter((link) => canView(link.page)).map((link) => ({
        label: link.label,
        href: typeof ctx.href === 'function' ? ctx.href(link.page) : '#',
        icon: link.icon,
      }));
    if (!links.length) return emptyLine('No shortcuts yet. Configure this widget to add some.');
    return h('div', { class: 'action-row' },
      links.map((link) => h('a', {
        class: 'btn btn-ghost btn-small',
        href: link.href,
        target: link.external ? '_blank' : null,
        rel: link.external ? 'noopener' : null,
      }, icon(link.icon, 'icon icon-xs'), h('span', null, link.label))));
  },
  security_alerts(ctx, st, widget, view) {
    const alerts = view.security.slice(0, 4);
    return rowList(alerts, (entry) => {
      const severity = str(entry.severity ?? entry.level ?? 'warning').toLowerCase();
      const color = severity === 'critical' || severity === 'error' ? 'var(--flesh-lite)' : severity === 'info' ? 'var(--sky)' : 'var(--gold)';
      return h('li', { style: { display: 'flex', alignItems: 'baseline', gap: '8px' } },
        toneDot(color),
        h('span', { style: { flex: '1', minWidth: '0' } }, str(entry.title ?? entry.message ?? entry.text)),
        h('span', { style: S.tiny }, agoText(entry.at ?? entry.time)));
    }, 'No security alerts. Everything looks quiet.');
  },
  custom_text(ctx, st, widget, view) {
    const title = str(widget.config.title).trim();
    const body = str(widget.config.text).trim();
    if (!title && !body) return emptyLine('Add a title and some text in Configure.');
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      title && h('p', { style: { fontWeight: 600 } }, title),
      body && h('div', { class: 'dc-md' }, md(body, ctx.names)));
  },
  custom_links(ctx, st, widget, view) {
    const links = listOf(widget.config.links);
    if (!links.length) return emptyLine('No links yet. Configure this widget to add some.');
    return h('ul', { style: { display: 'flex', flexDirection: 'column', gap: '7px', margin: 0, padding: 0, listStyle: 'none' } },
      links.map((link) => {
        const valid = isHttps(link?.url);
        return h('li', null,
          valid
            ? h('a', { href: str(link.url), target: '_blank', rel: 'noopener', style: { display: 'inline-flex', alignItems: 'center', gap: '7px' } },
              icon(str(link.icon) || 'link', 'icon icon-xs'), h('span', null, str(link.label) || str(link.url)))
            : h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '7px', color: 'var(--flesh-lite)' } },
              icon('triangle-alert', 'icon icon-xs'), h('span', null, `${str(link?.label) || 'Link'}: use an https:// address`)));
      }));
  },
  stats_chart(ctx, st, widget, view) {
    const metric = str(widget.config.metric);
    const rows = view.series;
    if (!rows.length) return emptyLine('No chart data yet.');
    const values = rows.map((row) => row.value);
    const total = values.reduce((sum, value) => sum + value, 0);
    return [
      h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '8px' } },
        h('span', { style: S.big }, number(total)),
        h('span', { style: S.kicker }, metric || 'total')),
      bars(values, { height: 48 }),
      h('div', { style: { display: 'flex', justifyContent: 'space-between', marginTop: '6px' } },
        h('span', { style: S.tiny }, rows[0]?.label ?? ''),
        h('span', { style: S.tiny }, rows[rows.length - 1]?.label ?? '')),
    ];
  },
};

// ---- Widget card ----------------------------------------------------------------------------

function widgetMeta(widget) {
  return TYPE_BY_ID.get(widget.type) ?? WIDGET_TYPES[0];
}

function widgetTitle(widget) {
  const override = str(widget.config?.title).trim();
  return override || widgetMeta(widget).label;
}

function moveItem(list, from, to) {
  const next = [...list];
  if (to < 0 || to >= next.length) return next;
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

function widgetCard(ctx, st, widget, view, index, total, { manage = true, compact = false } = {}) {
  const meta = widgetMeta(widget);
  const body = BODIES[meta.type]?.(ctx, st, widget, view) ?? emptyLine('This widget has no content.');
  const isOver = st.dragOver === widget.id;

  const control = (iconName, label, onclick, opts = {}) => button(null, {
    kind: 'ghost', icon: iconName, small: true, aria: label, title: label, onclick, ...opts,
  });

  const header = h('header', { style: { display: 'flex', alignItems: 'center', gap: '8px', padding: compact ? '9px 12px' : '10px 14px', borderBottom: '1px solid var(--line)' } },
    manage && h('span', {
      class: 'widget-grip',
      'aria-hidden': 'true',
      title: 'Drag to move',
      style: { display: 'inline-flex', color: 'var(--stone-dim)', cursor: 'grab' },
    }, icon('grip-vertical', 'icon icon-xs')),
    icon(meta.icon, 'icon icon-xs'),
    h('h3', { style: { flex: '1', minWidth: '0', fontSize: compact ? '13px' : '14px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, widgetTitle(widget)),
    manage && h('div', { style: { display: 'flex', alignItems: 'center', gap: '1px' }, role: 'group', 'aria-label': `${widgetTitle(widget)} controls` },
      control('chevron-up', 'Move up', () => {
        st.layout.widgets = moveItem(st.layout.widgets, index, index - 1);
        st.dirty = true;
        ctx.refresh({ focus: `widget-${widget.id}` });
      }, { disabled: index === 0 }),
      control('chevron-down', 'Move down', () => {
        st.layout.widgets = moveItem(st.layout.widgets, index, index + 1);
        st.dirty = true;
        ctx.refresh({ focus: `widget-${widget.id}` });
      }, { disabled: index === total - 1 })),
    manage && h('div', { style: { display: 'flex', gap: '2px' }, role: 'group', 'aria-label': `${widgetTitle(widget)} width` },
      [1, 2, 3].map((cols) => h('button', {
        type: 'button',
        class: `btn btn-ghost btn-small${widget.cols === cols ? ' is-active' : ''}`,
        'aria-label': `${cols} column${cols === 1 ? '' : 's'} wide`,
        'aria-pressed': String(widget.cols === cols),
        title: `${cols} column${cols === 1 ? '' : 's'} wide`,
        style: { minWidth: '26px', padding: '2px 4px', fontFamily: 'var(--mono)', color: widget.cols === cols ? 'var(--rind-pale)' : null },
        onclick: () => {
          widget.cols = cols;
          st.dirty = true;
          ctx.refresh();
        },
      }, String(cols)))),
    manage && control('copy', 'Duplicate widget', () => {
      const copy = clone(widget);
      copy.id = getId(copy.type);
      st.layout.widgets.splice(index + 1, 0, copy);
      st.dirty = true;
      ctx.refresh({ focus: `widget-${copy.id}` });
    }),
    manage && control('settings', 'Configure widget', () => {
      st.configuring = widget.id;
      ctx.refresh();
    }),
    manage && control('trash-2', 'Remove widget', () => {
      st.layout.widgets = st.layout.widgets.filter((item) => item.id !== widget.id);
      st.dirty = true;
      ctx.refresh();
    }));

  return h('article', {
    id: `widget-${widget.id}`,
    class: 'widget-card',
    'data-widget-id': widget.id,
    draggable: manage ? 'true' : null,
    'aria-label': widgetTitle(widget),
    tabindex: manage ? '-1' : null,
    style: {
      flex: `${widget.cols} 1 ${compact ? 190 : 240}px`,
      minWidth: '0',
      display: 'flex',
      flexDirection: 'column',
      background: 'var(--panel)',
      border: isOver ? '1px solid var(--rind-pale)' : '1px solid var(--line)',
      boxShadow: isOver ? '0 0 0 2px rgba(143, 209, 79, 0.24)' : null,
      opacity: st.dragId === widget.id ? '0.55' : null,
      transition: 'border-color 0.15s, box-shadow 0.15s, opacity 0.15s',
    },
    ondragstart: manage ? (e) => {
      st.dragId = widget.id;
      e.dataTransfer?.setData('text/plain', widget.id);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    } : null,
    ondragover: manage ? (e) => {
      if (!st.dragId || st.dragId === widget.id) return;
      e.preventDefault();
      if (st.dragOver !== widget.id) {
        st.dragOver = widget.id;
        e.currentTarget.style.setProperty('border-color', 'var(--rind-pale)');
        e.currentTarget.style.setProperty('box-shadow', '0 0 0 2px rgba(143, 209, 79, 0.24)');
      }
    } : null,
    ondragleave: manage ? () => {
      if (st.dragOver === widget.id) {
        st.dragOver = null;
        const node = document.getElementById(`widget-${widget.id}`);
        node?.style.setProperty('border-color', 'var(--line)');
        node?.style.removeProperty('box-shadow');
      }
    } : null,
    ondrop: manage ? (e) => {
      e.preventDefault();
      const dragId = st.dragId ?? e.dataTransfer?.getData('text/plain');
      st.dragId = null;
      st.dragOver = null;
      if (!dragId || dragId === widget.id) return;
      const from = st.layout.widgets.findIndex((item) => item.id === dragId);
      if (from < 0) return;
      st.layout.widgets = moveItem(st.layout.widgets, from, index);
      st.dirty = true;
      ctx.refresh({ focus: `widget-${widget.id}` });
    } : null,
    ondragend: manage ? () => {
      st.dragId = null;
      st.dragOver = null;
      ctx.refresh();
    } : null,
  },
  header,
  h('div', { style: { padding: compact ? '12px 12px 14px' : '14px 16px 16px', display: 'flex', flexDirection: 'column', gap: '2px', flex: '1', minHeight: '0' } }, body));
}

function widgetCanvas(ctx, st, view, { manage = true, limit = 0, compact = false } = {}) {
  const widgets = limit > 0 ? st.layout.widgets.slice(0, limit) : st.layout.widgets;
  if (!widgets.length) {
    return h('div', { class: 'empty' },
      h('p', null, 'This layout has no widgets yet.'),
      manage && button('Add your first widget', { kind: 'primary', icon: 'plus', onclick: () => openLibrary(ctx, st) }));
  }
  return h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'stretch', gap: compact ? '10px' : '14px' } },
    widgets.map((widget, index) => widgetCard(ctx, st, widget, view, index, widgets.length, { manage, compact })));
}

// ---- Library drawer -------------------------------------------------------------------------

function openLibrary(ctx, st) {
  st.library = true;
  st.librarySearch = '';
  st.libraryFilter = 'All';
  ctx.refresh();
}

function libraryCard(ctx, st, info) {
  const count = st.layout.widgets.filter((widget) => widget.type === info.type).length;
  const multiple = info.group === 'Custom' || info.type === 'quick_actions' || info.type === 'stats_chart' || info.type === 'custom_text' || info.type === 'custom_links';
  return h('button', {
    type: 'button',
    class: 'widget-library-card',
    'data-name': `${info.label} ${info.hint} ${info.group}`.toLowerCase(),
    'data-group': info.group,
    'aria-label': `Add ${info.label}`,
    style: {
      display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '6px', padding: '14px',
      border: '1px solid var(--line)', background: 'var(--void)', color: 'var(--bone)',
      textAlign: 'left', cursor: 'pointer',
    },
    onclick: () => {
      st.layout.widgets.push(makeWidget(info.type));
      st.dirty = true;
      st.library = false;
      ctx.refresh();
      ctx.toast(`${info.label} added to this layout.`, 'success');
    },
  },
  h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', fontWeight: 600 } }, icon(info.icon, 'icon icon-xs'), info.label),
  h('span', { style: S.muted }, info.hint),
  count > 0 && h('span', { style: S.tiny }, multiple ? `${count} already on this layout` : 'Already on this layout. Adding again makes a second copy.'));
}

function libraryDrawer(ctx, st) {
  const cards = h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '10px' } },
    WIDGET_TYPES.map((info) => libraryCard(ctx, st, info)));

  const search = h('input', {
    class: 'input', type: 'search', placeholder: 'Search widgets', 'aria-label': 'Search widgets', value: st.librarySearch ?? '',
    oninput: (e) => {
      st.librarySearch = e.target.value;
      apply();
    },
  });

  const filters = h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' }, role: 'group', 'aria-label': 'Widget groups' },
    GROUPS.map((name) => h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-small',
      'aria-pressed': String((st.libraryFilter ?? 'All') === name),
      style: { border: '1px solid var(--line)', color: (st.libraryFilter ?? 'All') === name ? 'var(--rind-pale)' : null },
      onclick: (e) => {
        st.libraryFilter = name;
        for (const node of filters.querySelectorAll('button')) {
          node.setAttribute('aria-pressed', String(node.textContent === name));
          node.style.setProperty('color', node.textContent === name ? 'var(--rind-pale)' : 'var(--bone)');
        }
        apply();
      },
    }, name)));

  const empty = h('p', { class: 'empty', hidden: true }, 'No widgets match that search.');
  function apply() {
    const query = str(st.librarySearch).trim().toLowerCase();
    const group = st.libraryFilter ?? 'All';
    let shown = 0;
    for (const node of cards.children) {
      const match = (group === 'All' || node.dataset.group === group) && (!query || node.dataset.name.includes(query));
      node.hidden = !match;
      if (match) shown += 1;
    }
    empty.hidden = shown > 0;
  }
  apply();

  const close = () => {
    st.library = false;
    ctx.refresh();
  };

  const dialog = h('dialog', {
    'aria-label': 'Widget library',
    style: {
      position: 'fixed', inset: '0 auto 0 0', margin: '0', padding: '0', height: '100%', maxHeight: '100%',
      width: 'min(560px, 100%)', border: '0', borderRight: '1px solid var(--line-strong)',
      background: 'var(--panel)', color: 'var(--bone)',
    },
    onclose: () => {
      if (st.library) {
        st.library = false;
        ctx.refresh();
      }
    },
  },
  h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%' } },
    h('header', { style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '16px 18px', borderBottom: '1px solid var(--line)' } },
      icon('plus'),
      h('div', { style: { flex: '1' } },
        h('h2', { class: 'pixel', style: { fontSize: '17px' } }, 'Widget library'),
        h('p', { style: S.muted }, 'Add any of the 19 widgets, then drag it into place.')),
      button(null, { kind: 'ghost', icon: 'x', aria: 'Close the widget library', onclick: () => dialog.close() })),
    h('div', { style: { padding: '14px 18px', display: 'flex', flexDirection: 'column', gap: '10px', borderBottom: '1px solid var(--line)' } }, search, filters),
    h('div', { style: { overflowY: 'auto', padding: '16px 18px 28px', display: 'flex', flexDirection: 'column', gap: '12px' } },
      cards,
      empty,
      h('p', { style: S.tiny }, 'Layouts are saved per scope. Changes here stay in this browser until you save.'))));

  queueMicrotask(() => {
    if (dialog.isConnected && !dialog.open) {
      dialog.showModal();
      search.focus();
    }
  });
  return dialog;
}

// ---- Configure dialog -----------------------------------------------------------------------

function configureDialog(ctx, st) {
  const widget = st.layout.widgets.find((item) => item.id === st.configuring);
  if (!widget) {
    st.configuring = null;
    return null;
  }
  const meta = widgetMeta(widget);
  const draft = clone(widget.config);

  const textField = (label, value, oninput, { placeholder, multiline, rows = 4, max } = {}) => h('div', { class: 'field field-stacked' },
    h('label', { class: 'field-label' }, label),
    h(multiline ? 'textarea' : 'input', {
      class: 'input', value, placeholder, maxlength: max, rows: multiline ? rows : null,
      spellcheck: multiline ? 'true' : null, autocomplete: 'off',
      oninput: (e) => oninput(e.target.value),
    }));

  const fields = [];
  if (meta.type !== 'custom_text') fields.push(textField('Widget title', draft.title ?? '', (value) => { draft.title = value; }, { placeholder: meta.label, max: 80 }));

  if (meta.type === 'custom_text') {
    fields.push(textField('Title', draft.title ?? '', (value) => { draft.title = value; }, { max: 80, placeholder: 'About this server' }));
    fields.push(textField('Text', draft.text ?? '', (value) => { draft.text = value; }, { multiline: true, rows: 6, max: 2000, placeholder: 'Discord markdown works.' }));
  }
  if (meta.type === 'members_growth') {
    fields.push(h('label', { style: { ...S.row, gap: '8px' } },
      h('input', { type: 'checkbox', role: 'switch', class: 'switch', checked: draft.showBars !== false, onchange: (e) => { draft.showBars = e.target.checked; } }),
      h('span', null, 'Show the daily bars')));
  }
  if (meta.type === 'stats_chart') {
    const options = ['members', 'messages', 'tickets', 'cases', 'joins'];
    fields.push(h('div', { class: 'field' },
      h('label', { class: 'field-label' }, 'Metric label'),
      h('select', { class: 'select', onchange: (e) => { draft.metric = e.target.value; } },
        options.map((value) => h('option', { value, selected: (draft.metric ?? 'members') === value }, value[0].toUpperCase() + value.slice(1))))));
  }

  if (meta.type === 'custom_links' || meta.type === 'quick_actions') {
    const links = Array.isArray(draft.links) ? draft.links : (draft.links = []);
    const rows = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });
    const paintRows = () => {
      rows.replaceChildren();
      if (!links.length) {
        rows.append(h('p', { style: S.muted }, 'No links yet.'));
        return;
      }
      links.forEach((link, index) => {
        const label = h('input', { class: 'input', value: str(link.label), placeholder: 'Label', 'aria-label': `Link ${index + 1} label`,
          oninput: (e) => { link.label = e.target.value; } });
        const url = h('input', { class: 'input mono', value: str(link.url), placeholder: 'https://example.com', 'aria-label': `Link ${index + 1} address`, spellcheck: 'false', autocomplete: 'off',
          oninput: (e) => { link.url = e.target.value; } });
        rows.append(h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' } },
          label, url,
          button(null, { kind: 'ghost', small: true, icon: 'trash-2', aria: `Remove link ${index + 1}`, title: 'Remove link', onclick: () => { links.splice(index, 1); paintRows(); } })));
      });
    };
    paintRows();
    fields.push(h('div', { class: 'field field-stacked' },
      h('span', { class: 'field-label' }, 'Links'),
      h('p', { class: 'field-hint' }, 'Only https:// addresses are shown on the homepage.'),
      rows,
      button('Add link', { kind: 'ghost', small: true, icon: 'plus', onclick: () => { links.push({ label: '', url: 'https://' }); paintRows(); } })));
  }

  const close = () => {
    st.configuring = null;
    ctx.refresh();
  };
  const dialog = h('dialog', {
    'aria-label': `Configure ${meta.label}`,
    style: {
      position: 'fixed', inset: '0 auto 0 0', margin: '0', padding: '0', height: '100%', maxHeight: '100%',
      width: 'min(480px, 100%)', border: '0', borderRight: '1px solid var(--line-strong)',
      background: 'var(--panel)', color: 'var(--bone)',
    },
    onclose: () => {
      if (st.configuring) {
        st.configuring = null;
        ctx.refresh();
      }
    },
  },
  h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%' } },
    h('header', { style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '16px 18px', borderBottom: '1px solid var(--line)' } },
      icon(meta.icon),
      h('div', { style: { flex: '1' } },
        h('h2', { class: 'pixel', style: { fontSize: '17px' } }, meta.label),
        h('p', { style: S.muted }, meta.hint)),
      button(null, { kind: 'ghost', icon: 'x', aria: 'Close configure', onclick: () => dialog.close() })),
    h('div', { style: { overflowY: 'auto', padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '14px' } }, fields),
    h('footer', { style: { display: 'flex', gap: '8px', padding: '14px 18px', borderTop: '1px solid var(--line)' } },
      button('Apply', {
        kind: 'primary', icon: 'check',
        onclick: () => {
          widget.config = draft;
          st.dirty = true;
          st.configuring = null;
          dialog.close();
          ctx.refresh();
        },
      }),
      button('Cancel', { kind: 'ghost', onclick: () => dialog.close() }))));

  queueMicrotask(() => {
    if (dialog.isConnected && !dialog.open) dialog.showModal();
  });
  return dialog;
}

// ---- Layout tab -----------------------------------------------------------------------------

function scopePicker(ctx, st) {
  const scope = ctx.isManager ? (st.scope ?? 'server') : 'personal';
  if (!ctx.isManager) {
    return h('div', { style: S.row },
      h('span', { style: S.kicker }, 'Personal layout'),
      h('span', { style: S.muted }, 'You can shape your own homepage. Server and role layouts need the Manage Server permission.'));
  }
  const options = [
    ['personal', 'My view', 'Only you see this layout.'],
    ['role', 'Role layout', 'Everyone with a chosen role sees this layout.'],
    ['server', 'Server default', 'The fallback every member sees.'],
  ];
  const control = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Layout scope' },
    options.map(([value, label, hint]) => h('label', { class: 'seg', title: hint },
      h('input', {
        type: 'radio', name: 'widget-scope', value, checked: scope === value,
        onchange: () => {
          st.scope = value;
          st.loaded = false;
          st.layout = null;
          st.dirty = false;
          loadLayout(ctx, st);
          ctx.refresh();
        },
      }),
      h('span', null, label))));
  const roleSelect = scope === 'role' && h('select', {
    class: 'select', style: { maxWidth: '220px' }, 'aria-label': 'Role for this layout',
    onchange: (e) => {
      st.roleId = e.target.value || null;
      st.loaded = false;
      st.layout = null;
      st.dirty = false;
      loadLayout(ctx, st);
      ctx.refresh();
    },
  },
  h('option', { value: '' }, 'Pick a role'),
  (ctx.data?.roles ?? []).filter((role) => !role.managed).map((role) => h('option', { value: role.id, selected: st.roleId === role.id }, role.name)));

  return h('div', { style: { ...S.row, gap: '14px' } }, control, roleSelect);
}

function widgetToolbar(ctx, st) {
  const dirty = Boolean(st.dirty);
  return h('div', { style: { ...S.spaced, padding: '12px 16px', border: '1px solid var(--line)', background: 'var(--void)', flexWrap: 'wrap' } },
    h('div', { style: S.row },
      icon('layout-dashboard', 'icon icon-xs'),
      h('span', { style: { fontWeight: 600 } }, 'Homepage canvas'),
      dirty && h('span', { class: 'badge badge-warning' }, 'Unsaved')),
    h('div', { class: 'action-row' },
      button('Add widget', { kind: 'secondary', icon: 'plus', disabled: !st.layout || st.layout.widgets.length >= 40, onclick: () => openLibrary(ctx, st) }),
      button(st.saving ? 'Saving…' : 'Save layout', {
        kind: 'primary', icon: st.saving ? 'loader-circle' : 'check', disabled: st.saving || !dirty,
        onclick: () => saveLayout(ctx, st),
      }),
      button('Reset layout', {
        kind: 'ghost', icon: 'rotate-ccw', disabled: st.saving,
        title: 'Back to the default widget set',
        onclick: () => resetLayout(ctx, st),
      })));
}

function layoutLoading(st) {
  return h('div', { style: { ...S.card, ...S.pad, display: 'flex', alignItems: 'center', gap: '10px' } },
    icon('loader-circle', 'icon spin'),
    h('p', null, st.loading ? 'Loading your layout…' : 'Loading layout data…'));
}

async function loadLayout(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  const params = new URLSearchParams({ scope: st.scope });
  if (st.scope === 'role' && st.roleId) params.set('roleId', st.roleId);
  try {
    const payload = await ctx.fetch(`/platform/widgets/layout?${params}`);
    const raw = payload?.layout ?? payload?.navigation ?? payload?.scopes?.[st.scope] ?? payload;
    st.layout = normalizeLayout(Array.isArray(raw?.widgets) ? raw : raw ? objectOf(raw) : null);
    if (!st.layout.widgets.length) st.layout = defaultLayout();
    st.loaded = true;
  } catch (error) {
    st.error = error.message;
    st.layout = defaultLayout();
    st.loaded = true;
  } finally {
    st.loading = false;
    if (st.layout) ctx.refresh();
  }
}

async function loadData(ctx, st, { quiet = false } = {}) {
  if (st.dataLoading) return;
  st.dataLoading = true;
  if (!quiet) ctx.refresh();
  try {
    const payload = await ctx.fetch('/platform/widgets/data');
    st.raw = payload;
    st.view = readWidgetData(ctx, payload);
    st.dataAt = Date.now();
    st.dataError = null;
  } catch (error) {
    st.dataError = error.message;
    if (!st.view) st.view = readWidgetData(ctx, {});
  } finally {
    st.dataLoading = false;
    ctx.refresh();
  }
}

async function saveLayout(ctx, st) {
  if (st.saving) return;
  st.saving = true;
  ctx.refresh();
  try {
    const body = { scope: st.scope, roleId: st.scope === 'role' ? st.roleId : null, layout: { columns: st.layout.columns, widgets: st.layout.widgets } };
    const payload = await ctx.put('/platform/widgets/layout', body);
    if (payload?.layout?.widgets) st.layout = normalizeLayout(payload.layout);
    st.dirty = false;
    ctx.toast('Layout saved. The homepage uses it from now on.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.saving = false;
    ctx.refresh();
  }
}

async function resetLayout(ctx, st) {
  st.layout = defaultLayout();
  st.dirty = true;
  await saveLayout(ctx, st);
}

function scopeNote(st) {
  if (st.scope === 'personal') return 'This layout is only yours.';
  if (st.scope === 'role') return 'Everyone with the chosen role sees this layout.';
  return 'Every member sees this layout unless a role layout matches first.';
}

function widgetsTab(ctx, st) {
  if (!st.loaded) return [widgetToolbar(ctx, st), layoutLoading(st)];
  if (st.error) {
    return [
      alert('warn', 'triangle-alert', `The widget layout could not be loaded: ${st.error}. The default layout is shown.`),
      widgetToolbar(ctx, st),
      h('p', { style: S.tiny }, scopeNote(st)),
      st.view && widgetCanvas(ctx, st, st.view),
    ];
  }
  return [
    alert('info', 'info', 'Drag a widget by its handle, or use the arrow buttons. Every widget can be up to three columns wide.',
      st.dataAt ? ` Live data refreshed ${ago(st.dataAt)}.` : ''),
    st.dataError && alert('warn', 'activity', `Live data is unavailable: ${st.dataError}`),
    widgetToolbar(ctx, st),
    h('p', { style: S.tiny }, scopeNote(st)),
    st.view ? widgetCanvas(ctx, st, st.view) : layoutLoading(st),
  ];
}

// ---- Navigation editor ----------------------------------------------------------------------

const NAV_ICONS = [
  'house', 'layout-dashboard', 'palette', 'sliders-horizontal', 'gavel', 'shield-alert', 'scroll-text', 'hand',
  'user-plus', 'chevrons-up', 'star', 'mouse-pointer-click', 'lightbulb', 'message-square-text', 'messages-square',
  'calendar', 'hash', 'chart-column', 'gift', 'ticket', 'music', 'mic', 'code', 'zap', 'activity', 'radio',
  'megaphone', 'bell', 'pin', 'dices', 'gamepad-2', 'trophy', 'terminal', 'settings', 'bot', 'link', 'users',
  'clock', 'tag', 'file-text', 'layout-template', 'history', 'coins', 'crown',
];

const DEFAULT_NAV = {
  mode: 'sidebar',
  landing: 'overview',
  categories: [
    { id: 'server', label: 'Server' },
    { id: 'safety', label: 'Safety' },
    { id: 'community', label: 'Community' },
    { id: 'tools', label: 'Tools' },
  ],
  items: [
    { id: 'overview', kind: 'page', page: 'overview', label: 'Overview', icon: 'layout-dashboard', category: 'server', hidden: false },
    { id: 'insights', kind: 'page', page: 'insights', label: 'Insights', icon: 'chart-column', category: 'server', hidden: false },
    { id: 'appearance', kind: 'page', page: 'appearance', label: 'Appearance', icon: 'palette', category: 'server', hidden: false },
    { id: 'modules', kind: 'page', page: 'modules', label: 'Modules', icon: 'sliders-horizontal', category: 'server', hidden: false },
    { id: 'audit', kind: 'page', page: 'audit', label: 'Audit log', icon: 'history', category: 'server', hidden: false },
    { id: 'staff', kind: 'page', page: 'staff', label: 'Staff', icon: 'users', category: 'server', hidden: false },
    { id: 'moderation', kind: 'page', page: 'moderation', label: 'Moderation', icon: 'gavel', category: 'safety', hidden: false },
    { id: 'automod', kind: 'page', page: 'automod', label: 'Automod', icon: 'shield-alert', category: 'safety', hidden: false },
    { id: 'honeypot', kind: 'page', page: 'honeypot', label: 'Honeypot trap', icon: 'shield-alert', category: 'safety', hidden: false },
    { id: 'logging', kind: 'page', page: 'logging', label: 'Logging', icon: 'scroll-text', category: 'safety', hidden: false },
    { id: 'welcome', kind: 'page', page: 'welcome', label: 'Welcome', icon: 'hand', category: 'community', hidden: false },
    { id: 'invites', kind: 'page', page: 'invites', label: 'Invites', icon: 'user-plus', category: 'community', hidden: false },
    { id: 'leveling', kind: 'page', page: 'leveling', label: 'Leveling', icon: 'chevrons-up', category: 'community', hidden: false },
    { id: 'rolemenus', kind: 'page', page: 'rolemenus', label: 'Role menus', icon: 'mouse-pointer-click', category: 'community', hidden: false },
    { id: 'suggestions', kind: 'page', page: 'suggestions', label: 'Suggestions', icon: 'lightbulb', category: 'community', hidden: false },
    { id: 'autoresponder', kind: 'page', page: 'autoresponder', label: 'Auto responses', icon: 'message-square-text', category: 'community', hidden: false },
    { id: 'tickets', kind: 'page', page: 'tickets', label: 'Tickets', icon: 'ticket', category: 'tools', hidden: false },
    { id: 'embeds', kind: 'page', page: 'embeds', label: 'Embed studio', icon: 'layout-template', category: 'tools', hidden: false },
    { id: 'schedules', kind: 'page', page: 'schedules', label: 'Schedules', icon: 'calendar-clock', category: 'tools', hidden: false },
    { id: 'monitoring', kind: 'page', page: 'monitoring', label: 'Monitoring', icon: 'activity', category: 'tools', hidden: false },
    { id: 'music', kind: 'page', page: 'music', label: 'Music', icon: 'music', category: 'tools', hidden: false },
  ],
};

const NAV_MODES = [
  ['sidebar', 'Sidebar', 'menu', 'Page names in a list with group titles.'],
  ['compact', 'Compact', 'layout-dashboard', 'Icons only. Names appear on hover.'],
  ['topbar', 'Topbar', 'layout-template', 'One row across the top of the page.'],
];

function normalizeNavigation(raw) {
  const source = objectOf(objectOf(raw).navigation ?? raw);
  const mode = NAV_MODES.some(([value]) => value === source.mode) ? source.mode : 'sidebar';
  const categories = listOf(source.categories)
    .map((entry, index) => ({ id: str(entry?.id) || `cat-${index + 1}`, label: str(entry?.label ?? entry?.name) || `Group ${index + 1}` }))
    .filter((entry) => entry.label);
  const known = new Set(categories.map((entry) => entry.id));
  const items = listOf(source.items)
    .map((entry, index) => {
      const item = objectOf(entry);
      const kind = item.kind === 'link' ? 'link' : 'page';
      const category = known.has(str(item.category)) ? str(item.category) : (categories[0]?.id ?? null);
      return {
        id: str(item.id) || `${kind}-${index + 1}`,
        kind,
        page: kind === 'page' ? str(item.page ?? item.key ?? item.id) : '',
        label: str(item.label ?? item.name) || (kind === 'link' ? 'Link' : 'Page'),
        icon: NAV_ICONS.includes(str(item.icon)) ? str(item.icon) : (kind === 'link' ? 'external-link' : 'file-text'),
        url: kind === 'link' ? str(item.url) : '',
        hidden: Boolean(item.hidden),
        category,
      };
    })
    .filter((item) => item.kind === 'page' || item.url !== '');
  const fallback = {
    ...clone(DEFAULT_NAV),
    categories: categories.length ? categories : clone(DEFAULT_NAV.categories),
    items: items.length ? items : clone(DEFAULT_NAV.items),
  };
  if (!source.items) return { mode: source.mode ? mode : DEFAULT_NAV.mode, landing: str(source.landing) || DEFAULT_NAV.landing, categories: fallback.categories, items: fallback.items };
  return { mode, landing: str(source.landing) || items.find((item) => item.kind === 'page')?.page || 'overview', categories: fallback.categories, items: fallback.items };
}

function navModePicker(ctx, st) {
  return h('div', { style: S.row },
    h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Navigation layout' },
      NAV_MODES.map(([value, label, iconName, hint]) => h('label', { class: 'seg', title: hint },
        h('input', { type: 'radio', name: 'nav-mode', value, checked: st.nav.mode === value, onchange: () => { st.nav.mode = value; st.navDirty = true; ctx.refresh(); } }),
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, icon(iconName, 'icon icon-xs'), label)))));
}

function navIconSelect(item, onChange) {
  return h('select', {
    class: 'select', 'aria-label': `Icon for ${item.label}`, style: { maxWidth: '170px' },
    onchange: (e) => onChange(e.target.value),
  }, NAV_ICONS.map((name) => h('option', { value: name, selected: item.icon === name }, name)));
}

function navItemRow(ctx, st, item, index, total) {
  const touched = () => {
    st.navDirty = true;
  };
  const move = (to) => {
    const from = st.nav.items.findIndex((entry) => entry.id === item.id);
    st.nav.items = moveItem(st.nav.items, from, to);
    st.navDirty = true;
    ctx.refresh({ focus: `nav-item-${item.id}` });
  };
  const categorySelect = h('select', {
    class: 'select', 'aria-label': `Group for ${item.label}`, style: { maxWidth: '170px' },
    onchange: (e) => {
      item.category = e.target.value || null;
      touched();
    },
  },
  h('option', { value: '' }, 'No group'),
  st.nav.categories.map((category) => h('option', { value: category.id, selected: item.category === category.id }, category.label)));

  const labelInput = h('input', {
    class: 'input', value: item.label, maxlength: 40, 'aria-label': `Name of ${item.label}`, id: `nav-item-${item.id}-label`,
    oninput: (e) => {
      item.label = e.target.value;
      touched();
    },
  });

  return h('div', {
    id: `nav-item-${item.id}`,
    draggable: 'true',
    style: {
      display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', padding: '10px 12px',
      border: '1px solid var(--line)', background: item.hidden ? 'var(--void)' : 'var(--panel)',
      opacity: item.hidden ? '0.65' : null,
    },
    ondragstart: (e) => {
      st.navDrag = item.id;
      e.dataTransfer?.setData('text/plain', item.id);
    },
    ondragover: (e) => {
      if (!st.navDrag || st.navDrag === item.id) return;
      e.preventDefault();
    },
    ondrop: (e) => {
      e.preventDefault();
      const dragId = st.navDrag;
      st.navDrag = null;
      if (!dragId || dragId === item.id) return;
      const from = st.nav.items.findIndex((entry) => entry.id === dragId);
      if (from < 0) return;
      st.nav.items = moveItem(st.nav.items, from, index);
      st.navDirty = true;
      ctx.refresh();
    },
    ondragend: () => {
      st.navDrag = null;
    },
  },
  h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', color: 'var(--stone-dim)', cursor: 'grab' } }, icon('grip-vertical', 'icon icon-xs')),
  icon(item.kind === 'link' ? 'link' : 'file-text', 'icon icon-xs'),
  h('div', { style: { minWidth: '120px', flex: '1 1 140px' } }, labelInput),
  item.kind === 'link' && h('input', {
    class: 'input mono', value: item.url, placeholder: 'https://example.com', spellcheck: 'false', autocomplete: 'off',
    'aria-label': `Address for ${item.label}`, style: { flex: '2 1 200px' },
    oninput: (e) => {
      item.url = e.target.value;
      touched();
    },
  }),
  navIconSelect(item, (value) => { item.icon = value; touched(); }),
  categorySelect,
  h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '13px' } },
    h('input', {
      type: 'checkbox', role: 'switch', class: 'switch', checked: !item.hidden,
      'aria-label': `Show ${item.label}`,
      onchange: (e) => {
        item.hidden = !e.target.checked;
        touched();
        ctx.refresh();
      },
    }),
    h('span', null, item.hidden ? 'Hidden' : 'Shown')),
  h('div', { style: { display: 'flex', gap: '2px' } },
    button(null, { kind: 'ghost', small: true, icon: 'chevron-up', aria: 'Move up', title: 'Move up', disabled: index === 0, onclick: () => move(index - 1) }),
    button(null, { kind: 'ghost', small: true, icon: 'chevron-down', aria: 'Move down', title: 'Move down', disabled: index === total - 1, onclick: () => move(index + 1) }),
    item.kind === 'link' && button(null, {
      kind: 'ghost', small: true, icon: 'trash-2', aria: `Remove ${item.label}`, title: 'Remove link',
      onclick: () => {
        st.nav.items = st.nav.items.filter((entry) => entry.id !== item.id);
        st.navDirty = true;
        ctx.refresh();
      },
    })));
}

function navPreview(ctx, st) {
  const shown = st.nav.items.filter((item) => !item.hidden);
  const groups = st.nav.categories.map((category) => ({ ...category, items: shown.filter((item) => item.category === category.id) }));
  const loose = shown.filter((item) => !item.category);
  if (loose.length) groups.push({ id: 'loose', label: 'More', items: loose });

  const linkNode = (item) => h('span', {
    style: {
      display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '5px 8px', color: 'var(--stone)',
      fontSize: '13px', minWidth: 0,
    },
  },
  icon(item.icon, 'icon icon-xs'),
  st.nav.mode !== 'compact' && h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.label),
  item.kind === 'link' && st.nav.mode !== 'compact' && icon('external-link', 'icon icon-xs'));

  const body = st.nav.mode === 'topbar'
    ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px', padding: '8px', border: '1px solid var(--line)', background: 'var(--void)' } }, shown.map(linkNode))
    : st.nav.mode === 'compact'
      ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(38px, 1fr))', gap: '4px', padding: '8px', border: '1px solid var(--line)', background: 'var(--void)' } },
        shown.map((item) => h('span', { title: item.label, style: { display: 'grid', placeItems: 'center', width: '36px', height: '36px', border: '1px solid var(--line)', color: 'var(--stone)' } }, icon(item.icon, 'icon icon-xs'))))
      : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '10px', border: '1px solid var(--line)', background: 'var(--void)' } },
        groups.filter((group) => group.items.length > 0).map((category) => {
          const collapsed = st.collapsed.has(category.id);
          return h('div', null,
            h('button', {
              type: 'button',
              style: { display: 'flex', alignItems: 'center', gap: '6px', width: '100%', border: 0, background: 'none', color: 'var(--stone-dim)', font: '11px/16px var(--mono)', letterSpacing: '0.08em', textTransform: 'uppercase', cursor: 'pointer', padding: '2px 0' },
              'aria-expanded': String(!collapsed),
              onclick: () => {
                if (collapsed) st.collapsed.delete(category.id);
                else st.collapsed.add(category.id);
                ctx.refresh();
              },
            },
            icon(collapsed ? 'chevron-right' : 'chevron-down', 'icon icon-xs'),
            category.label),
            !collapsed && h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px', marginTop: '3px' } }, category.items.map(linkNode)));
        }));

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
    h('p', { style: S.kicker }, `Preview · ${NAV_MODES.find(([value]) => value === st.nav.mode)?.[1] ?? 'Sidebar'}`),
    body,
    h('p', { style: S.tiny }, `The dashboard opens on ${st.nav.items.find((item) => item.kind === 'page' && item.page === st.nav.landing)?.label ?? 'the first page'}.`));
}

function navToolbar(ctx, st) {
  return h('div', { style: { ...S.spaced, padding: '12px 16px', border: '1px solid var(--line)', background: 'var(--void)' } },
    h('div', { style: S.row },
      icon('menu', 'icon icon-xs'),
      h('span', { style: { fontWeight: 600 } }, 'Navigation'),
      st.navDirty && h('span', { class: 'badge badge-warning' }, 'Unsaved')),
    h('div', { class: 'action-row' },
      button(st.navSaving ? 'Saving…' : 'Save navigation', {
        kind: 'primary', icon: st.navSaving ? 'loader-circle' : 'check', disabled: st.navSaving || !st.navDirty,
        onclick: () => saveNavigation(ctx, st),
      }),
      button('Reset', {
        kind: 'ghost', icon: 'rotate-ccw', disabled: st.navSaving,
        onclick: () => resetNavigation(ctx, st),
      })));
}

async function loadNavigation(ctx, st) {
  if (st.navLoading) return;
  st.navLoading = true;
  ctx.refresh();
  try {
    const payload = await ctx.fetch('/platform/navigation');
    st.nav = normalizeNavigation(payload);
    st.navError = null;
  } catch (error) {
    st.nav = normalizeNavigation(DEFAULT_NAV);
    st.navError = error.message;
  } finally {
    st.navLoading = false;
    st.navDirty = false;
    ctx.refresh();
  }
}

async function saveNavigation(ctx, st) {
  const invalid = st.nav.items.filter((item) => item.kind === 'link' && !isHttps(item.url));
  if (invalid.length) {
    ctx.toast(`${invalid[0].label || 'A link'}: use an https:// address.`, 'error');
    return;
  }
  st.navSaving = true;
  ctx.refresh();
  try {
    const body = {
      mode: st.nav.mode,
      landing: st.nav.landing,
      categories: st.nav.categories,
      items: st.nav.items.map(({ id, kind, page, label, icon, url, hidden, category }) => ({ id, kind, page, label, icon, url, hidden, category })),
    };
    const payload = await ctx.put('/platform/navigation', body);
    if (payload?.navigation) st.nav = normalizeNavigation(payload);
    st.navDirty = false;
    ctx.toast('Navigation saved. Reload the dashboard to see it.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.navSaving = false;
    ctx.refresh();
  }
}

async function resetNavigation(ctx, st) {
  st.nav = normalizeNavigation(DEFAULT_NAV);
  st.navDirty = true;
  await saveNavigation(ctx, st);
}

function navigationTab(ctx, st) {
  if (!ctx.isManager) {
    return alert('info', 'lock', 'Only managers and the owner can change the navigation. You can still use My view on the widgets tab.');
  }
  if (st.navLoading || !st.nav) {
    return h('div', { style: { ...S.card, ...S.pad, display: 'flex', alignItems: 'center', gap: '10px' } },
      icon('loader-circle', 'icon spin'), h('p', null, 'Loading the navigation…'));
  }

  const landingOptions = st.nav.items.filter((item) => item.kind === 'page' && !item.hidden);
  const landing = h('select', {
    class: 'select', 'aria-label': 'Default landing page', style: { maxWidth: '260px' },
    onchange: (e) => {
      st.nav.landing = e.target.value;
      st.navDirty = true;
    },
  }, landingOptions.map((item) => h('option', { value: item.page, selected: st.nav.landing === item.page }, item.label)));

  const newCategory = h('input', {
    class: 'input', placeholder: 'Group name', maxlength: 32, 'aria-label': 'New group name', id: 'nav-new-category',
  });
  const addCategory = () => {
    const label = newCategory.value.trim();
    if (!label) return;
    const id = `cat-${Date.now().toString(36)}`;
    st.nav.categories.push({ id, label });
    st.navDirty = true;
    newCategory.value = '';
    ctx.refresh({ focus: 'nav-new-category' });
  };

  const linkLabel = h('input', { class: 'input', placeholder: 'Label', maxlength: 40, 'aria-label': 'New link label', id: 'nav-new-link-label' });
  const linkUrl = h('input', { class: 'input mono', placeholder: 'https://example.com', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'New link address', id: 'nav-new-link-url' });
  const linkCategory = h('select', { class: 'select', 'aria-label': 'New link group' },
    h('option', { value: '' }, 'No group'),
    st.nav.categories.map((category) => h('option', { value: category.id }, category.label)));
  const addLink = () => {
    const label = linkLabel.value.trim();
    const url = linkUrl.value.trim();
    if (!label || !isHttps(url)) {
      ctx.toast('A custom link needs a name and an https:// address.', 'error');
      return;
    }
    st.nav.items.push({ id: `link-${Date.now().toString(36)}`, kind: 'link', page: '', label, icon: 'external-link', url, hidden: false, category: linkCategory.value || null });
    st.navDirty = true;
    linkLabel.value = '';
    linkUrl.value = '';
    ctx.refresh({ focus: 'nav-new-link-label' });
  };

  return [
    navToolbar(ctx, st),
    st.navError && alert('warn', 'triangle-alert', `Saved navigation could not be loaded: ${st.navError}. The defaults are shown.`),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '16px', alignItems: 'start' } },
      h('div', { style: S.stack },
        h('section', { style: S.card },
          h('header', { style: { padding: '12px 16px', borderBottom: '1px solid var(--line)' } },
            h('h2', { style: { fontSize: '14px', fontWeight: 600 } }, 'Layout mode')),
          h('div', { style: { padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: '10px' } },
            navModePicker(ctx, st),
            h('div', { style: { ...S.row, gap: '10px' } },
              h('span', { style: { fontSize: '14px' } }, 'Default landing page'),
              landing))),
        h('section', { style: S.card },
          h('header', { style: { padding: '12px 16px', borderBottom: '1px solid var(--line)' } },
            h('h2', { style: { fontSize: '14px', fontWeight: 600 } }, `Items (${st.nav.items.length})`)),
          h('div', { style: { padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: '8px' } },
            st.nav.items.map((item, index) => navItemRow(ctx, st, item, index, st.nav.items.length)))),
        h('section', { style: S.card },
          h('header', { style: { padding: '12px 16px', borderBottom: '1px solid var(--line)' } },
            h('h2', { style: { fontSize: '14px', fontWeight: 600 } }, 'Groups')),
          h('div', { style: { padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: '10px' } },
            st.nav.categories.map((category) => h('div', { style: { ...S.row, gap: '8px' } },
              h('input', {
                class: 'input', value: category.label, maxlength: 32, 'aria-label': `Group name ${category.label}`,
                oninput: (e) => {
                  category.label = e.target.value;
                  st.navDirty = true;
                },
              }),
              button(null, {
                kind: 'ghost', small: true, icon: 'trash-2', aria: `Remove group ${category.label}`, title: 'Remove group',
                onclick: () => {
                  st.nav.categories = st.nav.categories.filter((entry) => entry.id !== category.id);
                  for (const item of st.nav.items) if (item.category === category.id) item.category = null;
                  st.navDirty = true;
                  ctx.refresh();
                },
              }))),
            h('div', { style: { ...S.row, gap: '8px' } }, newCategory, button('Add group', { kind: 'ghost', small: true, icon: 'plus', onclick: addCategory })))),
        h('section', { style: S.card },
          h('header', { style: { padding: '12px 16px', borderBottom: '1px solid var(--line)' } },
            h('h2', { style: { fontSize: '14px', fontWeight: 600 } }, 'Custom link')),
          h('div', { style: { padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: '8px' } },
            linkLabel,
            linkUrl,
            h('div', { style: S.row }, linkCategory, button('Add link', { kind: 'ghost', small: true, icon: 'external-link', onclick: addLink }))))),
      h('div', { style: S.stack },
        navPreview(ctx, st),
        h('p', { style: S.tiny }, 'Hidden pages keep their settings. A custom link leaves the dashboard for another site.'))),
  ];
}

// ---- Page -----------------------------------------------------------------------------------

const TABS = [
  ['widgets', 'Modular homepage widgets', 'layout-dashboard'],
  ['navigation', 'Navigation editor', 'menu'],
];

export const layoutBuilderPage = {
  key: 'layout',
  module: null,
  label: 'Layout & Widgets',
  icon: 'layout-dashboard',
  group: 'Server',
  intro: 'Build the homepage from modular widgets with live server data, then shape the navigation members see.',

  render(ctx) {
    const st = (ctx.ui.layout ??= {
      tab: 'widgets',
      scope: ctx.isManager ? 'server' : 'personal',
      roleId: null,
      layout: null,
      raw: null,
      view: null,
      loaded: false,
      loading: false,
      error: null,
      dirty: false,
      saving: false,
      dataLoading: false,
      dataError: null,
      dataAt: 0,
      library: false,
      librarySearch: '',
      libraryFilter: 'All',
      configuring: null,
      dragId: null,
      dragOver: null,
      nav: null,
      navLoading: false,
      navError: null,
      navDirty: false,
      navSaving: false,
      navDrag: null,
      collapsed: new Set(),
    });

    if (!st.loaded && !st.loading && !st.error) loadLayout(ctx, st);
    if (!st.view && !st.dataLoading && !st.dataError) loadData(ctx, st, { quiet: true });
    if (ctx.isManager && !st.nav && !st.navLoading && !st.navError) loadNavigation(ctx, st);

    const tabLabel = (key) => TABS.find(([value]) => value === key)?.[1] ?? key;
    const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Layout sections', style: { margin: '0 0 4px' },
      onkeydown: (e) => {
        const keys = TABS.map(([key]) => key);
        const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
        if (!step) return;
        const next = keys[(keys.indexOf(st.tab) + step + keys.length) % keys.length];
        st.tab = next;
        ctx.refresh({ focus: `layout-tab-${next}` });
      } },
    TABS.map(([key, label]) => h('button', {
      type: 'button', role: 'tab', class: 'tab', id: `layout-tab-${key}`,
      'aria-selected': String(st.tab === key), 'aria-controls': `layout-panel-${key}`,
      tabindex: st.tab === key ? '0' : '-1',
      onclick: () => {
        st.tab = key;
        ctx.refresh();
      },
    }, label)));

    const panel = h('div', { id: `layout-panel-${st.tab}`, role: 'tabpanel', 'aria-labelledby': `layout-tab-${st.tab}`, style: { paddingTop: '12px' } },
      st.tab === 'widgets'
        ? [scopePicker(ctx, st), ...widgetsTab(ctx, st)]
        : navigationTab(ctx, st));

    const extras = [];
    if (st.library) extras.push(libraryDrawer(ctx, st));
    if (st.configuring) extras.push(configureDialog(ctx, st));

    return [
      h('header', { style: { ...S.spaced, marginBottom: '6px' } },
        h('p', { style: S.muted }, 'Changes here only affect the dashboard. Bot messages are unaffected.'),
        h('p', { style: S.tiny }, `${tabLabel(st.tab)}`)),
      tabs,
      panel,
      extras,
    ];
  },
};

// ---- Reusable homepage section --------------------------------------------------------------

export function renderWidgetDashboard(ctx, { limit = 8, title = 'Homepage widgets', compact = true } = {}) {
  const st = (ctx.ui.widgetDashboard ??= {
    loaded: false,
    loading: false,
    layout: null,
    view: null,
    raw: null,
    dataAt: 0,
    error: null,
    dataError: null,
    dataLoading: false,
  });

  if (!st.loaded && !st.loading && !st.error) {
    st.loading = true;
    const params = new URLSearchParams({ scope: ctx.isManager ? 'server' : 'personal' });
    ctx.fetch(`/platform/widgets/layout?${params}`)
      .then((payload) => {
        const raw = payload?.layout ?? payload?.scopes?.[ctx.isManager ? 'server' : 'personal'] ?? payload;
        st.layout = normalizeLayout(raw);
        if (!st.layout.widgets.length) st.layout = defaultLayout();
        st.loaded = true;
      })
      .catch((error) => {
        st.layout = defaultLayout();
        st.error = error.message;
        st.loaded = true;
      })
      .finally(() => {
        st.loading = false;
        ctx.refresh();
      });
  }

  if (!st.view && !st.dataLoading) {
    st.dataLoading = true;
    ctx.fetch('/platform/widgets/data')
      .then((payload) => {
        st.raw = payload;
        st.view = readWidgetData(ctx, payload);
        st.dataAt = Date.now();
        st.dataError = null;
      })
      .catch((error) => {
        st.dataError = error.message;
        st.view = readWidgetData(ctx, {});
      })
      .finally(() => {
        st.dataLoading = false;
        ctx.refresh();
      });
  }

  const manage = typeof ctx.canView === 'function' && ctx.canView('layout') && typeof ctx.href === 'function'
    ? h('a', { class: 'btn btn-ghost btn-small', href: ctx.href('layout') }, icon('settings', 'icon icon-xs'), h('span', null, 'Manage layout'))
    : null;

  const section = h('section', { class: 'widget-dashboard', style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
    h('header', { style: S.spaced },
      h('div', { style: S.row },
        icon('layout-dashboard', 'icon icon-xs'),
        h('h2', { class: 'pixel', style: { fontSize: '15px' } }, title),
        st.dataAt > 0 && h('span', { style: S.tiny }, `Updated ${ago(st.dataAt)}`)),
      h('div', { class: 'action-row' },
        manage,
        button(null, { kind: 'ghost', small: true, icon: st.dataLoading ? 'loader-circle' : 'refresh-cw', aria: 'Refresh widget data', title: 'Refresh', disabled: st.dataLoading, onclick: () => loadData(ctx, st) }))),
    st.error && alert('warn', 'triangle-alert', `The homepage layout could not be loaded: ${st.error}. Showing the default widgets.`),
    st.dataError && alert('warn', 'activity', `Live widget data is unavailable: ${st.dataError}`),
    !st.layout || !st.view
      ? h('div', { style: { ...S.card, ...S.pad, display: 'flex', alignItems: 'center', gap: '10px' } }, icon('loader-circle', 'icon spin'), h('p', null, 'Loading widgets…'))
      : widgetCanvas(ctx, st, st.view, { manage: false, limit, compact }));

  return section;
}
