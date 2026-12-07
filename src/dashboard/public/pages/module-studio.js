// Module Studio (modular resource controls & per-command overrides) + Visual Custom Command Builder v2.
import { alert, button, channelOptions, group, h, icon, roleOptions } from '/ui.js';

function getModState(ctx) {
  return (ctx.ui.modStudio ??= {
    loaded: false,
    loading: false,
    tab: 'modules',
    category: 'all',
    search: '',
    modules: [],
    commands: [],
    health: {},
    tasks: [],
    pendingConfirm: null,
    selectedCmd: null,
    busy: false,
    error: null,
  });
}

async function loadModStudio(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  try {
    const res = await ctx.fetch('/modules/studio');
    st.modules = Array.isArray(res?.modules) ? res.modules : [];
    st.commands = Array.isArray(res?.commands) ? res.commands : [];
    st.health = res?.health ?? {};
    st.tasks = Array.isArray(res?.tasks) ? res.tasks : [];
    st.loaded = true;
  } catch (err) {
    st.error = err.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

export const moduleStudioPage = {
  key: 'modulestudio',
  label: 'Module Studio',
  icon: 'sliders-horizontal',
  group: 'Server',
  intro: 'Enable or disable entire systems to control features and background resource usage, and configure individual commands.',
  render(ctx) {
    const st = getModState(ctx);
    if (!st.loaded && !st.loading) loadModStudio(ctx, st);

    const toggleModule = async (mod, nextEnabled, confirm = false) => {
      if (st.busy) return;
      st.busy = true;
      ctx.refresh();
      try {
        const res = await ctx.post(`/modules/studio/${encodeURIComponent(mod.id)}/toggle`, { enabled: nextEnabled, confirm });
        if (res?.needsConfirm) {
          st.pendingConfirm = { mod, nextEnabled, impact: res.impact };
        } else {
          st.pendingConfirm = null;
          st.modules = res?.modules ?? st.modules;
          ctx.toast(`${mod.label} ${nextEnabled ? 'enabled' : 'disabled'}.`, 'success');
        }
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    const saveCmd = async (cmd) => {
      st.busy = true;
      ctx.refresh();
      try {
        await ctx.request(`/modules/commands/${encodeURIComponent(cmd.name)}`, { method: 'PUT', body: cmd });
        ctx.toast(`Saved /${cmd.name}.`, 'success');
        st.loaded = false;
        await loadModStudio(ctx, st);
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    const categories = ['all', ...new Set(st.modules.map((m) => m.category || 'general'))];
    const q = st.search.trim().toLowerCase();
    const visibleMods = st.modules.filter((m) => {
      if (st.category !== 'all' && (m.category || 'general') !== st.category) return false;
      if (!q) return true;
      return `${m.id} ${m.label} ${m.description || ''}`.toLowerCase().includes(q);
    });

    return h('div', { class: 'v15-shell' },
      st.error && alert('error', 'triangle-alert', st.error),
      st.pendingConfirm && alert('warn', 'triangle-alert',
        `Disabling ${st.pendingConfirm.mod.label} affects dependent modules: ${(st.pendingConfirm.impact?.dependents || []).join(', ')}. `,
      ),
      st.pendingConfirm && h('div', { class: 'v15-row' },
        button('Disable anyway', { kind: 'primary', small: true, onclick: () => toggleModule(st.pendingConfirm.mod, false, true) }),
        button('Cancel', { kind: 'ghost', small: true, onclick: () => { st.pendingConfirm = null; ctx.refresh(); } }),
      ),
      h('div', { class: 'v15-tabs', role: 'tablist' },
        h('button', { type: 'button', class: `v15-tab${st.tab === 'modules' ? ' active' : ''}`, onclick: () => { st.tab = 'modules'; ctx.refresh(); } }, icon('sliders-horizontal'), `Modules (${st.modules.length})`),
        h('button', { type: 'button', class: `v15-tab${st.tab === 'commands' ? ' active' : ''}`, onclick: () => { st.tab = 'commands'; ctx.refresh(); } }, icon('terminal'), `Commands (${st.commands.length})`),
      ),
      st.tab === 'modules' && h('div', { class: 'v15-shell' },
        h('div', { class: 'v15-toolbar' },
          h('div', { class: 'v15-row' },
            h('input', { class: 'input', placeholder: 'Filter modules…', value: st.search, oninput: (ev) => { st.search = ev.target.value; ctx.refresh(); } }),
            h('select', { class: 'input', value: st.category, onchange: (ev) => { st.category = ev.target.value; ctx.refresh(); } },
              categories.map((c) => h('option', { value: c, selected: c === st.category }, c === 'all' ? 'All categories' : c)),
            ),
          ),
          h('div', { class: 'v15-row' },
            button('Restore defaults', {
              kind: 'ghost', small: true, icon: 'rotate-ccw', disabled: ctx.readOnly || st.busy,
              onclick: async () => {
                await ctx.post('/modules/reset', {});
                st.loaded = false;
                await loadModStudio(ctx, st);
                ctx.toast('Restored module defaults.', 'success');
              },
            }),
          ),
        ),
        h('div', { class: 'v15-grid' },
          visibleMods.map((mod) => {
            const hlth = st.health[mod.id] || {};
            return h('div', { class: 'v15-card' },
              h('div', { class: 'v15-card-head' },
                h('div', null,
                  h('h3', { class: 'v15-card-title' }, mod.label || mod.id, mod.protected && h('span', { class: 'badge' }, icon('lock'), ' Core')),
                  h('p', { class: 'v15-meta' }, mod.description || ''),
                ),
                h('input', {
                  type: 'checkbox',
                  role: 'switch',
                  class: 'switch',
                  checked: Boolean(mod.enabled),
                  disabled: Boolean(mod.protected) || ctx.readOnly || st.busy,
                  onchange: (ev) => toggleModule(mod, ev.target.checked),
                }),
              ),
              h('div', { class: 'v15-row' },
                h('span', { class: 'badge' }, mod.category || 'general'),
                mod.hasBackgroundTasks && h('span', { class: 'badge' }, 'Background task'),
                Number(hlth.errors) > 0 && h('span', { class: 'badge badge-error' }, `${hlth.errors} err`),
                Number(hlth.runs) > 0 && h('span', { class: 'v15-meta' }, `${hlth.runs} runs`),
              ),
              mod.dependencies?.length > 0 && h('p', { class: 'v15-meta' }, `Requires: ${mod.dependencies.join(', ')}`),
            );
          }),
        ),
      ),
      st.tab === 'commands' && h('div', { class: 'v15-split' },
        h('div', { class: 'v15-card' },
          h('h3', { class: 'v15-card-title' }, icon('terminal'), 'Slash commands'),
          h('div', { class: 'v15-list' },
            st.commands.map((cmd) => h('button', {
              type: 'button',
              class: `v15-item-btn${st.selectedCmd?.name === cmd.name ? ' active' : ''}`,
              onclick: () => { st.selectedCmd = { ...cmd }; ctx.refresh(); },
            }, h('span', { class: 'mono' }, `/${cmd.name}`), h('span', { class: `badge${cmd.enabled === false ? ' badge-error' : ' badge-success'}` }, cmd.enabled === false ? 'Off' : 'On'))),
          ),
        ),
        st.selectedCmd && h('div', { class: 'v15-card' },
          h('h3', { class: 'v15-card-title' }, `/${st.selectedCmd.name}`),
          h('label', { class: 'v15-row' },
            h('input', { type: 'checkbox', checked: st.selectedCmd.enabled !== false, disabled: ctx.readOnly, onchange: (ev) => { st.selectedCmd.enabled = ev.target.checked; } }),
            h('span', null, 'Command enabled'),
          ),
          h('div', { class: 'studio-setting-grid' },
            h('div', { class: 'field field-stacked' },
              h('label', { class: 'field-label' }, 'Custom alias / display name'),
              h('input', { class: 'input', value: st.selectedCmd.rename || '', disabled: ctx.readOnly, oninput: (ev) => { st.selectedCmd.rename = ev.target.value; } }),
            ),
            h('div', { class: 'field field-stacked' },
              h('label', { class: 'field-label' }, 'User cooldown (seconds)'),
              h('input', { class: 'input', type: 'number', min: 0, max: 86400, value: String(st.selectedCmd.userCooldownSec ?? 0), disabled: ctx.readOnly, oninput: (ev) => { st.selectedCmd.userCooldownSec = Number(ev.target.value) || 0; } }),
            ),
          ),
          h('div', { class: 'field field-stacked' },
            h('label', { class: 'field-label' }, 'Custom description'),
            h('input', { class: 'input', value: st.selectedCmd.description || '', disabled: ctx.readOnly, oninput: (ev) => { st.selectedCmd.description = ev.target.value; } }),
          ),
          h('div', { class: 'v15-row' },
            button('Save command', { kind: 'primary', small: true, icon: 'check', disabled: ctx.readOnly || st.busy, onclick: () => saveCmd(st.selectedCmd) }),
          ),
        ),
      ),
    );
  },
};

function getBuilderState(ctx) {
  return (ctx.ui.cmdBuilder ??= {
    loaded: false,
    loading: false,
    commands: [],
    editing: null,
    busy: false,
    error: null,
  });
}

function blankCommand() {
  return {
    id: null,
    name: '',
    description: 'Custom server command',
    enabled: true,
    ephemeral: false,
    cooldownSec: 5,
    args: [],
    actions: [{ type: 'reply', text: 'Hello {user}!' }],
  };
}

async function loadBuilder(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  try {
    const res = await ctx.fetch('/custom-commands-v2');
    st.commands = Array.isArray(res?.commands) ? res.commands : [];
    st.loaded = true;
  } catch (err) {
    st.error = err.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

export const commandBuilderPage = {
  key: 'commandbuilder',
  label: 'Command Builder',
  icon: 'code',
  group: 'Tools',
  intro: 'Build custom slash commands with typed arguments and validated actions — no code required.',
  render(ctx) {
    const st = getBuilderState(ctx);
    if (!st.loaded && !st.loading) loadBuilder(ctx, st);
    const ed = st.editing;
    const channels = channelOptions(ctx.data, ['text', 'announcement']);
    const roles = roleOptions(ctx.data, { assignable: true });

    const save = async () => {
      if (!ed || st.busy) return;
      st.busy = true;
      ctx.refresh();
      try {
        const path = ed.id ? `/custom-commands-v2/${encodeURIComponent(ed.id)}` : '/custom-commands-v2';
        const res = await ctx.request(path, { method: ed.id ? 'PUT' : 'POST', body: ed });
        st.commands = res?.commands ?? st.commands;
        st.editing = res?.command ? structuredClone(res.command) : null;
        ctx.toast(`Saved /${ed.name}.`, 'success');
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    const remove = async (id) => {
      st.busy = true;
      ctx.refresh();
      try {
        const res = await ctx.request(`/custom-commands-v2/${encodeURIComponent(id)}`, { method: 'DELETE' });
        st.commands = res?.commands ?? [];
        if (st.editing?.id === id) st.editing = null;
        ctx.toast('Command deleted.', 'success');
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    return h('div', { class: 'v15-shell' },
      st.error && alert('error', 'triangle-alert', st.error),
      h('div', { class: 'v15-toolbar' },
        h('span', { class: 'v15-meta' }, `${st.commands.length} custom command(s) configured`),
        button('New slash command', { kind: 'primary', small: true, icon: 'plus', disabled: ctx.readOnly, onclick: () => { st.editing = blankCommand(); ctx.refresh(); } }),
      ),
      h('div', { class: 'v15-split' },
        h('div', { class: 'v15-card' },
          h('h3', { class: 'v15-card-title' }, icon('code'), 'Commands'),
          st.commands.length === 0
            ? h('p', { class: 'empty' }, 'No visual commands yet.')
            : h('div', { class: 'v15-list' },
              st.commands.map((c) => h('button', {
                type: 'button',
                class: `v15-item-btn${ed?.id === c.id ? ' active' : ''}`,
                onclick: () => { st.editing = structuredClone(c); ctx.refresh(); },
              }, h('span', { class: 'mono' }, `/${c.name}`), h('span', { class: 'badge' }, `${(c.actions || []).length} actions`))),
            ),
        ),
        ed && h('div', { class: 'v15-card' },
          h('div', { class: 'v15-card-head' },
            h('h3', { class: 'v15-card-title' }, ed.id ? `Edit /${ed.name}` : 'New custom command'),
            h('div', { class: 'v15-row' },
              ed.id && button('Delete', { kind: 'ghost', small: true, icon: 'trash-2', disabled: ctx.readOnly || st.busy, onclick: () => remove(ed.id) }),
              button('Save command', { kind: 'primary', small: true, icon: 'check', disabled: ctx.readOnly || st.busy, onclick: save }),
            ),
          ),
          h('div', { class: 'studio-setting-grid' },
            h('div', { class: 'field field-stacked' },
              h('label', { class: 'field-label' }, 'Name (lowercase, no spaces)'),
              h('input', { class: 'input mono', value: ed.name, disabled: ctx.readOnly, oninput: (ev) => { ed.name = ev.target.value; } }),
            ),
            h('div', { class: 'field field-stacked' },
              h('label', { class: 'field-label' }, 'Cooldown (seconds)'),
              h('input', { class: 'input', type: 'number', min: 0, max: 3600, value: String(ed.cooldownSec ?? 0), disabled: ctx.readOnly, oninput: (ev) => { ed.cooldownSec = Number(ev.target.value) || 0; } }),
            ),
          ),
          h('div', { class: 'field field-stacked' },
            h('label', { class: 'field-label' }, 'Description'),
            h('input', { class: 'input', value: ed.description, disabled: ctx.readOnly, oninput: (ev) => { ed.description = ev.target.value; } }),
          ),
          h('label', { class: 'v15-row' },
            h('input', { type: 'checkbox', checked: Boolean(ed.ephemeral), disabled: ctx.readOnly, onchange: (ev) => { ed.ephemeral = ev.target.checked; } }),
            h('span', null, 'Private reply (ephemeral)'),
          ),
          group('Actions', 'Executed in order when the command runs.',
            (ed.actions || []).map((act, idx) => h('div', { class: 'v15-card' },
              h('div', { class: 'v15-row' },
                h('select', {
                  class: 'input',
                  value: act.type,
                  disabled: ctx.readOnly,
                  onchange: (ev) => { act.type = ev.target.value; ctx.refresh(); },
                }, ['reply', 'send_channel', 'dm_user', 'add_role', 'remove_role', 'embed'].map((t) => h('option', { value: t, selected: t === act.type }, t))),
                button(null, { kind: 'ghost', small: true, icon: 'trash-2', aria: 'Remove action', disabled: ctx.readOnly, onclick: () => { ed.actions.splice(idx, 1); ctx.refresh(); } }),
              ),
              (act.type === 'reply' || act.type === 'send_channel' || act.type === 'dm_user' || act.type === 'embed') && h('textarea', {
                class: 'input',
                rows: 2,
                placeholder: 'Message text ({user}, {server}, {arg.name})',
                value: act.text || act.description || '',
                disabled: ctx.readOnly,
                oninput: (ev) => { act.text = ev.target.value; },
              }),
              act.type === 'send_channel' && h('select', {
                class: 'input',
                value: act.channelId || '',
                disabled: ctx.readOnly,
                onchange: (ev) => { act.channelId = ev.target.value; },
              }, [h('option', { value: '' }, 'Pick channel…'), ...channels.map((c) => h('option', { value: c.value, selected: c.value === act.channelId }, c.label))]),
              (act.type === 'add_role' || act.type === 'remove_role') && h('select', {
                class: 'input',
                value: act.roleId || '',
                disabled: ctx.readOnly,
                onchange: (ev) => { act.roleId = ev.target.value; },
              }, [h('option', { value: '' }, 'Pick assignable role…'), ...roles.map((r) => h('option', { value: r.value, selected: r.value === act.roleId }, r.label))]),
            )),
            button('Add action', { kind: 'ghost', small: true, icon: 'plus', disabled: ctx.readOnly, onclick: () => { ed.actions.push({ type: 'reply', text: '' }); ctx.refresh(); } }),
          ),
        ),
      ),
    );
  },
};
