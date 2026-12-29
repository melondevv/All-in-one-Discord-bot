// Moderation operations: punishment presets with automatic escalation, the approval queue for
// serious punishments, and the moderation center (cases, evidence and the change history).
// CSP-strict ES module: every node is built with h() from /ui.js, dynamic styles through CSSOM.
import {
  ago, alert, button, channelOptions, duration, field, group, h, icon, md, number, roleOptions,
} from '/ui.js';
import { expandIn, staggerCards } from '/motion.js';

// ---- Shared vocabulary ------------------------------------------------------------------------

const MAX_PRESETS = 20;
const MAX_ESCALATION_RULES = 10;
const PRESET_ACTIONS = ['warn', 'timeout', 'kick', 'ban', 'tempban', 'ban_request', 'delete_message', 'remove_roles'];
const ESCALATION_ACTIONS = ['warn', 'timeout', 'kick', 'ban', 'tempban', 'ban_request', 'remove_roles'];
const DURATION_CHOICES = ['30m', '1h', '24h', '7d'];
const CASE_ACTIONS = ['warn', 'timeout', 'kick', 'ban', 'tempban', 'unban', 'untimeout'];

const ACTION_LABELS = {
  warn: 'Warning',
  timeout: 'Timeout',
  kick: 'Kick',
  ban: 'Ban',
  tempban: 'Temp ban',
  ban_request: 'Ban request',
  delete_message: 'Delete message',
  remove_roles: 'Remove roles',
  unban: 'Unban',
  untimeout: 'Timeout removed',
};

const ACTION_TONES = {
  warn: 'warning',
  timeout: 'info',
  kick: 'warning',
  ban: 'error',
  tempban: 'error',
  ban_request: 'info',
  delete_message: 'muted',
  remove_roles: 'muted',
  unban: 'success',
  untimeout: 'success',
};

const APPROVAL_STATUS = {
  pending: ['Pending', 'warning'],
  evidence_requested: ['Evidence requested', 'info'],
  approved: ['Approved', 'success'],
  denied: ['Denied', 'error'],
  expired: ['Expired', 'muted'],
  modified: ['Modified', 'info'],
  escalated: ['Escalated', 'warning'],
};

const CASE_STATUS = {
  active: ['Active', 'success'],
  expired: ['Expired', 'muted'],
  revoked: ['Revoked', 'error'],
  pending: ['Pending', 'warning'],
};

const APPROVAL_TABS = [
  ['pending', 'Pending'],
  ['evidence', 'Evidence requested'],
  ['approved', 'Approved'],
  ['denied', 'Denied'],
  ['expired', 'Expired'],
  ['all', 'All'],
];

const APPROVAL_STATUS_QUERY = {
  pending: 'pending',
  evidence: 'evidence_requested',
  approved: 'approved',
  denied: 'denied',
  expired: 'expired',
  all: '',
};

const APPROVAL_KINDS = {
  approve: { label: 'Approve', action: 'approve', hint: 'Approving adds your approval. When enough moderators approve, the punishment is applied automatically.' },
  deny: { label: 'Deny', action: 'deny', hint: 'A denial cancels the request. The requesting moderator is told why.' },
  evidence: { label: 'Request more evidence', action: 'request_evidence', hint: 'The request stays pending and the requesting moderator is asked for more details.' },
  modify: { label: 'Modify punishment', action: 'modify', hint: 'Change the punishment before deciding. The new version is shown on the request.' },
  escalate: { label: 'Escalate', action: 'escalate', hint: 'Escalate to a higher approval level. More approvals are required before it applies.' },
};

const MOD_TABS = [
  ['active', 'Active punishments', 'shield-alert'],
  ['history', 'Case history', 'history'],
  ['warnings', 'Warnings', 'triangle-alert'],
  ['stats', 'Moderator stats', 'chart-column'],
];

const MOD_FILTERS = [
  ['all', 'Any status'],
  ['active', 'Active'],
  ['expired', 'Expired'],
  ['revoked', 'Revoked'],
];

const MOD_ACTIONS = [
  ['', 'Any action'],
  ...CASE_ACTIONS.slice(0, 5).map((action) => [action, ACTION_LABELS[action]]),
];

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

// A few layout rules live here because these blocks have no stylesheet of their own yet. They are
// CSSOM declarations (h() sets them through style.setProperty), never style attributes.
const ROW_STYLE = { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' };
const TOOLBAR_STYLE = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '12px', margin: '0 0 16px' };
const HEAD_STYLE = { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' };

// ---- Small helpers ----------------------------------------------------------------------------

const arr = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const int = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const isHttp = (value) => typeof value === 'string' && /^https?:\/\/[^\s<>"']+$/i.test(value.trim());
const badge = (label, tone = 'muted') => h('span', { class: `badge badge-${tone}` }, label);
const statusBadge = (table, status) => {
  const [label, tone] = table[status] ?? [String(status ?? 'Unknown').replace(/_/g, ' '), 'muted'];
  return badge(label, tone);
};
const actionBadge = (action) => badge(ACTION_LABELS[action] ?? String(action ?? 'Unknown'), ACTION_TONES[action] ?? 'muted');

function dateTitle(ms) {
  const value = Number(ms);
  return Number.isFinite(value) && value > 0 ? new Date(value).toLocaleString() : '';
}

function when(ms, fallback = '—') {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return h('span', { title: dateTitle(value) }, ago(value));
}

// Mirrors the bot's parseDuration so the preview and the validation agree.
function parseDurationText(input) {
  const value = String(input ?? '').toLowerCase().replace(/\s+/g, '');
  if (!/^(\d+[smhdw])+$/.test(value)) return null;
  let ms = 0;
  for (const [, amount, unit] of value.matchAll(/(\d+)([smhdw])/g)) ms += Number(amount) * UNIT_MS[unit];
  return ms > 0 && Number.isSafeInteger(ms) ? ms : null;
}

// Duration may arrive as milliseconds (the bot stores ms) or as a typed value like "30m".
function durationLabel(value, fallback = '—') {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const ms = Number(value);
    if (Number.isFinite(ms) && ms > 0) return duration(ms);
    return fallback;
  }
  const typed = text(value);
  if (!typed) return fallback;
  const ms = parseDurationText(typed);
  return ms ? duration(ms) : typed;
}

// The editor keeps durations as typed text, so a stored millisecond value converts back to one.
function durationInput(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const ms = Number(value);
    return Number.isFinite(ms) && ms > 0 ? duration(ms) : '';
  }
  return text(value);
}

function person(value) {
  if (typeof value === 'string') return { id: '', name: value || 'Unknown member', avatar: '' };
  const raw = value ?? {};
  return {
    id: String(raw.id ?? raw.userId ?? raw.user_id ?? ''),
    name: raw.name ?? raw.displayName ?? raw.username ?? raw.tag ?? (raw.id ? `Member ${raw.id}` : 'Unknown member'),
    avatar: raw.avatar ?? raw.avatarUrl ?? '',
  };
}

function attachmentList(value) {
  return arr(value).map((item) => {
    if (typeof item === 'string') return { url: item, name: item.split('/').pop() || 'Attachment' };
    return {
      url: item?.url ?? item?.proxyUrl ?? '',
      name: item?.name ?? item?.filename ?? 'Attachment',
      contentType: item?.contentType ?? '',
    };
  }).filter((item) => isHttp(item.url));
}

function evidenceListStyle() {
  return { listStyle: 'none', margin: '0', padding: '0', display: 'flex', flexWrap: 'wrap', gap: '10px' };
}

const EVIDENCE_TEXT_STYLE = { margin: '0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' };
const TIMELINE_STYLE = { listStyle: 'none', margin: '0', padding: '0', display: 'flex', flexDirection: 'column', gap: '14px' };

function skeleton(rows = 3) {
  const bar = (cls) => h('span', { class: `skel ${cls}` });
  return h('div', { class: 'skel-group', 'aria-busy': 'true' },
    h('p', { class: 'visually-hidden', role: 'status' }, 'Loading…'),
    bar('skel-title'),
    ...Array.from({ length: rows }, () => h('div', { class: 'skel-row' }, bar('skel-line'), bar('skel-control'))));
}

function emptyState(iconName, message, ...actions) {
  return h('div', { class: 'empty' },
    h('p', null, icon(iconName, 'icon'), h('span', null, message)),
    actions.length > 0 && h('div', { class: 'action-row' }, actions.filter(Boolean)));
}

// Animate a list that has just arrived. The flag is cleared so ordinary re-renders stay still.
function animateList(st, node, selector) {
  if (!st.animate) return;
  st.animate = false;
  queueMicrotask(() => staggerCards(node, selector));
}

function animatePanel(st, node) {
  if (!st.animatePanel) return;
  st.animatePanel = false;
  queueMicrotask(() => expandIn(node));
}

// ---- Reusable controls (not bound to the settings store) --------------------------------------

function switchField(id, label, hint, checked, onchange, { disabled = false } = {}) {
  return field({
    id,
    label,
    hint,
    control: h('input', {
      type: 'checkbox',
      role: 'switch',
      class: 'switch',
      id,
      checked,
      disabled,
      onchange: (e) => onchange(e.target.checked),
    }),
  });
}

function inputField({ id, label, hint, value, maxlength = 200, placeholder, type = 'text', oninput, onchange, disabled, mono, required }) {
  return field({
    id,
    label,
    hint,
    control: h('input', {
      class: `input${mono ? ' mono' : ''}`,
      id,
      type,
      maxlength: type === 'number' ? null : maxlength,
      min: type === 'number' ? 1 : null,
      max: type === 'number' ? 1000 : null,
      placeholder,
      value: value ?? '',
      disabled,
      required,
      autocomplete: 'off',
      spellcheck: 'false',
      oninput,
      onchange,
    }),
  });
}

function textareaField({ id, label, hint, value, rows = 3, maxlength = 500, placeholder, oninput, disabled }) {
  return field({
    id,
    label,
    hint,
    stacked: true,
    control: h('textarea', {
      class: 'input',
      id,
      rows,
      maxlength,
      placeholder,
      value: value ?? '',
      disabled,
      spellcheck: 'true',
      oninput,
    }),
  });
}

function numberField({ id, label, hint, value, min = 1, max = 365, oninput, disabled }) {
  return field({
    id,
    label,
    hint,
    control: h('input', {
      class: 'input input-number mono',
      id,
      type: 'number',
      min,
      max,
      step: 1,
      inputmode: 'numeric',
      value: value ?? '',
      disabled,
      required: true,
      oninput,
    }),
  });
}

function channelPick(ctx, { id, label, hint, value, onchange, none = 'Use the moderation log', disabled }) {
  const control = h('select', {
    class: 'select',
    id,
    disabled,
    onchange: (e) => onchange(e.target.value || null),
  },
  none !== null && h('option', { value: '' }, none),
  channelOptions(ctx.data));
  control.value = value ?? '';
  return field({ id, label, hint, control });
}

// Roles shown as removable chips with a dropdown to add more. Roles the bot cannot manage stay
// selectable here: the server rejects them with a readable message.
function roleChips(ctx, { id, label, hint, values, onchange, max = 25, disabled, none = 'Add a role…' }) {
  const options = roleOptions(ctx.data);
  const byId = new Map(options.map((o) => [o.value, o]));
  const selected = arr(values).filter((v) => typeof v === 'string' && v);
  const chips = h('ul', { class: 'chips', 'aria-label': label }, selected.map((roleId) => {
    const option = byId.get(roleId);
    const name = option?.label ?? `Missing role (${roleId})`;
    return h('li', { class: 'chip' },
      option?.color && h('span', { class: 'chip-dot', style: { '--dot': option.color } }),
      h('span', null, name),
      h('button', {
        type: 'button',
        class: 'chip-x',
        disabled,
        'aria-label': `Remove ${name}`,
        onclick: () => onchange(selected.filter((v) => v !== roleId)),
      }, icon('x', 'icon icon-xs')));
  }));
  const available = options.filter((o) => !o.disabled && !selected.includes(o.value));
  const full = selected.length >= max;
  const add = h('select', {
    class: 'select',
    id,
    disabled: disabled || full || available.length === 0,
    onchange: (e) => {
      const value = e.target.value;
      if (value && !selected.includes(value)) onchange([...selected, value]);
    },
  },
  h('option', { value: '' }, full ? `Limit of ${max} reached` : available.length === 0 ? 'No more roles' : none),
  available.map((o) => h('option', { value: o.value }, o.label)));
  return field({
    id,
    label,
    hint,
    stacked: true,
    control: [selected.length > 0 && chips, add],
  });
}

function quickDurations(onPick) {
  return h('div', { class: 'tokens', role: 'group', 'aria-label': 'Common durations' },
    DURATION_CHOICES.map((choice) => h('button', {
      type: 'button',
      class: 'token',
      onclick: () => onPick(choice),
    }, choice)));
}

// ---- Previews shared by the cards -------------------------------------------------------------

function refusalReason(list, rolesById) {
  return arr(list).map((id) => rolesById.get(id) ?? id).join(', ');
}

// ---- 1. Punishment presets -------------------------------------------------------------------

function presetsState(ctx) {
  return (ctx.ui.modPresets ??= {
    loaded: false,
    loading: false,
    error: null,
    presets: [],
    escalation: { enabled: false, pointExpiryDays: 90, rules: [] },
    editingId: null,
    form: null,
    busy: false,
    confirmDelete: null,
    animate: false,
    animatePanel: false,
  });
}

function normalizePreset(raw) {
  const preset = raw ?? {};
  const flagged = PRESET_ACTIONS.filter((action) => preset[action] === true);
  const actions = arr(preset.actions).filter((a) => typeof a === 'string' && a);
  return {
    id: String(preset.id ?? ''),
    name: text(preset.name) || 'Untitled preset',
    description: text(preset.description),
    reason: text(preset.reason),
    actions: actions.length > 0 ? actions : flagged,
    duration: preset.duration ?? preset.durationMs ?? null,
    autoDelete: Boolean(preset.deleteMessage ?? preset.autoDelete),
    dm: Boolean(preset.notifyUser ?? preset.dm ?? preset.notifyDm ?? preset.notify ?? true),
    requiredRoles: arr(preset.modRoles ?? preset.requiredRoles ?? preset.moderatorRoles),
    exemptRoles: arr(preset.exemptRoles),
    requireApproval: Boolean(preset.requireApproval),
    logChannel: preset.logChannelId ?? preset.logChannel ?? null,
    warningPoints: int(preset.points ?? preset.warningPoints, 0),
    escalation: Boolean(preset.escalate ?? preset.escalation),
    enabled: preset.enabled !== false,
  };
}

function normalizeEscalation(raw) {
  const value = raw ?? {};
  return {
    enabled: Boolean(value.enabled),
    pointExpiryDays: int(value.pointExpiryDays ?? value.expiryDays, 90),
    rules: arr(value.rules).map((rule) => ({
      points: int(rule.points ?? rule.threshold, 1),
      action: text(rule.action) || 'timeout',
      duration: rule.duration ?? null,
      reason: text(rule.reason),
    })),
  };
}

function emptyPresetForm() {
  return {
    name: '',
    description: '',
    reason: '',
    actions: ['warn'],
    duration: '',
    autoDelete: false,
    dm: true,
    requiredRoles: [],
    exemptRoles: [],
    requireApproval: false,
    logChannel: null,
    warningPoints: 0,
    escalation: false,
  };
}

function formFromPreset(preset) {
  return {
    name: preset.name,
    description: preset.description,
    reason: preset.reason,
    actions: [...preset.actions],
    duration: durationInput(preset.duration),
    autoDelete: preset.autoDelete,
    dm: Boolean(preset.dm),
    requiredRoles: [...preset.requiredRoles],
    exemptRoles: [...preset.exemptRoles],
    requireApproval: preset.requireApproval,
    logChannel: preset.logChannel,
    warningPoints: preset.warningPoints,
    escalation: preset.escalation,
  };
}

function presetBody(form) {
  const duration = form.duration.trim();
  return {
    name: form.name.trim(),
    description: form.description.trim(),
    reason: form.reason.trim(),
    actions: form.actions,
    durationMs: duration ? parseDurationText(duration) : null,
    deleteMessage: Boolean(form.autoDelete),
    notifyUser: Boolean(form.dm),
    modRoles: form.requiredRoles,
    exemptRoles: form.exemptRoles,
    requireApproval: Boolean(form.requireApproval),
    logChannelId: form.logChannel || null,
    points: int(form.warningPoints, 0),
    escalate: Boolean(form.escalation),
  };
}

async function loadPresets(ctx, st, { quiet = false } = {}) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  if (!quiet) ctx.refresh();
  try {
    const res = await ctx.fetch('/punishments/presets');
    st.presets = arr(res?.presets).map(normalizePreset);
    st.escalation = normalizeEscalation(res?.escalation);
    st.loaded = true;
    st.animate = true;
  } catch (error) {
    st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

async function savePreset(ctx, st) {
  const form = st.form;
  if (!form || st.busy) return;
  if (!form.name.trim()) {
    ctx.toast('Give this preset a name.', 'error');
    document.getElementById('preset-name')?.focus();
    return;
  }
  if (form.actions.length === 0) {
    ctx.toast('Pick at least one action for this preset.', 'error');
    return;
  }
  if ((form.actions.includes('timeout') || form.actions.includes('tempban')) && !form.duration.trim()) {
    ctx.toast('Timeouts and temp bans need a duration, like 30m or 24h.', 'error');
    document.getElementById('preset-duration')?.focus();
    return;
  }
  if (form.duration.trim() && !parseDurationText(form.duration)) {
    ctx.toast('Use a duration like 30m, 12h or 7d.', 'error');
    document.getElementById('preset-duration')?.focus();
    return;
  }

  const wasNew = !st.editingId || st.editingId === 'new';
  const label = form.name.trim();
  st.busy = true;
  ctx.refresh();
  try {
    const res = wasNew
      ? await ctx.post('/punishments/presets', presetBody(form))
      : await ctx.put(`/punishments/presets/${encodeURIComponent(st.editingId)}`, presetBody(form));
    if (arr(res?.presets).length > 0) {
      st.presets = arr(res.presets).map(normalizePreset);
    } else if (res?.preset) {
      const saved = normalizePreset(res.preset);
      st.presets = wasNew
        ? [...st.presets, saved]
        : st.presets.map((p) => (p.id === saved.id ? saved : p));
    } else {
      await loadPresets(ctx, st, { quiet: true });
    }
    st.loaded = true;
    st.editingId = null;
    st.form = null;
    st.animate = true;
    ctx.toast(wasNew ? `Preset “${label}” created.` : `Preset “${label}” saved.`, 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

async function togglePreset(ctx, st, preset, enabled) {
  if (st.busy) return;
  st.busy = true;
  const previous = preset.enabled;
  preset.enabled = enabled;
  ctx.refresh();
  try {
    const res = await ctx.put(`/punishments/presets/${encodeURIComponent(preset.id)}`, { enabled });
    if (arr(res?.presets).length > 0) st.presets = arr(res.presets).map(normalizePreset);
    else if (res?.preset) {
      const saved = normalizePreset(res.preset);
      st.presets = st.presets.map((p) => (p.id === saved.id ? saved : p));
    }
    ctx.toast(`“${preset.name}” is now ${enabled ? 'on' : 'off'}.`, 'success');
  } catch (error) {
    preset.enabled = previous;
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

async function deletePreset(ctx, st, preset) {
  if (st.busy) return;
  st.busy = true;
  st.confirmDelete = null;
  ctx.refresh();
  try {
    const res = await ctx.del(`/punishments/presets/${encodeURIComponent(preset.id)}`);
    st.presets = arr(res?.presets).length > 0
      ? arr(res.presets).map(normalizePreset)
      : st.presets.filter((p) => p.id !== preset.id);
    if (st.editingId === preset.id) {
      st.editingId = null;
      st.form = null;
    }
    ctx.toast(`Preset “${preset.name}” deleted.`, 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

async function movePreset(ctx, st, index, direction) {
  if (st.busy) return;
  const next = [...st.presets];
  const target = index + direction;
  if (target < 0 || target >= next.length) return;
  [next[index], next[target]] = [next[target], next[index]];
  const previous = st.presets;
  st.presets = next;
  st.busy = true;
  ctx.refresh();
  try {
    const res = await ctx.post('/punishments/presets/reorder', { ids: next.map((p) => p.id) });
    if (arr(res?.presets).length > 0) st.presets = arr(res.presets).map(normalizePreset);
  } catch (error) {
    st.presets = previous;
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

async function seedPresets(ctx, st) {
  if (st.busy) return;
  st.busy = true;
  ctx.refresh();
  try {
    const res = await ctx.post('/punishments/presets/seed', {});
    st.presets = arr(res?.presets).map(normalizePreset);
    st.loaded = true;
    st.animate = true;
    ctx.toast(`${number(st.presets.length)} starter presets added.`, 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

function presetCard(ctx, st, preset, index) {
  const enabled = preset.enabled !== false;
  const roles = new Map(roleOptions(ctx.data).map((o) => [o.value, o.label]));
  const requires = refusalReason(preset.requiredRoles, roles);
  const exempts = refusalReason(preset.exemptRoles, roles);
  const facts = [
    preset.actions.length > 0
      ? h('span', { class: 'badge-row', style: ROW_STYLE }, preset.actions.map((action) => {
        const suffix = action === 'timeout' && preset.duration ? ` ${durationLabel(preset.duration)}` : '';
        return badge(`${ACTION_LABELS[action] ?? action}${suffix}`, ACTION_TONES[action] ?? 'muted');
      }))
      : badge('No action yet', 'muted'),
    preset.requireApproval && badge('Requires approval', 'warning'),
    preset.warningPoints > 0 && badge(`+${preset.warningPoints} pts`, 'info'),
    preset.escalation && badge('Escalates', 'info'),
    preset.autoDelete && badge('Auto-deletes message', 'muted'),
    preset.dm === false && badge('No DM', 'muted'),
  ].filter(Boolean);

  return h('article', { class: `preset-card${enabled ? '' : ' is-disabled'}`, 'data-preset': preset.id },
    h('div', { class: 'preset-head' },
      h('span', { class: 'preset-grip', 'aria-hidden': 'true' }, icon('grip-vertical', 'icon icon-xs')),
      h('div', { class: 'preset-text' },
        h('p', { class: 'preset-name' }, preset.name, !enabled && h('span', { class: 'preset-off' }, 'Off')),
        preset.description && h('p', { class: 'field-hint' }, preset.description)),
      h('div', { class: 'preset-tools' },
        h('label', { class: 'preset-toggle', for: `preset-on-${index}` },
          h('span', { class: 'visually-hidden' }, `Enable ${preset.name}`),
          h('input', {
            type: 'checkbox',
            role: 'switch',
            class: 'switch',
            id: `preset-on-${index}`,
            checked: enabled,
            disabled: st.busy,
            onchange: (e) => togglePreset(ctx, st, preset, e.target.checked),
          })),
        button(null, {
          kind: 'ghost',
          small: true,
          icon: 'chevron-up',
          aria: `Move ${preset.name} up`,
          disabled: st.busy || index === 0,
          onclick: () => movePreset(ctx, st, index, -1),
        }),
        button(null, {
          kind: 'ghost',
          small: true,
          icon: 'chevron-down',
          aria: `Move ${preset.name} down`,
          disabled: st.busy || index === st.presets.length - 1,
          onclick: () => movePreset(ctx, st, index, 1),
        }),
        button(null, {
          kind: 'secondary',
          small: true,
          icon: 'pencil',
          aria: `Edit ${preset.name}`,
          disabled: st.busy,
          onclick: () => {
            st.editingId = preset.id;
            st.form = formFromPreset(preset);
            st.animatePanel = true;
            ctx.refresh({ focus: 'preset-name' });
          },
        }),
        st.confirmDelete === preset.id
          ? h('div', { class: 'action-row preset-confirm' },
            button('Delete', {
              kind: 'secondary',
              small: true,
              icon: 'trash-2',
              disabled: st.busy,
              onclick: () => deletePreset(ctx, st, preset),
            }),
            button('Cancel', {
              kind: 'ghost',
              small: true,
              onclick: () => {
                st.confirmDelete = null;
                ctx.refresh();
              },
            }))
          : button(null, {
            kind: 'ghost',
            small: true,
            icon: 'trash-2',
            aria: `Delete ${preset.name}`,
            disabled: st.busy,
            onclick: () => {
              st.confirmDelete = preset.id;
              ctx.refresh();
            },
          }))),
    h('div', { class: 'preset-badges', style: ROW_STYLE }, facts),
    (preset.reason || requires || exempts) && h('div', { class: 'preset-meta' },
      preset.reason && h('p', { class: 'field-hint' }, h('span', { class: 'mono' }, 'Reason: '), preset.reason),
      requires && h('p', { class: 'field-hint' }, h('span', { class: 'mono' }, 'Only roles: '), requires),
      exempts && h('p', { class: 'field-hint' }, h('span', { class: 'mono' }, 'Exempt roles: '), exempts)));
}

function presetEditor(ctx, st) {
  const form = st.form;
  if (!form) return null;
  const isNew = !st.editingId || st.editingId === 'new';
  const set = (patch) => {
    Object.assign(form, patch);
  };
  const rerender = () => ctx.refresh();

  const durationInputNode = h('input', {
    class: 'input mono',
    id: 'preset-duration',
    type: 'text',
    maxlength: 20,
    placeholder: '30m',
    value: form.duration,
    disabled: st.busy,
    autocomplete: 'off',
    spellcheck: 'false',
    oninput: (e) => set({ duration: e.target.value }),
  });

  const pointsInput = h('input', {
    class: 'input input-number mono',
    id: 'preset-points',
    type: 'number',
    min: 0,
    max: 100,
    step: 1,
    inputmode: 'numeric',
    value: String(form.warningPoints ?? 0),
    disabled: st.busy,
    oninput: (e) => set({ warningPoints: Number.isNaN(e.target.valueAsNumber) ? 0 : clamp(e.target.valueAsNumber, 0, 100) }),
  });

  const actions = h('div', { class: 'checks', role: 'group', 'aria-label': 'Actions this preset runs' },
    PRESET_ACTIONS.map((action) => {
      const id = `preset-action-${action}`;
      return h('label', { class: 'check', for: id },
        h('input', {
          type: 'checkbox',
          id,
          checked: form.actions.includes(action),
          disabled: st.busy,
          onchange: (e) => {
            set({
              actions: e.target.checked
                ? [...form.actions, action].filter((v, i, list) => list.indexOf(v) === i)
                : form.actions.filter((v) => v !== action),
            });
            rerender();
          },
        }),
        h('span', null, ACTION_LABELS[action] ?? action));
    }));

  const panel = group(
    isNew ? 'New preset' : `Edit “${form.name || 'preset'}”`,
    'A preset is one click for your whole team. Pick what it does, who may run it, and whether it needs a second moderator.',
    inputField({
      id: 'preset-name',
      label: 'Name',
      hint: 'Shown on the picker in Discord and on this page.',
      value: form.name,
      maxlength: 60,
      required: true,
      disabled: st.busy,
      oninput: (e) => set({ name: e.target.value }),
    }),
    inputField({
      id: 'preset-description',
      label: 'Description',
      hint: 'One line about when to use it.',
      value: form.description,
      maxlength: 160,
      placeholder: 'For repeated rule breaking after a warning',
      disabled: st.busy,
      oninput: (e) => set({ description: e.target.value }),
    }),
    textareaField({
      id: 'preset-reason',
      label: 'Default reason',
      hint: 'Sent to the member and written in the mod log. The moderator can still change it.',
      value: form.reason,
      rows: 2,
      maxlength: 500,
      placeholder: 'Breaking the server rules',
      disabled: st.busy,
      oninput: (e) => set({ reason: e.target.value }),
    }),
    field({
      id: 'preset-actions',
      label: 'Actions',
      hint: 'Every action runs in one go, in the order shown on the card.',
      stacked: true,
      control: actions,
    }),
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'field-text' },
        h('label', { class: 'field-label', for: 'preset-duration' }, 'Duration'),
        h('p', { class: 'field-hint' }, 'For timeouts and temp bans. Use a length like 30m, 12h or 7d.')),
      h('div', { class: 'field-control' },
        durationInputNode,
        quickDurations((choice) => {
          durationInputNode.value = choice;
          set({ duration: choice });
        }))),
    field({
      id: 'preset-points',
      label: 'Warning points',
      hint: 'Added to the member when this preset runs. Escalation rules use these points.',
      control: h('div', { class: 'with-unit' }, pointsInput, h('span', { class: 'unit' }, 'pts')),
    }),
    switchField('preset-auto-delete', 'Delete the message and nearby messages', 'Removes recent messages from the channel when the preset runs.', form.autoDelete, (checked) => {
      set({ autoDelete: checked });
    }, { disabled: st.busy }),
    switchField('preset-dm', 'Send the member a DM', 'Tells the member what happened, the reason and how long it lasts.', form.dm, (checked) => {
      set({ dm: checked });
    }, { disabled: st.busy }),
    switchField('preset-approval', 'Require approval', 'A second moderator approves this punishment before it applies.', form.requireApproval, (checked) => {
      set({ requireApproval: checked });
      rerender();
    }, { disabled: st.busy }),
    switchField('preset-escalation', 'Opt in to automatic escalation', 'Lets the escalation rules below upgrade this preset when the member has enough points.', form.escalation, (checked) => {
      set({ escalation: checked });
    }, { disabled: st.busy }),
    roleChips(ctx, {
      id: 'preset-required',
      label: 'Required moderator roles',
      hint: 'Only these roles may run this preset. Empty means anyone with the moderation permission.',
      values: form.requiredRoles,
      disabled: st.busy,
      onchange: (next) => {
        set({ requiredRoles: next });
        rerender();
      },
    }),
    roleChips(ctx, {
      id: 'preset-exempt',
      label: 'Exempt roles',
      hint: 'Members with these roles are never punished by this preset.',
      values: form.exemptRoles,
      disabled: st.busy,
      onchange: (next) => {
        set({ exemptRoles: next });
        rerender();
      },
    }),
    channelPick(ctx, {
      id: 'preset-log',
      label: 'Custom log channel',
      hint: 'Where this preset writes its log entry.',
      value: form.logChannel,
      none: 'Use the moderation log',
      disabled: st.busy,
      onchange: (channelId) => set({ logChannel: channelId }),
    }),
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'action-row' },
        button(st.busy ? 'Saving…' : isNew ? 'Create preset' : 'Save preset', {
          kind: 'primary',
          icon: 'check',
          disabled: st.busy,
          onclick: () => savePreset(ctx, st),
        }),
        button('Cancel', {
          kind: 'ghost',
          disabled: st.busy,
          onclick: () => {
            st.editingId = null;
            st.form = null;
            ctx.refresh();
          },
        }))));

  animatePanel(st, panel);
  return panel;
}

function escalationSection(ctx, st) {
  const escalation = st.escalation;
  const rules = escalation.rules;

  const ruleCards = rules.map((rule, index) => {
    const actionSelect = h('select', {
      class: 'select',
      id: `escalation-action-${index}`,
      disabled: st.busy,
      onchange: (e) => {
        rule.action = e.target.value;
      },
    }, ESCALATION_ACTIONS.map((action) => h('option', { value: action }, ACTION_LABELS[action] ?? action)));
    actionSelect.value = rule.action;

    return h('div', { class: 'escalation-rule' },
      h('div', { class: 'escalation-grid', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '12px' } },
        field({
          id: `escalation-points-${index}`,
          label: `Rule ${index + 1}: at how many points?`,
          compact: true,
          control: h('input', {
            class: 'input input-number mono',
            id: `escalation-points-${index}`,
            type: 'number',
            min: 1,
            max: 1000,
            step: 1,
            inputmode: 'numeric',
            value: String(rule.points ?? 1),
            disabled: st.busy,
            oninput: (e) => {
              rule.points = Number.isNaN(e.target.valueAsNumber) ? 1 : clamp(e.target.valueAsNumber, 1, 1000);
            },
          }),
        }),
        field({
          id: `escalation-action-${index}`,
          label: 'Then run',
          compact: true,
          control: actionSelect,
        }),
        field({
          id: `escalation-duration-${index}`,
          label: 'Duration',
          compact: true,
          control: h('input', {
            class: 'input mono',
            id: `escalation-duration-${index}`,
            type: 'text',
            maxlength: 20,
            placeholder: '7d',
            value: durationInput(rule.duration),
            disabled: st.busy,
            autocomplete: 'off',
            spellcheck: 'false',
            oninput: (e) => {
              rule.duration = e.target.value;
            },
          }),
        })),
      field({
        id: `escalation-reason-${index}`,
        label: 'Reason',
        compact: true,
        control: h('input', {
          class: 'input',
          id: `escalation-reason-${index}`,
          type: 'text',
          maxlength: 200,
          placeholder: 'Repeated rule breaking',
          value: rule.reason,
          disabled: st.busy,
          autocomplete: 'off',
          oninput: (e) => {
            rule.reason = e.target.value;
          },
        }),
      }),
      h('div', { class: 'action-row' },
        button(null, {
          kind: 'ghost',
          small: true,
          icon: 'trash-2',
          aria: `Remove escalation rule ${index + 1}`,
          disabled: st.busy,
          onclick: () => {
            escalation.rules = rules.filter((_, i) => i !== index);
            ctx.refresh();
          },
        })));
  });

  const saveEscalation = async () => {
    if (st.busy) return;
    for (const [index, rule] of escalation.rules.entries()) {
      if (rule.duration && !parseDurationText(rule.duration) && !/^\d+$/.test(String(rule.duration))) {
        ctx.toast(`Rule ${index + 1}: use a duration like 30m, 12h or 7d.`, 'error');
        document.getElementById(`escalation-duration-${index}`)?.focus();
        return;
      }
    }
    st.busy = true;
    ctx.refresh();
    try {
      const res = await ctx.put('/punishments/escalation', {
        enabled: escalation.enabled,
        pointExpiryDays: int(escalation.pointExpiryDays, 90),
        rules: escalation.rules.map((rule) => ({
          points: int(rule.points, 1),
          action: rule.action,
          duration: text(String(rule.duration ?? '')),
          reason: text(rule.reason),
        })),
      });
      if (res?.escalation) st.escalation = normalizeEscalation(res.escalation);
      ctx.toast('Escalation saved.', 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.busy = false;
      ctx.refresh();
    }
  };

  return group(
    'Automatic punishment escalation',
    'When a member keeps breaking the rules, the next preset upgrades itself. Off until you switch it on.',
    switchField('escalation-enabled', 'Enable automatic escalation', 'Warnings add points. Once a member passes a threshold, the matching rule runs instead of the base preset.', escalation.enabled, (checked) => {
      escalation.enabled = checked;
      ctx.refresh();
    }, { disabled: st.busy }),
    numberField({
      id: 'escalation-expiry',
      label: 'Points expire after',
      hint: 'Points older than this stop counting, so members get a fresh start.',
      value: escalation.pointExpiryDays,
      min: 1,
      max: 3650,
      disabled: st.busy,
      oninput: (e) => {
        escalation.pointExpiryDays = Number.isNaN(e.target.valueAsNumber) ? 90 : clamp(e.target.valueAsNumber, 1, 3650);
      },
    }),
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'field-text' },
        h('p', { class: 'field-label' }, 'Escalation rules'),
        h('p', { class: 'field-hint' }, 'Checked from the lowest threshold up. The first rule the member reaches is the one that runs.')),
      h('div', { class: 'field-control escalation-list' },
        rules.length > 0
          ? ruleCards
          : h('p', { class: 'empty' }, 'No escalation rules yet. Add one to upgrade a punishment at 3 points, 6 points, and so on.'),
        h('div', { class: 'action-row' },
          button('Add a rule', {
            kind: 'secondary',
            small: true,
            icon: 'plus',
            disabled: st.busy || rules.length >= MAX_ESCALATION_RULES,
            onclick: () => {
              escalation.rules = [...rules, { points: (rules.at(-1)?.points ?? 0) + 3, action: 'timeout', duration: '24h', reason: '' }];
              ctx.refresh();
            },
          }),
          rules.length >= MAX_ESCALATION_RULES && h('p', { class: 'field-hint' }, `Up to ${MAX_ESCALATION_RULES} rules.`)))),
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'action-row' },
        button(st.busy ? 'Saving…' : 'Save escalation', {
          kind: 'primary',
          icon: 'check',
          disabled: st.busy,
          onclick: saveEscalation,
        }),
        h('p', { class: 'field-hint' }, escalation.enabled ? 'Escalation is on.' : 'Escalation is off until you switch it on.'))));
}

export const punishmentPresetsPage = {
  key: 'punishments',
  module: 'moderation',
  label: 'Punishment Presets',
  icon: 'gavel',
  group: 'Safety',
  intro: 'Your team’s usual punishments, ready in one click. Presets can require approval, add warning points and upgrade themselves as a member keeps breaking the rules.',
  render(ctx) {
    const st = presetsState(ctx);
    if (!st.loaded && !st.loading && !st.error) loadPresets(ctx, st);

    const toolbar = h('div', { class: 'mod-toolbar', style: TOOLBAR_STYLE },
      h('p', { class: 'field-hint' },
        st.error && !st.loaded
          ? 'Presets could not be loaded.'
          : st.loaded
            ? `${number(st.presets.length)} / ${number(MAX_PRESETS)} presets${st.presets.filter((p) => p.enabled).length !== st.presets.length
              ? ` · ${number(st.presets.filter((p) => p.enabled).length)} on`
              : ''}`
            : 'Loading presets…'),
      h('div', { class: 'action-row' },
        st.presets.length === 0 && st.loaded && button('Load starter presets', {
          kind: 'secondary',
          icon: 'sparkles',
          disabled: st.busy,
          onclick: () => seedPresets(ctx, st),
        }),
        button('Refresh', {
          kind: 'ghost',
          small: true,
          icon: st.loading ? 'loader-circle' : 'refresh-cw',
          disabled: st.loading,
          onclick: () => loadPresets(ctx, st),
        }),
        button('New preset', {
          kind: 'primary',
          icon: 'plus',
          disabled: st.busy || st.presets.length >= MAX_PRESETS,
          onclick: () => {
            st.editingId = 'new';
            st.form = emptyPresetForm();
            st.animatePanel = true;
            ctx.refresh({ focus: 'preset-name' });
          },
        })));

    const list = h('section', { class: 'group' },
      h('header', { class: 'group-head' },
        h('h2', { class: 'group-title pixel' }, 'Presets'),
        h('p', { class: 'group-intro' }, 'Order matters: presets are offered in Discord in this order. The switch stops a preset from being offered without deleting it.')),
      h('div', { class: 'group-body' },
        st.presets.length > 0
          ? h('div', { class: 'preset-list' }, st.presets.map((preset, index) => presetCard(ctx, st, preset, index)))
          : h('div', { class: 'field field-stacked' },
            emptyState('gavel', st.error
              ? 'Presets could not be loaded. Try again with the button above.'
              : st.loaded
                ? 'No presets yet. Start from the starter set, then change the wording and the limits to fit your server.'
                : 'Loading presets…'))));

    const editor = presetEditor(ctx, st);
    animateList(st, list, '.preset-card');

    return h('div', { class: 'mod-page' },
      st.error && alert('error', 'triangle-alert', st.error,
        h('div', { class: 'action-row' }, button('Try again', {
          kind: 'secondary',
          small: true,
          icon: 'refresh-cw',
          onclick: () => loadPresets(ctx, st),
        }))),
      !st.loaded && st.loading ? skeleton(3) : [toolbar, list],
      editor,
      escalationSection(ctx, st));
  },
};

// ---- 2. Approval requests --------------------------------------------------------------------

function approvalsState(ctx) {
  return (ctx.ui.modApprovals ??= {
    loaded: false,
    loading: false,
    error: null,
    approvals: [],
    config: null,
    status: 'pending',
    action: {},
    busy: false,
    animate: false,
    animatePanel: false,
    settingsOpen: false,
  });
}

function normalizeApproval(raw) {
  const item = raw ?? {};
  const approvals = arr(item.approvals).filter(Boolean);
  const evidence = item.evidence ?? item.originalMessage ?? item.message ?? null;
  return {
    id: String(item.id ?? item.approvalId ?? item.caseRef ?? ''),
    caseRef: item.caseRef ?? item.caseId ?? item.id ?? '—',
    status: text(item.status) || 'pending',
    action: item.action ?? item.punishment?.action ?? item.requested?.action ?? 'ban',
    duration: item.duration ?? item.punishment?.duration ?? item.requested?.duration ?? null,
    reason: text(item.reason ?? item.punishment?.reason ?? ''),
    accused: person(item.accused ?? item.target ?? item.user ?? item.member),
    moderator: person(item.moderator ?? item.requestedBy ?? item.mod ?? item.createdBy),
    approvedCount: int(item.approvedCount ?? approvals.length, 0),
    requiredApprovals: int(item.requiredApprovals ?? item.required ?? item.requiredCount, 2),
    approvers: approvals.map(person),
    evidence: evidence && typeof evidence === 'object' ? {
      content: text(evidence.content ?? evidence.text ?? ''),
      channelId: evidence.channelId ?? evidence.channel ?? null,
      messageId: evidence.messageId ?? evidence.message ?? null,
      attachments: attachmentList(evidence.attachments ?? evidence.files),
    } : null,
    previousCases: int(item.previousCases ?? item.historyCount ?? arr(item.history).length, 0),
    notes: text(item.notes ?? item.note ?? ''),
    modified: item.modifiedPunishment ?? null,
    createdAt: item.createdAt ?? item.created_at ?? null,
    expiresAt: item.expiresAt ?? item.expires_at ?? null,
  };
}

function normalizeApprovalConfig(raw) {
  const config = raw ?? {};
  return {
    channel: config.channelId ?? config.channel ?? config.approvalChannel ?? null,
    roles: arr(config.approvalRoles ?? config.roles),
    standardApprovals: clamp(int(config.requiredApprovals ?? config.standardApprovals ?? config.standardRequired ?? 1, 1), 1, 5),
    seriousApprovals: clamp(int(config.seriousRequiredApprovals ?? config.seriousApprovals ?? config.seriousRequired ?? 2, 2), 1, 5),
    expiryHours: clamp(int(config.expirationHours ?? config.expiryHours ?? config.requestExpiryHours ?? 24, 24), 1, 336),
    reminderHours: clamp(int(config.reminderHours ?? config.reminderIntervalHours ?? 6, 6), 1, 168),
    requireBans: Boolean(config.requireApprovalForBan ?? config.requireBans),
    requireKicks: Boolean(config.requireApprovalForKick ?? config.requireKicks),
    adminOverride: Boolean(config.allowSelfApprovalAdmin ?? config.adminOverride),
  };
}

async function loadApprovals(ctx, st, { quiet = false } = {}) {
  if (st.loading) return;
  st.loading = true;
  st.error = null;
  if (!quiet) ctx.refresh();
  try {
    const status = APPROVAL_STATUS_QUERY[st.status] ?? '';
    const query = status ? `?status=${encodeURIComponent(status)}` : '';
    const res = await ctx.fetch(`/approvals${query}`);
    st.approvals = arr(res?.approvals).map(normalizeApproval);
    if (res?.config) st.config = normalizeApprovalConfig(res.config);
    st.loaded = true;
    st.animate = true;
  } catch (error) {
    st.error = error.message;
  } finally {
    st.loading = false;
    ctx.refresh();
  }
}

async function saveApprovalConfig(ctx, st) {
  if (!st.config || st.busy) return;
  st.busy = true;
  ctx.refresh();
  try {
    const res = await ctx.put('/approvals/config', {
      channelId: st.config.channel || null,
      approvalRoles: st.config.roles,
      requiredApprovals: st.config.standardApprovals,
      seriousRequiredApprovals: st.config.seriousApprovals,
      expirationHours: st.config.expiryHours,
      reminderHours: st.config.reminderHours,
      requireApprovalForBan: st.config.requireBans,
      requireApprovalForKick: st.config.requireKicks,
      allowSelfApprovalAdmin: st.config.adminOverride,
    });
    if (res?.config) st.config = normalizeApprovalConfig(res.config);
    ctx.toast('Approval settings saved.', 'success');
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

function openApprovalAction(st, approval, kind) {
  st.action[approval.id] = {
    kind,
    reason: '',
    action: approval.action,
    duration: durationInput(approval.duration),
    busy: false,
  };
}

async function submitApprovalAction(ctx, st, approval) {
  const draft = st.action[approval.id];
  if (!draft || draft.busy) return;
  const kind = APPROVAL_KINDS[draft.kind];
  if (!kind) return;
  if ((draft.kind === 'deny' || draft.kind === 'evidence' || draft.kind === 'escalate') && !draft.reason.trim()) {
    ctx.toast(draft.kind === 'deny' ? 'Say why this request is denied.' : 'Add a short note for the requesting moderator.', 'error');
    document.getElementById(`approval-reason-${approval.id}`)?.focus();
    return;
  }
  if ((draft.kind === 'modify' || draft.kind === 'escalate') && draft.duration.trim() && !parseDurationText(draft.duration)) {
    ctx.toast('Use a duration like 30m, 12h or 7d.', 'error');
    document.getElementById(`approval-duration-${approval.id}`)?.focus();
    return;
  }

  draft.busy = true;
  ctx.refresh();
  try {
    const body = {
      action: kind.action,
      reason: draft.reason.trim(),
      modifiedPunishment: draft.kind === 'modify' || draft.kind === 'escalate'
        ? { action: draft.action, duration: draft.duration.trim() }
        : undefined,
    };
    const res = await ctx.post(`/approvals/${encodeURIComponent(approval.id)}/act`, body);
    const updated = res?.approval ? normalizeApproval(res.approval) : null;
    if (updated) st.approvals = st.approvals.map((a) => (a.id === updated.id ? updated : a));
    delete st.action[approval.id];
    const settled = { approve: 'Approval recorded.', deny: 'Request denied.', evidence: 'Asked for more evidence.', modify: 'Punishment updated.', escalate: 'Request escalated.' };
    ctx.toast(settled[draft.kind] ?? 'Done.', 'success');
    await loadApprovals(ctx, st, { quiet: true });
  } catch (error) {
    draft.busy = false;
    ctx.toast(error.message, 'error');
    ctx.refresh();
  }
}

function approvalEvidenceBox(ctx, approval) {
  const evidence = approval.evidence;
  const links = evidence?.attachments ?? [];
  const channelName = evidence?.channelId ? `#${ctx.channel(evidence.channelId) ?? 'deleted-channel'}` : null;
  const jump = evidence?.channelId && evidence?.messageId
    ? `https://discord.com/channels/${ctx.data.guild.id}/${evidence.channelId}/${evidence.messageId}`
    : null;

  if (!evidence || (!evidence.content && links.length === 0)) {
    return h('div', { class: 'evidence-box evidence-empty' },
      h('p', { class: 'field-hint' }, 'No original message was attached to this request.'));
  }

  return h('div', { class: 'evidence-box' },
    h('p', { class: 'evidence-head' },
      icon('message-square', 'icon icon-xs'),
      h('span', null, 'Original message'),
      channelName && h('span', { class: 'mono evidence-meta' }, channelName),
      evidence.messageId && h('span', { class: 'mono evidence-meta' }, `Message ${evidence.messageId}`)),
    evidence.content && h('blockquote', { class: 'evidence-text', style: EVIDENCE_TEXT_STYLE }, md(evidence.content)),
    links.length > 0 && h('ul', { class: 'evidence-links', style: evidenceListStyle() }, links.map((link) => h('li', null,
      h('a', { class: 'evidence-link', href: link.url, target: '_blank', rel: 'noopener' },
        icon('external-link', 'icon icon-xs'),
        h('span', null, link.name))))),
    jump && h('p', { class: 'evidence-jump' },
      h('a', { class: 'evidence-link', href: jump, target: '_blank', rel: 'noopener' },
        icon('external-link', 'icon icon-xs'),
        h('span', null, 'Open in Discord'))));
}

function approvalCard(ctx, st, approval) {
  const draft = st.action[approval.id];
  const kind = draft && APPROVAL_KINDS[draft.kind];
  const progress = `${approval.approvedCount} / ${approval.requiredApprovals} approvals`;
  const settled = ['approved', 'denied', 'expired'].includes(approval.status);

  const actionPanel = draft && kind && h('div', { class: 'approval-action-panel' },
    h('p', { class: 'approval-action-title' }, kind.label),
    h('p', { class: 'field-hint' }, kind.hint),
    textareaField({
      id: `approval-reason-${approval.id}`,
      label: draft.kind === 'approve' ? 'Note (optional)' : 'Reason',
      hint: draft.kind === 'approve' ? 'Stored on the case so the next moderator knows why.' : 'Shown to the requesting moderator.',
      value: draft.reason,
      rows: 2,
      maxlength: 300,
      disabled: draft.busy,
      oninput: (e) => {
        draft.reason = e.target.value;
      },
    }),
    (draft.kind === 'modify' || draft.kind === 'escalate') && h('div', { class: 'approval-modify' },
      field({
        id: `approval-punish-${approval.id}`,
        label: 'Punishment',
        compact: true,
        control: (() => {
          const select = h('select', {
            class: 'select',
            id: `approval-punish-${approval.id}`,
            disabled: draft.busy,
            onchange: (e) => {
              draft.action = e.target.value;
            },
          }, CASE_ACTIONS.slice(0, 5).map((action) => h('option', { value: action }, ACTION_LABELS[action] ?? action)));
          select.value = draft.action;
          return select;
        })(),
      }),
      field({
        id: `approval-duration-${approval.id}`,
        label: 'Duration',
        compact: true,
        control: h('input', {
          class: 'input mono',
          id: `approval-duration-${approval.id}`,
          type: 'text',
          maxlength: 20,
          placeholder: '7d',
          value: draft.duration,
          disabled: draft.busy,
          autocomplete: 'off',
          spellcheck: 'false',
          oninput: (e) => {
            draft.duration = e.target.value;
          },
        }),
      })),
    h('div', { class: 'action-row' },
      button(draft.busy ? 'Working…' : `Confirm ${kind.label.toLowerCase()}`, {
        kind: 'primary',
        icon: draft.kind === 'deny' ? 'x' : 'check',
        disabled: draft.busy,
        onclick: () => submitApprovalAction(ctx, st, approval),
      }),
      button('Cancel', {
        kind: 'ghost',
        disabled: draft.busy,
        onclick: () => {
          delete st.action[approval.id];
          ctx.refresh();
        },
      })));
  if (actionPanel) animatePanel(st, actionPanel);

  const riskBadges = [
    approval.previousCases > 0 && badge(`${number(approval.previousCases)} previous ${approval.previousCases === 1 ? 'case' : 'cases'}`, 'warning'),
    approval.modified && badge('Punishment changed', 'info'),
    approval.expiresAt && badge(`Expires ${ago(approval.expiresAt)}`, 'muted'),
  ].filter(Boolean);

  return h('article', { class: 'approval-card', 'data-approval': approval.id },
    h('div', { class: 'approval-head', style: HEAD_STYLE },
      h('div', { class: 'approval-title', style: ROW_STYLE },
        h('span', { class: 'mono approval-ref' }, `Case ${approval.caseRef}`),
        statusBadge(APPROVAL_STATUS, approval.status)),
      h('p', { class: 'field-hint' },
        h('span', null, 'Requested '),
        when(approval.createdAt, 'recently'))),
    h('dl', { class: 'facts facts-compact approval-facts' },
      h('div', null, h('dt', null, 'Accused'), h('dd', null, approval.accused.name)),
      h('div', null, h('dt', null, 'Requested by'), h('dd', null, approval.moderator.name)),
      h('div', null, h('dt', null, 'Punishment'), h('dd', null, ACTION_LABELS[approval.action] ?? approval.action)),
      h('div', null, h('dt', null, 'Duration'), h('dd', null, durationLabel(approval.duration, 'Permanent'))),
      h('div', null, h('dt', null, 'Approvals'), h('dd', null, progress))),
    approval.reason && h('p', { class: 'approval-reason' }, h('span', { class: 'mono' }, 'Reason: '), approval.reason),
    riskBadges.length > 0 && h('div', { class: 'approval-badges', style: ROW_STYLE }, riskBadges),
    approvalEvidenceBox(ctx, approval),
    approval.notes && h('div', { class: 'approval-notes' },
      h('p', { class: 'field-label' }, 'Extra notes'),
      h('p', { class: 'field-hint' }, approval.notes)),
    approval.approvers.length > 0 && h('p', { class: 'field-hint' },
      `Approved by ${approval.approvers.map((a) => a.name).join(', ')}.`),
    !settled && (draft
      ? actionPanel
      : h('div', { class: 'action-row approval-actions' },
        button('Approve', {
          kind: 'primary',
          small: true,
          icon: 'check',
          disabled: st.busy,
          onclick: () => {
            openApprovalAction(st, approval, 'approve');
            st.animatePanel = true;
            ctx.refresh({ focus: `approval-reason-${approval.id}` });
          },
        }),
        button('Deny', {
          kind: 'secondary',
          small: true,
          icon: 'x',
          disabled: st.busy,
          onclick: () => {
            openApprovalAction(st, approval, 'deny');
            st.animatePanel = true;
            ctx.refresh({ focus: `approval-reason-${approval.id}` });
          },
        }),
        button('Request more evidence', {
          kind: 'ghost',
          small: true,
          icon: 'circle-help',
          disabled: st.busy,
          onclick: () => {
            openApprovalAction(st, approval, 'evidence');
            st.animatePanel = true;
            ctx.refresh({ focus: `approval-reason-${approval.id}` });
          },
        }),
        button('Modify punishment', {
          kind: 'ghost',
          small: true,
          icon: 'pencil',
          disabled: st.busy,
          onclick: () => {
            openApprovalAction(st, approval, 'modify');
            st.animatePanel = true;
            ctx.refresh();
          },
        }),
        button('Escalate', {
          kind: 'ghost',
          small: true,
          icon: 'chevrons-up',
          disabled: st.busy,
          onclick: () => {
            openApprovalAction(st, approval, 'escalate');
            st.animatePanel = true;
            ctx.refresh({ focus: `approval-reason-${approval.id}` });
          },
        }))));
}

function approvalSettings(ctx, st) {
  const config = st.config;
  if (!config) {
    return group('Approval settings', 'Where requests go and how many moderators must agree.', emptyState('settings', 'Approval settings load with the queue.'));
  }
  const set = (patch) => Object.assign(config, patch);
  const rerender = () => ctx.refresh();

  return group(
    'Approval settings',
    'Requests for serious punishments wait here until enough moderators agree.',
    channelPick(ctx, {
      id: 'approval-channel',
      label: 'Approval channel',
      hint: 'Where new requests are posted for the team.',
      value: config.channel,
      none: 'Use the moderation log',
      disabled: st.busy,
      onchange: (channelId) => set({ channel: channelId }),
    }),
    roleChips(ctx, {
      id: 'approval-roles',
      label: 'Approval roles',
      hint: 'Only these roles may approve or deny. Empty means anyone with the moderation permission.',
      values: config.roles,
      disabled: st.busy,
      onchange: (roles) => {
        set({ roles });
        rerender();
      },
    }),
    numberField({
      id: 'approval-standard',
      label: 'Approvals for standard punishments',
      hint: 'Timeouts, warnings and message deletes.',
      value: config.standardApprovals,
      min: 1,
      max: 5,
      disabled: st.busy,
      oninput: (e) => {
        config.standardApprovals = Number.isNaN(e.target.valueAsNumber) ? 1 : clamp(e.target.valueAsNumber, 1, 5);
      },
    }),
    numberField({
      id: 'approval-serious',
      label: 'Approvals for serious punishments',
      hint: 'Bans and kicks. Keep this at two or more.',
      value: config.seriousApprovals,
      min: 1,
      max: 5,
      disabled: st.busy,
      oninput: (e) => {
        config.seriousApprovals = Number.isNaN(e.target.valueAsNumber) ? 2 : clamp(e.target.valueAsNumber, 1, 5);
      },
    }),
    numberField({
      id: 'approval-expiry',
      label: 'Requests expire after',
      hint: 'An unanswered request closes itself so the queue stays short (max 14 days).',
      value: config.expiryHours,
      min: 1,
      max: 336,
      disabled: st.busy,
      oninput: (e) => {
        config.expiryHours = Number.isNaN(e.target.valueAsNumber) ? 24 : clamp(e.target.valueAsNumber, 1, 336);
      },
    }),
    numberField({
      id: 'approval-reminder',
      label: 'Remind the team every',
      hint: 'How often a waiting request is bumped in the approval channel.',
      value: config.reminderHours,
      min: 1,
      max: 168,
      disabled: st.busy,
      oninput: (e) => {
        config.reminderHours = Number.isNaN(e.target.valueAsNumber) ? 6 : clamp(e.target.valueAsNumber, 1, 168);
      },
    }),
    switchField('approval-require-bans', 'Bans need approval', 'A ban request waits for the team before the member is removed.', config.requireBans, (checked) => {
      set({ requireBans: checked });
    }, { disabled: st.busy }),
    switchField('approval-require-kicks', 'Kicks need approval', 'A kick request waits for the team before the member is removed.', config.requireKicks, (checked) => {
      set({ requireKicks: checked });
    }, { disabled: st.busy }),
    switchField('approval-admin-override', 'Let admins approve their own requests', 'Off is safer: an admin who asks for a punishment cannot also approve it.', config.adminOverride, (checked) => {
      set({ adminOverride: checked });
    }, { disabled: st.busy }),
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'action-row' },
        button(st.busy ? 'Saving…' : 'Save approval settings', {
          kind: 'primary',
          icon: 'check',
          disabled: st.busy,
          onclick: () => saveApprovalConfig(ctx, st),
        }),
        h('p', { class: 'field-hint' }, 'Requests already waiting keep their original rules.'))));
}

export const approvalRequestsPage = {
  key: 'approvals',
  module: 'approvals',
  label: 'Approval Requests',
  icon: 'shield-check',
  group: 'Safety',
  intro: 'Bans, kicks and other serious punishments wait here until enough moderators agree. Approve, deny, ask for evidence or change the punishment, with the original message attached.',
  render(ctx) {
    const st = approvalsState(ctx);
    if (!st.loaded && !st.loading && !st.error) loadApprovals(ctx, st);

    const pendingCount = st.approvals.filter((a) => a.status === 'pending').length;

    const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Approval status' },
      APPROVAL_TABS.map(([key, label]) => h('button', {
        type: 'button',
        role: 'tab',
        class: 'tab',
        id: `approval-tab-${key}`,
        'aria-selected': String(st.status === key),
        tabindex: st.status === key ? '0' : '-1',
        onclick: () => {
          if (st.status === key) return;
          st.status = key;
          st.action = {};
          loadApprovals(ctx, st);
          ctx.refresh({ focus: `approval-tab-${key}` });
        },
        onkeydown: (e) => {
          const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
          if (!step) return;
          e.preventDefault();
          const index = APPROVAL_TABS.findIndex(([value]) => value === st.status);
          const [next] = APPROVAL_TABS[(index + step + APPROVAL_TABS.length) % APPROVAL_TABS.length];
          st.status = next;
          st.action = {};
          loadApprovals(ctx, st);
          ctx.refresh({ focus: `approval-tab-${next}` });
        },
      }, h('span', null, label), key === 'pending' && st.status === 'pending' && pendingCount > 0 && badge(number(pendingCount), 'warning'))));

    let content;
    if (!st.loaded && st.loading) {
      content = skeleton(3);
    } else if (st.error && !st.loaded) {
      content = alert('error', 'triangle-alert', st.error);
    } else if (st.approvals.length === 0) {
      content = emptyState(
        'shield-check',
        st.status === 'pending'
          ? 'Nothing is waiting for approval. Serious punishments show up here before they are applied.'
          : 'No requests in this view.',
      );
    } else {
      const list = h('div', { class: 'approval-list' }, st.approvals.map((approval) => approvalCard(ctx, st, approval)));
      animateList(st, list, '.approval-card');
      content = list;
    }

    return h('div', { class: 'mod-page' },
      st.error && st.loaded && alert('error', 'triangle-alert', st.error),
      h('div', { class: 'mod-toolbar', style: TOOLBAR_STYLE },
        h('p', { class: 'field-hint' },
          st.error && !st.loaded
            ? 'Requests could not be loaded.'
            : st.loaded
              ? `${number(st.approvals.length)} ${st.approvals.length === 1 ? 'request' : 'requests'}`
              : 'Loading requests…'),
        h('div', { class: 'action-row' },
          button('Refresh', {
            kind: 'ghost',
            small: true,
            icon: st.loading ? 'loader-circle' : 'refresh-cw',
            disabled: st.loading,
            onclick: () => loadApprovals(ctx, st),
          }))),
      tabs,
      h('div', { class: 'approval-body' }, content),
      approvalSettings(ctx, st));
  },
};

// ---- 3. Moderation center ---------------------------------------------------------------------

function modCenterState(ctx) {
  return (ctx.ui.modCenter ??= {
    loaded: false,
    loading: false,
    error: null,
    tab: 'active',
    status: 'active',
    action: '',
    q: '',
    cases: [],
    stats: null,
    openId: null,
    detail: null,
    detailLoading: false,
    detailError: null,
    editReason: '',
    editEvidence: '',
    editNote: '',
    revokeOpen: false,
    revokeReason: '',
    busy: false,
    animate: false,
    seq: 0,
    searchTimer: 0,
  });
}

function normalizeCase(raw) {
  const item = raw ?? {};
  const target = person(item.target ?? item.accused ?? item.user);
  const moderator = person(item.moderator ?? item.mod ?? item.createdBy);
  return {
    id: String(item.id ?? item.caseId ?? ''),
    caseRef: item.caseRef ?? item.caseNumber ?? item.id ?? '—',
    action: text(item.action) || 'warn',
    status: text(item.status) || (item.revoked ? 'revoked' : 'active'),
    reason: text(item.reason),
    duration: item.duration ?? null,
    target,
    moderator,
    createdAt: item.createdAt ?? item.created_at ?? null,
    expiresAt: item.expiresAt ?? item.expires_at ?? null,
    revokedAt: item.revokedAt ?? item.revoked_at ?? null,
    revokedReason: text(item.revokedReason ?? item.revokeReason ?? ''),
    evidence: item.evidence ?? null,
    notes: text(item.notes ?? item.note ?? ''),
    channelId: item.channelId ?? item.channel_id ?? null,
    messageId: item.messageId ?? item.message_id ?? null,
    source: item.source ?? item.origin ?? '',
  };
}

function normalizeHistory(raw) {
  return arr(raw).map((entry) => {
    const item = entry ?? {};
    return {
      at: item.at ?? item.createdAt ?? item.created_at ?? item.timestamp ?? null,
      by: person(item.by ?? item.moderator ?? item.actor ?? item.user),
      type: text(item.type ?? item.kind ?? item.action) || 'updated',
      from: item.from ?? item.before ?? null,
      to: item.to ?? item.after ?? null,
      reason: text(item.reason ?? item.note ?? ''),
    };
  });
}

function caseQuery(st) {
  const query = new URLSearchParams();
  if (st.status && st.status !== 'all') query.set('status', st.status);
  if (st.action) query.set('action', st.action);
  if (st.q.trim()) query.set('q', st.q.trim());
  return query.toString();
}

async function loadCases(ctx, st, { quiet = false } = {}) {
  const seq = ++st.seq;
  st.loading = true;
  st.error = null;
  if (!quiet) ctx.refresh();
  try {
    const qs = caseQuery(st);
    const res = await ctx.fetch(`/modcenter/cases${qs ? `?${qs}` : ''}`);
    if (seq !== st.seq) return;
    st.cases = arr(res?.cases).map(normalizeCase);
    if (res?.stats) st.stats = res.stats;
    st.loaded = true;
    st.animate = true;
  } catch (error) {
    if (seq !== st.seq) return;
    st.error = error.message;
  } finally {
    if (seq === st.seq) {
      st.loading = false;
      ctx.refresh();
    }
  }
}

async function openCase(ctx, st, id) {
  if (st.openId === id) {
    st.openId = null;
    st.detail = null;
    st.detailError = null;
    ctx.refresh();
    return;
  }
  st.openId = id;
  st.detail = null;
  st.detailError = null;
  st.detailLoading = true;
  st.revokeOpen = false;
  st.revokeReason = '';
  st.editReason = '';
  st.editEvidence = '';
  st.editNote = '';
  st.animatePanel = true;
  ctx.refresh();
  try {
    const res = await ctx.fetch(`/modcenter/cases/${encodeURIComponent(id)}`);
    if (st.openId !== id) return;
    const record = res?.caseRecord ?? res?.case ?? null;
    st.detail = record
      ? { record: normalizeCase(record), history: normalizeHistory(res?.history) }
      : null;
    if (!st.detail) st.detailError = 'This case could not be loaded.';
  } catch (error) {
    if (st.openId !== id) return;
    st.detailError = error.message;
  } finally {
    if (st.openId === id) {
      st.detailLoading = false;
      ctx.refresh();
    }
  }
}

async function saveCaseEdits(ctx, st) {
  const detail = st.detail;
  if (!detail || st.busy) return;
  const body = {};
  if (st.editReason.trim()) body.reason = st.editReason.trim();
  if (st.editEvidence.trim()) body.addEvidence = st.editEvidence.trim();
  if (st.editNote.trim()) body.note = st.editNote.trim();
  if (Object.keys(body).length === 0) {
    ctx.toast('Nothing to save yet. Edit the reason, add evidence, or write a note.', 'info');
    return;
  }
  st.busy = true;
  ctx.refresh();
  try {
    const res = await ctx.patch(`/modcenter/cases/${encodeURIComponent(detail.record.id)}`, body);
    const record = res?.caseRecord ?? res?.case ?? null;
    if (record) st.detail = { record: normalizeCase(record), history: normalizeHistory(res?.history) };
    st.editReason = '';
    st.editEvidence = '';
    st.editNote = '';
    ctx.toast('Case updated.', 'success');
    await loadCases(ctx, st, { quiet: true });
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

async function revokeCase(ctx, st) {
  const detail = st.detail;
  if (!detail || st.busy) return;
  const reason = st.revokeReason.trim();
  if (!reason) {
    ctx.toast('Say why this punishment is being revoked.', 'error');
    document.getElementById('case-revoke-reason')?.focus();
    return;
  }
  st.busy = true;
  ctx.refresh();
  try {
    const res = await ctx.post(`/modcenter/cases/${encodeURIComponent(detail.record.id)}/revoke`, { reason });
    const record = res?.caseRecord ?? res?.case ?? null;
    if (record) st.detail = { record: normalizeCase(record), history: normalizeHistory(res?.history) };
    st.revokeOpen = false;
    st.revokeReason = '';
    ctx.toast('Punishment revoked.', 'success');
    await loadCases(ctx, st, { quiet: true });
  } catch (error) {
    ctx.toast(error.message, 'error');
  } finally {
    st.busy = false;
    ctx.refresh();
  }
}

function caseKpis(st) {
  const stats = st.stats ?? {};
  const count = (key, fallbackKey) => {
    const value = stats[key] ?? (fallbackKey ? stats[fallbackKey] : undefined);
    return int(value, 0);
  };
  return [
    ['Active punishments', count('activePunishments', 'active')],
    ['Expired cases', count('expiredCases', 'expired')],
    ['Pending approvals', count('pendingApprovals', 'pending')],
    ['Total cases', count('totalCases', 'total')],
  ];
}

function caseTable(ctx, st) {
  return h('div', { class: 'table-wrap' },
    h('table', { class: 'table' },
      h('thead', null,
        h('tr', null,
          h('th', { scope: 'col', class: 'num' }, 'Case'),
          h('th', { scope: 'col' }, 'Member'),
          h('th', { scope: 'col' }, 'Action'),
          h('th', { scope: 'col' }, 'Moderator'),
          h('th', { scope: 'col' }, 'Reason'),
          h('th', { scope: 'col' }, 'Status'),
          h('th', { scope: 'col' }, 'When'),
          h('th', { scope: 'col' }, ''))),
      h('tbody', null, st.cases.map((record) => h('tr', {
        class: record.status === 'revoked' ? 'revoked' : null,
        'aria-selected': st.openId === record.id ? 'true' : null,
      },
      h('td', { class: 'num mono' }, `#${record.caseRef}`),
      h('td', null, record.target.name),
      h('td', null, actionBadge(record.action), record.duration ? h('span', { class: 'case-duration mono' }, ` ${durationLabel(record.duration)}`) : '—'),
      h('td', null, record.moderator.name),
      h('td', { class: 'case-reason' }, record.reason || h('span', { class: 'muted' }, 'No reason given')),
      h('td', null, statusBadge(CASE_STATUS, record.status)),
      h('td', { class: 'nowrap muted' }, when(record.createdAt)),
      h('td', { class: 'nowrap' },
        button(st.openId === record.id ? 'Close' : 'Open', {
          kind: 'secondary',
          small: true,
          icon: st.openId === record.id ? 'chevron-up' : 'eye',
          onclick: () => openCase(ctx, st, record.id),
        })))))));
}

function evidenceEntries(record) {
  const raw = record?.evidence;
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter(Boolean).map((entry) => (typeof entry === 'string' ? { content: entry } : entry));
  if (typeof raw === 'object' && (raw.content || raw.text || raw.url || raw.attachments)) return [raw];
  if (typeof raw === 'string') return [{ content: raw }];
  return [];
}

function evidenceView(ctx, record) {
  const entries = evidenceEntries(record);
  const jump = record.channelId && record.messageId
    ? `https://discord.com/channels/${ctx.data.guild.id}/${record.channelId}/${record.messageId}`
    : null;

  if (entries.length === 0 && !jump) {
    return h('div', { class: 'evidence-box evidence-empty' },
      h('p', { class: 'field-hint' }, 'No evidence was attached to this case. You can add a note or a link below.'));
  }

  return h('div', { class: 'evidence-view' },
    entries.map((entry, index) => {
      const content = text(entry.content ?? entry.text ?? '');
      const links = attachmentList(entry.attachments ?? entry.files);
      const entryUrl = isHttp(entry.url) ? entry.url.trim() : '';
      const channelName = entry.channelId ? `#${ctx.channel(entry.channelId) ?? 'deleted-channel'}` : null;
      return h('div', { class: 'evidence-box' },
        h('p', { class: 'evidence-head' },
          icon('file-text', 'icon icon-xs'),
          h('span', null, `Evidence ${index + 1}`),
          channelName && h('span', { class: 'mono evidence-meta' }, channelName),
          entry.createdAt && h('span', { class: 'evidence-meta' }, when(entry.createdAt)),
          entry.addedBy && h('span', { class: 'evidence-meta' }, `added by ${person(entry.addedBy).name}`)),
        content && h('blockquote', { class: 'evidence-text', style: EVIDENCE_TEXT_STYLE }, md(content)),
        entryUrl && h('p', { class: 'evidence-jump' },
          h('a', { class: 'evidence-link', href: entryUrl, target: '_blank', rel: 'noopener' },
            icon('external-link', 'icon icon-xs'),
            h('span', null, entry.name ?? 'Open attachment'))),
        links.length > 0 && h('ul', { class: 'evidence-links', style: evidenceListStyle() }, links.map((link) => h('li', null,
          h('a', { class: 'evidence-link', href: link.url, target: '_blank', rel: 'noopener' },
            icon('external-link', 'icon icon-xs'),
            h('span', null, link.name))))));
    }),
    jump && h('p', { class: 'evidence-jump' },
      h('a', { class: 'evidence-link', href: jump, target: '_blank', rel: 'noopener' },
        icon('external-link', 'icon icon-xs'),
        h('span', null, 'Open the original message in Discord'))));
}

function historyTimeline(history) {
  if (history.length === 0) {
    return h('p', { class: 'field-hint' }, 'No changes have been recorded for this case yet.');
  }
  return h('ol', { class: 'timeline', style: TIMELINE_STYLE }, history.map((entry) => {
    const from = entry.from === null || entry.from === undefined ? null : String(entry.from);
    const to = entry.to === null || entry.to === undefined ? null : String(entry.to);
    return h('li', { class: 'timeline-item' },
      h('div', { class: 'timeline-head', style: ROW_STYLE },
        h('span', { class: 'timeline-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'timeline-type' }, entry.type.replace(/_/g, ' ')),
        h('span', { class: 'timeline-meta muted' }, when(entry.at, 'Just now')),
        h('span', { class: 'timeline-meta' }, `by ${entry.by.name}`)),
      (from || to) && h('p', { class: 'timeline-change mono' },
        h('span', { class: 'timeline-before' }, from ?? '(empty)'),
        h('span', { class: 'muted', 'aria-hidden': 'true' }, ' → '),
        h('span', { class: 'timeline-after' }, to ?? '(empty)')),
      entry.reason && h('p', { class: 'field-hint' }, entry.reason));
  }));
}

function caseDrawer(ctx, st) {
  if (!st.openId) return null;
  if (st.detailLoading) {
    return h('section', { class: 'case-drawer', 'aria-busy': 'true' },
      h('div', { class: 'case-drawer-head', style: HEAD_STYLE },
        h('p', { class: 'field-hint' }, 'Loading case…'),
        button('Close', {
          kind: 'ghost',
          small: true,
          icon: 'x',
          onclick: () => {
            st.openId = null;
            st.detail = null;
            ctx.refresh();
          },
        })),
      skeleton(2));
  }
  if (st.detailError) {
    return h('section', { class: 'case-drawer' },
      alert('error', 'triangle-alert', st.detailError),
      h('div', { class: 'action-row' },
        button('Try again', {
          kind: 'secondary',
          small: true,
          icon: 'refresh-cw',
          onclick: () => {
            const id = st.openId;
            st.openId = null;
            openCase(ctx, st, id);
          },
        }),
        button('Close', {
          kind: 'ghost',
          small: true,
          onclick: () => {
            st.openId = null;
            st.detail = null;
            st.detailError = null;
            ctx.refresh();
          },
        })));
  }
  const detail = st.detail;
  if (!detail) return null;
  const record = detail.record;
  const revoked = record.status === 'revoked';

  const drawer = h('section', { class: 'case-drawer', 'aria-label': `Case ${record.caseRef}` },
    h('div', { class: 'case-drawer-head', style: HEAD_STYLE },
      h('div', { class: 'case-drawer-title', style: ROW_STYLE },
        h('h2', { class: 'pixel' }, `Case #${record.caseRef}`),
        statusBadge(CASE_STATUS, record.status),
        record.source && badge(record.source, 'muted')),
      button('Close', {
        kind: 'ghost',
        small: true,
        icon: 'x',
        onclick: () => {
          st.openId = null;
          st.detail = null;
          ctx.refresh();
        },
      })),
    h('dl', { class: 'facts facts-compact case-facts' },
      h('div', null, h('dt', null, 'Member'), h('dd', null, record.target.name)),
      h('div', null, h('dt', null, 'Moderator'), h('dd', null, record.moderator.name)),
      h('div', null, h('dt', null, 'Action'), h('dd', null, ACTION_LABELS[record.action] ?? record.action)),
      h('div', null, h('dt', null, 'Duration'), h('dd', null, durationLabel(record.duration, 'Permanent'))),
      h('div', null, h('dt', null, 'Issued'), h('dd', null, when(record.createdAt))),
      h('div', null, h('dt', null, 'Expires'), h('dd', null, record.expiresAt ? when(record.expiresAt) : 'Never'))),
    record.reason && h('div', { class: 'case-reason-block' },
      h('p', { class: 'field-label' }, 'Reason'),
      h('p', { class: 'field-hint' }, record.reason)),
    revoked && h('div', { class: 'case-revoked' },
      alert('info', 'rotate-ccw', `Revoked ${record.revokedAt ? ago(record.revokedAt) : 'earlier'}.`,
        record.revokedReason ? h('p', { class: 'field-hint' }, record.revokedReason) : null)),
    h('div', { class: 'case-section' },
      h('h3', { class: 'case-section-title' }, icon('eye', 'icon icon-xs'), h('span', null, 'Evidence')),
      evidenceView(ctx, record)),
    !revoked && h('div', { class: 'case-section case-revoke' },
      h('h3', { class: 'case-section-title' }, icon('rotate-ccw', 'icon icon-xs'), h('span', null, 'Revoke this punishment')),
      h('p', { class: 'field-hint' }, 'Removes the punishment in Discord when it can still be lifted, and marks the case as revoked. The case stays in the history.'),
      st.revokeOpen
        ? h('div', { class: 'case-revoke-form' },
          textareaField({
            id: 'case-revoke-reason',
            label: 'Why revoke it?',
            hint: 'Written on the case and in the mod log.',
            value: st.revokeReason,
            rows: 2,
            maxlength: 300,
            disabled: st.busy,
            oninput: (e) => {
              st.revokeReason = e.target.value;
            },
          }),
          h('div', { class: 'action-row' },
            button(st.busy ? 'Revoking…' : 'Revoke punishment', {
              kind: 'secondary',
              icon: 'rotate-ccw',
              disabled: st.busy,
              onclick: () => revokeCase(ctx, st),
            }),
            button('Cancel', {
              kind: 'ghost',
              disabled: st.busy,
              onclick: () => {
                st.revokeOpen = false;
                st.revokeReason = '';
                ctx.refresh();
              },
            })))
        : h('div', { class: 'action-row' },
          button('Revoke punishment', {
            kind: 'secondary',
            small: true,
            icon: 'rotate-ccw',
            disabled: st.busy,
            onclick: () => {
              st.revokeOpen = true;
              ctx.refresh({ focus: 'case-revoke-reason' });
            },
          }))),
    h('div', { class: 'case-section' },
      h('h3', { class: 'case-section-title' }, icon('pencil', 'icon icon-xs'), h('span', null, 'Edit reason, add evidence')),
      textareaField({
        id: 'case-edit-reason',
        label: 'Replace the reason',
        hint: 'Leave empty to keep the current reason. The old one stays in the audit trail.',
        value: st.editReason,
        rows: 2,
        maxlength: 500,
        disabled: st.busy,
        oninput: (e) => {
          st.editReason = e.target.value;
        },
      }),
      textareaField({
        id: 'case-edit-evidence',
        label: 'Add evidence',
        hint: 'A link, a message link or a note that explains what happened.',
        value: st.editEvidence,
        rows: 2,
        maxlength: 1000,
        disabled: st.busy,
        oninput: (e) => {
          st.editEvidence = e.target.value;
        },
      }),
      textareaField({
        id: 'case-edit-note',
        label: 'Internal note',
        hint: 'Only your team sees this. It is added to the audit trail.',
        value: st.editNote,
        rows: 2,
        maxlength: 500,
        disabled: st.busy,
        oninput: (e) => {
          st.editNote = e.target.value;
        },
      }),
      h('div', { class: 'action-row' },
        button(st.busy ? 'Saving…' : 'Save changes', {
          kind: 'primary',
          icon: 'check',
          disabled: st.busy,
          onclick: () => saveCaseEdits(ctx, st),
        }))),
    h('div', { class: 'case-section' },
      h('h3', { class: 'case-section-title' }, icon('history', 'icon icon-xs'), h('span', null, 'Audit trail')),
      historyTimeline(detail.history)));

  animatePanel(st, drawer);
  return drawer;
}

function moderatorRows(st) {
  const provided = arr(st.stats?.moderators ?? st.stats?.moderatorStats);
  if (provided.length > 0) {
    return provided.map((row) => ({
      id: String(row.id ?? row.moderatorId ?? ''),
      name: person(row.moderator ?? row).name,
      total: int(row.total ?? row.cases ?? row.totalCases, 0),
      bans: int(row.bans, 0),
      kicks: int(row.kicks, 0),
      timeouts: int(row.timeouts, 0),
      warns: int(row.warns ?? row.warnings, 0),
      approvals: int(row.approvals ?? row.approvalsHandled, 0),
    }));
  }

  const map = new Map();
  for (const record of st.cases) {
    const key = record.moderator.id || record.moderator.name;
    const row = map.get(key) ?? {
      id: record.moderator.id,
      name: record.moderator.name,
      total: 0,
      bans: 0,
      kicks: 0,
      timeouts: 0,
      warns: 0,
      approvals: 0,
    };
    row.total += 1;
    if (record.action === 'ban' || record.action === 'tempban') row.bans += 1;
    else if (record.action === 'kick') row.kicks += 1;
    else if (record.action === 'timeout') row.timeouts += 1;
    else if (record.action === 'warn') row.warns += 1;
    map.set(key, row);
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}

function moderatorTable(st) {
  const rows = moderatorRows(st);
  if (rows.length === 0) {
    return emptyState('chart-column', 'No moderation activity in this view yet. Stats fill in as your team uses the bot.');
  }
  return h('div', { class: 'table-wrap' },
    h('table', { class: 'table' },
      h('thead', null,
        h('tr', null,
          h('th', { scope: 'col' }, 'Moderator'),
          h('th', { scope: 'col', class: 'num' }, 'Cases'),
          h('th', { scope: 'col', class: 'num' }, 'Bans'),
          h('th', { scope: 'col', class: 'num' }, 'Kicks'),
          h('th', { scope: 'col', class: 'num' }, 'Timeouts'),
          h('th', { scope: 'col', class: 'num' }, 'Warnings'),
          h('th', { scope: 'col', class: 'num' }, 'Approvals'))),
      h('tbody', null, rows.map((row) => h('tr', null,
        h('td', null, row.name),
        h('td', { class: 'num' }, number(row.total)),
        h('td', { class: 'num' }, number(row.bans)),
        h('td', { class: 'num' }, number(row.kicks)),
        h('td', { class: 'num' }, number(row.timeouts)),
        h('td', { class: 'num' }, number(row.warns)),
        h('td', { class: 'num' }, number(row.approvals)))))));
}

export const moderationCenterPage = {
  key: 'modcenter',
  module: 'moderation',
  label: 'Moderation Center',
  icon: 'shield',
  group: 'Safety',
  intro: 'Every case in one place: what happened, the evidence behind it, who handled it, and every change made afterwards.',
  render(ctx) {
    const st = modCenterState(ctx);
    if (!st.loaded && !st.loading && !st.error) loadCases(ctx, st);

    const kpis = h('dl', { class: 'facts mod-kpis' }, caseKpis(st).map(([label, value]) => h('div', null,
      h('dt', null, label),
      h('dd', null, number(value)))));

    const switchTab = (key) => {
      if (st.tab === key) return;
      st.tab = key;
      st.openId = null;
      st.detail = null;
      st.action = '';
      st.status = key === 'active' ? 'active' : 'all';
      if (key === 'warnings') st.action = 'warn';
      if (key !== 'stats' || !st.loaded) loadCases(ctx, st);
      ctx.refresh({ focus: `modcenter-tab-${key}` });
    };

    const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Moderation views' },
      MOD_TABS.map(([key, label]) => h('button', {
        type: 'button',
        role: 'tab',
        class: 'tab',
        id: `modcenter-tab-${key}`,
        'aria-selected': String(st.tab === key),
        tabindex: st.tab === key ? '0' : '-1',
        style: { display: 'inline-flex', alignItems: 'center', gap: '6px' },
        onclick: () => switchTab(key),
        onkeydown: (e) => {
          const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
          if (!step) return;
          e.preventDefault();
          const index = MOD_TABS.findIndex(([value]) => value === st.tab);
          switchTab(MOD_TABS[(index + step + MOD_TABS.length) % MOD_TABS.length][0]);
        },
      }, icon(MOD_TABS.find(([value]) => value === key)?.[2] ?? 'shield', 'icon icon-xs'), h('span', null, label))));

    const statusSelect = (() => {
      const select = h('select', {
        class: 'select',
        id: 'modcenter-status',
        'aria-label': 'Filter by status',
        disabled: st.loading,
        onchange: (e) => {
          st.status = e.target.value;
          loadCases(ctx, st);
        },
      }, MOD_FILTERS.map(([value, label]) => h('option', { value }, label)));
      select.value = st.status;
      return select;
    })();

    const actionSelect = (() => {
      const select = h('select', {
        class: 'select',
        id: 'modcenter-action',
        'aria-label': 'Filter by action',
        disabled: st.loading,
        onchange: (e) => {
          st.action = e.target.value;
          loadCases(ctx, st);
        },
      }, MOD_ACTIONS.map(([value, label]) => h('option', { value }, label)));
      select.value = st.action;
      return select;
    })();

    const search = h('input', {
      class: 'input',
      id: 'modcenter-search',
      type: 'search',
      maxlength: 100,
      placeholder: 'Search a member, a moderator or a reason',
      'aria-label': 'Search cases',
      value: st.q,
      disabled: st.loading,
      oninput: (e) => {
        st.q = e.target.value;
        clearTimeout(st.searchTimer);
        st.searchTimer = setTimeout(() => loadCases(ctx, st), 350);
      },
      onkeydown: (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        clearTimeout(st.searchTimer);
        loadCases(ctx, st);
      },
    });

    const toolbar = st.tab === 'stats' ? null : h('div', { class: 'mod-toolbar mod-filters', style: TOOLBAR_STYLE },
      h('div', { class: 'mod-search', style: { display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 320px' } }, icon('search', 'icon icon-xs'), search),
      h('div', { class: 'action-row' },
        statusSelect,
        actionSelect,
        button('Refresh', {
          kind: 'ghost',
          small: true,
          icon: st.loading ? 'loader-circle' : 'refresh-cw',
          disabled: st.loading,
          onclick: () => loadCases(ctx, st),
        })));

    let body;
    if (st.tab === 'stats') {
      body = group('Moderator activity', 'Cases handled by each moderator in the current server. Bans and temp bans count together.', moderatorTable(st));
    } else if (!st.loaded && st.loading) {
      body = skeleton(4);
    } else if (st.error && !st.loaded) {
      body = alert('error', 'triangle-alert', st.error);
    } else if (st.cases.length === 0) {
      body = emptyState(
        st.tab === 'warnings' ? 'triangle-alert' : 'shield',
        st.q.trim() || st.action || st.status !== 'all'
          ? 'No cases match these filters. Clear the search or pick another status.'
          : st.tab === 'warnings'
            ? 'No warnings yet. Warnings issued with /warn show up here.'
            : 'No punishments yet. Cases appear here as soon as your team uses the moderation commands.',
      );
    } else {
      body = h('div', { class: 'mod-rows' },
        h('p', { class: 'field-hint' },
          `${number(st.cases.length)} ${st.cases.length === 1 ? 'case' : 'cases'}`,
          st.loading ? ' · refreshing…' : ''),
        caseTable(ctx, st));
      animateList(st, body, 'tbody tr');
    }

    return h('div', { class: 'mod-page' },
      st.error && st.loaded && alert('error', 'triangle-alert', st.error),
      kpis,
      tabs,
      toolbar,
      caseDrawer(ctx, st),
      body);
  },
};
