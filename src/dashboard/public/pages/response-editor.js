// Universal Bot Response Editor — edit every bot message with strict placeholder validation & live preview.
import { alert, button, channelOptions, discord, group, h, icon, message } from '/ui.js';

function getState(ctx) {
  return (ctx.ui.respEditor ??= {
    loaded: false,
    loading: false,
    templates: [],
    selectedKey: null,
    draft: null,
    search: '',
    category: 'all',
    preview: null,
    validation: null,
    testChannelId: '',
    lastField: 'description',
    busy: false,
    error: null,
  });
}

function emptyDraft() {
  return {
    content: '',
    embeds: [{ title: '', description: '', color: '#8fd14f', footerText: '', thumbnail: '', image: '', timestamp: false, fields: [] }],
    webhook: null,
  };
}

function toDraft(tpl) {
  const src = tpl?.template ?? tpl ?? {};
  const embeds = Array.isArray(src.embeds) && src.embeds.length
    ? src.embeds.map((e) => ({
      title: e.title ?? '',
      description: e.description ?? '',
      color: e.color ?? '#8fd14f',
      footerText: e.footerText ?? '',
      thumbnail: e.thumbnail ?? '',
      image: e.image ?? '',
      timestamp: Boolean(e.timestamp),
      fields: Array.isArray(e.fields) ? e.fields.map((f) => ({ name: f.name ?? '', value: f.value ?? '', inline: Boolean(f.inline) })) : [],
    }))
    : emptyDraft().embeds;
  return {
    content: src.content ?? '',
    embeds,
    webhook: src.webhook ? { username: src.webhook.username ?? '', avatarUrl: src.webhook.avatarUrl ?? '' } : null,
  };
}

async function loadTemplates(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  try {
    const res = await ctx.fetch('/responses');
    st.templates = Array.isArray(res?.templates) ? res.templates : [];
    if (!st.selectedKey && st.templates.length) {
      st.selectedKey = st.templates[0].key;
      st.draft = toDraft(st.templates[0]);
      await runPreview(ctx, st);
    }
    st.loaded = true;
  } catch (err) {
    st.error = err.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

async function runPreview(ctx, st) {
  if (!st.selectedKey || !st.draft) return;
  try {
    const res = await ctx.post(`/responses/${encodeURIComponent(st.selectedKey)}/preview`, { template: st.draft });
    st.validation = res?.validation ?? null;
    st.preview = res?.rendered ?? null;
  } catch (err) {
    st.validation = { valid: false, errors: [err.message] };
  }
}

function insertToken(st, token, ctx) {
  if (!st.draft) return;
  const e = st.draft.embeds[0] ?? (st.draft.embeds[0] = emptyDraft().embeds[0]);
  if (st.lastField === 'content') st.draft.content = `${st.draft.content || ''}${token}`;
  else if (st.lastField === 'title') e.title = `${e.title || ''}${token}`;
  else if (st.lastField === 'footer') e.footerText = `${e.footerText || ''}${token}`;
  else e.description = `${e.description || ''}${token}`;
  runPreview(ctx, st).then(() => ctx.refresh());
}

export const responseEditorPage = {
  key: 'responses',
  label: 'Bot Responses',
  icon: 'message-square-text',
  group: 'Customize',
  intro: 'Customize every message the bot posts. Placeholders are strictly validated against each message type before saving.',
  render(ctx) {
    const st = getState(ctx);
    if (!st.loaded && !st.loading) loadTemplates(ctx, st);

    const categories = ['all', ...new Set(st.templates.map((t) => t.category || 'General'))];
    const query = st.search.trim().toLowerCase();
    const visible = st.templates.filter((t) => {
      if (st.category !== 'all' && (t.category || 'General') !== st.category) return false;
      if (!query) return true;
      return `${t.key} ${t.label} ${t.description || ''}`.toLowerCase().includes(query);
    });
    const current = st.templates.find((t) => t.key === st.selectedKey) ?? visible[0] ?? null;
    if (current && !st.draft) st.draft = toDraft(current);
    const e0 = st.draft?.embeds?.[0] ?? emptyDraft().embeds[0];
    const placeholders = current?.placeholders ?? [];

    const selectTpl = async (tpl) => {
      st.selectedKey = tpl.key;
      st.draft = toDraft(tpl);
      st.validation = null;
      await runPreview(ctx, st);
      ctx.refresh();
    };

    const saveTpl = async () => {
      if (!current || st.busy) return;
      st.busy = true;
      ctx.refresh();
      try {
        await ctx.request(`/responses/${encodeURIComponent(current.key)}`, { method: 'PUT', body: { template: st.draft } });
        ctx.toast(`Saved "${current.label}".`, 'success');
        st.loaded = false;
        await loadTemplates(ctx, st);
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    const resetTpl = async () => {
      if (!current || st.busy) return;
      st.busy = true;
      ctx.refresh();
      try {
        const res = await ctx.post(`/responses/${encodeURIComponent(current.key)}/reset`, {});
        st.draft = toDraft(res?.template ?? current);
        await runPreview(ctx, st);
        ctx.toast(`Restored default for "${current.label}".`, 'success');
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    const testSend = async () => {
      if (!current || !st.testChannelId) return ctx.toast('Pick a test channel first.', 'error');
      st.busy = true;
      ctx.refresh();
      try {
        await ctx.post(`/responses/${encodeURIComponent(current.key)}/test`, { channelId: st.testChannelId, template: st.draft });
        ctx.toast('Test message sent.', 'success');
      } catch (err) {
        ctx.toast(err.message, 'error');
      } finally {
        st.busy = false;
        ctx.refresh();
      }
    };

    const doExport = async (format) => {
      try {
        const res = await ctx.fetch(`/responses/export?format=${format}`);
        const blob = new Blob([typeof res.content === 'string' ? res.content : JSON.stringify(res.content, null, 2)], { type: 'text/plain' });
        const a = h('a', { href: URL.createObjectURL(blob), download: `melon-responses.${format}` });
        a.click();
        ctx.toast(`Exported responses (${format.toUpperCase()}).`, 'success');
      } catch (err) {
        ctx.toast(err.message, 'error');
      }
    };

    const channels = channelOptions(ctx.data, ['text', 'announcement']);

    return h('div', { class: 'v15-shell' },
      st.error && alert('error', 'triangle-alert', st.error),
      h('div', { class: 'v15-toolbar' },
        h('div', { class: 'v15-row' },
          h('input', {
            class: 'input',
            placeholder: 'Search templates…',
            value: st.search,
            oninput: (ev) => { st.search = ev.target.value; ctx.refresh(); },
          }),
          h('select', {
            class: 'input',
            value: st.category,
            onchange: (ev) => { st.category = ev.target.value; ctx.refresh(); },
          }, categories.map((c) => h('option', { value: c, selected: c === st.category }, c === 'all' ? 'All categories' : c))),
        ),
        h('div', { class: 'v15-row' },
          button('Export JSON', { kind: 'ghost', small: true, icon: 'download', onclick: () => doExport('json') }),
          button('Export YAML', { kind: 'ghost', small: true, icon: 'download', onclick: () => doExport('yaml') }),
        ),
      ),
      h('div', { class: 'v15-split' },
        h('div', { class: 'v15-card' },
          h('h3', { class: 'v15-card-title' }, icon('message-square-text'), `Templates (${visible.length})`),
          h('div', { class: 'v15-list' },
            visible.map((tpl) => h('button', {
              type: 'button',
              class: `v15-item-btn${current?.key === tpl.key ? ' active' : ''}`,
              onclick: () => selectTpl(tpl),
            },
              h('span', null, h('strong', null, tpl.label || tpl.key), h('br'), h('small', { class: 'muted' }, tpl.key)),
              tpl.customized && h('span', { class: 'badge badge-success' }, 'Edited'),
            )),
          ),
        ),
        current && h('div', { class: 'v15-shell' },
          h('div', { class: 'v15-card' },
            h('div', { class: 'v15-card-head' },
              h('div', null,
                h('h3', { class: 'v15-card-title' }, current.label || current.key),
                h('p', { class: 'v15-meta' }, current.description || current.key),
              ),
              h('div', { class: 'v15-row' },
                button('Reset default', { kind: 'ghost', small: true, icon: 'rotate-ccw', disabled: st.busy || ctx.readOnly, onclick: resetTpl }),
                button('Save template', { kind: 'primary', small: true, icon: 'check', disabled: st.busy || ctx.readOnly, onclick: saveTpl }),
              ),
            ),
            placeholders.length > 0 && h('div', null,
              h('p', { class: 'v15-meta' }, 'Allowed placeholders (click to insert):'),
              h('div', { class: 'v15-chips' },
                placeholders.map((ph) => h('button', {
                  type: 'button',
                  class: 'v15-chip',
                  title: ph.desc || ph.token,
                  onclick: () => insertToken(st, ph.token, ctx),
                }, ph.token)),
              ),
            ),
            st.validation && !st.validation.valid && alert('error', 'triangle-alert', (st.validation.errors || []).join(' ')),
            h('div', { class: 'field field-stacked' },
              h('label', { class: 'field-label' }, 'Plain content (optional)'),
              h('textarea', {
                class: 'input',
                rows: 2,
                value: st.draft.content,
                disabled: ctx.readOnly,
                onfocus: () => { st.lastField = 'content'; },
                oninput: (ev) => { st.draft.content = ev.target.value; },
              }),
            ),
            h('div', { class: 'studio-setting-grid' },
              h('div', { class: 'field field-stacked' },
                h('label', { class: 'field-label' }, 'Embed title'),
                h('input', {
                  class: 'input',
                  value: e0.title,
                  disabled: ctx.readOnly,
                  onfocus: () => { st.lastField = 'title'; },
                  oninput: (ev) => { e0.title = ev.target.value; },
                }),
              ),
              h('div', { class: 'field field-stacked' },
                h('label', { class: 'field-label' }, 'Embed color'),
                h('input', {
                  class: 'input mono',
                  value: e0.color,
                  disabled: ctx.readOnly,
                  oninput: (ev) => { e0.color = ev.target.value; },
                }),
              ),
            ),
            h('div', { class: 'field field-stacked' },
              h('label', { class: 'field-label' }, 'Embed description'),
              h('textarea', {
                class: 'input',
                rows: 4,
                value: e0.description,
                disabled: ctx.readOnly,
                onfocus: () => { st.lastField = 'description'; },
                oninput: (ev) => { e0.description = ev.target.value; },
              }),
            ),
            h('div', { class: 'field field-stacked' },
              h('label', { class: 'field-label' }, 'Footer text'),
              h('input', {
                class: 'input',
                value: e0.footerText,
                disabled: ctx.readOnly,
                onfocus: () => { st.lastField = 'footer'; },
                oninput: (ev) => { e0.footerText = ev.target.value; },
              }),
            ),
            h('div', { class: 'v15-row' },
              button('Refresh preview', { kind: 'secondary', small: true, icon: 'eye', onclick: () => runPreview(ctx, st).then(() => ctx.refresh()) }),
              h('select', {
                class: 'input',
                value: st.testChannelId,
                onchange: (ev) => { st.testChannelId = ev.target.value; },
              }, [h('option', { value: '' }, 'Pick test channel…'), ...channels.map((c) => h('option', { value: c.value, selected: c.value === st.testChannelId }, c.label))]),
              button('Send test', { kind: 'ghost', small: true, icon: 'message-square', disabled: st.busy || ctx.readOnly, onclick: testSend }),
            ),
          ),
          group('Live preview', 'Rendered with sample placeholders for this server.',
            discord(message({
              author: ctx.bot,
              names: ctx.names,
              content: st.preview?.content || st.draft.content || null,
              embeds: [{
                color: e0.color || ctx.color('primary'),
                title: st.preview?.embeds?.[0]?.title ?? e0.title,
                text: st.preview?.embeds?.[0]?.description ?? e0.description,
                footer: st.preview?.embeds?.[0]?.footer?.text ?? e0.footerText,
              }],
            })),
          ),
        ),
      ),
    );
  },
};
