import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCommand } from "../src/rollout/runtime/command.js";

const roots: string[] = [];
const descendants: number[] = [];
afterEach(async () => {
  for (const pid of descendants.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function fixture(detached = false): Promise<{ root: string; leader: string; ready: string; leaderPid: string }> {
  const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-command-cleanup-"));
  roots.push(root);
  const ready = path.join(root, "ready");
  const leaderPid = path.join(root, "leader-pid");
  const script = [
    "const fs = require('node:fs');",
    "process.on('SIGTERM', () => {});",
    "process.stdout.write('background output\\n');",
    `fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));`,
    "setInterval(() => {}, 1000);"
  ].join("");
  const leader = [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(leaderPid)}, String(process.pid));`,
    `spawn(process.execPath, ['-e', ${JSON.stringify(script)}], { detached: ${detached}, stdio: 'inherit' }).unref();`,
    `const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(ready)})) {`,
    "clearInterval(wait); process.stderr.write('leader finished\\n'); process.exit(0); } }, 10);"
  ].join("");
  return { root, leader, ready, leaderPid };
}

async function processRunning(pid: number): Promise<boolean> {
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return stat !== "" && !/^\d+ \(.*\) [ZX] /.test(stat);
}

async function waitForPid(file: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const text = await fs.readFile(file, "utf8").catch(() => "");
    if (text) {
      const pid = Number(text);
      descendants.push(pid);
      return pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Background process did not become ready.");
}

it.each([false, true])("bounds inherited pipes after leader exit (detached=%s)", async (detached) => {
  const { root, leader, ready } = await fixture(detached);
  const started = performance.now();
  const pending = runCommand({
    command: process.execPath, args: ["-e", leader], workspace: root,
    timeout_ms: 1_000, signal: new AbortController().signal
  });
  const backgroundPid = await waitForPid(ready);
  const result = await pending;
  expect(result).toMatchObject({ status: "success", exit_code: 0, signal: null });
  expect(result.stdout).toContain("background output");
  expect(result.stderr).toContain("leader finished");
  expect(performance.now() - started).toBeLessThan(3_500);
  if (!detached) await expect.poll(() => processRunning(backgroundPid)).toBe(false);
});

it("keeps an absolute deadline active after the leader exits", async () => {
  const { root, leader, ready } = await fixture();
  const started = performance.now();
  const pending = runCommand({
    command: process.execPath, args: ["-e", leader], workspace: root,
    timeout_ms: 5_000, deadline_at: Date.now() + 1_000, signal: new AbortController().signal
  });
  await waitForPid(ready);
  expect(await pending).toMatchObject({ status: "timeout", exit_code: 0, signal: null });
  expect(performance.now() - started).toBeLessThan(1_800);
});

it("cancels draining immediately even if an escaped process holds the pipe", async () => {
  const { root, leader, ready, leaderPid } = await fixture(true);
  const controller = new AbortController();
  const pending = runCommand({
    command: process.execPath, args: ["-e", leader], workspace: root,
    timeout_ms: 5_000, signal: controller.signal
  });
  await waitForPid(ready);
  const pid = Number(await fs.readFile(leaderPid, "utf8"));
  await expect.poll(() => processRunning(pid)).toBe(false);
  const started = performance.now();
  controller.abort(new Error("Case cancelled."));
  expect(await pending).toMatchObject({ status: "cancelled", exit_code: 0, signal: null });
  expect(performance.now() - started).toBeLessThan(1_000);
});

it("does not turn a timeout into success when the process handles SIGTERM with exit zero", async () => {
  const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-command-timeout-"));
  roots.push(root);
  const result = await runCommand({
    command: process.execPath,
    args: ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);"],
    workspace: root, timeout_ms: 1_000, signal: new AbortController().signal
  });
  expect(result).toMatchObject({ status: "timeout", exit_code: 0, signal: null });
});
