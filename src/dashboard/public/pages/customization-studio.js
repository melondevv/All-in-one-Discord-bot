// Customization Studio: the theme editor, white-label branding editor and the shared draft /
// publish workspace. Plain ES module, no build step.
//
// Strict CSP: no inline script, no inline style attribute, no innerHTML. Every node is built with
// h() from /ui.js and every dynamic style goes through the style object, which ui.js applies with
// CSSOM setProperty. Images are only ever 'self' (/melon.svg, /branding/...), data: URLs chosen by
// the owner, or https://cdn.discordapp.com.
//
// API contract. Every call goes through ctx (ctx.fetch / ctx.post / ctx.put / ctx.del), so it is
// guild-scoped on a server page and bot-scoped on the bot settings page:
//   GET    /studio/state?namespace=theme&scope=&scopeId=
//          -> { published, draft, hasDraft, version, updatedAt, updatedBy }
//   GET    /studio/themes                 -> { presets: [...], custom: [...] }
//   POST   /studio/themes                 <- { name, description, basePreset, tokens }
//   DELETE /studio/themes/:id
//   GET    /studio/history?namespace=theme&scope=&scopeId=
//   POST   /studio/draft                  <- { scope, scopeId, namespace, data }
//   POST   /studio/publish                <- { scope, scopeId, namespace, summary }
//   POST   /studio/discard                <- { scope, scopeId, namespace }
//   POST   /studio/restore                <- { scope, scopeId, namespace }
//   POST   /studio/rollback               <- { scope, scopeId, namespace, historyId }
//   GET    /studio/export?scope=&scopeId=&format=json|yaml
//   POST   /studio/import                 <- { scope, scopeId, format, text }
//   GET    /studio/branding               -> branding config
//   PUT    /studio/branding               <- partial branding config
//   POST   /studio/branding/asset/:slot   <- { dataUrl, filename }
//   DELETE /studio/branding/asset/:slot
//   GET    /studio/branding/bot           -> { username, description, presence }
//   PUT    /studio/branding/bot           <- partial bot branding
//   GET    /studio/domain                 -> { publicUrl, reverseProxy, trustProxyHops, ... }
//   PUT    /studio/domain                 <- partial domain config
//   POST   /studio/domain/diagnose        -> diagnoseDomainConfig() result
// Older or narrower servers answer 404/405 on some of these; the callers below fall back to the
// next candidate and, when nothing answers, keep working locally and say so in the status bar.
import { ago, alert, button, clone, discord, h, icon, message, same } from '/ui.js';
import { calm, enter, reveal } from '/motion.js';

// The page owns its stylesheet; load it once and only from this origin (CSP style-src 'self').
if (typeof document !== 'undefined' && !document.querySelector('link[data-studio-styles]')) {
  document.head.append(h('link', { rel: 'stylesheet', href: '/customization-studio.css', 'data-studio-styles': '' }));
}

// ---- Constants that mirror src/themes-engine.js ---------------------------------------------

const NAMESPACE = 'theme';
const CSS_LIMIT = 20_000;

const COLOR_TOKENS = [
  { key: 'primary', label: 'Primary', hint: 'Buttons, links, the melon rind.' },
  { key: 'secondary', label: 'Secondary', hint: 'The second accent in charts and chips.' },
  { key: 'bgMain', label: 'Page background', hint: 'Behind every page.' },
  { key: 'bgSidebar', label: 'Sidebar', hint: 'The page sidebar and rails.' },
  { key: 'bgHeader', label: 'Top bar', hint: 'The mobile top bar.' },
  { key: 'bgCard', label: 'Cards', hint: 'Groups and panels.' },
  { key: 'bgModal', label: 'Dialogs', hint: 'Modal panels and the emoji picker.' },
  { key: 'buttonBg', label: 'Button face', hint: 'Secondary buttons.' },
  { key: 'buttonText', label: 'Button text', hint: 'Text on secondary buttons.' },
  { key: 'textPrimary', label: 'Text', hint: 'Body text and headings.' },
  { key: 'textMuted', label: 'Muted text', hint: 'Hints, labels and timestamps.' },
  { key: 'border', label: 'Borders', hint: 'Lines around cards and inputs.' },
  { key: 'inputBg', label: 'Inputs', hint: 'Text fields and dropdowns.' },
  { key: 'hoverBg', label: 'Hover', hint: 'Buttons and rows under the pointer.' },
  { key: 'notifyBg', label: 'Toasts', hint: 'Toasts and the save bar.' },
  { key: 'success', label: 'Success', hint: 'Saved, online, healthy.' },
  { key: 'warning', label: 'Warning', hint: 'Needs a look.' },
  { key: 'error', label: 'Error', hint: 'Failed or dangerous.' },
  { key: 'info', label: 'Info', hint: 'Neutral notices.' },
  { key: 'chartPrimary', label: 'Chart one', hint: 'The first chart series.' },
  { key: 'chartSecondary', label: 'Chart two', hint: 'The second chart series.' },
  { key: 'gradientFrom', label: 'Gradient start', hint: 'Top of the animated background.' },
  { key: 'gradientTo', label: 'Gradient end', hint: 'Bottom of the animated background.' },
];

const COLOR_KEYS = COLOR_TOKENS.map((token) => token.key);

// Defaults match the Melon Studio preset in src/themes-engine.js.
const DEFAULT_THEME = Object.freeze({
  id: 'default',
  name: 'Melon Studio',
  description: 'The house look: deep green-black, lime rind and pixel corners.',
  mode: 'dark',
  colors: {
    primary: '#8fd14f',
    secondary: '#7fd0e8',
    bgMain: '#0c110c',
    bgSidebar: '#070a08',
    bgHeader: '#0c110c',
    bgCard: '#111710',
    bgModal: '#172016',
    buttonBg: '#172016',
    buttonText: '#ece8dd',
    textPrimary: '#ece8dd',
    textMuted: '#9aa694',
    border: '#22301e',
    inputBg: '#070a08',
    hoverBg: '#1e2a1c',
    notifyBg: '#172016',
    success: '#8fd14f',
    warning: '#e0b25c',
    error: '#d94a5c',
    info: '#7fd0e8',
    chartPrimary: '#8fd14f',
    chartSecondary: '#7fd0e8',
    gradientFrom: '#16300f',
    gradientTo: '#070a08',
  },
  appearance: {
    fontFamily: 'space-grotesk',
    fontSize: 15,
    fontWeight: 400,
    borderRadius: 0,
    borderWidth: 1,
    shadowIntensity: 'soft',
    bgImage: '',
    bgAnimated: false,
    bgGradient: false,
    glassmorphism: false,
    bgBlur: 0,
    transparency: 1,
    cardSpacing: 20,
    density: 'comfortable',
    sidebarWidth: 256,
    iconStyle: 'outline',
    buttonStyle: 'pixel',
    customScrollbar: true,
    customCss: '',
  },
  animations: {
    speed: 1,
    pageTransitions: true,
    buttonAnimations: true,
    hoverAnimations: true,
    sidebarAnimations: true,
    modalAnimations: true,
    loadingAnimations: true,
    notificationAnimations: true,
    reducedMotion: false,
    disabled: false,
  },
});

const FONTS = [
  ['space-grotesk', 'Space Grotesk'],
  ['system', 'System UI'],
  ['inter', 'Inter'],
  ['mono', 'JetBrains Mono'],
  ['serif', 'Serif'],
  ['melon-pixel', 'Melon Craft'],
];

const FONT_STACKS = {
  'space-grotesk': "'Space Grotesk', system-ui, -apple-system, 'Segoe UI', sans-serif",
  system: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  inter: "'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  mono: "'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
  serif: "Georgia, 'Iowan Old Style', 'Times New Roman', ui-serif, serif",
  'melon-pixel': "'Melon Craft', 'Space Grotesk', system-ui, sans-serif",
};

const DENSITY_SPACE = { compact: 0.82, comfortable: 1, spacious: 1.24 };
const SHADOWS = ['none', 'soft', 'medium', 'strong'];
const DENSITIES = [['compact', 'Compact'], ['comfortable', 'Comfortable'], ['spacious', 'Spacious']];
const BUTTON_STYLES = [['pixel', 'Pixel'], ['rounded', 'Rounded'], ['pill', 'Pill'], ['flat', 'Flat']];
const ICON_STYLES = [['outline', 'Outline'], ['rounded', 'Rounded'], ['sharp', 'Sharp']];
const LOADING_STYLES = [['skeleton', 'Skeleton'], ['spinner', 'Spinner'], ['bar', 'Bar'], ['pulse', 'Pulse']];
const PRESENCE_STATUSES = [['online', 'Online'], ['idle', 'Idle'], ['dnd', 'Do not disturb'], ['invisible', 'Invisible']];
const ACTIVITY_TYPES = ['Playing', 'Listening', 'Watching', 'Competing', 'Custom'];
const PROXY_LABELS = { none: 'No reverse proxy', cloudflare: 'Cloudflare', nginx: 'nginx', caddy: 'Caddy', traefik: 'Traefik' };
const PROXIES = [['none', 'None'], ['cloudflare', 'Cloudflare'], ['nginx', 'nginx'], ['caddy', 'Caddy'], ['traefik', 'Traefik']];

const MOTION_PRESETS = [
  ['full', 'Full', 'Every transition and entrance plays.'],
  ['subtle', 'Subtle', 'Quiet hovers and presses, no page entrances.'],
  ['reduced', 'Reduced', 'No movement. The operating system setting still wins.'],
  ['none', 'None', 'Every animation is off.'],
];

// ---- Small utilities ------------------------------------------------------------------------

const str = (value) => (value === null || value === undefined ? '' : String(value));
const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const round = (value, places = 2) => Number(Number(value).toFixed(places));
const objectOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

function hexToRgb(value) {
  const text = str(value).trim();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(text);
  if (short) {
    return { r: parseInt(short[1] + short[1], 16), g: parseInt(short[2] + short[2], 16), b: parseInt(short[3] + short[3], 16) };
  }
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(text);
  if (long) return { r: parseInt(long[1], 16), g: parseInt(long[2], 16), b: parseInt(long[3], 16) };
  const rgba = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(text);
  if (rgba) {
    return {
      r: clamp(Number(rgba[1]), 0, 255),
      g: clamp(Number(rgba[2]), 0, 255),
      b: clamp(Number(rgba[3]), 0, 255),
    };
  }
  return null;
}

const rgbToHex = (r, g, b) =>
  `#${[r, g, b].map((channel) => clamp(Math.round(channel), 0, 255).toString(16).padStart(2, '0')).join('')}`;

const isHex = (value) => /^#(?:[0-9a-f]{6}|[0-9a-f]{3})$/i.test(str(value).trim());
const asHex = (value) => {
  if (isHex(value)) {
    const rgb = hexToRgb(value);
    return rgb ? rgbToHex(rgb.r, rgb.g, rgb.b) : '#000000';
  }
  const rgb = hexToRgb(value);
  return rgb ? rgbToHex(rgb.r, rgb.g, rgb.b) : '#000000';
};

function mixHex(from, to, amount) {
  const a = hexToRgb(from) ?? { r: 0, g: 0, b: 0 };
  const b = hexToRgb(to) ?? { r: 0, g: 0, b: 0 };
  const t = clamp(Number(amount) || 0, 0, 1);
  return rgbToHex(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t);
}

function luminance(color) {
  const rgb = hexToRgb(color);
  if (!rgb) return 0;
  const channel = (value) => {
    const part = clamp(value, 0, 255) / 255;
    return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

function contrast(a, b) {
  const first = luminance(a);
  const second = luminance(b);
  const light = Math.max(first, second);
  const dark = Math.min(first, second);
  return (light + 0.05) / (dark + 0.05);
}

const contrastInk = (color) => (luminance(color) > 0.24 ? '#0a0d0b' : '#f7faf8');
const contrastLabel = (ratio) => (ratio >= 7 ? 'AAA' : ratio >= 4.5 ? 'AA' : ratio >= 3 ? 'AA large' : 'Low');

// ---- Theme reading and writing ---------------------------------------------------------------

function readTheme(raw) {
  const source = objectOf(objectOf(raw).theme ?? objectOf(raw).value ?? raw);
  const theme = clone(DEFAULT_THEME);
  theme.id = str(source.id) || DEFAULT_THEME.id;
  theme.name = str(source.name) || DEFAULT_THEME.name;
  theme.description = str(source.description);
  theme.mode = source.mode === 'light' ? 'light' : 'dark';

  const colors = objectOf(source.colors);
  for (const key of COLOR_KEYS) {
    if (typeof colors[key] === 'string' && colors[key].trim()) theme.colors[key] = colors[key].trim();
    else if (typeof source[key] === 'string' && source[key].trim()) theme.colors[key] = source[key].trim();
  }

  const appearance = objectOf(source.appearance);
  const numeric = (value, min, max, fallback) => {
    const parsed = num(value);
    return parsed === null ? fallback : clamp(parsed, min, max);
  };
  const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
  theme.appearance.fontFamily = pick(appearance.fontFamily, FONTS.map(([key]) => key), theme.appearance.fontFamily);
  theme.appearance.fontSize = Math.round(numeric(appearance.fontSize, 13, 18, theme.appearance.fontSize));
  theme.appearance.fontWeight = pick(Number(appearance.fontWeight), [400, 500, 600], theme.appearance.fontWeight);
  theme.appearance.borderRadius = Math.round(numeric(appearance.borderRadius, 0, 20, theme.appearance.borderRadius));
  theme.appearance.borderWidth = Math.round(numeric(appearance.borderWidth, 1, 3, theme.appearance.borderWidth));
  theme.appearance.shadowIntensity = pick(appearance.shadowIntensity, SHADOWS, theme.appearance.shadowIntensity);
  theme.appearance.density = pick(appearance.density, DENSITIES.map(([key]) => key), theme.appearance.density);
  theme.appearance.sidebarWidth = Math.round(numeric(appearance.sidebarWidth, 220, 320, theme.appearance.sidebarWidth));
  theme.appearance.cardSpacing = Math.round(numeric(appearance.cardSpacing, 12, 32, theme.appearance.cardSpacing));
  theme.appearance.bgBlur = Math.round(numeric(appearance.bgBlur, 0, 24, theme.appearance.bgBlur));
  theme.appearance.transparency = round(numeric(appearance.transparency, 0.6, 1, theme.appearance.transparency));
  theme.appearance.iconStyle = pick(appearance.iconStyle, ICON_STYLES.map(([key]) => key), theme.appearance.iconStyle);
  theme.appearance.buttonStyle = pick(appearance.buttonStyle, BUTTON_STYLES.map(([key]) => key), theme.appearance.buttonStyle);
  for (const key of ['bgAnimated', 'bgGradient', 'glassmorphism', 'customScrollbar']) {
    if (typeof appearance[key] === 'boolean') theme.appearance[key] = appearance[key];
  }
  theme.appearance.bgImage = typeof appearance.bgImage === 'string' ? appearance.bgImage : '';
  theme.appearance.customCss = typeof appearance.customCss === 'string' ? appearance.customCss.slice(0, CSS_LIMIT) : '';

  const animations = objectOf(source.animations);
  const speed = num(animations.speed);
  if (speed !== null) theme.animations.speed = round(clamp(speed, 0.4, 2));
  for (const key of [
    'pageTransitions',
    'buttonAnimations',
    'hoverAnimations',
    'sidebarAnimations',
    'modalAnimations',
    'loadingAnimations',
    'notificationAnimations',
    'reducedMotion',
    'disabled',
  ]) {
    if (typeof animations[key] === 'boolean') theme.animations[key] = animations[key];
  }
  return theme;
}

function themeFromSwatch(info) {
  const theme = clone(DEFAULT_THEME);
  theme.id = str(info.id) || theme.id;
  theme.name = str(info.name) || theme.name;
  theme.description = str(info.description);
  theme.mode = info.mode === 'light' ? 'light' : 'dark';
  const swatch = objectOf(info.swatch);
  if (isHexLike(swatch.primary)) theme.colors.primary = asHex(swatch.primary);
  if (isHexLike(swatch.background)) theme.colors.bgMain = asHex(swatch.background);
  if (isHexLike(swatch.sidebar)) theme.colors.bgSidebar = asHex(swatch.sidebar);
  if (isHexLike(swatch.card)) theme.colors.bgCard = asHex(swatch.card);
  if (isHexLike(swatch.text)) theme.colors.textPrimary = asHex(swatch.text);
  theme.colors.chartPrimary = theme.colors.primary;
  theme.colors.success = theme.colors.primary;
  theme.colors.gradientFrom = mixHex(theme.colors.primary, theme.colors.bgSidebar, 0.6);
  theme.colors.gradientTo = theme.colors.bgSidebar;
  return theme;
}

function isHexLike(value) {
  return typeof value === 'string' && (isHex(value) || /^rgba?\(/i.test(value));
}

// ---- Live preview ----------------------------------------------------------------------------

function previewVars(theme) {
  const c = theme.colors;
  const a = theme.appearance;
  const m = theme.animations;
  const dark = theme.mode !== 'light';
  return {
    '--void': c.bgSidebar,
    '--soil': c.bgMain,
    '--panel': c.bgCard,
    '--raise': c.buttonBg,
    '--line': c.border,
    '--line-strong': mixHex(c.border, c.textMuted, dark ? 0.18 : 0.35),
    '--rind-deep': mixHex(c.primary, c.bgSidebar, dark ? 0.86 : 0.9),
    '--rind-dark': mixHex(c.primary, c.bgSidebar, dark ? 0.68 : 0.78),
    '--rind-mid': mixHex(c.primary, c.bgSidebar, dark ? 0.42 : 0.52),
    '--rind-light': mixHex(c.primary, c.bgSidebar, dark ? 0.14 : 0.24),
    '--rind-pale': c.primary,
    '--rind-hover': mixHex(c.primary, '#ffffff', 0.2),
    '--glow': mixHex(c.primary, '#ffffff', 0.18),
    '--flesh': c.error,
    '--flesh-lite': mixHex(c.error, '#ffffff', 0.16),
    '--gold': c.warning,
    '--sky': c.info,
    '--bone': c.textPrimary,
    '--stone': c.textMuted,
    '--ink': contrastInk(c.primary),
    '--success': c.success,
    '--warning': c.warning,
    '--error': c.error,
    '--info': c.info,
    '--accent': c.primary,
    '--accent-2': c.secondary,
    '--chart-1': c.chartPrimary,
    '--chart-2': c.chartSecondary,
    '--theme-radius': `${a.borderRadius}px`,
    '--theme-radius-sm': `${Math.max(0, a.borderRadius - 4)}px`,
    '--theme-border': `${a.borderWidth}px`,
    '--theme-sidebar': `${a.sidebarWidth}px`,
    '--theme-font': FONT_STACKS[a.fontFamily],
    '--sans': FONT_STACKS[a.fontFamily],
    '--theme-font-size': `${a.fontSize}px`,
    '--theme-font-weight': String(a.fontWeight),
    '--theme-space': String(DENSITY_SPACE[a.density] ?? 1),
    '--theme-card-gap': `${a.cardSpacing}px`,
    '--theme-blur': `${a.bgBlur}px`,
    '--theme-alpha': String(a.transparency),
    '--theme-speed': String(m.speed),
    '--studio-motion': m.disabled || m.reducedMotion ? '0' : String(clamp(m.speed, 0.4, 2)),
  };
}

function applyPreview(st) {
  const rootEl = document.documentElement;
  if (!st.preview) {
    restorePreview(st);
    return;
  }
  if (!st.backup) st.backup = new Map();
  for (const [name, value] of Object.entries(previewVars(st.theme))) {
    if (!st.backup.has(name)) st.backup.set(name, rootEl.style.getPropertyValue(name));
    rootEl.style.setProperty(name, value);
  }
}

function restorePreview(st) {
  const rootEl = document.documentElement;
  if (!st.backup) return;
  for (const [name, old] of st.backup) {
    if (old) rootEl.style.setProperty(name, old);
    else rootEl.style.removeProperty(name);
  }
  st.backup = null;
}

// The preview must not outlive the page: when this tree leaves #app, put the tokens back.
let unmountObserver = null;
function watchUnmount(root, st) {
  unmountObserver?.disconnect();
  let seen = false;
  const observer = new MutationObserver(() => {
    if (root.isConnected) {
      seen = true;
      return;
    }
    if (!seen) return;
    observer.disconnect();
    if (unmountObserver === observer) unmountObserver = null;
    if (st.preview) {
      st.preview = false;
      restorePreview(st);
    }
  });
  observer.observe(document.getElementById('app') ?? document.body, { childList: true, subtree: true });
  unmountObserver = observer;
}

// ---- API calls -------------------------------------------------------------------------------

async function loadJson(ctx, paths) {
  let last = null;
  for (const path of paths) {
    try {
      return await ctx.fetch(path);
    } catch (error) {
      last = error;
      if (error.status === 404 || error.status === 405) continue;
      throw error;
    }
  }
  throw last ?? new Error('The customization service did not answer.');
}

async function send(ctx, attempts) {
  let last = null;
  for (const [method, path, body] of attempts) {
    try {
      if (method === 'POST') return await ctx.post(path, body);
      if (method === 'PUT') return await ctx.put(path, body);
      if (method === 'PATCH') return await ctx.patch(path, body);
      if (method === 'DELETE') return await ctx.del(path);
      return await ctx.fetch(path);
    } catch (error) {
      last = error;
      if (error.status === 404 || error.status === 405 || error.status === 501) continue;
      throw error;
    }
  }
  throw last ?? new Error('The customization service did not answer.');
}

function scopeQuery(st, extra = {}) {
  const params = new URLSearchParams({ namespace: NAMESPACE, scope: st.scope, ...extra });
  if (st.scopeId) params.set('scopeId', st.scopeId);
  return params.toString();
}

function scopeBody(st, extra = {}) {
  return { scope: st.scope, scopeId: st.scopeId ?? null, namespace: NAMESPACE, ...extra };
}

// ---- Draft state -----------------------------------------------------------------------------

function initialState(ctx) {
  const userId = ctx.me?.user?.id ?? null;
  return {
    tab: 'theme',
    scope: ctx.isManager ? 'global' : 'user',
    scopeId: ctx.isManager ? null : userId,
    loading: false,
    loaded: false,
    offline: false,
    loadError: null,
    theme: clone(DEFAULT_THEME),
    published: clone(DEFAULT_THEME),
    baseline: clone(DEFAULT_THEME),
    version: 0,
    dirty: false,
    draftState: 'idle',
    draftAt: 0,
    draftError: null,
    saveTimer: null,
    busy: '',
    preview: false,
    backup: null,
    pendingUndo: null,
    undo: [],
    redo: [],
    token: 'primary',
    presets: [],
    custom: [],
    presetsLoading: false,
    presetsLoaded: false,
    presetsError: null,
    history: null,
    historyOpen: false,
    historyLoading: false,
    historyError: null,
    branding: null,
    brandingLoaded: false,
    brandingLoading: false,
    brandingError: null,
    brandingDirty: false,
    brandingBusy: false,
    bot: null,
    botLoaded: false,
    botLoading: false,
    botBusy: false,
    botDirty: false,
    botError: null,
    domain: null,
    domainLoaded: false,
    domainLoading: false,
    domainBusy: false,
    domainDirty: false,
    domainError: null,
    diagnostic: null,
    diagnosing: false,
    diagnoseError: null,
    assetBusy: '',
    presetsDialog: false,
    exportDialog: false,
    importDialog: false,
    exportFormat: 'json',
    exportText: '',
    exportLoading: false,
    exportError: null,
    importFormat: 'auto',
    importText: '',
    importBusy: false,
    presetName: '',
    presetDescription: '',
  };
}

function draftStatus(st) {
  if (st.draftState === 'saving') return { text: 'Saving draft…', tone: 'busy' };
  if (st.draftState === 'error') return { text: st.draftError ? `Draft not saved: ${st.draftError}` : 'Draft not saved', tone: 'error' };
  if (st.offline) return { text: 'Local only. The studio service is not answering.', tone: 'warn' };
  if (st.dirty) return { text: 'Unsaved changes', tone: 'warn' };
  if (st.draftState === 'saved' && st.draftAt) return { text: `Draft saved ${ago(st.draftAt)}`, tone: 'ok' };
  if (st.version > 0) return { text: `Published version ${st.version}`, tone: 'ok' };
  return { text: 'Nothing changed yet', tone: 'idle' };
}

function paintBar(st) {
  const status = document.getElementById('studio-draft-status');
  if (status) {
    const info = draftStatus(st);
    status.className = `studio-status is-${info.tone}`;
    status.replaceChildren(h('span', { class: 'studio-status-dot', 'aria-hidden': 'true' }), h('span', null, info.text));
  }
  const setDisabled = (id, disabled) => {
    const node = document.getElementById(id);
    if (node) node.disabled = disabled;
  };
  setDisabled('studio-undo', st.undo.length === 0 || Boolean(st.busy));
  setDisabled('studio-redo', st.redo.length === 0 || Boolean(st.busy));
  setDisabled('studio-publish', (!st.dirty && st.draftState !== 'saved') || Boolean(st.busy));
  setDisabled('studio-discard', !st.dirty || Boolean(st.busy));
}

function markDirty(ctx, st) {
  st.dirty = !same(st.theme, st.baseline);
  applyPreview(st);
  queueDraftSave(ctx, st);
  paintBar(st);
}

function queueDraftSave(ctx, st) {
  clearTimeout(st.saveTimer);
  st.draftState = 'pending';
  st.saveTimer = setTimeout(() => saveDraftRemote(ctx, st), 900);
}

async function saveDraftRemote(ctx, st) {
  if (st.draftState === 'saving') {
    queueDraftSave(ctx, st);
    return;
  }
  const snapshot = clone(st.theme);
  st.draftState = 'saving';
  paintBar(st);
  try {
    await send(ctx, [
      ['POST', '/studio/draft', scopeBody(st, { data: snapshot })],
      ['PUT', '/studio/draft', scopeBody(st, { data: snapshot })],
      ['POST', '/studio/draft', { namespace: NAMESPACE, scope: st.scope, scopeId: st.scopeId ?? null, theme: snapshot }],
    ]);
    st.draftState = 'saved';
    st.draftAt = Date.now();
    st.draftError = null;
    st.offline = false;
    st.baseline = clone(snapshot);
    if (same(st.theme, snapshot)) st.dirty = false;
  } catch (error) {
    if (error.status === 401) return;
    if (error.status === 404 || error.status === 405) {
      st.offline = true;
      st.draftState = 'idle';
    } else {
      st.draftState = 'error';
      st.draftError = error.message;
    }
  }
  paintBar(st);
}

function beginEdit(st) {
  if (!st.pendingUndo) st.pendingUndo = clone(st.theme);
}

function finishEdit(ctx, st) {
  if (st.pendingUndo) {
    st.undo.push(st.pendingUndo);
    if (st.undo.length > 60) st.undo.shift();
    st.redo.length = 0;
    st.pendingUndo = null;
  }
  markDirty(ctx, st);
}

function commitEdit(ctx, st, mutate) {
  st.undo.push(clone(st.theme));
  if (st.undo.length > 60) st.undo.shift();
  st.redo.length = 0;
  mutate(st.theme);
  markDirty(ctx, st);
  ctx.refresh();
}

function undoEdit(ctx, st) {
  if (!st.undo.length) return;
  st.redo.push(clone(st.theme));
  st.theme = st.undo.pop();
  markDirty(ctx, st);
  ctx.refresh();
}

function redoEdit(ctx, st) {
  if (!st.redo.length) return;
  st.undo.push(clone(st.theme));
  st.theme = st.redo.pop();
  markDirty(ctx, st);
  ctx.refresh();
}

function currentMotionPreset(animations) {
  if (animations.disabled) return 'none';
  if (animations.reducedMotion) return 'reduced';
  const quiet = !animations.pageTransitions && !animations.sidebarAnimations && !animations.notificationAnimations;
  return quiet ? 'subtle' : 'full';
}

function applyMotionPreset(animations, preset) {
  const all = (value) => {
    animations.pageTransitions = value;
    animations.buttonAnimations = value;
    animations.hoverAnimations = value;
    animations.sidebarAnimations = value;
    animations.modalAnimations = value;
    animations.loadingAnimations = value;
    animations.notificationAnimations = value;
  };
  animations.disabled = preset === 'none';
  animations.reducedMotion = preset === 'reduced';
  if (preset === 'none') {
    all(false);
    animations.speed = 1;
  } else if (preset === 'reduced') {
    all(false);
    animations.hoverAnimations = true;
    animations.speed = 0.7;
  } else if (preset === 'subtle') {
    all(false);
    animations.buttonAnimations = true;
    animations.hoverAnimations = true;
    animations.loadingAnimations = true;
    animations.speed = 0.8;
  } else {
    all(true);
    animations.speed = 1;
  }
}

// ---- Control helpers -------------------------------------------------------------------------

function setting({ id, label, hint, control, stacked = false, disabled = false }) {
  return h('div', { class: `studio-setting${stacked ? ' is-stacked' : ''}${disabled ? ' is-disabled' : ''}` },
    h('div', { class: 'studio-setting-text' },
      h('label', { class: 'studio-setting-label', for: id }, label),
      hint && h('p', { class: 'studio-setting-hint' }, hint)),
    h('div', { class: 'studio-setting-control' }, control));
}

function toggleInput({ id, label, checked, disabled, onchange }) {
  return h('input', {
    type: 'checkbox', role: 'switch', class: 'switch', id, checked: Boolean(checked), disabled,
    'aria-label': label,
    onchange: (event) => onchange(event.target.checked),
  });
}

function toggleSetting({ id, label, hint, checked, disabled, onchange }) {
  return setting({ id, label, hint, disabled, control: toggleInput({ id, label, checked, disabled, onchange }) });
}

function rangeControl({ id, label, min, max, step = 1, value, suffix = '', disabled, onlive, oncommit }) {
  const shown = h('output', { class: 'studio-range-value', for: id }, `${round(value)}${suffix}`);
  const input = h('input', {
    id, class: 'studio-range', type: 'range', min, max, step, value, disabled,
    'aria-label': label,
    oninput: (event) => {
      const next = Number(event.target.value);
      shown.textContent = `${round(next)}${suffix}`;
      onlive?.(next);
    },
    onchange: (event) => oncommit?.(Number(event.target.value)),
  });
  return h('div', { class: 'studio-range-control' }, input, shown);
}

function textInput({ id, value, placeholder, maxlength, disabled, mono, oninput, onchange, type = 'text', autocomplete = 'off' }) {
  return h('input', {
    id, class: `input${mono ? ' mono' : ''}`, type, value: str(value), placeholder, maxlength, disabled,
    spellcheck: 'false', autocomplete,
    oninput: (event) => oninput?.(event.target.value),
    onchange: (event) => onchange?.(event.target.value),
  });
}

function textArea({ id, value, placeholder, rows = 4, maxlength, disabled, mono, oninput, onchange }) {
  return h('textarea', {
    id, class: `input${mono ? ' mono' : ''}`, rows, placeholder, maxlength, disabled, spellcheck: 'false',
    oninput: (event) => oninput?.(event.target.value),
    onchange: (event) => onchange?.(event.target.value),
  }, str(value));
}

function selectControl({ id, value, options, disabled, onchange, ariaLabel }) {
  const control = h('select', {
    id, class: 'select', disabled, 'aria-label': ariaLabel,
    onchange: (event) => onchange(event.target.value),
  }, options.map(([optionValue, label]) => h('option', { value: optionValue, selected: str(value) === str(optionValue) }, label)));
  control.value = str(value);
  return control;
}

function card({ title, subtitle, iconName, actions, body, id, className = '' }) {
  return h('section', { class: `studio-card ${className}`.trim(), id },
    h('header', { class: 'studio-card-head' },
      iconName && h('span', { class: 'studio-card-icon' }, icon(iconName)),
      h('div', { class: 'studio-card-text' },
        h('h2', { class: 'studio-card-title' }, title),
        subtitle && h('p', { class: 'studio-card-sub' }, subtitle)),
      actions && h('div', { class: 'studio-card-actions' }, actions)),
    h('div', { class: 'studio-card-body' }, body));
}

function badge(text, tone = 'muted') {
  return h('span', { class: `badge badge-${tone}` }, text);
}

function kvRow(key, value, { mono = false } = {}) {
  return h('div', { class: 'studio-kv-row' },
    h('span', { class: 'studio-kv-key' }, key),
    h('span', { class: `studio-kv-value${mono ? ' mono' : ''}` }, value));
}

// ---- Loaders ---------------------------------------------------------------------------------

async function loadWorkspace(ctx, st) {
  if (st.loading) return;
  st.loading = true;
  const query = scopeQuery(st);
  try {
    const payload = await loadJson(ctx, [`/studio/state?${query}`, `/studio/config?${query}`, `/studio?${query}`]);
    const view = objectOf(payload?.state ?? payload?.config ?? payload);
    const published = readTheme(view.published ?? view.config ?? view.value ?? view);
    const draftRaw = view.draft ?? view.pending ?? null;
    const draft = draftRaw ? readTheme(draftRaw) : null;
    st.published = published;
    st.theme = draft ?? published;
    st.baseline = clone(st.theme);
    st.version = num(view.version) ?? 0;
    st.dirty = false;
    st.draftState = view.hasDraft || draft ? 'saved' : 'idle';
    st.draftAt = 0;
    st.offline = false;
    st.loadError = null;
    st.loaded = true;
  } catch (error) {
    if (error.status === 401) return;
    st.theme = readTheme(null);
    st.published = clone(st.theme);
    st.baseline = clone(st.theme);
    st.loaded = true;
    st.offline = true;
    st.loadError = error.message;
  } finally {
    st.loading = false;
    applyPreview(st);
    ctx.refresh();
  }
}

async function loadThemes(ctx, st) {
  if (st.presetsLoading) return;
  st.presetsLoading = true;
  try {
    const payload = await loadJson(ctx, ['/studio/themes', '/studio/presets']);
    const list = payload?.presets ?? payload?.themes ?? payload?.builtIn ?? (Array.isArray(payload) ? payload : []);
    st.presets = Array.isArray(list) ? list : [];
    const custom = payload?.custom ?? payload?.customThemes ?? payload?.saved ?? [];
    st.custom = Array.isArray(custom) ? custom : [];
    st.presetsLoaded = true;
    st.presetsError = null;
  } catch (error) {
    if (error.status === 401) return;
    st.presetsLoaded = true;
    st.presetsError = error.status === 404 || error.status === 405 ? null : error.message;
  } finally {
    st.presetsLoading = false;
    ctx.refresh();
  }
}

async function loadHistory(ctx, st) {
  if (st.historyLoading) return;
  st.historyLoading = true;
  st.historyError = null;
  try {
    const payload = await loadJson(ctx, [`/studio/history?${scopeQuery(st)}`]);
    const list = payload?.history ?? payload?.versions ?? (Array.isArray(payload) ? payload : []);
    st.history = (Array.isArray(list) ? list : []).slice(0, 50);
  } catch (error) {
    if (error.status === 401) return;
    st.history = [];
    st.historyError = error.status === 404 || error.status === 405 ? null : error.message;
  } finally {
    st.historyLoading = false;
    ctx.refresh();
  }
}

async function loadBranding(ctx, st) {
  if (st.brandingLoading || st.brandingLoaded) return;
  st.brandingLoading = true;
  try {
    const payload = await loadJson(ctx, ['/studio/branding']);
    st.branding = objectOf(payload?.branding ?? payload);
    st.brandingLoaded = true;
    st.brandingError = null;
  } catch (error) {
    if (error.status === 401) return;
    st.brandingError = error.message;
    st.brandingLoaded = true;
  } finally {
    st.brandingLoading = false;
    ctx.refresh();
  }
}

async function loadBotBranding(ctx, st) {
  if (st.botLoaded || st.botLoading) return;
  st.botLoading = true;
  try {
    const payload = await loadJson(ctx, ['/studio/branding/bot', '/studio/bot']);
    const source = objectOf(payload?.bot ?? payload?.branding ?? payload);
    st.bot = source.presence
      ? source
      : { username: str(source.username), description: str(source.description), presence: { status: 'online', rotate: false, intervalSec: 120, activities: [] } };
    st.botLoaded = true;
    st.botError = null;
  } catch (error) {
    if (error.status === 401) return;
    st.bot = { username: '', description: '', presence: { status: 'online', rotate: false, intervalSec: 120, activities: [] } };
    st.botLoaded = true;
    st.botError = error.status === 404 || error.status === 405 ? null : error.message;
  } finally {
    st.botLoading = false;
    ctx.refresh();
  }
}

async function loadDomain(ctx, st) {
  if (st.domainLoaded || st.domainLoading) return;
  st.domainLoading = true;
  try {
    const payload = await loadJson(ctx, ['/studio/domain']);
    const source = objectOf(payload?.domain ?? payload);
    st.domain = {
      publicUrl: str(source.publicUrl),
      reverseProxy: str(source.reverseProxy) || 'none',
      trustProxyHops: num(source.trustProxyHops) ?? 0,
      customDomainNote: str(source.customDomainNote),
    };
    st.domainLoaded = true;
    st.domainError = null;
  } catch (error) {
    if (error.status === 401) return;
    st.domain = { publicUrl: '', reverseProxy: 'none', trustProxyHops: 0, customDomainNote: '' };
    st.domainLoaded = true;
    st.domainError = error.status === 404 || error.status === 405 ? null : error.message;
  } finally {
    st.domainLoading = false;
    ctx.refresh();
  }
}

// ---- Workspace bar ---------------------------------------------------------------------------

function scopeChoices(ctx) {
  const all = [
    ['global', 'Global', 'The fallback for every server.'],
    ['guild', 'Server', 'Only this server.'],
    ['role', 'Role', 'Everyone with a role.'],
    ['user', 'User', 'One member only.'],
  ];
  return ctx.isManager ? all : all.filter(([value]) => value === 'user');
}

function switchScope(ctx, st, scope) {
  st.scope = scope;
  st.scopeId = scope === 'user' ? ctx.me?.user?.id ?? null : scope === 'role' ? (ctx.data?.roles?.find((role) => !role.managed)?.id ?? null) : null;
  st.loaded = false;
  st.loading = false;
  st.dirty = false;
  st.undo = [];
  st.redo = [];
  st.history = null;
  st.draftState = 'idle';
  loadWorkspace(ctx, st);
  ctx.refresh();
}

function scopeIdControl(ctx, st) {
  if (st.scope === 'role') {
    const roles = (ctx.data?.roles ?? []).filter((role) => !role.managed);
    return h('div', { class: 'studio-scope-id' },
      h('label', { class: 'visually-hidden', for: 'studio-scope-role' }, 'Role'),
      selectControl({
        id: 'studio-scope-role',
        value: st.scopeId ?? '',
        ariaLabel: 'Role for this customization',
        options: [['', 'Pick a role'], ...roles.map((role) => [role.id, role.name])],
        onchange: (value) => {
          st.scopeId = value || null;
          st.loaded = false;
          st.loading = false;
          loadWorkspace(ctx, st);
          ctx.refresh();
        },
      }));
  }
  if (st.scope === 'user') {
    return h('div', { class: 'studio-scope-id' },
      h('label', { class: 'visually-hidden', for: 'studio-scope-user' }, 'Member ID'),
      h('input', {
        id: 'studio-scope-user', class: 'input mono', value: st.scopeId ?? '', placeholder: 'Member ID',
        spellcheck: 'false', autocomplete: 'off',
        onchange: (event) => {
          const value = event.target.value.trim();
          st.scopeId = kebabId(value) || (ctx.me?.user?.id ?? null);
          event.target.value = st.scopeId ?? '';
          st.loaded = false;
          st.loading = false;
          loadWorkspace(ctx, st);
          ctx.refresh();
        },
      }));
  }
  return null;
}

const kebabId = (value) => (/^\d{5,25}$/.test(value) ? value : '');

function workspaceBar(ctx, st) {
  const canEdit = !ctx.readOnly;
  const choices = scopeChoices(ctx);
  const status = draftStatus(st);

  const scope = h('div', { class: 'segmented studio-scope', role: 'radiogroup', 'aria-label': 'Customization scope' },
    choices.map(([value, label, hint]) => h('label', { class: 'seg', title: hint },
      h('input', {
        type: 'radio', name: 'studio-scope', value, checked: st.scope === value,
        onchange: () => switchScope(ctx, st, value),
      }),
      h('span', null, label))));

  const previewToggle = h('label', { class: 'studio-preview-toggle', title: 'Show the draft on this page without saving it' },
    h('input', {
      type: 'checkbox', role: 'switch', class: 'switch', id: 'studio-preview-live', checked: st.preview, disabled: !canEdit,
      onchange: (event) => {
        st.preview = event.target.checked;
        applyPreview(st);
        ctx.refresh();
      },
    }),
    h('span', null, 'Preview live'));

  return h('section', { class: 'studio-bar', 'aria-label': 'Workspace and history' },
    h('div', { class: 'studio-bar-main' },
      h('div', { class: 'studio-bar-left' },
        h('div', { class: 'studio-scope-row' }, scope, scopeIdControl(ctx, st)),
        h('p', { class: 'studio-scope-note' }, scopeNote(st, ctx))),
      h('div', { class: 'studio-bar-status' },
        h('span', { id: 'studio-draft-status', class: `studio-status is-${status.tone}`, role: 'status', 'aria-live': 'polite' },
          h('span', { class: 'studio-status-dot', 'aria-hidden': 'true' }),
          h('span', null, status.text)),
        st.version > 0 && badge(`v${st.version}`, 'info'))),
    h('div', { class: 'studio-bar-actions' },
      button('Undo', { id: 'studio-undo', kind: 'ghost', icon: 'arrow-left', small: true, disabled: st.undo.length === 0, title: 'Undo the last change', onclick: () => undoEdit(ctx, st) }),
      button('Redo', { id: 'studio-redo', kind: 'ghost', icon: 'chevron-right', small: true, disabled: st.redo.length === 0, title: 'Redo the change you undid', onclick: () => redoEdit(ctx, st) }),
      previewToggle,
      h('div', { class: 'studio-bar-divider', 'aria-hidden': 'true' }),
      button('Publish', { id: 'studio-publish', kind: 'primary', icon: 'check', small: true, disabled: !st.dirty || Boolean(st.busy), title: 'Publish the draft', onclick: () => publishDraft(ctx, st) }),
      button('Discard', { id: 'studio-discard', kind: 'ghost', icon: 'trash-2', small: true, disabled: !st.dirty || Boolean(st.busy), title: 'Throw the draft away', onclick: () => discardDraft(ctx, st) }),
      button('Defaults', { kind: 'ghost', icon: 'rotate-ccw', small: true, disabled: Boolean(st.busy) || !canEdit, title: 'Restore the default theme', onclick: () => restoreDefaults(ctx, st) }),
      button('History', { kind: 'ghost', icon: 'history', small: true, title: 'Version history', onclick: () => openHistory(ctx, st) }),
      button(null, { kind: 'ghost', icon: 'download', small: true, aria: 'Export the customization', title: 'Export JSON or YAML', onclick: () => openExport(ctx, st) }),
      button(null, { kind: 'ghost', icon: 'upload', small: true, aria: 'Import a customization file', title: 'Import JSON or YAML', disabled: !canEdit, onclick: () => openImport(ctx, st) })),
    !ctx.isManager && h('p', { class: 'studio-bar-hint' }, 'Server and global scopes need Manage Server. Your own theme is always available.'));
}

function scopeNote(st, ctx) {
  if (st.scope === 'global') return 'Every server uses this theme unless a narrower scope overrides it.';
  if (st.scope === 'guild') return `Only ${ctx.data?.guild?.name ?? 'this server'} uses this theme.`;
  if (st.scope === 'role') return 'Everyone with the chosen role gets this theme.';
  return 'This theme is only for the chosen member.';
}

// ---- Publish, discard, restore ---------------------------------------------------------------

async function publishDraft(ctx, st) {
  if (st.busy) return;
  clearTimeout(st.saveTimer);
  st.busy = 'publish';
  paintBar(st);
  try {
    const payload = await send(ctx, [
      ['POST', '/studio/publish', scopeBody(st, { data: clone(st.theme), summary: 'Published from the Customization Studio' })],
      ['POST', '/studio/publish', scopeBody(st)],
      ['PUT', '/studio/publish', scopeBody(st, { data: clone(st.theme) })],
    ]);
    st.published = clone(st.theme);
    st.baseline = clone(st.theme);
    st.dirty = false;
    st.draftState = 'idle';
    st.draftAt = 0;
    const version = num(payload?.version ?? payload?.published?.version);
    if (version) st.version = version;
    st.offline = false;
    ctx.toast('Theme published. Everyone in this scope sees it now.', 'success');
    if (st.historyOpen) loadHistory(ctx, st);
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.busy = '';
    paintBar(st);
    ctx.refresh();
  }
}

async function discardDraft(ctx, st) {
  if (st.busy) return;
  clearTimeout(st.saveTimer);
  st.busy = 'discard';
  paintBar(st);
  try {
    await send(ctx, [
      ['POST', '/studio/discard', scopeBody(st)],
      ['DELETE', '/studio/draft', scopeBody(st)],
    ]);
    st.theme = clone(st.published);
    st.baseline = clone(st.published);
    st.dirty = false;
    st.draftState = 'idle';
    st.draftAt = 0;
    st.undo = [];
    st.redo = [];
    st.offline = false;
    ctx.toast('Draft discarded. The published theme is back.', 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.busy = '';
    paintBar(st);
    applyPreview(st);
    ctx.refresh();
  }
}

async function restoreDefaults(ctx, st) {
  if (st.busy) return;
  if (!window.confirm('Restore the default theme? The current published version stays in history, so you can roll back.')) return;
  st.busy = 'restore';
  paintBar(st);
  try {
    await send(ctx, [
      ['POST', '/studio/restore', scopeBody(st)],
      ['POST', '/studio/defaults', scopeBody(st)],
    ]);
    st.theme = readTheme(null);
    st.published = clone(st.theme);
    st.baseline = clone(st.theme);
    st.dirty = false;
    st.draftState = 'idle';
    st.draftAt = 0;
    st.undo = [];
    st.redo = [];
    ctx.toast('Defaults restored. The previous version is in history.', 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.busy = '';
    paintBar(st);
    applyPreview(st);
    ctx.refresh();
  }
}

// ---- History drawer --------------------------------------------------------------------------

function openHistory(ctx, st) {
  st.historyOpen = true;
  if (!st.history) loadHistory(ctx, st);
  ctx.refresh();
}

function historyDialog(ctx, st) {
  const close = () => {
    st.historyOpen = false;
    ctx.refresh();
  };
  const dialog = h('dialog', { class: 'studio-dialog', 'aria-label': 'Version history',
    onclose: () => {
      if (st.historyOpen) {
        st.historyOpen = false;
        ctx.refresh();
      }
    } },
  h('div', { class: 'studio-dialog-shell' },
    h('header', { class: 'studio-dialog-head' },
      h('span', { class: 'studio-card-icon' }, icon('history')),
      h('div', { class: 'studio-card-text' },
        h('h2', { class: 'studio-card-title' }, 'Version history'),
        h('p', { class: 'studio-card-sub' }, `${scopeLabel(st, ctx)} · the newest 50 versions`)),
      button(null, { kind: 'ghost', icon: 'x', aria: 'Close history', onclick: () => dialog.close() })),
    h('div', { class: 'studio-dialog-body' },
      st.historyLoading && h('p', { class: 'studio-loading' }, icon('loader-circle', 'icon spin'), h('span', null, 'Loading versions…')),
      st.historyError && alert('warn', 'triangle-alert', st.historyError),
      !st.historyLoading && st.history && st.history.length === 0 && h('p', { class: 'empty' },
        'No versions yet. Publish a change and it shows up here, ready to roll back to.'),
      st.history && st.history.length > 0 && h('ol', { class: 'studio-history' },
        st.history.map((entry, index) => h('li', { class: 'studio-history-row' },
          h('span', { class: `studio-history-version${index === 0 ? ' is-current' : ''}` }, `v${num(entry.version) ?? '?'}`),
          h('div', { class: 'studio-history-text' },
            h('p', { class: 'studio-history-summary' }, str(entry.summary) || 'Published'),
            h('p', { class: 'studio-history-meta' },
              [entry.actorName || entry.actorId ? str(entry.actorName || entry.actorId) : 'Unknown editor', ago(num(entry.createdAt) ?? Date.now())]
                .filter(Boolean)
                .join(' · '))),
          button('Roll back', {
            kind: 'ghost', small: true, icon: 'rotate-ccw', disabled: index === 0 || Boolean(st.busy),
            title: index === 0 ? 'This is the live version' : `Roll back to version ${num(entry.version) ?? ''}`,
            onclick: () => rollback(ctx, st, entry),
          }))))),
    h('footer', { class: 'studio-dialog-foot' },
      h('p', { class: 'studio-card-sub' }, 'A rollback is published as a new version, so it can be undone too.'),
      button('Close', { kind: 'ghost', onclick: () => dialog.close() }))));

  queueMicrotask(() => {
    if (dialog.isConnected && !dialog.open) dialog.showModal();
  });
  return dialog;
}

function scopeLabel(st, ctx) {
  if (st.scope === 'global') return 'Global';
  if (st.scope === 'guild') return ctx.data?.guild?.name ?? 'Server';
  if (st.scope === 'role') return (ctx.data?.roles ?? []).find((role) => role.id === st.scopeId)?.name ?? 'Role';
  return st.scopeId === ctx.me?.user?.id ? 'You' : 'Member';
}

async function rollback(ctx, st, entry) {
  if (st.busy) return;
  st.busy = 'rollback';
  paintBar(st);
  try {
    await send(ctx, [
      ['POST', '/studio/rollback', scopeBody(st, { historyId: entry.id })],
      ['POST', '/studio/rollback', { ...scopeBody(st), version: entry.version }],
    ]);
    ctx.toast(`Rolled back to version ${num(entry.version) ?? ''}.`, 'success');
    st.history = null;
    await loadWorkspace(ctx, st);
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.busy = '';
    paintBar(st);
    ctx.refresh();
  }
}

// ---- Theme tab: presets ----------------------------------------------------------------------

async function presetTheme(ctx, st, info) {
  const source = objectOf(info);
  if (objectOf(source.colors) && Object.keys(objectOf(source.colors)).length && objectOf(source.appearance) && Object.keys(objectOf(source.appearance)).length) {
    return readTheme(source);
  }
  if (objectOf(source.theme) && objectOf(source.theme).colors) return readTheme(source.theme);
  if (Object.keys(objectOf(source.tokens)).length) return readTheme(source.tokens);
  try {
    const payload = await loadJson(ctx, [`/studio/themes/${encodeURIComponent(str(source.id))}`]);
    const found = payload?.theme ?? payload?.preset ?? payload;
    if (objectOf(found) && (objectOf(found.colors).primary || objectOf(found).primary)) return readTheme(found);
  } catch (error) {
    if (error.status === 401) return null;
  }
  return themeFromSwatch(source);
}

async function applyPreset(ctx, st, info, { custom = false } = {}) {
  const base = custom ? objectOf(info.tokens ?? info.theme ?? info) : null;
  const theme = custom && Object.keys(base).length ? readTheme(base) : await presetTheme(ctx, st, info);
  if (!theme) return;
  theme.name = str(info.name) || theme.name;
  theme.id = custom ? str(theme.basePreset ?? info.basePreset ?? theme.id) : str(info.id) || theme.id;
  st.undo.push(clone(st.theme));
  if (st.undo.length > 60) st.undo.shift();
  st.redo.length = 0;
  st.theme = theme;
  markDirty(ctx, st);
  ctx.refresh();
  ctx.toast(`"${theme.name}" is the draft. Publish to make it live.`, 'success');
}

function presetCard(ctx, st, info) {
  const swatch = objectOf(info.swatch);
  const dots = ['background', 'sidebar', 'card', 'primary', 'text'].filter((key) => isHexLike(swatch[key]));
  const active = str(info.id) === str(st.theme.id);
  return h('button', {
    type: 'button', class: `studio-preset${active ? ' is-active' : ''}`, 'aria-pressed': String(active),
    'aria-label': `Use the ${str(info.name) || str(info.id)} preset`,
    onclick: () => applyPreset(ctx, st, info),
  },
  h('span', { class: 'studio-preset-top' },
    h('span', { class: 'studio-preset-name' }, str(info.name) || str(info.id)),
    badge(info.mode === 'light' ? 'Light' : 'Dark', info.mode === 'light' ? 'warning' : 'muted')),
  str(info.description) && h('span', { class: 'studio-preset-desc' }, str(info.description)),
  h('span', { class: 'studio-preset-swatches', 'aria-hidden': 'true' },
    (dots.length ? dots : ['primary']).map((key) => h('span', {
      class: 'studio-preset-swatch',
      style: { '--swatch': isHexLike(swatch[key]) ? swatch[key] : st.theme.colors[key] },
    }))),
  h('span', { class: 'studio-preset-foot' }, active ? [icon('check', 'icon icon-xs'), 'In use'] : 'Apply'));
}

function presetSection(ctx, st) {
  const customRows = st.custom.length
    ? h('div', { class: 'studio-custom-presets' },
      h('p', { class: 'studio-mini-title' }, 'Your saved presets'),
      st.custom.map((item) => h('div', { class: 'studio-custom-row' },
        h('div', { class: 'studio-custom-text' },
          h('p', { class: 'studio-custom-name' }, str(item.name) || 'Untitled preset'),
          h('p', { class: 'studio-meta' }, [str(item.basePreset) ? `Based on ${str(item.basePreset)}` : '', str(item.description)].filter(Boolean).join(' · ') || 'Saved preset')),
        button('Apply', { kind: 'ghost', small: true, icon: 'check', onclick: () => applyPreset(ctx, st, item, { custom: true }) }),
        button(null, {
          kind: 'ghost', small: true, icon: 'trash-2', aria: `Delete ${str(item.name)}`,
          onclick: () => deleteCustomPreset(ctx, st, item),
        }))))
    : null;

  return card({
    title: 'Theme presets',
    subtitle: st.presets.length ? `${st.presets.length} built-in looks. Apply one, then tune the tokens.` : 'Fifteen built-in looks to start from.',
    iconName: 'sparkles',
    actions: button('Save current', { kind: 'secondary', small: true, icon: 'plus', disabled: ctx.readOnly, onclick: () => openPresetDialog(ctx, st) }),
    body: [
      st.presetsLoading && !st.presets.length && h('p', { class: 'studio-loading' }, icon('loader-circle', 'icon spin'), h('span', null, 'Loading presets…')),
      st.presetsError && alert('warn', 'triangle-alert', st.presetsError),
      !st.presetsLoading && st.presets.length === 0 && h('p', { class: 'empty' }, 'No presets were returned. You can still edit the tokens below.'),
      st.presets.length > 0 && h('div', { class: 'studio-preset-grid' }, st.presets.map((info) => presetCard(ctx, st, info))),
      customRows,
    ],
  });
}

async function deleteCustomPreset(ctx, st, item) {
  const id = str(item.id);
  if (!id) return;
  if (!window.confirm(`Delete the saved preset "${str(item.name) || id}"?`)) return;
  try {
    await send(ctx, [['DELETE', `/studio/themes/${encodeURIComponent(id)}`], ['DELETE', `/studio/presets/${encodeURIComponent(id)}`]]);
    st.custom = st.custom.filter((entry) => str(entry.id) !== id);
    ctx.toast('Preset deleted.', 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  }
  ctx.refresh();
}

function presetDialog(ctx, st) {
  const close = () => {
    st.presetsDialog = false;
    ctx.refresh();
  };
  const name = textInput({
    id: 'studio-preset-name', value: st.presetName, placeholder: 'My theme', maxlength: 64,
    oninput: (value) => {
      st.presetName = value;
    },
  });
  const description = textInput({
    id: 'studio-preset-desc', value: st.presetDescription, placeholder: 'What makes it yours', maxlength: 300,
    oninput: (value) => {
      st.presetDescription = value;
    },
  });
  const dialog = h('dialog', { class: 'studio-dialog', 'aria-label': 'Save a custom preset',
    onclose: () => {
      if (st.presetsDialog) {
        st.presetsDialog = false;
        ctx.refresh();
      }
    } },
  h('div', { class: 'studio-dialog-shell' },
    h('header', { class: 'studio-dialog-head' },
      h('span', { class: 'studio-card-icon' }, icon('sparkles')),
      h('div', { class: 'studio-card-text' },
        h('h2', { class: 'studio-card-title' }, 'Save this look'),
        h('p', { class: 'studio-card-sub' }, 'Saved presets keep every token, so you can switch back in one click.')),
      button(null, { kind: 'ghost', icon: 'x', aria: 'Close', onclick: () => dialog.close() })),
    h('div', { class: 'studio-dialog-body' },
      setting({ id: 'studio-preset-name', label: 'Preset name', hint: 'Up to 64 characters.', control: name, stacked: true }),
      setting({ id: 'studio-preset-desc', label: 'Description', hint: 'Optional.', control: description, stacked: true })),
    h('footer', { class: 'studio-dialog-foot' },
      button('Cancel', { kind: 'ghost', onclick: () => dialog.close() }),
      button('Save preset', {
        kind: 'primary', icon: 'check',
        onclick: () => saveCustomPreset(ctx, st, st.presetName, st.presetDescription, dialog),
      }))));

  queueMicrotask(() => {
    if (dialog.isConnected && !dialog.open) {
      dialog.showModal();
      name.focus();
    }
  });
  return dialog;
}

async function saveCustomPreset(ctx, st, name, description, dialog) {
  const clean = str(name).trim();
  if (!clean) {
    ctx.toast('Give the preset a name first.', 'error');
    return;
  }
  try {
    const payload = await send(ctx, [
      ['POST', '/studio/themes', { scope: st.scope, scopeId: st.scopeId ?? null, name: clean, description: str(description), basePreset: st.theme.id, tokens: clone(st.theme) }],
      ['POST', '/studio/presets', { name: clean, description: str(description), basePreset: st.theme.id, tokens: clone(st.theme) }],
    ]);
    const saved = payload?.theme ?? payload?.preset ?? payload;
    if (saved && str(saved.id)) st.custom = [saved, ...st.custom];
    st.presetName = '';
    st.presetDescription = '';
    st.presetsDialog = false;
    if (dialog?.open) dialog.close();
    ctx.toast(`Preset "${clean}" saved.`, 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  }
  ctx.refresh();
}

// ---- Theme tab: color tokens -----------------------------------------------------------------

function tokenContrast(token, colors) {
  if (token === 'textPrimary' || token === 'textMuted') return { ratio: contrast(colors[token], colors.bgMain), against: 'page' };
  if (token.startsWith('bg') || token === 'buttonText' || token === 'inputBg') return null;
  return { ratio: contrast(colors[token], colors.bgCard), against: 'cards' };
}

function contrastWarnings(theme) {
  const checks = [
    ['Text on the page', theme.colors.textPrimary, theme.colors.bgMain],
    ['Muted text on the page', theme.colors.textMuted, theme.colors.bgMain],
    ['Button text on the button', theme.colors.buttonText, theme.colors.buttonBg],
    ['Primary on cards', theme.colors.primary, theme.colors.bgCard],
  ];
  return checks
    .map(([label, first, second]) => ({ label, ratio: contrast(first, second) }))
    .filter((entry) => entry.ratio < 4.5)
    .map((entry) => `${entry.label} is ${entry.ratio.toFixed(1)}:1. Aim for 4.5:1 or better.`);
}

function tokenSection(ctx, st) {
  const colors = st.theme.colors;
  const selected = COLOR_TOKENS.find((token) => token.key === st.token) ?? COLOR_TOKENS[0];
  const warnings = contrastWarnings(st.theme);

  const grid = h('div', { class: 'studio-token-grid', role: 'list' },
    COLOR_TOKENS.map((token) => {
      const value = colors[token.key];
      const check = tokenContrast(token.key, colors);
      return h('button', {
        type: 'button', role: 'listitem', class: `studio-token${st.token === token.key ? ' is-active' : ''}`,
        'aria-pressed': String(st.token === token.key),
        title: `${token.label}: ${value}`,
        onclick: () => {
          st.token = token.key;
          ctx.refresh({ focus: `studio-token-${token.key}` });
        },
      },
      h('span', { class: 'studio-token-swatch', style: { '--swatch': value }, 'aria-hidden': 'true' }),
      h('span', { class: 'studio-token-text' },
        h('span', { class: 'studio-token-name' }, token.label),
        h('span', { class: 'studio-token-value mono' }, isHex(value) ? asHex(value) : str(value))),
      check && h('span', { class: `studio-token-contrast${check.ratio < 4.5 ? ' is-low' : ''}`, title: `Contrast against ${check.against}: ${check.ratio.toFixed(1)}:1` },
        `${check.ratio.toFixed(1)}:1`));
    }));

  return card({
    title: 'Color tokens',
    subtitle: `${COLOR_TOKENS.length} tokens. Pick a swatch, then use the picker, the HEX field or the RGB sliders.`,
    iconName: 'palette',
    body: [
      warnings.length > 0 && alert('warn', 'triangle-alert',
        h('p', null, 'Some text is hard to read:'),
        h('ul', { class: 'studio-warning-list' }, warnings.map((line) => h('li', null, line)))),
      grid,
      tokenEditor(ctx, st, selected),
    ],
  });
}

function tokenEditor(ctx, st, token) {
  const key = token.key;
  const value = st.theme.colors[key];
  const rgb = hexToRgb(value) ?? { r: 0, g: 0, b: 0 };
  const picker = h('input', {
    type: 'color', class: 'studio-color-picker', id: `studio-color-${key}`, value: asHex(value),
    'aria-label': `${token.label} color picker`,
    oninput: (event) => {
      beginEdit(st);
      st.theme.colors[key] = event.target.value;
      sync(event.target.value, 'picker');
      markDirty(ctx, st);
    },
    onchange: () => finishEdit(ctx, st),
  });
  const hex = h('input', {
    type: 'text', class: 'input mono studio-hex-input', id: `studio-hex-${key}`, value: isHex(value) ? asHex(value) : '',
    placeholder: '#000000', maxlength: 7, spellcheck: 'false', autocomplete: 'off',
    'aria-label': `${token.label} HEX value`,
    oninput: (event) => {
      const text = event.target.value.trim();
      if (!isHex(text)) return;
      beginEdit(st);
      st.theme.colors[key] = asHex(text);
      sync(st.theme.colors[key], 'hex');
      markDirty(ctx, st);
    },
    onchange: (event) => {
      const text = event.target.value.trim();
      if (!isHex(text)) {
        event.target.value = isHex(st.theme.colors[key]) ? asHex(st.theme.colors[key]) : '';
        return;
      }
      finishEdit(ctx, st);
      ctx.refresh();
    },
  });

  const channels = ['r', 'g', 'b'];
  const values = { r: rgb.r, g: rgb.g, b: rgb.b };
  const outputs = {};
  const sliders = {};

  const sync = (next, skip) => {
    const channelsRgb = hexToRgb(next) ?? { r: 0, g: 0, b: 0 };
    if (skip !== 'picker') picker.value = asHex(next);
    if (skip !== 'hex') hex.value = isHex(next) ? asHex(next) : '';
    for (const channel of channels) {
      values[channel] = channelsRgb[channel];
      if (skip !== channel) sliders[channel].value = String(channelsRgb[channel]);
      if (outputs[channel]) outputs[channel].textContent = String(channelsRgb[channel]);
    }
  };

  const sliderRows = channels.map((channel) => {
    outputs[channel] = h('output', { class: 'studio-range-value', for: `studio-${channel}-${key}` }, String(values[channel]));
    sliders[channel] = h('input', {
      id: `studio-${channel}-${key}`, class: 'studio-range studio-range-rgb', type: 'range', min: 0, max: 255, step: 1,
      value: String(values[channel]), 'aria-label': `${token.label} ${channel.toUpperCase()}`,
      oninput: (event) => {
        values[channel] = Number(event.target.value);
        beginEdit(st);
        const next = rgbToHex(values.r, values.g, values.b);
        st.theme.colors[key] = next;
        sync(next, channel);
        markDirty(ctx, st);
      },
      onchange: () => finishEdit(ctx, st),
    });
    return h('div', { class: `studio-rgb-row is-${channel}` },
      h('span', { class: 'studio-rgb-label' }, channel.toUpperCase()),
      sliders[channel],
      outputs[channel]);
  });

  return h('div', { class: 'studio-token-editor' },
    h('div', { class: 'studio-token-editor-head' },
      picker,
      h('div', { class: 'studio-token-editor-text' },
        h('h3', { class: 'studio-token-editor-title' }, token.label),
        h('p', { class: 'studio-meta' }, token.hint)),
      h('div', { class: 'studio-token-editor-hex' },
        h('label', { class: 'studio-field-label', for: `studio-hex-${key}` }, 'HEX'),
        hex)),
    h('div', { class: 'studio-rgb-grid' }, sliderRows),
    h('div', { class: 'studio-token-editor-foot' },
      h('p', { class: 'studio-meta' }, isHex(value) ? 'Hex colors are exact. rgba() values are kept until you edit them here.' : 'This token is an rgba() value. Editing it here replaces it with a hex color.'),
      button('Reset to default', {
        kind: 'ghost', small: true, icon: 'rotate-ccw', disabled: asHex(value) === DEFAULT_THEME.colors[key] && isHex(value),
        onclick: () => commitEdit(ctx, st, (theme) => {
          theme.colors[key] = DEFAULT_THEME.colors[key];
        }),
      })));
}

// ---- Theme tab: appearance -------------------------------------------------------------------

function appearanceSection(ctx, st) {
  const a = st.theme.appearance;
  const commit = (fn) => commitEdit(ctx, st, fn);
  const live = (fn) => {
    fn(a);
    markDirty(ctx, st);
  };
  const i = (name) => `studio-a-${name}`;

  return card({
    title: 'Typography, layout and surfaces',
    subtitle: 'Shape how the dashboard feels. Every control writes to the draft.',
    iconName: 'sliders-horizontal',
    body: [
      h('div', { class: 'studio-setting-grid' },
        setting({
          id: i('font'), label: 'Font', hint: 'Space Grotesk ships with the dashboard.',
          control: selectControl({
            id: i('font'), value: a.fontFamily, options: FONTS, disabled: ctx.readOnly,
            onchange: (value) => commit((theme) => {
              theme.appearance.fontFamily = value;
            }),
          }),
        }),
        setting({
          id: i('font-size'), label: 'Font size', hint: 'Body text, 13 to 18 pixels.',
          control: rangeControl({
            id: i('font-size'), label: 'Font size', min: 13, max: 18, value: a.fontSize, suffix: 'px', disabled: ctx.readOnly,
            onlive: (value) => live((appearance) => {
              appearance.fontSize = value;
            }),
            oncommit: () => finishEdit(ctx, st),
          }),
        }),
        setting({
          id: i('font-weight'), label: 'Font weight', hint: '400 is regular, 600 is bold.',
          control: selectControl({
            id: i('font-weight'), value: String(a.fontWeight), disabled: ctx.readOnly,
            options: [['400', 'Regular (400)'], ['500', 'Medium (500)'], ['600', 'Semibold (600)']],
            onchange: (value) => commit((theme) => {
              theme.appearance.fontWeight = Number(value);
            }),
          }),
        }),
        setting({
          id: i('density'), label: 'Density', hint: 'How much air the page gets.',
          control: h('div', { class: 'segmented' }, DENSITIES.map(([value, label]) => h('label', { class: 'seg' },
            h('input', {
              type: 'radio', name: 'studio-density', value, checked: a.density === value, disabled: ctx.readOnly,
              onchange: () => commit((theme) => {
                theme.appearance.density = value;
              }),
            }),
            h('span', null, label)))),
        }),
        setting({
          id: i('radius'), label: 'Corner radius', hint: '0 keeps the pixel corners.',
          control: rangeControl({
            id: i('radius'), label: 'Corner radius', min: 0, max: 20, value: a.borderRadius, suffix: 'px', disabled: ctx.readOnly,
            onlive: (value) => live((appearance) => {
              appearance.borderRadius = value;
            }),
            oncommit: () => finishEdit(ctx, st),
          }),
        }),
        setting({
          id: i('border'), label: 'Border width', hint: '1 to 3 pixels.',
          control: rangeControl({
            id: i('border'), label: 'Border width', min: 1, max: 3, value: a.borderWidth, suffix: 'px', disabled: ctx.readOnly,
            onlive: (value) => live((appearance) => {
              appearance.borderWidth = value;
            }),
            oncommit: () => finishEdit(ctx, st),
          }),
        }),
        setting({
          id: i('shadow'), label: 'Shadow', hint: 'Depth on dialogs, toasts and the save bar.',
          control: selectControl({
            id: i('shadow'), value: a.shadowIntensity, disabled: ctx.readOnly,
            options: SHADOWS.map((value) => [value, value[0].toUpperCase() + value.slice(1)]),
            onchange: (value) => commit((theme) => {
              theme.appearance.shadowIntensity = value;
            }),
          }),
        }),
        setting({
          id: i('sidebar'), label: 'Sidebar width', hint: 'Desktop only, 220 to 320 pixels.',
          control: rangeControl({
            id: i('sidebar'), label: 'Sidebar width', min: 220, max: 320, value: a.sidebarWidth, suffix: 'px', disabled: ctx.readOnly,
            onlive: (value) => live((appearance) => {
              appearance.sidebarWidth = value;
            }),
            oncommit: () => finishEdit(ctx, st),
          }),
        }),
        setting({
          id: i('spacing'), label: 'Card spacing', hint: 'Space between stacked cards.',
          control: rangeControl({
            id: i('spacing'), label: 'Card spacing', min: 12, max: 32, value: a.cardSpacing, suffix: 'px', disabled: ctx.readOnly,
            onlive: (value) => live((appearance) => {
              appearance.cardSpacing = value;
            }),
            oncommit: () => finishEdit(ctx, st),
          }),
        }),
        setting({
          id: i('buttons'), label: 'Button shape', hint: 'Pixel clips the corners. The others round them.',
          control: selectControl({
            id: i('buttons'), value: a.buttonStyle, disabled: ctx.readOnly,
            options: BUTTON_STYLES,
            onchange: (value) => commit((theme) => {
              theme.appearance.buttonStyle = value;
            }),
          }),
        }),
        setting({
          id: i('icons'), label: 'Icon joins', hint: 'Rounded or sharp line ends.',
          control: selectControl({
            id: i('icons'), value: a.iconStyle, disabled: ctx.readOnly,
            options: ICON_STYLES,
            onchange: (value) => commit((theme) => {
              theme.appearance.iconStyle = value;
            }),
          }),
        })),

      h('div', { class: 'studio-divider', role: 'separator' }),

      h('div', { class: 'studio-setting-grid' },
        toggleSetting({
          id: i('glass'), label: 'Glassmorphism', hint: 'Frosted panels over the page background.', checked: a.glassmorphism, disabled: ctx.readOnly,
          onchange: (value) => commit((theme) => {
            theme.appearance.glassmorphism = value;
          }),
        }),
        toggleSetting({
          id: i('gradient'), label: 'Background gradient', hint: 'Blend the two gradient tokens behind the page.', checked: a.bgGradient, disabled: ctx.readOnly,
          onchange: (value) => commit((theme) => {
            theme.appearance.bgGradient = value;
          }),
        }),
        toggleSetting({
          id: i('animated'), label: 'Animated background', hint: 'Slowly pans the gradient. Off for reduced motion.', checked: a.bgAnimated, disabled: ctx.readOnly,
          onchange: (value) => commit((theme) => {
            theme.appearance.bgAnimated = value;
          }),
        }),
        toggleSetting({
          id: i('scrollbar'), label: 'Custom scrollbar', hint: 'Tint the scrollbar with the primary color.', checked: a.customScrollbar, disabled: ctx.readOnly,
          onchange: (value) => commit((theme) => {
            theme.appearance.customScrollbar = value;
          }),
        }),
        setting({
          id: i('blur'), label: 'Blur strength', hint: 'Only used with glassmorphism.',
          disabled: !a.glassmorphism,
          control: rangeControl({
            id: i('blur'), label: 'Blur strength', min: 0, max: 24, value: a.bgBlur, suffix: 'px',
            disabled: ctx.readOnly || !a.glassmorphism,
            onlive: (value) => live((appearance) => {
              appearance.bgBlur = value;
            }),
            oncommit: () => finishEdit(ctx, st),
          }),
        }),
        setting({
          id: i('alpha'), label: 'Panel opacity', hint: 'How solid glass panels look.',
          disabled: !a.glassmorphism,
          control: rangeControl({
            id: i('alpha'), label: 'Panel opacity', min: 0.6, max: 1, step: 0.01, value: a.transparency,
            disabled: ctx.readOnly || !a.glassmorphism,
            onlive: (value) => live((appearance) => {
              appearance.transparency = round(value);
            }),
            oncommit: () => finishEdit(ctx, st),
          }),
        })),
    ],
  });
}

// ---- Theme tab: motion -----------------------------------------------------------------------

function motionSection(ctx, st) {
  const m = st.theme.animations;
  const preset = currentMotionPreset(m);
  const commit = (fn) => commitEdit(ctx, st, fn);
  const demo = h('div', { class: `studio-motion-demo${m.disabled || m.reducedMotion ? ' is-still' : ''}` },
    h('span', { class: 'studio-motion-orb', 'aria-hidden': 'true' }),
    h('span', { class: 'studio-motion-track', 'aria-hidden': 'true' }, h('span', { class: 'studio-motion-bar' })),
    h('button', { type: 'button', class: 'btn btn-secondary btn-small' }, 'Hover me'));

  return card({
    title: 'Motion and animation',
    subtitle: 'The dashboard loads this file, so these switches change what motion.js plays.',
    iconName: 'play',
    body: [
      setting({
        id: 'studio-motion-preset', label: 'Motion preset', hint: 'Start here, then fine-tune below.',
        control: h('div', { class: 'segmented studio-motion-presets' }, MOTION_PRESETS.map(([value, label, hint]) => h('label', { class: 'seg', title: hint },
          h('input', {
            type: 'radio', name: 'studio-motion-preset', value, checked: preset === value, disabled: ctx.readOnly,
            onchange: () => commit((theme) => applyMotionPreset(theme.animations, value)),
          }),
          h('span', null, label)))),
        stacked: true,
      }),
      setting({
        id: 'studio-motion-speed', label: 'Speed multiplier', hint: 'Below 1 is slower, above 1 is quicker.',
        control: rangeControl({
          id: 'studio-motion-speed', label: 'Speed multiplier', min: 0.4, max: 2, step: 0.05, value: m.speed, suffix: 'x',
          disabled: ctx.readOnly || m.disabled || m.reducedMotion,
          onlive: (value) => {
            m.speed = round(value);
            demo.style.setProperty('--studio-motion', String(m.speed));
            markDirty(ctx, st);
          },
          oncommit: () => finishEdit(ctx, st),
        }),
      }),
      demo,
      h('div', { class: 'studio-setting-grid' },
        toggleSetting({
          id: 'studio-m-page', label: 'Page transitions', hint: 'Undo the fade and slide between pages.', checked: m.pageTransitions, disabled: ctx.readOnly || m.disabled || m.reducedMotion,
          onchange: (value) => commit((theme) => {
            theme.animations.pageTransitions = value;
          }),
        }),
        toggleSetting({
          id: 'studio-m-buttons', label: 'Button feedback', hint: 'Press and release movement.', checked: m.buttonAnimations, disabled: ctx.readOnly || m.disabled || m.reducedMotion,
          onchange: (value) => commit((theme) => {
            theme.animations.buttonAnimations = value;
          }),
        }),
        toggleSetting({
          id: 'studio-m-hover', label: 'Hover highlights', hint: 'The travelling highlight in lists.', checked: m.hoverAnimations, disabled: ctx.readOnly || m.disabled || m.reducedMotion,
          onchange: (value) => commit((theme) => {
            theme.animations.hoverAnimations = value;
          }),
        }),
        toggleSetting({
          id: 'studio-m-sidebar', label: 'Sidebar motion', hint: 'Slide the page sidebar and rail.', checked: m.sidebarAnimations, disabled: ctx.readOnly || m.disabled || m.reducedMotion,
          onchange: (value) => commit((theme) => {
            theme.animations.sidebarAnimations = value;
          }),
        }),
        toggleSetting({
          id: 'studio-m-modal', label: 'Dialog motion', hint: 'Save bar, toasts and pickers.', checked: m.modalAnimations, disabled: ctx.readOnly || m.disabled || m.reducedMotion,
          onchange: (value) => commit((theme) => {
            theme.animations.modalAnimations = value;
          }),
        }),
        toggleSetting({
          id: 'studio-m-loading', label: 'Loading motion', hint: 'Spinners and skeletons.', checked: m.loadingAnimations, disabled: ctx.readOnly || m.disabled || m.reducedMotion,
          onchange: (value) => commit((theme) => {
            theme.animations.loadingAnimations = value;
          }),
        }),
        toggleSetting({
          id: 'studio-m-toast', label: 'Toast motion', hint: 'Notifications sliding in.', checked: m.notificationAnimations, disabled: ctx.readOnly || m.disabled || m.reducedMotion,
          onchange: (value) => commit((theme) => {
            theme.animations.notificationAnimations = value;
          }),
        }),
        toggleSetting({
          id: 'studio-m-reduced', label: 'Reduced motion', hint: 'The operating system setting always wins over this.', checked: m.reducedMotion, disabled: ctx.readOnly || m.disabled,
          onchange: (value) => commit((theme) => {
            theme.animations.reducedMotion = value;
            if (value) theme.animations.disabled = false;
          }),
        })),
      alert('info', 'info', 'The visitor\'s operating system can always ask for less motion. This theme respects that first.'),
    ],
  });
}

// ---- Theme tab: custom CSS -------------------------------------------------------------------

function cssWarnings(css) {
  const list = [];
  const text = str(css);
  if (!text.trim()) return list;
  if (/@import/i.test(text)) list.push('@import is removed when the theme is saved. Link a local stylesheet instead.');
  if (/javascript\s*:/i.test(text)) list.push('javascript: URLs are removed.');
  if (/expression\s*\(/i.test(text)) list.push('expression() is removed.');
  if (/<\/style/i.test(text)) list.push('A closing style tag is removed.');
  const external = [...text.matchAll(/url\(\s*['"]?(https?:\/\/[^'")]+)/gi)]
    .map((match) => match[1])
    .filter((url) => !/^https:\/\/cdn\.discordapp\.com\//i.test(url));
  if (external.length) list.push(`External image URLs are dropped (${external[0]}). Use an uploaded /branding/ image or cdn.discordapp.com.`);
  const open = (text.match(/{/g) ?? []).length;
  const close = (text.match(/}/g) ?? []).length;
  if (open !== close) list.push(`Braces do not match: ${open} opening and ${close} closing.`);
  if (text.length > CSS_LIMIT) list.push(`Longer than ${CSS_LIMIT.toLocaleString()} characters, so the end is cut when it saves.`);
  return list;
}

function cssSection(ctx, st) {
  const warningsNode = h('div', { class: 'studio-css-warnings', role: 'status', 'aria-live': 'polite' });
  const paintWarnings = (css) => {
    const list = cssWarnings(css);
    warningsNode.replaceChildren();
    if (!list.length) {
      warningsNode.append(h('p', { class: 'studio-css-ok' }, icon('check', 'icon icon-xs'), h('span', null, 'No problems found. Same-origin URLs only.')));
      return;
    }
    warningsNode.append(alert('warn', 'triangle-alert', h('ul', { class: 'studio-warning-list' }, list.map((line) => h('li', null, line)))));
  };
  paintWarnings(st.theme.appearance.customCss);

  const editor = h('textarea', {
    id: 'studio-custom-css', class: 'input mono studio-css-input', rows: 12, maxlength: CSS_LIMIT,
    spellcheck: 'false', disabled: ctx.readOnly, 'aria-label': 'Custom CSS',
    placeholder: '/* Applies after the theme. Same-origin URLs only. */\n.studio-card { border-color: var(--rind-mid); }',
    oninput: (event) => {
      beginEdit(st);
      st.theme.appearance.customCss = event.target.value;
      paintWarnings(event.target.value);
      markDirty(ctx, st);
    },
    onchange: () => finishEdit(ctx, st),
  }, st.theme.appearance.customCss);

  return card({
    title: 'Safe custom CSS',
    subtitle: 'Checked on save and again on the server. Imports and outside URLs never reach the page.',
    iconName: 'code',
    body: [
      editor,
      warningsNode,
      h('div', { class: 'studio-css-foot' },
        h('p', { class: 'studio-meta' }, `${str(st.theme.appearance.customCss).length.toLocaleString()} of ${CSS_LIMIT.toLocaleString()} characters`),
        button('Clear', {
          kind: 'ghost', small: true, icon: 'x', disabled: ctx.readOnly,
          onclick: () => commitEdit(ctx, st, (theme) => {
            theme.appearance.customCss = '';
          }),
        })),
    ],
  });
}

// ---- Theme tab: live preview -----------------------------------------------------------------

function mockDashboard(theme) {
  const c = theme.colors;
  const a = theme.appearance;
  const radius = `${a.borderRadius}px`;
  const cardStyle = {
    background: c.bgCard,
    border: `${a.borderWidth}px solid ${c.border}`,
    borderRadius: radius,
    padding: '12px',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  };
  const bars = [38, 62, 45, 78, 54, 88, 66];
  return h('div', { class: 'studio-mock', style: { '--mock-radius': radius }, 'aria-hidden': 'true' },
    h('div', { class: 'studio-mock-rail', style: { background: c.bgSidebar } },
      [1, 2, 3].map((n) => h('span', { class: 'studio-mock-rail-dot', style: { background: n === 1 ? c.primary : c.border } }))),
    h('div', { class: 'studio-mock-side', style: { background: c.bgSidebar, borderRight: `${a.borderWidth}px solid ${c.border}` } },
      h('p', { class: 'studio-mock-side-title', style: { color: c.textPrimary } }, 'Melon'),
      h('div', { class: 'studio-mock-side-row is-active', style: { background: c.bgCard, color: c.primary, borderRadius: radius } }, h('span', { style: { background: c.primary } }), 'Overview'),
      [2, 3, 4].map((n) => h('div', { class: 'studio-mock-side-row', style: { color: c.textMuted, borderRadius: radius } },
        h('span', { style: { background: c.textMuted } }), ['Members', 'Moderation', 'Settings'][n - 2]))),
    h('div', { class: 'studio-mock-main', style: { background: c.bgMain } },
      h('div', { class: 'studio-mock-top', style: { background: c.bgHeader, borderBottom: `${a.borderWidth}px solid ${c.border}` } },
        h('span', { class: 'studio-mock-pill', style: { background: c.bgCard, border: `${a.borderWidth}px solid ${c.border}`, borderRadius: radius } })),
      h('div', { class: 'studio-mock-body' },
        h('div', { style: cardStyle },
          h('p', { class: 'studio-mock-label', style: { color: c.textMuted } }, 'Members'),
          h('p', { class: 'studio-mock-value', style: { color: c.textPrimary } }, '2,481'),
          h('span', { class: 'studio-mock-button', style: { background: c.primary, color: contrastInk(c.primary), borderRadius: radius } }, 'Publish')),
        h('div', { style: cardStyle },
          h('p', { class: 'studio-mock-label', style: { color: c.textMuted } }, 'Activity'),
          h('div', { class: 'studio-mock-bars' }, bars.map((value, index) => h('span', {
            style: { height: `${value}%`, background: index % 2 ? c.secondary : c.primary, borderRadius: radius },
          })))),
        h('div', { style: { ...cardStyle, gridColumn: '1 / -1' } },
          h('p', { class: 'studio-mock-label', style: { color: c.textMuted } }, 'Notice'),
          h('p', { class: 'studio-mock-text', style: { color: c.textPrimary } }, 'The dashboard preview uses the draft tokens.'),
          h('div', { class: 'studio-mock-tags' },
            h('span', { class: 'studio-mock-tag', style: { background: c.success, color: contrastInk(c.success) } }, 'Saved'),
            h('span', { class: 'studio-mock-tag', style: { background: c.warning, color: contrastInk(c.warning) } }, 'Review'),
            h('span', { class: 'studio-mock-tag', style: { background: c.error, color: contrastInk(c.error) } }, 'Failed'))))),
    h('p', { class: 'visually-hidden' }, 'Dashboard preview'));
}

function previewSection(ctx, st) {
  const primary = st.theme.colors.primary;
  return card({
    title: 'Live preview',
    subtitle: 'The dashboard mock and a Discord message, side by side, using the current draft.',
    iconName: 'eye',
    body: h('div', { class: 'studio-preview' },
      h('div', { class: 'studio-preview-pane' },
        h('p', { class: 'studio-mini-title' }, 'Dashboard'),
        mockDashboard(st.theme)),
      h('div', { class: 'studio-preview-pane' },
        h('p', { class: 'studio-mini-title' }, 'Discord embed'),
        discord(message({
          author: { name: ctx.me?.bot?.name ?? 'Melon', avatar: ctx.me?.bot?.avatarUrl ?? '/melon.svg', bot: true },
          where: { icon: 'hash', text: ctx.data?.guild?.name ? 'announcements' : 'preview' },
          content: 'A small sample of the messages this bot sends.',
          embeds: [{
            color: primary,
            title: 'Your server, your look',
            text: 'Theme tokens are shared by the dashboard and by embeds such as this one.',
            fields: [
              { name: 'Primary', value: asHex(primary), inline: true },
              { name: 'Mode', value: st.theme.mode === 'light' ? 'Light' : 'Dark', inline: true },
              { name: 'Radius', value: `${st.theme.appearance.borderRadius}px`, inline: true },
            ],
            footer: `${ctx.me?.bot?.name ?? 'Melon'} · theme preview`,
          }],
        }))),
    ),
  });
}

// ---- Theme tab -------------------------------------------------------------------------------

function themeTab(ctx, st) {
  if (st.loading && !st.loaded) {
    return h('div', { class: 'studio-panel' },
      h('p', { class: 'studio-loading' }, icon('loader-circle', 'icon spin'), h('span', null, 'Loading the theme workspace…')));
  }
  return h('div', { class: 'studio-panel', id: 'studio-panel-theme', role: 'tabpanel', 'aria-labelledby': 'studio-tab-theme' }, [
    st.offline && alert('warn', 'triangle-alert',
      'The customization service is not answering, so this draft stays in your browser. Nothing is lost, and Publish will retry.',
      st.loadError ? ` (${st.loadError})` : ''),
    presetSection(ctx, st),
    tokenSection(ctx, st),
    appearanceSection(ctx, st),
    motionSection(ctx, st),
    cssSection(ctx, st),
    previewSection(ctx, st),
  ]);
}

// ---- Branding tab ----------------------------------------------------------------------------

const ASSET_SLOTS = [
  ['logo', 'logoUrl', 'Logo', 'The rail and the sign-in panel. PNG, JPEG, WebP or ICO, up to 2 MB.'],
  ['favicon', 'faviconUrl', 'Favicon', 'The browser tab icon. A small square PNG or ICO works best.'],
  ['login-logo', 'loginLogoUrl', 'Sign-in logo', 'Shown above the sign-in form and on the loading screen.'],
  ['login-bg', 'loginBgUrl', 'Sign-in background', 'A still image behind the sign-in panel.'],
  ['og-image', 'ogImageUrl', 'Open Graph image', 'Shown when a dashboard link is shared. 1200 x 630 works well.'],
];

function brandingValue(st, key, fallback = '') {
  const value = st.branding?.[key];
  return value === undefined || value === null ? fallback : value;
}

function setBranding(ctx, st, key, value) {
  if (!st.branding) st.branding = {};
  st.branding[key] = value;
  st.brandingDirty = true;
  paintBrandingSave(st);
}

function paintBrandingSave(st) {
  const buttonNode = document.getElementById('studio-branding-save');
  if (buttonNode) buttonNode.disabled = !st.brandingDirty || st.brandingBusy;
  const status = document.getElementById('studio-branding-status');
  if (status) {
    status.textContent = st.brandingBusy ? 'Saving…' : st.brandingDirty ? 'Unsaved branding changes' : 'Branding is saved';
    status.className = `studio-status is-${st.brandingBusy ? 'busy' : st.brandingDirty ? 'warn' : 'ok'}`;
  }
}

function brandingField(ctx, st, { key, label, hint, max, placeholder, multiline, rows = 3, stacked = true, type = 'text', mono }) {
  const id = `studio-branding-${key}`;
  const value = brandingValue(st, key);
  const control = multiline
    ? textArea({
      id, value, placeholder, rows, maxlength: max, mono, disabled: ctx.readOnly,
      oninput: (next) => setBranding(ctx, st, key, next),
    })
    : textInput({
      id, value, placeholder, maxlength: max, type, mono, disabled: ctx.readOnly,
      oninput: (next) => setBranding(ctx, st, key, next),
    });
  return setting({ id, label, hint, control, stacked });
}

function footerLinksEditor(ctx, st) {
  const links = Array.isArray(st.branding?.footerLinks) ? st.branding.footerLinks : [];
  const list = h('div', { class: 'studio-link-list' });

  const paint = () => {
    const current = Array.isArray(st.branding?.footerLinks) ? st.branding.footerLinks : [];
    list.replaceChildren();
    if (!current.length) {
      list.append(h('p', { class: 'studio-meta' }, 'No footer links yet.'));
      return;
    }
    current.forEach((link, index) => {
      list.append(h('div', { class: 'studio-link-row' },
        h('input', {
          class: 'input', value: str(link.label), placeholder: 'Label', maxlength: 40, 'aria-label': `Footer link ${index + 1} label`,
          disabled: ctx.readOnly,
          oninput: (event) => {
            link.label = event.target.value;
            setBranding(ctx, st, 'footerLinks', current);
          },
        }),
        h('input', {
          class: 'input mono', value: str(link.url), placeholder: 'https://example.com', spellcheck: 'false', autocomplete: 'off',
          'aria-label': `Footer link ${index + 1} address`, disabled: ctx.readOnly,
          oninput: (event) => {
            link.url = event.target.value;
            setBranding(ctx, st, 'footerLinks', current);
          },
        }),
        button(null, {
          kind: 'ghost', small: true, icon: 'trash-2', aria: `Remove footer link ${index + 1}`, title: 'Remove link',
          disabled: ctx.readOnly,
          onclick: () => {
            current.splice(index, 1);
            setBranding(ctx, st, 'footerLinks', current);
            paint();
          },
        })));
    });
  };
  paint();

  return setting({
    id: 'studio-branding-footer-links', label: 'Footer links', hint: 'Up to six https:// links in the page footer.',
    stacked: true,
    control: [
      list,
      button('Add link', {
        kind: 'ghost', small: true, icon: 'plus',
        disabled: ctx.readOnly || (Array.isArray(st.branding?.footerLinks) ? st.branding.footerLinks.length : 0) >= 6,
        onclick: () => {
          const current = Array.isArray(st.branding?.footerLinks) ? st.branding.footerLinks : [];
          current.push({ label: '', url: 'https://' });
          setBranding(ctx, st, 'footerLinks', current);
          paint();
        },
      }),
    ],
  });
}

function assetCard(ctx, st, [slot, key, label, hint]) {
  const url = str(brandingValue(st, key));
  const id = `studio-asset-${slot}`;
  const busy = st.assetBusy === slot;
  const preview = url
    ? h('img', { class: 'studio-asset-image', src: url, alt: '', loading: 'lazy' })
    : h('div', { class: 'studio-asset-empty' }, icon('image', 'icon'), h('span', null, 'No image'));

  const input = h('input', {
    type: 'file', id, class: 'visually-hidden', accept: 'image/png,image/jpeg,image/webp,image/x-icon',
    disabled: ctx.readOnly || busy,
    onchange: async (event) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      if (file.size > 2 * 1024 * 1024) {
        ctx.toast('That image is larger than 2 MB. Use a smaller file.', 'error');
        return;
      }
      let dataUrl;
      try {
        dataUrl = await readFileAsDataUrl(file);
      } catch {
        ctx.toast('That file could not be read. Try another image.', 'error');
        return;
      }
      st.assetBusy = slot;
      ctx.refresh();
      try {
        const payload = await send(ctx, [
          ['POST', `/studio/branding/asset/${slot}`, { dataUrl, filename: file.name }],
          ['PUT', `/studio/branding/asset/${slot}`, { dataUrl, filename: file.name }],
        ]);
        const nextUrl = str(payload?.url) || str(payload?.asset?.url);
        if (nextUrl) {
          st.branding = { ...objectOf(st.branding), [key]: nextUrl };
          st.brandingDirty = true;
        }
        ctx.toast(`${label} uploaded. Save branding to use it.`, 'success');
      } catch (error) {
        if (error.status !== 401) ctx.toast(error.message, 'error');
      } finally {
        st.assetBusy = '';
        ctx.refresh();
      }
    },
  });

  return h('div', { class: 'studio-asset' },
    h('div', { class: 'studio-asset-frame' }, preview, busy && h('span', { class: 'studio-asset-busy' }, icon('loader-circle', 'icon spin'))),
    h('div', { class: 'studio-asset-text' },
      h('p', { class: 'studio-asset-name' }, label),
      h('p', { class: 'studio-meta' }, hint),
      h('div', { class: 'studio-asset-actions' },
        h('label', { class: 'btn btn-secondary btn-small', for: id }, icon('upload', 'icon icon-xs'), h('span', null, busy ? 'Uploading…' : url ? 'Replace' : 'Upload')),
        input,
        url && button(null, {
          kind: 'ghost', small: true, icon: 'trash-2', aria: `Remove ${label}`, title: 'Remove image',
          disabled: ctx.readOnly || busy,
          onclick: () => removeAsset(ctx, st, slot, key, label),
        }))));
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(str(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'));
    reader.readAsDataURL(file);
  });
}

async function removeAsset(ctx, st, slot, key, label) {
  if (!window.confirm(`Remove the uploaded ${label.toLowerCase()}?`)) return;
  st.assetBusy = slot;
  ctx.refresh();
  try {
    await send(ctx, [['DELETE', `/studio/branding/asset/${slot}`], ['POST', `/studio/branding/asset/${slot}/remove`, {}]]);
    st.branding = { ...objectOf(st.branding), [key]: '' };
    st.brandingDirty = true;
    ctx.toast(`${label} removed. Save branding to apply it.`, 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.assetBusy = '';
    ctx.refresh();
  }
}

const BRANDING_KEYS = [
  'dashboardName',
  'siteTitle',
  'siteDescription',
  'logoUrl',
  'faviconUrl',
  'loginLogoUrl',
  'loginBgUrl',
  'loginWelcome',
  'loadingText',
  'loadingStyle',
  'footerText',
  'footerLinks',
  'supportUrl',
  'docsUrl',
  'contactInfo',
  'errorPageTitle',
  'errorPageMessage',
  'maintenanceTitle',
  'maintenanceMessage',
  'themeColor',
  'ogTitle',
  'ogDescription',
  'ogImageUrl',
];

// Sends only the settings the branding schema accepts, with footer links and the theme color
// cleaned the same way the server checks them.
function brandingBody(st) {
  const source = objectOf(st.branding);
  const body = {};
  for (const key of BRANDING_KEYS) {
    if (source[key] === undefined || source[key] === null) continue;
    body[key] = source[key];
  }
  if (Array.isArray(body.footerLinks)) {
    body.footerLinks = body.footerLinks
      .map((link) => ({ label: str(link?.label).trim(), url: str(link?.url).trim() }))
      .filter((link) => link.label && /^https:\/\/[^\s<>"'`\\]+$/i.test(link.url));
  }
  if (body.themeColor !== undefined) {
    const color = str(body.themeColor).trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(color)) delete body.themeColor;
    else body.themeColor = color;
  }
  return body;
}

async function saveBranding(ctx, st) {
  if (st.brandingBusy) return;
  st.brandingBusy = true;
  paintBrandingSave(st);
  try {
    const body = brandingBody(st);
    const payload = await send(ctx, [
      ['PUT', '/studio/branding', body],
      ['PATCH', '/studio/branding', body],
      ['POST', '/studio/branding', body],
    ]);
    const next = payload?.branding ?? payload?.config;
    if (next && typeof next === 'object') st.branding = { ...objectOf(st.branding), ...objectOf(next) };
    st.brandingDirty = false;
    ctx.toast('Branding saved. Reload the dashboard to see the new name and images.', 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.brandingBusy = false;
    paintBrandingSave(st);
    ctx.refresh();
  }
}

function identitySection(ctx, st) {
  return card({
    title: 'Dashboard identity',
    subtitle: 'Names, copy and metadata. The license notice always stays.',
    iconName: 'tag',
    actions: [
      h('p', { id: 'studio-branding-status', class: `studio-status is-${st.brandingDirty ? 'warn' : 'ok'}` },
        st.brandingBusy ? 'Saving…' : st.brandingDirty ? 'Unsaved branding changes' : 'Branding is saved'),
      button('Save branding', { id: 'studio-branding-save', kind: 'primary', small: true, icon: 'check', disabled: !st.brandingDirty || st.brandingBusy, onclick: () => saveBranding(ctx, st) }),
    ],
    body: [
      h('div', { class: 'studio-setting-grid' },
        brandingField(ctx, st, { key: 'dashboardName', label: 'Dashboard name', hint: 'Shown in the sidebar and on the sign-in panel. Up to 60 characters.', max: 60, placeholder: 'Melon Dashboard' }),
        brandingField(ctx, st, { key: 'siteTitle', label: 'Page title', hint: 'The browser tab title. Empty uses the dashboard name.', max: 80, placeholder: 'Melon Dashboard' }),
        brandingField(ctx, st, { key: 'siteDescription', label: 'Description', hint: 'Used for the meta description and link previews.', max: 300, multiline: true, rows: 2 }),
        brandingField(ctx, st, { key: 'footerText', label: 'Footer text', hint: 'A short line in the page footer.', max: 200 }),
        brandingField(ctx, st, { key: 'supportUrl', label: 'Support link', hint: 'An https:// support page.', max: 500, placeholder: 'https://example.com/support', mono: true }),
        brandingField(ctx, st, { key: 'docsUrl', label: 'Documentation link', hint: 'An https:// docs page.', max: 500, placeholder: 'https://example.com/docs', mono: true }),
        brandingField(ctx, st, { key: 'contactInfo', label: 'Contact line', hint: 'For example an email address or a Discord invite.', max: 200 }),
        brandingField(ctx, st, { key: 'loginWelcome', label: 'Sign-in welcome', hint: 'A sentence above the sign-in button.', max: 200 }),
        brandingField(ctx, st, { key: 'themeColor', label: 'Browser theme color', hint: 'Hex color for the browser address bar.', max: 7, placeholder: '#070a08', mono: true })),
      footerLinksEditor(ctx, st),

      h('h3', { class: 'studio-subhead' }, 'Loading screen'),
      h('div', { class: 'studio-setting-grid' },
        brandingField(ctx, st, { key: 'loadingText', label: 'Loading text', hint: 'Matches the loading skeleton.', max: 80, placeholder: 'Loading…' }),
        setting({
          id: 'studio-branding-loading-style', label: 'Loading style', hint: 'How the first paint waits.',
          control: selectControl({
            id: 'studio-branding-loading-style', value: brandingValue(st, 'loadingStyle', 'skeleton'), options: LOADING_STYLES, disabled: ctx.readOnly,
            onchange: (value) => setBranding(ctx, st, 'loadingStyle', value),
          }),
        })),

      h('h3', { class: 'studio-subhead' }, 'Error and maintenance pages'),
      h('div', { class: 'studio-setting-grid' },
        brandingField(ctx, st, { key: 'errorPageTitle', label: 'Error title', hint: 'Shown when a page fails.', max: 80, placeholder: 'Something went wrong' }),
        brandingField(ctx, st, { key: 'errorPageMessage', label: 'Error message', hint: 'Plain words, no stack traces.', max: 500, multiline: true, rows: 2 }),
        brandingField(ctx, st, { key: 'maintenanceTitle', label: 'Maintenance title', hint: 'Shown while the dashboard is closed.', max: 80, placeholder: 'Back soon' }),
        brandingField(ctx, st, { key: 'maintenanceMessage', label: 'Maintenance message', hint: 'Tell people when to come back.', max: 1000, multiline: true, rows: 3 })),

      h('h3', { class: 'studio-subhead' }, 'Open Graph metadata'),
      h('div', { class: 'studio-setting-grid' },
        brandingField(ctx, st, { key: 'ogTitle', label: 'OG title', hint: 'Empty uses the page title.', max: 80 }),
        brandingField(ctx, st, { key: 'ogDescription', label: 'OG description', hint: 'Empty uses the description.', max: 300, multiline: true, rows: 2 }),
        brandingField(ctx, st, { key: 'ogImageUrl', label: 'OG image URL', hint: 'An uploaded /branding/ image or a Discord CDN link.', max: 500, mono: true })),
    ],
  });
}

function assetsSection(ctx, st) {
  return card({
    title: 'Images',
    subtitle: 'Read in the browser, checked by the server and served from this site. Only PNG, JPEG, WebP and ICO.',
    iconName: 'image',
    body: [
      h('div', { class: 'studio-asset-grid' }, ASSET_SLOTS.map((slot) => assetCard(ctx, st, slot))),
      h('p', { class: 'studio-meta' }, 'SVG files are refused on purpose: they can carry script. Max 2 MB and 4096 x 4096 pixels.'),
    ],
  });
}

function botActivities(st) {
  const presence = objectOf(st.bot?.presence);
  return Array.isArray(presence.activities) ? presence.activities : [];
}

function botSection(ctx, st) {
  if (!st.botLoaded) {
    return card({
      title: 'Discord bot branding',
      subtitle: 'The bot name, avatar, description and rotating status.',
      iconName: 'bot',
      body: h('p', { class: 'studio-loading' }, icon('loader-circle', 'icon spin'), h('span', null, 'Loading bot branding…')),
    });
  }
  const presence = objectOf(st.bot?.presence);
  const activities = botActivities(st);
  const status = presence.status ?? 'online';
  const first = activities[0];
  const previewText = first ? `${first.type === 'Custom' ? '' : `${first.type} `}${first.text}` : 'No activity set';

  const list = h('div', { class: 'studio-activity-list' },
    activities.length === 0 && h('p', { class: 'studio-meta' }, 'No activities yet. Add one to show a status.'),
    activities.map((activity, index) => h('div', { class: 'studio-activity-row' },
      selectControl({
        id: `studio-activity-type-${index}`, value: activity.type ?? 'Playing', options: ACTIVITY_TYPES.map((type) => [type, type]),
        ariaLabel: `Activity ${index + 1} type`, disabled: ctx.readOnly,
        onchange: (value) => {
          activity.type = value;
          setBot(ctx, st);
        },
      }),
      h('input', {
        class: 'input', value: str(activity.text), maxlength: 128, placeholder: 'Playing with 2,481 members',
        'aria-label': `Activity ${index + 1} text`, disabled: ctx.readOnly,
        oninput: (event) => {
          activity.text = event.target.value;
          setBot(ctx, st);
        },
      }),
      button(null, {
        kind: 'ghost', small: true, icon: 'trash-2', aria: `Remove activity ${index + 1}`, disabled: ctx.readOnly,
        onclick: () => {
          activities.splice(index, 1);
          setBot(ctx, st);
          ctx.refresh();
        },
      }))));

  return card({
    title: 'Discord bot branding',
    subtitle: 'What the bot calls itself and what it is doing. Username and avatar changes are rate limited by Discord.',
    iconName: 'bot',
    actions: button('Save bot branding', {
      id: 'studio-bot-save', kind: 'primary', small: true, icon: 'check', disabled: ctx.readOnly || st.botBusy,
      onclick: () => saveBot(ctx, st),
    }),
    body: [
      h('div', { class: 'studio-setting-grid' },
        brandingBotField(ctx, st, 'username', 'Bot username', '2-32 letters, numbers, dots or underscores. Discord allows two changes an hour.', 32),
        brandingBotField(ctx, st, 'description', 'Bot description', 'Up to 400 characters, shown in the bot profile.', 400, { multiline: true, rows: 3 })),
      h('div', { class: 'studio-setting-grid' },
        setting({
          id: 'studio-bot-status', label: 'Presence status', hint: 'The colored dot next to the bot name.',
          control: selectControl({
            id: 'studio-bot-status', value: status, options: PRESENCE_STATUSES, disabled: ctx.readOnly,
            onchange: (value) => {
              if (!st.bot.presence) st.bot.presence = {};
              st.bot.presence.status = value;
              setBot(ctx, st);
              ctx.refresh();
            },
          }),
        }),
        toggleSetting({
          id: 'studio-bot-rotate', label: 'Rotate activities', hint: 'Cycle through the list every interval.', checked: Boolean(presence.rotate), disabled: ctx.readOnly,
          onchange: (value) => {
            if (!st.bot.presence) st.bot.presence = {};
            st.bot.presence.rotate = value;
            setBot(ctx, st);
            ctx.refresh();
          },
        }),
        setting({
          id: 'studio-bot-interval', label: 'Rotation interval', hint: '30 to 3600 seconds.',
          control: h('div', { class: 'studio-inline' },
            h('input', {
              id: 'studio-bot-interval', class: 'input input-number mono', type: 'number', min: 30, max: 3600, step: 1,
              value: String(num(presence.intervalSec) ?? 120), disabled: ctx.readOnly,
              oninput: (event) => {
                if (!st.bot.presence) st.bot.presence = {};
                st.bot.presence.intervalSec = clamp(Number(event.target.value) || 120, 30, 3600);
                setBot(ctx, st);
              },
            }),
            h('span', { class: 'studio-unit' }, 'seconds')),
        })),

      setting({
        id: 'studio-activity-add', label: 'Activities', hint: 'Up to ten. {servers}, {members} and {version} are filled in live.',
        stacked: true,
        control: [
          list,
          h('div', { class: 'studio-inline' },
            button('Add activity', {
              kind: 'ghost', small: true, icon: 'plus', disabled: ctx.readOnly || activities.length >= 10,
              onclick: () => {
                activities.push({ type: 'Playing', text: '' });
                setBot(ctx, st);
                ctx.refresh();
              },
            }),
            h('span', { class: 'studio-meta' }, `${activities.length} of 10`)),
        ],
      }),

      h('div', { class: 'studio-presence' },
        h('div', { class: 'studio-presence-card' },
          h('span', { class: `studio-presence-dot is-${status}`, 'aria-hidden': 'true' }),
          h('img', { class: 'studio-presence-avatar', src: ctx.me?.bot?.avatarUrl ?? '/melon.svg', alt: '' }),
          h('div', { class: 'studio-presence-text' },
            h('p', { class: 'studio-presence-name' }, str(st.bot?.username) || ctx.me?.bot?.name || 'Melon'),
            h('p', { class: 'studio-presence-activity' }, previewText)),
          h('span', { class: 'badge badge-success' }, 'BOT'))),
    ],
  });
}

function brandingBotField(ctx, st, key, label, hint, max, { multiline = false, rows = 2 } = {}) {
  const id = `studio-bot-${key}`;
  const value = str(st.bot?.[key]);
  const control = multiline
    ? textArea({ id, value, maxlength: max, rows, disabled: ctx.readOnly, oninput: (next) => {
      st.bot[key] = next;
      setBot(ctx, st);
    } })
    : textInput({ id, value, maxlength: max, disabled: ctx.readOnly, oninput: (next) => {
      st.bot[key] = next;
      setBot(ctx, st);
    } });
  return setting({ id, label, hint, control, stacked: true });
}

function setBot(ctx, st) {
  st.botDirty = true;
  const save = document.getElementById('studio-bot-save');
  if (save) save.disabled = false;
  paintBotPreview(st);
}

function paintBotPreview(st) {
  const activities = botActivities(st);
  const node = document.querySelector('.studio-presence-activity');
  if (!node) return;
  const first = activities[0];
  node.textContent = first ? `${first.type === 'Custom' ? '' : `${first.type} `}${str(first.text)}` : 'No activity set';
}

async function saveBot(ctx, st) {
  if (st.botBusy) return;
  st.botBusy = true;
  try {
    const body = {
      username: str(st.bot?.username),
      description: str(st.bot?.description),
      presence: {
        status: st.bot?.presence?.status ?? 'online',
        rotate: Boolean(st.bot?.presence?.rotate),
        intervalSec: clamp(num(st.bot?.presence?.intervalSec) ?? 120, 30, 3600),
        activities: botActivities(st).filter((activity) => str(activity.text).trim()).slice(0, 10),
      },
    };
    const payload = await send(ctx, [
      ['PUT', '/studio/branding/bot', body],
      ['POST', '/studio/branding/bot', body],
    ]);
    const next = payload?.bot ?? payload?.branding;
    if (next && objectOf(next).presence) st.bot = { ...st.bot, ...objectOf(next) };
    st.botDirty = false;
    ctx.toast('Bot branding saved. Discord applies the status right away.', 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.botBusy = false;
    ctx.refresh();
  }
}

// ---- Domain and diagnostics ------------------------------------------------------------------

function proxySnippet(proxy, port) {
  const target = `http://127.0.0.1:${port || 3000}`;
  if (proxy === 'nginx') {
    return `server {\n  listen 443 ssl http2;\n  server_name dashboard.example.com;\n\n  location / {\n    proxy_pass ${target};\n    proxy_set_header Host $host;\n    proxy_set_header X-Forwarded-Proto $scheme;\n    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n  }\n}`;
  }
  if (proxy === 'caddy') {
    return `dashboard.example.com {\n  reverse_proxy ${target} {\n    header_up X-Forwarded-Proto {scheme}\n    header_up X-Forwarded-For {remote_host}\n  }\n}`;
  }
  if (proxy === 'cloudflare') {
    return `# Cloudflare Tunnel\ncloudflared tunnel --no-autoupdate run\n\n# Public hostname > Service\n${target}`;
  }
  if (proxy === 'traefik') {
    return `http:\n  routers:\n    dashboard:\n      rule: Host(\`dashboard.example.com\`)\n      service: dashboard\n      tls: {}\n  services:\n    dashboard:\n      loadBalancer:\n        servers:\n          - url: ${target}`;
  }
  return '';
}

function domainSection(ctx, st) {
  if (!st.domainLoaded) {
    return card({
      title: 'Custom domain and reverse proxy',
      subtitle: 'The public address, the proxy in front and the diagnostics that keep sign-in working.',
      iconName: 'shield-check',
      body: h('p', { class: 'studio-loading' }, icon('loader-circle', 'icon spin'), h('span', null, 'Loading domain settings…')),
    });
  }
  const domain = objectOf(st.domain);
  const proxy = str(domain.reverseProxy) || 'none';
  const port = num(st.diagnostic?.dashboardPort) ?? 3000;
  const snippet = proxySnippet(proxy, port);

  return card({
    title: 'Custom domain and reverse proxy',
    subtitle: 'Only what the bot can see is checked here. DNS and certificates have to be confirmed from outside.',
    iconName: 'shield-check',
    actions: button('Save domain', {
      id: 'studio-domain-save', kind: 'primary', small: true, icon: 'check', disabled: ctx.readOnly || st.domainBusy,
      onclick: () => saveDomain(ctx, st),
    }),
    body: [
      h('div', { class: 'studio-setting-grid' },
        setting({
          id: 'studio-domain-url', label: 'Public address', hint: 'The address people open, like https://dashboard.example.com.',
          stacked: true,
          control: textInput({
            id: 'studio-domain-url', value: str(domain.publicUrl), placeholder: 'https://dashboard.example.com', maxlength: 500, mono: true,
            disabled: ctx.readOnly,
            oninput: (value) => {
              st.domain.publicUrl = value;
              markDomainDirty(st);
            },
          }),
        }),
        setting({
          id: 'studio-domain-proxy', label: 'Reverse proxy', hint: 'What sits in front of the dashboard.',
          control: selectControl({
            id: 'studio-domain-proxy', value: proxy, options: PROXIES, disabled: ctx.readOnly,
            onchange: (value) => {
              st.domain.reverseProxy = value;
              markDomainDirty(st);
              ctx.refresh();
            },
          }),
        }),
        setting({
          id: 'studio-domain-hops', label: 'Trust proxy hops', hint: '1 for one proxy in front, 0 with none.',
          control: h('div', { class: 'studio-inline' },
            h('input', {
              id: 'studio-domain-hops', class: 'input input-number mono', type: 'number', min: 0, max: 5, step: 1,
              value: String(num(domain.trustProxyHops) ?? 0), disabled: ctx.readOnly,
              oninput: (event) => {
                st.domain.trustProxyHops = clamp(Number(event.target.value) || 0, 0, 5);
                markDomainDirty(st);
              },
            }),
            h('span', { class: 'studio-unit' }, 'hops')),
        }),
        setting({
          id: 'studio-domain-note', label: 'Note to yourself', hint: 'Kept with the settings, never shown to visitors.',
          stacked: true,
          control: textArea({
            id: 'studio-domain-note', value: str(domain.customDomainNote), rows: 2, maxlength: 500, disabled: ctx.readOnly,
            oninput: (value) => {
              st.domain.customDomainNote = value;
              markDomainDirty(st);
            },
          }),
        })),

      h('div', { class: 'studio-action-row' },
        button(st.diagnosing ? 'Checking…' : 'Run diagnostics', {
          kind: 'secondary', icon: st.diagnosing ? 'loader-circle' : 'activity', disabled: st.diagnosing,
          onclick: () => diagnose(ctx, st),
        }),
        button('Copy OAuth redirect', {
          kind: 'ghost', icon: 'copy', small: true, disabled: !str(st.diagnostic?.redirectUri),
          onclick: () => copyText(ctx, str(st.diagnostic?.redirectUri)),
        })),

      st.diagnoseError && alert('warn', 'triangle-alert', st.diagnoseError),
      st.diagnostic ? diagnosticPanel(ctx, st) : h('p', { class: 'studio-meta' }, 'Run the check to see the OAuth redirect address and the problems the bot can spot.'),

      snippet && h('div', { class: 'studio-snippet-block' },
        h('div', { class: 'studio-snippet-head' },
          h('p', { class: 'studio-mini-title' }, `${PROXY_LABELS[proxy] ?? 'Proxy'} example`),
          button(null, { kind: 'ghost', small: true, icon: 'copy', aria: 'Copy the proxy example', title: 'Copy', onclick: () => copyText(ctx, snippet) })),
        h('pre', { class: 'studio-snippet' }, snippet)),
    ],
  });
}

function markDomainDirty(st) {
  st.domainDirty = true;
  const save = document.getElementById('studio-domain-save');
  if (save) save.disabled = false;
}

async function saveDomain(ctx, st) {
  if (st.domainBusy) return;
  st.domainBusy = true;
  try {
    const body = {
      publicUrl: str(st.domain?.publicUrl),
      reverseProxy: str(st.domain?.reverseProxy) || 'none',
      trustProxyHops: clamp(num(st.domain?.trustProxyHops) ?? 0, 0, 5),
      customDomainNote: str(st.domain?.customDomainNote),
    };
    const payload = await send(ctx, [
      ['PUT', '/studio/domain', body],
      ['POST', '/studio/domain', body],
    ]);
    const next = objectOf(payload?.domain ?? payload);
    st.domain = {
      publicUrl: next.publicUrl === undefined ? body.publicUrl : str(next.publicUrl),
      reverseProxy: str(next.reverseProxy) || body.reverseProxy,
      trustProxyHops: num(next.trustProxyHops) ?? body.trustProxyHops,
      customDomainNote: next.customDomainNote === undefined ? body.customDomainNote : str(next.customDomainNote),
    };
    st.domainDirty = false;
    ctx.toast('Domain settings saved. Restart the bot if DASHBOARD_URL changed.', 'success');
  } catch (error) {
    if (error.status !== 401) ctx.toast(error.message, 'error');
  } finally {
    st.domainBusy = false;
    ctx.refresh();
  }
}

async function diagnose(ctx, st) {
  if (st.diagnosing) return;
  st.diagnosing = true;
  st.diagnoseError = null;
  ctx.refresh();
  try {
    const payload = await send(ctx, [
      ['POST', '/studio/domain/diagnose', {}],
      ['POST', '/studio/domain/check', {}],
    ]);
    st.diagnostic = objectOf(payload?.diagnostic ?? payload);
  } catch (error) {
    if (error.status !== 401) st.diagnoseError = error.message;
  } finally {
    st.diagnosing = false;
    ctx.refresh();
  }
}

function diagnosticPanel(ctx, st) {
  const report = objectOf(st.diagnostic);
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  const steps = Array.isArray(report.externalStepsRequired) ? report.externalStepsRequired : [];
  const limitations = Array.isArray(report.limitations) ? report.limitations : [];
  return h('div', { class: 'studio-diagnostics' },
    h('div', { class: 'studio-diagnostic-head' },
      h('span', { class: `studio-diagnostic-state ${report.ok ? 'is-ok' : 'is-warn'}` },
        icon(report.ok ? 'shield-check' : 'shield-alert', 'icon'), h('span', null, report.ok ? 'No problems the bot can see' : 'Needs a look')),
      report.redirectUri && h('p', { class: 'studio-meta mono' }, `Redirect: ${str(report.redirectUri)}`)),
    checks.length > 0 && h('ul', { class: 'studio-diagnostic-list' },
      checks.map((check) => h('li', { class: `studio-diagnostic-item ${check.ok ? 'is-ok' : 'is-warn'}` },
        icon(check.ok ? 'check' : 'triangle-alert', 'icon icon-xs'),
        h('div', null,
          h('p', { class: 'studio-diagnostic-label' }, str(check.label) || str(check.id)),
          h('p', { class: 'studio-meta' }, str(check.detail)))))),
    warnings.length > 0 && alert('warn', 'triangle-alert', h('ul', { class: 'studio-warning-list' }, warnings.map((line) => h('li', null, str(line))))),
    steps.length > 0 && h('div', { class: 'studio-diagnostic-steps' },
      h('p', { class: 'studio-mini-title' }, 'Do these outside the bot'),
      h('ol', { class: 'studio-steps' }, steps.map((step) => h('li', null, str(step))))),
    limitations.length > 0 && h('p', { class: 'studio-meta' }, limitations.map(str).join(' ')),
    h('div', { class: 'studio-kv' },
      kvRow('Effective address', str(report.effectiveUrl) || 'Not set', { mono: true }),
      kvRow('Dashboard port', str(report.dashboardPort) || '—'),
      kvRow('HTTPS', report.httpsAddress ? 'Yes' : 'No'),
      kvRow('Reverse proxy', PROXY_LABELS[str(report.reverseProxy)] ?? (str(report.reverseProxy) || 'None')),
      kvRow('Trusted hops', str(report.trustProxyHops) || '0'),
      kvRow('Restart needed', report.restartRequired ? 'Yes' : 'No')));
}

async function copyText(ctx, text) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    ctx.toast('Copied.', 'success');
  } catch {
    ctx.toast('Your browser did not allow copying. Select the text and copy it by hand.', 'error');
  }
}

// ---- Branding tab ----------------------------------------------------------------------------

function brandingTab(ctx, st) {
  if (!st.brandingLoaded || !st.botLoaded || !st.domainLoaded) {
    if (!st.brandingLoading) loadBranding(ctx, st);
    loadBotBranding(ctx, st);
    loadDomain(ctx, st);
  }
  if (!st.brandingLoaded) {
    return h('div', { class: 'studio-panel', id: 'studio-panel-branding', role: 'tabpanel', 'aria-labelledby': 'studio-tab-branding' },
      h('p', { class: 'studio-loading' }, icon('loader-circle', 'icon spin'), h('span', null, 'Loading branding…')));
  }
  return h('div', { class: 'studio-panel', id: 'studio-panel-branding', role: 'tabpanel', 'aria-labelledby': 'studio-tab-branding' }, [
    st.brandingError && alert('warn', 'triangle-alert', `Branding could not be loaded: ${st.brandingError}. The defaults are shown.`),
    alert('info', 'lock', 'Branding is global. Saving it changes this dashboard for everyone, and only the bot owner or a manager can do it.'),
    identitySection(ctx, st),
    assetsSection(ctx, st),
    botSection(ctx, st),
    domainSection(ctx, st),
  ]);
}

// ---- Export and import -----------------------------------------------------------------------

function openExport(ctx, st) {
  st.exportDialog = true;
  st.exportText = '';
  st.exportError = null;
  ctx.refresh();
  loadExport(ctx, st);
}

async function loadExport(ctx, st) {
  if (st.exportLoading) return;
  st.exportLoading = true;
  st.exportError = null;
  ctx.refresh();
  try {
    if (st.exportFormat === 'json') {
      const payload = await loadJson(ctx, [`/studio/export?${scopeQuery(st, { format: 'json' })}`]);
      st.exportText = typeof payload === 'string' ? payload : JSON.stringify(payload?.theme ?? payload?.export ?? st.theme, null, 2);
    } else {
      const response = await ctx.fetch(`/studio/export?${scopeQuery(st, { format: 'yaml' })}`);
      st.exportText = typeof response === 'string' ? response : str(response?.text ?? response?.yaml ?? '');
      if (!st.exportText) throw new Error('The server returned an empty YAML export.');
    }
  } catch (error) {
    if (error.status === 401) return;
    if (st.exportFormat === 'yaml') {
      st.exportError = 'YAML export needs the customization service. Switch to JSON to export this browser draft.';
    } else {
      st.exportText = JSON.stringify(st.theme, null, 2);
      st.exportError = 'The export endpoint did not answer, so this is the draft held in your browser.';
    }
  } finally {
    st.exportLoading = false;
    ctx.refresh();
  }
}

function exportDialog(ctx, st) {
  const close = () => {
    st.exportDialog = false;
    ctx.refresh();
  };
  const area = h('textarea', {
    class: 'input mono studio-export-text', rows: 16, readonly: true, spellcheck: 'false',
    'aria-label': 'Exported customization',
  }, st.exportLoading ? 'Loading…' : st.exportText);

  const dialog = h('dialog', { class: 'studio-dialog', 'aria-label': 'Export the customization',
    onclose: () => {
      if (st.exportDialog) {
        st.exportDialog = false;
        ctx.refresh();
      }
    } },
  h('div', { class: 'studio-dialog-shell' },
    h('header', { class: 'studio-dialog-head' },
      h('span', { class: 'studio-card-icon' }, icon('download')),
      h('div', { class: 'studio-card-text' },
        h('h2', { class: 'studio-card-title' }, 'Export'),
        h('p', { class: 'studio-card-sub' }, 'JSON always works in the browser. YAML is generated by the server.')),
      button(null, { kind: 'ghost', icon: 'x', aria: 'Close export', onclick: () => dialog.close() })),
    h('div', { class: 'studio-dialog-body' },
      h('div', { class: 'segmented' },
        ['json', 'yaml'].map((format) => h('label', { class: 'seg' },
          h('input', {
            type: 'radio', name: 'studio-export-format', value: format, checked: st.exportFormat === format,
            onchange: () => {
              st.exportFormat = format;
              loadExport(ctx, st);
            },
          }),
          h('span', null, format.toUpperCase())))),
      st.exportError && alert('warn', 'triangle-alert', st.exportError),
      area,
      h('p', { class: 'studio-meta' }, `${str(st.exportText).length.toLocaleString()} characters`)),
    h('footer', { class: 'studio-dialog-foot' },
      button('Close', { kind: 'ghost', onclick: () => dialog.close() }),
      button('Copy', { kind: 'ghost', icon: 'copy', disabled: !st.exportText, onclick: () => copyText(ctx, st.exportText) }),
      button('Download', {
        kind: 'primary', icon: 'download', disabled: !st.exportText,
        onclick: () => {
          const name = `melon-theme.${st.exportFormat === 'yaml' ? 'yaml' : 'json'}`;
          downloadText(name, st.exportText, st.exportFormat === 'yaml' ? 'application/yaml' : 'application/json');
          ctx.toast('Download started.', 'success');
        },
      }))));

  queueMicrotask(() => {
    if (dialog.isConnected && !dialog.open) dialog.showModal();
  });
  return dialog;
}

function downloadText(name, text, mime) {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = h('a', { href: url, download: name });
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function openImport(ctx, st) {
  st.importDialog = true;
  st.importText = '';
  st.importError = null;
  ctx.refresh();
}

function importDialog(ctx, st) {
  const close = () => {
    st.importDialog = false;
    ctx.refresh();
  };
  const fileInput = h('input', {
    type: 'file', id: 'studio-import-file', class: 'visually-hidden', accept: '.json,.yaml,.yml,application/json,text/yaml',
    onchange: async (event) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      try {
        st.importText = await file.text();
        st.importError = null;
        ctx.refresh();
        ctx.toast(`${file.name} loaded. Review it, then import.`, 'success');
      } catch {
        ctx.toast('That file could not be read.', 'error');
      }
    },
  });
  const area = h('textarea', {
    id: 'studio-import-text', class: 'input mono studio-export-text', rows: 14, spellcheck: 'false',
    'aria-label': 'Customization to import', placeholder: '{ "colors": { "primary": "#8fd14f" } }',
    oninput: (event) => {
      st.importText = event.target.value;
    },
  }, st.importText);

  const dialog = h('dialog', { class: 'studio-dialog', 'aria-label': 'Import a customization',
    onclose: () => {
      if (st.importDialog) {
        st.importDialog = false;
        ctx.refresh();
      }
    } },
  h('div', { class: 'studio-dialog-shell' },
    h('header', { class: 'studio-dialog-head' },
      h('span', { class: 'studio-card-icon' }, icon('upload')),
      h('div', { class: 'studio-card-text' },
        h('h2', { class: 'studio-card-title' }, 'Import'),
        h('p', { class: 'studio-card-sub' }, 'Paste JSON or YAML, or choose a file. It becomes the draft, so you can review it first.')),
      button(null, { kind: 'ghost', icon: 'x', aria: 'Close import', onclick: () => dialog.close() })),
    h('div', { class: 'studio-dialog-body' },
      h('div', { class: 'studio-action-row' },
        h('label', { class: 'btn btn-secondary btn-small', for: 'studio-import-file' }, icon('file-text', 'icon icon-xs'), h('span', null, 'Choose a file')),
        fileInput,
        h('div', { class: 'segmented' },
          [['auto', 'Auto'], ['json', 'JSON'], ['yaml', 'YAML']].map(([value, label]) => h('label', { class: 'seg' },
            h('input', {
              type: 'radio', name: 'studio-import-format', value, checked: st.importFormat === value,
              onchange: () => {
                st.importFormat = value;
                ctx.refresh();
              },
            }),
            h('span', null, label))))),
      st.importError && alert('error', 'triangle-alert', st.importError),
      area),
    h('footer', { class: 'studio-dialog-foot' },
      h('p', { class: 'studio-card-sub' }, 'Importing replaces the draft for this scope. Publish to make it live.'),
      button('Cancel', { kind: 'ghost', onclick: () => dialog.close() }),
      button(st.importBusy ? 'Importing…' : 'Import', {
        kind: 'primary', icon: 'upload', disabled: st.importBusy,
        onclick: () => importTheme(ctx, st, dialog),
      }))));

  queueMicrotask(() => {
    if (dialog.isConnected && !dialog.open) dialog.showModal();
  });
  return dialog;
}

async function importTheme(ctx, st, dialog) {
  const text = str(st.importText).trim();
  if (!text) {
    st.importError = 'Paste a customization first, or choose a file.';
    ctx.refresh();
    return;
  }
  let parsed = null;
  let format = st.importFormat;
  if (format === 'auto') format = text.startsWith('{') ? 'json' : 'yaml';
  if (format === 'json') {
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      st.importError = `That is not valid JSON: ${error.message}`;
      ctx.refresh();
      return;
    }
  }
  st.importBusy = true;
  st.importError = null;
  ctx.refresh();
  try {
    const payload = await send(ctx, [
      ['POST', '/studio/import', scopeBody(st, { format, text, data: parsed ?? undefined })],
      ['POST', '/studio/import', { namespace: NAMESPACE, scope: st.scope, scopeId: st.scopeId ?? null, format, text }],
    ]);
    const imported = Array.isArray(payload?.imported) ? payload.imported.join(', ') : '';
    st.theme = parsed && parsed.colors ? readTheme(parsed) : st.theme;
    st.importDialog = false;
    if (dialog?.open) dialog.close();
    st.importText = '';
    ctx.toast(imported ? `Imported: ${imported}.` : 'Customization imported as the draft. Publish to go live.', 'success');
    st.loaded = false;
    loadWorkspace(ctx, st);
  } catch (error) {
    if (error.status !== 401) st.importError = error.message;
  } finally {
    st.importBusy = false;
    ctx.refresh();
  }
}

// ---- Tabs ------------------------------------------------------------------------------------

const TABS = [
  ['theme', 'Theme editor', 'palette'],
  ['branding', 'White-label branding', 'tag'],
];

function tabBar(ctx, st) {
  const bar = h('div', { class: 'tabs studio-tabs', role: 'tablist', 'aria-label': 'Customization sections' },
    TABS.map(([key, label, iconName]) => h('button', {
      type: 'button', role: 'tab', class: 'tab studio-tab', id: `studio-tab-${key}`,
      'aria-selected': String(st.tab === key), 'aria-controls': `studio-panel-${key}`,
      tabindex: st.tab === key ? '0' : '-1',
      onclick: () => {
        st.tab = key;
        ctx.refresh({ focus: `studio-tab-${key}` });
      },
      onkeydown: (event) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const keys = TABS.map(([value]) => value);
        const next = keys[(keys.indexOf(st.tab) + step + keys.length) % keys.length];
        st.tab = next;
        ctx.refresh({ focus: `studio-tab-${next}` });
      },
    },
    h('span', { class: 'studio-tab-icon' }, icon(iconName, 'icon icon-xs')),
    h('span', null, label))));
  return bar;
}

// ---- Page ------------------------------------------------------------------------------------

export const customizationStudioPage = {
  key: 'studio',
  module: null,
  label: 'Customization Studio',
  icon: 'palette',
  group: 'Customize',
  intro: 'One workspace for the theme, the motion, the white-label branding and the public address. Edit a draft, preview it without saving, then publish.',

  render(ctx) {
    const st = (ctx.ui.customizationStudio ??= initialState(ctx));
    if (!st.loaded && !st.loading && !st.error) loadWorkspace(ctx, st);
    if (!st.presetsLoaded && !st.presetsLoading && !st.presetsError) loadThemes(ctx, st);
    if (st.tab === 'branding') {
      if (!st.brandingLoaded && !st.brandingLoading && !st.brandingError) loadBranding(ctx, st);
      if (!st.botLoaded && !st.botLoading && !st.botError) loadBotBranding(ctx, st);
      if (!st.domainLoaded && !st.domainLoading && !st.domainError) loadDomain(ctx, st);
    }

    const root = h('div', { class: 'studio', id: 'customization-studio' },
      workspaceBar(ctx, st),
      tabBar(ctx, st),
      st.tab === 'theme' ? themeTab(ctx, st) : brandingTab(ctx, st),
      st.historyOpen && historyDialog(ctx, st),
      st.exportDialog && exportDialog(ctx, st),
      st.importDialog && importDialog(ctx, st),
      st.presetsDialog && presetDialog(ctx, st));

    watchUnmount(root, st);
    if (!calm()) {
      queueMicrotask(() => enter([...root.querySelectorAll('.studio-card')].slice(0, 6)));
    }
    return root;
  },
};

// The status dot and the preview toggle both reflect state the page owns; keeping this small
// observer means a slider drag can repaint the bar without a full refresh.
export function refreshStudioStatus(st) {
  paintBar(st);
  const toggle = document.getElementById('studio-preview-live');
  if (toggle) toggle.checked = Boolean(st.preview);
  reveal(document.getElementById('studio-draft-status'), true);
}
