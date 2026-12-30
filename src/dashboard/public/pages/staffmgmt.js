// Staff Management 2.0 dashboard page: staff leaderboard, warnings, promotions, performance
// reviews, staff application template and settings.
//
// Strict CSP: plain ES module, the DOM is built with h() from /ui.js, and every dynamic style goes
// through CSSOM (style: { ... }) — never an inline style attribute.
//
// API used (all guild-scoped, prefixed by the dashboard context):
//   GET    /staffmgmt/overview?days=7|30|90     -> leaderboard { staff, totals, formula, range, config }
//   GET    /staffmgmt/config                    -> { config, effectiveRoles }
//   PUT    /staffmgmt/config                    <- partial config
//   GET    /staffmgmt/warnings?userId           -> { warnings }
//   POST   /staffmgmt/warnings                  <- { userId, reason, points }
//   POST   /staffmgmt/warnings/:id/revoke
//   GET    /staffmgmt/promotions?userId         -> { promotions }
//   POST   /staffmgmt/promotions                <- { userId, fromRole, toRole, note }
//   GET    /staffmgmt/reviews?userId            -> { reviews }
//   POST   /staffmgmt/reviews                   <- { userId, rating, strengths, improvements }
//   DELETE /staffmgmt/reviews/:id
//   POST   /staffmgmt/applications/template     -> { form, created }
//   GET    /staffmgmt/member/:userId?days       -> { member, warnings, promotions, reviews, range }
import { alert, button, channelOptions, field, group, h, icon, roleOptions } from '/ui.js';

const DAY_OPTIONS = [[7, '7 days'], [30, '30 days'], [90, '90 days']];
const TABS = [
  ['team', 'Team', 'trophy'],
  ['warnings', 'Warnings', 'shield-alert'],
  ['promotions', 'Promotions', 'chevrons-up'],
  ['reviews', 'Reviews', 'star'],
  ['settings', 'Settings', 'settings'],
];
const RATINGS = [
  ['5', '5 — Excellent'],
  ['4', '4 — Good'],
  ['3', '3 — Solid'],
  ['2', '2 — Needs work'],
  ['1', '1 — Poor'],
];
const PROMOTION_TOKENS = ['{user}', '{user.name}', '{from}', '{to}', '{server}', '{note}'];
const RATING_TONE = { 5: 'success', 4: 'success', 3: 'info', 2: 'warning', 1: 'error' };

const STACK = { display: 'flex', flexDirection: 'column', gap: '16px' };
const ROW = { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: '12px 16px' };
const stack = (...children) => h('div', { style: STACK }, children);
const bar = (...children) => h('div', { style: ROW }, children);
const badge = (label, tone = 'muted') => h('span', { class: `badge badge-${tone}` }, label);
const asArray = (value) => (Array.isArray(value) ? value : []);

function when(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return 'Unknown';
  return new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function stamp(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return 'Unknown';
  return new Date(value).toLocaleString();
}

function who(entry) {
  const name = entry?.name ?? `Unknown (${entry?.userId ?? entry?.id ?? '?'})`;
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: '0' } },
    entry?.avatarUrl && h('img', { class: 'avatar-sm', src: entry.avatarUrl, alt: '' }),
    h('span', null, name));
}

function stars(rating) {
  const n = Math.max(1, Math.min(5, Number(rating) || 1));
  return `${'★'.repeat(n)}${'☆'.repeat(5 - n)}`;
}

function table(headers, rows) {
  return h('div', { class: 'field field-stacked' },
    h('div', { class: 'table-wrap' },
      h('table', { class: 'table' },
        h('thead', null, h('tr', null, headers.map(([label, cls]) => h('th', { scope: 'col', class: cls }, label)))),
        h('tbody', null, rows))));
}

const emptyBox = (message) => h('div', { class: 'field field-stacked' }, h('p', { class: 'empty' }, message));

function textInput({ id, value = '', placeholder, maxlength, oninput, type = 'text', min, max, aria, disabled }) {
  const input = h('input', {
    class: `input${type === 'number' ? ' input-number mono' : ''}`,
    id, type, value, placeholder, maxlength, min, max, step: type === 'number' ? 1 : null,
    'aria-label': aria, disabled, autocomplete: 'off',
    oninput: (event) => oninput?.(event.target.value),
  });
  return input;
}

function textArea({ id, value = '', placeholder, maxlength, rows = 3, oninput, aria, disabled }) {
  return h('textarea', {
    class: 'input', id, rows, placeholder, maxlength, 'aria-label': aria, disabled, spellcheck: 'true',
    value,
    oninput: (event) => oninput?.(event.target.value),
  });
}

function selectInput({ id, options, value = '', onchange, aria, disabled }) {
  const node = h('select', { class: 'select', id, 'aria-label': aria, disabled, onchange: (event) => onchange?.(event.target.value) },
    options.map(([optionValue, label, extraDisabled]) => h('option', { value: optionValue, disabled: extraDisabled }, label)));
  node.value = value === null || value === undefined ? '' : String(value);
  return node;
}

function loadingRow(message) {
  return h('div', { class: 'field field-stacked' },
    h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), h('span', null, message)));
}

function errorBox(message, retry) {
  return h('div', { class: 'field field-stacked' },
    stack(
      alert('error', 'triangle-alert', message),
      retry && h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: retry })),
    ));
}

function getState(ctx) {
  return (ctx.ui.staffmgmt ??= {
    tab: 'team',
    days: 30,
    board: null, boardLoading: false, boardError: null,
    lists: {}, // warnings | promotions | reviews -> { data, loading, error }
    detail: null, detailFor: null, detailLoading: false, detailError: null,
    config: null, effectiveRoles: null, configLoading: false, configError: null,
    cfg: null, cfgDirty: false,
    saving: null, // name of the action currently being saved
    form: {
      warn: { userId: '', reason: '', points: 1 },
      promo: { userId: '', fromRole: '', toRole: '', note: '' },
      review: { userId: '', rating: 5, strengths: '', improvements: '' },
    },
    appResult: null,
    notice: null,
  });
}

const alive = (ctx, st) => ctx.ui.staffmgmt === st;

async function loadBoard(ctx, st) {
  if (st.boardLoading) return;
  st.boardLoading = true;
  st.boardError = null;
  if (alive(ctx, st)) ctx.refresh();
  try {
    const board = await ctx.fetch(`/staffmgmt/overview?days=${st.days}`);
    if (!alive(ctx, st)) return;
    st.board = board;
  } catch (error) {
    if (!alive(ctx, st)) return;
    st.boardError = error.message;
  } finally {
    st.boardLoading = false;
    if (alive(ctx, st)) ctx.refresh();
  }
}

async function loadList(ctx, st, name) {
  const entry = (st.lists[name] ??= { data: null, loading: false, error: null });
  if (entry.loading) return;
  entry.loading = true;
  entry.error = null;
  if (alive(ctx, st)) ctx.refresh();
  try {
    const payload = await ctx.fetch(`/staffmgmt/${name}`);
    if (!alive(ctx, st)) return;
    entry.data = payload;
  } catch (error) {
    if (!alive(ctx, st)) return;
    entry.error = error.message;
  } finally {
    entry.loading = false;
    if (alive(ctx, st)) ctx.refresh();
  }
}

async function loadConfig(ctx, st) {
  if (st.configLoading) return;
  st.configLoading = true;
  st.configError = null;
  if (alive(ctx, st)) ctx.refresh();
  try {
    const payload = await ctx.fetch('/staffmgmt/config');
    if (!alive(ctx, st)) return;
    st.config = payload.config;
    st.effectiveRoles = payload.effectiveRoles ?? [];
    if (!st.cfg) st.cfg = structuredClone(payload.config);
  } catch (error) {
    if (!alive(ctx, st)) return;
    st.configError = error.message;
  } finally {
    st.configLoading = false;
    if (alive(ctx, st)) ctx.refresh();
  }
}

async function loadDetail(ctx, st, userId) {
  st.detailFor = userId;
  st.detailLoading = true;
  st.detailError = null;
  if (alive(ctx, st)) ctx.refresh();
  try {
    const payload = await ctx.fetch(`/staffmgmt/member/${encodeURIComponent(userId)}?days=${st.days}`);
    if (!alive(ctx, st) || st.detailFor !== userId) return;
    st.detail = payload;
  } catch (error) {
    if (!alive(ctx, st) || st.detailFor !== userId) return;
    st.detailError = error.message;
  } finally {
    if (st.detailFor === userId) {
      st.detailLoading = false;
      if (alive(ctx, st)) ctx.refresh();
    }
  }
}

function staffOptions(st, { includeEmpty = true } = {}) {
  const staff = asArray(st.board?.staff);
  const options = staff.map((entry) => [entry.id, `#${entry.rank ?? '–'} ${entry.name}`]);
  if (includeEmpty) options.unshift(['', staff.length ? 'Pick a staff member…' : 'No staff members yet']);
  return options;
}

function memberField(st, formName, label = 'Staff member') {
  const current = st.form[formName].userId;
  const options = staffOptions(st);
  const known = options.some(([value]) => value === current);
  if (current && !known) options.push([current, `Selected member (${current})`]);
  return field({
    id: `staffmgmt-${formName}-user`,
    label,
    hint: 'Only members on the staff roster appear here. Set staff roles under Settings, or use /staff in Discord for anyone else.',
    control: selectInput({
      id: `staffmgmt-${formName}-user`,
      options,
      value: current,
      onchange: (value) => { st.form[formName].userId = value; },
    }),
  });
}

// ---- Team tab -------------------------------------------------------------------------------

function teamTab(ctx, st) {
  const board = st.board;
  const toolbar = bar(
    h('div', { class: 'insights-ranges', role: 'group', 'aria-label': 'Time range' },
      DAY_OPTIONS.map(([days, label]) => h('button', {
        type: 'button',
        class: `btn btn-small ${st.days === days ? 'btn-secondary' : 'btn-ghost'}`,
        'aria-pressed': String(st.days === days),
        disabled: st.boardLoading && st.days === days,
        onclick: () => {
          if (st.days === days) return;
          st.days = days;
          st.selected = null;
          st.detail = null;
          loadBoard(ctx, st);
        },
      }, h('span', null, label)))),
    button(st.boardLoading ? 'Refreshing…' : 'Refresh', {
      kind: 'ghost', small: true, icon: st.boardLoading ? 'loader-circle' : 'refresh-cw', disabled: st.boardLoading,
      onclick: () => loadBoard(ctx, st),
    }),
  );

  if (st.boardError && !board) return stack(alert('error', 'triangle-alert', st.boardError), h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => loadBoard(ctx, st) })));
  if (!board) return stack(toolbar, loadingRow('Loading staff leaderboard…'));

  const totals = board.totals ?? {};
  const facts = h('dl', { class: 'facts' },
    [['Staff', totals.staff ?? 0, 'On the roster'], ['Points', totals.score ?? 0, 'Total score'], ['Messages', totals.messages ?? 0, 'In range'],
      ['Staff actions', totals.staffActions ?? 0, 'Recorded'], ['Active warnings', totals.warnings ?? 0, 'Unrevoked'], ['Ready to promote', totals.ready ?? 0, `Score ${board.config?.promotionScore ?? 100}+`]]
      .map(([label, value, sub]) => h('div', null, h('dt', null, label), h('dd', { class: 'mono' }, Number(value).toLocaleString()), h('p', { class: 'field-hint' }, sub))));

  const rows = board.staff.map((entry) => h('tr', null,
    h('td', { class: 'num' }, entry.rank ? `#${entry.rank}` : '–'),
    h('td', null,
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        who(entry),
        asArray(entry.roles).length > 0 && h('span', { class: 'field-hint' }, entry.roles.map((role) => role.name).join(', ')))),
    h('td', { class: 'num' }, entry.messages.toLocaleString()),
    h('td', { class: 'num' }, entry.staffActions.toLocaleString()),
    h('td', { class: 'num' }, entry.tickets.toLocaleString()),
    h('td', { class: 'num' }, entry.applications.toLocaleString()),
    h('td', { class: 'num' }, entry.warnings ? `${entry.warnings} (-${entry.warnings * 5})` : '0'),
    h('td', { class: 'num' }, entry.ratingAvg === null ? '—' : `${entry.ratingAvg}/5`),
    h('td', { class: 'num' }, h('strong', null, entry.score.toLocaleString())),
    h('td', null,
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
        entry.readyForPromotion && badge('Ready', 'success'),
        button('Profile', { kind: 'ghost', small: true, icon: 'eye', onclick: () => loadDetail(ctx, st, entry.id) }))),
  ));

  let detail = null;
  if (st.detailFor) {
    const detailUserId = st.detailFor;
    const selectedName = board.staff.find((entry) => entry.id === detailUserId)?.name ?? 'Staff member';
    if (st.detailLoading) {
      detail = group(`Profile · ${selectedName}`, null, loadingRow('Loading staff profile…'));
    } else if (st.detailError) {
      detail = group(`Profile · ${selectedName}`, null, errorBox(st.detailError, () => loadDetail(ctx, st, detailUserId)));
    } else if (st.detail) {
      const detailMember = st.detail.member;
      const list = (items, render, emptyText) => (items?.length ? stack(...items.map(render)) : h('p', { class: 'field-hint' }, emptyText));
      detail = group(`Profile · ${detailMember.name}`, `Last ${st.detail.range?.days ?? st.days} days · score ${detailMember.score} · #${detailMember.rank ?? '–'} on the leaderboard`,
        h('div', { class: 'field field-stacked' },
          h('dl', { class: 'facts facts-compact' },
            [['Messages', detailMember.messages], ['Voice minutes', detailMember.voiceMinutes], ['Staff actions', detailMember.staffActions],
              ['Tickets closed', detailMember.tickets], ['Applications reviewed', detailMember.applications], ['Active warnings', detailMember.warnings]]
              .map(([label, value]) => h('div', null, h('dt', null, label), h('dd', { class: 'mono' }, Number(value ?? 0).toLocaleString())))),
          h('h3', { class: 'field-label' }, 'Warnings'),
          list(st.detail.warnings, (w) => h('p', { class: 'field-hint' }, `#${w.id} · ${w.revoked ? 'Revoked' : `${w.points} pt`} · ${when(w.createdAt)} · ${w.reason}`), 'No staff warnings on record.'),
          h('h3', { class: 'field-label' }, 'Promotions'),
          list(st.detail.promotions, (p) => h('p', { class: 'field-hint' }, `${p.fromRole} → ${p.toRole} · ${when(p.createdAt)}${p.note ? ` · ${p.note}` : ''}`), 'No promotions on record.'),
          h('h3', { class: 'field-label' }, 'Performance reviews'),
          list(st.detail.reviews, (r) => h('p', { class: 'field-hint' }, `${stars(r.rating)} · ${when(r.createdAt)} by ${r.reviewerName}${r.strengths ? ` · ${r.strengths}` : ''}`), 'No reviews on record.'),
          h('div', { class: 'action-row' },
            button('Close profile', { kind: 'ghost', small: true, icon: 'x', onclick: () => { st.detailFor = null; st.detail = null; ctx.refresh(); } }))));
    }
  }

  return stack(
    toolbar,
    st.boardError && alert('error', 'triangle-alert', st.boardError),
    facts,
    group('Staff leaderboard', board.formula?.note ?? 'Score comes from recorded activity only — messages, staff actions, tickets, application reviews, review ratings and active warnings. Same numbers always give the same score.',
      board.staff.length
        ? table(
          [['Rank', 'num'], ['Staff'], ['Messages', 'num'], ['Actions', 'num'], ['Tickets', 'num'], ['Apps', 'num'], ['Warnings', 'num'], ['Reviews', 'num'], ['Score', 'num'], ['']],
          rows,
        )
        : emptyBox(board.roles?.length
          ? 'No staff activity recorded in this range yet. Warnings, promotions, reviews and the /staff commands add entries here right away.'
          : 'No staff roles set yet. Open Settings to choose which Discord roles count as staff, or record a warning, promotion or review to add someone.')),
    detail,
  );
}

// ---- Warnings tab ---------------------------------------------------------------------------

function warningsTab(ctx, st) {
  const entry = st.lists.warnings;
  const form = st.form.warn;
  const saving = st.saving === 'warn';
  const submit = async () => {
    if (!form.userId) return ctx.toast('Pick a staff member first.', 'error');
    if (!form.reason.trim()) return ctx.toast('Write a reason for the warning.', 'error');
    const points = Number(form.points);
    if (!Number.isInteger(points) || points < 1 || points > 10) return ctx.toast('Warning points must be a whole number from 1 to 10.', 'error');
    st.saving = 'warn';
    ctx.refresh();
    try {
      const res = await ctx.post('/staffmgmt/warnings', { userId: form.userId, reason: form.reason.trim(), points });
      if (!alive(ctx, st)) return;
      st.form.warn = { userId: '', reason: '', points: 1 };
      st.notice = { text: `Staff warning #${res.warning.id} issued to ${res.warning.name}.${res.dmSent ? ' They were notified by DM.' : ''}`, tone: 'success' };
      st.lists.warnings = { data: null, loading: false, error: null };
      st.board = null;
      await Promise.all([loadList(ctx, st, 'warnings'), loadBoard(ctx, st)]);
    } catch (error) {
      st.notice = { text: error.message, tone: 'error' };
    } finally {
      st.saving = null;
      if (alive(ctx, st)) ctx.refresh();
    }
  };

  const formGroup = group('Issue a staff warning', 'Warnings are recorded with a reason and 1–10 points. Active warnings count against the leaderboard score (−5 each) and block the "Ready to promote" mark.',
    h('div', { class: 'field field-stacked' },
      memberField(st, 'warn'),
      field({ id: 'staffmgmt-warn-reason', label: 'Reason', control: textArea({ id: 'staffmgmt-warn-reason', value: form.reason, maxlength: 500, placeholder: 'What happened?', oninput: (value) => { form.reason = value; } }) }),
      field({ id: 'staffmgmt-warn-points', label: 'Points', hint: '1 to 10. Default 1.', control: textInput({ id: 'staffmgmt-warn-points', type: 'number', min: 1, max: 10, value: form.points, oninput: (value) => { form.points = value === '' ? '' : Number(value); } }) }),
      h('div', { class: 'action-row' },
        button(saving ? 'Saving…' : 'Issue warning', { kind: 'primary', icon: saving ? 'loader-circle' : 'shield-alert', disabled: saving || ctx.readOnly, onclick: submit }))),
  );

  let listGroup;
  if (!entry || (!entry.data && !entry.loading && !entry.error)) {
    if (!entry) loadList(ctx, st, 'warnings');
    listGroup = group('Warning history', null, loadingRow('Loading staff warnings…'));
  } else if (entry.error && !entry.data) {
    listGroup = group('Warning history', null, errorBox(entry.error, () => loadList(ctx, st, 'warnings')));
  } else if (!entry.data) {
    listGroup = group('Warning history', null, loadingRow('Loading staff warnings…'));
  } else {
    const warnings = asArray(entry.data.warnings);
    const revoke = async (warning) => {
      if (!confirm(`Revoke staff warning #${warning.id} for ${warning.name}? It stops counting against their score.`)) return;
      try {
        await ctx.post(`/staffmgmt/warnings/${warning.id}/revoke`, {});
        if (!alive(ctx, st)) return;
        ctx.toast(`Staff warning #${warning.id} revoked.`, 'success');
        st.lists.warnings = { data: null, loading: false, error: null };
        st.board = null;
        await Promise.all([loadList(ctx, st, 'warnings'), loadBoard(ctx, st)]);
      } catch (error) {
        ctx.toast(error.message, 'error');
      }
    };
    listGroup = group('Warning history', warnings.length ? `${warnings.length} warning${warnings.length === 1 ? '' : 's'} on record.` : null,
      warnings.length
        ? table(
          [['#', 'num'], ['Staff member'], ['Points', 'num'], ['Reason'], ['Issued by'], ['When'], ['Status'], ['']],
          warnings.map((warning) => h('tr', { class: warning.revoked ? 'revoked' : null },
            h('td', { class: 'num' }, `#${warning.id}`),
            h('td', null, who(warning)),
            h('td', { class: 'num' }, warning.points),
            h('td', null, warning.reason),
            h('td', null, warning.issuedByName),
            h('td', null, when(warning.createdAt)),
            h('td', null, warning.revoked ? badge(`Revoked ${when(warning.revokedAt)}`, 'muted') : badge('Active', 'warning')),
            h('td', null, !warning.revoked && button('Revoke', { kind: 'ghost', small: true, icon: 'rotate-ccw', disabled: ctx.readOnly, onclick: () => revoke(warning) })))))
        : emptyBox('No staff warnings yet. Use the form above or /staff warn in Discord.'));
  }

  return stack(
    st.notice && alert(st.notice.tone, st.notice.tone === 'error' ? 'triangle-alert' : 'check', st.notice.text),
    formGroup,
    listGroup,
  );
}

// ---- Promotions tab -------------------------------------------------------------------------

function promotionPreview(ctx, template) {
  return String(template || '')
    .replaceAll('{user}', '@Sample Staff')
    .replaceAll('{user.name}', 'Sample Staff')
    .replaceAll('{from}', 'Moderator')
    .replaceAll('{to}', 'Senior Moderator')
    .replaceAll('{server}', ctx.data?.guild?.name ?? 'Your server')
    .replaceAll('{note}', '');
}

function promotionsTab(ctx, st) {
  if (!st.config && !st.configLoading && !st.configError) loadConfig(ctx, st);
  const entry = st.lists.promotions;
  if (!entry && !st.lists.promotions) loadList(ctx, st, 'promotions');
  const form = st.form.promo;
  const saving = st.saving === 'promote';
  const config = st.config;

  const submit = async () => {
    if (!form.userId) return ctx.toast('Pick a staff member first.', 'error');
    if (!form.toRole.trim()) return ctx.toast('Say what role they are promoted to.', 'error');
    st.saving = 'promote';
    ctx.refresh();
    try {
      const res = await ctx.post('/staffmgmt/promotions', {
        userId: form.userId, fromRole: form.fromRole.trim() || 'Staff', toRole: form.toRole.trim(), note: form.note.trim(),
      });
      if (!alive(ctx, st)) return;
      st.form.promo = { userId: '', fromRole: '', toRole: '', note: '' };
      const text = res.announced
        ? `Promotion #${res.promotion.id} saved and announced in the promotion channel.`
        : res.announceChannelId
          ? `Promotion #${res.promotion.id} saved, but Discord refused the announcement. Check the channel and the bot's Send Messages permission.`
          : `Promotion #${res.promotion.id} saved. No announcement channel is set yet — pick one in Settings to post promotion messages automatically.`;
      st.notice = { text, tone: res.announced ? 'success' : 'info' };
      st.lists.promotions = { data: null, loading: false, error: null };
      st.board = null;
      await Promise.all([loadList(ctx, st, 'promotions'), loadBoard(ctx, st)]);
    } catch (error) {
      st.notice = { text: error.message, tone: 'error' };
    } finally {
      st.saving = null;
      if (alive(ctx, st)) ctx.refresh();
    }
  };

  const formGroup = group('Record a promotion', 'The member moves up a rank and the bot posts the promotion message to your announcement channel automatically.',
    h('div', { class: 'field field-stacked' },
      memberField(st, 'promo'),
      bar(
        field({ id: 'staffmgmt-promo-from', label: 'From', hint: 'Previous rank (default: Staff)', control: textInput({ id: 'staffmgmt-promo-from', value: form.fromRole, maxlength: 100, placeholder: 'Moderator', oninput: (value) => { form.fromRole = value; } }) }),
        field({ id: 'staffmgmt-promo-to', label: 'To', hint: 'New rank or role', control: textInput({ id: 'staffmgmt-promo-to', value: form.toRole, maxlength: 100, placeholder: 'Senior Moderator', oninput: (value) => { form.toRole = value; } }) }),
      ),
      field({ id: 'staffmgmt-promo-note', label: 'Note (optional)', control: textArea({ id: 'staffmgmt-promo-note', value: form.note, maxlength: 500, rows: 2, placeholder: 'Why they are being promoted', oninput: (value) => { form.note = value; } }) }),
      h('div', { class: 'action-row' },
        button(saving ? 'Saving…' : 'Promote & announce', { kind: 'primary', icon: saving ? 'loader-circle' : 'chevrons-up', disabled: saving || ctx.readOnly, onclick: submit }))),
  );

  const channelName = config?.announceChannelId ? ctx.channel(config.announceChannelId) : null;
  const announceInfo = config
    ? (config.announceChannelId
      ? alert('info', 'megaphone', `Announcements post in ${channelName ? `#${channelName}` : `channel ${config.announceChannelId}`} using your promotion message.`)
      : alert('warn', 'triangle-alert', 'No promotion announcement channel is set. Promotions still save, but nothing is posted until you choose a channel in Settings.'))
    : null;

  let listGroup;
  if (!entry || (!entry.data && !entry.loading && !entry.error)) {
    listGroup = group('Promotion history', null, loadingRow('Loading promotions…'));
  } else if (entry.error && !entry.data) {
    listGroup = group('Promotion history', null, errorBox(entry.error, () => loadList(ctx, st, 'promotions')));
  } else if (!entry.data) {
    listGroup = group('Promotion history', null, loadingRow('Loading promotions…'));
  } else {
    const promotions = asArray(entry.data.promotions);
    listGroup = group('Promotion history', promotions.length ? `${promotions.length} promotion${promotions.length === 1 ? '' : 's'} on record.` : null,
      promotions.length
        ? table(
          [['#', 'num'], ['Staff member'], ['Promotion'], ['Note'], ['Promoted by'], ['When'], ['Announcement']],
          promotions.map((promotion) => h('tr', null,
            h('td', { class: 'num' }, `#${promotion.id}`),
            h('td', null, who(promotion)),
            h('td', null, `${promotion.fromRole} → ${promotion.toRole}`),
            h('td', null, promotion.note || '—'),
            h('td', null, promotion.promotedByName),
            h('td', null, when(promotion.createdAt)),
            h('td', null, promotion.announced ? badge('Announced', 'success') : badge('Not announced', 'muted')))))
        : emptyBox('No promotions yet. Record one above or use /staff promote in Discord.'));
  }

  return stack(
    st.notice && alert(st.notice.tone, st.notice.tone === 'error' ? 'triangle-alert' : 'check', st.notice.text),
    announceInfo,
    formGroup,
    listGroup,
  );
}

// ---- Reviews tab ----------------------------------------------------------------------------

function reviewsTab(ctx, st) {
  const entry = st.lists.reviews;
  if (!entry && !st.lists.reviews) loadList(ctx, st, 'reviews');
  const form = st.form.review;
  const saving = st.saving === 'review';
  const submit = async () => {
    if (!form.userId) return ctx.toast('Pick a staff member first.', 'error');
    const rating = Number(form.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return ctx.toast('Pick a rating from 1 to 5.', 'error');
    st.saving = 'review';
    ctx.refresh();
    try {
      const res = await ctx.post('/staffmgmt/reviews', {
        userId: form.userId, rating, strengths: form.strengths.trim(), improvements: form.improvements.trim(),
      });
      if (!alive(ctx, st)) return;
      st.form.review = { userId: '', rating: 5, strengths: '', improvements: '' };
      st.notice = { text: `Performance review #${res.review.id} saved for ${res.review.name}.`, tone: 'success' };
      st.lists.reviews = { data: null, loading: false, error: null };
      st.board = null;
      await Promise.all([loadList(ctx, st, 'reviews'), loadBoard(ctx, st)]);
    } catch (error) {
      st.notice = { text: error.message, tone: 'error' };
    } finally {
      st.saving = null;
      if (alive(ctx, st)) ctx.refresh();
    }
  };

  const formGroup = group('Write a performance review', 'Reviews are dated records with a 1–5 rating. Each star adds 2 points to the leaderboard score for the range being viewed.',
    h('div', { class: 'field field-stacked' },
      bar(
        field({ id: 'staffmgmt-review-user', label: 'Staff member', control: selectInput({
          id: 'staffmgmt-review-user', options: staffOptions(st), value: form.userId,
          onchange: (value) => { form.userId = value; },
        }) }),
        field({ id: 'staffmgmt-review-rating', label: 'Rating', control: selectInput({
          id: 'staffmgmt-review-rating', options: RATINGS, value: String(form.rating),
          onchange: (value) => { form.rating = Number(value); },
        }) }),
      ),
      field({ id: 'staffmgmt-review-strengths', label: 'Strengths', control: textArea({ id: 'staffmgmt-review-strengths', value: form.strengths, maxlength: 1500, rows: 2, placeholder: 'What they do well', oninput: (value) => { form.strengths = value; } }) }),
      field({ id: 'staffmgmt-review-improvements', label: 'To work on', control: textArea({ id: 'staffmgmt-review-improvements', value: form.improvements, maxlength: 1500, rows: 2, placeholder: 'What could improve', oninput: (value) => { form.improvements = value; } }) }),
      h('div', { class: 'action-row' },
        button(saving ? 'Saving…' : 'Save review', { kind: 'primary', icon: saving ? 'loader-circle' : 'star', disabled: saving || ctx.readOnly, onclick: submit }))),
  );

  let listGroup;
  if (!entry || (!entry.data && !entry.loading && !entry.error)) {
    listGroup = group('Review history', null, loadingRow('Loading performance reviews…'));
  } else if (entry.error && !entry.data) {
    listGroup = group('Review history', null, errorBox(entry.error, () => loadList(ctx, st, 'reviews')));
  } else if (!entry.data) {
    listGroup = group('Review history', null, loadingRow('Loading performance reviews…'));
  } else {
    const reviews = asArray(entry.data.reviews);
    const remove = async (review) => {
      if (!confirm(`Delete performance review #${review.id} for ${review.name}? This cannot be undone.`)) return;
      try {
        await ctx.del(`/staffmgmt/reviews/${review.id}`);
        if (!alive(ctx, st)) return;
        ctx.toast(`Performance review #${review.id} deleted.`, 'success');
        st.lists.reviews = { data: null, loading: false, error: null };
        st.board = null;
        await Promise.all([loadList(ctx, st, 'reviews'), loadBoard(ctx, st)]);
      } catch (error) {
        ctx.toast(error.message, 'error');
      }
    };
    listGroup = group('Review history', reviews.length ? `${reviews.length} review${reviews.length === 1 ? '' : 's'} on record.` : null,
      reviews.length
        ? table(
          [['#', 'num'], ['Staff member'], ['Rating'], ['Strengths'], ['To work on'], ['Reviewer'], ['When'], ['']],
          reviews.map((review) => h('tr', null,
            h('td', { class: 'num' }, `#${review.id}`),
            h('td', null, who(review)),
            h('td', null, badge(`${stars(review.rating)} ${review.rating}/5`, RATING_TONE[review.rating] ?? 'info')),
            h('td', null, review.strengths || '—'),
            h('td', null, review.improvements || '—'),
            h('td', null, review.reviewerName),
            h('td', null, when(review.createdAt)),
            h('td', null, button('Delete', { kind: 'ghost', small: true, icon: 'trash-2', disabled: ctx.readOnly, onclick: () => remove(review) })))))
        : emptyBox('No performance reviews yet. Write one above or use /staff review in Discord.'));
  }

  return stack(
    st.notice && alert(st.notice.tone, st.notice.tone === 'error' ? 'triangle-alert' : 'check', st.notice.text),
    formGroup,
    listGroup,
  );
}

// ---- Settings tab ---------------------------------------------------------------------------

function settingsTab(ctx, st) {
  if (!st.config && !st.configLoading && !st.configError) loadConfig(ctx, st);
  if (st.configError && !st.config) return errorBox(st.configError, () => loadConfig(ctx, st));
  if (!st.cfg) return loadingRow('Loading Staff Management settings…');

  const cfg = st.cfg;
  const roleOpts = roleOptions(ctx.data);
  const roleById = new Map(roleOpts.map((role) => [role.value, role]));
  const taken = new Set(cfg.staffRoles ?? []);
  const addable = roleOpts.filter((role) => !taken.has(role.value));
  const channels = channelOptions(ctx.data);

  const save = async () => {
    const score = Number(cfg.promotionScore);
    if (!Number.isInteger(score) || score < 0 || score > 100000) return ctx.toast('Promotion score must be a whole number from 0 to 100000.', 'error');
    st.saving = 'config';
    ctx.refresh();
    try {
      const res = await ctx.put('/staffmgmt/config', {
        staffRoles: cfg.staffRoles ?? [],
        announceChannelId: cfg.announceChannelId || null,
        warnChannelId: cfg.warnChannelId || null,
        promotionMessage: cfg.promotionMessage ?? '',
        dmOnWarning: Boolean(cfg.dmOnWarning),
        promotionScore: score,
      });
      if (!alive(ctx, st)) return;
      st.config = res.config;
      st.effectiveRoles = res.effectiveRoles ?? [];
      st.cfg = structuredClone(res.config);
      st.cfgDirty = false;
      st.board = null;
      ctx.toast('Staff Management settings saved.', 'success');
      loadBoard(ctx, st);
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.saving = null;
      if (alive(ctx, st)) ctx.refresh();
    }
  };

  const dirty = () => { st.cfgDirty = true; };
  const saving = st.saving === 'config';
  const previewLine = h('p', { class: 'dc-content' }, promotionPreview(ctx, cfg.promotionMessage));

  const rolesGroup = group('Staff roles', 'Members with any of these roles appear on the staff roster and leaderboard. If none are chosen, Staff Management uses the staff roles from Staff Accountability.',
    h('div', { class: 'field field-stacked' },
      (cfg.staffRoles ?? []).length
        ? h('ul', { class: 'chips', 'aria-label': 'Staff roles' }, cfg.staffRoles.map((roleId) => {
          const role = roleById.get(roleId);
          const name = role?.label ?? `Missing role (${roleId})`;
          return h('li', { class: 'chip' },
            role?.color && h('span', { class: 'chip-dot', style: { '--dot': role.color } }),
            h('span', null, name),
            h('button', {
              type: 'button', class: 'chip-x', 'aria-label': `Remove ${name}`,
              onclick: () => { cfg.staffRoles = cfg.staffRoles.filter((id) => id !== roleId); dirty(); ctx.refresh({ focus: 'staffmgmt-roles-add' }); },
            }, icon('x', 'icon icon-xs')));
        }))
        : h('p', { class: 'field-hint' }, 'No staff roles chosen yet.'),
      h('select', {
        class: 'select', id: 'staffmgmt-roles-add', 'aria-label': 'Add a staff role',
        disabled: addable.length === 0 || saving,
        onchange: (event) => {
          if (!event.target.value) return;
          cfg.staffRoles = [...(cfg.staffRoles ?? []), event.target.value];
          dirty();
          ctx.refresh({ focus: 'staffmgmt-roles-add' });
        },
      },
      h('option', { value: '' }, addable.length ? 'Add a role…' : 'All roles added'),
      addable.map((role) => h('option', { value: role.value }, role.label)))));

  const channelGroup = group('Channels', 'Where automatic promotion announcements and staff warnings are posted. Both are optional.',
    h('div', { class: 'field field-stacked' },
      bar(
        field({ id: 'staffmgmt-announce-channel', label: 'Promotion announcement channel', hint: 'When a promotion is recorded, the bot posts the promotion message here.', control: selectInput({
          id: 'staffmgmt-announce-channel',
          options: [['', 'No announcements'], ...channels.map((channel) => [channel.value, `#${channel.label}`])],
          value: cfg.announceChannelId ?? '',
          onchange: (value) => { cfg.announceChannelId = value || null; dirty(); ctx.refresh(); },
        }) }),
        field({ id: 'staffmgmt-warn-channel', label: 'Staff warning log channel', hint: 'Optional: post a copy of every staff warning here.', control: selectInput({
          id: 'staffmgmt-warn-channel',
          options: [['', 'Off'], ...channels.map((channel) => [channel.value, `#${channel.label}`])],
          value: cfg.warnChannelId ?? '',
          onchange: (value) => { cfg.warnChannelId = value || null; dirty(); ctx.refresh(); },
        }) }),
      ),
      field({
        id: 'staffmgmt-warn-dm', label: 'Direct message the staff member when warned',
        control: h('input', {
          type: 'checkbox', role: 'switch', class: 'switch', id: 'staffmgmt-warn-dm', checked: Boolean(cfg.dmOnWarning),
          onchange: (event) => { cfg.dmOnWarning = event.target.checked; dirty(); },
        }),
      })));

  const messageGroup = group('Promotion message', 'Posted automatically whenever a promotion is recorded. Placeholders: ' + PROMOTION_TOKENS.join(', ') + '.',
    h('div', { class: 'field field-stacked' },
      field({
        id: 'staffmgmt-promotion-message', label: 'Message', hint: 'Up to 800 characters. @everyone and @here are broken up so the bot never mass-pings.',
        control: textArea({
          id: 'staffmgmt-promotion-message', value: cfg.promotionMessage ?? '', maxlength: 800, rows: 3,
          oninput: (value) => { cfg.promotionMessage = value; dirty(); previewLine.textContent = promotionPreview(ctx, value); },
        }),
      }),
      h('div', { class: 'field field-stacked' },
        h('span', { class: 'field-label' }, 'Preview'),
        h('div', { class: 'dc' }, h('article', { class: 'dc-msg' }, h('div', { class: 'dc-body' }, previewLine))))));

  const scoreGroup = group('Promotion target', 'A staff member with no active warnings and a score at or above this number is marked "Ready to promote" on the leaderboard.',
    h('div', { class: 'field field-stacked' },
      field({ id: 'staffmgmt-promotion-score', label: 'Score needed to be ready for promotion', hint: 'Default 100 points.', control: textInput({
        id: 'staffmgmt-promotion-score', type: 'number', min: 0, max: 100000, value: cfg.promotionScore ?? 100,
        oninput: (value) => { cfg.promotionScore = value === '' ? 0 : Number(value); dirty(); },
      }) })));

  const appGroup = group('Staff applications', 'The Applications module handles forms, panels and staff review. Create a ready-made "Staff Application" form with common staff questions, then edit it or publish a panel from the Applications page.',
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'action-row' },
        button(st.saving === 'app' ? 'Creating…' : 'Create Staff Application form', {
          kind: 'secondary', icon: st.saving === 'app' ? 'loader-circle' : 'file-text', disabled: st.saving === 'app' || ctx.readOnly,
          onclick: async () => {
            st.saving = 'app';
            ctx.refresh();
            try {
              const res = await ctx.post('/staffmgmt/applications/template', {});
              if (!alive(ctx, st)) return;
              st.appResult = res;
              ctx.toast(res.created ? 'Created the Staff Application form.' : 'The Staff Application form already exists.', res.created ? 'success' : 'info');
            } catch (error) {
              ctx.toast(error.message, 'error');
            } finally {
              st.saving = null;
              if (alive(ctx, st)) ctx.refresh();
            }
          },
        }),
        h('a', { class: 'btn btn-ghost', href: ctx.href('applications') }, h('span', null, 'Open Applications'))),
      st.appResult?.form && h('p', { class: 'field-hint' }, `"${st.appResult.form.name}" is ready. Open it in Applications to change questions, set reviewer roles or publish a panel.`)));

  return stack(
    rolesGroup,
    channelGroup,
    messageGroup,
    scoreGroup,
    appGroup,
    h('div', { class: 'action-row' },
      button(saving ? 'Saving…' : 'Save settings', { kind: 'primary', icon: saving ? 'loader-circle' : 'check', disabled: saving || ctx.readOnly, onclick: save }),
      st.cfgDirty && h('p', { class: 'field-hint' }, 'Unsaved changes.')),
  );
}

// ---- Page -----------------------------------------------------------------------------------

export const staffMgmtPage = {
  key: 'staffmgmt',
  module: 'staffmgmt',
  label: 'Staff Management',
  icon: 'users',
  group: 'Safety',
  intro: 'Staff leaderboard, warnings, promotions with automatic announcements, performance reviews, staff applications and the team settings.',
  render(ctx) {
    const st = getState(ctx);
    if (!st.board && !st.boardLoading && !st.boardError) loadBoard(ctx, st);

    const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Staff Management sections' },
      TABS.map(([key, label, iconName], index) => h('button', {
        type: 'button', role: 'tab', class: 'tab', id: `staffmgmt-tab-${key}`,
        'aria-selected': String(st.tab === key), tabindex: st.tab === key ? '0' : '-1',
        style: { display: 'inline-flex', alignItems: 'center', gap: '6px' },
        onclick: () => {
          if (st.tab === key) return;
          st.tab = key;
          st.notice = null;
          ctx.refresh({ focus: `staffmgmt-tab-${key}` });
        },
        onkeydown: (event) => {
          const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
          if (!step) return;
          event.preventDefault();
          const next = TABS[(index + step + TABS.length) % TABS.length][0];
          st.tab = next;
          st.notice = null;
          ctx.refresh({ focus: `staffmgmt-tab-${next}` });
        },
      }, icon(iconName, 'icon icon-xs'), h('span', null, label))));

    const off = ctx.get('modules.staffmgmt') === false;
    let body;
    if (st.tab === 'warnings') body = warningsTab(ctx, st);
    else if (st.tab === 'promotions') body = promotionsTab(ctx, st);
    else if (st.tab === 'reviews') body = reviewsTab(ctx, st);
    else if (st.tab === 'settings') body = settingsTab(ctx, st);
    else body = teamTab(ctx, st);

    return stack(
      tabs,
      off && alert('warn', 'power', 'The Staff Management module is off for this server. Switch it on next to the page title so /staff commands work. Dashboard records still work while it is off.'),
      body,
    );
  },
};
