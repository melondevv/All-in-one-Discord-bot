// Owner-only Self-Hosting Control Center: real host metrics, redacted live logs, runtime settings
// (visual and YAML), maintenance and restart, updates and migrations, and the ten-scope backup and
// migration wizard.
// Strict CSP: plain ES module, DOM built with h() from /ui.js, no innerHTML and no inline style text.
// Every metric is read from the host; anything the host cannot report shows "Unavailable".
import { ago, alert, button, duration, field, h, icon } from '/ui.js';

const NA = 'Unavailable';
// The dashboard API caps a JSON body at 256 KB, so a base64 upload above this is refused early with
// an explanation instead of a failed request.
const MAX_UPLOAD_BYTES = 180 * 1024;
const LOG_LEVELS = [['all', 'All'], ['error', 'Errors'], ['warn', 'Warnings'], ['info', 'Info'], ['debug', 'Debug']];

const TABS = [
  ['overview', 'System Overview', 'activity'],
  ['logs', 'Live Logs', 'scroll-text'],
  ['config', 'Runtime Config', 'settings'],
  ['maintenance', 'Maintenance & Updates', 'power'],
  ['backups', 'Backups & Migration', 'download'],
];

// ---- Values ---------------------------------------------------------------------------------

const asArray = (value) => (Array.isArray(value) ? value : []);
const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const isNil = (value) =>
  value === null || value === undefined || value === '' || (typeof value === 'number' && !Number.isFinite(value));

const plain = (value, fallback = NA) => (isNil(value) ? fallback : String(value));

function integer(value) {
  if (isNil(value)) return NA;
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString() : NA;
}

function bytes(value) {
  if (isNil(value)) return NA;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return NA;
  if (number < 1024) return `${number} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = number / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size >= 100 ? 0 : size >= 10 ? 1 : 2)} ${units[unit]}`;
}

function percent(value, digits = 1) {
  if (isNil(value)) return NA;
  const number = Number(value);
  return Number.isFinite(number) ? `${number.toFixed(digits)}%` : NA;
}

function stamp(value) {
  if (isNil(value) || Number(value) <= 0) return NA;
  const date = new Date(Number(value));
  return Number.isNaN(date.getTime()) ? NA : date.toLocaleString();
}

function relative(value) {
  if (isNil(value) || Number(value) <= 0) return NA;
  return ago(Number(value));
}

function length(value) {
  if (isNil(value)) return NA;
  const number = Number(value);
  return Number.isFinite(number) ? duration(Math.max(0, number)) : NA;
}

function clockTime(value) {
  if (isNil(value)) return NA;
  const date = new Date(Number(value));
  return Number.isNaN(date.getTime()) ? NA : date.toLocaleTimeString();
}

function today(value) {
  if (isNil(value)) return '';
  const date = new Date(Number(value));
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseDay(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const time = new Date(text).getTime();
  return Number.isFinite(time) ? time : null;
}

const sameSetting = (left, right) =>
  typeof left === 'number' && typeof right === 'number' ? left === right : String(left ?? '') === String(right ?? '');

const badge = (label, tone = 'muted') => h('span', { class: `badge badge-${tone}` }, label);
const emptyBlock = (text) => h('p', { class: 'empty' }, text);
const finePrint = (text) => h('p', { class: 'fine' }, text);

// ---- Layout ---------------------------------------------------------------------------------

function block(title, intro, ...children) {
  const body = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
  return h('section', { class: 'block' },
    (title || intro) && h('header', { class: 'block-head' },
      title && h('h2', { class: 'pixel' }, title),
      intro && h('p', { class: 'group-intro' }, intro)),
    body);
}

function facts(entries) {
  return h('dl', { class: 'facts facts-compact' },
    entries.filter(Boolean).map(([label, value, note]) => h('div', null,
      h('dt', null, label),
      h('dd', null, value),
      note && h('p', { class: 'field-hint' }, note))));
}

const numHead = (label) => h('th', { scope: 'col', class: 'num' }, label);

function table(headers, rows) {
  return h('div', { class: 'table-wrap' },
    h('table', { class: 'table' },
      h('thead', null, h('tr', null, headers.map((head) => (head instanceof Node ? head : h('th', { scope: 'col' }, head))))),
      h('tbody', null, rows)));
}

function notices(items, tone = 'warn', iconName = 'info') {
  const lines = asArray(items).filter((item) => !isNil(item));
  if (!lines.length) return null;
  return alert(tone, iconName, lines.map((line) => h('p', null, String(line))));
}

function labelled(id, label, hint, control, stacked = false) {
  return field({ id, label, hint, control, stacked });
}

function missing(text, ctx, st) {
  return h('div', null,
    alert('info', 'info', text),
    h('div', { class: 'action-row' },
      button('Load it now', {
        kind: 'secondary',
        icon: 'refresh-cw',
        onclick: () => {
          st.loaded = false;
          loadAll(ctx, st);
        },
      })));
}

// ---- API ------------------------------------------------------------------------------------

async function request(path, { method = 'GET', body } = {}) {
  const init = { method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
  if (method !== 'GET') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  const apiBase = (window.__JCRIMZY_EMBED__?.apiBase || window.__JCRIMZY_BASE__ || '').replace(/\/+$/, '');
  let response;
  try {
    response = await fetch(`${apiBase}/api${path}`, init);
  } catch {
    throw new Error("Couldn't reach the dashboard. Check your connection and try again.");
  }
  const kind = response.headers.get('content-type') ?? '';
  const data = kind.includes('application/json') ? await response.json().catch(() => null) : null;
  if (response.status === 401) {
    location.href = `/auth/login?next=${encodeURIComponent(location.pathname)}`;
    throw new Error('Please sign in again.');
  }
  if (!response.ok) {
    const error = new Error(data?.error ?? `The request failed (${response.status}).`);
    error.status = response.status;
    error.errors = asArray(data?.errors);
    throw error;
  }
  return data;
}

function errorText(entry) {
  if (typeof entry === 'string') return entry;
  const path = typeof entry?.path === 'string' && entry.path ? `${entry.path}: ` : '';
  const message = typeof entry?.message === 'string' ? entry.message : JSON.stringify(entry);
  return `${path}${message}`;
}

// ---- State ----------------------------------------------------------------------------------

function scheduleDraft(st, schedule) {
  const saved = asObject(schedule);
  return {
    enabled: saved.enabled === true,
    intervalHours: Number.isFinite(Number(saved.intervalHours)) ? Number(saved.intervalHours) : 24,
    retention: Number.isFinite(Number(saved.retention)) ? Number(saved.retention) : 7,
    label: typeof saved.label === 'string' && saved.label ? saved.label : 'Automatic backup',
    includeSecrets: saved.includeSecrets === true,
    scopes: new Set(asArray(saved.scopes).length ? asArray(saved.scopes) : st.scopes),
  };
}

function maintenanceDraft(state) {
  const saved = asObject(state);
  return {
    enabled: saved.enabled === true,
    title: typeof saved.title === 'string' ? saved.title : '',
    message: typeof saved.message === 'string' ? saved.message : '',
    scheduledStart: Number.isFinite(Number(saved.scheduledStart)) ? Number(saved.scheduledStart) : null,
    scheduledEnd: Number.isFinite(Number(saved.scheduledEnd)) ? Number(saved.scheduledEnd) : null,
    disabledFeatures: asArray(saved.disabledFeatures).slice(),
    allowOwnersBypass: saved.allowOwnersBypass !== false,
  };
}

function stateFor(ctx) {
  if (!ctx.ui.controlCenter) {
    ctx.ui.controlCenter = {
      tab: 'overview',
      root: null,
      loaded: false,
      loading: false,
      error: null,
      busy: null,
      overview: null,
      maintenance: null,
      maintenanceDraft: null,
      updater: null,
      lastCheck: null,
      updateResult: null,
      restartResult: null,
      migrations: null,
      logs: [],
      logLevel: 'all',
      logQuery: '',
      logLoading: false,
      logError: null,
      autoRefresh: false,
      config: null,
      yaml: '',
      configDirty: {},
      yamlErrors: [],
      yamlWarnings: [],
      yamlNote: null,
      scopes: [],
      scopeLabels: {},
      backups: [],
      backupScopes: null,
      backupLabel: '',
      includeSecrets: false,
      inspection: null,
      inspectionError: null,
      inspectId: null,
      restoreId: null,
      restoreScopes: null,
      restoreMode: 'merge',
      restoreResult: null,
      schedule: null,
      scheduleDraft: null,
      bundle: null,
      migrationScopes: null,
      uploadFile: null,
      uploadName: null,
      validation: null,
      validationError: null,
    };
  }
  const st = ctx.ui.controlCenter;
  if (!TABS.some(([key]) => key === st.tab)) st.tab = TABS[0][0];
  return st;
}

// ---- Loading --------------------------------------------------------------------------------

async function loadOverview(ctx, st) {
  const data = await request('/control/overview');
  st.overview = data?.overview ?? null;
  st.maintenance = data?.maintenance ?? st.maintenance;
  if (st.maintenance) st.maintenanceDraft = maintenanceDraft(st.maintenance);
  st.updater = data?.updater ?? st.updater;
  st.migrations = data?.migrations ?? st.migrations;
}

async function loadLogs(st) {
  const params = new URLSearchParams({ level: st.logLevel, limit: '200' });
  const search = st.logQuery.trim();
  if (search) params.set('search', search);
  const data = await request(`/control/logs?${params.toString()}`);
  st.logs = asArray(data?.logs);
}

async function loadConfig(st) {
  const data = await request('/control/config');
  st.config = data?.config ?? null;
  st.yaml = typeof data?.yaml === 'string' ? data.yaml : '';
  st.configDirty = {};
}

async function loadBackups(st) {
  const data = await request('/control/backups');
  st.scopes = asArray(data?.scopes);
  st.scopeLabels = asObject(data?.scopeLabels);
  st.backups = asArray(data?.backups);
  st.schedule = data?.schedule ?? null;
  st.scheduleDraft = scheduleDraft(st, data?.schedule);
  if (!st.backupScopes) st.backupScopes = new Set(st.scopes);
  if (!st.migrationScopes) st.migrationScopes = new Set(st.scopes);
}

async function loadAll(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  const results = await Promise.allSettled([loadOverview(ctx, st), loadLogs(st), loadConfig(st), loadBackups(st)]);
  const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason?.message ?? 'A request failed.');
  st.loaded = results.some((result) => result.status === 'fulfilled');
  st.error = failures.length ? failures.join(' ') : null;
  st.loading = false;
  if (!st.loaded) st.error = failures[0] ?? 'The control center could not load.';
  ctx.refresh();
}

async function reloadLogs(ctx, st) {
  st.logLoading = true;
  st.logError = null;
  ctx.refresh();
  try {
    await loadLogs(st);
  } catch (error) {
    st.logError = error.message;
  } finally {
    st.logLoading = false;
    ctx.refresh();
  }
}

async function refreshOverview(ctx, st) {
  if (st.busy) return;
  st.busy = 'overview';
  ctx.refresh();
  try {
    await loadOverview(ctx, st);
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

// A live log view needs a clock that stops when the page or the tab goes away. The panel node is
// kept in state so the timer can notice it is no longer on screen.
let logTimer = null;

function stopLogTimer() {
  if (logTimer === null) return;
  clearInterval(logTimer);
  logTimer = null;
}

function ensurePolling(ctx, st) {
  const wanted = st.autoRefresh && st.tab === 'logs' && st.loaded && !st.busy;
  if (!wanted) {
    stopLogTimer();
    return;
  }
  if (logTimer !== null) return;
  logTimer = setInterval(async () => {
    if (!st.autoRefresh || st.tab !== 'logs' || !st.root?.isConnected) {
      stopLogTimer();
      return;
    }
    try {
      await loadLogs(st);
      st.logError = null;
    } catch (error) {
      st.logError = error.message;
    }
    ctx.refresh();
  }, 5000);
}

// ---- Shell ----------------------------------------------------------------------------------

function tabBar(ctx, st) {
  const current = st.tab;
  const list = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Control Center sections', style: { margin: '0 0 8px', padding: '0' } },
    TABS.map(([key, label, iconName]) => h('button', {
      type: 'button',
      role: 'tab',
      class: 'tab',
      id: `control-tab-${key}`,
      'aria-selected': String(key === current),
      'aria-controls': 'control-panel',
      tabindex: key === current ? '0' : '-1',
      onclick: () => {
        st.tab = key;
        ctx.refresh();
      },
    }, icon(iconName), h('span', null, label))));

  list.addEventListener('keydown', (event) => {
    const index = TABS.findIndex(([key]) => key === st.tab);
    let next = null;
    if (event.key === 'ArrowRight') next = (index + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = TABS.length - 1;
    if (next === null) return;
    event.preventDefault();
    st.tab = TABS[next][0];
    ctx.refresh();
    document.getElementById(`control-tab-${st.tab}`)?.focus();
  });
  return list;
}

function panel(ctx, st) {
  let content;
  if (!st.loaded) {
    content = st.error
      ? h('div', null,
        alert('error', 'triangle-alert', st.error),
        h('div', { class: 'action-row' },
          button('Try again', {
            kind: 'primary',
            icon: 'refresh-cw',
            onclick: () => {
              st.error = null;
              loadAll(ctx, st);
            },
          })))
      : h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Reading this host…');
  } else {
    const tab = {
      overview: overviewTab,
      logs: logsTab,
      config: configTab,
      maintenance: maintenanceTab,
      backups: backupsTab,
    }[st.tab] ?? overviewTab;
    content = tab(ctx, st);
  }
  return h('div', {
    id: 'control-panel',
    role: 'tabpanel',
    'aria-labelledby': `control-tab-${st.tab}`,
    tabindex: '-1',
  },
  st.error && alert('warn', 'triangle-alert', st.error),
  content);
}

export const CONTROL_CENTER_PAGE = {
  key: 'control',
  label: 'Control Center',
  icon: 'terminal',
  ownerOnly: true,
  intro: 'Instance-owner tools for this host: live metrics, redacted logs, runtime settings, maintenance, restart, updates, migrations, and ten-scope backups. Only bot owners can open this page.',
  render(ctx) {
    const st = stateFor(ctx);
    if (!st.loaded && !st.loading && !st.error) loadAll(ctx, st);
    ensurePolling(ctx, st);
    const root = h('div', null, tabBar(ctx, st), panel(ctx, st));
    st.root = root;
    return root;
  },
};

// ---- Tab: system overview -------------------------------------------------------------------

function logTone(level) {
  if (level === 'error') return 'error';
  if (level === 'warn') return 'warning';
  if (level === 'info') return 'info';
  return 'muted';
}

function logList(entries) {
  const rows = asArray(entries);
  if (!rows.length) return emptyBlock('No log lines match this filter.');
  return h('ul', { class: 'log-list', 'aria-label': 'Log lines' },
    rows.map((entry) => h('li', { class: 'log-row' },
      h('span', { class: `badge badge-${logTone(entry?.level)}` }, plain(entry?.level, 'info').toUpperCase()),
      h('span', { class: 'log-source mono' }, plain(entry?.module, 'bot')),
      h('span', { class: 'log-msg' }, plain(entry?.message, '')),
      h('span', { class: 'log-time muted mono' }, clockTime(entry?.ts)))));
}

function overviewTab(ctx, st) {
  if (!st.overview) return missing('The host did not answer with any metrics yet.', ctx, st);
  const ov = asObject(st.overview);
  const os = asObject(ov.os);
  const runtime = asObject(ov.runtime);
  const cpu = asObject(ov.cpu);
  const load = asObject(cpu.loadAvg);
  const memory = asObject(ov.memory);
  const disk = isNil(ov.disk) ? null : asObject(ov.disk);
  const database = asObject(ov.database);
  const discord = asObject(ov.discord);
  const tasks = asObject(ov.activeTasks);
  const resources = asObject(tasks.nodeResources);
  const modules = asObject(ov.activeModules);
  const store = asObject(ov.logStore);
  const busy = Boolean(st.busy);

  return h('div', null,
    block('This host', 'Read from the running process and operating system just now. Nothing here is simulated.',
      facts([
        ['Bot version', plain(ov.botVersion)],
        ['Node.js', plain(runtime.node)],
        ['Platform', `${plain(os.platform)} · ${plain(os.arch)}`],
        ['Kernel', plain(os.release)],
        ['CPU cores', integer(os.cpus ?? cpu.cores)],
        ['Process ID', integer(runtime.pid)],
        ['Supervisor', runtime.supervised ? badge('Supervised', 'success') : badge('Direct run', 'muted')],
        ['Container', runtime.docker ? badge('Docker', 'info') : badge('Bare host', 'muted')],
        ['Data folder', h('span', { class: 'mono' }, plain(runtime.dataDir))],
        ['Process uptime', isNil(ov.appUptimeSec) ? NA : length(Number(ov.appUptimeSec) * 1000)],
        ['Discord uptime', Number(ov.discordUptimeMs) > 0 ? length(ov.discordUptimeMs) : NA],
      ]),
      h('div', { class: 'action-row' },
        button(busy ? 'Refreshing…' : 'Refresh metrics', {
          kind: 'secondary',
          icon: 'refresh-cw',
          disabled: busy,
          onclick: () => refreshOverview(ctx, st),
        }))),
    block('CPU and memory', null,
      facts([
        ['CPU use', percent(cpu.usagePercent)],
        ['Sampling', cpu.warmingUp ? badge('First window', 'info') : badge('Ready', 'muted')],
        ['Load average', `${plain(load.one)} · ${plain(load.five)} · ${plain(load.fifteen)}`],
        ['Load per core', percent(cpu.loadPercent)],
        ['Process memory', bytes(memory.rssBytes)],
        ['Heap used', `${bytes(memory.heapUsedBytes)} of ${bytes(memory.heapTotalBytes)}`],
        ['External memory', bytes(memory.externalBytes)],
        ['System memory used', percent(memory.sysUsedPercent)],
        ['System memory free', bytes(memory.sysFreeBytes)],
        ['System memory total', bytes(memory.sysTotalBytes)],
      ])),
    block('Disk and database', 'Disk numbers come from the volume that holds the data folder.',
      disk
        ? facts([
          ['Volume', h('span', { class: 'mono' }, plain(disk.path))],
          ['Used', `${percent(disk.usedPercent)} · ${bytes(disk.usedBytes)}`],
          ['Free', bytes(disk.freeBytes)],
          ['Size', bytes(disk.totalBytes)],
        ])
        : alert('info', 'info', 'This platform or filesystem did not report free space.'),
      facts([
        ['Database', database.healthy ? badge('Healthy', 'success') : badge('Not answering', 'error')],
        ['Size', bytes(database.sizeBytes)],
        ['Journal mode', plain(database.journalMode)],
        ['Tables', integer(database.tablesCount)],
        ['File', h('span', { class: 'mono' }, plain(database.path))],
      ]),
      database.healthy ? null : alert('error', 'triangle-alert', plain(database.error, 'The database did not answer.'))),
    block('Discord connection', null,
      facts([
        ['Gateway', discord.ready ? badge('Ready', 'success') : badge('Not ready', 'warning')],
        ['WebSocket state', plain(discord.wsStatus)],
        ['Ping', isNil(discord.pingMs) || Number(discord.pingMs) < 0 ? NA : `${integer(discord.pingMs)} ms`],
        ['Servers', integer(discord.guildsCount)],
        ['Members (cached)', integer(discord.usersEstimate)],
      ])),
    block('Background tasks', 'Timers that features registered with the control center. A task that stops is removed from the list.',
      facts([
        ['Registered tasks', integer(tasks.registeredCount)],
        ['Node resources', resources.available ? integer(resources.total) : NA],
      ]),
      asArray(tasks.registered).length
        ? table(['Task', 'Module', 'Kind', numHead('Interval'), 'Registered'],
          asArray(tasks.registered).map((task) => h('tr', null,
            h('td', null, plain(task.name)),
            h('td', { class: 'mono' }, plain(task.module)),
            h('td', null, plain(task.kind)),
            h('td', { class: 'num' }, Number(task.intervalMs) > 0 ? length(task.intervalMs) : 'One-off'),
            h('td', null, relative(task.registeredAt)))))
        : emptyBlock('No background task is registered right now.'),
      Object.keys(asObject(resources.counts)).length
        ? h('p', { class: 'fine mono' }, Object.entries(asObject(resources.counts)).map(([kind, total]) => `${kind}: ${total}`).join(' · '))
        : null),
    block('Modules', 'A module is active when at least one server has it switched on.',
      facts([
        ['Active modules', `${integer(modules.activeModules)} of ${integer(modules.totalModules)}`],
        ['Servers with settings', integer(modules.guilds)],
        ['Paused by maintenance', integer(asArray(modules.maintenanceDisabled).length)],
      ]),
      asArray(modules.unused).length
        ? h('p', { class: 'muted' }, 'Off in every server: ', h('span', { class: 'mono' }, asArray(modules.unused).join(', ')))
        : null,
      asArray(modules.maintenanceDisabled).length
        ? h('p', { class: 'muted' }, 'Paused by maintenance mode: ', h('span', { class: 'mono' }, asArray(modules.maintenanceDisabled).join(', ')))
        : null),
    block(`Recent errors (${asArray(ov.recentErrors).length})`, 'The last ten error lines from the redacted buffer, newest first.',
      asArray(ov.recentErrors).length ? logList(ov.recentErrors) : emptyBlock('No errors in the buffer right now.')),
    block('Log buffer', 'The control center keeps a bounded ring of redacted lines in memory, never on disk.',
      facts([
        ['Entries held', integer(store.entries)],
        ['Retention', integer(store.retention)],
        ['Levels', asArray(store.levels).length ? asArray(store.levels).join(', ') : NA],
      ])),
    finePrint(`Snapshot taken ${relative(ov.generatedAt)} at ${stamp(ov.generatedAt)}.`));
}

// ---- Tab: live logs -------------------------------------------------------------------------

async function clearLogs(ctx, st) {
  if (!confirm('Clear every line in the live log buffer? This cannot be undone.')) return;
  st.busy = 'logs-clear';
  ctx.refresh();
  try {
    await request('/control/logs/clear', { method: 'POST', body: {} });
    st.logs = [];
    ctx.toast('The log buffer is empty.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

function logsTab(ctx, st) {
  return h('div', null,
    block('Live logs', 'Every line is redacted before it reaches this buffer: bot tokens, webhook addresses, Authorization headers and bootstrap secret values cannot appear here.',
      h('div', { class: 'log-bar' },
        h('div', { class: 'action-row' },
          LOG_LEVELS.map(([value, label]) => button(label, {
            kind: st.logLevel === value ? 'primary' : 'ghost',
            small: true,
            onclick: () => {
              st.logLevel = value;
              reloadLogs(ctx, st);
            },
          })),
          h('input', {
            class: 'input',
            type: 'search',
            placeholder: 'Search message or module',
            'aria-label': 'Search log lines',
            value: st.logQuery,
            oninput: (event) => {
              st.logQuery = event.target.value;
            },
            onkeydown: (event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              reloadLogs(ctx, st);
            },
          }),
          button('Search', { kind: 'secondary', small: true, icon: 'search', disabled: st.logLoading, onclick: () => reloadLogs(ctx, st) })),
        h('div', { class: 'action-row' },
          h('label', { class: 'check' },
            h('input', {
              type: 'checkbox',
              checked: st.autoRefresh,
              onchange: (event) => {
                st.autoRefresh = event.target.checked;
                ctx.refresh();
              },
            }),
            h('span', null, 'Auto-refresh every 5s')),
          h('a', {
            class: 'btn btn-ghost btn-small',
            href: `/api/control/logs/export?level=${encodeURIComponent(st.logLevel)}`,
            download: 'melon-logs.txt',
          }, icon('download'), h('span', null, 'Export')),
          button('Clear', { kind: 'ghost', small: true, icon: 'trash-2', disabled: Boolean(st.busy), onclick: () => clearLogs(ctx, st) }))),
      st.logError && alert('error', 'triangle-alert', st.logError),
      st.logLoading ? h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Loading log lines…') : null,
      logList(st.logs),
      finePrint(`Showing the newest ${st.logs.length} matching lines. The export uses the level filter only; the search box filters what you see on screen.`)));
}

// ---- Tab: runtime config --------------------------------------------------------------------

function settingText(entry) {
  if (entry?.type === 'bool') return entry.value === true ? 'On' : 'Off';
  if (entry?.type === 'object') {
    try {
      return JSON.stringify(entry.value ?? {}, null, 2);
    } catch {
      return NA;
    }
  }
  return plain(entry?.value);
}

function controlFor(st, entry, update) {
  const id = `control-set-${String(entry.key).replace(/[^A-Za-z0-9_-]/g, '-')}`;
  const value = Object.hasOwn(st.configDirty, entry.key) ? st.configDirty[entry.key] : entry.value;
  if (entry.type === 'bool') {
    return h('input', {
      type: 'checkbox',
      role: 'switch',
      class: 'switch',
      id,
      checked: value === true,
      disabled: !entry.editable,
      onchange: (event) => update(event.target.checked),
    });
  }
  if (entry.type === 'int' || entry.type === 'number') {
    return h('div', { class: 'with-unit' },
      h('input', {
        class: 'input input-number mono',
        id,
        type: 'number',
        value: isNil(value) ? '' : String(value),
        min: entry.min,
        max: entry.max,
        step: entry.type === 'int' ? 1 : 'any',
        inputmode: 'decimal',
        disabled: !entry.editable,
        oninput: (event) => update(event.target.value),
      }),
      entry.min !== undefined || entry.max !== undefined
        ? h('span', { class: 'unit' }, `${entry.min ?? ''}–${entry.max ?? ''}`)
        : null);
  }
  if (entry.type === 'pick') {
    return h('select', {
      class: 'select',
      id,
      disabled: !entry.editable,
      onchange: (event) => update(event.target.value),
    }, asArray(entry.options).map((option) => h('option', { value: option, selected: option === value }, option)));
  }
  return h('input', {
    class: 'input',
    id,
    type: 'text',
    value: isNil(value) ? '' : String(value),
    disabled: !entry.editable,
    oninput: (event) => update(event.target.value),
  });
}

function configRow(st, entry, mark) {
  const id = `control-set-${String(entry.key).replace(/[^A-Za-z0-9_-]/g, '-')}`;
  const kind = entry.kind === 'immediate'
    ? badge('Immediate', 'success')
    : entry.kind === 'restart_required'
      ? badge('Restart Required', 'warning')
      : badge('External', 'muted');
  const source = entry.source === 'saved' ? 'Saved'
    : entry.source === 'running' ? 'Running process'
      : entry.source === 'environment' ? 'From .env'
        : entry.source === 'maintenance' ? 'Maintenance state'
          : 'Default';
  const update = (value) => {
    if (sameSetting(value, entry.value)) delete st.configDirty[entry.key];
    else st.configDirty[entry.key] = value;
    mark();
  };
  return field({
    id,
    label: entry.label ?? entry.key,
    hint: entry.hint,
    stacked: entry.type === 'object' || !entry.editable,
    control: [
      h('div', { class: 'action-row', style: { justifyContent: 'flex-end' } },
        kind,
        badge(source, 'muted'),
        entry.applied === false && badge('Pending restart', 'warning')),
      entry.editable
        ? controlFor(st, entry, update)
        : h('pre', { class: 'mono', style: { margin: '0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, settingText(entry)),
      asArray(entry.env).length ? h('p', { class: 'field-hint mono' }, `env: ${asArray(entry.env).join(', ')}`) : null,
      entry.type !== 'object' && entry.default !== undefined
        ? h('p', { class: 'field-hint' }, `Default: ${settingText({ value: entry.default, type: entry.type })}`)
        : null,
    ],
  });
}

async function applyYaml(ctx, st, apply) {
  if (st.busy) return;
  st.busy = 'yaml';
  ctx.refresh();
  try {
    const result = await request('/control/config/yaml', { method: 'POST', body: { yaml: st.yaml, apply } });
    const ok = result?.applied === true || result?.valid === true || result?.ok === true;
    st.yamlErrors = asArray(result?.errors).map(errorText);
    st.yamlWarnings = asArray(result?.warnings).map(errorText);
    st.yamlNote = ok
      ? (apply ? 'Applied. Immediate settings are live; restart-only settings wait for the next restart.' : 'The file is valid. Nothing was applied.')
      : 'Nothing was applied.';
    if (typeof result?.yaml === 'string') st.yaml = result.yaml;
    if (apply && ok) await loadConfig(st);
    ctx.toast(apply ? (ok ? 'Runtime YAML applied.' : 'The YAML was rejected.') : (ok ? 'The YAML is valid.' : 'The YAML has errors.'), ok ? 'success' : 'error');
  } catch (error) {
    st.yamlErrors = asArray(error.errors).length ? asArray(error.errors).map(errorText) : [error.message];
    st.yamlNote = 'Nothing was applied.';
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

async function saveConfig(ctx, st) {
  if (st.busy) return;
  const patch = { ...st.configDirty };
  if (!Object.keys(patch).length) return;
  st.busy = 'config-save';
  ctx.refresh();
  try {
    const result = await request('/control/config', { method: 'PUT', body: patch });
    const next = result?.config ?? result;
    if (next?.settings) st.config = next;
    if (typeof result?.yaml === 'string') st.yaml = result.yaml;
    st.configDirty = {};
    const changed = asArray(next?.changed ?? result?.changed);
    ctx.toast(changed.length ? `Saved ${changed.length} setting${changed.length === 1 ? '' : 's'}.` : 'Runtime settings saved.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

function configTab(ctx, st) {
  if (!st.config) return missing('The runtime settings were not returned yet.', ctx, st);
  const config = asObject(st.config);
  const settings = asObject(config.settings);
  const groups = asObject(config.groups);
  const refs = {};
  const mark = () => {
    const changes = Object.keys(st.configDirty).length;
    if (refs.count) refs.count.textContent = changes ? `${changes} unsaved change${changes === 1 ? '' : 's'}` : 'No unsaved changes';
    if (refs.save) refs.save.disabled = changes === 0 || Boolean(st.busy);
  };
  const keysOf = (kind) => {
    const known = asArray(groups[kind]);
    if (known.length) return known;
    return Object.keys(settings).filter((key) => settings[key]?.kind === kind);
  };

  refs.count = h('span', null, 'No unsaved changes');

  return h('div', null,
    asArray(config.pendingRestartChanges).length
      ? alert('warn', 'clock', 'Saved and waiting for a restart: ', h('span', { class: 'mono' }, asArray(config.pendingRestartChanges).join(', ')))
      : null,
    asArray(asObject(config.bootstrapSecrets).managedInEnv).length
      ? alert('info', 'lock', 'Bootstrap secrets live in .env. They can be neither read back nor changed here: ',
        h('span', { class: 'mono' }, asArray(asObject(config.bootstrapSecrets).managedInEnv).join(', ')))
      : null,
    h('div', { class: 'action-row', style: { justifyContent: 'space-between', marginTop: '4px' } },
      h('span', { class: 'field-hint' }, refs.count),
      h('div', { class: 'action-row' },
        button('Reload', {
          kind: 'ghost',
          icon: 'rotate-ccw',
          disabled: Boolean(st.busy),
          onclick: async () => {
            try {
              await loadConfig(st);
              ctx.toast('Runtime settings reloaded.', 'info');
            } catch (error) {
              ctx.toast(error.message, 'error');
            }
            ctx.refresh();
          },
        }),
        refs.save = button('Save changes', {
          kind: 'primary',
          icon: 'check',
          disabled: true,
          onclick: () => saveConfig(ctx, st),
        }))),
    block('Immediate', 'Applied as soon as you save.',
      keysOf('immediate').map((key) => (settings[key] ? configRow(st, settings[key], mark) : null)),
      keysOf('immediate').length ? null : emptyBlock('No immediate settings are exposed.')),
    block('Restart Required', 'Saved now, applied the next time Melon starts.',
      keysOf('restart_required').map((key) => (settings[key] ? configRow(st, settings[key], mark) : null)),
      keysOf('restart_required').length ? null : emptyBlock('No restart-only settings are exposed.')),
    block('External', 'These need an .env or infrastructure change, so they are read-only here.',
      keysOf('external_required').map((key) => (settings[key] ? configRow(st, settings[key], mark) : null)),
      keysOf('external_required').length ? null : emptyBlock('No external settings are exposed.')),
    block('Runtime YAML', 'The same settings as a file. Bootstrap secrets are refused; external keys are reported but not imported.',
      labelled('control-yaml', 'YAML', 'Download it from the export, edit it, then check it before you apply.', h('textarea', {
        class: 'input mono',
        id: 'control-yaml',
        rows: 16,
        spellcheck: 'false',
        value: st.yaml,
        oninput: (event) => {
          st.yaml = event.target.value;
        },
      }), true),
      notices(st.yamlErrors, 'error', 'triangle-alert'),
      notices(st.yamlWarnings, 'warn', 'info'),
      st.yamlNote ? finePrint(st.yamlNote) : null,
      h('div', { class: 'action-row' },
        button('Check YAML', { kind: 'secondary', icon: 'shield-check', disabled: Boolean(st.busy), onclick: () => applyYaml(ctx, st, false) }),
        button('Apply YAML', { kind: 'primary', icon: 'upload', disabled: Boolean(st.busy), onclick: () => applyYaml(ctx, st, true) }))),
    finePrint('A file is checked first. If any key is wrong, nothing is saved.'));
}

// ---- Tab: maintenance, restart, updates and migrations ---------------------------------------

async function saveMaintenance(ctx, st) {
  if (st.busy) return;
  const draft = st.maintenanceDraft ?? maintenanceDraft(st.maintenance);
  st.busy = 'maintenance';
  ctx.refresh();
  try {
    const result = await request('/control/maintenance', {
      method: 'POST',
      body: {
        enabled: draft.enabled,
        title: draft.title,
        message: draft.message,
        scheduledStart: draft.scheduledStart,
        scheduledEnd: draft.scheduledEnd,
        disabledFeatures: draft.disabledFeatures.slice(),
        allowOwnersBypass: draft.allowOwnersBypass,
      },
    });
    st.maintenance = result?.maintenance ?? st.maintenance;
    if (st.maintenance) st.maintenanceDraft = maintenanceDraft(st.maintenance);
    ctx.toast(st.maintenance?.enabled ? 'Maintenance mode saved.' : 'Maintenance mode is off.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

async function restartNow(ctx, st) {
  if (st.busy) return;
  if (!confirm('Restart Melon now? Active connections drop for a few seconds.')) return;
  st.busy = 'restart';
  ctx.refresh();
  try {
    st.restartResult = await request('/control/restart', { method: 'POST', body: {} });
    ctx.toast('Restart requested. The dashboard reconnects shortly.', 'info');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

async function checkUpdates(ctx, st) {
  if (st.busy) return;
  st.busy = 'update-check';
  ctx.refresh();
  try {
    const data = await request('/bot/update/check', { method: 'POST', body: {} });
    st.updater = data?.updater ?? st.updater;
    st.lastCheck = data?.check ?? st.lastCheck;
    const available = data?.check?.available === true;
    ctx.toast(available ? `Update ready: ${plain(asObject(data.check.latest).label, 'a new build')}` : 'Melon is up to date.', available ? 'info' : 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

async function applyUpdate(ctx, st) {
  if (st.busy) return;
  if (!confirm('Install the update now? Melon replaces its files and restarts when it finishes.')) return;
  st.busy = 'update-apply';
  ctx.refresh();
  try {
    const data = await request('/bot/update/apply', { method: 'POST', body: {} });
    st.updater = data?.updater ?? st.updater;
    st.updateResult = data?.result ?? null;
    const result = asObject(data?.result);
    const message = result.status === 'restarting' ? 'Files updated. Melon is restarting.'
      : result.status === 'deferred' ? plain(result.reason, 'The update was deferred.')
        : result.status === 'up-to-date' ? 'Already up to date.'
          : result.status === 'updated' ? 'Files updated. Restart Melon to load them.'
            : 'The updater answered.';
    ctx.toast(message, result.status === 'restarting' || result.status === 'updated' ? 'success' : 'info');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

async function reloadMigrations(ctx, st) {
  if (st.busy) return;
  st.busy = 'migrations';
  ctx.refresh();
  try {
    const data = await request('/control/migrations');
    st.migrations = data?.status ?? st.migrations;
    ctx.toast('Migration status reloaded.', 'info');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

function maintenanceTab(ctx, st) {
  const draft = st.maintenanceDraft ?? maintenanceDraft(st.maintenance);
  st.maintenanceDraft = draft;
  const state = asObject(st.maintenance);
  const ov = asObject(st.overview);
  const runtime = asObject(ov.runtime);
  const config = asObject(st.config);
  const restart = asObject(config.restart);
  const updater = asObject(st.updater);
  const updaterConfig = asObject(updater.config);
  const current = asObject(updater.current);
  const check = asObject(st.lastCheck ?? updater.lastCheck);
  const latest = asObject(check.latest);
  const updateResult = asObject(st.updateResult);
  const migrations = asObject(st.migrations);
  const moduleKeys = Object.keys(asObject(asObject(ov.activeModules).enabledCounts)).sort();
  const busy = Boolean(st.busy);
  const enabled = Boolean(draft.enabled);
  const status = state.activeNow ? badge('Active now', 'success')
    : state.scheduled ? badge('Scheduled', 'info')
      : state.expired ? badge('Window ended', 'warning')
        : enabled ? badge('On, outside the window', 'warning')
          : badge('Off', 'muted');

  return h('div', null,
    block('Maintenance mode', 'Non-owner visitors see a maintenance page. Owners keep access and can turn it off here.',
      h('div', { class: 'action-row', style: { marginBottom: '8px' } }, status, state.updatedAt ? h('span', { class: 'field-hint' }, `Saved ${relative(state.updatedAt)}`) : null),
      field({
        id: 'control-maintenance-enabled',
        label: 'Maintenance mode',
        hint: 'Pauses member-facing features while you work on the host.',
        control: h('input', {
          type: 'checkbox',
          role: 'switch',
          class: 'switch',
          id: 'control-maintenance-enabled',
          checked: enabled,
          onchange: (event) => {
            draft.enabled = event.target.checked;
            ctx.refresh();
          },
        }),
      }),
      labelled('control-maintenance-title', 'Notice title', 'Shown as the heading of the maintenance page.', h('input', {
        class: 'input',
        id: 'control-maintenance-title',
        type: 'text',
        maxlength: 100,
        value: draft.title,
        oninput: (event) => {
          draft.title = event.target.value;
        },
      })),
      labelled('control-maintenance-message', 'Notice message', 'Tell members what is happening and when it should end.', h('textarea', {
        class: 'input',
        id: 'control-maintenance-message',
        rows: 3,
        maxlength: 2000,
        value: draft.message,
        oninput: (event) => {
          draft.message = event.target.value;
        },
      }), true),
      field({
        id: 'control-maintenance-start',
        label: 'Start time',
        hint: 'Leave empty to start as soon as you save. Uses this machine’s clock.',
        control: h('input', {
          class: 'input mono',
          id: 'control-maintenance-start',
          type: 'datetime-local',
          value: today(draft.scheduledStart),
          oninput: (event) => {
            draft.scheduledStart = parseDay(event.target.value);
          },
        }),
      }),
      field({
        id: 'control-maintenance-end',
        label: 'End time',
        hint: 'Leave empty to run until you turn it off.',
        control: h('input', {
          class: 'input mono',
          id: 'control-maintenance-end',
          type: 'datetime-local',
          value: today(draft.scheduledEnd),
          oninput: (event) => {
            draft.scheduledEnd = parseDay(event.target.value);
          },
        }),
      }),
      field({
        id: 'control-maintenance-bypass',
        label: 'Owner bypass',
        hint: 'Keep owner access and the control center open while maintenance is on.',
        control: h('input', {
          type: 'checkbox',
          role: 'switch',
          class: 'switch',
          id: 'control-maintenance-bypass',
          checked: draft.allowOwnersBypass,
          onchange: (event) => {
            draft.allowOwnersBypass = event.target.checked;
          },
        }),
      }),
      moduleKeys.length
        ? labelled('control-maintenance-features', 'Paused modules', 'These modules stay off for members until maintenance ends.', h('div', { class: 'checks', id: 'control-maintenance-features' },
          moduleKeys.map((key) => h('label', { class: 'check' },
            h('input', {
              type: 'checkbox',
              checked: draft.disabledFeatures.includes(key),
              onchange: (event) => {
                if (event.target.checked) {
                  if (!draft.disabledFeatures.includes(key)) draft.disabledFeatures.push(key);
                } else {
                  draft.disabledFeatures = draft.disabledFeatures.filter((entry) => entry !== key);
                }
              },
            }),
            h('span', null, key)))), true)
        : null,
      finePrint(state.activeNow
        ? 'Members see the notice right now.'
        : state.scheduled
          ? `The notice starts ${relative(state.scheduledStart)}.`
          : state.expired
            ? 'The end time has passed. Save again or switch maintenance off.'
            : 'No maintenance notice is showing.'),
      h('div', { class: 'action-row' },
        button(busy ? 'Saving…' : 'Save maintenance', {
          kind: 'primary',
          icon: 'check',
          disabled: busy,
          onclick: () => saveMaintenance(ctx, st),
        }))),
    block('Restart', 'A safe restart checkpoints the database, then the supervisor starts Melon again.',
      facts([
        ['Restart supported', restart.supported ? badge('Yes', 'success') : badge('No', 'warning')],
        ['Supervisor', runtime.supervised ? 'On' : 'Off'],
        ['Container', runtime.docker ? 'Docker' : 'Bare host'],
        ['Process ID', integer(runtime.pid)],
      ]),
      restart.reason ? h('p', { class: 'field-hint' }, plain(restart.reason)) : null,
      asArray(config.pendingRestartChanges).length
        ? alert('warn', 'clock', 'Waiting for a restart: ', h('span', { class: 'mono' }, asArray(config.pendingRestartChanges).join(', ')))
        : null,
      st.restartResult
        ? h('div', null,
          alert('info', 'check', plain(asObject(st.restartResult).message, 'Restart requested.')),
          asObject(st.restartResult).checkpoint
            ? facts([
              ['Checkpoint', asObject(asObject(st.restartResult).checkpoint).ok ? badge('Clean', 'success') : badge('Partial', 'warning')],
              ['Checkpoint mode', plain(asObject(asObject(st.restartResult).checkpoint).mode)],
              ['Pending settings', integer(asArray(asObject(st.restartResult).pendingRestartChanges).length)],
            ])
            : null)
        : null,
      h('div', { class: 'action-row' },
        button(busy ? 'Restarting…' : 'Restart Melon', {
          kind: 'secondary',
          icon: 'rotate-ccw',
          disabled: busy || !restart.supported,
          onclick: () => restartNow(ctx, st),
        }))),
    block('Updates', 'Checks the git remote. Check now only reads; installing replaces files and restarts Melon.',
      facts([
        ['Mode', plain(updaterConfig.mode)],
        ['Channel', plain(updaterConfig.channel)],
        ['Repository', plain(updaterConfig.repo)],
        ['Check interval', Number(updaterConfig.intervalMinutes) > 0 ? `${integer(updaterConfig.intervalMinutes)} min` : NA],
        ['Current build', plain(current.label ?? current.sha)],
        ['Supervised', updater.supervised ? 'Yes' : 'No'],
      ]),
      updater.updating ? alert('info', 'loader-circle', 'An update is running right now.') : null,
      updater.restarting ? alert('warn', 'clock', 'Melon is restarting to finish an update.') : null,
      isNil(updater.lastError) ? null : alert('error', 'triangle-alert', 'The last update failed: ', h('span', { class: 'mono' }, String(updater.lastError))),
      isNil(updater.deferredReason) ? null : alert('info', 'info', `Update deferred: ${updater.deferredReason}`),
      Object.keys(check).length
        ? facts([
          ['Last check', check.checkedAt ? relative(check.checkedAt) : NA],
          ['Available', check.available ? badge('Update ready', 'info') : badge('Up to date', 'success')],
          ['Latest', plain(latest.label)],
        ])
        : facts([['Last check', NA, 'Run Check now to ask the remote.']]),
      isNil(check.note) ? null : h('p', { class: 'field-hint' }, String(check.note)),
      asArray(check.commits).length
        ? table(['Commit', 'Message'], asArray(check.commits).slice(0, 8).map((commit) => h('tr', null,
          h('td', { class: 'mono' }, plain(commit.sha)),
          h('td', null, plain(commit.message)))))
        : null,
      Object.keys(updateResult).length
        ? facts([
          ['Result', plain(updateResult.status)],
          ['From', plain(updateResult.from)],
          ['To', plain(updateResult.to)],
        ])
        : null,
      h('div', { class: 'action-row' },
        button(st.busy === 'update-check' ? 'Checking…' : 'Check now', {
          kind: 'secondary',
          icon: 'refresh-cw',
          disabled: busy,
          onclick: () => checkUpdates(ctx, st),
        }),
        button('Install update', {
          kind: 'primary',
          icon: 'download',
          disabled: busy || Boolean(updater.updating),
          onclick: () => applyUpdate(ctx, st),
        }))),
    block('Migrations', 'Schema migrations run once, automatically, when Melon starts. There is no run button, and nothing here writes.',
      facts([
        ['Current version', integer(migrations.currentVersion)],
        ['Latest version', integer(migrations.latestVersion)],
        ['Pending', integer(migrations.pendingCount)],
        ['Drifted', integer(asArray(migrations.drifted).length)],
      ]),
      asArray(migrations.pending).length
        ? table(['Pending version', 'Name'], asArray(migrations.pending).map((entry) => h('tr', null,
          h('td', { class: 'num' }, integer(entry.version)),
          h('td', null, plain(entry.name)))))
        : h('p', { class: 'muted' }, 'Every registered migration is applied.'),
      asArray(migrations.drifted).length
        ? alert('warn', 'shield-alert', `These applied migrations no longer match the code: ${asArray(migrations.drifted).join(', ')}. Read the release notes before you update.`)
        : null,
      asArray(migrations.applied).length
        ? table(['Version', 'Name', 'Applied'], asArray(migrations.applied).slice(-12).reverse().map((entry) => h('tr', null,
          h('td', { class: 'num' }, integer(entry.version)),
          h('td', null, plain(entry.name)),
          h('td', null, stamp(entry.appliedAt)))))
        : emptyBlock('No migration has been recorded yet.'),
      h('div', { class: 'action-row' },
        button('Refresh migrations', { kind: 'ghost', icon: 'refresh-cw', disabled: busy, onclick: () => reloadMigrations(ctx, st) })),
      finePrint('Migrations are listed oldest to newest; the table shows the last twelve applied.')));
}

// ---- Tab: backups and migration wizard ------------------------------------------------------

function scopePicker(st, set, onChange) {
  const countNode = h('span', { class: 'check-count' });
  const sync = () => {
    countNode.textContent = `${set.size} of ${st.scopes.length} scopes selected`;
  };
  const node = h('div', null,
    h('div', { class: 'checks' }, st.scopes.map((scope) => h('label', { class: 'check' },
      h('input', {
        type: 'checkbox',
        checked: set.has(scope),
        onchange: (event) => {
          if (event.target.checked) set.add(scope);
          else set.delete(scope);
          sync();
          onChange?.(set);
        },
      }),
      h('span', null, plain(st.scopeLabels[scope], scope))))),
    h('p', { class: 'field-hint' }, countNode));
  sync();
  return node;
}

function purposeTone(purpose) {
  if (purpose === 'automatic') return 'success';
  if (purpose === 'pre-restore') return 'warning';
  if (purpose === 'migration') return 'info';
  return 'muted';
}

async function createBackup(ctx, st) {
  if (st.busy) return;
  const scopes = [...(st.backupScopes ?? [])];
  if (!scopes.length) {
    ctx.toast('Choose at least one scope to back up.', 'error');
    return;
  }
  st.busy = 'backup-create';
  ctx.refresh();
  try {
    const data = await request('/control/backups', {
      method: 'POST',
      body: { scopes, label: st.backupLabel.trim() || 'Manual backup', includeSecrets: st.includeSecrets },
    });
    st.backups = asArray(data?.backups);
    st.backupLabel = '';
    const created = asObject(data?.backup);
    ctx.toast(`Backup ${plain(created.id, 'created')} saved (${bytes(created.bytes)}).`, 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

async function inspectSaved(ctx, st, id) {
  if (st.busy) return;
  st.busy = 'inspect';
  st.inspectId = id;
  st.inspection = null;
  st.inspectionError = null;
  ctx.refresh();
  try {
    const data = await request('/control/backups/inspect', { method: 'POST', body: { id } });
    st.inspection = data?.inspection ?? null;
    if (!st.inspection) st.inspectionError = 'That backup returned no inspection report.';
  } catch (error) {
    st.inspectionError = error.message;
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

async function deleteSaved(ctx, st, entry) {
  if (st.busy) return;
  if (!confirm(`Delete the backup "${entry.label || entry.id}"? This cannot be undone.`)) return;
  st.busy = 'backup-delete';
  ctx.refresh();
  try {
    const data = await request(`/control/backups/${encodeURIComponent(entry.id)}`, { method: 'DELETE' });
    st.backups = asArray(data?.backups);
    if (st.restoreId === entry.id) st.restoreId = null;
    if (st.inspectId === entry.id) {
      st.inspection = null;
      st.inspectId = null;
    }
    ctx.toast('Backup deleted.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

async function runRestore(ctx, st) {
  if (st.busy || !st.restoreId) return;
  const scopes = [...(st.restoreScopes ?? [])];
  if (!scopes.length) {
    ctx.toast('Choose at least one scope to restore.', 'error');
    return;
  }
  const mode = st.restoreMode === 'replace' ? 'replace' : 'merge';
  const question = mode === 'replace'
    ? 'Replace the current rows for the selected scopes? A safety backup is written first.'
    : 'Merge this backup into the current data? A safety backup is written first.';
  if (!confirm(question)) return;
  const id = st.restoreId;
  st.busy = 'restore';
  ctx.refresh();
  try {
    const data = await request(`/control/backups/${encodeURIComponent(id)}/restore`, { method: 'POST', body: { scopes, mode } });
    st.restoreResult = data?.result ?? null;
    st.backups = asArray(data?.backups);
    st.restoreId = null;
    st.restoreScopes = null;
    st.inspection = null;
    st.inspectId = null;
    ctx.toast('The backup was restored. A safety snapshot was saved first.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

async function saveSchedule(ctx, st) {
  if (st.busy) return;
  const draft = st.scheduleDraft;
  const intervalHours = Number.parseInt(String(draft.intervalHours), 10);
  const retention = Number.parseInt(String(draft.retention), 10);
  if (!Number.isInteger(intervalHours) || intervalHours < 1) {
    ctx.toast('The interval must be a whole number of hours, at least 1.', 'error');
    return;
  }
  if (!Number.isInteger(retention) || retention < 1) {
    ctx.toast('Keep at least one automatic backup.', 'error');
    return;
  }
  const scopes = [...draft.scopes];
  if (!scopes.length) {
    ctx.toast('Choose at least one scope for automatic backups.', 'error');
    return;
  }
  st.busy = 'schedule';
  ctx.refresh();
  try {
    const data = await request('/control/backups/schedule', {
      method: 'PUT',
      body: { enabled: draft.enabled, intervalHours, retention, scopes, includeSecrets: draft.includeSecrets, label: draft.label },
    });
    st.schedule = data?.schedule ?? st.schedule;
    st.scheduleDraft = scheduleDraft(st, st.schedule);
    ctx.toast('Backup schedule saved.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

async function exportBundle(ctx, st) {
  if (st.busy) return;
  const scopes = [...(st.migrationScopes ?? [])];
  if (!scopes.length) {
    ctx.toast('Choose at least one scope for the bundle.', 'error');
    return;
  }
  st.busy = 'bundle';
  ctx.refresh();
  try {
    const data = await request('/control/migration/export', { method: 'POST', body: { scopes } });
    st.bundle = data?.migration ?? null;
    if (!st.bundle) throw new Error('The export returned no bundle.');
    ctx.toast('Portable bundle ready to download.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

function readBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? '');
      const comma = text.indexOf(',');
      resolve(comma >= 0 ? text.slice(comma + 1) : text);
    };
    reader.onerror = () => reject(new Error('That file could not be read.'));
    reader.readAsDataURL(file);
  });
}

async function validateUpload(ctx, st) {
  if (st.busy) return;
  if (!st.uploadFile) {
    ctx.toast('Choose a bundle file first.', 'error');
    return;
  }
  if (st.uploadFile.size > MAX_UPLOAD_BYTES) {
    ctx.toast(`That file is ${bytes(st.uploadFile.size)}. The dashboard accepts uploads up to ${bytes(MAX_UPLOAD_BYTES)} for a check. Restore larger bundles from the host instead.`, 'error');
    return;
  }
  st.busy = 'validate';
  ctx.refresh();
  try {
    const dataBase64 = await readBase64(st.uploadFile);
    const data = await request('/control/migration/validate', { method: 'POST', body: { dataBase64 } });
    st.validation = data?.validation ?? null;
    st.validationError = st.validation ? null : 'The validator returned no report.';
  } catch (error) {
    st.validation = null;
    st.validationError = error.message;
  } finally {
    st.busy = null;
    ctx.refresh();
  }
}

function downloadBundle(ctx, bundle) {
  const raw = bundle?.buffer;
  const data = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : null;
  if (!data) {
    ctx.toast('The server did not send the file bytes. Save the bundle on the host instead.', 'error');
    return;
  }
  const blob = new Blob([new Uint8Array(data)], { type: 'application/gzip' });
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: plain(bundle.filename, 'melon-migration.json.gz') });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  ctx.toast('Bundle download started.', 'success');
}

function inspectionPanel(ctx, st) {
  if (st.inspectionError) return alert('error', 'triangle-alert', st.inspectionError);
  if (!st.inspection) return null;
  const report = asObject(st.inspection);
  const manifest = asObject(report.manifest);
  const preview = asObject(report.preview);
  return block('Inspection', 'Nothing was written. This is what a restore would read.',
    h('div', { class: 'action-row' },
      report.ok ? badge('Readable', 'success') : badge('Not readable', 'error'),
      badge(report.compatible ? 'Format matches' : 'Format mismatch', report.compatible ? 'success' : 'warning'),
      asObject(report.checksum).valid ? badge('Checksum valid', 'success') : badge('Checksum unverified', 'warning'),
      button('Close', {
        kind: 'ghost',
        small: true,
        icon: 'x',
        onclick: () => {
          st.inspection = null;
          st.inspectId = null;
          ctx.refresh();
        },
      })),
    facts([
      ['File', plain(report.filename, report.id)],
      ['Label', plain(manifest.label)],
      ['Created', stamp(manifest.createdAt)],
      ['App version', plain(manifest.appVersion)],
      ['Format version', plain(report.formatVersion)],
      ['Size', bytes(report.bytes)],
      ['Includes secrets', manifest.includeSecrets ? badge('Yes', 'warning') : badge('No', 'success')],
      ['Rows', integer(preview.totalRows)],
    ]),
    notices(report.errors, 'error', 'triangle-alert'),
    notices(report.warnings, 'warn', 'info'),
    asArray(preview.scopes).length
      ? table(['Scope', 'Label', numHead('Rows'), numHead('Tables')],
        asArray(preview.scopes).map((entry) => h('tr', null,
          h('td', { class: 'mono' }, plain(entry.scope)),
          h('td', null, plain(entry.label)),
          h('td', { class: 'num' }, integer(entry.rows)),
          h('td', { class: 'num' }, integer(asArray(entry.tables).length)))))
      : emptyBlock('The report lists no scopes.'),
    report.ok
      ? h('div', { class: 'action-row' },
        button('Restore this backup', {
          kind: 'secondary',
          icon: 'rotate-ccw',
          disabled: Boolean(st.busy),
          onclick: () => {
            st.restoreId = report.id ?? st.inspectId;
            st.restoreScopes = new Set(asArray(report.scopes));
            st.restoreMode = 'merge';
            st.restoreResult = null;
            ctx.refresh();
          },
        }))
      : null);
}

function restorePanel(ctx, st) {
  if (!st.restoreId) return null;
  const entry = asArray(st.backups).find((backup) => backup.id === st.restoreId);
  if (!entry) return null;
  if (!(st.restoreScopes instanceof Set)) st.restoreScopes = new Set(asArray(entry.scopes));
  return block('Restore', 'A full safety backup is written first, then the restore runs in one transaction.',
    alert('warn', 'shield-alert', 'Merge keeps existing rows and writes the backup’s rows over matching keys. Replace clears the chosen scopes first.'),
    h('div', { class: 'action-row' },
      badge(plain(entry.label, entry.id), 'muted'),
      h('span', { class: 'field-hint' }, stamp(entry.createdAt))),
    labelled('control-restore-mode', 'Mode', 'Applies to every scope selected below.', h('select', {
      class: 'select',
      id: 'control-restore-mode',
      onchange: (event) => {
        st.restoreMode = event.target.value === 'replace' ? 'replace' : 'merge';
      },
    }, [['merge', 'Merge'], ['replace', 'Replace']].map(([value, label]) => h('option', { value, selected: value === st.restoreMode }, label)))),
    scopePicker(st, st.restoreScopes),
    h('div', { class: 'action-row' },
      button('Cancel', {
        kind: 'ghost',
        onclick: () => {
          st.restoreId = null;
          st.restoreScopes = null;
          ctx.refresh();
        },
      }),
      button(st.busy === 'restore' ? 'Restoring…' : 'Restore now', {
        kind: 'primary',
        icon: 'rotate-ccw',
        disabled: Boolean(st.busy) || (st.restoreScopes?.size ?? 0) === 0,
        onclick: () => runRestore(ctx, st),
      })));
}

function restoreResultPanel(ctx, st) {
  if (!st.restoreResult) return null;
  const result = asObject(st.restoreResult);
  return block('Restore result', 'What the last restore wrote.',
    h('div', { class: 'action-row' },
      result.ok ? badge('Restored', 'success') : badge('Incomplete', 'error'),
      h('span', { class: 'field-hint' }, stamp(result.restoredAt)),
      button('Dismiss', {
        kind: 'ghost',
        small: true,
        onclick: () => {
          st.restoreResult = null;
          ctx.refresh();
        },
      })),
    asArray(result.scopes).length
      ? table(['Scope', 'Mode', numHead('Rows')], asArray(result.scopes).map((entry) => h('tr', null,
        h('td', { class: 'mono' }, plain(entry.scope)),
        h('td', null, plain(entry.mode)),
        h('td', { class: 'num' }, integer(entry.rows)))))
      : null,
    result.safetyBackup
      ? facts([
        ['Safety backup', plain(asObject(result.safetyBackup).id)],
        ['Size', bytes(asObject(result.safetyBackup).bytes)],
      ])
      : null,
    result.restartRecommended ? alert('warn', 'clock', 'Restart Melon so it loads the restored settings.') : null,
    notices(result.warnings, 'warn', 'info'));
}

function schedulePanel(ctx, st) {
  const draft = st.scheduleDraft ?? scheduleDraft(st, st.schedule);
  st.scheduleDraft = draft;
  const saved = asObject(st.schedule);
  return block('Scheduled automatic backups', 'Only automatic backups are pruned. Manual and safety backups are never deleted by the scheduler.',
    facts([
      ['Enabled', saved.enabled ? badge('On', 'success') : badge('Off', 'muted')],
      ['Last run', saved.lastRunAt ? relative(saved.lastRunAt) : NA],
      ['Next run', saved.nextRunAt ? relative(saved.nextRunAt) : NA],
      ['Last backup', plain(saved.lastBackupId)],
    ]),
    isNil(saved.lastError) ? null : alert('error', 'triangle-alert', 'The last automatic backup failed: ', h('span', { class: 'mono' }, String(saved.lastError))),
    field({
      id: 'control-schedule-enabled',
      label: 'Automatic backups',
      hint: 'Runs while Melon is running. The scheduler checks once a minute.',
      control: h('input', {
        type: 'checkbox',
        role: 'switch',
        class: 'switch',
        id: 'control-schedule-enabled',
        checked: draft.enabled,
        onchange: (event) => {
          draft.enabled = event.target.checked;
        },
      }),
    }),
    field({
      id: 'control-schedule-interval',
      label: 'Interval (hours)',
      hint: 'From 1 hour to 720 hours (30 days).',
      control: h('input', {
        class: 'input input-number mono',
        id: 'control-schedule-interval',
        type: 'number',
        min: 1,
        max: 720,
        step: 1,
        value: String(draft.intervalHours),
        oninput: (event) => {
          draft.intervalHours = event.target.value;
        },
      }),
    }),
    field({
      id: 'control-schedule-retention',
      label: 'Keep automatic backups',
      hint: 'Older automatic backups are pruned after each run.',
      control: h('input', {
        class: 'input input-number mono',
        id: 'control-schedule-retention',
        type: 'number',
        min: 1,
        max: 100,
        step: 1,
        value: String(draft.retention),
        oninput: (event) => {
          draft.retention = event.target.value;
        },
      }),
    }),
    labelled('control-schedule-label', 'Label', 'Shown in the backup list.', h('input', {
      class: 'input',
      id: 'control-schedule-label',
      type: 'text',
      maxlength: 80,
      value: draft.label,
      oninput: (event) => {
        draft.label = event.target.value;
      },
    })),
    field({
      id: 'control-schedule-secrets',
      label: 'Include monitoring credentials',
      hint: 'Off by default. Keep a file with secrets somewhere private.',
      control: h('input', {
        type: 'checkbox',
        role: 'switch',
        class: 'switch',
        id: 'control-schedule-secrets',
        checked: draft.includeSecrets,
        onchange: (event) => {
          draft.includeSecrets = event.target.checked;
        },
      }),
    }),
    scopePicker(st, draft.scopes),
    h('div', { class: 'action-row' },
      button(st.busy === 'schedule' ? 'Saving…' : 'Save schedule', {
        kind: 'primary',
        icon: 'check',
        disabled: Boolean(st.busy),
        onclick: () => saveSchedule(ctx, st),
      })));
}

function bundlePanel(ctx, st) {
  const bundle = asObject(st.bundle);
  if (!Object.keys(bundle).length) return null;
  const hasBytes = Array.isArray(asObject(bundle.buffer).data) || Array.isArray(bundle.buffer);
  return block('Portable bundle', 'A normal Melon backup with a migration purpose. It never carries credentials.',
    facts([
      ['File', plain(bundle.filename)],
      ['Size', bytes(bundle.bytes)],
      ['Scopes', integer(asArray(bundle.scopes).length)],
    ]),
    asArray(bundle.scopes).length
      ? table(['Scope', 'Label', numHead('Rows')], asArray(bundle.scopes).map((entry) => h('tr', null,
        h('td', { class: 'mono' }, plain(entry.scope)),
        h('td', null, plain(entry.label)),
        h('td', { class: 'num' }, integer(entry.rows)))))
      : null,
    notices(bundle.warnings, 'warn', 'info'),
    asArray(bundle.envVars).length
      ? h('div', null,
        h('p', { class: 'field-label' }, 'Environment variables the new host needs'),
        h('p', { class: 'mono', style: { overflowWrap: 'anywhere' } }, asArray(bundle.envVars).join(', ')),
        h('p', { class: 'field-hint' }, 'Names only, never values. Keep MELON_SECRET_KEY the same or monitoring credentials will not decrypt.'))
      : null,
    asArray(bundle.checklist).length
      ? h('div', null,
        h('p', { class: 'field-label' }, 'Move checklist'),
        h('ol', null, asArray(bundle.checklist).map((step) => h('li', null, step))))
      : null,
    h('div', { class: 'action-row' },
      button('Download bundle', {
        kind: 'primary',
        icon: 'download',
        disabled: !hasBytes,
        title: hasBytes ? 'Save the compressed bundle' : 'The server did not send the file bytes',
        onclick: () => downloadBundle(ctx, bundle),
      }),
      button('Close', {
        kind: 'ghost',
        icon: 'x',
        onclick: () => {
          st.bundle = null;
          ctx.refresh();
        },
      })));
}

function validationPanel(ctx, st) {
  if (st.validationError) return alert('error', 'triangle-alert', st.validationError);
  if (!st.validation) return null;
  const report = asObject(st.validation);
  const bundle = asObject(report.bundle);
  const summary = asObject(report.summary);
  return block('Bundle check', 'Nothing was written. This report says how a restore on this host would land.',
    h('div', { class: 'action-row' },
      report.ok ? badge('Compatible', 'success') : badge('Cannot be restored', 'error'),
      report.compatible === false ? badge('Format mismatch', 'warning') : null,
      st.uploadName ? h('span', { class: 'mono muted' }, st.uploadName) : null,
      button('Close', {
        kind: 'ghost',
        small: true,
        icon: 'x',
        onclick: () => {
          st.validation = null;
          st.validationError = null;
          st.uploadName = null;
          st.uploadFile = null;
          ctx.refresh();
        },
      })),
    facts([
      ['Label', plain(bundle.label)],
      ['Made with', plain(bundle.appVersion)],
      ['Created', stamp(bundle.createdAt)],
      ['Scopes', integer(summary.scopes)],
      ['Rows', integer(summary.rows)],
      ['New rows', integer(summary.inserts)],
      ['Updated rows', integer(summary.updates)],
      ['Includes secrets', bundle.includeSecrets ? badge('Yes', 'warning') : badge('No', 'success')],
    ]),
    notices(report.errors, 'error', 'triangle-alert'),
    notices(report.warnings, 'warn', 'info'),
    asArray(report.conflicts).length
      ? table(['Scope', 'Table', numHead('Incoming'), numHead('Current'), numHead('New'), numHead('Updated'), 'State'],
        asArray(report.conflicts).map((entry) => h('tr', null,
          h('td', { class: 'mono' }, plain(entry.scope)),
          h('td', { class: 'mono' }, plain(entry.table)),
          h('td', { class: 'num' }, integer(entry.incomingRows)),
          h('td', { class: 'num' }, integer(entry.currentRows)),
          h('td', { class: 'num' }, integer(entry.inserts)),
          h('td', { class: 'num' }, integer(entry.updates)),
          h('td', null, entry.missingTable ? badge('No such table', 'warning')
            : entry.scanned === false ? badge('Partly scanned', 'warning')
              : badge('Ready', 'success')))))
      : emptyBlock('The report found no table conflicts.'));
}

function backupsTab(ctx, st) {
  const busy = Boolean(st.busy);
  if (!st.scopes.length) return missing('The backup scopes were not returned yet.', ctx, st);
  return h('div', null,
    block('Create a backup', 'Pick the scopes to include. A backup is one gzip file with a manifest and a checksum.',
      scopePicker(st, st.backupScopes ??= new Set(st.scopes)),
      labelled('control-backup-label', 'Label', 'A short name so you recognise this file later.', h('input', {
        class: 'input',
        id: 'control-backup-label',
        type: 'text',
        maxlength: 80,
        placeholder: 'Manual backup',
        value: st.backupLabel,
        oninput: (event) => {
          st.backupLabel = event.target.value;
        },
      })),
      field({
        id: 'control-backup-secrets',
        label: 'Include monitoring credentials',
        hint: 'Off by default. Leave it off unless the new host needs the same monitors.',
        control: h('input', {
          type: 'checkbox',
          role: 'switch',
          class: 'switch',
          id: 'control-backup-secrets',
          checked: st.includeSecrets,
          onchange: (event) => {
            st.includeSecrets = event.target.checked;
          },
        }),
      }),
      h('div', { class: 'action-row' },
        button(st.busy === 'backup-create' ? 'Saving…' : 'Create backup', {
          kind: 'primary',
          icon: 'download',
          disabled: busy,
          onclick: () => createBackup(ctx, st),
        }))),
    block(`Stored backups (${asArray(st.backups).length})`, 'Newest first. An unreadable file is still listed so you can delete it.',
      asArray(st.backups).length
        ? table(['Backup', 'Created', numHead('Size'), 'Purpose', 'Checksum', ''],
          asArray(st.backups).map((entry) => h('tr', null,
            h('td', null,
              h('strong', null, plain(entry.label, entry.id)),
              h('p', { class: 'mono muted' }, plain(entry.id)),
              h('p', { class: 'muted' }, entry.readable ? `${asArray(entry.scopes).length} scopes` : NA)),
            h('td', null, stamp(entry.createdAt), h('p', { class: 'muted' }, relative(entry.createdAt))),
            h('td', { class: 'num' }, bytes(entry.bytes)),
            h('td', null, badge(plain(entry.purpose, 'manual'), purposeTone(entry.purpose))),
            h('td', null, entry.readable
              ? badge(entry.checksumValid ? 'Valid' : 'Unverified', entry.checksumValid ? 'success' : 'warning')
              : badge('Unreadable', 'error')),
            h('td', null, h('div', { class: 'action-row' },
              button('Inspect', {
                kind: 'ghost',
                small: true,
                icon: 'eye',
                disabled: busy,
                onclick: () => inspectSaved(ctx, st, entry.id),
              }),
              h('a', {
                class: 'btn btn-ghost btn-small',
                href: `/api/control/backups/${encodeURIComponent(entry.id)}/download`,
                download: plain(entry.filename, `${entry.id}.json.gz`),
              }, icon('download'), h('span', null, 'Download')),
              button('Restore', {
                kind: 'ghost',
                small: true,
                icon: 'rotate-ccw',
                disabled: busy || !entry.readable,
                onclick: () => {
                  st.restoreId = entry.id;
                  st.restoreScopes = new Set(asArray(entry.scopes));
                  st.restoreMode = 'merge';
                  st.restoreResult = null;
                  st.inspection = null;
                  st.inspectId = null;
                  ctx.refresh();
                },
              }),
              button(null, {
                kind: 'ghost',
                small: true,
                icon: 'trash-2',
                aria: 'Delete backup',
                title: 'Delete this backup',
                disabled: busy,
                onclick: () => deleteSaved(ctx, st, entry),
              }))))))
        : emptyBlock('No backup archives yet. Create one above.'),
      st.busy === 'inspect' ? h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Reading the backup…') : null,
      inspectionPanel(ctx, st),
      restorePanel(ctx, st),
      restoreResultPanel(ctx, st)),
    schedulePanel(ctx, st),
    block('Migration wizard', 'Export a portable bundle for a new host, or check a bundle before you trust it.',
      h('div', { class: 'action-row' },
        h('p', { class: 'field-hint', style: { margin: '0' } }, 'Bundle scopes'),
        button('All', {
          kind: 'ghost',
          small: true,
          onclick: () => {
            for (const scope of st.scopes) st.migrationScopes.add(scope);
            ctx.refresh();
          },
        }),
        button('None', {
          kind: 'ghost',
          small: true,
          onclick: () => {
            st.migrationScopes.clear();
            ctx.refresh();
          },
        })),
      scopePicker(st, st.migrationScopes ??= new Set(st.scopes)),
      h('div', { class: 'action-row' },
        button(st.busy === 'bundle' ? 'Preparing…' : 'Create portable bundle', {
          kind: 'secondary',
          icon: 'upload',
          disabled: busy,
          onclick: () => exportBundle(ctx, st),
        })),
      bundlePanel(ctx, st),
      h('hr', { style: { border: '0', borderTop: '1px solid var(--line)', margin: '20px 0' } }),
      h('div', { class: 'action-row' },
        h('input', {
          class: 'input',
          id: 'control-validate-file',
          type: 'file',
          accept: '.gz,.json,application/gzip,application/json',
          'aria-label': 'Bundle file to check',
          onchange: (event) => {
            const file = event.target.files?.[0] ?? null;
            st.uploadFile = file;
            st.uploadName = file?.name ?? null;
            st.validation = null;
            st.validationError = null;
            ctx.refresh();
          },
        }),
        button(st.busy === 'validate' ? 'Checking…' : 'Check this bundle', {
          kind: 'secondary',
          icon: 'shield-check',
          disabled: busy || !st.uploadFile,
          onclick: () => validateUpload(ctx, st),
        })),
      finePrint(`A check uploads the file and reads it without writing anything. The dashboard accepts files up to ${bytes(MAX_UPLOAD_BYTES)} this way; larger bundles should be copied to the host and restored from a stored backup.`),
      validationPanel(ctx, st)));
}
