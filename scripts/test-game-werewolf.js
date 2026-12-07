// Standalone tests for Werewolf (`src/games/werewolf.js`).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'melon-test-'));
process.env.DATA_DIR = dataDir;

const {
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
  SlashCommandSubcommandBuilder,
} = await import('discord.js');
const mod = await import('../src/games/werewolf.js');
const werewolf = mod.default;
const { UserError } = await import('../src/util.js');

const GUILD_ID = '100000000000000201';
const NAMES = ['Alice', 'Bob', 'Cara', 'Dan', 'Eve', 'Fay', 'Gus', 'Hana', 'Ivan', 'Jude', 'Kira', 'Leo', 'Milo'];
const uid = (n) => `3000000000000002${String(n).padStart(2, '0')}`;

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

function assertDiscordPayload(payload, { expectUsers = null } = {}) {
  if (expectUsers) {
    assert.deepEqual(payload.allowedMentions, { users: expectUsers });
    for (const id of expectUsers) {
      assert.ok(payload.content.includes(`<@${id}>`), `start content pings ${id}`);
    }
  } else {
    assert.deepEqual(payload.allowedMentions, { parse: [] });
  }

  assert.ok(Array.isArray(payload.embeds) && payload.embeds.length >= 1);
  for (const e of payload.embeds) {
    const json = e.toJSON();
    if (json.title) assert.ok(json.title.length <= 256, 'embed title <= 256');
    if (json.description) assert.ok(json.description.length <= 4096, 'embed description <= 4096');
  }

  const rows = payload.components ?? [];
  assert.ok(rows.length <= 5, `action rows <= 5 (got ${rows.length})`);
  const seenIds = new Set();
  for (const row of rows) {
    const json = row.toJSON();
    assert.ok(json.components.length >= 1 && json.components.length <= 5, '1..5 components per row');
    for (const comp of json.components) {
      assert.ok(typeof comp.custom_id === 'string' && comp.custom_id.length > 0 && comp.custom_id.length <= 100);
      assert.ok(comp.custom_id.startsWith('wolf:'), `customId prefix: ${comp.custom_id}`);
      assert.ok(!seenIds.has(comp.custom_id), `duplicate customId: ${comp.custom_id}`);
      seenIds.add(comp.custom_id);
      if (comp.type === 3) {
        assert.equal(json.components.length, 1, 'select menu takes its own row');
        assert.ok(comp.options.length >= 1 && comp.options.length <= 25, 'select options 1..25');
      } else {
        const hasLabel = typeof comp.label === 'string' && comp.label.length >= 1 && comp.label.length <= 80;
        const hasEmoji = Boolean(comp.emoji);
        assert.ok(hasLabel || hasEmoji, `button ${comp.custom_id} needs label or emoji`);
      }
    }
  }
  return seenIds;
}

function makeChannel(id) {
  let seq = 0;
  const sent = [];
  const channel = {
    id,
    sent,
    isTextBased: () => true,
    async send(payload) {
      const msg = {
        id: `90000000000000${String(++seq).padStart(4, '0')}`,
        payload,
        edits: [],
        async edit(next) {
          msg.payload = next;
          msg.edits.push(next);
          return msg;
        },
      };
      sent.push(msg);
      return msg;
    },
  };
  return channel;
}

function makeStartInteraction(channel, userId, name) {
  const out = { deferred: false, reply: null };
  const interaction = {
    guildId: GUILD_ID,
    channelId: channel.id,
    channel,
    user: { id: userId, username: name },
    member: { displayName: name },
    deferred: false,
    replied: false,
    async deferReply() {
      interaction.deferred = true;
      out.deferred = true;
    },
    async editReply(payload) {
      out.reply = payload;
    },
    async reply(payload) {
      interaction.replied = true;
      out.reply = payload;
    },
  };
  return { interaction, out };
}

function makeComp(channel, userId, name, { values = null, permissions = [] } = {}) {
  const out = { updated: null, replied: null };
  const perms = new PermissionsBitField(permissions);
  const interaction = {
    guildId: GUILD_ID,
    channelId: channel.id,
    channel,
    user: { id: userId, username: name },
    member: { displayName: name, permissions: perms },
    memberPermissions: perms,
    values,
    async update(payload) {
      out.updated = payload;
    },
    async reply(payload) {
      out.replied = payload;
    },
  };
  return { interaction, out };
}

function extractGameId(lobbyMsg) {
  const btn = lobbyMsg.payload.components[0].toJSON().components[0];
  return btn.custom_id.split(':')[2];
}

function allComponentsDisabled(payload) {
  for (const row of payload.components ?? []) {
    for (const comp of row.toJSON().components) {
      if (!comp.disabled) return false;
    }
  }
  return true;
}

await test('module contract and subcommand build', () => {
  assert.equal(werewolf.key, 'werewolf');
  assert.equal(werewolf.description, 'Play Werewolf with 5 to 12 people');
  assert.ok(werewolf.description.length >= 1 && werewolf.description.length <= 100);
  assert.equal(typeof werewolf.start, 'function');
  assert.deepEqual(Object.keys(werewolf.components), ['wolf']);
  const sub = new SlashCommandSubcommandBuilder()
    .setName(werewolf.key)
    .setDescription(werewolf.description)
    .toJSON();
  assert.equal(sub.name, 'werewolf');
});

await test('assignRoles: exact role counts for 5, 6, 7, 10, 11, 12 players and bounds', () => {
  const expected = {
    5: { werewolf: 1, seer: 1, doctor: 0, villager: 3 },
    6: { werewolf: 1, seer: 1, doctor: 1, villager: 3 },
    7: { werewolf: 2, seer: 1, doctor: 1, villager: 3 },
    10: { werewolf: 2, seer: 1, doctor: 1, villager: 6 },
    11: { werewolf: 3, seer: 1, doctor: 1, villager: 6 },
    12: { werewolf: 3, seer: 1, doctor: 1, villager: 7 },
  };

  for (const [nStr, exp] of Object.entries(expected)) {
    const n = Number(nStr);
    const ids = Array.from({ length: n }, (_, i) => uid(i + 1));
    const roles = mod.assignRoles(ids, mulberry32(n * 17));
    assert.equal(Object.keys(roles).length, n);
    const counts = { werewolf: 0, seer: 0, doctor: 0, villager: 0 };
    for (const id of ids) counts[roles[id]] += 1;
    assert.deepEqual(counts, exp, `counts for ${n} players`);
  }

  // Default crypto.randomInt path works and shuffles
  const ids6 = Array.from({ length: 6 }, (_, i) => uid(i + 1));
  const seen = new Set();
  for (let i = 0; i < 20; i += 1) {
    const roles = mod.assignRoles(ids6);
    seen.add(ids6.map((id) => roles[id]).join(','));
  }
  assert.ok(seen.size > 1, 'default randomInt shuffles roles');

  assert.throws(() => mod.assignRoles(ids6.slice(0, 4)), RangeError);
  assert.throws(() => mod.assignRoles(Array.from({ length: 13 }, (_, i) => uid(i + 1))), RangeError);
});

await test('resolveNight: kill, doctor save, wolf tie, no picks, and dead actor ignored', () => {
  const baseRoles = { w1: 'werewolf', w2: 'werewolf', s: 'seer', d: 'doctor', v1: 'villager', v2: 'villager' };
  const allAlive = ['w1', 'w2', 's', 'd', 'v1', 'v2'];

  // Standard kill (plurality)
  const killRes = mod.resolveNight({
    roles: baseRoles,
    alive: allAlive,
    night: { wolfPicks: { w1: 'v1', w2: 'v1' }, doctorPick: 'v2' },
  });
  assert.deepEqual(killRes, { killed: 'v1', target: 'v1', protected: 'v2', saved: false });

  // Doctor save
  const saveRes = mod.resolveNight({
    roles: baseRoles,
    alive: allAlive,
    night: { wolfPicks: { w1: 'v1', w2: 'v1' }, doctorPick: 'v1' },
  });
  assert.deepEqual(saveRes, { killed: null, target: 'v1', protected: 'v1', saved: true });

  // Doctor can save themself
  const selfSave = mod.resolveNight({
    roles: baseRoles,
    alive: allAlive,
    night: { wolfPicks: { w1: 'd', w2: 'd' }, doctorPick: 'd' },
  });
  assert.deepEqual(selfSave, { killed: null, target: 'd', protected: 'd', saved: true });

  // Wolf tie: random among tied
  const tieState = {
    roles: baseRoles,
    alive: allAlive,
    night: { wolfPicks: { w1: 'v1', w2: 'v2' }, doctorPick: 's' },
  };
  assert.equal(mod.resolveNight(tieState, () => 0).killed, 'v1');
  assert.equal(mod.resolveNight(tieState, () => 0.99).killed, 'v2');

  // No picks -> no kill
  const noPicks = mod.resolveNight({
    roles: baseRoles,
    alive: allAlive,
    night: { wolfPicks: {}, doctorPick: null },
  });
  assert.deepEqual(noPicks, { killed: null, target: null, protected: null, saved: false });

  // Dead wolf pick & dead doctor save are ignored
  const deadIgnored = mod.resolveNight({
    roles: baseRoles,
    alive: ['w1', 's', 'v1', 'v2'],
    night: { wolfPicks: { w1: 'v1', w2: 'v2' }, doctorPick: 'v1' },
  });
  assert.deepEqual(deadIgnored, { killed: 'v1', target: 'v1', protected: null, saved: false });
});

await test('validNightTargets: doctor self-protect allowed, same target two nights in a row blocked', () => {
  const state = {
    players: ['w1', 'w2', 's', 'd', 'v1', 'v2'],
    roles: { w1: 'werewolf', w2: 'werewolf', s: 'seer', d: 'doctor', v1: 'villager', v2: 'villager' },
    alive: new Set(['w1', 'w2', 's', 'd', 'v1', 'v2']),
    lastDoctorPick: null,
  };

  assert.deepEqual(mod.validNightTargets(state, 'w1'), ['s', 'd', 'v1', 'v2'], 'werewolves cannot pick werewolves');
  assert.deepEqual(mod.validNightTargets(state, 's'), ['w1', 'w2', 'd', 'v1', 'v2'], 'seer cannot pick self');
  assert.ok(mod.validNightTargets(state, 'd').includes('d'), 'doctor can protect themself');
  assert.equal(mod.validNightTargets(state, 'v1').length, 0, 'villager has no night targets');

  // After protecting v1 on Night 1, v1 is excluded on Night 2
  state.lastDoctorPick = 'v1';
  assert.ok(!mod.validNightTargets(state, 'd').includes('v1'), 'doctor cannot protect same person twice in a row');
  assert.ok(mod.validNightTargets(state, 'd').includes('d'));

  // After protecting self, self is excluded next night
  state.lastDoctorPick = 'd';
  assert.ok(!mod.validNightTargets(state, 'd').includes('d'), 'doctor cannot protect self twice in a row');
  assert.ok(mod.validNightTargets(state, 'd').includes('v1'));
});

await test('tallyVotes: plurality, tie, skip winning, tie with skip, and empty', () => {
  assert.deepEqual(
    mod.tallyVotes({ p1: 'a', p2: 'a', p3: 'b' }),
    { counts: { a: 2, b: 1 }, removed: 'a', tied: false, skipped: false },
  );
  assert.deepEqual(
    mod.tallyVotes({ p1: 'a', p2: 'b' }),
    { counts: { a: 1, b: 1 }, removed: null, tied: true, skipped: false },
  );
  assert.deepEqual(
    mod.tallyVotes({ p1: 'skip', p2: 'skip', p3: 'a' }),
    { counts: { skip: 2, a: 1 }, removed: null, tied: false, skipped: true },
  );
  assert.deepEqual(
    mod.tallyVotes({ p1: 'skip', p2: 'a' }),
    { counts: { skip: 1, a: 1 }, removed: null, tied: true, skipped: false },
  );
  assert.deepEqual(
    mod.tallyVotes({}),
    { counts: {}, removed: null, tied: false, skipped: false },
  );
});

await test('winner: villagers win, werewolves win (equal and majority), and ongoing', () => {
  const roles = { w1: 'werewolf', w2: 'werewolf', s: 'seer', d: 'doctor', v1: 'villager', v2: 'villager' };
  assert.equal(mod.winner({ roles, alive: ['w1', 'w2', 's', 'd', 'v1'] }), null, '2 wolves vs 3 others continues');
  assert.equal(mod.winner({ roles, alive: ['w1', 'w2', 's', 'd'] }), 'werewolves', '2 wolves == 2 others');
  assert.equal(mod.winner({ roles, alive: ['w1', 'w2', 's'] }), 'werewolves', '2 wolves > 1 other');
  assert.equal(mod.winner({ roles, alive: ['s', 'd', 'v1'] }), 'villagers', '0 wolves left');
  assert.equal(mod.winner({ roles, alive: ['w1', 's', 'd'] }), null, '1 wolf vs 2 others continues');
  assert.equal(mod.winner({ roles, alive: ['w1', 's'] }), 'werewolves', '1 wolf == 1 other');
});

await test('lobby: one per channel, join/leave/start/cancel permissions, min 5, max 12', async () => {
  const channel = makeChannel('400000000000000201');
  const startCall = makeStartInteraction(channel, uid(1), NAMES[0]);
  await werewolf.start(startCall.interaction);
  assert.equal(channel.sent.length, 1);
  assertDiscordPayload(channel.sent[0].payload);

  const gameId = extractGameId(channel.sent[0]);

  // Second game in same channel is refused
  await assert.rejects(
    werewolf.start(makeStartInteraction(channel, uid(2), NAMES[1]).interaction),
    UserError,
  );

  // Host is already joined and cannot join again or leave
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, uid(1), NAMES[0]).interaction, ['join', gameId]),
    UserError,
  );
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, uid(1), NAMES[0]).interaction, ['leave', gameId]),
    UserError,
  );

  // Non-member cannot leave
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, uid(2), NAMES[1]).interaction, ['leave', gameId]),
    UserError,
  );

  // Join players 2..5
  for (let i = 2; i <= 5; i += 1) {
    const c = makeComp(channel, uid(i), NAMES[i - 1]);
    await werewolf.components.wolf(c.interaction, ['join', gameId]);
    assertDiscordPayload(c.out.updated);
  }

  // Non-host cannot start or cancel even with 5 players
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, uid(2), NAMES[1]).interaction, ['start', gameId]),
    UserError,
  );
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, uid(2), NAMES[1]).interaction, ['cancel', gameId]),
    UserError,
  );

  // Player 5 leaves -> back to 4 players -> host cannot start
  const leaveCall = makeComp(channel, uid(5), NAMES[4]);
  await werewolf.components.wolf(leaveCall.interaction, ['leave', gameId]);
  assertDiscordPayload(leaveCall.out.updated);
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, uid(1), NAMES[0]).interaction, ['start', gameId]),
    UserError,
  );

  // Fill to 12 players; 13th is refused
  for (let i = 5; i <= 12; i += 1) {
    await werewolf.components.wolf(makeComp(channel, uid(i), NAMES[i - 1]).interaction, ['join', gameId]);
  }
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, uid(13), NAMES[12]).interaction, ['join', gameId]),
    UserError,
  );

  // Host cancels -> lobby disabled, channel is free again
  const cancelCall = makeComp(channel, uid(1), NAMES[0]);
  await werewolf.components.wolf(cancelCall.interaction, ['cancel', gameId]);
  assertDiscordPayload(cancelCall.out.updated);
  assert.ok(allComponentsDisabled(cancelCall.out.updated));

  // Can open a fresh lobby now
  const channel2Start = makeStartInteraction(channel, uid(1), NAMES[0]);
  await werewolf.start(channel2Start.interaction);
  const gameId2 = extractGameId(channel.sent.at(-1));
  await werewolf.components.wolf(makeComp(channel, uid(1), NAMES[0]).interaction, ['cancel', gameId2]);
});

await test('interactive game: My role, Seer answer, Doctor consecutive-night block, dead vote refused, End game & win', async () => {
  const channel = makeChannel('400000000000000202');
  const players = Array.from({ length: 6 }, (_, i) => ({ id: uid(i + 1), name: NAMES[i] }));

  await werewolf.start(makeStartInteraction(channel, players[0].id, players[0].name).interaction);
  const lobbyMsg = channel.sent[0];
  const gameId = extractGameId(lobbyMsg);

  for (let i = 1; i < players.length; i += 1) {
    await werewolf.components.wolf(makeComp(channel, players[i].id, players[i].name).interaction, ['join', gameId]);
  }

  // Host starts the 6-player game (1 werewolf, 1 seer, 1 doctor, 3 villagers)
  const startBtn = makeComp(channel, players[0].id, players[0].name);
  await werewolf.components.wolf(startBtn.interaction, ['start', gameId]);
  assert.ok(allComponentsDisabled(startBtn.out.updated), 'lobby buttons disabled on start');

  // Start message + Night 1 message sent
  assert.equal(channel.sent.length, 3);
  const startMsg = channel.sent[1];
  const night1Msg = channel.sent[2];
  assertDiscordPayload(startMsg.payload, { expectUsers: players.map((p) => p.id) });
  assertDiscordPayload(night1Msg.payload);
  assert.match(night1Msg.payload.embeds[0].toJSON().title, /Night 1/);

  // Outsider cannot check role
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, uid(99), 'Outsider').interaction, ['role', gameId]),
    UserError,
  );

  // Every player checks My role ephemerally so we know who has which role
  const byRole = { werewolf: [], seer: [], doctor: [], villager: [] };
  for (const p of players) {
    const c = makeComp(channel, p.id, p.name);
    await werewolf.components.wolf(c.interaction, ['role', gameId]);
    assert.equal(c.out.replied.flags, MessageFlags.Ephemeral);
    assertDiscordPayload(c.out.replied);
    const desc = c.out.replied.embeds[0].toJSON().description;
    if (desc.includes('You are a **Werewolf**')) byRole.werewolf.push(p);
    else if (desc.includes('You are a **Seer**')) byRole.seer.push(p);
    else if (desc.includes('You are a **Doctor**')) byRole.doctor.push(p);
    else if (desc.includes('You are a **Villager**')) byRole.villager.push(p);
  }
  assert.equal(byRole.werewolf.length, 1);
  assert.equal(byRole.seer.length, 1);
  assert.equal(byRole.doctor.length, 1);
  assert.equal(byRole.villager.length, 3);

  const wolf = byRole.werewolf[0];
  const seer = byRole.seer[0];
  const doctor = byRole.doctor[0];
  const [v1, v2, v3] = byRole.villager;

  // Villager cannot use Night action
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, v1.id, v1.name).interaction, ['act', gameId, '1']),
    UserError,
  );

  // Seer opens Night action, inspects the werewolf -> gets "<name> is a werewolf" immediately
  const seerOpen = makeComp(channel, seer.id, seer.name);
  await werewolf.components.wolf(seerOpen.interaction, ['act', gameId, '1']);
  assert.equal(seerOpen.out.replied.flags, MessageFlags.Ephemeral);
  assertDiscordPayload(seerOpen.out.replied);

  const seerPick = makeComp(channel, seer.id, seer.name, { values: [wolf.id] });
  await werewolf.components.wolf(seerPick.interaction, ['nightpick', gameId, '1']);
  assertDiscordPayload(seerPick.out.updated);
  assert.match(seerPick.out.updated.embeds[0].toJSON().description, new RegExp(`${wolf.name} is a werewolf`));

  // Seer cannot inspect a second time in the same night
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, seer.id, seer.name).interaction, ['act', gameId, '1']),
    UserError,
  );
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, seer.id, seer.name, { values: [v1.id] }).interaction, ['nightpick', gameId, '1']),
    UserError,
  );

  // Werewolf picks v2, then changes pick to v1 before night ends
  const wolfPick1 = makeComp(channel, wolf.id, wolf.name, { values: [v2.id] });
  await werewolf.components.wolf(wolfPick1.interaction, ['nightpick', gameId, '1']);
  assertDiscordPayload(wolfPick1.out.updated);
  const wolfPick2 = makeComp(channel, wolf.id, wolf.name, { values: [v1.id] });
  await werewolf.components.wolf(wolfPick2.interaction, ['nightpick', gameId, '1']);
  assertDiscordPayload(wolfPick2.out.updated);

  // Doctor protects v2 (so v1 dies!). This completes Night 1 -> Day 1 begins!
  const docPick = makeComp(channel, doctor.id, doctor.name, { values: [v2.id] });
  await werewolf.components.wolf(docPick.interaction, ['nightpick', gameId, '1']);
  assert.ok(allComponentsDisabled(night1Msg.payload), 'Night 1 message disabled when Day 1 starts');

  assert.equal(channel.sent.length, 4);
  const day1Msg = channel.sent[3];
  assertDiscordPayload(day1Msg.payload);
  const day1Desc = day1Msg.payload.embeds[0].toJSON().description;
  assert.match(day1Msg.payload.embeds[0].toJSON().title, /Day 1/);
  assert.match(day1Desc, new RegExp(v1.name));
  assert.match(day1Desc, /Villager/);

  // Dead player (v1) cannot vote
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, v1.id, v1.name, { values: [wolf.id] }).interaction, ['vote', gameId, '1']),
    UserError,
  );

  // Alive players vote: test changing vote + live counts by name, then Skip wins so Night 2 starts
  const aliveDay1 = [wolf, seer, doctor, v2, v3];
  const vote1 = makeComp(channel, v2.id, v2.name, { values: [v3.id] });
  await werewolf.components.wolf(vote1.interaction, ['vote', gameId, '1']);
  assert.match(vote1.out.updated.embeds[0].toJSON().description, new RegExp(`\\*\\*${v3.name}\\*\\*: 1`));

  // v2 changes vote to Skip
  const voteChange = makeComp(channel, v2.id, v2.name, { values: ['skip'] });
  await werewolf.components.wolf(voteChange.interaction, ['vote', gameId, '1']);
  assert.match(voteChange.out.updated.embeds[0].toJSON().description, /\*\*Skip\*\*: 1/);
  assert.ok(!voteChange.out.updated.embeds[0].toJSON().description.includes(`**${v3.name}**: 1`));

  // Rest of alive players vote Skip -> Day 1 ends, Night 2 begins
  for (const p of aliveDay1.filter((x) => x.id !== v2.id)) {
    const vc = makeComp(channel, p.id, p.name, { values: ['skip'] });
    await werewolf.components.wolf(vc.interaction, ['vote', gameId, '1']);
  }

  assert.equal(channel.sent.length, 5);
  const night2Msg = channel.sent[4];
  assert.match(night2Msg.payload.embeds[0].toJSON().title, /Night 2/);

  // Dead player cannot use Night action on Night 2
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, v1.id, v1.name).interaction, ['act', gameId, '2']),
    UserError,
  );

  // Seer inspects a non-werewolf on Night 2 -> "<name> is not a werewolf"
  const seerNight2 = makeComp(channel, seer.id, seer.name, { values: [v2.id] });
  await werewolf.components.wolf(seerNight2.interaction, ['nightpick', gameId, '2']);
  assert.match(seerNight2.out.updated.embeds[0].toJSON().description, new RegExp(`${v2.name} is not a werewolf`));

  // Doctor protected v2 on Night 1 -> v2 must NOT appear in Night 2 menu and must be rejected if submitted
  const docOpen2 = makeComp(channel, doctor.id, doctor.name);
  await werewolf.components.wolf(docOpen2.interaction, ['act', gameId, '2']);
  const docMenu2 = docOpen2.out.replied.components[0].toJSON().components[0];
  assert.ok(!docMenu2.options.some((o) => o.value === v2.id), 'v2 omitted from Doctor menu on Night 2');
  assert.ok(docMenu2.options.some((o) => o.value === doctor.id), 'doctor can still pick self on Night 2');
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, doctor.id, doctor.name, { values: [v2.id] }).interaction, ['nightpick', gameId, '2']),
    UserError,
  );

  // Doctor saves v3, wolf attacks v3 -> nobody dies on Night 2!
  await werewolf.components.wolf(makeComp(channel, wolf.id, wolf.name, { values: [v3.id] }).interaction, ['nightpick', gameId, '2']);
  await werewolf.components.wolf(makeComp(channel, doctor.id, doctor.name, { values: [v3.id] }).interaction, ['nightpick', gameId, '2']);

  assert.equal(channel.sent.length, 6);
  const day2Msg = channel.sent[5];
  assert.match(day2Msg.payload.embeds[0].toJSON().description, /Nobody died during the night/);

  // Non-host without Manage Server cannot press End game
  const nonHost = players.find((p) => p.id !== players[0].id);
  await assert.rejects(
    werewolf.components.wolf(makeComp(channel, nonHost.id, nonHost.name).interaction, ['end', gameId]),
    UserError,
  );

  // Everyone alive votes out the werewolf -> Villagers win!
  for (const p of aliveDay1) {
    await werewolf.components.wolf(makeComp(channel, p.id, p.name, { values: [wolf.id] }).interaction, ['vote', gameId, '2']);
  }

  assert.equal(channel.sent.length, 7);
  const endMsg = channel.sent[6];
  assertDiscordPayload(endMsg.payload);
  assert.match(endMsg.payload.embeds[0].toJSON().title, /Villagers win/);
  const endDesc = endMsg.payload.embeds[0].toJSON().description;
  for (const p of players) assert.ok(endDesc.includes(p.name), `end reveals ${p.name}`);
  assert.ok(allComponentsDisabled(startMsg.payload), 'start message My role disabled at game end');
});

await test('End game button allowed for Manage Server and werewolf pack sees teammate names', async () => {
  const channel = makeChannel('400000000000000203');
  const players = Array.from({ length: 7 }, (_, i) => ({ id: uid(i + 20), name: NAMES[i] }));

  await werewolf.start(makeStartInteraction(channel, players[0].id, players[0].name).interaction);
  const gameId = extractGameId(channel.sent[0]);
  for (let i = 1; i < players.length; i += 1) {
    await werewolf.components.wolf(makeComp(channel, players[i].id, players[i].name).interaction, ['join', gameId]);
  }
  await werewolf.components.wolf(makeComp(channel, players[0].id, players[0].name).interaction, ['start', gameId]);

  // With 7 players there are 2 werewolves; each must see the other's name in My role
  const wolves = [];
  for (const p of players) {
    const c = makeComp(channel, p.id, p.name);
    await werewolf.components.wolf(c.interaction, ['role', gameId]);
    const desc = c.out.replied.embeds[0].toJSON().description;
    if (desc.includes('You are a **Werewolf**')) wolves.push({ p, desc });
  }
  assert.equal(wolves.length, 2);
  assert.ok(wolves[0].desc.includes(wolves[1].p.name), 'wolf 1 sees wolf 2 name');
  assert.ok(wolves[1].desc.includes(wolves[0].p.name), 'wolf 2 sees wolf 1 name');

  // Non-host with Manage Server can end the game
  const modCall = makeComp(channel, players[3].id, players[3].name, {
    permissions: [PermissionFlagsBits.ManageGuild],
  });
  await werewolf.components.wolf(modCall.interaction, ['end', gameId]);
  assert.ok(allComponentsDisabled(modCall.out.updated), 'phase message disabled on End game');
  const endMsg = channel.sent.at(-1);
  assertDiscordPayload(endMsg.payload);
  assert.match(endMsg.payload.embeds[0].toJSON().title, /Werewolf ended/);
  for (const p of players) {
    assert.ok(endMsg.payload.embeds[0].toJSON().description.includes(p.name));
  }
});

const { closeDatabase } = await import('../src/db.js');
closeDatabase();
rmSync(dataDir, { recursive: true, force: true });

if (failed > 0) {
  console.error(`Werewolf: ${failed} failed, ${passed} passed.`);
  process.exit(1);
}
console.log(`Werewolf: ${passed} tests passed.`);
