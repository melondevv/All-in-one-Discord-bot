// Extra tables for the advanced moderation, application and status-monitor features.
// Additive only: the base tables live in db.js, and running this file twice must change nothing.
import { db, sql } from './db.js';

const DAY_MS = 86_400_000;

// Columns added to the existing `cases` table. Every one is nullable or has a default, so
// ALTER TABLE works on a populated database.
const CASE_COLUMNS = [
  ['approver_id', 'TEXT'],
  ['preset_id', 'INTEGER'],
  ['evidence_json', 'TEXT'],
  ['channel_id', 'TEXT'],
  ['message_id', 'TEXT'],
  ['expires_at', 'INTEGER'],
  ['points', 'INTEGER NOT NULL DEFAULT 0'],
  ['status', "TEXT NOT NULL DEFAULT 'active'"],
  ['revoked_by', 'TEXT'],
  ['revoked_at', 'INTEGER'],
  ['revoke_reason', 'TEXT'],
  ['notes', 'TEXT'],
  ['updated_at', 'INTEGER'],
];

let ready = false;

export function initAdvancedDb() {
  if (ready) return;

  db.exec(`
    CREATE TABLE IF NOT EXISTS case_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      case_id INTEGER NOT NULL,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      before_json TEXT,
      after_json TEXT,
      note TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS punishment_presets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL,
      actions_json TEXT NOT NULL,
      duration_ms INTEGER,
      delete_message INTEGER NOT NULL DEFAULT 0,
      notify_user INTEGER NOT NULL DEFAULT 1,
      mod_roles_json TEXT NOT NULL DEFAULT '[]',
      exempt_roles_json TEXT NOT NULL DEFAULT '[]',
      remove_role_ids_json TEXT NOT NULL DEFAULT '[]',
      require_approval INTEGER NOT NULL DEFAULT 0,
      log_channel_id TEXT,
      points INTEGER NOT NULL DEFAULT 0,
      escalate INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS punishment_approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      case_ref TEXT NOT NULL,
      target_id TEXT NOT NULL,
      target_tag TEXT,
      requester_id TEXT NOT NULL,
      requester_tag TEXT,
      preset_id INTEGER,
      punishment_json TEXT NOT NULL,
      reason TEXT NOT NULL,
      evidence_json TEXT,
      notes TEXT NOT NULL DEFAULT '',
      mod_history_json TEXT,
      channel_id TEXT,
      approval_message_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      required_approvals INTEGER NOT NULL DEFAULT 1,
      approvals_json TEXT NOT NULL DEFAULT '[]',
      denials_json TEXT NOT NULL DEFAULT '[]',
      decision_reason TEXT,
      decided_by TEXT,
      decided_by_name TEXT,
      decided_at INTEGER,
      escalated INTEGER NOT NULL DEFAULT 0,
      audit_json TEXT NOT NULL DEFAULT '[]',
      expires_at INTEGER,
      reminded_at INTEGER,
      executed_case_id INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS warning_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      case_id INTEGER,
      points INTEGER NOT NULL,
      reason TEXT,
      expires_at INTEGER,
      created_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS member_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      note TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS application_forms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      embed_json TEXT,
      questions_json TEXT NOT NULL,
      settings_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      open_at INTEGER,
      close_at INTEGER,
      max_submissions INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS application_panels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      embed_json TEXT,
      form_ids_json TEXT NOT NULL,
      style TEXT NOT NULL DEFAULT 'buttons',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS application_drafts (
      guild_id TEXT NOT NULL,
      form_id INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      answers_json TEXT NOT NULL,
      step INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, form_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS application_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      form_id INTEGER NOT NULL,
      app_code TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_tag TEXT NOT NULL,
      user_avatar TEXT,
      account_created_at INTEGER,
      joined_at INTEGER,
      answers_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewer_id TEXT,
      reviewer_name TEXT,
      review_channel_id TEXT,
      review_message_id TEXT,
      notes_json TEXT NOT NULL DEFAULT '[]',
      decision_reason TEXT,
      submitted_at INTEGER NOT NULL,
      reviewed_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS status_monitors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      target TEXT NOT NULL,
      interval_sec INTEGER NOT NULL DEFAULT 60,
      timeout_ms INTEGER NOT NULL DEFAULT 10000,
      retries INTEGER NOT NULL DEFAULT 2,
      expected_status TEXT NOT NULL DEFAULT '200-299',
      expected_body TEXT NOT NULL DEFAULT '',
      config_json TEXT NOT NULL DEFAULT '{}',
      secret_enc TEXT NOT NULL DEFAULT '',
      ingest_token_hash TEXT,
      notify_channel_id TEXT,
      cooldown_sec INTEGER NOT NULL DEFAULT 300,
      maintenance_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'unknown',
      last_latency_ms INTEGER,
      last_error TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_checked_at INTEGER,
      last_notified_at INTEGER,
      last_meta_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS monitor_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      monitor_id INTEGER NOT NULL,
      ok INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,
      latency_ms INTEGER,
      status_code INTEGER,
      players_online INTEGER,
      players_max INTEGER,
      meta TEXT,
      meta_json TEXT,
      error TEXT,
      checked_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS monitor_incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      monitor_id INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'down',
      title TEXT NOT NULL DEFAULT '',
      message TEXT,
      cause TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      started_at INTEGER NOT NULL,
      resolved_at INTEGER,
      duration_ms INTEGER,
      duration_sec INTEGER,
      notified_start INTEGER NOT NULL DEFAULT 0,
      last_notified_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS monitor_status_panels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      monitor_ids_json TEXT NOT NULL,
      embed_json TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS public_status_pages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      logo_url TEXT NOT NULL DEFAULT '',
      theme_json TEXT NOT NULL DEFAULT '{}',
      categories_json TEXT NOT NULL DEFAULT '[]',
      announcements_json TEXT NOT NULL DEFAULT '[]',
      maintenance_json TEXT NOT NULL DEFAULT '[]',
      is_public INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  // Additive migrations on the existing cases table, checked column by column.
  const caseColumns = new Set(db.prepare('PRAGMA table_info(cases)').all().map((column) => column.name));
  for (const [name, definition] of CASE_COLUMNS) {
    if (!caseColumns.has(name)) db.exec(`ALTER TABLE cases ADD COLUMN ${name} ${definition}`);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_cases_guild_user ON cases (guild_id, user_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_cases_guild_status ON cases (guild_id, status, id DESC);

    CREATE INDEX IF NOT EXISTS idx_case_history_guild_case ON case_history (guild_id, case_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_punishment_presets_guild ON punishment_presets (guild_id, enabled, position);
    CREATE INDEX IF NOT EXISTS idx_punishment_approvals_status ON punishment_approvals (guild_id, status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_punishment_approvals_case ON punishment_approvals (guild_id, case_ref);
    CREATE INDEX IF NOT EXISTS idx_punishment_approvals_expiry ON punishment_approvals (status, expires_at);

    CREATE INDEX IF NOT EXISTS idx_warning_points_user ON warning_points (guild_id, user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_warning_points_active ON warning_points (guild_id, user_id, revoked);
    CREATE INDEX IF NOT EXISTS idx_member_notes_user ON member_notes (guild_id, user_id, id DESC);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_application_forms_guild_slug ON application_forms (guild_id, slug);
    CREATE INDEX IF NOT EXISTS idx_application_forms_guild_status ON application_forms (guild_id, status);
    CREATE INDEX IF NOT EXISTS idx_application_panels_guild ON application_panels (guild_id, channel_id);
    CREATE INDEX IF NOT EXISTS idx_application_drafts_form ON application_drafts (guild_id, form_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_application_submissions_status ON application_submissions (guild_id, form_id, status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_application_submissions_user ON application_submissions (guild_id, user_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_application_submissions_code ON application_submissions (guild_id, app_code);

    CREATE INDEX IF NOT EXISTS idx_status_monitors_guild ON status_monitors (guild_id, enabled, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_status_monitors_ingest ON status_monitors (ingest_token_hash)
      WHERE ingest_token_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_monitor_checks_recent ON monitor_checks (monitor_id, checked_at DESC);
    CREATE INDEX IF NOT EXISTS idx_monitor_checks_guild_time ON monitor_checks (guild_id, checked_at);
    CREATE INDEX IF NOT EXISTS idx_monitor_incidents_guild ON monitor_incidents (guild_id, status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_monitor_incidents_monitor ON monitor_incidents (monitor_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_monitor_panels_guild ON monitor_status_panels (guild_id, channel_id);
    CREATE INDEX IF NOT EXISTS idx_public_status_pages_guild ON public_status_pages (guild_id, id);
  `);

  ready = true;
}

// A positive whole number of days, capped so a bad setting cannot overflow the cutoff.
function retentionDays(value, fallback) {
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0) return fallback;
  return Math.min(Math.floor(days), 3650);
}

// Trims the two tables that grow without bound. Timestamps are milliseconds since the epoch.
export function runRetentionCleanup({ monitorCheckDays = 30, resolvedIncidentDays = 90 } = {}) {
  initAdvancedDb();
  const now = Date.now();
  const checkCutoff = now - retentionDays(monitorCheckDays, 30) * DAY_MS;
  const incidentCutoff = now - retentionDays(resolvedIncidentDays, 90) * DAY_MS;

  const checks = sql('DELETE FROM monitor_checks WHERE checked_at < ?').run(checkCutoff);
  const incidents = sql(
    `DELETE FROM monitor_incidents
      WHERE resolved_at IS NOT NULL AND resolved_at < ? AND status IN ('resolved', 'closed')`,
  ).run(incidentCutoff);

  return {
    checks: Number(checks.changes ?? 0),
    incidents: Number(incidents.changes ?? 0),
    checkCutoff,
    incidentCutoff,
  };
}

initAdvancedDb();
