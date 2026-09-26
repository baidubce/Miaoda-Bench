import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "../src/rollout/runtime/command.js";
import { startManagedProcess, waitForHttpReady, type ManagedProcess } from "../src/runtime/process.js";
import { startRolloutApp } from "../src/runtime/rollout-app.js";
import { rolloutCasePaths } from "../src/artifacts/index.js";
import { vanillaCase, writeRolloutSlot } from "./helpers.js";
import { runServeCase } from "../src/serve/case.js";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))));

describe("managed process lifecycle", () => {
  it("stops Serve descendants before deleting the restored runtime on app failure", async () => {
    const root = await fs.mkdtemp("/var/tmp/code-arena-serve-drain-");
    roots.push(root);
    await writeRolloutSlot(root);
    const slot = rolloutCasePaths(root, "model", vanillaCase.case_id).case_dir;
    const trigger = path.join(root, "exit");
    const ready = path.join(root, "child-ready");
    const stopped = path.join(root, "child-stopped");
    const cwdFile = path.join(root, "cwd");
    const child = `const fs = require('node:fs'); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(stopped)}, String(fs.existsSync(process.cwd()))); process.exit(0); }); fs.writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000);`;
    await fs.writeFile(path.join(slot, "runtime/app/.code-arena/serve-static.mjs"), [
      "import fs from 'node:fs'; import http from 'node:http'; import { spawn } from 'node:child_process';",
      `fs.writeFileSync(${JSON.stringify(cwdFile)}, process.cwd());`,
      `spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' }).unref();`,
      "http.createServer((_, response) => response.end('ready')).listen(Number(process.env.PORT));",
      `setInterval(() => { if (fs.existsSync(${JSON.stringify(trigger)}) && fs.existsSync(${JSON.stringify(ready)})) process.exit(17); }, 10);`
    ].join("\n"));
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => {
      void fs.writeFile(trigger, "exit");
      return true;
    });
    const controller = new AbortController();
    const pending = runServeCase({ slot_dir: slot, model_key: "model", case_id: vanillaCase.case_id, host: "127.0.0.1", port, signal: controller.signal });
    try {
      await expect(pending).rejects.toThrow("app_crash (exit_code=17");
      expect(await fs.readFile(stopped, "utf8")).toBe("true");
      await expect(fs.stat(await fs.readFile(cwdFile, "utf8"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      controller.abort();
      await pending.catch(() => undefined);
      output.mockRestore();
    }
  });

  it.skipIf(process.getuid?.() !== 0)("lets UID10002 write restored app HOME and TMPDIR with private ownership", async () => {
    const root = await fs.mkdtemp("/var/tmp/code-arena-app-owner-");
    roots.push(root);
    await fs.chmod(root, 0o755);
    await writeRolloutSlot(root);
    const slot = rolloutCasePaths(root, "model", vanillaCase.case_id).case_dir;
    await fs.writeFile(path.join(slot, "runtime/app/.code-arena/serve-static.mjs"), [
      "import fs from 'node:fs'; import http from 'node:http';",
      "for (const key of ['HOME', 'TMPDIR']) fs.writeFileSync(process.env[key] + '/written', String(process.getuid()));",
      "http.createServer((_, response) => response.end('ready')).listen(Number(process.env.PORT), process.env.HOST);"
    ].join("\n"));
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const work = path.join(root, "work");
    const app = await startRolloutApp({
      slot_dir: slot, model_key: "model", case_id: vanillaCase.case_id, work_root: work,
      host: "127.0.0.1", port: address.port, uid: 10002, gid: 10002
    });
    try {
      for (const name of ["home", "tmp"]) {
        const directory = path.join(work, "state", name);
        const info = await fs.stat(directory);
        expect([info.uid, info.gid, info.mode & 0o777]).toEqual([10002, 10002, 0o700]);
        expect(await fs.readFile(path.join(directory, "written"), "utf8")).toBe("10002");
      }
    } finally {
      await app.stop();
    }
  });

  it("does not spawn a pre-aborted process", () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled before start"));
    expect(() => startManagedProcess({
      argv: [process.execPath, "-e", "process.exit(0)"],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "" },
      signal: controller.signal
    })).toThrow("cancelled before start");
  });

  it("reports spawn failure once without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const handle = startManagedProcess({
        argv: [`code-arena-command-that-does-not-exist-${process.pid}`],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "" }
      });
      await expect(handle.exited).resolves.toEqual({ exit_code: null, signal: null });
      expect(handle.output().stderr).toContain("ENOENT");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  it.each(["inherit", "ignore"] as const)("terminates descendants after leader exit with %s stdio", async (stdio) => {
    if (process.platform === "win32") return;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-process-group-"));
    roots.push(root);
    const marker = path.join(root, "terminated");
    const ready = path.join(root, "ready");
    const childScript = [
      "const fs = require('node:fs');",
      `process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'yes'); console.error('descendant final output'); process.exit(0); });`,
      `fs.writeFileSync(${JSON.stringify(ready)}, 'yes');`,
      "setInterval(() => {}, 1000);"
    ].join("");
    const leaderScript = [
      "const { existsSync } = require('node:fs');",
      "const { spawn } = require('node:child_process');",
      `spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: '${stdio}' }).unref();`,
      `while (!existsSync(${JSON.stringify(ready)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);`
    ].join("");
    const controller = new AbortController();
    const handle = startManagedProcess({
      argv: [process.execPath, "-e", leaderScript],
      cwd: root,
      signal: controller.signal,
      env: { PATH: process.env.PATH ?? "" }
    });
    try {
      await expect(Promise.race([
        handle.exited,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Main exit blocked by descendant pipes")), 1_000))
      ])).resolves.toEqual({ exit_code: 0, signal: null });
      if (stdio === "ignore") {
        await new Promise((resolve) => setTimeout(resolve, 100));
        controller.abort();
        const deadline = Date.now() + 1_000;
        while (!(await fs.stat(marker).then(() => true, () => false)) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await expect(fs.readFile(marker, "utf8")).resolves.toBe("yes");
      }
      await handle.stop();
      await expect(fs.readFile(marker, "utf8")).resolves.toBe("yes");
      if (stdio === "inherit") expect(handle.output().stderr).toContain("descendant final output");
    } finally {
      await handle.stop();
    }
  });

  it("does not report HTTP readiness until a 2xx response body is complete", async () => {
    let releaseBody: (() => void) | undefined;
    let observedHeaders!: () => void;
    const headersObserved = new Promise<void>((resolve) => { observedHeaders = resolve; });
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.flushHeaders();
      releaseBody = () => response.end("ready");
      observedHeaders();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP address.");
    const managed: ManagedProcess = {
      pid: 1,
      exited: new Promise(() => undefined),
      output: () => ({ stdout: "", stderr: "" }),
      stop: async () => undefined
    };
    let ready = false;
    const readiness = waitForHttpReady({
      url: `http://127.0.0.1:${address.port}/`, timeout_ms: 10_000, process: managed
    }).then(() => { ready = true; });

    try {
      await headersObserved;
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(ready).toBe(false);
      releaseBody?.();
      await readiness;
      expect(ready).toBe(true);
    } finally {
      releaseBody?.();
      await readiness.catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each(["deadline", "cancel", "exit"] as const)("interrupts an in-flight readiness request on %s", async (mode) => {
    let observed!: () => void;
    const requested = new Promise<void>((resolve) => { observed = resolve; });
    const server = createServer(() => observed());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const controller = new AbortController();
    let exit!: (value: { exit_code: number; signal: null }) => void;
    const managed: ManagedProcess = {
      pid: 1, exited: new Promise((resolve) => { exit = resolve; }),
      output: () => ({ stdout: "", stderr: "" }), stop: async () => undefined
    };
    const start = Date.now();
    const pending = waitForHttpReady({
      url: `http://127.0.0.1:${address.port}/`, timeout_ms: mode === "deadline" ? 200 : 5_000,
      process: managed, signal: controller.signal
    });
    const assertion = expect(pending).rejects.toThrow(mode === "deadline" ? "readiness_timeout" : mode === "cancel" ? "cancelled probe" : "app_crash");
    try {
      await requested;
      if (mode === "cancel") controller.abort(new Error("cancelled probe"));
      if (mode === "exit") exit({ exit_code: 17, signal: null });
      await assertion;
      expect(Date.now() - start).toBeLessThan(1_000);
    } finally {
      controller.abort();
      await pending.catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("classifies readiness crashes and timeouts with bounded process diagnostics", async () => {
    const crash: ManagedProcess = {
      pid: 1,
      exited: Promise.resolve({ exit_code: 23, signal: null }),
      output: () => ({ stdout: "", stderr: "app boot failed" }),
      stop: async () => undefined
    };
    await expect(waitForHttpReady({
      url: "http://127.0.0.1:1/", timeout_ms: 1_000, process: crash
    })).rejects.toThrow("app_crash (exit_code=23, signal=null): app boot failed");

    const hanging: ManagedProcess = {
      pid: 1,
      exited: new Promise(() => undefined),
      output: () => ({ stdout: "still starting", stderr: "" }),
      stop: async () => undefined
    };
    await expect(waitForHttpReady({
      url: "http://127.0.0.1:1/", timeout_ms: 10, process: hanging
    })).rejects.toThrow("readiness_timeout (exit_code=null, signal=null): still starting");
  });

  it("runCommand consumes spawn races and redacts short credentials", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-command-"));
    roots.push(root);
    const result = await runCommand({
      command: `missing-command-${process.pid}`,
      workspace: root,
      env: { PATH: process.env.PATH ?? "", API_KEY: "q7" },
      timeout_ms: 1_000,
      signal: new AbortController().signal
    });
    expect(result.status).toBe("error");
    expect(result.stderr).toContain("ENOENT");
    expect(result.stderr).not.toContain("q7");
  });

  it("uses the child exit status when it closes stdin before a write completes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-command-"));
    roots.push(root);
    const result = await runCommand({
      command: process.execPath,
      args: ["-e", "process.exit(23)"],
      workspace: root,
      env: { PATH: process.env.PATH ?? "" },
      timeout_ms: 1_000,
      signal: new AbortController().signal,
      stdin: "x".repeat(2_000_000)
    });
    expect(result).toMatchObject({ status: "error", exit_code: 23, signal: null });
  });
});
