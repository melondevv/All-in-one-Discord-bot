// Standalone checks for Imposter (`src/games/imposter.js`): word list, pure helpers, payloads
// and the whole lobby, clue, vote and guess flow with fake interactions.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'melon-test-'));
process.env.DATA_DIR = dataDir;

const { MessageFlags } = await import('discord.js');
const mod = await import('../src/games/imposter.js');
const { UserError } = await import('../src/util.js');

const GUILD = '100000000000000201';
const HOST = '300000000000000201';
const P2 = '300000000000000202';
const P3 = '300000000000000203';
const P4 = '300000000000000204';
const OUTSIDER = '300000000000000209';

let passed = 0;
let failed = 0;
let seq = 0;
const nextId = () => String(900000000000000000n + BigInt(++seq));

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

function makeMessage() {
  const message = {
    id: nextId(),
    payload: null,
    edits: [],
    async edit(payload) {
      message.payload = payload;
      message.edits.push(payload);
      return message;
    },
  };
  return message;
}

function makeChannel(channelId) {
  const channel = {
    id: channelId,
    sent: [],
    isTextBased: () => true,
    async send(payload) {
      const message = makeMessage();
      message.payload = payload;
      channel.sent.push(message);
      return message;
    },
  };
  return channel;
}

function makeStartInteraction(channel, userId = HOST, name = 'Host') {
  const interaction = {
    guildId: GUILD,
    channelId: channel.id,
    channel,
    user: { id: userId, username: name, globalName: name },
    deferred: false,
    replied: false,
    async deferReply() {
      interaction.deferred = true;
    },
    async editReply(payload) {
      interaction.response = payload;
    },
    async followUp(payload) {
      interaction.response = payload;
    },
  };
  return interaction;
}

function makeComponent(channelId, userId, options = {}) {
  const out = { updated: null, replies: [], modal: null, deferred: false };
  const name = options.name ?? `user-${userId}`;
  const interaction = {
    guildId: GUILD,
    channelId,
    channel: options.channel,
    user: { id: userId, username: name, globalName: name },
    memberPermissions: { has: () => Boolean(options.manage) },
    values: options.values,
    fields: options.fields,
    isModalSubmit: () => Boolean(options.modal),
    isStringSelectMenu: () => Boolean(options.select),
    isMessageComponent: () => !options.modal,
    async update(payload) {
      out.updated = payload;
    },
    async deferUpdate() {
      out.deferred = true;
    },
    async reply(payload) {
      out.replies.push(payload);
    },
    async deferReply() {
      out.deferred = true;
    },
    async editReply(payload) {
      out.replies.push(payload);
    },
    async followUp(payload) {
      out.replies.push(payload);
    },
    async showModal(modal) {
      out.modal = modal;
    },
  };
  return { interaction, out };
}

async function press(channelId, userId, args, options = {}) {
  const { interaction, out } = makeComponent(channelId, userId, options);
  await mod.default.components.imp(interaction, args);
  return out;
}

async function createLobby(channelId, playerIds = []) {
  const channel = makeChannel(channelId);
  await mod.default.start(makeStartInteraction(channel));
  for (const id of playerIds) await press(channel.id, id, ['join', channel.id], { name: `player-${id}` });
  return channel;
}

async function startedGame(channelId, playerIds = []) {
  const channel = await createLobby(channelId, playerIds);
  await press(channel.id, HOST, ['start', channel.id], { channel, name: 'Host' });
  return channel;
}

const wordText = async (channelId, userId) => {
  const out = await press(channelId, userId, ['word', channelId]);
  return out.replies[0].embeds[0].data.description;
};

async function findImposter(channelId, players) {
  for (const id of players) {
    if ((await wordText(channelId, id)).includes('You are the imposter')) return id;
  }
  throw new Error('No imposter among the players');
}

const vote = (channelId, voterId, targetId) =>
  press(channelId, voterId, ['vote', channelId], { select: true, values: [targetId] });

// Every payload has to fit what Discord accepts.
function checkPayload(payload, { mentionUsers = null } = {}) {
  if (mentionUsers) {
    assert.deepEqual(payload.allowedMentions, { users: mentionUsers }, 'the start message pings only its players');
    for (const mention of payload.content.matchAll(/<@(\d+)>/g)) {
      assert.ok(mentionUsers.includes(mention[1]), `unexpected ping <@${mention[1]}>`);
    }
    for (const id of mentionUsers) assert.ok(payload.content.includes(`<@${id}>`), `missing ping for ${id}`);
  } else {
    assert.deepEqual(payload.allowedMentions, { parse: [] }, 'never pings anyone else');
  }

  assert.ok(Array.isArray(payload.embeds) && payload.embeds.length >= 1, 'has an embed');
  for (const embed of payload.embeds) {
    const json = embed.toJSON();
    if (json.title) assert.ok(json.title.length <= 256, 'embed title <= 256');
    if (json.description) assert.ok(json.description.length <= 4096, 'embed description <= 4096');
  }

  const rows = payload.components ?? [];
  assert.ok(rows.length >= 1 && rows.length <= 5, `1 to 5 action rows (got ${rows.length})`);
  const ids = new Set();
  for (const row of rows) {
    const json = row.toJSON();
    assert.ok(json.components.length >= 1 && json.components.length <= 5, '1 to 5 controls in a row');
    for (const component of json.components) {
      if (component.custom_id !== undefined) {
        assert.ok(component.custom_id.startsWith('imp:'), `prefix: ${component.custom_id}`);
        assert.ok(component.custom_id.length <= 100, `custom id <= 100: ${component.custom_id}`);
        assert.ok(!ids.has(component.custom_id), `duplicate custom id: ${component.custom_id}`);
        ids.add(component.custom_id);
      }
      if (component.label) assert.ok(component.label.length <= 80, 'button label <= 80');
      if (component.options) {
        assert.ok(component.options.length >= 1 && component.options.length <= 25, '1 to 25 select options');
        for (const option of component.options) {
          assert.ok(option.label.length >= 1 && option.label.length <= 100, 'option label 1..100');
          assert.ok(option.value.length >= 1 && option.value.length <= 100, 'option value 1..100');
        }
      }
    }
  }
  return payload;
}

const makeState = (over = {}) => ({
  guildId: GUILD,
  channelId: '200000000000000299',
  channel: null,
  hostId: HOST,
  players: [HOST, P2, P3],
  names: { [HOST]: 'Host', [P2]: 'Bea', [P3]: 'Cal' },
  phase: 'lobby',
  category: 'Food',
  word: 'ice cream',
  imposterId: P2,
  order: [HOST, P2, P3],
  votes: new Map(),
  accused: null,
  winner: null,
  reason: null,
  lobbyMessage: null,
  startMessage: null,
  voteMessage: null,
  resultMessage: null,
  timer: null,
  ...over,
});

await test('word list: 12 or more categories with 20 or more unique everyday words each', () => {
  const bank = mod.WORD_BANK;
  const categories = Object.keys(bank);
  assert.ok(categories.length >= 12, `${categories.length} categories`);
  for (const category of categories) {
    const words = bank[category];
    assert.ok(Array.isArray(words), `${category} is a list`);
    assert.ok(words.length >= 20, `${category} has ${words.length} words`);
    assert.equal(new Set(words).size, words.length, `${category} has no duplicate words`);
    for (const word of words) {
      assert.equal(typeof word, 'string', `${category} words are strings`);
      assert.match(word, /^[a-z]+( [a-z]+)?$/, `${category}: "${word}" is one or two lowercase words`);
      assert.ok(word.length >= 2 && word.length <= 30, `${category}: "${word}" fits`);
    }
  }
});

await test('pickRound uses the rng for the category and the word', () => {
  const first = mod.pickRound(() => 0);
  assert.equal(first.category, mod.CATEGORIES[0]);
  assert.equal(first.word, mod.WORD_BANK[mod.CATEGORIES[0]][0]);

  const last = mod.pickRound(() => 0.999999);
  assert.equal(last.category, mod.CATEGORIES.at(-1));
  assert.equal(last.word, mod.WORD_BANK[mod.CATEGORIES.at(-1)].at(-1));

  for (const value of [0.01, 0.25, 0.5, 0.75, 0.99]) {
    const round = mod.pickRound(() => value);
    assert.ok(mod.CATEGORIES.includes(round.category), 'a real category');
    assert.ok(mod.WORD_BANK[round.category].includes(round.word), 'a word from that category');
  }
});

await test('pickImposter picks a whole player id and handles empty input', () => {
  const players = [P2, P3, P4];
  assert.equal(mod.pickImposter(players, () => 0), P2);
  assert.equal(mod.pickImposter(players, () => 0.5), P3);
  assert.equal(mod.pickImposter(players, () => 0.9999), P4);
  assert.equal(mod.pickImposter([P2], () => 0.7), P2);
  assert.equal(mod.pickImposter([], () => 0), null);
  assert.equal(mod.pickImposter([{ id: P2 }], () => 0), P2, 'player objects work too');
});

await test('tallyVotes: plurality, ties, empty ballots and Map or object input', () => {
  assert.equal(mod.tallyVotes(new Map([['a', P2], ['b', P2], ['c', P3]])), P2, 'plurality wins');
  assert.equal(mod.tallyVotes(new Map([['a', P2], ['b', P3]])), null, 'a tie accuses nobody');
  assert.equal(mod.tallyVotes(new Map()), null, 'no votes accuses nobody');
  assert.equal(mod.tallyVotes({ a: P2, b: P2, c: P3 }), P2, 'plain objects work');
  assert.equal(mod.tallyVotes(new Map([['a', P2], ['b', P2], ['c', P3], ['d', P3]])), null);
  assert.equal(mod.tallyVotes(new Map([['a', P2], ['b', P2], ['c', P3], ['d', P3], ['e', P2]])), P2, 'a later vote breaks the tie');
});

await test('isCorrectGuess ignores case, spaces, hyphens and punctuation', () => {
  assert.ok(mod.isCorrectGuess('Ice cream', 'icecream'));
  assert.ok(mod.isCorrectGuess('ICE-CREAM', 'Ice cream'));
  assert.ok(mod.isCorrectGuess(' ice  cream! ', 'Ice cream'));
  assert.ok(mod.isCorrectGuess('ice_cream', 'Ice-Cream'));
  assert.ok(mod.isCorrectGuess('  HOT DOG. ', 'hot dog'));
  assert.ok(!mod.isCorrectGuess('sherbet', 'ice cream'));
  assert.ok(!mod.isCorrectGuess('icecream', 'sherbet'));
  assert.ok(!mod.isCorrectGuess('', 'ice cream'));
  assert.ok(!mod.isCorrectGuess('   ', 'ice cream'));
  assert.ok(!mod.isCorrectGuess('icecream', ''));
});

await test('module contract and the imp component prefix', () => {
  const game = mod.default;
  assert.equal(game.key, 'imposter');
  assert.equal(game.description, 'Find the imposter who does not know the word');
  assert.ok(game.description.length >= 1 && game.description.length <= 100);
  assert.equal(typeof game.start, 'function');
  assert.deepEqual(Object.keys(game.components), ['imp']);
  assert.equal(typeof game.components.imp, 'function');
});

await test('payloads: lobby, start, vote and result fit Discord limits', () => {
  const lobby = checkPayload(mod.lobbyPayload(makeState({ players: [HOST] })));
  const lobbyButtons = lobby.components[0].toJSON().components;
  assert.deepEqual(lobbyButtons.map((button) => button.label), ['Join', 'Leave', 'Start', 'Cancel']);
  assert.equal(lobbyButtons[2].disabled, true, 'Start waits for three players');

  const ready = checkPayload(mod.lobbyPayload(makeState()));
  assert.equal(ready.components[0].toJSON().components[2].disabled, false, 'Start works with three players');

  const start = checkPayload(mod.startPayload(makeState({ phase: 'playing' })), { mentionUsers: [HOST, P2, P3] });
  assert.match(start.embeds[0].data.description, /Category:\*\* Food/);
  assert.equal(start.components[0].toJSON().components[0].label, 'See my word');
  assert.equal(start.components[0].toJSON().components[0].disabled, false);

  const votes = new Map([[HOST, P2]]);
  const voting = checkPayload(mod.votePayload(makeState({ phase: 'voting', votes })));
  const menu = voting.components[0].toJSON().components[0];
  assert.equal(menu.type, 3, 'the vote uses a select menu');
  assert.equal(menu.options.length, 3, 'one option per player');
  assert.equal(menu.disabled, false);
  assert.match(voting.embeds[0].data.description, /Voted \(1\/3\): <@300000000000000201>/);
  assert.match(voting.embeds[0].data.description, /Not yet: <@300000000000000202>/);

  const guessing = checkPayload(mod.resultPayload(makeState({ phase: 'guessing', accused: P2 })));
  assert.equal(guessing.components[0].toJSON().components[0].disabled, false);

  const done = checkPayload(mod.resultPayload(makeState({ phase: 'done', accused: P2, reason: 'wrong', winner: 'imposter' })));
  const guessButton = done.components[0].toJSON().components[0];
  assert.equal(guessButton.disabled, true, 'the guess closes with the game');
  assert.match(done.embeds[0].data.description, /Word:\*\* ice cream/);
  assert.match(done.embeds[0].data.description, /Imposter:\*\* <@300000000000000202>/);
});

await test('lobby: host joins, others join and leave, only the host starts', async () => {
  const channel = makeChannel('200000000000000211');
  await mod.default.start(makeStartInteraction(channel));
  const lobby = channel.sent[0].payload;
  checkPayload(lobby);
  assert.match(lobby.embeds[0].data.description, new RegExp(`<@${HOST}> is hosting`));
  assert.match(lobby.embeds[0].data.description, /\*\*Players \(1\/10\):\*\*/);

  const joined = await press(channel.id, P2, ['join', channel.id], { name: 'Bea' });
  checkPayload(joined.updated);
  assert.match(joined.updated.embeds[0].data.description, new RegExp(`<@${P2}>`));
  assert.match(joined.updated.embeds[0].data.description, /\*\*Players \(2\/10\):\*\*/);

  await assert.rejects(press(channel.id, P2, ['join', channel.id]), UserError, 'joining twice is refused');
  await assert.rejects(press(channel.id, HOST, ['leave', channel.id]), UserError, 'the host cannot leave');
  await assert.rejects(press(channel.id, OUTSIDER, ['leave', channel.id]), UserError, 'leaving without joining is refused');
  await assert.rejects(
    press(channel.id, P2, ['start', channel.id], { channel }),
    UserError,
    'only the host starts',
  );

  const left = await press(channel.id, P2, ['leave', channel.id]);
  assert.doesNotMatch(left.updated.embeds[0].data.description, new RegExp(`<@${P2}>`));

  await press(channel.id, P2, ['join', channel.id], { name: 'Bea' });
  await assert.rejects(press(channel.id, HOST, ['start', channel.id], { channel }), UserError, 'two players are not enough');
  const joinedThree = await press(channel.id, P3, ['join', channel.id], { name: 'Cal' });
  assert.equal(joinedThree.updated.components[0].toJSON().components[2].disabled, false);

  const started = await press(channel.id, HOST, ['start', channel.id], { channel, name: 'Host' });
  assert.match(started.updated.embeds[0].data.description, /The game has started/);
  assert.match(channel.sent[1].payload.content, new RegExp(`<@${HOST}>.*<@${P2}>.*<@${P3}>`));

  await assert.rejects(mod.default.start(makeStartInteraction(makeChannel(channel.id))), UserError, 'one game per channel');
});

await test('lobby: ten players fit and the eleventh is refused', async () => {
  const channel = makeChannel('200000000000000212');
  await mod.default.start(makeStartInteraction(channel));
  const extra = Array.from({ length: 9 }, (_, index) => `30000000000000031${index}`);
  let last = null;
  for (const id of extra) last = await press(channel.id, id, ['join', channel.id], { name: `player-${id}` });
  assert.match(last.updated.embeds[0].data.description, /\*\*Players \(10\/10\):\*\*/);
  await assert.rejects(press(channel.id, OUTSIDER, ['join', channel.id]), UserError, 'the game is full');
});

await test('lobby: the host cancels, closing the buttons and freeing the channel', async () => {
  const channel = await createLobby('200000000000000213', [P2]);
  await assert.rejects(press(channel.id, P2, ['cancel', channel.id]), UserError, 'only the host cancels');
  const cancelled = await press(channel.id, HOST, ['cancel', channel.id], { name: 'Host' });
  checkPayload(cancelled.updated);
  assert.match(cancelled.updated.embeds[0].data.description, /The host cancelled the game/);
  for (const button of cancelled.updated.components[0].toJSON().components) assert.equal(button.disabled, true);

  const again = makeChannel(channel.id);
  await mod.default.start(makeStartInteraction(again));
  assert.match(again.sent[0].payload.embeds[0].data.description, new RegExp(`<@${HOST}> is hosting`));
});

await test('start: pings the players once, shows the category and a clue order', async () => {
  const channel = await startedGame('200000000000000214', [P2, P3]);
  const message = channel.sent[1].payload;
  checkPayload(message, { mentionUsers: [HOST, P2, P3] });
  const text = message.embeds[0].data.description;
  assert.match(text, /Category:\*\* \S+/);
  assert.equal((text.match(/^\d+\. <@/gm) ?? []).length, 3, 'a numbered clue order for everyone');
  for (const id of [HOST, P2, P3]) assert.ok(text.includes(`<@${id}>`));
  assert.match(text, /Everyone except the imposter gets the same word/);
  const buttons = message.components[0].toJSON().components;
  assert.deepEqual(buttons.map((button) => button.label), ['See my word', 'Start vote', 'End game']);

  const order = [...text.matchAll(/^\d+\. <@(\d+)>/gm)].map((match) => match[1]);
  assert.deepEqual([...order].sort(), [HOST, P2, P3].sort(), 'everyone is in the clue order once');
});

await test('words: only players see one, and the imposter sees the category only', async () => {
  const players = [HOST, P2, P3];
  const channel = await startedGame('200000000000000215', [P2, P3]);

  await assert.rejects(press(channel.id, OUTSIDER, ['word', channel.id]), UserError, 'outsiders cannot peek');

  const imposterId = await findImposter(channel.id, players);
  const imposterText = await wordText(channel.id, imposterId);
  assert.match(imposterText, /You are the imposter/);
  assert.match(imposterText, /The category is \*\*.+?\*\*/);
  assert.doesNotMatch(imposterText, /Your word is/);

  const witnesses = players.filter((id) => id !== imposterId);
  for (const witness of witnesses) {
    const text = await wordText(channel.id, witness);
    assert.match(text, /Your word is \*\*.+?\*\*/);
    assert.doesNotMatch(text, /imposter/);
  }
  const shapes = await press(channel.id, witnesses[0], ['word', channel.id]);
  assert.equal(shapes.replies[0].flags, MessageFlags.Ephemeral, 'answers are private');
});

await test('vote: host starts it, outsiders are refused and a player may change their vote', async () => {
  const players = [HOST, P2, P3];
  const channel = await startedGame('200000000000000216', [P2, P3]);
  const imposterId = await findImposter(channel.id, players);
  const target = players.find((id) => id !== imposterId);
  const other = players.find((id) => id !== imposterId && id !== target);

  await assert.rejects(press(channel.id, P2, ['startvote', channel.id], { channel }), UserError, 'only the host starts the vote');
  const started = await press(channel.id, HOST, ['startvote', channel.id], { channel, name: 'Host' });
  assert.equal(started.deferred, true);
  const voteMessage = channel.sent.at(-1).payload;
  checkPayload(voteMessage);
  assert.equal(voteMessage.components[0].toJSON().components[0].options.length, 3);
  assert.equal(channel.sent[1].payload.components[0].toJSON().components[0].disabled, true, 'the old message is disabled');

  await assert.rejects(vote(channel.id, OUTSIDER, target), UserError, 'outsiders cannot vote');
  await assert.rejects(vote(channel.id, P2, OUTSIDER), UserError, 'a vote needs a player from the list');

  const first = await vote(channel.id, P2, other);
  assert.match(first.updated.embeds[0].data.description, /Voted \(1\/3\)/);
  assert.match(first.updated.embeds[0].data.description, new RegExp(`Voted \\(1/3\\): <@${P2}>`));

  const changed = await vote(channel.id, P2, target);
  assert.match(changed.updated.embeds[0].data.description, /Voted \(1\/3\)/, 'changing a vote does not add a voter');

  await vote(channel.id, P3, other);
  const last = await vote(channel.id, HOST, target);
  assert.equal(last.deferred, true, 'the last vote closes the ballot');

  const closed = channel.sent[2].payload;
  checkPayload(closed);
  assert.equal(closed.components[0].toJSON().components[0].disabled, true, 'the ballot is closed');

  const reveal = channel.sent.at(-1).payload;
  checkPayload(reveal);
  const text = reveal.embeds[0].data.description;
  assert.match(text, /not the imposter\. The imposter wins!/);
  assert.match(text, /Word:\*\* .+/);
  assert.match(text, new RegExp(`Imposter:\\*\\* <@${imposterId}>`));
});

await test('vote tie: nobody is accused and the imposter wins', async () => {
  const players = [HOST, P2, P3, P4];
  const channel = await startedGame('200000000000000217', [P2, P3, P4]);
  await press(channel.id, HOST, ['startvote', channel.id], { channel, name: 'Host' });

  await vote(channel.id, HOST, P2);
  await vote(channel.id, P2, P3);
  await vote(channel.id, P3, P2);
  await vote(channel.id, P4, P3);

  const reveal = channel.sent.at(-1).payload;
  checkPayload(reveal);
  assert.match(reveal.embeds[0].data.description, /tie, so nobody was accused\. The imposter wins!/);
  assert.match(reveal.embeds[0].data.description, /Word:\*\* .+/);
});

await test('caught imposter: only they may guess, and a wrong guess loses', async () => {
  const players = [HOST, P2, P3];
  const channel = await startedGame('200000000000000218', [P2, P3]);
  const imposterId = await findImposter(channel.id, players);
  const witness = players.find((id) => id !== imposterId);
  const word = (await wordText(channel.id, witness)).match(/Your word is \*\*(.+?)\*\*/)[1];

  await press(channel.id, HOST, ['startvote', channel.id], { channel, name: 'Host' });
  for (const id of players) await vote(channel.id, id, imposterId);

  const guessMessage = channel.sent.at(-1).payload;
  checkPayload(guessMessage);
  assert.equal(guessMessage.components[0].toJSON().components[0].label, 'Guess the word');
  assert.match(guessMessage.embeds[0].data.description, new RegExp(`<@${imposterId}>`));

  await assert.rejects(press(channel.id, witness, ['guess', channel.id]), UserError, 'only the imposter guesses');

  const opened = await press(channel.id, imposterId, ['guess', channel.id]);
  assert.ok(opened.modal, 'the button opens a modal');
  assert.equal(opened.modal.toJSON().custom_id, `imp:guess:${channel.id}`);

  const submitted = await press(channel.id, imposterId, ['guess', channel.id], {
    modal: true,
    fields: { getTextInputValue: () => 'definitely not the word' },
  });
  assert.equal(submitted.deferred, true);
  assert.match(submitted.replies[0].embeds[0].data.description, new RegExp(`The players win. It was \\*\\*${word}\\*\\*`));

  const reveal = channel.sent.at(-1).payload;
  checkPayload(reveal);
  assert.match(reveal.embeds[0].data.description, /guessed wrong\. The players win!/);
  assert.ok(reveal.embeds[0].data.description.includes(word));
  assert.equal(reveal.components[0].toJSON().components[0].disabled, true);
});

await test('caught imposter: a correct guess steals the win', async () => {
  const players = [HOST, P2, P3];
  const channel = await startedGame('200000000000000219', [P2, P3]);
  const imposterId = await findImposter(channel.id, players);
  const witness = players.find((id) => id !== imposterId);
  const word = (await wordText(channel.id, witness)).match(/Your word is \*\*(.+?)\*\*/)[1];

  await press(channel.id, HOST, ['startvote', channel.id], { channel, name: 'Host' });
  for (const id of players) await vote(channel.id, id, imposterId);

  const submitted = await press(channel.id, imposterId, ['guess', channel.id], {
    modal: true,
    fields: { getTextInputValue: () => word.toUpperCase() },
  });
  assert.match(submitted.replies[0].embeds[0].data.description, /You guessed it\. The imposter wins!/);

  const reveal = channel.sent.at(-1).payload;
  assert.match(reveal.embeds[0].data.description, /guessed the word and stole the win!/);
  assert.ok(reveal.embeds[0].data.description.includes(word));
  assert.equal(reveal.components[0].toJSON().components[0].disabled, true);
});

await test('end game: the host or a server manager can end it and everything is revealed', async () => {
  const channel = await startedGame('200000000000000220', [P2, P3]);
  await assert.rejects(press(channel.id, P2, ['end', channel.id]), UserError, 'a player cannot end it');

  const ended = await press(channel.id, P2, ['end', channel.id], { manage: true });
  assert.equal(ended.deferred, true);
  const reveal = channel.sent.at(-1).payload;
  checkPayload(reveal);
  const text = reveal.embeds[0].data.description;
  assert.match(text, /The game was ended early/);
  assert.match(text, /Word:\*\* .+/);
  assert.match(text, /Category:\*\* .+/);
  assert.match(text, /Imposter:\*\* <@\d+>/);
  assert.equal(channel.sent[1].payload.components[0].toJSON().components[0].disabled, true, 'old buttons are disabled');
});

await test('guessing after the game is over is refused', async () => {
  const players = [HOST, P2, P3];
  const channel = await startedGame('200000000000000221', [P2, P3]);
  const imposterId = await findImposter(channel.id, players);
  await press(channel.id, HOST, ['startvote', channel.id], { channel, name: 'Host' });
  for (const id of players) await vote(channel.id, id, imposterId);
  await press(channel.id, imposterId, ['guess', channel.id], {
    modal: true,
    fields: { getTextInputValue: () => 'wrong' },
  });
  await assert.rejects(
    press(channel.id, imposterId, ['guess', channel.id], {
      modal: true,
      fields: { getTextInputValue: () => 'wrong again' },
    }),
    UserError,
    'a finished guess is closed',
  );
});

const { closeDatabase } = await import('../src/db.js');
closeDatabase();
delete process.env.DATA_DIR;
rmSync(dataDir, { recursive: true, force: true });

if (failed > 0) {
  console.error(`Imposter: ${failed} failed, ${passed} passed.`);
  process.exit(1);
}
console.log(`Imposter: ${passed} tests passed.`);
