// Werewolf: a 5 to 12 player social deduction game run in one text channel.
import { randomBytes, randomInt } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
} from 'discord.js';
import { embed, note, reply, theme } from '../theme.js';
import { truncate, UserError } from '../util.js';

export const MIN_PLAYERS = 5;
export const MAX_PLAYERS = 12;
export const LOBBY_MS = 600_000; // 10 minutes
export const NIGHT_MS = 90_000; // 90 seconds
export const DAY_MS = 180_000; // 3 minutes

export const ROLE_LABELS = {
  werewolf: 'Werewolf',
  seer: 'Seer',
  doctor: 'Doctor',
  villager: 'Villager',
};

export const ROLE_DESCRIPTIONS = {
  werewolf: 'Each night, pick someone to remove. Blend in during the day. You win when werewolves equal or outnumber everyone else.',
  seer: 'Each night, check one player to learn whether they are a werewolf. Help the village find every werewolf.',
  doctor: 'Each night, protect one player from being removed (you can pick yourself, but not the same person two nights in a row).',
  villager: 'You have no night action. Talk with the village each day and vote to remove the werewolves.',
};

const games = new Map(); // game id -> game state
const startingChannels = new Set(); // guards concurrent /game werewolf starts in one channel

// Returns an integer in [0, max) using crypto.randomInt by default, or an injected rng for tests.
function randIndex(max, rng) {
  if (max <= 1) return 0;
  if (typeof rng !== 'function') return randomInt(max);
  const value = rng(max);
  if (rng.length === 0 || (value > 0 && value < 1)) {
    return Math.max(0, Math.min(max - 1, Math.floor(value * max)));
  }
  return Math.max(0, Math.min(max - 1, Math.floor(value)));
}

// Assigns roles to 5..12 players:
// 5-6: 1 wolf; 7-10: 2 wolves; 11-12: 3 wolves. Always 1 Seer; 1 Doctor at 6+; rest Villagers.
export function assignRoles(playerIds, rng) {
  if (!Array.isArray(playerIds) || playerIds.length < MIN_PLAYERS || playerIds.length > MAX_PLAYERS) {
    throw new RangeError(`Werewolf needs between ${MIN_PLAYERS} and ${MAX_PLAYERS} players.`);
  }
  const count = playerIds.length;
  const wolves = count <= 6 ? 1 : count <= 10 ? 2 : 3;
  const doctors = count >= 6 ? 1 : 0;
  const villagers = count - wolves - 1 - doctors;

  const pool = [
    ...Array(wolves).fill('werewolf'),
    'seer',
    ...Array(doctors).fill('doctor'),
    ...Array(villagers).fill('villager'),
  ];
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = randIndex(i + 1, rng);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }

  const roles = {};
  for (let i = 0; i < count; i += 1) roles[playerIds[i]] = pool[i];
  return roles;
}

function toEntries(mapOrObj) {
  if (!mapOrObj) return [];
  if (mapOrObj instanceof Map) return [...mapOrObj.entries()];
  return Object.entries(mapOrObj);
}

// Resolves the night without mutating state.
// Returns { killed, target, protected, saved }.
export function resolveNight(state, rng) {
  const alive = new Set(state.alive ?? []);
  const roles = state.roles ?? {};
  const night = state.night ?? state;

  const counts = new Map();
  for (const [wolfId, targetId] of toEntries(night.wolfPicks)) {
    if (!alive.has(wolfId) || roles[wolfId] !== 'werewolf') continue;
    if (!targetId || !alive.has(targetId) || roles[targetId] === 'werewolf') continue;
    counts.set(targetId, (counts.get(targetId) ?? 0) + 1);
  }

  let target = null;
  if (counts.size > 0) {
    let max = 0;
    for (const count of counts.values()) if (count > max) max = count;
    const tied = [...counts.entries()].filter(([, count]) => count === max).map(([id]) => id);
    target = tied.length === 1 ? tied[0] : tied[randIndex(tied.length, rng)];
  }

  const hasAliveDoctor = [...alive].some((id) => roles[id] === 'doctor');
  const protectedId = hasAliveDoctor && night.doctorPick && alive.has(night.doctorPick)
    ? night.doctorPick
    : null;
  const saved = Boolean(target && protectedId && target === protectedId);
  const killed = target && !saved ? target : null;

  return { killed, target, protected: protectedId, saved };
}

// Tallies day votes ({ voterId: targetId | 'skip' } or Map).
// Returns { counts, removed, tied, skipped }.
export function tallyVotes(votes) {
  const counts = {};
  for (const [, choice] of toEntries(votes)) {
    if (!choice) continue;
    counts[choice] = (counts[choice] ?? 0) + 1;
  }
  const entries = Object.entries(counts);
  if (entries.length === 0) return { counts, removed: null, tied: false, skipped: false };

  let max = 0;
  for (const [, count] of entries) if (count > max) max = count;
  const top = entries.filter(([, count]) => count === max).map(([choice]) => choice);

  if (top.length > 1) return { counts, removed: null, tied: true, skipped: false };
  if (top[0] === 'skip') return { counts, removed: null, tied: false, skipped: true };
  return { counts, removed: top[0], tied: false, skipped: false };
}

// Returns 'villagers', 'werewolves', or null while the game continues.
export function winner(state) {
  const alive = new Set(state.alive ?? []);
  const roles = state.roles ?? {};
  let wolves = 0;
  let others = 0;
  for (const id of alive) {
    if (roles[id] === 'werewolf') wolves += 1;
    else others += 1;
  }
  if (wolves === 0) return 'villagers';
  if (wolves >= others) return 'werewolves';
  return null;
}

// Valid night target IDs for `userId` given current state.
export function validNightTargets(state, userId) {
  const alive = new Set(state.alive ?? []);
  if (!alive.has(userId)) return [];
  const role = state.roles?.[userId];
  const aliveIds = (state.players ?? [...alive]).filter((id) => alive.has(id));
  if (role === 'werewolf') return aliveIds.filter((id) => state.roles[id] !== 'werewolf');
  if (role === 'seer') return aliveIds.filter((id) => id !== userId);
  if (role === 'doctor') return aliveIds.filter((id) => id !== state.lastDoctorPick);
  return [];
}

export function allNightRolesActed(state) {
  const alive = new Set(state.alive ?? []);
  const roles = state.roles ?? {};
  const night = state.night ?? emptyNight();
  for (const id of alive) {
    const role = roles[id];
    if (role === 'werewolf' && !night.wolfPicks[id]) return false;
    if (role === 'seer' && !night.seerPick) return false;
    if (role === 'doctor' && !night.doctorPick) return false;
  }
  return true;
}

function emptyNight() {
  return { wolfPicks: {}, doctorPick: null, seerPick: null };
}

function displayName(interaction) {
  return interaction.member?.displayName
    || interaction.user?.globalName
    || interaction.user?.username
    || interaction.user?.id
    || 'Player';
}

const nameOf = (state, id) => state.names?.[id] || id;
const timestampRel = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;

function roleBreakdown(roles) {
  const counts = { werewolf: 0, seer: 0, doctor: 0, villager: 0 };
  for (const role of Object.values(roles)) counts[role] = (counts[role] ?? 0) + 1;
  const parts = [`**${counts.werewolf}** ${counts.werewolf === 1 ? 'Werewolf' : 'Werewolves'}`];
  if (counts.seer) parts.push(`**${counts.seer}** Seer`);
  if (counts.doctor) parts.push(`**${counts.doctor}** Doctor`);
  if (counts.villager) parts.push(`**${counts.villager}** ${counts.villager === 1 ? 'Villager' : 'Villagers'}`);
  return parts.join(', ');
}

function myRoleButton(state, disabled = false) {
  return new ButtonBuilder()
    .setCustomId(`wolf:role:${state.id}`)
    .setLabel('My role')
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(disabled);
}

function endGameButton(state, disabled = false) {
  return new ButtonBuilder()
    .setCustomId(`wolf:end:${state.id}`)
    .setLabel('End game')
    .setStyle(ButtonStyle.Danger)
    .setDisabled(disabled);
}

export function lobbyPayload(state) {
  const t = theme(state.guildId);
  const open = state.phase === 'lobby';
  const count = state.players.length;
  const list = state.players.map((id, i) => `${i + 1}. <@${id}>`).join('\n');

  let status;
  if (!open) {
    if (state.reason === 'cancelled') status = 'Lobby cancelled by the host.';
    else if (state.reason === 'expired') status = 'Lobby closed after 10 minutes without starting.';
    else status = `Game started with **${count}** players.`;
  } else if (count < MIN_PLAYERS) {
    status = `Need at least **${MIN_PLAYERS}** players to start. Closes ${timestampRel(state.deadline)}.`;
  } else {
    status = `Ready to start! Host can press **Start**. Closes ${timestampRel(state.deadline)}.`;
  }

  const text = [
    `Host: <@${state.hostId}>`,
    status,
    '',
    `**Players (${count}/${MAX_PLAYERS}):**`,
    list,
  ].join('\n');

  const tone = !open && (state.reason === 'cancelled' || state.reason === 'expired') ? 'warning' : 'primary';
  return {
    content: '',
    embeds: [embed(t, { tone, title: `${t.e('dice')} Werewolf lobby`, text })],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`wolf:join:${state.id}`)
        .setLabel('Join')
        .setStyle(ButtonStyle.Success)
        .setDisabled(!open || count >= MAX_PLAYERS),
      new ButtonBuilder()
        .setCustomId(`wolf:leave:${state.id}`)
        .setLabel('Leave')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!open),
      new ButtonBuilder()
        .setCustomId(`wolf:start:${state.id}`)
        .setLabel('Start')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(!open || count < MIN_PLAYERS),
      new ButtonBuilder()
        .setCustomId(`wolf:cancel:${state.id}`)
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!open),
    )],
    allowedMentions: { parse: [] },
  };
}

export function startPayload(state, disabled = false) {
  const t = theme(state.guildId);
  const pings = state.players.map((id) => `<@${id}>`).join(' ');
  const text = [
    `The game has begun with **${state.players.length}** players!`,
    `Roles in play: ${roleBreakdown(state.roles)}.`,
    '',
    'Press **My role** to see your secret role.',
  ].join('\n');

  return {
    content: disabled ? '' : pings,
    embeds: [embed(t, { title: `${t.e('dice')} Werewolf`, text })],
    components: [new ActionRowBuilder().addComponents(myRoleButton(state, disabled))],
    allowedMentions: disabled ? { parse: [] } : { users: [...state.players] },
  };
}

export function rolePayload(state, userId) {
  const t = theme(state.guildId);
  const role = state.roles[userId];
  const lines = [
    `You are a **${ROLE_LABELS[role]}**.`,
    ROLE_DESCRIPTIONS[role],
  ];
  if (role === 'werewolf') {
    const others = state.players.filter((id) => id !== userId && state.roles[id] === 'werewolf');
    if (others.length > 0) {
      const names = others.map((id) => `**${nameOf(state, id)}**${state.alive.has(id) ? '' : ' (out)'}`).join(', ');
      lines.push('', `Other werewolves: ${names}`);
    } else {
      lines.push('', 'You are the only werewolf.');
    }
  }
  if (!state.alive.has(userId)) {
    lines.push('', '*You have been eliminated and can no longer act or vote.*');
  }
  return {
    embeds: [embed(t, { title: `${t.e('role')} Your role`, text: lines.join('\n') })],
    allowedMentions: { parse: [] },
  };
}

export function nightPayload(state, { disabled = false, round = state.round } = {}) {
  const t = theme(state.guildId);
  const aliveIds = state.players.filter((id) => state.alive.has(id));
  const lines = disabled
    ? [`Night ${round} has ended.`]
    : [
      'The village sleeps. Night roles, press **Night action** to make your pick.',
      `Night ends ${timestampRel(state.deadline)}, or once every alive night role has acted.`,
      '',
      `**Alive (${aliveIds.length}):** ${aliveIds.map((id) => `<@${id}>`).join(', ')}`,
    ];

  return {
    content: '',
    embeds: [embed(t, { title: `${t.e('afk')} Night ${round}`, text: lines.join('\n') })],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`wolf:act:${state.id}:${round}`)
        .setLabel('Night action')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(disabled),
      myRoleButton(state, disabled),
      endGameButton(state, disabled),
    )],
    allowedMentions: { parse: [] },
  };
}

function nightActionPayload(state, userId, notice = null) {
  const t = theme(state.guildId);
  const role = state.roles[userId];
  const targets = validNightTargets(state, userId);

  const lines = [];
  if (notice) lines.push(notice, '');

  let placeholder;
  if (role === 'werewolf') {
    placeholder = 'Pick a player to remove';
    lines.push('Pick an alive non-werewolf to remove tonight. You can change your pick until night ends.');
    const packPicks = state.players
      .filter((id) => state.alive.has(id) && state.roles[id] === 'werewolf' && state.night.wolfPicks[id])
      .map((id) => `**${nameOf(state, id)}** → **${nameOf(state, state.night.wolfPicks[id])}**`);
    if (packPicks.length > 0) lines.push('', `Pack picks: ${packPicks.join(', ')}`);
  } else if (role === 'seer') {
    placeholder = 'Pick a player to check';
    lines.push('Pick one alive player to check. You get one check per night.');
  } else {
    placeholder = 'Pick a player to protect';
    lines.push('Pick an alive player to protect tonight. You can change your pick until night ends.');
    if (state.lastDoctorPick) {
      lines.push(`You protected **${nameOf(state, state.lastDoctorPick)}** last night, so you cannot pick them tonight.`);
    }
    if (state.night.doctorPick) {
      lines.push(`Current pick: **${nameOf(state, state.night.doctorPick)}**`);
    }
  }

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`wolf:nightpick:${state.id}:${state.round}`)
    .setPlaceholder(placeholder)
    .addOptions(targets.map((id) => ({
      label: truncate(nameOf(state, id), 100),
      value: id,
    })));

  return {
    embeds: [embed(t, { title: `${t.e('afk')} Night ${state.round}: ${ROLE_LABELS[role]}`, text: lines.join('\n') })],
    components: [new ActionRowBuilder().addComponents(menu)],
    allowedMentions: { parse: [] },
  };
}

function nightSummaryLine(state, result) {
  if (!result?.killed) return 'Nobody died during the night.';
  const role = ROLE_LABELS[state.roles[result.killed]];
  return `During the night, **${nameOf(state, result.killed)}** (<@${result.killed}>) was removed. They were a **${role}**.`;
}

function dayOutcomeLine(state, tally) {
  if (!tally) return null;
  if (tally.removed) {
    const role = ROLE_LABELS[state.roles[tally.removed]];
    return `The village removed **${nameOf(state, tally.removed)}** (<@${tally.removed}>). They were a **${role}**.`;
  }
  if (tally.tied) return 'The vote was tied. Nobody was removed.';
  if (tally.skipped) return 'The village voted to skip. Nobody was removed.';
  return 'Nobody voted. Nobody was removed.';
}

export function dayPayload(state, { disabled = false, round = state.round, outcome = null, aliveIds = null } = {}) {
  const t = theme(state.guildId);
  const voters = aliveIds ?? state.dayAlive ?? state.players.filter((id) => state.alive.has(id));
  const tally = outcome ?? tallyVotes(state.votes);
  const voteTotal = Object.keys(state.votes).length;

  const lines = [
    nightSummaryLine(state, state.lastNightResult),
    '',
    `**Alive (${voters.length}):** ${voters.map((id) => `<@${id}>`).join(', ')}`,
    '',
  ];

  const countEntries = Object.entries(tally.counts).sort((a, b) => b[1] - a[1]);
  if (countEntries.length === 0) {
    lines.push(`**Votes (0/${voters.length}):** none yet.`);
  } else {
    lines.push(`**Votes (${voteTotal}/${voters.length}):**`);
    for (const [choice, count] of countEntries) {
      const label = choice === 'skip' ? 'Skip' : nameOf(state, choice);
      lines.push(`- **${label}**: ${count}`);
    }
  }

  if (disabled) {
    const line = dayOutcomeLine(state, outcome);
    if (line) lines.push('', line);
  } else {
    lines.push('', `Voting ends ${timestampRel(state.deadline)}, or once every alive player has voted.`);
  }

  const options = [
    ...voters.map((id) => ({
      label: truncate(nameOf(state, id), 100),
      value: id,
    })),
    { label: 'Skip', value: 'skip', description: 'Remove nobody today' },
  ];

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`wolf:vote:${state.id}:${round}`)
    .setPlaceholder('Vote to remove someone')
    .setDisabled(disabled)
    .addOptions(options);

  return {
    content: '',
    embeds: [embed(t, { title: `${t.e('star')} Day ${round}`, text: lines.join('\n') })],
    components: [
      new ActionRowBuilder().addComponents(menu),
      new ActionRowBuilder().addComponents(myRoleButton(state, disabled), endGameButton(state, disabled)),
    ],
    allowedMentions: { parse: [] },
  };
}

export function endPayload(state, { nightResult = null } = {}) {
  const t = theme(state.guildId);
  let title;
  let tone;
  const lines = [];

  if (nightResult) lines.push(nightSummaryLine(state, nightResult), '');

  if (state.winner === 'villagers') {
    title = `${t.e('trophy')} Villagers win!`;
    tone = 'success';
    lines.push('Every werewolf has been found and removed.');
  } else if (state.winner === 'werewolves') {
    title = `${t.e('trophy')} Werewolves win!`;
    tone = 'error';
    lines.push('The werewolves now outnumber or match the rest of the village.');
  } else {
    title = `${t.e('stop')} Werewolf ended`;
    tone = 'info';
    lines.push(`Game stopped by <@${state.stoppedBy}>.`);
  }

  lines.push('', '**Roles:**');
  for (const id of state.players) {
    const role = ROLE_LABELS[state.roles[id]];
    const status = state.alive.has(id) ? '' : ' *(out)*';
    lines.push(`- <@${id}> (**${nameOf(state, id)}**): **${role}**${status}`);
  }

  return {
    content: '',
    embeds: [embed(t, { tone, title, text: lines.join('\n') })],
    components: [],
    allowedMentions: { parse: [] },
  };
}

function clearTimer(state) {
  clearTimeout(state.timer);
  state.timer = null;
}

function arm(state, ms, fn) {
  clearTimer(state);
  state.deadline = Date.now() + ms;
  state.timer = setTimeout(fn, ms);
  state.timer.unref?.();
}

function findGame(interaction, id) {
  const state = games.get(id);
  if (!state || state.guildId !== interaction.guildId || state.channelId !== interaction.channelId) {
    throw new UserError('This game has ended. Start a new one with `/game werewolf`.');
  }
  return state;
}

function findChannelGame(channelId) {
  for (const state of games.values()) {
    if (state.channelId === channelId) return state;
  }
  return null;
}

function canStop(interaction, state) {
  if (interaction.user.id === state.hostId) return true;
  return Boolean(
    interaction.memberPermissions?.has?.(PermissionFlagsBits.ManageGuild)
    || interaction.member?.permissions?.has?.(PermissionFlagsBits.ManageGuild),
  );
}

function expireLobby(state) {
  if (games.get(state.id) !== state || state.phase !== 'lobby') return;
  games.delete(state.id);
  clearTimer(state);
  state.phase = 'done';
  state.reason = 'expired';
  state.lobbyMessage?.edit(lobbyPayload(state)).catch(() => {});
}

async function disableStartMessage(state) {
  if (!state.startMessage) return;
  await state.startMessage.edit(startPayload(state, true)).catch(() => {});
}

async function beginNight(state) {
  const round = state.round;
  state.phase = 'night';
  state.night = emptyNight();
  arm(state, NIGHT_MS, () => {
    endNight(state, round).catch(() => {});
  });
  const message = await state.channel.send(nightPayload(state));
  state.phaseMessage = message;
}

async function endNight(state, expectedRound) {
  if (games.get(state.id) !== state || state.phase !== 'night' || state.round !== expectedRound) return;
  clearTimer(state);

  const prevMessage = state.phaseMessage;
  const result = resolveNight(state);
  if (result.killed) state.alive.delete(result.killed);
  state.lastDoctorPick = result.protected;
  state.lastNightResult = result;

  const win = winner(state);
  if (win) {
    games.delete(state.id);
    state.phase = 'done';
    state.winner = win;
    state.reason = 'win';
    await prevMessage?.edit(nightPayload(state, { disabled: true, round: expectedRound })).catch(() => {});
    await disableStartMessage(state);
    await state.channel.send(endPayload(state, { nightResult: result })).catch(() => {});
    return;
  }

  state.phase = 'day';
  state.votes = {};
  state.dayAlive = state.players.filter((id) => state.alive.has(id));
  arm(state, DAY_MS, () => {
    endDay(state, expectedRound).catch(() => {});
  });

  await prevMessage?.edit(nightPayload(state, { disabled: true, round: expectedRound })).catch(() => {});
  const message = await state.channel.send(dayPayload(state));
  state.phaseMessage = message;
}

async function endDay(state, expectedRound, voteInteraction = null) {
  if (games.get(state.id) !== state || state.phase !== 'day' || state.round !== expectedRound) return;
  clearTimer(state);

  const prevMessage = state.phaseMessage;
  const aliveSnapshot = state.dayAlive ?? state.players.filter((id) => state.alive.has(id));
  const tally = tallyVotes(state.votes);
  if (tally.removed) state.alive.delete(tally.removed);

  const closedDay = dayPayload(state, {
    disabled: true,
    round: expectedRound,
    outcome: tally,
    aliveIds: aliveSnapshot,
  });

  const win = winner(state);
  if (win) {
    games.delete(state.id);
    state.phase = 'done';
    state.winner = win;
    state.reason = 'win';
    if (voteInteraction) await voteInteraction.update(closedDay);
    else await prevMessage?.edit(closedDay).catch(() => {});
    await disableStartMessage(state);
    await state.channel.send(endPayload(state)).catch(() => {});
    return;
  }

  state.round += 1;
  state.phase = 'night';
  state.night = emptyNight();
  const nextRound = state.round;
  arm(state, NIGHT_MS, () => {
    endNight(state, nextRound).catch(() => {});
  });

  if (voteInteraction) await voteInteraction.update(closedDay);
  else await prevMessage?.edit(closedDay).catch(() => {});
  const message = await state.channel.send(nightPayload(state));
  state.phaseMessage = message;
}

async function start(interaction) {
  if (!interaction.channel?.isTextBased()) throw new UserError('Play this in a regular text channel.');
  if (findChannelGame(interaction.channelId) || startingChannels.has(interaction.channelId)) {
    throw new UserError('A Werewolf game is already running in this channel.');
  }

  startingChannels.add(interaction.channelId);
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const id = randomBytes(6).toString('hex');
    const hostId = interaction.user.id;
    const state = {
      id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      channel: interaction.channel,
      hostId,
      players: [hostId],
      names: { [hostId]: displayName(interaction) },
      roles: {},
      alive: new Set(),
      dayAlive: [],
      phase: 'lobby',
      round: 0,
      night: emptyNight(),
      lastDoctorPick: null,
      lastNightResult: null,
      votes: {},
      lobbyMessage: null,
      startMessage: null,
      phaseMessage: null,
      timer: null,
      deadline: Date.now() + LOBBY_MS,
      winner: null,
      reason: null,
      stoppedBy: null,
    };

    const lobbyMessage = await interaction.channel.send(lobbyPayload(state));
    state.lobbyMessage = lobbyMessage;
    games.set(state.id, state);
    arm(state, LOBBY_MS, () => expireLobby(state));

    const t = theme(interaction.guildId);
    await reply(interaction, {
      embeds: [note(t, 'dice', 'Werewolf lobby opened. Waiting for players to join.')],
      allowedMentions: { parse: [] },
    });
  } finally {
    startingChannels.delete(interaction.channelId);
  }
}

async function onJoin(interaction, id) {
  const state = findGame(interaction, id);
  if (state.phase !== 'lobby') throw new UserError('This game has already started.');
  const userId = interaction.user.id;
  if (state.players.includes(userId)) throw new UserError("You're already in the lobby.");
  if (state.players.length >= MAX_PLAYERS) throw new UserError(`The lobby is full (${MAX_PLAYERS} players max).`);
  state.players.push(userId);
  state.names[userId] = displayName(interaction);
  await interaction.update(lobbyPayload(state));
}

async function onLeave(interaction, id) {
  const state = findGame(interaction, id);
  if (state.phase !== 'lobby') throw new UserError('This game has already started.');
  const userId = interaction.user.id;
  if (!state.players.includes(userId)) throw new UserError("You're not in the lobby.");
  if (userId === state.hostId) {
    throw new UserError('As the host, press Cancel to close the lobby instead of leaving.');
  }
  state.players = state.players.filter((pid) => pid !== userId);
  delete state.names[userId];
  await interaction.update(lobbyPayload(state));
}

async function onCancel(interaction, id) {
  const state = findGame(interaction, id);
  if (state.phase !== 'lobby') throw new UserError('This game has already started.');
  if (interaction.user.id !== state.hostId) throw new UserError('Only the host can cancel the lobby.');
  games.delete(state.id);
  clearTimer(state);
  state.phase = 'done';
  state.reason = 'cancelled';
  await interaction.update(lobbyPayload(state));
}

async function onStartGame(interaction, id) {
  const state = findGame(interaction, id);
  if (state.phase !== 'lobby') throw new UserError('This game has already started.');
  if (interaction.user.id !== state.hostId) throw new UserError('Only the host can start the game.');
  if (state.players.length < MIN_PLAYERS) {
    throw new UserError(`You need at least ${MIN_PLAYERS} players to start.`);
  }

  clearTimer(state);
  state.roles = assignRoles(state.players);
  state.alive = new Set(state.players);
  state.round = 1;
  state.phase = 'night';
  state.lastDoctorPick = null;
  state.lastNightResult = null;
  state.night = emptyNight();
  state.votes = {};

  await interaction.update(lobbyPayload(state));
  try {
    state.startMessage = await state.channel.send(startPayload(state));
    await beginNight(state);
  } catch (error) {
    games.delete(state.id);
    clearTimer(state);
    state.phase = 'done';
    throw error;
  }
}

async function onMyRole(interaction, id) {
  const state = findGame(interaction, id);
  if (state.phase === 'lobby') throw new UserError('The game has not started yet.');
  const userId = interaction.user.id;
  if (!state.players.includes(userId) || !state.roles[userId]) {
    throw new UserError("You're not in this game.");
  }
  await interaction.reply({ ...rolePayload(state, userId), flags: MessageFlags.Ephemeral });
}

async function onNightAction(interaction, id, round) {
  const state = findGame(interaction, id);
  if (state.phase !== 'night' || state.round !== round) {
    throw new UserError('That night has already ended.');
  }
  const userId = interaction.user.id;
  if (!state.players.includes(userId)) throw new UserError("You're not in this game.");
  if (!state.alive.has(userId)) throw new UserError('Eliminated players cannot act.');

  const role = state.roles[userId];
  if (role === 'villager') throw new UserError('Villagers have no night action. Wait for morning.');
  if (role === 'seer' && state.night.seerPick) {
    throw new UserError('You already checked someone tonight.');
  }
  if (validNightTargets(state, userId).length === 0) {
    throw new UserError('There are no valid targets tonight.');
  }
  await interaction.reply({ ...nightActionPayload(state, userId), flags: MessageFlags.Ephemeral });
}

async function onNightPick(interaction, id, round) {
  const state = findGame(interaction, id);
  if (state.phase !== 'night' || state.round !== round) {
    throw new UserError('That night has already ended.');
  }
  const userId = interaction.user.id;
  if (!state.players.includes(userId)) throw new UserError("You're not in this game.");
  if (!state.alive.has(userId)) throw new UserError('Eliminated players cannot act.');

  const role = state.roles[userId];
  if (role === 'villager') throw new UserError('Villagers have no night action.');
  const targetId = interaction.values?.[0];
  if (!targetId) throw new UserError('Pick a player from the menu.');

  const t = theme(state.guildId);

  if (role === 'seer') {
    if (state.night.seerPick) throw new UserError('You already checked someone tonight.');
    if (!state.alive.has(targetId) || targetId === userId) {
      throw new UserError('Pick another alive player to check.');
    }
    state.night.seerPick = targetId;
    const targetName = nameOf(state, targetId);
    const isWolf = state.roles[targetId] === 'werewolf';
    const verdict = isWolf ? `**${targetName} is a werewolf.**` : `**${targetName} is not a werewolf.**`;
    await interaction.update({
      embeds: [embed(t, { tone: isWolf ? 'error' : 'success', title: `${t.e('afk')} Seer vision`, text: verdict })],
      components: [],
      allowedMentions: { parse: [] },
    });
    if (allNightRolesActed(state)) await endNight(state, round);
    return;
  }

  if (role === 'werewolf') {
    if (!state.alive.has(targetId) || state.roles[targetId] === 'werewolf') {
      throw new UserError('Pick an alive non-werewolf.');
    }
    state.night.wolfPicks[userId] = targetId;
    const done = allNightRolesActed(state);
    if (done) {
      await interaction.update({
        embeds: [embed(t, { title: `${t.e('afk')} Night ${state.round}: Werewolf`, text: `You picked **${nameOf(state, targetId)}**. Night is ending.` })],
        components: [],
        allowedMentions: { parse: [] },
      });
      await endNight(state, round);
    } else {
      await interaction.update(nightActionPayload(state, userId, `You picked **${nameOf(state, targetId)}**.`));
    }
    return;
  }

  if (role === 'doctor') {
    if (!state.alive.has(targetId)) throw new UserError('Pick an alive player.');
    if (targetId === state.lastDoctorPick) {
      throw new UserError("You can't protect the same person two nights in a row.");
    }
    state.night.doctorPick = targetId;
    const done = allNightRolesActed(state);
    if (done) {
      await interaction.update({
        embeds: [embed(t, { title: `${t.e('afk')} Night ${state.round}: Doctor`, text: `You protected **${nameOf(state, targetId)}**. Night is ending.` })],
        components: [],
        allowedMentions: { parse: [] },
      });
      await endNight(state, round);
    } else {
      await interaction.update(nightActionPayload(state, userId, `You chose to protect **${nameOf(state, targetId)}**.`));
    }
  }
}

async function onVote(interaction, id, round) {
  const state = findGame(interaction, id);
  if (state.phase !== 'day' || state.round !== round) {
    throw new UserError('Voting for that day has ended.');
  }
  const userId = interaction.user.id;
  if (!state.players.includes(userId)) throw new UserError("You're not in this game.");
  if (!state.alive.has(userId)) throw new UserError('Eliminated players cannot vote.');

  const choice = interaction.values?.[0];
  if (choice !== 'skip' && !state.alive.has(choice)) {
    throw new UserError('Pick an alive player or Skip.');
  }
  state.votes[userId] = choice;

  const allVoted = [...state.alive].every((pid) => Object.hasOwn(state.votes, pid));
  if (allVoted) {
    await endDay(state, round, interaction);
  } else {
    await interaction.update(dayPayload(state));
  }
}

async function onEndGame(interaction, id) {
  const state = findGame(interaction, id);
  if (state.phase !== 'night' && state.phase !== 'day') {
    throw new UserError('This game has already ended.');
  }
  if (!canStop(interaction, state)) {
    throw new UserError('Only the host or someone with Manage Server can end the game.');
  }

  const prevPhase = state.phase;
  const prevRound = state.round;
  games.delete(state.id);
  clearTimer(state);
  state.phase = 'done';
  state.reason = 'stopped';
  state.stoppedBy = interaction.user.id;

  const disabledPhase = prevPhase === 'night'
    ? nightPayload(state, { disabled: true, round: prevRound })
    : dayPayload(state, { disabled: true, round: prevRound });

  await interaction.update(disabledPhase);
  await disableStartMessage(state);
  await state.channel.send(endPayload(state)).catch(() => {});
}

async function onWolf(interaction, [action, id, extra]) {
  if (action === 'join') await onJoin(interaction, id);
  else if (action === 'leave') await onLeave(interaction, id);
  else if (action === 'start') await onStartGame(interaction, id);
  else if (action === 'cancel') await onCancel(interaction, id);
  else if (action === 'role') await onMyRole(interaction, id);
  else if (action === 'act') await onNightAction(interaction, id, Number(extra));
  else if (action === 'nightpick') await onNightPick(interaction, id, Number(extra));
  else if (action === 'vote') await onVote(interaction, id, Number(extra));
  else if (action === 'end') await onEndGame(interaction, id);
}

export default {
  key: 'werewolf',
  description: 'Play Werewolf with 5 to 12 people',
  start,
  components: { wolf: onWolf },
};
