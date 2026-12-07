// Owner-only Self-Hosting Control Center: System Overview, Redacted Logs, Runtime Config (Visual+YAML),
// Maintenance & Restart, Migrations, and 10-Scope Backups & Migration Wizard.
import { ago, alert, button, duration, group, h, icon, number } from '/ui.js';

function getState(ctx) {
  return (ctx.ui.controlCenter ??= {
    loaded: false,
    loading: false,
    tab: 'overview',
    overview: null,
    maintenance: null,
    updater: null,
    migrations: null,
    logs: [],
    logLevel: 'all',
    logSearch: '',
    config: null,
    yaml: '',
    backups: [],
    scopes: [],
    scopeLabels: {},
    selectedScopes: new Set(),
    backupLabel: '',
    schedule: null,
    busy: false,
    error: null,
  });
}

function fmtBytes(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return 'Unavailable';
  const v = Number(n);
  if (v < 1024) return `${v} B`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}

async function loadAll(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  try {
    const [ov, lg, cfg, bk] = await Promise.all([
      ctx.api('/control/overview'),
      ctx.api(`/control/logs?level=${encodeURIComponent(st.logLevel)}&search=${encodeURIComponent(st.logSearch)}`),
      ctx.api('/control/config'),
      ctx.api('/control/backups'),
    ]);
    st.overview = ov?.overview ?? null;
    st.maintenance = ov?.maintenance ?? null;
    st.updater = ov?.updater ?? null;
    st.migrations = ov?.migrations ?? null;
    st.logs = Array.isArray(lg?.logs) ? lg.logs : [];
    st.config = cfg?.config ?? null;
    st.yaml = cfg?.yaml ?? '';
    st.backups = Array.isArray(bk?.backups) ? bk.backups : [];
    st.scopes = Array.isArray(bk?.scopes) ? bk.scopes : [];
    st.scopeLabels = bk?.scopeLabels ?? {};
    st.schedule = bk?.schedule ?? null;
    if (!st.selectedScopes.size && st.scopes.length) st.scopes.forEach((s) => st.selectedScopes.add(s));
    st.loaded = true;
  } catch (err) {
    st.error = err.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

const metric = (label, value) => h('div', { class: 'v15-metric' },
  h('p', { class: 'v15-metric-label' }, label),
  h('p', { class: 'v15-metric-val' }, value ?? 'Unavailable'),
);

export const CONTROL_CENTER_PAGE = {
  key: 'control',
  label: 'Control Center',
  icon: 'terminal',
  ownerOnly: true,
  intro: 'Owner-only self-hosting control center: live host metrics, redacted logs, runtime config, maintenance mode, migrations, and 10-scope backups.',
  render(ctx) {
    const st = getState(ctx);
    if (!st.loaded && !st.loading) loadAll(ctx, st);
    const ov = st.overview || {};

    const createNewBackup = async () => {
      st.busy = true;
      ctx.refresh();
      try {
        const res = await ctx.api('/control/backups', {
          method: 'POST',
          body: { scopes: [...st.selectedScopes], label: st.backupLabel.trim() || 'Manual backup' },
        });
        st.backups = res?.backups ?? st.backups;
        st.backupLabel = '';
        ctx.toast('Backup archive created.', 'success');
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    const restoreOne = async (id) => {
      st.busy = true;
      ctx.refresh();
      try {
        await ctx.api(`/control/backups/${encodeURIComponent(id)}/restore`, { method: 'POST', body: { mode: 'merge' } });
        ctx.toast('Backup restored (pre-restore safety snapshot saved automatically).', 'success');
        st.loaded = false;
        await loadAll(ctx, st);
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    const toggleMaintenance = async (enabled) => {
      st.busy = true;
      ctx.refresh();
      try {
        const res = await ctx.api('/control/maintenance', {
          method: 'POST',
          body: { enabled, message: st.maintenance?.message || 'Maintenance is in progress.' },
        });
        st.maintenance = res?.maintenance ?? st.maintenance;
        ctx.toast(`Maintenance mode ${enabled ? 'enabled' : 'disabled'}.`, 'success');
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    return h('div', { class: 'v15-shell' },
      st.error && alert('error', 'triangle-alert', st.error),
      h('div', { class: 'v15-tabs', role: 'tablist' },
        [
          ['overview', 'System Overview', 'activity'],
          ['logs', 'Live Logs', 'scroll-text'],
          ['config', 'Runtime Config', 'settings'],
          ['ops', 'Maintenance & Updates', 'power'],
          ['backups', 'Backups & Migration', 'download'],
        ].map(([id, label, ic]) => h('button', {
          type: 'button',
          class: `v15-tab${st.tab === id ? ' active' : ''}`,
          onclick: () => { st.tab = id; ctx.refresh(); },
        }, icon(ic), label)),
      ),
      st.tab === 'overview' && h('div', { class: 'v15-shell' },
        h('div', { class: 'v15-metrics' },
          metric('Node.js', ov.runtime?.node || 'Unavailable'),
          metric('OS', ov.os ? `${ov.os.platform} (${ov.os.arch})` : 'Unavailable'),
          metric('Process RSS', fmtBytes(ov.memory?.rss)),
          metric('Heap Used', fmtBytes(ov.memory?.heapUsed)),
          metric('Database Size', fmtBytes(ov.database?.sizeBytes)),
          metric('Disk Free', fmtBytes(ov.disk?.freeBytes)),
          metric('Servers', ov.discord ? number(ov.discord.guilds) : 'Unavailable'),
          metric('Gateway Ping', ov.discord?.ping >= 0 ? `${ov.discord.ping} ms` : 'Unavailable'),
          metric('Process Uptime', ov.runtime?.uptimeSec != null ? duration(ov.runtime.uptimeSec * 1000) : 'Unavailable'),
          metric('Schema Version', st.migrations ? `v${st.migrations.currentVersion} / v${st.migrations.latestVersion}` : 'Unavailable'),
        ),
        h('div', { class: 'v15-row' },
          button('Refresh metrics', { kind: 'secondary', small: true, icon: 'refresh-cw', onclick: () => { st.loaded = false; loadAll(ctx, st); } }),
        ),
      ),
      st.tab === 'logs' && h('div', { class: 'v15-card' },
        h('div', { class: 'v15-toolbar' },
          h('div', { class: 'v15-row' },
            ['all', 'error', 'warn', 'info'].map((lvl) => button(lvl.toUpperCase(), {
              kind: st.logLevel === lvl ? 'primary' : 'ghost',
              small: true,
              onclick: () => { st.logLevel = lvl; st.loaded = false; loadAll(ctx, st); },
            })),
            h('input', { class: 'input', placeholder: 'Search logs…', value: st.logSearch, oninput: (ev) => { st.logSearch = ev.target.value; } }),
            button('Search', { kind: 'secondary', small: true, icon: 'search', onclick: () => { st.loaded = false; loadAll(ctx, st); } }),
          ),
          h('div', { class: 'v15-row' },
            h('a', { class: 'btn btn-ghost btn-small', href: '/api/control/logs/export', download: 'melon-logs.txt' }, icon('download'), 'Download'),
            button('Clear', { kind: 'ghost', small: true, icon: 'trash-2', onclick: async () => { await ctx.api('/control/logs/clear', { method: 'POST' }); st.logs = []; ctx.refresh(); } }),
          ),
        ),
        h('p', { class: 'v15-meta' }, 'All sensitive tokens, secrets, and authorization headers are automatically redacted before storage.'),
        h('div', { class: 'v15-log-box' },
          st.logs.length === 0
            ? h('p', { class: 'empty' }, 'No logs match the current filter.')
            : st.logs.map((entry) => h('div', { class: 'v15-log-line' },
              h('span', { class: `badge${entry.level === 'error' ? ' badge-error' : entry.level === 'warn' ? ' badge-warning' : ''}` }, (entry.level || 'info').toUpperCase()),
              h('span', { class: 'muted' }, entry.ts ? ago(entry.ts) : ''),
              h('span', null, entry.message || ''),
            )),
        ),
      ),
      st.tab === 'config' && h('div', { class: 'v15-card' },
        h('h3', { class: 'v15-card-title' }, icon('settings'), 'Runtime YAML Configuration'),
        h('p', { class: 'v15-meta' }, 'Immediate settings apply live; restart-required and external (.env) keys are clearly marked.'),
        h('textarea', { class: 'input mono', rows: 14, value: st.yaml, oninput: (ev) => { st.yaml = ev.target.value; } }),
        h('div', { class: 'v15-row' },
          button('Apply YAML config', {
            kind: 'primary', small: true, icon: 'check', disabled: st.busy,
            onclick: async () => {
              st.busy = true;
              ctx.refresh();
              try {
                const res = await ctx.api('/control/config/yaml', { method: 'POST', body: { yaml: st.yaml, apply: true } });
                st.yaml = res?.yaml ?? st.yaml;
                ctx.toast('Runtime config saved.', 'success');
              } catch (err) {
                ctx.toast(err.message, 'error');
              } finally {
                st.busy = false;
                ctx.refresh();
              }
            },
          }),
        ),
      ),
      st.tab === 'ops' && h('div', { class: 'v15-shell' },
        group('Maintenance mode', 'Shows a clean maintenance notice to non-owner visitors while keeping owner access active.',
          h('div', { class: 'field field-stacked' },
            h('label', { class: 'field-label' }, 'Maintenance message'),
            h('input', {
              class: 'input',
              value: st.maintenance?.message || '',
              oninput: (ev) => { st.maintenance = { ...(st.maintenance || {}), message: ev.target.value }; },
            }),
          ),
          h('div', { class: 'v15-row' },
            button(st.maintenance?.enabled ? 'Disable maintenance mode' : 'Enable maintenance mode', {
              kind: st.maintenance?.enabled ? 'secondary' : 'primary',
              small: true,
              icon: 'power',
              disabled: st.busy,
              onclick: () => toggleMaintenance(!st.maintenance?.enabled),
            }),
            button('Safe supervised restart', {
              kind: 'ghost',
              small: true,
              icon: 'refresh-cw',
              disabled: st.busy,
              onclick: async () => {
                try {
                  const res = await ctx.api('/control/restart', { method: 'POST' });
                  ctx.toast(res?.message || 'Restart triggered.', 'info');
                } catch (err) {
                  ctx.toast(err.message, 'error');
                }
              },
            }),
          ),
        ),
      ),
      st.tab === 'backups' && h('div', { class: 'v15-shell' },
        group('Create 10-scope backup', 'Select which data scopes to include in the compressed, checksum-verified archive. Environment secrets are never exported.',
          h('div', { class: 'v15-chips' },
            st.scopes.map((sc) => h('button', {
              type: 'button',
              class: 'v15-chip',
              onclick: () => {
                if (st.selectedScopes.has(sc)) st.selectedScopes.delete(sc);
                else st.selectedScopes.add(sc);
                ctx.refresh();
              },
            }, st.selectedScopes.has(sc) ? icon('check') : icon('plus'), st.scopeLabels[sc] || sc)),
          ),
          h('div', { class: 'v15-row' },
            h('input', { class: 'input', placeholder: 'Backup label…', value: st.backupLabel, oninput: (ev) => { st.backupLabel = ev.target.value; } }),
            button('Create backup', { kind: 'primary', small: true, icon: 'download', disabled: st.busy || !st.selectedScopes.size, onclick: createNewBackup }),
          ),
        ),
        group(`Stored backups (${st.backups.length})`, 'Restoring always creates an automatic pre-restore safety snapshot first.',
          st.backups.length === 0
            ? h('p', { class: 'empty' }, 'No backup archives yet.')
            : h('div', { class: 'v15-list' },
              st.backups.map((b) => h('div', { class: 'v15-card' },
                h('div', { class: 'v15-card-head' },
                  h('div', null,
                    h('strong', null, b.label || b.id),
                    h('p', { class: 'v15-meta' }, `${fmtBytes(b.sizeBytes)} · ${(b.scopes || []).length} scope(s) · ${b.createdAt ? ago(b.createdAt) : ''}`),
                  ),
                  h('div', { class: 'v15-row' },
                    h('a', { class: 'btn btn-ghost btn-small', href: `/api/control/backups/${encodeURIComponent(b.id)}/download` }, icon('download'), 'Download'),
                    button('Restore', { kind: 'secondary', small: true, icon: 'rotate-ccw', disabled: st.busy, onclick: () => restoreOne(b.id) }),
                    button(null, {
                      kind: 'ghost', small: true, icon: 'trash-2', aria: 'Delete backup', disabled: st.busy,
                      onclick: async () => {
                        const res = await ctx.api(`/control/backups/${encodeURIComponent(b.id)}`, { method: 'DELETE' });
                        st.backups = res?.backups ?? [];
                        ctx.refresh();
                      },
                    }),
                  ),
                ),
              )),
            ),
        ),
      ),
    );
  },
};
