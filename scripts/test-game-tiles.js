// Standalone tests for the game emojis (`src/games/tiles.js`) and the games that use them.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'melon-test-'));

const tiles = await import('../src/games/tiles.js');
const { cardBack, cardFace } = await import('../src/games/cards.js');
const { TILE_NAMES, cardTile, installTiles, letterTile, loadTiles, renderTile, tile, tileStatus } = tiles;

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    console.error(`FAIL ${name}\n`, error);
    process.exitCode = 1;
  }
}

// A fake application emoji manager that records uploads.
function fakeClient(existing = []) {
  let next = 1000;
  const store = new Map(existing.map((name) => {
    next += 1;
    return [String(next), { id: String(next), name, animated: false }];
  }));
  const created = [];
  return {
    created,
    application: {
      emojis: {
        fetch: async () => store,
        create: async ({ name, attachment }) => {
          assert.ok(Buffer.isBuffer(attachment) && attachment.length > 0);
          next += 1;
          const emoji = { id: String(next), name, animated: false };
          store.set(emoji.id, emoji);
          created.push(name);
          return emoji;
        },
      },
    },
  };
}

await test('141 unique tile names that Discord accepts', () => {
  assert.equal(TILE_NAMES.length, 141);
  assert.equal(new Set(TILE_NAMES).size, TILE_NAMES.length);
  for (const name of TILE_NAMES) assert.match(name, /^[a-z0-9_]{2,32}$/);
});

await test('every tile renders to a small PNG', () => {
  for (const name of TILE_NAMES) {
    const png = renderTile(name);
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.ok(png.length < 256 * 1024, `${name} is too big for an emoji`);
  }
});

await test('card and letter names', () => {
  assert.equal(cardTile({ rank: 10, suit: '♥' }), 'gc_10h');
  assert.equal(cardTile({ rank: 14, suit: '♠' }), 'gc_as');
  assert.equal(cardTile({ rank: 11, suit: '♦' }), 'gc_jd');
  assert.equal(cardTile({ rank: 2, suit: '♣' }), 'gc_2c');
  assert.equal(letterTile('Q', 'y'), 'gw_qy');
  for (const suit of ['♠', '♥', '♦', '♣']) {
    for (let rank = 2; rank <= 14; rank += 1) assert.ok(TILE_NAMES.includes(cardTile({ rank, suit })));
  }
});

await test('games fall back to text before the set is installed', () => {
  assert.equal(tile('gw_ag'), null);
  assert.equal(cardFace({ rank: 14, suit: '♠' }), 'A♠');
  assert.equal(cardBack(), '🂠');
});

await test('install uploads only the missing tiles, then games use them', async () => {
  const client = fakeClient(['gw_ag', 'gc_as', 'ui_success']);
  await loadTiles(client);
  assert.equal(tileStatus().installed, 2);
  await installTiles(client);
  assert.equal(client.created.length, TILE_NAMES.length - 2);
  assert.ok(!client.created.includes('gw_ag'));
  assert.deepEqual(tileStatus(), { total: 141, installed: 141, running: false, error: null });
  assert.match(cardFace({ rank: 14, suit: '♠' }), /^<:gc_as:\d+>$/);
  assert.match(cardBack(), /^<:gc_back:\d+>$/);
});

await test('Wordle shows letter tiles once installed', async () => {
  const { boardPayload } = await import('../src/games/wordle.js');
  const state = { guildId: '1', userId: '2', day: '2026-12-04', answer: 'crane', guesses: ['crate'], done: false, solved: false };
  const text = boardPayload(state).embeds[0].data.description;
  assert.match(text, /<:gw_cg:\d+><:gw_rg:\d+><:gw_ag:\d+><:gw_tb:\d+><:gw_eg:\d+>/);
});

await test('a failed upload stops and reports the error', async () => {
  const client = fakeClient();
  client.application.emojis.fetch = async () => new Map();
  client.application.emojis.create = async () => { throw new Error('Maximum number of emojis reached'); };
  const log = console.error;
  console.error = () => {};
  try {
    await installTiles(client);
  } finally {
    console.error = log;
  }
  assert.deepEqual(tileStatus(), { total: 141, installed: 0, running: false, error: 'Maximum number of emojis reached' });
});

console.log(`Game emojis: ${passed} tests passed.`);
