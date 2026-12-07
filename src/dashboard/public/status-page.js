// Public status page renderer.
// Served by /status-page.js with the dashboard's strict public CSP: no inline styles, no inline
// scripts and no third-party hosts. Every node is created with the DOM API, dynamic colours are set
// through CSSOM custom properties, and every string from the API is inserted as text.
//
// API: GET /api/public/status/<slug> returns the scrubbed public payload. A missing or private page
// answers 404, which this script shows as a neutral "not available" screen with no extra detail.
(() => {
  'use strict';

  const root = document.getElementById('status');
  if (!root) return;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const REFRESH_MS = 60_000;
  const TICK_MS = 10_000;
  const MAX_BARS = 30;

  const STATUS = {
    up: { label: 'Operational', tone: 'ok', rank: 0 },
    degraded: { label: 'Degraded', tone: 'warn', rank: 1 },
    down: { label: 'Offline', tone: 'bad', rank: 2 },
    maintenance: { label: 'Maintenance', tone: 'maint', rank: 3 },
    paused: { label: 'Paused', tone: 'muted', rank: 4 },
    unknown: { label: 'No data yet', tone: 'muted', rank: 5 },
  };

  const STATUS_ALIASES = {
    up: ['up', 'online', 'operational', 'healthy', 'ok', 'passing', 'running', 'available'],
    degraded: ['degraded', 'warn', 'warning', 'slow', 'partial', 'minor'],
    down: ['down', 'offline', 'outage', 'failing', 'failed', 'error', 'unavailable', 'critical', 'major'],
    maintenance: ['maintenance', 'maintaining', 'scheduled', 'under_maintenance'],
    paused: ['paused', 'disabled', 'off', 'stopped'],
  };

  // ---- DOM helpers ---------------------------------------------------------------------------

  function append(node, children) {
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false || child === '') continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function make(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'style') {
        for (const [name, v] of Object.entries(value)) {
          if (v === null || v === undefined || v === false) continue;
          node.style.setProperty(name, String(v));
        }
      } else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    return append(node, children);
  }

  const ICONS = {
    check: ['M5 12l4 4L19 6'],
    alert: ['M12 9v4', 'M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0', 'M12 16h.01'],
    wrench: ['M7 10h3v-3l-3.5 -3.5a6 6 0 1 0 6 6l-2.5 2.5', 'M13 13l6.5 6.5'],
    clock: ['M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0', 'M12 7v5l3 3'],
    refresh: ['M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4', 'M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4'],
    megaphone: ['M18 8a3 3 0 0 1 0 6', 'M10 8v11a1 1 0 0 1 -1 1h-1a1 1 0 0 1 -1 -1v-5', 'M12 8l4.524 -3.77a.9 .9 0 0 1 1.476 .692v12.156a.9 .9 0 0 1 -1.476 .692l-4.524 -3.77h-8a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h8'],
    shield: ['M12 3a12 12 0 0 0 8.5 3a12 12 0 0 1 -8.5 15a12 12 0 0 1 -8.5 -15a12 12 0 0 0 8.5 -3'],
    activity: ['M3 12h4l3 8l4 -16l3 8h4'],
    info: ['M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0', 'M12 9h.01', 'M11 12h1v4h1'],
    users: ['M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0', 'M3 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2', 'M16 3.13a4 4 0 0 1 0 7.75', 'M21 21v-2a4 4 0 0 0 -3 -3.85'],
  };

  function svgIcon(name, cls = 'sp-icon') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const attrs = {
      viewBox: '0 0 24 24',
      class: cls,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    };
    for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, value);
    for (const d of ICONS[name] ?? ICONS.activity) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  // ---- Small value helpers -------------------------------------------------------------------

  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

  function normalizeStatus(value) {
    const raw = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!raw) return 'unknown';
    for (const [status, aliases] of Object.entries(STATUS_ALIASES)) {
      if (aliases.includes(raw)) return status;
    }
    if (raw.includes('maintain')) return 'maintenance';
    if (raw.includes('degrad')) return 'degraded';
    if (raw.includes('down') || raw.includes('outage')) return 'down';
    if (raw.includes('up') || raw.includes('online')) return 'up';
    return 'unknown';
  }

  function toArray(value) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') return Object.values(value);
    return [];
  }

  // History may arrive as an array or as { days: [...] } / { history: [...] }.
  function toHistory(value) {
    if (!value) return [];
    if (Array.isArray(value)) return value;
    if (typeof value === 'object') {
      for (const key of ['days', 'history', 'entries', 'rows', 'results']) {
        if (Array.isArray(value[key])) return value[key];
      }
      return Object.values(value);
    }
    return [];
  }

  function parseTime(value) {
    const date = new Date(value ?? NaN);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function dateText(value, { withTime = false } = {}) {
    const date = parseTime(value);
    if (!date) return '';
    return date.toLocaleString(undefined, withTime
      ? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
      : { month: 'short', day: 'numeric' });
  }

  function relative(value) {
    const date = parseTime(value);
    if (!date) return '';
    const seconds = Math.round((date.getTime() - Date.now()) / 1000);
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    const units = [['year', 31_536_000], ['month', 2_592_000], ['week', 604_800], ['day', 86_400], ['hour', 3600], ['minute', 60]];
    for (const [unit, size] of units) {
      if (Math.abs(seconds) >= size) return rtf.format(Math.round(seconds / size), unit);
    }
    return rtf.format(seconds, 'second');
  }

  function durationText(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 1) return 'under a minute';
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (hours < 24) return rest ? `${hours}h ${rest}m` : `${hours}h`;
    const days = Math.floor(hours / 24);
    return `${days}d ${hours % 24}h`;
  }

  const msText = (value) => {
    const n = num(value);
    if (n === null) return '';
    if (n < 1000) return `${Math.round(n)} ms`;
    return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)} s`;
  };

  const percent = (value) => {
    const n = num(value);
    if (n === null) return null;
    return clamp(n <= 1 ? n * 100 : n, 0, 100);
  };

  function pctText(value, digits = 2) {
    const pct = percent(value);
    if (pct === null) return '';
    if (pct >= 99.995) return '100%';
    return `${pct.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '')}%`;
  }

  const isHex = (value) => /^#[0-9a-f]{6}$/i.test(String(value ?? '').trim());
  const isDiscordCdn = (value) => /^https:\/\/cdn\.discordapp\.com\//i.test(String(value ?? '').trim());

  function luminance(hex) {
    const value = String(hex).replace('#', '');
    const channels = [0, 2, 4].map((i) => {
      const c = Number.parseInt(value.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }

  // ---- Payload normalisation -----------------------------------------------------------------

  function normalizeMonitor(raw) {
    const meta = raw?.latestMeta ?? raw?.meta ?? raw?.metrics ?? {};
    const type = String(raw?.type ?? raw?.kind ?? 'http').toLowerCase();
    const uptime = raw?.uptime30d ?? raw?.uptime30 ?? raw?.uptime ?? raw?.uptimePercent;
    const history = raw?.history ?? raw?.days ?? raw?.uptimeHistory ?? raw?.uptimeDays ?? meta?.history;
    return {
      id: String(raw?.id ?? ''),
      name: String(raw?.name ?? raw?.title ?? 'Service'),
      type,
      target: String(raw?.target ?? raw?.url ?? raw?.host ?? ''),
      status: normalizeStatus(raw?.status ?? raw?.state ?? meta?.status),
      latencyMs: num(raw?.latencyMs ?? raw?.latency ?? meta?.latencyMs ?? meta?.latency),
      uptime,
      history: toHistory(history),
      players: num(raw?.players ?? raw?.playersOnline ?? meta?.players),
      maxPlayers: num(raw?.maxPlayers ?? meta?.maxPlayers),
      message: String(raw?.message ?? raw?.error ?? ''),
      incidents: toArray(raw?.incidents),
      updatedAt: raw?.lastCheckedAt ?? raw?.checkedAt ?? raw?.updatedAt ?? meta?.at ?? null,
    };
  }

  function monitorFromEntry(entry, pool) {
    if (entry && typeof entry === 'object') return normalizeMonitor(entry);
    return pool.get(String(entry)) ?? null;
  }

  function buildMonitorPool(page, data) {
    const pool = new Map();
    const lists = [page?.monitors, page?.services, data?.monitors, data?.services, page?.checks, data?.checks];
    for (const list of lists) {
      for (const item of toArray(list)) {
        if (!item || typeof item !== 'object') continue;
        const monitor = normalizeMonitor(item);
        if (monitor.id) pool.set(monitor.id, monitor);
      }
    }
    return pool;
  }

  function buildCategories(page, pool) {
    const rawGroups = toArray(page?.categories ?? page?.groups ?? page?.serviceGroups ?? page?.service_groups);
    if (rawGroups.length) {
      return rawGroups
        .map((group) => {
          const entries = group?.monitors ?? group?.services ?? group?.monitorIds ?? group?.items ?? [];
          const monitors = toArray(entries).map((entry) => monitorFromEntry(entry, pool)).filter(Boolean);
          return { name: String(group?.name ?? group?.title ?? 'Services'), monitors };
        })
        .filter((group) => group.monitors.length > 0);
    }
    const flat = [...pool.values()];
    const seen = new Set();
    const monitors = flat.filter((monitor) => {
      const key = monitor.id || monitor.name;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return monitors.length ? [{ name: 'Services', monitors }] : [];
  }

  function normalizeAnnouncement(raw) {
    return {
      id: String(raw?.id ?? ''),
      title: String(raw?.title ?? raw?.name ?? 'Notice'),
      message: String(raw?.message ?? raw?.body ?? raw?.text ?? ''),
      level: ['critical', 'warning', 'warn', 'info'].includes(String(raw?.level ?? raw?.tone ?? '').toLowerCase())
        ? String(raw?.level ?? raw?.tone).toLowerCase().replace('warn', 'warning')
        : 'info',
      createdAt: raw?.createdAt ?? raw?.at ?? raw?.publishedAt ?? null,
      resolvedAt: raw?.resolvedAt ?? raw?.endedAt ?? null,
    };
  }

  function normalizeMaintenance(raw) {
    const start = raw?.start ?? raw?.startsAt ?? raw?.from ?? null;
    const end = raw?.end ?? raw?.endsAt ?? raw?.to ?? null;
    const now = Date.now();
    const startMs = parseTime(start)?.getTime() ?? null;
    const endMs = parseTime(end)?.getTime() ?? null;
    const running = startMs !== null && endMs !== null && now >= startMs && now <= endMs;
    return {
      id: String(raw?.id ?? ''),
      title: String(raw?.title ?? raw?.name ?? 'Scheduled maintenance'),
      message: String(raw?.message ?? raw?.body ?? raw?.text ?? ''),
      start,
      end,
      running,
      monitors: toArray(raw?.monitors ?? raw?.monitorIds ?? raw?.services),
    };
  }

  function normalizeIncident(raw, fallbackName) {
    const started = raw?.startedAt ?? raw?.start ?? raw?.at ?? raw?.createdAt ?? null;
    const resolved = raw?.resolvedAt ?? raw?.endedAt ?? raw?.end ?? null;
    const open = !resolved && raw?.resolved !== true && String(raw?.status ?? '').toLowerCase() !== 'resolved';
    return {
      id: String(raw?.id ?? ''),
      name: String(raw?.monitorName ?? raw?.monitor ?? raw?.name ?? fallbackName ?? 'Service'),
      title: String(raw?.title ?? raw?.summary ?? ''),
      message: String(raw?.message ?? raw?.cause ?? raw?.reason ?? ''),
      startedAt: started,
      resolvedAt: resolved,
      open,
      duration: started && resolved ? new Date(resolved).getTime() - new Date(started).getTime() : null,
    };
  }

  function normalizePage(data) {
    const page = data?.page && typeof data.page === 'object' ? data.page : data ?? {};
    const pool = buildMonitorPool(page, data);
    const categories = buildCategories(page, pool);
    const monitors = categories.flatMap((group) => group.monitors);

    const announcements = toArray(page?.announcements ?? page?.notices ?? page?.updates ?? data?.announcements)
      .map(normalizeAnnouncement)
      .filter((item) => !item.resolvedAt);

    const maintenance = toArray(page?.maintenance ?? page?.scheduledMaintenance ?? page?.maintenanceWindows ?? data?.maintenance)
      .map(normalizeMaintenance)
      .filter((item) => {
        const end = parseTime(item.end)?.getTime();
        return end === null || end === undefined ? true : end > Date.now();
      })
      .sort((a, b) => (parseTime(a.start)?.getTime() ?? Infinity) - (parseTime(b.start)?.getTime() ?? Infinity));

    const incidentRows = [
      ...toArray(page?.incidents ?? data?.incidents ?? page?.incidentHistory ?? data?.incidentHistory),
    ];
    for (const monitor of monitors) {
      for (const incident of monitor.incidents) incidentRows.push({ ...incident, monitorName: incident?.monitorName ?? monitor.name });
    }
    const seen = new Set();
    const incidents = incidentRows
      .map((incident) => normalizeIncident(incident))
      .filter((incident) => {
        const key = incident.id || `${incident.name}|${incident.startedAt ?? ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => {
        if (a.open !== b.open) return a.open ? -1 : 1;
        return (parseTime(b.startedAt)?.getTime() ?? 0) - (parseTime(a.startedAt)?.getTime() ?? 0);
      })
      .slice(0, 12);

    return {
      name: String(page?.name ?? page?.title ?? data?.name ?? 'Service status'),
      description: String(page?.description ?? page?.summary ?? data?.description ?? ''),
      logo: page?.logo ?? page?.logoUrl ?? data?.logo ?? null,
      accent: isHex(page?.colorPrimary ?? page?.primaryColor ?? page?.accent ?? data?.colorPrimary) ? String(page?.colorPrimary ?? page?.primaryColor ?? page?.accent ?? data?.colorPrimary) : '#8fd14f',
      background: isHex(page?.colorBg ?? page?.backgroundColor ?? page?.bg ?? data?.colorBg) ? String(page?.colorBg ?? page?.backgroundColor ?? page?.bg ?? data?.colorBg) : '#070a08',
      categories,
      monitors,
      announcements,
      maintenance,
      incidents,
      updatedAt: page?.updatedAt ?? data?.updatedAt ?? null,
    };
  }

  // ---- Overall state -------------------------------------------------------------------------

  function overall(model) {
    const active = model.monitors.filter((monitor) => monitor.status !== 'paused');
    const total = active.length;
    const counts = { up: 0, degraded: 0, down: 0, maintenance: 0, unknown: 0 };
    for (const monitor of active) counts[monitor.status] = (counts[monitor.status] ?? 0) + 1;

    let tone = 'ok';
    let title = 'All Systems Operational';
    let detail = '';

    if (total === 0) {
      tone = 'none';
      title = 'No services listed';
      detail = 'This page does not have any services on it yet.';
    } else if (counts.down > 0) {
      tone = 'bad';
      title = counts.down === total && total > 1 ? 'Major Outage' : 'Partial Outage';
      detail = counts.down === 1 ? '1 service is offline.' : `${counts.down} services are offline.`;
    } else if (counts.degraded > 0) {
      tone = 'warn';
      title = 'Partial Outage';
      detail = counts.degraded === 1 ? '1 service is answering slowly or partly.' : `${counts.degraded} services are answering slowly or partly.`;
    } else if (counts.maintenance > 0) {
      tone = 'maint';
      title = 'Under Maintenance';
      detail = counts.maintenance === 1 ? '1 service is in a maintenance window.' : `${counts.maintenance} services are in a maintenance window.`;
    } else if (counts.up === 0) {
      tone = 'muted';
      title = 'Status Unavailable';
      detail = 'No checks have run yet.';
    } else {
      detail = total === 1 ? 'The service is online.' : `All ${total} services are online.`;
    }

    return { tone, title, detail, counts, total };
  }

  // ---- History bars --------------------------------------------------------------------------

  function barState(value) {
    if (value === null || value === undefined) return 'empty';
    if (typeof value === 'boolean') return value ? 'ok' : 'bad';
    if (typeof value === 'string') {
      const status = normalizeStatus(value);
      if (status === 'up') return 'ok';
      if (status === 'degraded') return 'warn';
      if (status === 'down') return 'bad';
      if (status === 'maintenance') return 'maint';
      const pct = percent(Number(value));
      if (pct === null) return 'empty';
      return pct >= 99.5 ? 'ok' : pct >= 90 ? 'warn' : 'bad';
    }
    if (typeof value === 'number') {
      const pct = percent(value);
      return pct === null ? 'empty' : pct >= 99.5 ? 'ok' : pct >= 90 ? 'warn' : 'bad';
    }
    if (typeof value === 'object') {
      if (value.ok !== undefined) return value.ok ? 'ok' : 'bad';
      const uptime = percent(value.uptime ?? value.percent ?? value.pct ?? value.availability);
      if (uptime !== null) return uptime >= 99.5 ? 'ok' : uptime >= 90 ? 'warn' : 'bad';
      const status = normalizeStatus(value.status ?? value.state);
      if (status === 'up') return 'ok';
      if (status === 'degraded') return 'warn';
      if (status === 'down') return 'bad';
      if (status === 'maintenance') return 'maint';
    }
    return 'empty';
  }

  function barLabel(state) {
    return { ok: 'Operational', warn: 'Degraded', bad: 'Offline', maint: 'Maintenance', empty: 'No data' }[state];
  }

  function buildBars(monitor) {
    const entries = monitor.history.slice(-MAX_BARS);
    const rows = [];
    for (let i = 0; i < MAX_BARS; i += 1) {
      const index = i - (MAX_BARS - entries.length);
      const entry = index >= 0 ? entries[index] : null;
      const state = entry === null ? 'empty' : barState(entry);
      const day = entry && typeof entry === 'object'
        ? entry.day ?? entry.date ?? entry.at ?? entry.startedAt
        : null;
      const fallback = new Date(Date.now() - (MAX_BARS - 1 - i) * 86_400_000).toISOString();
      rows.push({ state, label: barLabel(state), day: day ?? fallback });
    }
    return rows;
  }

  function uptimeValue(monitor) {
    const direct = percent(monitor.uptime);
    if (direct !== null) return direct;
    const numeric = monitor.history
      .map((entry) => (entry && typeof entry === 'object'
        ? percent(entry.uptime ?? entry.percent ?? entry.pct ?? entry.availability)
        : percent(entry)))
      .filter((value) => value !== null);
    if (!numeric.length) return null;
    return numeric.reduce((sum, value) => sum + value, 0) / numeric.length;
  }

  // ---- Theme ---------------------------------------------------------------------------------

  let metaTheme = document.querySelector('meta[name="theme-color"]');

  function applyTheme(model) {
    const rootStyle = document.documentElement.style;
    const light = luminance(model.background) > 0.5;
    rootStyle.setProperty('--sp-accent', model.accent);
    rootStyle.setProperty('--sp-bg', model.background);
    rootStyle.setProperty('--sp-on-accent', luminance(model.accent) > 0.5 ? '#071009' : '#ffffff');
    rootStyle.setProperty('--sp-ink', light ? '#121a11' : '#ece8dd');
    rootStyle.setProperty('--sp-soft', light ? '#4c5b48' : '#9aa694');
    rootStyle.setProperty('--sp-dim', light ? '#697966' : '#8a9784');
    document.documentElement.style.colorScheme = light ? 'light' : 'dark';
    if (!metaTheme) {
      metaTheme = document.createElement('meta');
      metaTheme.setAttribute('name', 'theme-color');
      document.head.append(metaTheme);
    }
    metaTheme.setAttribute('content', model.background);
  }

  // ---- Rendering -----------------------------------------------------------------------------

  let updatedEl = null;
  let lastLoaded = 0;
  let loadedOnce = false;

  function brandMark(model) {
    const initial = model.name.trim().slice(0, 2).toUpperCase() || 'SP';
    const fallback = make('span', { class: 'sp-mark', 'aria-hidden': 'true' }, initial);
    if (!isDiscordCdn(model.logo)) return fallback;
    const img = make('img', {
      class: 'sp-logo',
      src: model.logo,
      alt: '',
      loading: 'eager',
      referrerpolicy: 'no-referrer',
      decoding: 'async',
      onerror: () => img.replaceWith(fallback),
    });
    return img;
  }

  function header(model) {
    updatedEl = make('span', { class: 'sp-updated', id: 'sp-updated', role: 'status' }, loadedOnce ? 'Live' : 'Loading');
    const refresh = make('button', {
      type: 'button',
      class: 'sp-refresh',
      'aria-label': 'Refresh status',
      title: 'Refresh status',
      onclick: () => load({ manual: true }),
    }, svgIcon('refresh'));
    return make('header', { class: 'sp-head' },
      make('div', { class: 'sp-brand' },
        make('span', { class: 'sp-brand-mark' }, brandMark(model)),
        make('div', { class: 'sp-brand-text' },
          make('p', { class: 'sp-kicker' }, 'Service status'),
          make('h1', null, model.name),
          model.description && make('p', { class: 'sp-desc' }, model.description))),
      make('div', { class: 'sp-live' },
        make('span', { class: 'sp-pulse', 'aria-hidden': 'true' }),
        updatedEl,
        refresh));
  }

  function banner(model, state) {
    const icon = state.tone === 'ok' ? 'check' : state.tone === 'maint' ? 'wrench' : state.tone === 'none' ? 'info' : 'alert';
    return make('section', { class: `sp-banner sp-banner--${state.tone}`, role: 'status', 'aria-live': 'polite' },
      make('span', { class: 'sp-banner-icon' }, svgIcon(icon)),
      make('div', { class: 'sp-banner-text' },
        make('h2', null, state.title),
        make('p', null, state.detail)),
      state.total > 0 && make('span', { class: 'sp-banner-count' },
        make('strong', null, state.total - state.counts.down - state.counts.degraded - state.counts.maintenance - state.counts.unknown),
        ` / ${state.total}`,
        make('span', null, 'ok')));
  }

  function notices(model) {
    if (!model.announcements.length) return null;
    return make('section', { class: 'sp-section sp-announcements', 'aria-label': 'Announcements' },
      model.announcements.map((item) => make('article', { class: `sp-notice sp-notice--${item.level}` },
        make('span', { class: 'sp-notice-icon' }, svgIcon('megaphone')),
        make('div', { class: 'sp-notice-body' },
          make('h3', null, item.title),
          item.message && make('p', null, item.message),
          item.createdAt && make('p', { class: 'sp-note-time' }, `Posted ${relative(item.createdAt)}`)))));
  }

  function maintenanceSection(model, monitorNames) {
    if (!model.maintenance.length) return null;
    return make('section', { class: 'sp-section', 'aria-labelledby': 'sp-maint-title' },
      make('div', { class: 'sp-section-head' },
        make('h2', { id: 'sp-maint-title' }, 'Scheduled maintenance'),
        make('span', null, model.maintenance.length === 1 ? '1 window' : `${model.maintenance.length} windows`)),
      make('div', { class: 'sp-maintenance' },
        model.maintenance.map((item) => {
          const names = item.monitors
            .map((entry) => (entry && typeof entry === 'object' ? entry.name : monitorNames.get(String(entry))))
            .filter(Boolean);
          return make('article', { class: `sp-maint${item.running ? ' is-running' : ''}` },
            make('div', { class: 'sp-maint-top' },
              make('span', { class: `sp-pill sp-pill--${item.running ? 'maint' : 'info'}` }, item.running ? 'In progress' : 'Scheduled'),
              make('span', { class: 'sp-maint-time' },
                dateText(item.start, { withTime: true }),
                item.end ? ` → ${dateText(item.end, { withTime: true })}` : '')),
            make('h3', null, item.title),
            item.message && make('p', null, item.message),
            names.length > 0 && make('p', { class: 'sp-maint-services' }, 'Affects: ', names.join(', ')));
        })));
  }

  function serviceRow(monitor) {
    const info = STATUS[monitor.status] ?? STATUS.unknown;
    const bars = buildBars(monitor);
    const uptime = uptimeValue(monitor);
    const latency = msText(monitor.latencyMs);
    const showPlayers = (monitor.type.startsWith('mc_') || monitor.type === 'minecraft')
      && monitor.players !== null;

    return make('li', { class: 'sp-service' },
      make('div', { class: 'sp-service-row' },
        make('div', { class: 'sp-service-id' },
          make('span', { class: `sp-dot sp-dot--${info.tone}`, 'aria-hidden': 'true' }),
          make('div', { class: 'sp-service-text' },
            make('p', { class: 'sp-service-name' }, monitor.name,
              monitor.type === 'mc_java' || monitor.type === 'mc_bedrock'
                ? make('span', { class: 'sp-service-tag' }, monitor.type === 'mc_java' ? 'Java' : 'Bedrock')
                : null),
            monitor.target && make('p', { class: 'sp-service-target' }, monitor.target))),
        showPlayers && make('span', { class: 'sp-chip sp-chip--players', title: 'Players online' },
          svgIcon('users', 'sp-icon sp-icon--inline'),
          monitor.maxPlayers !== null ? `${monitor.players} / ${monitor.maxPlayers}` : String(monitor.players)),
        latency && make('span', { class: 'sp-chip sp-chip--latency', title: 'Response time' }, latency),
        make('span', { class: `sp-badge sp-badge--${info.tone}` }, info.label)),
      make('div', { class: 'sp-uptime' },
        make('div', {
          class: 'sp-bars',
          role: 'img',
          'aria-label': `30-day history: ${bars.map((bar) => bar.label).join(', ')}`,
        },
        bars.map((bar) => make('span', {
          class: `sp-bar sp-bar--${bar.state}`,
          title: `${dateText(bar.day)}: ${bar.label}`,
          'aria-hidden': 'true',
        }))),
        make('span', { class: 'sp-uptime-value', title: '30-day uptime' }, uptime !== null ? pctText(uptime) : 'No data')),
      monitor.message && monitor.status !== 'up' && !monitor.message.includes('secret')
        ? make('p', { class: 'sp-service-message' }, monitor.message)
        : null);
  }

  function servicesSection(model) {
    if (!model.categories.length) {
      return make('section', { class: 'sp-section', 'aria-labelledby': 'sp-services-title' },
        make('div', { class: 'sp-section-head' },
          make('h2', { id: 'sp-services-title' }, 'Services'),
          make('span', null, '30-day uptime')),
        make('p', { class: 'sp-empty' }, 'No services are listed on this page yet.'));
    }
    return make('section', { class: 'sp-section', 'aria-labelledby': 'sp-services-title' },
      make('div', { class: 'sp-section-head' },
        make('h2', { id: 'sp-services-title' }, 'Services'),
        make('span', null, '30-day uptime')),
      make('div', { class: 'sp-categories' },
        model.categories.map((group) => make('section', { class: 'sp-category' },
          make('div', { class: 'sp-cat-head' },
            make('h3', null, group.name),
            make('span', null, group.monitors.length === 1 ? '1 service' : `${group.monitors.length} services`)),
          make('ul', { class: 'sp-services' }, group.monitors.map(serviceRow))))));
  }

  function timeline(model) {
    if (!model.incidents.length) {
      return make('section', { class: 'sp-section', 'aria-labelledby': 'sp-incidents-title' },
        make('div', { class: 'sp-section-head' },
          make('h2', { id: 'sp-incidents-title' }, 'Recent incidents'),
          make('span', null, 'Last 30 days')),
        make('p', { class: 'sp-empty sp-empty--good' }, svgIcon('shield'), 'No incidents recorded.'));
    }
    return make('section', { class: 'sp-section', 'aria-labelledby': 'sp-incidents-title' },
      make('div', { class: 'sp-section-head' },
        make('h2', { id: 'sp-incidents-title' }, 'Recent incidents'),
        make('span', null, 'Last 30 days')),
      make('ol', { class: 'sp-timeline' },
        model.incidents.map((incident) => make('li', { class: `sp-event${incident.open ? ' is-open' : ''}` },
          make('span', { class: `sp-event-dot sp-event-dot--${incident.open ? 'bad' : 'ok'}`, 'aria-hidden': 'true' }),
          make('div', { class: 'sp-event-body' },
            make('div', { class: 'sp-event-head' },
              make('h3', null, incident.name),
              make('span', { class: `sp-pill sp-pill--${incident.open ? 'bad' : 'ok'}` }, incident.open ? 'Ongoing' : 'Resolved')),
            incident.title && incident.title !== incident.name && make('p', { class: 'sp-event-title' }, incident.title),
            incident.message && make('p', null, incident.message),
            make('p', { class: 'sp-event-time' },
              incident.startedAt ? `Started ${dateText(incident.startedAt, { withTime: true })}` : '',
              incident.duration ? ` · lasted ${durationText(incident.duration)}` : incident.open ? ' · still open' : ''))))));
  }

  function footer(model) {
    return make('footer', { class: 'sp-foot' },
      make('p', null,
        'Powered by Melon',
        model.updatedAt ? ` · data from ${relative(model.updatedAt)}` : '',
        ' · refreshes every minute'));
  }

  function render(model) {
    applyTheme(model);
    const state = overall(model);
    const monitorNames = new Map(model.monitors.map((monitor) => [monitor.id, monitor.name]));
    root.replaceChildren(
      header(model),
      banner(model, state),
      notices(model),
      maintenanceSection(model, monitorNames),
      servicesSection(model),
      timeline(model),
      footer(model));
    root.setAttribute('aria-busy', 'false');
    root.classList.add('is-ready');
    document.title = `${model.name} · Status`;
    loadedOnce = true;
    lastLoaded = Date.now();
    updateStamp();
  }

  function renderLoading() {
    root.setAttribute('aria-busy', 'true');
    root.replaceChildren(
      make('div', { class: 'sp-state sp-state--loading' },
        make('span', { class: 'sp-spinner', 'aria-hidden': 'true' }),
        make('p', null, 'Loading the current status…')));
  }

  function renderUnavailable() {
    root.setAttribute('aria-busy', 'false');
    root.replaceChildren(
      make('div', { class: 'sp-state' },
        make('span', { class: 'sp-state-icon' }, svgIcon('shield')),
        make('h1', null, 'Status page not available'),
        make('p', null, 'This page may have been removed, or it may be set to private. Check the link and try again.')));
    document.title = 'Status not available';
  }

  function renderError() {
    root.setAttribute('aria-busy', 'false');
    root.replaceChildren(
      make('div', { class: 'sp-state' },
        make('span', { class: 'sp-state-icon' }, svgIcon('alert')),
        make('h1', null, 'Could not load the status page'),
        make('p', null, 'The dashboard could not be reached. Check your connection, then try again.'),
        make('button', {
          type: 'button',
          class: 'sp-retry',
          onclick: () => load({ manual: true }),
        }, 'Try again')));
    document.title = 'Status unavailable';
  }

  function updateStamp() {
    if (!updatedEl || !lastLoaded) return;
    const seconds = Math.max(0, Math.round((Date.now() - lastLoaded) / 1000));
    const text = seconds < 10 ? 'Updated just now' : seconds < 60 ? `Updated ${seconds}s ago` : `Updated ${Math.round(seconds / 60)}m ago`;
    updatedEl.textContent = text;
  }

  // ---- Loading and refresh -------------------------------------------------------------------

  let controller = null;
  let refreshTimer = 0;
  let tickTimer = 0;
  let hasData = false;

  function slug() {
    const fromBody = document.body?.dataset?.slug;
    if (fromBody) return fromBody;
    const match = location.pathname.match(/^\/status\/([^/]+)\/?$/);
    return match ? decodeURIComponent(match[1]) : '';
  }

  async function load({ manual = false } = {}) {
    const name = slug();
    if (!name) {
      renderUnavailable();
      return;
    }
    if (controller) controller.abort();
    controller = new AbortController();
    const refreshButton = root.querySelector('.sp-refresh');
    if (refreshButton) {
      refreshButton.disabled = true;
      refreshButton.classList.add('is-busy');
    }
    if (!hasData) renderLoading();

    try {
      const response = await fetch(`/api/public/status/${encodeURIComponent(name)}`, {
        signal: controller.signal,
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      if (response.status === 404) {
        hasData = false;
        stopTimers();
        renderUnavailable();
        return;
      }
      if (!response.ok) throw new Error(`status ${response.status}`);
      const data = await response.json();
      const model = normalizePage(data);
      hasData = true;
      render(model);
      schedule();
    } catch (error) {
      if (error?.name === 'AbortError') return;
      if (!hasData) renderError();
      else if (updatedEl) updatedEl.textContent = 'Update failed';
      if (manual && !hasData) renderError();
    } finally {
      const button = root.querySelector('.sp-refresh');
      if (button) {
        button.disabled = false;
        button.classList.remove('is-busy');
      }
    }
  }

  function schedule() {
    stopTimers();
    refreshTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, REFRESH_MS);
    tickTimer = window.setInterval(updateStamp, TICK_MS);
  }

  function stopTimers() {
    if (refreshTimer) window.clearInterval(refreshTimer);
    if (tickTimer) window.clearInterval(tickTimer);
    refreshTimer = 0;
    tickTimer = 0;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && hasData && Date.now() - lastLoaded > REFRESH_MS) load();
  });

  load();
})();
