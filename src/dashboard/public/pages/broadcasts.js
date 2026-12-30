// Mass DM dashboard page: compose broadcast, filter audience, preview/test, queue, history.
// Strict CSP: plain ES module, DOM via h() from /ui.js, dynamic styles via CSSOM only.
import { alert, button, group, h, icon, message, number, roleOptions } from '/ui.js';

function moduleOff(ctx) {
  if (ctx.get('modules.broadcasts')) return null;
  return alert('warn', 'power', 'Mass DM is off in this server. Switch it on next to the page title to send broadcasts.');
}

function formatDate(ts) {
  if (!ts) return '—';
  return new Date(Number(ts)).toLocaleString();
}

const STATUS_TONE = { running: 'warning', completed: 'success', cancelled: 'muted' };
const STATUS_LABEL = { running: 'Sending', completed: 'Completed', cancelled: 'Cancelled' };

function filtersFromDraft(draft) {
  const dateStart = (value) => (value ? Date.parse(`${value}T00:00:00Z`) : null);
  const dateEnd = (value) => (value ? Date.parse(`${value}T23:59:59Z`) : null);
  return {
    roleIds: draft.roleIds ?? [],
    excludeRoleIds: draft.excludeRoleIds ?? [],
    joinedAfter: dateStart(draft.joinedAfter),
    joinedBefore: dateEnd(draft.joinedBefore),
  };
}

export const broadcastsPage = {
  key: 'broadcasts',
  module: 'broadcasts',
  label: 'Mass DM',
  icon: 'send',
  group: 'Community',
  intro: 'Send a DM to members about an event or announcement. Pick your audience, preview the count, send a test to yourself, then send with paced delivery. Members can opt out with /optout.',

  render(ctx) {
    const st = (ctx.ui.broadcastsPage ??= {
      draft: {
        title: '',
        content: '',
        embedTitle: '',
        embedText: '',
        roleIds: [],
        excludeRoleIds: [],
        joinedAfter: '',
        joinedBefore: '',
      },
      jobs: [],
      preview: null,
      loadingJobs: false,
      busy: false,
    });
    const draft = st.draft;
    const roleOpts = roleOptions(ctx.data);

    const makeRoleSelect = (selected, onchange) => {
      const el = h('select', {
        class: 'select',
        multiple: true,
        size: Math.min(6, Math.max(2, roleOpts.length)),
        onchange: (e) => onchange([...e.target.selectedOptions].map((o) => o.value)),
      }, roleOpts.map((opt) => h('option', { value: opt.value }, opt.label)));
      for (const option of el.options) option.selected = selected.includes(option.value);
      return el;
    };

    const field = (label, control, hint) => h('div', { class: 'field field-stacked' },
      h('div', { class: 'field-text' },
        h('span', { class: 'field-label' }, label),
        hint && h('p', { class: 'field-hint' }, hint)),
      h('div', { class: 'field-control' }, control));

    const input = (key, placeholder, max = 200) => h('input', {
      class: 'input',
      type: 'text',
      maxlength: max,
      placeholder,
      value: draft[key] ?? '',
      oninput: (e) => { draft[key] = e.target.value; renderPreview(); },
    });
    const textarea = (key, rows, max, placeholder) => h('textarea', {
      class: 'input',
      rows,
      maxlength: max,
      placeholder,
      value: draft[key] ?? '',
      oninput: (e) => { draft[key] = e.target.value; renderPreview(); },
    });

    const previewHost = h('div', { class: 'stage-body', style: { minHeight: '60px' } });
    const renderPreview = () => {
      const embeds = [];
      if (draft.embedTitle || draft.embedText) {
        embeds.push({ color: ctx.color('primary'), title: draft.embedTitle || undefined, text: draft.embedText || undefined, footer: ctx.me.brand.footer });
      }
      previewHost.replaceChildren(
        h('p', { class: 'field-hint', style: { marginBottom: '8px' } }, 'DM preview (allowed mentions are stripped; @everyone never pings in broadcasts):'),
        message({
          author: ctx.bot,
          names: ctx.names,
          content: draft.content || null,
          embeds,
        }),
      );
    };

    const resultHost = h('div', { class: 'field field-stacked' });
    const historyHost = h('div', null);
    const refreshBtn = button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', onclick: () => loadJobs() });

    const jobsTable = () => {
      if (st.loadingJobs && !st.jobs.length) return h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Loading broadcasts…');
      if (!st.jobs.length) return h('p', { class: 'empty' }, 'No broadcasts yet.');
      return h('div', { class: 'table-wrap' },
        h('table', { class: 'table' },
          h('thead', null, h('tr', null,
            h('th', { scope: 'col' }, '#'),
            h('th', { scope: 'col' }, 'Title'),
            h('th', { scope: 'col' }, 'Status'),
            h('th', { scope: 'col', class: 'num' }, 'Progress'),
            h('th', { scope: 'col', class: 'num' }, 'Failed'),
            h('th', { scope: 'col', class: 'num' }, 'Skipped'),
            h('th', { scope: 'col' }, 'Created'),
            h('th', { scope: 'col' }, ''))),
          h('tbody', null, st.jobs.map((job) => {
            const done = Number(job.sent) + Number(job.failed) + Number(job.skipped);
            const running = job.status === 'running';
            return h('tr', null,
              h('td', { class: 'num mono' }, `#${job.id}`),
              h('td', null, job.title || 'Broadcast'),
              h('td', null, h('span', { class: `badge badge-${STATUS_TONE[job.status] ?? 'muted'}` }, STATUS_LABEL[job.status] ?? job.status)),
              h('td', { class: 'num mono' }, `${number(job.sent)} / ${number(job.total)} (${number(done)} handled)`),
              h('td', { class: 'num mono' }, number(job.failed ?? 0)),
              h('td', { class: 'num mono' }, number(job.skipped ?? 0)),
              h('td', { class: 'nowrap muted' }, formatDate(job.createdAt)),
              h('td', null, running && button('Cancel', {
                kind: 'ghost',
                small: true,
                icon: 'x',
                onclick: async () => {
                  if (!confirm(`Cancel broadcast #${job.id}? Pending DMs will be skipped.`)) return;
                  try {
                    await ctx.post(`/broadcasts/${job.id}/cancel`, {});
                    ctx.toast(`Cancelled broadcast #${job.id}.`, 'success');
                    await loadJobs();
                  } catch (error) {
                    ctx.toast(error.message, 'error');
                  }
                },
              })));
          }))));
    };

    const paintJobs = () => {
      refreshBtn.disabled = st.loadingJobs;
      historyHost.replaceChildren(jobsTable());
    };

    async function loadJobs() {
      if (st.loadingJobs) return;
      st.loadingJobs = true;
      paintJobs();
      try {
        const res = await ctx.fetch('/broadcasts');
        st.jobs = Array.isArray(res?.jobs) ? res.jobs : [];
      } catch (error) {
        ctx.toast(error.message, 'error');
      } finally {
        st.loadingJobs = false;
        paintJobs();
      }
      if (st.jobs.some((job) => job.status === 'running')) {
        setTimeout(() => { if (historyHost.isConnected) loadJobs(); }, 3000);
      }
    }

    const composeBody = () => ({
      title: draft.title,
      content: draft.content,
      embedTitle: draft.embedTitle,
      embedText: draft.embedText,
      filters: filtersFromDraft(draft),
    });

    const previewAudience = async () => {
      if (st.busy) return;
      st.busy = true;
      resultHost.replaceChildren(h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Counting audience…'));
      try {
        const res = await ctx.post('/broadcasts/preview', { filters: filtersFromDraft(draft) });
        st.preview = res;
        const sample = Array.isArray(res?.sample) ? res.sample : [];
        resultHost.replaceChildren(alert('info', 'users',
          `${number(res.count ?? 0)} member${res.count === 1 ? '' : 's'} match (bots and opted-out members excluded).${sample.length ? ` First: ${sample.map((m) => m.name).join(', ')}` : ''}`));
      } catch (error) {
        resultHost.replaceChildren(alert('error', 'triangle-alert', error.message));
      } finally {
        st.busy = false;
      }
    };

    const sendTest = async () => {
      if (st.busy) return;
      st.busy = true;
      try {
        await ctx.post('/broadcasts/test', composeBody());
        ctx.toast('Test DM sent to you.', 'success');
      } catch (error) {
        ctx.toast(error.message, 'error');
      } finally {
        st.busy = false;
      }
    };

    const sendBroadcast = async () => {
      if (st.busy) return;
      if (!draft.content.trim() && !draft.embedTitle.trim() && !draft.embedText.trim()) {
        ctx.toast('Write a message or embed first.', 'error');
        return;
      }
      const count = st.preview?.count;
      const confirmation = count !== undefined
        ? `Send this DM to ${number(count)} matched members? Delivery is paced at about one DM every 2 seconds.`
        : 'Send this DM to the matched audience? Preview the audience first if you are unsure. Delivery is paced at about one DM every 2 seconds.';
      if (!confirm(confirmation)) return;
      st.busy = true;
      try {
        const res = await ctx.post('/broadcasts', composeBody());
        ctx.toast(`Broadcast #${res.job?.id ?? ''} queued for ${number(res.job?.total ?? 0)} members.`, 'success');
        st.draft.title = '';
        st.draft.content = '';
        st.draft.embedTitle = '';
        st.draft.embedText = '';
        resultHost.replaceChildren();
        ctx.refresh();
        await loadJobs();
      } catch (error) {
        ctx.toast(error.message, 'error');
      } finally {
        st.busy = false;
      }
    };

    renderPreview();

    const compose = group('Compose', 'Mass DMs are paced automatically (~1 per 2 seconds). Mention pings are stripped; users can opt out with /optout.',
      field('Campaign title (internal)', input('title', 'New Year event announcement', 100), 'Shown in the history table only.'),
      field('Message text', textarea('content', 4, 1800, 'Write the DM message members will receive…'), 'Sent as the DM content. Leave empty when using an embed only.'),
      field('Embed title (optional)', input('embedTitle', 'New Year event', 256), null),
      field('Embed description (optional)', textarea('embedText', 4, 2000, 'Event details, time, link…'), null),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'field-text' },
          h('span', { class: 'field-label' }, 'Audience filters'),
          h('p', { class: 'field-hint' }, 'Leave role filters empty to match every human member. Bots and opted-out members are always skipped.')),
        h('div', { class: 'field field-stacked' },
          h('span', { class: 'field-label' }, 'Only members with any of these roles'),
          makeRoleSelect(draft.roleIds ?? [], (values) => { draft.roleIds = values; })),
        h('div', { class: 'field field-stacked' },
          h('span', { class: 'field-label' }, 'Exclude members with any of these roles'),
          makeRoleSelect(draft.excludeRoleIds ?? [], (values) => { draft.excludeRoleIds = values; })),
        h('div', { class: 'field field-stacked' },
          h('div', { class: 'action-row' },
            field('Joined after', h('input', { class: 'input', type: 'date', value: draft.joinedAfter || '', oninput: (e) => { draft.joinedAfter = e.target.value; } })),
            field('Joined before', h('input', { class: 'input', type: 'date', value: draft.joinedBefore || '', oninput: (e) => { draft.joinedBefore = e.target.value; } }))))),
      resultHost,
      h('div', { class: 'action-row' },
        button('Preview audience', { kind: 'secondary', icon: 'users', onclick: previewAudience }),
        button('Send test to me', { kind: 'secondary', icon: 'bell', onclick: sendTest }),
        button('Send broadcast', { kind: 'primary', icon: 'send', onclick: sendBroadcast })),
      previewHost);

    const history = group('Broadcast history', 'DM delivery status. Failed usually means the member has DMs closed or left the server.',
      h('div', { class: 'action-row', style: { marginBottom: '10px' } }, refreshBtn),
      historyHost);

    loadJobs();
    return h('div', null, moduleOff(ctx), compose, history);
  },
};
