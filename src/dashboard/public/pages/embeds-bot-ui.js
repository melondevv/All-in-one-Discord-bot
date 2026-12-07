// Embed Studio: restyle the messages Melon already posts (verification, tickets, welcome,
// giveaways, level ups, logs…). CSP-strict: all DOM through h(), dynamic styles through CSSOM.
import { alert, button, clone, field, h, number, same } from '/ui.js';
import {
  MAX_FIELDS,
  MAX_TOTAL_CHARS,
  hasEmbedVisual,
  normalizePayload,
  payloadCharCount,
  payloadToYamlText,
  parseYamlSource,
  renderMultiEmbedPreview,
  wirePayload,
} from './embeds-yaml-ui.js';

const CATEGORIES = ['All', 'Verification', 'Tickets', 'Welcome', 'Moderation', 'Giveaways', 'Leveling', 'Logs', 'Announcements', 'Community'];

const GLOBAL_SAMPLES = {
  user: '@Ada',
  'user.name': 'Ada',
  'user.tag': 'ada',
  'user.id': '123456789012345678',
  user_mention: '@Ada',
  member: '@Ada',
  server: 'Melon Garden',
  guild: 'Melon Garden',
  member_count: '1,284',
  count: '1,284',
  channel: '#general',
  inviter: 'Sam',
  invites: '12',
  level: '12',
  xp: '4,820',
  prize: 'Nitro',
  winners: '3',
  time: '2 minutes',
  reason: 'Spamming links',
  moderator: 'Sam',
  duration: '1h',
  id: '123456789012345678',
  bot: 'Melon',
};

const PLACEHOLDER_HINTS = {
  user: 'Mentions the member. Never pings @everyone.',
  'user.name': "The member's display name",
  'user.tag': "The member's username",
  'user.id': "The member's ID",
  server: 'The server name',
  member_count: 'The current member count',
  count: 'The current member count',
  channel: 'The channel the message goes to',
  inviter: "The inviter's display name",
  invites: "The inviter's invite count",
  level: 'The new level',
  prize: 'The giveaway prize',
  winners: 'How many winners there are',
  reason: 'The moderation reason',
  moderator: 'The staff member',
};

const asTime = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ''));
  return Number.isNaN(parsed) ? 0 : parsed;
};

function defaultState(st, ctx) {
  st.botDefs ??= [];
  st.botLoaded ??= false;
  st.botLoading ??= false;
  st.botError ??= null;
  st.botCategory ??= 'All';
  st.botQuery ??= '';
  st.botKey ??= '';
  st.botDraft ??= null;
  st.botYaml ??= false;
  st.botYamlError ??= null;
  st.botBusy ??= false;
  st.botSync ??= null;
  st.botServerName ??= ctx.data.guild.name;
  return st;
}

const defConfig = (def) => ({
  enabled: Boolean(def?.enabled),
  template: normalizePayload(def?.override ?? def?.defaultTemplate),
});

function placeholderList(def) {
  const raw = def?.placeholders;
  const map = (value, key) => {
    if (typeof value === 'string') return { key, description: PLACEHOLDER_HINTS[key] ?? value, sample: '' };
    return {
      key: String(value?.key ?? value?.name ?? value?.token ?? key ?? '').replace(/[{}]/g, ''),
      description: String(value?.description ?? value?.hint ?? PLACEHOLDER_HINTS[key] ?? ''),
      sample: String(value?.sample ?? value?.example ?? ''),
    };
  };
  if (Array.isArray(raw)) {
    return raw.map((value) => (typeof value === 'string' ? map(null, value) : map(value, value?.key ?? value?.name))).filter((p) => p.key);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).map(([key, value]) => map(value, key)).filter((p) => p.key);
  }
  return [];
}

function sampleVars(def, ctx, st) {
  const samples = def?.sample && typeof def.sample === 'object' ? def.sample : {};
  const vars = {
    ...GLOBAL_SAMPLES,
    server: st.botServerName || ctx.data.guild.name,
    member_count: number(ctx.data.guild.memberCount),
    count: number(ctx.data.guild.memberCount),
    ...samples,
  };
  for (const placeholder of placeholderList(def)) {
    if (placeholder.sample) vars[placeholder.key] = placeholder.sample;
  }
  return vars;
}

function skeleton() {
  const bar = (cls) => h('span', { class: `skel ${cls}` });
  return h('div', { class: 'skel-group', 'aria-busy': 'true' },
    bar('skel-title'),
    ...Array.from({ length: 4 }, () => h('div', { class: 'skel-row' }, bar('skel-line'), bar('skel-control'))));
}

function statusBadge(def) {
  return def.enabled && def.override
    ? h('span', { class: 'badge badge-success' }, 'Customized')
    : h('span', { class: 'badge badge-muted' }, 'Default');
}

// A small field editor shared by every bot-embed template.
function fieldsEditor(draft, repaint) {
  const embed = draft.template.embeds[0];
  const fields = embed.fields;
  const move = (index, step) => {
    const next = index + step;
    if (next < 0 || next >= fields.length) return;
    [fields[index], fields[next]] = [fields[next], fields[index]];
    repaint();
  };
  return h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Fields'),
      h('p', { class: 'group-intro' }, `Up to ${MAX_FIELDS} name/value pairs. Inline fields sit side by side.`)),
    h('div', { class: 'group-body' },
      fields.length === 0 && h('div', { class: 'field field-stacked' }, h('p', { class: 'empty' }, 'No fields yet.')),
      fields.map((item, index) => h('div', { class: 'field field-stacked' },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' } },
          h('span', { class: 'field-label' }, `Field ${index + 1}`),
          h('div', { class: 'action-row' },
            h('label', { class: 'embed-inline-toggle' },
              h('input', {
                type: 'checkbox',
                role: 'switch',
                class: 'switch',
                checked: item.inline,
                'aria-label': `Field ${index + 1} inline`,
                onchange: (e) => {
                  item.inline = e.target.checked;
                  repaint();
                },
              }),
              h('span', null, 'Inline')),
            button(null, { kind: 'ghost', small: true, icon: 'chevrons-up', aria: `Move field ${index + 1} up`, disabled: index === 0, onclick: () => move(index, -1) }),
            button(null, { kind: 'ghost', small: true, icon: 'chevron-down', aria: `Move field ${index + 1} down`, disabled: index === fields.length - 1, onclick: () => move(index, 1) }),
            button(null, {
              kind: 'ghost',
              small: true,
              icon: 'copy',
              aria: `Duplicate field ${index + 1}`,
              disabled: fields.length >= MAX_FIELDS,
              onclick: () => {
                fields.splice(index + 1, 0, clone(item));
                repaint();
              },
            }),
            button(null, {
              kind: 'ghost',
              small: true,
              icon: 'trash-2',
              aria: `Remove field ${index + 1}`,
              onclick: () => {
                fields.splice(index, 1);
                repaint();
              },
            }))),
        h('input', {
          class: 'input',
          type: 'text',
          maxlength: 256,
          placeholder: 'Field name',
          value: item.name,
          'aria-label': `Field ${index + 1} name`,
          oninput: (e) => {
            item.name = e.target.value;
            repaint();
          },
        }),
        h('textarea', {
          class: 'input',
          rows: 2,
          maxlength: 1024,
          placeholder: 'Field value. Discord markdown works here.',
          value: item.value,
          'aria-label': `Field ${index + 1} value`,
          oninput: (e) => {
            item.value = e.target.value;
            repaint();
          },
        }))),
      h('div', { class: 'field field-stacked' },
        button('Add field', {
          kind: 'secondary',
          icon: 'plus',
          small: true,
          disabled: fields.length >= MAX_FIELDS,
          onclick: () => {
            fields.push({ name: '', value: '', inline: false });
            repaint();
          },
        }))));
}

export function renderBotEmbedsTab(ctx, st) {
  defaultState(st, ctx);

  async function loadDefs() {
    if (st.botLoading) return;
    st.botLoading = true;
    st.botError = null;
    ctx.refresh();
    try {
      const res = await ctx.fetch('/bot-embeds');
      st.botDefs = Array.isArray(res?.defs) ? res.defs : [];
      st.botLoaded = true;
      if (!st.botKey && st.botDefs.length > 0) selectDef(st.botDefs[0]);
    } catch (error) {
      st.botError = error.message;
    } finally {
      st.botLoading = false;
      ctx.refresh();
    }
  }

  function selectDef(def) {
    st.botKey = def.key;
    st.botDraft = { key: def.key, ...defConfig(def) };
    st.botYaml = false;
    st.botYamlError = null;
    st.botSync = null;
  }

  if (!st.botLoaded && !st.botLoading && !st.botError) loadDefs();

  if (st.botLoading && !st.botLoaded) {
    return h('div', { class: 'group' }, h('div', { class: 'group-body' }, h('div', { class: 'field field-stacked' }, skeleton())));
  }
  if (st.botError) {
    return alert('error', 'triangle-alert', st.botError, ' ', button('Try again', { kind: 'ghost', small: true, onclick: loadDefs }));
  }

  const defs = st.botDefs;
  const categories = ['All', ...CATEGORIES.filter((c) => c !== 'All' && defs.some((d) => String(d.category).toLowerCase() === c.toLowerCase()))];
  const filtered = defs.filter((def) => {
    if (st.botCategory !== 'All' && String(def.category).toLowerCase() !== st.botCategory.toLowerCase()) return false;
    const query = st.botQuery.trim().toLowerCase();
    if (!query) return true;
    return `${def.label} ${def.key} ${def.module ?? ''} ${def.description ?? ''} ${def.category}`.toLowerCase().includes(query);
  });

  const selected = defs.find((def) => def.key === st.botKey) ?? filtered[0] ?? defs[0] ?? null;
  if (selected && (!st.botDraft || st.botDraft.key !== selected.key)) selectDef(selected);
  const draft = st.botDraft;

  const pills = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Bot embed categories', style: { margin: '0', padding: '0 0 2px', flexWrap: 'wrap' } },
    categories.map((name) => h('button', {
      type: 'button',
      role: 'tab',
      class: 'tab',
      'aria-selected': String(name === st.botCategory),
      tabindex: name === st.botCategory ? '0' : '-1',
      onclick: () => {
        st.botCategory = name;
        ctx.refresh();
      },
    }, name)));

  const search = h('input', {
    class: 'input',
    type: 'search',
    id: 'bot-embed-search',
    placeholder: 'Search messages…',
    'aria-label': 'Search bot embeds',
    value: st.botQuery,
    style: { maxWidth: '320px' },
    oninput: (e) => {
      st.botQuery = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => ctx.refresh({ focus: 'bot-embed-search' }), 260);
    },
  });
  let searchTimer;

  const list = h('ul', { class: 'bot-embed-list', style: { margin: '0', padding: '0', listStyle: 'none', display: 'grid', gap: '4px' } },
    filtered.map((def) => {
      const active = selected && def.key === selected.key;
      return h('li', null,
        h('button', {
          type: 'button',
          class: 'bot-embed-item',
          'aria-current': active ? 'true' : null,
          style: {
            display: 'grid',
            gap: '4px',
            width: '100%',
            padding: '10px 12px',
            border: '1px solid ' + (active ? 'var(--rind-mid)' : 'var(--line)'),
            background: active ? 'var(--raise)' : 'var(--panel)',
            color: 'var(--bone)',
            textAlign: 'left',
            cursor: 'pointer',
          },
          onclick: () => {
            selectDef(def);
            ctx.refresh();
          },
        },
        h('span', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
          h('span', { style: { fontWeight: '600', fontSize: '14px' } }, def.label ?? def.key),
          statusBadge(def)),
        h('span', { class: 'muted', style: { fontSize: '12px' } },
          [def.category, def.module, def.trackedCount ? `${number(def.trackedCount)} live` : null].filter(Boolean).join(' · '))));
    }));

  if (filtered.length === 0) {
    list.append(h('li', { class: 'empty' }, 'No bot embeds match that search.'));
  }

  if (!selected || !draft) {
    return h('div', { style: { display: 'grid', gap: '16px' } },
      h('div', { class: 'action-row', style: { justifyContent: 'space-between' } }, pills, search),
      h('p', { class: 'empty' }, 'No customizable bot embeds were reported by the server. Turn on a module that posts messages (welcome, tickets, leveling…) and reload.'));
  }

  const repaint = () => ctx.refresh();
  const current = defConfig(selected);
  const dirty = !same(current, { enabled: draft.enabled, template: draft.template });
  const samples = sampleVars(selected, ctx, st);

  // ---- Placeholder chips ----
  let lastFocused = null;
  const track = (node) => {
    node.addEventListener('focus', () => {
      lastFocused = node;
    });
    return node;
  };
  const placeholders = placeholderList(selected);
  const insertPlaceholder = (key) => {
    const control = lastFocused;
    if (!control || !control.isConnected) {
      ctx.toast('Click a text box first, then pick a placeholder.', 'info');
      return;
    }
    const token = `{${key}}`;
    const start = control.selectionStart ?? control.value.length;
    const end = control.selectionEnd ?? control.value.length;
    control.setRangeText(token, start, end, 'end');
    control.dispatchEvent(new Event('input', { bubbles: true }));
    control.focus();
  };
  const chips = placeholders.length > 0 && h('div', { class: 'tokens', role: 'group', 'aria-label': 'Insert a placeholder', style: { marginTop: '8px' } },
    placeholders.map((placeholder) => h('button', {
      type: 'button',
      class: 'token',
      title: placeholder.description || PLACEHOLDER_HINTS[placeholder.key] || `Insert {${placeholder.key}}`,
      onclick: () => insertPlaceholder(placeholder.key),
    }, `{${placeholder.key}}`)));

  // ---- YAML quick toggle ----
  const yamlArea = h('textarea', {
    class: 'input mono',
    id: 'bot-embed-yaml',
    rows: 16,
    spellcheck: 'false',
    'aria-label': 'Bot embed template as YAML',
    value: payloadToYamlText(draft.template),
    oninput: (e) => {
      st.botYamlError = null;
      const parsed = parseYamlSource(e.target.value);
      if (parsed.error) {
        st.botYamlError = parsed.error;
      } else {
        draft.template = parsed.payload;
      }
      yamlStatus.textContent = parsed.error ? parsed.error : 'Valid YAML. The preview updates when you click Save.';
      yamlStatus.style.setProperty('color', parsed.error ? 'var(--flesh-lite)' : 'var(--stone)');
    },
  });
  const yamlStatus = h('p', { class: 'field-hint', role: 'status', 'aria-live': 'polite', style: { color: 'var(--stone)' } }, 'Valid YAML.');
  if (st.botYamlError) {
    yamlStatus.textContent = st.botYamlError;
    yamlStatus.style.setProperty('color', 'var(--flesh-lite)');
  }

  // ---- Template actions ----
  async function save() {
    if (st.botBusy) return;
    const chars = payloadCharCount(draft.template);
    if (chars > MAX_TOTAL_CHARS) {
      ctx.toast(`This template is ${number(chars)} characters. Discord allows ${number(MAX_TOTAL_CHARS)}.`, 'error');
      return;
    }
    if (draft.enabled && !draft.template.embeds.some(hasEmbedVisual) && !draft.template.content.trim()) {
      ctx.toast('Add some text or embed content before turning the custom message on.', 'error');
      return;
    }
    st.botBusy = true;
    ctx.refresh();
    try {
      const template = draft.enabled ? wirePayload(draft.template) : wirePayload(current.template);
      const res = await ctx.put(`/bot-embeds/${selected.key}`, { enabled: draft.enabled, template });
      st.botDefs = Array.isArray(res?.defs) ? res.defs : st.botDefs;
      const updated = st.botDefs.find((def) => def.key === selected.key);
      if (updated) selectDef(updated);
      ctx.toast(draft.enabled ? 'Custom message saved.' : 'Custom message turned off. The default is used again.', 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.botBusy = false;
      ctx.refresh();
    }
  }

  async function reset() {
    if (st.botBusy) return;
    if (!confirm(`Reset “${selected.label ?? selected.key}” to Melon's default message?`)) return;
    st.botBusy = true;
    ctx.refresh();
    try {
      const res = await ctx.del(`/bot-embeds/${selected.key}`);
      st.botDefs = Array.isArray(res?.defs) ? res.defs : st.botDefs;
      const updated = st.botDefs.find((def) => def.key === selected.key);
      if (updated) selectDef(updated);
      ctx.toast('Reset to the default message.', 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.botBusy = false;
      ctx.refresh();
    }
  }

  async function syncLive() {
    if (st.botBusy) return;
    st.botBusy = true;
    st.botSync = null;
    ctx.refresh();
    try {
      const res = await ctx.post(`/bot-embeds/${selected.key}/sync`, {});
      st.botSync = {
        updated: Number(res?.updated ?? 0),
        skipped: Number(res?.skipped ?? 0),
        failed: Number(res?.failed ?? 0),
        errors: Array.isArray(res?.errors) ? res.errors : [],
      };
      const summary = `${st.botSync.updated} updated, ${st.botSync.skipped} skipped, ${st.botSync.failed} failed`;
      ctx.toast(`Live messages: ${summary}.`, st.botSync.failed > 0 ? 'error' : 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.botBusy = false;
      ctx.refresh();
    }
  }

  async function publishVerification() {
    if (st.botBusy) return;
    st.botBusy = true;
    ctx.refresh();
    try {
      const res = await ctx.post('/verification/publish', {});
      const where = res?.channelId ? ` in #${ctx.channel(res.channelId) ?? 'the verification channel'}` : '';
      ctx.toast(res?.updated ? `Verification panel updated${where}.` : `Verification panel published${where}.`, 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.botBusy = false;
      ctx.refresh();
    }
  }

  // ---- Editor fields (they write into draft.template) ----
  const embed = draft.template.embeds[0];
  const contentArea = track(h('textarea', {
    class: 'input',
    id: 'bot-embed-content',
    rows: 3,
    maxlength: 2000,
    placeholder: 'Message text outside the embed…',
    value: draft.template.content,
    oninput: (e) => {
      draft.template.content = e.target.value;
    },
  }));

  const textInput = (value, setter, opts = {}) => track(h('input', {
    class: 'input',
    type: opts.type ?? 'text',
    maxlength: opts.max ?? 1024,
    placeholder: opts.placeholder ?? '',
    value,
    'aria-label': opts.label ?? 'Template text',
    oninput: (e) => setter(e.target.value),
  }));

  let colorPicker;
  let colorReset;
  const hexInput = h('input', {
    class: 'input mono input-hex',
    value: embed.color ?? '',
    placeholder: ctx.color('primary'),
    maxlength: 7,
    pattern: '#[0-9a-fA-F]{6}',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'Embed color',
    oninput: (e) => {
      const value = e.target.value.trim();
      if (value === '') {
        embed.color = null;
        colorPicker.value = ctx.color('primary');
        colorReset.disabled = true;
      } else if (/^#[0-9a-f]{6}$/i.test(value)) {
        embed.color = value.toLowerCase();
        colorPicker.value = value.toLowerCase();
        colorReset.disabled = false;
      }
    },
  });
  colorPicker = h('input', {
    type: 'color',
    class: 'swatch',
    value: embed.color ?? ctx.color('primary'),
    'aria-label': 'Pick embed color',
    oninput: (e) => {
      embed.color = e.target.value.toLowerCase();
      hexInput.value = embed.color;
      colorReset.disabled = false;
    },
  });
  colorReset = button('Default', {
    kind: 'ghost',
    small: true,
    disabled: embed.color === null,
    onclick: () => {
      embed.color = null;
      hexInput.value = '';
      colorPicker.value = ctx.color('primary');
      colorReset.disabled = true;
    },
  });

  const timestampToggle = h('input', {
    type: 'checkbox',
    role: 'switch',
    class: 'switch',
    checked: embed.timestamp,
    'aria-label': 'Show a timestamp in the footer',
    onchange: (e) => {
      embed.timestamp = e.target.checked;
    },
  });

  const previewVarsNote = h('p', { class: 'field-hint', style: { color: 'var(--stone)' } },
    `Preview uses sample data: ${Object.entries(samples).slice(0, 4).map(([key, value]) => `{${key}} → ${value}`).join(', ')}.`);

  const editor = h('div', { style: { display: 'grid', gap: '16px' } },
    h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, selected.label ?? selected.key),
        h('p', { class: 'group-intro' }, selected.description ?? 'Change the message Melon posts for this feature.')),
      h('div', { class: 'group-body' },
        h('div', { class: 'field' },
          h('div', { class: 'field-text' },
            h('label', { class: 'field-label', for: 'bot-embed-enabled' }, 'Use a custom message'),
            h('p', { class: 'field-hint' }, 'When off, Melon posts its default message with your server colors and emojis.')),
          h('div', { class: 'field-control' },
            h('input', {
              type: 'checkbox',
              role: 'switch',
              class: 'switch',
              id: 'bot-embed-enabled',
              checked: draft.enabled,
              onchange: (e) => {
                draft.enabled = e.target.checked;
                ctx.refresh();
              },
            }))),
        h('div', { class: 'field' },
          h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'bot-embed-yaml-toggle' }, 'YAML mode')),
          h('div', { class: 'field-control' },
            h('input', {
              type: 'checkbox',
              role: 'switch',
              class: 'switch',
              id: 'bot-embed-yaml-toggle',
              checked: st.botYaml,
              onchange: (e) => {
                st.botYaml = e.target.checked;
                ctx.refresh();
              },
            }))),
        placeholders.length > 0 && h('div', { class: 'field field-stacked' },
          h('div', { class: 'field-text' },
            h('span', { class: 'field-label' }, 'Placeholders'),
            h('p', { class: 'field-hint' }, 'Click a text box, then a placeholder to insert it there. Hover a chip to see what it becomes.')),
          h('div', { class: 'field-control' }, chips)),
        h('div', { class: 'field field-stacked' },
          h('div', { class: 'action-row' },
            button(st.botBusy ? 'Saving…' : 'Save override', { kind: 'primary', icon: 'check', disabled: st.botBusy, onclick: save }),
            dirty && h('span', { class: 'muted', style: { fontSize: '13px' } }, 'Unsaved changes'),
            button('Reset to default', { kind: 'ghost', icon: 'rotate-ccw', disabled: st.botBusy || (!selected.override && !selected.enabled), onclick: reset }),
            selected.supportsLiveUpdate && button(st.botBusy ? 'Updating…' : 'Update live Discord messages', { kind: 'secondary', icon: 'refresh-cw', disabled: st.botBusy, onclick: syncLive, title: `Refresh ${number(selected.trackedCount ?? 0)} messages Melon already posted` }),
            selected.key === 'verification.panel' && button('Publish / update verification panel', { kind: 'secondary', icon: 'shield-check', disabled: st.botBusy, onclick: publishVerification }))),
        st.botSync && h('div', { class: 'field field-stacked' },
          alert(st.botSync.failed > 0 ? 'warn' : 'info', st.botSync.failed > 0 ? 'triangle-alert' : 'check',
            `Live update: ${number(st.botSync.updated)} updated, ${number(st.botSync.skipped)} skipped, ${number(st.botSync.failed)} failed.`,
            st.botSync.errors.length > 0 && h('ul', { class: 'fine', style: { margin: '6px 0 0', paddingLeft: '18px' } },
              st.botSync.errors.slice(0, 8).map((error) => h('li', null, typeof error === 'string' ? error : error.message ?? 'Unknown error')))))),
        h('div', { class: 'field field-stacked' },
          previewVarsNote)));

  if (st.botYaml) {
    editor.append(h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'YAML'),
        h('p', { class: 'group-intro' }, 'Paste YAML from the Embed Studio or from an AI chat. Unknown placeholders are left as typed.')),
      h('div', { class: 'group-body' },
        h('div', { class: 'field field-stacked' },
          h('div', { class: 'field-control' }, yamlArea),
          yamlStatus))));
  } else {
    editor.append(
      h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Message')),
        h('div', { class: 'group-body' },
          h('div', { class: 'field field-stacked' },
            h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'bot-embed-content' }, 'Message content')),
            h('div', { class: 'field-control' }, contentArea)))),
      h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Author')),
        h('div', { class: 'group-body' },
          h('div', { class: 'embed-row' },
            field({
              id: 'bot-author-name',
              label: 'Name',
              compact: true,
              control: textInput(embed.authorName, (value) => { embed.authorName = value; }, { max: 256, label: 'Author name' }),
            }),
            field({
              id: 'bot-author-icon',
              label: 'Icon URL',
              compact: true,
              control: textInput(embed.authorIcon, (value) => { embed.authorIcon = value; }, { type: 'url', label: 'Author icon URL' }),
            })))),
      h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Embed body')),
        h('div', { class: 'group-body' },
          h('div', { class: 'field field-stacked' },
            h('div', { class: 'field-text' }, h('label', { class: 'field-label' }, 'Title')),
            h('div', { class: 'field-control' }, textInput(embed.title, (value) => { embed.title = value; }, { max: 256, label: 'Embed title' }))),
          h('div', { class: 'field field-stacked' },
            h('div', { class: 'field-text' }, h('label', { class: 'field-label' }, 'Title link URL')),
            h('div', { class: 'field-control' }, textInput(embed.url, (value) => { embed.url = value; }, { type: 'url', label: 'Title link URL' }))),
          h('div', { class: 'field field-stacked' },
            h('div', { class: 'field-text' }, h('label', { class: 'field-label' }, 'Description')),
            h('div', { class: 'field-control' }, track(h('textarea', {
              class: 'input',
              rows: 5,
              maxlength: 4096,
              value: embed.description,
              'aria-label': 'Embed description',
              oninput: (e) => { embed.description = e.target.value; },
            })))),
          h('div', { class: 'field' },
            h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Color')),
            h('div', { class: 'field-control' },
              h('div', { class: 'color-control' }, colorPicker, hexInput, colorReset))))),
      h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Media & footer')),
        h('div', { class: 'group-body' },
          h('div', { class: 'embed-row' },
            field({ id: 'bot-thumb', label: 'Thumbnail URL', compact: true, control: textInput(embed.thumbnail, (value) => { embed.thumbnail = value; }, { type: 'url', label: 'Thumbnail URL' }) }),
            field({ id: 'bot-image', label: 'Image URL', compact: true, control: textInput(embed.image, (value) => { embed.image = value; }, { type: 'url', label: 'Image URL' }) })),
          h('div', { class: 'embed-row' },
            field({ id: 'bot-footer-text', label: 'Footer text', compact: true, control: textInput(embed.footerText, (value) => { embed.footerText = value; }, { max: 2048, label: 'Footer text' }) }),
            field({ id: 'bot-footer-icon', label: 'Footer icon URL', compact: true, control: textInput(embed.footerIcon, (value) => { embed.footerIcon = value; }, { type: 'url', label: 'Footer icon URL' }) })),
          h('div', { class: 'field' },
            h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Timestamp')),
            h('div', { class: 'field-control' }, timestampToggle)))),
      fieldsEditor(draft, repaint));

    const buttons = draft.template.buttons ?? [];
    if (buttons.length > 0) {
      editor.append(h('section', { class: 'group' },
        h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Buttons')),
        h('div', { class: 'group-body' },
          buttons.map((item, index) => h('div', { class: 'field field-stacked' },
            h('span', { class: 'field-label' }, `Button ${index + 1}`),
            h('div', { class: 'action-row' },
              h('span', { class: 'badge badge-muted' }, item.style ?? 'link'),
              h('span', null, item.label || '(empty)'),
              item.url && h('span', { class: 'muted', style: { fontSize: '12px' } }, item.url)))))));
    }
  }

  const dirtyNote = dirty ? h('p', { class: 'muted', style: { fontSize: '13px' } }, 'You have unsaved changes on this message.') : null;

  return h('div', { class: 'bot-embeds', style: { display: 'flex', flexWrap: 'wrap', gap: '20px', alignItems: 'flex-start' } },
    h('div', { style: { display: 'grid', gap: '12px', flex: '0 1 300px', minWidth: '0', alignSelf: 'flex-start', position: 'sticky', top: '24px' } },
      pills,
      search,
      list,
      dirtyNote),
    h('div', { class: 'page-grid', style: { flex: '1 1 620px', minWidth: '0' } },
      editor,
      h('aside', { class: 'stage', 'aria-label': 'Bot embed preview' },
        h('div', { class: 'stage-head' },
          h('h2', { class: 'pixel' }, 'In Discord'),
          h('p', { class: 'stage-sub mono' }, `${number(payloadCharCount(draft.template))} / ${number(MAX_TOTAL_CHARS)} chars`)),
        renderMultiEmbedPreview(ctx, draft.template, {
          identity: ctx.bot,
          vars: samples,
          channelNote: false,
          emptyText: 'Add text to see how this message looks in Discord.',
        }))));
}
