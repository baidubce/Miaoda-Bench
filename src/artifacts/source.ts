import { promises as fs } from "node:fs";
import path from "node:path";
import { Workspace } from "../rollout/tools/workspace.js";

const DATABASE_FILE = /(?:\.sqlite3?|\.db)(?:-(?:wal|shm|journal))?$/i;
const SQLITE_DATABASE_HEADER = Buffer.from("SQLite format 3\0", "ascii");
const SQLITE_WAL_HEADERS = [
  Buffer.from([0x37, 0x7f, 0x06, 0x82]),
  Buffer.from([0x37, 0x7f, 0x06, 0x83])
];

function hasSqliteHeader(data: Buffer): boolean {
  return data.subarray(0, SQLITE_DATABASE_HEADER.length).equals(SQLITE_DATABASE_HEADER) ||
    (data.length >= 32 &&
      SQLITE_WAL_HEADERS.some((header) => data.subarray(0, header.length).equals(header)));
}

function assertActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("Artifact operation cancelled.");
}

export async function copySourceDirectory(
  sourceRoot: string,
  destination: string,
  signal?: AbortSignal
): Promise<void> {
  assertActive(signal);
  await fs.rm(destination, { recursive: true, force: true });
  await fs.mkdir(destination, { recursive: true, mode: 0o700 });
  const entries = await new Workspace(sourceRoot).sourceEntries();
  if (entries.length === 0) throw new Error("Source directory contains no files.");
  for (const entry of entries) {
    assertActive(signal);
    if (DATABASE_FILE.test(path.basename(entry.path)) || hasSqliteHeader(entry.data)) {
      throw new Error("Source directory contains a database file.");
    }
    const target = path.join(destination, ...entry.path.split("/"));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, entry.data);
  }
  assertActive(signal);
}

export async function copyDirectory(source: string, destination: string, signal?: AbortSignal): Promise<void> {
  assertActive(signal);
  const stat = await fs.stat(source);
  if (!stat.isDirectory()) throw new Error("Directory artifact source is not a directory.");
  await fs.rm(destination, { recursive: true, force: true });
  await fs.cp(source, destination, { recursive: true, dereference: true, force: true });
  assertActive(signal);
}
