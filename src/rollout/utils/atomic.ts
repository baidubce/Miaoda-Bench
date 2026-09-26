import { promises as fs } from "node:fs";
import path from "node:path";
import { randomHex } from "./hash.js";

export interface FileOwner {
  uid: number;
  gid: number;
}

export async function writeFileAtomic(
  filePath: string,
  value: string | Uint8Array,
  mode = 0o600,
  owner?: FileOwner,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error("Atomic write cancelled.");
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.tmp-${process.pid}-${randomHex(6)}`;
  try {
    await fs.writeFile(temporary, value, { mode });
    if (owner) await fs.chown(temporary, owner.uid, owner.gid);
    if (signal?.aborted) throw signal.reason ?? new Error("Atomic write cancelled.");
    await fs.rename(temporary, filePath);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  owner?: FileOwner,
  signal?: AbortSignal
): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, 0o600, owner, signal);
}

export async function copyFileAtomic(source: string, destination: string): Promise<void> {
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.tmp-${process.pid}-${randomHex(6)}`;
  try {
    await fs.copyFile(source, temporary);
    await fs.chmod(temporary, 0o600);
    await fs.rename(temporary, destination);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
