import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { boundedRedactedText, type EnvironmentMap } from "../rollout/security/redaction.js";

const INHERITED_ENV = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "SYSTEMROOT",
  "WINDIR"
] as const;

export interface ManagedProcess {
  readonly pid: number;
  readonly exited: Promise<{ exit_code: number | null; signal: NodeJS.Signals | null }>;
  output(): { stdout: string; stderr: string };
  stop(): Promise<void>;
}

export async function chownTree(root: string, uid: number, gid: number): Promise<void> {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  const visit = async (candidate: string): Promise<void> => {
    const info = await fs.lstat(candidate);
    if (info.isDirectory()) {
      for (const entry of await fs.readdir(candidate)) await visit(path.join(candidate, entry));
    }
    await fs.chown(candidate, uid, gid);
  };
  await visit(root);
}

export async function isolatedAppEnvironment(
  stateRoot: string,
  additions: Record<string, string>,
  source: NodeJS.ProcessEnv = process.env
): Promise<Record<string, string>> {
  const home = path.join(stateRoot, "home");
  const temp = path.join(stateRoot, "tmp");
  await Promise.all([
    fs.mkdir(home, { recursive: true, mode: 0o700 }),
    fs.mkdir(temp, { recursive: true, mode: 0o700 })
  ]);
  const output: Record<string, string> = {
    HOME: home,
    TMPDIR: temp,
    NODE_ENV: "production",
    NO_COLOR: "1",
    NEXT_TELEMETRY_DISABLED: "1"
  };
  for (const key of INHERITED_ENV) {
    const value = source[key];
    if (value) output[key] = value;
  }
  return { ...output, ...additions };
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, signal);
  } catch {
    // The process may have already exited.
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return true;
  } catch {
    return false;
  }
}

function assertArgv(argv: readonly string[]): asserts argv is readonly [string, ...string[]] {
  if (argv.length === 0 || argv.some((value) => !value || value.includes("\0"))) {
    throw new Error("Runtime entrypoint must be a non-empty NUL-free argv array.");
  }
}

export function startManagedProcess(input: {
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  redaction_env?: EnvironmentMap;
  signal?: AbortSignal;
  uid?: number;
  gid?: number;
}): ManagedProcess {
  assertArgv(input.argv);
  if (input.signal?.aborted) {
    throw input.signal.reason ?? new Error("Process start cancelled.");
  }
  const child = spawn(input.argv[0], input.argv.slice(1), {
    cwd: input.cwd,
    env: input.env,
    detached: process.platform !== "win32",
    ...(input.uid === undefined ? {} : { uid: input.uid }),
    ...(input.gid === undefined ? {} : { gid: input.gid }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const pid = child.pid;
  let stdout = "";
  let stderr = "";
  let stopping: Promise<void> | undefined;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout = `${stdout}${chunk}`.slice(-100_000);
  });
  child.stderr.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-100_000);
  });
  const exited = new Promise<{ exit_code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("error", (error) => {
        stderr = `${stderr}\n${error.message}`;
        resolve({ exit_code: null, signal: null });
      });
      child.once("exit", (exitCode, signal) => resolve({ exit_code: exitCode, signal }));
    }
  );
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const stop = async (): Promise<void> => {
    if (stopping) return stopping;
    stopping = (async () => {
      if (pid === undefined) {
        await closed;
        return;
      }
      signalGroup(pid, "SIGTERM");
      const deadline = Date.now() + 2_000;
      while (groupAlive(pid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (groupAlive(pid)) signalGroup(pid, "SIGKILL");
      await closed;
    })().finally(() => input.signal?.removeEventListener("abort", onAbort));
    return stopping;
  };
  const onAbort = () => void stop();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  return {
    pid: pid ?? 0,
    exited,
    output: () => ({
      stdout: boundedRedactedText(stdout, input.redaction_env, 100_000),
      stderr: boundedRedactedText(stderr, input.redaction_env, 100_000)
    }),
    stop
  };
}

export async function waitForHttpReady(input: {
  url: string;
  timeout_ms: number;
  process: ManagedProcess;
  signal?: AbortSignal;
}): Promise<void> {
  const diagnostic = (
    category: "app_crash" | "readiness_timeout",
    exit?: { exit_code: number | null; signal: NodeJS.Signals | null }
  ): string => {
    const output = input.process.output();
    const detail = (output.stderr || output.stdout).trim();
    return `${category} (exit_code=${exit?.exit_code ?? "null"}, signal=${exit?.signal ?? "null"})${detail ? `: ${detail}` : ""}`;
  };
  const deadline = Date.now() + input.timeout_ms;
  const controller = new AbortController();
  const relay = () => controller.abort(input.signal?.reason ?? new Error("Readiness cancelled."));
  input.signal?.addEventListener("abort", relay, { once: true });
  if (input.signal?.aborted) relay();
  const timer = setTimeout(() => controller.abort(new Error(diagnostic("readiness_timeout"))), Math.max(1, input.timeout_ms));
  const exit = input.process.exited.then((status) => {
    controller.abort(new Error(diagnostic("app_crash", status)));
  });
  void exit;
  try {
    while (Date.now() < deadline) {
      controller.signal.throwIfAborted();
      let ready = false;
      try {
        const response = await fetch(input.url, { signal: controller.signal });
        if (response.ok) {
          await response.arrayBuffer();
          ready = true;
        } else {
          await response.body?.cancel();
        }
      } catch {
        controller.signal.throwIfAborted();
      }
      await delay(100, undefined, { signal: controller.signal });
      controller.signal.throwIfAborted();
      if (Date.now() >= deadline) break;
      if (ready) return;
    }
    throw new Error(diagnostic("readiness_timeout"));
  } catch (error) {
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", relay);
    controller.abort();
  }
}
