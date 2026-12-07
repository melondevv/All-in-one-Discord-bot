// Imposter: one player does not know the word and has to blend in while the others find them.
import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, ModalBuilder, PermissionFlagsBits,
  StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { embed, note, reply, theme } from '../theme.js';
import { truncate, UserError } from '../util.js';

export const WORD_BANK = JSON.parse(readFileSync(new URL('./words/imposter.json', import.meta.url), 'utf8'));
export const CATEGORIES = Object.keys(WORD_BANK);
export const MIN_PLAYERS = 3;
export const MAX_PLAYERS = 10;

const LOBBY_MS = 600_000; // ten minutes to start the lobby
const CLUES_MS = 300_000; // five minutes of clues before the vote starts
const VOTE_MS = 120_000; // two minutes to vote
const GUESS_MS = 60_000; // one minute for the caught imposter to guess

// A random index. Real games use crypto; tests pass their own rng.
const pickIndex = (length, rng) => {
  if (length <= 0) return 0;
  if (typeof rng === 'function') {
    const value = Number(rng());
    return Math.min(length - 1, Math.max(0, Math.floor((Number.isFinite(value) ? value : 0) * length)));
  }
  return randomInt(length);
};

// Picks a random category and one of its words.
export function pickRound(rng) {
  const category = CATEGORIES[pickIndex(CATEGORIES.length, rng)];
  const words = WORD_BANK[category];
  return { category, word: words[pickIndex(words.length, rng)] };
}

// Picks one player id to be the imposter.
export function pickImposter(players, rng) {
  const list = Array.isArray(players) ? players : [];
  if (!list.length) return null;
  const chosen = list[pickIndex(list.length, rng)];
  return typeof chosen === 'string' ? chosen : chosen?.id ?? null;
}

// The player with the most votes, or null when nobody has votes or the top is a tie.
export function tallyVotes(votes) {
  const targets = votes instanceof Map ? [...votes.values()] : Object.values(votes ?? {});
  const counts = new Map();
  for (const target of targets) {
    if (typeof target !== 'string' || !target) continue;
    counts.set(target, (counts.get(target) ?? 0) + 1);
  }
  let accused = null;
  let best = 0;
  let tied = false;
  for (const [id, count] of counts) {
    if (count > best) {
      accused = id;
      best = count;
      tied = false;
    } else if (count === best) {
      tied = true;
    }
  }
  return tied ? null : accused;
}

const normalize = (text) => String(text ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');

// True when a guess is the word, ignoring case, spaces, hyphens and punctuation.
export function isCorrectGuess(guess, word) {
  const answer = normalize(word);
  return answer.length > 0 && normalize(guess) === answer;
}

function shuffled(list, rng) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = pickIndex(i + 1, rng);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const nameOf = (user) => truncate(String(user?.globalName || user?.username || 'Player'), 80);

const games = new Map(); // channel id -> game state

function arm(state, ms, run) {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    if (games.get(state.channelId) !== state) return;
    Promise.resolve(run()).catch(() => {});
  }, ms);
  state.timer.unref?.();
}

function findGame(interaction, channelId) {
  const state = games.get(channelId);
  if (!state || state.guildId !== interaction.guildId || state.channelId !== interaction.channelId) {
    throw new UserError('This game has ended. Start a new one with `/game imposter`.');
  }
  return state;
}

function requirePhase(state, phase, message) {
  if (state.phase !== phase) throw new UserError(message);
}

const optionLabel = (state, id) => truncate(state.names?.[id] || 'Player', 100);

export function lobbyPayload(state, status = null) {
  const t = theme(state.guildId);
  const closed = state.phase !== 'lobby';
  const lines = [];
  if (status) lines.push(status, '');
  lines.push(`<@${state.hostId}> is hosting.`);
  lines.push(`**Players (${state.players.length}/${MAX_PLAYERS}):** ${state.players.map((id) => `<@${id}>`).join(', ')}`);
  lines.push('');
  lines.push(closed ? 'The lobby is closed.' : `Press **Join** to play. The host can start with ${MIN_PLAYERS} or more players.`);
  return {
    content: '',
    embeds: [embed(t, { title: `${t.e('dice')} Imposter`, text: lines.join('\n') })],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`imp:join:${state.channelId}`)
        .setLabel('Join')
        .setStyle(ButtonStyle.Success)
        .setDisabled(closed),
      new ButtonBuilder()
        .setCustomId(`imp:leave:${state.channelId}`)
        .setLabel('Leave')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(closed),
      new ButtonBuilder()
        .setCustomId(`imp:start:${state.channelId}`)
        .setLabel('Start')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(closed || state.players.length < MIN_PLAYERS),
      new ButtonBuilder()
        .setCustomId(`imp:cancel:${state.channelId}`)
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(closed),
    )],
    allowedMentions: { parse: [] },
  };
}

export function startPayload(state) {
  const t = theme(state.guildId);
  const active = state.phase === 'playing';
  const order = state.order.map((id, index) => `${index + 1}. <@${id}>`).join('\n');
  const text = [
    `**Category:** ${state.category}`,
    '',
    '**Clue order:**',
    order,
    '',
    'Press **See my word**. Everyone except the imposter gets the same word. Go around in order and say one word in chat that hints at it, twice around. Then vote for who you think the imposter is.',
  ].join('\n');
  return {
    // The first send carries the ping: edits never notify anyone.
    content: state.players.map((id) => `<@${id}>`).join(' '),
    embeds: [embed(t, { title: `${t.e('dice')} Imposter`, text })],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`imp:word:${state.channelId}`)
        .setLabel('See my word')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(!active),
      new ButtonBuilder()
        .setCustomId(`imp:startvote:${state.channelId}`)
        .setLabel('Start vote')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!active),
      new ButtonBuilder()
        .setCustomId(`imp:end:${state.channelId}`)
        .setLabel('End game')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!active),
    )],
    allowedMentions: { users: state.players },
  };
}

export function votePayload(state) {
  const t = theme(state.guildId);
  const open = state.phase === 'voting';
  const votes = state.votes ?? new Map();
  const voted = state.players.filter((id) => votes.has(id));
  const waiting = state.players.filter((id) => !votes.has(id));
  const text = [
    'Vote for who you think is the imposter. You can change your vote until the vote ends.',
    '',
    `Voted (${voted.length}/${state.players.length}): ${voted.length ? voted.map((id) => `<@${id}>`).join(', ') : 'nobody yet'}`,
    `Not yet: ${waiting.length ? waiting.map((id) => `<@${id}>`).join(', ') : 'everyone has voted'}`,
  ].join('\n');
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`imp:vote:${state.channelId}`)
    .setPlaceholder(open ? 'Who is the imposter?' : 'The vote is closed')
    .setDisabled(!open)
    .addOptions(state.players.slice(0, 25).map((id) => ({ label: optionLabel(state, id), value: id })));
  return {
    content: '',
    embeds: [embed(t, { title: `${t.e('dice')} Imposter: the vote`, text })],
    components: [
      new ActionRowBuilder().addComponents(menu),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`imp:end:${state.channelId}`)
          .setLabel('End game')
          .setStyle(ButtonStyle.Danger)
          .setDisabled(!open),
      ),
    ],
    allowedMentions: { parse: [] },
  };
}

function outcomeText(state) {
  if (state.reason === 'ended') return 'The game was ended early.';
  if (state.reason === 'tie') return 'The vote was a tie, so nobody was accused. The imposter wins!';
  if (state.reason === 'wrong') return `Most votes went to <@${state.accused}>, but that was not the imposter. The imposter wins!`;
  if (state.reason === 'guess-right') return `<@${state.imposterId}> guessed the word and stole the win!`;
  if (state.reason === 'guess-wrong') return `<@${state.accused}> was the imposter, but guessed wrong. The players win!`;
  if (state.reason === 'guess-timeout') return `<@${state.accused}> was the imposter, but ran out of time. The players win!`;
  return 'The imposter wins!';
}

export function resultPayload(state) {
  const t = theme(state.guildId);
  const guessing = state.phase === 'guessing';
  const text = guessing
    ? `Most votes went to <@${state.accused}>. You have ${Math.round(GUESS_MS / 1000)} seconds to guess the word. Guess right and you steal the win.`
    : [
      outcomeText(state),
      '',
      `**Word:** ${state.word}`,
      `**Category:** ${state.category}`,
      `**Imposter:** <@${state.imposterId}>`,
    ].join('\n');
  return {
    content: '',
    embeds: [embed(t, { title: `${t.e('dice')} Imposter`, text })],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`imp:guess:${state.channelId}`)
        .setLabel('Guess the word')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(!guessing),
    )],
    allowedMentions: { parse: [] },
  };
}

function closeLobby(state) {
  if (games.get(state.channelId) !== state || state.phase !== 'lobby') return;
  games.delete(state.channelId);
  clearTimeout(state.timer);
  state.phase = 'done';
  state.reason = 'lobby-timeout';
  state.lobbyMessage.edit(lobbyPayload(state, 'Nobody started the game in time. The lobby is closed.')).catch(() => {});
}

async function join(interaction, channelId) {
  const state = findGame(interaction, channelId);
  requirePhase(state, 'lobby', 'The game has already started.');
  if (state.players.includes(interaction.user.id)) throw new UserError('You are already in this game.');
  if (state.players.length >= MAX_PLAYERS) throw new UserError(`This game is full. It holds ${MAX_PLAYERS} players.`);
  state.players.push(interaction.user.id);
  state.names[interaction.user.id] = nameOf(interaction.user);
  await interaction.update(lobbyPayload(state));
}

async function leave(interaction, channelId) {
  const state = findGame(interaction, channelId);
  requirePhase(state, 'lobby', 'The game has already started.');
  if (interaction.user.id === state.hostId) throw new UserError('The host cannot leave. Press Cancel to stop the game.');
  if (!state.players.includes(interaction.user.id)) throw new UserError('You have not joined this game.');
  state.players = state.players.filter((id) => id !== interaction.user.id);
  delete state.names[interaction.user.id];
  await interaction.update(lobbyPayload(state));
}

async function beginVote(state) {
  if (state.phase !== 'playing') return;
  state.phase = 'voting';
  clearTimeout(state.timer);
  if (state.startMessage) await state.startMessage.edit(startPayload(state)).catch(() => {});
  state.voteMessage = await state.channel.send(votePayload(state));
  arm(state, VOTE_MS, () => endVote(state));
}

async function startGame(interaction, channelId) {
  const state = findGame(interaction, channelId);
  requirePhase(state, 'lobby', 'The game has already started.');
  if (interaction.user.id !== state.hostId) throw new UserError('Only the host can start the game.');
  if (state.players.length < MIN_PLAYERS) throw new UserError(`You need at least ${MIN_PLAYERS} players to start.`);

  clearTimeout(state.timer);
  const round = pickRound();
  state.category = round.category;
  state.word = round.word;
  state.imposterId = pickImposter(state.players);
  state.order = shuffled(state.players);
  state.votes = new Map();
  state.phase = 'playing';

  await interaction.update(lobbyPayload(state, 'The game has started.'));
  state.startMessage = await state.channel.send(startPayload(state));
  arm(state, CLUES_MS, () => beginVote(state));
}

async function startVote(interaction, channelId) {
  const state = findGame(interaction, channelId);
  requirePhase(state, 'playing', 'The vote has already started.');
  if (interaction.user.id !== state.hostId) throw new UserError('Only the host can start the vote.');
  await interaction.deferUpdate();
  await beginVote(state);
}

async function castVote(interaction, channelId) {
  const state = findGame(interaction, channelId);
  requirePhase(state, 'voting', 'The vote is not open.');
  if (!state.players.includes(interaction.user.id)) throw new UserError('Only players can vote.');
  const target = interaction.values?.[0];
  if (!state.players.includes(target)) throw new UserError('Pick a player from the list.');

  state.votes.set(interaction.user.id, target);
  if (state.votes.size >= state.players.length) {
    await interaction.deferUpdate();
    await endVote(state);
    return;
  }
  await interaction.update(votePayload(state));
}

async function endVote(state) {
  if (state.phase !== 'voting') return;
  clearTimeout(state.timer);
  const accused = tallyVotes(state.votes);
  state.accused = accused;

  if (accused && accused === state.imposterId) {
    state.phase = 'guessing';
    if (state.voteMessage) await state.voteMessage.edit(votePayload(state)).catch(() => {});
    state.resultMessage = await state.channel.send(resultPayload(state));
    arm(state, GUESS_MS, () => finish(state, 'players', 'guess-timeout'));
    return;
  }
  await finish(state, 'imposter', accused ? 'wrong' : 'tie');
}

async function finish(state, winner, reason) {
  if (games.get(state.channelId) !== state) return;
  games.delete(state.channelId);
  clearTimeout(state.timer);
  state.phase = 'done';
  state.winner = winner;
  state.reason = reason;

  if (state.startMessage) await state.startMessage.edit(startPayload(state)).catch(() => {});
  if (state.voteMessage) await state.voteMessage.edit(votePayload(state)).catch(() => {});
  const payload = resultPayload(state);
  if (state.resultMessage) await state.resultMessage.edit(payload).catch(() => {});
  else await state.channel.send(payload).catch(() => {});
}

async function seeWord(interaction, channelId) {
  const state = findGame(interaction, channelId);
  requirePhase(state, 'playing', 'The clues are over.');
  if (!state.players.includes(interaction.user.id)) throw new UserError('Only players can see the word.');

  const text = interaction.user.id === state.imposterId
    ? `You are the imposter. The category is **${state.category}**. Blend in and try to work out the word.`
    : `Your word is **${state.word}**. The category is **${state.category}**.`;
  const t = theme(state.guildId);
  await reply(interaction, {
    embeds: [note(t, 'dice', text)],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

async function openGuess(interaction, channelId) {
  const state = findGame(interaction, channelId);
  requirePhase(state, 'guessing', 'The guess is closed.');
  if (interaction.user.id !== state.imposterId) throw new UserError('Only the imposter can guess the word.');
  const modal = new ModalBuilder()
    .setCustomId(`imp:guess:${state.channelId}`)
    .setTitle('Guess the word')
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('word')
        .setLabel('The word')
        .setStyle(TextInputStyle.Short)
        .setMaxLength(40)
        .setRequired(true),
    ));
  await interaction.showModal(modal);
}

async function submitGuess(interaction, channelId) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const state = findGame(interaction, channelId);
  if (interaction.user.id !== state.imposterId) throw new UserError('Only the imposter can guess the word.');
  if (state.phase !== 'guessing') throw new UserError('The guess is closed.');

  const correct = isCorrectGuess(interaction.fields.getTextInputValue('word'), state.word);
  await finish(state, correct ? 'imposter' : 'players', correct ? 'guess-right' : 'guess-wrong');

  const t = theme(interaction.guildId);
  const text = correct
    ? 'You guessed it. The imposter wins!'
    : `Not the word. The players win. It was **${state.word}**.`;
  await reply(interaction, {
    embeds: [note(t, correct ? 'success' : 'error', text, correct ? 'success' : 'error')],
    allowedMentions: { parse: [] },
  });
}

async function endGame(interaction, channelId) {
  const state = findGame(interaction, channelId);
  const manager = Boolean(interaction.memberPermissions?.has?.(PermissionFlagsBits.ManageGuild));
  if (interaction.user.id !== state.hostId && !manager) {
    throw new UserError('Only the host or a server manager can end the game.');
  }
  await interaction.deferUpdate();
  await finish(state, null, 'ended');
}

async function cancel(interaction, channelId) {
  const state = findGame(interaction, channelId);
  requirePhase(state, 'lobby', 'The game has already started.');
  if (interaction.user.id !== state.hostId) throw new UserError('Only the host can cancel the game.');
  games.delete(channelId);
  clearTimeout(state.timer);
  state.phase = 'done';
  state.reason = 'cancelled';
  await interaction.update(lobbyPayload(state, 'The host cancelled the game.'));
}

async function onImposter(interaction, [action, channelId]) {
  if (interaction.isModalSubmit()) {
    if (action === 'guess') await submitGuess(interaction, channelId);
    return;
  }
  if (interaction.isStringSelectMenu()) {
    if (action === 'vote') await castVote(interaction, channelId);
    return;
  }
  if (action === 'join') await join(interaction, channelId);
  else if (action === 'leave') await leave(interaction, channelId);
  else if (action === 'start') await startGame(interaction, channelId);
  else if (action === 'cancel') await cancel(interaction, channelId);
  else if (action === 'word') await seeWord(interaction, channelId);
  else if (action === 'startvote') await startVote(interaction, channelId);
  else if (action === 'end') await endGame(interaction, channelId);
  else if (action === 'guess') await openGuess(interaction, channelId);
}

async function start(interaction) {
  if (!interaction.channel?.isTextBased()) throw new UserError('Play this in a regular text channel.');
  if (games.has(interaction.channelId)) throw new UserError('An imposter game is already running in this channel.');
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const hostId = interaction.user.id;
  const state = {
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    channel: interaction.channel,
    hostId,
    players: [hostId],
    names: { [hostId]: nameOf(interaction.user) },
    phase: 'lobby',
    category: null,
    word: null,
    imposterId: null,
    order: [],
    votes: new Map(),
    accused: null,
    winner: null,
    reason: null,
    lobbyMessage: null,
    startMessage: null,
    voteMessage: null,
    resultMessage: null,
    timer: null,
  };
  // The game is keyed by its channel, but the message has to exist before its buttons are built.
  const message = await interaction.channel.send({ content: 'Starting **Imposter**…', allowedMentions: { parse: [] } });
  state.lobbyMessage = message;
  games.set(state.channelId, state);
  await message.edit(lobbyPayload(state));
  arm(state, LOBBY_MS, () => closeLobby(state));

  const t = theme(interaction.guildId);
  await reply(interaction, {
    embeds: [note(t, 'dice', 'Lobby open. Press Join to play.')],
  });
}

export default {
  key: 'imposter',
  description: 'Find the imposter who does not know the word',
  async start(interaction) {
    await start(interaction);
  },
  components: { imp: onImposter },
};
