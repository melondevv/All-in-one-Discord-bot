// Game emojis: Wordle letter tiles, playing cards and Minesweeper tiles, drawn here and uploaded
// once as app emojis. Games ask tile(name) for the emoji and fall back to plain text when the
// set is not installed.
import { Resvg } from '@resvg/resvg-js';
import { FONT_FILES } from '../cards.js';
import { formatEmoji } from '../emojis.js';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const LETTER_COLORS = { g: '#3e9b4f', y: '#c9a227', b: '#4a4d52' }; // in the word, wrong place, not in it
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'j', 'q', 'k', 'a'];
const SUITS = { s: '♠', h: '♥', d: '♦', c: '♣' };
const RED = '#d23b3b';
const INK = '#1d1f24';
const MINE_COLORS = ['#1e6fd9', '#2e9e44', '#d93636', '#283a9e', '#8f2020', '#138a8a', '#222222', '#6b6b6b'];

// Suit shapes on a 24x24 grid (spade and heart from Tabler Icons, MIT).
const SUIT_PATHS = {
  s: '<path d="M11.327 2.26a1395.065 1395.065 0 0 0 -4.923 4.504c-.626 .6 -1.212 1.21 -1.774 1.843a6.528 6.528 0 0 0 -.314 8.245l.14 .177c1.012 1.205 2.561 1.755 4.055 1.574l.246 -.037l-.706 2.118a1 1 0 0 0 .949 1.316h6l.118 -.007a1 1 0 0 0 .83 -1.31l-.688 -2.065l.104 .02c1.589 .25 3.262 -.387 4.32 -1.785a6.527 6.527 0 0 0 -.311 -8.243a31.787 31.787 0 0 0 -1.76 -1.83l-4.938 -4.518a1 1 0 0 0 -1.348 -.001z"/>',
  h: '<path d="M6.979 3.074a6 6 0 0 1 4.988 1.425l.037 .033l.034 -.03a6 6 0 0 1 4.733 -1.44l.246 .036a6 6 0 0 1 3.364 10.008l-.18 .185l-.048 .041l-7.45 7.379a1 1 0 0 1 -1.313 .082l-.094 -.082l-7.493 -7.422a6 6 0 0 1 3.176 -10.215z"/>',
  d: '<path d="M12 2l7.5 10l-7.5 10l-7.5 -10z"/>',
  c: '<circle cx="12" cy="7.2" r="4.2"/><circle cx="7" cy="13.6" r="4.2"/><circle cx="17" cy="13.6" r="4.2"/><path d="M12 11l-2.6 10.5h5.2z"/>',
};
const BOMB = '<path d="M14.499 3.996a2.2 2.2 0 0 1 1.556 .645l3.302 3.301a2.2 2.2 0 0 1 0 3.113l-.567 .567l.043 .192a8.5 8.5 0 0 1 -3.732 8.83l-.23 .144a8.5 8.5 0 1 1 -2.687 -15.623l.192 .042l.567 -.566a2.2 2.2 0 0 1 1.362 -.636zm-4.499 5.004a4 4 0 0 0 -4 4a1 1 0 0 0 2 0a2 2 0 0 1 2 -2a1 1 0 0 0 0 -2z"/><path d="M21 2a1 1 0 0 1 .117 1.993l-.117 .007h-1c0 .83 -.302 1.629 -.846 2.25l-.154 .163l-1.293 1.293a1 1 0 0 1 -1.497 -1.32l.083 -.094l1.293 -1.292c.232 -.232 .375 -.537 .407 -.86l.007 -.14a2 2 0 0 1 1.85 -1.995l.15 -.005h1z"/>';
const FLAG = '<path d="M4 5a1 1 0 0 1 .3 -.714a6 6 0 0 1 8.213 -.176l.351 .328a4 4 0 0 0 5.272 0l.249 -.227c.61 -.483 1.527 -.097 1.61 .676l.005 .113v9a1 1 0 0 1 -.3 .714a6 6 0 0 1 -8.213 .176l-.351 -.328a4 4 0 0 0 -5.136 -.114v6.552a1 1 0 0 1 -1.993 .117l-.007 -.117v-16z"/>';

// Emoji names: gw_<letter><g|y|b>, gc_<rank><suit> and gc_back, gm_1..gm_8, gm_mine, gm_flag.
export const letterTile = (letter, mark) => `gw_${letter.toLowerCase()}${mark}`;
export const cardTile = (card) => `gc_${RANKS[card.rank - 2]}${Object.keys(SUITS).find((k) => SUITS[k] === card.suit)}`;
export const TILE_NAMES = [
  ...[...LETTERS].flatMap((l) => Object.keys(LETTER_COLORS).map((m) => letterTile(l, m))),
  ...Object.keys(SUITS).flatMap((s) => RANKS.map((r) => `gc_${r}${s}`)),
  'gc_back',
  ...MINE_COLORS.map((_, i) => `gm_${i + 1}`),
  'gm_mine',
  'gm_flag',
];
const NAMES = new Set(TILE_NAMES);
export const isTileName = (name) => NAMES.has(name);

const frame = (body) => `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">${body}</svg>`;
const label = (text, size, y, fill) =>
  `<text x="64" y="${y}" text-anchor="middle" font-family="Space Grotesk" font-weight="700" font-size="${size}" fill="${fill}">${text}</text>`;

export function tileSvg(name) {
  if (!NAMES.has(name)) throw new Error(`Unknown game tile ${name}`);
  const [kind, key] = name.split('_');
  if (kind === 'gw') {
    return frame(`<rect width="128" height="128" rx="18" fill="${LETTER_COLORS[key[1]]}"/>${label(key[0].toUpperCase(), 86, 95, '#ffffff')}`);
  }
  if (kind === 'gc') {
    if (key === 'back') {
      return frame(`<rect x="12" y="2" width="104" height="124" rx="14" fill="#2b4c9b"/><rect x="22" y="12" width="84" height="104" rx="8" fill="none" stroke="#ffffff" stroke-opacity=".7" stroke-width="4"/><path d="M64 30l22 34l-22 34l-22 -34z" fill="#ffffff" fill-opacity=".85"/>`);
    }
    const suit = key.at(-1);
    const rank = key.slice(0, -1).toUpperCase();
    const color = suit === 'h' || suit === 'd' ? RED : INK;
    return frame(`<rect x="12" y="2" width="104" height="124" rx="14" fill="#ffffff" stroke="#c9ccd1" stroke-width="3"/>${label(rank, rank.length > 1 ? 50 : 58, 60, color)}<g transform="translate(40 66) scale(2)" fill="${color}">${SUIT_PATHS[suit]}</g>`);
  }
  if (key === 'mine') return frame(`<rect width="128" height="128" rx="18" fill="#2f3136"/><g transform="translate(22 22) scale(3.5)" fill="#ffffff">${BOMB}</g>`);
  if (key === 'flag') return frame(`<rect width="128" height="128" rx="18" fill="#eceef1"/><g transform="translate(22 22) scale(3.5)" fill="${RED}">${FLAG}</g>`);
  return frame(`<rect width="128" height="128" rx="18" fill="#eceef1"/>${label(key, 86, 95, MINE_COLORS[Number(key) - 1])}`);
}

const RESVG = { font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: 'Space Grotesk' } };
export const renderTile = (name) => new Resvg(tileSvg(name), RESVG).render().asPng();

// ---- Installed set ----------------------------------------------------------------------------

const codes = new Map(); // tile name -> '<:gw_ag:123>'
const job = { running: false, error: null };

export const tile = (name) => codes.get(name) ?? null;

export async function loadTiles(client) {
  const list = await client.application.emojis.fetch();
  codes.clear();
  for (const emoji of list.values()) if (NAMES.has(emoji.name)) codes.set(emoji.name, formatEmoji(emoji));
}

export const tileStatus = () => ({ total: TILE_NAMES.length, installed: codes.size, running: job.running, error: job.error });

// Uploads every tile that is missing. Runs in the background: it can take a few minutes.
export async function installTiles(client) {
  if (job.running) return;
  job.running = true;
  job.error = null;
  try {
    await loadTiles(client);
    for (const name of TILE_NAMES) {
      if (codes.has(name)) continue;
      const emoji = await client.application.emojis.create({ attachment: renderTile(name), name });
      codes.set(name, formatEmoji(emoji));
    }
  } catch (error) {
    job.error = error.message;
    console.error('[games] Installing the game emojis failed:', error);
  } finally {
    job.running = false;
  }
}
