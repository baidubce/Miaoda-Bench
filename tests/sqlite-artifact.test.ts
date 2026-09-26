import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSqliteSnapshot,
  inspectSqliteSnapshot,
  quickCheckSqlite,
  restoreSqliteSnapshot
} from "../src/artifacts/index.js";

const run = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("nextjs-sqlite snapshot primitives", () => {
  it("checkpoints, validates, snapshots, and restores a fresh writable copy", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-sqlite-"));
    roots.push(root);
    const state = path.join(root, "state");
    await fs.mkdir(state);
    const database = path.join(state, "database.sqlite");
    await run("sqlite3", [database, [
      "PRAGMA journal_mode=WAL;",
      "PRAGMA user_version=7;",
      "CREATE TABLE tasks(id INTEGER PRIMARY KEY, title TEXT NOT NULL);",
      "INSERT INTO tasks(title) VALUES ('sealed row');"
    ].join(" ")]);

    const snapshot = path.join(root, "artifacts", "database.sqlite");
    await createSqliteSnapshot({ databasePath: database, snapshotPath: snapshot });
    await expect(quickCheckSqlite(snapshot)).resolves.toBe("ok");
    await expect(inspectSqliteSnapshot(snapshot)).resolves.toBeUndefined();

    const restored = path.join(root, "serve-state", "database.sqlite");
    await restoreSqliteSnapshot({ snapshotPath: snapshot, databasePath: restored });
    const { stdout } = await run("sqlite3", [restored, "SELECT title FROM tasks;"]);
    expect(stdout.trim()).toBe("sealed row");
    await run("sqlite3", [restored, "INSERT INTO tasks(title) VALUES ('serve-only');"]);
    const originalCount = await run("sqlite3", [snapshot, "SELECT count(*) FROM tasks;"]);
    expect(originalCount.stdout.trim()).toBe("1");
    await expect(restoreSqliteSnapshot({ snapshotPath: snapshot, databasePath: restored })).rejects.toThrow("not fresh");
  });

  it("removes an invalid snapshot instead of leaving a formal artifact", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-sqlite-bad-"));
    roots.push(root);
    const database = path.join(root, "not-a-database.sqlite");
    const snapshot = path.join(root, "database.sqlite");
    await fs.writeFile(database, "not sqlite");
    await expect(createSqliteSnapshot({ databasePath: database, snapshotPath: snapshot })).rejects.toThrow();
    await expect(fs.stat(snapshot)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
