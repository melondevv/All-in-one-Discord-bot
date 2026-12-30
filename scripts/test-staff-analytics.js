// Automated test suite for Advanced Server Analytics and Staff Management 2.0 (no Discord token).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'melon-staff-'));
process.env.DATA_DIR = dataDir;

const GUILD = '100000000000000060';
const STAFF_ROLE = '300000000000000060';
const OTHER_ROLE = '300000000000000061';
const STAFF_A = '200000000000000061';
const STAFF_B = '200000000000000062';
const MEMBER_C = '200000000000000063';
const MANAGER = '200000000000000064';
const CHANNEL_1 = '400000000000000061';
const CHANNEL_2 = '400000000000000062';
const DAY = 86_400_000;

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
}

const { sql } = await import('../src/db.js');
const settings = await import('../src/settings.js');
const analytics = await import('../src/analytics.js');
const advanced = await import('../src/analytics-advanced.js');
const staff = await import('../src/staffmgmt.js');
const { collect } = await import('../src/bot.js');
const access = await import('../src/access.js');
const moduleManager = await import('../src/module-manager.js');

function makeGuild() {
  const role = { id: STAFF_ROLE, name: 'Moderator' };
  const other = { id: OTHER_ROLE, name: 'Member' };
  const mk = (uid, name, roles, joinedAgo = 60) => ({
    id: uid,
    displayName: name,
    joinedTimestamp: Date.now() - joinedAgo * DAY,
    user: { bot: false, username: name, displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png' },
    roles: { cache: new Map(roles.map((r) => [r.id, r])) },
  });
  const members = new Map([
    [STAFF_A, mk(STAFF_A, 'Alice', [role])],
    [STAFF_B, mk(STAFF_B, 'Bob', [role], 3)],
    [MEMBER_C, mk(MEMBER_C, 'Cara', [other])],
  ]);
  const channels = new Map([
    [CHANNEL_1, { id: CHANNEL_1, name: 'general', isVoiceBased: () => false, isThread: () => false }],
    [CHANNEL_2, { id: CHANNEL_2, name: 'support', isVoiceBased: () => false, isThread: () => false }],
  ]);
  return {
    id: GUILD,
    name: 'Test Server',
    memberCount: 3,
    members: { cache: members },
    roles: { cache: new Map([[STAFF_ROLE, role], [OTHER_ROLE, other]]) },
    channels: { cache: channels },
    voiceStates: { cache: new Map() },
  };
}

// 1. Analytics: per-channel and per-member tracking, flush, pending merge and pruning
await check('analytics: channel and member breakdowns', () => {
  const now = Date.now();
  analytics.resetAnalyticsMemory();
  sql('DELETE FROM analytics_daily WHERE guild_id = ?').run(GUILD);
  sql('DELETE FROM analytics_channels WHERE guild_id = ?').run(GUILD);
  sql('DELETE FROM analytics_members WHERE guild_id = ?').run(GUILD);

  analytics.record(GUILD, 'messages', 3, now, { channelId: CHANNEL_1, userId: STAFF_A });
  analytics.record(GUILD, 'messages', 2, now, { channelId: CHANNEL_2, userId: STAFF_B });
  analytics.record(GUILD, 'messages', 5, now - DAY, { channelId: CHANNEL_1, userId: STAFF_A });
  analytics.recordVoiceMinute(GUILD, STAFF_A, 30, now);
  analytics.recordVoiceMinute(GUILD, STAFF_B, 10, now - DAY);
  analytics.record(GUILD, 'messages', 99, now - 95 * DAY, { channelId: CHANNEL_2, userId: MEMBER_C });

  // Pending (unflushed) counts are included in reads.
  const pendingChannels = analytics.getChannelActivity(GUILD, 7, now);
  assert.equal(pendingChannels[0].channelId, CHANNEL_1);
  assert.equal(pendingChannels[0].messages, 8);
  assert.equal(pendingChannels[1].messages, 2);
  const pendingMembers = analytics.getMemberActivity(GUILD, 7, now);
  const alice = pendingMembers.find((row) => row.userId === STAFF_A);
  assert.equal(alice.messages, 8);
  assert.equal(alice.voiceMinutes, 30);
  assert.equal(alice.activeDays, 2);

  analytics.flushAnalytics();
  assert.equal(analytics.flushAnalytics(), 0);
  assert.equal(sql('SELECT COUNT(*) AS c FROM analytics_channels WHERE guild_id = ?').get(GUILD).c, 4);
  assert.equal(sql('SELECT COUNT(*) AS c FROM analytics_members WHERE guild_id = ?').get(GUILD).c, 5);
  assert.equal(analytics.getChannelActivity(GUILD, 7, now)[0].messages, 8);
  assert.equal(analytics.pruneAnalytics(now, 90), 1);
  const oldMember = sql('SELECT COUNT(*) AS c FROM analytics_members WHERE guild_id = ? AND user_id = ?').get(GUILD, MEMBER_C).c;
  assert.equal(oldMember, 0, '90-day pruning removes old member rows');
  analytics.resetAnalyticsMemory();
});

// 2. Message stats and member growth
await check('analytics: message stats, channel ranking and member growth', () => {
  const now = Date.now();
  analytics.resetAnalyticsMemory();
  sql('DELETE FROM analytics_daily WHERE guild_id = ?').run(GUILD);
  sql('DELETE FROM analytics_channels WHERE guild_id = ?').run(GUILD);
  analytics.record(GUILD, 'joins', 2, now - 2 * DAY);
  analytics.record(GUILD, 'leaves', 1, now - 2 * DAY);
  analytics.record(GUILD, 'joins', 1, now - DAY);
  analytics.record(GUILD, 'messages', 10, now - DAY, { channelId: CHANNEL_1, userId: STAFF_A });
  analytics.record(GUILD, 'messages', 4, now, { channelId: CHANNEL_2, userId: STAFF_B });
  analytics.flushAnalytics();

  const guild = makeGuild();
  const base = analytics.getAnalytics(guild, { days: 7, now });
  const ranking = advanced.getChannelRanking(guild, { days: 7, now });
  assert.equal(ranking[0].name, 'general');
  assert.equal(ranking[0].messages, 10);
  assert.equal(ranking[1].name, 'support');
  const stats = advanced.getMessageStats(base.series, ranking);
  assert.equal(stats.total, 14);
  assert.equal(stats.peakMessages, 10);
  assert.equal(stats.avgPerDay, 2);
  assert.equal(stats.busiestChannel.name, 'general');

  const growth = advanced.getMemberGrowth(base.series, 100);
  assert.equal(growth[growth.length - 1].members, 100, 'growth line is anchored to the current member count');
  assert.ok(growth[0].members < 100);
  const unanchored = advanced.getMemberGrowth(base.series, 0);
  assert.equal(unanchored[0].members, 0);
  assert.equal(unanchored[unanchored.length - 1].members, 2, 'net growth when the member count is unknown');
});

// 3. Retention predictions: deterministic, explainable and bounded
await check('analytics: deterministic retention predictions', () => {
  const active = advanced.predictRetention({ recentMessages: 12, recentVoiceMinutes: 40, priorMessages: 6, daysSinceActive: 0, tenureDays: 60 });
  assert.ok(active.stayChance >= 80, `active stay ${active.stayChance}`);
  assert.equal(active.leaveChance, 100 - active.stayChance);
  assert.equal(active.confidence, 'high');
  assert.ok(active.factors.length >= 3);

  const quiet = advanced.predictRetention({ recentMessages: 0, recentVoiceMinutes: 0, priorMessages: 0, daysSinceActive: null, tenureDays: 60 });
  assert.ok(quiet.stayChance <= 20, `quiet stay ${quiet.stayChance}`);
  assert.equal(quiet.confidence, 'low');

  const falling = advanced.predictRetention({ recentMessages: 1, recentVoiceMinutes: 0, priorMessages: 10, daysSinceActive: 1, tenureDays: 60 });
  const rising = advanced.predictRetention({ recentMessages: 10, recentVoiceMinutes: 0, priorMessages: 1, daysSinceActive: 1, tenureDays: 60 });
  assert.ok(rising.stayChance > falling.stayChance);
  assert.deepEqual(advanced.predictRetention({ recentMessages: 3, priorMessages: 3, daysSinceActive: 2 }), advanced.predictRetention({ recentMessages: 3, priorMessages: 3, daysSinceActive: 2 }));
  for (const sample of [active, quiet, falling, rising]) {
    assert.ok(sample.stayChance >= 5 && sample.stayChance <= 95);
    assert.equal(sample.stayChance + sample.leaveChance, 100);
  }
});

// 4. Staff Management config, warnings, promotions, reviews and leaderboard
await check('staff management: config, warnings, promotions and reviews', () => {
  const guild = makeGuild();
  const defaults = staff.getStaffMgmtConfig(GUILD);
  assert.equal(defaults.promotionScore, 100);
  assert.equal(defaults.dmOnWarning, true);
  assert.equal(defaults.promotionMessage, staff.DEFAULT_PROMOTION_MESSAGE);

  const saved = staff.saveStaffMgmtConfig(GUILD, {
    staffRoles: [STAFF_ROLE, STAFF_ROLE],
    promotionMessage: 'Nice work {user} -> {to} from {from}!',
    promotionScore: 42,
    dmOnWarning: false,
  });
  assert.deepEqual(saved.staffRoles, [STAFF_ROLE]);
  assert.equal(saved.promotionScore, 42);
  assert.equal(saved.dmOnWarning, false);
  assert.equal(saved.promotionMessage, 'Nice work {user} -> {to} from {from}!');
  assert.equal(staff.saveStaffMgmtConfig(GUILD, { promotionMessage: '   ' }).promotionMessage, staff.DEFAULT_PROMOTION_MESSAGE);
  assert.throws(() => staff.saveStaffMgmtConfig(GUILD, { promotionScore: -5 }), /promotionScore/);
  assert.equal(settings.getGuild(GUILD).staffmgmt.promotionScore, 42, 'config lives in guild settings for export/import');

  assert.throws(() => staff.addStaffWarning(GUILD, 'nope', { reason: 'x' }), /valid server member/);
  assert.throws(() => staff.addStaffWarning(GUILD, STAFF_A, { reason: '  ' }), /reason/);
  const warning = staff.addStaffWarning(GUILD, STAFF_B, { reason: 'Missed a raid', points: 99, issuedBy: { id: MANAGER, name: 'Manager' } });
  assert.equal(warning.points, 10, 'points are clamped to 1-10');
  assert.equal(warning.revoked, false);
  assert.equal(staff.countActiveWarnings(GUILD, STAFF_B).count, 1);
  const revoked = staff.revokeStaffWarning(GUILD, warning.id, { id: MANAGER, name: 'Manager' });
  assert.equal(revoked.revoked, true);
  assert.equal(staff.countActiveWarnings(GUILD, STAFF_B).count, 0);
  assert.equal(staff.listStaffWarnings(GUILD, { userId: STAFF_B }).length, 1);

  const promotion = staff.addStaffPromotion(GUILD, STAFF_A, { fromRole: 'Moderator', toRole: 'Senior Moderator', note: 'Great month', promotedBy: { id: MANAGER, name: 'Manager' } });
  assert.equal(promotion.announced, false);
  const message = staff.buildPromotionMessage(guild, { ...promotion, note: '' });
  assert.match(message, new RegExp(`<@${STAFF_A}>`));
  assert.match(message, /Moderator/);
  assert.match(message, /Senior Moderator/);
  const config = staff.getStaffMgmtConfig(GUILD);
  const everyone = staff.buildPromotionMessage(guild, promotion, { ...config, promotionMessage: 'hi @everyone {to}' });
  assert.ok(!/(^|[^\\u200b])@everyone/.test(everyone), 'mass mentions are broken up');
  assert.equal(staff.markPromotionAnnounced(GUILD, promotion.id, true).announced, true);

  assert.throws(() => staff.addStaffReview(GUILD, STAFF_A, { rating: 9 }), /whole number from 1 to 5/);
  const review = staff.addStaffReview(GUILD, STAFF_A, { rating: 5, strengths: 'Fast tickets', improvements: 'Delegate more', reviewedBy: { id: MANAGER, name: 'Manager' } });
  assert.equal(review.rating, 5);
  assert.equal(review.reviewerName, 'Manager');
  assert.equal(staff.listStaffReviews(GUILD, { userId: STAFF_A }).length, 1);
  assert.equal(staff.deleteStaffReview(GUILD, review.id), true);
  assert.equal(staff.listStaffReviews(GUILD, { userId: STAFF_A }).length, 0);
  staff.addStaffReview(GUILD, STAFF_A, { rating: 4, reviewedBy: { id: MANAGER, name: 'Manager' } });
});

// 5. Leaderboard scoring, ties, ready-for-promotion and member profile
await check('staff management: leaderboard scores from recorded data only', () => {
  const now = Date.now();
  const guild = makeGuild();
  analytics.resetAnalyticsMemory();
  sql('DELETE FROM analytics_daily WHERE guild_id = ?').run(GUILD);
  sql('DELETE FROM analytics_members WHERE guild_id = ?').run(GUILD);

  // Alice (STAFF_A): 12 messages, 20 voice minutes, 1 staff action, 1 ticket, 1 application, 1 review (4 stars), 0 warnings.
  // Bob (STAFF_B): 3 messages, 1 active warning.
  analytics.record(GUILD, 'messages', 12, now, { channelId: CHANNEL_1, userId: STAFF_A });
  analytics.recordVoiceMinute(GUILD, STAFF_A, 20, now);
  analytics.record(GUILD, 'messages', 3, now, { channelId: CHANNEL_1, userId: STAFF_B });
  analytics.flushAnalytics();
  sql("INSERT INTO staff_activity (guild_id, actor_id, actor_name, action, source, created_at) VALUES (?, ?, 'Alice', 'warn', 'bot', ?)").run(GUILD, STAFF_A, now);
  sql("INSERT INTO ticket_transcripts (guild_id, channel_id, channel_name, user_id, username, claimed_by, closed_by, closed_by_name, opened_at, closed_at, messages_json) VALUES (?, 'c1', 'ticket-x', 'u1', 'user', ?, 'u1', 'user', ?, ?, '[]')").run(GUILD, STAFF_A, now - DAY, now - 3600_000);
  const form = staff.ensureStaffApplicationForm(GUILD, { guild }).form;
  sql("INSERT INTO application_submissions (guild_id, form_id, app_code, user_id, user_tag, answers_json, reviewer_id, submitted_at, reviewed_at, updated_at) VALUES (?, ?, 'APP-1', 'u2', 'user#1', '[]', ?, ?, ?, ?)").run(GUILD, form.id, STAFF_A, now - DAY, now - 1000, now - 1000);
  const activeWarning = staff.addStaffWarning(GUILD, STAFF_B, { reason: 'Inactive', points: 2, issuedBy: { id: MANAGER, name: 'Manager' } });

  const board = staff.getStaffLeaderboard(guild, { days: 30, now });
  assert.equal(board.staff.length, 2, 'only staff-role members are on the roster');
  const alice = board.staff.find((row) => row.id === STAFF_A);
  const bob = board.staff.find((row) => row.id === STAFF_B);
  assert.equal(alice.messages, 12);
  assert.equal(alice.staffActions, 1);
  assert.equal(alice.tickets, 1);
  assert.equal(alice.applications, 1);
  assert.equal(alice.ratingAvg, 4);
  assert.equal(alice.warnings, 0);
  // 12 + 2*1 + 2*1 + 3*1 + 2*4 - 5*0 = 27
  assert.equal(alice.score, 27);
  assert.equal(bob.messages, 3);
  assert.equal(bob.warnings, 1);
  // 3 + 0 + 0 + 0 + 0 - 5 = 0 (minimum 0)
  assert.equal(bob.score, 0);
  assert.equal(board.staff[0].id, STAFF_A);
  assert.equal(board.staff[0].rank, 1);
  assert.equal(alice.readyForPromotion, false, '27 is under the 42 target');
  const lowered = staff.saveStaffMgmtConfig(GUILD, { promotionScore: 20 });
  assert.equal(lowered.promotionScore, 20);
  assert.equal(staff.getStaffLeaderboard(guild, { days: 30, now }).staff.find((row) => row.id === STAFF_A).readyForPromotion, true);
  assert.equal(staff.getStaffLeaderboard(guild, { days: 30, now }).staff.find((row) => row.id === STAFF_B).readyForPromotion, false);

  const detail = staff.getStaffMember(guild, STAFF_A, { days: 30, now });
  assert.equal(detail.member.id, STAFF_A);
  assert.ok(detail.reviews.length >= 1);
  assert.ok(detail.promotions.length === 1);
  const bobDetail = staff.getStaffMember(GUILD, STAFF_B);
  assert.equal(bobDetail.warnings.length, 2, 'one revoked warning and one active warning');
  assert.equal(bobDetail.warnings.filter((w) => !w.revoked).length, 1);
  staff.revokeStaffWarning(GUILD, activeWarning.id, { id: MANAGER, name: 'Manager' });
});

// 6. Staff applications template
await check('staff management: staff application template is created once', () => {
  const first = staff.ensureStaffApplicationForm(GUILD);
  assert.equal(first.created, false, 'form already created in the leaderboard test');
  assert.equal(first.form.name, 'Staff Application');
  assert.ok(first.form.questions.length >= 5);
  const other = '100000000000000061';
  const created = staff.ensureStaffApplicationForm(other);
  assert.equal(created.created, true);
  assert.equal(created.form.name, 'Staff Application');
  const again = staff.ensureStaffApplicationForm(other);
  assert.equal(again.created, false);
  assert.equal(again.form.id, created.form.id);
});

// 7. Wiring: settings, module metadata, slash command and dashboard route access
await check('staff management: settings, module and route wiring', async () => {
  assert.equal(settings.MODULES.staffmgmt.on, true);
  assert.ok(settings.STAFF_PAGE_KEYS.includes('staffmgmt'));
  assert.equal(moduleManager.getModuleMeta('staffmgmt')?.label, 'Staff management');
  assert.ok(moduleManager.getModuleMeta('staffmgmt')?.commands.includes('staff'));
  assert.equal(settings.moduleOn(GUILD, 'staffmgmt'), true);

  const { commands } = collect();
  const cmd = commands.get('staff');
  assert.ok(cmd, '/staff command is registered');
  const json = cmd.command.data.toJSON();
  const subs = json.options.map((option) => option.name);
  for (const name of ['warn', 'warnings', 'remove-warning', 'promote', 'review', 'leaderboard', 'profile']) {
    assert.ok(subs.includes(name), `missing /staff ${name}`);
  }

  assert.equal(access.routePageKey('/staffmgmt/overview'), 'staffmgmt');
  assert.equal(access.routePageKey('/staffmgmt/warnings/1/revoke'), 'staffmgmt');
  assert.equal(access.routePageKey('/staffmgmtx'), null);
  const viewer = { allowed: true, manager: false, pages: { staffmgmt: 'view' } };
  const editor = { allowed: true, manager: false, pages: { staffmgmt: 'edit' } };
  const manager = { allowed: true, manager: true, pages: {} };
  assert.equal(access.authorizeGuildRequest(viewer, 'GET', '/staffmgmt/overview').ok, true);
  assert.equal(access.authorizeGuildRequest(viewer, 'POST', '/staffmgmt/warnings').ok, false);
  assert.equal(access.authorizeGuildRequest(editor, 'POST', '/staffmgmt/warnings').ok, true);
  assert.equal(access.authorizeGuildRequest(manager, 'PUT', '/staffmgmt/config').ok, true);
  const noAccess = { allowed: true, manager: false, pages: {} };
  assert.equal(access.authorizeGuildRequest(noAccess, 'GET', '/staffmgmt/overview').ok, false);
});

rmSync(dataDir, { recursive: true, force: true });
console.log(`All ${passed} Staff Management & Analytics tests passed.`);
