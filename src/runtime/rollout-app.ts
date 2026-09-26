import { promises as fs } from "node:fs";
import path from "node:path";
import { readRolloutManifest, restoreSqliteSnapshot, validateRolloutArtifacts, type RolloutManifest } from "../artifacts/index.js";
import { boundedRedactedText } from "../rollout/security/redaction.js";
import { templateRuntimeContract } from "./template-contract.js";
import { chownTree, isolatedAppEnvironment, startManagedProcess, waitForHttpReady, type ManagedProcess } from "./process.js";

export interface RunningRolloutApp {
  manifest: RolloutManifest;
  process: ManagedProcess;
  url: string;
  stop(): Promise<void>;
}

export async function readMountedRollout(options: {
  slot_dir: string; model_key: string; case_id: string;
}): Promise<RolloutManifest> {
  const slotDir = path.resolve(options.slot_dir);
  const manifest = await readRolloutManifest(path.join(slotDir, "manifest.json"));
  if (manifest.model_key !== options.model_key || manifest.case.case_id !== options.case_id) {
    throw new Error("Rollout manifest identity does not match the mounted slot.");
  }
  await validateRolloutArtifacts(slotDir, manifest);
  return manifest;
}

export async function startRolloutApp(options: {
  slot_dir: string; model_key: string; case_id: string; work_root: string;
  host: string; port: number; signal?: AbortSignal; readiness_timeout_ms?: number; uid?: number; gid?: number;
}): Promise<RunningRolloutApp> {
  if (options.signal?.aborted) throw options.signal.reason ?? new Error("App start cancelled.");
  const slotDir = path.resolve(options.slot_dir);
  const manifest = await readMountedRollout({ slot_dir: slotDir, model_key: options.model_key, case_id: options.case_id });
  const runtime = path.join(options.work_root, "runtime");
  const state = path.join(options.work_root, "state");
  await fs.mkdir(state, { recursive: true, mode: 0o700 });
  await fs.cp(path.join(slotDir, "runtime"), runtime, { recursive: true, dereference: true });
  const contract = templateRuntimeContract(manifest.case.template_id);
  const additions: Record<string, string> = {
    HOST: options.host, HOSTNAME: options.host, PORT: String(options.port)
  };
  if (contract.sqlite) {
    const databasePath = path.join(state, "database.sqlite");
    await restoreSqliteSnapshot({ snapshotPath: path.join(slotDir, "database.sqlite"), databasePath });
    additions.DATABASE_PATH = databasePath;
  }
  const env = await isolatedAppEnvironment(state, additions);
  if (options.uid !== undefined && options.gid !== undefined) await chownTree(options.work_root, options.uid, options.gid);
  const app = startManagedProcess({
    argv: contract.argv,
    cwd: path.join(runtime, contract.working_directory),
    env,
    redaction_env: process.env,
    signal: options.signal,
    uid: options.uid,
    gid: options.gid
  });
  const url = "http://" + options.host + ":" + options.port;
  try {
    await waitForHttpReady({
      url: url + "/", timeout_ms: options.readiness_timeout_ms ?? 30_000,
      process: app, signal: options.signal
    });
  } catch (error) {
    await app.stop();
    const output = app.output();
    const reason = error instanceof Error ? error.message : "App failed during readiness.";
    const detail = boundedRedactedText(output.stderr || output.stdout, {}, 8_000).trim();
    throw new Error(detail && !reason.includes(detail) ? `${reason} ${detail}` : reason, { cause: error });
  }
  return { manifest, process: app, url, stop: () => app.stop() };
}
