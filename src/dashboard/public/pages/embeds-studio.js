// Embed Studio: the five-view workspace (visual editor, YAML, scanner, webhooks and bot embeds).
// CSP-strict ES module: all DOM through h(), dynamic styles through CSSOM, no third-party hosts.
import { ago, alert, button, channelOptions, clone, h, icon, number, same } from '/ui.js';
import { refocus } from '/motion.js';
import {
  BUTTON_STYLES,
  MAX_BUTTONS,
  MAX_CONTENT,
  MAX_EMBEDS,
  MAX_FIELDS,
  MAX_TOTAL_CHARS,
  embedCharCount,
  emptyButton,
  emptyEmbed,
  emptyPayload,
  normalizePayload,
  optionNodes,
  payloadCharCount,
  payloadHasContent,
  payloadTitle,
  payloadToYamlText,
  renderMultiEmbedPreview,
  renderYamlEditor,
  STARTER_YAML,
  wirePayload,
  downloadText,
} from './embeds-yaml-ui.js';
import { renderScannerTab } from './embeds-scanner-ui.js';
import { renderWebhooksTab } from './embeds-webhooks-ui.js';
import { renderBotEmbedsTab } from './embeds-bot-ui.js';

export { renderMultiEmbedPreview } from './embeds-yaml-ui.js';

const MAX_TEMPLATES = 25;
const MAX_HISTORY = 50;
const TEMPLATE_NAME_MAX = 80;

const TABS = [
  ['editor', 'Editor', 'pencil'],
  ['yaml', 'YAML', 'code'],
  ['scanner', 'Scanner', 'search'],
  ['webhooks', 'Webhooks', 'link'],
  ['bot', 'Bot embeds', 'bot'],
];

// Starter presets, used when the server does not send its own list.
function fallbackPresets() {
  const make = (id, name, embed) => ({ id, name, payload: { content: '', embeds: [{ ...emptyEmbed(), ...embed }], components: [] } });
  return [
    make('announcement', 'Announcement', {
      title: 'Announcement',
      description: '**Something new is here.**\n\nWrite the short version here, then add the details in a field below.',
      color: '#8fd14f',
      footerText: 'Thanks for being here',
      fields: [{ name: 'Details', value: 'Add the who, what and when.', inline: false }],
    }),
    make('rules', 'Rules', {
      title: 'Server rules',
      description: '1. Be kind to everyone.\n2. Keep chat on topic.\n3. No spam or self-promotion.\n4. Follow the Discord Terms of Service.',
      color: '#e0b25c',
      footerText: 'Breaking a rule can lead to a timeout',
    }),
    make('welcome', 'Welcome', {
      title: 'Welcome to {server}, {user.name}!',
      description: 'Say hello and read the rules. We are glad you are here.',
      color: '#7fd0e8',
      footerText: '{server} · {member_count} members',
    }),
    make('support', 'Support', {
      title: 'Need help?',
      description: 'Open a ticket and describe what you need. A staff member replies as soon as they can.',
      color: '#8fd14f',
      footerText: 'Please do not ping staff directly',
    }),
    make('event', 'Event', {
      title: 'Event this week',
      description: '**When:** Saturday, 8 PM\n**Where:** The event voice channel\n**Prize:** A server role',
      color: '#c792ea',
      footerText: 'See you there',
    }),
    make('changelog', 'Changelog', {
      title: 'Changelog',
      description: '**Added**\n• A new thing\n\n**Fixed**\n• An old problem',
      color: '#7fd0e8',
      footerText: 'Updated just now',
    }),
  ];
}

const localKey = (ctx) => `melon:embed-draft:${ctx.data.guild.id}`;

function readLocalDraft(ctx) {
  try {
    const raw = JSON.parse(localStorage.getItem(localKey(ctx)) ?? 'null');
    if (!raw || !raw.payload) return null;
    return { payload: normalizePayload(raw.payload), at: Number(raw.at ?? 0) };
  } catch {
    return null;
  }
}

function writeLocalDraft(ctx, payload) {
  try {
    localStorage.setItem(localKey(ctx), JSON.stringify({ payload, at: Date.now() }));
  } catch {
    // A full storage bucket only costs the local copy; the server draft still saves.
  }
}

function firstChannel(ctx) {
  return channelOptions(ctx.data).flatMap((group) => group.options ?? []).find((option) => !option.disabled)?.value ?? '';
}

function defaultState(ctx) {
  const st = ctx.ui.embedsStudio ??= {};
  const defaults = {
    tab: 'editor',
    loaded: false,
    loading: false,
    error: null,
    templates: [],
    sent: [],
    presets: [],
    draft: emptyPayload(),
    channelId: firstChannel(ctx),
    sendLabel: '',
    mode: 'bot',
    webhookId: '',
    webhookUsername: '',
    webhookAvatarUrl: '',
    useServerProfile: false,
    editing: null,
    activeIndex: 0,
    split: false,
    yaml: null,
    yamlStale: false,
    undo: [],
    redo: [],
    busy: false,
    saveStatus: 'idle',
    savedAt: 0,
    templateId: '',
    templateName: '',
    presetId: '',
    webhooks: [],
    webhooksLoaded: false,
    webhooksLoading: false,
    webhooksCanManage: true,
    webhooksGuildName: ctx.data.guild.name,
    webhooksGuildIcon: '',
  };
  for (const [key, value] of Object.entries(defaults)) if (st[key] === undefined) st[key] = value;
  return st;
}

// ---- Autosave, history and status -----------------------------------------------------------

let saveTimer;
let statusTargets = [];
let historyBase = null;
let historyTimer;

function paintStatus(st) {
  const text = st.saveStatus === 'saving'
    ? 'Saving draft…'
    : st.saveStatus === 'saved'
      ? 'Draft saved'
      : st.saveStatus === 'error'
        ? 'Draft kept in this browser only'
        : 'Draft saves as you type';
  for (const node of statusTargets) {
    if (!node.isConnected) continue;
    node.textContent = text;
    node.style.setProperty('color', st.saveStatus === 'error' ? 'var(--gold)' : 'var(--stone-dim)');
  }
}

function queueSave(ctx, st) {
  if (!st.loaded) return;
  st.saveStatus = 'saving';
  paintStatus(st);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    writeLocalDraft(ctx, st.draft);
    try {
      const res = await ctx.put('/embeds/draft', { payload: wirePayload(st.draft) });
      st.savedAt = Number(res?.updatedAt ?? Date.now());
      st.saveStatus = 'saved';
    } catch {
      st.saveStatus = 'error';
    }
    paintStatus(st);
  }, 700);
}

function record(st, prev, { immediate = false } = {}) {
  if (same(prev, st.draft)) return;
  if (!historyBase) historyBase = clone(prev);
  clearTimeout(historyTimer);
  const flush = () => {
    if (!historyBase) return;
    if (!same(historyBase, st.draft)) {
      st.undo.push(historyBase);
      while (st.undo.length > MAX_HISTORY) st.undo.shift();
      st.redo = [];
    }
    historyBase = null;
  };
  if (immediate) flush();
  else historyTimer = setTimeout(flush, 550);
}

function flushHistory(st) {
  if (!historyBase) return;
  clearTimeout(historyTimer);
  if (!same(historyBase, st.draft)) {
    st.undo.push(historyBase);
    while (st.undo.length > MAX_HISTORY) st.undo.shift();
    st.redo = [];
  }
  historyBase = null;
}

function undo(ctx, st) {
  flushHistory(st);
  if (st.undo.length === 0) return;
  st.redo.push(clone(st.draft));
  st.draft = st.undo.pop();
  st.yamlStale = true;
  st.activeIndex = Math.min(st.activeIndex, st.draft.embeds.length - 1);
  queueSave(ctx, st);
  ctx.refresh();
}

function redo(ctx, st) {
  flushHistory(st);
  if (st.redo.length === 0) return;
  st.undo.push(clone(st.draft));
  st.draft = st.redo.pop();
  st.yamlStale = true;
  st.activeIndex = Math.min(st.activeIndex, st.draft.embeds.length - 1);
  queueSave(ctx, st);
  ctx.refresh();
}

// ---- Loading --------------------------------------------------------------------------------

function normalizeTemplates(list) {
  if (!Array.isArray(list)) return [];
  return list.map((template) => ({
    id: template?.id,
    name: String(template?.name ?? 'Untitled template'),
    payload: normalizePayload(template?.payload ?? template),
  })).filter((template) => template.id !== undefined && template.id !== null);
}

function normalizePresets(list) {
  const presetList = Array.isArray(list) && list.length > 0 ? list : fallbackPresets();
  return presetList.map((preset, index) => ({
    id: String(preset?.id ?? preset?.key ?? preset?.name ?? index),
    name: String(preset?.name ?? preset?.label ?? `Preset ${index + 1}`),
    payload: normalizePayload(preset?.payload ?? preset),
  }));
}

function normalizeSent(list) {
  if (!Array.isArray(list)) return [];
  return list.map((entry) => ({
    channelId: String(entry?.channelId ?? ''),
    messageId: String(entry?.messageId ?? ''),
    label: String(entry?.label ?? 'Embed'),
    sentAt: Number(entry?.sentAt ?? 0),
    payload: normalizePayload(entry?.payload ?? {}),
  })).filter((entry) => entry.channelId && entry.messageId);
}

async function loadStudio(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  ctx.refresh();
  try {
    const res = await ctx.fetch('/embeds');
    st.templates = normalizeTemplates(res?.templates);
    st.sent = normalizeSent(res?.sent);
    st.presets = normalizePresets(res?.presets);
    const local = readLocalDraft(ctx);
    const serverAt = Number(res?.draftUpdatedAt ?? 0);
    const serverDraft = res?.draft ? normalizePayload(res.draft.payload ?? res.draft) : null;
    if (local && (!serverDraft || local.at > serverAt)) st.draft = local.payload;
    else if (serverDraft) st.draft = serverDraft;
    st.loaded = true;
  } catch (error) {
    st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

async function ensureWebhooks(ctx, st) {
  if (st.webhooksLoaded || st.webhooksLoading) return;
  st.webhooksLoading = true;
  try {
    const res = await ctx.fetch('/webhooks');
    st.webhooks = Array.isArray(res?.webhooks) ? res.webhooks : [];
    st.webhooksCanManage = res?.canManage !== false;
    st.webhooksGuildName = res?.guildName ?? ctx.data.guild.name;
    st.webhooksGuildIcon = res?.guildIcon ?? '';
    st.webhooksLoaded = true;
  } catch {
    st.webhooksLoaded = false;
  } finally {
    st.webhooksLoading = false;
    ctx.refresh();
  }
}

// ---- Identity and preview -------------------------------------------------------------------

function webhookOf(st) {
  return st.webhooks.find((webhook) => String(webhook.id) === String(st.webhookId)) ?? null;
}

function previewIdentity(ctx, st) {
  if (st.mode !== 'webhook') return ctx.bot;
  const webhook = webhookOf(st);
  const serverName = st.webhooksGuildName || ctx.data.guild.name;
  const serverIcon = st.webhooksGuildIcon || ctx.data.guild.icon || ctx.bot.avatar;
  const name = st.webhookUsername.trim()
    || (st.useServerProfile ? serverName : webhook?.name)
    || serverName
    || 'Webhook';
  const avatar = st.webhookAvatarUrl.trim()
    || (st.useServerProfile ? serverIcon : webhook?.avatarUrl)
    || ctx.bot.avatar;
  return { name, avatar, bot: false };
}

function previewMessage(ctx, st) {
  const identity = previewIdentity(ctx, st);
  const notes = [];
  if (st.mode === 'webhook' && !st.webhookId) notes.push('No webhook picked yet');
  if (st.editing) notes.push(`Editing the message in #${ctx.channel(st.editing.channelId) ?? 'deleted-channel'}`);
  return renderMultiEmbedPreview(ctx, st.draft, {
    channelId: st.channelId,
    identity,
    footnote: notes.length > 0 ? notes.join(' · ') : null,
    emptyText: 'Add message text or embed content to preview it here.',
  });
}

function buildPreview(ctx, st) {
  const body = h('div', { class: 'stage-body' });
  const activeCount = h('p', { class: 'stage-count mono' });
  const totalCount = h('p', { class: 'stage-count mono' });

  const paint = () => {
    body.replaceChildren(previewMessage(ctx, st));
    const embed = st.draft.embeds[st.activeIndex] ?? st.draft.embeds[0] ?? emptyEmbed();
    const activeChars = embedCharCount(embed);
    const total = payloadCharCount(st.draft);
    activeCount.textContent = `Embed ${st.activeIndex + 1}: ${number(activeChars)} chars`;
    totalCount.textContent = `${number(total)} / ${number(MAX_TOTAL_CHARS)} total`;
    totalCount.classList.toggle('is-warn', total > MAX_TOTAL_CHARS * 0.87 && total <= MAX_TOTAL_CHARS);
    totalCount.classList.toggle('is-over', total > MAX_TOTAL_CHARS);
  };
  paint();

  const aside = h('aside', { class: 'stage', 'aria-label': 'Discord preview' },
    h('div', { class: 'stage-head' },
      h('h2', { class: 'pixel' }, 'In Discord'),
      h('p', { class: 'stage-sub' }, st.mode === 'webhook' ? 'Sent by a webhook' : 'Sent by Melon')),
    h('div', { class: 'action-row', style: { justifyContent: 'space-between' } }, activeCount, totalCount),
    body);
  return { aside, paint, body };
}

// ---- Small form helpers ---------------------------------------------------------------------

const selectValue = (select, value) => {
  select.value = value;
  if (select.value !== value) select.value = '';
  return select;
};

function labeled(id, label, ...controls) {
  return h('div', { class: 'field field-stacked' },
    h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: id }, label)),
    h('div', { class: 'field-control' }, controls));
}

function compactField(id, label, control) {
  return h('div', { class: 'field field-compact field-stacked' },
    h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: id }, label)),
    h('div', { class: 'field-control' }, control));
}

const smallIcon = (iconName, label, onclick, { disabled = false, kind = 'ghost' } = {}) => button(null, { kind, small: true, icon: iconName, aria: label, title: label, onclick, disabled });

// ---- Editor tab -----------------------------------------------------------------------------

function renderEditorTab(ctx, st) {
  const preview = buildPreview(ctx, st);
  const index = Math.min(st.activeIndex, st.draft.embeds.length - 1);
  const embed = st.draft.embeds[index];

  statusTargets = [];
  const statusNode = h('span', { class: 'embed-draft-status', style: { fontSize: '12px', color: 'var(--stone-dim)' } });
  statusTargets.push(statusNode);
  paintStatus(st);

  function apply(fn, { structural = false, animate = false } = {}) {
    const prev = clone(st.draft);
    fn(st.draft);
    if (same(prev, st.draft)) return;
    record(st, prev, { immediate: structural });
    st.yamlStale = true;
    if (structural) {
      ctx.refresh();
      return;
    }
    queueSave(ctx, st);
    preview.paint();
    if (animate) refocus(preview.body);
  }

  const toolbar = h('div', { class: 'action-row', style: { justifyContent: 'space-between', gap: '10px 16px', marginBottom: '16px' } },
    h('div', { class: 'action-row' },
      button('Undo', { kind: 'ghost', icon: 'arrow-left', small: true, disabled: st.undo.length === 0, onclick: () => undo(ctx, st), title: 'Undo (Ctrl+Z)' }),
      button('Redo', { kind: 'ghost', icon: 'arrow-left', small: true, disabled: st.redo.length === 0, onclick: () => redo(ctx, st), title: 'Redo (Ctrl+Y)', aria: 'Redo' }),
      h('label', { class: 'embed-inline-toggle' },
        h('input', {
          type: 'checkbox',
          role: 'switch',
          class: 'switch',
          checked: st.split,
          'aria-label': 'Show the YAML editor beside the visual editor',
          onchange: (e) => {
            st.split = e.target.checked;
            if (st.split && st.yamlStale) {
              st.yaml = payloadToYamlText(st.draft);
              st.yamlStale = false;
            }
            ctx.refresh();
          },
        }),
        h('span', null, 'Split YAML'))),
    statusNode);

  // ---- Embed switcher ----
  const switcher = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Embeds in this message', style: { margin: '0', borderBottom: '0', flexWrap: 'wrap' } },
    st.draft.embeds.map((item, position) => h('button', {
      type: 'button',
      role: 'tab',
      class: 'tab',
      'aria-selected': String(position === index),
      tabindex: position === index ? '0' : '-1',
      onclick: () => {
        st.activeIndex = position;
        ctx.refresh();
      },
    }, `Embed ${position + 1}`)));

  const addEmbed = () => apply((draft) => {
    draft.embeds.push(emptyEmbed());
    st.activeIndex = draft.embeds.length - 1;
  }, { structural: true });

  const duplicateEmbed = () => apply((draft) => {
    if (draft.embeds.length >= MAX_EMBEDS) return;
    draft.embeds.splice(index + 1, 0, clone(embed));
    st.activeIndex = index + 1;
  }, { structural: true });

  const moveEmbed = (step) => apply((draft) => {
    const next = index + step;
    if (next < 0 || next >= draft.embeds.length) return;
    [draft.embeds[index], draft.embeds[next]] = [draft.embeds[next], draft.embeds[index]];
    st.activeIndex = next;
  }, { structural: true });

  const deleteEmbed = () => apply((draft) => {
    if (draft.embeds.length <= 1) return;
    draft.embeds.splice(index, 1);
    st.activeIndex = Math.max(0, index - 1);
  }, { structural: true });

  const embedBar = h('div', { class: 'embed-switcher', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', padding: '10px 14px', border: '1px solid var(--line)', background: 'var(--panel)', marginBottom: '16px' } },
    switcher,
    h('div', { class: 'action-row', style: { marginLeft: 'auto' } },
      button('Add embed', { kind: 'ghost', icon: 'plus', small: true, disabled: st.draft.embeds.length >= MAX_EMBEDS, onclick: addEmbed }),
      smallIcon('copy', 'Duplicate this embed', duplicateEmbed, { disabled: st.draft.embeds.length >= MAX_EMBEDS }),
      smallIcon('chevron-up', 'Move this embed left', () => moveEmbed(-1), { disabled: index === 0 }),
      smallIcon('chevron-down', 'Move this embed right', () => moveEmbed(1), { disabled: index === st.draft.embeds.length - 1 }),
      smallIcon('trash-2', 'Delete this embed', deleteEmbed, { disabled: st.draft.embeds.length <= 1 })));

  // ---- Message ----
  const contentArea = h('textarea', {
    class: 'input',
    id: 'studio-content',
    rows: 3,
    maxlength: MAX_CONTENT,
    placeholder: 'Optional text above the embed…',
    value: st.draft.content,
    oninput: (e) => apply((draft) => { draft.content = e.target.value; }),
  });

  const messageGroup = h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Message'),
      h('p', { class: 'group-intro' }, 'Text outside the embed. Mentions for users and roles work; @everyone is never pinged.')),
    h('div', { class: 'group-body' },
      labeled('studio-content', 'Message content', contentArea),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Message characters')),
        h('div', { class: 'field-control' }, h('span', { class: 'mono muted', style: { fontSize: '12px' } }, `${number(st.draft.content.length)} / ${number(MAX_CONTENT)}`)))));

  // ---- Author ----
  const authorGroup = h('section', { class: 'group' },
    h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Author')),
    h('div', { class: 'group-body' },
      h('div', { class: 'embed-row' },
        compactField('studio-author-name', 'Name', h('input', {
          class: 'input',
          id: 'studio-author-name',
          type: 'text',
          maxlength: 256,
          placeholder: 'Server announcements',
          value: embed.authorName,
          oninput: (e) => apply((draft) => { draft.embeds[index].authorName = e.target.value; }),
        })),
        compactField('studio-author-url', 'Link URL', h('input', {
          class: 'input',
          id: 'studio-author-url',
          type: 'url',
          maxlength: 2048,
          placeholder: 'https://example.com',
          value: embed.authorUrl,
          oninput: (e) => apply((draft) => { draft.embeds[index].authorUrl = e.target.value; }),
        }))),
      labeled('studio-author-icon', 'Icon URL', h('input', {
        class: 'input',
        id: 'studio-author-icon',
        type: 'url',
        maxlength: 2048,
        placeholder: 'https://cdn.discordapp.com/…',
        value: embed.authorIcon,
        oninput: (e) => apply((draft) => { draft.embeds[index].authorIcon = e.target.value; }),
      }))));

  // ---- Body ----
  let colorPicker;
  let colorReset;
  const hexInput = h('input', {
    class: 'input mono input-hex',
    id: 'studio-color-hex',
    value: embed.color ?? '',
    placeholder: ctx.color('primary'),
    maxlength: 7,
    pattern: '#[0-9a-fA-F]{6}',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'Embed color hex',
    oninput: (e) => {
      const value = e.target.value.trim();
      if (value === '') {
        apply((draft) => { draft.embeds[index].color = null; });
        colorPicker.value = ctx.color('primary');
        colorReset.disabled = true;
      } else if (/^#[0-9a-f]{6}$/i.test(value)) {
        apply((draft) => { draft.embeds[index].color = value.toLowerCase(); });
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
      apply((draft) => { draft.embeds[index].color = e.target.value.toLowerCase(); });
      hexInput.value = e.target.value.toLowerCase();
      colorReset.disabled = false;
    },
  });
  colorReset = button('Default', {
    kind: 'ghost',
    small: true,
    disabled: embed.color === null,
    title: `Back to ${ctx.color('primary')}`,
    onclick: () => {
      apply((draft) => { draft.embeds[index].color = null; });
      hexInput.value = '';
      colorPicker.value = ctx.color('primary');
      colorReset.disabled = true;
    },
  });

  const description = h('textarea', {
    class: 'input',
    id: 'studio-description',
    rows: 6,
    maxlength: 4096,
    placeholder: 'The main text of the embed. Discord markdown works here.',
    value: embed.description,
    oninput: (e) => apply((draft) => { draft.embeds[index].description = e.target.value; }),
  });

  const bodyGroup = h('section', { class: 'group' },
    h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Embed body')),
    h('div', { class: 'group-body' },
      h('div', { class: 'embed-row' },
        compactField('studio-title', 'Title', h('input', {
          class: 'input',
          id: 'studio-title',
          type: 'text',
          maxlength: 256,
          placeholder: 'Welcome to the server',
          value: embed.title,
          oninput: (e) => apply((draft) => { draft.embeds[index].title = e.target.value; }),
        })),
        compactField('studio-url', 'Title link', h('input', {
          class: 'input',
          id: 'studio-url',
          type: 'url',
          maxlength: 2048,
          placeholder: 'https://example.com',
          value: embed.url,
          oninput: (e) => apply((draft) => { draft.embeds[index].url = e.target.value; }),
        }))),
      labeled('studio-description', 'Description', description),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('span', { class: 'field-label' }, 'Color'),
          h('p', { class: 'field-hint' }, 'The bar on the left of the embed.')),
        h('div', { class: 'field-control' }, h('div', { class: 'color-control' }, colorPicker, hexInput, colorReset)))));

  // ---- Fields ----
  const fieldsGroup = h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Fields'),
      h('p', { class: 'group-intro' }, `Name and value pairs, up to ${MAX_FIELDS}. Inline fields sit side by side.`)),
    h('div', { class: 'group-body' },
      embed.fields.length === 0 && h('div', { class: 'field field-stacked' }, h('p', { class: 'empty' }, 'No fields yet.')),
      embed.fields.map((item, position) => h('div', { class: 'embed-field-card' },
        h('div', { class: 'embed-field-head' },
          h('span', { class: 'field-label' }, `Field ${position + 1}`),
          h('div', { class: 'action-row' },
            h('label', { class: 'embed-inline-toggle' },
              h('input', {
                type: 'checkbox',
                role: 'switch',
                class: 'switch',
                checked: item.inline,
                'aria-label': `Field ${position + 1} inline`,
                onchange: (e) => apply((draft) => { draft.embeds[index].fields[position].inline = e.target.checked; }, { structural: true }),
              }),
              h('span', null, 'Inline')),
            smallIcon('chevron-up', `Move field ${position + 1} up`, () => apply((draft) => {
              const list = draft.embeds[index].fields;
              if (position === 0) return;
              [list[position], list[position - 1]] = [list[position - 1], list[position]];
            }, { structural: true }), { disabled: position === 0 }),
            smallIcon('chevron-down', `Move field ${position + 1} down`, () => apply((draft) => {
              const list = draft.embeds[index].fields;
              if (position === list.length - 1) return;
              [list[position], list[position + 1]] = [list[position + 1], list[position]];
            }, { structural: true }), { disabled: position === embed.fields.length - 1 }),
            smallIcon('copy', `Duplicate field ${position + 1}`, () => apply((draft) => {
              if (draft.embeds[index].fields.length >= MAX_FIELDS) return;
              draft.embeds[index].fields.splice(position + 1, 0, clone(item));
            }, { structural: true }), { disabled: embed.fields.length >= MAX_FIELDS }),
            smallIcon('trash-2', `Remove field ${position + 1}`, () => apply((draft) => {
              draft.embeds[index].fields.splice(position, 1);
            }, { structural: true })))),
        h('input', {
          class: 'input',
          type: 'text',
          maxlength: 256,
          placeholder: 'Field name',
          value: item.name,
          'aria-label': `Field ${position + 1} name`,
          oninput: (e) => apply((draft) => { draft.embeds[index].fields[position].name = e.target.value; }),
        }),
        h('textarea', {
          class: 'input',
          rows: 2,
          maxlength: 1024,
          placeholder: 'Field value',
          value: item.value,
          'aria-label': `Field ${position + 1} value`,
          oninput: (e) => apply((draft) => { draft.embeds[index].fields[position].value = e.target.value; }),
        }))),
      h('div', { class: 'field field-stacked' },
        button('Add field', {
          kind: 'secondary',
          icon: 'plus',
          small: true,
          disabled: embed.fields.length >= MAX_FIELDS,
          onclick: () => apply((draft) => { draft.embeds[index].fields.push({ name: '', value: '', inline: false }); }, { structural: true }),
        }))));

  // ---- Media & footer ----
  const timestampToggle = h('input', {
    type: 'checkbox',
    role: 'switch',
    class: 'switch',
    id: 'studio-timestamp',
    checked: embed.timestamp,
    onchange: (e) => apply((draft) => { draft.embeds[index].timestamp = e.target.checked; }, { structural: true }),
  });
  const timestampAt = h('input', {
    class: 'input mono',
    id: 'studio-timestamp-at',
    type: 'datetime-local',
    value: embed.timestampAt ? embed.timestampAt.slice(0, 16) : '',
    oninput: (e) => apply((draft) => {
      const value = e.target.value;
      draft.embeds[index].timestampAt = value ? new Date(value).toISOString() : '';
    }),
  });

  const mediaGroup = h('section', { class: 'group' },
    h('header', { class: 'group-head' }, h('h2', { class: 'group-title pixel' }, 'Media & footer')),
    h('div', { class: 'group-body' },
      h('div', { class: 'embed-row' },
        compactField('studio-thumbnail', 'Thumbnail URL', h('input', {
          class: 'input',
          id: 'studio-thumbnail',
          type: 'url',
          maxlength: 2048,
          placeholder: 'Small image on the right',
          value: embed.thumbnail,
          oninput: (e) => apply((draft) => { draft.embeds[index].thumbnail = e.target.value; }),
        })),
        compactField('studio-image', 'Image URL', h('input', {
          class: 'input',
          id: 'studio-image',
          type: 'url',
          maxlength: 2048,
          placeholder: 'Large image below the text',
          value: embed.image,
          oninput: (e) => apply((draft) => { draft.embeds[index].image = e.target.value; }),
        }))),
      h('div', { class: 'embed-row' },
        compactField('studio-footer-text', 'Footer text', h('input', {
          class: 'input',
          id: 'studio-footer-text',
          type: 'text',
          maxlength: 2048,
          placeholder: 'Footer text',
          value: embed.footerText,
          oninput: (e) => apply((draft) => { draft.embeds[index].footerText = e.target.value; }),
        })),
        compactField('studio-footer-icon', 'Footer icon URL', h('input', {
          class: 'input',
          id: 'studio-footer-icon',
          type: 'url',
          maxlength: 2048,
          placeholder: 'https://cdn.discordapp.com/…',
          value: embed.footerIcon,
          oninput: (e) => apply((draft) => { draft.embeds[index].footerIcon = e.target.value; }),
        }))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('label', { class: 'field-label', for: 'studio-timestamp' }, 'Timestamp'),
          h('p', { class: 'field-hint' }, 'Adds the time to the footer.')),
        h('div', { class: 'field-control' }, timestampToggle)),
      embed.timestamp && labeled('studio-timestamp-at', 'Custom date and time (optional)', timestampAt)));

  // ---- Buttons ----
  const buttons = st.draft.buttons;
  const componentsGroup = h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Buttons'),
      h('p', { class: 'group-intro' }, `Up to ${MAX_BUTTONS} buttons in one row. Link buttons open a URL; the other styles need a custom ID the bot understands.`)),
    h('div', { class: 'group-body' },
      buttons.length === 0 && h('div', { class: 'field field-stacked' }, h('p', { class: 'empty' }, 'No buttons yet.')),
      buttons.map((item, buttonIndex) => h('div', { class: 'embed-field-card' },
        h('div', { class: 'embed-field-head' },
          h('span', { class: 'field-label' }, `Button ${buttonIndex + 1}`),
          h('div', { class: 'action-row' },
            smallIcon('chevron-up', `Move button ${buttonIndex + 1} left`, () => apply((draft) => {
              const list = draft.buttons;
              if (buttonIndex === 0) return;
              [list[buttonIndex], list[buttonIndex - 1]] = [list[buttonIndex - 1], list[buttonIndex]];
            }, { structural: true }), { disabled: buttonIndex === 0 }),
            smallIcon('chevron-down', `Move button ${buttonIndex + 1} right`, () => apply((draft) => {
              const list = draft.buttons;
              if (buttonIndex === list.length - 1) return;
              [list[buttonIndex], list[buttonIndex + 1]] = [list[buttonIndex + 1], list[buttonIndex]];
            }, { structural: true }), { disabled: buttonIndex === buttons.length - 1 }),
            smallIcon('copy', `Duplicate button ${buttonIndex + 1}`, () => apply((draft) => {
              if (draft.buttons.length >= MAX_BUTTONS) return;
              draft.buttons.splice(buttonIndex + 1, 0, clone(item));
            }, { structural: true }), { disabled: buttons.length >= MAX_BUTTONS }),
            smallIcon('trash-2', `Remove button ${buttonIndex + 1}`, () => apply((draft) => {
              draft.buttons.splice(buttonIndex, 1);
            }, { structural: true })))),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-end' } },
          h('div', { style: { display: 'grid', gap: '6px', flex: '0 1 120px' } },
            h('span', { class: 'field-label', style: { fontSize: '13px', color: 'var(--stone)' } }, 'Style'),
            (() => {
              const select = h('select', {
                class: 'select',
                'aria-label': `Button ${buttonIndex + 1} style`,
                onchange: (e) => apply((draft) => {
                  draft.buttons[buttonIndex].style = e.target.value;
                }, { structural: true }),
              }, BUTTON_STYLES.map((style) => h('option', { value: style.value }, style.label)));
              return selectValue(select, item.style);
            })()),
          h('div', { style: { display: 'grid', gap: '6px', flex: '1 1 200px', minWidth: '0' } },
            h('span', { class: 'field-label', style: { fontSize: '13px', color: 'var(--stone)' } }, 'Label'),
            h('input', {
              class: 'input',
              type: 'text',
              maxlength: 80,
              placeholder: 'Button label',
              value: item.label,
              'aria-label': `Button ${buttonIndex + 1} label`,
              oninput: (e) => apply((draft) => {
                draft.buttons[buttonIndex].label = e.target.value;
              }),
            })),
          h('div', { style: { display: 'grid', gap: '6px', flex: '1 1 200px', minWidth: '0' } },
            h('span', { class: 'field-label', style: { fontSize: '13px', color: 'var(--stone)' } }, item.style === 'link' ? 'URL' : 'Custom ID'),
            h('input', {
              class: 'input',
              type: item.style === 'link' ? 'url' : 'text',
              maxlength: 2048,
              placeholder: item.style === 'link' ? 'https://example.com' : 'ticket:open',
              value: item.style === 'link' ? item.url : item.customId,
              'aria-label': `Button ${buttonIndex + 1} target`,
              oninput: (e) => apply((draft) => {
                const target = draft.buttons[buttonIndex];
                if (target.style === 'link') target.url = e.target.value;
                else target.customId = e.target.value;
              }),
            })),
          h('div', { style: { display: 'grid', gap: '6px', flex: '0 1 100px' } },
            h('span', { class: 'field-label', style: { fontSize: '13px', color: 'var(--stone)' } }, 'Emoji'),
            h('input', {
              class: 'input',
              type: 'text',
              maxlength: 32,
              placeholder: '🎉',
              value: item.emoji,
              'aria-label': `Button ${buttonIndex + 1} emoji`,
              oninput: (e) => apply((draft) => { draft.buttons[buttonIndex].emoji = e.target.value; }),
            })),
          h('label', { class: 'embed-inline-toggle', style: { paddingBottom: '10px', flex: '0 0 auto' } },
            h('input', {
              type: 'checkbox',
              role: 'switch',
              class: 'switch',
              checked: item.disabled,
              'aria-label': `Button ${buttonIndex + 1} disabled`,
              onchange: (e) => apply((draft) => { draft.buttons[buttonIndex].disabled = e.target.checked; }, { structural: true }),
            }),
            h('span', null, 'Disabled'))))),
      h('div', { class: 'field field-stacked' },
        button('Add button', {
          kind: 'secondary',
          icon: 'plus',
          small: true,
          disabled: buttons.length >= MAX_BUTTONS,
          onclick: () => apply((draft) => { draft.buttons.push(emptyButton()); }, { structural: true }),
        }))));

  // ---- Templates & presets ----
  const templateSelect = selectValue(h('select', {
    class: 'select',
    id: 'studio-template-pick',
    disabled: st.busy || st.loading,
    onchange: (e) => {
      const id = e.target.value;
      st.templateId = id;
      const found = st.templates.find((template) => String(template.id) === id);
      if (found) {
        st.templateName = found.name;
        st.draft = clone(found.payload);
        st.activeIndex = 0;
        st.yamlStale = true;
        st.editing = null;
        queueSave(ctx, st);
        ctx.refresh();
      }
    },
  },
  h('option', { value: '' }, st.loading ? 'Loading templates…' : st.templates.length ? 'Choose a saved template…' : 'No saved templates yet'),
  st.templates.map((template) => h('option', { value: String(template.id) }, template.name))), st.templateId);

  const templateName = h('input', {
    class: 'input',
    id: 'studio-template-name',
    type: 'text',
    maxlength: TEMPLATE_NAME_MAX,
    placeholder: 'Template name, e.g. Server rules',
    value: st.templateName,
    disabled: st.busy,
    oninput: (e) => { st.templateName = e.target.value; },
  });

  async function saveTemplate({ asNew = false, payload = null, name = null } = {}) {
    if (st.busy) return;
    const templateNameValue = String(name ?? st.templateName).trim();
    if (!templateNameValue) {
      ctx.toast('Give this template a name first.', 'error');
      document.getElementById('studio-template-name')?.focus();
      return;
    }
    st.busy = true;
    ctx.refresh();
    try {
      const id = !asNew && st.templateId ? Number(st.templateId) : null;
      const res = await ctx.post('/embeds/templates', {
        id,
        name: templateNameValue,
        payload: wirePayload(payload ?? st.draft),
      });
      const saved = res?.template ?? res;
      st.templates = Array.isArray(res?.templates) ? normalizeTemplates(res.templates) : normalizeTemplates([saved, ...st.templates.filter((template) => String(template.id) !== String(saved?.id))]);
      if (saved?.id !== undefined) {
        st.templateId = String(saved.id);
        st.templateName = saved.name ?? templateNameValue;
      }
      ctx.toast(id ? `Updated template “${templateNameValue}”.` : `Saved template “${templateNameValue}”.`, 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.busy = false;
      ctx.refresh();
    }
  }

  async function deleteTemplate() {
    if (!st.templateId || st.busy) return;
    const found = st.templates.find((template) => String(template.id) === st.templateId);
    if (!confirm(`Delete the template “${found?.name ?? 'this template'}”?`)) return;
    st.busy = true;
    ctx.refresh();
    try {
      const res = await ctx.del(`/embeds/templates/${st.templateId}`);
      st.templates = Array.isArray(res?.templates) ? normalizeTemplates(res.templates) : st.templates.filter((template) => String(template.id) !== st.templateId);
      st.templateId = '';
      st.templateName = '';
      ctx.toast('Template deleted.', 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.busy = false;
      ctx.refresh();
    }
  }

  const presetSelect = selectValue(h('select', {
    class: 'select',
    id: 'studio-preset-pick',
    onchange: (e) => {
      st.presetId = e.target.value;
    },
  },
  h('option', { value: '' }, 'Choose a starter preset…'),
  st.presets.map((preset) => h('option', { value: preset.id }, preset.name))), st.presetId);

  const loadPreset = () => {
    const preset = st.presets.find((item) => item.id === st.presetId);
    if (!preset) {
      ctx.toast('Pick a preset first.', 'error');
      return;
    }
    const prev = clone(st.draft);
    st.draft = normalizePayload(preset.payload);
    record(st, prev, { immediate: true });
    st.yamlStale = true;
    st.activeIndex = 0;
    st.editing = null;
    st.templateId = '';
    st.templateName = preset.name;
    queueSave(ctx, st);
    ctx.refresh();
  };

  const clearEditor = () => {
    if (!confirm('Clear the editor? Saved templates are not affected.')) return;
    const prev = clone(st.draft);
    st.draft = emptyPayload();
    record(st, prev, { immediate: true });
    st.yamlStale = true;
    st.activeIndex = 0;
    st.editing = null;
    st.templateId = '';
    st.templateName = '';
    queueSave(ctx, st);
    ctx.refresh();
  };

  const templatesGroup = h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Templates & presets'),
      h('p', { class: 'group-intro' }, `Save up to ${MAX_TEMPLATES} reusable messages, or start from a preset.`)),
    h('div', { class: 'group-body' },
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'studio-template-pick' }, 'Saved template')),
        h('div', { class: 'field-control' }, templateSelect)),
      labeled('studio-template-name', 'Template name', templateName),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row' },
          st.templateId
            ? [
              button('Save template', { kind: 'secondary', icon: 'check', small: true, disabled: st.busy, onclick: () => saveTemplate({ asNew: false }) }),
              button('Save as new', { kind: 'ghost', icon: 'copy', small: true, disabled: st.busy || st.templates.length >= MAX_TEMPLATES, onclick: () => saveTemplate({ asNew: true }) }),
              button('Duplicate', {
                kind: 'ghost',
                icon: 'copy',
                small: true,
                disabled: st.busy || st.templates.length >= MAX_TEMPLATES,
                onclick: () => saveTemplate({ asNew: true, name: `${st.templateName || 'Template'} (copy)` }),
              }),
              button('Delete', { kind: 'ghost', icon: 'trash-2', small: true, disabled: st.busy, onclick: deleteTemplate }),
            ]
            : button('Save template', { kind: 'secondary', icon: 'file-text', small: true, disabled: st.busy || st.templates.length >= MAX_TEMPLATES, onclick: () => saveTemplate({ asNew: true }) }),
          button('Clear editor', { kind: 'ghost', icon: 'rotate-ccw', small: true, disabled: st.busy, onclick: clearEditor }))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'studio-preset-pick' }, 'Starter preset')),
        h('div', { class: 'field-control' }, h('div', { class: 'action-row' }, presetSelect, button('Load preset', { kind: 'ghost', icon: 'sparkles', small: true, onclick: loadPreset }))))));

  // ---- Destination ----
  const channelSelect = selectValue(h('select', {
    class: 'select',
    id: 'studio-channel',
    disabled: st.busy || Boolean(st.editing),
    onchange: (e) => {
      st.channelId = e.target.value;
      preview.paint();
    },
  },
  h('option', { value: '' }, 'Pick a channel…'),
  optionNodes(channelOptions(ctx.data))), st.channelId);

  const webhookSelect = selectValue(h('select', {
    class: 'select',
    id: 'studio-webhook',
    disabled: st.busy,
    onchange: (e) => {
      st.webhookId = e.target.value;
      const webhook = webhookOf(st);
      if (webhook?.channelId) st.channelId = webhook.channelId;
      preview.paint();
    },
  },
  h('option', { value: '' }, st.webhooksLoading ? 'Loading webhooks…' : st.webhooks.length ? 'Choose a webhook…' : 'No webhooks yet'),
  st.webhooks.map((webhook) => h('option', { value: String(webhook.id) }, `${webhook.name} · #${ctx.channel(webhook.channelId) ?? 'deleted-channel'}`))), st.webhookId);

  const modeSwitch = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Send as' },
    [['bot', 'Bot'], ['webhook', 'Webhook']].map(([value, label]) => h('label', { class: 'seg' },
      h('input', {
        type: 'radio',
        name: 'studio-mode',
        value,
        checked: st.mode === value,
        onchange: () => {
          st.mode = value;
          if (value === 'webhook') ensureWebhooks(ctx, st);
          ctx.refresh();
        },
      }),
      h('span', null, label))));

  const sentSelect = selectValue(h('select', {
    class: 'select',
    id: 'studio-sent-pick',
    disabled: st.busy,
    onchange: (e) => {
      const key = e.target.value;
      if (!key) {
        st.editing = null;
        ctx.refresh();
        return;
      }
      const found = st.sent.find((entry) => `${entry.channelId}:${entry.messageId}` === key);
      if (!found) return;
      st.draft = clone(found.payload);
      st.channelId = found.channelId;
      st.editing = { channelId: found.channelId, messageId: found.messageId, label: found.label };
      st.activeIndex = 0;
      st.yamlStale = true;
      ctx.refresh();
    },
  },
  h('option', { value: '' }, 'Send as a new message'),
  st.sent.map((entry) => h('option', { value: `${entry.channelId}:${entry.messageId}` }, `#${ctx.channel(entry.channelId) ?? 'deleted-channel'} · ${entry.label} (${ago(entry.sentAt)})`))),
  st.editing ? `${st.editing.channelId}:${st.editing.messageId}` : '');

  async function sendMessage() {
    if (st.busy) return;
    if (!payloadHasContent(st.draft)) {
      ctx.toast('Add message text or embed content before sending.', 'error');
      return;
    }
    if (!st.channelId) {
      ctx.toast('Pick a channel to send this message to.', 'error');
      document.getElementById('studio-channel')?.focus();
      return;
    }
    if (st.mode === 'webhook' && !st.webhookId) {
      ctx.toast('Pick a webhook, or create one in the Webhooks tab.', 'error');
      return;
    }
    st.busy = true;
    ctx.refresh();
    try {
      const res = await ctx.post('/embeds/send', {
        channelId: st.channelId,
        payload: wirePayload(st.draft),
        label: st.sendLabel.trim() || st.templateName.trim() || payloadTitle(st.draft),
        mode: st.mode,
        webhookId: st.mode === 'webhook' ? st.webhookId : undefined,
        username: st.webhookUsername.trim() || undefined,
        avatarUrl: st.webhookAvatarUrl.trim() || undefined,
        useServerProfile: st.useServerProfile,
      });
      st.sent = Array.isArray(res?.sentList) ? normalizeSent(res.sentList) : res?.sent ? normalizeSent([res.sent]) : st.sent;
      st.sendLabel = '';
      ctx.toast(`Sent to #${ctx.channel(st.channelId) ?? 'channel'}.`, 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.busy = false;
      ctx.refresh();
    }
  }

  async function saveEdit() {
    if (!st.editing || st.busy) return;
    st.busy = true;
    ctx.refresh();
    try {
      const res = await ctx.post('/embeds/edit', {
        channelId: st.editing.channelId,
        messageId: st.editing.messageId,
        payload: wirePayload(st.draft),
        webhookId: st.editing.webhookId ?? undefined,
      });
      if (Array.isArray(res?.sent)) st.sent = normalizeSent(res.sent);
      else {
        st.sent = st.sent.map((entry) => (entry.channelId === st.editing.channelId && entry.messageId === st.editing.messageId
          ? { ...entry, payload: clone(st.draft), sentAt: Number(res?.sentAt ?? entry.sentAt) }
          : entry));
      }
      ctx.toast(`Updated the message in #${ctx.channel(st.editing.channelId) ?? 'channel'}.`, 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.busy = false;
      ctx.refresh();
    }
  }

  const destinationGroup = h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Send & destination'),
      h('p', { class: 'group-intro' }, 'Send a new message or update one you already posted.')),
    h('div', { class: 'group-body' },
      st.editing && h('div', { class: 'field field-stacked' },
        alert('info', 'pencil', `Editing the message “${st.editing.label ?? 'embed'}” in #${ctx.channel(st.editing.channelId) ?? 'deleted-channel'}. Saving updates the original Discord message.`,
          ' ', button('Cancel edit', {
            kind: 'ghost',
            small: true,
            onclick: () => {
              st.editing = null;
              ctx.refresh();
            },
          }))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('span', { class: 'field-label' }, 'Send as'),
          h('p', { class: 'field-hint' }, 'A webhook message shows the webhook name and picture instead of Melon.')),
        h('div', { class: 'field-control' }, modeSwitch)),
      st.mode === 'webhook' && h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'studio-webhook' }, 'Webhook')),
        h('div', { class: 'field-control' }, h('div', { class: 'action-row' },
          webhookSelect,
          button('Manage', {
            kind: 'ghost',
            icon: 'link',
            small: true,
            onclick: () => {
              st.tab = 'webhooks';
              ctx.refresh();
            },
          })))),
      st.mode === 'webhook' && labeled('studio-webhook-username', 'Custom username (optional)', h('input', {
        class: 'input',
        id: 'studio-webhook-username',
        type: 'text',
        maxlength: 80,
        placeholder: 'Defaults to the webhook name',
        value: st.webhookUsername,
        oninput: (e) => {
          st.webhookUsername = e.target.value;
          preview.paint();
        },
      })),
      st.mode === 'webhook' && labeled('studio-webhook-avatar', 'Custom avatar URL (optional)', h('input', {
        class: 'input',
        id: 'studio-webhook-avatar',
        type: 'url',
        maxlength: 2048,
        placeholder: 'https://cdn.discordapp.com/…',
        value: st.webhookAvatarUrl,
        oninput: (e) => {
          st.webhookAvatarUrl = e.target.value;
          preview.paint();
        },
      })),
      st.mode === 'webhook' && h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('span', { class: 'field-label' }, 'Use server name & logo'),
          h('p', { class: 'field-hint' }, `Posts as ${ctx.data.guild.name} with the server icon.`)),
        h('div', { class: 'field-control' },
          h('input', {
            type: 'checkbox',
            role: 'switch',
            class: 'switch',
            checked: st.useServerProfile,
            'aria-label': 'Use the server name and logo for this webhook message',
            onchange: (e) => {
              st.useServerProfile = e.target.checked;
              preview.paint();
            },
          }))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('label', { class: 'field-label', for: 'studio-channel' }, 'Channel'),
          h('p', { class: 'field-hint' }, st.editing ? 'Discord messages stay in their original channel.' : 'Where the message will appear.')),
        h('div', { class: 'field-control' }, channelSelect)),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'studio-sent-pick' }, 'Edit a sent message')),
        h('div', { class: 'field-control' }, sentSelect)),
      !st.editing && labeled('studio-send-label', 'History label (optional)', h('input', {
        class: 'input',
        id: 'studio-send-label',
        type: 'text',
        maxlength: 80,
        placeholder: 'Defaults to the embed title',
        value: st.sendLabel,
        oninput: (e) => { st.sendLabel = e.target.value; },
      })),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row' },
          st.editing
            ? [
              button(st.busy ? 'Updating…' : 'Update message', { kind: 'primary', icon: 'pencil', disabled: st.busy, onclick: saveEdit }),
              button('Cancel edit', {
                kind: 'ghost',
                disabled: st.busy,
                onclick: () => {
                  st.editing = null;
                  ctx.refresh();
                },
              }),
            ]
            : button(st.busy ? 'Sending…' : st.mode === 'webhook' ? 'Send via webhook' : 'Send message', {
              kind: 'primary',
              icon: 'megaphone',
              disabled: st.busy || !st.channelId,
              onclick: sendMessage,
            })))));

  const split = st.split
    ? h('div', { style: { marginBottom: '16px' } },
      h('div', { class: 'group' },
        h('header', { class: 'group-head' },
          h('h2', { class: 'group-title pixel' }, 'YAML (split view)'),
          h('p', { class: 'group-intro' }, 'Editing here updates the preview. The visual fields refresh when you save or switch tabs.')),
        h('div', { class: 'group-body' }, h('div', { class: 'field field-stacked' },
          renderYamlEditor(ctx, st, {
            id: 'studio-yaml-split',
            height: 320,
            label: 'YAML source, split view',
            onPayloadChange: (payload) => {
              if (same(st.draft, payload)) return;
              record(st, st.draft);
              st.draft = payload;
              st.yamlStale = false;
              st.activeIndex = Math.min(st.activeIndex, st.draft.embeds.length - 1);
              queueSave(ctx, st);
              preview.paint();
              refocus(preview.body);
            },
            paintPreview: () => preview.paint(),
          })))))
    : null;

  const editor = h('div', { class: 'form' }, messageGroup, authorGroup, bodyGroup, fieldsGroup, mediaGroup, componentsGroup, templatesGroup, destinationGroup);
  const grid = h('div', { class: 'page-grid' }, editor, preview.aside);

  if (st.mode === 'webhook' && !st.webhooksLoaded) ensureWebhooks(ctx, st);

  return h('div', { class: 'studio-editor' }, toolbar, embedBar, split, grid);
}

// ---- YAML tab -------------------------------------------------------------------------------

function renderYamlTab(ctx, st) {
  if (st.yamlStale || typeof st.yaml !== 'string') {
    st.yaml = payloadToYamlText(st.draft);
    st.yamlStale = false;
  }
  const preview = buildPreview(ctx, st);
  statusTargets = [];
  const statusNode = h('span', { style: { fontSize: '12px', color: 'var(--stone-dim)' } });
  statusTargets.push(statusNode);
  paintStatus(st);

  const editor = renderYamlEditor(ctx, st, {
    id: 'studio-yaml',
    height: 560,
    label: 'YAML source',
    onPayloadChange: (payload) => {
      if (same(st.draft, payload)) return;
      record(st, st.draft);
      st.draft = payload;
      st.yamlStale = false;
      st.activeIndex = Math.min(st.activeIndex, st.draft.embeds.length - 1);
      queueSave(ctx, st);
      preview.paint();
      refocus(preview.body);
    },
    paintPreview: () => preview.paint(),
  });

  return h('div', { class: 'page-grid' },
    h('div', { class: 'form' },
      h('section', { class: 'group' },
        h('header', { class: 'group-head' },
          h('h2', { class: 'group-title pixel' }, 'YAML'),
          h('p', { class: 'group-intro' }, 'The whole message as YAML: content, every embed and every button. Import a file, paste from an AI chat, or edit by hand.')),
        h('div', { class: 'group-body' },
          h('div', { class: 'field field-stacked' }, editor),
          h('div', { class: 'field field-stacked' },
            h('div', { class: 'action-row' }, statusNode))))),
    preview.aside);
}

// ---- Studio shell ---------------------------------------------------------------------------

function renderStudio(ctx) {
  const st = defaultState(ctx);
  if (!st.loaded && !st.loading && !st.error) loadStudio(ctx, st);

  statusTargets = [];

  if (st.error) {
    return alert('error', 'triangle-alert', st.error, ' ', button('Try again', { kind: 'ghost', small: true, onclick: () => loadStudio(ctx, st) }));
  }
  if (st.loading && !st.loaded) {
    const bar = (cls) => h('span', { class: `skel ${cls}` });
    return h('div', { class: 'page-skeleton', 'aria-busy': 'true' },
      h('p', { class: 'visually-hidden', role: 'status' }, 'Loading the Embed Studio…'),
      h('div', { class: 'skel-head' }, bar('skel-icon'), bar('skel-heading')),
      h('div', { class: 'page-grid', 'aria-hidden': 'true' },
        h('div', { class: 'form' },
          h('div', { class: 'skel-group' }, bar('skel-title'), ...Array.from({ length: 3 }, () => h('div', { class: 'skel-row' }, bar('skel-line'), bar('skel-control')))),
          h('div', { class: 'skel-group' }, bar('skel-title'), ...Array.from({ length: 2 }, () => h('div', { class: 'skel-row' }, bar('skel-line'), bar('skel-control'))))),
        h('div', { class: 'skel-stage' }, bar('skel-title'), h('div', { class: 'skel-dc' }, h('div', { class: 'skel-msg' }, bar('skel-avatar'), h('div', { class: 'skel-lines' }, bar('skel-line'), bar('skel-line skel-short')))))));
  }

  const tabBar = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Embed Studio views', style: { margin: '0 0 16px', gap: '2px' } },
    TABS.map(([key, label, iconName]) => h('button', {
      type: 'button',
      role: 'tab',
      class: 'tab',
      id: `studio-tab-${key}`,
      'aria-selected': String(st.tab === key),
      'aria-controls': 'studio-panel',
      tabindex: st.tab === key ? '0' : '-1',
      style: { display: 'inline-flex', alignItems: 'center', gap: '6px' },
      onclick: () => {
        st.tab = key;
        if (key === 'webhooks') ensureWebhooks(ctx, st);
        ctx.refresh({ focus: `studio-tab-${key}` });
      },
      onkeydown: (e) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const index = TABS.findIndex(([value]) => value === st.tab);
        const next = TABS[(index + step + TABS.length) % TABS.length][0];
        st.tab = next;
        ctx.refresh({ focus: `studio-tab-${next}` });
      },
    }, icon(iconName, 'icon icon-xs'), h('span', null, label))));

  const panel = h('div', { id: 'studio-panel', role: 'tabpanel', 'aria-labelledby': `studio-tab-${st.tab}` },
    st.tab === 'editor'
      ? renderEditorTab(ctx, st)
      : st.tab === 'yaml'
        ? renderYamlTab(ctx, st)
        : st.tab === 'scanner'
          ? renderScannerTab(ctx, st, {
            loadIntoEditor: (payload) => {
              const prev = clone(st.draft);
              st.draft = normalizePayload(payload);
              record(st, prev, { immediate: true });
              st.yamlStale = true;
              st.activeIndex = 0;
              st.editing = null;
              st.tab = 'editor';
              queueSave(ctx, st);
              ctx.refresh();
            },
            editScannedMessage: (item) => {
              st.draft = clone(item.payload);
              st.activeIndex = 0;
              st.yamlStale = true;
              st.channelId = item.channelId;
              st.editing = {
                channelId: item.channelId,
                messageId: item.messageId,
                label: payloadTitle(item.payload),
                webhookId: item.author?.webhookId || undefined,
              };
              st.mode = item.author?.kind === 'webhook' ? 'webhook' : 'bot';
              if (item.author?.webhookId) st.webhookId = item.author.webhookId;
              st.tab = 'editor';
              ctx.refresh();
            },
            exportYaml: (payload, name) => {
              downloadText(name || 'melon-embeds.yaml', payloadToYamlText(payload));
              ctx.toast('YAML downloaded.', 'success');
            },
            saveAsTemplate: (payload, name) => saveTemplateQuiet(ctx, st, payload, name),
          })
          : st.tab === 'webhooks'
            ? renderWebhooksTab(ctx, st, {
              selectWebhookForSend: (webhook) => {
                st.mode = 'webhook';
                st.webhookId = String(webhook.id);
                st.channelId = webhook.channelId ?? st.channelId;
                st.tab = 'editor';
                ctx.refresh();
              },
            })
            : renderBotEmbedsTab(ctx, st));

  // Keyboard shortcuts: undo and redo, unless the focus is inside a plain text area that owns them.
  panel.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (e.target instanceof Element && e.target.closest('.yaml-input')) return;
    const key = e.key.toLowerCase();
    if (key === 'z' && !e.shiftKey) {
      e.preventDefault();
      undo(ctx, st);
    } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
      e.preventDefault();
      redo(ctx, st);
    }
  });

  const intro = h('div', { class: 'action-row', style: { marginBottom: '16px', justifyContent: 'space-between' } },
    h('p', { class: 'muted', style: { fontSize: '13px', maxWidth: '70ch' } },
      'Build messages with embeds, buttons and up to ten embeds per message. Save templates, import YAML, scan what is already posted, or restyle what Melon sends.'),
    st.loaded && h('span', { class: 'mono muted', style: { fontSize: '12px' } }, `${number(st.draft.embeds.length)} / ${number(MAX_EMBEDS)} embeds`));

  const root = h('div', { class: 'embed-studio' }, intro, tabBar, panel);
  return root;
}

// Scanner "save as template" without leaving the scanner: saves and tells the user.
async function saveTemplateQuiet(ctx, st, payload, name) {
  const templateName = String(name ?? payloadTitle(payload)).trim().slice(0, TEMPLATE_NAME_MAX) || 'Scanned embed';
  if (st.templates.length >= MAX_TEMPLATES) {
    ctx.toast(`You already have ${MAX_TEMPLATES} templates. Delete one first.`, 'error');
    return;
  }
  try {
    const res = await ctx.post('/embeds/templates', { id: null, name: templateName, payload: wirePayload(payload) });
    const saved = res?.template ?? res;
    st.templates = Array.isArray(res?.templates)
      ? normalizeTemplates(res.templates)
      : normalizeTemplates([saved, ...st.templates]);
    ctx.toast(`Saved template “${templateName}”.`, 'success');
    ctx.refresh();
  } catch (error) {
    ctx.toast(error.message, 'error');
  }
}

export const embedsStudioPage = {
  key: 'embeds',
  module: null,
  label: 'Embed Studio',
  icon: 'layout-template',
  group: 'Tools',
  intro: 'Build embeds and buttons in a visual editor or YAML, scan existing messages, manage webhooks, and restyle what Melon posts.',
  render: renderStudio,
};
