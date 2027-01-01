import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial-schema",
    sql: `
      CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY,
        dsh_session_id TEXT NOT NULL,
        pi_session_id TEXT,
        cwd TEXT NOT NULL,
        ownership TEXT NOT NULL CHECK (ownership = 'hub-managed'),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE RESTRICT,
        correlation_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind = 'text'),
        content TEXT NOT NULL CHECK (length(content) > 0),
        description TEXT,
        dispatch_state TEXT NOT NULL CHECK (dispatch_state IN ('queued', 'offered', 'injected', 'closed')),
        accepted_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX messages_thread_id_idx ON messages(thread_id);

      CREATE TABLE interval_runs (
        interval_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE RESTRICT,
        message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE RESTRICT,
        correlation_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (
          'queued', 'running', 'waiting_human',
          'completed', 'incomplete', 'failed', 'aborted', 'interrupted'
        )),
        worker_instance_id TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        terminal_at INTEGER,
        attention_kind TEXT CHECK (
          attention_kind IS NULL OR attention_kind IN ('confirm', 'select', 'input', 'editor', 'custom')
        )
      );
      CREATE UNIQUE INDEX interval_runs_one_nonterminal_per_thread
        ON interval_runs(thread_id)
        WHERE state IN ('queued', 'running', 'waiting_human');
      CREATE INDEX interval_runs_thread_id_idx ON interval_runs(thread_id);

      CREATE TABLE reports (
        report_id TEXT PRIMARY KEY,
        interval_id TEXT NOT NULL UNIQUE REFERENCES interval_runs(interval_id) ON DELETE RESTRICT,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE RESTRICT,
        source_message_id TEXT NOT NULL REFERENCES messages(message_id) ON DELETE RESTRICT,
        delivery_message_id TEXT NOT NULL UNIQUE,
        correlation_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'completed', 'incomplete', 'failed', 'aborted', 'interrupted'
        )),
        body TEXT NOT NULL DEFAULT '' CHECK (length(CAST(body AS BLOB)) <= 65536),
        truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
        diagnostic_code TEXT,
        diagnostic_summary TEXT,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        CHECK (
          (status = 'completed' AND diagnostic_code IS NULL AND diagnostic_summary IS NULL)
          OR
          (status != 'completed' AND diagnostic_code IS NOT NULL AND diagnostic_summary IS NOT NULL)
        )
      );
      CREATE INDEX reports_pending_idx ON reports(delivered_at, created_at) WHERE delivered_at IS NULL;
    `,
  },
];

export function migrateDatabase(db: DatabaseSync, nowMs: number): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
  const rows = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{
    version: number;
  }>;
  const applied = new Set(rows.map((row) => Number(row.version)));
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
        migration.version,
        migration.name,
        nowMs,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
