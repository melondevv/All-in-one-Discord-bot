// Unified Support Inbox (Tickets, Modmail, Reports, Appeals) & Melon Shield (Raid, Anti-Nuke, Snapshots, Protection).
import { ago, alert, button, channelOptions, group, h, icon } from '/ui.js';

function getInboxState(ctx) {
  return (ctx.ui.supportInbox ??= {
    loaded: false,
    loading: false,
    tab: 'all',
    data: null,
    busy: false,
    error: null,
  });
}

async function loadInbox(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  try {
    st.data = await ctx.fetch('/v15/inbox');
    st.loaded = true;
  } catch (err) {
    st.error = err.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

export const supportInboxPage = {
  key: 'inbox',
  label: 'Support Inbox',
  icon: 'message-square',
  group: 'Community',
  intro: 'Unified queue for tickets, modmail threads, member reports, and ban appeals.',
  render(ctx) {
    const st = getInboxState(ctx);
    if (!st.loaded && !st.loading) loadInbox(ctx, st);
    const d = st.data || { tickets: [], modmail: [], reports: [], appeals: [], configs: {} };
    const channels = channelOptions(ctx.data, ['text', 'announcement']);

    const actReport = async (id, status) => {
      st.busy = true;
      ctx.refresh();
      try {
        await ctx.post(`/v15/reports/${encodeURIComponent(id)}/status`, { status });
        ctx.toast(`Report #${id} marked ${status}.`, 'success');
        st.loaded = false;
        await loadInbox(ctx, st);
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    const actAppeal = async (id, decision) => {
      st.busy = true;
      ctx.refresh();
      try {
        await ctx.post(`/v15/appeals/${encodeURIComponent(id)}/review`, { decision, reason: `Decided in dashboard (${decision})`, unban: decision === 'approved' });
        ctx.toast(`Appeal #${id} ${decision}.`, 'success');
        st.loaded = false;
        await loadInbox(ctx, st);
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    const closeModmail = async (id) => {
      st.busy = true;
      ctx.refresh();
      try {
        await ctx.post(`/v15/modmail/${encodeURIComponent(id)}/close`, { reason: 'Closed from dashboard' });
        ctx.toast(`Modmail #${id} closed.`, 'success');
        st.loaded = false;
        await loadInbox(ctx, st);
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    return h('div', { class: 'v15-shell' },
      st.error && alert('error', 'triangle-alert', st.error),
      h('div', { class: 'v15-metrics' },
        h('div', { class: 'v15-metric' }, h('p', { class: 'v15-metric-label' }, 'Open Tickets'), h('p', { class: 'v15-metric-val' }, String((d.tickets || []).length))),
        h('div', { class: 'v15-metric' }, h('p', { class: 'v15-metric-label' }, 'Modmail Threads'), h('p', { class: 'v15-metric-val' }, String((d.modmail || []).filter((m) => m.status === 'open').length))),
        h('div', { class: 'v15-metric' }, h('p', { class: 'v15-metric-label' }, 'Open Reports'), h('p', { class: 'v15-metric-val' }, String((d.reports || []).filter((r) => r.status === 'open' || r.status === 'claimed').length))),
        h('div', { class: 'v15-metric' }, h('p', { class: 'v15-metric-label' }, 'Pending Appeals'), h('p', { class: 'v15-metric-val' }, String((d.appeals || []).filter((a) => a.status === 'pending').length))),
      ),
      h('div', { class: 'v15-tabs', role: 'tablist' },
        [
          ['all', 'All Open'],
          ['modmail', 'Modmail'],
          ['reports', 'Reports'],
          ['appeals', 'Ban Appeals'],
          ['settings', 'Settings'],
        ].map(([id, label]) => h('button', {
          type: 'button',
          class: `v15-tab${st.tab === id ? ' active' : ''}`,
          onclick: () => { st.tab = id; ctx.refresh(); },
        }, label)),
      ),
      (st.tab === 'all' || st.tab === 'modmail') && group('Modmail threads', null,
        (d.modmail || []).length === 0
          ? h('p', { class: 'empty' }, 'No modmail threads yet.')
          : h('div', { class: 'v15-list' },
            d.modmail.slice(0, 20).map((m) => h('div', { class: 'v15-card' },
              h('div', { class: 'v15-card-head' },
                h('div', null, h('strong', null, `#${m.id} · ${m.userTag || m.userId}`), h('p', { class: 'v15-meta' }, `${m.status} · ${m.createdAt ? ago(m.createdAt) : ''}`)),
                m.status === 'open' && button('Close', { kind: 'ghost', small: true, disabled: ctx.readOnly || st.busy, onclick: () => closeModmail(m.id) }),
              ),
            )),
          ),
      ),
      (st.tab === 'all' || st.tab === 'reports') && group('Member & message reports', null,
        (d.reports || []).length === 0
          ? h('p', { class: 'empty' }, 'No member reports yet.')
          : h('div', { class: 'v15-list' },
            d.reports.slice(0, 20).map((r) => h('div', { class: 'v15-card' },
              h('div', { class: 'v15-card-head' },
                h('div', null,
                  h('strong', null, `Report #${r.id} · Target ${r.targetTag || r.targetId}`),
                  h('p', { class: 'v15-meta' }, `${r.status} · ${r.reason || 'No reason'}`),
                ),
                (r.status === 'open' || r.status === 'claimed') && h('div', { class: 'v15-row' },
                  button('Resolve', { kind: 'primary', small: true, disabled: ctx.readOnly || st.busy, onclick: () => actReport(r.id, 'resolved') }),
                  button('Dismiss', { kind: 'ghost', small: true, disabled: ctx.readOnly || st.busy, onclick: () => actReport(r.id, 'dismissed') }),
                ),
              ),
            )),
          ),
      ),
      (st.tab === 'all' || st.tab === 'appeals') && group('Ban appeals', null,
        (d.appeals || []).length === 0
          ? h('p', { class: 'empty' }, 'No ban appeals yet.')
          : h('div', { class: 'v15-list' },
            d.appeals.slice(0, 20).map((a) => h('div', { class: 'v15-card' },
              h('div', { class: 'v15-card-head' },
                h('div', null,
                  h('strong', null, `Appeal #${a.id} · ${a.userTag || a.userId}`),
                  h('p', { class: 'v15-meta' }, `${a.status} · ${a.form?.reason || a.reason || ''}`),
                ),
                (a.status === 'pending' || a.status === 'info_requested') && h('div', { class: 'v15-row' },
                  button('Approve & Unban', { kind: 'primary', small: true, disabled: ctx.readOnly || st.busy, onclick: () => actAppeal(a.id, 'approved') }),
                  button('Deny', { kind: 'ghost', small: true, disabled: ctx.readOnly || st.busy, onclick: () => actAppeal(a.id, 'denied') }),
                ),
              ),
            )),
          ),
      ),
      st.tab === 'settings' && h('div', { class: 'v15-grid' },
        h('div', { class: 'v15-card' },
          h('h3', { class: 'v15-card-title' }, 'Ban Appeals Portal'),
          h('p', { class: 'v15-meta' }, `Public appeal URL: /appeals/${ctx.data.guild.id}`),
          h('label', { class: 'v15-row' },
            h('input', {
              type: 'checkbox',
              checked: Boolean(d.configs?.appeals?.enabled),
              disabled: ctx.readOnly,
              onchange: async (ev) => {
                await ctx.request('/v15/appeals/config', { method: 'PUT', body: { enabled: ev.target.checked } });
                st.loaded = false;
                loadInbox(ctx, st);
              },
            }),
            h('span', null, 'Accept ban appeals'),
          ),
          h('select', {
            class: 'input',
            value: d.configs?.appeals?.reviewChannelId || '',
            disabled: ctx.readOnly,
            onchange: async (ev) => {
              await ctx.request('/v15/appeals/config', { method: 'PUT', body: { reviewChannelId: ev.target.value || null } });
              ctx.toast('Saved appeal review channel.', 'success');
            },
          }, [h('option', { value: '' }, 'Pick review channel…'), ...channels.map((c) => h('option', { value: c.value, selected: c.value === d.configs?.appeals?.reviewChannelId }, c.label))]),
        ),
        h('div', { class: 'v15-card' },
          h('h3', { class: 'v15-card-title' }, 'Member Reports'),
          h('select', {
            class: 'input',
            value: d.configs?.reports?.channelId || '',
            disabled: ctx.readOnly,
            onchange: async (ev) => {
              await ctx.request('/v15/reports/config', { method: 'PUT', body: { enabled: Boolean(ev.target.value), channelId: ev.target.value || null } });
              ctx.toast('Saved reports channel.', 'success');
            },
          }, [h('option', { value: '' }, 'Pick reports channel…'), ...channels.map((c) => h('option', { value: c.value, selected: c.value === d.configs?.reports?.channelId }, c.label))]),
        ),
      ),
    );
  },
};

function getShieldState(ctx) {
  return (ctx.ui.shieldUi ??= {
    loaded: false,
    loading: false,
    tab: 'raid',
    data: null,
    snapName: '',
    diffResult: null,
    busy: false,
    error: null,
  });
}

async function loadShield(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  try {
    st.data = await ctx.fetch('/v15/shield/status');
    st.loaded = true;
  } catch (err) {
    st.error = err.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

export const shieldPage = {
  key: 'shield',
  label: 'Melon Shield',
  icon: 'shield-alert',
  group: 'Safety',
  intro: 'Deterministic Raid Shield, Anti-Nuke protection, server structure snapshots, role persistence, and exact-restore lockdowns.',
  render(ctx) {
    const st = getShieldState(ctx);
    if (!st.loaded && !st.loading) loadShield(ctx, st);
    const d = st.data || { config: { raid: {}, antinuke: {} }, snapshots: [], lockdowns: [], rolePersist: {}, incidents: [] };
    const raid = d.config?.raid || {};
    const an = d.config?.antinuke || {};

    const saveShield = async (patch) => {
      st.busy = true;
      ctx.refresh();
      try {
        await ctx.request('/v15/shield/config', { method: 'PUT', body: patch });
        ctx.toast('Melon Shield updated.', 'success');
        st.loaded = false;
        await loadShield(ctx, st);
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
          ['raid', 'Raid & Anti-Nuke'],
          ['snapshots', `Snapshots (${(d.snapshots || []).length})`],
          ['protection', 'Role Persistence & Lockdown'],
        ].map(([id, label]) => h('button', {
          type: 'button',
          class: `v15-tab${st.tab === id ? ' active' : ''}`,
          onclick: () => { st.tab = id; ctx.refresh(); },
        }, label)),
      ),
      st.tab === 'raid' && h('div', { class: 'v15-grid' },
        h('div', { class: 'v15-card' },
          h('h3', { class: 'v15-card-title' }, icon('shield-alert'), 'Deterministic Raid Shield'),
          h('label', { class: 'v15-row' },
            h('input', { type: 'checkbox', checked: Boolean(raid.enabled), disabled: ctx.readOnly, onchange: (ev) => saveShield({ raid: { ...raid, enabled: ev.target.checked } }) }),
            h('span', null, 'Enable join-surge detection'),
          ),
          h('p', { class: 'v15-meta' }, `Threshold: ${raid.joinThreshold ?? 8} joins in ${raid.windowSec ?? 15}s · Action: ${raid.action ?? 'alert'}`),
        ),
        h('div', { class: 'v15-card' },
          h('h3', { class: 'v15-card-title' }, icon('lock'), 'Anti-Nuke Guard'),
          h('label', { class: 'v15-row' },
            h('input', { type: 'checkbox', checked: Boolean(an.enabled), disabled: ctx.readOnly, onchange: (ev) => saveShield({ antinuke: { ...an, enabled: ev.target.checked } }) }),
            h('span', null, 'Enable destructive burst guard'),
          ),
          h('p', { class: 'v15-meta' }, `Limits (${an.windowSec ?? 30}s): ${an.maxChannelDeletes ?? 3} channel deletes, ${an.maxRoleDeletes ?? 3} role deletes, ${an.maxBans ?? 4} bans`),
        ),
      ),
      st.tab === 'snapshots' && h('div', { class: 'v15-shell' },
        h('div', { class: 'v15-toolbar' },
          h('input', { class: 'input', placeholder: 'Snapshot name…', value: st.snapName, oninput: (ev) => { st.snapName = ev.target.value; } }),
          button('Capture snapshot', {
            kind: 'primary', small: true, icon: 'plus', disabled: ctx.readOnly || st.busy,
            onclick: async () => {
              st.busy = true;
              ctx.refresh();
              try {
                await ctx.post('/v15/shield/snapshots', { name: st.snapName.trim() || undefined });
                st.snapName = '';
                st.loaded = false;
                await loadShield(ctx, st);
                ctx.toast('Structure snapshot captured.', 'success');
              } catch (err) {
                ctx.toast(err.message, 'error');
              } finally {
                st.busy = false;
                ctx.refresh();
              }
            },
          }),
        ),
        st.diffResult && alert('info', 'activity', `Diff: ${st.diffResult.missingRoles?.length ?? 0} missing roles, ${st.diffResult.missingChannels?.length ?? 0} missing channels.`),
        h('div', { class: 'v15-list' },
          (d.snapshots || []).map((s) => h('div', { class: 'v15-card' },
            h('div', { class: 'v15-card-head' },
              h('div', null, h('strong', null, s.name || `Snapshot #${s.id}`), h('p', { class: 'v15-meta' }, s.createdAt ? ago(s.createdAt) : '')),
              h('div', { class: 'v15-row' },
                button('Diff', {
                  kind: 'ghost', small: true,
                  onclick: async () => {
                    const res = await ctx.fetch(`/v15/shield/snapshots/${encodeURIComponent(s.id)}/diff`);
                    st.diffResult = res?.diff ?? null;
                    ctx.refresh();
                  },
                }),
                button('Restore missing', {
                  kind: 'secondary', small: true, disabled: ctx.readOnly || st.busy,
                  onclick: async () => {
                    await ctx.post(`/v15/shield/snapshots/${encodeURIComponent(s.id)}/restore`, { dryRun: false });
                    ctx.toast('Missing structure items restored.', 'success');
                  },
                }),
              ),
            ),
          )),
        ),
      ),
      st.tab === 'protection' && h('div', { class: 'v15-grid' },
        h('div', { class: 'v15-card' },
          h('h3', { class: 'v15-card-title' }, 'Role Persistence'),
          h('label', { class: 'v15-row' },
            h('input', {
              type: 'checkbox',
              checked: Boolean(d.rolePersist?.enabled),
              disabled: ctx.readOnly,
              onchange: async (ev) => {
                await ctx.request('/v15/protection/role-persist', { method: 'PUT', body: { enabled: ev.target.checked } });
                st.loaded = false;
                loadShield(ctx, st);
              },
            }),
            h('span', null, `Save & restore safe roles on rejoin (${d.persistedCount ?? 0} stored)`),
          ),
        ),
        h('div', { class: 'v15-card' },
          h('h3', { class: 'v15-card-title' }, `Active Lockdowns (${(d.lockdowns || []).length})`),
          h('div', { class: 'v15-row' },
            button('Lock server', { kind: 'secondary', small: true, icon: 'lock', disabled: ctx.readOnly || st.busy, onclick: async () => { await ctx.post('/v15/protection/lockdowns/lock', {}); st.loaded = false; loadShield(ctx, st); ctx.toast('Server locked with exact overwrite snapshot.', 'success'); } }),
            (d.lockdowns || []).length > 0 && button('Unlock all & restore', { kind: 'primary', small: true, icon: 'check', disabled: ctx.readOnly || st.busy, onclick: async () => { await ctx.post('/v15/protection/lockdowns/unlock', {}); st.loaded = false; loadShield(ctx, st); ctx.toast('Restored exact pre-lockdown permissions.', 'success'); } }),
          ),
        ),
      ),
    );
  },
};
