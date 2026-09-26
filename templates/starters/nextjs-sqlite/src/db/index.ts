import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initializeSchema } from "./schema";

const databasePath = process.env.DATABASE_PATH?.trim();

if (!databasePath) {
  throw new Error("DATABASE_PATH is required for the Next.js SQLite template");
}

mkdirSync(path.dirname(databasePath), { recursive: true });

export const db = new DatabaseSync(databasePath);
db.exec("PRAGMA busy_timeout = 30000;");

const journalModeDeadline = Date.now() + 30_000;
const journalModeWait = new Int32Array(new SharedArrayBuffer(4));
while (true) {
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    break;
  } catch (error) {
    const errcode = error instanceof Error ? Reflect.get(error, "errcode") : undefined;
    if ((errcode !== 5 && errcode !== 6) || Date.now() >= journalModeDeadline) throw error;
    Atomics.wait(journalModeWait, 0, 0, 25);
  }
}
db.exec("PRAGMA foreign_keys = ON;");

db.exec("BEGIN IMMEDIATE;");
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _code_arena_initialization (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1)
    ) STRICT;
  `);
  const initialized = db.prepare(
    "SELECT singleton FROM _code_arena_initialization WHERE singleton = 1"
  ).get();
  if (!initialized) {
    db.exec(initializeSchema);
    db.prepare("INSERT INTO _code_arena_initialization(singleton) VALUES (1)").run();
  }
  db.exec("COMMIT;");
} catch (error) {
  try {
    db.exec("ROLLBACK;");
  } catch {}
  throw error;
}
