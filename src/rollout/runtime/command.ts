import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { boundedRedactedText, type EnvironmentMap } from "../security/redaction.js";
import {
  assertContainedPath,
  isExcludedProjectPath,
  normalizeProjectPath,
  PathSafetyError,
  projectFsPath
} from "../security/paths.js";

export interface CommandResult {
  status: "success" | "error" | "timeout" | "cancelled";
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  started_at: string;
  ended_at: string;
  duration_ms: number;
}

export interface CommandInput {
  command: string;
  args?: readonly string[];
  workspace: string;
  workdir?: string;
  env?: Record<string, string>;
  timeout_ms: number;
  deadline_at?: number;
  signal: AbortSignal;
  log_path?: string;
  shell?: boolean;
  stdin?: string;
  uid?: number;
  gid?: number;
}

const ALLOWED_ENV = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "SYSTEMROOT", "WINDIR"];

export async function commandEnvironment(
  workspace: string,
  additions: Record<string, string> = {},
  source: NodeJS.ProcessEnv = process.env
): Promise<Record<string, string>> {
  const runtime = path.join(workspace, ".code-arena-runtime");
  const home = path.join(runtime, "home");
  const temp = path.join(runtime, "tmp");
  const cache = path.join(runtime, "npm-cache");
  await Promise.all([home, temp, cache].map((directory) => fs.mkdir(directory, { recursive: true, mode: 0o700 })));
  const output: Record<string, string> = {
    HOME: home,
    TMPDIR: temp,
    CI: "1",
    NO_COLOR: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    npm_config_cache: cache
  };
  for (const key of ALLOWED_ENV) if (source[key]) output[key] = source[key]!;
  return { ...output, ...additions };
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    if (process.platform === "win32") process.kill(pid, signal);
    else process.kill(-pid, signal);
  } catch {}
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function runCommand(input: CommandInput): Promise<CommandResult> {
  if (input.signal.aborted) throw input.signal.reason ?? new Error("Command cancelled.");
  const relative = normalizeProjectPath(input.workdir, true);
  if (isExcludedProjectPath(relative)) {
    throw new PathSafetyError("Working directory targets a protected workspace location.");
  }
  const cwd = projectFsPath(input.workspace, relative);
  await assertContainedPath(input.workspace, cwd);
  const startedAt = new Date();
  const started_at = startedAt.toISOString();
  if (input.deadline_at !== undefined && startedAt.getTime() >= input.deadline_at) {
    return {
      status: "timeout", exit_code: null, signal: null, stdout: "", stderr: "",
      started_at, ended_at: started_at, duration_ms: 0
    };
  }
  let stdout = "";
  let stderr = "";
  let termination: "timeout" | "cancelled" | undefined;
  let forceKill: NodeJS.Timeout | undefined;
  let cleanupDeadline: number | undefined;
  let closed = false;
  const child = spawn(input.command, [...(input.args ?? [])], {
    cwd,
    env: input.env,
    shell: input.shell ?? false,
    detached: process.platform !== "win32",
    ...(input.uid === undefined ? {} : { uid: input.uid }),
    ...(input.gid === undefined ? {} : { gid: input.gid }),
    stdio: [input.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"]
  });
  const pid = child.pid;
  if (input.stdin !== undefined && child.stdin) {
    // The child may exit before buffered input drains; its own exit status remains authoritative.
    child.stdin.on("error", () => {});
    child.stdin.end(input.stdin);
  }
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { stdout += chunk; if (stdout.length > 2_000_000) stdout = stdout.slice(-2_000_000); });
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; if (stderr.length > 2_000_000) stderr = stderr.slice(-2_000_000); });
  const beginCleanup = () => {
    if (cleanupDeadline !== undefined) return;
    cleanupDeadline = Math.min(Date.now() + 2_000, input.deadline_at ?? Infinity);
    if (pid === undefined) return;
    killGroup(pid, "SIGTERM");
    const remaining = Math.max(0, cleanupDeadline - Date.now());
    if (remaining === 0) {
      killGroup(pid, "SIGKILL");
    } else {
      forceKill = setTimeout(() => killGroup(pid, "SIGKILL"), remaining);
      forceKill.unref();
    }
  };
  const terminate = (reason: "timeout" | "cancelled") => {
    if (termination !== "cancelled") termination = reason;
    beginCleanup();
    if (reason === "cancelled" && (child.exitCode !== null || child.signalCode !== null)) {
      cleanupDeadline = Date.now();
      if (forceKill) clearTimeout(forceKill);
      if (pid !== undefined) killGroup(pid, "SIGKILL");
    }
  };
  const timeoutDelay = input.deadline_at === undefined
    ? input.timeout_ms
    : Math.max(0, Math.min(input.timeout_ms, input.deadline_at - Date.now()));
  const timeout = setTimeout(() => terminate("timeout"), timeoutDelay);
  timeout.unref();
  // exit belongs to the command; close may be held open by its background processes.
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }>((resolve) => {
    child.once("error", (spawnError) => resolve({ code: null, signal: null, spawnError }));
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      beginCleanup();
      if (termination === "cancelled") cleanupDeadline = Date.now();
      resolve({ code, signal });
    });
  });
  child.once("close", () => { closed = true; });
  const onAbort = () => terminate("cancelled");
  input.signal.addEventListener("abort", onAbort, { once: true });
  if (input.signal.aborted) onAbort();
  const exit = await exited;
  clearTimeout(timeout);
  beginCleanup();
  while (!closed || (pid !== undefined && groupAlive(pid))) {
    const remaining = cleanupDeadline! - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(25, remaining)));
  }
  if (forceKill) clearTimeout(forceKill);
  if (pid !== undefined && groupAlive(pid)) killGroup(pid, "SIGKILL");
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.stdin?.destroy();
  input.signal.removeEventListener("abort", onAbort);
  if (exit.spawnError) stderr += `\n${exit.spawnError.message}`;
  const redaction = { ...process.env, ...(input.env ?? {}) } satisfies EnvironmentMap;
  stdout = boundedRedactedText(stdout, redaction, 100_000);
  stderr = boundedRedactedText(stderr, redaction, 100_000);
  if (input.log_path) {
    await fs.mkdir(path.dirname(input.log_path), { recursive: true, mode: 0o700 });
    await fs.writeFile(input.log_path, `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`, { mode: 0o600 });
  }
  const endedAt = new Date();
  if (input.signal.aborted) termination = "cancelled";
  else if (input.deadline_at !== undefined && endedAt.getTime() >= input.deadline_at) termination = "timeout";
  return {
    status: termination ?? (exit.code === 0 ? "success" : "error"),
    exit_code: exit.code,
    signal: exit.signal,
    stdout,
    stderr,
    started_at,
    ended_at: endedAt.toISOString(),
    duration_ms: Math.max(0, endedAt.getTime() - startedAt.getTime())
  };
}
