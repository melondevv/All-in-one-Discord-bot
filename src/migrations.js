// Numbered SQLite migrations for Melon v1.5.0 and later.
//
// The base tables live in db.js and are created with CREATE TABLE IF NOT EXISTS on every boot,
// so an existing melon.db keeps working. This module adds the versioned platform tables on top:
// a `schema_migrations` ledger records which numbered migrations have run, and every migration
// body is written with IF NOT EXISTS plus additive DDL only, so re-running one is harmless.
//
// The ledger is also what the Update Manager reads before an update (previewPendingMigrations)
// and what it reports afterwards (getMigrationStatus).
import { createHash } from 'node:crypto';
import { db, sql } from './db.js';

// version -> { version, name, up, checksum }
const registry = new Map();

function computeChecksum({ version, name, up }) {
  return createHash('sha256')
    .update(`${version}\u0000${name}\u0000${String(up)}`)
    .digest('hex');
}

// Registers one numbered migration. Later registrations of the same version are rejected so a
// typo can never silently replace an already-applied step.
export function registerMigration(version, name, up) {
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`Migration version must be a positive integer, got ${String(version)}`);
  }
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error(`Migration ${version} needs a name`);
  }
  if (typeof up !== 'function') {
    throw new Error(`Migration ${version} (${name}) needs an up function`);
  }
  if (registry.has(version)) {
    throw new Error(`Migration ${version} is already registered as "${registry.get(version).name}"`);
  }

  const migration = { version, name: name.trim(), up, checksum: '' };
  migration.checksum = computeChecksum(migration);
  registry.set(version, migration);
  return migration;
}

// Migrations in the order they must run.
function allMigrations() {
  return [...registry.values()].sort((a, b) => a.version - b.version);
}

function migrationsTableExists() {
  const row = sql("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  return Boolean(row);
}

// Creates the ledger. Safe to call on every boot; never touches user tables.
function ensureMigrationsTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
}

// Reads the ledger without creating it, so status and preview calls never mutate the database.
function appliedRows() {
  if (!migrationsTableExists()) return [];
  return sql('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC').all();
}

function highestVersion(rows) {
  return rows.reduce((max, row) => (row.version > max ? row.version : max), 0);
}

function pendingMigrations(rows) {
  const done = new Set(rows.map((row) => row.version));
  return allMigrations().filter((migration) => !done.has(migration.version));
}

// Runs every unapplied migration in ascending numeric order. Each migration and its ledger row
// share one transaction: a failure rolls the DDL back and leaves the ledger untouched.
export function runMigrations() {
  ensureMigrationsTable();

  const startRows = appliedRows();
  const pending = pendingMigrations(startRows);
  const applied = [];
  const drift = [];

  for (const migration of pending) {
    db.exec('BEGIN');
    try {
      migration.up();
      sql('INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)').run(
        migration.version,
        migration.name,
        migration.checksum,
        Date.now(),
      );
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction may already have been rolled back by SQLite itself.
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Migration ${migration.version} (${migration.name}) failed and was rolled back: ${reason}`, {
        cause: error,
      });
    }
    applied.push({ version: migration.version, name: migration.name, checksum: migration.checksum });
  }

  const finalRows = appliedRows();
  for (const row of finalRows) {
    const migration = registry.get(row.version);
    if (migration && migration.checksum !== row.checksum) drift.push(row.version);
  }

  return {
    applied,
    currentVersion: highestVersion(finalRows),
    latestVersion: allMigrations().at(-1)?.version ?? 0,
    total: registry.size,
    drifted: drift,
  };
}

// Reports what the ledger holds right now. Read-only: no table is created, nothing is applied.
export function getMigrationStatus() {
  const rows = appliedRows();
  const migrations = allMigrations();
  const pending = pendingMigrations(rows);
  const drifted = rows
    .filter((row) => {
      const migration = registry.get(row.version);
      return migration && migration.checksum !== row.checksum;
    })
    .map((row) => row.version);

  return {
    currentVersion: highestVersion(rows),
    latestVersion: migrations.at(-1)?.version ?? 0,
    pendingCount: pending.length,
    applied: rows.map((row) => ({
      version: row.version,
      name: row.name,
      checksum: row.checksum,
      appliedAt: row.applied_at,
    })),
    pending: pending.map((migration) => ({ version: migration.version, name: migration.name })),
    drifted,
  };
}

// Lists unapplied migrations without applying or creating anything. The Update Manager shows this
// before it replaces files, so the operator knows which schema steps the next boot will run.
export function previewPendingMigrations() {
  return pendingMigrations(appliedRows()).map((migration) => ({
    version: migration.version,
    name: migration.name,
  }));
}

// --- Built-in baseline migrations -----------------------------------------------------------------

// v1 marks a database as versioned. The ledger row is the migration; no schema change is needed.
registerMigration(1, 'baseline', () => {});

// v2: persistent job scheduler. `run_at` is the next due time in milliseconds; a repeating job
// also stores `interval_ms` and is rescheduled by the worker after each run.
registerMigration(2, 'jobs', () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      guild_id TEXT,
      payload TEXT NOT NULL DEFAULT '{}',
      run_at INTEGER NOT NULL,
      interval_ms INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      locked_by TEXT,
      locked_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs (status, run_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_guild ON jobs (guild_id, status, run_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_kind ON jobs (kind, status);
  `);
});

// v3: recent history for the domain event bus. Rows are pruned by age, so `created_at` is indexed.
registerMigration(3, 'domain_events', () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS domain_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT,
      type TEXT NOT NULL,
      actor_id TEXT,
      target_id TEXT,
      payload TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_domain_events_guild_time ON domain_events (guild_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_domain_events_type_time ON domain_events (type, id DESC);
    CREATE INDEX IF NOT EXISTS idx_domain_events_created ON domain_events (created_at);
  `);
});

// v4: modmail and member reporting.
registerMigration(4, 'modmail_and_reports', () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS modmail_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      channel_id TEXT,
      thread_code TEXT,
      subject TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      assigned_to TEXT,
      message_count INTEGER NOT NULL DEFAULT 0,
      last_message_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_modmail_threads_open_member ON modmail_threads (guild_id, user_id)
      WHERE status = 'open';
    CREATE INDEX IF NOT EXISTS idx_modmail_threads_guild_status ON modmail_threads (guild_id, status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_modmail_threads_user ON modmail_threads (guild_id, user_id, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_modmail_threads_code ON modmail_threads (guild_id, thread_code)
      WHERE thread_code IS NOT NULL;

    CREATE TABLE IF NOT EXISTS modmail_snippets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      name TEXT NOT NULL,
      content TEXT NOT NULL,
      created_by TEXT,
      uses INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_modmail_snippets_name ON modmail_snippets (guild_id, name);

    CREATE TABLE IF NOT EXISTS modmail_blocks (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      reason TEXT,
      blocked_by TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS member_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      reporter_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      channel_id TEXT,
      message_id TEXT,
      reason TEXT NOT NULL,
      evidence TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      reviewed_by TEXT,
      resolution TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_member_reports_guild_status ON member_reports (guild_id, status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_member_reports_target ON member_reports (guild_id, target_id, id DESC);

    CREATE TABLE IF NOT EXISTS ban_appeals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      case_id INTEGER,
      form TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      channel_id TEXT,
      reviewed_by TEXT,
      decision_reason TEXT,
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_ban_appeals_guild_status ON ban_appeals (guild_id, status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_ban_appeals_user ON ban_appeals (guild_id, user_id, id DESC);
  `);
});

// v5: role persistence, lockdown/structure snapshots, media vault and the audit hash chain.
registerMigration(5, 'persistence_and_vault', () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS persisted_roles (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role_ids TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'manual',
      expires_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_persisted_roles_expiry ON persisted_roles (guild_id, expires_at);

    CREATE TABLE IF NOT EXISTS lockdown_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      channel_name TEXT,
      mode TEXT NOT NULL DEFAULT 'lock',
      previous_state TEXT NOT NULL DEFAULT '{}',
      reason TEXT,
      started_by TEXT,
      started_at INTEGER NOT NULL,
      restored_at INTEGER,
      restored_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_lockdown_snapshots_guild ON lockdown_snapshots (guild_id, restored_at, id DESC);
    CREATE INDEX IF NOT EXISTS idx_lockdown_snapshots_channel ON lockdown_snapshots (guild_id, channel_id, id DESC);

    CREATE TABLE IF NOT EXISTS structure_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      snapshot TEXT NOT NULL,
      created_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_structure_snapshots_guild ON structure_snapshots (guild_id, id DESC);

    CREATE TABLE IF NOT EXISTS vault_media (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime TEXT,
      size INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT,
      storage_path TEXT,
      url TEXT,
      uploaded_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_vault_media_guild ON vault_media (guild_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_vault_media_hash ON vault_media (guild_id, sha256);

    CREATE TABLE IF NOT EXISTS hash_chain (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'audit',
      sequence INTEGER NOT NULL,
      prev_hash TEXT,
      hash TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      UNIQUE (guild_id, scope, sequence)
    );
    CREATE INDEX IF NOT EXISTS idx_hash_chain_lookup ON hash_chain (guild_id, scope, sequence DESC);
    CREATE INDEX IF NOT EXISTS idx_hash_chain_time ON hash_chain (guild_id, created_at);
  `);
});

// v6: webhooks, workflows, birthdays, badges, forum support and dashboard session metadata.
registerMigration(6, 'platform_extras', () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS incoming_webhooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'embed',
      username TEXT,
      avatar_url TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      uses INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER,
      created_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_incoming_webhooks_token ON incoming_webhooks (token_hash);
    CREATE INDEX IF NOT EXISTS idx_incoming_webhooks_guild ON incoming_webhooks (guild_id, id DESC);

    CREATE TABLE IF NOT EXISTS outgoing_webhooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT,
      events TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      failures INTEGER NOT NULL DEFAULT 0,
      last_status INTEGER,
      last_attempt_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_outgoing_webhooks_guild ON outgoing_webhooks (guild_id, enabled, id);

    CREATE TABLE IF NOT EXISTS workflow_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      workflow TEXT NOT NULL,
      trigger_type TEXT,
      trigger_id TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      steps_json TEXT NOT NULL DEFAULT '[]',
      error TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_guild ON workflow_runs (guild_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow ON workflow_runs (guild_id, workflow, id DESC);

    CREATE TABLE IF NOT EXISTS birthdays (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
      day INTEGER NOT NULL CHECK (day BETWEEN 1 AND 31),
      timezone TEXT NOT NULL DEFAULT 'UTC',
      announced_year INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_birthdays_date ON birthdays (guild_id, month, day);

    CREATE TABLE IF NOT EXISTS user_badges (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      badge TEXT NOT NULL,
      awarded_by TEXT,
      reason TEXT,
      awarded_at INTEGER NOT NULL,
      expires_at INTEGER,
      PRIMARY KEY (guild_id, user_id, badge)
    );
    CREATE INDEX IF NOT EXISTS idx_user_badges_badge ON user_badges (guild_id, badge, awarded_at DESC);

    CREATE TABLE IF NOT EXISTS forum_support_configs (
      guild_id TEXT PRIMARY KEY,
      forum_channel_id TEXT,
      tag_id TEXT,
      solved_tag_id TEXT,
      auto_close_hours INTEGER NOT NULL DEFAULT 0,
      requires_tag INTEGER NOT NULL DEFAULT 0,
      welcome_message TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS dashboard_sessions_meta (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      guild_id TEXT,
      ip_hash TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_dashboard_sessions_user ON dashboard_sessions_meta (user_id, id);
    CREATE INDEX IF NOT EXISTS idx_dashboard_sessions_expiry ON dashboard_sessions_meta (expires_at);
  `);
});
