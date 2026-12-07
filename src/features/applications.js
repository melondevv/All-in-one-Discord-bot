// Applications: /apply, panel entry points, a step-by-step wizard and staff review buttons.
// Every rule (open state, eligibility, answers, permissions, role safety) is enforced in
// src/applications.js; this module only draws the Discord side and calls it.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} from 'discord.js';
import {
  STATUS_LABELS,
  canReviewApplication,
  checkApplicantEligibility,
  findForm,
  getDraft,
  getForm,
  getPanel,
  getSubmission,
  isFormCurrentlyOpen,
  listForms,
  listOpenForms,
  reviewSubmission,
  saveDraft,
  submitApplication,
  validateAnswer,
  validateAnswers,
} from '../applications.js';
import { embed, note, reply, theme } from '../theme.js';
import { truncate, UserError } from '../util.js';

const TYPE_LABELS = {
  short: 'Short text',
  long: 'Long text',
  choice: 'Pick one',
  dropdown: 'Choose from a list',
};

// Live wizard state by guild, member and form. Answers also live in the draft table, so a restart
// loses nothing that was answered.
const WIZARDS = new Map();
const wizardKey = (guildId, userId, formId) => `${guildId}:${userId}:${formId}`;

const REVIEW_FIELDS = {
  accept: { label: 'Message to the applicant (optional)', required: false },
  deny: { label: 'Reason for the decision', required: true },
  info: { label: 'What information do you need?', required: true },
  note: { label: 'Staff note', required: true },
};

function loadForm(interaction, formId) {
  const form = getForm(interaction.guildId, formId);
  if (!form) throw new UserError('That application form no longer exists.');
  return form;
}

function currentQuestion(form, state) {
  const index = Math.min(Math.max(0, state.step), Math.max(0, form.questions.length - 1));
  return form.questions[index];
}

function wizardState(interaction, form) {
  const key = wizardKey(interaction.guildId, interaction.user.id, form.id);
  let state = WIZARDS.get(key);
  if (!state) {
    const draft = getDraft(interaction.guildId, form.id, interaction.user.id);
    state = {
      step: Math.min(Math.max(0, draft?.step ?? 0), Math.max(0, form.questions.length - 1)),
      answers: { ...(draft?.answers ?? {}) },
    };
    WIZARDS.set(key, state);
  }
  state.answers ??= {};
  state.step = Math.min(Math.max(0, state.step ?? 0), Math.max(0, form.questions.length - 1));
  return state;
}

function persistDraft(interaction, form, state) {
  if (!form.settings.allowDrafts) return;
  try {
    saveDraft(interaction.guildId, form.id, interaction.user.id, state.answers, state.step);
  } catch {
    // Drafts are a convenience; an application can always be finished without one.
  }
}

function textInput(question, value, customId) {
  const input = new TextInputBuilder()
    .setCustomId(customId)
    .setLabel(truncate(question.label, 45))
    .setStyle(question.type === 'long' ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setRequired(Boolean(question.required))
    .setMaxLength(Math.min(4000, Math.max(1, question.maxLength)));
  if (question.minLength > 0) input.setMinLength(Math.min(question.minLength, question.maxLength));
  if (question.placeholder) input.setPlaceholder(truncate(question.placeholder, 100));
  if (value) input.setValue(truncate(String(value), Math.min(4000, question.maxLength)));
  return input;
}

function buildApplicationModal(form, draftAnswers = {}) {
  const modal = new ModalBuilder()
    .setCustomId(`app:modal:${form.id}`)
    .setTitle(truncate(form.name, 45));
  for (const question of form.questions.slice(0, 5)) {
    modal.addComponents(
      new ActionRowBuilder().addComponents(textInput(question, draftAnswers[question.id], `q:${question.id}`)),
    );
  }
  return modal;
}

function buildQuestionModal(form, question, state) {
  return new ModalBuilder()
    .setCustomId(`app:wizmodal:${form.id}:${question.id}`)
    .setTitle(truncate(question.label, 45))
    .addComponents(
      new ActionRowBuilder().addComponents(textInput(question, state.answers[question.id], 'a')),
    );
}

function wizardAnswerRow(form, question, state) {
  const prefix = `app:wiz:${form.id}`;
  const chosen = state.answers[question.id];
  if (question.type === 'choice') {
    return new ActionRowBuilder().addComponents(
      question.options.slice(0, 5).map((option, index) => new ButtonBuilder()
        .setCustomId(`${prefix}:choice:${question.id}:${index}`)
        .setLabel(truncate(option, 80))
        .setStyle(chosen === option ? ButtonStyle.Success : ButtonStyle.Secondary)),
    );
  }
  if (question.type === 'dropdown') {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(`${prefix}:select:${question.id}`)
      .setPlaceholder(truncate(`Choose for "${question.label}"`, 150))
      .addOptions(question.options.slice(0, 25).map((option) => {
        const item = new StringSelectMenuOptionBuilder()
          .setLabel(truncate(option, 100))
          .setValue(truncate(option, 100));
        if (chosen === option) item.setDefault(true);
        return item;
      }));
    return new ActionRowBuilder().addComponents(menu);
  }
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:answer:${question.id}`)
      .setLabel(chosen ? 'Edit answer' : 'Write answer')
      .setStyle(ButtonStyle.Primary),
  );
}

function wizardNavRow(form, state, question) {
  const prefix = `app:wiz:${form.id}`;
  const answered = Boolean(state.answers[question.id]);
  const last = state.step >= form.questions.length - 1;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:back`)
      .setLabel('Back')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(state.step === 0),
    new ButtonBuilder()
      .setCustomId(`${prefix}:${answered ? 'clear' : 'skip'}`)
      .setLabel(answered ? 'Clear' : 'Skip')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!answered && question.required),
    new ButtonBuilder()
      .setCustomId(`${prefix}:save`)
      .setLabel('Save draft')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!form.settings.allowDrafts),
    new ButtonBuilder()
      .setCustomId(`${prefix}:${last ? 'submit' : 'next'}`)
      .setLabel(last ? 'Submit' : 'Next')
      .setStyle(last ? ButtonStyle.Success : ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${prefix}:cancel`)
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Danger),
  );
}

function wizardPayload(form, state, { notice = null } = {}) {
  const t = theme(form.guildId);
  const question = currentQuestion(form, state);
  const answer = state.answers[question.id] ?? '';
  const filled = form.questions.filter((item) => state.answers[item.id]).length;
  const fields = [
    { name: 'Progress', value: `Question ${state.step + 1} of ${form.questions.length} · ${filled} answered`, inline: true },
    { name: 'Kind', value: TYPE_LABELS[question.type] ?? question.type, inline: true },
    { name: 'Required', value: question.required ? 'Yes' : 'Only if it applies', inline: true },
  ];
  if (question.description) fields.push({ name: 'About this question', value: truncate(question.description, 1024) });
  if (answer) fields.push({ name: 'Your answer', value: truncate(answer, 1024) });

  return {
    embeds: [embed(t, {
      title: `${t.e('case')} ${form.name}`,
      text: notice ? `${notice}\n\n**${question.label}**` : `**${question.label}**`,
      fields,
      footer: true,
    })],
    components: [wizardAnswerRow(form, question, state), wizardNavRow(form, state, question)],
  };
}

function submittedEmbed(interaction, form, submission) {
  const t = theme(interaction.guildId);
  return embed(t, {
    tone: 'success',
    title: `${t.e('success')} Application sent`,
    text: `Your **${form.name}** application is in. Staff will review it soon.`,
    fields: [
      { name: 'Reference', value: submission.appCode, inline: true },
      { name: 'Status', value: 'Pending review', inline: true },
      { name: 'Form', value: form.name, inline: true },
    ],
    footer: true,
  });
}

// Starts an application: a single modal when the form fits in one, otherwise the wizard.
async function startApplication(interaction, form) {
  const eligibility = checkApplicantEligibility(interaction.guild, interaction.member, form);
  if (!eligibility.ok) throw new UserError(eligibility.reason);
  if (!form.questions.length) throw new UserError(`${form.name} has no questions yet.`);
  const draft = getDraft(interaction.guildId, form.id, interaction.user.id);
  const answers = draft?.answers ?? {};

  const simple = form.questions.length <= 5
    && form.questions.every((question) => question.type === 'short' || question.type === 'long');
  if (simple) {
    await interaction.showModal(buildApplicationModal(form, answers));
    return;
  }

  const state = {
    step: Math.min(Math.max(0, draft?.step ?? 0), form.questions.length - 1),
    answers: { ...answers },
  };
  WIZARDS.set(wizardKey(interaction.guildId, interaction.user.id, form.id), state);
  await reply(interaction, {
    ...wizardPayload(form, state, { notice: draft ? 'Your saved draft is loaded.' : null }),
    flags: MessageFlags.Ephemeral,
  });
}

async function handleApplicationModal(interaction, formId) {
  const form = loadForm(interaction, formId);
  const answers = {};
  for (const question of form.questions.slice(0, 5)) {
    let value = '';
    try {
      value = interaction.fields.getTextInputValue(`q:${question.id}`) ?? '';
    } catch {
      value = '';
    }
    answers[question.id] = value;
  }
  const checked = validateAnswers(form, answers);
  if (!checked.ok) throw new UserError(checked.reason);
  const submission = await submitApplication(interaction.guild, interaction.member, form.id, checked.answers);
  await reply(interaction, { embeds: [submittedEmbed(interaction, form, submission)], flags: MessageFlags.Ephemeral });
}

async function handleWizardModal(interaction, formId, questionId) {
  const form = loadForm(interaction, formId);
  const question = form.questions.find((item) => item.id === questionId);
  if (!question) throw new UserError('That question is no longer part of the form.');
  const state = wizardState(interaction, form);
  state.step = Math.max(0, form.questions.indexOf(question));
  let raw = '';
  try {
    raw = interaction.fields.getTextInputValue('a') ?? '';
  } catch {
    raw = '';
  }
  const checked = validateAnswer(question, raw);
  if (!checked.ok) throw new UserError(checked.reason);
  if (checked.value) state.answers[question.id] = checked.value;
  else delete state.answers[question.id];
  persistDraft(interaction, form, state);
  await interaction.update(wizardPayload(form, state));
}

// Sends the application, or jumps to the first question that still needs an answer.
async function finishWizard(interaction, form, state) {
  const checked = validateAnswers(form, state.answers);
  if (!checked.ok) {
    const index = form.questions.findIndex((question) => !validateAnswer(question, state.answers[question.id] ?? '').ok);
    if (index >= 0) state.step = index;
    await interaction.update(wizardPayload(form, state, { notice: `${theme(interaction.guildId).e('warning')} ${checked.reason}` }));
    return;
  }
  const submission = await submitApplication(interaction.guild, interaction.member, form.id, checked.answers);
  WIZARDS.delete(wizardKey(interaction.guildId, interaction.user.id, form.id));
  await interaction.update({ embeds: [submittedEmbed(interaction, form, submission)], components: [] });
}

async function handleWizard(interaction, formId, action, arg1, arg2) {
  const form = loadForm(interaction, formId);
  const state = wizardState(interaction, form);
  let question = currentQuestion(form, state);

  if (action === 'choice' || action === 'select' || action === 'answer') {
    const target = form.questions.find((item) => item.id === arg1);
    if (!target) throw new UserError('That question is no longer part of the form.');
    state.step = Math.max(0, form.questions.indexOf(target));
    question = target;
  }

  if (action === 'answer') {
    await interaction.showModal(buildQuestionModal(form, question, state));
    return;
  }
  if (action === 'choice') {
    const option = question.options[Number(arg2)];
    if (option === undefined) throw new UserError('Pick one of the listed options.');
    state.answers[question.id] = option;
    persistDraft(interaction, form, state);
    await interaction.update(wizardPayload(form, state));
    return;
  }
  if (action === 'select') {
    const value = String(interaction.values?.[0] ?? '');
    const checked = validateAnswer(question, value);
    if (!checked.ok) throw new UserError(checked.reason);
    if (checked.value) state.answers[question.id] = checked.value;
    else delete state.answers[question.id];
    persistDraft(interaction, form, state);
    await interaction.update(wizardPayload(form, state));
    return;
  }
  if (action === 'save') {
    persistDraft(interaction, form, state);
    await interaction.update(wizardPayload(form, state, {
      notice: form.settings.allowDrafts
        ? 'Draft saved. You can pick it up later with the same form.'
        : 'Drafts are turned off for this form, so nothing was saved. Keep going to finish.',
    }));
    return;
  }
  if (action === 'cancel') {
    WIZARDS.delete(wizardKey(interaction.guildId, interaction.user.id, form.id));
    const t = theme(interaction.guildId);
    await interaction.update({
      embeds: [note(t, 'unlock', form.settings.allowDrafts
        ? `Application cancelled. Your draft is saved, so you can start again later.`
        : 'Application cancelled. Nothing was saved.')],
      components: [],
    });
    return;
  }
  if (action === 'clear') {
    delete state.answers[question.id];
    persistDraft(interaction, form, state);
    await interaction.update(wizardPayload(form, state));
    return;
  }
  if (action === 'back') {
    state.step = Math.max(0, state.step - 1);
    persistDraft(interaction, form, state);
    await interaction.update(wizardPayload(form, state));
    return;
  }

  // Next, skip and submit all move forward; the last question submits instead of advancing.
  const last = state.step >= form.questions.length - 1;
  if (action === 'next' || action === 'submit' || action === 'skip') {
    if (action !== 'skip') {
      const checked = validateAnswer(question, state.answers[question.id] ?? '');
      if (!checked.ok) throw new UserError(checked.reason);
    }
    if (!last) {
      state.step += 1;
      persistDraft(interaction, form, state);
      await interaction.update(wizardPayload(form, state));
      return;
    }
    await finishWizard(interaction, form, state);
    return;
  }
  throw new UserError('That application step is out of date. Run /apply to start again.');
}

async function handlePanelPick(interaction, panelId) {
  const panel = getPanel(interaction.guildId, panelId);
  if (!panel) throw new UserError('This application panel is out of date. Ask an admin to publish it again.');
  const formId = Number(interaction.values?.[0]);
  if (!panel.formIds.includes(formId)) throw new UserError('That form is not part of this panel.');
  await startApplication(interaction, loadForm(interaction, formId));
}

async function handleChoose(interaction) {
  const form = loadForm(interaction, Number(interaction.values?.[0]));
  await startApplication(interaction, form);
}

// Shows the picker from /apply when more than one form is open.
async function askWhichForm(interaction, forms) {
  const t = theme(interaction.guildId);
  const menu = new StringSelectMenuBuilder()
    .setCustomId('app:choose')
    .setPlaceholder('Choose an application form')
    .addOptions(forms.slice(0, 25).map((form) => new StringSelectMenuOptionBuilder()
      .setLabel(truncate(form.name, 100))
      .setValue(String(form.id))
      .setDescription(truncate(form.description || 'Open now', 100))));
  await reply(interaction, {
    embeds: [note(t, 'case', 'Which application would you like to start?')],
    components: [new ActionRowBuilder().addComponents(menu)],
    flags: MessageFlags.Ephemeral,
  });
}

async function handleReviewButton(interaction, action, submissionId) {
  const submission = getSubmission(interaction.guildId, submissionId);
  if (!submission) throw new UserError('That application no longer exists.');
  if (!canReviewApplication(interaction.member, submission.form)) {
    throw new UserError('Only application reviewers can do that.');
  }
  const t = theme(interaction.guildId);

  if (action === 'review') {
    const result = await reviewSubmission(interaction.guild, interaction.member, submission.id, { action: 'under_review' });
    await reply(interaction, {
      embeds: [note(t, 'success', `${result.submission.appCode} is now under review.`, 'success')],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (action === 'assign') {
    if (submission.status === 'accepted' || submission.status === 'denied') {
      throw new UserError(`${submission.appCode} is already decided, so it cannot be assigned.`);
    }
    const menu = new UserSelectMenuBuilder()
      .setCustomId(`app:revassign:${submission.id}`)
      .setPlaceholder('Pick the reviewer to assign');
    await reply(interaction, {
      embeds: [note(t, 'user', `Assign **${submission.appCode}** to a reviewer.`)],
      components: [new ActionRowBuilder().addComponents(menu)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const fields = REVIEW_FIELDS[action];
  if (!fields) throw new UserError('That review action is not supported.');
  const title = action === 'info' ? 'Request info' : `${action[0].toUpperCase()}${action.slice(1)}`;
  const modal = new ModalBuilder()
    .setCustomId(`app:revmodal:${action}:${submission.id}`)
    .setTitle(truncate(`${submission.appCode} · ${title}`, 45))
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('reason')
          .setLabel(fields.label)
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(fields.required)
          .setMaxLength(1000),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('note')
          .setLabel('Internal note (optional)')
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(false)
          .setMaxLength(1000),
      ),
    );
  await interaction.showModal(modal);
}

async function handleReviewModal(interaction, action, submissionId) {
  const fields = REVIEW_FIELDS[action];
  if (!fields) throw new UserError('That review action is not supported.');
  const read = (id) => {
    try {
      return interaction.fields.getTextInputValue(id)?.trim() ?? '';
    } catch {
      return '';
    }
  };
  const reason = read('reason');
  const internalNote = read('note');
  const result = await reviewSubmission(interaction.guild, interaction.member, submissionId, {
    action: action === 'info' ? 'request_info' : action,
    reason: action === 'note' ? '' : reason,
    note: action === 'note' ? reason : internalNote,
  });

  const t = theme(interaction.guildId);
  const lines = [`**${result.submission.appCode}** is now **${STATUS_LABELS[result.submission.status] ?? result.submission.status}**.`];
  if (result.appliedRoles.length) lines.push(`Roles given: ${result.appliedRoles.map((id) => `<@&${id}>`).join(', ')}`);
  if (result.removedRoles.length) lines.push(`Roles removed: ${result.removedRoles.map((id) => `<@&${id}>`).join(', ')}`);
  if (result.failedRoles.length) {
    lines.push('Roles not given:');
    for (const failure of result.failedRoles.slice(0, 5)) {
      lines.push(`• ${failure.roleName ? `**${failure.roleName}** — ` : ''}${failure.reason}`);
    }
  }
  if (result.submission.status === 'accepted' || result.submission.status === 'denied' || action === 'info') {
    lines.push(result.dmSent ? 'The applicant was sent a DM.' : "The applicant couldn't be sent a DM.");
  }

  await reply(interaction, {
    embeds: [note(t, 'success', lines.join('\n'), 'success')],
    flags: MessageFlags.Ephemeral,
  });
}

async function handleAssign(interaction, submissionId) {
  const assigneeId = String(interaction.values?.[0] ?? '');
  if (!assigneeId) throw new UserError('Pick the staff member to assign.');
  const result = await reviewSubmission(interaction.guild, interaction.member, submissionId, {
    action: 'assign',
    assigneeId,
  });
  await interaction.update({
    embeds: [note(theme(interaction.guildId), 'success', `**${result.submission.appCode}** is assigned to <@${assigneeId}>.`, 'success')],
    components: [],
  });
}

const apply = {
  data: new SlashCommandBuilder()
    .setName('apply')
    .setDescription('Apply to the server with an application form')
    .addStringOption((option) => option
      .setName('form')
      .setDescription('Which application form')
      .setAutocomplete(true)),
  async autocomplete(interaction) {
    const focused = interaction.options.getFocused().toLowerCase();
    const forms = listOpenForms(interaction.guildId);
    const matches = forms
      .filter((form) => form.name.toLowerCase().includes(focused))
      .slice(0, 25)
      .map((form) => ({ name: truncate(form.name, 100), value: String(form.id) }));
    await interaction.respond(matches);
  },
  async run(interaction) {
    const forms = listForms(interaction.guildId);
    if (!forms.length) {
      throw new UserError('No application forms are set up here yet. An admin can add one in the dashboard.');
    }
    const query = interaction.options.getString('form');
    if (query) {
      const form = findForm(interaction.guildId, query);
      if (!form) throw new UserError('No application form matched that name or number.');
      await startApplication(interaction, form);
      return;
    }
    const open = forms.filter((form) => isFormCurrentlyOpen(form));
    if (!open.length) {
      throw new UserError(forms.length === 1
        ? `${forms[0].name} is closed right now.`
        : 'All applications are closed right now.');
    }
    if (open.length === 1) {
      await startApplication(interaction, open[0]);
      return;
    }
    await askWhichForm(interaction, open);
  },
};

async function onComponent(interaction, args) {
  const [action] = args;
  if (!interaction.inGuild() || !interaction.guild) {
    throw new UserError('Applications only work inside a server.');
  }
  switch (action) {
    case 'start':
      await startApplication(interaction, loadForm(interaction, args[1]));
      return;
    case 'pick':
      await handlePanelPick(interaction, args[1]);
      return;
    case 'choose':
      await handleChoose(interaction);
      return;
    case 'modal':
      await handleApplicationModal(interaction, args[1]);
      return;
    case 'wiz':
      await handleWizard(interaction, args[1], args[2], args[3], args[4]);
      return;
    case 'wizmodal':
      await handleWizardModal(interaction, args[1], args[2]);
      return;
    case 'rev':
      await handleReviewButton(interaction, args[1], args[2]);
      return;
    case 'revmodal':
      await handleReviewModal(interaction, args[1], args[2]);
      return;
    case 'revassign':
      await handleAssign(interaction, args[1]);
      return;
    default:
      return;
  }
}

export default {
  name: 'Applications',
  slot: 'file-text',
  module: 'applications',
  commands: [apply],
  components: { app: onComponent },
};
