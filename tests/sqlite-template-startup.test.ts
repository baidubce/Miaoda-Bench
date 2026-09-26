import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function prepareDatabaseModule(root: string): Promise<string> {
  const source = path.join(
    process.cwd(),
    "templates",
    "starters",
    "nextjs-sqlite",
    "src",
    "db",
    "index.ts"
  );
  const moduleRoot = path.join(root, "db-module");
  await fs.mkdir(moduleRoot, { recursive: true });
  const entrypoint = path.join(moduleRoot, "index.mjs");
  await fs.copyFile(source, entrypoint);
  await fs.writeFile(path.join(moduleRoot, "schema"), `
export const initializeSchema = \`
  CREATE TABLE IF NOT EXISTS seed_events(id INTEGER PRIMARY KEY);
  INSERT INTO seed_events DEFAULT VALUES;
\`;
`, "utf8");
  return entrypoint;
}

async function startDatabaseModule(entrypoint: string, databasePath: string): Promise<void> {
  await run(process.execPath, [entrypoint], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_PATH: databasePath }
  });
}

function seedCount(databasePath: string): number {
  const database = new DatabaseSync(databasePath);
  try {
    const row = database.prepare("SELECT count(*) AS count FROM seed_events").get() as { count: number };
    return row.count;
  } finally {
    database.close();
  }
}

describe("nextjs-sqlite database startup", () => {
  it("runs non-idempotent initialization once across concurrent fresh starts", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-sqlite-startup-"));
    roots.push(root);
    const entrypoint = await prepareDatabaseModule(root);
    const databasePath = path.join(root, "worker-state", "database.sqlite");

    await Promise.all(
      Array.from({ length: 8 }, () => startDatabaseModule(entrypoint, databasePath))
    );
    expect(seedCount(databasePath)).toBe(1);

    await startDatabaseModule(entrypoint, databasePath);
    await startDatabaseModule(entrypoint, databasePath);
    expect(seedCount(databasePath)).toBe(1);
  });

  it("does not initialize a restored database on repeated Serve or Judge starts", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-sqlite-restore-startup-"));
    roots.push(root);
    const entrypoint = await prepareDatabaseModule(root);
    const sealedDatabase = path.join(root, "sealed", "database.sqlite");

    await startDatabaseModule(entrypoint, sealedDatabase);
    expect(seedCount(sealedDatabase)).toBe(1);

    for (const consumer of ["serve", "judge"]) {
      const restoredDatabase = path.join(root, consumer, "database.sqlite");
      await fs.mkdir(path.dirname(restoredDatabase), { recursive: true });
      await fs.copyFile(sealedDatabase, restoredDatabase);

      await startDatabaseModule(entrypoint, restoredDatabase);
      await startDatabaseModule(entrypoint, restoredDatabase);
      expect(seedCount(restoredDatabase), consumer).toBe(1);
    }

    expect(seedCount(sealedDatabase)).toBe(1);
  });
});
