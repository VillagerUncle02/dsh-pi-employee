import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { migrateDatabase } from "./migrations.js";

export interface OpenDatabaseOptions {
  readonly nowMs?: number;
}

export function openHubDatabase(
  databasePath: string,
  options: OpenDatabaseOptions = {},
): DatabaseSync {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = FULL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  migrateDatabase(db, options.nowMs ?? Date.now());
  return db;
}

export function openInMemoryHubDatabase(options: OpenDatabaseOptions = {}): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrateDatabase(db, options.nowMs ?? Date.now());
  return db;
}
