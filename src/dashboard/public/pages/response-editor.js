// Universal Bot Response Editor: one page for every message Melon posts. Templates are listed by
// category, checked against the placeholders they can actually fill, previewed live and saved here.
// Strict CSP: plain ES module, DOM built with h() from /ui.js, no inline scripts or styles.
import { alert, button, channelOptions, dcEmpty, discord, field as fieldRow, fill, h, icon, message, number, same } from '/ui.js';

const LIMITS = {
  content: 2000,
  title: 256,
  description: 4096,
  authorName: 256,
  footerText: 2048,
  fieldName: 256,
  fieldValue: 1024,
  buttonLabel: 80,
  buttonEmoji: 64,
  webhookName: 80,
  url: 2048,
};
const MAX_EMBEDS = 10;
const MAX_FIELDS = 25;
const MAX_BUTTONS = 25;
const MAX_ERRORS = 12;

const BUTTON_STYLES = [
  ['primary', 'Primary'],
  ['secondary', 'Secondary'],
  ['success', 'Success'],
  ['danger', 'Danger'],
  ['link', 'Link'],
];
const STYLE_LABELS = Object.fromEntries(BUTTON_STYLES);
const TOKEN_RE = /\{([\w.]+)\}/g;

const str = (value) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));
const urlOr = (value, fallback) => (/^https?:\/\/[^\s<>"]+$/i.test(value) ? value : fallback);
const plural = (count, word) => `${number(count)} ${word}${count === 1 ? '' : 's'}`;

// ---- Draft shape -----------------------------------------------------------------------------

const blankEmbed = () => ({
  title: '',
  url: '',
  description: '',
  color: '',
  authorName: '',
  authorUrl: '',
  authorIcon: '',
  footerText: '',
  footerIcon: '',
  thumbnail: '',
  image: '',
  timestamp: false,
  fields: [],
});

const blankButton = () => ({
  label: '',
  style: 'secondary',
  url: '',
  customId: '',
  emoji: '',
  disabled: false,
  row: null,
});

const blankWebhook = () => ({ username: '', avatarUrl: '' });

function draftOf(source) {
  const src = source && typeof source === 'object' ? source : {};
  const embeds = Array.isArray(src.embeds) ? src.embeds : [];
  const buttons = Array.isArray(src.buttons) ? src.buttons : [];
  return {
    content: str(src.content),
    embeds: embeds.slice(0, MAX_EMBEDS).map((entry) => ({
      ...blankEmbed(),
      title: str(entry?.title),
      url: str(entry?.url),
      description: str(entry?.description),
      color: str(entry?.color),
      authorName: str(entry?.authorName),
      authorUrl: str(entry?.authorUrl),
      authorIcon: str(entry?.authorIcon),
      footerText: str(entry?.footerText),
      footerIcon: str(entry?.footerIcon),
      thumbnail: str(entry?.thumbnail),
      image: str(entry?.image),
      timestamp: Boolean(entry?.timestamp),
      fields: (Array.isArray(entry?.fields) ? entry.fields : []).slice(0, MAX_FIELDS).map((item) => ({
        name: str(item?.name),
        value: str(item?.value),
        inline: Boolean(item?.inline),
      })),
    })),
    buttons: buttons.slice(0, MAX_BUTTONS).map((entry) => ({
      ...blankButton(),
      label: str(entry?.label),
      style: BUTTON_STYLES.some(([value]) => value === entry?.style) ? entry.style : 'secondary',
      url: str(entry?.url),
      customId: str(entry?.customId),
      emoji: str(entry?.emoji),
      disabled: Boolean(entry?.disabled),
      row: Number.isInteger(entry?.row) ? entry.row : null,
    })),
    webhook: src.webhook && (str(src.webhook.username) || str(src.webhook.avatarUrl))
      ? { username: str(src.webhook.username), avatarUrl: str(src.webhook.avatarUrl) }
      : null,
  };
}

const hasEmbedContent = (embed) => Boolean(
  embed.title.trim()
  || embed.description.trim()
  || embed.authorName.trim()
  || embed.footerText.trim()
  || embed.thumbnail.trim()
  || embed.image.trim()
  || embed.fields.some((item) => item.name.trim() && item.value.trim()),
);

const isEmptyDraft = (draft) => !draft || (!draft.content.trim() && !draft.embeds.some(hasEmbedContent));

// ---- Placeholder checks ----------------------------------------------------------------------

const EMBED_TEXT_SLOTS = [
  ['title', 'title'],
  ['url', 'link'],
  ['description', 'description'],
  ['authorName', 'author name'],
  ['authorUrl', 'author link'],
  ['authorIcon', 'author icon'],
  ['footerText', 'footer'],
  ['footerIcon', 'footer icon'],
  ['thumbnail', 'thumbnail'],
  ['image', 'image'],
];

// Every piece of text a placeholder can live in, labelled the way the editor shows it.
function textFieldsOf(draft) {
  const out = [];
  if (draft.content) out.push(['the message text', draft.content]);
  draft.embeds.forEach((embed, index) => {
    const prefix = draft.embeds.length > 1 ? `embed ${index + 1} ` : 'the embed ';
    for (const [slot, label] of EMBED_TEXT_SLOTS) {
      const value = embed[slot];
      if (value) out.push([`${prefix}${label}`, value]);
    }
    embed.fields.forEach((item, position) => {
      if (item.name) out.push([`${prefix}field ${position + 1} name`, item.name]);
      if (item.value) out.push([`${prefix}field ${position + 1} value`, item.value]);
    });
  });
  draft.buttons.forEach((entry, index) => {
    if (entry.label) out.push([`button ${index + 1} label`, entry.label]);
    if (entry.url) out.push([`button ${index + 1} link`, entry.url]);
    if (entry.emoji) out.push([`button ${index + 1} emoji`, entry.emoji]);
  });
  if (draft.webhook?.username) out.push(['the webhook name', draft.webhook.username]);
  if (draft.webhook?.avatarUrl) out.push(['the webhook avatar', draft.webhook.avatarUrl]);
  return out;
}

// The same strict rule the server saves with, checked here first so a typo never reaches the API.
function badTokens(draft, placeholders) {
  if (!draft) return [];
  const allowed = new Set((placeholders ?? []).map((entry) => entry.token));
  const found = [];
  const seen = new Set();
  for (const [where, value] of textFieldsOf(draft)) {
    for (const match of str(value).matchAll(TOKEN_RE)) {
      const token = `{${match[1]}}`;
      if (allowed.has(token)) continue;
      const signature = `${token}|${where}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      found.push({ token, field: where });
    }
  }
  return found;
}

function blockReason(st) {
  if (isEmptyDraft(st.draft)) return 'Add message text or fill in an embed before saving.';
  if (badTokens(st.draft, st.placeholders).length > 0) return 'Remove the unsupported placeholders first.';
  if (st.validation && st.validation.valid === false && Array.isArray(st.validation.unsupported) && st.validation.unsupported.length > 0) {
    return 'Remove the unsupported placeholders first.';
  }
  if (st.draft.buttons.some((entry) => entry.style === 'link' && !entry.url.trim())) return 'Every link button needs a link.';
  return null;
}

// ---- Page state ------------------------------------------------------------------------------

function getState(ctx) {
  return (ctx.ui.responses ??= {
    loaded: false,
    loading: false,
    error: null,
    templates: [],
    selectedKey: null,
    draft: null,
    original: null,
    placeholders: [],
    vars: null,
    validation: null,
    previewError: null,
    previewSeq: 0,
    previewTimer: null,
    searchTimer: null,
    search: '',
    category: 'all',
    focusId: null,
    testChannelId: '',
    busy: false,
    importOpen: false,
    importFormat: 'auto',
    importText: '',
    importResult: null,
    nodes: {},
  });
}

function selectTemplate(ctx, st, config) {
  st.selectedKey = config.key;
  st.draft = draftOf(config.template);
  st.original = structuredClone(st.draft);
  st.placeholders = Array.isArray(config.placeholders) ? config.placeholders : [];
  st.validation = null;
  st.previewError = null;
  st.vars = null;
  clearTimeout(st.previewTimer);
  refreshPreview(ctx, st);
}

function applyConfig(st, config) {
  st.draft = draftOf(config.template);
  st.original = structuredClone(st.draft);
  st.placeholders = Array.isArray(config.placeholders) ? config.placeholders : st.placeholders;
  st.validation = null;
  st.previewError = null;
}

function replaceConfig(st, config) {
  const index = st.templates.findIndex((entry) => entry.key === config.key);
  if (index >= 0) st.templates[index] = config;
  else st.templates.push(config);
}

function openTemplate(ctx, st, config) {
  if (config.key === st.selectedKey) return;
  if (st.draft && !same(st.draft, st.original) && !confirm('Discard your unsaved changes to this message?')) return;
  selectTemplate(ctx, st, config);
  ctx.refresh();
}

// ---- Live preview ----------------------------------------------------------------------------

function sampleVars(ctx, st) {
  const vars = { ...ctx.vars };
  for (const entry of st.placeholders ?? []) {
    const name = str(entry.token).slice(1, -1);
    if (name && entry.sample !== '') vars[name] = entry.sample;
  }
  return { ...vars, ...(st.vars ?? {}) };
}

function previewMessage(ctx, st) {
  const vars = sampleVars(ctx, st);
  const text = (value) => fill(str(value), vars);
  const draft = st.draft;

  const embeds = draft.embeds.map((embed) => ({
    color: embed.color || ctx.color('primary'),
    title: text(embed.title).slice(0, LIMITS.title),
    text: text(embed.description).slice(0, LIMITS.description),
    fields: embed.fields
      .map((item) => ({
        name: text(item.name).slice(0, LIMITS.fieldName),
        value: text(item.value).slice(0, LIMITS.fieldValue),
        inline: item.inline,
      }))
      .filter((item) => item.name.trim() && item.value.trim())
      .slice(0, MAX_FIELDS),
    thumbnail: urlOr(text(embed.thumbnail).trim(), null),
    image: urlOr(text(embed.image).trim(), null),
    footer: text(embed.footerText) || null,
    author: embed.authorName
      ? { name: text(embed.authorName), icon: urlOr(text(embed.authorIcon).trim(), null) }
      : null,
  })).filter((embed) => embed.title || embed.text || embed.fields.length || embed.thumbnail || embed.image || embed.author);

  const buttons = draft.buttons
    .map((entry) => ({
      label: text(entry.label).slice(0, LIMITS.buttonLabel),
      style: entry.style,
      emoji: text(entry.emoji).trim(),
      link: entry.style === 'link' && Boolean(entry.url.trim()),
    }))
    .filter((entry) => entry.label.trim() || entry.emoji);

  const content = text(draft.content).slice(0, LIMITS.content);
  const hook = draft.webhook;
  const hookName = hook ? text(hook.username).trim().slice(0, LIMITS.webhookName) : '';
  const hookAvatar = hook ? urlOr(text(hook.avatarUrl).trim(), null) : null;
  const author = hookName
    ? { name: hookName, avatar: hookAvatar ?? ctx.bot.avatar, bot: true }
    : ctx.bot;

  if (!content.trim() && embeds.length === 0) {
    return dcEmpty('message-square', 'Nothing to show yet. Add message text or fill in an embed.');
  }
  return message({
    author,
    names: ctx.names,
    content: content.trim() ? content : null,
    embeds,
    buttons,
    footnote: hookName ? `Sent through the webhook “${hookName}”` : null,
  });
}

function paintPreviewBody(ctx, st) {
  const node = st.nodes.preview;
  if (!node) return;
  node.replaceChildren(h('div', { class: 'dc' }, previewMessage(ctx, st)));
}

function paintValidation(ctx, st) {
  const node = st.nodes.validation;
  if (!node) return;
  if (st.previewError) {
    node.replaceChildren(alert('error', 'triangle-alert', str(st.previewError)));
    return;
  }
  const local = badTokens(st.draft, st.placeholders);
  const server = st.validation && Array.isArray(st.validation.unsupported) ? st.validation.unsupported : [];
  const merged = new Map();
  for (const entry of [...local, ...server]) {
    if (!entry?.token) continue;
    const key = `${entry.token}|${entry.field ?? ''}`;
    if (!merged.has(key)) merged.set(key, { token: entry.token, field: entry.field ?? 'this message' });
  }
  if (!st.validation) {
    node.replaceChildren(h('p', { class: 'field-hint', role: 'status' }, 'Checking the placeholders against this message…'));
    return;
  }
  if (st.validation.valid !== false && merged.size === 0) {
    const used = Array.isArray(st.validation.used) ? st.validation.used.length : 0;
    node.replaceChildren(h('p', { class: 'field-hint' },
      icon('check', 'icon icon-xs'),
      used > 0 ? ` ${plural(used, 'placeholder')} used here are allowed for this message.` : ' No placeholders used. Every word is sent as written.'));
    return;
  }
  const rows = [...merged.values()];
  node.replaceChildren(alert('error', 'triangle-alert',
    h('p', null, 'This message cannot fill the placeholders below, so it would reach Discord with raw braces. Remove them, or pick one from the list above.'),
    h('ul', { class: 'embed-btn-list' },
      rows.slice(0, MAX_ERRORS).map((entry) => h('li', { class: 'field-hint' },
        h('code', { class: 'mono' }, entry.token), ' in ', entry.field))),
    rows.length > MAX_ERRORS && h('p', { class: 'field-hint' }, `…and ${number(rows.length - MAX_ERRORS)} more.`)));
}

function paintStatus(ctx, st) {
  const dirty = Boolean(st.draft && !same(st.draft, st.original));
  const reason = blockReason(st);
  const nodes = st.nodes;
  if (nodes.status) {
    const badge = reason
      ? h('span', { class: 'badge badge-warning', title: reason }, 'Needs attention')
      : !st.validation
        ? h('span', { class: 'badge badge-muted' }, 'Checking…')
        : h('span', { class: 'badge badge-success' }, 'Placeholders valid');
    nodes.status.replaceChildren(
      h('span', { class: `draft-indicator ${dirty ? 'is-dirty' : 'is-saved'}` }, dirty ? 'Unsaved changes' : 'Saved'),
      st.busy && h('span', { class: 'draft-indicator is-empty' }, icon('loader-circle', 'icon icon-xs spin'), 'Working…'),
      badge);
  }
  if (nodes.save) {
    nodes.save.disabled = Boolean(ctx.readOnly || st.busy || reason);
    nodes.save.title = reason ?? 'Save this message';
  }
  if (nodes.reset) {
    const current = st.templates.find((entry) => entry.key === st.selectedKey);
    nodes.reset.disabled = Boolean(ctx.readOnly || st.busy || !current?.customized);
    nodes.reset.title = current?.customized ? 'Back to the default message' : 'This message is already the default';
  }
  if (nodes.test) {
    nodes.test.disabled = Boolean(ctx.readOnly || st.busy || !st.testChannelId);
  }
}

async function refreshPreview(ctx, st) {
  const key = st.selectedKey;
  if (!key || !st.draft) return;
  const target = st.nodes.validation;
  if (target && !target.isConnected) return;
  const seq = ++st.previewSeq;
  try {
    const res = await ctx.post(`/responses/${encodeURIComponent(key)}/preview`, { template: st.draft });
    if (seq !== st.previewSeq) return;
    st.validation = res?.validation && typeof res.validation === 'object'
      ? res.validation
      : { valid: true, used: [], unsupported: [] };
    if (res?.vars && typeof res.vars === 'object') st.vars = res.vars;
    st.previewError = null;
  } catch (error) {
    if (seq !== st.previewSeq) return;
    st.validation = { valid: false, used: [], unsupported: [] };
    st.previewError = error.message;
  }
  paintPreviewBody(ctx, st);
  paintValidation(ctx, st);
  paintStatus(ctx, st);
}

function queuePreview(ctx, st) {
  clearTimeout(st.previewTimer);
  st.previewTimer = setTimeout(() => refreshPreview(ctx, st), 420);
}

function changed(ctx, st) {
  paintPreviewBody(ctx, st);
  paintStatus(ctx, st);
  queuePreview(ctx, st);
}

// ---- Controls --------------------------------------------------------------------------------

function counter(max) {
  const bar = h('span', { class: 'char-meter-fill', style: { '--value': '0%' } });
  const label = h('span', { class: 'char-meter-label' }, `0 / ${number(max)}`);
  const row = h('span', { class: 'char-meter-row' }, h('span', { class: 'char-meter', 'aria-hidden': 'true' }, bar), label);
  const update = (value) => {
    const length = str(value).length;
    bar.style.setProperty('--value', `${Math.min(100, Math.round((length / max) * 100))}%`);
    label.textContent = `${number(length)} / ${number(max)}`;
    row.classList.toggle('is-warn', length > max * 0.9 && length <= max);
    row.classList.toggle('is-over', length > max);
  };
  return { row, update };
}

function textControl(st, { id, value, max, rows = 0, placeholder, mono, onInput, type = 'text' }) {
  const props = {
    class: `input${mono ? ' mono' : ''}`,
    id,
    type: rows ? null : type,
    rows: rows || null,
    maxlength: max || null,
    placeholder: placeholder ?? null,
    value: str(value),
    spellcheck: rows > 1 ? 'true' : 'false',
    autocomplete: 'off',
    onfocus: () => { st.focusId = id; },
    oninput: (event) => onInput(event.target.value),
  };
  return rows ? h('textarea', props) : h('input', props);
}

function colorControl(st, { id, value, fallback, onChange, touched }) {
  let picker;
  let hex;
  let reset;
  const set = (next) => {
    onChange(next);
    touched();
  };
  hex = h('input', {
    class: 'input mono input-hex',
    id,
    value: str(value),
    placeholder: fallback,
    maxlength: 7,
    pattern: '#[0-9a-fA-F]{6}',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'Embed bar colour, as a hex code',
    oninput: (event) => {
      const next = event.target.value.trim();
      if (next === '') {
        picker.value = fallback;
        reset.disabled = true;
        set('');
      } else if (/^#[0-9a-f]{6}$/i.test(next)) {
        picker.value = next.toLowerCase();
        reset.disabled = false;
        set(next.toLowerCase());
      }
    },
  });
  picker = h('input', {
    type: 'color',
    class: 'swatch',
    value: /^#[0-9a-f]{6}$/i.test(value) ? value : fallback,
    'aria-label': 'Pick the embed bar colour',
    oninput: (event) => {
      hex.value = event.target.value;
      reset.disabled = false;
      set(event.target.value);
    },
  });
  reset = button('Default', {
    kind: 'ghost',
    small: true,
    disabled: !value,
    onclick: () => {
      hex.value = '';
      picker.value = fallback;
      reset.disabled = true;
      set('');
    },
  });
  return h('div', { class: 'color-control' }, picker, hex, reset);
}

function switchControl({ id, checked, onChange, label }) {
  return h('input', {
    type: 'checkbox',
    role: 'switch',
    class: 'switch',
    id,
    checked,
    'aria-label': label,
    onchange: (event) => onChange(event.target.checked),
  });
}

function selectControl({ id, value, options, onChange, label }) {
  const control = h('select', {
    class: 'select',
    id,
    'aria-label': label,
    onchange: (event) => onChange(event.target.value),
  }, options.map(([optionValue, optionLabel]) => h('option', { value: optionValue }, optionLabel)));
  control.value = value;
  return control;
}

// ---- Template list ---------------------------------------------------------------------------

function templateMatches(config, query, category) {
  if (category !== 'all' && (config.category ?? 'Other') !== category) return false;
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [config.label, config.key, config.description, config.category, config.moduleLabel]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .includes(needle);
}

function listItem(ctx, st, config) {
  const active = config.key === st.selectedKey;
  return h('button', {
    type: 'button',
    class: `bot-embed-item${active ? ' is-active' : ''}`,
    'aria-current': active ? 'true' : null,
    'data-readonly-ok': true,
    style: { flexDirection: 'column', alignItems: 'stretch', gap: '3px' },
    onclick: () => openTemplate(ctx, st, config),
  },
    h('span', { class: 'bot-embed-item-name', style: { width: '100%' } }, config.label ?? config.key),
    h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: '0' } },
      h('span', { class: 'char-meter-label', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, config.key),
      config.customized && h('span', { class: 'badge badge-success', title: 'This server replaced the default message' }, 'Edited')));
}

// ---- Editor cards ----------------------------------------------------------------------------

function embedCard(ctx, st, index) {
  const embed = st.draft.embeds[index];
  const base = `resp-embed-${index}`;
  const touched = () => changed(ctx, st);

  const remove = () => {
    st.draft.embeds.splice(index, 1);
    st.focusId = null;
    ctx.refresh();
  };

  const titleMeter = counter(LIMITS.title);
  const descMeter = counter(LIMITS.description);
  const footerMeter = counter(LIMITS.footerText);

  const head = h('div', { class: 'embed-btn-card-head' },
    h('span', { class: 'embed-field-name' }, icon('layout-template', 'icon icon-xs'), `Embed ${index + 1}`),
    h('div', { class: 'embed-field-tools' },
      button(null, { kind: 'ghost', small: true, icon: 'trash-2', title: 'Remove this embed', aria: `Remove embed ${index + 1}`, disabled: st.busy, onclick: remove })));

  const title = textControl(st, {
    id: `${base}-title`, value: embed.title, max: LIMITS.title, placeholder: 'A short heading',
    onInput: (value) => { embed.title = value; titleMeter.update(value); touched(); },
  });
  titleMeter.update(embed.title);

  const description = textControl(st, {
    id: `${base}-description`, value: embed.description, rows: 5, max: LIMITS.description,
    placeholder: 'The body of the message. **Bold**, __underline__ and [links](https://example.com) work here.',
    onInput: (value) => { embed.description = value; descMeter.update(value); touched(); },
  });
  descMeter.update(embed.description);

  const footer = textControl(st, {
    id: `${base}-footer`, value: embed.footerText, max: LIMITS.footerText, placeholder: 'Small text at the bottom',
    onInput: (value) => { embed.footerText = value; footerMeter.update(value); touched(); },
  });
  footerMeter.update(embed.footerText);

  return h('div', { class: 'embed-btn-card' },
    head,
    h('div', { class: 'embed-field-grid' },
      fieldRow({ id: `${base}-title`, label: 'Title', stacked: true, control: [title, titleMeter.row] }),
      fieldRow({ id: `${base}-url`, label: 'Title link', hint: 'Optional. Opens when the title is clicked.', stacked: true,
        control: textControl(st, {
          id: `${base}-url`, value: embed.url, max: LIMITS.url, placeholder: 'https://example.com', mono: true,
          onInput: (value) => { embed.url = value; touched(); },
        }) }),
      h('div', { class: 'embed-field-full' },
        fieldRow({ id: `${base}-description`, label: 'Description', stacked: true, control: [description, descMeter.row] })),
      fieldRow({ id: `${base}-author`, label: 'Author name', stacked: true,
        control: textControl(st, {
          id: `${base}-author`, value: embed.authorName, max: LIMITS.authorName,
          onInput: (value) => { embed.authorName = value; touched(); },
        }) }),
      fieldRow({ id: `${base}-author-icon`, label: 'Author icon', hint: 'A link to an image.', stacked: true,
        control: textControl(st, {
          id: `${base}-author-icon`, value: embed.authorIcon, max: LIMITS.url, mono: true, placeholder: 'https://…',
          onInput: (value) => { embed.authorIcon = value; touched(); },
        }) }),
      fieldRow({ id: `${base}-footer`, label: 'Footer', stacked: true, control: [footer, footerMeter.row] }),
      fieldRow({ id: `${base}-footer-icon`, label: 'Footer icon', hint: 'A link to an image.', stacked: true,
        control: textControl(st, {
          id: `${base}-footer-icon`, value: embed.footerIcon, max: LIMITS.url, mono: true, placeholder: 'https://…',
          onInput: (value) => { embed.footerIcon = value; touched(); },
        }) }),
      fieldRow({ id: `${base}-thumbnail`, label: 'Thumbnail', hint: 'A small image in the corner.', stacked: true,
        control: textControl(st, {
          id: `${base}-thumbnail`, value: embed.thumbnail, max: LIMITS.url, mono: true, placeholder: 'https://…',
          onInput: (value) => { embed.thumbnail = value; touched(); },
        }) }),
      fieldRow({ id: `${base}-image`, label: 'Image', hint: 'A large image below the text.', stacked: true,
        control: textControl(st, {
          id: `${base}-image`, value: embed.image, max: LIMITS.url, mono: true, placeholder: 'https://…',
          onInput: (value) => { embed.image = value; touched(); },
        }) }),
      fieldRow({ id: `${base}-color`, label: 'Bar colour', hint: 'Leave it on the default to follow the server colours.', stacked: true,
        control: colorControl(st, {
          id: `${base}-color`, value: embed.color, fallback: ctx.color('primary'), touched,
          onChange: (value) => { embed.color = value; },
        }) }),
      fieldRow({ id: `${base}-timestamp`, label: 'Show a timestamp', hint: 'Discord adds the current time to the footer.',
        control: switchControl({
          id: `${base}-timestamp`, checked: embed.timestamp, label: `Timestamp on embed ${index + 1}`,
          onChange: (value) => { embed.timestamp = value; touched(); },
        }) }),
      h('div', { class: 'embed-field-full' },
        h('div', { class: 'embed-field-foot' },
          h('span', { class: 'char-meter-label' }, plural(embed.fields.length, 'field')),
          button('Add field', {
            kind: 'ghost', small: true, icon: 'plus',
            disabled: st.busy || embed.fields.length >= MAX_FIELDS,
            onclick: () => { embed.fields.push({ name: '', value: '', inline: false }); ctx.refresh(); },
          })),
        embed.fields.length > 0 && h('div', { class: 'embed-btn-list', style: { marginTop: '10px' } },
          embed.fields.map((item, position) => fieldCard(ctx, st, embed, position, touched))))));
}

function fieldCard(ctx, st, embed, position, touched) {
  const item = embed.fields[position];
  const base = `resp-field-${position}`;
  const nameId = `${base}-name`;
  const valueId = `${base}-value`;
  return h('div', { class: 'embed-field-card' },
    h('div', { class: 'embed-btn-card-head' },
      h('span', { class: 'embed-field-name' }, icon('hash', 'icon icon-xs'), `Field ${position + 1}`),
      h('div', { class: 'embed-btn-card-tools' },
        button(null, {
          kind: 'ghost', small: true, icon: 'trash-2', title: 'Remove this field', aria: `Remove field ${position + 1}`,
          onclick: () => { embed.fields.splice(position, 1); ctx.refresh(); },
        }))),
    h('div', { class: 'embed-field-grid' },
      fieldRow({ id: nameId, label: 'Name', stacked: true,
        control: textControl(st, {
          id: nameId, value: item.name, max: LIMITS.fieldName,
          onInput: (value) => { item.name = value; touched(); },
        }) }),
      fieldRow({ id: valueId, label: 'Value', stacked: true,
        control: textControl(st, {
          id: valueId, value: item.value, max: LIMITS.fieldValue,
          onInput: (value) => { item.value = value; touched(); },
        }) })),
    h('div', { class: 'embed-field-foot' },
      h('label', { class: 'embed-field-row', for: `${base}-inline` },
        h('span', { class: 'char-meter-label' }, 'Inline'),
        h('input', {
          type: 'checkbox', role: 'switch', class: 'switch', id: `${base}-inline`, checked: item.inline,
          'aria-label': `Show field ${position + 1} inline`,
          onchange: (event) => { item.inline = event.target.checked; touched(); },
        })),
      h('span', { class: 'field-hint' }, 'Inline fields sit side by side.')));
}

function buttonCard(ctx, st, index) {
  const entry = st.draft.buttons[index];
  const base = `resp-button-${index}`;
  const touched = () => changed(ctx, st);
  const isLink = entry.style === 'link';

  return h('div', { class: 'embed-btn-card' },
    h('div', { class: 'embed-btn-card-head' },
      h('span', { class: 'embed-field-name' }, icon('mouse-pointer-click', 'icon icon-xs'), `Button ${index + 1}`),
      h('div', { class: 'embed-btn-card-tools' },
        button(null, {
          kind: 'ghost', small: true, icon: 'trash-2', title: 'Remove this button', aria: `Remove button ${index + 1}`,
          onclick: () => { st.draft.buttons.splice(index, 1); st.focusId = null; ctx.refresh(); },
        }))),
    h('div', { class: 'embed-field-grid' },
      fieldRow({ id: `${base}-label`, label: 'Label', stacked: true,
        control: textControl(st, {
          id: `${base}-label`, value: entry.label, max: LIMITS.buttonLabel, placeholder: 'Open a ticket',
          onInput: (value) => { entry.label = value; touched(); },
        }) }),
      fieldRow({ id: `${base}-style`, label: 'Style', stacked: true,
        control: selectControl({
          id: `${base}-style`, value: entry.style, options: BUTTON_STYLES, label: `Style of button ${index + 1}`,
          onChange: (value) => { entry.style = value; ctx.refresh(); },
        }) }),
      fieldRow({ id: `${base}-emoji`, label: 'Emoji', hint: 'One emoji, or a custom emoji such as <:name:id>.', stacked: true,
        control: textControl(st, {
          id: `${base}-emoji`, value: entry.emoji, max: LIMITS.buttonEmoji,
          onInput: (value) => { entry.emoji = value; touched(); },
        }) }),
      isLink
        ? fieldRow({ id: `${base}-url`, label: 'Link', hint: 'Where the button goes. Required for link buttons.', stacked: true,
          control: textControl(st, {
            id: `${base}-url`, value: entry.url, max: LIMITS.url, mono: true, placeholder: 'https://example.com',
            onInput: (value) => { entry.url = value; touched(); },
          }) })
        : fieldRow({ id: `${base}-id`, label: 'Button ID', hint: 'The bot uses this to tell its buttons apart.', stacked: true,
          control: textControl(st, {
            id: `${base}-id`, value: entry.customId, max: 100, mono: true, placeholder: 'Generated on save',
            onInput: (value) => { entry.customId = value.trim(); touched(); },
          }) }),
      fieldRow({ id: `${base}-disabled`, label: 'Disabled', hint: 'Shown, but cannot be clicked.',
        control: switchControl({
          id: `${base}-disabled`, checked: entry.disabled, label: `Disable button ${index + 1}`,
          onChange: (value) => { entry.disabled = value; touched(); },
        }) })),
    h('p', { class: 'field-hint' }, `Shown as a ${STYLE_LABELS[entry.style] ?? 'Secondary'} button.`));
}

function webhookSection(ctx, st, current) {
  const touched = () => changed(ctx, st);
  if (!current.supportsWebhook) {
    return fieldRow({
      id: 'resp-webhook-note',
      label: 'Webhook',
      hint: 'Melon posts this message itself, so it cannot carry a webhook name or avatar.',
      control: h('span', { class: 'badge badge-muted' }, 'Not available'),
    });
  }
  const hook = st.draft.webhook ?? blankWebhook();
  const edit = (slot) => (value) => {
    st.draft.webhook = { ...(st.draft.webhook ?? blankWebhook()), [slot]: value };
    touched();
  };
  return [
    fieldRow({ id: 'resp-webhook-name', label: 'Webhook name', hint: 'Leave it empty to post as the bot.', stacked: true,
      control: textControl(st, {
        id: 'resp-webhook-name', value: hook.username, max: LIMITS.webhookName, placeholder: 'Webhook name',
        onInput: edit('username'),
      }) }),
    fieldRow({ id: 'resp-webhook-avatar', label: 'Webhook avatar', hint: 'A link to an image. Leave it empty for the bot avatar.', stacked: true,
      control: textControl(st, {
        id: 'resp-webhook-avatar', value: hook.avatarUrl, max: LIMITS.url, mono: true, placeholder: 'https://…',
        onInput: edit('avatarUrl'),
      }) }),
    st.draft.webhook && h('div', { class: 'action-row' },
      button('Clear the webhook identity', {
        kind: 'ghost', small: true, icon: 'x',
        onclick: () => { st.draft.webhook = null; ctx.refresh(); },
      })),
  ];
}

// ---- Actions ---------------------------------------------------------------------------------

function insertToken(ctx, st, token) {
  let control = st.focusId ? document.getElementById(st.focusId) : null;
  if (!control || !control.isConnected || control.disabled || !('selectionStart' in control)) {
    control = document.getElementById('resp-content');
  }
  if (!control || control.disabled) {
    ctx.toast('Click a text box first, then choose a placeholder.', 'info', 'info');
    return;
  }
  const start = control.selectionStart ?? control.value.length;
  const end = control.selectionEnd ?? start;
  control.setRangeText(token, start, end, 'end');
  control.dispatchEvent(new Event('input', { bubbles: true }));
  control.focus();
}

async function loadTemplates(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  try {
    const res = await ctx.fetch('/responses');
    st.templates = Array.isArray(res?.templates) ? res.templates : [];
    st.loaded = true;
    const chosen = st.templates.find((entry) => entry.key === st.selectedKey) ?? st.templates[0] ?? null;
    if (chosen) selectTemplate(ctx, st, chosen);
  } catch (error) {
    st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

async function saveTemplate(ctx, st) {
  const current = st.templates.find((entry) => entry.key === st.selectedKey);
  if (!current || st.busy || ctx.readOnly) return;
  const reason = blockReason(st);
  if (reason) {
    ctx.toast(reason, 'error');
    return;
  }
  st.busy = true;
  ctx.refresh();
  try {
    const res = await ctx.put(`/responses/${encodeURIComponent(current.key)}`, { template: st.draft });
    const config = res?.template;
    if (config) {
      replaceConfig(st, config);
      applyConfig(st, config);
    }
    ctx.toast(`Saved “${config?.label ?? current.label ?? current.key}”.`, 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
    refreshPreview(ctx, st);
  }
}

async function resetTemplate(ctx, st) {
  const current = st.templates.find((entry) => entry.key === st.selectedKey);
  if (!current || st.busy || ctx.readOnly) return;
  if (!confirm(`Reset “${current.label ?? current.key}” to Melon's default message?`)) return;
  st.busy = true;
  ctx.refresh();
  try {
    const res = await ctx.post(`/responses/${encodeURIComponent(current.key)}/reset`, {});
    const config = res?.template;
    if (config) {
      replaceConfig(st, config);
      applyConfig(st, config);
    }
    ctx.toast(`Restored the default for “${current.label ?? current.key}”.`, 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
    refreshPreview(ctx, st);
  }
}

async function testTemplate(ctx, st) {
  if (!st.selectedKey || st.busy || ctx.readOnly) return;
  if (!st.testChannelId) {
    ctx.toast('Pick a channel to send the test to.', 'info');
    return;
  }
  st.busy = true;
  ctx.refresh();
  try {
    const res = await ctx.post(`/responses/${encodeURIComponent(st.selectedKey)}/test`, {
      channelId: st.testChannelId,
      template: st.draft,
    });
    const where = res?.sent?.channelId ? `#${ctx.channel(res.sent.channelId) ?? 'the channel'}` : 'the channel';
    ctx.toast(`Test message sent to ${where}.`, 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

async function exportTemplates(ctx, format) {
  try {
    const res = await ctx.fetch(`/responses/export?format=${format}`);
    const text = typeof res?.content === 'string' ? res.content : '';
    if (!text.trim()) throw new Error('The server sent an empty export.');
    const blob = new Blob([text], { type: format === 'yaml' ? 'text/yaml' : 'application/json' });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 10);
    const link = h('a', { href: url, download: `melon-responses-${stamp}.${format}` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    ctx.toast(`Exported the customised messages as ${format.toUpperCase()}.`, 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  }
}

async function importTemplates(ctx, st) {
  if (st.busy || ctx.readOnly) return;
  if (!st.importText.trim()) {
    ctx.toast('Paste the JSON or YAML to import first.', 'error');
    return;
  }
  st.busy = true;
  ctx.refresh();
  try {
    const res = await ctx.post('/responses/import', { content: st.importText, format: st.importFormat });
    st.importResult = res?.result ?? null;
    if (Array.isArray(res?.templates)) st.templates = res.templates;
    const updated = st.templates.find((entry) => entry.key === st.selectedKey) ?? st.templates[0] ?? null;
    if (updated) {
      st.selectedKey = updated.key;
      applyConfig(st, updated);
    }
    const result = st.importResult;
    ctx.toast(
      result
        ? `Imported ${number(result.applied)} of ${plural(result.total, 'template')}${result.skipped > 0 ? `, ${number(result.skipped)} skipped` : ''}.`
        : 'Templates imported.',
      result && result.skipped > 0 ? 'error' : 'success',
    );
  } catch (error) {
    st.importResult = { ok: false, total: 0, applied: 0, skipped: 0, results: [], error: error.message };
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
    refreshPreview(ctx, st);
  }
}

function importPanel(ctx, st) {
  const format = h('select', {
    class: 'select',
    id: 'resp-import-format',
    'aria-label': 'Import format',
    onchange: (event) => { st.importFormat = event.target.value; },
  }, [
    ['auto', 'Detect the format'],
    ['json', 'JSON'],
    ['yaml', 'YAML'],
  ].map(([value, label]) => h('option', { value }, label)));
  format.value = st.importFormat;

  const area = h('textarea', {
    class: 'input mono',
    id: 'resp-import-text',
    rows: 10,
    spellcheck: 'false',
    placeholder: 'Paste an export from this page, another server, or a file written by hand.',
    value: st.importText,
    'aria-label': 'Templates to import',
    onfocus: () => { st.focusId = 'resp-import-text'; },
    oninput: (event) => { st.importText = event.target.value; },
  });

  const result = st.importResult;
  const failures = result && Array.isArray(result.results) ? result.results.filter((entry) => !entry.ok) : [];

  return h('div', { class: 'studio-panel' },
    h('div', { class: 'studio-panel-head' },
      h('div', null,
        h('p', { class: 'studio-panel-title' }, icon('upload', 'icon icon-xs'), 'Import responses'),
        h('p', { class: 'studio-panel-sub' }, 'JSON or YAML. Each template is checked on its own, so one bad entry never blocks the rest.')),
      h('div', { class: 'studio-toolbar-end' },
        button(null, { kind: 'ghost', small: true, icon: 'x', aria: 'Close import', title: 'Close import', onclick: () => { st.importOpen = false; ctx.refresh(); } }))),
    h('div', { class: 'studio-panel-body' },
      fieldRow({ id: 'resp-import-format', label: 'Format', stacked: true, control: format }),
      fieldRow({ id: 'resp-import-text', label: 'Templates', hint: 'A file from Export, or the same shape written by hand. Keys must match the message list.', stacked: true, control: area }),
      result && h('div', { class: 'field field-stacked' },
        h('p', { class: 'field-hint' },
          result.error ? result.error : `${number(result.applied ?? 0)} saved, ${number(result.skipped ?? 0)} skipped of ${plural(result.total ?? 0, 'template')}.`),
        failures.length > 0 && h('ul', { class: 'embed-btn-list' },
          failures.slice(0, MAX_ERRORS).map((entry) => h('li', { class: 'field-hint' },
            h('code', { class: 'mono' }, entry.key || '(no key)'), ' — ', (entry.errors ?? []).join(' ')))),
        failures.length > MAX_ERRORS && h('p', { class: 'field-hint' }, `…and ${number(failures.length - MAX_ERRORS)} more.`))),
    h('div', { class: 'studio-panel-foot' },
      h('span', { class: 'field-hint' }, 'Importing replaces the messages named in the file. Everything else is left alone.'),
      button('Import templates', {
        kind: 'primary', small: true, icon: 'upload', disabled: st.busy || ctx.readOnly,
        onclick: () => importTemplates(ctx, st),
      })));
}

// ---- Page ------------------------------------------------------------------------------------

export const responseEditorPage = {
  key: 'responses',
  label: 'Bot Responses',
  icon: 'message-square-text',
  group: 'Customize',
  intro: 'Every message the bot posts, in one place. Placeholders are checked before saving, and the preview shows what members will see.',
  render(ctx) {
    const st = getState(ctx);
    st.nodes = {};

    if (!st.loaded && !st.loading && !st.error) loadTemplates(ctx, st);

    if (st.error) {
      return h('div', { class: 'studio-shell' },
        alert('error', 'triangle-alert',
          h('p', null, st.error),
          h('p', { class: 'field-hint' }, 'The list of messages could not be loaded, so nothing can be edited yet.')),
        h('div', { class: 'action-row' },
          button('Try again', {
            kind: 'primary', icon: 'refresh-cw',
            onclick: () => { st.error = null; ctx.refresh(); },
          })));
    }

    if (!st.loaded) {
      return h('div', { class: 'studio-shell' },
        h('div', { class: 'dc' }, dcEmpty('loader-circle', 'Loading every message the bot posts…')));
    }

    if (st.templates.length === 0) {
      return h('div', { class: 'studio-shell' },
        alert('warn', 'info', 'This server has no editable messages yet. Turn on a module that posts messages and come back.'));
    }

    const current = st.templates.find((entry) => entry.key === st.selectedKey) ?? st.templates[0];
    if (!st.draft || st.selectedKey !== current.key) selectTemplate(ctx, st, current);

    const categories = [...new Set(st.templates.map((entry) => entry.category ?? 'Other'))].filter(Boolean);
    if (st.category !== 'all' && !categories.includes(st.category)) st.category = 'all';

    // ---- List ----
    const list = h('ul', { class: 'bot-embed-list', 'aria-label': 'Bot messages' });
    const countLabel = h('span', { class: 'char-meter-label' });
    const fillList = () => {
      const visible = st.templates.filter((entry) => templateMatches(entry, st.search, st.category));
      list.replaceChildren();
      let group = null;
      for (const entry of visible) {
        if (st.category === 'all') {
          const name = entry.category ?? 'Other';
          if (name !== group) {
            list.append(h('li', { class: 'char-meter-label', style: { padding: '8px 9px 2px' } }, name));
            group = name;
          }
        }
        list.append(h('li', null, listItem(ctx, st, entry)));
      }
      if (visible.length === 0) {
        list.append(h('li', { class: 'field-hint', style: { padding: '10px 9px' } }, 'No message matches that search.'));
      }
      countLabel.textContent = `${number(visible.length)} of ${number(st.templates.length)}`;
    };

    const search = h('input', {
      class: 'input',
      type: 'search',
      id: 'resp-search',
      placeholder: 'Search messages…',
      'aria-label': 'Search every bot message',
      value: st.search,
      'data-readonly-ok': true,
      style: { maxWidth: '320px' },
      oninput: (event) => {
        st.search = event.target.value;
        clearTimeout(st.searchTimer);
        st.searchTimer = setTimeout(fillList, 180);
      },
    });

    const categorySelect = h('select', {
      class: 'select',
      id: 'resp-category',
      'aria-label': 'Filter messages by category',
      'data-readonly-ok': true,
      onchange: (event) => { st.category = event.target.value; fillList(); },
    }, [
      h('option', { value: 'all' }, 'All categories'),
      ...categories.map((name) => h('option', { value: name }, name)),
    ]);
    categorySelect.value = st.category;

    fillList();

    const keep = (label, options) => {
      const node = button(label, options);
      node.setAttribute('data-readonly-ok', '');
      return node;
    };

    const toolbar = h('div', { class: 'studio-toolbar' },
      h('div', { class: 'studio-toolbar-start' }, search, categorySelect),
      h('div', { class: 'studio-toolbar-end' },
        countLabel,
        keep('Export JSON', { kind: 'secondary', small: true, icon: 'download', onclick: () => exportTemplates(ctx, 'json') }),
        keep('Export YAML', { kind: 'secondary', small: true, icon: 'download', onclick: () => exportTemplates(ctx, 'yaml') }),
        button(st.importOpen ? 'Close import' : 'Import', {
          kind: 'secondary', small: true, icon: st.importOpen ? 'x' : 'upload',
          onclick: () => { st.importOpen = !st.importOpen; ctx.refresh(); },
        })));

    // ---- Editor ----
    const dirty = !same(st.draft, st.original);
    const saveButton = button('Save', {
      kind: 'primary', small: true, icon: 'check', disabled: true,
      onclick: () => saveTemplate(ctx, st),
    });
    const resetButton = button('Reset', {
      kind: 'ghost', small: true, icon: 'rotate-ccw',
      disabled: !current.customized,
      onclick: () => resetTemplate(ctx, st),
    });
    const status = h('div', { class: 'action-row' });
    const validation = h('div', { class: 'field field-stacked', style: { padding: '0' } });

    st.nodes = {
      preview: h('div'),
      validation,
      status,
      save: saveButton,
      reset: resetButton,
      test: null,
    };

    const contentMeter = counter(LIMITS.content);
    const content = textControl(st, {
      id: 'resp-content',
      value: st.draft.content,
      rows: 3,
      max: LIMITS.content,
      placeholder: 'Message text outside the embed…',
      onInput: (value) => { st.draft.content = value; contentMeter.update(value); changed(ctx, st); },
    });
    contentMeter.update(st.draft.content);

    const placeholderChips = st.placeholders.length > 0
      ? h('div', { class: 'placeholder-chips', role: 'group', 'aria-label': 'Insert a placeholder' },
        st.placeholders.map((entry) => h('button', {
          type: 'button',
          class: 'placeholder-chip',
          title: entry.desc || `Insert ${entry.token}`,
          onmousedown: (event) => event.preventDefault(),
          onclick: () => insertToken(ctx, st, entry.token),
        }, entry.token)))
      : h('p', { class: 'field-hint' }, 'This message fills no placeholders. Every word is sent as written.');

    const editorHead = h('div', { class: 'studio-panel-head' },
      h('div', null,
        h('p', { class: 'studio-panel-title' }, icon('message-square-text', 'icon icon-xs'), current.label ?? current.key),
        h('p', { class: 'studio-panel-sub' },
          [current.category, current.moduleLabel, current.key].filter(Boolean).join(' · '))),
      h('div', { class: 'studio-toolbar-end' },
        dirty && h('span', { class: 'badge badge-warning' }, 'Unsaved'),
        current.customized && h('span', { class: 'badge badge-success' }, 'Edited'),
        !current.customized && h('span', { class: 'badge badge-muted' }, 'Default'),
        resetButton,
        saveButton));

    const testChannel = h('select', {
      class: 'select',
      id: 'resp-test-channel',
      'aria-label': 'Channel for the test message',
      onchange: (event) => {
        st.testChannelId = event.target.value;
        if (st.nodes.test) st.nodes.test.disabled = Boolean(ctx.readOnly || st.busy || !st.testChannelId);
      },
    }, [
      h('option', { value: '' }, 'Pick a channel…'),
      ...channelOptions(ctx.data, ['text', 'announcement']).map((group) => h('optgroup', { label: group.group },
        group.options.map((option) => h('option', { value: option.value }, option.label)))),
    ]);
    testChannel.value = st.testChannelId;
    const testButton = button('Send test', {
      kind: 'secondary', small: true, icon: 'play',
      disabled: !st.testChannelId || st.busy || ctx.readOnly,
      onclick: () => testTemplate(ctx, st),
    });
    st.nodes.test = testButton;

    const editor = h('div', { class: 'studio-panel' },
      editorHead,
      h('div', { class: 'studio-panel-body' },
        h('div', { class: 'field field-stacked' },
          h('div', { class: 'field-text' },
            h('p', { class: 'field-label' }, 'Allowed placeholders'),
            h('p', { class: 'field-hint' }, 'Click one to insert it into the text box you used last. Only these are accepted for this message.')),
          placeholderChips),
        validation,
        fieldRow({
          id: 'resp-content',
          label: 'Message text',
          hint: `Appears above any embed. ${number(LIMITS.content)} characters at most.`,
          stacked: true,
          control: [content, contentMeter.row],
        }),
        st.draft.embeds.map((_, index) => embedCard(ctx, st, index)),
        st.draft.embeds.length < MAX_EMBEDS && h('div', { class: 'action-row' },
          button('Add embed', {
            kind: 'ghost', small: true, icon: 'plus',
            disabled: st.busy,
            onclick: () => { st.draft.embeds.push(blankEmbed()); st.focusId = null; ctx.refresh(); },
          })),
        h('div', { class: 'field field-stacked' },
          h('div', { class: 'field-text' },
            h('p', { class: 'field-label' }, 'Webhook identity'),
            h('p', { class: 'field-hint' }, 'A webhook makes the message look like it came from a person or another app.')),
          webhookSection(ctx, st, current)),
        h('div', { class: 'field field-stacked' },
          h('div', { class: 'field-text' },
            h('p', { class: 'field-label' }, 'Buttons'),
            h('p', { class: 'field-hint' }, 'Up to five buttons per row. Link buttons open a page; the others answer to the bot.')),
          st.draft.buttons.length > 0 && h('div', { class: 'embed-btn-list' },
            st.draft.buttons.map((_, index) => buttonCard(ctx, st, index))),
          h('div', { class: 'action-row' },
            button('Add button', {
              kind: 'ghost', small: true, icon: 'plus',
              disabled: st.busy || st.draft.buttons.length >= MAX_BUTTONS,
              onclick: () => { st.draft.buttons.push(blankButton()); st.focusId = null; ctx.refresh(); },
            })))),
      h('div', { class: 'studio-panel-foot' },
        h('div', { class: 'action-row' }, testChannel, testButton),
        status));

    const previewPanel = h('div', { class: 'studio-pane is-preview' },
      h('div', { class: 'studio-panel' },
        h('div', { class: 'studio-panel-head' },
          h('p', { class: 'studio-panel-title' }, icon('eye', 'icon icon-xs'), 'In Discord'),
          h('p', { class: 'studio-panel-sub' }, 'Filled with sample values')),
        h('div', { class: 'studio-panel-body' }, st.nodes.preview),
        h('div', { class: 'studio-panel-foot' },
          h('p', { class: 'field-hint' }, 'This is how the message reads with the sample data for this server.'))));

    paintPreviewBody(ctx, st);
    paintValidation(ctx, st);
    paintStatus(ctx, st);

    return h('div', { class: 'studio-shell' },
      st.importOpen && importPanel(ctx, st),
      toolbar,
      h('div', { class: 'bot-embed-layout' },
        h('div', { class: 'studio-pane' }, list),
        h('div', { class: 'studio-split' },
          h('div', { class: 'studio-pane' }, editor),
          previewPanel)));
  },
};
