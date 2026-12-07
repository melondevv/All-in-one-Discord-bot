// The approval queue's buttons and forms: approve, deny, ask for more evidence, change the
// punishment or escalate a request. Everything is stored and checked in src/approvals.js, so the
// same request can be handled from the dashboard without the two paths ever disagreeing.
import {
  ActionRowBuilder,
  Events,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import {
  actOnApproval,
  canApproveRequest,
  getApproval,
  getApprovalConfig,
  processApprovalTimers,
  punishmentLabel,
} from '../approvals.js';
import { note, theme } from '../theme.js';
import { parseDuration, UserError } from '../util.js';

const MAX_TIMEOUT = 28 * 86_400_000;

// What each button asks src/approvals.js to do. "evidence" is the button name, the action is longer.
const BUTTON_ACTIONS = {
  approve: 'approve',
  deny: 'deny',
  evidence: 'request_evidence',
  modify: 'modify',
  escalate: 'escalate',
};

const SLOT_FOR = {
  approve: 'success',
  deny: 'error',
  request_evidence: 'case',
  modify: 'warning',
  escalate: 'warning',
};

const TONE_FOR = {
  approve: 'success',
  deny: 'error',
  request_evidence: 'info',
  modify: 'warning',
  escalate: 'warning',
};

// "ban 7d" -> { actions: ['ban'], durationMs: 604800000 }. The action word is required, the length
// only where it makes sense.
const ACTION_WORDS = {
  ban: 'ban',
  ban_request: 'ban',
  tempban: 'tempban',
  temp: 'tempban',
  kick: 'kick',
  timeout: 'timeout',
  mute: 'timeout',
  warn: 'warn',
  warning: 'warn',
  softban: 'softban',
};

export function parsePunishmentInput(input) {
  const text = String(input ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!text) throw new UserError('Write the new punishment, like "ban 7d" or "timeout 1h".');
  const [word, ...rest] = text.split(' ');
  const action = ACTION_WORDS[word];
  if (!action) throw new UserError('Start with ban, tempban, kick, timeout or warn.');
  const durationText = rest.join('');
  const durationMs = durationText ? parseDuration(durationText) : null;
  if (durationText && !durationMs) throw new UserError('Use a length like 30m, 12h or 7d after the action.');
  if ((action === 'timeout' || action === 'tempban') && !durationMs) {
    throw new UserError(action === 'timeout' ? 'Add how long, like "timeout 1h".' : 'Add how long, like "tempban 7d".');
  }
  if (action === 'timeout' && durationMs > MAX_TIMEOUT) throw new UserError('The longest timeout is 28d.');
  return { actions: [action], durationMs };
}

function requestId(args) {
  const id = Number.parseInt(String(args?.[0] ?? ''), 10);
  if (!Number.isInteger(id) || id <= 0) throw new UserError('That approval request is out of date.');
  return id;
}

function titleOf(request) {
  return `${request.caseRef} for **${request.targetName || request.targetId || 'a member'}**`;
}

// Doesn't show a form to someone who could not use it anyway.
function ensureApprover(interaction, request) {
  const check = canApproveRequest(interaction.member, getApprovalConfig(interaction.guildId), request);
  if (!check.allowed) throw new UserError(check.reason);
}

function field(interaction, id) {
  try {
    return interaction.fields.getTextInputValue(id).trim();
  } catch {
    return '';
  }
}

function modal(action, request, { title, label, value = '', placeholder = '', paragraph = true, required = true }) {
  const input = new TextInputBuilder()
    .setCustomId('value')
    .setLabel(label)
    .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setMaxLength(paragraph ? 1000 : 100)
    .setRequired(required);
  if (value) input.setValue(value.slice(0, paragraph ? 1000 : 100));
  if (placeholder) input.setPlaceholder(placeholder.slice(0, 100));
  return new ModalBuilder()
    .setCustomId(`apprm:${action}:${request.id}`)
    .setTitle(title.slice(0, 45))
    .addComponents(new ActionRowBuilder().addComponents(input));
}

function denyModal(request) {
  return modal('deny', request, {
    title: `Deny ${request.caseRef}`,
    label: 'Why is this request denied?',
    placeholder: 'The requesting moderator is told this.',
  });
}

function evidenceModal(request) {
  return modal('evidence', request, {
    title: `Evidence for ${request.caseRef}`,
    label: 'What evidence is missing?',
    placeholder: 'The requesting moderator is asked for exactly this.',
  });
}

function modifyModal(request) {
  const wizard = new ModalBuilder()
    .setCustomId(`apprm:modify:${request.id}`)
    .setTitle(`Change ${request.caseRef}`.slice(0, 45));

  const punishment = new TextInputBuilder()
    .setCustomId('punishment')
    .setLabel('New punishment')
    .setStyle(TextInputStyle.Short)
    .setMaxLength(100)
    .setRequired(true)
    .setPlaceholder('For example: ban 7d, timeout 1h, kick or warn')
    .setValue(punishmentLabel(request.punishment, request.preset).slice(0, 100));

  const noteInput = new TextInputBuilder()
    .setCustomId('note')
    .setLabel('Note for the request (optional)')
    .setStyle(TextInputStyle.Paragraph)
    .setMaxLength(500)
    .setRequired(false)
    .setPlaceholder('Why it changed. Shown on the request.');

  wizard.addComponents(
    new ActionRowBuilder().addComponents(punishment),
    new ActionRowBuilder().addComponents(noteInput),
  );
  return wizard;
}

function summaryText(result) {
  const request = result.request;
  const approvals = Array.isArray(request.approvals) ? request.approvals.length : 0;
  const needed = Number(result.requiredApprovals ?? request.requiredApprovals) || 1;
  if (result.action === 'approve') {
    if (!result.finalised) {
      const left = Math.max(1, needed - approvals);
      return `Your approval is recorded. ${left} more approval${left === 1 ? '' : 's'} needed before the punishment runs.`;
    }
    return result.caseId
      ? `Approved and applied as case #${result.caseId}.`
      : 'Approved and applied.';
  }
  if (result.action === 'deny') return 'Denied. The requesting moderator was told why.';
  if (result.action === 'request_evidence') return 'Asked the requesting moderator for more evidence.';
  if (result.action === 'modify') return `Punishment changed to **${punishmentLabel(request.punishment, request.preset)}**.`;
  if (result.action === 'escalate') {
    return `Escalated. This request now needs ${needed} approval${needed === 1 ? '' : 's'}.`;
  }
  return 'Done.';
}

async function afterAction(interaction, result) {
  const t = theme(interaction.guildId);
  const tone = TONE_FOR[result.action] ?? 'primary';
  const slot = SLOT_FOR[result.action] ?? 'success';
  await interaction.editReply({ embeds: [note(t, slot, summaryText(result), tone)] });
}

async function onButton(interaction, args) {
  const action = String(args?.[0] ?? '').toLowerCase();
  const request = getApproval(interaction.guildId, requestId(args.slice(1)));
  if (!request) throw new UserError('That approval request no longer exists.');
  if (!BUTTON_ACTIONS[action]) throw new UserError('That button is out of date.');

  ensureApprover(interaction, request);

  if (action === 'deny') return interaction.showModal(denyModal(request));
  if (action === 'evidence') return interaction.showModal(evidenceModal(request));
  if (action === 'modify') return interaction.showModal(modifyModal(request));

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await actOnApproval(interaction.guild, interaction.member, request.id, {
    action: BUTTON_ACTIONS[action],
    reason: action === 'escalate' ? 'Escalated from the approval panel.' : null,
    escalateCount: action === 'escalate' ? 1 : undefined,
  });
  await afterAction(interaction, result);
}

async function onModal(interaction, args) {
  const action = String(args?.[0] ?? '').toLowerCase();
  const request = getApproval(interaction.guildId, requestId(args.slice(1)));
  if (!request) throw new UserError('That approval request no longer exists.');
  if (!['deny', 'evidence', 'modify'].includes(action)) throw new UserError('That form is out of date.');

  const value = field(interaction, action === 'modify' ? 'punishment' : 'value');
  const note = action === 'modify' ? field(interaction, 'note') : value;
  if (action !== 'modify' && !value) {
    throw new UserError(action === 'deny' ? 'Write why this request is denied.' : 'Write what evidence is missing.');
  }

  const modifiedPunishment = action === 'modify' ? parsePunishmentInput(value) : null;

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await actOnApproval(interaction.guild, interaction.member, request.id, {
    action: action === 'evidence' ? 'request_evidence' : action,
    reason: note || null,
    modifiedPunishment,
  });
  await afterAction(interaction, result);
}

// Both handlers: "appr:<button>:<id>" for buttons and "apprm:<form>:<id>" for the forms.
export const approvalComponent = {
  appr: onButton,
  apprm: onModal,
};

export default {
  name: 'Ban Approvals',
  slot: 'shield-check',
  module: 'moderation',
  commands: [],
  components: approvalComponent,

  register(client) {
    let timer = null;
    client.once(Events.ClientReady, () => {
      if (timer) clearInterval(timer);
      timer = setInterval(() => {
        processApprovalTimers(client).catch((error) => console.error('[approvals]', error));
      }, 60_000);
      timer.unref?.();
    });
  },
};
