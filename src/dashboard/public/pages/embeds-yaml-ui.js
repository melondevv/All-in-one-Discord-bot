// Embed Studio: the YAML layer, the shared payload model and the Discord preview renderer.
// CSP-strict ES module: every node comes from h(), every dynamic style goes through CSSOM,
// and no third-party host is ever loaded (only cdn.discordapp.com images are shown).
import { button, dcEmpty, discord, h, icon, message, number } from '/ui.js';
import { AI_EMBED_PROMPT, YAML_COMPLETIONS, payloadToYaml, tokenizeYamlLine, yamlToPayload } from '/embed-yaml.js';

// ---- Limits (mirrored by the server) -------------------------------------------------------

export const MAX_EMBEDS = 10;
export const MAX_FIELDS = 25;
export const MAX_BUTTONS = 5;
export const MAX_CONTENT = 2000;
export const MAX_TOTAL_CHARS = 6000;

export const BUTTON_STYLES = [
  { value: 'link', label: 'Link' },
  { value: 'primary', label: 'Primary' },
  { value: 'secondary', label: 'Secondary' },
  { value: 'success', label: 'Success' },
  { value: 'danger', label: 'Danger' },
];

const DISCORD_CDN_RE = /^https:\/\/cdn\.discordapp\.com\//i;
const HEX_RE = /^#[0-9a-f]{6}$/i;
const str = (value) => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// ---- Payload model --------------------------------------------------------------------------

export function emptyEmbed() {
  return {
    title: '',
    url: '',
    description: '',
    color: null,
    authorName: '',
    authorUrl: '',
    authorIcon: '',
    footerText: '',
    footerIcon: '',
    thumbnail: '',
    image: '',
    timestamp: false,
    timestampAt: '',
    fields: [],
  };
}

export function emptyButton() {
  return { label: '', style: 'link', url: '', customId: '', emoji: '', disabled: false };
}

export function emptyPayload() {
  return { content: '', embeds: [emptyEmbed()], buttons: [] };
}

function normalizeField(raw) {
  return {
    name: str(raw?.name),
    value: str(raw?.value),
    inline: Boolean(raw?.inline),
  };
}

function normalizeColor(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const number = Math.trunc(value);
    if (number < 0 || number > 0xffffff) return null;
    return `#${number.toString(16).padStart(6, '0')}`;
  }
  return typeof value === 'string' && HEX_RE.test(value.trim()) ? value.trim().toLowerCase() : null;
}

export function normalizeEmbed(raw) {
  const e = isObject(raw) ? raw : {};
  const author = typeof e.author === 'string' ? { name: e.author } : isObject(e.author) ? e.author : {};
  const footer = typeof e.footer === 'string' ? { text: e.footer } : isObject(e.footer) ? e.footer : {};
  const timestampValue = e.timestampAt ?? e.timestamp;
  return {
    title: str(e.title),
    url: str(e.url ?? e.title_url ?? e.titleUrl),
    description: str(e.description),
    color: normalizeColor(e.color),
    authorName: str(e.authorName ?? author.name),
    authorUrl: str(e.authorUrl ?? author.url),
    authorIcon: str(e.authorIcon ?? author.iconURL ?? author.icon_url ?? author.icon),
    footerText: str(e.footerText ?? footer.text),
    footerIcon: str(e.footerIcon ?? footer.iconURL ?? footer.icon_url ?? footer.icon),
    thumbnail: str(e.thumbnail),
    image: str(e.image),
    timestamp: Boolean(timestampValue),
    timestampAt: typeof timestampValue === 'string' ? timestampValue : '',
    fields: Array.isArray(e.fields) ? e.fields.slice(0, MAX_FIELDS).map(normalizeField) : [],
  };
}

function normalizeButton(raw) {
  const b = isObject(raw) ? raw : {};
  const style = BUTTON_STYLES.some((s) => s.value === b.style) ? b.style : (str(b.url) ? 'link' : 'secondary');
  return {
    label: str(b.label),
    style,
    url: str(b.url),
    customId: str(b.customId ?? b.custom_id ?? b.id),
    emoji: str(b.emoji),
    disabled: Boolean(b.disabled),
  };
}

// Accepts the canonical { content, embeds, buttons } payload, a legacy { content, embed, buttons }
// payload, the row-based shape used by early studio drafts, or a raw template from the API.
export function normalizePayload(raw) {
  const p = isObject(raw) ? raw : {};
  const looksLikeEmbed = !('embeds' in p) && !('embed' in p) && !('content' in p) && !('buttons' in p)
    && ['title', 'description', 'author', 'authorName', 'footer', 'footerText', 'fields', 'image', 'thumbnail', 'color'].some((key) => p[key] !== undefined);
  const embeds = looksLikeEmbed
    ? [normalizeEmbed(p)]
    : Array.isArray(p.embeds)
      ? p.embeds.slice(0, MAX_EMBEDS).map(normalizeEmbed)
      : p.embed && typeof p.embed === 'object'
        ? [normalizeEmbed(p.embed)]
        : [];

  let flat = [];
  if (Array.isArray(p.buttons)) flat = p.buttons.map(normalizeButton);
  else if (Array.isArray(p.components)) flat = p.components.flatMap((row) => (Array.isArray(row?.buttons) ? row.buttons : Array.isArray(row) ? row : [row])).map(normalizeButton);

  return {
    content: str(p.content).slice(0, MAX_CONTENT),
    embeds: embeds.length > 0 ? embeds : [emptyEmbed()],
    buttons: flat.slice(0, MAX_BUTTONS),
  };
}

// The canonical payload written by /embed-yaml.js and read by the API: nested author and footer,
// a hex color, a timestamp of true or an ISO string, and one row of up to five buttons.
export function toCanonical(payload) {
  const p = normalizePayload(payload);
  return {
    content: p.content,
    embeds: p.embeds.map((e) => {
      const embed = {
        title: e.title,
        url: e.url,
        description: e.description,
        color: e.color,
        author: { name: e.authorName, url: e.authorUrl, icon: e.authorIcon },
        thumbnail: e.thumbnail,
        image: e.image,
        fields: e.fields.map((f) => ({ name: f.name, value: f.value, inline: f.inline })),
        footer: { text: e.footerText, icon: e.footerIcon },
        timestamp: e.timestampAt || (e.timestamp ? true : null),
      };
      return embed;
    }),
    buttons: p.buttons.map((b) => ({
      label: b.label,
      style: b.style,
      url: b.style === 'link' ? b.url : '',
      customId: b.style === 'link' ? '' : b.customId,
      emoji: b.emoji,
      ...(b.disabled ? { disabled: true } : null),
    })),
  };
}

export const wirePayload = (payload) => toCanonical(payload);

export const embedCharCount = (embed) => (
  str(embed?.title).length +
  str(embed?.description).length +
  str(embed?.authorName).length +
  str(embed?.footerText).length +
  (Array.isArray(embed?.fields)
    ? embed.fields.reduce((sum, f) => sum + str(f?.name).length + str(f?.value).length, 0)
    : 0)
);

export const payloadCharCount = (payload) => (
  str(payload?.content).length +
  (Array.isArray(payload?.embeds) ? payload.embeds.reduce((sum, e) => sum + embedCharCount(e), 0) : 0)
);

export function payloadHasContent(payload) {
  const p = normalizePayload(payload);
  if (p.content.trim()) return true;
  if (p.embeds.some(hasEmbedVisual)) return true;
  return p.buttons.some((b) => b.label.trim());
}

export function hasEmbedVisual(embed) {
  return Boolean(
    str(embed?.title).trim() ||
    str(embed?.description).trim() ||
    str(embed?.authorName).trim() ||
    str(embed?.footerText).trim() ||
    str(embed?.thumbnail).trim() ||
    str(embed?.image).trim() ||
    (Array.isArray(embed?.fields) && embed.fields.length > 0),
  );
}

export function embedName(embed, index = 0) {
  const title = str(embed?.title).trim();
  return title || `Embed ${index + 1}`;
}

export const payloadTitle = (payload) => {
  const p = normalizePayload(payload);
  const titled = p.embeds.map((e) => str(e.title).trim()).find(Boolean);
  return titled || str(p.content).trim().slice(0, 60) || 'Untitled embed';
};

// ---- URLs in previews -----------------------------------------------------------------------

export const isPreviewImageUrl = (url) => typeof url === 'string' && DISCORD_CDN_RE.test(url.trim());
export const isHttpUrl = (url) => typeof url === 'string' && /^https?:\/\/[^\s<>"]+$/i.test(url.trim());
export function hostnameOf(url) {
  try {
    return new URL(String(url).trim()).hostname;
  } catch {
    return 'external image';
  }
}

// Turns channelOptions() groups into <optgroup> nodes for a <select>.
export function optionNodes(options) {
  return options.map((option) => (option.options
    ? h('optgroup', { label: option.group }, optionNodes(option.options))
    : h('option', { value: option.value ?? '', disabled: option.disabled }, option.label)));
}

// ---- Discord preview ------------------------------------------------------------------------

function timestampLabel(embed) {
  const iso = str(embed?.timestampAt).trim();
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  const date = Number.isNaN(parsed) ? new Date() : new Date(parsed);
  const today = date.toDateString() === new Date().toDateString();
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return today ? `Today at ${time}` : `${date.toLocaleDateString()} ${time}`;
}

function previewEmbed(embed, fallbackColor) {
  const fields = embed.fields.filter((f) => f.name.trim() || f.value.trim());
  const footer = [str(embed.footerText).trim(), embed.timestamp ? timestampLabel(embed) : ''].filter(Boolean).join(' • ');
  return {
    color: embed.color || fallbackColor,
    author: str(embed.authorName).trim() ? { name: str(embed.authorName).trim(), icon: null } : null,
    title: str(embed.title).trim() || null,
    text: str(embed.description).trim() || null,
    fields: fields.map((f) => ({
      name: str(f.name).trim() || '(empty name)',
      value: str(f.value).trim() || '(empty value)',
      inline: Boolean(f.inline),
    })),
    thumbnail: null,
    footer: footer || null,
  };
}

function externalNotes(embed) {
  const notes = [];
  if (isHttpUrl(embed.image) && !isPreviewImageUrl(embed.image)) notes.push(`Image (${hostnameOf(embed.image)}) will display in Discord`);
  if (isHttpUrl(embed.thumbnail) && !isPreviewImageUrl(embed.thumbnail)) notes.push(`Thumbnail (${hostnameOf(embed.thumbnail)}) will display in Discord`);
  return notes;
}

function styleEmbedNode(node, embed) {
  const main = node.querySelector('.dc-embed-main');
  if (!main) return;
  if (str(embed.url).trim() && str(embed.title).trim()) main.querySelector('.dc-embed-title')?.classList.add('dc-link');
  const footerEl = main.querySelector('.dc-embed-footer');
  if (footerEl && isPreviewImageUrl(embed.footerIcon)) {
    footerEl.classList.add('dc-embed-footer-row');
    footerEl.prepend(h('img', { class: 'dc-embed-footer-icon', src: str(embed.footerIcon).trim(), alt: '' }));
  }
  if (str(embed.image).trim()) {
    const imageNode = isPreviewImageUrl(embed.image)
      ? h('img', { class: 'dc-embed-img', src: str(embed.image).trim(), alt: '' })
      : h('div', { class: 'dc-embed-img-note' },
        icon('image', 'icon icon-xs'),
        h('span', null, isHttpUrl(embed.image) ? `Image (${hostnameOf(embed.image)}) — shown in Discord` : 'Enter an http(s) image URL'));
    if (footerEl) main.insertBefore(imageNode, footerEl);
    else main.append(imageNode);
  }
  if (isPreviewImageUrl(embed.thumbnail)) {
    const media = node.querySelector('.dc-thumb');
    if (media) media.src = str(embed.thumbnail).trim();
    else node.append(h('img', { class: 'dc-thumb', src: str(embed.thumbnail).trim(), alt: '' }));
  }
}

// Renders every embed of a payload as one Discord message, with the bot or webhook identity.
// options: { channelId, identity, footnote, emptyText, vars, channelNote }
export function renderMultiEmbedPreview(ctx, payload, options = {}) {
  const { channelId, identity, footnote, emptyText, vars, channelNote = true } = options;
  const p = normalizePayload(payload);
  const filled = vars ? fillPayload(p, vars) : p;
  const embeds = filled.embeds.filter(hasEmbedVisual);
  const buttons = filled.buttons.filter((b) => str(b.label).trim());
  const hasContent = str(filled.content).trim().length > 0;

  if (!hasContent && embeds.length === 0 && buttons.length === 0) {
    return discord(dcEmpty('layout-template', emptyText ?? 'Add message text or embed content to preview it here.'));
  }

  const preview = embeds.map((e) => previewEmbed(e, ctx.color('primary')));
  const where = channelId
    ? { text: `#${ctx.channel(channelId) ?? 'deleted-channel'}` }
    : null;

  const msg = message({
    author: identity ?? ctx.bot,
    names: ctx.names,
    where,
    content: hasContent ? filled.content : null,
    embeds: preview,
    buttons: buttons.map((b) => ({ label: b.label, style: b.style === 'link' ? 'secondary' : b.style, emoji: b.emoji, link: b.style === 'link' })),
  });

  // Discord features ui.js does not draw on its own: title links, footer icons, big images and
  // thumbnails. The nodes are patched in place, never rebuilt.
  const nodes = msg.querySelectorAll('.dc-embed');
  embeds.forEach((embed, index) => {
    if (nodes[index]) styleEmbedNode(nodes[index], embed);
  });

  buttons.forEach((button, index) => {
    if (!button.disabled) return;
    const node = msg.querySelectorAll('.dc-actions .dc-button')[index];
    if (node) node.style.setProperty('opacity', '0.5');
  });

  const notes = [...embeds.flatMap(externalNotes), footnote].filter(Boolean);
  const body = msg.querySelector('.dc-body');
  if (body) {
    if (notes.length > 0) body.append(h('p', { class: 'dc-footnote' }, notes.join(' · ')));
    else if (!channelId && channelNote) body.append(h('p', { class: 'dc-footnote' }, 'No channel picked yet'));
  }

  return discord(msg);
}

export function fillPayload(payload, vars) {
  const p = normalizePayload(payload);
  const fill = (text) => (text ? text.replace(/\{([\w.]+)\}/g, (match, key) => (Object.hasOwn(vars, key) ? String(vars[key]) : match)) : text);
  return {
    content: fill(p.content),
    embeds: p.embeds.map((e) => ({
      ...e,
      title: fill(e.title),
      description: fill(e.description),
      authorName: fill(e.authorName),
      footerText: fill(e.footerText),
      fields: e.fields.map((f) => ({ ...f, name: fill(f.name), value: fill(f.value) })),
    })),
    buttons: p.buttons.map((b) => ({ ...b, label: fill(b.label), emoji: fill(b.emoji) })),
  };
}

// ---- YAML helpers ---------------------------------------------------------------------------

export const payloadToYamlText = (payload) => {
  try {
    return payloadToYaml(toCanonical(payload));
  } catch {
    return '';
  }
};

function issueText(issue) {
  if (!issue) return '';
  if (typeof issue === 'string') return issue;
  const message = str(issue.message ?? issue.error ?? issue.text).trim();
  if (!message) return '';
  const line = Number(issue.line ?? issue.lineNumber ?? issue.location?.line);
  const column = Number(issue.column ?? issue.col ?? issue.location?.column);
  if (Number.isFinite(line) && line > 0) return `Line ${line}${Number.isFinite(column) && column > 0 ? `, column ${column}` : ''}: ${message}`;
  return message;
}

function messageFrom(result) {
  const parts = [
    issueText(result?.error),
    issueText(result?.message),
    ...(Array.isArray(result?.errors) ? result.errors.map(issueText) : []),
  ].filter(Boolean);
  return parts.join(' ');
}

export function describeYamlError(error) {
  if (!error) return 'The YAML is not valid.';
  const message = str(error.message ?? error.error ?? error).trim() || 'The YAML is not valid.';
  const line = Number(error.line ?? error.lineNumber ?? error.location?.line);
  const column = Number(error.column ?? error.col ?? error.location?.column);
  if (Number.isFinite(line) && line > 0 && !/\bline\s+\d+/i.test(message)) {
    return `Line ${line}${Number.isFinite(column) && column > 0 ? `, column ${column}` : ''}: ${message}`;
  }
  return message;
}

export const errorLineOf = (message) => {
  const match = /\bline\s+(\d+)/i.exec(str(message));
  return match ? Number(match[1]) : 0;
};

// Both the parser result shapes are handled: { ok, payload, errors } and a bare payload.
export function parseYamlSource(text) {
  const source = str(text);
  if (!source.trim()) return { error: 'The editor is empty. Add YAML, import a file or load a template.' };
  let out;
  try {
    out = yamlToPayload(source);
  } catch (error) {
    return { error: describeYamlError(error) };
  }
  if (out && typeof out.then === 'function') return { error: 'The YAML parser did not answer in time.' };
  if (!out) return { error: 'The YAML did not produce an embed.' };
  if (out.ok === false || out.valid === false || out.success === false) {
    return { error: messageFrom(out) || describeYamlError(out) };
  }
  if (Array.isArray(out.errors) && out.errors.length > 0) return { error: messageFrom(out) };
  const payload = out.payload ?? out.data ?? out.value ?? out;
  if (!isObject(payload)) return { error: 'The YAML did not produce an embed.' };
  const warnings = Array.isArray(out.warnings) ? out.warnings.filter((warning) => typeof warning === 'string') : [];
  return { payload: normalizePayload(payload), warnings };
}

// Shown when the draft is empty, so the editor never opens on a blank, invalid page.
export const STARTER_YAML = [
  '# Everything here is optional except one embed or some content.',
  'content: A short line above the embed',
  'embeds:',
  '  - title: Welcome to {server}',
  '    description: Write the message here. Discord markdown such as **bold** works.',
  "    color: '#8fd14f'",
  '    footer:',
  '      text: Sent by Melon',
  'buttons: []',
  '',
].join('\n');

// ---- Clipboard and downloads ----------------------------------------------------------------

export async function copyText(text) {
  const value = str(text);
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const area = h('textarea', { class: 'input', value, readonly: true, 'aria-label': 'Text to copy', style: { position: 'fixed', top: '-1000px', left: '-1000px' } });
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

export function downloadText(filename, text, type = 'application/yaml') {
  const blob = new Blob([str(text)], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: filename, style: { display: 'none' } });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function insertAtCursor(control, text) {
  if (!control) return;
  const start = control.selectionStart ?? control.value.length;
  const end = control.selectionEnd ?? control.value.length;
  control.setRangeText(text, start, end, 'end');
  control.dispatchEvent(new Event('input', { bubbles: true }));
  control.focus();
}

// ---- Syntax highlighting --------------------------------------------------------------------

const TOKEN_COLORS = {
  key: '#9ad06a',
  string: '#e7c184',
  number: '#7fd0e8',
  boolean: '#7fd0e8',
  bool: '#7fd0e8',
  null: '#c792ea',
  comment: 'var(--stone-dim)',
  punctuation: 'var(--stone)',
  dash: 'var(--stone)',
  anchor: '#c792ea',
  tag: '#7fd0e8',
  plain: 'var(--bone)',
  text: 'var(--bone)',
};

const tokenType = (token) => {
  const type = str(token?.type ?? token?.kind ?? token?.cls ?? token?.class ?? token?.token ?? 'plain').toLowerCase();
  return type.replace(/[^a-z0-9-]/g, '') || 'plain';
};

function lineTokens(line) {
  let out = null;
  try {
    out = tokenizeYamlLine(line);
  } catch {
    out = null;
  }
  if (!Array.isArray(out) || out.length === 0) return [{ type: 'plain', text: line }];
  return out.map((token) => (typeof token === 'string'
    ? { type: 'plain', text: token }
    : { type: tokenType(token), text: str(token?.text ?? token?.value ?? token?.raw ?? '') }))
    .filter((token) => token.text.length > 0);
}

function tokenSpan(token) {
  const type = token.type;
  const color = TOKEN_COLORS[type] ?? TOKEN_COLORS.plain;
  const fontStyle = type === 'comment' ? { fontStyle: 'italic' } : null;
  return h('span', { class: `yaml-tok-${type}`, style: { color, ...fontStyle } }, token.text);
}

function normalizeCompletions(list) {
  const out = [];
  const push = (item) => {
    if (!item) return;
    if (typeof item === 'string') {
      out.push({ label: item, detail: '', insert: item });
      return;
    }
    const label = item.label ?? item.key ?? item.name ?? item.value;
    if (!label) return;
    out.push({
      label: String(label),
      detail: str(item.detail ?? item.description ?? item.hint ?? ''),
      insert: str(item.insert ?? item.key ?? item.value ?? label),
    });
  };
  if (Array.isArray(list)) list.forEach(push);
  else if (isObject(list)) {
    Object.entries(list).forEach(([key, value]) => {
      if (typeof value === 'string') push({ label: key, detail: value });
      else if (isObject(value)) push({ label: value.label ?? key, ...value });
      else push(key);
    });
  }
  return out;
}

const COMPLETIONS = normalizeCompletions(YAML_COMPLETIONS);
const EDITOR_FONT = { fontFamily: 'var(--mono)', fontSize: '13px', lineHeight: '20px' };

// ---- YAML editor ----------------------------------------------------------------------------

// st: the studio state ({ draft, yaml, yamlError }).
// onPayloadChange(payload) runs when the YAML becomes valid; paintPreview() repaints the preview.
export function renderYamlEditor(ctx, st, { onPayloadChange, paintPreview, height = 420, id = 'embed-yaml', label = 'YAML source' } = {}) {
  if (typeof st.yaml !== 'string' || st.yaml.trim() === '') st.yaml = payloadToYamlText(st.draft ?? emptyPayload()) || STARTER_YAML;

  const gutterInner = h('div', { style: { ...EDITOR_FONT, paddingTop: '12px' } });
  const gutter = h('div', { class: 'yaml-gutter', 'aria-hidden': 'true', style: { width: '48px', flex: 'none', overflow: 'hidden', borderRight: '1px solid var(--line)', paddingRight: '10px', color: 'var(--stone-dim)', textAlign: 'right', userSelect: 'none' } }, gutterInner);
  const pre = h('pre', { class: 'yaml-pre', 'aria-hidden': 'true', style: { ...EDITOR_FONT, position: 'absolute', inset: '0', margin: '0', padding: '12px 14px', overflow: 'hidden', whiteSpace: 'pre', tabSize: '2', pointerEvents: 'none', color: 'var(--bone)' } });
  const ta = h('textarea', {
    class: 'input yaml-input',
    id,
    wrap: 'off',
    spellcheck: 'false',
    autocomplete: 'off',
    autocapitalize: 'off',
    'aria-label': label,
    value: st.yaml,
    style: { ...EDITOR_FONT, position: 'absolute', inset: '0', width: '100%', height: '100%', minHeight: '0', padding: '12px 14px', border: '0', borderRadius: '0', background: 'transparent', color: 'transparent', caretColor: 'var(--rind-pale)', whiteSpace: 'pre', overflow: 'auto', resize: 'none', tabSize: '2' },
  });
  ta.value = st.yaml;

  const shell = h('div', { class: 'yaml-shell', style: { display: 'flex', height: `${height}px`, border: '1px solid var(--line-strong)', background: 'var(--void)', overflow: 'hidden', position: 'relative' } },
    gutter,
    h('div', { style: { position: 'relative', flex: '1', minWidth: '0' } }, pre, ta));

  const menu = h('div', { class: 'yaml-complete', role: 'listbox', 'aria-label': 'YAML suggestions', hidden: true, style: { position: 'absolute', zIndex: '20', minWidth: '260px', maxWidth: '360px', maxHeight: '220px', overflowY: 'auto', border: '1px solid var(--line-strong)', background: 'var(--panel)', boxShadow: '0 12px 32px rgba(0, 0, 0, 0.45)' } });
  const wrap = h('div', { class: 'yaml-wrap', style: { position: 'relative' } }, shell, menu);

  const status = h('div', { class: 'yaml-status', role: 'status', 'aria-live': 'polite', style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', color: 'var(--stone)', fontSize: '13px' } });

  let items = [];
  let active = 0;

  function syncScroll() {
    pre.scrollTop = ta.scrollTop;
    pre.scrollLeft = ta.scrollLeft;
    gutterInner.style.setProperty('transform', `translateY(${-ta.scrollTop}px)`);
  }

  function paintHighlights() {
    const lines = ta.value.split('\n');
    const errorLine = st.yamlError?.line ?? 0;
    pre.replaceChildren(...lines.map((line, index) => {
      const tokens = lineTokens(line);
      return h('div', {
        class: 'yaml-line',
        style: {
          height: '20px',
          ...(errorLine === index + 1 ? { background: 'rgba(240, 113, 130, 0.12)' } : null),
        },
      }, tokens.length > 0 ? tokens.map(tokenSpan) : '\u200b');
    }));
    gutterInner.replaceChildren(...lines.map((line, index) => h('div', {
      style: { height: '20px', color: errorLine === index + 1 ? 'var(--flesh-lite)' : 'var(--stone-dim)' },
    }, String(index + 1))));
    syncScroll();
  }

  function paintStatus(payload, warnings = []) {
    if (st.yamlError) {
      status.style.setProperty('color', 'var(--flesh-lite)');
      status.replaceChildren(icon('triangle-alert', 'icon icon-xs'), h('span', null, st.yamlError.message));
      return;
    }
    status.style.setProperty('color', 'var(--stone)');
    const p = payload ?? st.draft ?? emptyPayload();
    const embeds = Array.isArray(p.embeds) ? p.embeds.length : 0;
    const chars = payloadCharCount(p);
    status.replaceChildren(
      icon('check', 'icon icon-xs'),
      h('span', { style: { color: 'var(--rind-pale)' } }, 'Valid YAML'),
      h('span', { 'aria-hidden': 'true' }, '·'),
      h('span', null, `${number(embeds)} embed${embeds === 1 ? '' : 's'}`),
      h('span', { 'aria-hidden': 'true' }, '·'),
      h('span', { class: chars > MAX_TOTAL_CHARS ? 'mono is-over' : 'mono', style: { color: chars > MAX_TOTAL_CHARS ? 'var(--flesh-lite)' : null } }, `${number(chars)} / ${number(MAX_TOTAL_CHARS)} chars`),
      warnings.length > 0 && h('span', { 'aria-hidden': 'true' }, '·'),
      warnings.length > 0 && h('span', { class: 'mono', style: { color: 'var(--gold)' }, title: warnings.join('\n') }, `${number(warnings.length)} warning${warnings.length === 1 ? '' : 's'}`),
    );
  }

  function validate({ commit = true } = {}) {
    st.yaml = ta.value;
    const parsed = parseYamlSource(ta.value);
    st.yamlError = parsed.error ? { message: parsed.error, line: errorLineOf(parsed.error) } : null;
    paintHighlights();
    paintStatus(parsed.payload ?? null, parsed.warnings ?? []);
    if (!parsed.error && commit) {
      onPayloadChange?.(parsed.payload, { source: 'yaml' });
      paintPreview?.();
    }
    return parsed;
  }

  let commitTimer;
  function onInput() {
    const parsed = validate({ commit: false });
    clearTimeout(commitTimer);
    if (parsed.error) return;
    commitTimer = setTimeout(() => {
      onPayloadChange?.(parsed.payload, { source: 'yaml' });
      paintPreview?.();
    }, 220);
  }

  // ---- Autocomplete ----
  function closeMenu() {
    menu.hidden = true;
    items = [];
    active = 0;
  }

  function caretPoint() {
    const mirror = h('div', {
      style: {
        ...EDITOR_FONT,
        position: 'absolute',
        visibility: 'hidden',
        whiteSpace: 'pre',
        padding: '12px 14px',
        width: `${Math.max(ta.clientWidth, 40)}px`,
        top: '0',
        left: '0',
        pointerEvents: 'none',
      },
    });
    mirror.append(document.createTextNode(ta.value.slice(0, ta.selectionStart ?? 0)));
    mirror.append(h('span', null, '\u200b'));
    ta.parentElement.append(mirror);
    const marker = mirror.lastElementChild;
    const point = { top: marker.offsetTop - ta.scrollTop, left: marker.offsetLeft - ta.scrollLeft };
    mirror.remove();
    return point;
  }

  function currentWord() {
    const before = ta.value.slice(0, ta.selectionStart ?? 0);
    const line = before.slice(before.lastIndexOf('\n') + 1);
    const match = /([\w.-]*)$/.exec(line);
    return { line, prefix: match ? match[1] : '' };
  }

  function renderMenu() {
    menu.replaceChildren(...items.map((item, index) => h('button', {
      type: 'button',
      role: 'option',
      class: 'yaml-complete-item',
      'aria-selected': String(index === active),
      style: {
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        gap: '12px',
        width: '100%',
        padding: '6px 10px',
        border: '0',
        borderLeft: index === active ? '2px solid var(--rind-pale)' : '2px solid transparent',
        background: index === active ? 'var(--raise)' : 'transparent',
        color: 'var(--bone)',
        font: '12px/1.5 var(--mono)',
        textAlign: 'left',
        cursor: 'pointer',
      },
      onmousedown: (e) => {
        e.preventDefault();
        accept(index);
      },
    },
    h('span', null, item.label),
    item.detail && h('span', { style: { color: 'var(--stone-dim)', fontFamily: 'var(--sans)' } }, item.detail))));
  }

  function openMenu(prefix, force = false) {
    const query = prefix.toLowerCase();
    const pool = COMPLETIONS.filter((item) => (query ? item.label.toLowerCase().includes(query) : true));
    items = (force ? pool : pool.length > 0 && query ? pool : []).slice(0, 14);
    if (items.length === 0) {
      closeMenu();
      return;
    }
    active = 0;
    renderMenu();
    const point = caretPoint();
    menu.style.setProperty('left', `${Math.max(8, Math.min(point.left, shell.clientWidth - 280))}px`);
    menu.style.setProperty('top', `${Math.max(8, point.top + 24)}px`);
    menu.hidden = false;
  }

  function accept(index) {
    const item = items[index];
    if (!item) return;
    const { line } = currentWord();
    const inValue = /:\s+\S*$/.test(line) || /:\s*$/.test(line);
    const caret = ta.selectionStart ?? 0;
    const match = /([\w.-]*)$/.exec(ta.value.slice(0, caret).slice(ta.value.slice(0, caret).lastIndexOf('\n') + 1));
    const word = match ? match[1] : '';
    const start = caret - word.length;
    ta.setRangeText(item.insert, start, caret, 'end');
    if (!inValue && !/^\s*:/.test(ta.value.slice(ta.selectionEnd))) {
      ta.setRangeText(': ', ta.selectionEnd, ta.selectionEnd, 'end');
    }
    ta.focus();
    closeMenu();
    onInput();
  }

  ta.addEventListener('scroll', syncScroll);
  ta.addEventListener('input', () => {
    closeMenu();
    onInput();
    const { prefix } = currentWord();
    if (prefix.length >= 1) openMenu(prefix);
  });
  ta.addEventListener('blur', () => setTimeout(closeMenu, 120));
  ta.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === ' ') {
      e.preventDefault();
      openMenu(currentWord().prefix, true);
      return;
    }
    if (menu.hidden) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      active = (active + 1) % items.length;
      renderMenu();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active - 1 + items.length) % items.length;
      renderMenu();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      accept(active);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeMenu();
    }
  });

  // ---- Toolbar actions ----
  const fileInput = h('input', {
    type: 'file',
    accept: '.yml,.yaml,text/yaml,text/plain',
    style: { display: 'none' },
    'aria-hidden': 'true',
    tabindex: '-1',
    onchange: (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      importFile(file);
    },
  });

  async function importFile(file) {
    if (!file) return;
    if (file.size > 512 * 1024) {
      ctx.toast('That file is too large. Embed YAML is usually a few kilobytes.', 'error');
      return;
    }
    try {
      const text = await file.text();
      ta.value = text;
      ta.scrollTop = 0;
      const parsed = validate({ commit: true });
      if (parsed.error) ctx.toast(parsed.error, 'error');
      else ctx.toast(`Imported ${file.name}.`, 'success');
    } catch {
      ctx.toast("Couldn't read that file. Try saving it as UTF-8 YAML.", 'error');
    }
  }

  async function copyYaml() {
    const ok = await copyText(ta.value);
    ctx.toast(ok ? 'YAML copied to the clipboard.' : "Couldn't copy. Select the text and copy it by hand.", ok ? 'success' : 'error');
  }

  async function copyPrompt() {
    const ok = await copyText(AI_EMBED_PROMPT);
    ctx.toast(ok ? 'AI prompt copied. Paste it into any AI chat.' : "Couldn't copy the prompt.", ok ? 'success' : 'error');
  }

  function syncFromVisual() {
    const text = payloadToYamlText(st.draft ?? emptyPayload());
    if (!text) {
      ctx.toast("Couldn't turn the visual editor into YAML.", 'error');
      return;
    }
    ta.value = text;
    ta.scrollTop = 0;
    validate({ commit: false });
    ctx.toast('YAML rebuilt from the visual editor.', 'success');
  }

  function formatYaml() {
    const parsed = validate({ commit: false });
    if (parsed.error) {
      ctx.toast(parsed.error, 'error');
      return;
    }
    ta.value = payloadToYamlText(parsed.payload);
    ta.scrollTop = 0;
    validate({ commit: true });
    ctx.toast('YAML formatted.', 'success');
  }

  const toolbar = h('div', { class: 'action-row', style: { marginBottom: '10px' } },
    fileInput,
    button('Import', { kind: 'secondary', icon: 'upload', small: true, onclick: () => fileInput.click() }),
    button('Export', { kind: 'ghost', icon: 'download', small: true, onclick: () => downloadText('melon-embeds.yaml', ta.value), title: 'Download this YAML as a .yaml file' }),
    button('Sync from visual', { kind: 'ghost', icon: 'refresh-cw', small: true, onclick: syncFromVisual, title: 'Replace this YAML with the visual editor content' }),
    button('Format', { kind: 'ghost', icon: 'wand-sparkles', small: true, onclick: formatYaml }),
    button('Copy YAML', { kind: 'ghost', icon: 'copy', small: true, onclick: copyYaml }),
    button('Copy AI prompt', { kind: 'ghost', icon: 'sparkles', small: true, onclick: copyPrompt, title: 'Copy a prompt that asks an AI to write this YAML' }));

  const aiPanel = h('details', { class: 'yaml-ai', style: { marginTop: '14px', border: '1px solid var(--line)', background: 'var(--panel)' } },
    h('summary', { style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 14px', cursor: 'pointer', fontWeight: '500' } },
      icon('sparkles', 'icon icon-xs'),
      h('span', null, 'Let an AI write the YAML')),
    h('div', { style: { padding: '0 14px 14px', display: 'grid', gap: '10px' } },
      h('p', { class: 'field-hint', style: { color: 'var(--stone)', fontSize: '13px' } },
        'Copy this prompt into any AI chat. Paste the answer straight into the editor above; the preview updates as you type. Melon never sends your server data to an AI.'),
      h('pre', { class: 'mono', style: { margin: '0', padding: '12px', maxHeight: '260px', overflow: 'auto', whiteSpace: 'pre-wrap', background: 'var(--void)', border: '1px solid var(--line-soft)', fontSize: '12px', lineHeight: '1.5' } }, AI_EMBED_PROMPT),
      h('div', { class: 'action-row' }, button('Copy prompt', { kind: 'secondary', icon: 'copy', small: true, onclick: copyPrompt }))));

  // Drag and drop a YAML file straight onto the editor.
  shell.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    shell.style.setProperty('outline', '2px solid var(--rind-pale)');
    shell.style.setProperty('outline-offset', '-2px');
  });
  shell.addEventListener('dragleave', () => {
    shell.style.setProperty('outline', 'none');
  });
  shell.addEventListener('drop', (e) => {
    e.preventDefault();
    shell.style.setProperty('outline', 'none');
    importFile(e.dataTransfer?.files?.[0]);
  });

  paintHighlights();
  paintStatus();
  if (st.yamlError) paintStatus();

  return h('div', { class: 'yaml-editor' }, toolbar, wrap, status, aiPanel);
}
