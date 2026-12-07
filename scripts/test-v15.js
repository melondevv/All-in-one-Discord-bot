// Comprehensive automated test suite for Melon v1.5.0 systems (runs without a Discord token).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'melon-v15-'));
process.env.DATA_DIR = dataDir;

const GUILD = '100000000000000050';
const USER = '200000000000000050';
const MOD = '200000000000000051';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
}

// 1. Updater compatibility (jagvijayt-bot -> melondevv)
const { normalizeUpdateRepo, isLegacyRepoUrl } = await import('../src/updater-compat.js');
await check('updater-compat migrates legacy repo slug and URLs', () => {
  assert.equal(normalizeUpdateRepo('jagvijayt-bot/All-in-one-Discord-bot'), 'melondevv/All-in-one-Discord-bot');
  assert.equal(isLegacyRepoUrl('https://github.com/jagvijayt-bot/All-in-one-Discord-bot.git'), true);
  assert.equal(isLegacyRepoUrl('https://github.com/melondevv/All-in-one-Discord-bot.git'), false);
});

// 2. Embed Studio YAML & Multi-Embed payload
const { payloadToYaml, validateYamlEmbed } = await import('../src/embed-yaml.js');
const { validateMultiEmbedPayload } = await import('../src/embed-payload.js');
await check('embed-yaml round-trip and multi-embed validation', () => {
  const payload = { content: 'Hi', embeds: [{ title: 'Welcome', description: 'Hello world', color: '#8fd14f' }] };
  const clean = validateMultiEmbedPayload(payload);
  assert.equal(clean.embeds.length, 1);
  const yaml = payloadToYaml(payload);
  const parsed = validateYamlEmbed(yaml);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.payload.embeds[0].title, 'Welcome');
});

// 3. Security-net SSRF & secret encryption
const { validateMonitorTarget, encryptSecret, decryptSecret } = await import('../src/security-net.js');
await check('security-net blocks private/loopback targets and round-trips secrets', () => {
  assert.throws(() => validateMonitorTarget('http', 'http://127.0.0.1:8080/admin'));
  assert.throws(() => validateMonitorTarget('https', 'https://169.254.169.254/latest/meta-data'));
  const ok = validateMonitorTarget('https', 'https://example.com/health');
  assert.equal(ok.host, 'example.com');
  const enc = encryptSecret('top-secret-token');
  assert.notEqual(enc, 'top-secret-token');
  assert.equal(decryptSecret(enc), 'top-secret-token');
});

// 4. Numbered migrations & Event Bus & Job Scheduler
const { runMigrations, getMigrationStatus } = await import('../src/migrations.js');
const { emitEvent, onEvent, getRecentEvents } = await import('../src/event-bus.js');
const { enqueueJob, registerJobHandler, runDueJobsOnce } = await import('../src/job-scheduler.js');
await check('migrations, event bus, and persistent job scheduler', async () => {
  const res = runMigrations();
  assert.ok(res.latestVersion >= 6);
  assert.equal(getMigrationStatus().pendingCount, 0);

  let seen = null;
  const off = onEvent('test.ping', (e) => { seen = e; });
  emitEvent('test.ping', { guildId: GUILD, summary: 'hello' });
  off();
  assert.equal(seen?.type, 'test.ping');
  assert.ok(getRecentEvents(GUILD, { limit: 10 }).length >= 1);

  let ran = false;
  registerJobHandler('test.v15', async (p) => { ran = p.ok === true; });
  enqueueJob({ guildId: GUILD, kind: 'test.v15', payload: { ok: true }, runAt: Date.now() - 10 });
  await runDueJobsOnce(null);
  assert.equal(ran, true);
});

// 5. Customization Store, 15 Theme Presets, Branding, Response Templates, Module Manager
const { saveDraft, publishConfig, getScopeConfig, rollbackToHistory, listHistory } = await import('../src/customization-store.js');
const { THEME_PRESETS, compileThemeCss } = await import('../src/themes-engine.js');
const { validatePlaceholders, saveResponseTemplate, getResponseTemplate } = await import('../src/response-templates.js');
const { isProtectedModule, checkDependencyImpact } = await import('../src/module-manager.js');
await check('customization studio, 15 themes, strict placeholder validation, and module guards', () => {
  assert.ok(THEME_PRESETS.length >= 15);
  const css = compileThemeCss(THEME_PRESETS[0]);
  assert.ok(css.includes('--accent'));

  saveDraft('guild', GUILD, 'theme', { colors: { accent: '#8fd14f' } }, { id: MOD, username: 'mod' });
  publishConfig('guild', GUILD, 'theme', { id: MOD, username: 'mod' }, 'v1');
  const hist = listHistory('guild', GUILD, 'theme');
  assert.ok(hist.length >= 1);
  rollbackToHistory('guild', GUILD, 'theme', hist[0].id, { id: MOD, username: 'mod' });
  assert.ok(getScopeConfig('guild', GUILD, 'theme').published);

  const bad = validatePlaceholders('welcome.join', { content: 'Hi {nonexistent_var_xyz}' });
  assert.equal(bad.valid, false);
  saveResponseTemplate(GUILD, 'welcome.join', { content: 'Welcome {user} to {server}!' });
  assert.ok(getResponseTemplate(GUILD, 'welcome.join'));

  assert.equal(isProtectedModule('core'), true);
  assert.equal(checkDependencyImpact(GUILD, 'core', false).blocked, true);
});

// 6. Control Center redaction & 10-scope Backup/Restore
const { redactSensitive } = await import('../src/control-center.js');
const { BACKUP_SCOPES, createBackup, inspectBackup } = await import('../src/backup-migration.js');
await check('control center secret redaction and 10-scope checksummed backup', () => {
  assert.equal(BACKUP_SCOPES.length, 10);
  const fakeToken = ['MTIzNDU2Nzg5MDEyMzQ1Njc4', 'GhIjKl', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.');
  const red = redactSensitive(`DISCORD_TOKEN=${fakeToken}`);
  assert.ok(!red.includes('abcdefghijklmnopqrstuvwxyz'));
  const bk = createBackup({ scopes: ['settings', 'themes'], label: 'v15-test', actor: 'tester' });
  const insp = inspectBackup(bk.id);
  assert.equal(insp.compatible, true);
  assert.equal(insp.checksum.valid, true);
});

// 7. Native Case Capture, Modmail, Reports, Appeals, Shield, Secret Leak Guard, Hash Chain, Template Expr, Workflows v2
const { captureExternalCase } = await import('../src/features/case-capture.js');
const { createReport, updateReportStatus } = await import('../src/reports.js');
const { submitAppeal, saveAppealsConfig } = await import('../src/appeals.js');
const { recordJoinForRaidCheck } = await import('../src/shield.js');
const { detectSecrets, appendHashChainEntry, verifyHashChain } = await import('../src/security-guards.js');
const { evaluateTemplate } = await import('../src/template-expr.js');
const { simulateWorkflow } = await import('../src/workflows-v2.js');
await check('v1.5 platform systems: case capture, reports, appeals, shield, security guards, expr, workflows v2', () => {
  const cap1 = captureExternalCase({ guild: { id: GUILD }, userId: USER, action: 'ban', modId: null, reason: 'native ban' });
  assert.ok(cap1 && cap1.id > 0 && cap1.modId === 'unknown');
  const cap2 = captureExternalCase({ guild: { id: GUILD }, userId: USER, action: 'ban', modId: null, reason: 'dup' });
  assert.equal(cap2, null, 'duplicate within 15s is skipped');

  const rep = createReport({ guildId: GUILD, reporterId: MOD, targetId: USER, reason: 'Spam', messageSnapshot: { content: 'buy nitro' } });
  assert.equal(rep.status, 'open');
  assert.equal(updateReportStatus(GUILD, rep.id, { status: 'resolved', staffId: MOD }).status, 'resolved');

  const appCfg = saveAppealsConfig(GUILD, { enabled: true });
  const answers = (appCfg.questions || []).map((q) => ({ id: q.id, label: q.label, answer: 'I understand the rules now.' }));
  const app = submitAppeal({ guildId: GUILD, userId: USER, userTag: 'user', answers, reason: 'Sorry' });
  assert.equal(app.status, 'pending');

  const raid = recordJoinForRaidCheck(GUILD, { userId: USER, accountCreatedAt: Date.now() - 1000, now: Date.now() });
  assert.equal(typeof raid.triggered, 'boolean');

  const fakePat = `${'gh' + 'p_'}1234567890abcdef1234567890abcdef123456`;
  const leak = detectSecrets(`my key is ${fakePat}`);
  assert.ok(leak.length >= 1);
  assert.ok(!JSON.stringify(leak).includes('1234567890abcdef1234567890abcdef123456'));

  appendHashChainEntry(GUILD, 'audit', { action: 'test', id: 1 });
  appendHashChainEntry(GUILD, 'audit', { action: 'test', id: 2 });
  assert.equal(verifyHashChain(GUILD, 'audit').valid, true);

  assert.equal(evaluateTemplate('{if count > 1}Hi {name | upper}{else}Solo{/if}', { count: 3, name: 'alex' }), 'Hi ALEX');
  assert.throws(() => evaluateTemplate('{constructor}', {}));

  const sim = simulateWorkflow(GUILD, { name: 'Demo', trigger: 'case.created', conditions: [], actions: [{ type: 'log', message: 'Hi {user}' }] }, { type: 'case.created', user: 'Alex' });
  assert.equal(sim.matchedTrigger, true);
});

const { closeDatabase } = await import('../src/db.js');
closeDatabase();
rmSync(dataDir, { recursive: true, force: true });
console.log(`All ${passed} v1.5.0 platform tests passed.`);
