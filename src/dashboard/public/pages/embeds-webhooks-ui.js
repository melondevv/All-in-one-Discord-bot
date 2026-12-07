// Embed Studio: webhook management. Create, rename, move, re-skin and delete the webhooks Melon
// may post through. Tokens stay on the server and are never shown here.
// CSP-strict: all DOM through h(), dynamic styles through CSSOM.
import { alert, button, channelOptions, h, number } from '/ui.js';
import { optionNodes } from './embeds-yaml-ui.js';

const DEFAULT_WEBHOOK_AVATAR = 'https://cdn.discordapp.com/embed/avatars/0.png';
const NAME_MAX = 80;
const AVATAR_MAX = 2048;

function defaultState(st) {
  st.webhooks ??= [];
  st.webhooksLoaded ??= false;
  st.webhooksLoading ??= false;
  st.webhooksError ??= null;
  st.webhooksCanManage ??= true;
  st.webhooksGuildName ??= '';
  st.webhooksGuildIcon ??= '';
  st.webhookForm ??= { channelId: '', name: '', avatarUrl: '', useServerProfile: false };
  st.webhookBusy ??= false;
  st.webhookEditing ??= '';
  st.webhookEdit ??= null;
  return st;
}

function firstChannel(ctx) {
  const groups = channelOptions(ctx.data);
  const flat = groups.flatMap((group) => group.options ?? []);
  return flat.find((option) => !option.disabled)?.value ?? '';
}

function skeleton() {
  const bar = (cls) => h('span', { class: `skel ${cls}` });
  return h('div', { class: 'skel-group', 'aria-busy': 'true' },
    bar('skel-title'),
    ...Array.from({ length: 3 }, () => h('div', { class: 'skel-row' }, h('div', { class: 'webhook-row' }, bar('skel-avatar'), bar('skel-line')), bar('skel-control'))));
}

function webhookAvatar(webhook) {
  return webhook.avatarUrl || DEFAULT_WEBHOOK_AVATAR;
}

function channelLabel(ctx, id) {
  return id ? `#${ctx.channel(id) ?? 'deleted-channel'}` : 'No channel';
}

export function renderWebhooksTab(ctx, st, { selectWebhookForSend } = {}) {
  defaultState(st);

  async function loadWebhooks({ quiet = false } = {}) {
    if (st.webhooksLoading) return;
    st.webhooksLoading = true;
    st.webhooksError = null;
    if (!quiet) ctx.refresh();
    try {
      const res = await ctx.fetch('/webhooks');
      st.webhooks = Array.isArray(res?.webhooks) ? res.webhooks : [];
      st.webhooksCanManage = res?.canManage !== false;
      st.webhooksGuildName = res?.guildName ?? ctx.data.guild.name;
      st.webhooksGuildIcon = res?.guildIcon ?? '';
      st.webhooksLoaded = true;
    } catch (error) {
      st.webhooksError = error.message;
    } finally {
      st.webhooksLoading = false;
      ctx.refresh();
    }
  }

  if (!st.webhooksLoaded && !st.webhooksLoading && !st.webhooksError) loadWebhooks();

  if (st.webhookForm.channelId === '') st.webhookForm.channelId = firstChannel(ctx);

  const serverName = st.webhooksGuildName || ctx.data.guild.name;
  const serverIcon = st.webhooksGuildIcon || '';

  // ---- Create form ----
  const nameInput = h('input', {
    class: 'input',
    id: 'wh-create-name',
    type: 'text',
    maxlength: NAME_MAX,
    placeholder: 'Announcements',
    value: st.webhookForm.name,
    disabled: st.webhookBusy || !st.webhooksCanManage,
    oninput: (e) => {
      st.webhookForm.name = e.target.value;
      st.webhookForm.useServerProfile = false;
      serverToggle.checked = false;
      avatarPreview.src = st.webhookForm.avatarUrl || DEFAULT_WEBHOOK_AVATAR;
    },
  });

  const avatarInput = h('input', {
    class: 'input',
    id: 'wh-create-avatar',
    type: 'url',
    maxlength: AVATAR_MAX,
    placeholder: 'https://cdn.discordapp.com/…',
    value: st.webhookForm.avatarUrl,
    disabled: st.webhookBusy || !st.webhooksCanManage,
    oninput: (e) => {
      st.webhookForm.avatarUrl = e.target.value;
      st.webhookForm.useServerProfile = false;
      serverToggle.checked = false;
      avatarPreview.src = e.target.value || DEFAULT_WEBHOOK_AVATAR;
    },
  });

  const avatarPreview = h('img', {
    src: st.webhookForm.avatarUrl || (st.webhookForm.useServerProfile && serverIcon) || DEFAULT_WEBHOOK_AVATAR,
    alt: '',
    style: { width: '40px', height: '40px', borderRadius: '50%', objectFit: 'cover', flex: 'none', background: 'var(--void)' },
  });

  const channelSelect = h('select', {
    class: 'select',
    id: 'wh-create-channel',
    disabled: st.webhookBusy || !st.webhooksCanManage,
    onchange: (e) => {
      st.webhookForm.channelId = e.target.value;
    },
  },
  h('option', { value: '' }, 'Pick a channel…'),
  optionNodes(channelOptions(ctx.data)));
  channelSelect.value = st.webhookForm.channelId;

  const serverToggle = h('input', {
    type: 'checkbox',
    role: 'switch',
    class: 'switch',
    id: 'wh-create-server-profile',
    checked: st.webhookForm.useServerProfile,
    disabled: st.webhookBusy || !st.webhooksCanManage,
    onchange: (e) => {
      st.webhookForm.useServerProfile = e.target.checked;
      if (e.target.checked) {
        st.webhookForm.name = serverName;
        st.webhookForm.avatarUrl = serverIcon;
        nameInput.value = serverName;
        avatarInput.value = serverIcon;
      }
      avatarPreview.src = e.target.checked && serverIcon ? serverIcon : st.webhookForm.avatarUrl || DEFAULT_WEBHOOK_AVATAR;
    },
  });

  async function createWebhook() {
    if (st.webhookBusy) return;
    const name = st.webhookForm.name.trim();
    if (!st.webhookForm.channelId) {
      ctx.toast('Pick the channel the webhook posts in.', 'error');
      channelSelect.focus();
      return;
    }
    if (!name) {
      ctx.toast('Give the webhook a name.', 'error');
      nameInput.focus();
      return;
    }
    st.webhookBusy = true;
    ctx.refresh();
    try {
      const res = await ctx.post('/webhooks', {
        channelId: st.webhookForm.channelId,
        name,
        avatarUrl: st.webhookForm.avatarUrl.trim(),
        useServerProfile: st.webhookForm.useServerProfile,
      });
      st.webhooks = Array.isArray(res?.webhooks) ? res.webhooks : [...st.webhooks, res?.webhook].filter(Boolean);
      st.webhooksLoaded = true;
      st.webhookForm = { channelId: st.webhookForm.channelId, name: '', avatarUrl: '', useServerProfile: false };
      ctx.toast(`Webhook “${name}” created.`, 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.webhookBusy = false;
      ctx.refresh();
    }
  }

  const createGroup = h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Create a webhook'),
      h('p', { class: 'group-intro' }, 'Webhooks post with their own name and picture. They are handy for announcements that do not look like a bot message.')),
    h('div', { class: 'group-body' },
      !st.webhooksCanManage && h('div', { class: 'field field-stacked' },
        alert('warn', 'lock', 'Melon needs the Manage Webhooks permission in this server. Ask a server owner to grant it, then reload this page.')),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'wh-create-name' }, 'Name')),
        h('div', { class: 'field-control' },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } }, avatarPreview, nameInput))),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' }, h('label', { class: 'field-label', for: 'wh-create-channel' }, 'Channel')),
        h('div', { class: 'field-control' }, channelSelect)),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('label', { class: 'field-label', for: 'wh-create-avatar' }, 'Avatar URL'),
          h('p', { class: 'field-hint' }, 'Optional. Only cdn.discordapp.com images preview here; any direct image link works in Discord.')),
        h('div', { class: 'field-control' }, avatarInput)),
      h('div', { class: 'field' },
        h('div', { class: 'field-text' },
          h('label', { class: 'field-label', for: 'wh-create-server-profile' }, 'Use server name & logo'),
          h('p', { class: 'field-hint' }, `Fills the name and picture from ${serverName}.`)),
        h('div', { class: 'field-control' }, serverToggle)),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'action-row' },
          button(st.webhookBusy ? 'Creating…' : 'Create webhook', {
            kind: 'primary',
            icon: 'plus',
            disabled: st.webhookBusy || !st.webhooksCanManage,
            onclick: createWebhook,
          })))));

  // ---- Existing webhooks ----
  function beginEdit(webhook) {
    st.webhookEditing = String(webhook.id);
    st.webhookEdit = {
      name: webhook.name ?? '',
      channelId: webhook.channelId ?? '',
      avatarUrl: webhook.avatarUrl ?? '',
      useServerProfile: false,
    };
    ctx.refresh();
  }

  function cancelEdit() {
    st.webhookEditing = '';
    st.webhookEdit = null;
    ctx.refresh();
  }

  async function saveEdit(webhook) {
    if (st.webhookBusy || !st.webhookEdit) return;
    const name = st.webhookEdit.name.trim();
    if (!name) {
      ctx.toast('Give the webhook a name.', 'error');
      return;
    }
    st.webhookBusy = true;
    ctx.refresh();
    try {
      const res = await ctx.patch(`/webhooks/${webhook.id}`, {
        name,
        channelId: st.webhookEdit.channelId,
        avatarUrl: st.webhookEdit.avatarUrl.trim(),
        useServerProfile: st.webhookEdit.useServerProfile,
      });
      st.webhooks = Array.isArray(res?.webhooks) ? res.webhooks : st.webhooks.map((w) => (String(w.id) === String(webhook.id) ? res?.webhook ?? w : w));
      st.webhookEditing = '';
      st.webhookEdit = null;
      ctx.toast(`Webhook “${name}” updated.`, 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.webhookBusy = false;
      ctx.refresh();
    }
  }

  async function clearAvatar(webhook) {
    if (st.webhookBusy) return;
    st.webhookBusy = true;
    ctx.refresh();
    try {
      const res = await ctx.patch(`/webhooks/${webhook.id}`, { clearAvatar: true });
      st.webhooks = Array.isArray(res?.webhooks) ? res.webhooks : st.webhooks.map((w) => (String(w.id) === String(webhook.id) ? res?.webhook ?? w : w));
      if (st.webhookEdit) st.webhookEdit.avatarUrl = '';
      ctx.toast('Avatar cleared.', 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.webhookBusy = false;
      ctx.refresh();
    }
  }

  async function deleteWebhook(webhook) {
    if (st.webhookBusy) return;
    if (!confirm(`Delete the webhook “${webhook.name}”? Messages it already posted stay in Discord.`)) return;
    st.webhookBusy = true;
    ctx.refresh();
    try {
      const res = await ctx.del(`/webhooks/${webhook.id}`);
      st.webhooks = Array.isArray(res?.webhooks) ? res.webhooks : st.webhooks.filter((w) => String(w.id) !== String(webhook.id));
      if (String(st.webhookEditing) === String(webhook.id)) {
        st.webhookEditing = '';
        st.webhookEdit = null;
      }
      ctx.toast('Webhook deleted.', 'success');
    } catch (error) {
      ctx.toast(error.message, 'error');
    } finally {
      st.webhookBusy = false;
      ctx.refresh();
    }
  }

  function editDrawer(webhook) {
    const edit = st.webhookEdit;
    const nameField = h('input', {
      class: 'input',
      type: 'text',
      maxlength: NAME_MAX,
      'aria-label': 'Webhook name',
      value: edit.name,
      oninput: (e) => {
        edit.name = e.target.value;
        edit.useServerProfile = false;
        toggle.checked = false;
      },
    });
    const avatarField = h('input', {
      class: 'input',
      type: 'url',
      maxlength: AVATAR_MAX,
      'aria-label': 'Webhook avatar URL',
      placeholder: 'https://cdn.discordapp.com/…',
      value: edit.avatarUrl,
      oninput: (e) => {
        edit.avatarUrl = e.target.value;
        edit.useServerProfile = false;
        toggle.checked = false;
      },
    });
    const moveSelect = h('select', { class: 'select', 'aria-label': 'Webhook channel', onchange: (e) => { edit.channelId = e.target.value; } },
      h('option', { value: '' }, 'Pick a channel…'),
      optionNodes(channelOptions(ctx.data)));
    moveSelect.value = edit.channelId;
    const toggle = h('input', {
      type: 'checkbox',
      role: 'switch',
      class: 'switch',
      checked: false,
      'aria-label': 'Apply the server name and logo',
      onchange: (e) => {
        edit.useServerProfile = e.target.checked;
        if (e.target.checked) {
          edit.name = serverName;
          edit.avatarUrl = serverIcon;
          nameField.value = serverName;
          avatarField.value = serverIcon;
        }
      },
    });

    return h('div', { class: 'webhook-edit', style: { display: 'grid', gap: '12px', padding: '14px 16px', borderTop: '1px solid var(--line-soft)', background: 'var(--void)' } },
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '12px' } },
        h('div', { style: { flex: '1 1 200px', minWidth: '0' } },
          h('div', { class: 'field field-stacked' }, h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Name')), h('div', { class: 'field-control' }, nameField))),
        h('div', { style: { flex: '1 1 200px', minWidth: '0' } },
          h('div', { class: 'field field-stacked' }, h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Channel')), h('div', { class: 'field-control' }, moveSelect)))),
      h('div', { class: 'field field-stacked' },
        h('div', { class: 'field-text' }, h('span', { class: 'field-label' }, 'Avatar URL')),
        h('div', { class: 'field-control' }, avatarField)),
      h('label', { class: 'embed-inline-toggle' }, toggle, h('span', null, `Apply server name & logo (${serverName})`)),
      h('div', { class: 'action-row' },
        button('Save changes', { kind: 'primary', icon: 'check', small: true, disabled: st.webhookBusy, onclick: () => saveEdit(webhook) }),
        button('Apply server name & logo', {
          kind: 'ghost',
          icon: 'image',
          small: true,
          disabled: st.webhookBusy,
          onclick: () => {
            toggle.checked = true;
            edit.useServerProfile = true;
            edit.name = serverName;
            edit.avatarUrl = serverIcon;
            nameField.value = serverName;
            avatarField.value = serverIcon;
          },
        }),
        button('Clear avatar', { kind: 'ghost', icon: 'x', small: true, disabled: st.webhookBusy, onclick: () => clearAvatar(webhook) }),
        button('Cancel', { kind: 'ghost', small: true, onclick: cancelEdit })));
  }

  function webhookRow(webhook) {
    const editing = String(st.webhookEditing) === String(webhook.id);
    const ownerId = String(webhook.ownerId ?? '');
    const mine = ownerId && ownerId === String(ctx.me.user.id);
    return h('article', { class: 'webhook-card', style: { border: '1px solid var(--line)', background: 'var(--panel)' } },
      h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px 14px', padding: '12px 16px' } },
        h('img', { src: webhookAvatar(webhook), alt: '', style: { width: '40px', height: '40px', borderRadius: '50%', objectFit: 'cover', flex: 'none' } }),
        h('div', { style: { minWidth: '0', flex: '1' } },
          h('p', { style: { fontWeight: '600', lineHeight: '1.3' } }, webhook.name ?? 'Webhook'),
          h('p', { class: 'muted', style: { fontSize: '13px' } }, channelLabel(ctx, webhook.channelId))),
        h('div', { style: { display: 'inline-flex', flexWrap: 'wrap', gap: '6px' } },
          webhook.botOwned || webhook.managed
            ? h('span', { class: 'badge badge-info' }, 'Created by Melon')
            : mine
              ? h('span', { class: 'badge badge-muted' }, 'Created by you')
              : h('span', { class: 'badge badge-muted' }, 'Webhook')),
        h('div', { class: 'action-row' },
          button('Send embed', {
            kind: 'secondary',
            icon: 'megaphone',
            small: true,
            onclick: () => selectWebhookForSend?.(webhook),
          }),
          button(editing ? 'Close' : 'Edit', {
            kind: 'ghost',
            icon: editing ? 'chevron-up' : 'pencil',
            small: true,
            onclick: () => (editing ? cancelEdit() : beginEdit(webhook)),
          }),
          button('Delete', {
            kind: 'ghost',
            icon: 'trash-2',
            small: true,
            disabled: st.webhookBusy,
            onclick: () => deleteWebhook(webhook),
          }))),
      editing && st.webhookEdit && editDrawer(webhook));
  }

  const listSection = h('section', { class: 'group' },
    h('header', { class: 'group-head' },
      h('h2', { class: 'group-title pixel' }, 'Webhooks in this server'),
      h('p', { class: 'group-intro' }, `${number(st.webhooks.length)} webhook${st.webhooks.length === 1 ? '' : 's'} available to the Embed Studio.`)),
    h('div', { class: 'group-body' },
      st.webhooksError && h('div', { class: 'field field-stacked' },
        alert('error', 'triangle-alert', st.webhooksError, ' ', button('Retry', { kind: 'ghost', small: true, onclick: () => loadWebhooks() }))),
      st.webhooksLoading && h('div', { class: 'field field-stacked' }, skeleton()),
      !st.webhooksLoading && !st.webhooksError && st.webhooks.length === 0 && h('div', { class: 'field field-stacked' },
        h('p', { class: 'empty' }, 'No webhooks yet. Create one above to post with a custom name and picture.')),
      !st.webhooksLoading && st.webhooks.map((webhook) => h('div', { class: 'field field-stacked', style: { padding: '0' } }, webhookRow(webhook)))));

  return h('div', { style: { display: 'grid', gap: '16px' } },
    createGroup,
    listSection);
}
