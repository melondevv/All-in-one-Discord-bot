// Motion for the dashboard: sliding selection indicators, a hover highlight that travels between
// items, page entrances, rolling numbers and exits. Plain Web Animations API; the CSP allows it
// because nothing here writes a style attribute. Every effect checks prefers-reduced-motion.
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
export const calm = () => reduced.matches;

// The spring curves live in app.css (linear() where supported, ease-out otherwise).
const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || 'ease-out';
const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';
const EASE_IN = 'cubic-bezier(0.4, 0, 1, 1)';

function boxIn(container, target) {
  const c = container.getBoundingClientRect();
  const r = target.getBoundingClientRect();
  return {
    x: r.left - c.left - container.clientLeft + container.scrollLeft,
    y: r.top - c.top - container.clientTop + container.scrollTop,
    w: r.width,
    h: r.height,
  };
}

function place(pill, box) {
  for (const [k, v] of Object.entries({ '--gx': box.x, '--gy': box.y, '--gw': box.w, '--gh': box.h })) pill.style.setProperty(k, `${v}px`);
}

// Moves `pill` to `box`, animating from `from` (where it was, or where it is mid-flight).
function travel(pill, from, box, { duration, easing }) {
  if (!pill?.isConnected) return;
  for (const a of pill.getAnimations()) a.cancel();
  place(pill, box);
  if (!from || calm() || !box.w || !box.h) return;
  const dx = from.x - box.x;
  const dy = from.y - box.y;
  const sx = from.w / box.w;
  const sy = from.h / box.h;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) return;
  pill.animate([{ transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` }, { transform: 'none' }], { duration, easing });
}

function pillIn(container, cls) {
  let pill = container.querySelector(`:scope > .${cls}`);
  if (!pill) {
    pill = document.createElement('span');
    pill.className = cls;
    pill.setAttribute('aria-hidden', 'true');
    container.prepend(pill);
    container.classList.add('glide-host');
  }
  return pill;
}

// ---- Selection indicators that slide between items, surviving full re-renders -----------------

const lastBox = new Map(); // key -> box, so a rebuilt list slides from where the old one was
const live = new Map(); // key -> [container, target], re-placed on resize and font load

export function glide(key, container, target) {
  if (!container?.isConnected) return;
  if (!target) {
    container.querySelector(':scope > .glide')?.remove();
    lastBox.delete(key);
    live.delete(key);
    syncObservers();
    return;
  }
  if (!target.isConnected) return;
  // A hidden target has no box yet: create the pill now and let the observer place it when it
  // has a size (a collapsed drawer or a tab that is not active).
  const box = boxIn(container, target);
  if (!box.w || !box.h) {
    pillIn(container, 'glide');
    live.set(key, [container, target]);
    syncObservers();
    return;
  }
  // From the last target, not the pill's own box: some pills (tab underline, rail bar) are drawn smaller.
  const from = lastBox.get(key);
  const pill = pillIn(container, 'glide');
  travel(pill, from, box, { duration: 520, easing: token('--spring') });
  lastBox.set(key, box);
  live.set(key, [container, target]);
  syncObservers();
}

function replaceAll() {
  for (const [key, [container, target]] of live) {
    if (!container.isConnected || !target.isConnected) {
      live.delete(key);
      continue;
    }
    const pill = pillIn(container, 'glide');
    const box = boxIn(container, target);
    // Collapsed or hidden containers report zero: leave the pill alone until they have a size again.
    if (!box.w || !box.h) continue;
    for (const a of pill.getAnimations()) a.cancel();
    place(pill, box);
    lastBox.set(key, box);
  }
  syncObservers();
}

// Containers with a live indicator are watched so a late font, a resize or a collapsing section
// cannot leave the pill sitting where the item used to be.
let resizeObserver = null;
const observed = new Set();
let alignFrame = 0;

function alignSoon() {
  if (alignFrame) return;
  alignFrame = requestAnimationFrame(() => {
    alignFrame = 0;
    replaceAll();
  });
}

function syncObservers() {
  if (!resizeObserver) return;
  const needed = new Set();
  for (const [container] of live.values()) if (container?.isConnected) needed.add(container);
  for (const container of observed) {
    if (needed.has(container)) continue;
    resizeObserver.unobserve(container);
    observed.delete(container);
  }
  for (const container of needed) {
    if (observed.has(container)) continue;
    resizeObserver.observe(container);
    observed.add(container);
  }
}

if (typeof ResizeObserver === 'function') resizeObserver = new ResizeObserver(alignSoon);
addEventListener('resize', replaceAll);
document.fonts?.ready.then(replaceAll);
addEventListener('pagehide', () => {
  resizeObserver?.disconnect();
  observed.clear();
  live.clear();
  lastBox.clear();
});

// Segmented controls and tab strips inside `root`: their indicator slides to the checked one.
export function settleControls(root) {
  for (const seg of root.querySelectorAll('.segmented')) {
    const input = seg.querySelector('input[type=radio]');
    if (input) glide(`seg:${input.name}`, seg, seg.querySelector('input:checked')?.nextElementSibling ?? null);
  }
  for (const list of root.querySelectorAll('[role=tablist]')) {
    glide(`tabs:${list.getAttribute('aria-label') ?? ''}`, list, list.querySelector('[aria-selected=true]'));
  }
}

// A radio change that does not repaint the page still moves its indicator.
document.addEventListener('change', (e) => {
  const seg = e.target.isConnected && e.target.matches?.('input[type=radio]') && e.target.closest('.segmented');
  if (seg) glide(`seg:${e.target.name}`, seg, e.target.nextElementSibling);
});

// ---- Hover highlight that travels between items (pointer and keyboard focus) ------------------

const HOVER_LISTS = [
  ['.side-nav', '.nav-link'],
  ['.module-list', '.module-link'],
  ['.slots', '.slot'],
  ['.server-list', '.server-row'],
  ['.picker-grid', '.picker-item'],
  ['.scanner-list', '.scanner-card'],
  ['.webhook-list', '.webhook-card'],
  ['.bot-embed-list', '.bot-embed-item'],
  ['.embed-tabs', '.embed-tab'],
  ['.preset-list', '.preset-card'],
];

function hoverTo(container, item) {
  const box = boxIn(container, item);
  if (!box.w || !box.h) return;
  const pill = pillIn(container, 'hover-pill');
  const showing = pill.classList.contains('is-on');
  const from = showing ? boxIn(container, pill) : null;
  travel(pill, from, box, { duration: 240, easing: EASE_OUT });
  pill.classList.add('is-on');
}

function hoverOff(container) {
  if (!container?.isConnected) return;
  container.querySelector(':scope > .hover-pill')?.classList.remove('is-on');
}

function hoverTarget(node) {
  if (!node?.closest) return [];
  for (const [list, item] of HOVER_LISTS) {
    const hit = node.closest(item);
    const container = hit?.closest(list);
    if (container && hit.isConnected) return [container, hit];
  }
  return [];
}

document.addEventListener('pointerover', (e) => {
  if (!finePointer.matches || e.pointerType === 'touch') return;
  const [container, item] = hoverTarget(e.target);
  if (container) hoverTo(container, item);
});
document.addEventListener('pointerout', (e) => {
  const [container] = hoverTarget(e.target);
  if (container && !container.contains(e.relatedTarget)) hoverOff(container);
});
document.addEventListener('focusin', (e) => {
  const [container, item] = hoverTarget(e.target);
  if (container && e.target.matches(':focus-visible')) hoverTo(container, item);
});
document.addEventListener('focusout', (e) => {
  const [container] = hoverTarget(e.target);
  if (container && !container.contains(e.relatedTarget)) hoverOff(container);
});

// ---- Entrances ---------------------------------------------------------------------------------

const running = new WeakMap(); // node -> animations started by the helpers below

// Cancels whatever a helper last started on `node`, so a fast interaction never stacks effects.
function stop(node) {
  const list = running.get(node);
  if (!list) return;
  running.delete(node);
  for (const anim of list) {
    try {
      anim.cancel();
    } catch {
      /* already gone */
    }
  }
}

function play(node, frames, options) {
  if (!node?.isConnected) return null;
  stop(node);
  let anim;
  try {
    anim = node.animate(frames, options);
  } catch {
    return null;
  }
  running.set(node, [anim]);
  const done = () => {
    if (running.get(node)?.includes(anim)) running.delete(node);
  };
  anim.onfinish = done;
  anim.oncancel = done;
  return anim;
}

// Detached and zero-size nodes (hidden tabs, collapsed panels) are never animated.
const visible = (node) => Boolean(node?.isConnected) && node.getClientRects().length > 0;

// Blocks of a freshly opened page settle in: a short fade-through with a capped stagger.
export function enter(nodes, { delay = 0, step = 35, max = 6, y = 8, duration = 340 } = {}) {
  if (calm()) return;
  nodes.filter((node) => node?.isConnected).forEach((node, i) => {
    play(node, [
      { opacity: 0, transform: `translateY(${y}px)`, filter: 'blur(3px)' },
      { opacity: 1, transform: 'none', filter: 'blur(0)' },
    ], { duration, delay: delay + Math.min(i, max) * step, easing: EASE_OUT, fill: 'backwards' });
  });
}

// The signature moment: the bot's messages arrive in the Discord pane one after another.
export function postMessages(stage) {
  if (calm() || !stage?.isConnected) return;
  const messages = [...stage.querySelectorAll('.dc-msg, .dc-empty, .dc-member, .dc-sidebar')];
  messages.forEach((node, i) => {
    play(node, [
      { opacity: 0, transform: 'translateY(14px) scale(0.985)', filter: 'blur(4px)' },
      { opacity: 1, transform: 'none', filter: 'blur(0)' },
    ], { duration: 560, delay: 140 + Math.min(i, 5) * 90, easing: token('--spring'), fill: 'backwards' });
  });
}

// When a setting changes what the preview shows, the pane refocuses instead of snapping.
export function refocus(node) {
  if (calm() || !visible(node)) return;
  play(node, [{ opacity: 0.55, filter: 'blur(3px)' }, { opacity: 1, filter: 'blur(0)' }], { duration: 260, easing: EASE_OUT });
}

// Swapping tabs or views: the new pane settles through a soft blur instead of snapping in.
export function crossfade(node, { duration = 220 } = {}) {
  if (calm() || !visible(node)) return null;
  return play(node, [
    { opacity: 0, transform: 'translateY(6px)', filter: 'blur(3px)' },
    { opacity: 1, transform: 'none', filter: 'blur(0)' },
  ], { duration, easing: EASE_OUT });
}

// A crisp spring confirmation for Copy, Undo, Redo and Save draft.
export function pulse(node) {
  if (calm() || !visible(node)) return null;
  return play(node, [
    { transform: 'scale(1)' },
    { transform: 'scale(1.06)', offset: 0.32 },
    { transform: 'scale(1)' },
  ], { duration: 380, easing: token('--spring-bounce') });
}

// Asynchronously loaded cards (a scan finished, a webhook list arrived) rise in one after another.
export function staggerCards(container, selector = '.card, .scanner-card, .webhook-card, .bot-embed-item', { max = 10, step = 28 } = {}) {
  if (calm() || !container?.isConnected || !container.getClientRects().length) return;
  const cards = [...container.querySelectorAll(selector)].filter((card) => !card.hidden);
  cards.forEach((card, i) => {
    play(card, [
      { opacity: 0, transform: 'translateY(12px) scale(0.985)', filter: 'blur(3px)' },
      { opacity: 1, transform: 'none', filter: 'blur(0)' },
    ], { duration: 380, delay: Math.min(i, max) * step, easing: EASE_OUT, fill: 'backwards' });
  });
}

// A drawer or accordion that just opened grows to its natural height instead of popping in.
export function expandIn(node, { duration = 320 } = {}) {
  if (calm() || !visible(node)) return null;
  const border = Math.max(0, node.offsetHeight - node.clientHeight);
  const height = node.scrollHeight + border;
  if (!height) return null;
  return play(node, [
    { height: '0px', opacity: 0, overflow: 'hidden' },
    { height: `${height}px`, opacity: 1, overflow: 'hidden' },
  ], { duration, easing: token('--spring') });
}

// After a re-render, fields that were not on screen before (a switch revealed them) fade in.
export const idsIn = (root) => new Set([...(root?.querySelectorAll('[id]') ?? [])].map((n) => n.id));

const KNOWN = new WeakSet();
const REVEALABLE = '.group, .field, .item, .flow-item, .ticket-type-card, .ticket-question-card, .schedule-row, .alert, .embed-field-card, .embed-btn-card, .scanner-card, .webhook-card, .bot-embed-item, .studio-panel';

// The nearest id-carrying ancestor inside `root`: a card in an unchanged list must not re-enter.
function ownerId(node, root) {
  for (let n = node.parentElement; n && n !== root; n = n.parentElement) if (n.id) return n.id;
  return null;
}

export function revealNew(root, before) {
  if (!root) return;
  const nodes = [...root.querySelectorAll(REVEALABLE)];
  const known = nodes.map((node) => KNOWN.has(node));
  for (const node of nodes) KNOWN.add(node);
  if (calm() || !before?.size) return;
  const shown = [];
  nodes.forEach((node, i) => {
    if (!node.isConnected) return;
    if (shown.some((seen) => seen !== node && seen.contains(node))) return;
    const ids = [...node.querySelectorAll('[id]')].map((n) => n.id);
    if (node.id) ids.push(node.id);
    let fresh;
    if (ids.length) fresh = ids.every((id) => !before.has(id));
    else {
      const owner = ownerId(node, root);
      fresh = owner ? !before.has(owner) : !known[i];
    }
    if (fresh) shown.push(node);
  });
  enter(shown, { step: 30, y: 6, duration: 300 });
}

// ---- Rolling numbers ---------------------------------------------------------------------------

const lastNumbers = new Map();
// Rolls a number in when its page opens (`fresh`) or when the value changes on a re-render.
export function rollNumbers(root, fresh = false) {
  if (!root) return;
  for (const dd of root.querySelectorAll('.facts dd')) {
    const text = dd.textContent.trim();
    if (dd.children.length || !/\d/.test(text) || text.length > 14) continue;
    const key = `${location.pathname}|${dd.previousElementSibling?.textContent ?? ''}`;
    const before = fresh ? undefined : lastNumbers.get(key);
    lastNumbers.set(key, text);
    if (before === text || calm() || !dd.isConnected) continue;
    dd.setAttribute('aria-label', text);
    dd.replaceChildren(...Array.from(text, (ch, i) => {
      const span = document.createElement('span');
      span.className = /\d/.test(ch) ? 'digit' : 'digit-sep';
      span.setAttribute('aria-hidden', 'true');
      span.textContent = ch;
      span.style.setProperty('--i', String(i));
      return span;
    }));
  }
}

// ---- Exits -------------------------------------------------------------------------------------

const exits = new WeakMap();

// Shows or hides `node` (via `hidden`), animating the way out. Showing again mid-exit cancels it.
export function reveal(node, show) {
  if (!node) return;
  const exit = exits.get(node);
  if (show) {
    exit?.cancel();
    exits.delete(node);
    node.hidden = false;
    return;
  }
  if (node.hidden || exit) return;
  if (calm()) {
    node.hidden = true;
    return;
  }
  const anim = node.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(10px) scale(0.97)', filter: 'blur(2px)' }], { duration: 180, easing: EASE_IN });
  exits.set(node, anim);
  anim.onfinish = () => {
    exits.delete(node);
    node.hidden = true;
  };
}

// Removes `node` after a short exit.
export function leave(node, { to = 'translateY(-8px) scale(0.97)' } = {}) {
  if (!node?.isConnected || exits.has(node)) return;
  if (calm()) return node.remove();
  node.classList.add('is-leaving');
  const anim = node.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: to, filter: 'blur(2px)' }], { duration: 180, easing: EASE_IN, fill: 'forwards' });
  exits.set(node, anim);
  anim.onfinish = () => node.remove();
}

// Swapped text (the save bar message) crossfades through a soft blur.
export function morph(node) {
  if (calm() || !visible(node)) return;
  play(node, [{ opacity: 0, transform: 'translateY(4px)', filter: 'blur(4px)' }, { opacity: 1, transform: 'none', filter: 'blur(0)' }], { duration: 280, easing: EASE_OUT });
}
