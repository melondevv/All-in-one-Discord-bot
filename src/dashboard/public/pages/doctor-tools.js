// Server Doctor, Hooks & Workflows v2, and the global Ctrl+K command palette.
// Strict CSP: plain ES module, DOM built with h() from /ui.js, dynamic styles through CSSOM only.
// Endpoint paths are relative: ctx.fetch() adds /guilds/<id> in front, so '/v15/doctor' becomes
// /guilds/<id>/v15/doctor.
import { alert, button, channelOptions, embedRoot, field, h, icon, number } from '/ui.js';

// ---- Shared helpers -------------------------------------------------------------------------

const TONES = {
  ok: ['success', 'check'],
  pass: ['success', 'check'],
  good: ['success', 'check'],
  healthy: ['success', 'check'],
  warn: ['warning', 'triangle-alert'],
  warning: ['warning', 'triangle-alert'],
  degraded: ['warning', 'triangle-alert'],
  error: ['error', 'x'],
  fail: ['error', 'x'],
  failed: ['error', 'x'],
  critical: ['error', 'shield-alert'],
  info: ['info', 'info'],
  pending: ['muted', 'clock'],
  running: ['info', 'loader-circle'],
  queued: ['muted', 'hourglass'],
};

function toneOf(status) {
  return TONES[String(status ?? '').toLowerCase()] ?? ['muted', 'info'];
}

function badge(status, label) {
  const [tone, name] = toneOf(status);
  return h('span', { class: `badge badge-${tone}` }, icon(name, 'icon icon-xs'), h('span', null, label ?? String(status ?? 'unknown')));
}

const facts = (entries) => h('dl', { class: 'facts' },
  entries.filter(Boolean).map(([label, value]) => h('div', null, h('dt', null, label), h('dd', null, value))));

const empty = (text) => h('p', { class: 'empty' }, text);

function block(title, intro, ...body) {
  return h('section', { class: 'block' },
    h('header', { class: 'block-head' },
      h('h2', { class: 'pixel' }, title),
      intro && h('p', { class: 'group-intro' }, intro)),
    ...body);
}

function table(headers, rows, numeric = []) {
  const num = new Set(numeric);
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null,
      headers.map((name, i) => h('th', { scope: 'col', class: num.has(i) ? 'num' : null }, name)))),
    h('tbody', null, rows.map((cells) => h('tr', null,
      cells.map((cell, i) => h('td', { class: num.has(i) ? 'num' : null }, cell)))))));
}

function dropdown({ id, label, hint, value, options, none, disabled, onchange }) {
  const nodes = [];
  if (none) nodes.push(h('option', { value: '' }, none));
  for (const option of options) {
    if (option.options) nodes.push(h('optgroup', { label: option.group }, option.options.map((o) => h('option', { value: o.value, disabled: o.disabled }, o.label))));
    else nodes.push(h('option', { value: option.value, disabled: option.disabled }, option.label));
  }
  const control = h('select', { class: 'select', id, disabled, onchange: (e) => onchange(e.target.value || null) }, nodes);
  control.value = value ?? '';
  return field({ id, label, hint, control });
}

function input({ id, label, hint, value, placeholder, oninput, maxlength = 120 }) {
  const control = h('input', {
    class: 'input', id, type: 'text', value: value ?? '', placeholder, maxlength, autocomplete: 'off', spellcheck: 'false',
    oninput: (e) => oninput(e.target.value),
  });
  return field({ id, label, hint, control });
}

function memberOptions(ctx) {
  const raw = ctx.data?.members;
  const list = Array.isArray(raw) ? raw : raw ? Object.values(raw) : [];
  return list.map((m) => ({ value: m.id ?? m.userId, label: m.name ?? m.username ?? String(m.id ?? m.userId) }));
}

function tokenise(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// ---- Per-page state (survives re-renders, unambiguous across servers) -----------------------

const STATES = new Map();

function stateFor(ctx, key) {
  const id = `${key}:${ctx.data?.guild?.id ?? 'dm'}`;
  let st = STATES.get(id);
  if (!st) {
    st = { tab: null, data: new Map(), result: new Map(), busy: new Set(), form: {} };
    STATES.set(id, st);
  }
  return st;
}

function load(ctx, st, slot, path, force = false) {
  if (st.busy.has(slot)) return;
  if (st.data.has(slot) && !force) return;
  if (force) st.data.delete(slot);
  st.busy.add(slot);
  (async () => {
    try {
      st.data.set(slot, { ok: true, value: await ctx.fetch(path) });
    } catch (error) {
      st.data.set(slot, { ok: false, value: error.message });
    } finally {
      st.busy.delete(slot);
      ctx.refresh();
    }
  })();
}

async function send(ctx, st, slot, method, path, body) {
  if (st.busy.has(slot)) return;
  st.busy.add(slot);
  st.result.delete(slot);
  ctx.refresh();
  try {
    const call = method === 'DELETE' ? ctx.del : method === 'PATCH' ? ctx.patch : ctx.post;
    st.result.set(slot, { ok: true, value: body === undefined ? await call(path) : await call(path, body) });
  } catch (error) {
    st.result.set(slot, { ok: false, value: error.message });
  } finally {
    st.busy.delete(slot);
    ctx.refresh();
  }
}

const waiting = (st, slot, label) => (st.busy.has(slot) ? h('div', { class: 'loading' }, icon('loader-circle', 'icon spin'), label) : null);
const failure = (st, slot) => {
  const rec = st.result.get(slot) ?? st.data.get(slot);
  return rec && !rec.ok ? alert('error', 'triangle-alert', rec.value) : null;
};

// A GET result, rendered by `draw(payload)`; otherwise shows the error, the loader or a hint.
function fetched(st, slot, draw, { loading = 'Loading…', retry } = {}) {
  const rec = st.data.get(slot);
  if (!rec) return retry ? waiting(st, slot, loading) : empty('Nothing loaded yet.');
  if (!rec.ok) return alert('error', 'triangle-alert', rec.value);
  return draw(rec.value);
}

function tabs(ctx, st, label, entries) {
  const current = st.tab ?? entries[0].key;
  return h('div', { class: 'tabs', role: 'tablist', 'aria-label': label, style: { margin: '0', padding: '0 0 4px' } },
    entries.map((entry) => h('button', {
      type: 'button',
      role: 'tab',
      class: 'tab',
      id: `tab-${entry.key}`,
      'aria-selected': String(entry.key === current),
      'aria-controls': `panel-${entry.key}`,
      tabindex: entry.key === current ? '0' : '-1',
      onclick: () => {
        st.tab = entry.key;
        ctx.refresh();
      },
    }, entry.label)));
}

const currentTab = (st, entries) => {
  if (!st.tab) st.tab = entries[0].key;
  return st.tab;
};

const panel = (key, ...children) => h('div', { role: 'tabpanel', id: `panel-${key}`, 'aria-labelledby': `tab-${key}` }, ...children);

// ---- Server Doctor: health ------------------------------------------------------------------

const HEALTH_STATUS = (payload) => {
  if (typeof payload?.summary === 'string') return payload.summary;
  const checks = payload?.checks ?? payload?.issues ?? [];
  if (!checks.length) return 'No checks reported';
  const bad = checks.filter((c) => ['error', 'fail', 'critical'].includes(String(c.status ?? c.level).toLowerCase())).length;
  return bad ? `${bad} of ${checks.length} checks need attention` : `All ${checks.length} checks passed`;
};

function healthTab(ctx, st) {
  load(ctx, st, 'health', '/v15/doctor');
  const reload = () => load(ctx, st, 'health', '/v15/doctor', true);

  const body = fetched(st, 'health', (payload) => {
    if (!payload || typeof payload !== 'object') return empty('The doctor returned no report.');
    const checks = payload.checks ?? payload.issues ?? [];
    const handshakes = [
      payload.latencyMs != null && ['Gateway latency', `${number(payload.latencyMs)} ms`],
      payload.guilds != null && ['Servers', number(payload.guilds)],
      payload.uptime != null && ['Uptime', String(payload.uptime)],
      payload.generatedAt && ['Checked', payload.generatedAt],
    ];
    const factsNode = handshakes.filter(Boolean).length ? h('div', { class: 'field field-stacked' }, facts(handshakes)) : null;
    if (!checks.length) {
      return h('div', null, factsNode, empty('The doctor found nothing to fix.'));
    }
    return h('div', null,
      factsNode,
      checks.map((check, i) => h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row' },
          badge(check.status ?? check.level, check.name ?? check.title ?? `Check ${i + 1}`),
          check.detail && h('p', { class: 'field-hint' }, check.detail),
          check.fix && h('p', { class: 'field-hint' }, `Fix: ${check.fix}`)))));
  }, { loading: 'Running the health checks…', retry: true });

  return block('Health doctor', 'Reads the bot, Discord and Lavalink in one go, and names what to fix first.',
    h('div', { class: 'action-row' },
      button(st.busy.has('health') ? 'Running…' : 'Run checks', {
        kind: 'secondary', icon: st.busy.has('health') ? 'loader-circle' : 'refresh-cw',
        disabled: st.busy.has('health'), onclick: reload,
      }),
      h('p', { class: 'field-hint' }, HEALTH_STATUS(st.data.get('health')?.value))),
    body);
}

// ---- Server Doctor: permission simulator ----------------------------------------------------

function simulateTab(ctx, st) {
  const form = st.form.simulate ?? (st.form.simulate = { user: null, channel: null, command: '' });
  const members = memberOptions(ctx);
  const channels = channelOptions(ctx.data, ['text', 'announcement', 'voice', 'forum']);
  const set = (key, value) => {
    form[key] = value;
  };

  const userField = members.length
    ? dropdown({
      id: 'sim-user', label: 'Member', hint: 'The member the command is run as.', none: 'Pick a member',
      value: form.user, options: members, onchange: (value) => set('user', value),
    })
    : input({
      id: 'sim-user', label: 'Member ID', hint: 'Paste the ID of the member to test.', value: form.user,
      placeholder: '123456789012345678', oninput: (value) => set('user', value.trim() || null),
    });

  const canRun = Boolean(form.user) && !st.busy.has('simulate');
  const run = () => send(ctx, st, 'simulate', 'POST', '/v15/doctor/simulate', {
    user: form.user,
    channel: form.channel,
    command: form.command.trim() || null,
  });

  const result = st.result.get('simulate');
  const output = !result ? null
    : !result.ok ? alert('error', 'triangle-alert', result.value)
      : simulatorResult(result.value);

  return block('Permission simulator', 'Shows what one member can do in one channel, and every permission they are missing.',
    h('div', { class: 'group-body' },
      userField,
      dropdown({
        id: 'sim-channel', label: 'Channel', hint: 'Leave it empty to test the server itself.', none: 'Anywhere in the server',
        value: form.channel, options: channels, onchange: (value) => set('channel', value),
      }),
      input({
        id: 'sim-command', label: 'Command', hint: 'Optional. The slash command or action to test, like /ban.',
        value: form.command, placeholder: '/ban', oninput: (value) => set('command', value),
      }),
      h('div', { class: 'action-row' },
        button('Simulate', { kind: 'primary', icon: 'play', disabled: !canRun, onclick: run }),
        waiting(st, 'simulate', 'Checking permissions…'))),
    output);
}

function simulatorResult(payload) {
  if (!payload || typeof payload !== 'object') return empty('The simulator returned no answer.');
  const allowed = payload.allowed ?? payload.ok;
  const missing = payload.missing ?? payload.required ?? [];
  const roles = payload.roles ?? payload.matched ?? [];
  return h('div', null,
    alert(allowed === false ? 'warn' : 'info', allowed === false ? 'lock' : 'check',
      allowed === false ? 'This member cannot run it here.' : 'This member can run it here.',
      payload.reason && h('p', null, payload.reason)),
    facts([
      payload.required ? ['Required', String(payload.required)] : null,
      payload.granted != null && ['Granted', number(payload.granted)],
      payload.checkedAt && ['Checked', payload.checkedAt],
    ]),
    missing.length > 0 && block('Missing', null,
      table(['Permission', 'Source'], missing.map((m) => [
        typeof m === 'string' ? m : m.name ?? m.permission ?? 'unknown',
        typeof m === 'string' ? '—' : m.source ?? '—',
      ]))),
    roles.length > 0 && block('Roles that matter', null,
      h('ul', { class: 'chips' }, roles.map((r) => h('li', { class: 'chip' }, typeof r === 'string' ? r : r.name ?? r.role ?? 'role')))));
}

// ---- Server Doctor: security & vault --------------------------------------------------------

const SECURITY_ACTIONS = [
  { key: 'scan', label: 'Scan for secrets', icon: 'shield-alert', path: '/v15/security/scan', intro: 'Looks for tokens, webhook links and passwords in settings and stored messages.' },
  { key: 'chain', label: 'Verify hash chain', icon: 'hash', path: '/v15/security/chain/verify', intro: 'Re-walks the audit chain and reports the first entry that does not match.' },
  { key: 'vault', label: 'Check media vault', icon: 'lock', path: '/v15/security/vault/verify', intro: 'Confirms every stored attachment still matches its recorded digest.' },
];

function securityTab(ctx, st) {
  load(ctx, st, 'security', '/v15/security');
  const payload = st.data.get('security')?.value ?? {};
  const cards = SECURITY_ACTIONS.map((action) => {
    const state = payload[action.key] ?? null;
    const result = st.result.get(action.key);
    return block(action.label, action.intro,
      state && facts([
        state.status && ['Status', badge(state.status)],
        state.checkedAt && ['Last checked', state.checkedAt],
        state.findings != null && ['Findings', number(state.findings)],
      ]),
      h('div', { class: 'action-row' },
        button(st.busy.has(action.key) ? 'Working…' : action.label, {
          kind: 'secondary', icon: st.busy.has(action.key) ? 'loader-circle' : action.icon,
          disabled: st.busy.has(action.key) || ctx.readOnly, onclick: () => send(ctx, st, action.key, 'POST', action.path, {}),
        }),
        ctx.readOnly && h('p', { class: 'field-hint' }, 'View-only access.')),
      result && result.ok && h('div', { class: 'alert alert-info' }, icon('check'), h('div', null, summaryText(result.value))),
      result && !result.ok && alert('error', 'triangle-alert', result.value));
  });

  return h('div', null,
    fetched(st, 'security', () => h('div', null, cards), { loading: 'Reading the security state…', retry: true }),
    failure(st, 'security'));
}

function summaryText(value) {
  if (!value || typeof value !== 'object') return String(value ?? 'Done.');
  const parts = Object.entries(value)
    .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
    .slice(0, 4)
    .map(([k, v]) => `${k}: ${v}`);
  return parts.join(' · ') || 'Done.';
}

// ---- Server Doctor: dashboard sessions ------------------------------------------------------

function sessionsTab(ctx, st) {
  load(ctx, st, 'sessions', '/v15/security/sessions');
  const rowsOf = (payload) => (Array.isArray(payload) ? payload : payload?.sessions ?? []);
  const revoke = (session) => {
    const id = session.id ?? session.sessionId;
    if (!id || ctx.readOnly) return;
    send(ctx, st, 'revoke', 'DELETE', `/v15/security/sessions?id=${encodeURIComponent(id)}`);
  };

  return block('Dashboard sessions', 'Every browser signed in to this server. Revoking one signs that browser out on its next request.',
    h('div', { class: 'action-row' },
      button('Refresh', {
        kind: 'ghost', small: true, icon: 'refresh-cw', disabled: st.busy.has('sessions'),
        onclick: () => load(ctx, st, 'sessions', '/v15/security/sessions', true),
      })),
    failure(st, 'revoke'),
    fetched(st, 'sessions', (payload) => {
      const sessions = rowsOf(payload);
      if (!sessions.length) return empty('No sessions are signed in right now.');
      return table(['Browser', 'Where', 'Started', 'Last seen', ''], sessions.map((s) => [
        h('span', { class: 'who' }, icon('user', 'icon icon-xs'), s.current ? `${s.label ?? 'This browser'} (you)` : s.label ?? s.user ?? 'Dashboard'),
        s.ip ?? s.address ?? '—',
        s.createdAt ?? s.startedAt ?? '—',
        s.lastSeenAt ?? s.lastSeen ?? '—',
        s.current ? badge('ok', 'Current') : button('Sign out', {
          kind: 'ghost', small: true, icon: 'log-out', disabled: ctx.readOnly || st.busy.has('revoke'),
          onclick: () => revoke(s),
        }),
      ]), [2, 3]);
    }, { loading: 'Loading sessions…', retry: true }));
}

export const serverDoctorPage = {
  key: 'doctor',
  module: null,
  label: 'Server Doctor',
  icon: 'activity',
  group: 'Server',
  intro: 'One place to check the bot’s health, test what a member can do, and review secrets, the audit chain and open dashboard sessions.',
  render(ctx) {
    const st = stateFor(ctx, 'doctor');
    const entries = [
      { key: 'health', label: 'Health doctor' },
      { key: 'simulate', label: 'Permission simulator' },
      { key: 'security', label: 'Security & vault' },
      { key: 'sessions', label: 'Dashboard sessions' },
    ];
    const tab = currentTab(st, entries);
    const views = { health: healthTab, simulate: simulateTab, security: securityTab, sessions: sessionsTab };
    return h('div', { class: 'doctor-page' }, tabs(ctx, st, 'Server Doctor sections', entries), panel(tab, views[tab](ctx, st)));
  },
};

// ---- Hooks & Workflows v2: workflows --------------------------------------------------------

const SAMPLE_EVENT = { event: 'message', text: 'Hello from the simulator', member: 'sample member' };

function workflowsTab(ctx, st) {
  load(ctx, st, 'workflows', '/v15/workflows-v2');
  const form = st.form.workflow ?? (st.form.workflow = { id: null });
  const result = st.result.get('workflow-sim');

  const simulate = () => send(ctx, st, 'workflow-sim', 'POST', '/v15/workflows-v2/simulate', {
    workflow: form.id,
    event: SAMPLE_EVENT,
    dryRun: true,
  });

  const picker = (payload) => {
    const list = Array.isArray(payload) ? payload : payload?.workflows ?? [];
    if (!list.length) return empty('No workflows yet. Build one in the Workflows page first.');
    return h('div', null,
      dropdown({
        id: 'wf-pick', label: 'Workflow', hint: 'The dry run never sends messages, gives roles or edits anything.',
        value: form.id, options: list.map((w) => ({ value: w.id ?? w.key, label: `${w.name ?? w.label ?? 'Workflow'}${w.enabled === false ? ' (off)' : ''}` })),
        onchange: (value) => { form.id = value; ctx.refresh(); },
      }),
      h('div', { class: 'action-row' },
        button('Dry run', { kind: 'primary', icon: 'play', disabled: !form.id || st.busy.has('workflow-sim'), onclick: simulate }),
        waiting(st, 'workflow-sim', 'Walking the steps…')));
  };

  const output = !result ? null
    : !result.ok ? alert('error', 'triangle-alert', result.value)
      : dryRunOutput(result.value);

  return h('div', null,
    fetched(st, 'workflows', picker, { loading: 'Loading workflows…', retry: true }),
    fetched(st, 'workflows', (payload) => {
      const list = Array.isArray(payload) ? payload : payload?.workflows ?? [];
      if (!list.length) return null;
      return block('Saved workflows', null, table(['Workflow', 'Trigger', 'Steps', 'State'], list.map((w) => [
        w.name ?? w.label ?? w.id ?? 'Workflow',
        w.trigger ?? w.on ?? '—',
        String(w.steps?.length ?? w.stepCount ?? '—'),
        badge(w.enabled === false ? 'warn' : 'ok', w.enabled === false ? 'Off' : 'On'),
      ]), [2]));
    }, { retry: true }),
    output);
}

function dryRunOutput(payload) {
  if (!payload || typeof payload !== 'object') return empty('The simulator returned no answer.');
  const steps = payload.steps ?? payload.trace ?? [];
  return block('Dry run', payload.summary ?? 'Nothing was sent or changed.',
    payload.summary && h('p', { class: 'group-intro' }, payload.summary),
    steps.length > 0 ? h('ol', null, steps.map((step, i) => h('li', { class: 'field field-stacked' },
      h('div', { class: 'action-row' },
        badge(step.status ?? 'ok', step.action ?? step.name ?? `Step ${i + 1}`),
        (step.detail ?? step.result ?? step.output) && h('p', { class: 'field-hint' }, String(step.detail ?? step.result ?? step.output))))))
      : empty('This workflow has no steps.'));
}

// ---- Hooks & Workflows v2: webhooks ---------------------------------------------------------

function webhooksTab(ctx, st) {
  load(ctx, st, 'webhooks', '/v15/webhooks');
  const test = (hook) => send(ctx, st, 'hook-test', 'POST', `/v15/webhooks/${encodeURIComponent(hook.id)}/test`, {});

  return fetched(st, 'webhooks', (payload) => {
    const incoming = payload?.incoming ?? payload?.in ?? [];
    const outgoing = payload?.outgoing ?? payload?.out ?? [];
    const hookRows = (list, kind) => (list.length
      ? table(['Name', 'Target', 'State', ''], list.map((hook) => [
        hook.name ?? hook.id ?? kind,
        h('span', { class: 'mono' }, hook.url ?? hook.channel ?? '—'),
        badge(hook.enabled === false ? 'warn' : 'ok', hook.enabled === false ? 'Off' : 'On'),
        kind === 'outgoing'
          ? button('Send test', { kind: 'ghost', small: true, icon: 'external-link', disabled: ctx.readOnly || st.busy.has('hook-test'), onclick: () => test(hook) })
          : h('span', { class: 'field-hint' }, 'Secret shown once, when created'),
      ]))
      : empty(`No ${kind} webhooks yet.`));

    return h('div', null,
      block('Incoming webhooks', 'Links other services post to. The bot checks the signature on every call.', hookRows(incoming, 'incoming')),
      block('Outgoing webhooks', 'Where this server sends events. Each send is signed.', hookRows(outgoing, 'outgoing')),
      failure(st, 'hook-test'));
  }, { loading: 'Loading webhooks…', retry: true });
}

// ---- Hooks & Workflows v2: Community Plus ---------------------------------------------------

function communityPlusTab(ctx, st) {
  load(ctx, st, 'plus', '/v15/community-plus');
  const save = (body) => send(ctx, st, 'plus-save', 'PATCH', '/v15/community-plus', body);

  return fetched(st, 'plus', (payload) => {
    const birthdays = payload?.birthdays ?? {};
    const forum = payload?.forum ?? {};
    const upcoming = birthdays.upcoming ?? payload?.upcoming ?? [];
    const toggleRow = (id, label, hint, on, body) => h('label', { class: 'field' },
      h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, label), h('p', { class: 'field-hint' }, hint)),
      h('div', { class: 'field-control' }, h('input', {
        type: 'checkbox', role: 'switch', class: 'switch', id, checked: Boolean(on), disabled: ctx.readOnly || st.busy.has('plus-save'),
        onchange: (e) => save(body(e.target.checked)),
      })));

    return h('div', null,
      block('Birthdays', 'A daily post for members who set a birthday with /birthday.',
        toggleRow('plus-birthdays', 'Birthday posts', 'Turns the daily announcement on or off.', birthdays.enabled, (on) => ({ birthdays: { enabled: on } })),
        upcoming.length > 0 && table(['Member', 'Date'], upcoming.map((b) => [b.name ?? b.member ?? '—', b.date ?? b.next ?? '—'])),
        upcoming.length === 0 && empty('No birthdays coming up.')),
      block('Forum support', 'Marks answered forum posts and reminds the asker when a thread goes quiet.',
        toggleRow('plus-forum', 'Forum helpers', 'Solved tags, gentle reminders and a weekly summary.', forum.enabled, (on) => ({ forum: { enabled: on } })),
        forum.solved != null && facts([['Solved this week', number(forum.solved)], forum.reminders != null && ['Reminders sent', number(forum.reminders)]])),
      failure(st, 'plus-save'));
  }, { loading: 'Loading Community Plus…', retry: true });
}

// ---- Hooks & Workflows v2: live events and jobs ---------------------------------------------

function jobsTab(ctx, st) {
  load(ctx, st, 'jobs', '/v15/jobs');
  const act = (job, action) => send(ctx, st, 'job-act', 'POST', `/v15/jobs/${encodeURIComponent(job.id)}/${action}`, {});

  return fetched(st, 'jobs', (payload) => {
    const jobs = Array.isArray(payload) ? payload : payload?.jobs ?? [];
    const events = payload?.events ?? [];
    return h('div', null,
      block('Job queue', 'Background work the bot still has to do: giveaways, reminders, schedules and imports.',
        h('div', { class: 'action-row' },
          button('Refresh', { kind: 'ghost', small: true, icon: 'refresh-cw', disabled: st.busy.has('jobs'), onclick: () => load(ctx, st, 'jobs', '/v15/jobs', true) })),
        jobs.length === 0 ? empty('The queue is empty.')
          : table(['Job', 'Runs', 'State', ''], jobs.map((job) => [
            job.name ?? job.type ?? job.id ?? 'Job',
            job.runAt ?? job.nextRun ?? '—',
            badge(job.status, job.status ?? 'queued'),
            h('div', { class: 'action-row' },
              button('Run now', { kind: 'ghost', small: true, icon: 'play', disabled: ctx.readOnly || st.busy.has('job-act'), onclick: () => act(job, 'run') }),
              button('Cancel', { kind: 'ghost', small: true, icon: 'x', disabled: ctx.readOnly || st.busy.has('job-act'), onclick: () => act(job, 'cancel') })),
          ]), [1])),
      block('Live events', 'What is running right now, and what starts next.',
        events.length === 0 ? empty('Nothing scheduled in the next hour.')
          : table(['Event', 'Starts', 'State'], events.map((e) => [e.name ?? e.title ?? '—', e.startsAt ?? e.when ?? '—', badge(e.status, e.status ?? 'pending')]), [1])),
      failure(st, 'job-act'));
  }, { loading: 'Reading the job queue…', retry: true });
}

export const automationToolsPage = {
  key: 'automation',
  module: null,
  label: 'Hooks & Workflows v2',
  icon: 'zap',
  group: 'Tools',
  intro: 'Workflows you can dry-run first, webhooks in both directions, Community Plus extras, and the live job queue.',
  render(ctx) {
    const st = stateFor(ctx, 'automation');
    const entries = [
      { key: 'workflows', label: 'Workflows v2' },
      { key: 'webhooks', label: 'Webhooks' },
      { key: 'plus', label: 'Community Plus' },
      { key: 'jobs', label: 'Live events & jobs' },
    ];
    const tab = currentTab(st, entries);
    const views = { workflows: workflowsTab, webhooks: webhooksTab, plus: communityPlusTab, jobs: jobsTab };
    return h('div', { class: 'automation-page' }, tabs(ctx, st, 'Automation sections', entries), panel(tab, views[tab](ctx, st)));
  },
};

// ---- Global command palette (Ctrl+K / Cmd+K) ------------------------------------------------

const RECENT_LIMIT = 6;

function fuzzyScore(query, haystack) {
  const q = tokenise(query);
  if (!q) return 1;
  const text = tokenise(haystack);
  if (text.includes(q)) return 100 + (text.startsWith(q) ? 40 : 0);
  let score = 0;
  let from = 0;
  let streak = 0;
  for (const ch of q) {
    if (ch === ' ') continue;
    const at = text.indexOf(ch, from);
    if (at === -1) return 0;
    streak = at === from ? streak + 1 : 0;
    score += 10 + streak * 3 - Math.min(at - from, 9);
    from = at + 1;
  }
  return score;
}

function recentKey(guildId) {
  return `melon-palette:${guildId ?? 'global'}`;
}

function readRecent(guildId) {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(recentKey(guildId)) ?? '[]');
    return Array.isArray(parsed) ? parsed.slice(0, RECENT_LIMIT) : [];
  } catch {
    return [];
  }
}

function writeRecent(guildId, keys) {
  try {
    sessionStorage.setItem(recentKey(guildId), JSON.stringify(keys.slice(0, RECENT_LIMIT)));
  } catch {
    // Private windows refuse storage; the palette still works.
  }
}

const OVERLAY = {
  position: 'fixed',
  inset: '0',
  zIndex: '90',
  display: 'grid',
  placeItems: 'start center',
  padding: '12vh 16px 24px',
  background: 'rgba(8, 10, 12, 0.62)',
};

const CARD = {
  width: 'min(600px, 100%)',
  maxHeight: 'min(560px, 76vh)',
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
  border: '1px solid var(--line-strong, #2a3038)',
  borderRadius: '12px',
  background: 'var(--panel, #101316)',
  boxShadow: '0 24px 64px rgba(0, 0, 0, 0.55)',
};

const ROW = {
  display: 'flex',
  alignItems: 'center',
  gap: '10px',
  width: '100%',
  padding: '10px 14px',
  border: '0',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  textAlign: 'left',
  cursor: 'pointer',
};

// Rebound on every init; the single key listener reads them through these holders.
let api = { getPages: null, navigate: null, getGuildId: null };
let paletteToggle = null;
let paletteBound = false;

export function initCommandPalette({ getPages, navigate, getGuildId }) {
  api = { getPages, navigate, getGuildId };
  let overlay = null;
  let inputNode = null;
  let listNode = null;
  let rowNodes = [];
  let results = [];
  let active = 0;
  let restoreFocus = null;

  const highlights = () => {
    rowNodes.forEach((row, i) => {
      const on = i === active;
      row.setAttribute('aria-selected', String(on));
      row.style.setProperty('background', on ? 'var(--raise, #191d22)' : 'transparent');
    });
  };

  const close = () => {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    inputNode = null;
    listNode = null;
    rowNodes = [];
    document.body.style.removeProperty('overflow');
    if (restoreFocus?.isConnected) restoreFocus.focus();
    restoreFocus = null;
  };

  const choose = (index) => {
    const entry = results[index];
    if (!entry) return;
    const guildId = api.getGuildId?.();
    const recent = readRecent(guildId).filter((key) => key !== entry.page.key);
    writeRecent(guildId, [entry.page.key, ...recent]);
    close();
    api.navigate?.(entry.page.key);
  };

  const renderResults = () => {
    if (!listNode) return;
    const query = inputNode.value;
    let pages = api.getPages?.() ?? [];
    if (pages && typeof pages.then === 'function') pages = [];

    const scored = pages
      .filter((page) => page?.key && page.label && !page.hidden && page.kind !== 'separator')
      .map((page) => ({ page, score: fuzzyScore(query, `${page.label} ${page.group ?? ''} ${page.key}`) }))
      .filter((entry) => entry.score > 0);

    const guildId = api.getGuildId?.();
    const recent = readRecent(guildId);
    if (!query.trim() && recent.length) {
      const rank = new Map(recent.map((key, i) => [key, i]));
      for (const entry of scored) if (rank.has(entry.page.key)) entry.score += 120 - rank.get(entry.page.key) * 10;
    }
    scored.sort((a, b) => b.score - a.score || a.page.label.localeCompare(b.page.label));
    results = scored.slice(0, 9);
    active = 0;

    listNode.replaceChildren();
    rowNodes = [];
    if (!results.length) {
      listNode.append(h('p', { class: 'empty', style: { margin: '0', padding: '14px' } }, 'No page matches that. Try "moderation" or "logs".'));
      return;
    }
    for (const [i, entry] of results.entries()) {
      const row = h('button', {
        type: 'button', role: 'option', id: `palette-option-${i}`, style: ROW, 'aria-selected': 'false',
        onclick: () => choose(i),
        onmousemove: () => { if (active !== i) { active = i; highlights(); } },
      },
      icon(entry.page.icon ?? 'chevron-right', 'icon'),
      h('span', { style: { display: 'flex', flexDirection: 'column', minWidth: '0', flex: '1' } },
        h('span', { style: { fontWeight: '500' } }, entry.page.label),
        entry.page.group && h('span', { style: { color: 'var(--stone, #8b929b)', fontSize: '12px' } }, entry.page.group)),
      h('span', { style: { color: 'var(--stone-dim, #6d747d)', font: '11px var(--mono, monospace)' } }, entry.page.key));
      rowNodes.push(row);
      listNode.append(row);
    }
    highlights();
  };

  const move = (delta) => {
    if (!results.length) return;
    active = (active + delta + results.length) % results.length;
    highlights();
    rowNodes[active]?.scrollIntoView({ block: 'nearest' });
  };

  const open = () => {
    if (overlay) return;
    restoreFocus = document.activeElement;
    inputNode = h('input', {
      type: 'text', class: 'input', id: 'palette-input', autocomplete: 'off', spellcheck: 'false',
      placeholder: 'Jump to a page…', 'aria-label': 'Search dashboard pages', 'aria-controls': 'palette-list',
      role: 'combobox', 'aria-expanded': 'true', 'aria-autocomplete': 'list',
      oninput: () => renderResults(),
      onkeydown: (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
        else if (e.key === 'Enter') { e.preventDefault(); choose(active); }
        else if (e.key === 'Tab') { e.preventDefault(); move(e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); close(); }
      },
    });
    listNode = h('div', {
      id: 'palette-list', role: 'listbox', 'aria-label': 'Pages',
      style: { overflowY: 'auto', borderTop: '1px solid var(--line, #23282f)', padding: '4px 0' },
    });

    const card = h('div', { style: CARD, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Command palette' },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '12px 14px' } },
        icon('search', 'icon'),
        inputNode),
      listNode,
      h('p', {
        style: { margin: '0', padding: '8px 14px', borderTop: '1px solid var(--line, #23282f)', color: 'var(--stone-dim, #6d747d)', fontSize: '12px' },
      }, '↑ ↓ to move · Enter to open · Esc to close'));

    overlay = h('div', {
      style: OVERLAY, role: 'presentation',
      onclick: (e) => { if (e.target === overlay) close(); },
      onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } },
    }, card);

    embedRoot().append(overlay);
    document.body.style.setProperty('overflow', 'hidden');
    renderResults();
    inputNode.focus();
  };

  if (!paletteBound) {
    document.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        paletteToggle?.();
      }
    }, true);
    paletteBound = true;
  }
  paletteToggle = () => (overlay ? close() : open());

  return { open: () => open(), close: () => close() };
}
