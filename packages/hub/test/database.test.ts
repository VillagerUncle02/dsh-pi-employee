import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ensureHubDirectories, openHubDatabase, resolveHubPaths } from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-hub-db-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function seedBase(db: ReturnType<typeof openHubDatabase>) {
  db.prepare(
    "INSERT INTO threads (thread_id, dsh_session_id, cwd, ownership, status, created_at, updated_at) VALUES ('t1','dsh-1','C:/work','hub-managed','active',1,1)",
  ).run();
  db.prepare(
    "INSERT INTO messages (message_id, thread_id, correlation_id, kind, content, description, dispatch_state, accepted_at, updated_at) VALUES ('m1','t1','c1','text','hello',NULL,'queued',1,1)",
  ).run();
  db.prepare(
    "INSERT INTO interval_runs (interval_id, thread_id, message_id, correlation_id, state, created_at) VALUES ('i1','t1','m1','c1','queued',1)",
  ).run();
}

describe("hub paths", () => {
  it("defaults under LOCALAPPDATA and accepts an absolute override", () => {
    const local = tempDir();
    const defaults = resolveHubPaths({ LOCALAPPDATA: local });
    expect(defaults.home).toBe(path.join(local, "dsh-pi-employee"));
    expect(defaults.databasePath).toBe(path.join(defaults.home, "state", "hub.sqlite3"));
    expect(defaults.runtimeFile).toBe(path.join(defaults.home, "run", "hub.json"));

    const explicit = path.join(tempDir(), "custom-home");
    const overridden = resolveHubPaths({
      LOCALAPPDATA: local,
      DSH_PI_EMPLOYEE_HOME: explicit,
    });
    expect(overridden.home).toBe(path.resolve(explicit));
    expect(() => resolveHubPaths({ DSH_PI_EMPLOYEE_HOME: "relative/home" })).toThrow(
      /absolute path/,
    );
    ensureHubDirectories(overridden);
    expect(fs.existsSync(overridden.stateDir)).toBe(true);
    expect(fs.existsSync(overridden.runDir)).toBe(true);
    expect(fs.existsSync(overridden.logsDir)).toBe(true);
  });
});

describe("hub sqlite schema v1", () => {
  it("applies v1 in a transaction, sets pragmas, and persists on reopen", () => {
    const dir = tempDir();
    const dbPath = path.join(dir, "state", "hub.sqlite3");
    const db = openHubDatabase(dbPath, { nowMs: 1000 });
    const migrations = db.prepare("SELECT version, name FROM schema_migrations").all();
    expect(migrations).toEqual([{ version: 1, name: "initial-schema" }]);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe(
      "wal",
    );
    expect((db.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous).toBe(2);
    expect((db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(5000);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(tables).toEqual([
      "interval_runs",
      "messages",
      "reports",
      "schema_migrations",
      "threads",
    ]);

    seedBase(db);
    db.close();
    const reopened = openHubDatabase(dbPath, { nowMs: 2000 });
    expect(reopened.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get()).toEqual({
      count: 1,
    });
    expect(reopened.prepare("SELECT content FROM messages WHERE message_id='m1'").get()).toEqual({
      content: "hello",
    });
    reopened.close();
  });

  it("rejects duplicate message ids, duplicate nonterminal intervals, duplicate reports and invalid refs", () => {
    const db = openHubDatabase(path.join(tempDir(), "hub.sqlite3"));
    seedBase(db);

    expect(() =>
      db
        .prepare(
          "INSERT INTO messages (message_id, thread_id, correlation_id, kind, content, description, dispatch_state, accepted_at, updated_at) VALUES ('m1','t1','c1','text','hello',NULL,'queued',1,1)",
        )
        .run(),
    ).toThrow();

    expect(() =>
      db
        .prepare(
          "INSERT INTO messages (message_id, thread_id, correlation_id, kind, content, description, dispatch_state, accepted_at, updated_at) VALUES ('m2','missing-thread','c1','text','hello',NULL,'queued',1,1)",
        )
        .run(),
    ).toThrow();

    db.prepare(
      "INSERT INTO messages (message_id, thread_id, correlation_id, kind, content, description, dispatch_state, accepted_at, updated_at) VALUES ('m2','t1','c1','text','hello',NULL,'queued',1,1)",
    ).run();
    // Second nonterminal interval for the same thread is rejected.
    expect(() =>
      db
        .prepare(
          "INSERT INTO interval_runs (interval_id, thread_id, message_id, correlation_id, state, created_at) VALUES ('i2','t1','m2','c1','queued',1)",
        )
        .run(),
    ).toThrow();

    // A terminal interval is allowed for the same thread after the first is terminal.
    db.prepare(
      "UPDATE interval_runs SET state='completed', terminal_at=10 WHERE interval_id='i1'",
    ).run();
    db.prepare(
      "INSERT INTO interval_runs (interval_id, thread_id, message_id, correlation_id, state, created_at, terminal_at) VALUES ('i2','t1','m2','c1','completed',2,2)",
    ).run();
    expect(() =>
      db
        .prepare(
          "INSERT INTO interval_runs (interval_id, thread_id, message_id, correlation_id, state, created_at) VALUES ('i3','t1','m2','c1','queued',3)",
        )
        .run(),
    ).toThrow(); // duplicate message_id unique

    // Report requires valid diagnostics for non-completed.
    expect(() =>
      db
        .prepare(
          "INSERT INTO reports (report_id, interval_id, thread_id, source_message_id, delivery_message_id, correlation_id, status, body, truncated, diagnostic_code, diagnostic_summary, created_at) VALUES ('r1','i1','t1','m1','d1','c1','failed','',0,NULL,NULL,10)",
        )
        .run(),
    ).toThrow();
    db.prepare(
      "INSERT INTO reports (report_id, interval_id, thread_id, source_message_id, delivery_message_id, correlation_id, status, body, truncated, diagnostic_code, diagnostic_summary, created_at) VALUES ('r1','i1','t1','m1','d1','c1','failed','',0,'PI_RUNTIME_FAILED','PI run failed at runtime.',10)",
    ).run();
    // Duplicate report for the same interval rejected.
    expect(() =>
      db
        .prepare(
          "INSERT INTO reports (report_id, interval_id, thread_id, source_message_id, delivery_message_id, correlation_id, status, body, truncated, diagnostic_code, diagnostic_summary, created_at) VALUES ('r2','i1','t1','m1','d2','c1','completed','',0,NULL,NULL,10)",
        )
        .run(),
    ).toThrow();
    // Completed with diagnostics is rejected.
    expect(() =>
      db
        .prepare(
          "INSERT INTO reports (report_id, interval_id, thread_id, source_message_id, delivery_message_id, correlation_id, status, body, truncated, diagnostic_code, diagnostic_summary, created_at) VALUES ('r3','i2','t1','m2','d3','c1','completed','',0,'PI_RUNTIME_FAILED','PI run failed at runtime.',10)",
        )
        .run(),
    ).toThrow();
    // Foreign key on report source message is enforced.
    expect(() =>
      db
        .prepare(
          "INSERT INTO reports (report_id, interval_id, thread_id, source_message_id, delivery_message_id, correlation_id, status, body, truncated, diagnostic_code, diagnostic_summary, created_at) VALUES ('r4','i2','t1','missing-msg','d4','c1','completed','',0,NULL,NULL,10)",
        )
        .run(),
    ).toThrow();
    db.close();
  });

  it("restricts interval states, attention kind values and dispatch states", () => {
    const db = openHubDatabase(path.join(tempDir(), "hub.sqlite3"));
    seedBase(db);
    for (const state of [
      "queued",
      "running",
      "waiting_human",
      "completed",
      "incomplete",
      "failed",
      "aborted",
      "interrupted",
    ]) {
      expect(() =>
        db.prepare("UPDATE interval_runs SET state=? WHERE interval_id='i1'").run(state),
      ).not.toThrow();
      // Restore queued for the next nonterminal updates (partial unique index allows one row).
      if (!["queued", "running", "waiting_human"].includes(state)) {
        db.prepare("UPDATE interval_runs SET state='queued' WHERE interval_id='i1'").run();
      }
    }
    expect(() =>
      db.prepare("UPDATE interval_runs SET state='bogus' WHERE interval_id='i1'").run(),
    ).toThrow();
    expect(() =>
      db.prepare("UPDATE interval_runs SET attention_kind='confirm' WHERE interval_id='i1'").run(),
    ).not.toThrow();
    expect(() =>
      db.prepare("UPDATE interval_runs SET attention_kind='bogus' WHERE interval_id='i1'").run(),
    ).toThrow();
    expect(() =>
      db.prepare("UPDATE messages SET dispatch_state='bogus' WHERE message_id='m1'").run(),
    ).toThrow();
    for (const state of ["queued", "offered", "injected", "closed"]) {
      expect(() =>
        db.prepare("UPDATE messages SET dispatch_state=? WHERE message_id='m1'").run(state),
      ).not.toThrow();
    }
    db.close();
  });
});
