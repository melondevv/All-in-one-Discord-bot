// Workflows v2 (#68): the event-driven workflow engine and its dry-run simulator.
//
// v1 workflows stay in the guild settings and keep running from features/workflows.js. This module adds
// an extended set in the kv table, keyed `workflows_v2:<guildId>`, whose triggers are the domain events
// from event-bus.js. listWorkflowsV2() returns both, marked `source: 'v2'` or `source: 'legacy'`.
//
// Two rules shape the engine:
// 1. simulateWorkflow() never touches Discord: planning and executing an action are separate
//    functions, and the simulator only calls the planner, so it cannot send or change anything.
// 2. A role is only handed out when givenRoleProblem() says it may be, both when an action is planned
//    and again when it really executes, together with the bot's own role position.
import { randomBytes } from 'node:crypto';
import { Events, PermissionFlagsBits } from 'discord.js';
import { db, kv, sql } from './db.js';
import { emitEvent, onEvent } from './event-bus.js';
import { getGuild } from './settings.js';
import { fill, givenRoleProblem, memberVars, truncate, UserError } from './util.js';

// The same columns as migration v6, additive only, so the module also works before migrations run.
db.exec(`
  CREATE TABLE IF NOT EXISTS workflow_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL, workflow TEXT NOT NULL, trigger_type TEXT, trigger_id TEXT,
    status TEXT NOT NULL DEFAULT 'running', steps_json TEXT NOT NULL DEFAULT '[]', error TEXT,
    started_at INTEGER NOT NULL, finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_workflow_runs_guild ON workflow_runs (guild_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow ON workflow_runs (guild_id, workflow, id DESC);
`);

export const TRIGGERS_V2 = Object.freeze([
  'case.created', 'member.join', 'ticket.closed', 'report.created',
  'appeal.submitted', 'webhook.incoming', 'message', 'reaction', 'schedule',
]);
export const CONDITION_TYPES_V2 = Object.freeze([
  'hasRole', 'lacksRole', 'channel', 'contains', 'accountAge', 'fieldEquals', 'fieldMatches',
]);
export const ACTION_TYPES_V2 = Object.freeze([
  'send', 'dm', 'addRole', 'removeRole', 'log', 'emitWebhook', 'createCaseNote',
]);
export const WORKFLOW_V2_LIMITS = Object.freeze({ maxWorkflows: 50, maxConditions: 10, maxActions: 10, runHistory: 200 });

// v1 wrote `join`; the bus writes `member.joined`. Both mean the same trigger.
const ALIASES = Object.freeze({ join: 'member.join', 'member.joined': 'member.join' });
const STORE = 'workflows_v2:';
const { maxWorkflows: MAX_WORKFLOWS, maxConditions: MAX_CONDITIONS, maxActions: MAX_ACTIONS, runHistory: RUN_HISTORY } = WORKFLOW_V2_LIMITS;
const MAX_TEXT = 2_000;
const MAX_DEPTH = 3;
const COOLDOWN_MS = 5_000;
const CASE_NOTE_LIMIT = 500;
const NO_PINGS = { parse: ['users', 'roles'] };
const pass = (detail) => ({ passed: true, detail });
const fail = (detail) => ({ passed: false, detail });
const warn = (guildId, error) => console.warn(`[workflows-v2] ${guildId}: ${error?.message ?? error}`);
const str = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const idOf = (value) => (/^\d{17,20}$/.test(String(value ?? '').trim()) ? String(value).trim() : null);
const intOf = (value, min, max, fallback) => {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
};
const triggerOf = (value) => ALIASES[str(value, 80)] ?? str(value, 80);
const guildIdOf = (value) => {
  const guild = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!guild) throw new UserError('Pick a server first.');
  if (guild.length > 32) throw new UserError('That server ID is not valid.');
  return guild;
};
const jsonOf = (value) => {
  try {
    return JSON.stringify(value ?? {}) ?? '{}';
  } catch {
    return '{}';
  }
};
const parseJson = (text, fallback) => {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

// ---- Storage -----------------------------------------------------------------------------------

const storedWorkflows = (guildId) => {
  const raw = kv.get(STORE + guildId);
  return Array.isArray(raw) ? raw.filter((entry) => entry && typeof entry === 'object') : [];
};

// v1 definitions, shaped like a v2 workflow and read-only here: editing them stays in the settings.
function legacyWorkflows(guildId) {
  const items = getGuild(guildId)?.workflows?.items;
  return (Array.isArray(items) ? items : []).map((item, index) => ({
    id: `legacy:${index}`, name: str(item?.name, 80) || `Workflow ${index + 1}`, enabled: Boolean(item?.enabled),
    trigger: triggerOf(item?.trigger), channel: idOf(item?.channel), contains: str(item?.contains),
    messageId: idOf(item?.messageId), emoji: str(item?.emoji, 100), interval: intOf(item?.interval, 5, 10_080, 15),
    conditions: Array.isArray(item?.conditions) ? item.conditions.map((condition) => ({ ...condition })) : [],
    actions: Array.isArray(item?.actions) ? item.actions.map((action) => ({ ...action })) : [],
    createdAt: null, updatedAt: null, legacy: true, source: 'legacy',
  }));
}

export function listWorkflowsV2(guildId) {
  const guild = guildIdOf(guildId);
  return [...storedWorkflows(guild).map((workflow) => ({ ...workflow, source: 'v2' })), ...legacyWorkflows(guild)];
}

export function saveWorkflowV2(guildId, input) {
  const guild = guildIdOf(guildId);
  const list = storedWorkflows(guild);
  const existing = typeof input?.id === 'string' ? list.find((workflow) => workflow.id === input.id) ?? null : null;
  const workflow = cleanWorkflow(input, { strict: true, existing });
  if (!existing && list.length >= MAX_WORKFLOWS) {
    throw new UserError(`This server already has ${MAX_WORKFLOWS} workflows. Delete one first.`);
  }
  kv.set(STORE + guild, existing ? list.map((entry) => (entry.id === workflow.id ? workflow : entry)) : [...list, workflow]);
  return { ...workflow, source: 'v2' };
}

export function deleteWorkflowV2(guildId, workflowId) {
  const guild = guildIdOf(guildId);
  const id = str(workflowId, 64);
  if (!id) throw new UserError('Pick a workflow to delete.');
  if (id.startsWith('legacy:')) throw new UserError('That workflow comes from the classic workflow settings. Delete it there.');
  const list = storedWorkflows(guild);
  const next = list.filter((workflow) => workflow.id !== id);
  if (next.length === list.length) throw new UserError('That workflow was not found.');
  kv.set(STORE + guild, next);
  return { deleted: true, id };
}

function findWorkflow(guildId, workflowId) {
  const id = str(workflowId, 64);
  if (!id) throw new UserError('Pick a workflow to simulate.');
  const found = id.startsWith('legacy:')
    ? legacyWorkflows(guildId)[Number.parseInt(id.slice(7), 10)]
    : storedWorkflows(guildId).find((workflow) => workflow.id === id);
  if (!found) throw new UserError('That workflow was not found.');
  return found;
}

// ---- Definitions -------------------------------------------------------------------------------

function cleanCondition(input, strict) {
  const type = str(input?.type, 40);
  if (!CONDITION_TYPES_V2.includes(type)) {
    if (strict) throw new UserError(`"${type || 'no type'}" is not a condition this engine knows. Use one of: ${CONDITION_TYPES_V2.join(', ')}.`);
    return { type: type || 'unknown' };
  }
  return {
    type, role: idOf(input?.role), channel: idOf(input?.channel), text: str(input?.text),
    days: intOf(input?.days, 0, 3_650, 7), field: str(input?.field, 80),
    value: str(input?.value), pattern: str(input?.pattern),
  };
}

function cleanAction(input, strict) {
  const type = str(input?.type, 40);
  if (!ACTION_TYPES_V2.includes(type)) {
    if (strict) throw new UserError(`"${type || 'no type'}" is not an action this engine knows. Use one of: ${ACTION_TYPES_V2.join(', ')}.`);
    return { type: type || 'unknown' };
  }
  const caseId = Number(input?.caseId);
  return {
    type, channel: idOf(input?.channel), message: str(input?.message, MAX_TEXT), role: idOf(input?.role),
    event: str(input?.event, 80), note: str(input?.note, MAX_TEXT),
    caseId: Number.isSafeInteger(caseId) && caseId > 0 ? caseId : null,
  };
}

// Turns a stored or submitted definition into the one shape the engine reads. `strict` is on when
// saving (plain-word errors); the simulator uses the lenient form, so a half-finished draft still
// produces a trace instead of an exception.
function cleanWorkflow(input, { strict = true, existing = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('A workflow must be an object.');
  const base = existing && typeof existing === 'object' ? existing : {};
  const trigger = triggerOf(input.trigger ?? base.trigger ?? 'message');
  if (strict && !TRIGGERS_V2.includes(trigger)) {
    throw new UserError(`"${trigger || 'no trigger'}" is not a trigger this engine knows. Use one of: ${TRIGGERS_V2.join(', ')}.`);
  }
  const conditions = Array.isArray(input.conditions) ? input.conditions : Array.isArray(base.conditions) ? base.conditions : [];
  const actions = Array.isArray(input.actions) ? input.actions : Array.isArray(base.actions) ? base.actions : [];
  if (strict && conditions.length > MAX_CONDITIONS) throw new UserError(`A workflow can have at most ${MAX_CONDITIONS} conditions.`);
  if (strict && actions.length > MAX_ACTIONS) throw new UserError(`A workflow can have at most ${MAX_ACTIONS} actions.`);

  const workflow = {
    id: (base.id ?? (strict ? '' : str(input.id, 64))) || `wf_${randomBytes(6).toString('hex')}`,
    name: str(input.name ?? base.name, 80) || 'New workflow',
    enabled: input.enabled === undefined ? Boolean(base.enabled) : Boolean(input.enabled),
    trigger, channel: idOf(input.channel ?? base.channel), contains: str(input.contains ?? base.contains),
    messageId: idOf(input.messageId ?? base.messageId), emoji: str(input.emoji ?? base.emoji, 100),
    interval: intOf(input.interval ?? base.interval, 5, 10_080, 15),
    conditions: conditions.slice(0, MAX_CONDITIONS).map((condition) => cleanCondition(condition, strict)),
    actions: actions.slice(0, MAX_ACTIONS).map((action) => cleanAction(action, strict)),
    createdAt: Number(base.createdAt) || Date.now(), updatedAt: Date.now(),
  };
  if (strict) validateForSave(workflow);
  return workflow;
}

// What the schema cannot check: an action needs its target, and a trigger without a member cannot use
// member conditions. A disabled workflow may be unfinished, exactly like v1.
function validateForSave(workflow) {
  if (!workflow.enabled) return;
  const label = `Workflow ${workflow.name}`;
  const need = (condition, message) => {
    if (condition) throw new UserError(`${label}: ${message}`);
  };
  const has = (types, list) => list.some((entry) => types.includes(entry.type));

  need(!workflow.actions.length, 'add at least one action, or switch the workflow off.');
  if (workflow.trigger === 'schedule') {
    need(has(['hasRole', 'lacksRole', 'accountAge'], workflow.conditions), 'a scheduled workflow has no member, so role and account age conditions cannot work.');
    need(has(['dm', 'addRole', 'removeRole'], workflow.actions), 'a scheduled workflow has no member, so it cannot send a DM or change a role.');
  }
  if (workflow.trigger === 'member.join' && has(['channel', 'contains'], workflow.conditions)) {
    throw new UserError(`${label}: joining has no message or channel, so only role, account age and field conditions work.`);
  }
  if (workflow.trigger === 'reaction' && has(['contains'], workflow.conditions)) {
    throw new UserError(`${label}: a reaction has no message text, so "message contains" cannot be checked.`);
  }

  for (const { type, role, channel, text, field, pattern } of workflow.conditions) {
    need((type === 'hasRole' || type === 'lacksRole') && !role, `pick the role for the "${type}" condition.`);
    need(type === 'channel' && !channel, 'pick the channel for the "channel" condition.');
    need(type === 'contains' && !text, 'type the text the message must contain.');
    need((type === 'fieldEquals' || type === 'fieldMatches') && !field, 'type the event field to check, like data.reason.');
    need(type === 'fieldMatches' && !pattern, 'type the pattern the field must match.');
  }
  for (const action of workflow.actions) {
    const { type } = action;
    need((type === 'send' || type === 'log' || type === 'dm') && !action.message, `write the message for the "${type}" action.`);
    need(type === 'send' && !action.channel, 'pick the channel for the "post a message" action.');
    need((type === 'addRole' || type === 'removeRole') && !action.role, `pick the role for the "${type}" action.`);
    need(type === 'emitWebhook' && !action.event, 'type the event name for the "emit event" action.');
    need(type === 'createCaseNote' && !action.note && !action.message, 'write the note for the "case note" action.');
  }
}

// ---- Context -----------------------------------------------------------------------------------

function eventShape(input, guildId, fallbackType) {
  const source = input && typeof input === 'object' ? input : {};
  const optionalId = (value) => (value === undefined || value === null ? null : String(value));
  return {
    id: Number(source.id) || 0, type: str(source.type, 80) || triggerOf(fallbackType), guildId,
    actorId: optionalId(source.actorId),
    actorName: source.actorName === undefined || source.actorName === null ? null : str(source.actorName, 100),
    targetId: optionalId(source.targetId), summary: str(source.summary, 500),
    data: source.data && typeof source.data === 'object' && !Array.isArray(source.data) ? source.data : {},
    createdAt: Number(source.createdAt) || Date.now(),
  };
}

function contextFor(guildId, event, options = {}) {
  const guild = options.guild ?? options.client?.guilds?.cache?.get?.(guildId) ?? null;
  const member = options.member ?? null;
  const roleIds = [options.roleIds, member?.roles?.cache ? [...member.roles.cache.keys()] : null, event.data.roleIds]
    .find((value) => Array.isArray(value)) ?? [];
  const account = options.accountCreatedAt ?? member?.user?.createdTimestamp
    ?? (Number.isFinite(Number(event.data.accountCreatedAt)) ? Number(event.data.accountCreatedAt) : null);

  return {
    guildId, guild, member, roleIds: new Set(roleIds.map(String)),
    memberId: options.memberId ?? member?.id ?? event.targetId ?? event.actorId ?? null,
    channelId: options.channelId ?? (typeof event.data.channelId === 'string' ? event.data.channelId : null),
    content: String(options.content ?? event.data.content ?? event.summary ?? ''),
    accountCreatedAt: Number.isFinite(account) ? Number(account) : null,
    now: Number(options.now) || Date.now(), event, roles: options.roles ?? null, dryRun: Boolean(options.dryRun),
  };
}

// A bus event already carries the ids a context needs; the member is used when it is cached.
function contextFromEvent(guildId, event, client) {
  const guild = client?.guilds?.cache?.get?.(guildId) ?? null;
  const data = event.data ?? {};
  const memberId = data.userId ?? data.memberId ?? event.targetId ?? event.actorId ?? null;
  return contextFor(guildId, eventShape(event, guildId, event.type), {
    client, guild, member: memberId ? guild?.members?.cache?.get?.(String(memberId)) ?? null : null,
    memberId, roleIds: Array.isArray(data.roleIds) ? data.roleIds : undefined,
    channelId: data.channelId, content: data.content,
  });
}

// ---- Trigger matching and conditions -----------------------------------------------------------

function emojiMatches(wanted, actual) {
  const code = str(wanted, 100);
  if (!code) return true;
  const custom = /^<(a?):(\w{2,32}):(\d{17,20})>$/.exec(code);
  const name = actual?.name ?? (typeof actual === 'string' ? actual : '');
  return custom ? String(actual?.id ?? '') === custom[3] : String(name) === code;
}

function triggerMatches(workflow, ctx) {
  const trigger = triggerOf(workflow.trigger);
  if (!trigger || triggerOf(ctx.event.type) !== trigger) return false;
  if (trigger === 'message') {
    if (workflow.channel && String(workflow.channel) !== ctx.channelId) return false;
    const needle = str(workflow.contains).toLowerCase();
    if (needle && !ctx.content.toLowerCase().includes(needle)) return false;
  }
  if (trigger === 'reaction') {
    const data = ctx.event.data ?? {};
    if (workflow.messageId && String(workflow.messageId) !== String(data.messageId ?? '')) return false;
    if (workflow.emoji && !emojiMatches(workflow.emoji, data.emoji)) return false;
  }
  return true;
}

function readField(event, field) {
  let current = event;
  for (const part of str(field, 80).split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

const roleLabel = (ctx, roleId) => String(ctx.guild?.roles?.cache?.get?.(roleId)?.name ?? ctx.roles?.[roleId]?.name ?? `role ${roleId}`);
const channelLabel = (ctx, channelId) => {
  const name = ctx.guild?.channels?.cache?.get?.(channelId)?.name;
  return name ? `#${name}` : `channel ${channelId}`;
};
const memberLabel = (ctx) => ctx.member?.displayName ?? ctx.member?.user?.username ?? (ctx.memberId ? `member ${ctx.memberId}` : 'the member');

function fieldResult(ctx, condition, expected, test) {
  const field = str(condition.field, 80);
  if (!field) return fail('No event field was picked for this condition.');
  const actual = readField(ctx.event, field);
  if (actual === undefined) return fail(`This event has no "${field}" value.`);
  const text = typeof actual === 'object' ? jsonOf(actual) : String(actual);
  return test(text)
    ? pass(`"${field}" is "${truncate(text, 100)}".`)
    : fail(`"${field}" is "${truncate(text, 100)}", not "${truncate(expected, 100)}".`);
}

function evaluateCondition(condition, ctx) {
  const type = str(condition?.type, 40);
  switch (type) {
    case 'hasRole':
    case 'lacksRole': {
      if (!condition.role) return fail('No role was picked for this condition.');
      const name = roleLabel(ctx, condition.role);
      const has = ctx.roleIds.has(String(condition.role));
      if (type === 'hasRole') return has ? pass(`Has the ${name} role.`) : fail(`Does not have the ${name} role.`);
      return has ? fail(`Has the ${name} role, which this condition excludes.`) : pass(`Does not have the ${name} role.`);
    }
    case 'channel': {
      if (!condition.channel) return fail('No channel was picked for this condition.');
      const name = channelLabel(ctx, condition.channel);
      return ctx.channelId === String(condition.channel) ? pass(`Happened in ${name}.`) : fail(`Happened in another channel, not ${name}.`);
    }
    case 'contains': {
      const needle = str(condition.text);
      if (!needle) return fail('No text was picked for this condition.');
      return ctx.content.toLowerCase().includes(needle.toLowerCase())
        ? pass(`The message contains "${needle}".`)
        : fail(`The message does not contain "${needle}".`);
    }
    case 'accountAge': {
      if (!ctx.accountCreatedAt) return fail('This event has no member account to check.');
      const days = intOf(condition.days, 0, 3_650, 7);
      const age = Math.floor((ctx.now - ctx.accountCreatedAt) / 86_400_000);
      return age >= days ? pass(`The account is ${age} days old; it needs at least ${days}.`) : fail(`The account is ${age} days old; it needs at least ${days}.`);
    }
    case 'fieldEquals': {
      const value = str(condition.value);
      return fieldResult(ctx, condition, value, (text) => text === value);
    }
    case 'fieldMatches': {
      const pattern = str(condition.pattern);
      if (!pattern) return fail('No pattern was picked for this condition.');
      let regex;
      try {
        regex = new RegExp(pattern, 'i');
      } catch {
        return fail(`"${truncate(pattern, 60)}" is not a valid pattern.`);
      }
      return fieldResult(ctx, condition, pattern, (text) => regex.test(text));
    }
    default:
      return fail(`Unknown condition type "${type || '(none)'}".`);
  }
}

// ---- Roles -------------------------------------------------------------------------------------

const permissionMask = (list) => {
  if (!Array.isArray(list)) return null;
  let mask = 0n;
  for (const entry of list) {
    let flag = null;
    if (typeof entry === 'bigint') flag = entry;
    else if (typeof entry === 'number') flag = BigInt(entry);
    else if (typeof entry === 'string' && Object.hasOwn(PermissionFlagsBits, entry)) flag = BigInt(PermissionFlagsBits[entry]);
    if (flag !== null) mask |= flag;
  }
  return mask;
};

// A stand-in role built from the facts a simulation supplies, so givenRoleProblem can still judge it.
function simulatedRole(roleId, facts, guild) {
  const mask = permissionMask(facts?.permissions);
  return {
    id: roleId, name: str(facts?.name, 100) || `role ${roleId}`, managed: false,
    position: Number.isFinite(Number(facts?.position)) ? Number(facts.position) : 0,
    guild: { ownerId: guild?.ownerId ?? '0' },
    permissions: { bitfield: mask ?? 0n, has: (flag) => mask !== null && (mask & BigInt(flag)) === BigInt(flag) },
  };
}

// Resolves a role from the live server or from the simulated facts. `missing` means the role is known
// not to exist; a null role with a warning means it could not be checked.
function roleProbe(ctx, roleId) {
  const facts = ctx.roles && Object.hasOwn(ctx.roles, roleId) ? ctx.roles[roleId] : undefined;
  const live = ctx.guild?.roles?.cache?.get?.(roleId) ?? null;
  if (live) return { role: live };
  if (facts !== undefined) {
    if (!facts) return { missing: true };
    return {
      role: simulatedRole(roleId, facts, ctx.guild),
      warning: ctx.guild
        ? 'This role is simulated; the live server does not have it.'
        : 'This role is simulated; the live server was not checked.',
    };
  }
  return ctx.guild ? { missing: true } : { role: null, warning: 'The live server is not connected, so this role could not be checked.' };
}

function roleProblem(ctx, role) {
  const top = ctx.guild?.members?.me?.roles?.highest ?? null;
  const botProblem = top && typeof top.comparePositionTo === 'function' && top.comparePositionTo(role) <= 0
    ? `The ${role.name} role is not below my highest role, so I cannot change it.`
    : null;
  return givenRoleProblem(role) ?? botProblem;
}

// ---- Actions: planning (pure) and execution (side effects) -------------------------------------

const allowed = (preview, warning) => ({ wouldExecute: true, preview: truncate(preview, 300), ...(warning ? { warning } : {}) });
const blocked = (reason) => ({ wouldExecute: false, preview: 'Skipped.', reason });

function caseIdFor(action, ctx) {
  for (const value of [action?.caseId, ctx.event.data?.caseId, ctx.event.targetId]) {
    const number = Number(value);
    if (Number.isSafeInteger(number) && number > 0) return number;
  }
  return null;
}

function renderMessage(template, ctx) {
  const vars = {
    event: ctx.event.type, summary: ctx.event.summary ?? '',
    actor: ctx.event.actorId ? `<@${ctx.event.actorId}>` : '', actorId: ctx.event.actorId ?? '',
    target: ctx.event.targetId ? `<@${ctx.event.targetId}>` : '', targetId: ctx.event.targetId ?? '',
  };
  if (ctx.member?.user && ctx.member?.guild) Object.assign(vars, memberVars(ctx.member));
  for (const [key, value] of Object.entries(ctx.event.data ?? {})) {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) vars[`data.${key}`] = String(value);
  }
  return fill(String(template ?? ''), vars).slice(0, MAX_TEXT);
}

// What the action WOULD do. No Discord call, no role change, no emitted event: everything here reads
// only the context it was given, which is what makes the simulator safe.
function planAction(action, ctx) {
  const type = str(action?.type, 40);
  switch (type) {
    case 'send':
      if (!action.channel) return blocked('No channel is picked for this action.');
      if (!action.message) return blocked('No message is written for this action.');
      return allowed(`${channelLabel(ctx, action.channel)}: "${truncate(renderMessage(action.message, ctx), 200)}"`);
    case 'dm':
      if (!action.message) return blocked('No message is written for this action.');
      if (!ctx.memberId) return blocked('This event has no member to send a direct message to.');
      return allowed(`Direct message to ${memberLabel(ctx)}: "${truncate(renderMessage(action.message, ctx), 200)}"`);
    case 'addRole':
    case 'removeRole': {
      if (!action.role) return blocked('No role is picked for this action.');
      if (!ctx.memberId) return blocked('This event has no member whose roles can change.');
      const probe = roleProbe(ctx, action.role);
      if (probe.missing) return blocked(`The role ${action.role} is not in this server, so this action would be skipped.`);
      if (probe.role) {
        const problem = roleProblem(ctx, probe.role);
        if (problem) return blocked(problem);
        if (typeof ctx.member?.roles?.cache?.has === 'function') {
          const has = ctx.member.roles.cache.has(action.role);
          if (type === 'addRole' && has) return blocked(`The member already has the ${probe.role.name} role.`);
          if (type === 'removeRole' && !has) return blocked(`The member does not have the ${probe.role.name} role.`);
        }
      }
      const direction = type === 'addRole' ? ['Add', 'for'] : ['Remove', 'from'];
      return allowed(`${direction[0]} the ${probe.role?.name ?? `role ${action.role}`} role ${direction[1]} ${memberLabel(ctx)}.`, probe.warning);
    }
    case 'log': {
      if (!action.message) return blocked('No message is written for this action.');
      const message = truncate(renderMessage(action.message, ctx), 200);
      return allowed(action.channel ? `Log in ${channelLabel(ctx, action.channel)}: "${message}"` : `Log to the console: "${message}"`);
    }
    case 'emitWebhook':
      return action.event ? allowed(`Emit "${action.event}" to outgoing webhooks.`) : blocked('No event name is set for this action.');
    case 'createCaseNote': {
      const note = action.note || action.message;
      if (!note) return blocked('No note text is set for this action.');
      const caseId = caseIdFor(action, ctx);
      if (!caseId) return blocked('No case is picked for this action, and this event has no case.');
      return allowed(`Add a note to case #${caseId}: "${truncate(renderMessage(note, ctx), 200)}"`);
    }
    default:
      return blocked(`Unknown action type "${type || '(none)'}".`);
  }
}

async function resolveIn(ctx, kind, id) {
  const cache = ctx.guild?.[kind]?.cache;
  const cached = cache?.get?.(id) ?? null;
  if (cached || typeof cache?.get !== 'function') return cached;
  return ctx.guild[kind].fetch(id).catch(() => null);
}

async function executeAction(action, ctx, workflow) {
  const reason = `Workflow: ${workflow.name}`.slice(0, 512);
  switch (action.type) {
    case 'send': {
      const channel = await resolveIn(ctx, 'channels', action.channel);
      if (!channel?.isTextBased?.()) throw new UserError('The channel for this workflow was not found.');
      const sent = await channel.send({ content: renderMessage(action.message, ctx), allowedMentions: NO_PINGS });
      return `Posted in ${channel.name ? `#${channel.name}` : 'the channel'}${sent?.id ? ` (message ${sent.id})` : ''}.`;
    }
    case 'dm': {
      if (typeof ctx.member?.send !== 'function') throw new UserError('This event has no member to send a direct message to.');
      await ctx.member.send({ content: renderMessage(action.message, ctx), allowedMentions: { parse: [] } });
      return `Sent a direct message to ${memberLabel(ctx)}.`;
    }
    case 'addRole':
    case 'removeRole': {
      if (!ctx.guild) throw new UserError('The bot is not connected to this server, so roles cannot change.');
      const role = await resolveIn(ctx, 'roles', action.role);
      if (!role) throw new UserError(`The role ${action.role} was not found in this server.`);
      if (!ctx.member?.roles) throw new UserError('This event has no member whose roles can change.');
      // Re-checked here, not only while planning: this is the check that decides.
      const problem = roleProblem(ctx, role);
      if (problem) throw new UserError(problem);
      const has = typeof ctx.member.roles.cache?.has === 'function' ? ctx.member.roles.cache.has(role.id) : null;
      if (action.type === 'addRole') {
        if (has === true) return `Already has the ${role.name} role.`;
        await ctx.member.roles.add(role, reason);
        return `Added the ${role.name} role.`;
      }
      if (has === false) return `Does not have the ${role.name} role.`;
      await ctx.member.roles.remove(role, reason);
      return `Removed the ${role.name} role.`;
    }
    case 'log': {
      const message = renderMessage(action.message, ctx);
      const channel = action.channel ? await resolveIn(ctx, 'channels', action.channel) : null;
      if (channel?.isTextBased?.()) {
        await channel.send({ content: message, allowedMentions: NO_PINGS });
        return `Logged in ${channel.name ? `#${channel.name}` : 'the channel'}.`;
      }
      console.info(`[workflows-v2] ${ctx.guildId}: ${message}`);
      return 'Logged to the console.';
    }
    case 'emitWebhook': {
      if (!action.event) throw new UserError('No event name is set for this action.');
      const stored = emitEvent(action.event, {
        guildId: ctx.guildId, actorId: ctx.memberId, targetId: ctx.event.targetId,
        summary: truncate(`Workflow ${workflow.name} emitted ${action.event}`, 500),
        data: {
          workflowId: workflow.id, workflowName: workflow.name,
          workflowDepth: Number(ctx.event.data?.workflowDepth ?? 0) + 1,
          ...(action.note ? { note: action.note } : {}),
        },
      });
      return `Emitted "${action.event}" (event ${stored.id}).`;
    }
    case 'createCaseNote': {
      const note = action.note || action.message;
      if (!note) throw new UserError('No note text is set for this action.');
      const caseId = caseIdFor(action, ctx);
      if (!caseId) throw new UserError('No case is picked for this action, and this event has no case.');
      if (!sql('SELECT 1 AS ok FROM cases WHERE guild_id = ? AND id = ?').get(ctx.guildId, caseId)) {
        throw new UserError(`Case #${caseId} no longer exists.`);
      }
      const key = `workflow_case_notes:${ctx.guildId}`;
      const history = Array.isArray(kv.get(key)) ? kv.get(key) : [];
      const body = renderMessage(note, ctx);
      history.push({ caseId, note: body, workflowId: workflow.id, workflowName: workflow.name, at: Date.now() });
      kv.set(key, history.slice(-CASE_NOTE_LIMIT));
      emitEvent('case.edited', {
        guildId: ctx.guildId, actorId: ctx.memberId, targetId: ctx.event.targetId,
        summary: truncate(`Case #${caseId} got a note from workflow ${workflow.name}`, 500),
        data: { caseId, workflowId: workflow.id, note: body },
      });
      return `Added a note to case #${caseId}.`;
    }
    default:
      throw new UserError(`Unknown action type "${action.type || '(none)'}".`);
  }
}

// ---- Simulator ---------------------------------------------------------------------------------

// The step-by-step trace: the trigger decision, one entry per condition and one per action (planned,
// never executed), then the final status.
function traceWorkflow(workflow, ctx) {
  const matchedTrigger = triggerMatches(workflow, ctx);
  const conditions = (workflow.conditions ?? []).map((condition, index) => {
    const result = evaluateCondition(condition, ctx);
    return { index, type: str(condition?.type, 40), passed: Boolean(result.passed), detail: result.detail };
  });
  const actions = (workflow.actions ?? []).map((action, index) => {
    const plan = planAction(action, ctx);
    const entry = { index, type: str(action?.type, 40), wouldExecute: Boolean(plan.wouldExecute), preview: plan.preview };
    if (plan.reason) entry.reason = plan.reason;
    if (plan.warning) entry.warning = plan.warning;
    return entry;
  });
  const conditionsPassed = conditions.every((condition) => condition.passed);
  const finalStatus = matchedTrigger ? (conditionsPassed ? (ctx.dryRun ? 'would_run' : 'ready') : 'conditions_not_met') : 'trigger_not_matched';

  return {
    workflowId: workflow.id, workflowName: workflow.name, trigger: triggerOf(workflow.trigger),
    matchedTrigger, conditions, actions, finalStatus, dryRun: Boolean(ctx.dryRun), checkedAt: ctx.now,
  };
}

function simulationContext(guildId, workflow, sampleEvent, options) {
  const sample = sampleEvent && typeof sampleEvent === 'object' ? sampleEvent : {};
  const nested = sample.event && typeof sample.event === 'object' ? sample.event : {};
  const event = eventShape({
    ...sample,
    ...nested,
    data: { ...(sample.data ?? {}), ...(nested.data ?? {}) },
  }, guildId, workflow.trigger);
  const data = event.data;
  const member = sample.member && typeof sample.member === 'object' ? sample.member : null;
  const roleIds = [sample.memberRoles, sample.rolesHeld, data.memberRoles, data.roleIds].find((value) => Array.isArray(value));

  return contextFor(guildId, event, {
    client: options.client ?? null,
    guild: options.client?.guilds?.cache?.get?.(guildId) ?? options.guild ?? null,
    member, memberId: sample.memberId ?? member?.id, roleIds,
    channelId: sample.channelId ?? data.channelId,
    content: sample.content ?? sample.text ?? data.content ?? event.summary,
    accountCreatedAt: sample.accountCreatedAt ?? sample.createdAt,
    roles: sample.roles ?? options.roles ?? null, now: sample.now, dryRun: true,
  });
}

// Runs a workflow against a sample event without touching Discord or the database.
export function simulateWorkflow(guildId, workflow, sampleEvent = {}, options = {}) {
  const invalid = (error) => ({
    workflowId: typeof workflow?.id === 'string' ? workflow.id : null,
    workflowName: str(workflow?.name, 80), trigger: triggerOf(workflow?.trigger),
    matchedTrigger: false, conditions: [], actions: [], finalStatus: 'invalid_workflow',
    error: error?.message ?? String(error), dryRun: true, simulated: true, checkedAt: Date.now(),
  });

  let guild;
  let definition;
  try {
    guild = guildIdOf(guildId);
    definition = typeof workflow === 'string' ? findWorkflow(guild, workflow) : cleanWorkflow(workflow, { strict: false });
    // The lenient clean keeps a half-finished draft readable; the save rules still decide whether
    // it could ever run, so an enabled rule with no action reports invalid instead of "would run".
    validateForSave(definition);
  } catch (error) {
    return invalid(error);
  }

  const ctx = simulationContext(guild, definition, sampleEvent, options);
  return {
    ...traceWorkflow(definition, ctx),
    simulated: true,
    sampleEvent: {
      type: ctx.event.type, actorId: ctx.event.actorId, targetId: ctx.event.targetId,
      summary: ctx.event.summary, channelId: ctx.channelId, data: ctx.event.data,
    },
  };
}

// ---- Run history -------------------------------------------------------------------------------

const prunePending = new Map(); // guild id -> inserts since the last prune

export function recordWorkflowRun(guildId, options = {}) {
  const guild = guildIdOf(guildId);
  const workflowId = str(options.workflowId, 100);
  if (!workflowId) throw new UserError('A workflow id is required to record a run.');
  const startedAt = Number(options.startedAt) || Date.now();
  const finishedAt = Number(options.finishedAt) || Date.now();
  const status = str(options.status, 20) || 'completed';
  const result = sql(
    `INSERT INTO workflow_runs (guild_id, workflow, trigger_type, trigger_id, status, steps_json, error, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(guild, workflowId, str(options.triggerType, 80) || null, str(options.triggerId, 100) || null,
    status, jsonOf(options.steps ?? []), str(options.error, 500) || null, startedAt, finishedAt);

  // Keeps the newest RUN_HISTORY rows per guild; checked every 20 inserts, not on every one.
  const pending = (prunePending.get(guild) ?? 0) + 1;
  prunePending.set(guild, pending >= 20 ? 0 : pending);
  if (pending >= 20) {
    try {
      sql(
        `DELETE FROM workflow_runs
         WHERE guild_id = ?
           AND id < (SELECT id FROM workflow_runs WHERE guild_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
      ).run(guild, guild, RUN_HISTORY);
    } catch (error) {
      warn(guild, error);
    }
  }
  return { id: Number(result.lastInsertRowid), guildId: guild, workflowId, status, startedAt, finishedAt };
}

export function listWorkflowRuns(guildId, { workflowId = null, limit = 20 } = {}) {
  const guild = guildIdOf(guildId);
  const size = intOf(limit, 1, 200, 20);
  const workflow = str(workflowId, 100);
  const rows = workflow
    ? sql('SELECT * FROM workflow_runs WHERE guild_id = ? AND workflow = ? ORDER BY id DESC LIMIT ?').all(guild, workflow, size)
    : sql('SELECT * FROM workflow_runs WHERE guild_id = ? ORDER BY id DESC LIMIT ?').all(guild, size);

  return rows.map((row) => ({
    id: Number(row.id), guildId: row.guild_id, workflowId: row.workflow,
    triggerType: row.trigger_type ?? null, triggerId: row.trigger_id ?? null, status: row.status,
    steps: parseJson(row.steps_json, []), error: row.error ?? null,
    startedAt: Number(row.started_at), finishedAt: row.finished_at ? Number(row.finished_at) : null,
  }));
}

// ---- Execution ---------------------------------------------------------------------------------

async function executeWorkflow(workflow, ctx) {
  const trace = traceWorkflow(workflow, ctx);
  if (!trace.matchedTrigger) return trace;

  const startedAt = Date.now();
  const triggerId = ctx.event.id ? String(ctx.event.id) : `${ctx.event.type}@${ctx.event.createdAt}`;
  const record = (status, error) => recordWorkflowRun(ctx.guildId, {
    workflowId: workflow.id, triggerType: ctx.event.type, triggerId, status, steps: trace, error,
    startedAt, finishedAt: Date.now(),
  });

  if (!trace.conditions.every((condition) => condition.passed)) {
    record('skipped', null);
    return trace;
  }

  let executed = 0;
  let failed = 0;
  for (let index = 0; index < workflow.actions.length; index += 1) {
    const planned = trace.actions[index];
    if (!planned.wouldExecute) continue;
    try {
      planned.result = await executeAction(workflow.actions[index], ctx, workflow);
      planned.executed = true;
      executed += 1;
    } catch (error) {
      planned.executed = false;
      planned.error = error?.message ?? String(error);
      failed += 1;
    }
  }

  trace.finishedAt = Date.now();
  trace.finalStatus = failed === 0 ? 'completed' : executed === 0 ? 'failed' : 'partial';
  record(trace.finalStatus, failed ? `${failed} action(s) failed.` : null);
  return trace;
}

// Loop protection: a workflow runs at most once per actor every five seconds, and an emitted event
// carries a depth the engine refuses past the third hop.
const cooldowns = new Map();

function ready(guildId, workflowId, actor) {
  const key = `${guildId}:${workflowId}:${actor ?? 'none'}`;
  const now = Date.now();
  if (now - (cooldowns.get(key) ?? 0) < COOLDOWN_MS) return false;
  cooldowns.set(key, now);
  return true;
}

function moduleEnabled(guildId) {
  try {
    return getGuild(guildId).modules.workflows === true;
  } catch {
    return false;
  }
}

function runMatching(guildId, ctx) {
  if (Number(ctx.event.data?.workflowDepth ?? 0) > MAX_DEPTH) return;
  for (const workflow of storedWorkflows(guildId)) {
    if (!workflow.enabled || !triggerMatches(workflow, ctx)) continue;
    if (!ready(guildId, workflow.id, ctx.memberId ?? ctx.event.id)) continue;
    executeWorkflow(workflow, ctx).catch((error) => warn(guildId, error));
  }
}

// The client-side sources have no domain event of their own: build one, then run the matching set.
function dispatch(client, guildId, fields) {
  if (!moduleEnabled(guildId)) return;
  const event = eventShape(fields.event, guildId, fields.event?.type);
  runMatching(guildId, contextFor(guildId, event, {
    client, guild: fields.guild, member: fields.member,
    channelId: fields.channelId, content: fields.content,
  }));
}

async function onReaction(client, reaction, user) {
  if (user?.bot) return;
  try {
    if (reaction?.partial) await reaction.fetch();
    const message = reaction?.message?.partial ? await reaction.message.fetch() : reaction?.message;
    const guildId = message?.guildId;
    if (!guildId) return;
    const guild = message.guild ?? client?.guilds?.cache?.get?.(guildId) ?? null;
    const member = message.member ?? (await guild?.members?.fetch(user.id).catch(() => null));
    if (!member) return;
    dispatch(client, guildId, {
      guild, member, channelId: message.channelId, content: message.content ?? '',
      event: {
        type: 'reaction', actorId: user.id, actorName: user.username,
        summary: `${user.username ?? 'A member'} added a reaction`,
        data: {
          channelId: message.channelId, messageId: message.id, content: message.content ?? '',
          emoji: { id: reaction.emoji?.id ?? null, name: reaction.emoji?.name ?? null },
        },
      },
    });
  } catch (error) {
    warn(reaction?.message?.guildId ?? 'unknown', error);
  }
}

const scheduleLastRun = new Map();

// Exported so the schedule tick can be driven by tests without waiting a real minute.
export function runSchedules(client) {
  const now = Date.now();
  for (const guild of client?.guilds?.cache?.values?.() ?? []) {
    if (!moduleEnabled(guild.id)) continue;
    for (const workflow of storedWorkflows(guild.id)) {
      if (!workflow.enabled || triggerOf(workflow.trigger) !== 'schedule') continue;
      const key = `${guild.id}:${workflow.id}`;
      const interval = Math.max(5, Number(workflow.interval) || 15) * 60_000;
      const previous = scheduleLastRun.get(key);
      // First sight seeds the clock: one full interval after startup, so a restart never spams.
      if (previous === undefined) {
        scheduleLastRun.set(key, now);
        continue;
      }
      if (now - previous < interval) continue;
      scheduleLastRun.set(key, now);
      const event = eventShape({ type: 'schedule', summary: 'Scheduled run', createdAt: now }, guild.id, 'schedule');
      runMatching(guild.id, contextFor(guild.id, event, { client, guild }));
    }
  }
}

// ---- Wiring ------------------------------------------------------------------------------------

let hooks = null;

// Subscribes to the domain event bus, plus messages, reactions and the schedule tick, once. Returns a
// stop function; calling it twice is safe.
export function startWorkflowsV2EventHooks(client) {
  if (hooks) return hooks.stop;

  const offEvent = onEvent('*', (event) => {
    if (!event?.guildId) return;
    try {
      const guildId = String(event.guildId);
      if (moduleEnabled(guildId)) runMatching(guildId, contextFromEvent(guildId, event, client));
    } catch (error) {
      warn(event.guildId, error);
    }
  });

  const onMessage = (message) => {
    try {
      if (!message?.inGuild?.() || message.author?.bot || message.webhookId || message.system || !message.member) return;
      dispatch(client, message.guildId, {
        guild: message.guild, member: message.member,
        channelId: message.channelId, content: message.content ?? '',
        event: {
          type: 'message', actorId: message.author.id, actorName: message.author.username,
          summary: message.content ?? '',
          data: { channelId: message.channelId, messageId: message.id, content: message.content ?? '' },
        },
      });
    } catch (error) {
      warn(message?.guildId ?? 'unknown', error);
    }
  };
  const onReactionAdd = (reaction, user) => {
    onReaction(client, reaction, user).catch((error) => warn(reaction?.message?.guildId ?? 'unknown', error));
  };

  if (typeof client?.on === 'function') {
    client.on(Events.MessageCreate, onMessage);
    client.on(Events.MessageReactionAdd, onReactionAdd);
  }

  const tick = setInterval(() => {
    try {
      runSchedules(client);
    } catch (error) {
      warn('schedule', error);
    }
  }, 60_000);
  tick.unref?.();

  const stop = () => {
    offEvent();
    if (typeof client?.removeListener === 'function') {
      client.removeListener(Events.MessageCreate, onMessage);
      client.removeListener(Events.MessageReactionAdd, onReactionAdd);
    }
    clearInterval(tick);
    if (hooks?.stop === stop) hooks = null;
    cooldowns.clear();
    scheduleLastRun.clear();
  };

  hooks = { stop };
  return stop;
}

export function stopWorkflowsV2EventHooks() {
  hooks?.stop();
}

// For the dashboard and for tests: whether the engine is listening.
export function workflowsV2Status() {
  return { running: Boolean(hooks) };
}
