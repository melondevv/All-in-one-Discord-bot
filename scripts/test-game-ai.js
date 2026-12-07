// Standalone tests for the bot opponent (`src/games/ai.js`) and bot games in the game modules.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'melon-test-'));
process.env.DATA_DIR = dataDir;

const { SlashCommandSubcommandBuilder } = await import('discord.js');
const ai = await import('../src/games/ai.js');
const gamesFeature = (await import('../src/features/games.js')).default;
const memoryFeature = (await import('../src/games/memory.js')).default;
const memoryMod = await import('../src/games/memory.js');
const battleshipFeature = (await import('../src/games/battleship.js')).default;
const { UserError } = await import('../src/util.js');

const GUILD_ID = '100000000000000301';
const BOT_ID = '300000000000000300';
const P1 = '300000000000000301';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n`, error);
    process.exitCode = 1;
  }
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function labelCount(payload, label) {
  let count = 0;
  for (const row of payload.components ?? []) {
    for (const button of row.toJSON().components) {
      if (button.label === label) count += 1;
    }
  }
  return count;
}

const TTT_LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
function tttWinner(board) {
  for (const [a, b, c] of TTT_LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) return board[a];
  }
  return null;
}

await test('command options: opponent optional, level added for bot games', () => {
  const command = gamesFeature.commands[0].data.toJSON();
  const byName = new Map(command.options.map((sub) => [sub.name, sub]));
  for (const name of ['tictactoe', 'connect4', 'memory', 'battleship']) {
    const sub = byName.get(name);
    assert.ok(sub, `${name} subcommand exists`);
    const opponent = sub.options.find((option) => option.name === 'opponent');
    assert.ok(opponent, `${name} has an opponent option`);
    assert.equal(opponent.required, false);
    const level = sub.options.find((option) => option.name === 'level');
    assert.ok(level, `${name} has a level option`);
    assert.equal(level.type, 3, 'level is a string option');
    assert.equal(level.required, false);
    assert.deepEqual(level.choices.map((choice) => choice.value), ['easy', 'medium', 'hard']);
    assert.equal(level.description, 'How hard the bot plays (bot games only)');
  }
  const memorySub = memoryFeature.options(new SlashCommandSubcommandBuilder().setName('memory').setDescription('x')).toJSON();
  assert.deepEqual(memorySub.options.map((o) => o.name), ['opponent', 'level']);
  const battleshipSub = battleshipFeature.options(new SlashCommandSubcommandBuilder().setName('battleship').setDescription('x')).toJSON();
  assert.deepEqual(battleshipSub.options.map((o) => o.name), ['opponent', 'level']);
  assert.equal(battleshipSub.options[0].required, false);
});

await test('tttMove: easy, medium takes a win and blocks', () => {
  assert.equal(ai.tttMove([0, 0, 0, 0, 0, 0, 0, 0, 0], 1, 'easy', () => 0), 0);
  assert.equal(ai.tttMove([0, 0, 0, 0, 0, 0, 0, 0, 0], 2, 'easy', () => 0.99), 8);

  assert.equal(ai.tttMove([1, 1, 0, 2, 2, 0, 0, 0, 0], 1, 'medium'), 2, 'takes the top row');
  assert.equal(ai.tttMove([2, 2, 0, 1, 0, 0, 1, 0, 0], 1, 'medium'), 2, 'blocks the opponent');
  assert.equal(ai.tttMove([1, 1, 0, 2, 2, 0, 0, 0, 0], 1, 'hard'), 2);
  assert.equal(ai.tttMove([2, 2, 0, 1, 0, 0, 1, 0, 0], 1, 'hard'), 2);
});

await test('tttMove: hard never loses, moving first and second, against every reply', () => {
  function explore(botMark) {
    const opponentMark = 3 - botMark;
    const board = Array(9).fill(0);
    let games = 0;
    let losses = 0;

    const walk = (turn) => {
      const winner = tttWinner(board);
      if (winner !== null) {
        games += 1;
        if (winner === opponentMark) losses += 1;
        return;
      }
      if (board.every(Boolean)) {
        games += 1;
        return;
      }
      if (turn === botMark) {
        const index = ai.tttMove(board, botMark, 'hard', () => 0);
        assert.ok(Number.isInteger(index) && !board[index], 'hard picks an empty square');
        board[index] = botMark;
        walk(opponentMark);
        board[index] = 0;
      } else {
        for (let index = 0; index < 9; index += 1) {
          if (board[index]) continue;
          board[index] = opponentMark;
          walk(botMark);
          board[index] = 0;
        }
      }
    };

    walk(1);
    return { games, losses };
  }

  const first = explore(1);
  assert.ok(first.games > 50, `played ${first.games} games`);
  assert.equal(first.losses, 0, 'bot never loses when it moves first');

  const second = explore(2);
  assert.ok(second.games > 50, `played ${second.games} games`);
  assert.equal(second.losses, 0, 'bot never loses when it moves second');
});

await test('connectMove: easy, immediate win and block on medium and hard', () => {
  const empty = () => Array.from({ length: 6 }, () => Array(7).fill(0));
  const win = empty();
  win[5] = [1, 1, 1, 0, 0, 0, 0];
  const block = empty();
  block[5] = [2, 2, 2, 0, 0, 0, 0];

  assert.equal(ai.connectMove(empty(), 1, 'easy', () => 0), 3);
  assert.equal(ai.connectMove(empty(), 1, 'easy', () => 0.99), 6);

  for (const level of ['medium', 'hard']) {
    assert.equal(ai.connectMove(win, 1, level), 3, `${level} takes the win`);
    assert.equal(ai.connectMove(block, 1, level), 3, `${level} blocks the loss`);
    assert.equal(ai.connectMove(win, 2, level), 3, `${level} takes the win as player two`);
    assert.equal(ai.connectMove(block, 2, level), 3, `${level} blocks the loss as player two`);
  }
});

await test('connectMove: hard answers under one second from empty and mid-game boards', () => {
  const empty = () => Array.from({ length: 6 }, () => Array(7).fill(0));
  const started = Date.now();
  const fromEmpty = ai.connectMove(empty(), 1, 'hard');
  assert.ok(Number.isInteger(fromEmpty) && fromEmpty >= 0 && fromEmpty <= 6);
  assert.ok(Date.now() - started < 1_000, `empty board took ${Date.now() - started}ms`);

  const mid = empty();
  mid[5] = [0, 1, 1, 2, 2, 1, 0];
  mid[4] = [0, 0, 1, 2, 1, 0, 0];
  mid[3] = [0, 0, 0, 2, 0, 0, 0];
  const startedMid = Date.now();
  const move = ai.connectMove(mid, 1, 'hard');
  assert.ok(Number.isInteger(move) && move >= 0 && move <= 6);
  assert.equal(mid[0][move], 0, 'hard does not pick a full column');
  assert.ok(Date.now() - startedMid < 1_000, `mid-game board took ${Date.now() - startedMid}ms`);
});

await test('battleshipShot: medium targets a neighbour after a hit', () => {
  const board = { ships: [{ length: 3, cells: [5, 6, 7] }], shots: Array(20).fill(null) };
  board.shots[6] = 'hit';
  for (let seed = 1; seed <= 10; seed += 1) {
    const shot = ai.battleshipShot(board, 'medium', mulberry32(seed));
    assert.ok([1, 5, 7, 11].includes(shot), `shot ${shot} is next to the hit`);
  }
});

await test('battleshipShot: no level ever repeats a shot', () => {
  const board = {
    ships: [
      { length: 3, cells: [0, 1, 2] },
      { length: 2, cells: [8, 13] },
      { length: 2, cells: [15, 16] },
    ],
    shots: Array(20).fill(null),
  };
  for (const index of [2, 5, 6, 7, 8, 9, 12, 19]) board.shots[index] = index === 8 ? 'hit' : 'miss';

  for (const level of ['easy', 'medium', 'hard']) {
    for (let seed = 1; seed <= 20; seed += 1) {
      const shot = ai.battleshipShot(board, level, mulberry32(seed));
      assert.ok(shot === null || board.shots[shot] === null, `${level} repeated shot ${shot}`);
    }
  }
});

await test('battleshipShot: hard picks cells that fit the remaining ships', () => {
  // Only [0, 1, 2] can hold the last length-3 ship; every other cell is a known miss.
  const board = { ships: [{ length: 3, cells: [0, 1, 2] }], shots: Array(20).fill('miss') };
  board.shots[0] = null;
  board.shots[1] = null;
  board.shots[2] = null;
  for (let seed = 1; seed <= 10; seed += 1) {
    const shot = ai.battleshipShot(board, 'hard', mulberry32(seed));
    assert.ok([0, 1, 2].includes(shot), `hard shot ${shot} fits the only placement`);
  }
});

await test('memory bot: hard takes a known pair', () => {
  const deck = [...memoryMod.EMOJIS, ...memoryMod.EMOJIS];
  const state = memoryMod.createMemoryState({ guildId: GUILD_ID, players: [P1, BOT_ID], deck, messageId: '1', phase: 'playing' });
  const memory = ai.createBotMemory();
  const first = deck.indexOf('🍎');
  const second = deck.lastIndexOf('🍎');
  memory.set(first, '🍎');
  memory.set(second, '🍎');
  const picks = ai.memoryBotTurn(state, memory, 'hard', () => 0.5);
  assert.deepEqual(picks, [first, second]);
});

await test('memory bot: hard remembers every card it sees, easy rarely does', () => {
  const deck = [...memoryMod.EMOJIS, ...memoryMod.EMOJIS];
  const makeState = () => memoryMod.createMemoryState({ guildId: GUILD_ID, players: [P1, BOT_ID], deck, messageId: '1', phase: 'playing' });

  const hardMemory = ai.createBotMemory();
  ai.memoryBotTurn(makeState(), hardMemory, 'hard', () => 0.99);
  assert.equal(hardMemory.size, 2, 'hard remembers both cards from its turn');

  const easyMemory = ai.createBotMemory();
  ai.memoryBotTurn(makeState(), easyMemory, 'easy', () => 0.99);
  assert.equal(easyMemory.size, 0, 'easy can forget both cards');

  const mediumMemory = ai.createBotMemory();
  ai.rememberCard(mediumMemory, 'medium', 0, '🍎', () => 0.59);
  assert.equal(mediumMemory.size, 1, 'medium remembers under 60%');
  ai.rememberCard(mediumMemory, 'medium', 1, '🍌', () => 0.61);
  assert.equal(mediumMemory.size, 1, 'medium forgets over 60%');
});

// --- start() and turn flow with fake interactions -------------------------------------------------

function fakeMessage(id) {
  const edits = [];
  const message = {
    id,
    edits,
    edit: async (payload) => {
      edits.push(payload);
      return message;
    },
  };
  return message;
}

function makeTttStart({ opponent = null, level = 'easy', subcommand = 'tictactoe', message }) {
  const out = { deferred: false, replied: null };
  const interaction = {
    guildId: GUILD_ID,
    channelId: '400000000000000301',
    user: { id: P1 },
    client: { user: { id: BOT_ID } },
    channel: { isTextBased: () => true, send: async () => message },
    options: { getUser: () => opponent, getString: () => level, getSubcommand: () => subcommand },
    deferred: false,
    replied: false,
    deferReply: async () => {
      out.deferred = true;
      interaction.deferred = true;
    },
    editReply: async (payload) => { out.replied = payload; },
    reply: async (payload) => { out.replied = payload; },
  };
  return { interaction, out };
}

await test('start: tic-tac-toe against the bot skips Accept and the bot replies to a human move', async () => {
  const message = fakeMessage('500000000000000301');
  const { interaction } = makeTttStart({ message });
  await gamesFeature.commands[0].run(interaction);
  assert.equal(message.edits.length, 1, 'one board edit, no challenge');
  const board = message.edits[0];
  assert.equal(board.components.length, 3, 'tic-tac-toe grid, not Accept buttons');
  assert.match(board.embeds[0].toJSON().description, new RegExp(`Playing against <@${BOT_ID}> on easy`));
  assert.ok(!board.components.some((row) => row.toJSON().components.some((b) => b.label === 'Accept')));

  const updated = { payload: null };
  const move = {
    guildId: GUILD_ID,
    user: { id: P1 },
    update: async (payload) => { updated.payload = payload; },
  };
  await gamesFeature.components.game(move, ['move', message.id, '0']);
  assert.equal(labelCount(updated.payload, 'X'), 1, 'human mark is shown');
  assert.equal(labelCount(updated.payload, 'O'), 1, 'bot answered in the same update');
  assert.match(updated.payload.embeds[0].toJSON().description, new RegExp(`<@${P1}>'s turn`));
});

await test('start: Connect four against the bot starts at once and the bot drops a disc', async () => {
  const message = fakeMessage('500000000000000302');
  const { interaction } = makeTttStart({ message, level: 'medium', subcommand: 'connect4' });
  await gamesFeature.commands[0].run(interaction);
  assert.equal(message.edits.length, 1);
  const board = message.edits[0];
  assert.equal(board.components.length, 2, 'column buttons, not Accept buttons');
  assert.match(board.embeds[0].toJSON().description, new RegExp(`Playing against <@${BOT_ID}> on medium`));

  const updated = { payload: null };
  const move = {
    guildId: GUILD_ID,
    user: { id: P1 },
    update: async (payload) => { updated.payload = payload; },
  };
  await gamesFeature.components.game(move, ['drop', message.id, '0']);
  const text = updated.payload.embeds[0].toJSON().description;
  assert.ok(text.includes('🔴') && text.includes('🟡'), 'both discs are on the board');
  assert.match(text, new RegExp(`<@${P1}>'s turn`));
});

await test('start: Memory against the bot starts playing, not a challenge', async () => {
  const message = fakeMessage('500000000000000303');
  let replyPayload = null;
  const interaction = {
    guildId: GUILD_ID,
    channelId: '400000000000000301',
    user: { id: P1 },
    client: { user: { id: BOT_ID } },
    options: { getUser: () => ({ id: BOT_ID, bot: true }), getString: () => 'hard' },
    deferReply: async () => {},
    fetchReply: async () => message,
    editReply: async (payload) => { replyPayload = payload; },
  };
  await memoryFeature.start(interaction);
  assert.equal(replyPayload.components.length, 5, '20 cards plus the forfeit row');
  assert.match(replyPayload.embeds[0].toJSON().description, new RegExp(`Playing against <@${BOT_ID}> on hard`));
  assert.ok(!replyPayload.components.some((row) => row.toJSON().components.some((b) => b.label === 'Accept')));

  // Other bots are still refused, and so is the same person.
  await assert.rejects(memoryFeature.start({ ...interaction, options: { getUser: () => ({ id: '999', bot: true }), getString: () => 'hard' } }), UserError);
  await assert.rejects(memoryFeature.start({ ...interaction, options: { getUser: () => ({ id: P1, bot: false }), getString: () => 'hard' } }), UserError);
});

await test('start: Battleship against the bot sets the human fleet, then the bot fires back', async () => {
  const message = fakeMessage('500000000000000304');
  let replyPayload = null;
  const interaction = {
    guildId: GUILD_ID,
    channelId: '400000000000000301',
    user: { id: P1 },
    client: { user: { id: BOT_ID } },
    channel: { isTextBased: () => true, send: async () => message },
    options: { getUser: () => null, getString: () => 'hard' },
    deferred: false,
    replied: false,
    deferReply: async () => { interaction.deferred = true; },
    editReply: async (payload) => { replyPayload = payload; },
    reply: async (payload) => { replyPayload = payload; },
  };
  await battleshipFeature.start(interaction);
  const setup = message.edits.at(-1);
  assert.match(setup.embeds[0].toJSON().description, /The bot is ready/);
  assert.match(setup.embeds[0].toJSON().description, new RegExp(`Playing against <@${BOT_ID}> on hard`));
  assert.ok(!setup.components.some((row) => row.toJSON().components.some((b) => b.label === 'Accept')));
  assert.ok(replyPayload);

  const ready = {
    guildId: GUILD_ID,
    user: { id: P1 },
    update: async () => {},
  };
  await battleshipFeature.components.bship(ready, ['ready', message.id]);
  const play = message.edits.at(-1);
  assert.equal(play.components.length, 5, 'public message switched to the play grid');

  const fired = { payload: null };
  const fire = {
    guildId: GUILD_ID,
    user: { id: P1 },
    update: async (payload) => { fired.payload = payload; },
  };
  await battleshipFeature.components.bship(fire, ['fire', message.id, '0']);
  const text = fired.payload.embeds[0].toJSON().description;
  assert.match(text, new RegExp(`<@${BOT_ID}> fired at`), 'the bot fired back');
});

const { closeDatabase } = await import('../src/db.js');
closeDatabase();
rmSync(dataDir, { recursive: true, force: true });

if (failed > 0) {
  console.error(`Game AI: ${failed} failed, ${passed} passed.`);
  process.exit(1);
}
console.log(`Game AI: ${passed} tests passed.`);
