// Module Studio and Command Builder.
//
// Module Studio shows the module graph from src/module-manager.js: dependencies, protected locks,
// health and background tasks, per-command overrides (GET /modules/commands) and module bundles.
// Command Builder is the visual front end for src/custom-cmd-builder.js: typed arguments, validated
// internal actions, placeholder chips, restrictions and a live slash command preview.
//
// CSP-strict: DOM through h() from /ui.js, dynamic styles through CSSOM only.
import {
  alert, button, channelOptions, clone, discord, group, h, icon, number, roleOptions,
} from '/ui.js';

const str = (value) => (typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '');
const trim = (value) => str(value).trim();
const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const arr = (value) => (Array.isArray(value) ? value : []);
const plural = (count, one, many = `${one}s`) => `${number(count)} ${count === 1 ? one : many}`;

function optionNodes(options) {
  return arr(options).map((option) => (option?.options
    ? h('optgroup', { label: option.group ?? '' }, optionNodes(option.options))
    : h('option', { value: option.value ?? '', disabled: Boolean(option.disabled) }, option.label ?? '')));
}

function selectNode({ id, value, options, placeholder, disabled, ariaLabel, onchange }) {
  const node = h('select', { class: 'select', id, disabled, 'aria-label': ariaLabel, onchange },
    placeholder !== undefined && h('option', { value: '' }, placeholder), optionNodes(options));
  node.value = value ?? '';
  return node;
}

function fieldRow({ id, label, hint, control }) {
  return h('div', { class: 'field field-stacked' },
    h('div', { class: 'field-text' },
      h('label', { class: 'field-label', for: id }, label),
      hint && h('p', { class: 'field-hint' }, hint)),
    h('div', { class: 'field-control' }, control));
}

function idChips({ id, label, hint, values, options, max = 50, placeholder = 'Add…', disabled, onChange }) {
  const flat = arr(options).flatMap((option) => (option?.options ? option.options : [option]));
  const nameOf = (value) => flat.find((option) => option.value === value)?.label ?? `Missing (${value})`;
  const available = arr(options)
    .map((option) => (option?.options ? { ...option, options: option.options.filter((entry) => !values.includes(entry.value)) } : option))
    .filter((option) => (option?.options ? option.options.length > 0 : !values.includes(option.value)));
  return h('div', { class: 'field field-stacked' },
    h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, label), hint && h('p', { class: 'field-hint' }, hint)),
    h('div', { class: 'field-control' },
      values.length > 0 && h('ul', { class: 'chips', 'aria-label': label }, values.map((value) => h('li', { class: 'chip' },
        h('span', null, nameOf(value)),
        h('button', {
          type: 'button', class: 'chip-x', disabled: Boolean(disabled), 'aria-label': `Remove ${nameOf(value)}`,
          onclick: () => onChange(values.filter((entry) => entry !== value)),
        }, icon('x', 'icon icon-xs'))))),
      h('select', {
        class: 'select', id, disabled: Boolean(disabled) || values.length >= max, 'aria-label': label,
        onchange: (event) => { if (event.target.value) onChange([...values, event.target.value]); },
      },
      h('option', { value: '' }, values.length >= max ? `Limit of ${max} reached` : placeholder),
      optionNodes(available))));
}

function ago(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return 'Never';
  const seconds = Math.round((value - Date.now()) / 1000);
  const units = [['year', 31_536_000], ['month', 2_592_000], ['week', 604_800], ['day', 86_400], ['hour', 3_600], ['minute', 60]];
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  for (const [unit, size] of units) if (Math.abs(seconds) >= size) return rtf.format(Math.round(seconds / size), unit);
  return rtf.format(seconds, 'second');
}

// Every key exists in src/icons.js; unknown modules fall back to the sliders icon.
const MODULE_ICONS = {
  core: 'settings', auth: 'lock', permissions: 'shield', access: 'lock-open', security: 'shield-check', owner: 'crown',
  moderation: 'gavel', modtools: 'shield-alert', approvals: 'shield-check', automod: 'shield-alert', honeypot: 'shield-alert', logging: 'scroll-text', welcome: 'hand', invites: 'user-plus',
  leveling: 'chevrons-up', music: 'music', tickets: 'ticket', partnerships: 'users', broadcasts: 'send', newyear: 'calendar', giveaways: 'gift', tempvoice: 'mic',
  autoresponder: 'message-square-text', rolemenus: 'mouse-pointer-click', suggestions: 'lightbulb', stickies: 'pin',
  autothreads: 'messages-square', events: 'calendar', workflows: 'zap', counting: 'hash', stats: 'chart-column',
  starboard: 'star', schedules: 'calendar-clock', customcommands: 'code', minecraft: 'gamepad-2', alerts: 'radio',
  fun: 'dices', games: 'gamepad-2', verification: 'shield-check', applications: 'file-text',
  monitoring: 'activity', accountability: 'eye', modmail: 'message-square',
};
const moduleIcon = (id) => MODULE_ICONS[id] ?? 'sliders-horizontal';
const HEALTH_TONE = { healthy: 'badge-success', degraded: 'badge-warning', error: 'badge-error' };
const HEALTH_LABEL = { healthy: 'Healthy', degraded: 'Degraded', error: 'Errors' };

// ---- Module Studio ---------------------------------------------------------------------------

function moduleState(ctx) {
  return (ctx.ui.moduleStudio ??= {
    loaded: false, loading: false, error: null, tab: 'modules',
    modules: [], health: new Map(), tasks: [], query: '', category: 'all', statusFilter: 'all',
    busyId: null,
    commandsLoaded: false, commandsLoading: false, commandsError: null, commands: [],
    commandQuery: '', commandModule: 'all', openCommand: null, draft: null, savedSignature: '', commandBusy: false,
    bundleModule: '', bundleFormat: 'json', bundleText: '', bundleError: null, bundleBusy: false,
    bundleReport: null, importText: '', importFormat: 'auto', resetReport: null, activeInput: null,
  });
}

function normalizeModule(raw) {
  const source = isObj(raw) ? raw : {};
  return {
    id: trim(source.id ?? source.moduleId ?? source.key),
    label: trim(source.label ?? source.name ?? source.id),
    category: trim(source.category ?? 'General'),
    description: trim(source.description),
    dependencies: arr(source.dependencies).map(trim).filter(Boolean),
    commands: arr(source.commands).map(trim).filter(Boolean),
    protected: Boolean(source.protected),
    hasBackgroundTasks: Boolean(source.hasBackgroundTasks ?? source.background),
    enabled: source.enabled !== false,
  };
}

function normalizeHealth(raw) {
  const map = new Map();
  const add = (entry) => {
    if (!isObj(entry)) return;
    const id = trim(entry.moduleId ?? entry.id ?? entry.module);
    if (!id) return;
    map.set(id, {
      status: ['healthy', 'degraded', 'error'].includes(trim(entry.status)) ? trim(entry.status) : 'healthy',
      totalRuns: Number(entry.totalRuns ?? entry.runs ?? 0) || 0,
      errorCount: Number(entry.errorCount ?? entry.errors ?? 0) || 0,
      lastErrorAt: Number(entry.lastErrorAt ?? 0) || 0,
      recentErrors: arr(entry.recentErrors).map((error) => ({ message: trim(error?.message ?? error), at: Number(error?.at ?? 0) || 0 })),
    });
  };
  if (Array.isArray(raw)) raw.forEach(add);
  else if (isObj(raw)) Object.entries(raw).forEach(([id, entry]) => add({ moduleId: id, ...(isObj(entry) ? entry : {}) }));
  return map;
}

async function loadStudio(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  ctx.refresh();
  try {
    const res = await ctx.fetch('/modules/studio');
    st.modules = arr(res?.modules ?? res?.catalog ?? res?.items).map(normalizeModule).filter((mod) => mod.id);
    st.health = normalizeHealth(res?.health ?? res?.moduleHealth ?? []);
    st.tasks = arr(res?.tasks ?? res?.activeTasks ?? res?.backgroundTasks).map((task) => ({
      moduleId: trim(task?.moduleId ?? task?.module),
      moduleLabel: trim(task?.moduleLabel ?? ''),
      name: trim(task?.name ?? task?.task ?? 'Task'),
      running: Boolean(task?.running),
    }));
    st.loaded = true;
    if (!st.bundleModule && st.modules[0]) st.bundleModule = st.modules[0].id;
  } catch (error) {
    if (error.status !== 401) st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

async function loadCommands(ctx, st) {
  if (st.commandsLoading) return;
  st.commandsLoading = true;
  st.commandsError = null;
  ctx.refresh();
  try {
    const res = await ctx.fetch('/modules/commands');
    st.commands = arr(res?.commands ?? res?.items).map((entry) => {
      const config = isObj(entry?.config) ? entry.config : entry;
      return {
        name: trim(entry?.name ?? config.name),
        module: trim(entry?.module ?? 'core'),
        moduleLabel: trim(entry?.moduleLabel ?? ''),
        protected: Boolean(entry?.protected),
        customized: Boolean(entry?.customized),
        config: {
          enabled: config.enabled !== false,
          cooldownSec: Number(config.cooldownSec ?? 0) || 0,
          allowedChannels: arr(config.allowedChannels).map(str),
          blockedChannels: arr(config.blockedChannels).map(str),
          requiredRoles: arr(config.requiredRoles).map(str),
          exemptRoles: arr(config.exemptRoles).map(str),
          customDescription: str(config.customDescription),
          customAlias: str(config.customAlias),
          customResponse: str(config.customResponse),
        },
      };
    }).filter((entry) => entry.name);
    st.commandsLoaded = true;
  } catch (error) {
    if (error.status !== 401) st.commandsError = error.message;
  } finally {
    st.commandsLoading = false;
    ctx.refresh();
  }
}

const commandDirty = (st) => Boolean(st.draft) && JSON.stringify(st.draft) !== st.savedSignature;

function openCommand(st, entry) {
  st.openCommand = entry.name;
  st.draft = clone(entry.config);
  st.savedSignature = JSON.stringify(st.draft);
  st.activeInput = null;
}

async function toggleModule(ctx, st, mod, enabled, confirmed = false) {
  if (st.busyId) return;
  st.busyId = mod.id;
  ctx.refresh();
  try {
    const res = await ctx.post(`/modules/studio/${encodeURIComponent(mod.id)}/toggle`, { enabled, confirm: confirmed });
    const impact = res?.impact ?? res;
    const needsConfirm = Boolean(res?.requiresConfirmation ?? res?.needsConfirm ?? impact?.requiresConfirmation);
    if (needsConfirm && !confirmed && enabled === false) {
      const detail = arr(impact?.warnings).map(str).join(' ') || arr(impact?.dependents).map((entry) => trim(entry?.label ?? entry)).join(', ');
      if (confirm(`Turning off ${mod.label} affects: ${detail || 'modules that depend on it'}. Turn it off anyway?`)) {
        await ctx.post(`/modules/studio/${encodeURIComponent(mod.id)}/toggle`, { enabled: false, confirm: true });
        mod.enabled = false;
        ctx.toast(`${mod.label} is off.`, 'success');
      }
      return;
    }
    if (Array.isArray(res?.modules)) st.modules = res.modules.map(normalizeModule);
    else mod.enabled = res?.module?.enabled ?? enabled;
    ctx.toast(`${mod.label} is now ${enabled ? 'on' : 'off'}.`, 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.busyId = null;
    ctx.refresh();
  }
}

async function saveCommandConfig(ctx, st) {
  const entry = st.commands.find((item) => item.name === st.openCommand);
  if (!entry || !st.draft || st.commandBusy) return;
  st.commandBusy = true;
  ctx.refresh();
  try {
    await ctx.put(`/modules/commands/${encodeURIComponent(entry.name)}`, st.draft);
    entry.config = clone(st.draft);
    entry.customized = true;
    st.savedSignature = JSON.stringify(st.draft);
    ctx.toast(`Saved /${entry.name}.`, 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.commandBusy = false;
    ctx.refresh();
  }
}

async function resetCommandConfig(ctx, st) {
  const entry = st.commands.find((item) => item.name === st.openCommand);
  if (!entry || st.commandBusy) return;
  if (!confirm(`Reset /${entry.name} to its default command settings?`)) return;
  st.commandBusy = true;
  ctx.refresh();
  try {
    await ctx.post(`/modules/commands/${encodeURIComponent(entry.name)}/reset`, {});
    entry.customized = false;
    entry.config = { enabled: true, cooldownSec: 0, allowedChannels: [], blockedChannels: [], requiredRoles: [], exemptRoles: [], customDescription: '', customAlias: '', customResponse: '' };
    st.draft = clone(entry.config);
    st.savedSignature = JSON.stringify(st.draft);
    ctx.toast(`/${entry.name} is back to its defaults.`, 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.commandBusy = false;
    ctx.refresh();
  }
}

// ---- Module catalog --------------------------------------------------------------------------

function dependencyWarnings(modules) {
  const byId = new Map(modules.map((mod) => [mod.id, mod]));
  const out = [];
  for (const mod of modules) {
    if (!mod.enabled) continue;
    const off = mod.dependencies.map((id) => byId.get(id)).filter((dep) => dep && !dep.enabled);
    if (off.length > 0) out.push(`${mod.label} needs ${off.map((dep) => dep.label).join(', ')}, which ${off.length === 1 ? 'is' : 'are'} off.`);
  }
  return out;
}

function moduleRow(ctx, st, mod) {
  const health = st.health.get(mod.id) ?? null;
  const status = health?.status ?? 'healthy';
  return h('div', { class: 'field module-row' },
    h('span', { class: 'module-icon' }, icon(moduleIcon(mod.id))),
    h('div', { class: 'field-text' },
      h('div', { class: 'action-row' },
        h('span', { class: 'field-label' }, mod.label || mod.id),
        mod.protected && h('span', { class: 'badge badge-info' }, icon('lock', 'icon icon-xs'), ' Locked'),
        health && h('span', { class: `badge ${HEALTH_TONE[status]}` }, HEALTH_LABEL[status])),
      mod.description && h('p', { class: 'field-hint' }, mod.description),
      h('p', { class: 'field-hint' },
        mod.category,
        mod.dependencies.length > 0 ? ` · needs ${mod.dependencies.join(', ')}` : '',
        mod.commands.length > 0 ? ` · ${plural(mod.commands.length, 'command')}` : '',
        mod.hasBackgroundTasks ? ' · background task' : '')),
    h('div', { class: 'field-control field-inline' },
      mod.protected
        ? h('span', { class: 'field-hint' }, 'Always on')
        : h('input', {
          type: 'checkbox', role: 'switch', class: 'switch', checked: mod.enabled,
          disabled: ctx.readOnly || Boolean(st.busyId), 'aria-label': `Turn ${mod.label} ${mod.enabled ? 'off' : 'on'}`,
          onchange: (event) => toggleModule(ctx, st, mod, event.target.checked),
        })));
}

function modulesTab(ctx, st) {
  const categories = ['all', ...[...new Set(st.modules.map((mod) => mod.category))].sort((a, b) => a.localeCompare(b))];
  const query = st.query.trim().toLowerCase();
  const visible = st.modules.filter((mod) => {
    if (st.category !== 'all' && mod.category !== st.category) return false;
    const status = st.health.get(mod.id)?.status ?? 'healthy';
    if (st.statusFilter === 'on' && !mod.enabled) return false;
    if (st.statusFilter === 'off' && mod.enabled) return false;
    if (st.statusFilter === 'error' && status !== 'error') return false;
    return !query || `${mod.id} ${mod.label} ${mod.description} ${mod.category}`.toLowerCase().includes(query);
  });
  const warnings = dependencyWarnings(st.modules);
  const errored = st.modules.map((mod) => ({ mod, health: st.health.get(mod.id) }))
    .filter((entry) => entry.health && entry.health.recentErrors.length > 0);
  return h('div', { class: 'studio-shell' },
    warnings.length > 0 && alert('warn', 'triangle-alert',
      h('p', null, 'Some modules are on without the modules they need:'),
      h('ul', { class: 'audit-diffs' }, warnings.slice(0, 6).map((warning) => h('li', { class: 'audit-diff' }, warning)))),
    h('div', { class: 'studio-toolbar' },
      h('div', { class: 'studio-toolbar-start' },
        h('input', {
          class: 'input', type: 'search', id: 'module-search', placeholder: 'Search modules', value: st.query,
          oninput: (event) => { st.query = event.target.value; ctx.refresh({ focus: 'module-search' }); },
        }),
        h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Module state' },
          [['all', 'All'], ['on', 'On'], ['off', 'Off'], ['error', 'Errors']].map(([value, label]) => h('label', { class: 'seg' },
            h('input', { type: 'radio', name: 'module-status', value, checked: st.statusFilter === value, onchange: () => { st.statusFilter = value; ctx.refresh(); } }),
            h('span', null, label))))),
      h('div', { class: 'studio-toolbar-end' },
        selectNode({
          id: 'module-category', value: st.category,
          options: categories.map((category) => ({ value: category, label: category === 'all' ? 'All categories' : category })),
          ariaLabel: 'Module category', onchange: (event) => { st.category = event.target.value; ctx.refresh(); },
        }),
        button(null, { kind: 'ghost', small: true, icon: 'refresh-cw', aria: 'Reload modules', disabled: st.loading, onclick: () => loadStudio(ctx, st) }))),
    h('div', { class: 'studio-split' },
      h('div', { class: 'studio-pane' },
        h('section', { class: 'studio-panel' },
          h('div', { class: 'studio-panel-head' },
            h('div', null,
              h('p', { class: 'studio-panel-title' }, icon('sliders-horizontal'), 'Modules'),
              h('p', { class: 'studio-panel-sub' }, `${plural(st.modules.length, 'module')} · ${plural(visible.length, 'shown')}`)))),
          h('div', { class: 'group-body' }, visible.length > 0 ? visible.map((mod) => moduleRow(ctx, st, mod)) : h('p', { class: 'empty' }, 'No module matches that filter.'))),
      h('div', { class: 'studio-pane' },
        h('section', { class: 'studio-panel' },
          h('div', { class: 'studio-panel-head' }, h('p', { class: 'studio-panel-title' }, icon('activity'), 'Health')),
          h('div', { class: 'studio-panel-body' },
            h('div', { class: 'action-row' },
              h('span', { class: 'badge badge-success' }, `${number(st.modules.filter((mod) => (st.health.get(mod.id)?.status ?? 'healthy') === 'healthy').length)} healthy`),
              h('span', { class: 'badge badge-warning' }, `${number(st.modules.filter((mod) => st.health.get(mod.id)?.status === 'degraded').length)} degraded`),
              h('span', { class: 'badge badge-error' }, `${number(st.modules.filter((mod) => st.health.get(mod.id)?.status === 'error').length)} with errors`)),
            errored.length > 0 && h('ul', { class: 'log-list' }, errored.slice(0, 8).map((entry) => h('li', { class: 'log-row' },
              icon('triangle-alert', 'icon icon-xs'),
              h('span', { class: 'mono' }, entry.mod.label),
              h('span', null, entry.health.recentErrors[0].message || 'A run failed.'),
              h('span', { class: 'field-hint' }, entry.health.lastErrorAt ? ago(entry.health.lastErrorAt) : '')))),
            h('p', { class: 'field-hint' }, 'Health is process-wide and resets when the bot restarts.'))),
        h('section', { class: 'studio-panel' },
          h('div', { class: 'studio-panel-head' }, h('p', { class: 'studio-panel-title' }, icon('loader-circle'), 'Background tasks')),
          h('div', { class: 'studio-panel-body' },
            st.tasks.length > 0
              ? h('ul', { class: 'log-list' }, st.tasks.map((task) => h('li', { class: 'log-row' },
                icon(task.running ? 'play' : 'pause', 'icon icon-xs'),
                h('span', { class: 'mono' }, task.name),
                h('span', null, task.moduleLabel || task.moduleId),
                h('span', { class: `badge ${task.running ? 'badge-success' : 'badge-muted'}` }, task.running ? 'Running' : 'Stopped'))))
              : h('p', { class: 'field-hint' }, 'No background tasks are registered.'))))));
}

// ---- Per-command overrides -------------------------------------------------------------------

const COMMAND_PLACEHOLDERS = ['user', 'username', 'user.name', 'user.tag', 'user.id', 'server', 'member_count', 'count', 'channel', 'moderator', 'reason', 'case_id'];

function insertInto(input, token) {
  if (!input?.isConnected) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.setRangeText(token, start, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}

function commandChips(st) {
  return h('div', { class: 'placeholder-chips', role: 'group', 'aria-label': 'Insert a placeholder' },
    COMMAND_PLACEHOLDERS.map((token) => h('button', {
      type: 'button', class: 'placeholder-chip',
      onclick: () => {
        const target = st.activeInput?.isConnected ? st.activeInput : document.getElementById('cmd-response');
        if (target) insertInto(target, `{${token}}`);
      },
    }, `{${token}}`)));
}

function chipOptions(ctx, st, draft, key, placeholder, roles = false) {
  return idChips({
    id: `cmd-${key}`, label: placeholder.replace('Add a ', '').replace('…', ''), values: draft[key],
    options: roles ? roleOptions(ctx.data, { assignable: true }) : channelOptions(ctx.data, ['text', 'announcement', 'forum']),
    placeholder,
    onChange: (values) => { draft[key] = values; ctx.refresh(); },
  });
}

function commandEditor(ctx, st, entry) {
  const draft = st.draft;
  const touch = () => {
    const save = document.getElementById('cmd-save');
    if (save) save.disabled = st.commandBusy || !commandDirty(st);
  };
  const input = (id, label, value, max, onChange, hint, rows = 0) => fieldRow({
    id, label, hint,
    control: h(rows ? 'textarea' : 'input', {
      class: 'input', id, rows: rows || null, maxlength: max, value,
      spellcheck: rows ? 'true' : null, autocomplete: 'off',
      onfocus: (event) => { st.activeInput = event.target; },
      oninput: (event) => { onChange(event.target.value); touch(); },
    }),
  });
  return h('section', { class: 'studio-panel' },
    h('div', { class: 'studio-panel-head' },
      h('div', null,
        h('p', { class: 'studio-panel-title' }, icon('terminal'), `/${entry.name}`),
        h('p', { class: 'studio-panel-sub' }, `${entry.moduleLabel || entry.module}${entry.protected ? ' · protected' : ''}${entry.customized ? ' · customized' : ' · default'}`)),
      h('div', { class: 'action-row' },
        button('Reset', { kind: 'ghost', small: true, icon: 'rotate-ccw', disabled: st.commandBusy || !entry.customized, onclick: () => resetCommandConfig(ctx, st) }),
        button('Save command', { id: 'cmd-save', kind: 'primary', small: true, icon: 'check', disabled: st.commandBusy || !commandDirty(st), onclick: () => saveCommandConfig(ctx, st) }))),
    h('div', { class: 'studio-panel-body' },
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Enabled'),
          h('p', { class: 'field-hint' }, entry.protected ? 'Protected commands can never be turned off.' : 'Off tells members the command is turned off in this server.')),
        h('div', { class: 'field-control' }, h('input', {
          type: 'checkbox', role: 'switch', class: 'switch', checked: draft.enabled, disabled: entry.protected,
          'aria-label': `Enable /${entry.name}`, onchange: (event) => { draft.enabled = event.target.checked; touch(); },
        }))),
      fieldRow({ id: 'cmd-cooldown', label: 'Cooldown', hint: 'Seconds between uses per member. 0 turns it off.', control: h('div', { class: 'with-unit' },
        h('input', {
          type: 'number', class: 'input input-number mono', id: 'cmd-cooldown', min: 0, max: 86_400, step: 1, value: draft.cooldownSec,
          oninput: (event) => { if (!Number.isNaN(event.target.valueAsNumber)) { draft.cooldownSec = event.target.valueAsNumber; touch(); } },
        }), h('span', { class: 'unit' }, 'seconds')) }),
      input('cmd-alias', 'Custom alias', draft.customAlias, 32, (value) => { draft.customAlias = value; }, 'An extra guild command with this name, for example “w”.'),
      input('cmd-description', 'Custom description', draft.customDescription, 100, (value) => { draft.customDescription = value; }, 'Shown in the Discord command list instead of the default.'),
      input('cmd-response', 'Custom response', draft.customResponse, 2000, (value) => { draft.customResponse = value; },
        'Sent instead of the default reply. Placeholders are filled in for the member who ran the command.', 4),
      commandChips(st),
      chipOptions(ctx, st, draft, 'allowedChannels', 'Add a channel…'),
      chipOptions(ctx, st, draft, 'blockedChannels', 'Add a channel…'),
      chipOptions(ctx, st, draft, 'requiredRoles', 'Add a role…', true),
      chipOptions(ctx, st, draft, 'exemptRoles', 'Add a role…', true)));
}

function commandsTab(ctx, st) {
  const modules = ['all', ...[...new Set(st.commands.map((entry) => entry.module))].sort()];
  const query = st.commandQuery.trim().toLowerCase();
  const visible = st.commands.filter((entry) => (st.commandModule === 'all' || entry.module === st.commandModule)
    && (!query || `${entry.name} ${entry.module} ${entry.customDescription}`.toLowerCase().includes(query)));
  return h('div', { class: 'studio-shell' },
    st.commandsError && alert('error', 'triangle-alert', st.commandsError, ' ',
      button('Try again', { kind: 'ghost', small: true, onclick: () => { st.commandsError = null; loadCommands(ctx, st); } })),
    h('div', { class: 'studio-toolbar' },
      h('div', { class: 'studio-toolbar-start' },
        h('input', {
          class: 'input', type: 'search', id: 'command-search', placeholder: 'Search commands', value: st.commandQuery,
          oninput: (event) => { st.commandQuery = event.target.value; ctx.refresh({ focus: 'command-search' }); },
        }),
        selectNode({
          id: 'command-module', value: st.commandModule,
          options: modules.map((module) => ({ value: module, label: module === 'all' ? 'All modules' : module })),
          ariaLabel: 'Command module', onchange: (event) => { st.commandModule = event.target.value; ctx.refresh(); },
        })),
      h('div', { class: 'studio-toolbar-end' },
        h('span', { class: 'field-hint' }, plural(st.commands.length, 'command')),
        button(null, { kind: 'ghost', small: true, icon: 'refresh-cw', aria: 'Reload commands', disabled: st.commandsLoading, onclick: () => loadCommands(ctx, st) }))),
    st.commandsLoading && !st.commandsLoaded
      ? h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Loading commands…')
      : h('div', { class: 'studio-split' },
        h('div', { class: 'studio-pane' },
          h('section', { class: 'studio-panel' },
            h('div', { class: 'studio-panel-head' }, h('p', { class: 'studio-panel-title' }, icon('terminal'), 'Slash commands')),
            h('div', { class: 'studio-panel-body' },
              h('ul', { class: 'bot-embed-list' }, visible.map((entry) => h('li', null, h('button', {
                type: 'button',
                class: `bot-embed-item${entry.name === st.openCommand ? ' is-active' : ''}${entry.config.enabled ? '' : ' is-off'}`,
                onclick: () => { openCommand(st, entry); ctx.refresh(); },
              },
              icon(entry.protected ? 'lock' : 'terminal', 'icon icon-xs'),
              h('span', { class: 'bot-embed-item-name mono' }, `/${entry.name}`),
              h('span', { class: 'bot-embed-item-state' }, entry.config.enabled ? (entry.customized ? 'Custom' : 'Default') : 'Off')))))),
              visible.length === 0 && h('p', { class: 'empty' }, 'No command matches that filter.'))),
        h('div', { class: 'studio-pane' },
          st.draft && st.openCommand
            ? commandEditor(ctx, st, st.commands.find((entry) => entry.name === st.openCommand) ?? { name: st.openCommand, module: 'core', config: st.draft })
            : h('p', { class: 'empty' }, 'Pick a command to tune its cooldown, roles, channels and reply.'))));
}

// ---- Module bundles --------------------------------------------------------------------------

const parseBundle = (value) => {
  try {
    return JSON.parse(value.replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
};

const bundleTextOf = (res) => {
  if (typeof res === 'string') return res;
  const raw = res?.text ?? res?.content ?? res?.yaml ?? res?.body ?? res?.bundle ?? res?.data;
  if (typeof raw === 'string') return raw;
  return `${JSON.stringify(raw ?? res ?? {}, null, 2)}\n`;
};

function downloadText(filename, content) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = h('a', { href: url, download: filename });
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function buildBundle(ctx, st) {
  if (!st.bundleModule || st.bundleBusy) return;
  st.bundleBusy = true;
  st.bundleError = null;
  st.bundleText = '';
  ctx.refresh();
  try {
    let res;
    try {
      res = await ctx.fetch(`/modules/${encodeURIComponent(st.bundleModule)}/export?format=${st.bundleFormat}`);
    } catch (error) {
      if (error.status !== 404 && error.status !== 405) throw error;
      res = await ctx.fetch(`/modules/studio/${encodeURIComponent(st.bundleModule)}/export?format=${st.bundleFormat}`);
    }
    st.bundleText = bundleTextOf(res);
  } catch (error) {
    if (error.status !== 401) st.bundleError = error.message;
  } finally {
    st.bundleBusy = false;
    ctx.refresh();
  }
}

async function importBundle(ctx, st, dryRun) {
  if (!st.bundleModule || st.bundleBusy) return;
  if (!st.importText.trim()) {
    ctx.toast('Paste a module bundle first.', 'error');
    return;
  }
  st.bundleBusy = true;
  st.bundleError = null;
  st.bundleReport = null;
  ctx.refresh();
  const body = { bundle: parseBundle(st.importText), text: st.importText, format: st.importFormat, dryRun };
  try {
    let res;
    try {
      res = await ctx.post(`/modules/${encodeURIComponent(st.bundleModule)}/import`, body);
    } catch (error) {
      if (error.status !== 404 && error.status !== 405) throw error;
      res = await ctx.post(`/modules/studio/${encodeURIComponent(st.bundleModule)}/import`, body);
    }
    st.bundleReport = res?.report ?? res;
    if (!dryRun) {
      ctx.toast('Module configuration imported.', 'success');
      await loadStudio(ctx, st);
    }
  } catch (error) {
    if (error.status !== 401) st.bundleError = error.message;
  } finally {
    st.bundleBusy = false;
    ctx.refresh();
  }
}

async function resetBundle(ctx, st) {
  if (!st.bundleModule || st.bundleBusy) return;
  const mod = st.modules.find((entry) => entry.id === st.bundleModule);
  if (!confirm(`Restore ${mod?.label ?? st.bundleModule} settings to their defaults and drop its command overrides?`)) return;
  st.bundleBusy = true;
  st.bundleError = null;
  st.resetReport = null;
  ctx.refresh();
  try {
    let res;
    try {
      res = await ctx.post(`/modules/${encodeURIComponent(st.bundleModule)}/reset`, { confirm: true });
    } catch (error) {
      if (error.status !== 404 && error.status !== 405) throw error;
      res = await ctx.post(`/modules/studio/${encodeURIComponent(st.bundleModule)}/reset`, { confirm: true });
    }
    st.resetReport = res?.report ?? res;
    ctx.toast('Module defaults restored.', 'success');
    await loadStudio(ctx, st);
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.bundleBusy = false;
    ctx.refresh();
  }
}

function reportNodes(report) {
  if (!isObj(report)) return [];
  const nodes = [];
  const warnings = arr(report.warnings).map(str);
  if (report.settings && isObj(report.settings) && report.settings.available) {
    nodes.push(h('p', { class: 'field-hint' }, `Settings: ${report.settings.changed ? `changed ${arr(report.settings.fields).join(', ')}` : 'no change'}.`));
  }
  if (arr(report.commands?.changed).length > 0) {
    nodes.push(h('p', { class: 'field-hint' }, `Commands changed: ${arr(report.commands.changed).join(', ')}.`));
  }
  if (report.settingsReset !== undefined) nodes.push(h('p', { class: 'field-hint' }, report.settingsReset ? 'Settings group restored to defaults.' : 'That module keeps its settings outside the schema.'));
  if (report.clearedCommands !== undefined) nodes.push(h('p', { class: 'field-hint' }, `${plural(Number(report.clearedCommands) || 0, 'command override')} cleared.`));
  if (warnings.length > 0) nodes.push(alert('warn', 'triangle-alert', warnings.join(' ')));
  return nodes;
}

function bundlesTab(ctx, st) {
  const moduleOptions = st.modules.map((mod) => ({ value: mod.id, label: mod.label }));
  return h('div', { class: 'studio-shell' },
    st.bundleError && alert('error', 'triangle-alert', st.bundleError),
    h('section', { class: 'studio-panel' },
      h('div', { class: 'studio-panel-head' },
        h('div', null,
          h('p', { class: 'studio-panel-title' }, icon('download'), 'Export a module'),
          h('p', { class: 'studio-panel-sub' }, 'One portable file with the settings group, on/off switch, command overrides and custom replies.'))),
      h('div', { class: 'studio-panel-body' },
        h('div', { class: 'action-row' },
          selectNode({
            id: 'bundle-module', value: st.bundleModule, options: moduleOptions,
            ariaLabel: 'Module to export', onchange: (event) => { st.bundleModule = event.target.value; },
          }),
          selectNode({
            id: 'bundle-format', value: st.bundleFormat,
            options: [{ value: 'json', label: 'JSON' }, { value: 'yaml', label: 'YAML' }],
            ariaLabel: 'Export format', onchange: (event) => { st.bundleFormat = event.target.value; },
          }),
          button(st.bundleBusy ? 'Building…' : 'Build export', { kind: 'primary', small: true, icon: 'file-text', disabled: st.bundleBusy || !st.bundleModule, onclick: () => buildBundle(ctx, st) })),
        st.bundleText && h('div', { class: 'field field-stacked' },
          h('span', { class: 'field-label' }, 'Export'),
          h('textarea', { class: 'input mono', rows: 12, readonly: true, value: st.bundleText, 'aria-label': 'Module export' }),
          h('div', { class: 'action-row' },
            button('Copy', {
              kind: 'secondary', small: true, icon: 'copy',
              onclick: async () => {
                try {
                  await navigator.clipboard.writeText(st.bundleText);
                  ctx.toast('Bundle copied.', 'success');
                } catch {
                  ctx.toast('Copying was blocked. Select the text and copy it yourself.', 'error');
                }
              },
            }),
            button('Download', {
              kind: 'secondary', small: true, icon: 'download',
              onclick: () => downloadText(`${st.bundleModule}.${st.bundleFormat === 'yaml' ? 'yaml' : 'json'}`, st.bundleText),
            }))))),
    h('section', { class: 'studio-panel' },
      h('div', { class: 'studio-panel-head' },
        h('div', null,
          h('p', { class: 'studio-panel-title' }, icon('upload'), 'Import a module'),
          h('p', { class: 'studio-panel-sub' }, 'Everything is checked before the first write, so a bad file changes nothing.'))),
      h('div', { class: 'studio-panel-body' },
        h('div', { class: 'action-row' },
          selectNode({
            id: 'bundle-import-module', value: st.bundleModule, options: moduleOptions,
            ariaLabel: 'Module to import into', onchange: (event) => { st.bundleModule = event.target.value; },
          }),
          selectNode({
            id: 'bundle-import-format', value: st.importFormat,
            options: [{ value: 'auto', label: 'Detect format' }, { value: 'json', label: 'JSON' }, { value: 'yaml', label: 'YAML' }],
            ariaLabel: 'Import format', onchange: (event) => { st.importFormat = event.target.value; },
          })),
        h('textarea', {
          class: 'input mono', rows: 10, value: st.importText, spellcheck: 'false',
          placeholder: 'Paste a module export here.', 'aria-label': 'Module bundle to import',
          oninput: (event) => { st.importText = event.target.value; },
        }),
        h('div', { class: 'action-row' },
          button('Check file', { kind: 'secondary', small: true, icon: 'shield-check', disabled: st.bundleBusy || !st.importText.trim(), onclick: () => importBundle(ctx, st, true) }),
          button('Import', { kind: 'primary', small: true, icon: 'upload', disabled: st.bundleBusy || !st.importText.trim(), onclick: () => importBundle(ctx, st, false) }),
          button('Reset module to defaults', { kind: 'ghost', small: true, icon: 'rotate-ccw', disabled: st.bundleBusy || !st.bundleModule, onclick: () => resetBundle(ctx, st) })),
        st.bundleReport && h('div', { class: 'field field-stacked' },
          h('p', { class: 'field-hint' }, st.bundleReport.dryRun ? 'Check only; nothing was written.' : 'Import finished.'),
          reportNodes(st.bundleReport)),
        st.resetReport && h('div', { class: 'field field-stacked' },
          h('p', { class: 'field-hint' }, 'Reset finished.'),
          reportNodes(st.resetReport)))));
}

// ---- Module Studio page ----------------------------------------------------------------------

const MODULE_TABS = [['modules', 'Modules', 'sliders-horizontal'], ['commands', 'Commands', 'terminal'], ['bundles', 'Bundles', 'download']];

export const moduleStudioPage = {
  key: 'modulestudio',
  module: null,
  label: 'Module Studio',
  icon: 'sliders-horizontal',
  group: 'Server',
  intro: 'Switch whole systems on or off, watch their health and background tasks, tune each command, and move a module configuration between servers.',

  render(ctx) {
    const st = moduleState(ctx);
    if (!st.loaded && !st.loading && !st.error) queueMicrotask(() => loadStudio(ctx, st));
    if (st.tab === 'commands' && !st.commandsLoaded && !st.commandsLoading && !st.commandsError) {
      queueMicrotask(() => loadCommands(ctx, st));
    }
    const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Module Studio sections' },
      MODULE_TABS.map(([key, label, iconName]) => h('button', {
        type: 'button', role: 'tab', class: 'tab', id: `module-tab-${key}`,
        'aria-selected': String(st.tab === key), tabindex: st.tab === key ? '0' : '-1',
        onclick: () => { st.tab = key; ctx.refresh({ focus: `module-tab-${key}` }); },
      }, icon(iconName, 'icon icon-xs'), h('span', null, label))));
    const body = st.error
      ? alert('error', 'triangle-alert', st.error, ' ',
        button('Try again', { kind: 'ghost', small: true, onclick: () => { st.error = null; loadStudio(ctx, st); } }))
      : !st.loaded
        ? h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Loading modules…')
        : st.tab === 'commands' ? commandsTab(ctx, st) : st.tab === 'bundles' ? bundlesTab(ctx, st) : modulesTab(ctx, st);
    return h('div', { class: 'studio-shell' }, tabs, body);
  },
};

// ---- Command Builder data --------------------------------------------------------------------

const ARG_TYPES = [['text', 'Text'], ['user', 'Member'], ['number', 'Number'], ['channel', 'Channel'], ['role', 'Role']];
const ACTION_TYPES = [
  ['reply_text', 'Reply with text'], ['reply_embed', 'Reply with an embed'], ['send_channel', 'Post in a channel'],
  ['add_role', 'Give a role'], ['remove_role', 'Take a role'], ['send_webhook', 'Post through a webhook'],
  ['publish_announcement', 'Publish an announcement'], ['create_ticket', 'Open a ticket'], ['trigger_workflow', 'Run a workflow'],
];
const COMMAND_NAME_RE = /^[\da-z_-]{1,32}$/;

function builderState(ctx) {
  return (ctx.ui.commandBuilder ??= {
    loaded: false, loading: false, error: null,
    commands: [], query: '', id: null, draft: null, savedSignature: '', busy: false,
    activeInput: null, webhooks: [], webhooksLoaded: false,
  });
}

function blankCommand() {
  return {
    id: null, name: '', description: '', enabled: true, ephemeral: false, args: [],
    actions: [{ type: 'reply_text', content: '' }],
    restrictions: { cooldownSec: 0, requiredRoles: [], allowedChannels: [], blockedChannels: [] },
    schedule: { enabled: false, intervalMinutes: 60, channelId: '' },
  };
}

function emptyEmbedPayload() {
  return { content: '', embeds: [{ title: '', description: '', color: '', footerText: '', image: '' }], buttons: [] };
}

function normalizeAction(raw) {
  const source = isObj(raw) ? raw : {};
  const type = ACTION_TYPES.some(([value]) => value === source.type) ? source.type : 'reply_text';
  const action = { ...source, type };
  if (type === 'reply_text' || type === 'send_channel' || type === 'send_webhook') action.content = str(action.content);
  if (type === 'reply_embed') action.payload = isObj(action.payload) ? action.payload : emptyEmbedPayload();
  if (type === 'add_role' || type === 'remove_role') {
    action.target = action.target === 'arg' ? 'arg' : 'invoker';
    action.argName = str(action.argName);
  }
  return action;
}

function normalizeCommand(raw) {
  const source = isObj(raw) ? raw : {};
  return {
    id: Number.isInteger(source.id) && source.id > 0 ? source.id : null,
    name: trim(source.name),
    description: str(source.description),
    enabled: source.enabled !== false,
    ephemeral: Boolean(source.ephemeral),
    args: arr(source.args).map((arg) => ({
      name: trim(arg?.name),
      description: str(arg?.description),
      type: ARG_TYPES.some(([value]) => value === arg?.type) ? arg.type : 'text',
      required: Boolean(arg?.required),
    })),
    actions: arr(source.actions).map(normalizeAction),
    restrictions: {
      cooldownSec: Number(source.restrictions?.cooldownSec ?? 0) || 0,
      requiredRoles: arr(source.restrictions?.requiredRoles).map(str),
      allowedChannels: arr(source.restrictions?.allowedChannels).map(str),
      blockedChannels: arr(source.restrictions?.blockedChannels).map(str),
    },
    schedule: isObj(source.schedule)
      ? { enabled: Boolean(source.schedule.enabled), intervalMinutes: Number(source.schedule.intervalMinutes ?? 60) || 60, channelId: str(source.schedule.channelId) }
      : { enabled: false, intervalMinutes: 60, channelId: '' },
  };
}

const builderDirty = (st) => Boolean(st.draft) && JSON.stringify(st.draft) !== st.savedSignature;

async function loadBuilder(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  ctx.refresh();
  try {
    const res = await ctx.fetch('/custom-commands-v2');
    st.commands = arr(res?.commands ?? res?.items).map(normalizeCommand);
    st.loaded = true;
  } catch (error) {
    if (error.status !== 401) st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

async function loadWebhooks(ctx, st) {
  if (st.webhooksLoaded) return;
  st.webhooksLoaded = true;
  try {
    const res = await ctx.fetch('/webhooks');
    st.webhooks = arr(res?.webhooks).map((hook) => ({
      value: String(hook.id),
      label: `${hook.name}${hook.channelId ? ` · #${ctx.channel(hook.channelId) ?? 'channel'}` : ''}`,
    }));
  } catch {
    st.webhooks = [];
  }
  ctx.refresh();
}

function openBuilder(st, entry) {
  st.id = entry?.id ?? null;
  st.draft = entry ? clone(entry) : blankCommand();
  st.savedSignature = entry ? JSON.stringify(st.draft) : '';
  st.activeInput = null;
}

function validateBuilder(draft) {
  const problems = [];
  if (!draft) return ['Nothing to save yet.'];
  if (!COMMAND_NAME_RE.test(draft.name)) problems.push('Name must be 1–32 lowercase letters, numbers, hyphens or underscores.');
  if (!draft.description.trim()) problems.push('Add a description; Discord shows it under the command name.');
  if (draft.description.length > 100) problems.push('The description must be 100 characters or fewer.');
  if (draft.args.length > 10) problems.push('A command can have up to 10 options.');
  const names = new Set();
  draft.args.forEach((arg, index) => {
    const at = `Option ${index + 1}`;
    if (!COMMAND_NAME_RE.test(arg.name)) problems.push(`${at} name must be 1–32 lowercase letters, numbers, hyphens or underscores.`);
    else if (names.has(arg.name)) problems.push(`${at} uses the name “${arg.name}” twice.`);
    names.add(arg.name);
    if (!arg.description.trim()) problems.push(`${at} needs a description.`);
    if (arg.description.length > 100) problems.push(`${at} description must be 100 characters or fewer.`);
  });
  if (draft.actions.length === 0) problems.push('Add at least one action.');
  if (draft.actions.length > 10) problems.push('A command can have up to 10 actions.');
  draft.actions.forEach((action, index) => {
    const at = `Action ${index + 1}`;
    const content = str(action.content).trim();
    if (action.type === 'reply_text' && !content) problems.push(`${at} needs the reply text.`);
    if (action.type === 'reply_embed') {
      const embed = arr(action.payload?.embeds)[0] ?? {};
      if (!str(action.payload?.content).trim() && !str(embed.title).trim() && !str(embed.description).trim()) problems.push(`${at} needs embed content.`);
    }
    if (action.type === 'send_channel') {
      if (!action.channelId) problems.push(`${at} needs a channel.`);
      if (!content) problems.push(`${at} needs the message text.`);
    }
    if (action.type === 'send_webhook') {
      if (!action.webhookId) problems.push(`${at} needs a webhook.`);
      if (!content) problems.push(`${at} needs the message text.`);
    }
    if (action.type === 'add_role' || action.type === 'remove_role') {
      if (!action.roleId) problems.push(`${at} needs a role.`);
      if (action.target === 'arg') {
        const arg = draft.args.find((entry) => entry.name === action.argName);
        if (!arg) problems.push(`${at} needs one of this command's member options.`);
        else if (arg.type !== 'user') problems.push(`${at} can only give a role to a member option.`);
      }
    }
    if (action.type === 'publish_announcement') {
      if (!action.channelId) problems.push(`${at} needs a channel.`);
      if (!str(action.title).trim()) problems.push(`${at} needs an announcement title.`);
      if (!str(action.description).trim()) problems.push(`${at} needs the announcement text.`);
    }
    if (action.type === 'create_ticket' && !str(action.categoryLabel).trim()) problems.push(`${at} needs a ticket category name.`);
    if (action.type === 'trigger_workflow' && !str(action.workflowName).trim()) problems.push(`${at} needs a workflow name.`);
  });
  const cooldown = draft.restrictions.cooldownSec;
  if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > 86_400) problems.push('Cooldown must be a whole number of seconds from 0 to 86,400.');
  if (draft.restrictions.allowedChannels.some((id) => draft.restrictions.blockedChannels.includes(id))) {
    problems.push('A channel cannot be both allowed and blocked.');
  }
  if (draft.schedule.enabled) {
    if (!Number.isInteger(draft.schedule.intervalMinutes) || draft.schedule.intervalMinutes < 5 || draft.schedule.intervalMinutes > 10_080) {
      problems.push('The schedule interval must be 5 to 10,080 minutes.');
    }
    if (!draft.schedule.channelId) problems.push('Pick the channel the scheduled command posts in.');
  }
  return problems;
}

function commandTokens(draft) {
  const tokens = COMMAND_PLACEHOLDERS.map((token) => ({ token: `{${token}}`, desc: '' }));
  for (const arg of draft.args) {
    if (!COMMAND_NAME_RE.test(arg.name)) continue;
    tokens.push({ token: `{arg.${arg.name}}`, desc: `The ${arg.name} option` });
    tokens.push({ token: `{arg.${arg.name}.id}`, desc: `The ID behind ${arg.name}` });
    tokens.push({ token: `{arg.${arg.name}.mention}`, desc: `${arg.name} as a mention` });
  }
  return tokens;
}

function tokensRow(st, draft) {
  return h('div', { class: 'placeholder-chips', role: 'group', 'aria-label': 'Insert a placeholder' },
    commandTokens(draft).map((entry) => h('button', {
      type: 'button', class: 'placeholder-chip', title: entry.desc || entry.token,
      onclick: () => {
        const target = st.activeInput?.isConnected ? st.activeInput : null;
        if (target) insertInto(target, entry.token);
      },
    }, entry.token)));
}

// ---- Command Builder UI ----------------------------------------------------------------------

function builderInput(st, { id, label, value, max, onChange, hint, rows = 0, placeholder, type = 'text' }) {
  return fieldRow({
    id, label, hint,
    control: h(rows ? 'textarea' : 'input', {
      class: 'input', id, type: rows ? null : type, rows: rows || null, maxlength: max, placeholder,
      value: value ?? '', spellcheck: rows ? 'true' : null, autocomplete: 'off',
      onfocus: (event) => { st.activeInput = event.target; },
      oninput: (event) => { onChange(event.target.value); },
    }),
  });
}

function channelSelect(ctx, id, value, onchange, placeholder = 'Pick a channel…') {
  return selectNode({ id, value, options: channelOptions(ctx.data, ['text', 'announcement']), placeholder, ariaLabel: 'Channel', onchange: (event) => onchange(event.target.value) });
}

function roleSelect(ctx, id, value, onchange, placeholder = 'Pick a role…') {
  return selectNode({ id, value, options: roleOptions(ctx.data, { assignable: true }), placeholder, ariaLabel: 'Role', onchange: (event) => onchange(event.target.value) });
}

function actionEditor(ctx, st, action, index) {
  const draft = st.draft;
  const repaint = () => ctx.refresh();
  const move = (step) => {
    const next = index + step;
    if (next < 0 || next >= draft.actions.length) return;
    [draft.actions[index], draft.actions[next]] = [draft.actions[next], draft.actions[index]];
    repaint();
  };
  const body = [];
  const type = selectNode({
    id: `builder-action-${index}-type`, value: action.type,
    options: ACTION_TYPES.map(([value, label]) => ({ value, label })),
    ariaLabel: `Action ${index + 1} type`,
    onchange: (event) => {
      action.type = event.target.value;
      if (action.type === 'reply_embed' && !isObj(action.payload)) action.payload = emptyEmbedPayload();
      if (['add_role', 'remove_role'].includes(action.type) && !action.target) action.target = 'invoker';
      repaint();
    },
  });
  if (action.type === 'reply_text' || action.type === 'send_channel' || action.type === 'send_webhook' || action.type === 'reply_embed') {
    body.push(builderInput(st, {
      id: `builder-action-${index}-content`, rows: 3, label: 'Message text', value: action.content, max: 2000,
      hint: 'Placeholders are filled in for the member who runs the command.',
      onChange: (value) => { action.content = value; syncBuilderSave(st); },
    }));
    body.push(tokensRow(st, draft));
  }
  if (action.type === 'reply_embed') {
    const payload = action.payload ?? (action.payload = emptyEmbedPayload());
    const embed = payload.embeds[0] ?? (payload.embeds[0] = emptyEmbedPayload().embeds[0]);
    body.push(builderInput(st, {
      id: `builder-action-${index}-embed-title`, label: 'Embed title', value: embed.title, max: 256,
      onChange: (value) => { embed.title = value; syncBuilderSave(st); },
    }));
    body.push(builderInput(st, {
      id: `builder-action-${index}-embed-text`, rows: 4, label: 'Embed text', value: embed.description, max: 4096,
      onChange: (value) => { embed.description = value; syncBuilderSave(st); },
    }));
    body.push(h('div', { class: 'embed-field-grid' },
      builderInput(st, {
        id: `builder-action-${index}-embed-color`, label: 'Stripe colour', value: embed.color, max: 7, placeholder: '#8fd14f',
        onChange: (value) => { embed.color = value; syncBuilderSave(st); },
      }),
      builderInput(st, {
        id: `builder-action-${index}-embed-footer`, label: 'Footer', value: embed.footerText, max: 2048,
        onChange: (value) => { embed.footerText = value; syncBuilderSave(st); },
      })));
    body.push(builderInput(st, {
      id: `builder-action-${index}-embed-image`, label: 'Image link', value: embed.image, max: 2048, type: 'url', placeholder: 'https://…',
      onChange: (value) => { embed.image = value; syncBuilderSave(st); },
    }));
  }
  if (action.type === 'send_channel') {
    body.push(fieldRow({
      id: `builder-action-${index}-channel`, label: 'Channel',
      control: channelSelect(ctx, `builder-action-${index}-channel`, action.channelId, (value) => { action.channelId = value; syncBuilderSave(st); }),
    }));
  }
  if (action.type === 'add_role' || action.type === 'remove_role') {
    body.push(fieldRow({
      id: `builder-action-${index}-role`, label: 'Role',
      hint: 'Only roles the bot may hand out are listed.',
      control: roleSelect(ctx, `builder-action-${index}-role`, action.roleId, (value) => { action.roleId = value; syncBuilderSave(st); }),
    }));
    body.push(fieldRow({
      id: `builder-action-${index}-target`, label: 'Give it to',
      control: selectNode({
        id: `builder-action-${index}-target`, value: action.target ?? 'invoker',
        options: [{ value: 'invoker', label: 'The person who ran the command' }, { value: 'arg', label: 'One of this command’s member options' }],
        ariaLabel: `Action ${index + 1} target`,
        onchange: (event) => { action.target = event.target.value; syncBuilderSave(st); repaint(); },
      }),
    }));
    if (action.target === 'arg') {
      const users = draft.args.filter((arg) => arg.type === 'user');
      body.push(fieldRow({
        id: `builder-action-${index}-arg`, label: 'Member option',
        control: users.length > 0
          ? selectNode({
            id: `builder-action-${index}-arg`, value: action.argName,
            options: users.map((arg) => ({ value: arg.name, label: arg.name })),
            placeholder: 'Pick a member option…', ariaLabel: `Action ${index + 1} member option`,
            onchange: (event) => { action.argName = event.target.value; syncBuilderSave(st); },
          })
          : h('p', { class: 'field-hint' }, 'Add a member option above first.'),
      }));
    }
  }
  if (action.type === 'send_webhook') {
    if (!st.webhooksLoaded) queueMicrotask(() => loadWebhooks(ctx, st));
    body.push(fieldRow({
      id: `builder-action-${index}-webhook`, label: 'Webhook',
      control: st.webhooks.length > 0
        ? selectNode({
          id: `builder-action-${index}-webhook`, value: action.webhookId, options: st.webhooks,
          placeholder: 'Pick a webhook…', ariaLabel: `Action ${index + 1} webhook`,
          onchange: (event) => { action.webhookId = event.target.value; syncBuilderSave(st); },
        })
        : h('p', { class: 'field-hint' }, 'No dashboard webhooks yet. Create one in Embed Studio › Webhooks.'),
    }));
  }
  if (action.type === 'publish_announcement') {
    body.push(fieldRow({
      id: `builder-action-${index}-announce`, label: 'Channel',
      control: channelSelect(ctx, `builder-action-${index}-announce`, action.channelId, (value) => { action.channelId = value; syncBuilderSave(st); }),
    }));
    body.push(builderInput(st, {
      id: `builder-action-${index}-title`, label: 'Title', value: action.title, max: 256,
      onChange: (value) => { action.title = value; syncBuilderSave(st); },
    }));
    body.push(builderInput(st, {
      id: `builder-action-${index}-description`, rows: 3, label: 'Announcement text', value: action.description, max: 4096,
      onChange: (value) => { action.description = value; syncBuilderSave(st); },
    }));
    body.push(fieldRow({
      id: `builder-action-${index}-ping`, label: 'Ping role', hint: 'Optional. Shown before the announcement.',
      control: roleSelect(ctx, `builder-action-${index}-ping`, action.pingRoleId, (value) => { action.pingRoleId = value; syncBuilderSave(st); }, 'No ping'),
    }));
  }
  if (action.type === 'create_ticket') {
    body.push(builderInput(st, {
      id: `builder-action-${index}-category`, label: 'Ticket category', value: action.categoryLabel, max: 80,
      hint: 'Must match a ticket category the Tickets page knows about.',
      onChange: (value) => { action.categoryLabel = value; syncBuilderSave(st); },
    }));
  }
  if (action.type === 'trigger_workflow') {
    const workflows = arr(ctx.get('workflows.items')).map((workflow) => trim(workflow?.name)).filter(Boolean);
    body.push(builderInput(st, {
      id: `builder-action-${index}-workflow`, label: 'Workflow name', value: action.workflowName, max: 80,
      hint: workflows.length > 0 ? `Available: ${workflows.slice(0, 8).join(', ')}` : 'The workflow must exist in this server.',
      onChange: (value) => { action.workflowName = value; syncBuilderSave(st); },
    }));
  }
  return h('section', { class: 'studio-panel' },
    h('div', { class: 'studio-panel-head' },
      h('div', null,
        h('p', { class: 'studio-panel-title' }, icon('zap'), `Action ${index + 1}`),
        h('p', { class: 'studio-panel-sub' }, ACTION_TYPES.find(([value]) => value === action.type)?.[1] ?? action.type)),
      h('div', { class: 'embed-pill-actions' },
        button(null, { kind: 'ghost', small: true, icon: 'chevron-up', aria: `Move action ${index + 1} up`, disabled: index === 0, onclick: () => move(-1) }),
        button(null, { kind: 'ghost', small: true, icon: 'chevron-down', aria: `Move action ${index + 1} down`, disabled: index === draft.actions.length - 1, onclick: () => move(1) }),
        button(null, { kind: 'ghost', small: true, icon: 'trash-2', aria: `Remove action ${index + 1}`, onclick: () => { draft.actions.splice(index, 1); repaint(); } }))),
    h('div', { class: 'studio-panel-body' },
      fieldRow({ id: `builder-action-${index}-type`, label: 'What happens', control: type }),
      ...body));
}

function syncBuilderSave(st) {
  const save = document.getElementById('builder-save');
  if (save) save.disabled = st.busy || !builderDirty(st);
}

function builderArgs(ctx, st) {
  const draft = st.draft;
  const rows = draft.args.map((arg, index) => h('section', { class: 'studio-panel' },
    h('div', { class: 'studio-panel-head' },
      h('p', { class: 'studio-panel-title' }, icon('list-music'), `Option ${index + 1}`),
      h('div', { class: 'embed-pill-actions' },
        button(null, { kind: 'ghost', small: true, icon: 'chevron-up', aria: `Move option ${index + 1} up`, disabled: index === 0, onclick: () => { [draft.args[index], draft.args[index - 1]] = [draft.args[index - 1], draft.args[index]]; ctx.refresh(); } }),
        button(null, { kind: 'ghost', small: true, icon: 'chevron-down', aria: `Move option ${index + 1} down`, disabled: index === draft.args.length - 1, onclick: () => { [draft.args[index], draft.args[index + 1]] = [draft.args[index + 1], draft.args[index]]; ctx.refresh(); } }),
        button(null, { kind: 'ghost', small: true, icon: 'trash-2', aria: `Remove option ${index + 1}`, onclick: () => { draft.args.splice(index, 1); ctx.refresh(); } }))),
    h('div', { class: 'studio-panel-body' },
      h('div', { class: 'embed-field-grid' },
        builderInput(st, {
          id: `builder-arg-${index}-name`, label: 'Name', value: arg.name, max: 32, placeholder: 'member',
          onChange: (value) => { arg.name = value.toLowerCase(); syncBuilderSave(st); },
        }),
        fieldRow({
          id: `builder-arg-${index}-type`, label: 'Type',
          control: selectNode({
            id: `builder-arg-${index}-type`, value: arg.type,
            options: ARG_TYPES.map(([value, label]) => ({ value, label })), ariaLabel: `Option ${index + 1} type`,
            onchange: (event) => { arg.type = event.target.value; syncBuilderSave(st); ctx.refresh(); },
          }),
        })),
      builderInput(st, {
        id: `builder-arg-${index}-description`, label: 'Description', value: arg.description, max: 100, placeholder: 'Who to give it to',
        onChange: (value) => { arg.description = value; syncBuilderSave(st); },
      }),
      h('div', { class: 'field field-compact' },
        h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Required')),
        h('div', { class: 'field-control' }, h('input', {
          type: 'checkbox', role: 'switch', class: 'switch', checked: arg.required, 'aria-label': `Option ${index + 1} required`,
          onchange: (event) => { arg.required = event.target.checked; syncBuilderSave(st); },
        }))))));
  return h('div', { class: 'studio-shell' },
    h('p', { class: 'field-hint' }, `Discord shows up to 10 options per command; required ones come first.`),
    rows,
    button('Add option', {
      kind: 'secondary', small: true, icon: 'plus', disabled: draft.args.length >= 10,
      onclick: () => { draft.args.push({ name: '', description: '', type: 'text', required: false }); ctx.refresh(); },
    }));
}

function builderPreview(ctx, draft) {
  const args = draft.args.filter((arg) => arg.name);
  const conditional = [];
  if (draft.ephemeral) conditional.push('Ephemeral reply');
  if (draft.restrictions.cooldownSec > 0) conditional.push(`${draft.restrictions.cooldownSec}s cooldown`);
  if (draft.restrictions.requiredRoles.length > 0) conditional.push(`${plural(draft.restrictions.requiredRoles.length, 'role')} allowed`);
  if (draft.schedule.enabled) conditional.push(`Every ${draft.schedule.intervalMinutes} min`);
  const card = h('article', { class: 'dc-msg' },
    h('p', { class: 'dc-where' }, icon('code', 'icon icon-xs'), 'Slash command preview'),
    h('div', { class: 'dc-row' },
      h('img', { class: 'dc-avatar', src: ctx.bot.avatar, alt: '' }),
      h('div', { class: 'dc-body' },
        h('p', { class: 'dc-head' }, h('span', { class: 'dc-name' }, ctx.bot.name), h('span', { class: 'dc-tag' }, 'APP')),
        h('div', { class: 'dc-content' },
          h('span', { class: 'dc-mention mono' }, `/${draft.name || 'command'}`),
          draft.description.trim() ? ` ${draft.description}` : ''),
        args.length > 0 && h('div', { class: 'dc-select-menu' }, args.map((arg) => h('div', { class: 'dc-select-opt' },
          h('div', { class: 'dc-select-opt-text' },
            h('p', { class: 'dc-select-opt-label' }, `${arg.name}${arg.required ? ' *' : ''}`),
            h('p', { class: 'dc-select-opt-desc' }, `${arg.description || 'No description'} · ${ARG_TYPES.find(([value]) => value === arg.type)?.[1] ?? arg.type}`))))),
        conditional.length > 0 && h('p', { class: 'dc-footnote' }, conditional.join(' · ')))));
  const silence = [];
  if (!draft.name) silence.push('Name the command to see it here.');
  return h('section', { class: 'studio-panel' },
    h('div', { class: 'studio-panel-head' },
      h('div', null,
        h('p', { class: 'studio-panel-title' }, icon('eye'), 'In Discord'),
        h('p', { class: 'studio-panel-sub' }, 'How the command list shows it'))),
    h('div', { class: 'studio-panel-body' },
      discord(card),
      silence.map((line) => h('p', { class: 'field-hint' }, line)),
      h('p', { class: 'field-hint' }, 'Slash commands only work inside this server. The bot re-registers them when the command is saved.')));
}

async function saveBuilder(ctx, st) {
  if (!st.draft || st.busy) return;
  const problems = validateBuilder(st.draft);
  if (problems.length > 0) {
    ctx.toast(problems[0], 'error');
    return;
  }
  st.busy = true;
  ctx.refresh();
  try {
    const body = { ...st.draft, schedule: st.draft.schedule.enabled ? st.draft.schedule : null };
    const res = st.id
      ? await ctx.put(`/custom-commands-v2/${encodeURIComponent(st.id)}`, body)
      : await ctx.post('/custom-commands-v2', body);
    if (Array.isArray(res?.commands)) st.commands = res.commands.map(normalizeCommand);
    const saved = normalizeCommand(res?.command ?? body);
    if (res?.command) {
      st.draft = saved;
      st.id = saved.id;
      const index = st.commands.findIndex((entry) => entry.id === saved.id);
      if (index >= 0) st.commands[index] = saved;
      else st.commands.push(saved);
    }
    st.savedSignature = JSON.stringify(st.draft);
    ctx.toast(`Saved /${st.draft.name}.`, 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

async function deleteBuilder(ctx, st) {
  if (!st.id || st.busy) return;
  if (!confirm(`Delete /${st.draft?.name}? Members lose the command right away.`)) return;
  st.busy = true;
  ctx.refresh();
  try {
    const res = await ctx.del(`/custom-commands-v2/${encodeURIComponent(st.id)}`);
    st.commands = Array.isArray(res?.commands) ? res.commands.map(normalizeCommand) : st.commands.filter((entry) => entry.id !== st.id);
    st.id = null;
    st.draft = null;
    st.savedSignature = '';
    ctx.toast('Command deleted.', 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

export const commandBuilderPage = {
  key: 'commandbuilder',
  module: null,
  label: 'Command Builder',
  icon: 'code',
  group: 'Tools',
  intro: 'Build custom slash commands without code: typed options, a chain of safe actions, restrictions and a live preview.',

  render(ctx) {
    const st = builderState(ctx);
    if (!st.loaded && !st.loading && !st.error) queueMicrotask(() => loadBuilder(ctx, st));
    const draft = st.draft;
    const problems = draft ? validateBuilder(draft) : [];
    const query = st.query.trim().toLowerCase();
    const visible = st.commands.filter((entry) => !query || `${entry.name} ${entry.description}`.toLowerCase().includes(query));

    const list = h('section', { class: 'studio-panel' },
      h('div', { class: 'studio-panel-head' },
        h('div', null,
          h('p', { class: 'studio-panel-title' }, icon('code'), 'Custom commands'),
          h('p', { class: 'studio-panel-sub' }, plural(st.commands.length, 'command'))),
        button(null, { kind: 'primary', small: true, icon: 'plus', aria: 'New command', disabled: st.busy, onclick: () => { openBuilder(st, null); ctx.refresh(); } })),
      h('div', { class: 'studio-panel-body' },
        h('input', {
          class: 'input', type: 'search', id: 'builder-search', placeholder: 'Search commands', value: st.query,
          oninput: (event) => { st.query = event.target.value; ctx.refresh({ focus: 'builder-search' }); },
        }),
        h('ul', { class: 'bot-embed-list' }, visible.map((entry) => h('li', null, h('button', {
          type: 'button',
          class: `bot-embed-item${entry.id === st.id && st.draft ? ' is-active' : ''}${entry.enabled ? '' : ' is-off'}`,
          onclick: () => { openBuilder(st, entry); ctx.refresh(); },
        },
        icon('code', 'icon icon-xs'),
        h('span', { class: 'bot-embed-item-name mono' }, `/${entry.name}`),
        h('span', { class: 'bot-embed-item-state' }, entry.enabled ? `${entry.actions.length} act` : 'Off'))))),
        visible.length === 0 && h('p', { class: 'empty' }, st.loaded ? 'No custom commands yet. Create one to start.' : 'Loading…')));

    const editor = draft
      ? h('div', { class: 'studio-shell' },
        h('section', { class: 'studio-panel' },
          h('div', { class: 'studio-panel-head' },
            h('div', null,
              h('p', { class: 'studio-panel-title' }, icon('terminal'), st.id ? `Edit /${draft.name || 'command'}` : 'New command'),
              h('p', { class: 'studio-panel-sub' }, `${plural(problems.length, 'thing')} to fix`)),
            h('div', { class: 'action-row' },
              st.id && button('Delete', { kind: 'ghost', small: true, icon: 'trash-2', disabled: st.busy, onclick: () => deleteBuilder(ctx, st) }),
              button('Save command', { id: 'builder-save', kind: 'primary', small: true, icon: 'check', disabled: st.busy || !builderDirty(st) || problems.length > 0, onclick: () => saveBuilder(ctx, st) }))),
          h('div', { class: 'studio-panel-body' },
            h('div', { class: 'embed-field-grid' },
              builderInput(st, {
                id: 'builder-name', label: 'Name', value: draft.name, max: 32, placeholder: 'hello',
                hint: '1–32 lowercase letters, numbers, hyphens or underscores.',
                onChange: (value) => { draft.name = value.toLowerCase(); syncBuilderSave(st); },
              }),
              builderInput(st, {
                id: 'builder-description', label: 'Description', value: draft.description, max: 100, placeholder: 'Say hello to the server',
                onChange: (value) => { draft.description = value; syncBuilderSave(st); },
              })),
            h('div', { class: 'action-row' },
              h('label', { class: 'check' },
                h('input', {
                  type: 'checkbox', role: 'switch', class: 'switch', checked: draft.enabled,
                  onchange: (event) => { draft.enabled = event.target.checked; syncBuilderSave(st); },
                }), h('span', null, 'Enabled')),
              h('label', { class: 'check' },
                h('input', {
                  type: 'checkbox', role: 'switch', class: 'switch', checked: draft.ephemeral,
                  onchange: (event) => { draft.ephemeral = event.target.checked; syncBuilderSave(st); },
                }), h('span', null, 'Reply privately'))))),
        group('Options', 'Typed arguments members fill in. Discord shows required options first.',
          builderArgs(ctx, st)),
        group('Actions', 'Runs in order when the command is used. Every action is a safe, built-in step.',
          draft.actions.map((action, index) => actionEditor(ctx, st, action, index)),
          button('Add action', {
            kind: 'secondary', small: true, icon: 'plus', disabled: draft.actions.length >= 10,
            onclick: () => { draft.actions.push({ type: 'reply_text', content: '' }); ctx.refresh(); },
          })),
        h('section', { class: 'studio-panel' },
          h('div', { class: 'studio-panel-head' }, h('p', { class: 'studio-panel-title' }, icon('lock'), 'Who may use it')),
          h('div', { class: 'studio-panel-body' },
            fieldRow({ id: 'builder-cooldown', label: 'Cooldown', hint: 'Seconds per member between uses. 0 turns it off.', control: h('div', { class: 'with-unit' },
              h('input', {
                type: 'number', class: 'input input-number mono', id: 'builder-cooldown', min: 0, max: 86_400, step: 1, value: draft.restrictions.cooldownSec,
                oninput: (event) => { if (!Number.isNaN(event.target.valueAsNumber)) { draft.restrictions.cooldownSec = event.target.valueAsNumber; syncBuilderSave(st); } },
              }), h('span', { class: 'unit' }, 'seconds')) }),
            idChips({
              id: 'builder-required-roles', label: 'Required roles', hint: 'Managers always may use it.', values: draft.restrictions.requiredRoles,
              options: roleOptions(ctx.data, { assignable: true }), placeholder: 'Add a role…',
              onChange: (values) => { draft.restrictions.requiredRoles = values; ctx.refresh(); },
            }),
            idChips({
              id: 'builder-allowed', label: 'Only in these channels', hint: 'Empty means every channel.', values: draft.restrictions.allowedChannels,
              options: channelOptions(ctx.data, ['text', 'announcement', 'forum']), placeholder: 'Add a channel…',
              onChange: (values) => { draft.restrictions.allowedChannels = values; ctx.refresh(); },
            }),
            idChips({
              id: 'builder-blocked', label: 'Never in these channels', values: draft.restrictions.blockedChannels,
              options: channelOptions(ctx.data, ['text', 'announcement', 'forum']), placeholder: 'Add a channel…',
              onChange: (values) => { draft.restrictions.blockedChannels = values; ctx.refresh(); },
            })),
          h('div', { class: 'studio-panel-body' },
            h('div', { class: 'field' },
              h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Run on a schedule'),
                h('p', { class: 'field-hint' }, 'Repeats the actions in a channel without anyone typing the command.')),
              h('div', { class: 'field-control' }, h('input', {
                type: 'checkbox', role: 'switch', class: 'switch', checked: draft.schedule.enabled,
                onchange: (event) => { draft.schedule.enabled = event.target.checked; syncBuilderSave(st); ctx.refresh(); },
              }))),
            draft.schedule.enabled && h('div', { class: 'embed-field-grid' },
              fieldRow({
                id: 'builder-interval', label: 'Every', hint: '5 to 10,080 minutes.', control: h('div', { class: 'with-unit' },
                  h('input', {
                    type: 'number', class: 'input input-number mono', id: 'builder-interval', min: 5, max: 10_080, step: 1, value: draft.schedule.intervalMinutes,
                    oninput: (event) => { if (!Number.isNaN(event.target.valueAsNumber)) { draft.schedule.intervalMinutes = event.target.valueAsNumber; syncBuilderSave(st); } },
                  }), h('span', { class: 'unit' }, 'minutes')) }),
              fieldRow({
                id: 'builder-schedule-channel', label: 'Post in',
                control: channelSelect(ctx, 'builder-schedule-channel', draft.schedule.channelId, (value) => { draft.schedule.channelId = value; syncBuilderSave(st); }),
              })))),
        problems.length > 0 && alert('warn', 'triangle-alert',
          h('p', null, 'Before this command can be saved:'),
          h('ul', { class: 'audit-diffs' }, problems.slice(0, 6).map((problem) => h('li', { class: 'audit-diff' }, problem)))),
        h('div', { class: 'action-row' },
          button('Save command', { kind: 'primary', icon: 'check', disabled: st.busy || !builderDirty(st) || problems.length > 0, onclick: () => saveBuilder(ctx, st) }),
          h('p', { class: 'field-hint' }, 'Saving registers the slash command in this server right away.')))
      : h('p', { class: 'empty' }, 'Pick a command on the left, or create a new one.');

    return h('div', { class: 'studio-shell' },
      st.error && alert('error', 'triangle-alert', st.error, ' ',
        button('Try again', { kind: 'ghost', small: true, onclick: () => { st.error = null; loadBuilder(ctx, st); } })),
      h('div', { class: 'studio-toolbar' },
        h('div', { class: 'studio-toolbar-start' },
          h('span', { class: 'studio-toolbar-title' }, icon('code'), 'Command Builder'),
          h('span', { class: 'field-hint' }, plural(st.commands.length, 'custom command'))),
        h('div', { class: 'studio-toolbar-end' },
          button('New command', { kind: 'primary', small: true, icon: 'plus', disabled: st.busy, onclick: () => { openBuilder(st, null); ctx.refresh(); } }))),
      h('div', { class: 'bot-embed-layout' },
        h('div', null, list),
        h('div', null, h('div', { class: 'studio-split' },
          h('div', { class: 'studio-pane' }, editor),
          draft && h('div', { class: 'studio-pane is-preview' }, builderPreview(ctx, draft))))));
  },
};
