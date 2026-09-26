import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { copyFileAtomic } from "../rollout/utils/atomic.js";
import { runCommand } from "./process.js";

function immutableReadOnlyUri(databasePath: string): string {
  const url = pathToFileURL(path.resolve(databasePath));
  url.searchParams.set("mode", "ro");
  url.searchParams.set("immutable", "1");
  return url.href;
}

async function assertRegularFile(filePath: string, label: string): Promise<void> {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile()) throw new Error(`${label} must be a regular file.`);
}

export async function checkpointSqliteDatabase(
  databasePath: string,
  sqliteExecutable = "sqlite3"
): Promise<void> {
  await assertRegularFile(databasePath, "SQLite database");
  const { stdout } = await runCommand(sqliteExecutable, [path.resolve(databasePath), "PRAGMA wal_checkpoint(TRUNCATE);"]);
  const row = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  const columns = row?.split("|").map((value) => Number.parseInt(value, 10));
  if (!columns || columns.length < 3 || columns.some((value) => !Number.isInteger(value)) || columns[0] !== 0) {
    throw new Error(`SQLite WAL checkpoint did not complete cleanly: ${row ?? "no result"}.`);
  }
  try {
    const wal = await fs.stat(`${databasePath}-wal`);
    if (wal.size !== 0) throw new Error("SQLite WAL remains non-empty after TRUNCATE checkpoint.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function quickCheckSqlite(
  databasePath: string,
  sqliteExecutable = "sqlite3"
): Promise<"ok"> {
  await assertRegularFile(databasePath, "SQLite snapshot");
  const { stdout } = await runCommand(sqliteExecutable, [immutableReadOnlyUri(databasePath), "PRAGMA quick_check;"]);
  const rows = stdout.trim().split(/\r?\n/).filter(Boolean);
  if (rows.length !== 1 || rows[0] !== "ok") {
    throw new Error(`SQLite quick_check failed: ${rows.join("; ") || "no result"}.`);
  }
  return "ok";
}

export async function inspectSqliteSnapshot(
  snapshotPath: string,
  sqliteExecutable = "sqlite3"
): Promise<void> {
  await quickCheckSqlite(snapshotPath, sqliteExecutable);
}

export async function createSqliteSnapshot(options: {
  databasePath: string;
  snapshotPath: string;
  sqliteExecutable?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const databasePath = path.resolve(options.databasePath);
  const snapshotPath = path.resolve(options.snapshotPath);
  if (databasePath === snapshotPath) throw new Error("SQLite snapshot path must differ from the live database path.");
  const sqliteExecutable = options.sqliteExecutable ?? "sqlite3";
  if (options.signal?.aborted) throw options.signal.reason ?? new Error("SQLite snapshot cancelled.");
  await checkpointSqliteDatabase(databasePath, sqliteExecutable);
  if (options.signal?.aborted) throw options.signal.reason ?? new Error("SQLite snapshot cancelled.");
  await fs.rm(`${databasePath}-wal`, { force: true });
  await fs.rm(`${databasePath}-shm`, { force: true });
  await copyFileAtomic(databasePath, snapshotPath);
  if (options.signal?.aborted) throw options.signal.reason ?? new Error("SQLite snapshot cancelled.");
  try {
    await inspectSqliteSnapshot(snapshotPath, sqliteExecutable);
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("SQLite snapshot cancelled.");
  } catch (error) {
    await fs.rm(snapshotPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function restoreSqliteSnapshot(options: {
  snapshotPath: string;
  databasePath: string;
  sqliteExecutable?: string;
}): Promise<void> {
  const snapshotPath = path.resolve(options.snapshotPath);
  const databasePath = path.resolve(options.databasePath);
  if (snapshotPath === databasePath) throw new Error("SQLite restore destination must differ from its snapshot.");
  for (const candidate of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
    try {
      await fs.lstat(candidate);
      throw new Error(`SQLite restore destination is not fresh: ${candidate}.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const sqliteExecutable = options.sqliteExecutable ?? "sqlite3";
  await inspectSqliteSnapshot(snapshotPath, sqliteExecutable);
  await copyFileAtomic(snapshotPath, databasePath);
}
