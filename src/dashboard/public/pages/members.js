// Members page: a searchable directory of server members and a full member profile with roles,
// quick punishments, moderation history, staff notes, applications, tickets and activity.
// Strict CSP: plain ES module, DOM built with h() from /ui.js, dynamic styles via CSSOM only.
import { ago, alert, button, duration, group, h, icon, number } from '/ui.js';

const PAGE_SIZE = 25;
// Moderation and join-date filters can need more rows than one page. When the API applies them we
// ask for a page; when it does not, we ask for one bounded scan and refine it here.
const SCAN_LIMIT = 100;
const SEARCH_DEBOUNCE = 280;
const DEFAULT_AVATAR = 'https://cdn.discordapp.com/embed/avatars/0.png';

const JOIN_WINDOWS = [
  ['all', 'Any time'],
  ['7', 'Last 7 days'],
  ['30', 'Last 30 days'],
  ['90', 'Last 90 days'],
];

const STATUSES = [
  ['all', 'Any standing'],
  ['active_punishment', 'Active punishment'],
  ['warned', 'Has warnings'],
  ['pending_request', 'Pending request'],
  ['clean', 'Clean'],
];

const SORTS = [
  ['joined_desc', 'Newest first'],
  ['joined_asc', 'Oldest first'],
  ['name_asc', 'Name A–Z'],
  ['cases_desc', 'Most cases'],
];

const TABS = [
  ['moderation', 'Moderation'],
  ['notes', 'Staff notes'],
  ['history', 'Applications & tickets'],
  ['activity', 'Activity & requests'],
];

const ACTION_LABELS = {
  ban: 'Ban',
  softban: 'Soft ban',
  kick: 'Kick',
  timeout: 'Timeout',
  mute: 'Mute',
  warn: 'Warning',
  warning: 'Warning',
  note: 'Note',
};

// ---- Small helpers --------------------------------------------------------------------------

const actionLabel = (action) => {
  const key = String(action ?? '').toLowerCase();
  return ACTION_LABELS[key] ?? (key ? key.charAt(0).toUpperCase() + key.slice(1) : 'Case');
};

const formatDate = (ts) => (ts ? new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
const formatDateTime = (ts) => (ts
  ? new Date(ts).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  : '—');

const fact = (label, value, hint) => h('div', { title: hint ?? null }, h('dt', null, label), h('dd', { class: 'mono' }, value));

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function statusBadge(status) {
  const text = String(status ?? 'pending');
  const tone = /approv|accept/i.test(text)
    ? 'badge-success'
    : /reject|deny|declin/i.test(text)
      ? 'badge-error'
      : /pending|review|draft/i.test(text)
        ? 'badge-warning'
        : 'badge-muted';
  return h('span', { class: `badge ${tone}` }, text);
}

function roleChips(roles, { max = 3 } = {}) {
  if (!roles || roles.length === 0) return h('span', { class: 'muted' }, 'No roles');
  const shown = roles.slice(0, max);
  const rest = roles.length - shown.length;
  return h('span', { class: 'chips' },
    shown.map((role) => h('span', { class: 'chip' },
      role.color ? h('span', { class: 'chip-dot', style: { '--dot': role.color } }) : null,
      h('span', null, role.name))),
    rest > 0 && h('span', { class: 'chip' }, `+${rest}`));
}

function standingBadges(member) {
  const badges = [];
  if (member.activePunishments > 0) {
    badges.push(h('span', { class: 'badge badge-error' }, `${number(member.activePunishments)} active`));
  }
  if (member.warningPoints > 0) {
    badges.push(h('span', { class: 'badge badge-warning' }, `${number(member.warningPoints)} ${member.warningPoints === 1 ? 'point' : 'points'}`));
  }
  if (member.pendingRequests > 0) {
    badges.push(h('span', { class: 'badge badge-info' }, `${number(member.pendingRequests)} pending`));
  }
  if (member.isTimedOut) badges.push(h('span', { class: 'badge badge-muted' }, 'Timed out'));
  if (badges.length === 0) badges.push(h('span', { class: 'badge badge-success' }, 'Clean'));
  return h('div', { class: 'action-row', style: { gap: '6px' } }, badges);
}

function panelBlock(...children) {
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px' } }, ...children);
}

// A table cell that carries its own attributes. Rows are then plain arrays, which keeps the table
// builders flat and readable.
const cell = (content, props = {}) => ({ cell: true, content, props });
const isCell = (value) => Boolean(value && typeof value === 'object' && value.cell === true);

function tableBlock(headers, rows, emptyText) {
  if (rows.length === 0) return h('p', { class: 'empty' }, emptyText);
  return h('div', { class: 'table-wrap' },
    h('table', { class: 'table' },
      h('thead', null,
        h('tr', null, headers.map((head) => (typeof head === 'string'
          ? h('th', { scope: 'col' }, head)
          : h('th', { scope: 'col', class: head.class ?? null }, head.label))))),
      h('tbody', null, rows.map((row) => {
        const cells = Array.isArray(row) ? row : row.cells;
        return h('tr', { class: Array.isArray(row) ? null : (row.class ?? null) }, cells.map((entry) => (
          isCell(entry) ? h('td', entry.props, entry.content) : h('td', null, entry ?? '')
        )));
      }))));
}

// ---- State ----------------------------------------------------------------------------------

function getState(ctx) {
  return (ctx.ui.members ??= {
    ctx,
    host: null,
    listHost: null,
    pagerHost: null,
    profileHost: null,

    filters: { q: '', roleId: '', join: 'all', modStatus: 'all', sort: 'joined_desc' },
    items: [],
    filtered: null,
    total: 0,
    page: 1,
    pageSize: PAGE_SIZE,
    totalPages: 1,
    scanned: 0,
    localFiltered: false,
    loading: false,
    loaded: false,
    error: null,
    seq: 0,
    timer: null,

    openId: null,
    profile: null,
    profileLoading: false,
    profileError: null,
    profileSeq: 0,
    tab: 'moderation',

    presets: null,
    presetsLoading: false,
    presetsError: null,

    roleBusy: false,
    roleError: null,
    roleNotice: null,

    noteDraft: '',
    noteBusy: false,
    noteError: null,

    punishPresetId: '',
    punishReason: '',
    punishBusy: false,
    punishError: null,
    punishNotice: null,

    revokingCase: null,
    caseError: null,
  });
}

// ---- Directory ------------------------------------------------------------------------------

function filterSelect(label, options, value, onchange) {
  const select = h('select', {
    class: 'select',
    'aria-label': label,
    style: { width: 'auto', minWidth: '150px' },
    onchange: (event) => onchange(event.target.value),
  }, options.map(([optionValue, text]) => h('option', { value: optionValue }, text)));
  select.value = value;
  return select;
}

function directoryToolbar(st) {
  const roles = (st.ctx.data?.roles ?? []).slice()
    .sort((a, b) => (b.position ?? 0) - (a.position ?? 0))
    .map((role) => [role.id, role.name]);

  const search = h('input', {
    type: 'search',
    class: 'input',
    value: st.filters.q,
    placeholder: 'Search by name, nickname or ID',
    'aria-label': 'Search members',
    autocomplete: 'off',
    style: { flex: '1 1 220px', maxWidth: '320px' },
    oninput: (event) => {
      st.filters.q = event.target.value;
      clearTimeout(st.timer);
      st.timer = setTimeout(() => loadMembers(st, { reset: true }), SEARCH_DEBOUNCE);
    },
    onkeydown: (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      clearTimeout(st.timer);
      loadMembers(st, { reset: true });
    },
  });

  return h('div', { class: 'action-row', style: { alignItems: 'center' } },
    search,
    filterSelect('Filter by role', [['', 'Any role'], ...roles], st.filters.roleId, (value) => {
      st.filters.roleId = value;
      loadMembers(st, { reset: true });
    }),
    filterSelect('Filter by join date', JOIN_WINDOWS, st.filters.join, (value) => {
      st.filters.join = value;
      loadMembers(st, { reset: true });
    }),
    filterSelect('Filter by moderation status', STATUSES, st.filters.modStatus, (value) => {
      st.filters.modStatus = value;
      loadMembers(st, { reset: true });
    }),
    filterSelect('Sort members', SORTS, st.filters.sort, (value) => {
      st.filters.sort = value;
      loadMembers(st, { reset: true });
    }),
    button('Refresh', {
      kind: 'ghost',
      small: true,
      icon: 'refresh-cw',
      disabled: st.loading,
      onclick: () => loadMembers(st, { reset: true }),
    }));
}

function skeletonList() {
  const cell = (width) => h('td', null, h('span', { class: 'skel skel-line', style: { display: 'block', width: `${width}px`, height: '12px' } }));
  return h('div', { class: 'table-wrap', 'aria-hidden': 'true' },
    h('table', { class: 'table' },
      h('thead', null,
        h('tr', null, ['Member', 'Roles', 'Joined', 'Standing', 'Cases', ''].map((text) => h('th', { scope: 'col' }, text)))),
      h('tbody', null, Array.from({ length: 6 }, () => h('tr', null,
        cell(190), cell(110), cell(80), cell(120), cell(32), cell(64))))));
}

function memberTable(st) {
  const headers = ['Member', 'Roles', 'Joined', 'Standing', { label: 'Cases', class: 'num' }, ''];
  const rows = st.items.map((member) => [
    h('div', { class: 'who' },
      h('img', {
        class: 'avatar-sm',
        style: { width: '32px', height: '32px' },
        src: member.avatarUrl || DEFAULT_AVATAR,
        alt: '',
        loading: 'lazy',
      }),
      h('div', { style: { minWidth: '0' } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' } },
          h('span', { style: { fontWeight: '600' } }, member.displayName),
          member.bot && h('span', { class: 'badge badge-info' }, 'Bot')),
        h('div', { class: 'muted mono', style: { fontSize: '12px' } }, `@${member.username} · ${member.id}`))),
    roleChips(member.roles),
    cell(member.joinedAt ? ago(member.joinedAt) : h('span', { class: 'muted' }, 'Left'), {
      class: 'nowrap',
      title: member.joinedAt ? formatDateTime(member.joinedAt) : 'Not in the server',
    }),
    standingBadges(member),
    cell(number(member.totalCases ?? 0), { class: 'num' }),
    cell(button('View profile', {
      kind: 'secondary',
      small: true,
      icon: 'eye',
      aria: `View the profile of ${member.displayName}`,
      onclick: () => openMember(st, member.id),
    }), { class: 'nowrap' }),
  ]);
  return tableBlock(headers, rows, 'No members to show yet.');
}

function pagerNodes(st) {
  const from = st.total === 0 ? 0 : (st.page - 1) * st.pageSize + 1;
  const to = Math.min(st.total, st.page * st.pageSize);
  return [
    button('Previous', {
      kind: 'secondary',
      small: true,
      icon: 'arrow-left',
      disabled: st.loading || st.page <= 1,
      onclick: () => goPage(st, st.page - 1),
    }),
    h('span', { class: 'muted mono', style: { fontSize: '13px' } },
      st.total ? `Showing ${number(from)}–${number(to)} of ${number(st.total)}` : 'No results'),
    button('Next', {
      kind: 'secondary',
      small: true,
      icon: 'chevron-right',
      disabled: st.loading || st.page >= st.totalPages,
      onclick: () => goPage(st, st.page + 1),
    }),
    st.total > 0 && h('span', { class: 'muted mono', style: { fontSize: '12px' } }, `Page ${st.page} of ${st.totalPages}`),
    st.localFiltered && h('p', { class: 'field-hint', style: { flexBasis: '100%' } },
      `These filters run over the ${number(st.scanned)} members the server could scan at once. Narrow the search to reach the rest.`),
  ];
}

function paintList(st) {
  if (!st.listHost) return;

  let content;
  if (st.loading && st.items.length === 0) {
    content = skeletonList();
  } else if (st.error && st.items.length === 0) {
    content = h('div', null,
      alert('error', 'triangle-alert', st.error),
      h('div', { class: 'action-row', style: { marginTop: '12px' } },
        button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => loadMembers(st, { reset: true }) })));
  } else if (st.items.length === 0) {
    const filtered = st.filters.q.trim() || st.filters.roleId || st.filters.join !== 'all' || st.filters.modStatus !== 'all';
    content = h('p', { class: 'empty' },
      filtered
        ? 'No members match these filters. Try a shorter search or clear a filter.'
        : 'No members to show yet. Discord sends members as they join or when a name or ID is searched.');
  } else {
    content = memberTable(st);
    if (st.error) content = h('div', null, alert('error', 'triangle-alert', st.error), content);
  }

  st.listHost.replaceChildren(content);
  if (st.pagerHost) st.pagerHost.replaceChildren(...pagerNodes(st).filter(Boolean));
}

function applyResult(st, result, { localFilter, joinedAfter }) {
  const items = Array.isArray(result?.items) ? result.items : [];
  const filters = result?.filters;
  const serverApplied = !localFilter || Boolean(
    filters
    && filters.modStatus === st.filters.modStatus
    && (filters.joinedAfter ?? null) === joinedAfter
    && filters.sort === st.filters.sort,
  );

  if (!localFilter || serverApplied) {
    st.items = items;
    st.total = Number(result?.total ?? items.length) || 0;
    st.page = Number(result?.page ?? st.page) || 1;
    st.totalPages = Number(result?.totalPages ?? 1) || 1;
    st.pageSize = Number(result?.pageSize ?? PAGE_SIZE) || PAGE_SIZE;
    st.scanned = Number(result?.scanned ?? items.length) || items.length;
    st.filtered = null;
    st.localFiltered = false;
    return;
  }

  const filtered = items.filter((member) => matchesFilters(member, st.filters, joinedAfter));
  st.total = filtered.length;
  st.totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  st.page = Math.min(st.totalPages, Math.max(1, st.page));
  st.pageSize = PAGE_SIZE;
  st.scanned = items.length;
  st.filtered = filtered;
  st.localFiltered = true;
  st.items = filtered.slice((st.page - 1) * PAGE_SIZE, st.page * PAGE_SIZE);
}

function matchesFilters(member, filters, joinedAfter) {
  if (joinedAfter && (!member.joinedAt || member.joinedAt < joinedAfter)) return false;
  switch (filters.modStatus) {
    case 'active_punishment':
      return (member.activePunishments ?? 0) > 0;
    case 'warned':
      return (member.warningPoints ?? 0) > 0 || (member.warnings ?? 0) > 0;
    case 'pending_request':
      return (member.pendingRequests ?? 0) > 0;
    case 'clean':
      return !member.activePunishments && !member.warningPoints && !member.pendingRequests;
    default:
      return true;
  }
}

async function loadMembers(st, { reset = false } = {}) {
  if (reset) {
    st.page = 1;
    st.filtered = null;
  }
  const seq = ++st.seq;
  st.loading = true;
  st.error = null;
  paintList(st);

  const filters = st.filters;
  const joinedAfter = filters.join === 'all' ? null : Date.now() - Number(filters.join) * 86_400_000;
  const localFilter = filters.modStatus !== 'all' || filters.join !== 'all';
  const params = new URLSearchParams({
    limit: String(localFilter ? SCAN_LIMIT : PAGE_SIZE),
    offset: String(localFilter ? 0 : (st.page - 1) * PAGE_SIZE),
    q: filters.q.trim(),
    roleId: filters.roleId,
    sort: filters.sort,
    modStatus: filters.modStatus,
  });
  if (joinedAfter) params.set('joinedAfter', String(joinedAfter));

  try {
    const result = await st.ctx.fetch(`/members?${params}`);
    if (seq !== st.seq) return;
    applyResult(st, result, { localFilter, joinedAfter });
    st.loaded = true;
  } catch (error) {
    if (seq !== st.seq) return;
    st.error = error.message;
  } finally {
    if (seq === st.seq) {
      st.loading = false;
      paintList(st);
    }
  }
}

function goPage(st, page) {
  const target = clamp(page, 1, st.totalPages);
  if (target === st.page) return;
  if (st.localFiltered && Array.isArray(st.filtered)) {
    st.page = target;
    st.items = st.filtered.slice((target - 1) * PAGE_SIZE, target * PAGE_SIZE);
    paintList(st);
    return;
  }
  st.page = target;
  loadMembers(st);
}

function directoryView(st) {
  const listHost = h('div');
  const pagerHost = h('div', { class: 'action-row', style: { marginTop: '12px' } });
  st.listHost = listHost;
  st.pagerHost = pagerHost;
  paintList(st);
  return h('div', null,
    directoryToolbar(st),
    h('div', { style: { marginTop: '16px' } }, listHost),
    pagerHost);
}

// ---- Profile --------------------------------------------------------------------------------

function profileView(st) {
  const host = h('div');
  st.profileHost = host;
  paintProfile(st);
  return h('div', null,
    h('div', { class: 'action-row', style: { marginBottom: '16px' } },
      button('Back to members', { kind: 'ghost', small: true, icon: 'arrow-left', onclick: () => closeProfile(st) }),
      button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: st.profileLoading, onclick: () => loadProfile(st, st.openId) })),
    host);
}

function profileHeader(st, profile) {
  const badges = [];
  if (profile.bot) badges.push(h('span', { class: 'badge badge-info' }, 'Bot'));
  if (!profile.inGuild) badges.push(h('span', { class: 'badge badge-muted' }, 'Left the server'));
  if (profile.pending) badges.push(h('span', { class: 'badge badge-warning' }, 'Screening pending'));
  if (profile.timedOutUntil && profile.timedOutUntil > Date.now()) {
    badges.push(h('span', { class: 'badge badge-error', title: formatDateTime(profile.timedOutUntil) },
      `Timed out until ${formatDateTime(profile.timedOutUntil)}`));
  }

  const identity = h('div', { class: 'who' },
    h('img', {
      class: 'avatar-sm',
      style: { width: '56px', height: '56px' },
      src: profile.avatarUrl || DEFAULT_AVATAR,
      alt: '',
    }),
    h('div', { style: { minWidth: '0' } },
      h('p', { style: { fontSize: '20px', fontWeight: '600', lineHeight: '1.25' } }, profile.displayName),
      h('p', { class: 'muted', style: { fontSize: '13px' } },
        `@${profile.username}`, h('span', { class: 'mono' }, ` · ${profile.id}`),
        profile.nickname && profile.nickname !== profile.displayName && h('span', { class: 'muted' }, ` (nickname ${profile.nickname})`)),
      badges.length > 0 && h('div', { class: 'action-row', style: { marginTop: '8px', gap: '6px' } }, badges)));

  const copy = button('Copy ID', {
    kind: 'secondary',
    small: true,
    icon: 'copy',
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(profile.id);
        st.ctx.toast('Member ID copied.', 'success');
      } catch {
        st.ctx.toast('The browser blocked the clipboard. Select the ID and copy it by hand.', 'error');
      }
    },
  });

  const facts = h('dl', { class: 'facts facts-compact', style: { marginBottom: '0' } },
    fact('Account created', formatDate(profile.createdAt), formatDateTime(profile.createdAt)),
    fact('Joined server', profile.joinedAt ? formatDate(profile.joinedAt) : 'Not in server', formatDateTime(profile.joinedAt)),
    fact('Roles', number(profile.roles.length)),
    fact('Cases', number(profile.allCases.length)),
    fact('Warning points', number(profile.warningPoints)));

  return group(null, null,
    h('div', { class: 'field' },
      h('div', { class: 'field-text' }, identity),
      h('div', { class: 'field-control' }, copy)),
    h('div', { class: 'field field-stacked' }, facts));
}

function profileRoles(st, profile) {
  if (!profile.inGuild) {
    return group('Roles', null,
      h('div', { class: 'field field-stacked' },
        alert('info', 'log-out', 'This member is no longer in the server, so their roles cannot be changed.')));
  }

  const held = new Set(profile.roles.map((role) => role.id));
  const available = (st.ctx.data?.roles ?? [])
    .filter((role) => role.assignable && !held.has(role.id))
    .sort((a, b) => (b.position ?? 0) - (a.position ?? 0));
  const unmanageable = profile.roles.filter((role) => !role.assignable);

  const chips = profile.roles.length > 0
    ? h('ul', { class: 'chips' }, profile.roles.map((role) => h('li', { class: 'chip' },
      role.color ? h('span', { class: 'chip-dot', style: { '--dot': role.color } }) : null,
      h('span', null, role.name),
      role.assignable && h('button', {
        type: 'button',
        class: 'chip-x',
        'aria-label': `Remove the ${role.name} role`,
        title: `Remove the ${role.name} role`,
        disabled: st.roleBusy,
        onclick: () => saveRoles(st, profile.roles.filter((item) => item.id !== role.id).map((item) => item.id)),
      }, icon('x', 'icon icon-xs')))))
    : h('p', { class: 'muted' }, 'This member has no roles.');

  const picker = h('select', {
    class: 'select',
    'aria-label': 'Add a role',
    disabled: st.roleBusy || available.length === 0,
    onchange: (event) => {
      const roleId = event.target.value;
      if (roleId) saveRoles(st, [...profile.roles.map((role) => role.id), roleId]);
    },
  },
  h('option', { value: '' }, available.length > 0 ? 'Add a role…' : 'No roles left to add'),
  available.map((role) => h('option', { value: role.id }, role.name)));

  return group('Roles', 'Changes are saved as soon as you add or remove a role.',
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'field-text' },
        h('span', { class: 'field-label' }, `Current roles (${profile.roles.length})`),
        h('p', { class: 'field-hint' }, 'The @everyone role is not listed. Roles marked with a cross can be removed by you.')),
      h('div', { class: 'field-control' }, chips)),
    h('div', { class: 'field' },
      h('div', { class: 'field-text' },
        h('span', { class: 'field-label' }, 'Add a role'),
        h('p', { class: 'field-hint' }, available.length > 0
          ? 'Only roles the bot can hand out are listed. Administrator and other dangerous permissions are never handed out.'
          : 'No more roles can be added: the bot has nothing assignable above this member, or the member already has them all.')),
      h('div', { class: 'field-control' }, picker)),
    st.roleBusy && h('div', { class: 'field field-stacked' },
      h('p', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Saving roles…')),
    st.roleError && h('div', { class: 'field field-stacked' }, alert('error', 'triangle-alert', st.roleError)),
    st.roleNotice && h('div', { class: 'field field-stacked' }, alert('info', 'check', st.roleNotice)),
    unmanageable.length > 0 && h('div', { class: 'field field-stacked' },
      alert('warn', 'lock', 'Some of these roles sit at or above the bot\'s own top role, so Discord will refuse role changes until the bot\'s role is moved higher.')));
}

function profilePunish(st, profile) {
  const presets = Array.isArray(st.presets) ? st.presets : [];
  const preset = presets.find((item) => String(item.id) === String(st.punishPresetId)) ?? null;
  const needsApproval = Boolean(preset?.requireApproval ?? preset?.requiresApproval ?? preset?.approvalRequired ?? preset?.needsApproval);

  const picker = h('select', {
    class: 'select',
    'aria-label': 'Punishment preset',
    disabled: st.punishBusy || presets.length === 0 || !profile.inGuild,
    onchange: (event) => {
      st.punishPresetId = event.target.value;
      paintProfile(st);
    },
  },
  h('option', { value: '' }, presets.length > 0 ? 'Pick a punishment…' : 'No presets yet'),
  presets.map((item) => h('option', { value: String(item.id) },
    `${item.name ?? `Punishment #${item.id}`}${item.action ? ` · ${actionLabel(item.action)}` : ''}`)));
  picker.value = st.punishPresetId;

  const reason = h('textarea', {
    class: 'input',
    rows: 2,
    maxlength: 1000,
    placeholder: 'Why is this punishment being applied? (optional)',
    'aria-label': 'Punishment reason or note',
    value: st.punishReason,
    disabled: st.punishBusy,
    oninput: (event) => {
      st.punishReason = event.target.value;
    },
  });

  let presetsState = null;
  if (st.presetsError) {
    presetsState = h('div', null,
      alert('error', 'triangle-alert', `Punishment presets could not be loaded. ${st.presetsError}`),
      h('div', { class: 'action-row', style: { marginTop: '10px' } },
        button('Try again', {
          kind: 'secondary',
          small: true,
          icon: 'refresh-cw',
          onclick: () => {
            st.presets = null;
            st.presetsError = null;
            loadPresets(st);
          },
        })));
  } else if (st.presetsLoading && presets.length === 0) {
    presetsState = h('p', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Loading punishments…');
  } else if (presets.length === 0) {
    presetsState = h('p', { class: 'field-hint' },
      'This server has no punishment presets yet. Create them on the Punishments dashboard page first.');
  }

  return group('Quick punish', 'Run one of this server\'s punishment presets on this member.',
    h('div', { class: 'field' },
      h('div', { class: 'field-text' },
        h('span', { class: 'field-label' }, 'Punishment'),
        h('p', { class: 'field-hint' }, preset
          ? `Preset #${preset.id}: ${preset.name ?? actionLabel(preset.action)}`
          : 'Choose a preset to see what it does.')),
      h('div', { class: 'field-control' }, picker)),
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Reason or note')),
      h('div', { class: 'field-control' }, reason)),
    presetsState && h('div', { class: 'field field-stacked' }, presetsState),
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'action-row' },
        button(needsApproval ? 'Submit approval request' : 'Execute punishment', {
          kind: 'primary',
          icon: needsApproval ? 'shield-check' : 'gavel',
          disabled: st.punishBusy || !preset || !profile.inGuild,
          onclick: () => executePunish(st, profile),
        }),
        needsApproval && h('p', { class: 'field-hint' }, 'This preset needs a second moderator to approve it before it runs.'),
        !profile.inGuild && h('p', { class: 'field-hint' }, 'This member is no longer in the server.'))),
    st.punishError && h('div', { class: 'field field-stacked' }, alert('error', 'triangle-alert', st.punishError)),
    st.punishNotice && h('div', { class: 'field field-stacked' }, alert('info', 'check', st.punishNotice)));
}

function profileTabs(st, profile) {
  const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Member details' },
    TABS.map(([key, label]) => h('button', {
      type: 'button',
      class: 'tab',
      role: 'tab',
      'aria-selected': String(st.tab === key),
      onclick: () => {
        if (st.tab === key) return;
        st.tab = key;
        paintProfile(st);
      },
    }, label)));

  return group(null, null,
    tabs,
    h('div', { class: 'field field-stacked' }, tabPanel(st, profile)));
}

function tabPanel(st, profile) {
  if (st.tab === 'notes') return notesPanel(st, profile);
  if (st.tab === 'history') return historyPanel(st, profile);
  if (st.tab === 'activity') return activityPanel(st, profile);
  return moderationPanel(st, profile);
}

function moderationPanel(st, profile) {
  const stats = h('dl', { class: 'facts facts-compact', style: { marginBottom: '0' } },
    fact('Active', number(profile.activeCases.length)),
    fact('Expired', number(profile.expiredCases.length)),
    fact('Warnings', number(profile.warnings.length)),
    fact('Warning points', number(profile.warningPoints)));

  const cases = profile.allCases;
  const table = tableBlock(
    [{ label: '#', class: 'num' }, 'Action', 'Reason', 'Moderator', 'When', 'Status', ''],
    cases.map((item) => ({
      class: item.active ? null : 'revoked',
      cells: [
        cell(`#${item.id}`, { class: 'num' }),
        [actionLabel(item.action), item.points > 0 && h('span', { class: 'badge badge-warning', style: { marginLeft: '6px' } }, `${item.points}p`)],
        cell(item.reason || h('span', { class: 'muted' }, 'No reason given'), { class: 'case-reason' }),
        item.moderator ? `@${item.moderator}` : h('span', { class: 'mono muted' }, item.moderatorId || '—'),
        cell(item.createdAt ? ago(item.createdAt) : '—', { class: 'nowrap', title: formatDateTime(item.createdAt) }),
        cell(item.active
          ? h('span', { class: 'badge badge-error' }, item.expiresAt ? `Active · ends ${formatDate(item.expiresAt)}` : 'Active')
          : h('span', { class: 'badge badge-muted' }, 'Expired'), { class: 'nowrap' }),
        cell(item.active && item.action !== 'warn' && button('Revoke', {
          kind: 'ghost',
          small: true,
          icon: 'rotate-ccw',
          disabled: st.revokingCase === item.id,
          onclick: () => revokeCase(st, item),
        }), { class: 'nowrap' }),
      ],
    })),
    'No moderation cases in this server.',
  );

  return panelBlock(
    stats,
    st.caseError && alert('error', 'triangle-alert', st.caseError),
    table,
    h('p', { class: 'field-hint' },
      'Revoking a case lifts the punishment and marks the case as expired. Full case editing lives on the Moderation centre page.'));
}

function notesPanel(st, profile) {
  const draft = h('textarea', {
    class: 'input',
    rows: 3,
    maxlength: 2000,
    placeholder: 'Only people who can open this page can read staff notes.',
    'aria-label': 'New staff note',
    value: st.noteDraft,
    disabled: st.noteBusy,
    oninput: (event) => {
      st.noteDraft = event.target.value;
    },
  });

  const list = profile.notes.length === 0
    ? h('p', { class: 'empty' }, 'No staff notes yet.')
    : h('ul', { style: { display: 'flex', flexDirection: 'column', gap: '10px', margin: '0', padding: '0', listStyle: 'none' } },
      profile.notes.map((note) => h('li', {
        style: { padding: '12px 14px', border: '1px solid var(--line)', background: 'var(--void)' },
      },
      h('div', { class: 'action-row', style: { justifyContent: 'space-between' } },
        h('span', { class: 'mono muted', style: { fontSize: '12px' } },
          `${note.authorName} · ${formatDateTime(note.createdAt)}`),
        button('Delete', {
          kind: 'ghost',
          small: true,
          icon: 'trash-2',
          disabled: st.noteBusy,
          onclick: () => deleteNote(st, profile, note),
        })),
      h('p', { style: { marginTop: '8px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, note.note))));

  return panelBlock(
    h('div', { class: 'field field-stacked' },
      h('div', { class: 'field-text' },
        h('span', { class: 'field-label' }, 'Add an internal note'),
        h('p', { class: 'field-hint' }, 'Notes stay inside the dashboard. Members never see them.')),
      h('div', { class: 'field-control' },
        draft,
        h('div', { class: 'action-row' },
          button(st.noteBusy ? 'Saving…' : 'Add note', {
            kind: 'primary',
            icon: 'plus',
            disabled: st.noteBusy || st.noteDraft.trim().length === 0,
            onclick: () => addNote(st, profile),
          })))),
    st.noteError && alert('error', 'triangle-alert', st.noteError),
    list);
}

function historyPanel(st, profile) {
  const applications = profile.applications ?? [];
  const applicationTable = tableBlock(
    ['Form', 'Status', 'Submitted', 'Reviewed'],
    applications.map((item) => [
      item.formName || h('span', { class: 'muted' }, `Form #${item.formId ?? '—'}`),
      statusBadge(item.status),
      cell(item.createdAt ? ago(item.createdAt) : '—', { class: 'nowrap', title: formatDateTime(item.createdAt) }),
      cell(item.reviewedAt ? formatDateTime(item.reviewedAt) : h('span', { class: 'muted' }, '—'), { class: 'nowrap' }),
    ]),
    'No application submissions from this member.',
  );

  const open = profile.tickets?.open ?? [];
  const closed = profile.tickets?.closed ?? [];

  const openTable = tableBlock(
    ['Channel', 'Category', 'Opened', 'Claimed by'],
    open.map((ticket) => [
      cell(ticket.channelId, { class: 'mono' }),
      ticket.categoryName || h('span', { class: 'muted' }, '—'),
      cell(ticket.createdAt ? ago(ticket.createdAt) : '—', { class: 'nowrap', title: formatDateTime(ticket.createdAt) }),
      ticket.claimedBy
        ? h('span', { class: 'mono' }, ticket.claimedBy)
        : h('span', { class: 'muted' }, 'Unclaimed'),
    ]),
    'No open tickets.',
  );

  const closedTable = tableBlock(
    ['Channel', 'Closed', 'Closed by', { label: 'Messages', class: 'num' }, 'Rating'],
    closed.map((ticket) => [
      cell(`#${ticket.channelName || ticket.channelId}`, { class: 'mono' }),
      cell(ticket.closedAt ? ago(ticket.closedAt) : '—', { class: 'nowrap', title: formatDateTime(ticket.closedAt) }),
      ticket.closedByName || h('span', { class: 'muted' }, '—'),
      cell(number(ticket.messageCount ?? 0), { class: 'num' }),
      cell(ticket.rating
        ? h('span', { class: 'badge badge-warning' }, `${number(ticket.rating)}/5`)
        : h('span', { class: 'muted' }, '—'), { class: 'nowrap' }),
    ]),
    'No closed ticket transcripts.',
  );

  return panelBlock(
    h('h3', { class: 'pixel', style: { fontSize: '14px' } }, 'Applications'),
    applicationTable,
    h('h3', { class: 'pixel', style: { fontSize: '14px' } }, 'Open tickets'),
    openTable,
    h('h3', { class: 'pixel', style: { fontSize: '14px' } }, 'Closed tickets'),
    closedTable,
    h('div', { class: 'action-row' },
      h('a', { class: 'btn btn-ghost btn-small', href: st.ctx.href('tickets') },
        icon('ticket'), h('span', null, 'Open the Tickets page'))));
}

function activityPanel(st, profile) {
  const activity = profile.activity ?? {};
  const progress = activity.levelProgress ?? { current: 0, needed: 0 };
  const breakdown = activity.inviteBreakdown ?? { real: 0, fake: 0, left: 0 };
  const requests = profile.pendingRequests ?? [];

  const stats = h('dl', { class: 'facts facts-compact', style: { marginBottom: '0' } },
    fact('XP', number(activity.xp ?? 0)),
    fact('Level', number(activity.level ?? 0)),
    fact('Voice time', `${number(activity.voiceMinutes ?? 0)} min`),
    fact('Invites', number(activity.invites ?? 0)));

  const requestTable = tableBlock(
    ['Action', 'Reason', 'Requested by', 'When', 'Status'],
    requests.map((request) => [
      [actionLabel(request.action ?? 'punishment'), request.presetId && h('span', { class: 'muted mono', style: { marginLeft: '6px', fontSize: '12px' } }, `#${request.presetId}`)],
      request.reason || h('span', { class: 'muted' }, 'No reason given'),
      request.requestedByName || h('span', { class: 'mono muted' }, request.requestedBy || '—'),
      cell(request.createdAt ? ago(request.createdAt) : '—', { class: 'nowrap', title: formatDateTime(request.createdAt) }),
      statusBadge(request.status),
    ]),
    'No pending punishment requests for this member.',
  );

  return panelBlock(
    stats,
    h('p', { class: 'field-hint' },
      `${number(progress.current)} / ${number(progress.needed)} XP towards level ${number((activity.level ?? 0) + 1)}.`,
      h('br'),
      `Invites: ${number(breakdown.real)} real, ${number(breakdown.fake)} fake, ${number(breakdown.left)} left.`),
    h('h3', { class: 'pixel', style: { fontSize: '14px' } }, 'Pending approval requests'),
    requestTable);
}

function paintProfile(st) {
  const host = st.profileHost;
  if (!host) return;

  if (st.profileLoading && !st.profile) {
    host.replaceChildren(h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Loading the member profile…'));
    return;
  }

  if (st.profileError && !st.profile) {
    host.replaceChildren(
      alert('error', 'triangle-alert', st.profileError),
      h('div', { class: 'action-row', style: { marginTop: '12px' } },
        button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => loadProfile(st, st.openId) })));
    return;
  }

  const profile = st.profile;
  if (!profile) {
    host.replaceChildren(h('p', { class: 'empty' }, 'Pick a member from the directory.'));
    return;
  }

  host.replaceChildren(...[
    st.profileError && alert('error', 'triangle-alert', st.profileError),
    profileHeader(st, profile),
    profileRoles(st, profile),
    profilePunish(st, profile),
    profileTabs(st, profile),
  ].filter(Boolean));
}

// ---- Data loading ---------------------------------------------------------------------------

async function loadProfile(st, id, { quiet = false } = {}) {
  if (!id) return;
  const seq = ++st.profileSeq;
  if (!quiet) {
    st.profileLoading = true;
    st.profileError = null;
  }
  paintProfile(st);

  try {
    const result = await st.ctx.fetch(`/members/${encodeURIComponent(id)}`);
    if (seq !== st.profileSeq || st.openId !== id) return;
    st.profile = result?.profile ?? null;
    st.profileError = st.profile ? null : 'That member could not be loaded.';
  } catch (error) {
    if (seq !== st.profileSeq) return;
    st.profileError = error.message;
  } finally {
    if (seq === st.profileSeq) {
      st.profileLoading = false;
      paintProfile(st);
    }
  }
}

async function loadPresets(st) {
  st.presetsLoading = true;
  st.presetsError = null;
  paintProfile(st);
  try {
    const result = await st.ctx.fetch('/punishments/presets');
    st.presets = Array.isArray(result?.presets) ? result.presets : [];
  } catch (error) {
    st.presets = [];
    st.presetsError = error.message;
  } finally {
    st.presetsLoading = false;
    paintProfile(st);
  }
}

// ---- Actions --------------------------------------------------------------------------------

function openMember(st, id) {
  st.openId = id;
  st.profile = null;
  st.profileError = null;
  st.profileLoading = true;
  st.profileSeq += 1;
  st.tab = 'moderation';
  st.noteDraft = '';
  st.noteError = null;
  st.roleError = null;
  st.roleNotice = null;
  st.punishReason = '';
  st.punishPresetId = '';
  st.punishError = null;
  st.punishNotice = null;
  st.caseError = null;
  st.revokingCase = null;
  draw(st);
  loadProfile(st, id);
  st.host?.closest('.main')?.scrollTo?.({ top: 0, behavior: 'smooth' });
}

function closeProfile(st) {
  st.profileSeq += 1;
  st.openId = null;
  st.profile = null;
  st.profileError = null;
  st.profileLoading = false;
  draw(st);
  st.host?.closest('.main')?.scrollTo?.({ top: 0, behavior: 'smooth' });
}

async function saveRoles(st, roleIds) {
  if (st.roleBusy || !st.openId) return;
  st.roleBusy = true;
  st.roleError = null;
  st.roleNotice = null;
  paintProfile(st);
  try {
    await st.ctx.post(`/members/${encodeURIComponent(st.openId)}/roles`, { roles: roleIds });
    st.roleNotice = 'Roles saved.';
    await loadProfile(st, st.openId, { quiet: true });
  } catch (error) {
    st.roleError = error.message;
  } finally {
    st.roleBusy = false;
    paintProfile(st);
  }
}

async function executePunish(st, profile) {
  if (st.punishBusy || !st.punishPresetId) return;
  st.punishBusy = true;
  st.punishError = null;
  st.punishNotice = null;
  paintProfile(st);
  try {
    const result = await st.ctx.post(`/members/${encodeURIComponent(profile.id)}/punish`, {
      presetId: String(st.punishPresetId),
      reason: st.punishReason.trim(),
    });
    const pending = Boolean(result?.approval || result?.request)
      || result?.status === 'pending'
      || result?.pending === true;
    st.punishNotice = pending
      ? 'Approval request sent. Another moderator has to accept it before it runs.'
      : 'Punishment applied.';
    st.punishReason = '';
    st.punishPresetId = '';
    await loadProfile(st, profile.id, { quiet: true });
  } catch (error) {
    st.punishError = error.message;
  } finally {
    st.punishBusy = false;
    paintProfile(st);
  }
}

async function addNote(st, profile) {
  const text = st.noteDraft.trim();
  if (!text || st.noteBusy) return;
  st.noteBusy = true;
  st.noteError = null;
  paintProfile(st);
  try {
    await st.ctx.post(`/members/${encodeURIComponent(profile.id)}/notes`, { text });
    st.noteDraft = '';
    st.ctx.toast('Staff note added.', 'success');
    await loadProfile(st, profile.id, { quiet: true });
  } catch (error) {
    st.noteError = error.message;
  } finally {
    st.noteBusy = false;
    paintProfile(st);
  }
}

async function deleteNote(st, profile, note) {
  if (st.noteBusy) return;
  if (!confirm(`Delete this note by ${note.authorName}? This cannot be undone.`)) return;
  st.noteBusy = true;
  st.noteError = null;
  paintProfile(st);
  try {
    await st.ctx.del(`/members/${encodeURIComponent(profile.id)}/notes/${encodeURIComponent(note.id)}`);
    st.ctx.toast('Staff note deleted.', 'success');
    await loadProfile(st, profile.id, { quiet: true });
  } catch (error) {
    st.noteError = error.message;
  } finally {
    st.noteBusy = false;
    paintProfile(st);
  }
}

async function revokeCase(st, item) {
  if (st.revokingCase) return;
  if (!confirm(`Revoke case #${item.id}? The punishment is lifted and the case is marked as expired.`)) return;
  st.revokingCase = item.id;
  st.caseError = null;
  paintProfile(st);
  try {
    await st.ctx.post(`/modcenter/cases/${encodeURIComponent(item.id)}/revoke`, {
      reason: 'Revoked from the members page',
    });
    st.ctx.toast(`Case #${item.id} revoked.`, 'success');
    await loadProfile(st, st.openId, { quiet: true });
  } catch (error) {
    st.caseError = error.message;
  } finally {
    st.revokingCase = null;
    paintProfile(st);
  }
}

// ---- Page -----------------------------------------------------------------------------------

function draw(st) {
  if (!st.host) return;
  st.listHost = null;
  st.pagerHost = null;
  st.profileHost = null;
  st.host.replaceChildren(st.openId ? profileView(st) : directoryView(st));
}

export const membersPage = {
  key: 'members',
  module: null,
  label: 'Members',
  icon: 'users',
  group: 'Safety',
  intro: 'Search the server directory, open a member\'s full file, manage their roles, apply a punishment preset, and keep internal notes.',

  render(ctx) {
    const st = getState(ctx);
    st.ctx = ctx;
    const host = h('div', { class: 'members-page' });
    st.host = host;

    draw(st);
    if (!st.loaded && !st.loading && !st.error) loadMembers(st, { reset: true });
    if (st.presets === null && !st.presetsLoading && !st.presetsError) loadPresets(st);
    if (st.openId && !st.profile && !st.profileLoading && !st.profileError) loadProfile(st, st.openId);

    return host;
  },
};
