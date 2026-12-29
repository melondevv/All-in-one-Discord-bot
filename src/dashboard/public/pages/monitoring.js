// Uptime monitoring ("Monitoring") and public status pages ("Status Pages") dashboard pages.
// Strict CSP: plain ES module, DOM built with h() and document.createElementNS, styles set through
// CSSOM only (style: { ... } objects), no inline style attributes and no third-party hosts.
import { ago, alert, button, channelOptions, duration, embedRoot, field, h, icon, number } from '/ui.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

// ---- Shared helpers -------------------------------------------------------------------------

function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'style') {
      for (const [name, v] of Object.entries(value)) node.style.setProperty(name, String(v));
      continue;
    }
    node.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const agoText = (value) => {
  const stamp = new Date(value ?? NaN).getTime();
  return Number.isFinite(stamp) ? ago(stamp) : '';
};
const limitOf = (limits, key) => {
  const value = limits?.[key];
  return typeof value === 'number' ? value : (typeof value?.max === 'number' ? value.max : null);
};
const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const percent = (value) => {
  const n = num(value);
  if (n === null) return null;
  const pct = n <= 1 ? n * 100 : n;
  return clamp(pct, 0, 100);
};
const pctText = (value, digits = 2) => {
  const pct = percent(value);
  return pct === null ? '—' : `${pct.toFixed(digits).replace(/\.?0+$/, '')}%`;
};
const msText = (value) => {
  const n = num(value);
  if (n === null) return '—';
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)} s`;
};
const timeText = (value) => {
  const date = new Date(value ?? NaN);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const dateText = (value) => {
  const date = new Date(value ?? NaN);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};
const isoOrNull = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const toLocalInput = (value) => {
  const date = new Date(value ?? NaN);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
const fromLocalInput = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const slugify = (value) => String(value ?? '')
  .toLowerCase()
  .replace(/['’]/g, '')
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 48);
const isHex = (value) => /^#[0-9a-f]{6}$/i.test(String(value ?? ''));
const isDiscordCdn = (value) => /^https:\/\/cdn\.discordapp\.com\/[^\s<>"']+$/i.test(String(value ?? '').trim());
const parseCodes = (value) => String(value ?? '')
  .split(/[\s,]+/)
  .map((part) => Number.parseInt(part, 10))
  .filter((n) => Number.isInteger(n) && n >= 100 && n <= 599)
  .slice(0, 8);

const S = {
  card: { background: 'var(--panel)', border: '1px solid var(--line)' },
  row: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
  rowTop: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '16px' },
  stack: { display: 'flex', flexDirection: 'column', gap: '16px' },
  muted: { color: 'var(--stone)', fontSize: '13px' },
  mono: { fontFamily: 'var(--mono)', fontSize: '13px', overflowWrap: 'anywhere' },
  dot: (color) => ({ width: '9px', height: '9px', flex: 'none', borderRadius: '50%', background: color, boxShadow: `0 0 0 3px color-mix(in srgb, ${color} 22%, transparent)` }),
  pad: { padding: '16px 20px' },
  chipRow: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' },
  bar: { height: '6px', background: 'var(--line)', overflow: 'hidden' },
  barFill: (pct, color) => ({ height: '100%', width: `${clamp(pct, 0, 100)}%`, background: color, transition: 'width 0.4s var(--ease-out)' }),
};

const TONE = {
  up: { color: 'var(--rind-pale)', label: 'Online', badge: 'badge-success', icon: 'check' },
  degraded: { color: 'var(--gold)', label: 'Degraded', badge: 'badge-warning', icon: 'triangle-alert' },
  down: { color: 'var(--flesh-lite)', label: 'Offline', badge: 'badge-error', icon: 'shield-alert' },
  maintenance: { color: 'var(--sky)', label: 'Maintenance', badge: 'badge-info', icon: 'hourglass' },
  paused: { color: 'var(--stone)', label: 'Paused', badge: 'badge-muted', icon: 'pause' },
  unknown: { color: 'var(--stone-dim)', label: 'No data yet', badge: 'badge-muted', icon: 'circle-help' },
};

function tone(status) {
  return TONE[status] ?? TONE.unknown;
}

function dot(status, size = 9) {
  const t = tone(status);
  return h('span', {
    style: { ...S.dot(t.color), width: `${size}px`, height: `${size}px` },
    'aria-hidden': 'true',
  });
}

function badge(label, cls, iconName) {
  return h('span', { class: `badge ${cls}`, style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } },
    iconName && icon(iconName, 'icon icon-xs'), label);
}

function chip(label, iconName, toneVar) {
  return h('span', {
    style: {
      display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '2px 8px', minHeight: '24px',
      border: '1px solid var(--line-strong)', background: 'var(--void)', color: toneVar ?? 'var(--bone)',
      fontSize: '12px', fontFamily: 'var(--mono)',
    },
  }, iconName && icon(iconName, 'icon icon-xs'), label);
}

function emptyState(iconName, title, text, ...actions) {
  return h('div', { style: { ...S.card, padding: '36px 24px', textAlign: 'center' } },
    h('div', { style: { display: 'flex', justifyContent: 'center', color: 'var(--stone-dim)', marginBottom: '10px' } }, icon(iconName, 'icon icon-title')),
    h('p', { style: { fontWeight: 600, marginBottom: '4px' } }, title),
    h('p', { style: { ...S.muted, maxWidth: '56ch', margin: '0 auto' } }, text),
    actions.length > 0 && h('div', { class: 'action-row', style: { justifyContent: 'center', marginTop: '14px' } }, actions));
}

function loadingLine(text) {
  return h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), text);
}

// ---- Form controls (local, so the page works without a settings store) -----------------------

function optionsNodes(options) {
  return options.map((o) => (o.options
    ? h('optgroup', { label: o.group }, optionsNodes(o.options))
    : h('option', { value: o.value ?? '', disabled: o.disabled }, o.label)));
}

function textField(id, label, hint, value, onInput, { multiline, rows = 3, placeholder, mono, type = 'text', required, max, stacked } = {}) {
  const control = h(multiline ? 'textarea' : 'input', {
    class: `input${mono === false ? '' : ' mono'}`, id, type: multiline ? null : type,
    rows: multiline ? rows : null, placeholder, required, maxlength: max, spellcheck: 'false', autocomplete: 'off',
    value: value ?? '', oninput: (e) => onInput(e.target.value),
  });
  return field({ id, label, hint, control, stacked: stacked || multiline });
}

function numberField(id, label, hint, value, onInput, { min, max, step = 1, unit, placeholder, stacked } = {}) {
  const control = h('div', { class: 'with-unit' },
    h('input', {
      class: 'input input-number mono', id, type: 'number', min, max, step, inputmode: 'numeric', placeholder,
      value: value ?? '', oninput: (e) => onInput(Number.isNaN(e.target.valueAsNumber) ? null : e.target.valueAsNumber),
    }),
    unit && h('span', { class: 'unit' }, unit));
  return field({ id, label, hint, control, stacked });
}

function selectField(id, label, hint, value, options, onChange, { none = null, stacked } = {}) {
  const select = h('select', { class: 'select', id, onchange: (e) => onChange(e.target.value || null) },
    none !== null && h('option', { value: '' }, none),
    optionsNodes(options));
  select.value = value ?? '';
  return field({ id, label, hint, control: select, stacked });
}

function toggleField(id, label, hint, checked, onChange) {
  return field({
    id, label, hint,
    control: h('input', {
      type: 'checkbox', role: 'switch', class: 'switch', id, checked,
      onchange: (e) => onChange(e.target.checked),
    }),
  });
}

function colorField(id, label, hint, value, onInput) {
  const picker = h('input', { type: 'color', class: 'swatch', id, value: value ?? '#4e8b32', 'aria-label': `${label}: pick a color`,
    oninput: (e) => onInput(e.target.value) });
  const hex = h('input', { class: 'input mono input-hex', id: `${id}-hex`, value: value ?? '', maxlength: 7, spellcheck: 'false', autocomplete: 'off',
    'aria-label': `${label}: hex value`, oninput: (e) => {
      const v = e.target.value.trim();
      if (/^#[0-9a-f]{6}$/i.test(v)) picker.value = v.toLowerCase();
      onInput(v);
    } });
  return field({ id: `${id}-hex`, label, hint, control: h('div', { class: 'color-control' }, picker, hex) });
}

function checkboxList(name, options, selected, onChange) {
  const set = new Set(selected);
  return h('div', { role: 'group', 'aria-label': name, style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '4px', maxHeight: '220px', overflowY: 'auto', border: '1px solid var(--line)', background: 'var(--void)', padding: '8px' } },
    options.map((option) => h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 6px', fontSize: '13px' } },
      h('input', {
        type: 'checkbox', value: option.value, checked: set.has(option.value),
        onchange: (e) => {
          if (e.target.checked) set.add(option.value);
          else set.delete(option.value);
          onChange([...set]);
        },
      }),
      h('span', null, option.label))));
}

// ---- Timeline helpers ------------------------------------------------------------------------

function niceMax(value) {
  if (!Number.isFinite(value) || value <= 0) return 4;
  if (value <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(value));
  const scaled = value / pow;
  const step = scaled <= 1.2 ? 1.2 : scaled <= 2 ? 2 : scaled <= 2.5 ? 2.5 : scaled <= 5 ? 5 : 10;
  return Math.ceil(step * pow);
}

function formatAxis(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

// A small line chart drawn with createElementNS. `points` is [{ at, value, ok }].
function lineChart(points, { label, tone: color, fill, unit, emptyText, format = msText }) {
  const usable = points.filter((p) => Number.isFinite(p.value) && !Number.isNaN(new Date(p.at ?? NaN).getTime()));
  if (usable.length < 2) {
    return h('p', { class: 'empty', style: { ...S.muted, padding: '10px 0', border: '0' } }, emptyText ?? 'Not enough checks yet to draw a graph.');
  }
  const width = 600;
  const height = 170;
  const pad = { top: 12, right: 12, bottom: 24, left: 44 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const maxY = niceMax(Math.max(...usable.map((p) => p.value)));
  const len = usable.length;
  const xAt = (i) => pad.left + (len <= 1 ? plotW / 2 : (i / (len - 1)) * plotW);
  const yAt = (v) => pad.top + plotH - (clamp(v, 0, maxY) / maxY) * plotH;

  const layers = [];
  for (const frac of [0, 0.5, 1]) {
    const y = pad.top + plotH * (1 - frac);
    layers.push(
      svgEl('line', { class: frac === 0 ? 'chart-axis-base' : 'chart-grid', x1: pad.left, y1: y.toFixed(1), x2: width - pad.right, y2: y.toFixed(1) }),
      svgEl('text', { class: 'chart-label', x: pad.left - 8, y: (y + 4).toFixed(1), 'text-anchor': 'end' }, formatAxis(maxY * frac)));
  }

  const ticks = len <= 3 ? usable.map((_, i) => i) : [0, Math.floor((len - 1) / 2), len - 1];
  for (const i of ticks) {
    layers.push(svgEl('text', {
      class: 'chart-label',
      x: xAt(i).toFixed(1),
      y: height - 6,
      'text-anchor': i === 0 ? 'start' : i === len - 1 ? 'end' : 'middle',
    }, dateText(usable[i].at)));
  }

  const line = usable.map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)} ${yAt(p.value).toFixed(1)}`).join(' ');
  const baseY = (pad.top + plotH).toFixed(1);
  const area = `${line} L${xAt(len - 1).toFixed(1)} ${baseY} L${xAt(0).toFixed(1)} ${baseY} Z`;
  const failed = usable
    .map((p, i) => (p.ok === false ? { i, p } : null))
    .filter(Boolean)
    .map(({ i, p }) => svgEl('circle', {
      cx: xAt(i).toFixed(1), cy: yAt(p.value).toFixed(1), r: 3, class: 'chart-dot chart-dot-red',
    }, svgEl('title', {}, `${timeText(p.at)}: failed check`)));

  const last = usable[usable.length - 1];
  const summary = `${label}: ${format(last.value)} at the latest check, ${usable.length} checks shown.`;

  return svgEl('svg', {
    class: 'chart-svg', viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': summary, preserveAspectRatio: 'xMidYMid meet',
  },
  svgEl('title', {}, summary),
  ...layers,
  svgEl('path', { class: 'chart-area', d: area, style: { fill } }),
  svgEl('path', { class: 'chart-line', d: line, style: { stroke: color }, pathLength: '1' }),
  ...failed);
}

// ---- Monitor normalisation -------------------------------------------------------------------

// Accepted API shape (extra aliases are read so older or newer payloads still render):
// { id, name, type, target, intervalSeconds, timeoutMs, retries, expectedStatus: [200],
//   expectedBody, hasAuth, channelId, cooldownMinutes, maintenance: { start, end },
//   thresholds: { latencyMs, sslDays, cpu, ram, disk }, enabled,
//   status: 'up'|'degraded'|'down'|'maintenance'|'paused', latencyMs, lastCheckedAt, meta, incidents }
function normalizeStatus(value) {
  const raw = String(value ?? '').toLowerCase();
  if (['up', 'online', 'operational', 'healthy', 'ok', 'passing'].includes(raw)) return 'up';
  if (['degraded', 'warn', 'warning', 'slow', 'partial'].includes(raw)) return 'degraded';
  if (['down', 'offline', 'outage', 'failing', 'failed', 'error'].includes(raw)) return 'down';
  if (['maintenance', 'maintaining'].includes(raw)) return 'maintenance';
  if (['paused', 'disabled', 'off'].includes(raw)) return 'paused';
  return 'unknown';
}

function normalizeMonitor(raw) {
  const meta = raw.latestMeta ?? raw.meta ?? raw.latest ?? null;
  const maintenance = raw.maintenance ?? (raw.maintenanceStart ? { start: raw.maintenanceStart, end: raw.maintenanceEnd } : null);
  return {
    id: String(raw.id ?? ''),
    name: raw.name ?? 'Monitor',
    type: raw.type ?? raw.kind ?? 'http',
    target: raw.target ?? raw.url ?? raw.host ?? '',
    intervalSeconds: num(raw.intervalSeconds ?? raw.interval) ?? 60,
    timeoutMs: num(raw.timeoutMs ?? raw.timeout) ?? 5000,
    retries: num(raw.retries) ?? 0,
    expectedStatus: raw.expectedStatus ?? raw.expectedStatuses ?? [200],
    expectedBody: raw.expectedBody ?? raw.expectedContent ?? '',
    hasAuth: Boolean(raw.hasAuth ?? raw.auth?.username ?? raw.authUser),
    channelId: raw.channelId ?? raw.channel ?? null,
    cooldownMinutes: num(raw.cooldownMinutes ?? raw.cooldown) ?? 5,
    maintenance,
    thresholds: raw.thresholds ?? {},
    enabled: raw.enabled !== false,
    status: normalizeStatus(raw.status ?? raw.state),
    latencyMs: num(raw.latencyMs ?? meta?.latencyMs),
    lastCheckedAt: raw.lastCheckedAt ?? raw.checkedAt ?? null,
    message: raw.message ?? raw.error ?? null,
    meta,
    incidents: Array.isArray(raw.incidents) ? raw.incidents : [],
    activeIncidents: num(raw.activeIncidents ?? raw.incidentCount) ?? 0,
    uptime24h: raw.uptime24h,
    uptime7d: raw.uptime7d,
    uptime30d: raw.uptime30d,
    raw,
  };
}

function effectiveStatus(monitor) {
  if (!monitor.enabled) return 'paused';
  const m = monitor.maintenance;
  if (m && m.start && m.end) {
    const start = new Date(m.start).getTime();
    const end = new Date(m.end).getTime();
    const now = Date.now();
    if (Number.isFinite(start) && Number.isFinite(end) && now >= start && now <= end) return 'maintenance';
  }
  return monitor.status;
}

function openIncidents(monitor) {
  return monitor.incidents.filter((i) => !(i.resolvedAt ?? i.endedAt ?? i.resolved));
}
const activeIncidentCount = (monitor) => (monitor.activeIncidents || openIncidents(monitor).length);

function uptimeOf(monitor, key) {
  return monitor[key] ?? monitor.raw?.[key] ?? null;
}

const MONITOR_TYPES = [
  {
    value: 'http', label: 'Website (HTTP)', targetLabel: 'Website address', placeholder: 'https://example.com/health',
    hint: 'Melon requests the page and checks the status code and, if set, some text in the response.',
    target: true, http: true, ssl: false, resources: false,
  },
  {
    value: 'https', label: 'Website (HTTPS + certificate)', targetLabel: 'Website address', placeholder: 'https://example.com',
    hint: 'Same as Website, and the certificate is checked too. Set the SSL warning days under thresholds.',
    target: true, http: true, ssl: true, resources: false,
  },
  {
    value: 'rest_api', label: 'REST API (JSON)', targetLabel: 'API address', placeholder: 'https://api.example.com/health',
    hint: 'Calls the endpoint, checks the status code and looks for text or a JSON key in the body.',
    target: true, http: true, ssl: true, resources: false,
  },
  {
    value: 'mc_java', label: 'Minecraft server (Java)', targetLabel: 'Server address', placeholder: 'play.example.com:25565',
    hint: 'Pings the server with the Java status protocol and reports the player count.',
    target: true, http: false, ssl: false, resources: false, players: true,
  },
  {
    value: 'mc_bedrock', label: 'Minecraft server (Bedrock)', targetLabel: 'Server address', placeholder: 'play.example.com:19132',
    hint: 'Uses the Bedrock ping and reports the player count.',
    target: true, http: false, ssl: false, resources: false, players: true,
  },
  {
    value: 'vps', label: 'VPS agent (push)', targetLabel: 'Label (optional)', placeholder: 'Main VPS',
    hint: 'The VPS runs a small agent that posts CPU, RAM, disk and uptime here. Use the token in the monitor details.',
    target: false, http: false, ssl: false, resources: true,
  },
  {
    value: 'tcp', label: 'TCP port', targetLabel: 'Host and port', placeholder: 'example.com:25565',
    hint: 'Opens a TCP connection and measures how long the handshake takes.',
    target: true, http: false, ssl: false, resources: false,
  },
  {
    value: 'icmp', label: 'Ping (ICMP)', targetLabel: 'Host', placeholder: 'example.com',
    hint: 'Sends a ping. Blocked networks answer no ping; use a TCP check instead.',
    target: true, http: false, ssl: false, resources: false,
  },
  {
    value: 'dns', label: 'DNS record', targetLabel: 'Domain', placeholder: 'example.com',
    hint: 'Looks the name up and checks that it still resolves.',
    target: true, http: false, ssl: false, resources: false,
  },
  {
    value: 'ssl', label: 'SSL certificate', targetLabel: 'Domain', placeholder: 'example.com',
    hint: 'Reads the certificate and warns before it expires. Set the warning days under thresholds.',
    target: true, http: false, ssl: true, resources: false,
  },
  {
    value: 'heartbeat', label: 'Heartbeat (script pings Melon)', targetLabel: 'Label (optional)', placeholder: 'Nightly backup',
    hint: 'Your script or cron job pings a private URL. Melon alerts you when the ping stops arriving.',
    target: false, http: false, ssl: false, resources: false,
  },
  {
    value: 'pterodactyl', label: 'Pterodactyl panel', targetLabel: 'Panel address', placeholder: 'https://panel.example.com',
    hint: 'Checks the panel page and, when API credentials are set, the server resources.',
    target: true, http: true, ssl: true, resources: true,
  },
];

const TYPE_BY_VALUE = new Map(MONITOR_TYPES.map((t) => [t.value, t]));
const typeInfo = (value) => TYPE_BY_VALUE.get(value) ?? MONITOR_TYPES[0];

function emptyDraft() {
  return {
    name: '', type: 'http', target: '', intervalSeconds: 60, timeoutMs: 5000, retries: 1,
    expectedStatus: '200', expectedBody: '', authUser: '', authPass: '', channelId: null,
    cooldownMinutes: 5, maintenanceStart: '', maintenanceEnd: '',
    latencyThreshold: '', sslDays: '', cpuThreshold: '', ramThreshold: '', diskThreshold: '',
    enabled: true,
  };
}

function draftFrom(monitor) {
  if (!monitor) return emptyDraft();
  const t = monitor.thresholds ?? {};
  return {
    ...emptyDraft(),
    name: monitor.name,
    type: monitor.type,
    target: monitor.target,
    intervalSeconds: monitor.intervalSeconds,
    timeoutMs: monitor.timeoutMs,
    retries: monitor.retries,
    expectedStatus: (Array.isArray(monitor.expectedStatus) ? monitor.expectedStatus.join(', ') : String(monitor.expectedStatus ?? '')),
    expectedBody: monitor.expectedBody ?? '',
    authUser: '',
    authPass: '',
    channelId: monitor.channelId,
    cooldownMinutes: monitor.cooldownMinutes,
    maintenanceStart: toLocalInput(monitor.maintenance?.start),
    maintenanceEnd: toLocalInput(monitor.maintenance?.end),
    latencyThreshold: t.latencyMs ?? '',
    sslDays: t.sslDays ?? '',
    cpuThreshold: t.cpu ?? '',
    ramThreshold: t.ram ?? '',
    diskThreshold: t.disk ?? '',
    enabled: monitor.enabled,
  };
}

function draftBody(draft) {
  const info = typeInfo(draft.type);
  const thresholds = {};
  if (draft.latencyThreshold !== '' && draft.latencyThreshold !== null) thresholds.latencyMs = Number(draft.latencyThreshold);
  if (info.ssl && draft.sslDays !== '') thresholds.sslDays = Number(draft.sslDays);
  if (info.resources) {
    if (draft.cpuThreshold !== '') thresholds.cpu = Number(draft.cpuThreshold);
    if (draft.ramThreshold !== '') thresholds.ram = Number(draft.ramThreshold);
    if (draft.diskThreshold !== '') thresholds.disk = Number(draft.diskThreshold);
  }
  const body = {
    name: draft.name.trim(),
    type: draft.type,
    target: draft.target.trim(),
    intervalSeconds: Number(draft.intervalSeconds) || 60,
    timeoutMs: Number(draft.timeoutMs) || 5000,
    retries: Number(draft.retries) || 0,
    channelId: draft.channelId,
    cooldownMinutes: Number(draft.cooldownMinutes) || 0,
    thresholds,
    enabled: draft.enabled,
    maintenance: draft.maintenanceStart && draft.maintenanceEnd
      ? { start: fromLocalInput(draft.maintenanceStart), end: fromLocalInput(draft.maintenanceEnd) }
      : null,
  };
  if (info.http) {
    body.expectedStatus = parseCodes(draft.expectedStatus);
    body.expectedBody = draft.expectedBody.trim();
  }
  if (draft.authUser || draft.authPass) {
    body.auth = { username: draft.authUser, password: draft.authPass };
  }
  return body;
}

// ---- Monitoring page state ------------------------------------------------------------------

function state(ctx) {
  ctx.ui.monitoring ??= {
    tab: 'monitors',
    loaded: false,
    loading: false,
    error: null,
    monitors: [],
    panels: [],
    incidents: [],
    limits: {},
    formOpen: false,
    editingId: null,
    draft: emptyDraft(),
    formError: null,
    saving: false,
    drawerId: null,
    details: {},
    busy: {},
    panelOpen: false,
    panelEditing: null,
    panelDraft: emptyPanel(),
    panelError: null,
    panelSaving: false,
    revealed: {},
  };
  return ctx.ui.monitoring;
}

async function load(ctx, st, { quiet = false } = {}) {
  st.loading = true;
  if (!quiet) st.error = null;
  ctx.refresh();
  try {
    const data = await ctx.fetch('/monitoring/monitors');
    applyPayload(st, data);
    st.loaded = true;
    st.error = null;
  } catch (error) {
    st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

function applyPayload(st, data) {
  if (Array.isArray(data?.monitors)) st.monitors = data.monitors.map(normalizeMonitor);
  if (Array.isArray(data?.panels)) st.panels = data.panels.map(normalizePanel);
  st.incidents = Array.isArray(data?.incidents) ? data.incidents : st.incidents;
  st.limits = data?.limits ?? st.limits;
}

function replaceMonitor(st, raw) {
  if (!raw?.id) return;
  const next = normalizeMonitor(raw);
  st.monitors = st.monitors.map((m) => (m.id === next.id ? next : m));
}

async function loadStats(ctx, st, id) {
  st.details[id] = { ...(st.details[id] ?? {}), loading: true, error: null };
  ctx.refresh();
  try {
    const data = await ctx.fetch(`/monitoring/monitors/${id}/stats`);
    st.details[id] = { loading: false, error: null, data };
  } catch (error) {
    st.details[id] = { loading: false, error: error.message, data: st.details[id]?.data ?? null };
  }
  ctx.refresh();
}

function openDrawer(ctx, st, monitor) {
  st.drawerId = monitor.id;
  st.tab = 'monitors';
  ctx.refresh();
  if (!st.details[monitor.id]?.data && !st.details[monitor.id]?.loading) loadStats(ctx, st, monitor.id);
}

function closeDrawer(ctx, st) {
  st.drawerId = null;
  ctx.refresh();
}

async function checkNow(ctx, st, monitor) {
  if (st.busy[monitor.id]) return;
  st.busy[monitor.id] = true;
  ctx.refresh();
  try {
    const result = await ctx.post(`/monitoring/monitors/${monitor.id}/check`);
    if (result?.monitor) replaceMonitor(st, result.monitor);
    const check = result?.check ?? {};
    const ok = check.ok !== false && check.status !== false;
    ctx.toast(ok
      ? `${monitor.name} answered in ${msText(check.latencyMs ?? result.monitor?.latencyMs)}.`
      : `${monitor.name} did not answer${check.error ? `: ${check.error}` : '.'}`, ok ? 'success' : 'error');
    if (st.drawerId === monitor.id) loadStats(ctx, st, monitor.id);
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy[monitor.id] = false;
    ctx.refresh();
  }
}

async function saveMonitor(ctx, st) {
  if (st.saving) return;
  const draft = st.draft;
  const info = typeInfo(draft.type);
  if (!draft.name.trim()) {
    st.formError = 'Give the monitor a name so you can tell it apart.';
    return ctx.refresh();
  }
  if (info.target && !draft.target.trim()) {
    st.formError = `Add the ${info.targetLabel.toLowerCase()} to check.`;
    return ctx.refresh();
  }
  if (Number(draft.intervalSeconds) < 30) {
    st.formError = 'The shortest check interval is 30 seconds.';
    return ctx.refresh();
  }
  st.saving = true;
  st.formError = null;
  ctx.refresh();
  try {
    const body = draftBody(draft);
    const result = st.editingId
      ? await ctx.put(`/monitoring/monitors/${st.editingId}`, body)
      : await ctx.post('/monitoring/monitors', body);
    if (Array.isArray(result?.monitors)) st.monitors = result.monitors.map(normalizeMonitor);
    else if (result?.monitor) replaceMonitor(st, result.monitor);
    const monitorId = result?.monitor?.id ?? st.editingId;
    // The plaintext token is returned once. Different API revisions name it differently, so
    // read every sensible alias and fall back to the monitor object the module just created.
    const token = result?.createdIngestToken ?? result?.token ?? result?.ingestToken
      ?? result?.monitor?.ingestToken ?? result?.monitor?.token ?? null;
    const snippet = result?.vpsSnippet ?? result?.snippet ?? '';
    if (token && monitorId) {
      st.revealed[monitorId] = { token, snippet, fresh: true };
    }
    st.editingId = null;
    st.formOpen = false;
    st.draft = emptyDraft();
    st.details = {};
    ctx.toast(token ? 'Monitor added. Copy its token from the details.' : 'Monitor saved.', 'success');
    const created = result?.monitor?.id;
    if (created) openDrawer(ctx, st, normalizeMonitor(result.monitor));
  } catch (error) {
    st.formError = error.message;
  } finally {
    st.saving = false;
    ctx.refresh();
  }
}

function editMonitor(ctx, st, monitor) {
  st.editingId = monitor.id;
  st.draft = draftFrom(monitor);
  st.formOpen = true;
  st.formError = null;
  st.drawerId = null;
  ctx.refresh();
  setTimeout(() => document.getElementById('mon-name')?.focus(), 0);
}

async function deleteMonitor(ctx, st, monitor) {
  if (!window.confirm(`Delete "${monitor.name}"? Its check history is removed too.`)) return;
  try {
    const result = await ctx.del(`/monitoring/monitors/${monitor.id}`);
    if (Array.isArray(result?.monitors)) st.monitors = result.monitors.map(normalizeMonitor);
    else st.monitors = st.monitors.filter((m) => m.id !== monitor.id);
    st.drawerId = null;
    st.panels = st.panels.map((panel) => ({ ...panel, monitorIds: panel.monitorIds.filter((id) => id !== monitor.id) }));
    ctx.toast('Monitor deleted.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  }
  ctx.refresh();
}

async function rotateToken(ctx, st, monitor) {
  if (!window.confirm('Rotate the token? The old token stops working immediately.')) return;
  try {
    const result = await ctx.post(`/monitoring/monitors/${monitor.id}/rotate-token`);
    if (result?.monitor) replaceMonitor(st, result.monitor);
    const token = result?.token ?? result?.ingestToken ?? result?.createdIngestToken
      ?? result?.monitor?.ingestToken ?? result?.monitor?.token ?? '';
    const snippet = result?.vpsSnippet ?? result?.snippet ?? '';
    st.revealed[monitor.id] = { token, snippet, fresh: true };
    ctx.toast(token ? 'New token created. Copy it now.' : 'Token rotated. The old token no longer works.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  }
  ctx.refresh();
}

// ---- Monitoring page rendering ---------------------------------------------------------------

function summaryCounts(st) {
  const counts = { total: st.monitors.length, up: 0, degraded: 0, down: 0, maintenance: 0, paused: 0, unknown: 0 };
  for (const monitor of st.monitors) counts[effectiveStatus(monitor)] = (counts[effectiveStatus(monitor)] ?? 0) + 1;
  counts.incidents = st.monitors.reduce((sum, monitor) => sum + activeIncidentCount(monitor), 0);
  return counts;
}

function summaryStrip(st) {
  const counts = summaryCounts(st);
  const item = (label, value, color, sub) => h('div', null,
    h('dt', null, label),
    h('dd', { class: 'mono', style: { color: color ?? 'var(--bone)' } }, value),
    sub && h('p', { class: 'insights-fact-sub' }, sub));
  return h('dl', { class: 'facts', style: { marginBottom: '0' } },
    item('Total services', number(counts.total), null, limitOf(st.limits, 'monitors') ? `of ${number(limitOf(st.limits, 'monitors'))} allowed` : null),
    item('Operational', number(counts.up), 'var(--rind-pale)', 'Answering normally'),
    item('Degraded', number(counts.degraded), 'var(--gold)', 'Slow or partial'),
    item('Offline', number(counts.down), 'var(--flesh-lite)', 'Not answering'),
    item('Active incidents', number(counts.incidents), counts.incidents > 0 ? 'var(--flesh-lite)' : 'var(--bone)', 'Still open'));
}

function tabBar(ctx, st) {
  const tabs = [
    ['monitors', 'Overview & Monitors'],
    ['incidents', 'Incidents'],
    ['panels', 'Live Discord Panels'],
  ];
  const select = (key) => {
    if (st.tab === key) return;
    st.tab = key;
    ctx.refresh();
  };
  return h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Monitoring sections', style: { margin: '0' } },
    tabs.map(([key, label], index) => h('button', {
      type: 'button',
      class: 'tab',
      role: 'tab',
      id: `mon-tab-${key}`,
      'aria-selected': String(st.tab === key),
      'aria-controls': `mon-panel-${key}`,
      tabindex: st.tab === key ? '0' : '-1',
      onclick: () => select(key),
      onkeydown: (event) => {
        const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
        if (!keys.includes(event.key)) return;
        event.preventDefault();
        let next = index;
        if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
        if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
        if (event.key === 'Home') next = 0;
        if (event.key === 'End') next = tabs.length - 1;
        select(tabs[next][0]);
        setTimeout(() => document.getElementById(`mon-tab-${tabs[next][0]}`)?.focus(), 0);
      },
    }, label)));
}

function panelFrame(st, key, ...content) {
  return h('div', { id: `mon-panel-${key}`, role: 'tabpanel', 'aria-labelledby': `mon-tab-${key}`, style: { display: st.tab === key ? 'flex' : 'none', flexDirection: 'column', gap: '16px' } }, content);
}

function typeBadge(type) {
  return h('span', {
    style: {
      padding: '1px 7px', border: '1px solid var(--line-strong)', color: 'var(--stone)',
      font: '500 10px/18px var(--mono)', letterSpacing: '0.06em', textTransform: 'uppercase', whiteSpace: 'nowrap',
    },
  }, typeInfo(type).label.replace(/\s*\(.*\)$/, ''));
}

function monitorBadges(monitor) {
  const items = [];
  const meta = monitor.meta ?? {};
  if (monitor.latencyMs !== null) items.push(chip(msText(monitor.latencyMs), 'activity'));
  if (monitor.players !== undefined || meta.players !== undefined) {
    const players = num(monitor.players ?? meta.players);
    const max = num(meta.maxPlayers);
    if (players !== null) items.push(chip(max ? `${number(players)} / ${number(max)} players` : `${number(players)} playing`, 'users'));
  }
  const cpu = num(meta.cpu ?? meta.cpuPercent);
  if (cpu !== null) items.push(chip(`CPU ${Math.round(cpu)}%`, 'sliders-horizontal'));
  const ram = num(meta.ramPercent ?? meta.memoryPercent ?? (meta.ramUsed && meta.ramTotal ? (meta.ramUsed / meta.ramTotal) * 100 : null));
  if (ram !== null) items.push(chip(`RAM ${Math.round(ram)}%`, 'chart-column'));
  const disk = num(meta.diskPercent ?? (meta.diskUsed && meta.diskTotal ? (meta.diskUsed / meta.diskTotal) * 100 : null));
  if (disk !== null) items.push(chip(`Disk ${Math.round(disk)}%`, 'square'));
  const uptime = uptimeOf(monitor, 'uptime24h');
  if (percent(uptime) !== null) items.push(chip(`${pctText(uptime)} 24h`, 'shield-check'));
  return items;
}

function monitorCard(ctx, st, monitor) {
  const status = effectiveStatus(monitor);
  const t = tone(status);
  const busy = Boolean(st.busy[monitor.id]);
  const revealed = st.revealed[monitor.id];
  return h('article', { style: { ...S.card, display: 'flex', flexDirection: 'column' } },
    h('div', { style: { padding: '16px 18px 12px', display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: '0' } },
        dot(status, 10),
        h('h3', { style: { fontSize: '15px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0' } }, monitor.name),
        h('span', { style: { marginLeft: 'auto' } }, typeBadge(monitor.type))),
      h('p', { class: 'mono', style: { ...S.mono, color: 'var(--stone)', margin: 0 } }, monitor.target || 'No address'),
      h('div', { style: S.chipRow },
        badge(t.label, t.badge, t.icon),
        monitorBadges(monitor)),
      h('p', { style: { ...S.muted, minHeight: '18px' } },
        monitor.lastCheckedAt ? `Checked ${agoText(monitor.lastCheckedAt)}` : 'Not checked yet',
        monitor.message && status !== 'up' ? h('span', { style: { color: 'var(--flesh-lite)' } }, ` · ${monitor.message}`) : null,
        revealed?.fresh ? h('span', { style: { color: 'var(--gold)' } }, ' · copy the new token in Details') : null)),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', padding: '12px 18px', borderTop: '1px solid var(--line-soft)', marginTop: 'auto' } },
      button(busy ? 'Checking…' : 'Check now', { kind: 'secondary', small: true, icon: busy ? 'loader-circle' : 'refresh-cw', disabled: busy, onclick: () => checkNow(ctx, st, monitor) }),
      button('Details', { kind: 'ghost', small: true, icon: 'chart-column', onclick: () => openDrawer(ctx, st, monitor) }),
      button('Edit', { kind: 'ghost', small: true, icon: 'pencil', onclick: () => editMonitor(ctx, st, monitor) }),
      button(null, { kind: 'ghost', small: true, icon: 'trash-2', aria: `Delete ${monitor.name}`, title: 'Delete', onclick: () => deleteMonitor(ctx, st, monitor) })));
}

function monitorForm(ctx, st) {
  const draft = st.draft;
  const info = typeInfo(draft.type);
  const channels = channelOptions(ctx.data, ['text', 'announcement']);
  const set = (key, value) => {
    draft[key] = value;
  };
  const setRefresh = (key, value) => {
    draft[key] = value;
    ctx.refresh();
  };
  const editing = st.editingId ? st.monitors.find((m) => m.id === st.editingId) : null;

  const fields = [
    textField('mon-name', 'Name', 'How this service is listed here and in Discord alerts.', draft.name, (v) => set('name', v), { placeholder: 'Main website' }),
    selectField('mon-type', 'Type of check', info.hint, draft.type, MONITOR_TYPES.map((t) => ({ value: t.value, label: t.label })), (v) => setRefresh('type', v ?? 'http')),
  ];

  if (info.target) {
    fields.push(textField('mon-target', info.targetLabel, info.hint, draft.target, (v) => set('target', v), { placeholder: info.placeholder }));
  }

  fields.push(
    numberField('mon-interval', 'Check every', 'The shortest interval is 30 seconds.', draft.intervalSeconds, (v) => set('intervalSeconds', v), { min: 30, max: 86_400, unit: 'seconds' }),
    numberField('mon-timeout', 'Time out after', 'A check that takes longer counts as failed.', draft.timeoutMs, (v) => set('timeoutMs', v), { min: 1000, max: 60_000, step: 500, unit: 'ms' }),
    numberField('mon-retries', 'Retries before alerting', 'Extra attempts before an outage is announced. 0 alerts on the first failure.', draft.retries, (v) => set('retries', v), { min: 0, max: 5, unit: 'tries' }));

  if (info.http) {
    fields.push(
      textField('mon-status', 'Expected status codes', 'Comma separated, for example 200, 204. Leave empty to accept any 2xx or 3xx.', draft.expectedStatus, (v) => set('expectedStatus', v), { placeholder: '200, 204' }),
      textField('mon-body', 'Response must contain', 'Optional text or JSON key that has to appear in the body.', draft.expectedBody, (v) => set('expectedBody', v), { placeholder: 'ok', mono: true }),
      textField('mon-auth-user', 'Basic auth username', editing?.hasAuth ? 'A username is saved. Leave both boxes empty to keep it.' : 'Optional. Only for pages behind a login.', draft.authUser, (v) => set('authUser', v), { placeholder: editing?.hasAuth ? 'Saved — leave blank to keep' : 'Username', type: 'text' }),
      textField('mon-auth-pass', 'Basic auth password', 'Write-only. Melon never shows a saved password.', draft.authPass, (v) => set('authPass', v), { placeholder: editing?.hasAuth ? 'Saved — leave blank to keep' : 'Password', type: 'password' }));
  }

  fields.push(
    selectField('mon-channel', 'Alert channel', 'Outages and recoveries are posted here.', draft.channelId, channels, (v) => set('channelId', v), { none: 'No alerts' }),
    numberField('mon-cooldown', 'Alert cooldown', 'Wait this long before repeating an alert for the same outage.', draft.cooldownMinutes, (v) => set('cooldownMinutes', v), { min: 0, max: 1440, unit: 'minutes' }));

  const maintenance = [
    h('p', { class: 'field-label', style: { padding: '14px 20px 0' } }, 'Maintenance window'),
    h('p', { class: 'field-hint', style: { padding: '2px 20px 8px' } }, 'Checks pause and no alerts are sent between these times. Leave both empty for none.'),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', padding: '0 20px 14px' } },
      field({ id: 'mon-maint-start', label: 'Starts', control: h('input', { class: 'input', type: 'datetime-local', id: 'mon-maint-start', value: draft.maintenanceStart, oninput: (e) => set('maintenanceStart', e.target.value) }) }),
      field({ id: 'mon-maint-end', label: 'Ends', control: h('input', { class: 'input', type: 'datetime-local', id: 'mon-maint-end', value: draft.maintenanceEnd, oninput: (e) => set('maintenanceEnd', e.target.value) }) })),
  ];

  const thresholds = [
    h('p', { class: 'field-label', style: { padding: '14px 20px 0' } }, 'Warnings'),
    h('p', { class: 'field-hint', style: { padding: '2px 20px 8px' } }, 'Leave a box empty to skip that warning.'),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px', padding: '0 20px 14px' } },
      field({ id: 'mon-th-latency', label: 'Slow answer above', control: h('div', { class: 'with-unit' },
        h('input', { class: 'input input-number mono', id: 'mon-th-latency', type: 'number', min: 50, step: 50, value: draft.latencyThreshold, oninput: (e) => set('latencyThreshold', e.target.value) }),
        h('span', { class: 'unit' }, 'ms')) }),
      info.ssl && field({ id: 'mon-th-ssl', label: 'Certificate expires within', control: h('div', { class: 'with-unit' },
        h('input', { class: 'input input-number mono', id: 'mon-th-ssl', type: 'number', min: 1, max: 365, value: draft.sslDays, oninput: (e) => set('sslDays', e.target.value) }),
        h('span', { class: 'unit' }, 'days')) }),
      info.resources && field({ id: 'mon-th-cpu', label: 'CPU above', control: h('div', { class: 'with-unit' },
        h('input', { class: 'input input-number mono', id: 'mon-th-cpu', type: 'number', min: 1, max: 100, value: draft.cpuThreshold, oninput: (e) => set('cpuThreshold', e.target.value) }),
        h('span', { class: 'unit' }, '%')) }),
      info.resources && field({ id: 'mon-th-ram', label: 'RAM above', control: h('div', { class: 'with-unit' },
        h('input', { class: 'input input-number mono', id: 'mon-th-ram', type: 'number', min: 1, max: 100, value: draft.ramThreshold, oninput: (e) => set('ramThreshold', e.target.value) }),
        h('span', { class: 'unit' }, '%')) }),
      info.resources && field({ id: 'mon-th-disk', label: 'Disk above', control: h('div', { class: 'with-unit' },
        h('input', { class: 'input input-number mono', id: 'mon-th-disk', type: 'number', min: 1, max: 100, value: draft.diskThreshold, oninput: (e) => set('diskThreshold', e.target.value) }),
        h('span', { class: 'unit' }, '%')) })),
  ];

  return h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, editing ? `Edit ${editing.name}` : 'Add a monitor'),
      h('p', { class: 'group-intro' }, editing
        ? 'Change what is checked and where alerts go. Saved checks start on the next round.'
        : 'Melon checks the service on a schedule and posts outages in your alert channel.')),
    (limitOf(st.limits, 'monitors') && !editing) && h('div', { style: { padding: '0 20px 4px' } },
      alert('info', 'info', `${number(st.monitors.length)} of ${number(limitOf(st.limits, 'monitors'))} monitors used in this server.`)),
    st.formError && h('div', { style: { padding: '4px 20px' } }, alert('error', 'triangle-alert', st.formError)),
    h('div', { class: 'group-body' },
      ...fields,
      ...maintenance,
      ...thresholds,
      toggleField('mon-enabled', 'Monitor is on', 'Off pauses all checks and alerts for this service.', draft.enabled, (v) => set('enabled', v)),
      h('div', { style: { padding: '14px 20px' } },
        h('div', { class: 'action-row' },
          button(editing ? 'Save monitor' : 'Add monitor', { kind: 'primary', icon: st.saving ? 'loader-circle' : 'check', disabled: st.saving, onclick: () => saveMonitor(ctx, st) }),
          button('Cancel', { kind: 'ghost', onclick: () => {
            st.formOpen = false;
            st.editingId = null;
            st.draft = emptyDraft();
            st.formError = null;
            ctx.refresh();
          } })))));
}

function monitorsTab(ctx, st) {
  const limit = limitOf(st.limits, 'monitors');
  const canAdd = !limit || st.monitors.length < limit;
  return h('div', { style: S.stack },
    h('div', { style: { ...S.rowTop, alignItems: 'center' } },
      h('div', { style: S.row },
        h('h2', { class: 'pixel', style: { fontSize: '17px' } }, 'Services'),
        h('span', { style: S.muted }, st.monitors.length === 1 ? '1 monitor' : `${number(st.monitors.length)} monitors`)),
      h('div', { class: 'action-row' },
        button(st.formOpen && !st.editingId ? 'Close form' : 'Add monitor', {
          kind: st.formOpen && !st.editingId ? 'ghost' : 'primary',
          icon: st.formOpen && !st.editingId ? 'x' : 'plus',
          disabled: !canAdd && !(st.formOpen && !st.editingId),
          title: canAdd ? null : `The limit is ${limit} monitors`,
          onclick: () => {
            if (st.formOpen && !st.editingId) {
              st.formOpen = false;
              st.draft = emptyDraft();
              st.formError = null;
            } else {
              st.formOpen = true;
              st.editingId = null;
              st.draft = emptyDraft();
              st.formError = null;
            }
            ctx.refresh();
          },
        }),
        button('Refresh', { kind: 'ghost', small: true, icon: st.loading ? 'loader-circle' : 'refresh-cw', disabled: st.loading, onclick: () => load(ctx, st, { quiet: true }) }))),
    st.formOpen && monitorForm(ctx, st),
    st.monitors.length === 0
      ? emptyState('activity', 'No monitors yet', 'Add a website, a game server or a VPS. Melon checks it on a schedule and tells you when something breaks.', button('Add your first monitor', { kind: 'primary', icon: 'plus', onclick: () => {
        st.formOpen = true;
        st.editingId = null;
        st.draft = emptyDraft();
        ctx.refresh();
      } }))
      : h('div', { style: S.grid }, st.monitors.map((monitor) => monitorCard(ctx, st, monitor))));
}

function incidentList(ctx, st, incidents) {
  if (!incidents.length) {
    return emptyState('shield-check', 'No incidents', 'When a check fails, the outage is listed here with how long it lasted.');
  }
  return h('div', { style: { ...S.card, overflow: 'hidden' } },
    incidents.map((incident) => {
      const open = !(incident.resolvedAt ?? incident.endedAt);
      const started = incident.startedAt ?? incident.start ?? incident.at;
      const ended = incident.resolvedAt ?? incident.endedAt;
      const length = ended && started ? new Date(ended).getTime() - new Date(started).getTime() : null;
      return h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '12px', padding: '12px 18px', borderTop: '1px solid var(--line-soft)' } },
        h('span', { style: { ...S.dot(open ? 'var(--flesh-lite)' : 'var(--rind-pale)'), marginTop: '6px' } }),
        h('div', { style: { flex: '1', minWidth: '0' } },
          h('p', { style: { fontWeight: 500 } },
            incident.monitorName ?? incident.monitor ?? incident.name ?? 'Service',
            open && badge('Ongoing', 'badge-error')),
          h('p', { style: S.muted }, incident.cause ?? incident.reason ?? incident.message ?? 'The check failed.'),
          h('p', { style: { ...S.muted, fontSize: '12px' } },
            started ? timeText(started) : 'Unknown start',
            ended ? ` → ${timeText(ended)}` : null,
            length && length > 0 ? ` · lasted ${duration(length)}` : null)),
        h('span', { style: { ...S.muted, fontFamily: 'var(--mono)', fontSize: '12px', whiteSpace: 'nowrap' } },
          started ? agoText(started) : ''));
    }));
}

function collectIncidents(st) {
  const rows = [];
  for (const incident of st.incidents) {
    rows.push({ ...incident, monitorName: incident.monitorName ?? incident.monitor ?? incident.name });
  }
  for (const monitor of st.monitors) {
    for (const incident of monitor.incidents) rows.push({ ...incident, monitorName: incident.monitorName ?? monitor.name });
  }
  const seen = new Set();
  const keyOf = (row) => row.id ? String(row.id) : `${row.monitorName}|${row.startedAt ?? row.start ?? row.at}|${row.resolvedAt ?? row.endedAt ?? ''}`;
  return rows
    .filter((row) => {
      const key = keyOf(row);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => new Date(b.startedAt ?? b.start ?? b.at ?? 0) - new Date(a.startedAt ?? a.start ?? a.at ?? 0));
}

function incidentsTab(ctx, st) {
  const incidents = collectIncidents(st);
  const active = incidents.filter((i) => !(i.resolvedAt ?? i.endedAt));
  const past = incidents.filter((i) => i.resolvedAt ?? i.endedAt);
  return h('div', { style: S.stack },
    h('div', { style: S.rowTop },
      h('h2', { class: 'pixel', style: { fontSize: '17px' } }, 'Incidents'),
      button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: st.loading, onclick: () => load(ctx, st, { quiet: true }) })),
    h('dl', { class: 'facts facts-compact', style: { marginBottom: '0' } },
      h('div', null, h('dt', null, 'Open now'), h('dd', { class: 'mono', style: { color: active.length ? 'var(--flesh-lite)' : 'var(--rind-pale)' } }, number(active.length))),
      h('div', null, h('dt', null, 'Recorded'), h('dd', { class: 'mono' }, number(incidents.length))),
      h('div', null, h('dt', null, 'Services watched'), h('dd', { class: 'mono' }, number(st.monitors.length)))),
    active.length > 0 && h('section', null,
      h('h3', { style: { fontSize: '14px', fontWeight: 600, marginBottom: '8px', color: 'var(--flesh-lite)' } }, 'Open incidents'),
      incidentList(ctx, st, active)),
    h('section', null,
      h('h3', { style: { fontSize: '14px', fontWeight: 600, marginBottom: '8px' } }, 'Past incidents'),
      incidentList(ctx, st, past)),
    h('p', { style: S.muted }, 'Open a monitor under Overview & Monitors to see its full check history and export it as CSV or JSON.'));
}

// ---- Monitor details drawer -----------------------------------------------------------------

function chartCard(title, subtitle, graph) {
  return h('section', { style: S.card },
    h('div', { style: { padding: '12px 16px 0' } },
      h('h3', { style: { fontSize: '14px', fontWeight: 600 } }, title),
      subtitle && h('p', { style: S.muted }, subtitle)),
    h('div', { style: { padding: '6px 10px 12px' } }, graph));
}

function statRow(label, value, color) {
  return h('div', null,
    h('dt', { style: { color: 'var(--stone)', fontSize: '12px' } }, label),
    h('dd', { class: 'mono', style: { fontSize: '16px', color: color ?? 'var(--bone)' } }, value));
}

function resourceCard(meta) {
  const rows = [];
  const cpu = num(meta.cpu ?? meta.cpuPercent);
  const ram = num(meta.ramPercent ?? meta.memoryPercent ?? (meta.ramUsed && meta.ramTotal ? (meta.ramUsed / meta.ramTotal) * 100 : null));
  const disk = num(meta.diskPercent ?? (meta.diskUsed && meta.diskTotal ? (meta.diskUsed / meta.diskTotal) * 100 : null));
  const meter = (label, value, unit) => value === null ? null : h('div', { style: { display: 'grid', gap: '4px' } },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '12px' } },
      h('span', null, label),
      h('span', { class: 'mono', style: { color: value >= 90 ? 'var(--flesh-lite)' : value >= 75 ? 'var(--gold)' : 'var(--stone)' } }, `${Math.round(value)}${unit}`)),
    h('div', { style: S.bar }, h('div', { style: S.barFill(value, value >= 90 ? 'var(--flesh-lite)' : value >= 75 ? 'var(--gold)' : 'var(--rind-pale)') })));
  if (cpu !== null) rows.push(meter('CPU', cpu, '%'));
  if (ram !== null) rows.push(meter('RAM', ram, '%'));
  if (disk !== null) rows.push(meter('Disk', disk, '%'));
  const uptime = num(meta.uptimeSeconds ?? meta.uptime);
  if (uptime !== null) rows.push(h('p', { style: { ...S.muted, marginTop: '2px' } }, `Uptime ${duration(uptime * (meta.uptimeSeconds ? 1000 : 1))}`));
  if (meta.load !== undefined) rows.push(h('p', { style: { ...S.muted, fontFamily: 'var(--mono)', fontSize: '12px' } }, `Load ${Array.isArray(meta.load) ? meta.load.join(' / ') : meta.load}`));
  if (!rows.length) return null;
  return chartCard('System', `Reported by the agent ${meta.at ? agoText(meta.at) : 'recently'}`, h('div', { style: { display: 'grid', gap: '10px', padding: '4px 6px' } }, rows));
}

function setupBox(ctx, st, monitor) {
  if (monitor.type !== 'vps' && monitor.type !== 'heartbeat') return null;
  const revealed = st.revealed[monitor.id];
  const token = revealed?.token;
  const snippet = revealed?.snippet || (token
    ? monitor.type === 'heartbeat'
      ? `curl -fsS -m 10 "https://YOUR-DASHBOARD/api/monitoring/heartbeat/${token}"`
      : `MELON_MONITOR_TOKEN=${token} node melon-agent.mjs`
    : '');
  return h('section', { style: { ...S.card, padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '10px' } },
    h('div', { style: S.row },
      icon('terminal'),
      h('h3', { style: { fontSize: '14px', fontWeight: 600 } }, monitor.type === 'heartbeat' ? 'Heartbeat URL' : 'Agent setup')),
    h('p', { style: S.muted }, monitor.type === 'heartbeat'
      ? 'Your script pings this URL on a schedule. When the pings stop, Melon opens an incident.'
      : 'Run the agent on the server. It posts CPU, RAM, disk and uptime to this monitor.'),
    token
      ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('p', { style: { ...S.muted, color: 'var(--gold)' } }, 'Copy this now. Melon never shows it again.'),
        h('pre', { class: 'mono', style: { ...S.mono, margin: 0, padding: '10px 12px', background: 'var(--void)', border: '1px solid var(--line-strong)', whiteSpace: 'pre-wrap' } }, snippet || token),
        h('div', { class: 'action-row' },
          button('Copy token', { kind: 'secondary', small: true, icon: 'copy', onclick: async () => {
            if (await copyText(token)) ctx.toast('Token copied.', 'success');
            else ctx.toast('Copy failed. Select the token and copy it.', 'error');
          } }),
          button('Copy setup', { kind: 'ghost', small: true, icon: 'copy', disabled: !snippet, onclick: async () => {
            if (await copyText(snippet)) ctx.toast('Setup copied.', 'success');
            else ctx.toast('Copy failed. Select the text and copy it.', 'error');
          } })))
      : h('p', { style: S.muted }, 'The token is only shown once, when the monitor is created. Rotate it to get a new one.'),
    h('div', { class: 'action-row' },
      button('Rotate token', { kind: 'ghost', small: true, icon: 'refresh-cw', onclick: () => rotateToken(ctx, st, monitor) }),
      monitor.type === 'heartbeat' && h('span', { style: { ...S.muted, fontSize: '12px' } }, `Expected at least every ${Math.round(monitor.intervalSeconds / 60)} minutes.`)));
}

function drawer(ctx, st) {
  const monitor = st.monitors.find((m) => m.id === st.drawerId);
  if (!monitor) return null;
  const detail = st.details[monitor.id] ?? {};
  const stats = detail.data ?? {};
  const checks = Array.isArray(stats.checks) ? stats.checks : (Array.isArray(stats.rows) ? stats.rows : []);
  const latencyPoints = checks
    .map((check) => ({
      at: check.at ?? check.checkedAt ?? check.createdAt,
      value: num(check.latencyMs ?? check.latency),
      ok: check.ok ?? check.success ?? (check.status ? normalizeStatus(check.status) === 'up' : undefined),
    }))
    .filter((p) => p.value !== null);
  const playerPoints = checks
    .map((check) => ({
      at: check.at ?? check.checkedAt ?? check.createdAt,
      value: num(check.players ?? check.meta?.players),
      ok: true,
    }))
    .filter((p) => p.value !== null);
  const meta = stats.latestMeta ?? monitor.meta ?? {};
  const incidents = Array.isArray(stats.incidents) ? stats.incidents : monitor.incidents;
  const status = effectiveStatus(monitor);
  const t = tone(status);

  let dialog;
  const close = () => {
    if (dialog?.open) dialog.close();
  };
  dialog = h('dialog', {
    'aria-label': `${monitor.name} details`,
    style: {
      position: 'fixed', inset: '0 0 0 auto', margin: '0', padding: '0', height: '100%', maxHeight: '100%',
      width: 'min(580px, 100%)', border: '0', borderLeft: '1px solid var(--line-strong)',
      background: 'var(--panel)', color: 'var(--bone)', overflow: 'hidden',
    },
    onclose: () => {
      dialog.remove();
      if (st.drawerId === monitor.id) {
        st.drawerId = null;
        ctx.refresh();
      }
    },
  },
  h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%' } },
    h('header', { style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '16px 20px', borderBottom: '1px solid var(--line)' } },
      dot(status, 10),
      h('div', { style: { flex: '1', minWidth: '0' } },
        h('h2', { class: 'pixel', style: { fontSize: '17px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, monitor.name),
        h('p', { style: S.muted }, `${typeInfo(monitor.type).label} · ${monitor.target || 'No address'}`)),
      button(null, { kind: 'ghost', icon: 'x', aria: 'Close details', onclick: close })),
    h('div', { style: { overflowY: 'auto', padding: '16px 20px 28px', display: 'flex', flexDirection: 'column', gap: '14px' } },
      detail.error && alert('error', 'triangle-alert', detail.error),
      !detail.data && detail.loading && loadingLine('Loading check history…'),
      h('dl', { class: 'facts facts-compact', style: { marginBottom: '0' } },
        statRow('24 hours', pctText(stats.uptime24h ?? uptimeOf(monitor, 'uptime24h')), 'var(--rind-pale)'),
        statRow('7 days', pctText(stats.uptime7d ?? uptimeOf(monitor, 'uptime7d'))),
        statRow('30 days', pctText(stats.uptime30d ?? uptimeOf(monitor, 'uptime30d'))),
        statRow('Average', msText(stats.avgLatencyMs ?? monitor.latencyMs)),
        statRow('P95', msText(stats.p95LatencyMs)),
        statRow('Checks', number(num(stats.checks?.length ?? stats.checkCount) ?? 0))),
      h('div', { class: 'action-row' },
        button(st.busy[monitor.id] ? 'Checking…' : 'Check now', { kind: 'secondary', small: true, icon: 'refresh-cw', disabled: Boolean(st.busy[monitor.id]), onclick: () => checkNow(ctx, st, monitor) }),
        button('Edit', { kind: 'ghost', small: true, icon: 'pencil', onclick: () => editMonitor(ctx, st, monitor) }),
        button('Delete', { kind: 'ghost', small: true, icon: 'trash-2', onclick: () => deleteMonitor(ctx, st, monitor) })),
      latencyPoints.length > 1 && chartCard('Response time', `${latencyPoints.length} checks in this period`, lineChart(latencyPoints, {
        label: 'Response time', tone: 'var(--sky)', fill: 'rgba(127, 208, 232, 0.12)', unit: 'ms',
      })),
      playerPoints.length > 1 && chartCard('Players online', `${typeInfo(monitor.type).label}`, lineChart(playerPoints, {
        label: 'Players online', tone: 'var(--rind-pale)', fill: 'rgba(143, 209, 79, 0.14)', unit: 'players',
        format: (value) => `${number(Math.round(value))} players`,
      })),
      resourceCard(meta),
      setupBox(ctx, st, monitor),
      h('section', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('h3', { style: { fontSize: '14px', fontWeight: 600 } }, 'Incident history'),
        incidents.length
          ? incidentList(ctx, st, incidents.map((incident) => ({ monitorName: monitor.name, ...incident })))
          : h('p', { style: S.muted }, 'No incidents recorded for this monitor.')),
      h('section', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('h3', { style: { fontSize: '14px', fontWeight: 600 } }, 'Export checks'),
        h('p', { style: S.muted }, 'Download the raw checks for the last 30 days.'),
        h('div', { class: 'action-row' },
          h('a', { class: 'btn btn-secondary btn-small', href: exportHref(ctx, monitor.id, 'csv'), download: `${monitor.name.replace(/[^\w.-]+/g, '-').toLowerCase()}-checks.csv` }, icon('download', 'icon icon-xs'), h('span', null, 'Export CSV')),
          h('a', { class: 'btn btn-ghost btn-small', href: exportHref(ctx, monitor.id, 'json'), download: `${monitor.name.replace(/[^\w.-]+/g, '-').toLowerCase()}-checks.json` }, icon('download', 'icon icon-xs'), h('span', null, 'Export JSON')))),
      h('p', { style: { ...S.muted, fontSize: '12px' } }, `Last checked ${monitor.lastCheckedAt ? timeText(monitor.lastCheckedAt) : 'never'}.`))));

  // Show after the element is in the document; the next paint reopens it.
  queueMicrotask(() => {
    if (dialog.isConnected && !dialog.open) dialog.showModal();
  });
  return dialog;
}

function exportHref(ctx, id, format) {
  const guild = ctx.data?.guild?.id;
  return `/api/guilds/${guild}/monitoring/monitors/${id}/export?format=${format}&days=30`;
}

// ---- Live Discord status panels -------------------------------------------------------------

function normalizePanel(raw) {
  return {
    id: String(raw.id ?? ''),
    channelId: raw.channelId ?? raw.channel ?? null,
    title: raw.title ?? 'Service status',
    description: raw.description ?? '',
    color: isHex(raw.color) ? raw.color : '#4e8b32',
    logo: raw.logo ?? raw.thumbnail ?? null,
    monitorIds: Array.isArray(raw.monitorIds) ? raw.monitorIds.map(String) : (Array.isArray(raw.monitors) ? raw.monitors.map(String) : []),
    messageId: raw.messageId ?? null,
    publishedAt: raw.publishedAt ?? raw.updatedAt ?? null,
    raw,
  };
}

function emptyPanel() {
  return { channelId: null, title: 'Service status', description: 'Live status for our services. This message updates on its own.', color: '#4e8b32', logo: '', monitorIds: [] };
}

function panelDraftFrom(panel) {
  if (!panel) return emptyPanel();
  return {
    channelId: panel.channelId,
    title: panel.title,
    description: panel.description,
    color: panel.color,
    logo: panel.logo ?? '',
    monitorIds: [...panel.monitorIds],
  };
}

function panelStatusLine(monitor) {
  const status = effectiveStatus(monitor);
  const t = tone(status);
  const bits = [t.label];
  if (monitor.latencyMs !== null) bits.push(msText(monitor.latencyMs));
  const uptime = uptimeOf(monitor, 'uptime24h');
  if (percent(uptime) !== null) bits.push(`${pctText(uptime)} 24h uptime`);
  if (monitor.type === 'mc_java' || monitor.type === 'mc_bedrock') {
    const players = num(monitor.meta?.players);
    if (players !== null) bits.push(`${number(players)} players`);
  }
  return bits.join(' · ');
}

function panelYaml(ctx, panel) {
  const quote = (value) => `"${String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
  const monitors = panel.monitorIds.map((id) => stMonitor(ctx, id)).filter(Boolean);
  const lines = [
    '# Melon live status panel. Paste into the Embed builder YAML editor.',
    `# Channel: ${panel.channelId ? `#${ctx.channel(panel.channelId) ?? panel.channelId}` : 'not set yet'}`,
    'embeds:',
    `  - title: ${quote(panel.title)}`,
    `    description: ${quote(panel.description)}`,
    `    color: ${quote(panel.color)}`,
  ];
  if (panel.logo) lines.push(`    thumbnail: ${quote(panel.logo)}`);
  if (monitors.length) {
    lines.push('    fields:');
    for (const monitor of monitors) {
      lines.push(`      - name: ${quote(monitor.name)}`);
      lines.push(`        value: ${quote(panelStatusLine(monitor))}`);
      lines.push('        inline: true');
    }
  }
  lines.push('    footer: "Updated by Melon"');
  return lines.join('\n');
}

function stMonitor(ctx, id) {
  const page = ctx.ui.monitoring;
  return page?.monitors.find((m) => m.id === id);
}

function openPanelDialog(ctx, st, panel) {
  const text = panelYaml(ctx, panel);
  openDialog('Embed Studio YAML', [
    h('p', { style: S.muted }, 'This is the embed the panel posts. Paste it into the Embed builder to tweak the wording. Melon keeps the fields and status text up to date itself.'),
    h('pre', { class: 'mono', style: { ...S.mono, margin: '12px 0 0', padding: '12px 14px', background: 'var(--void)', border: '1px solid var(--line-strong)', whiteSpace: 'pre-wrap', maxHeight: '46vh', overflow: 'auto' } }, text),
  ], [
    button('Copy YAML', { kind: 'secondary', icon: 'copy', onclick: async () => {
      if (await copyText(text)) ctx.toast('YAML copied.', 'success');
      else ctx.toast('Copy failed. Select the text and copy it.', 'error');
    } }),
    h('a', { class: 'btn btn-ghost', href: ctx.href('embeds') }, icon('external-link'), h('span', null, 'Embed builder')),
  ]);
}

function panelCard(ctx, st, panel) {
  const monitors = panel.monitorIds.map((id) => stMonitor(ctx, id)).filter(Boolean);
  const missing = panel.monitorIds.length - monitors.length;
  return h('article', { style: { ...S.card, display: 'flex', flexDirection: 'column' } },
    h('div', { style: { padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
        h('span', { style: { ...S.dot(panel.color), boxShadow: 'none', borderRadius: 0 } }),
        h('h3', { style: { flex: '1', fontSize: '15px', fontWeight: 600, minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, panel.title),
        panel.logo && h('img', { src: panel.logo, alt: '', width: 22, height: 22, style: { objectFit: 'contain' } })),
      h('p', { style: S.muted }, panel.channelId ? `Posts in #${ctx.channel(panel.channelId) ?? 'deleted-channel'}` : 'No channel picked'),
      panel.description && h('p', { style: { ...S.muted, color: 'var(--bone)' } }, panel.description),
      h('div', { style: S.chipRow },
        badge(panel.messageId ? 'Posted' : 'Not posted yet', panel.messageId ? 'badge-success' : 'badge-muted', panel.messageId ? 'check' : 'clock'),
        monitors.slice(0, 4).map((monitor) => chip(monitor.name, null, tone(effectiveStatus(monitor)).color)),
        monitors.length > 4 && chip(`+${monitors.length - 4} more`),
        missing > 0 && chip(`${missing} deleted`, null, 'var(--flesh-lite)'))),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', padding: '12px 18px', borderTop: '1px solid var(--line-soft)', marginTop: 'auto' } },
      button(panel.messageId ? 'Update embed' : 'Publish', { kind: 'secondary', small: true, icon: 'upload', disabled: Boolean(st.busy[panel.id]), onclick: () => publishPanel(ctx, st, panel) }),
      button('Edit', { kind: 'ghost', small: true, icon: 'pencil', onclick: () => {
        st.panelOpen = true;
        st.panelEditing = panel.id;
        st.panelDraft = panelDraftFrom(panel);
        st.panelError = null;
        ctx.refresh();
      } }),
      button('YAML', { kind: 'ghost', small: true, icon: 'code', onclick: () => openPanelDialog(ctx, st, panel) }),
      button(null, { kind: 'ghost', small: true, icon: 'trash-2', aria: `Delete ${panel.title}`, title: 'Delete panel', onclick: () => deletePanel(ctx, st, panel) })));
}

async function publishPanel(ctx, st, panel) {
  if (st.busy[panel.id]) return;
  st.busy[panel.id] = true;
  ctx.refresh();
  try {
    const result = await ctx.post(`/monitoring/panels/${panel.id}/publish`);
    if (Array.isArray(result?.panels)) st.panels = result.panels.map(normalizePanel);
    else if (result?.panel) st.panels = st.panels.map((p) => (p.id === panel.id ? normalizePanel(result.panel) : p));
    ctx.toast(panel.messageId ? 'Embed updated in place.' : 'Status embed posted.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy[panel.id] = false;
    ctx.refresh();
  }
}

async function deletePanel(ctx, st, panel) {
  if (!window.confirm(`Delete the "${panel.title}" panel? The message in Discord stays until you delete it there.`)) return;
  try {
    const result = await ctx.del(`/monitoring/panels/${panel.id}`);
    if (Array.isArray(result?.panels)) st.panels = result.panels.map(normalizePanel);
    else st.panels = st.panels.filter((p) => p.id !== panel.id);
    if (st.panelEditing === panel.id) {
      st.panelOpen = false;
      st.panelEditing = null;
    }
    ctx.toast('Panel deleted.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  }
  ctx.refresh();
}

function panelDraftBody(draft) {
  return {
    channelId: draft.channelId,
    title: draft.title.trim(),
    description: draft.description.trim(),
    color: draft.color,
    logo: draft.logo.trim() || null,
    monitorIds: draft.monitorIds,
  };
}

async function savePanel(ctx, st) {
  const draft = st.panelDraft;
  if (!draft.channelId) {
    st.panelError = 'Pick the channel the status message goes in.';
    return ctx.refresh();
  }
  if (!draft.title.trim()) {
    st.panelError = 'The embed needs a title.';
    return ctx.refresh();
  }
  if (draft.monitorIds.length === 0) {
    st.panelError = 'Pick at least one monitor for the panel.';
    return ctx.refresh();
  }
  if (draft.logo && !isDiscordCdn(draft.logo)) {
    st.panelError = 'The logo has to be a cdn.discordapp.com link.';
    return ctx.refresh();
  }
  st.panelSaving = true;
  st.panelError = null;
  ctx.refresh();
  const body = panelDraftBody(draft);
  try {
    let result;
    if (st.panelEditing) {
      try {
        result = await ctx.put(`/monitoring/panels/${st.panelEditing}`, body);
      } catch (error) {
        if (error.status !== 404 && error.status !== 405) throw error;
        await ctx.del(`/monitoring/panels/${st.panelEditing}`);
        result = await ctx.post('/monitoring/panels', body);
      }
    } else {
      result = await ctx.post('/monitoring/panels', body);
    }
    if (Array.isArray(result?.panels)) st.panels = result.panels.map(normalizePanel);
    else if (result?.panel) {
      st.panels = st.panelEditing
        ? st.panels.map((p) => (p.id === st.panelEditing ? normalizePanel(result.panel) : p))
        : [...st.panels, normalizePanel(result.panel)];
    }
    st.panelOpen = false;
    st.panelEditing = null;
    st.panelDraft = emptyPanel();
    ctx.toast('Panel saved. Publish it to post the embed.', 'success');
  } catch (error) {
    st.panelError = error.message;
  } finally {
    st.panelSaving = false;
    ctx.refresh();
  }
}

function panelForm(ctx, st) {
  const draft = st.panelDraft;
  const set = (key, value) => {
    draft[key] = value;
  };
  const monitorOptions = st.monitors.map((m) => ({ value: m.id, label: `${m.name} (${tone(effectiveStatus(m)).label})` }));
  return h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, st.panelEditing ? 'Edit status panel' : 'New status panel'),
      h('p', { class: 'group-intro' }, 'One embed in a Discord channel that shows every service you pick. Publishing again edits the same message.')),
    st.panelError && h('div', { style: { padding: '4px 20px' } }, alert('error', 'triangle-alert', st.panelError)),
    h('div', { class: 'group-body' },
      selectField('panel-channel', 'Channel', 'The embed is posted here and kept up to date in place.', draft.channelId, channelOptions(ctx.data, ['text', 'announcement']), (v) => set('channelId', v), { none: 'Pick a channel' }),
      textField('panel-title', 'Title', 'Shown as the embed title.', draft.title, (v) => set('title', v), { max: 256 }),
      textField('panel-description', 'Description', 'A short line above the services.', draft.description, (v) => set('description', v), { multiline: true, rows: 2, max: 2000 }),
      colorField('panel-color', 'Bar color', null, draft.color, (v) => set('color', v)),
      textField('panel-logo', 'Logo URL', 'Optional. Must be a cdn.discordapp.com link.', draft.logo, (v) => set('logo', v), { placeholder: 'https://cdn.discordapp.com/...' }),
      field({
        id: 'panel-monitors',
        label: 'Services on the panel',
        hint: 'Each service becomes a field with its live status, latency and uptime.',
        stacked: true,
        control: monitorOptions.length
          ? checkboxList('Services on the panel', monitorOptions, draft.monitorIds, (values) => set('monitorIds', values))
          : h('p', { style: S.muted }, 'Add a monitor first.'),
      }),
      h('div', { style: { padding: '14px 20px' } },
        h('div', { class: 'action-row' },
          button(st.panelSaving ? 'Saving…' : 'Save panel', { kind: 'primary', icon: 'check', disabled: st.panelSaving, onclick: () => savePanel(ctx, st) }),
          button('Cancel', { kind: 'ghost', onclick: () => {
            st.panelOpen = false;
            st.panelEditing = null;
            st.panelDraft = emptyPanel();
            st.panelError = null;
            ctx.refresh();
          } }),
          st.panelEditing && button('Open YAML', { kind: 'ghost', icon: 'code', onclick: () => openPanelDialog(ctx, st, normalizePanel({ ...panelDraftBody(draft), id: st.panelEditing })) })))));
}

function panelsTab(ctx, st) {
  return h('div', { style: S.stack },
    h('div', { style: S.rowTop },
      h('div', null,
        h('h2', { class: 'pixel', style: { fontSize: '17px' } }, 'Live Discord panels'),
        h('p', { style: S.muted }, 'A status embed that updates itself. Publish again to edit the same message, never to post a new one.')),
      h('div', { class: 'action-row' },
        button(st.panelOpen && !st.panelEditing ? 'Close form' : 'New panel', {
          kind: st.panelOpen && !st.panelEditing ? 'ghost' : 'primary',
          icon: st.panelOpen && !st.panelEditing ? 'x' : 'plus',
          disabled: st.monitors.length === 0 && !(st.panelOpen && !st.panelEditing),
          onclick: () => {
            if (st.panelOpen && !st.panelEditing) {
              st.panelOpen = false;
              st.panelDraft = emptyPanel();
              st.panelError = null;
            } else {
              st.panelOpen = true;
              st.panelEditing = null;
              st.panelDraft = emptyPanel();
              st.panelError = null;
            }
            ctx.refresh();
          },
        }),
        button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: st.loading, onclick: () => load(ctx, st, { quiet: true }) }))),
    st.panelOpen && panelForm(ctx, st),
    st.panels.length === 0
      ? emptyState('layout-template', 'No panels yet', st.monitors.length === 0
        ? 'Add a monitor first, then build a status embed from your services.'
        : 'Create one embed that lists your services and keeps their status current.', button('New panel', { kind: 'primary', icon: 'plus', disabled: st.monitors.length === 0, onclick: () => {
        st.panelOpen = true;
        st.panelEditing = null;
        st.panelDraft = emptyPanel();
        ctx.refresh();
      } }))
      : h('div', { style: S.grid }, st.panels.map((panel) => panelCard(ctx, st, panel))),
    h('p', { style: S.muted }, 'Status pages are separate: open the Status Pages page to publish a public page at /status/<slug>.'));
}

// ---- Dialog and clipboard -------------------------------------------------------------------

function openDialog(title, content, extraActions = []) {
  const close = () => {
    if (dialog.open) dialog.close();
  };
  const dialog = h('dialog', {
    'aria-label': title,
    style: {
      width: 'min(760px, calc(100vw - 32px))', maxHeight: 'calc(100vh - 64px)', padding: '0', border: '1px solid var(--line-strong)',
      background: 'var(--panel)', color: 'var(--bone)', overflow: 'hidden',
    },
    onclose: () => dialog.remove(),
  },
  h('header', { style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '14px 20px', borderBottom: '1px solid var(--line)' } },
    h('h2', { class: 'pixel', style: { flex: '1', fontSize: '16px' } }, title),
    button(null, { kind: 'ghost', icon: 'x', aria: 'Close', onclick: close })),
  h('div', { style: { padding: '4px 20px 18px', overflowY: 'auto' } }, content),
  h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '10px', flexWrap: 'wrap', padding: '12px 20px', borderTop: '1px solid var(--line)' } },
    ...extraActions,
    button('Close', { kind: 'secondary', onclick: close })));
  embedRoot().append(dialog);
  dialog.showModal();
  return dialog;
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const area = h('textarea', { class: 'input', style: { position: 'fixed', top: '0', left: '0', opacity: '0' }, value });
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

// ---- Pages ----------------------------------------------------------------------------------

export const monitoringPage = {
  key: 'monitoring',
  module: null,
  label: 'Monitoring',
  icon: 'activity',
  group: 'Tools',
  intro: 'Watch websites, game servers and VPS hardware. Melon checks them on a schedule, keeps 30 days of history and posts outages in Discord.',
  render(ctx) {
    const st = state(ctx);
    if (!st.loaded && !st.loading && !st.error) load(ctx, st);

    if (st.error && !st.loaded) {
      return h('div', { style: S.stack },
        alert('error', 'triangle-alert', st.error),
        h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => load(ctx, st) })));
    }
    if (!st.loaded) {
      return h('div', { class: 'page-loading', style: { ...S.card, padding: '20px' } }, icon('loader-circle', 'icon spin'), 'Loading monitors…');
    }

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '18px' } },
      st.error && alert('error', 'triangle-alert', st.error),
      summaryStrip(st),
      tabBar(ctx, st),
      panelFrame(st, 'monitors', monitorsTab(ctx, st)),
      panelFrame(st, 'incidents', incidentsTab(ctx, st)),
      panelFrame(st, 'panels', panelsTab(ctx, st)),
      h('p', { style: { ...S.muted, fontSize: '12px' } },
        'Checks run inside Melon, so the bot has to be online. History is kept for 30 days.'),
      drawer(ctx, st));
  },
};

// ---- Status pages ---------------------------------------------------------------------------

function spState(ctx) {
  ctx.ui.statuspages ??= {
    loaded: false,
    loading: false,
    error: null,
    pages: [],
    monitors: [],
    editor: null,
    draft: emptyStatusPage(),
    editingId: null,
    saving: false,
    formError: null,
  };
  return ctx.ui.statuspages;
}

function emptyStatusPage() {
  return {
    name: '',
    slug: '',
    description: '',
    logo: '',
    colorPrimary: '#4e8b32',
    colorBg: '#070a08',
    visibility: 'public',
    categories: [{ name: 'Services', monitors: [] }],
    announcements: [],
    maintenance: [],
  };
}

function normalizeAnnouncement(raw) {
  return {
    id: raw.id ?? null,
    title: raw.title ?? '',
    message: raw.message ?? raw.body ?? '',
    level: raw.level ?? 'info',
    createdAt: raw.createdAt ?? null,
    resolvedAt: raw.resolvedAt ?? null,
  };
}

function normalizeMaintenance(raw) {
  return {
    id: raw.id ?? null,
    title: raw.title ?? '',
    message: raw.message ?? raw.body ?? '',
    start: raw.start ?? raw.startsAt ?? null,
    end: raw.end ?? raw.endsAt ?? null,
    monitors: Array.isArray(raw.monitors) ? raw.monitors.map(String) : (Array.isArray(raw.monitorIds) ? raw.monitorIds.map(String) : []),
  };
}

function normalizeStatusPage(raw) {
  const categories = Array.isArray(raw.categories) && raw.categories.length
    ? raw.categories.map((category) => ({
      name: category.name ?? 'Services',
      monitors: Array.isArray(category.monitors) ? category.monitors.map(String) : [],
    }))
    : [{ name: 'Services', monitors: Array.isArray(raw.monitorIds) ? raw.monitorIds.map(String) : [] }];
  return {
    id: String(raw.id ?? ''),
    name: raw.name ?? '',
    slug: raw.slug ?? '',
    description: raw.description ?? '',
    logo: raw.logo ?? raw.logoUrl ?? null,
    colorPrimary: isHex(raw.colorPrimary ?? raw.primaryColor ?? raw.accent) ? (raw.colorPrimary ?? raw.primaryColor ?? raw.accent) : '#4e8b32',
    colorBg: isHex(raw.colorBg ?? raw.backgroundColor ?? raw.bg) ? (raw.colorBg ?? raw.backgroundColor ?? raw.bg) : '#070a08',
    visibility: raw.visibility === 'private' ? 'private' : 'public',
    categories,
    announcements: Array.isArray(raw.announcements) ? raw.announcements.map(normalizeAnnouncement) : [],
    maintenance: Array.isArray(raw.maintenance) ? raw.maintenance.map(normalizeMaintenance) : [],
    monitorIds: categories.flatMap((c) => c.monitors),
    raw,
  };
}

function statusPageDraft(page) {
  if (!page) return emptyStatusPage();
  return {
    name: page.name,
    slug: page.slug,
    description: page.description,
    logo: page.logo ?? '',
    colorPrimary: page.colorPrimary,
    colorBg: page.colorBg,
    visibility: page.visibility,
    categories: page.categories.map((category) => ({ name: category.name, monitors: [...category.monitors] })),
    announcements: page.announcements.map((a) => ({ ...a })),
    maintenance: page.maintenance.map((m) => ({ ...m })),
  };
}

async function spLoad(ctx, st, { quiet = false } = {}) {
  st.loading = true;
  if (!quiet) st.error = null;
  ctx.refresh();
  try {
    const data = await ctx.fetch('/status-pages');
    st.pages = (data?.pages ?? []).map(normalizeStatusPage);
    if (Array.isArray(data?.monitors)) {
      st.monitors = data.monitors.map(normalizeMonitor);
    } else if (st.monitors.length === 0) {
      // Older payloads list pages only. Load the monitors separately so the group editor still
      // works; a viewer without the Monitoring grant keeps an empty list instead of failing.
      try {
        const monitoring = await ctx.fetch('/monitoring/monitors');
        st.monitors = (monitoring?.monitors ?? []).map(normalizeMonitor);
      } catch {
        st.monitors = [];
      }
    }
    st.loaded = true;
    st.error = null;
  } catch (error) {
    st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

function spBody(draft) {
  const categories = draft.categories
    .map((category) => ({ name: category.name.trim(), monitors: category.monitors }))
    .filter((category) => category.name);
  return {
    name: draft.name.trim(),
    slug: draft.slug.trim().toLowerCase(),
    description: draft.description.trim(),
    logo: draft.logo.trim() || null,
    colorPrimary: isHex(draft.colorPrimary) ? draft.colorPrimary : '#4e8b32',
    colorBg: isHex(draft.colorBg) ? draft.colorBg : '#070a08',
    visibility: draft.visibility,
    categories,
    announcements: draft.announcements.map((a) => ({
      title: a.title.trim(),
      message: a.message.trim(),
      level: a.level,
      resolvedAt: a.resolvedAt ?? null,
    })).filter((a) => a.title || a.message),
    maintenance: draft.maintenance.map((m) => ({
      title: m.title.trim(),
      message: m.message.trim(),
      start: m.start,
      end: m.end,
      monitors: m.monitors,
    })).filter((m) => m.title),
  };
}

async function spSave(ctx, st) {
  const draft = st.draft;
  if (!draft.name.trim()) {
    st.formError = 'Give the status page a name.';
    return ctx.refresh();
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{1,48}[a-z0-9])$/.test(draft.slug.trim().toLowerCase())) {
    st.formError = 'The address needs 3 to 50 lowercase letters, numbers or dashes.';
    return ctx.refresh();
  }
  if (draft.logo.trim() && !isDiscordCdn(draft.logo)) {
    st.formError = 'The logo has to be a cdn.discordapp.com link.';
    return ctx.refresh();
  }
  st.saving = true;
  st.formError = null;
  ctx.refresh();
  try {
    const body = spBody(draft);
    const result = st.editingId
      ? await ctx.put(`/status-pages/${st.editingId}`, body)
      : await ctx.post('/status-pages', body);
    if (Array.isArray(result?.pages)) st.pages = result.pages.map(normalizeStatusPage);
    else if (result?.page) {
      const next = normalizeStatusPage(result.page);
      st.pages = st.editingId ? st.pages.map((p) => (p.id === st.editingId ? next : p)) : [...st.pages, next];
    }
    st.editor = null;
    st.editingId = null;
    st.draft = emptyStatusPage();
    ctx.toast('Status page saved.', 'success');
  } catch (error) {
    st.formError = error.message;
  } finally {
    st.saving = false;
    ctx.refresh();
  }
}

async function spDelete(ctx, st, page) {
  if (!window.confirm(`Delete the "${page.name}" status page? Its public address stops working.`)) return;
  try {
    const result = await ctx.del(`/status-pages/${page.id}`);
    if (Array.isArray(result?.pages)) st.pages = result.pages.map(normalizeStatusPage);
    else st.pages = st.pages.filter((p) => p.id !== page.id);
    if (st.editingId === page.id) {
      st.editor = null;
      st.editingId = null;
    }
    ctx.toast('Status page deleted.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  }
  ctx.refresh();
}

function statusUrl(slug) {
  return `/status/${slug}`;
}

async function spCopy(ctx, slug) {
  const url = `${location.origin}${statusUrl(slug)}`;
  if (await copyText(url)) ctx.toast('Public link copied.', 'success');
  else ctx.toast('Copy failed. Select the address and copy it.', 'error');
}

function categoryEditor(ctx, st, draft, index) {
  const category = draft.categories[index];
  const options = st.monitors.map((monitor) => ({ value: monitor.id, label: monitor.name }));
  return h('div', { style: { border: '1px solid var(--line)', background: 'var(--panel)', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px' } },
    h('div', { style: { display: 'flex', gap: '10px', alignItems: 'flex-end', flexWrap: 'wrap' } },
      h('div', { style: { flex: '1', minWidth: '200px' } },
        field({ id: `sp-cat-${index}`, label: 'Group name', control: h('input', {
          class: 'input', id: `sp-cat-${index}`, value: category.name, placeholder: 'Websites',
          oninput: (e) => {
            category.name = e.target.value;
          },
        }) })),
      button(null, { kind: 'ghost', small: true, icon: 'trash-2', aria: `Remove ${category.name || 'group'}`, title: 'Remove group', onclick: () => {
        draft.categories.splice(index, 1);
        if (draft.categories.length === 0) draft.categories.push({ name: 'Services', monitors: [] });
        ctx.refresh();
      } })),
    options.length
      ? checkboxList(`Services in ${category.name || 'this group'}`, options, category.monitors, (values) => {
        category.monitors = values;
      })
      : h('p', { style: S.muted }, 'No monitors in this server yet.'));
}

function announcementEditor(ctx, st, draft, index) {
  const item = draft.announcements[index];
  const levels = [{ value: 'info', label: 'Information' }, { value: 'warning', label: 'Warning' }, { value: 'critical', label: 'Critical' }];
  return h('div', { style: { border: '1px solid var(--line)', background: 'var(--panel)', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px' } },
    h('div', { style: { display: 'flex', gap: '10px', alignItems: 'flex-end', flexWrap: 'wrap' } },
      h('div', { style: { flex: '1', minWidth: '220px' } },
        field({ id: `sp-ann-title-${index}`, label: 'Announcement title', control: h('input', {
          class: 'input', id: `sp-ann-title-${index}`, value: item.title, placeholder: 'Scheduled work finished',
          oninput: (e) => {
            item.title = e.target.value;
          },
        }) })),
      h('div', { style: { width: '160px' } },
        selectField(`sp-ann-level-${index}`, 'Tone', null, item.level, levels, (v) => {
          item.level = v ?? 'info';
          ctx.refresh();
        }, { none: null, stacked: true })),
      button(null, { kind: 'ghost', small: true, icon: 'trash-2', aria: 'Remove announcement', title: 'Remove', onclick: () => {
        draft.announcements.splice(index, 1);
        ctx.refresh();
      } })),
    field({ id: `sp-ann-body-${index}`, label: 'Message', control: h('textarea', {
      class: 'input', id: `sp-ann-body-${index}`, rows: 2, value: item.message,
      oninput: (e) => {
        item.message = e.target.value;
      },
    }), stacked: true }),
    field({
      id: `sp-ann-active-${index}`,
      label: 'Show on the page',
      hint: 'Turn this off when the announcement is no longer true. It moves to the resolved list.',
      control: h('input', {
        type: 'checkbox', role: 'switch', class: 'switch', id: `sp-ann-active-${index}`, checked: !item.resolvedAt,
        onchange: (e) => {
          item.resolvedAt = e.target.checked ? null : new Date().toISOString();
        },
      }),
    }));
}

function maintenanceEditor(ctx, st, draft, index) {
  const item = draft.maintenance[index];
  const options = st.monitors.map((monitor) => ({ value: monitor.id, label: monitor.name }));
  return h('div', { style: { border: '1px solid var(--line)', background: 'var(--panel)', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px' } },
    h('div', { style: { display: 'flex', gap: '10px', alignItems: 'flex-end', flexWrap: 'wrap' } },
      h('div', { style: { flex: '1', minWidth: '220px' } },
        field({ id: `sp-maint-title-${index}`, label: 'Maintenance title', control: h('input', {
          class: 'input', id: `sp-maint-title-${index}`, value: item.title, placeholder: 'Database upgrade',
          oninput: (e) => {
            item.title = e.target.value;
          },
        }) })),
      button(null, { kind: 'ghost', small: true, icon: 'trash-2', aria: 'Remove maintenance window', title: 'Remove', onclick: () => {
        draft.maintenance.splice(index, 1);
        ctx.refresh();
      } })),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px' } },
      field({ id: `sp-maint-start-${index}`, label: 'Starts', control: h('input', {
        class: 'input', id: `sp-maint-start-${index}`, type: 'datetime-local', value: toLocalInput(item.start),
        oninput: (e) => {
          item.start = fromLocalInput(e.target.value);
        },
      }) }),
      field({ id: `sp-maint-end-${index}`, label: 'Ends', control: h('input', {
        class: 'input', id: `sp-maint-end-${index}`, type: 'datetime-local', value: toLocalInput(item.end),
        oninput: (e) => {
          item.end = fromLocalInput(e.target.value);
        },
      }) })),
    field({ id: `sp-maint-body-${index}`, label: 'Description', control: h('textarea', {
      class: 'input', id: `sp-maint-body-${index}`, rows: 2, value: item.message,
      oninput: (e) => {
        item.message = e.target.value;
      },
    }), stacked: true }),
    options.length > 0 && field({
      id: `sp-maint-monitors-${index}`,
      label: 'Services affected',
      hint: 'Leave all unticked to show the maintenance for the whole page.',
      stacked: true,
      control: checkboxList('Services affected', options, item.monitors, (values) => {
        item.monitors = values;
      }),
    }));
}

function statusEditor(ctx, st) {
  const draft = st.draft;
  const set = (key, value) => {
    draft[key] = value;
  };
  const slugPreview = draft.slug ? statusUrl(draft.slug) : '';
  return h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, st.editingId ? 'Edit status page' : 'New status page'),
      h('p', { class: 'group-intro' }, 'The page has its own address, its own colors and only the services you pick.')),
    st.formError && h('div', { style: { padding: '4px 20px' } }, alert('error', 'triangle-alert', st.formError)),
    h('div', { class: 'group-body' },
      textField('sp-name', 'Page name', 'Shown as the page heading and in the browser tab.', draft.name, (value) => {
        const previousSlug = draft.slug;
        const generated = !st.editingId && (!previousSlug || previousSlug === slugify(draft.name));
        draft.name = value;
        if (generated) {
          draft.slug = slugify(value);
          const slugInput = document.getElementById('sp-slug');
          if (slugInput) slugInput.value = draft.slug;
        }
      }, { placeholder: 'Example status' }),
      field({
        id: 'sp-slug',
        label: 'Address',
        hint: draft.slug ? `Public link: /status/${draft.slug}` : 'Lowercase letters, numbers and dashes.',
        control: h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', width: '100%' } },
          h('span', { style: { ...S.muted, fontFamily: 'var(--mono)' } }, '/status/'),
          h('input', {
            class: 'input mono', id: 'sp-slug', value: draft.slug, maxlength: 50, spellcheck: 'false', autocomplete: 'off',
            oninput: (e) => {
              set('slug', slugify(e.target.value));
            },
          })),
        stacked: true,
      }),
      textField('sp-desc', 'Description', 'A line under the page name. Optional.', draft.description, (v) => set('description', v), { multiline: true, rows: 2 }),
      textField('sp-logo', 'Logo URL', 'Optional. Must be a cdn.discordapp.com link.', draft.logo, (v) => set('logo', v), { placeholder: 'https://cdn.discordapp.com/...' }),
      colorField('sp-primary', 'Accent color', 'Used for links, the banner and the status dots.', draft.colorPrimary, (v) => set('colorPrimary', v)),
      colorField('sp-bg', 'Background color', 'The page background.', draft.colorBg, (v) => set('colorBg', v)),
      field({
        id: 'sp-visibility',
        label: 'Who can open it',
        hint: 'Private pages answer "not found" to everyone else, so nothing leaks.',
        control: h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Who can open the status page' },
          [['public', 'Anyone with the link'], ['private', 'Only signed-in staff']].map(([value, label]) => h('label', { class: 'seg' },
            h('input', {
              type: 'radio', name: 'sp-visibility', value, checked: draft.visibility === value,
              onchange: () => {
                set('visibility', value);
              },
            }),
            h('span', null, label)))),
      }),

      h('div', { style: { padding: '14px 20px', display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { class: 'action-row' },
          h('h3', { style: { flex: '1', fontSize: '14px', fontWeight: 600, minWidth: '200px' } }, 'Service groups'),
          button('Add group', { kind: 'ghost', small: true, icon: 'plus', onclick: () => {
            draft.categories.push({ name: 'Services', monitors: [] });
            ctx.refresh();
          } })),
        h('p', { style: S.muted }, 'Group services, for example "Websites" and "Game servers". A service can sit in one group.'),
        draft.categories.map((_, index) => categoryEditor(ctx, st, draft, index))),

      h('div', { style: { padding: '14px 20px', display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { class: 'action-row' },
          h('h3', { style: { flex: '1', fontSize: '14px', fontWeight: 600, minWidth: '200px' } }, 'Announcements'),
          button('Add announcement', { kind: 'ghost', small: true, icon: 'plus', onclick: () => {
            draft.announcements.push({ title: '', message: '', level: 'info', resolvedAt: null });
            ctx.refresh();
          } })),
        h('p', { style: S.muted }, 'Short notices at the top of the page, like a fix or a known problem.'),
        draft.announcements.map((_, index) => announcementEditor(ctx, st, draft, index))),

      h('div', { style: { padding: '14px 20px', display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { class: 'action-row' },
          h('h3', { style: { flex: '1', fontSize: '14px', fontWeight: 600, minWidth: '200px' } }, 'Scheduled maintenance'),
          button('Add window', { kind: 'ghost', small: true, icon: 'plus', onclick: () => {
            draft.maintenance.push({ title: '', message: '', start: null, end: null, monitors: [] });
            ctx.refresh();
          } })),
        h('p', { style: S.muted }, 'Planned work shows as an upcoming card, then as maintenance while it runs.'),
        draft.maintenance.map((_, index) => maintenanceEditor(ctx, st, draft, index))),

      h('div', { style: { padding: '14px 20px' } },
        h('div', { class: 'action-row' },
          button(st.saving ? 'Saving…' : (st.editingId ? 'Save status page' : 'Create status page'), { kind: 'primary', icon: 'check', disabled: st.saving, onclick: () => spSave(ctx, st) }),
          button('Cancel', { kind: 'ghost', onclick: () => {
            st.editor = null;
            st.editingId = null;
            st.draft = emptyStatusPage();
            st.formError = null;
            ctx.refresh();
          } }),
          slugPreview && h('a', { class: 'btn btn-ghost btn-small', href: slugPreview, target: '_blank', rel: 'noopener' }, icon('external-link', 'icon icon-xs'), h('span', null, 'Preview'))))));
}

function statusPageCard(ctx, st, page) {
  return h('article', { style: { ...S.card, display: 'flex', flexDirection: 'column' } },
    h('div', { style: { padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
        page.logo ? h('img', { src: page.logo, alt: '', width: 30, height: 30, style: { objectFit: 'contain' } }) : h('span', { style: { ...S.dot(page.colorPrimary), borderRadius: 0 } }),
        h('h3', { style: { flex: '1', minWidth: '0', fontSize: '15px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, page.name),
        badge(page.visibility === 'public' ? 'Public' : 'Private', page.visibility === 'public' ? 'badge-success' : 'badge-muted', page.visibility === 'public' ? 'lock-open' : 'lock')),
      page.description && h('p', { style: { ...S.muted, color: 'var(--bone)' } }, page.description),
      h('div', { style: S.chipRow },
        chip(`${page.monitorIds.length} services`, 'activity'),
        chip(`${page.categories.length} groups`, 'layout-template'),
        page.announcements.filter((a) => !a.resolvedAt).length > 0 && chip(`${page.announcements.filter((a) => !a.resolvedAt).length} notices`, 'megaphone', 'var(--gold)'),
        page.maintenance.length > 0 && chip(`${page.maintenance.length} windows`, 'calendar-clock', 'var(--sky)')),
      h('a', { href: statusUrl(page.slug), target: '_blank', rel: 'noopener', class: 'mono', style: { ...S.mono, color: 'var(--glow)' } }, statusUrl(page.slug))),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', padding: '12px 18px', borderTop: '1px solid var(--line-soft)', marginTop: 'auto' } },
      button('Copy link', { kind: 'secondary', small: true, icon: 'copy', onclick: () => spCopy(ctx, page.slug) }),
      h('a', { class: 'btn btn-ghost btn-small', href: statusUrl(page.slug), target: '_blank', rel: 'noopener' }, icon('external-link', 'icon icon-xs'), h('span', null, 'Open')),
      button('Edit', { kind: 'ghost', small: true, icon: 'pencil', onclick: () => {
        st.editor = page.id;
        st.editingId = page.id;
        st.draft = statusPageDraft(page);
        st.formError = null;
        ctx.refresh();
      } }),
      button(null, { kind: 'ghost', small: true, icon: 'trash-2', aria: `Delete ${page.name}`, title: 'Delete', onclick: () => spDelete(ctx, st, page) })));
}

export const statusPagesPage = {
  key: 'statuspages',
  module: null,
  label: 'Status Pages',
  icon: 'radio',
  group: 'Tools',
  intro: 'Public pages at /status/<slug> with your services, incidents and scheduled maintenance. Pick your own colors and only the services you want to show.',
  render(ctx) {
    const st = spState(ctx);
    if (!st.loaded && !st.loading && !st.error) spLoad(ctx, st);

    if (st.error && !st.loaded) {
      return h('div', { style: S.stack },
        alert('error', 'triangle-alert', st.error),
        h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => spLoad(ctx, st) })));
    }
    if (!st.loaded) {
      return h('div', { class: 'page-loading', style: { ...S.card, padding: '20px' } }, icon('loader-circle', 'icon spin'), 'Loading status pages…');
    }

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px' } },
      st.error && alert('error', 'triangle-alert', st.error),
      h('div', { style: S.rowTop },
        h('div', null,
          h('h2', { class: 'pixel', style: { fontSize: '17px' } }, 'Status pages'),
          h('p', { style: S.muted }, 'Each page has its own address, colors and service list. The page refreshes itself every minute.')),
        h('div', { class: 'action-row' },
          button(st.editor && !st.editingId ? 'Close form' : 'New page', {
            kind: st.editor && !st.editingId ? 'ghost' : 'primary',
            icon: st.editor && !st.editingId ? 'x' : 'plus',
            onclick: () => {
              if (st.editor && !st.editingId) {
                st.editor = null;
                st.draft = emptyStatusPage();
                st.formError = null;
              } else {
                st.editor = 'new';
                st.editingId = null;
                st.draft = emptyStatusPage();
                st.formError = null;
              }
              ctx.refresh();
            },
          }),
          button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: st.loading, onclick: () => spLoad(ctx, st, { quiet: true }) }))),
      st.editor && statusEditor(ctx, st),
      st.pages.length === 0
        ? emptyState('radio', 'No status pages yet', st.monitors.length === 0
          ? 'Add a monitor on the Monitoring page first, then build a public page from it.'
          : 'Create a public page with the services you want to show. Visitors see live status, uptime and incidents.', button('Create a status page', { kind: 'primary', icon: 'plus', onclick: () => {
          st.editor = 'new';
          st.editingId = null;
          st.draft = emptyStatusPage();
          ctx.refresh();
        } }))
        : h('div', { style: S.grid }, st.pages.map((page) => statusPageCard(ctx, st, page))),
      h('p', { style: { ...S.muted, fontSize: '12px' } },
        'The page is served by the dashboard, so the dashboard has to be running. Private pages answer "not found" to anyone who is not signed in as staff.'));
  },
};
