import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/rollout/agent/loop.js";
import type { ModelMessage, ModelResponse } from "../src/rollout/model/types.js";
import type { CommandResult } from "../src/rollout/runtime/command.js";
import { getTemplate } from "../src/rollout/templates/registry.js";
import { ToolDispatcher, type ToolRuntime } from "../src/rollout/tools/dispatcher.js";
import { WorkspaceBuilder } from "../src/worker/build.js";

const roots: string[] = [];
const systemPath = process.env.PATH ?? "";

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function temporary(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join("/var/tmp", prefix));
  roots.push(root);
  return root;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function processGroupAlive(pid: number): boolean {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return true;
  } catch {
    return false;
  }
}

function commandResult(overrides: Partial<CommandResult> = {}): CommandResult {
  return {
    status: "success", exit_code: 0, signal: null, stdout: "", stderr: "",
    started_at: "2026-01-01T00:00:00.000Z", ended_at: "2026-01-01T00:00:00.000Z", duration_ms: 0,
    ...overrides
  };
}

function runtimeWithInstall(
  installPackages: ToolRuntime["installPackages"]
): ToolRuntime {
  return {
    installPackages,
    validate: async () => ({ status: "success", stdout: "", stderr: "" }),
    buildAndStart: async () => ({ status: "success" }),
    bash: async () => commandResult()
  };
}

describe("package installation deadline", () => {
  it("rejects local directory package specifiers before starting npm", async () => {
    const root = await temporary("code-arena-install-specifier-");
    const install = vi.fn();
    const dispatcher = new ToolDispatcher(
      root,
      getTemplate("react-vite-tailwind"),
      runtimeWithInstall(install),
      new AbortController().signal
    );

    for (const value of [".", "..", "@scope/.", "@scope/.."]) {
      const output = JSON.parse((await dispatcher.execute("install_npm_packages", { packages: [value] })).content);
      expect(output, value).toMatchObject({ ok: false, result: { error: expect.any(String) } });
    }
    expect(install).not.toHaveBeenCalled();
  });

  it("sets one deadline after authorization and before argument validation", async () => {
    const root = await temporary("code-arena-install-window-");
    let observedDeadline = 0;
    const install = vi.fn(async (_packages: string[], deadlineAt: number) => {
      observedDeadline = deadlineAt;
      return commandResult();
    });
    const before = Date.now();
    const dispatcher = new ToolDispatcher(
      root,
      getTemplate("react-vite-tailwind"),
      runtimeWithInstall(install),
      new AbortController().signal
    );

    await expect(dispatcher.execute("install_npm_packages", { packages: ["zod"] }))
      .resolves.toMatchObject({ content: expect.stringContaining('"ok":true') });
    expect(observedDeadline).toBeGreaterThanOrEqual(before + 179_900);
    expect(observedDeadline).toBeLessThanOrEqual(Date.now() + 180_000);

    const expired = new ToolDispatcher(
      root,
      getTemplate("react-vite-tailwind"),
      runtimeWithInstall(install),
      new AbortController().signal,
      process.env,
      { install_package_timeout_ms: 0 }
    );
    const invalid = JSON.parse((await expired.execute("install_npm_packages", { packages: [] })).content);
    expect(invalid).toEqual({
      ok: false,
      result: { error: "Package installation exceeded its tool deadline." }
    });
    expect(install).toHaveBeenCalledOnce();

    const unauthorized = new ToolDispatcher(
      root,
      getTemplate("vanilla"),
      runtimeWithInstall(install),
      new AbortController().signal,
      process.env,
      { install_package_timeout_ms: 0 }
    );
    expect(JSON.parse((await unauthorized.execute("install_npm_packages", { packages: ["zod"] })).content))
      .toMatchObject({ ok: false, result: { error: "Tool install_npm_packages is not authorized." } });
  });

  it("uses the earlier case deadline", async () => {
    const root = await temporary("code-arena-install-case-window-");
    const caseDeadline = Date.now() + 10_000;
    let observedDeadline = 0;
    const dispatcher = new ToolDispatcher(
      root,
      getTemplate("react-vite-tailwind"),
      runtimeWithInstall(async (_packages, deadlineAt) => {
        observedDeadline = deadlineAt;
        return commandResult();
      }),
      new AbortController().signal,
      process.env,
      { case_deadline_at: caseDeadline }
    );

    await dispatcher.execute("install_npm_packages", { packages: ["zod"] });
    expect(observedDeadline).toBe(caseDeadline);
  });

  it("starts the deadline before reading tool arguments", async () => {
    const root = await temporary("code-arena-install-argument-window-");
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let observedDeadline = 0;
    const rawArgs = Object.defineProperty({}, "packages", {
      enumerable: true,
      get: () => {
        now = 10_000;
        return ["zod"];
      }
    });
    const dispatcher = new ToolDispatcher(
      root,
      getTemplate("react-vite-tailwind"),
      runtimeWithInstall(async (_packages, deadlineAt) => {
        observedDeadline = deadlineAt;
        return commandResult();
      }),
      new AbortController().signal
    );

    await dispatcher.execute("install_npm_packages", rawArgs);
    expect(observedDeadline).toBe(181_000);
  });

  it("does not report success when serialization crosses the deadline", async () => {
    const root = await temporary("code-arena-install-serialization-window-");
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const result: CommandResult & { toJSON(): { status: "success" } } = {
      ...commandResult(),
      toJSON: () => {
        now = 1_200;
        return { status: "success" };
      }
    };
    const dispatcher = new ToolDispatcher(
      root,
      getTemplate("react-vite-tailwind"),
      runtimeWithInstall(async () => result),
      new AbortController().signal,
      process.env,
      { install_package_timeout_ms: 100 }
    );

    expect(JSON.parse((await dispatcher.execute("install_npm_packages", { packages: ["zod"] })).content))
      .toEqual({ ok: false, result: { error: "Package installation exceeded its tool deadline." } });
  });

  it("returns a recoverable error and kills the npm process group at the tool deadline", async () => {
    const root = await temporary("code-arena-install-timeout-");
    const workspace = path.join(root, "workspace");
    const state = path.join(root, "state");
    const bin = path.join(root, "bin");
    const pidFile = path.join(root, "pid");
    const argsFile = path.join(root, "args");
    await Promise.all([workspace, state, bin].map((directory) => fs.mkdir(directory, { recursive: true })));
    await fs.writeFile(path.join(bin, "npm"), [
      "#!/bin/bash",
      `printf '%s' "$$" > '${pidFile}'`,
      `printf '%s' "$*" > '${argsFile}'`,
      "trap '' TERM",
      "while :; do sleep 1; done",
      ""
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${systemPath}`);
    const controller = new AbortController();
    const builder = new WorkspaceBuilder("react-vite-tailwind", workspace, state, controller.signal, 5_000);
    const dispatcher = new ToolDispatcher(
      workspace,
      getTemplate("react-vite-tailwind"),
      builder,
      controller.signal,
      process.env,
      { install_package_timeout_ms: 300 }
    );

    const started = Date.now();
    const output = JSON.parse((await dispatcher.execute("install_npm_packages", { packages: ["zod"] })).content);
    expect(output).toEqual({
      ok: false,
      result: { error: "Package installation exceeded its tool deadline." }
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await fs.readFile(argsFile, "utf8")).toBe(
      "install --save zod"
    );
    const pid = Number(await fs.readFile(pidFile, "utf8"));
    expect(processAlive(pid)).toBe(false);
    expect(processGroupAlive(pid)).toBe(false);
  });

  it("records a tool timeout as one step and lets the agent continue", async () => {
    const root = await temporary("code-arena-install-recover-");
    const template = getTemplate("react-vite-tailwind");
    const dispatcher = new ToolDispatcher(
      root,
      template,
      runtimeWithInstall(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return commandResult();
      }),
      new AbortController().signal,
      process.env,
      { install_package_timeout_ms: 10 }
    );
    let completion = 0;
    const complete = vi.fn(async (messages: readonly ModelMessage[]): Promise<ModelResponse> => {
      completion += 1;
      if (completion === 1) {
        return {
          content: "install",
          finish_reason: "tool_calls" as const,
          tool_calls: [{
            id: "install", name: "install_npm_packages",
            args: { packages: ["zod"] }, raw_arguments: '{"packages":["zod"]}'
          }]
        };
      }
      expect(messages.at(-1)).toMatchObject({
        role: "tool",
        tool_call_id: "install",
        content: expect.stringContaining("Package installation exceeded its tool deadline.")
      });
      return { content: "recovered", finish_reason: "stop" as const, tool_calls: [] };
    });

    await expect(runAgent({
      query: "build", prd: "", template, max_tool_steps: 2,
      supports_image_input: false,
      model: { complete }, dispatcher, signal: new AbortController().signal
    })).resolves.toEqual({ tool_steps_used: 1, completion_count: 2 });
  });

  it("keeps case cancellation authoritative while a timed install is being cleaned", async () => {
    const root = await temporary("code-arena-install-cancel-");
    const workspace = path.join(root, "workspace");
    const state = path.join(root, "state");
    const bin = path.join(root, "bin");
    const ready = path.join(root, "ready");
    const pidFile = path.join(root, "pid");
    const term = path.join(root, "term");
    await Promise.all([workspace, state, bin].map((directory) => fs.mkdir(directory, { recursive: true })));
    await fs.writeFile(path.join(bin, "npm"), [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(ready)}, 'ready');`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(term)}, 'term'));`,
      "setInterval(() => {}, 1000);",
      ""
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${systemPath}`);
    const controller = new AbortController();
    const builder = new WorkspaceBuilder("react-vite-tailwind", workspace, state, controller.signal, 100);
    const dispatcher = new ToolDispatcher(
      workspace,
      getTemplate("react-vite-tailwind"),
      builder,
      controller.signal,
      process.env,
      { install_package_timeout_ms: 300 }
    );

    const pending = dispatcher.execute("install_npm_packages", { packages: ["zod"] });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (await fs.stat(ready).catch(() => null)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (await fs.stat(term).catch(() => null)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await expect(fs.readFile(term, "utf8")).resolves.toBe("term");
    controller.abort(new Error("case cancelled during package cleanup"));
    await expect(pending).rejects.toThrow("case cancelled during package cleanup");
    const pid = Number(await fs.readFile(pidFile, "utf8"));
    expect(processAlive(pid)).toBe(false);
    expect(processGroupAlive(pid)).toBe(false);
  });
});
