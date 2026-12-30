// Bulk channel/category renamer: ChatGPT prompt, paste plan, per-channel preview, apply and undo.
// Strict CSP: plain ES module importing only from /ui.js; DOM via h(), styles via CSSOM only.
import { alert, button, group, h, icon, number } from '/ui.js';

const KIND_ICON = {
  category: 'layout-dashboard',
  text: 'hash',
  announcement: 'megaphone',
  forum: 'messages-square',
  voice: 'volume-2',
  stage: 'volume-2',
};

const KIND_LABEL = {
  category: 'Category',
  text: 'Text',
  announcement: 'Announcement',
  forum: 'Forum',
  voice: 'Voice',
  stage: 'Stage',
};

function buildPromptText(guildName, channels) {
  const lines = [
    `Help me theme my Discord server "${guildName}" so every category and channel follows one clean, consistent style.`,
    'Rename every item below. Keep each channel recognizable so members still know what it is for.',
    'Rules:',
    '- Keep every name between 1 and 100 characters, on a single line.',
    '- Keep the server family-friendly.',
    '- You may use matching emoji, prefixes and separators like "・" or "┃" to create one cohesive theme.',
    '- Do not use @everyone or @here.',
    '',
    'Put your final answer in ONE plain copyable markdown code block and nothing else outside it.',
    'Inside the code block, return ONLY one line per item in this exact format, with no explanations, numbering, bullets, slashes or extra lines:',
    '<channelId> | <new name>',
    '',
    'Items:',
    ...channels.map((c) => `${c.id} | ${KIND_LABEL[c.kind] ?? c.kind}${c.parentName ? ` in ${c.parentName}` : ''} | ${c.name}`),
  ];
  return `${lines.join('\n')}\n`;
}

function cleanName(value) {
  let name = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s{2,}/g, ' ');
  name = name.replace(/@(?:everyone|here)\b/gi, '').trim().replace(/^#\s*/, '');
  return name;
}

function checkName(value) {
  const name = cleanName(value);
  if (!name) return { ok: false, name, error: 'Name cannot be empty.' };
  if (name.length > 100) return { ok: false, name, error: 'Name must be 100 characters or fewer.' };
  return { ok: true, name, error: null };
}

function parsePaste(text) {
  const errors = [];
  const plan = {};
  let raw = String(text ?? '').trim();
  if (!raw) return { plan, errors: ['Paste some names first.'], count: 0 };
  raw = raw.replace(/^```[a-z0-9_-]*\s*$/gim, '').replace(/^```\s*$/gm, '').trim();
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const data = JSON.parse(raw);
      const entries = Array.isArray(data)
        ? data.filter((item) => item && typeof item === 'object').map((item) => ({ id: item.id ?? item.channelId ?? item.channel_id, name: item.name ?? item.newName ?? item.new_name ?? item.value }))
        : Object.entries(data).map(([id, val]) => ({ id, name: typeof val === 'object' && val ? (val.name ?? val.newName ?? '') : val }));
      for (const entry of entries) {
        const id = String(entry.id ?? '').trim();
        if (!/^\d{17,20}$/.test(id)) { errors.push(`Invalid channel ID "${id || '(empty)'}".`); continue; }
        const check = checkName(entry.name);
        if (!check.ok) { errors.push(`${id}: ${check.error}`); continue; }
        plan[id] = check.name;
      }
    } catch (error) {
      errors.push(`That JSON is not valid: ${error.message}`);
    }
    return { plan, errors, count: Object.keys(plan).length };
  }
  for (const lineRaw of raw.split(/\r?\n/)) {
    const line = lineRaw.trim().replace(/^[-*•]\s+/, '');
    if (!line) continue;
    const match = /^\/?[`"']?(\d{17,20})[`"']?\s*(?:\||=>|->|—|–|:|=|\t|,)\s*(.+)$/.exec(line);
    if (!match) continue;
    const check = checkName(match[2].trim().replace(/^`+|`+$/g, '').trim());
    if (!check.ok) { errors.push(`${match[1]}: ${check.error}`); continue; }
    plan[match[1]] = check.name;
  }
  if (!Object.keys(plan).length && !errors.length) errors.push('No lines matched the format: <channelId> | <new name>.');
  return { plan, errors, count: Object.keys(plan).length };
}

export const renamerPage = {
  key: 'renamer',
  module: null,
  label: 'Bulk Rename',
  icon: 'pencil',
  group: 'Server',
  intro: 'Rename every channel and category in one go. Exclude any categories or channels you want untouched, copy the ready-made prompt into ChatGPT (or any AI), paste its answer back, preview the changes, then apply them together. Rollback/undo is available after applying.',

  render(ctx) {
    const st = (ctx.ui.renamer ??= {
      loaded: false,
      loading: false,
      error: null,
      channels: [],
      prompt: '',
      botCanRename: true,
      canRename: true,
      history: [],
      plan: {},
      paste: '',
      errors: [],
      lastResult: null,
      applying: false,
      excludeCategoryIds: [],
      excludeChannelIds: [],
      excludeRestored: false,
    });
    const guildId = ctx.data.guild.id;
    const excludeKey = `melon.renamer.excludes.${guildId}`;
    if (!st.excludeRestored) {
      st.excludeRestored = true;
      try {
        const saved = JSON.parse(localStorage.getItem(excludeKey) || 'null');
        if (saved && typeof saved === 'object') {
          st.excludeCategoryIds = Array.isArray(saved.categories) ? saved.categories.filter((id) => typeof id === 'string') : [];
          st.excludeChannelIds = Array.isArray(saved.channels) ? saved.channels.filter((id) => typeof id === 'string') : [];
        }
      } catch {
        // ignore malformed local storage
      }
    }
    const persistExclusions = () => {
      try {
        localStorage.setItem(excludeKey, JSON.stringify({ categories: st.excludeCategoryIds, channels: st.excludeChannelIds }));
      } catch {
        // storage may be unavailable in private contexts
      }
    };

    const load = async (reset = false) => {
      if (st.loading) return;
      st.loading = true;
      try {
        const res = await ctx.fetch('/renamer');
        st.channels = Array.isArray(res?.channels) ? res.channels : [];
        st.prompt = res?.prompt ?? '';
        st.botCanRename = Boolean(res?.botCanRename);
        st.canRename = Boolean(res?.canRename);
        st.history = Array.isArray(res?.history) ? res.history : [];
        if (reset) st.plan = Object.fromEntries(st.channels.map((c) => [c.id, c.name]));
        else for (const channel of st.channels) if (!(channel.id in st.plan)) st.plan[channel.id] = channel.name;
        for (const id of Object.keys(st.plan)) if (!st.channels.some((c) => c.id === id)) delete st.plan[id];
        st.loaded = true;
        st.error = null;
      } catch (error) {
        st.error = error.message;
      } finally {
        st.loading = false;
        ctx.refresh();
      }
    };

    if (!st.loaded && !st.loading) load(false);
    if (!st.loaded && st.loading) {
      return h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), 'Loading channels…');
    }
    if (st.error && !st.loaded) {
      return h('div', { class: 'page-body' },
        alert('error', 'triangle-alert', st.error),
        h('div', { class: 'action-row' }, button('Try again', { kind: 'secondary', icon: 'refresh-cw', onclick: () => load(false) })));
    }

    const isIgnored = (channel) => (
      channel.kind === 'category'
        ? (st.excludeCategoryIds ?? []).includes(channel.id)
        : (st.excludeChannelIds ?? []).includes(channel.id)
          || Boolean(channel.parentId && (st.excludeCategoryIds ?? []).includes(channel.parentId))
    );
    const includedChannels = st.channels.filter((channel) => !isIgnored(channel));
    const ignoredCount = st.channels.length - includedChannels.length;
    const currentPrompt = buildPromptText(ctx.data.guild.name, includedChannels);

    const resultBox = h('div');
    if (st.lastResult) {
      const r = st.lastResult;
      const failedDetails = (r.results ?? []).filter((x) => x.ok === false).slice(0, 8).map((x) => `• ${x.id}: ${x.error}`);
      const doneWord = r.action === 'undo' ? 'Restored' : 'Renamed';
      const skipWord = r.action === 'undo' ? 'skipped' : 'unchanged';
      resultBox.replaceChildren(alert(r.failed ? 'warn' : 'success', r.failed ? 'triangle-alert' : 'check',
        h('p', null, `${doneWord} **${number(r.applied ?? 0)}** channel${r.applied === 1 ? '' : 's'}${r.skipped ? ` · ${number(r.skipped)} ${skipWord}` : ''}${r.failed ? ` · ${number(r.failed)} failed` : ''}.`),
        failedDetails.length ? h('ul', null, failedDetails.map((line) => h('li', null, line))) : null));
    }

    // ---- 1. Exclusions + ChatGPT prompt -------------------------------------------------------
    const categoryList = st.channels.filter((channel) => channel.kind === 'category');
    const channelList = st.channels.filter((channel) => channel.kind !== 'category');
    const makeExcludeSelect = (items, selected, onchange, size = 5, id = null) => {
      const select = h('select', {
        class: 'select',
        id,
        multiple: true,
        size: Math.min(size, Math.max(2, items.length)),
        onchange: (event) => onchange([...event.target.selectedOptions].map((option) => option.value)),
      }, items.map((item) => h('option', { value: item.id }, item.kind === 'category' ? item.name : `${item.parentName ? `${item.parentName} / ` : ''}${item.name}`)));
      const chosen = new Set(selected);
      for (const option of select.options) option.selected = chosen.has(option.value);
      return select;
    };
    const excludeBox = h('div', { class: 'field field-stacked', style: { marginBottom: '12px' } },
      h('div', { class: 'field-text' },
        h('span', { class: 'field-label' }, 'Ignore categories and channels (optional)'),
        h('p', { class: 'field-hint' }, `Ignored items are left out of the prompt, preview and Apply. Ignoring a category also ignores every channel inside it.${ignoredCount ? ` Currently ignoring ${number(ignoredCount)} item${ignoredCount === 1 ? '' : 's'}.` : ''}`)),
      categoryList.length > 0 && h('label', { class: 'field-label', for: 'renamer-exclude-categories' }, 'Ignore categories (multi-select)'),
      categoryList.length > 0 && makeExcludeSelect(categoryList, st.excludeCategoryIds ?? [], (values) => {
        st.excludeCategoryIds = values;
        persistExclusions();
        ctx.refresh();
      }, 5, 'renamer-exclude-categories'),
      channelList.length > 0 && h('label', { class: 'field-label', for: 'renamer-exclude-channels' }, 'Ignore individual channels (multi-select)'),
      channelList.length > 0 && makeExcludeSelect(channelList, st.excludeChannelIds ?? [], (values) => {
        st.excludeChannelIds = values;
        persistExclusions();
        ctx.refresh();
      }, 7, 'renamer-exclude-channels'));
    const promptBox = h('textarea', { class: 'input mono', rows: 8, readonly: true, spellcheck: 'false', 'aria-label': 'Prompt for ChatGPT', value: currentPrompt });
    const copyPrompt = async () => {
      try {
        await navigator.clipboard.writeText(currentPrompt);
        ctx.toast('Prompt copied. Paste it into ChatGPT and bring the answer back.', 'success');
      } catch {
        promptBox.focus();
        promptBox.select();
        ctx.toast('Select and copy the prompt from the box.', 'info');
      }
    };
    const promptGroup = group(
      '1. Copy the prompt into ChatGPT',
      'Includes every selected category and channel with IDs. Ask ChatGPT to restyle the names to one theme; it will answer with a single copyable “channelId | new name” code block.',
      excludeBox,
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row', style: { marginBottom: '8px' } },
          button('Copy prompt for ChatGPT', { kind: 'primary', icon: 'copy', onclick: copyPrompt, disabled: includedChannels.length === 0 }),
          includedChannels.length === 0 && h('p', { class: 'field-hint' }, 'Every channel is ignored — deselect something above first.')),
        promptBox),
    );

    // ---- 2. Paste plan ------------------------------------------------------------------------
    const pasteBox = h('textarea', {
      class: 'input mono',
      rows: 7,
      maxlength: 100_000,
      spellcheck: 'false',
      placeholder: '123456789012345678 | New Channel Name\n123456789012345679 => Another Name\n…or paste JSON: {"123456789012345678":"New Name"}',
      'aria-label': 'Paste new channel names',
      value: st.paste,
      oninput: (e) => { st.paste = e.target.value; },
    });
    const parse = () => {
      const parsed = parsePaste(st.paste);
      const known = new Set(st.channels.map((c) => c.id));
      const errors = [...parsed.errors];
      let count = 0;
      for (const [id, name] of Object.entries(parsed.plan)) {
        if (!known.has(id)) { errors.push(`${id}: not a channel or category in this server.`); continue; }
        st.plan[id] = name;
        count += 1;
      }
      st.errors = errors;
      ctx.toast(count ? `Loaded ${count} new name${count === 1 ? '' : 's'} into the preview below.` : 'Nothing was loaded — check the format.', count ? 'success' : 'error');
      ctx.refresh({ focus: `rename-${st.channels[0]?.id ?? ''}` });
    };
    const pasteGroup = group(
      '2. Paste ChatGPT’s answer back',
      'Accepts one “channelId | new name” per line (also =>, :, tab or comma), markdown code blocks, or JSON. You can also just edit the names directly in the preview table below.',
      h('div', { class: 'field field-stacked' },
        pasteBox,
        h('div', { class: 'action-row', style: { marginTop: '8px' } },
          button('Fill preview from pasted names', { kind: 'secondary', icon: 'wand-sparkles', onclick: parse }))),
      st.errors.length > 0 && alert('warn', 'triangle-alert', h('ul', null, st.errors.slice(0, 12).map((line) => h('li', null, line)))),
    );

    // ---- 3. Preview table ---------------------------------------------------------------------
    const rowRefs = new Map();
    const applyButton = button('Apply changes', {
      kind: 'primary',
      icon: 'check',
      disabled: true,
      onclick: () => apply(),
    });
    const changedCountNode = h('span', { class: 'field-hint mono' });
    const validatePlan = () => {
      let changed = 0;
      let invalid = 0;
      for (const channel of includedChannels) {
        const raw = st.plan[channel.id] ?? channel.name;
        const check = checkName(raw);
        const isChanged = check.ok && check.name !== channel.name;
        if (isChanged) changed += 1;
        if (!check.ok) invalid += 1;
        const ref = rowRefs.get(channel.id);
        if (ref) {
          ref.status.textContent = !check.ok ? check.error : isChanged ? 'Will rename' : 'Unchanged';
          ref.status.className = `badge ${!check.ok ? 'badge-error' : isChanged ? 'badge-warning' : 'badge-muted'}`;
          ref.row.classList.toggle('is-changed', isChanged);
          ref.row.classList.toggle('is-invalid', !check.ok);
        }
      }
      changedCountNode.textContent = `${number(changed)} rename${changed === 1 ? '' : 's'} ready${invalid ? ` · ${number(invalid)} invalid` : ''}${ignoredCount ? ` · ${number(ignoredCount)} ignored` : ''}`;
      applyButton.disabled = Boolean(st.applying) || !st.canRename || !st.botCanRename || changed === 0 || invalid > 0;
      applyButton.replaceChildren(icon(st.applying ? 'loader-circle' : 'check', `icon${st.applying ? ' spin' : ''}`), h('span', null, st.applying ? 'Applying…' : `Apply ${changed} rename${changed === 1 ? '' : 's'}`));
    };

    const apply = async () => {
      if (st.applying) return;
      const changes = [];
      for (const channel of includedChannels) {
        const check = checkName(st.plan[channel.id] ?? channel.name);
        if (!check.ok) { ctx.toast(`${channel.name}: ${check.error}`, 'error'); return; }
        if (check.name !== channel.name) changes.push({ id: channel.id, name: check.name });
      }
      if (!changes.length) return;
      if (!confirm(`Rename ${changes.length} channel${changes.length === 1 ? '' : 's'} in this server now? You can roll back this afterwards.`)) return;
      st.applying = true;
      validatePlan();
      try {
        const res = await ctx.post('/renamer/apply', { changes });
        st.lastResult = { ...res, action: 'apply' };
        st.paste = '';
        st.errors = [];
        st.plan = {};
        const fresh = await ctx.fetch('/renamer');
        st.channels = Array.isArray(fresh?.channels) ? fresh.channels : st.channels;
        st.prompt = fresh?.prompt ?? st.prompt;
        st.history = Array.isArray(fresh?.history) ? fresh.history : [];
        st.plan = Object.fromEntries(st.channels.map((c) => [c.id, c.name]));
        ctx.toast(`Renamed ${res.applied ?? 0} channel${res.applied === 1 ? '' : 's'}${res.failed ? ` · ${res.failed} failed` : ''}.`, res.failed ? 'info' : 'success');
      } catch (error) {
        st.applying = false;
        ctx.toast(error.message, 'error');
        validatePlan();
        return;
      }
      st.applying = false;
      ctx.refresh();
    };

    const rows = includedChannels.map((channel) => {
      const input = h('input', {
        class: 'input',
        id: `rename-${channel.id}`,
        type: 'text',
        maxlength: 100,
        value: st.plan[channel.id] ?? channel.name,
        'aria-label': `New name for ${channel.name}`,
        oninput: (e) => {
          st.plan[channel.id] = e.target.value;
          validatePlan();
        },
        onkeydown: (e) => {
          if (e.key === 'Enter') { e.preventDefault(); validatePlan(); apply(); }
        },
      });
      const status = h('span', { class: 'badge badge-muted' }, 'Unchanged');
      const row = h('tr', null,
        h('td', { class: 'nowrap' }, h('span', { class: 'badge badge-muted' }, icon(KIND_ICON[channel.kind] ?? 'hash', 'icon icon-xs'), ' ', KIND_LABEL[channel.kind] ?? channel.kind)),
        h('td', null,
          h('span', { class: 'mono muted' }, channel.id),
          channel.parentName ? h('span', { class: 'field-hint', style: { marginLeft: '8px' } }, `in ${channel.parentName}`) : null),
        h('td', null, channel.name),
        h('td', { style: { minWidth: '240px' } }, input),
        h('td', { class: 'nowrap' }, status));
      rowRefs.set(channel.id, { row, status, input });
      return row;
    });

    const previewGroup = group(
      '3. Preview & edit',
      st.botCanRename ? 'Edit any name by hand. Changed rows are highlighted; nothing happens until you press Apply.' : 'The bot is missing the Manage Channels permission, so it cannot rename channels yet.',
      !st.canRename && alert('warn', 'lock', 'You need the Manage Channels permission in Discord to apply bulk renames.'),
      !st.botCanRename && alert('warn', 'triangle-alert', 'Give the bot’s role the Manage Channels permission, then reload this page.'),
      rows.length === 0
        ? h('p', { class: 'empty' }, ignoredCount ? 'Every channel is ignored. Deselect items above to include them.' : 'No channels or categories found.')
        : h('div', { class: 'table-wrap' },
          h('table', { class: 'table' },
            h('thead', null, h('tr', null,
              h('th', { scope: 'col' }, 'Kind'),
              h('th', { scope: 'col' }, 'ID'),
              h('th', { scope: 'col' }, 'Current name'),
              h('th', { scope: 'col' }, 'New name'),
              h('th', { scope: 'col' }, 'Status'))),
            h('tbody', null, rows))),
      h('div', { class: 'action-row', style: { marginTop: '12px' } },
        applyButton,
        changedCountNode,
        button('Reset names', {
          kind: 'ghost',
          icon: 'rotate-ccw',
          onclick: () => {
            st.plan = Object.fromEntries(st.channels.map((c) => [c.id, c.name]));
            st.lastResult = null;
            ctx.refresh();
          },
        })),
      resultBox,
    );

    // ---- 4. Undo history ----------------------------------------------------------------------
    const undo = async (id) => {
      if (!confirm('Roll back this bulk rename and restore the previous names? Channels renamed again since then are skipped.')) return;
      try {
        const res = await ctx.post(`/renamer/undo/${id}`, {});
        st.lastResult = { ...res, action: 'undo' };
        st.plan = {};
        const fresh = await ctx.fetch('/renamer');
        st.channels = Array.isArray(fresh?.channels) ? fresh.channels : st.channels;
        st.prompt = fresh?.prompt ?? st.prompt;
        st.history = Array.isArray(fresh?.history) ? fresh.history : [];
        st.plan = Object.fromEntries(st.channels.map((c) => [c.id, c.name]));
        ctx.toast(`Rollback complete: ${res.applied ?? 0} channel${res.applied === 1 ? '' : 's'} restored${res.skipped ? ` · ${res.skipped} skipped` : ''}.`, res.failed ? 'info' : 'success');
      } catch (error) {
        ctx.toast(error.message, 'error');
      }
      ctx.refresh();
    };
    const lastActiveRename = st.history.find((entry) => !entry.undoneAt);
    const historyGroup = group(
      'Rollback / Undo history',
      'The last 10 bulk renames in this server. Rollback restores the exact previous names where the channel has not been renamed again.',
      h('div', { class: 'action-row', style: { marginBottom: '10px' } },
        button(lastActiveRename ? `Roll back last bulk rename (#${lastActiveRename.id})` : 'Nothing to roll back', {
          kind: 'secondary',
          icon: 'rotate-ccw',
          disabled: !lastActiveRename || st.applying || !st.canRename || !st.botCanRename,
          onclick: () => lastActiveRename && undo(lastActiveRename.id),
        })),
      st.history.length === 0
        ? h('p', { class: 'empty' }, 'No bulk renames yet.')
        : h('div', { class: 'table-wrap' },
          h('table', { class: 'table' },
            h('thead', null, h('tr', null,
              h('th', { scope: 'col' }, '#'),
              h('th', { scope: 'col' }, 'When'),
              h('th', { scope: 'col' }, 'By'),
              h('th', { scope: 'col', class: 'num' }, 'Channels'),
              h('th', { scope: 'col' }, 'Status'),
              h('th', { scope: 'col' }, ''))),
            h('tbody', null, st.history.map((entry) => h('tr', null,
              h('td', { class: 'mono' }, `#${entry.id}`),
              h('td', { class: 'nowrap muted' }, new Date(entry.createdAt).toLocaleString()),
              h('td', null, entry.actorName || 'Staff'),
              h('td', { class: 'num' }, number((entry.changes ?? []).length)),
              h('td', null, entry.undoneAt ? h('span', { class: 'badge badge-muted' }, `Undone ${new Date(entry.undoneAt).toLocaleString()}`) : h('span', { class: 'badge badge-success' }, 'Active')),
              h('td', null, !entry.undoneAt && button('Rollback', { kind: 'ghost', small: true, icon: 'rotate-ccw', title: 'Undo this bulk rename', disabled: st.applying || !st.canRename || !st.botCanRename, onclick: () => undo(entry.id) }))))))),
    );

    validatePlan();
    return h('div', { class: 'page-body' }, promptGroup, pasteGroup, previewGroup, historyGroup);
  },
};
