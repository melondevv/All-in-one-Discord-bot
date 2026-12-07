// Embed Studio: the scanner. Finds existing embeds in the server and lets you edit, duplicate,
// export or template each one. CSP-strict: all DOM through h(), dynamic styles through CSSOM.
import { ago, alert, button, channelOptions, clone, dcEmpty, h, icon, number } from '/ui.js';
import { copyText, normalizePayload, optionNodes, payloadTitle, renderMultiEmbedPreview } from './embeds-yaml-ui.js';

const LIMITS = [25, 50, 100];
const MAX_TOTAL = 500;
const AUTHOR_TYPES = [
  ['all', 'All authors'],
  ['bot', 'Bots'],
  ['webhook', 'Webhooks'],
  ['user', 'Users'],
];
const SORTS = [
  ['newest', 'Newest first'],
  ['oldest', 'Oldest first'],
  ['channel', 'Channel'],
  ['embeds', 'Most embeds'],
];

const toTime = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ''));
  return Number.isNaN(parsed) ? 0 : parsed;
};

const plural = (n, word) => `${number(n)} ${word}${n === 1 ? '' : 's'}`;

function defaultState(st) {
  st.scanLoaded ??= false;
  st.scanLoading ??= false;
  st.scanError ??= null;
  st.scan ??= null;
  st.scanChannels ??= [];
  st.scanLimit ??= 50;
  st.scanQuery ??= '';
  st.scanChannel ??= '';
  st.scanAuthor ??= 'all';
  st.scanEditableOnly ??= false;
  st.scanSort ??= 'newest';
  return st;
}

function normalizeAuthor(item) {
  const author = item.author && typeof item.author === 'object' ? item.author : {};
  const webhookId = String(item.webhookId ?? author.webhookId ?? '');
  const isBot = Boolean(item.bot ?? author.bot ?? author.isBot);
  const type = String(item.authorType ?? author.type ?? '').toLowerCase();
  const kind = webhookId || type === 'webhook' ? 'webhook' : type === 'bot' || isBot ? 'bot' : 'user';
  return {
    id: String(item.authorId ?? author.id ?? ''),
    name: String(item.authorName ?? author.name ?? author.username ?? 'Unknown author'),
    avatar: String(item.authorAvatar ?? author.avatar ?? author.avatarUrl ?? ''),
    kind,
    webhookId,
  };
}

export function normalizeScannedMessage(item) {
  const raw = item && typeof item === 'object' ? item : {};
  const channelId = String(raw.channelId ?? raw.channel?.id ?? '');
  const messageId = String(raw.messageId ?? raw.id ?? '');
  const payloadSource = raw.payload && typeof raw.payload === 'object'
    ? raw.payload
    : { content: raw.content, embeds: raw.embeds, embed: raw.embed, components: raw.components, buttons: raw.buttons };
  const payload = normalizePayload(payloadSource);
  const author = normalizeAuthor(raw);
  const createdAt = toTime(raw.createdAt ?? raw.sentAt ?? raw.timestamp);
  return {
    key: `${channelId}:${messageId}`,
    channelId,
    messageId,
    author,
    createdAt,
    editedAt: toTime(raw.editedAt),
    editable: Boolean(raw.editable),
    payload,
    embedCount: payload.embeds.filter((e) => e.title.trim() || e.description.trim() || e.fields.length > 0 || e.image.trim() || e.thumbnail.trim()).length,
  };
}

export function normalizeScan(raw) {
  const scan = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(scan.messages) ? scan.messages : Array.isArray(scan.items) ? scan.items : [];
  return {
    channelsScanned: Number(scan.channelsScanned ?? scan.channels ?? 0),
    skipped: Number(scan.skipped ?? scan.skippedChannels ?? 0),
    scannedAt: toTime(scan.scannedAt ?? scan.at ?? Date.now()),
    messages: list.map(normalizeScannedMessage).filter((item) => item.messageId && item.channelId),
  };
}

const scanEmbedTotal = (scan) => (scan?.messages ?? []).reduce((sum, item) => sum + item.embedCount, 0);

function visibleItems(scan, st) {
  if (!scan) return [];
  const query = st.scanQuery.trim().toLowerCase();
  const items = scan.messages.filter((item) => {
    if (st.scanChannel && item.channelId !== st.scanChannel) return false;
    if (st.scanAuthor !== 'all' && item.author.kind !== st.scanAuthor) return false;
    if (st.scanEditableOnly && !item.editable) return false;
    if (!query) return true;
    const haystack = [
      item.messageId,
      item.author.name,
      item.payload.content,
      ...item.payload.embeds.map((e) => `${e.title} ${e.description}`),
      ...item.payload.embeds.flatMap((e) => e.fields.map((f) => `${f.name} ${f.value}`)),
    ].join(' ').toLowerCase();
    return haystack.includes(query);
  });
  const sorted = [...items];
  if (st.scanSort === 'oldest') sorted.sort((a, b) => a.createdAt - b.createdAt);
  else if (st.scanSort === 'channel') sorted.sort((a, b) => a.channelId.localeCompare(b.channelId) || b.createdAt - a.createdAt);
  else if (st.scanSort === 'embeds') sorted.sort((a, b) => b.embedCount - a.embedCount || b.createdAt - a.createdAt);
  else sorted.sort((a, b) => b.createdAt - a.createdAt);
  return sorted;
}

function skeleton() {
  const bar = (cls) => h('span', { class: `skel ${cls}` });
  return h('div', { class: 'page-skeleton', 'aria-busy': 'true' },
    h('p', { class: 'visually-hidden', role: 'status' }, 'Scanning channels…'),
    h('div', { class: 'skel-stage', 'aria-hidden': 'true' },
      bar('skel-title'),
      ...Array.from({ length: 3 }, () => h('div', { class: 'skel-dc' },
        h('div', { class: 'skel-msg' }, bar('skel-avatar'), h('div', { class: 'skel-lines' }, bar('skel-line'), bar('skel-line skel-short')))))));
}

function badge(kind) {
  if (kind === 'bot') return h('span', { class: 'badge badge-info' }, 'Bot');
  if (kind === 'webhook') return h('span', { class: 'badge badge-warning' }, 'Webhook');
  return h('span', { class: 'badge badge-muted' }, 'User');
}

function summaryBar(ctx, st) {
  const scan = st.scan;
  const items = plural(scan.messages.length, 'message');
  return h('div', { class: 'scan-summary', style: { display: 'flex', flexWrap: 'wrap', gap: '8px 20px', alignItems: 'center', padding: '12px 16px', border: '1px solid var(--line)', background: 'var(--panel)', fontSize: '13px' } },
    h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', color: 'var(--rind-pale)' } }, icon('check', 'icon icon-xs'), h('strong', null, 'Scan complete')),
    h('span', { class: 'muted' }, `${number(scan.channelsScanned)} channels scanned`),
    h('span', { class: 'muted' }, `${plural(scan.skipped, 'channel')} skipped`),
    h('span', { class: 'muted' }, `${plural(scanEmbedTotal(scan), 'embed')} in ${items}`),
    h('span', { class: 'muted', title: new Date(scan.scannedAt).toLocaleString() }, ago(scan.scannedAt)));
}

function channelFilter(ctx, scan, st, set) {
  const known = new Set(scan.messages.map((item) => item.channelId));
  const names = [...known].map((id) => ({ value: id, label: `#${ctx.channel(id) ?? 'deleted-channel'}` }));
  names.sort((a, b) => a.label.localeCompare(b.label));
  const select = h('select', { class: 'select', id: 'scan-channel-filter', 'aria-label': 'Filter by channel', style: { width: 'auto', minWidth: '140px' }, onchange: (e) => set(e.target.value) },
    h('option', { value: '' }, 'All channels'),
    names.map((o) => h('option', { value: o.value }, o.label)));
  select.value = st.scanChannel;
  return select;
}

function scanCard(ctx, item, st, actions) {
  const channelName = ctx.channel(item.channelId) ?? 'deleted-channel';
  const created = item.createdAt ? new Date(item.createdAt) : null;
  const identity = {
    name: item.author.name,
    avatar: item.author.avatar || ctx.bot.avatar,
    bot: item.author.kind === 'bot',
  };
  const jump = `https://discord.com/channels/${ctx.data.guild.id}/${item.channelId}/${item.messageId}`;
  const copyId = async () => {
    const ok = await copyText(item.messageId);
    ctx.toast(ok ? 'Message ID copied.' : "Couldn't copy the ID.", ok ? 'success' : 'error');
  };

  return h('article', { class: 'scan-card', style: { display: 'grid', gap: '12px', padding: '16px', border: '1px solid var(--line)', background: 'var(--panel)' } },
    h('header', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 12px' } },
      h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--glow)', fontSize: '13px', fontWeight: '500' } },
        icon('hash', 'icon icon-xs'), channelName),
      h('code', { class: 'mono muted', style: { fontSize: '11px' } }, item.messageId),
      button(null, { kind: 'ghost', icon: 'copy', small: true, aria: 'Copy message ID', title: 'Copy message ID', onclick: copyId }),
      h('span', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '8px' } },
        created
          ? h('span', { class: 'muted', style: { fontSize: '12px' }, title: created.toLocaleString() }, ago(item.createdAt))
          : h('span', { class: 'muted', style: { fontSize: '12px' } }, 'Unknown date'),
        h('a', { class: 'btn btn-ghost btn-small', href: jump, target: '_blank', rel: 'noopener' }, icon('external-link', 'icon icon-xs'), h('span', null, 'Jump'))),
    ),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 12px', fontSize: '13px' } },
      h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } },
        h('img', { src: identity.avatar, alt: '', style: { width: '24px', height: '24px', borderRadius: '50%' } }),
        h('strong', { style: { fontWeight: '600' } }, item.author.name)),
      badge(item.author.kind),
      item.editable && h('span', { class: 'badge badge-success' }, 'Editable'),
      item.editedAt > 0 && h('span', { class: 'muted' }, `edited ${ago(item.editedAt)}`),
      h('span', { class: 'muted' }, plural(item.embedCount, 'embed'))),
    renderMultiEmbedPreview(ctx, item.payload, {
      channelId: item.channelId,
      identity,
      emptyText: 'This message has content the scanner did not keep.',
    }),
    h('div', { class: 'action-row' },
      button('Edit in place', {
        kind: 'primary',
        icon: 'pencil',
        small: true,
        disabled: !item.editable,
        title: item.editable ? 'Load this message and update it in Discord' : 'Melon can only edit its own messages and webhooks it created',
        onclick: () => actions.editScannedMessage(item),
      }),
      button('Duplicate', { kind: 'secondary', icon: 'copy', small: true, onclick: () => actions.loadIntoEditor(clone(item.payload)) }),
      button('Export YAML', {
        kind: 'ghost',
        icon: 'download',
        small: true,
        onclick: () => actions.exportYaml(item.payload, `${payloadTitle(item.payload)}.yaml`),
      }),
      button('Save as template', {
        kind: 'ghost',
        icon: 'file-text',
        small: true,
        onclick: () => actions.saveAsTemplate(clone(item.payload), payloadTitle(item.payload)),
      })));
}

export function renderScannerTab(ctx, st, { loadIntoEditor, editScannedMessage, exportYaml, saveAsTemplate } = {}) {
  defaultState(st);

  const actions = {
    loadIntoEditor: (payload) => loadIntoEditor?.(payload),
    editScannedMessage: (item) => editScannedMessage?.(item),
    exportYaml: (payload, name) => exportYaml?.(payload, name),
    saveAsTemplate: (payload, name) => saveAsTemplate?.(payload, name),
  };

  async function loadCached() {
    if (st.scanLoading || st.scanLoaded) return;
    st.scanLoading = true;
    st.scanError = null;
    ctx.refresh();
    try {
      const res = await ctx.fetch('/embeds/scan');
      if (res?.cached) {
        st.scan = normalizeScan(res.cached);
        st.scanLoaded = true;
      }
    } catch (error) {
      st.scanError = error.message;
    } finally {
      st.scanLoading = false;
      ctx.refresh();
    }
  }

  async function runScan() {
    st.scanLoading = true;
    st.scanError = null;
    ctx.refresh();
    try {
      const res = await ctx.post('/embeds/scan', {
        channelIds: st.scanChannels,
        limitPerChannel: st.scanLimit,
        maxTotal: MAX_TOTAL,
      });
      st.scan = normalizeScan(res?.scan ?? res);
      st.scanLoaded = true;
      if (st.scan.messages.length === 0) {
        ctx.toast('No messages with embeds were found. Try more channels or more messages per channel.', 'info');
      } else {
        ctx.toast(`Found ${plural(scanEmbedTotal(st.scan), 'embed')} in ${plural(st.scan.messages.length, 'message')}.`, 'success');
      }
    } catch (error) {
      st.scanError = error.message;
      ctx.toast(error.message, 'error');
    } finally {
      st.scanLoading = false;
      ctx.refresh();
    }
  }

  if (!st.scanLoaded && !st.scanLoading && !st.scanError) loadCached();

  // ---- Scan controls ----
  const channelSelect = h('select', {
    class: 'select',
    id: 'scan-channel-pick',
    'aria-label': 'Add a channel to scan',
    onchange: (e) => {
      const id = e.target.value;
      e.target.value = '';
      if (!id || st.scanChannels.includes(id)) return;
      st.scanChannels.push(id);
      ctx.refresh({ focus: 'scan-channel-pick' });
    },
  },
  h('option', { value: '' }, 'Add a channel…'),
  optionNodes(channelOptions(ctx.data)));

  const chips = h('ul', { class: 'chips', 'aria-label': 'Channels to scan' }, st.scanChannels.map((id) => {
    const name = `#${ctx.channel(id) ?? 'deleted-channel'}`;
    return h('li', { class: 'chip' },
      h('span', null, name),
      h('button', {
        type: 'button',
        class: 'chip-x',
        'aria-label': `Remove ${name}`,
        onclick: () => {
          st.scanChannels = st.scanChannels.filter((value) => value !== id);
          ctx.refresh({ focus: 'scan-channel-pick' });
        },
      }, icon('x', 'icon icon-xs')));
  }));

  const limitSelect = h('select', {
    class: 'select',
    id: 'scan-limit',
    'aria-label': 'Messages per channel',
    onchange: (e) => {
      st.scanLimit = Number(e.target.value);
    },
  }, LIMITS.map((n) => h('option', { value: String(n) }, `${number(n)} messages per channel`)));
  limitSelect.value = String(st.scanLimit);

  const controls = h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Scan your server'),
      h('p', { class: 'group-intro' }, `Look through recent messages and collect the embeds already posted here. Up to ${number(MAX_TOTAL)} messages per scan.`)),
    h('div', { class: 'group-body' },
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Channels'), h('p', { class: 'field-hint' }, 'Leave this empty to scan every channel Melon can read.')),
        h('div', { class: 'field-control' },
          st.scanChannels.length > 0 && chips,
          channelSelect)),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'scan-limit' }, 'Messages per channel')),
        h('div', { class: 'field-control' }, limitSelect)),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row' },
          button(st.scanLoading ? 'Scanning…' : 'Scan server', {
            kind: 'primary',
            icon: st.scanLoading ? 'loader-circle' : 'search',
            disabled: st.scanLoading,
            onclick: runScan,
          }),
          st.scanChannels.length > 0 && button('All accessible channels', {
            kind: 'ghost',
            icon: 'users',
            small: true,
            disabled: st.scanLoading,
            onclick: () => {
              st.scanChannels = [];
              ctx.refresh();
            },
          })))));

  if (st.scanError) {
    return h('div', { style: { display: 'grid', gap: '16px' } },
      controls,
      alert('error', 'triangle-alert', st.scanError, ' ', button('Try again', { kind: 'ghost', small: true, onclick: runScan })));
  }

  if (st.scanLoading && !st.scan) {
    return h('div', { style: { display: 'grid', gap: '16px' } }, controls, skeleton());
  }

  if (!st.scan) {
    return h('div', { style: { display: 'grid', gap: '16px' } },
      controls,
      h('div', { class: 'group' }, h('div', { class: 'group-body' }, h('div', { class: 'field field-stacked' },
        dcEmpty('search', 'Nothing scanned yet. Pick channels and scan to find the embeds already in your server.')))));
  }

  const items = visibleItems(st.scan, st);
  const filterBar = h('div', { class: 'scan-filters', style: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', padding: '12px 16px', border: '1px solid var(--line)', background: 'var(--panel)' } },
    h('input', {
      class: 'input',
      type: 'search',
      id: 'scan-search',
      placeholder: 'Search text, author or message ID',
      'aria-label': 'Search scanned messages',
      value: st.scanQuery,
      style: { flex: '1 1 220px', minWidth: '0' },
      oninput: (e) => {
        st.scanQuery = e.target.value;
        repaintList();
      },
    }),
    channelFilter(ctx, st.scan, st, (value) => {
      st.scanChannel = value;
      repaintList();
    }),
    (() => {
      const select = h('select', { class: 'select', id: 'scan-author', 'aria-label': 'Filter by author type', style: { width: 'auto', minWidth: '140px' }, onchange: (e) => { st.scanAuthor = e.target.value; repaintList(); } },
        AUTHOR_TYPES.map(([value, text]) => h('option', { value }, text)));
      select.value = st.scanAuthor;
      return select;
    })(),
    (() => {
      const select = h('select', { class: 'select', id: 'scan-sort', 'aria-label': 'Sort scanned messages', style: { width: 'auto', minWidth: '140px' }, onchange: (e) => { st.scanSort = e.target.value; repaintList(); } },
        SORTS.map(([value, text]) => h('option', { value }, text)));
      select.value = st.scanSort;
      return select;
    })(),
    h('label', { class: 'embed-inline-toggle', style: { whiteSpace: 'nowrap' } },
      h('input', {
        type: 'checkbox',
        role: 'switch',
        class: 'switch',
        checked: st.scanEditableOnly,
        'aria-label': 'Show editable messages only',
        onchange: (e) => {
          st.scanEditableOnly = e.target.checked;
          repaintList();
        },
      }),
      h('span', null, 'Editable only')));

  const list = h('div', { class: 'scan-list', style: { display: 'grid', gap: '16px' } });

  function repaintList() {
    const shown = visibleItems(st.scan, st);
    const cards = shown.map((item) => scanCard(ctx, item, st, actions));
    if (cards.length === 0) {
      list.replaceChildren(h('div', { class: 'group' }, h('div', { class: 'group-body' }, h('div', { class: 'field field-stacked' },
        dcEmpty('search', 'No scanned messages match these filters.')))));
      return;
    }
    list.replaceChildren(
      h('p', { class: 'muted', style: { fontSize: '13px' } }, `${plural(shown.length, 'message')} shown of ${number(st.scan.messages.length)}`),
      ...cards,
    );
  }
  repaintList();

  return h('div', { style: { display: 'grid', gap: '16px' } },
    controls,
    summaryBar(ctx, st),
    filterBar,
    list);
}
