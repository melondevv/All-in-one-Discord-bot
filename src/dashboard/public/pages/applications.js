// Applications dashboard page: review submissions, build forms, publish Discord panels, read
// analytics, export data and apply from the dashboard.
// Strict CSP: plain ES module importing only from /ui.js and /motion.js. All DOM is built with h()
// and every dynamic style goes through CSSOM (style: { 'max-width': 'none' }), never an attribute.
import {
  ago, alert, button, channelOptions, dcEmpty, discord, duration, field, group, h, icon, message,
  number, roleOptions,
} from '/ui.js';
import { crossfade, enter, settleControls } from '/motion.js';

// ---- Constants ------------------------------------------------------------------------------

const DEFAULT_AVATAR = 'https://cdn.discordapp.com/embed/avatars/0.png';
const PAGE_TABS = [
  ['submissions', 'Submissions & Review'],
  ['forms', 'Form Builder'],
  ['panels', 'Discord Panels'],
  ['analytics', 'Analytics & Apply'],
];
const STATUS_FILTERS = [
  ['', 'All'],
  ['pending', 'Pending'],
  ['under_review', 'Under Review'],
  ['info_requested', 'Info Requested'],
  ['accepted', 'Accepted'],
  ['denied', 'Denied'],
];
const STATUS_META = {
  draft: { label: 'Draft', badge: 'badge-muted' },
  pending: { label: 'Pending', badge: 'badge-warning' },
  under_review: { label: 'Under Review', badge: 'badge-info' },
  info_requested: { label: 'Info Requested', badge: 'badge-warning' },
  accepted: { label: 'Accepted', badge: 'badge-success' },
  denied: { label: 'Denied', badge: 'badge-error' },
  withdrawn: { label: 'Withdrawn', badge: 'badge-muted' },
};
const QUESTION_TYPES = [
  ['short', 'Short answer'],
  ['long', 'Long answer'],
  ['choice', 'Choice (one answer)'],
  ['dropdown', 'Dropdown'],
];
const FORM_STATUSES = [
  ['open', 'Open'],
  ['closed', 'Closed'],
];

// ---- Small values ---------------------------------------------------------------------------

const asArray = (value) => (Array.isArray(value) ? value : value == null ? [] : typeof value === 'object' ? Object.values(value) : []);

function pick(object, ...keys) {
  for (const key of keys) {
    const value = object?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

const humanize = (value) => String(value ?? '')
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/[_-]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .replace(/^\w/, (c) => c.toUpperCase());

function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value > 0 && value < 1e12 ? value * 1000 : value;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function timeAgo(value) {
  const ms = toMs(value);
  return ms == null ? '—' : ago(ms);
}

function formatDate(value) {
  const ms = toMs(value);
  return ms == null ? '—' : new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function fullTime(value) {
  const ms = toMs(value);
  return ms == null ? '' : new Date(ms).toLocaleString();
}

function statusKey(value) {
  return String(value ?? '').toLowerCase().trim().replace(/[\s-]+/g, '_');
}

function statusBadge(value) {
  const key = statusKey(value);
  const meta = STATUS_META[key];
  if (meta) return h('span', { class: `badge ${meta.badge}` }, meta.label);
  return h('span', { class: 'badge badge-muted' }, key ? humanize(key) : 'Unknown');
}

// Only Discord's CDN is allowed as an image source by the dashboard CSP.
function avatarUrl(id, raw) {
  if (typeof raw === 'string' && raw.trim()) {
    const value = raw.trim();
    if (/^https:\/\/cdn\.discordapp\.com\//i.test(value)) return value;
    if (id && /^[a-z0-9_]{1,64}$/i.test(value)) {
      return `https://cdn.discordapp.com/avatars/${id}/${value}.${value.startsWith('a_') ? 'gif' : 'png'}?size=64`;
    }
  }
  return DEFAULT_AVATAR;
}

const hex = (value, fallback) => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim() : fallback);

function formatAverage(value) {
  if (value == null || value === '') return '—';
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return '—';
  return duration(ms);
}

function acceptance(value, accepted, denied) {
  let rate = value == null || value === '' ? NaN : Number(value);
  if (!Number.isFinite(rate)) {
    const decided = Number(accepted ?? 0) + Number(denied ?? 0);
    rate = decided > 0 ? (Number(accepted ?? 0) / decided) * 100 : NaN;
  } else if (rate <= 1) {
    rate *= 100;
  }
  return Number.isFinite(rate) ? `${Math.round(rate)}%` : '—';
}

// ---- Small nodes ----------------------------------------------------------------------------

function fact(label, value) {
  return h('div', null, h('dt', null, label), h('dd', { class: 'mono' }, value instanceof Node ? value : String(value ?? '—')));
}

function emptyState(iconName, title, text) {
  return h('div', { class: 'empty' },
    h('p', { class: 'action-row' }, icon(iconName, 'icon'), h('span', null, title)),
    text && h('p', { class: 'fine' }, text));
}

function skeletonRows(rows = 4) {
  return h('div', { class: 'skel-group', 'aria-hidden': 'true' },
    h('span', { class: 'skel skel-title' }),
    Array.from({ length: rows }, () => h('div', { class: 'skel-row' },
      h('span', { class: 'skel skel-line' }),
      h('span', { class: 'skel skel-control' }))));
}

function loadingBlock(label = 'Loading…', rows = 4) {
  return h('div', null,
    h('p', { class: 'visually-hidden', role: 'status' }, label),
    skeletonRows(rows));
}

// ---- Controls (local state, not the settings store) -----------------------------------------

function optionNodes(options) {
  return asArray(options).filter(Boolean).map((option) => (option.options
    ? h('optgroup', { label: option.group ?? option.label ?? 'Options' }, optionNodes(option.options))
    : h('option', { value: option.value ?? '', disabled: option.disabled }, option.label)));
}

function picker({ id, value, options, none, onchange, disabled, ariaLabel }) {
  const control = h('select', {
    class: 'select', id, disabled, 'aria-label': ariaLabel,
    onchange: (event) => onchange?.(event.target.value),
  },
  none !== undefined && h('option', { value: '' }, none),
  optionNodes(options));
  control.value = value ?? '';
  return control;
}

function textInput({ id, value, placeholder, oninput, onchange, maxlength, type = 'text', disabled, ariaLabel, mono, autocomplete = 'off', required, min, max, style }) {
  return h('input', {
    class: `input${mono ? ' mono' : ''}`,
    id,
    type,
    value: value ?? '',
    placeholder,
    maxlength,
    disabled,
    required,
    min,
    max,
    style,
    'aria-label': ariaLabel,
    autocomplete,
    spellcheck: 'false',
    oninput,
    onchange,
  });
}

function textareaInput({ id, value, placeholder, oninput, rows = 3, maxlength, disabled, ariaLabel, mono }) {
  return h('textarea', {
    class: `input${mono ? ' mono' : ''}`,
    id,
    rows,
    value: value ?? '',
    placeholder,
    maxlength,
    disabled,
    'aria-label': ariaLabel,
    spellcheck: 'true',
    oninput,
  });
}

function switchField({ id, label, hint, checked, onchange, disabled }) {
  return field({
    id,
    label,
    hint,
    control: h('input', {
      type: 'checkbox', role: 'switch', class: 'switch', id, checked: Boolean(checked), disabled, onchange,
    }),
  });
}

function colorField({ id, label, hint, value, fallback = '#5865f2', onChange, disabled }) {
  let hexInput;
  let swatch;
  let reset;
  const set = (next) => {
    hexInput.value = next ?? '';
    swatch.value = next ?? fallback;
    reset.disabled = Boolean(disabled) || !next;
    onChange(next);
  };
  hexInput = h('input', {
    class: 'input mono input-hex', id, value: value ?? '', placeholder: fallback, maxlength: 7,
    pattern: '#[0-9a-fA-F]{6}', spellcheck: 'false', autocomplete: 'off', disabled,
    oninput: (event) => {
      const next = event.target.value.trim();
      if (next === '') {
        swatch.value = fallback;
        reset.disabled = true;
        onChange(null);
      } else if (/^#[0-9a-f]{6}$/i.test(next)) {
        swatch.value = next.toLowerCase();
        reset.disabled = false;
        onChange(next.toLowerCase());
      }
    },
  });
  swatch = h('input', {
    type: 'color', class: 'swatch', value: value ?? fallback, disabled,
    'aria-label': `${label}: pick a color`,
    oninput: (event) => {
      hexInput.value = event.target.value;
      reset.disabled = false;
      onChange(event.target.value);
    },
  });
  reset = button('Default', {
    kind: 'ghost', small: true, disabled: Boolean(disabled) || value == null, title: `Back to ${fallback}`,
    onclick: () => set(null),
  });
  return field({ id, label, hint, control: h('div', { class: 'color-control' }, swatch, hexInput, reset) });
}

// A list of role IDs as chips, with a dropdown to add one more. Re-renders on change.
function rolesField({ id, label, hint, values, options, onChange, disabled, max = 25, assignable }) {
  const list = asArray(options);
  const flat = list.flatMap((option) => option.options ?? [option]);
  const find = (value) => flat.find((option) => option.value === value);
  const chosen = asArray(values);
  const chips = chosen.length > 0 && h('ul', { class: 'chips', 'aria-label': label }, chosen.map((value) => {
    const option = find(value);
    const name = option?.label ?? `Missing role (${value})`;
    return h('li', { class: 'chip' },
      option?.color && h('span', { class: 'chip-dot', style: { '--dot': option.color } }),
      h('span', null, name),
      h('button', {
        type: 'button', class: 'chip-x', disabled, 'aria-label': `Remove ${name}`,
        onclick: () => onChange(chosen.filter((entry) => entry !== value)),
      }, icon('x', 'icon icon-xs')));
  }));
  const available = list
    .map((option) => (option.options ? { ...option, options: option.options.filter((entry) => !chosen.includes(entry.value)) } : option))
    .filter((option) => (option.options ? option.options.length > 0 : !chosen.includes(option.value)));
  const full = chosen.length >= max;
  const add = picker({
    id,
    value: '',
    options: available,
    none: full ? `Limit of ${max} reached` : 'Add…',
    disabled: Boolean(disabled) || full,
    ariaLabel: `Add a role to ${label}`,
    onchange: (value) => { if (value) onChange([...chosen, value]); },
  });
  return field({ id, label, hint, stacked: true, control: [chips, add] });
}

// ---- Normalizers (the page tolerates either camelCase or snake_case payloads) ---------------

function blankQuestion(type = 'short') {
  return {
    id: `q_${Math.random().toString(36).slice(2, 10)}`,
    type,
    label: '',
    description: '',
    placeholder: '',
    required: true,
    options: [],
  };
}

function blankForm() {
  return {
    id: null,
    name: '',
    description: '',
    status: 'open',
    autoOpenAt: null,
    autoCloseAt: null,
    maxSubmissions: 0,
    cooldownMinutes: 0,
    minAccountAgeDays: 0,
    requiredRoles: [],
    acceptedRoles: [],
    reviewChannel: null,
    reviewerRoles: [],
    embedTitle: '',
    embedDescription: '',
    embedColor: null,
    dmNotifications: true,
    acceptMessage: 'You have been accepted. Welcome aboard!',
    denyMessage: 'Thank you for applying. We cannot offer you a place this time.',
    questions: [blankQuestion()],
    submissionCount: 0,
  };
}

function blankPanel() {
  return {
    id: null,
    channel: null,
    title: 'Apply to join the team',
    description: 'Pick a form below to apply. Your answers go straight to our staff.',
    embedColor: null,
    style: 'buttons',
    formIds: [],
    messageId: null,
  };
}

function normalizeQuestion(raw, index = 0) {
  const type = QUESTION_TYPES.some(([value]) => value === raw?.type) ? raw.type : 'short';
  const options = asArray(raw?.options)
    .map((option) => (typeof option === 'string' ? option : pick(option, 'label', 'value', 'name', 'text')))
    .filter((option) => typeof option === 'string' && option.trim())
    .map((option) => option.trim());
  return {
    id: String(pick(raw, 'id', 'key', 'questionId') ?? `q_${index}`),
    type,
    label: String(pick(raw, 'label', 'question', 'title') ?? ''),
    description: String(pick(raw, 'description', 'hint', 'help') ?? ''),
    placeholder: String(pick(raw, 'placeholder') ?? ''),
    required: raw?.required !== false,
    options,
  };
}

function normalizeForm(raw) {
  const form = raw ?? {};
  const embed = form.embed ?? {};
  const countField = pick(form, 'submissionCount', 'submissionsCount', 'count');
  const submissionCount = typeof countField === 'number'
    ? countField
    : Array.isArray(form.submissions)
      ? form.submissions.length
      : 0;
  return {
    id: form.id !== undefined && form.id !== null ? String(form.id) : null,
    name: String(pick(form, 'name', 'title') ?? ''),
    description: String(pick(form, 'description', 'intro') ?? ''),
    status: statusKey(form.status) === 'closed' ? 'closed' : 'open',
    autoOpenAt: pick(form, 'autoOpenAt', 'autoOpen', 'openAt', 'open_at') ?? null,
    autoCloseAt: pick(form, 'autoCloseAt', 'autoClose', 'closeAt', 'close_at') ?? null,
    maxSubmissions: Number(pick(form, 'maxSubmissions', 'maxSubmissionsCount', 'max') ?? 0) || 0,
    cooldownMinutes: Number(pick(form, 'cooldownMinutes', 'cooldown') ?? 0) || 0,
    minAccountAgeDays: Number(pick(form, 'minAccountAgeDays', 'minAccountAge', 'accountAgeDays') ?? 0) || 0,
    requiredRoles: asArray(pick(form, 'requiredRoles', 'requiredRoleIds')).map(String),
    acceptedRoles: asArray(pick(form, 'acceptedRoles', 'acceptedRoleIds', 'grantRoles')).map(String),
    reviewChannel: pick(form, 'reviewChannel', 'reviewChannelId', 'channel') ?? null,
    reviewerRoles: asArray(pick(form, 'reviewerRoles', 'reviewerRoleIds', 'staffRoles')).map(String),
    embedTitle: String(pick(form, 'embedTitle', 'embed.title') ?? embed.title ?? ''),
    embedDescription: String(pick(form, 'embedDescription', 'embed.description') ?? embed.description ?? ''),
    embedColor: pick(form, 'embedColor', 'embed.color') ?? embed.color ?? null,
    dmNotifications: pick(form, 'dmNotifications', 'dmNotify', 'notifyApplicant', 'dmOnDecision') !== false,
    acceptMessage: String(pick(form, 'acceptMessage', 'acceptedMessage', 'dmAccept') ?? ''),
    denyMessage: String(pick(form, 'denyMessage', 'deniedMessage', 'dmDeny') ?? ''),
    questions: asArray(form.questions).map(normalizeQuestion),
    submissionCount: submissionCount || 0,
  };
}

function normalizePanel(raw) {
  const panel = raw ?? {};
  const formsField = pick(panel, 'formIds', 'forms', 'formId');
  const formIds = asArray(formsField)
    .map((entry) => String(typeof entry === 'object' && entry !== null ? (entry.id ?? entry.formId ?? '') : entry))
    .filter(Boolean);
  return {
    id: panel.id !== undefined && panel.id !== null ? String(panel.id) : null,
    channel: pick(panel, 'channel', 'channelId') ?? null,
    title: String(pick(panel, 'title', 'name') ?? ''),
    description: String(pick(panel, 'description') ?? ''),
    embedColor: pick(panel, 'embedColor', 'color') ?? null,
    style: panel.style === 'select' ? 'select' : 'buttons',
    formIds,
    messageId: pick(panel, 'messageId', 'message_id') ?? null,
  };
}

function normalizeSubmission(raw) {
  const submission = raw ?? {};
  const applicant = submission.applicant ?? submission.user ?? submission.member ?? {};
  const userId = String(pick(applicant, 'id', 'userId') ?? pick(submission, 'userId', 'applicantId', 'memberId') ?? '');
  const name = String(pick(applicant, 'displayName', 'name', 'username')
    ?? pick(submission, 'username', 'userName', 'applicantName', 'displayName')
    ?? 'Unknown member');
  const code = pick(submission, 'appCode', 'code', 'reference')
    ?? (submission.id !== undefined && submission.id !== null ? `APP-${submission.id}` : 'APP');
  return {
    id: submission.id !== undefined && submission.id !== null ? String(submission.id) : null,
    appCode: String(code),
    userId,
    name,
    avatar: avatarUrl(userId, pick(applicant, 'avatar', 'avatarUrl', 'avatarURL') ?? pick(submission, 'avatar', 'avatarUrl')),
    formId: pick(submission, 'formId') ?? pick(submission.form, 'id') ?? null,
    formName: String(pick(submission, 'formName') ?? pick(submission.form, 'name') ?? ''),
    status: statusKey(pick(submission, 'status') ?? 'pending'),
    createdAt: pick(submission, 'createdAt', 'submittedAt', 'created', 'timestamp') ?? null,
    updatedAt: pick(submission, 'updatedAt', 'reviewedAt', 'decidedAt') ?? null,
    reviewerId: pick(submission, 'reviewerId', 'assigneeId', 'assignedTo', 'assignedToId') ?? null,
    reviewerName: pick(submission, 'reviewerName', 'assigneeName', 'assignedToName') ?? null,
    reason: String(pick(submission, 'reason', 'decisionReason') ?? ''),
  };
}

function normalizeStats(raw) {
  const stats = raw ?? {};
  return {
    total: Number(pick(stats, 'total', 'totalSubmissions') ?? 0) || 0,
    pending: Number(stats.pending ?? 0) || 0,
    underReview: Number(pick(stats, 'underReview', 'under_review') ?? 0) || 0,
    infoRequested: Number(pick(stats, 'infoRequested', 'info_requested') ?? 0) || 0,
    accepted: Number(stats.accepted ?? 0) || 0,
    denied: Number(stats.denied ?? 0) || 0,
    acceptanceRate: pick(stats, 'acceptanceRate', 'acceptance_rate') ?? null,
    avgReviewMs: pick(stats, 'avgReviewMs', 'averageReviewMs', 'avgReviewTimeMs', 'avgReviewTime') ?? null,
    byForm: asArray(stats.byForm).map((entry) => ({
      id: String(pick(entry, 'formId', 'id') ?? ''),
      name: String(pick(entry, 'name', 'formName') ?? 'Form'),
      total: Number(pick(entry, 'total', 'submissions', 'count') ?? 0) || 0,
      pending: Number(entry.pending ?? 0) || 0,
      accepted: Number(entry.accepted ?? 0) || 0,
      denied: Number(entry.denied ?? 0) || 0,
    })),
    byStaff: asArray(stats.byStaff).map((entry) => ({
      id: String(pick(entry, 'id', 'userId', 'reviewerId') ?? ''),
      name: String(pick(entry, 'name', 'username', 'reviewerName', 'displayName') ?? 'Unknown reviewer'),
      reviewed: Number(pick(entry, 'reviewed', 'total', 'reviewedCount', 'count') ?? 0) || 0,
      accepted: Number(entry.accepted ?? 0) || 0,
      denied: Number(entry.denied ?? 0) || 0,
      avgReviewMs: pick(entry, 'avgReviewMs', 'averageReviewMs', 'avgReviewTimeMs', 'avgReviewTime') ?? null,
    })),
  };
}

function formPayload(draft) {
  const embed = {
    title: draft.embedTitle.trim(),
    description: draft.embedDescription.trim(),
    color: draft.embedColor,
  };
  const openAt = draft.autoOpenAt ? toMs(draft.autoOpenAt) : null;
  const closeAt = draft.autoCloseAt ? toMs(draft.autoCloseAt) : null;
  return {
    name: draft.name.trim(),
    description: draft.description.trim(),
    status: draft.status === 'closed' ? 'closed' : 'open',
    // Dates go out as epoch milliseconds, and the original names as well, so both the documented
    // API and a build that reads `autoOpenAt` see the same value.
    openAt,
    closeAt,
    autoOpenAt: openAt,
    autoCloseAt: closeAt,
    maxSubmissions: Number(draft.maxSubmissions) || 0,
    cooldownMinutes: Number(draft.cooldownMinutes) || 0,
    minAccountAgeDays: Number(draft.minAccountAgeDays) || 0,
    requiredRoles: draft.requiredRoles,
    acceptedRoles: draft.acceptedRoles,
    reviewChannel: draft.reviewChannel || null,
    reviewChannelId: draft.reviewChannel || null,
    reviewerRoles: draft.reviewerRoles,
    staffRoles: draft.reviewerRoles,
    embed,
    embedTitle: embed.title,
    embedDescription: embed.description,
    embedColor: embed.color,
    dmNotifications: Boolean(draft.dmNotifications),
    dmOnDecision: Boolean(draft.dmNotifications),
    acceptMessage: draft.acceptMessage,
    denyMessage: draft.denyMessage,
    questions: draft.questions.map((question) => ({
      id: question.id,
      type: question.type,
      label: question.label.trim(),
      description: question.description.trim(),
      placeholder: question.placeholder.trim(),
      required: Boolean(question.required),
      options: question.options,
    })),
  };
}

function panelPayload(draft) {
  const embed = {
    title: draft.title.trim(),
    description: draft.description.trim(),
    color: draft.embedColor,
  };
  return {
    channel: draft.channel || null,
    channelId: draft.channel || null,
    title: draft.title.trim(),
    description: draft.description.trim(),
    color: draft.embedColor ?? null,
    embedColor: draft.embedColor ?? null,
    embed,
    style: draft.style,
    formIds: draft.formIds,
    form_ids: draft.formIds,
  };
}

function localDateTime(value) {
  const ms = toMs(value);
  if (ms == null) return '';
  const date = new Date(ms);
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalDateTime(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// ---- Page ------------------------------------------------------------------------------------

export const applicationsPage = {
  key: 'applications',
  module: 'applications',
  label: 'Applications',
  icon: 'file-text',
  group: 'Community',
  intro: 'Staff applications with unlimited forms, review decisions, Discord panels and analytics. Members apply from Discord or straight from this dashboard.',

  render(ctx) {
    const state = (ctx.ui.applications ??= {});
    if (!state.filters) state.filters = { status: '', formId: '', q: '' };
    if (!state.apply) state.apply = { formId: '', answers: {}, step: 0, draftLoading: false, draftError: null, builtFor: null, submitting: false };
    state.submissions ??= [];
    state.total ??= 0;
    state.listSeq ??= 0;
    state.detailSeq ??= 0;
    state.tab ??= 'submissions';
    state.formEditing ??= null;
    state.formDraft ??= null;
    state.panelEditing ??= null;
    state.panelDraft ??= null;
    state.forms ??= null;
    state.panels ??= null;
    state.stats ??= null;
    state.formsLoading ??= false;
    state.statsLoading ??= false;
    state.listLoading ??= false;
    state.listError ??= null;
    state.formsError ??= null;
    state.statsError ??= null;
    state.selectedId ??= null;
    state.detail ??= null;
    state.detailLoading ??= false;
    state.detailError ??= null;
    state.detailKey ??= null;

    state.rerender = {};
    const repaint = (key) => state.rerender?.[key]?.();
    const readOnly = Boolean(ctx.readOnly);
    const selfId = String(ctx.me.user.id);
    const nameForForm = (id) => (state.forms ?? []).find((form) => form.id === String(id))?.name || '';
    const formNameOf = (submission) => submission.formName || nameForForm(submission.formId) || 'Application';

    let searchTimer = 0;
    let reviewBusy = false;

    // ---- Data loading ---------------------------------------------------------------------

    function absorbForms(res) {
      if (res?.forms) state.forms = asArray(res.forms).map(normalizeForm);
      else if (res?.form) {
        const saved = normalizeForm(res.form);
        state.forms = (state.forms ?? []).some((form) => form.id === saved.id)
          ? (state.forms ?? []).map((form) => (form.id === saved.id ? saved : form))
          : [...(state.forms ?? []), saved];
      }
      state.rerender?.filterForms?.();
      repaint('forms');
      repaint('panels');
      repaint('analytics');
    }

    function absorbPanels(res) {
      if (res?.panels) state.panels = asArray(res.panels).map(normalizePanel);
      else if (res?.panel) {
        const saved = normalizePanel(res.panel);
        state.panels = (state.panels ?? []).some((panel) => panel.id === saved.id)
          ? (state.panels ?? []).map((panel) => (panel.id === saved.id ? saved : panel))
          : [...(state.panels ?? []), saved];
      }
      repaint('panels');
    }

    async function ensureForms({ force = false } = {}) {
      if (state.formsLoading) return;
      if (state.forms !== null && !force) return;
      state.formsLoading = true;
      state.formsError = null;
      repaint('forms');
      repaint('panels');
      try {
        const res = await ctx.fetch('/applications/forms');
        state.forms = asArray(res?.forms).map(normalizeForm);
        state.panels = asArray(res?.panels).map(normalizePanel);
      } catch (error) {
        if (error.status !== 401) state.formsError = error.message;
      } finally {
        state.formsLoading = false;
        state.rerender?.filterForms?.();
        repaint('forms');
        repaint('panels');
        repaint('analytics');
      }
    }

    async function ensureStats({ force = false } = {}) {
      if (state.statsLoading) return;
      if (state.stats !== null && !force) return;
      state.statsLoading = true;
      state.statsError = null;
      repaint('analytics');
      try {
        state.stats = normalizeStats(await ctx.fetch('/applications/stats'));
      } catch (error) {
        if (error.status !== 401) state.statsError = error.message;
      } finally {
        state.statsLoading = false;
        repaint('analytics');
      }
    }

    async function loadSubmissions({ silent = false } = {}) {
      const seq = ++state.listSeq;
      state.listLoading = true;
      state.listError = null;
      if (!silent) repaint('submissions');
      try {
        const query = new URLSearchParams();
        if (state.filters.formId) query.set('formId', state.filters.formId);
        if (state.filters.status) query.set('status', state.filters.status);
        if (state.filters.q.trim()) query.set('q', state.filters.q.trim());
        const suffix = query.toString() ? `?${query}` : '';
        const res = await ctx.fetch(`/applications/submissions${suffix}`);
        if (seq !== state.listSeq) return;
        state.submissions = asArray(res?.submissions ?? res?.items).map(normalizeSubmission);
        state.total = Number(res?.total ?? state.submissions.length) || 0;
      } catch (error) {
        if (seq !== state.listSeq || error.status === 401) return;
        state.listError = error.message;
      } finally {
        if (seq === state.listSeq) {
          state.listLoading = false;
          repaint('submissions');
        }
      }
    }

    async function openSubmission(id, { quiet = false } = {}) {
      const seq = ++state.detailSeq;
      state.selectedId = String(id);
      if (!quiet) {
        state.detail = null;
        state.detailLoading = true;
        state.detailError = null;
      }
      repaint('submissions');
      try {
        const res = await ctx.fetch(`/applications/submissions/${encodeURIComponent(id)}`);
        if (seq !== state.detailSeq) return;
        state.detail = {
          submission: res?.submission ?? res ?? {},
          previousApps: asArray(res?.previousApps ?? res?.submission?.previousApps),
          modHistory: res?.modHistory ?? res?.submission?.modHistory ?? null,
        };
        state.detailError = null;
      } catch (error) {
        if (seq !== state.detailSeq || error.status === 401) return;
        if (!quiet) state.detailError = error.message;
        else ctx.toast(error.message, 'error');
      } finally {
        if (seq === state.detailSeq) {
          state.detailLoading = false;
          repaint('submissions');
        }
      }
    }

    function closeDetail() {
      state.detailSeq += 1;
      state.selectedId = null;
      state.detail = null;
      state.detailError = null;
      state.detailLoading = false;
      state.detailKey = null;
      repaint('submissions');
    }

    async function refreshAfterReview() {
      if (!state.selectedId) return;
      await openSubmission(state.selectedId, { quiet: true });
      loadSubmissions({ silent: true });
    }

    // ---- Tab strip ------------------------------------------------------------------------

    const tabButtons = PAGE_TABS.map(([key, label]) => h('button', {
      type: 'button',
      role: 'tab',
      class: 'tab',
      id: `app-tab-${key}`,
      'aria-controls': `app-pane-${key}`,
      'aria-selected': 'false',
      tabindex: '-1',
      onclick: () => showTab(key),
    }, label));

    const tabsHost = h('div', {
      class: 'tabs',
      role: 'tablist',
      'aria-label': 'Applications sections',
      style: { margin: '0 0 20px' },
      onkeydown: (event) => {
        const index = PAGE_TABS.findIndex(([key]) => key === state.tab);
        const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
        if (step) {
          event.preventDefault();
          const next = PAGE_TABS[(index + step + PAGE_TABS.length) % PAGE_TABS.length][0];
          showTab(next, { focus: true });
        } else if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          showTab(PAGE_TABS[event.key === 'Home' ? 0 : PAGE_TABS.length - 1][0], { focus: true });
        }
      },
    }, tabButtons);

    // ---- Submissions & review -------------------------------------------------------------

    const submissionsPane = buildSubmissionsPane();
    const formsPane = buildFormsPane();
    const panelsPane = buildPanelsPane();
    const analyticsPane = buildAnalyticsPane();
    const paneNodes = {};
    for (const [key, node] of Object.entries({
      submissions: submissionsPane,
      forms: formsPane,
      panels: panelsPane,
      analytics: analyticsPane,
    })) {
      paneNodes[key] = h('div', {
        id: `app-pane-${key}`,
        role: 'tabpanel',
        'aria-labelledby': `app-tab-${key}`,
        hidden: true,
      }, node);
    }

    function showTab(key, { focus = false } = {}) {
      if (!paneNodes[key]) return;
      state.tab = key;
      for (const node of tabButtons) {
        const active = node.id === `app-tab-${key}`;
        node.setAttribute('aria-selected', String(active));
        node.tabIndex = active ? 0 : -1;
      }
      for (const [name, pane] of Object.entries(paneNodes)) pane.hidden = name !== key;
      const pane = paneNodes[key];
      if (pane.isConnected) {
        settleControls(root);
        crossfade(pane);
      }
      if (key === 'submissions') state.rerender.syncFilters?.();
      if (key === 'analytics') state.rerender.analytics?.();
      ensureTab(key);
      if (focus) document.getElementById(`app-tab-${key}`)?.focus();
    }

    function ensureTab(key) {
      if (key === 'submissions' && !state.listLoading) loadSubmissions();
      if (key === 'forms' || key === 'panels') ensureForms();
      if (key === 'analytics') {
        ensureForms();
        ensureStats();
        repaint('apply');
      }
    }

    function buildSubmissionsPane() {
      const formFilter = h('select', {
        class: 'select ticket-filter-select',
        id: 'app-form-filter',
        'aria-label': 'Filter applications by form',
        onchange: (event) => {
          state.filters.formId = event.target.value;
          state.selectedId = null;
          loadSubmissions();
        },
      });
      const fillFormFilter = () => {
        const current = state.filters.formId;
        const forms = state.forms ?? [];
        formFilter.replaceChildren(
          h('option', { value: '' }, 'All forms'),
          ...forms.map((form) => h('option', { value: form.id }, form.name || 'Untitled form')),
          ...(current && !forms.some((form) => form.id === current) ? [h('option', { value: current }, 'Deleted form')] : []),
        );
        formFilter.value = current;
      };
      state.rerender.filterForms = fillFormFilter;
      fillFormFilter();

      const statusGroup = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Filter applications by status' });
      for (const [value, label] of STATUS_FILTERS) {
        statusGroup.append(h('label', { class: 'seg' },
          h('input', {
            type: 'radio',
            name: 'app-status-filter',
            id: `app-status-${value || 'all'}`,
            value,
            checked: state.filters.status === value,
            onchange: () => {
              state.filters.status = value;
              state.selectedId = null;
              loadSubmissions();
            },
          }),
          h('span', null, label)));
      }

      const search = h('input', {
        type: 'search',
        class: 'input ticket-search-input',
        id: 'app-search',
        placeholder: 'Search by name, ID or application code',
        'aria-label': 'Search applications',
        value: state.filters.q,
        autocomplete: 'off',
        oninput: (event) => {
          state.filters.q = event.target.value;
          clearTimeout(searchTimer);
          searchTimer = setTimeout(() => loadSubmissions(), 320);
        },
      });

      const countHint = h('span', { class: 'field-hint mono' });
      const refresh = button('Refresh', {
        kind: 'ghost', small: true, icon: 'refresh-cw',
        onclick: () => loadSubmissions(),
      });

      const toolbar = h('div', { class: 'ticket-toolbar' },
        h('div', { class: 'ticket-toolbar-filters' }, statusGroup, formFilter, search),
        h('div', { class: 'action-row' }, countHint, refresh));

      const listMount = h('div');

      function renderSubmissionsList() {
        countHint.textContent = state.listLoading && !state.submissions.length
          ? 'Loading…'
          : `${number(state.total)} ${state.total === 1 ? 'application' : 'applications'}`;
        refresh.disabled = state.listLoading;

        if (state.selectedId) {
          renderDetail();
          return;
        }

        if (state.listLoading && state.submissions.length === 0) {
          listMount.replaceChildren(loadingBlock('Loading applications…', 5));
          return;
        }
        if (state.listError) {
          listMount.replaceChildren(
            alert('error', 'triangle-alert', state.listError),
            h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => loadSubmissions() })));
          return;
        }
        if (state.submissions.length === 0) {
          const filtered = Boolean(state.filters.status || state.filters.formId || state.filters.q.trim());
          listMount.replaceChildren(emptyState('file-text',
            filtered ? 'No applications match these filters.' : 'No applications yet.',
            filtered
              ? 'Clear the status, form or search filters to see every application.'
              : 'Post a Discord panel or share a form link. New applications appear here as soon as they arrive.'));
          return;
        }

        listMount.replaceChildren(h('ul', { class: 'server-list', style: { 'max-width': 'none' } },
          state.submissions.map(submissionRow)));
      }

      function submissionRow(submission) {
        const reviewer = submission.reviewerName
          || (submission.reviewerId ? `Member ${submission.reviewerId}` : 'Unassigned');
        return h('li', {
          class: 'server-row',
          role: 'button',
          tabindex: '0',
          style: { 'cursor': 'pointer', 'flex-wrap': 'wrap', 'row-gap': '8px' },
          'aria-label': `Review application ${submission.appCode} from ${submission.name}`,
          onclick: () => openSubmission(submission.id),
          onkeydown: (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            openSubmission(submission.id);
          },
        },
        h('img', { class: 'server-icon', src: submission.avatar, alt: '' }),
        h('div', { class: 'server-text' },
          h('p', { class: 'server-name' }, submission.name, ' ', h('span', { class: 'mono muted' }, submission.appCode)),
          h('p', { class: 'server-sub' }, `${submission.formName} · submitted ${timeAgo(submission.createdAt)}`),
          h('p', { class: 'server-sub' }, `Reviewer: ${reviewer}`)),
        statusBadge(submission.status),
        icon('chevron-right', 'icon'));
      }

      function renderDetail() {
        if (state.detailLoading && !state.detail) {
          listMount.replaceChildren(loadingBlock('Loading the application…', 6));
          return;
        }
        if (state.detailError) {
          listMount.replaceChildren(
            h('div', { class: 'action-row' }, button('Back to applications', { kind: 'ghost', icon: 'arrow-left', onclick: closeDetail })),
            alert('error', 'triangle-alert', state.detailError));
          return;
        }
        const detail = state.detail ?? {};
        const submission = detail.submission ?? {};
        const info = normalizeSubmission(submission);
        const wrap = h('div', { class: 'ticket-viewer-wrap' });

        wrap.append(
          h('div', { class: 'ticket-viewer-bar' },
            h('img', { class: 'server-icon', src: info.avatar, alt: '' }),
            h('div', { class: 'ticket-viewer-title' },
              h('div', null,
                h('p', { class: 'ticket-viewer-name' }, info.name),
                h('p', { class: 'ticket-viewer-id mono' }, `${info.appCode} · ${info.formName}`))),
            h('div', { class: 'action-row' },
              statusBadge(info.status),
              button('Back', { kind: 'ghost', small: true, icon: 'arrow-left', onclick: closeDetail }))),
          h('dl', { class: 'facts ticket-meta-facts' },
            fact('Submitted', formatDate(info.createdAt)),
            fact('Account created', accountCreated(submission)),
            fact('Joined server', joinedServer(submission)),
            fact('Reviewer', info.reviewerName || (info.reviewerId ? `Member ${info.reviewerId}` : 'Unassigned')),
            fact('Member ID', info.userId || '—')),
          reviewActions(info),
          answersGroup(submission, detail),
          previousApplicationsGroup(detail.previousApps),
          moderationGroup(detail.modHistory),
          notesGroup(submission));

        listMount.replaceChildren(wrap);
        const key = `${info.id}:${info.status}:${String(pick(submission, 'updatedAt', 'reviewedAt') ?? '')}`;
        if (state.detailKey !== key) {
          state.detailKey = key;
          if (wrap.isConnected) crossfade(wrap);
        }
      }

      function accountCreated(submission) {
        const applicant = submission.applicant ?? submission.user ?? {};
        return formatDate(pick(applicant, 'createdAt', 'accountCreatedAt', 'createdTimestamp')
          ?? pick(submission, 'accountCreatedAt', 'userCreatedAt', 'accountCreated'));
      }

      function joinedServer(submission) {
        const applicant = submission.applicant ?? submission.member ?? {};
        return formatDate(pick(applicant, 'joinedAt', 'joinedTimestamp')
          ?? pick(submission, 'joinedAt', 'memberJoinedAt', 'serverJoinedAt'));
      }

      function answersOf(submission) {
        const raw = pick(submission, 'answers', 'responses', 'fields');
        const questions = asArray(submission.form?.questions).length
          ? asArray(submission.form.questions)
          : asArray((state.forms ?? []).find((form) => form.id === String(submission.formId))?.questions);
        const labelFor = (questionId) => {
          const found = questions.find((question) => String(question.id) === String(questionId));
          return found?.label || null;
        };
        if (Array.isArray(raw)) {
          return raw.map((entry, index) => ({
            label: String(pick(entry, 'label', 'question', 'questionLabel', 'name') ?? labelFor(entry?.questionId) ?? `Question ${index + 1}`),
            value: answerText(pick(entry, 'answer', 'value', 'response', 'text')),
          }));
        }
        if (raw && typeof raw === 'object') {
          return Object.entries(raw).map(([key, value]) => ({
            label: String(labelFor(key) ?? humanize(key)),
            value: answerText(value),
          }));
        }
        return [];
      }

      function answersGroup(submission, detail) {
        const answers = answersOf(submission);
        const extra = asArray(detail?.answers).length ? detail.answers : null;
        const rows = answers.length ? answers : (extra ?? []).map((entry, index) => ({
          label: String(pick(entry, 'label', 'question') ?? `Question ${index + 1}`),
          value: answerText(pick(entry, 'answer', 'value', 'response')),
        }));
        return group('Answers', rows.length ? 'What the applicant wrote.' : 'No answers were recorded.',
          rows.length
            ? h('dl', { class: 'ticket-answers-list' }, rows.map((entry) => h('div', { class: 'ticket-answer-item' },
              h('dt', { class: 'ticket-answer-q' }, entry.label),
              h('dd', { class: 'ticket-answer-a' }, entry.value || '—'))))
            : h('p', { class: 'empty' }, 'This application has no answers.'));
      }

      function previousApplicationsGroup(previous) {
        const list = asArray(previous);
        return group('Previous applications', list.length ? 'Earlier applications from this member.' : 'First time applying.',
          list.length
            ? h('ul', { class: 'server-list', style: { 'max-width': 'none' } }, list.map((entry) => {
              const item = normalizeSubmission(entry);
              return h('li', { class: 'server-row' },
                h('img', { class: 'server-icon', src: item.avatar, alt: '' }),
                h('div', { class: 'server-text' },
                  h('p', { class: 'server-name' }, item.appCode),
                  h('p', { class: 'server-sub' }, `${item.formName} · ${timeAgo(item.createdAt)}`)),
                statusBadge(item.status),
                button('Open', {
                  kind: 'ghost', small: true, icon: 'eye',
                  onclick: () => item.id && openSubmission(item.id),
                }));
            }))
            : h('p', { class: 'empty' }, 'This is the first application from this member.'));
      }

      function moderationGroup(history) {
        if (!history) {
          return group('Moderation history', 'Summary of cases on this member.',
            h('p', { class: 'empty' }, 'No moderation history was found for this member.'));
        }
        const counts = [];
        const entries = Array.isArray(history)
          ? history
          : Array.isArray(history.cases)
            ? history.cases
            : Array.isArray(history.recent)
              ? history.recent
              : [];
        if (history && typeof history === 'object' && !Array.isArray(history)) {
          for (const [key, value] of Object.entries(history)) {
            if (['cases', 'recent', 'items', 'notes', 'list', 'history'].includes(key)) continue;
            if (typeof value === 'number') counts.push([humanize(key), number(value)]);
            else if (typeof value === 'string' && /^\d+$/.test(value)) counts.push([humanize(key), number(Number(value))]);
          }
        }
        const nodes = [];
        if (counts.length) {
          nodes.push(h('dl', { class: 'facts' }, counts.slice(0, 6).map(([label, value]) => fact(label, value))));
        }
        if (entries.length) {
          nodes.push(h('ul', { class: 'server-list', style: { 'max-width': 'none' } }, entries.slice(0, 10).map((entry) => {
            const kind = humanize(pick(entry, 'type', 'action') ?? 'Case');
            return h('li', { class: 'server-row' },
              icon(kind.toLowerCase().includes('ban') ? 'gavel' : 'shield', 'icon'),
              h('div', { class: 'server-text' },
                h('p', { class: 'server-name' }, kind),
                h('p', { class: 'server-sub' }, String(pick(entry, 'reason', 'note') ?? 'No reason recorded'))),
              h('span', { class: 'muted nowrap', title: fullTime(pick(entry, 'createdAt', 'at', 'date')) },
                timeAgo(pick(entry, 'createdAt', 'at', 'date'))));
          })));
        }
        return group('Moderation history', 'Summary of cases on this member.',
          nodes.length ? h('div', { class: 'form' }, ...nodes) : h('p', { class: 'empty' }, 'No moderation history was found for this member.'));
      }

      function notesGroup(submission) {
        const notes = asArray(pick(submission, 'notes', 'internalNotes', 'staffNotes', 'comments'));
        const noteInput = textareaInput({
          id: 'app-note',
          value: '',
          rows: 2,
          maxlength: 2000,
          placeholder: 'Add a note for the rest of the staff team…',
          disabled: readOnly,
          ariaLabel: 'Internal note',
        });
        const addNote = button('Add internal note', {
          kind: 'secondary', small: true, icon: 'message-square',
          disabled: readOnly,
          onclick: () => review({ action: 'note', note: noteInput.value.trim() }),
        });
        const timeline = notes.length
          ? h('ol', { class: 'ticket-answers-list', style: { 'list-style': 'none', 'margin': '0', 'padding': '0' } },
            notes.map((note) => {
              const author = String(pick(note, 'authorName', 'username', 'staffName', 'byName')
                ?? (note?.by || note?.authorId ? 'Staff member' : 'Staff'));
              const body = String(pick(note, 'note', 'text', 'body', 'message', 'content') ?? '');
              const at = pick(note, 'createdAt', 'created', 'at', 'timestamp', 'date');
              return h('li', { class: 'ticket-answer-item' },
                h('div', { class: 'action-row', style: { 'justify-content': 'space-between' } },
                  h('p', { class: 'ticket-answer-q' }, author),
                  h('span', { class: 'muted', title: fullTime(at) }, timeAgo(at))),
                h('p', { class: 'ticket-answer-a' }, body || '—'));
            }))
          : h('p', { class: 'empty' }, 'No internal notes yet. Notes stay on this application and are never shown to the member.');

        return group('Internal notes', 'Staff only. The applicant never sees these.', timeline,
          field({ id: 'app-note-field', label: 'New note', control: noteInput }),
          h('div', { class: 'action-row' }, addNote));
      }

      function reviewActions(info) {
        const reasonInput = textareaInput({
          id: 'app-reason',
          value: String(info.reason || ''),
          rows: 2,
          maxlength: 1000,
          placeholder: 'Optional for accept, required for deny and more info…',
          disabled: readOnly,
          ariaLabel: 'Reason for the decision',
        });

        const assignInput = textInput({
          id: 'app-assignee',
          value: '',
          placeholder: 'Member ID',
          maxlength: 20,
          mono: true,
          disabled: readOnly,
          ariaLabel: 'Reviewer member ID',
          style: { 'max-width': '180px' },
        });

        const accept = button('Accept', {
          kind: 'primary', icon: 'check', disabled: readOnly,
          onclick: () => review({ action: 'accept', reason: reasonInput.value.trim() }),
        });
        const deny = button('Deny', {
          kind: 'secondary', icon: 'x', disabled: readOnly,
          onclick: () => review({ action: 'deny', reason: reasonInput.value.trim() }),
        });
        const moreInfo = button('Request more info', {
          kind: 'secondary', icon: 'message-square', disabled: readOnly,
          onclick: () => review({ action: 'request_info', reason: reasonInput.value.trim() }),
        });
        const underReview = button('Place under review', {
          kind: 'secondary', icon: 'hourglass', disabled: readOnly,
          onclick: () => review({ action: 'under_review', reason: reasonInput.value.trim() }),
        });
        const decisions = h('div', { class: 'field field-stacked' },
          h('div', { class: 'action-row' }, accept, deny, moreInfo, underReview));

        const assignToMe = button('Assign to me', {
          kind: 'secondary', small: true, icon: 'user-plus', disabled: readOnly,
          onclick: () => review({ action: 'assign', assigneeId: selfId }),
        });
        const assign = button('Assign', {
          kind: 'secondary', small: true, icon: 'user', disabled: readOnly,
          onclick: () => {
            const value = assignInput.value.trim();
            if (!/^\d{17,20}$/.test(value)) {
              ctx.toast('Type the member ID to assign, or use "Assign to me".', 'error');
              assignInput.focus();
              return;
            }
            review({ action: 'assign', assigneeId: value });
          },
        });
        const unassign = button('Unassign', {
          kind: 'ghost', small: true, disabled: readOnly,
          onclick: () => review({ action: 'assign', assigneeId: null }),
        });
        const assignControl = h('div', { class: 'action-row', style: { 'justify-content': 'flex-end' } },
          assignInput, assignToMe, assign, unassign);

        return group('Review', 'Decide this application. Every decision is saved with the staff member and the time.',
          field({
            id: 'app-reason-field',
            label: 'Reason',
            hint: 'Shown to the member in the DM when the form sends one, and always saved on the application.',
            control: reasonInput,
          }),
          decisions,
          field({
            id: 'app-assignee-field',
            label: 'Assign reviewer',
            hint: 'Assign the application to yourself or another staff member by ID.',
            control: assignControl,
          }));
      }

      // Review and note requests share one endpoint. State is refreshed from the server afterwards.
      async function review({ action, reason = null, note = null, assigneeId }) {
        if (readOnly || reviewBusy || !state.selectedId) return;
        if ((action === 'deny' || action === 'request_info') && (reason ?? '').length < 3) {
          ctx.toast('Add a short reason first. The member sees it.', 'error');
          document.getElementById('app-reason')?.focus();
          return;
        }
        if (action === 'note' && !note) {
          ctx.toast('Write the note first.', 'error');
          document.getElementById('app-note')?.focus();
          return;
        }
        reviewBusy = true;
        try {
          const body = { action, reason: reason || null, note: note || null };
          if (assigneeId !== undefined) body.assigneeId = assigneeId;
          const res = await ctx.post(`/applications/submissions/${encodeURIComponent(state.selectedId)}/review`, body);
          if (res?.submission && state.detail) state.detail.submission = res.submission;
          const messages = {
            accept: 'Application accepted.',
            deny: 'Application denied.',
            request_info: 'More information requested.',
            under_review: 'Application placed under review.',
            assign: assigneeId ? 'Reviewer assigned.' : 'Reviewer removed.',
            note: 'Internal note added.',
          };
          ctx.toast(messages[action] ?? 'Saved.', 'success');
          repaint('submissions');
          await refreshAfterReview();
        } catch (error) {
          if (error.status !== 401) ctx.toast(error.message, 'error');
        } finally {
          reviewBusy = false;
        }
      }

      function syncFilters() {
        for (const input of statusGroup.querySelectorAll('input[type="radio"]')) {
          input.checked = input.value === state.filters.status;
        }
        formFilter.value = state.filters.formId;
        search.value = state.filters.q;
        if (statusGroup.isConnected) settleControls(statusGroup.parentElement ?? statusGroup);
      }

      state.rerender.submissions = renderSubmissionsList;
      state.rerender.syncFilters = syncFilters;
      renderSubmissionsList();

      return h('div', { class: 'form' }, toolbar, listMount);
    }

    // ---- Form builder --------------------------------------------------------------------

    function buildFormsPane() {
      const listMount = h('div', { class: 'form' });
      const editorMount = h('div', { class: 'form' });

      function renderForms() {
        if (state.formEditing !== null) {
          listMount.hidden = true;
          editorMount.hidden = false;
          renderFormEditor();
          return;
        }
        listMount.hidden = false;
        editorMount.hidden = true;
        editorMount.replaceChildren();
        renderFormsList();
      }

      function renderFormsList() {
        if (state.formsLoading && state.forms === null) {
          listMount.replaceChildren(loadingBlock('Loading forms…', 4));
          return;
        }
        if (state.formsError) {
          listMount.replaceChildren(
            alert('error', 'triangle-alert', state.formsError),
            h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => ensureForms({ force: true }) })));
          return;
        }
        const forms = state.forms ?? [];
        const header = h('div', { class: 'action-row' },
          button('New form', {
            kind: 'primary', icon: 'plus', disabled: readOnly,
            onclick: () => {
              state.formEditing = 'new';
              state.formDraft = blankForm();
              renderForms();
              requestAnimationFrame(() => document.getElementById('app-form-name')?.focus());
            },
          }),
          button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', onclick: () => ensureForms({ force: true }) }),
          h('p', { class: 'field-hint' }, 'Forms are unlimited. Open forms accept new applications; closed forms stay readable.'));

        if (forms.length === 0) {
          listMount.replaceChildren(header, emptyState('file-text', 'No forms yet.',
            'Create a form, add its questions, then publish it in a Discord panel.'));
          return;
        }

        listMount.replaceChildren(header, h('ul', { class: 'server-list', style: { 'max-width': 'none' } },
          forms.map((form) => h('li', { class: 'server-row', style: { 'flex-wrap': 'wrap', 'row-gap': '8px' } },
            icon('file-text', 'icon'),
            h('div', { class: 'server-text' },
              h('p', { class: 'server-name' }, form.name || 'Untitled form'),
              h('p', { class: 'server-sub' }, `${form.questions.length} ${form.questions.length === 1 ? 'question' : 'questions'} · ${number(form.submissionCount)} ${form.submissionCount === 1 ? 'submission' : 'submissions'}`),
              form.description && h('p', { class: 'server-sub' }, form.description)),
            h('span', { class: `badge ${form.status === 'open' ? 'badge-success' : 'badge-muted'}` }, form.status === 'open' ? 'Open' : 'Closed'),
            h('div', { class: 'action-row' },
              button('Edit', { kind: 'secondary', small: true, icon: 'pencil', onclick: () => editForm(form) }),
              button('Duplicate', { kind: 'ghost', small: true, icon: 'copy', disabled: readOnly, onclick: () => duplicateForm(form) }),
              button(null, {
                kind: 'ghost', small: true, icon: 'trash-2', aria: `Delete ${form.name || 'form'}`, title: 'Delete form',
                disabled: readOnly, onclick: () => removeForm(form),
              }))))));
      }

      function editForm(form) {
        state.formEditing = form.id ?? 'new';
        state.formDraft = normalizeForm(form);
        renderForms();
        requestAnimationFrame(() => document.getElementById('app-form-name')?.focus());
      }

      function closeFormEditor() {
        state.formEditing = null;
        state.formDraft = null;
        renderForms();
      }

      async function duplicateForm(form) {
        if (readOnly) return;
        const draft = normalizeForm(form);
        draft.id = null;
        draft.name = `${draft.name || 'Form'} copy`.slice(0, 100);
        draft.questions = draft.questions.map((question) => ({ ...question, id: `q_${Math.random().toString(36).slice(2, 10)}` }));
        try {
          const res = await ctx.post('/applications/forms', formPayload(draft));
          absorbForms(res);
          ctx.toast('Form duplicated.', 'success');
        } catch (error) {
          if (error.status !== 401) ctx.toast(error.message, 'error');
        }
      }

      function removeForm(form) {
        if (readOnly) return;
        if (!confirm(`Delete "${form.name || 'this form'}"? Its submissions stay in the list but the form can no longer be used.`)) return;
        ctx.del(`/applications/forms/${encodeURIComponent(form.id)}`)
          .then((res) => {
            absorbForms(res);
            if (state.formEditing === form.id) closeFormEditor();
            else renderForms();
            ctx.toast('Form deleted.', 'success');
          })
          .catch((error) => { if (error.status !== 401) ctx.toast(error.message, 'error'); });
      }

      async function saveForm() {
        if (readOnly || !state.formDraft) return;
        const draft = state.formDraft;
        if (!draft.name.trim()) {
          ctx.toast('Give the form a name first.', 'error');
          document.getElementById('app-form-name')?.focus();
          return;
        }
        const isNew = !draft.id;
        try {
          const res = isNew
            ? await ctx.post('/applications/forms', formPayload(draft))
            : await ctx.put(`/applications/forms/${encodeURIComponent(draft.id)}`, formPayload(draft));
          absorbForms(res);
          if (res?.form) {
            state.formDraft = normalizeForm(res.form);
            state.formEditing = state.formDraft.id;
          }
          renderForms();
          ctx.toast(isNew ? 'Form created.' : 'Form saved.', 'success');
        } catch (error) {
          if (error.status !== 401) ctx.toast(error.message, 'error');
        }
      }

      function renderFormEditor() {
        const draft = state.formDraft;
        if (!draft) {
          closeFormEditor();
          return;
        }
        const isNew = !draft.id;
        const title = isNew ? 'New form' : (draft.name || 'Untitled form');
        const save = button(isNew ? 'Create form' : 'Save form', {
          kind: 'primary', icon: 'check', disabled: readOnly,
          onclick: (event) => withBusy(event.currentTarget, 'Saving…', saveForm),
        });
        const editor = h('div', { class: 'form' },
          h('div', { class: 'action-row' },
            button('Back to forms', { kind: 'ghost', icon: 'arrow-left', onclick: closeFormEditor }),
            h('p', { class: 'muted' }, isNew ? 'New form' : `Editing ${title}`)),

          group('Basics', 'What members see and who can submit.',
            field({
              id: 'app-form-name', label: 'Form name', hint: 'Shown on the panel button, the embed and the review list.',
              control: textInput({
                id: 'app-form-name', value: draft.name, maxlength: 100, placeholder: 'Staff application',
                disabled: readOnly, oninput: (event) => { draft.name = event.target.value; },
              }),
            }),
            field({
              id: 'app-form-description', label: 'Description', hint: 'One or two lines about this application.',
              control: textareaInput({
                id: 'app-form-description', value: draft.description, rows: 3, maxlength: 2000,
                placeholder: 'Tell members what they are applying for…', disabled: readOnly,
                oninput: (event) => { draft.description = event.target.value; },
              }),
            }),
            field({
              id: 'app-form-status', label: 'Status', hint: 'Closed forms keep their submissions but stop taking new ones.',
              control: picker({
                id: 'app-form-status', value: draft.status, options: FORM_STATUSES.map(([value, label]) => ({ value, label })),
                disabled: readOnly, onchange: (value) => { draft.status = value === 'closed' ? 'closed' : 'open'; },
              }),
            })),

          group('Schedule & limits', 'Leave these empty or zero for no limit.',
            field({
              id: 'app-form-auto-open', label: 'Auto-open', hint: 'The form opens at this time, even if it was closed.',
              control: h('input', {
                class: 'input', id: 'app-form-auto-open', type: 'datetime-local',
                value: localDateTime(draft.autoOpenAt), disabled: readOnly,
                oninput: (event) => { draft.autoOpenAt = fromLocalDateTime(event.target.value); },
              }),
            }),
            field({
              id: 'app-form-auto-close', label: 'Auto-close', hint: 'The form closes at this time.',
              control: h('input', {
                class: 'input', id: 'app-form-auto-close', type: 'datetime-local',
                value: localDateTime(draft.autoCloseAt), disabled: readOnly,
                oninput: (event) => { draft.autoCloseAt = fromLocalDateTime(event.target.value); },
              }),
            }),
            field({
              id: 'app-form-max', label: 'Maximum submissions', hint: '0 means unlimited.',
              control: h('div', { class: 'with-unit' },
                h('input', {
                  class: 'input input-number mono', id: 'app-form-max', type: 'number', min: '0', max: '100000', step: '1',
                  value: draft.maxSubmissions, disabled: readOnly,
                  oninput: (event) => { draft.maxSubmissions = Number.isNaN(event.target.valueAsNumber) ? 0 : event.target.valueAsNumber; },
                }),
                h('span', { class: 'unit' }, 'applications')),
            }),
            field({
              id: 'app-form-cooldown', label: 'Cooldown', hint: 'Wait this many minutes after a denial before the same member can apply again.',
              control: h('div', { class: 'with-unit' },
                h('input', {
                  class: 'input input-number mono', id: 'app-form-cooldown', type: 'number', min: '0', max: '525600', step: '1',
                  value: draft.cooldownMinutes, disabled: readOnly,
                  oninput: (event) => { draft.cooldownMinutes = Number.isNaN(event.target.valueAsNumber) ? 0 : event.target.valueAsNumber; },
                }),
                h('span', { class: 'unit' }, 'minutes')),
            }),
            field({
              id: 'app-form-age', label: 'Minimum account age', hint: 'Accounts younger than this cannot apply. 0 turns it off.',
              control: h('div', { class: 'with-unit' },
                h('input', {
                  class: 'input input-number mono', id: 'app-form-age', type: 'number', min: '0', max: '3650', step: '1',
                  value: draft.minAccountAgeDays, disabled: readOnly,
                  oninput: (event) => { draft.minAccountAgeDays = Number.isNaN(event.target.valueAsNumber) ? 0 : event.target.valueAsNumber; },
                }),
                h('span', { class: 'unit' }, 'days')),
            })),

          group('Roles, channel & staff', 'Who may apply, where reviews land and who can decide.',
            rolesField({
              id: 'app-form-required-roles', label: 'Required roles', hint: 'Members need at least one of these roles. Leave empty for everyone.',
              values: draft.requiredRoles, options: roleOptions(ctx.data), disabled: readOnly, max: 25,
              onChange: (values) => { draft.requiredRoles = values; renderFormEditor(); },
            }),
            rolesField({
              id: 'app-form-accepted-roles', label: 'Accepted roles', hint: 'Given to a member when their application is accepted. The bot cannot give roles above its own.',
              values: draft.acceptedRoles, options: roleOptions(ctx.data, { assignable: true }), disabled: readOnly, max: 10,
              onChange: (values) => { draft.acceptedRoles = values; renderFormEditor(); },
            }),
            field({
              id: 'app-form-channel', label: 'Review channel', hint: 'New applications are posted here for staff.',
              control: picker({
                id: 'app-form-channel', value: draft.reviewChannel, options: channelOptions(ctx.data),
                none: 'No channel', disabled: readOnly,
                onchange: (value) => { draft.reviewChannel = value || null; },
              }),
            }),
            rolesField({
              id: 'app-form-staff-roles', label: 'Reviewer roles', hint: 'These roles can review applications and see internal notes.',
              values: draft.reviewerRoles, options: roleOptions(ctx.data), disabled: readOnly, max: 10,
              onChange: (values) => { draft.reviewerRoles = values; renderFormEditor(); },
            })),

          group('Messages & embed', 'The form post and the DM the member gets after a decision.',
            field({
              id: 'app-form-embed-title', label: 'Embed title', hint: 'Leave empty to use the form name.',
              control: textInput({
                id: 'app-form-embed-title', value: draft.embedTitle, maxlength: 256,
                placeholder: draft.name || 'Staff application', disabled: readOnly,
                oninput: (event) => { draft.embedTitle = event.target.value; },
              }),
            }),
            field({
              id: 'app-form-embed-description', label: 'Embed description', hint: 'Shown in the panel post for this form.',
              control: textareaInput({
                id: 'app-form-embed-description', value: draft.embedDescription, rows: 2, maxlength: 2000,
                placeholder: 'What this application is for…', disabled: readOnly,
                oninput: (event) => { draft.embedDescription = event.target.value; },
              }),
            }),
            colorField({
              id: 'app-form-embed-color', label: 'Embed color', hint: 'Leave it empty for the server accent color.',
              value: draft.embedColor, fallback: ctx.color('primary'), disabled: readOnly,
              onChange: (value) => { draft.embedColor = value; },
            }),
            switchField({
              id: 'app-form-dm', label: 'DM notifications', hint: 'Tell the member in a direct message when their application is decided.',
              checked: draft.dmNotifications, disabled: readOnly,
              onchange: (event) => { draft.dmNotifications = event.target.checked; renderFormEditor(); },
            }),
            draft.dmNotifications && field({
              id: 'app-form-accept-message', label: 'Accepted message', hint: 'Sent in a DM when the application is accepted.',
              control: textareaInput({
                id: 'app-form-accept-message', value: draft.acceptMessage, rows: 2, maxlength: 2000,
                disabled: readOnly, oninput: (event) => { draft.acceptMessage = event.target.value; },
              }),
            }),
            draft.dmNotifications && field({
              id: 'app-form-deny-message', label: 'Denied message', hint: 'Sent in a DM when the application is denied.',
              control: textareaInput({
                id: 'app-form-deny-message', value: draft.denyMessage, rows: 2, maxlength: 2000,
                disabled: readOnly, oninput: (event) => { draft.denyMessage = event.target.value; },
              }),
            })),

          group('Questions', 'Ask anything. Choice and dropdown questions need at least two options.',
            h('div', { class: 'field field-stacked' },
              h('div', { class: 'field-text' },
                h('span', { class: 'field-label' }, `Questions (${draft.questions.length})`),
                h('p', { class: 'field-hint' }, 'Drag is not needed: use the arrows to reorder. The order here is the order members answer in.')),
              h('div', { class: 'field-control' },
                draft.questions.length > 0
                  ? h('div', { class: 'ticket-questions' }, draft.questions.map((question, index) => questionCard(question, index)))
                  : h('p', { class: 'empty' }, 'No questions yet. Add at least one so members have something to answer.'),
                h('div', { class: 'action-row' },
                  button('Add question', {
                    icon: 'plus', disabled: readOnly,
                    onclick: () => {
                      draft.questions.push(blankQuestion());
                      renderFormEditor();
                      requestAnimationFrame(() => document.getElementById(`app-q-${draft.questions.length - 1}-label`)?.focus());
                    },
                  }))))),

          h('div', { class: 'action-row' },
            save,
            button('Cancel', { kind: 'ghost', onclick: closeFormEditor })));

        editorMount.replaceChildren(editor);
      }

      function questionCard(question, index) {
        const supportsOptions = question.type === 'choice' || question.type === 'dropdown';
        const set = (key, value) => { question[key] = value; };
        const move = (to) => {
          const list = state.formDraft.questions;
          const next = [...list];
          const [item] = next.splice(index, 1);
          next.splice(to, 0, item);
          state.formDraft.questions = next;
          renderFormEditor();
        };
        const remove = () => {
          state.formDraft.questions = state.formDraft.questions.filter((_, position) => position !== index);
          renderFormEditor();
        };
        return h('div', { class: 'ticket-question-card' },
          h('div', { class: 'ticket-question-head' },
            h('span', { class: 'ticket-question-num' }, `Question ${index + 1}`),
            h('div', { class: 'action-row' },
              button(null, {
                kind: 'ghost', small: true, icon: 'chevron-up', aria: `Move question ${index + 1} up`,
                disabled: readOnly || index === 0, onclick: () => move(index - 1),
              }),
              button(null, {
                kind: 'ghost', small: true, icon: 'chevron-down', aria: `Move question ${index + 1} down`,
                disabled: readOnly || index === state.formDraft.questions.length - 1, onclick: () => move(index + 1),
              }),
              button(null, {
                kind: 'ghost', small: true, icon: 'trash-2', aria: `Remove question ${index + 1}`,
                disabled: readOnly, onclick: remove,
              }))),
          h('div', { class: 'ticket-question-grid' },
            field({
              id: `app-q-${index}-type`, label: 'Type', compact: true,
              control: picker({
                id: `app-q-${index}-type`, value: question.type,
                options: QUESTION_TYPES.map(([value, label]) => ({ value, label })),
                disabled: readOnly,
                onchange: (value) => {
                  question.type = value;
                  if (value !== 'choice' && value !== 'dropdown') question.options = [];
                  renderFormEditor();
                },
              }),
            }),
            field({
              id: `app-q-${index}-label`, label: 'Question', compact: true,
              control: textInput({
                id: `app-q-${index}-label`, value: question.label, maxlength: 200, placeholder: 'Why do you want to join?',
                disabled: readOnly, oninput: (event) => set('label', event.target.value),
              }),
            }),
            field({
              id: `app-q-${index}-desc`, label: 'Description', compact: true,
              control: textInput({
                id: `app-q-${index}-desc`, value: question.description, maxlength: 500, placeholder: 'Optional help text',
                disabled: readOnly, oninput: (event) => set('description', event.target.value),
              }),
            }),
            field({
              id: `app-q-${index}-placeholder`, label: 'Placeholder', compact: true,
              control: textInput({
                id: `app-q-${index}-placeholder`, value: question.placeholder, maxlength: 200, placeholder: 'Shown in the answer box',
                disabled: readOnly, oninput: (event) => set('placeholder', event.target.value),
              }),
            })),
          supportsOptions && field({
            id: `app-q-${index}-options`, label: 'Options', hint: 'One option per line. Empty lines are skipped.',
            control: textareaInput({
              id: `app-q-${index}-options`, value: question.options.join('\n'), rows: 4, maxlength: 2000,
              placeholder: 'Option one\nOption two', disabled: readOnly,
              oninput: (event) => {
                question.options = event.target.value.split('\n').map((line) => line.trim()).filter(Boolean);
              },
            }),
          }),
          switchField({
            id: `app-q-${index}-required`, label: 'Required', hint: 'Members cannot submit without answering.',
            checked: question.required, disabled: readOnly,
            onchange: (event) => set('required', event.target.checked),
          }));
      }

      state.rerender.forms = renderForms;
      renderForms();
      return h('div', { class: 'form' }, listMount, editorMount);
    }

    // ---- Discord panels ------------------------------------------------------------------

    function buildPanelsPane() {
      const listMount = h('div', { class: 'form' });
      const editorMount = h('div', { class: 'form' });

      function renderPanels() {
        if (state.panelEditing !== null) {
          listMount.hidden = true;
          editorMount.hidden = false;
          renderPanelEditor();
          return;
        }
        listMount.hidden = false;
        editorMount.hidden = true;
        editorMount.replaceChildren();
        renderPanelList();
      }

      function formLabel(id) {
        return (state.forms ?? []).find((form) => form.id === String(id))?.name ?? 'Deleted form';
      }

      function renderPanelList() {
        if (state.formsLoading && state.forms === null) {
          listMount.replaceChildren(loadingBlock('Loading panels…', 4));
          return;
        }
        if (state.formsError) {
          listMount.replaceChildren(
            alert('error', 'triangle-alert', state.formsError),
            h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => ensureForms({ force: true }) })));
          return;
        }
        const panels = state.panels ?? [];
        const header = h('div', { class: 'action-row' },
          button('New panel', {
            kind: 'primary', icon: 'plus', disabled: readOnly,
            onclick: () => {
              state.panelEditing = 'new';
              state.panelDraft = blankPanel();
              renderPanels();
              ensureForms();
            },
          }),
          button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', onclick: () => ensureForms({ force: true }) }),
          h('p', { class: 'field-hint' }, 'A panel posts one Discord message with a button or a dropdown for each form. Updating a published panel edits the same message.'));

        if (panels.length === 0) {
          listMount.replaceChildren(header, emptyState('layout-template', 'No panels yet.',
            'Create a panel, pick a channel and the forms it should offer, then publish it to Discord.'));
          return;
        }

        listMount.replaceChildren(header, h('ul', { class: 'server-list', style: { 'max-width': 'none' } },
          panels.map((panel) => h('li', { class: 'server-row', style: { 'flex-wrap': 'wrap', 'row-gap': '8px' } },
            icon('layout-template', 'icon'),
            h('div', { class: 'server-text' },
              h('p', { class: 'server-name' }, panel.title || 'Applications panel'),
              h('p', { class: 'server-sub' }, `${panel.channel ? `#${ctx.channel(panel.channel) ?? 'deleted-channel'}` : 'No channel'} · ${panel.style === 'select' ? 'Dropdown' : 'Buttons'}`),
              h('p', { class: 'server-sub' }, `${panel.formIds.length} ${panel.formIds.length === 1 ? 'form' : 'forms'}: ${panel.formIds.map(formLabel).join(', ') || 'none'}`)),
            h('span', { class: `badge ${panel.messageId ? 'badge-success' : 'badge-muted'}` }, panel.messageId ? 'Posted' : 'Not posted'),
            h('div', { class: 'action-row' },
              button('Edit', { kind: 'secondary', small: true, icon: 'pencil', onclick: () => editPanel(panel) }),
              button(null, {
                kind: 'ghost', small: true, icon: 'trash-2', aria: `Delete ${panel.title || 'panel'}`, title: 'Delete panel',
                disabled: readOnly, onclick: () => removePanel(panel),
              }))))));
      }

      function editPanel(panel) {
        state.panelEditing = panel.id ?? 'new';
        state.panelDraft = normalizePanel(panel);
        renderPanels();
        ensureForms();
      }

      function closePanelEditor() {
        state.panelEditing = null;
        state.panelDraft = null;
        renderPanels();
      }

      function removePanel(panel) {
        if (readOnly) return;
        if (!confirm(`Delete "${panel.title || 'this panel'}"? The Discord message stays, but it stops accepting applications.`)) return;
        ctx.del(`/applications/panels/${encodeURIComponent(panel.id)}`)
          .then((res) => {
            absorbPanels(res);
            if (state.panelEditing === panel.id) closePanelEditor();
            else renderPanels();
            ctx.toast('Panel deleted.', 'success');
          })
          .catch((error) => { if (error.status !== 401) ctx.toast(error.message, 'error'); });
      }

      function panelPreview() {
        const draft = state.panelDraft ?? blankPanel();
        const forms = (state.forms ?? []).filter((form) => draft.formIds.includes(form.id));
        const color = hex(draft.embedColor, ctx.color('primary'));
        const where = draft.channel
          ? { icon: 'hash', text: `#${ctx.channel(draft.channel) ?? 'deleted-channel'}` }
          : { icon: 'triangle-alert', text: 'No panel channel picked' };
        if (forms.length === 0) {
          return discord(dcEmpty('file-text', 'Choose at least one form to preview the panel message.'));
        }
        return discord(message({
          author: ctx.bot,
          names: ctx.names,
          where,
          embeds: [{
            color,
            title: draft.title.trim() || 'Apply to join the team',
            text: draft.description.trim() || 'Pick a form below to apply.',
            fields: forms.slice(0, 5).map((form) => ({
              name: form.name || 'Untitled form',
              value: form.description || 'Open this form to apply.',
              inline: false,
            })),
            footer: ctx.me.brand?.footer,
          }],
          buttons: draft.style === 'select'
            ? []
            : forms.slice(0, 5).map((form, index) => ({
              label: form.name || `Form ${index + 1}`,
              style: index === 0 ? 'primary' : 'secondary',
            })),
          select: draft.style === 'select'
            ? {
              placeholder: 'Choose a form…',
              options: forms.slice(0, 25).map((form) => ({
                label: form.name || 'Untitled form',
                description: form.description || undefined,
              })),
            }
            : null,
          footnote: `${forms.length} ${forms.length === 1 ? 'form' : 'forms'} · ${draft.style === 'select' ? 'dropdown' : 'buttons'}`,
        }));
      }

      function renderPanelEditor() {
        const draft = state.panelDraft;
        if (!draft) {
          closePanelEditor();
          return;
        }
        draft.embedColor ??= null;
        if (state.forms === null) ensureForms();
        const forms = state.forms ?? [];
        const previewMount = h('div', { class: 'stage-body' });

        const updatePreview = () => {
          if (!previewMount.isConnected) return;
          previewMount.replaceChildren(panelPreview());
          crossfade(previewMount.firstElementChild ?? previewMount);
        };

        const styleGroup = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Panel style' },
          [['buttons', 'Buttons'], ['select', 'Dropdown']].map(([value, label]) => h('label', { class: 'seg' },
            h('input', {
              type: 'radio', name: 'app-panel-style', id: `app-panel-style-${value}`, value,
              checked: draft.style === value, disabled: readOnly,
              onchange: () => {
                draft.style = value;
                renderPanelEditor();
              },
            }),
            h('span', null, label))));

        const formsChecks = state.forms === null && state.formsLoading
          ? loadingBlock('Loading forms…', 2)
          : forms.length > 0
            ? h('div', { class: 'checks', role: 'group', 'aria-label': 'Forms in this panel' },
              forms.map((form) => h('label', { class: 'check' },
                h('input', {
                  type: 'checkbox', checked: draft.formIds.includes(form.id), disabled: readOnly,
                  onchange: (event) => {
                    draft.formIds = event.target.checked
                      ? [...draft.formIds, form.id]
                      : draft.formIds.filter((id) => id !== form.id);
                    updatePreview();
                  },
                }),
                h('span', null, form.name || 'Untitled form'))))
            : h('div', null,
              h('p', { class: 'empty' }, 'No forms exist yet. Build one first, then come back to this panel.'),
              h('div', { class: 'action-row' }, button('Open the form builder', { kind: 'secondary', small: true, icon: 'file-text', onclick: () => showTab('forms') })));

        const isNew = !draft.id;
        const publish = button(isNew ? 'Publish panel' : 'Update panel', {
          kind: 'primary', icon: isNew ? 'upload' : 'refresh-cw', disabled: readOnly,
          onclick: (event) => withBusy(event.currentTarget, 'Publishing…', () => savePanel()),
        });

        const editor = h('div', { class: 'form' },
          h('div', { class: 'action-row' },
            button('Back to panels', { kind: 'ghost', icon: 'arrow-left', onclick: closePanelEditor }),
            h('p', { class: 'muted' }, isNew ? 'New panel' : (draft.messageId ? 'Editing a posted panel' : 'Editing panel')),
            draft.messageId && h('span', { class: 'badge badge-success' }, 'Posted')),

          group('Panel message', 'Where the panel lives and how it looks.',
            field({
              id: 'app-panel-channel', label: 'Channel', hint: 'The panel message is posted here.',
              control: picker({
                id: 'app-panel-channel', value: draft.channel, options: channelOptions(ctx.data),
                none: 'Pick a channel', disabled: readOnly,
                onchange: (value) => { draft.channel = value || null; updatePreview(); },
              }),
            }),
            field({
              id: 'app-panel-title', label: 'Title', hint: 'The embed title.',
              control: textInput({
                id: 'app-panel-title', value: draft.title, maxlength: 256, placeholder: 'Apply to join the team',
                disabled: readOnly,
                oninput: (event) => { draft.title = event.target.value; updatePreview(); },
              }),
            }),
            field({
              id: 'app-panel-description', label: 'Description', hint: 'A line under the title.',
              control: textareaInput({
                id: 'app-panel-description', value: draft.description, rows: 3, maxlength: 2000,
                placeholder: 'Pick a form below to apply…', disabled: readOnly,
                oninput: (event) => { draft.description = event.target.value; updatePreview(); },
              }),
            }),
            colorField({
              id: 'app-panel-color', label: 'Embed color', hint: 'Leave it empty for the server accent color.',
              value: draft.embedColor, fallback: ctx.color('primary'), disabled: readOnly,
              onChange: (value) => { draft.embedColor = value; updatePreview(); },
            }),
            field({
              id: 'app-panel-style', label: 'Style', hint: 'Buttons fit up to 5 forms. A dropdown holds up to 25.',
              control: styleGroup,
            })),

          group('Forms in this panel', 'One button or one dropdown option per form.',
            h('div', { class: 'field field-stacked' },
              h('div', { class: 'field-text' },
                h('span', { class: 'field-label' }, `Forms (${draft.formIds.length})`),
                h('p', { class: 'field-hint' }, 'Only open forms accept applications. Closed forms still show, marked as closed.')),
              h('div', { class: 'field-control' }, formsChecks))),

          group('Preview', 'How the panel message looks in Discord.', previewMount),

          h('div', { class: 'action-row' },
            publish,
            button('Cancel', { kind: 'ghost', onclick: closePanelEditor })));

        previewMount.append(panelPreview());
        editorMount.replaceChildren(editor);
        if (editorMount.isConnected) settleControls(editorMount);
      }

      async function savePanel() {
        if (readOnly || !state.panelDraft) return;
        const draft = state.panelDraft;
        if (!draft.channel) {
          ctx.toast('Pick the channel where the panel should be posted.', 'error');
          return;
        }
        if (draft.formIds.length === 0) {
          ctx.toast('Add at least one form to the panel.', 'error');
          return;
        }
        try {
          let panelId = draft.id;
          if (!panelId) {
            const created = await ctx.post('/applications/panels', panelPayload(draft));
            absorbPanels(created);
            panelId = created?.panel?.id != null
              ? String(created.panel.id)
              : (state.panels ?? [])[(state.panels ?? []).length - 1]?.id ?? null;
            if (!panelId) throw new Error('The panel was created but the answer was missing its ID.');
            draft.id = panelId;
            state.panelEditing = panelId;
          }
          const res = await ctx.post(`/applications/panels/${encodeURIComponent(panelId)}/publish`, panelPayload(draft));
          absorbPanels(res);
          const saved = normalizePanel(res?.panel
            ?? (state.panels ?? []).find((panel) => panel.id === String(panelId))
            ?? { ...draft, id: panelId });
          state.panelDraft = saved;
          state.panelEditing = saved.id;
          renderPanels();
          ctx.toast(saved.messageId ? 'Panel updated in Discord.' : 'Panel posted to Discord.', 'success');
        } catch (error) {
          if (error.status !== 401) ctx.toast(error.message, 'error');
        }
      }

      state.rerender.panels = renderPanels;
      renderPanels();
      return h('div', { class: 'form' }, listMount, editorMount);
    }

    // ---- Analytics, export and in-dashboard apply -----------------------------------------

    function buildAnalyticsPane() {
      const kpiMount = h('div');
      const breakdownMount = h('div');
      const staffMount = h('div');
      const exportMount = h('div');
      const applyMount = h('div');

      function renderAnalytics() {
        renderKpis();
        renderBreakdown();
        renderStaff();
        renderExports();
        renderApply();
      }

      function renderKpis() {
        if (state.statsLoading && state.stats === null) {
          kpiMount.replaceChildren(loadingBlock('Loading analytics…', 2));
          return;
        }
        if (state.statsError) {
          kpiMount.replaceChildren(
            alert('error', 'triangle-alert', state.statsError),
            h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => ensureStats({ force: true }) })));
          return;
        }
        const stats = state.stats ?? normalizeStats({});
        kpiMount.replaceChildren(h('dl', { class: 'facts' },
          fact('Total applications', number(stats.total)),
          fact('Pending', number(stats.pending + stats.underReview + stats.infoRequested)),
          fact('Acceptance rate', acceptance(stats.acceptanceRate, stats.accepted, stats.denied)),
          fact('Average review time', formatAverage(stats.avgReviewMs)),
          fact('Accepted', number(stats.accepted)),
          fact('Denied', number(stats.denied))));
      }

      function renderBreakdown() {
        const stats = state.stats;
        if (!stats) {
          breakdownMount.replaceChildren();
          return;
        }
        if (stats.byForm.length === 0) {
          breakdownMount.replaceChildren();
          return;
        }
        breakdownMount.replaceChildren(h('section', { class: 'block' },
          h('header', { class: 'block-head' },
            h('h2', { class: 'pixel' }, 'By form'),
            h('p', { class: 'group-intro' }, 'Where applications come from.')),
          h('div', { class: 'table-wrap' },
            h('table', { class: 'table' },
              h('thead', null, h('tr', null,
                h('th', { scope: 'col' }, 'Form'),
                h('th', { scope: 'col', class: 'num' }, 'Total'),
                h('th', { scope: 'col', class: 'num' }, 'Pending'),
                h('th', { scope: 'col', class: 'num' }, 'Accepted'),
                h('th', { scope: 'col', class: 'num' }, 'Denied'),
                h('th', { scope: 'col', class: 'num' }, 'Acceptance'))),
              h('tbody', null, stats.byForm.map((entry) => h('tr', null,
                h('td', null, entry.name),
                h('td', { class: 'num' }, number(entry.total)),
                h('td', { class: 'num' }, number(entry.pending)),
                h('td', { class: 'num' }, number(entry.accepted)),
                h('td', { class: 'num' }, number(entry.denied)),
                h('td', { class: 'num' }, acceptance(null, entry.accepted, entry.denied)))))))));
      }

      function renderStaff() {
        const stats = state.stats;
        if (!stats) {
          staffMount.replaceChildren();
          return;
        }
        staffMount.replaceChildren(h('section', { class: 'block' },
          h('header', { class: 'block-head' },
            h('h2', { class: 'pixel' }, 'Staff review stats'),
            h('p', { class: 'group-intro' }, 'Decisions per reviewer and how long they take.')),
          stats.byStaff.length
            ? h('div', { class: 'table-wrap' },
              h('table', { class: 'table' },
                h('thead', null, h('tr', null,
                  h('th', { scope: 'col' }, 'Reviewer'),
                  h('th', { scope: 'col', class: 'num' }, 'Reviewed'),
                  h('th', { scope: 'col', class: 'num' }, 'Accepted'),
                  h('th', { scope: 'col', class: 'num' }, 'Denied'),
                  h('th', { scope: 'col', class: 'num' }, 'Avg review time'))),
                h('tbody', null, stats.byStaff.map((entry) => h('tr', null,
                  h('td', null, entry.name),
                  h('td', { class: 'num' }, number(entry.reviewed)),
                  h('td', { class: 'num' }, number(entry.accepted)),
                  h('td', { class: 'num' }, number(entry.denied)),
                  h('td', { class: 'num' }, formatAverage(entry.avgReviewMs)))))))
            : h('p', { class: 'empty' }, 'No reviews yet. Stats appear after the first decision.')));
      }

      function renderExports() {
        const formSelect = picker({
          id: 'app-export-form', value: state.filters.formId,
          options: [{ value: '', label: 'All forms' }, ...(state.forms ?? []).map((form) => ({ value: form.id, label: form.name || 'Untitled form' }))],
          onchange: (value) => {
            state.filters.formId = value;
            state.rerender?.filterForms?.();
            renderExports();
          },
        });
        const statusSelect = picker({
          id: 'app-export-status', value: state.filters.status,
          options: STATUS_FILTERS.map(([value, label]) => ({ value, label })),
          onchange: (value) => {
            state.filters.status = value;
            renderExports();
          },
        });
        exportMount.replaceChildren(group('Export',
          'Download the applications that match the filters here. CSV opens in a spreadsheet; JSON keeps every field.',
          h('div', { class: 'field field-stacked' },
            h('div', { class: 'field-text' },
              h('span', { class: 'field-label' }, 'Filters'),
              h('p', { class: 'field-hint' }, 'The same filters the submissions list uses.')),
            h('div', { class: 'field-control' },
              h('div', { class: 'action-row' }, formSelect, statusSelect))),
          h('div', { class: 'field field-stacked' },
            h('div', { class: 'action-row' },
              button('Export CSV', { kind: 'secondary', icon: 'download', onclick: (event) => withBusy(event.currentTarget, 'Exporting…', () => downloadExport('csv')) }),
              button('Export JSON', { kind: 'secondary', icon: 'download', onclick: (event) => withBusy(event.currentTarget, 'Exporting…', () => downloadExport('json')) })))));
      }

      function renderApply() {
        if (state.formsLoading && state.forms === null) {
          applyMount.replaceChildren(loadingBlock('Loading forms…', 2));
          return;
        }
        if (state.formsError && state.forms === null) {
          applyMount.replaceChildren(group('Dashboard apply', 'Fill out an open form right here, without leaving the dashboard.',
            alert('error', 'triangle-alert', state.formsError),
            h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => ensureForms({ force: true }) }))));
          return;
        }
        const openForms = (state.forms ?? []).filter((form) => form.status === 'open');
        if (openForms.length === 0) {
          applyMount.replaceChildren(group('Dashboard apply',
            'Fill out an open form right here, without leaving the dashboard.',
            emptyState('file-text', 'No open forms right now.',
              'Open a form in the form builder, then come back to apply.')));
          return;
        }
        if (state.apply.formId && !openForms.some((form) => form.id === state.apply.formId)) {
          state.apply.formId = '';
          state.apply.answers = {};
          state.apply.builtFor = null;
        }
        const form = openForms.find((entry) => entry.id === state.apply.formId) ?? null;

        const formSelect = picker({
          id: 'app-apply-form', value: state.apply.formId,
          options: openForms.map((entry) => ({ value: entry.id, label: entry.name || 'Untitled form' })),
          none: 'Pick an open form',
          onchange: (value) => {
            state.apply.formId = value;
            state.apply.answers = {};
            state.apply.step = 0;
            state.apply.builtFor = null;
            state.apply.draftError = null;
            renderApply();
            if (value) loadApplyDraft(value);
          },
        });

        const questionNodes = [];
        if (form) {
          if (state.apply.draftLoading) {
            questionNodes.push(loadingBlock('Loading your saved draft…', 2));
          } else {
            questionNodes.push(...form.questions.map((question, index) => answerField(question, index)));
          }
        }

        const controls = form
          ? h('div', { class: 'action-row' },
            button('Save draft', {
              kind: 'secondary', icon: 'pencil', disabled: readOnly || state.apply.submitting,
              onclick: (event) => withBusy(event.currentTarget, 'Saving…', saveDraft),
            }),
            button('Submit application', {
              kind: 'primary', icon: 'upload', disabled: readOnly || state.apply.submitting || state.apply.draftLoading,
              onclick: (event) => withBusy(event.currentTarget, 'Submitting…', submitApplication),
            }))
          : null;

        applyMount.replaceChildren(group('Dashboard apply',
          'Fill out an open form right here, without leaving the dashboard. Drafts save to your account.',
          field({
            id: 'app-apply-picker', label: 'Form', hint: 'Only open forms are listed.',
            control: formSelect,
          }),
          form && form.description && h('p', { class: 'field-hint' }, form.description),
          questionNodes.length > 0 && h('div', { class: 'field field-stacked' },
            h('div', { class: 'field-text' },
              h('span', { class: 'field-label' }, `Questions (${form.questions.length})`),
              h('p', { class: 'field-hint' }, 'Answers go to the same review queue as applications from Discord.')),
            h('div', { class: 'field-control' }, h('div', { class: 'form' }, questionNodes))),
          controls,
          state.apply.draftError && alert('error', 'triangle-alert', state.apply.draftError)));
      }

      function answerField(question, index) {
        const id = `app-answer-${index}`;
        const value = state.apply.answers[question.id];
        const set = (next) => { state.apply.answers[question.id] = next; };
        const label = `${question.label || `Question ${index + 1}`}${question.required ? ' (required)' : ''}`;
        const hint = question.description || null;
        if (question.type === 'long') {
          return field({
            id, label, hint,
            control: textareaInput({
              id, value: typeof value === 'string' ? value : '', rows: 4, maxlength: 2000,
              placeholder: question.placeholder, disabled: readOnly, oninput: (event) => set(event.target.value),
            }),
          });
        }
        if (question.type === 'choice' && question.options.length > 0) {
          const groupName = `app-answer-choice-${index}`;
          return field({
            id, label, hint, group: true, stacked: true,
            control: h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': label },
              question.options.map((option, position) => h('label', { class: 'seg' },
                h('input', {
                  type: 'radio', name: groupName, id: `${id}-${position}`, value: option,
                  checked: value === option, disabled: readOnly,
                  onchange: () => set(option),
                }),
                h('span', null, option)))),
          });
        }
        if (question.type === 'dropdown' && question.options.length > 0) {
          return field({
            id, label, hint,
            control: picker({
              id, value: typeof value === 'string' ? value : '',
              options: question.options.map((option) => ({ value: option, label: option })),
              none: 'Choose an answer', disabled: readOnly,
              onchange: (next) => set(next),
            }),
          });
        }
        return field({
          id, label, hint,
          control: textInput({
            id, value: typeof value === 'string' ? value : '', maxlength: 500,
            placeholder: question.placeholder, disabled: readOnly, oninput: (event) => set(event.target.value),
          }),
        });
      }

      async function loadApplyDraft(formId) {
        state.apply.draftLoading = true;
        state.apply.draftError = null;
        renderApply();
        try {
          const res = await ctx.fetch(`/applications/forms/${encodeURIComponent(formId)}/draft`);
          const draft = res?.draft ?? null;
          if (draft && typeof draft === 'object') {
            state.apply.answers = draft.answers && typeof draft.answers === 'object' ? { ...draft.answers } : { ...draft };
            state.apply.step = Number(draft.step ?? 0) || 0;
          } else {
            state.apply.answers = {};
            state.apply.step = 0;
          }
          state.apply.builtFor = formId;
        } catch (error) {
          if (error.status === 404) {
            state.apply.answers = {};
            state.apply.step = 0;
          } else if (error.status !== 401) {
            state.apply.draftError = error.message;
            state.apply.answers = {};
          }
        } finally {
          state.apply.draftLoading = false;
          repaint('apply');
        }
      }

      async function saveDraft() {
        if (readOnly || !state.apply.formId) return;
        try {
          await ctx.put(`/applications/forms/${encodeURIComponent(state.apply.formId)}/draft`, {
            answers: state.apply.answers,
            step: state.apply.step || 0,
          });
          ctx.toast('Draft saved. Come back any time to finish it.', 'success');
        } catch (error) {
          if (error.status !== 401) ctx.toast(error.message, 'error');
        }
      }

      async function submitApplication() {
        if (readOnly || !state.apply.formId) return;
        const form = (state.forms ?? []).find((entry) => entry.id === state.apply.formId);
        if (!form) {
          ctx.toast('Pick an open form first.', 'error');
          return;
        }
        const missing = form.questions.filter((question) => question.required && !answerText(state.apply.answers[question.id]));
        if (missing.length > 0) {
          ctx.toast(`Answer the required question "${missing[0].label || 'Question'}" first.`, 'error');
          return;
        }
        state.apply.submitting = true;
        renderApply();
        try {
          await ctx.post(`/applications/forms/${encodeURIComponent(state.apply.formId)}/submit`, {
            answers: state.apply.answers,
          });
          ctx.toast('Application submitted. Good luck!', 'success');
          state.apply.answers = {};
          state.apply.step = 0;
          state.apply.builtFor = null;
          loadSubmissions({ silent: true });
          ensureStats({ force: true });
        } catch (error) {
          if (error.status !== 401) ctx.toast(error.message, 'error');
        } finally {
          state.apply.submitting = false;
          repaint('apply');
        }
      }

      async function downloadExport(format) {
        const query = new URLSearchParams({ format });
        if (state.filters.formId) query.set('formId', state.filters.formId);
        if (state.filters.status) query.set('status', state.filters.status);
        const url = `/api/guilds/${ctx.data.guild.id}/applications/export?${query}`;
        try {
          const res = await fetch(url, { headers: { Accept: format === 'csv' ? 'text/csv, application/json' : 'application/json' } });
          if (res.status === 401) {
            location.reload();
            return;
          }
          if (!res.ok) {
            const data = await res.json().catch(() => null);
            throw new Error(data?.error ?? `The export failed (${res.status}).`);
          }
          const blob = await res.blob();
          const href = URL.createObjectURL(blob);
          const link = h('a', {
            href,
            download: `applications-${new Date().toISOString().slice(0, 10)}.${format}`,
            target: '_blank',
            rel: 'noopener',
            hidden: true,
          });
          document.body.append(link);
          link.click();
          setTimeout(() => {
            URL.revokeObjectURL(href);
            link.remove();
          }, 1500);
          ctx.toast(`Exported applications as ${format.toUpperCase()}.`, 'success');
        } catch (error) {
          ctx.toast(error.message, 'error');
        }
      }

      state.rerender.analytics = renderAnalytics;
      state.rerender.apply = renderApply;
      renderAnalytics();
      return h('div', { class: 'form' }, kpiMount, breakdownMount, staffMount, exportMount, applyMount);
    }

    // ---- Assembly ------------------------------------------------------------------------

    const root = h('div', { class: 'form' }, tabsHost,
      paneNodes.submissions,
      paneNodes.forms,
      paneNodes.panels,
      paneNodes.analytics);

    const off = ctx.get('modules.applications')
      ? null
      : alert('warn', 'power', 'Applications is off in this server. Switch it on next to the page title to use it.');
    if (off) root.prepend(off);

    showTab(state.tab);
    requestAnimationFrame(() => {
      settleControls(root);
      const active = paneNodes[state.tab];
      enter([...tabsHost.children, active].filter(Boolean), { max: 5 });
    });

    return root;
  },
};

// ---- Shared helpers used by the render function ---------------------------------------------

function answerText(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map((entry) => String(entry ?? '')).filter(Boolean).join(', ');
  const text = String(value).trim();
  return text;
}

// Runs an async action behind a button: disables it, shows a busy label, restores it after.
async function withBusy(node, label, action) {
  if (!node || node.disabled) return;
  const span = node.querySelector('span');
  const previous = span?.textContent;
  node.disabled = true;
  if (span) span.textContent = label;
  try {
    await action();
  } finally {
    node.disabled = false;
    if (span && previous !== undefined) span.textContent = previous;
  }
}
