// Theme engine: 15 built-in presets, validation, CSS compilation, and JSON/YAML transfer.
// A theme is plain data. compileThemeCss turns it into the same-origin stylesheet the dashboard
// serves at /theme.css, so the Content Security Policy still holds: no @import, no scripts and
// no outside URLs apart from images from Discord's CDN.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CSS_LIMIT, sanitizeCss } from './dashboard/branding.js';
import { parseYaml, stringifyYaml } from './embed-yaml.js';

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));

// ---- Limits and choices ---------------------------------------------------------------------

export const COLOR_KEYS = Object.freeze([
  'primary',
  'secondary',
  'bgMain',
  'bgSidebar',
  'bgHeader',
  'bgCard',
  'bgModal',
  'buttonBg',
  'buttonText',
  'textPrimary',
  'textMuted',
  'border',
  'inputBg',
  'hoverBg',
  'notifyBg',
  'success',
  'warning',
  'error',
  'info',
  'chartPrimary',
  'chartSecondary',
  'gradientFrom',
  'gradientTo',
]);

export const FONT_FAMILIES = Object.freeze(['space-grotesk', 'system', 'inter', 'mono', 'serif', 'melon-pixel']);
export const SHADOW_LEVELS = Object.freeze(['none', 'soft', 'medium', 'strong']);
export const DENSITIES = Object.freeze(['compact', 'comfortable', 'spacious']);
export const ICON_STYLES = Object.freeze(['outline', 'rounded', 'sharp']);
export const BUTTON_STYLES = Object.freeze(['pixel', 'rounded', 'pill', 'flat']);

export const FONT_STACKS = Object.freeze({
  'space-grotesk': "'Space Grotesk', system-ui, -apple-system, 'Segoe UI', sans-serif",
  system: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  inter: "'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  mono: "'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
  serif: "Georgia, 'Iowan Old Style', 'Times New Roman', ui-serif, serif",
  'melon-pixel': "'Melon Craft', 'Space Grotesk', system-ui, sans-serif",
});

const SHADOWS = Object.freeze({
  none: 'none',
  soft: '0 16px 40px rgba(0, 0, 0, 0.45), 0 2px 6px rgba(0, 0, 0, 0.3)',
  medium: '0 18px 44px rgba(0, 0, 0, 0.52), 0 3px 8px rgba(0, 0, 0, 0.34)',
  strong: '0 24px 60px rgba(0, 0, 0, 0.6), 0 4px 12px rgba(0, 0, 0, 0.4)',
});

const DENSITY_SPACE = Object.freeze({ compact: 0.82, comfortable: 1, spacious: 1.24 });

const RANGES = Object.freeze({
  fontSize: [13, 18],
  fontWeight: [400, 600],
  borderRadius: [0, 20],
  borderWidth: [1, 3],
  bgBlur: [0, 24],
  transparency: [0.6, 1],
  cardSpacing: [12, 32],
  sidebarWidth: [220, 320],
  speed: [0.4, 2],
});

// #rrggbb or #rgb, and rgba() with numeric channels. Anything else is refused.
const HEX_COLOR = /^#(?:[0-9a-f]{6}|[0-9a-f]{3})$/i;
const RGB_COLOR = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(0|1|0?\.\d+)\s*)?\)$/i;
const SAFE_BG_URL =
  /^(?:https:\/\/cdn\.discordapp\.com\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]+|\/assets\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]+)$/;

// ---- Errors ---------------------------------------------------------------------------------

export class ThemeError extends Error {
  constructor(message, field = '', value = undefined) {
    super(message);
    this.name = 'ThemeError';
    this.field = field;
    this.value = value;
    this.errors = [{ field, message }];
  }
}

class Problems {
  constructor() {
    this.list = [];
  }

  add(field, message, value) {
    this.list.push({ field, message, value });
  }

  throwIfAny() {
    if (!this.list.length) return;
    const first = this.list[0];
    const extra = this.list.length > 1 ? ` (and ${this.list.length - 1} more)` : '';
    const error = new ThemeError(`${first.message}${extra}`, first.field, first.value);
    error.errors = this.list;
    throw error;
  }
}

// ---- Color helpers --------------------------------------------------------------------------

export function hexToRgb(hex) {
  const match = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(String(hex ?? '').trim());
  if (!match) return null;
  let body = match[1];
  if (body.length === 3) body = body.split('').map((part) => part + part).join('');
  return {
    r: Number.parseInt(body.slice(0, 2), 16),
    g: Number.parseInt(body.slice(2, 4), 16),
    b: Number.parseInt(body.slice(4, 6), 16),
  };
}

export function rgbToHex(r, g, b) {
  const channel = (value) => Math.max(0, Math.min(255, Math.round(Number(value) || 0))).toString(16).padStart(2, '0');
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

export function normalizeColor(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (HEX_COLOR.test(text)) {
    const rgb = hexToRgb(text);
    return rgb ? rgbToHex(rgb.r, rgb.g, rgb.b) : null;
  }
  const match = RGB_COLOR.exec(text);
  if (!match) return null;
  const channels = [match[1], match[2], match[3]].map((part) => Number(part));
  if (channels.some((part) => part > 255)) return null;
  const alpha = match[4] === undefined ? 1 : Number(match[4]);
  return `rgba(${channels[0]}, ${channels[1]}, ${channels[2]}, ${Number(alpha.toFixed(2))})`;
}

export function isColor(value) {
  return normalizeColor(value) !== null;
}

function rgbOf(color) {
  const rgb = hexToRgb(color);
  if (rgb) return rgb;
  const match = RGB_COLOR.exec(String(color ?? ''));
  if (match) return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]) };
  return { r: 0, g: 0, b: 0 };
}

function toCss(rgb, alpha = 1) {
  const value = Math.max(0, Math.min(1, alpha));
  if (value >= 1) return rgbToHex(rgb.r, rgb.g, rgb.b);
  return `rgba(${Math.round(rgb.r)}, ${Math.round(rgb.g)}, ${Math.round(rgb.b)}, ${Number(value.toFixed(3))})`;
}

function mix(from, to, amount) {
  const a = rgbOf(from);
  const b = rgbOf(to);
  const t = Math.max(0, Math.min(1, amount));
  return toCss({
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  });
}

const lighten = (color, amount) => mix(color, '#ffffff', amount);
const alpha = (color, amount) => toCss(rgbOf(color), amount);

function luminance(color) {
  const { r, g, b } = rgbOf(color);
  const channel = (value) => {
    const part = value / 255;
    return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

// Ink sits on the primary color: dark lettering on bright rinds, white on deep ones.
function contrastInk(color) {
  return luminance(color) > 0.24 ? '#0a0d0b' : '#f7faf8';
}

// ---- Preset definitions ---------------------------------------------------------------------

const BASE_APPEARANCE = Object.freeze({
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
});

const BASE_ANIMATIONS = Object.freeze({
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
});

const PRESETS = [
  {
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
    appearance: { ...BASE_APPEARANCE },
    animations: { ...BASE_ANIMATIONS },
  },
  {
    id: 'amoled',
    name: 'AMOLED Black',
    description: 'Pure black canvas for OLED screens, with a crisp mint accent.',
    mode: 'dark',
    colors: {
      primary: '#2ee6a6',
      secondary: '#38bdf8',
      bgMain: '#000000',
      bgSidebar: '#000000',
      bgHeader: '#000000',
      bgCard: '#0a0a0a',
      bgModal: '#101010',
      buttonBg: '#101010',
      buttonText: '#f4f7f5',
      textPrimary: '#f4f7f5',
      textMuted: '#8b9490',
      border: '#1e1e1e',
      inputBg: '#050505',
      hoverBg: '#171717',
      notifyBg: '#101010',
      success: '#2ee6a6',
      warning: '#ffc53d',
      error: '#ff4d6d',
      info: '#38bdf8',
      chartPrimary: '#2ee6a6',
      chartSecondary: '#38bdf8',
      gradientFrom: '#002018',
      gradientTo: '#000000',
    },
    appearance: {
      ...BASE_APPEARANCE,
      borderRadius: 6,
      shadowIntensity: 'none',
      buttonStyle: 'rounded',
      sidebarWidth: 252,
    },
    animations: { ...BASE_ANIMATIONS, speed: 0.95 },
  },
  {
    id: 'minimal-dark',
    name: 'Minimal Dark',
    description: 'Quiet zinc charcoal, silver accent, no decoration.',
    mode: 'dark',
    colors: {
      primary: '#d4d4d8',
      secondary: '#a1a1aa',
      bgMain: '#0f0f10',
      bgSidebar: '#0b0b0c',
      bgHeader: '#0f0f10',
      bgCard: '#17171a',
      bgModal: '#1c1c20',
      buttonBg: '#1f1f23',
      buttonText: '#f2f2f3',
      textPrimary: '#f2f2f3',
      textMuted: '#a1a1aa',
      border: '#2a2a2e',
      inputBg: '#0b0b0c',
      hoverBg: '#232327',
      notifyBg: '#1c1c20',
      success: '#6ee7b7',
      warning: '#fbbf24',
      error: '#f87171',
      info: '#93c5fd',
      chartPrimary: '#d4d4d8',
      chartSecondary: '#a1a1aa',
      gradientFrom: '#26262b',
      gradientTo: '#0b0b0c',
    },
    appearance: {
      ...BASE_APPEARANCE,
      fontFamily: 'inter',
      borderRadius: 8,
      buttonStyle: 'rounded',
      sidebarWidth: 248,
    },
    animations: { ...BASE_ANIMATIONS, speed: 0.95 },
  },
  {
    id: 'minimal-light',
    name: 'Minimal Light',
    description: 'Clean white pages with dark ink and soft grey rules.',
    mode: 'light',
    colors: {
      primary: '#111827',
      secondary: '#4b5563',
      bgMain: '#ffffff',
      bgSidebar: '#f6f7f9',
      bgHeader: '#ffffff',
      bgCard: '#ffffff',
      bgModal: '#ffffff',
      buttonBg: '#111827',
      buttonText: '#ffffff',
      textPrimary: '#18181b',
      textMuted: '#6b7280',
      border: '#e5e7eb',
      inputBg: '#ffffff',
      hoverBg: '#f3f4f6',
      notifyBg: '#ffffff',
      success: '#15803d',
      warning: '#b45309',
      error: '#b91c1c',
      info: '#1d4ed8',
      chartPrimary: '#111827',
      chartSecondary: '#6b7280',
      gradientFrom: '#f3f4f6',
      gradientTo: '#ffffff',
    },
    appearance: {
      ...BASE_APPEARANCE,
      fontFamily: 'inter',
      borderRadius: 10,
      buttonStyle: 'rounded',
      sidebarWidth: 248,
    },
    animations: { ...BASE_ANIMATIONS, speed: 0.9 },
  },
  {
    id: 'midnight-blue',
    name: 'Midnight Blue',
    description: 'Deep navy panels lit by electric cyan.',
    mode: 'dark',
    colors: {
      primary: '#22d3ee',
      secondary: '#6366f1',
      bgMain: '#070c1a',
      bgSidebar: '#050914',
      bgHeader: '#070c1a',
      bgCard: '#0c1226',
      bgModal: '#101832',
      buttonBg: '#101832',
      buttonText: '#e8f3ff',
      textPrimary: '#e6eefb',
      textMuted: '#8ea2c0',
      border: '#1a2440',
      inputBg: '#050914',
      hoverBg: '#141d3a',
      notifyBg: '#101832',
      success: '#34d399',
      warning: '#fbbf24',
      error: '#fb7185',
      info: '#22d3ee',
      chartPrimary: '#22d3ee',
      chartSecondary: '#6366f1',
      gradientFrom: '#123a63',
      gradientTo: '#050914',
    },
    appearance: {
      ...BASE_APPEARANCE,
      fontFamily: 'inter',
      borderRadius: 12,
      shadowIntensity: 'medium',
      buttonStyle: 'rounded',
      cardSpacing: 24,
    },
    animations: { ...BASE_ANIMATIONS },
  },
  {
    id: 'crimson-red',
    name: 'Crimson Red',
    description: 'Obsidian black cut with a hot crimson edge.',
    mode: 'dark',
    colors: {
      primary: '#ef2b4e',
      secondary: '#ff8fa3',
      bgMain: '#0d0608',
      bgSidebar: '#080405',
      bgHeader: '#0d0608',
      bgCard: '#160a0e',
      bgModal: '#1c0d12',
      buttonBg: '#1c0d12',
      buttonText: '#fbe9ec',
      textPrimary: '#f7e9ec',
      textMuted: '#a88b92',
      border: '#3a1a22',
      inputBg: '#080405',
      hoverBg: '#2a1017',
      notifyBg: '#1c0d12',
      success: '#4ade80',
      warning: '#f5b544',
      error: '#ff4d6d',
      info: '#7dd3fc',
      chartPrimary: '#ef2b4e',
      chartSecondary: '#ff8fa3',
      gradientFrom: '#3d0a15',
      gradientTo: '#080405',
    },
    appearance: {
      ...BASE_APPEARANCE,
      borderRadius: 6,
      shadowIntensity: 'medium',
      buttonStyle: 'rounded',
      iconStyle: 'sharp',
    },
    animations: { ...BASE_ANIMATIONS },
  },
  {
    id: 'emerald-green',
    name: 'Emerald Green',
    description: 'Deep forest floor with a polished emerald accent.',
    mode: 'dark',
    colors: {
      primary: '#10b981',
      secondary: '#6ee7b7',
      bgMain: '#04120d',
      bgSidebar: '#030c09',
      bgHeader: '#04120d',
      bgCard: '#071a13',
      bgModal: '#0a241a',
      buttonBg: '#0a241a',
      buttonText: '#e9f9f1',
      textPrimary: '#e6f5ee',
      textMuted: '#86a79a',
      border: '#14342a',
      inputBg: '#030c09',
      hoverBg: '#0e2c20',
      notifyBg: '#0a241a',
      success: '#10b981',
      warning: '#f2c14e',
      error: '#f87171',
      info: '#5eead4',
      chartPrimary: '#10b981',
      chartSecondary: '#6ee7b7',
      gradientFrom: '#0c3b2a',
      gradientTo: '#030c09',
    },
    appearance: {
      ...BASE_APPEARANCE,
      borderRadius: 10,
      buttonStyle: 'rounded',
    },
    animations: { ...BASE_ANIMATIONS },
  },
  {
    id: 'ocean-blue',
    name: 'Ocean Blue',
    description: 'Abyssal teal water with bright aqua highlights.',
    mode: 'dark',
    colors: {
      primary: '#2dd4bf',
      secondary: '#38bdf8',
      bgMain: '#04131a',
      bgSidebar: '#030d12',
      bgHeader: '#04131a',
      bgCard: '#071b23',
      bgModal: '#0a2530',
      buttonBg: '#0a2530',
      buttonText: '#e6fbfa',
      textPrimary: '#e3f6f8',
      textMuted: '#82a3ad',
      border: '#12323d',
      inputBg: '#030d12',
      hoverBg: '#0d2a35',
      notifyBg: '#0a2530',
      success: '#34d399',
      warning: '#fbbf24',
      error: '#fb7185',
      info: '#2dd4bf',
      chartPrimary: '#2dd4bf',
      chartSecondary: '#38bdf8',
      gradientFrom: '#0b3f50',
      gradientTo: '#030d12',
    },
    appearance: {
      ...BASE_APPEARANCE,
      fontFamily: 'system',
      borderRadius: 14,
      buttonStyle: 'pill',
      iconStyle: 'rounded',
    },
    animations: { ...BASE_ANIMATIONS },
  },
  {
    id: 'purple-nebula',
    name: 'Purple Nebula',
    description: 'Cosmic indigo dust with a violet glow between the stars.',
    mode: 'dark',
    colors: {
      primary: '#a855f7',
      secondary: '#6366f1',
      bgMain: '#0b0718',
      bgSidebar: '#070411',
      bgHeader: '#0b0718',
      bgCard: '#130d26',
      bgModal: '#1a1233',
      buttonBg: '#1a1233',
      buttonText: '#f3ecff',
      textPrimary: '#eae2ff',
      textMuted: '#9b8cc4',
      border: '#2a1f4a',
      inputBg: '#070411',
      hoverBg: '#211741',
      notifyBg: '#1a1233',
      success: '#4ade80',
      warning: '#fbbf24',
      error: '#fb7185',
      info: '#22d3ee',
      chartPrimary: '#a855f7',
      chartSecondary: '#6366f1',
      gradientFrom: '#3b1d6e',
      gradientTo: '#070411',
    },
    appearance: {
      ...BASE_APPEARANCE,
      borderRadius: 12,
      shadowIntensity: 'strong',
      buttonStyle: 'rounded',
      bgGradient: true,
      bgAnimated: true,
      cardSpacing: 24,
    },
    animations: { ...BASE_ANIMATIONS, speed: 1.1 },
  },
  {
    id: 'liquid-glass',
    name: 'Liquid Glass',
    description: 'Frosted translucent panels floating over a cool, deep haze.',
    mode: 'dark',
    colors: {
      primary: '#7dd3fc',
      secondary: '#c4b5fd',
      bgMain: '#0a1018',
      bgSidebar: '#070b11',
      bgHeader: '#0a1018',
      bgCard: '#121a25',
      bgModal: '#16202e',
      buttonBg: '#16202e',
      buttonText: '#eaf2fb',
      textPrimary: '#e8eef7',
      textMuted: '#93a3b8',
      border: 'rgba(255, 255, 255, 0.14)',
      inputBg: 'rgba(255, 255, 255, 0.06)',
      hoverBg: 'rgba(255, 255, 255, 0.1)',
      notifyBg: '#16202e',
      success: '#4ade80',
      warning: '#fbbf24',
      error: '#fb7185',
      info: '#7dd3fc',
      chartPrimary: '#7dd3fc',
      chartSecondary: '#c4b5fd',
      gradientFrom: '#1b2b4a',
      gradientTo: '#0a1018',
    },
    appearance: {
      ...BASE_APPEARANCE,
      fontFamily: 'inter',
      borderRadius: 16,
      glassmorphism: true,
      bgBlur: 18,
      transparency: 0.72,
      bgGradient: true,
      bgAnimated: true,
      buttonStyle: 'pill',
      iconStyle: 'rounded',
      cardSpacing: 22,
    },
    animations: { ...BASE_ANIMATIONS, speed: 1.1 },
  },
  {
    id: 'cyberpunk',
    name: 'Cyberpunk',
    description: 'Neon magenta and acid yellow on a dark synth grid.',
    mode: 'dark',
    colors: {
      primary: '#ff2bd1',
      secondary: '#f9f002',
      bgMain: '#0a0016',
      bgSidebar: '#060010',
      bgHeader: '#0a0016',
      bgCard: '#12002a',
      bgModal: '#180038',
      buttonBg: '#180038',
      buttonText: '#ffe9fb',
      textPrimary: '#f5e9ff',
      textMuted: '#a08bc0',
      border: '#33104f',
      inputBg: '#060010',
      hoverBg: '#22004a',
      notifyBg: '#180038',
      success: '#39ff88',
      warning: '#f9f002',
      error: '#ff3860',
      info: '#00e5ff',
      chartPrimary: '#ff2bd1',
      chartSecondary: '#f9f002',
      gradientFrom: '#3a0060',
      gradientTo: '#060010',
    },
    appearance: {
      ...BASE_APPEARANCE,
      fontFamily: 'mono',
      fontSize: 14,
      borderRadius: 0,
      shadowIntensity: 'strong',
      buttonStyle: 'flat',
      iconStyle: 'sharp',
    },
    animations: { ...BASE_ANIMATIONS, speed: 1.2 },
  },
  {
    id: 'discord-classic',
    name: 'Discord Classic',
    description: 'The familiar blurple and charcoal of the Discord client.',
    mode: 'dark',
    colors: {
      primary: '#5865f2',
      secondary: '#eb459e',
      bgMain: '#313338',
      bgSidebar: '#2b2d31',
      bgHeader: '#232428',
      bgCard: '#2b2d31',
      bgModal: '#313338',
      buttonBg: '#5865f2',
      buttonText: '#ffffff',
      textPrimary: '#dbdee1',
      textMuted: '#949ba4',
      border: '#3f4147',
      inputBg: '#1e1f22',
      hoverBg: '#35373c',
      notifyBg: '#2b2d31',
      success: '#23a559',
      warning: '#f0b232',
      error: '#f23f43',
      info: '#00a8fc',
      chartPrimary: '#5865f2',
      chartSecondary: '#eb459e',
      gradientFrom: '#4e5058',
      gradientTo: '#2b2d31',
    },
    appearance: {
      ...BASE_APPEARANCE,
      fontFamily: 'system',
      borderRadius: 4,
      buttonStyle: 'rounded',
      iconStyle: 'rounded',
      sidebarWidth: 240,
      cardSpacing: 18,
    },
    animations: { ...BASE_ANIMATIONS },
  },
  {
    id: 'slate-gray',
    name: 'Slate Gray',
    description: 'Cool slate neutrals with a calm sky blue accent.',
    mode: 'dark',
    colors: {
      primary: '#38bdf8',
      secondary: '#818cf8',
      bgMain: '#0f1520',
      bgSidebar: '#0a0f17',
      bgHeader: '#0f1520',
      bgCard: '#161d2b',
      bgModal: '#1b2333',
      buttonBg: '#1b2333',
      buttonText: '#e8eef8',
      textPrimary: '#e6ebf3',
      textMuted: '#94a3b8',
      border: '#26303f',
      inputBg: '#0a0f17',
      hoverBg: '#202a3a',
      notifyBg: '#1b2333',
      success: '#34d399',
      warning: '#fbbf24',
      error: '#f87171',
      info: '#38bdf8',
      chartPrimary: '#38bdf8',
      chartSecondary: '#818cf8',
      gradientFrom: '#1e3a5f',
      gradientTo: '#0a0f17',
    },
    appearance: {
      ...BASE_APPEARANCE,
      fontFamily: 'system',
      borderRadius: 8,
      buttonStyle: 'rounded',
    },
    animations: { ...BASE_ANIMATIONS },
  },
  {
    id: 'sunset-gradient',
    name: 'Sunset Gradient',
    description: 'Warm twilight, amber to coral, drifting across the page.',
    mode: 'dark',
    colors: {
      primary: '#fb923c',
      secondary: '#f43f5e',
      bgMain: '#14090f',
      bgSidebar: '#0f060b',
      bgHeader: '#14090f',
      bgCard: '#1e0d15',
      bgModal: '#26111c',
      buttonBg: '#26111c',
      buttonText: '#fdeee8',
      textPrimary: '#fbeae6',
      textMuted: '#b08f92',
      border: '#3d1c26',
      inputBg: '#0f060b',
      hoverBg: '#331420',
      notifyBg: '#26111c',
      success: '#4ade80',
      warning: '#fbbf24',
      error: '#fb7185',
      info: '#7dd3fc',
      chartPrimary: '#fb923c',
      chartSecondary: '#f43f5e',
      gradientFrom: '#9a3412',
      gradientTo: '#4c0519',
    },
    appearance: {
      ...BASE_APPEARANCE,
      borderRadius: 10,
      buttonStyle: 'pill',
      bgGradient: true,
      bgAnimated: true,
      cardSpacing: 24,
    },
    animations: { ...BASE_ANIMATIONS, speed: 1.15 },
  },
  {
    id: 'monochrome',
    name: 'Monochrome',
    description: 'High-contrast black, white and silver. No colour, no shadows.',
    mode: 'dark',
    colors: {
      primary: '#f5f5f5',
      secondary: '#a3a3a3',
      bgMain: '#0a0a0a',
      bgSidebar: '#050505',
      bgHeader: '#0a0a0a',
      bgCard: '#141414',
      bgModal: '#1a1a1a',
      buttonBg: '#1f1f1f',
      buttonText: '#fafafa',
      textPrimary: '#fafafa',
      textMuted: '#8f8f8f',
      border: '#2b2b2b',
      inputBg: '#050505',
      hoverBg: '#262626',
      notifyBg: '#1a1a1a',
      success: '#d9d9d9',
      warning: '#bdbdbd',
      error: '#ff5c5c',
      info: '#cfcfcf',
      chartPrimary: '#f5f5f5',
      chartSecondary: '#a3a3a3',
      gradientFrom: '#262626',
      gradientTo: '#050505',
    },
    appearance: {
      ...BASE_APPEARANCE,
      borderRadius: 0,
      shadowIntensity: 'none',
      buttonStyle: 'flat',
      iconStyle: 'sharp',
    },
    animations: { ...BASE_ANIMATIONS, speed: 0.9 },
  },
];

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

export const DEFAULT_THEME_ID = 'default';

let DEFAULT_PRESET = PRESETS[0];

const clone = (value) => structuredClone(value);

// ---- Validation -----------------------------------------------------------------------------

function normalizeId(value) {
  const text = typeof value === 'string' ? value.toLowerCase().trim() : '';
  return text.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

function cleanLabel(value, fallback, max) {
  if (typeof value !== 'string') return fallback;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!text) return fallback;
  return text.slice(0, max);
}

function readNumber(value, fallback, path, min, max, problems, options = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = typeof value === 'number' ? value : Number(String(value).trim());
  const name = path.split('.').pop();
  if (!Number.isFinite(number)) {
    problems.add(path, `"${name}" must be a number.`, value);
    return fallback;
  }
  if (number < min || number > max) {
    problems.add(path, `"${name}" must be between ${min} and ${max}.`, value);
    return fallback;
  }
  if (options.snap) return Math.round(number / options.snap) * options.snap;
  return options.integer ? Math.round(number) : number;
}

function readBoolean(value, fallback, path, problems) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') {
    problems.add(path, `"${path.split('.').pop()}" must be true or false.`, value);
    return fallback;
  }
  return value;
}

function readEnum(value, fallback, allowed, path, problems) {
  if (value === undefined || value === null) return fallback;
  const text = String(value).toLowerCase().trim();
  if (!allowed.includes(text)) {
    problems.add(path, `"${path.split('.').pop()}" must be one of: ${allowed.join(', ')}.`, value);
    return fallback;
  }
  return text;
}

function readColor(value, fallback, path, problems) {
  if (value === undefined || value === null) return fallback;
  const color = normalizeColor(value);
  if (!color) {
    problems.add(path, `"${path.split('.').pop()}" must be a hex color like #8fd14f or an rgba() value.`, value);
    return fallback;
  }
  return color;
}

function readBackgroundImage(value, fallback, problems) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    problems.add('appearance.bgImage', '"bgImage" must be a URL.', value);
    return fallback;
  }
  const url = value.trim();
  if (!url) return '';
  if (url.includes('..') || !SAFE_BG_URL.test(url)) {
    problems.add(
      'appearance.bgImage',
      '"bgImage" must be an https://cdn.discordapp.com/ image or a local /assets/ path.',
      value,
    );
    return fallback;
  }
  return url;
}

function readCustomCss(value, fallback, problems) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    problems.add('appearance.customCss', '"customCss" must be text.', value);
    return fallback;
  }
  return sanitizeCss(value.slice(0, CSS_LIMIT));
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// Fills every missing token from the matching preset (or the default), then checks each value.
// Throws a ThemeError that lists every problem it found.
export function validateThemeConfig(input) {
  if (input === null || input === undefined) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ThemeError('A theme must be an object with colors, appearance and animations.', '', input);
  }

  const problems = new Problems();
  const id = normalizeId(input.id) || DEFAULT_PRESET.id;
  const preset = PRESETS.find((item) => item.id === id) ?? DEFAULT_PRESET;
  const baseColors = preset.colors;
  const baseAppearance = preset.appearance;
  const baseAnimations = preset.animations;

  if (input.colors !== undefined && (typeof input.colors !== 'object' || Array.isArray(input.colors))) {
    problems.add('colors', '"colors" must be an object.', input.colors);
  }
  if (input.appearance !== undefined && (typeof input.appearance !== 'object' || Array.isArray(input.appearance))) {
    problems.add('appearance', '"appearance" must be an object.', input.appearance);
  }
  if (input.animations !== undefined && (typeof input.animations !== 'object' || Array.isArray(input.animations))) {
    problems.add('animations', '"animations" must be an object.', input.animations);
  }

  const colorsIn = asObject(input.colors);
  const appearanceIn = asObject(input.appearance);
  const animationsIn = asObject(input.animations);

  const mode = readEnum(input.mode, preset.mode, ['dark', 'light'], 'mode', problems);

  const colors = {};
  for (const key of COLOR_KEYS) {
    colors[key] = readColor(colorsIn[key], baseColors[key], `colors.${key}`, problems);
  }

  const appearance = {
    fontFamily: readEnum(
      appearanceIn.fontFamily,
      baseAppearance.fontFamily,
      FONT_FAMILIES,
      'appearance.fontFamily',
      problems,
    ),
    fontSize: readNumber(
      appearanceIn.fontSize,
      baseAppearance.fontSize,
      'appearance.fontSize',
      RANGES.fontSize[0],
      RANGES.fontSize[1],
      problems,
      { integer: true },
    ),
    fontWeight: readNumber(
      appearanceIn.fontWeight,
      baseAppearance.fontWeight,
      'appearance.fontWeight',
      RANGES.fontWeight[0],
      RANGES.fontWeight[1],
      problems,
      { snap: 100 },
    ),
    borderRadius: readNumber(
      appearanceIn.borderRadius,
      baseAppearance.borderRadius,
      'appearance.borderRadius',
      RANGES.borderRadius[0],
      RANGES.borderRadius[1],
      problems,
      { integer: true },
    ),
    borderWidth: readNumber(
      appearanceIn.borderWidth,
      baseAppearance.borderWidth,
      'appearance.borderWidth',
      RANGES.borderWidth[0],
      RANGES.borderWidth[1],
      problems,
      { integer: true },
    ),
    shadowIntensity: readEnum(
      appearanceIn.shadowIntensity,
      baseAppearance.shadowIntensity,
      SHADOW_LEVELS,
      'appearance.shadowIntensity',
      problems,
    ),
    bgImage: readBackgroundImage(appearanceIn.bgImage, baseAppearance.bgImage, problems),
    bgAnimated: readBoolean(appearanceIn.bgAnimated, baseAppearance.bgAnimated, 'appearance.bgAnimated', problems),
    bgGradient: readBoolean(appearanceIn.bgGradient, baseAppearance.bgGradient, 'appearance.bgGradient', problems),
    glassmorphism: readBoolean(
      appearanceIn.glassmorphism,
      baseAppearance.glassmorphism,
      'appearance.glassmorphism',
      problems,
    ),
    bgBlur: readNumber(
      appearanceIn.bgBlur,
      baseAppearance.bgBlur,
      'appearance.bgBlur',
      RANGES.bgBlur[0],
      RANGES.bgBlur[1],
      problems,
      { integer: true },
    ),
    transparency: readNumber(
      appearanceIn.transparency,
      baseAppearance.transparency,
      'appearance.transparency',
      RANGES.transparency[0],
      RANGES.transparency[1],
      problems,
    ),
    cardSpacing: readNumber(
      appearanceIn.cardSpacing,
      baseAppearance.cardSpacing,
      'appearance.cardSpacing',
      RANGES.cardSpacing[0],
      RANGES.cardSpacing[1],
      problems,
      { integer: true },
    ),
    density: readEnum(appearanceIn.density, baseAppearance.density, DENSITIES, 'appearance.density', problems),
    sidebarWidth: readNumber(
      appearanceIn.sidebarWidth,
      baseAppearance.sidebarWidth,
      'appearance.sidebarWidth',
      RANGES.sidebarWidth[0],
      RANGES.sidebarWidth[1],
      problems,
      { integer: true },
    ),
    iconStyle: readEnum(appearanceIn.iconStyle, baseAppearance.iconStyle, ICON_STYLES, 'appearance.iconStyle', problems),
    buttonStyle: readEnum(
      appearanceIn.buttonStyle,
      baseAppearance.buttonStyle,
      BUTTON_STYLES,
      'appearance.buttonStyle',
      problems,
    ),
    customScrollbar: readBoolean(
      appearanceIn.customScrollbar,
      baseAppearance.customScrollbar,
      'appearance.customScrollbar',
      problems,
    ),
    customCss: readCustomCss(appearanceIn.customCss, baseAppearance.customCss, problems),
  };

  const animations = {
    speed: readNumber(
      animationsIn.speed,
      baseAnimations.speed,
      'animations.speed',
      RANGES.speed[0],
      RANGES.speed[1],
      problems,
    ),
    pageTransitions: readBoolean(
      animationsIn.pageTransitions,
      baseAnimations.pageTransitions,
      'animations.pageTransitions',
      problems,
    ),
    buttonAnimations: readBoolean(
      animationsIn.buttonAnimations,
      baseAnimations.buttonAnimations,
      'animations.buttonAnimations',
      problems,
    ),
    hoverAnimations: readBoolean(
      animationsIn.hoverAnimations,
      baseAnimations.hoverAnimations,
      'animations.hoverAnimations',
      problems,
    ),
    sidebarAnimations: readBoolean(
      animationsIn.sidebarAnimations,
      baseAnimations.sidebarAnimations,
      'animations.sidebarAnimations',
      problems,
    ),
    modalAnimations: readBoolean(
      animationsIn.modalAnimations,
      baseAnimations.modalAnimations,
      'animations.modalAnimations',
      problems,
    ),
    loadingAnimations: readBoolean(
      animationsIn.loadingAnimations,
      baseAnimations.loadingAnimations,
      'animations.loadingAnimations',
      problems,
    ),
    notificationAnimations: readBoolean(
      animationsIn.notificationAnimations,
      baseAnimations.notificationAnimations,
      'animations.notificationAnimations',
      problems,
    ),
    reducedMotion: readBoolean(animationsIn.reducedMotion, baseAnimations.reducedMotion, 'animations.reducedMotion', problems),
    disabled: readBoolean(animationsIn.disabled, baseAnimations.disabled, 'animations.disabled', problems),
  };

  problems.throwIfAny();

  return {
    id,
    name: cleanLabel(input.name, preset.name, 60),
    description: cleanLabel(input.description, preset.description, 200),
    mode,
    colors,
    appearance,
    animations,
  };
}

// Optional local default theme from `branding/theme.json`, kept across updates. It replaces the
// built-in default preset; explicit presets and saved/published themes still win.
function loadLocalDefaultTheme() {
  const file = join(PROJECT_ROOT, 'branding', 'theme.json');
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const baseId = typeof raw.basePreset === 'string' ? normalizeId(raw.basePreset) : '';
    const base = PRESETS.find((item) => item.id === baseId) ?? PRESETS[0];
    return validateThemeConfig({ ...raw, id: base.id });
  } catch (error) {
    console.warn(`[theme] Ignoring branding/theme.json: ${error.message}`);
    return null;
  }
}

const localDefaultTheme = loadLocalDefaultTheme();
if (localDefaultTheme) {
  PRESETS[0] = {
    id: 'default',
    name: localDefaultTheme.name,
    description: localDefaultTheme.description,
    mode: localDefaultTheme.mode,
    colors: localDefaultTheme.colors,
    appearance: localDefaultTheme.appearance,
    animations: localDefaultTheme.animations,
  };
  DEFAULT_PRESET = PRESETS[0];
}

export const THEME_PRESETS = deepFreeze(PRESETS);

// ---- CSS compilation ------------------------------------------------------------------------

const CSS_HEADER =
  '/* Melon theme. Same-origin stylesheet: no imports, no scripts, no outside URLs. */';

function block(selector, declarations) {
  const lines = Object.entries(declarations)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([property, value]) => `  ${property}: ${value};`);
  if (!lines.length) return '';
  return `${selector} {\n${lines.join('\n')}\n}`;
}

function safeComment(text) {
  return String(text ?? '')
    .replace(/\*\//g, '* /')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, 120);
}

function indent(text, prefix = '  ') {
  return text
    .split('\n')
    .map((line) => (line ? `${prefix}${line}` : line))
    .join('\n');
}

// Turns a validated theme into the stylesheet served at /theme.css.
export function compileThemeCss(themeConfig) {
  const theme = validateThemeConfig(themeConfig);
  const { colors: c, appearance: a, animations: m } = theme;
  const dark = theme.mode !== 'light';
  const space = DENSITY_SPACE[a.density];
  const ink = contrastInk(c.primary);

  // Rind shades lean towards the sidebar so rails and chips blend with the shell.
  const deep = mix(c.primary, c.bgSidebar, dark ? 0.86 : 0.9);
  const darkRind = mix(c.primary, c.bgSidebar, dark ? 0.68 : 0.78);
  const midRind = mix(c.primary, c.bgSidebar, dark ? 0.42 : 0.52);
  const lightRind = mix(c.primary, c.bgSidebar, dark ? 0.14 : 0.24);

  const root = {
    'color-scheme': theme.mode,
    // Melon tokens
    '--void': c.bgSidebar,
    '--soil': c.bgMain,
    '--panel': c.bgCard,
    '--raise': c.buttonBg,
    '--line': c.border,
    '--line-strong': mix(c.border, c.textMuted, dark ? 0.16 : 0.35),
    '--line-soft': alpha(c.textPrimary, 0.08),
    '--rind-deep': deep,
    '--rind-dark': darkRind,
    '--rind-mid': midRind,
    '--rind-light': lightRind,
    '--rind-pale': c.primary,
    '--rind-hover': lighten(c.primary, 0.2),
    '--glow': lighten(c.primary, 0.18),
    '--flesh': c.error,
    '--flesh-lite': lighten(c.error, 0.16),
    '--gold': c.warning,
    '--sky': c.info,
    '--bone': c.textPrimary,
    '--stone': c.textMuted,
    '--stone-dim': mix(c.textMuted, c.bgMain, 0.12),
    '--ink': ink,
    '--success': c.success,
    '--warning': c.warning,
    '--error': c.error,
    '--info': c.info,
    '--accent': c.primary,
    '--accent-2': c.secondary,
    '--chart-1': c.chartPrimary,
    '--chart-2': c.chartSecondary,
    // Theme tokens the dashboard can read
    '--theme-radius': `${a.borderRadius}px`,
    '--theme-radius-sm': `${Math.max(0, a.borderRadius - 4)}px`,
    '--theme-border': `${a.borderWidth}px`,
    '--theme-sidebar': `${a.sidebarWidth}px`,
    '--theme-speed': String(m.speed),
    '--theme-font': FONT_STACKS[a.fontFamily],
    '--theme-font-size': `${a.fontSize}px`,
    '--theme-font-weight': String(a.fontWeight),
    '--theme-space': String(space),
    '--theme-card-gap': `${a.cardSpacing}px`,
    '--theme-blur': `${a.bgBlur}px`,
    '--theme-alpha': String(a.transparency),
    '--theme-shadow': SHADOWS[a.shadowIntensity],
    // The dashboard follows the chosen face for every var(--sans) use
    '--sans': FONT_STACKS[a.fontFamily],
  };

  for (const key of COLOR_KEYS) {
    const name = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    root[`--c-${name}`] = c[key];
  }

  const sections = [];
  sections.push(`${CSS_HEADER}\n/* ${safeComment(theme.name)} — ${theme.mode} */`);
  sections.push(block(':root', root));
  sections.push(
    block('html body', {
      'font-size': 'var(--theme-font-size)',
      'font-weight': 'var(--theme-font-weight)',
    }),
  );

  // Surfaces whose colors are hard-coded in the base sheet.
  sections.push(
    block('html body .topbar', { background: 'var(--c-bg-header)' }),
    block('html body .picker', { background: 'var(--c-bg-modal)' }),
    block('html body .savebar, html body .toast', { background: 'var(--c-notify-bg)' }),
    block('html body .input, html body .select', {
      background: 'var(--c-input-bg)',
      color: 'var(--bone)',
    }),
    block('html body .input:hover, html body .select:hover', { 'border-color': 'var(--rind-mid)' }),
    block('html body .btn:hover', { background: 'var(--c-hover-bg)', color: 'var(--bone)' }),
    block('html body .btn-ghost:hover', { background: alpha(c.textPrimary, 0.08) }),
    block('html body .nav-link:hover', { background: alpha(c.textPrimary, 0.06) }),
    block("html body .nav-link[aria-current='page']", {
      background: 'var(--panel)',
      'box-shadow': 'inset 0 0 0 var(--theme-border) var(--line)',
    }),
    block('html body .rail-sep', { background: alpha(c.primary, 0.28) }),
    block('html body .rail-add .rail-icon', { background: alpha(c.bgSidebar, 0.45) }),
    block('html body .check:has(:checked)', {
      background: alpha(c.primary, 0.12),
      'border-color': 'var(--rind-mid)',
    }),
    block('html body .savebar.is-error', { 'border-color': alpha(c.error, 0.5) }),
    block('html body .savebar.is-error .savebar-text, html body .savebar.is-error .savebar-text .icon', {
      color: lighten(c.error, 0.35),
    }),
    block('html body .btn', { color: 'var(--c-button-text)' }),
    block('html body .btn-primary', { color: 'var(--ink)' }),
    block('html body .btn-ghost', { color: 'var(--stone)' }),
  );

  // Geometry.
  sections.push(
    block(
      'html body .group, html body .module-switch, html body .savebar, html body .toast, html body .picker, html body .check, html body .input, html body .select, html body textarea.input',
      { 'border-radius': 'var(--theme-radius)' },
    ),
  );
  if (a.borderWidth !== 1) {
    sections.push(
      block(
        'html body .group, html body .module-switch, html body .savebar, html body .toast, html body .picker, html body .check, html body .input, html body .select, html body textarea.input',
        { 'border-width': 'var(--theme-border)' },
      ),
    );
  }

  // Sidebar width and density only apply to the desktop layout; the phone layout owns its own
  // spacing and must not be stretched by a theme.
  const desktop = [
    block(':root', { '--shell': 'calc(72px + var(--theme-sidebar))' }),
    block('html body .layout', { 'grid-template-columns': '72px var(--theme-sidebar) minmax(0, 1fr)' }),
    block('html body .page', {
      padding: `calc(32px * var(--theme-space)) calc(40px * var(--theme-space)) calc(128px * var(--theme-space))`,
    }),
    block('html body .field', {
      padding: `calc(14px * var(--theme-space)) calc(20px * var(--theme-space))`,
    }),
    block('html body .group-head', {
      padding: `calc(18px * var(--theme-space)) calc(20px * var(--theme-space)) 4px`,
    }),
    block('html body .nav-link', { padding: `calc(7px * var(--theme-space)) 8px` }),
  ].filter(Boolean);
  sections.push(`@media (min-width: 861px) {\n${desktop.join('\n\n')}\n}`);

  sections.push(
    block('html body .form, html body .stage-body', { gap: 'var(--theme-card-gap)' }),
    block('html body .savebar, html body .toast, html body .picker', { 'box-shadow': 'var(--theme-shadow)' }),
  );

  // Button shapes.
  if (a.buttonStyle === 'rounded') {
    sections.push(block('html body .btn', { 'clip-path': 'none', 'border-radius': `${Math.max(2, a.borderRadius + 4)}px` }));
  } else if (a.buttonStyle === 'pill') {
    sections.push(block('html body .btn', { 'clip-path': 'none', 'border-radius': '999px' }));
  } else if (a.buttonStyle === 'flat') {
    sections.push(
      block('html body .btn', {
        'clip-path': 'none',
        'border-radius': '0',
        'box-shadow': 'inset 0 0 0 var(--theme-border) var(--line)',
      }),
      block('html body .btn-primary', {
        background: 'var(--rind-pale)',
        color: 'var(--ink)',
        'box-shadow': 'none',
      }),
      block('html body .btn-ghost', { background: 'transparent', 'box-shadow': 'none', color: 'var(--stone)' }),
    );
  }

  // Icon joins and corners.
  if (a.iconStyle !== 'outline') {
    const rounded = a.iconStyle === 'rounded';
    sections.push(
      block('html body .icon, html body svg', {
        'stroke-linejoin': rounded ? 'round' : 'miter',
        'stroke-linecap': rounded ? 'round' : 'square',
      }),
      block(
        'html body .rail-icon, html body .title-icon, html body .side-avatar, html body .account-avatar, html body .server-icon',
        {
          'clip-path': 'none',
          'border-radius': rounded ? 'calc(var(--theme-radius) + 6px)' : '0',
        },
      ),
    );
  }

  if (a.customScrollbar) {
    sections.push(
      block('html body *', { 'scrollbar-color': 'var(--rind-pale) var(--line)' }),
      block('html body ::-webkit-scrollbar-thumb', {
        background: 'var(--rind-pale)',
        'background-clip': 'padding-box',
      }),
      block('html body ::-webkit-scrollbar-thumb:hover', {
        background: 'var(--rind-hover)',
        'background-clip': 'padding-box',
      }),
      block('html body ::-webkit-scrollbar-track', { background: alpha(c.textPrimary, 0.04) }),
    );
  }

  // Frosted panels.
  if (a.glassmorphism) {
    const blur = `blur(${a.bgBlur}px) saturate(150%)`;
    const card = alpha(c.bgCard, Math.max(0.35, Math.min(1, a.transparency)));
    const shell = alpha(c.bgSidebar, Math.max(0.4, Math.min(1, a.transparency * 0.92)));
    sections.push(
      block('html body .side, html body .topbar', {
        background: shell,
        'backdrop-filter': blur,
        '-webkit-backdrop-filter': blur,
      }),
      block(
        'html body .group, html body .savebar, html body .toast, html body .picker, html body .module-switch, html body .check',
        {
          background: card,
          'backdrop-filter': blur,
          '-webkit-backdrop-filter': blur,
        },
      ),
    );
  }

  // Page background: image and gradient stack under the canvas colour.
  const layers = [];
  if (a.bgImage) layers.push(`linear-gradient(180deg, ${alpha(c.bgSidebar, 0.72)}, ${alpha(c.bgMain, 0.94)})`);
  if (a.bgGradient) {
    const from = alpha(c.gradientFrom, dark ? 0.55 : 0.28);
    const to = alpha(c.gradientTo, dark ? 0.45 : 0.22);
    layers.push(`linear-gradient(155deg, ${from}, ${to})`);
  }
  if (a.bgImage) layers.push(`url("${a.bgImage}")`);
  if (layers.length) {
    sections.push(
      block('html body', {
        'background-color': 'var(--void)',
        'background-image': layers.join(', '),
        'background-position': 'center',
        'background-repeat': 'no-repeat',
        'background-size': a.bgAnimated ? '180% 180%' : 'cover',
        'background-attachment': a.bgAnimated ? 'scroll' : 'fixed',
      }),
    );
    if (a.bgAnimated && !m.disabled && !m.reducedMotion) {
      sections.push(
        block('html body', {
          animation: 'melon-theme-pan calc(26s / var(--theme-speed)) ease-in-out infinite alternate',
        }),
        '@keyframes melon-theme-pan {\n  from { background-position: 0% 50%; }\n  to { background-position: 100% 50%; }\n}',
      );
    }
  }

  // Motion switches. Durations follow --theme-speed.
  const still = [];
  if (!m.buttonAnimations) still.push('html body .btn, html body .btn-primary, html body .btn-ghost');
  if (!m.hoverAnimations) still.push('html body .nav-link, html body .rail-item, html body .rail-icon, html body .field');
  if (!m.sidebarAnimations) still.push('html body .side, html body .rail, html body .side-nav, html body .topbar, html body .scrim');
  if (!m.modalAnimations) still.push('html body .picker, html body .savebar');
  if (!m.pageTransitions) still.push('html body .page, html body .page-skeleton, html body .main');
  if (!m.loadingAnimations) still.push('html body .spin, html body .page-loading, html body .page-loading .icon');
  if (!m.notificationAnimations) still.push('html body .toast');
  if (still.length) {
    sections.push(block(still.join(', '), { animation: 'none', transition: 'none' }));
  }

  if (m.disabled || m.reducedMotion) {
    sections.push(
      block('html body *, html body *::before, html body *::after', {
        'animation-duration': '0.001ms !important',
        'animation-iteration-count': '1 !important',
        'transition-duration': '0.001ms !important',
        'scroll-behavior': 'auto !important',
      }),
    );
  } else if (m.speed !== 1) {
    sections.push(
      block('html body .btn, html body .input, html body .select, html body .nav-link', {
        'transition-duration': 'calc(0.15s / var(--theme-speed))',
      }),
    );
  }

  const custom = sanitizeCss(a.customCss).trim();
  if (custom) sections.push(`/* Owner CSS */\n${custom}`);

  // The operating system setting always wins.
  sections.push(
    '@media (prefers-reduced-motion: reduce) {\n  html body *, html body *::before, html body *::after {\n    animation-duration: 0.001ms !important;\n    animation-iteration-count: 1 !important;\n    transition-duration: 0.001ms !important;\n  }\n}',
  );

  return `${sections.filter(Boolean).join('\n\n')}\n`;
}

// ---- Transfer -------------------------------------------------------------------------------

const FORMATS = ['json', 'yaml'];

function resolveFormat(format) {
  const value = String(format ?? 'json').toLowerCase().trim();
  if (value === 'yml') return 'yaml';
  if (!FORMATS.includes(value)) {
    throw new ThemeError(`Unknown theme format "${format}". Use json or yaml.`, 'format', format);
  }
  return value;
}

export function exportTheme(themeConfig, format = 'json') {
  const theme = validateThemeConfig(themeConfig);
  const kind = resolveFormat(format);
  if (kind === 'yaml') {
    const text = stringifyYaml(theme);
    return text.endsWith('\n') ? text : `${text}\n`;
  }
  return `${JSON.stringify(theme, null, 2)}\n`;
}

export function importTheme(rawText, format = 'auto') {
  if (rawText && typeof rawText === 'object' && !Array.isArray(rawText)) {
    return validateThemeConfig(rawText);
  }
  if (typeof rawText !== 'string') {
    throw new ThemeError('Theme data must be text or an object.', '', rawText);
  }

  const text = rawText.replace(/^\uFEFF/, '').trim();
  if (!text) throw new ThemeError('The theme file is empty.', '');

  let kind;
  if (format === 'auto' || format === undefined || format === null) {
    kind = text.startsWith('{') ? 'json' : 'yaml';
  } else {
    kind = resolveFormat(format);
  }

  let data;
  if (kind === 'json') {
    try {
      data = JSON.parse(text);
    } catch (error) {
      throw new ThemeError(`The theme file is not valid JSON: ${error.message}`, '');
    }
  } else {
    try {
      data = parseYaml(text);
    } catch (error) {
      throw new ThemeError(`The theme file is not valid YAML: ${error.message}`, '');
    }
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ThemeError('The theme file must contain an object.', '');
  }
  return validateThemeConfig(data);
}

// ---- Preset lookup --------------------------------------------------------------------------

export function getThemePreset(id) {
  const key = normalizeId(id);
  const preset = PRESETS.find((item) => item.id === key);
  return preset ? clone(preset) : null;
}

export function listThemePresets() {
  return PRESETS.map((preset) => ({
    id: preset.id,
    name: preset.name,
    description: preset.description,
    mode: preset.mode,
    swatch: {
      primary: preset.colors.primary,
      background: preset.colors.bgMain,
      sidebar: preset.colors.bgSidebar,
      card: preset.colors.bgCard,
      text: preset.colors.textPrimary,
    },
  }));
}
