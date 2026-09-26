import { promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteSnapshot } from "../src/artifacts/sqlite.js";
import { runAgent } from "../src/rollout/agent/loop.js";
import type { ModelMessage, ModelResponse } from "../src/rollout/model/types.js";
import { getTemplate } from "../src/rollout/templates/registry.js";
import { toolDefinitions } from "../src/rollout/tools/definitions.js";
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

async function recordedPids(file: string): Promise<number[]> {
  const content = await fs.readFile(file, "utf8").catch(() => "");
  return content.trim().split(/\s+/).filter(Boolean).map(Number);
}

async function expectPreviewClean(state: string, pidLog: string): Promise<void> {
  expect((await fs.readdir(state)).filter((entry) => entry.startsWith("runtime-check-"))).toEqual([]);
  for (const pid of await recordedPids(pidLog)) expect(processAlive(pid), `process ${pid}`).toBe(false);
}

function nextServer(mode: "success" | "crash" | "server-error" | "hang", pidLog: string): string {
  const lines = [
    "const fs = require('node:fs');",
    "const http = require('node:http');",
    `const pidLog = ${JSON.stringify(pidLog)};`,
    "exports.startServer = ({ hostname, port }) => {",
    "  fs.appendFileSync(pidLog, String(process.pid) + '\\n');"
  ];
  if (mode === "crash") {
    lines.push("  return Promise.reject(new Error('fixture startup crash'));", "};", "");
    return lines.join("\n");
  }
  lines.push(
    "  const server = http.createServer((_request, response) => {",
    ...(mode === "hang"
      ? ["    return;"]
      : mode === "server-error"
        ? ["    response.writeHead(500);", "    response.end('not ready');"]
        : [
            "    const { DatabaseSync } = require('node:sqlite');",
            "    const database = new DatabaseSync(process.env.DATABASE_PATH);",
            "    database.exec('CREATE TABLE IF NOT EXISTS runtime_checks(id INTEGER PRIMARY KEY); INSERT INTO runtime_checks DEFAULT VALUES;');",
            "    database.close();",
            "    response.writeHead(200, { 'content-type': 'text/plain' });",
            "    response.end('ready');"
          ]),
    "  });",
    "  return new Promise((_resolve, reject) => {",
    "    server.once('error', reject);",
    "    server.listen(port, hostname);",
    "  });",
    "};",
    ""
  );
  return lines.join("\n");
}

interface NextFixture {
  root: string;
  workspace: string;
  state: string;
  pidLog: string;
  buildCount: string;
  buildInputs: string;
  builder: WorkspaceBuilder;
}

async function nextFixture(timeoutMs = 10_000): Promise<NextFixture> {
  const root = await temporary("code-arena-build-start-next-");
  const workspace = path.join(root, "workspace");
  const state = path.join(root, "state");
  const bin = path.join(root, "bin");
  const servers = path.join(root, "servers");
  const pidLog = path.join(root, "pids");
  const buildCount = path.join(root, "build-count");
  const buildInputs = path.join(root, "build-inputs");
  await Promise.all([workspace, state, bin, servers].map((directory) => fs.mkdir(directory, { recursive: true })));
  await fs.writeFile(path.join(workspace, "package-lock.json"), "{}\n");
  await fs.writeFile(path.join(workspace, "runtime-mode"), "success\n");
  for (const mode of ["success", "crash", "server-error", "hang"] as const) {
    await fs.writeFile(path.join(servers, `${mode}.cjs`), nextServer(mode, pidLog));
  }
  const npm = [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const args = process.argv.slice(2);",
    "if (args[0] === 'ci') process.exit(0);",
    "if (args[0] !== 'run' || args[1] !== 'build') process.exit(64);",
    `const countFile = ${JSON.stringify(buildCount)};`,
    "const generation = Number(fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').trim() : 0) + 1;",
    "fs.writeFileSync(countFile, String(generation));",
    "const root = process.cwd();",
    `fs.appendFileSync(${JSON.stringify(buildInputs)}, fs.existsSync(path.join(root, '.next', 'standalone', 'stale.txt')) ? 'present\\n' : 'absent\\n');`,
    "const mode = fs.readFileSync(path.join(root, 'runtime-mode'), 'utf8').trim();",
    "if (mode === 'build-fail') { console.error('fixture production build failed'); process.exit(7); }",
    "if (mode === 'missing-package') { fs.rmSync(path.join(root, '.next'), { recursive: true, force: true }); process.exit(0); }",
    "const standalone = path.join(root, '.next', 'standalone');",
    "fs.mkdirSync(path.join(standalone, '.next'), { recursive: true });",
    "fs.mkdirSync(path.join(standalone, 'node_modules', 'next', 'dist', 'server', 'lib'), { recursive: true });",
    "fs.writeFileSync(path.join(standalone, '.next', 'required-server-files.json'), JSON.stringify({ config: {} }));",
    "fs.writeFileSync(path.join(standalone, 'node_modules', 'next', 'index.js'), 'module.exports = {};\\n');",
    `fs.copyFileSync(path.join(${JSON.stringify(servers)}, mode + '.cjs'), path.join(standalone, 'node_modules', 'next', 'dist', 'server', 'lib', 'start-server.js'));`,
    "fs.writeFileSync(path.join(standalone, 'generation.txt'), String(generation));",
    ""
  ].join("\n");
  await fs.writeFile(path.join(bin, "npm"), npm, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${systemPath}`);
  return {
    root,
    workspace,
    state,
    pidLog,
    buildCount,
    buildInputs,
    builder: new WorkspaceBuilder(
      "nextjs-sqlite", workspace, state, new AbortController().signal, timeoutMs
    )
  };
}

async function reactBuilder(
  timeoutMs = 10_000,
  signal: AbortSignal = new AbortController().signal
): Promise<{
  root: string; workspace: string; state: string; bin: string; buildInputs: string; builder: WorkspaceBuilder;
}> {
  const root = await temporary("code-arena-build-start-react-");
  const workspace = path.join(root, "workspace");
  const state = path.join(root, "state");
  const bin = path.join(root, "bin");
  const buildInputs = path.join(root, "build-inputs");
  await Promise.all([workspace, state, bin].map((directory) => fs.mkdir(directory, { recursive: true })));
  await fs.writeFile(path.join(workspace, "package-lock.json"), "{}\n");
  await fs.writeFile(path.join(workspace, "build-mode"), "success\n");
  await fs.writeFile(path.join(bin, "npm"), [
    "#!/bin/sh",
    "if [ \"$1\" = ci ]; then exit 0; fi",
    "if [ \"$1\" = run ] && [ \"$2\" = build ]; then",
    `  if [ -f dist/stale.txt ]; then printf 'present\\n' >> '${buildInputs}'; else printf 'absent\\n' >> '${buildInputs}'; fi`,
    "  mode=$(cat build-mode)",
    "  if [ \"$mode\" = fail ]; then echo 'fixture build stdout'; echo 'fixture build stderr' >&2; exit 7; fi",
    "  if [ \"$mode\" = hang ]; then echo 'fixture build hanging'; sleep 30; exit 0; fi",
    "  mkdir -p dist",
    "  printf '<!doctype html><title>ready</title>' > dist/index.html",
    "  exit 0",
    "fi",
    "exit 64",
    ""
  ].join("\n"), { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${systemPath}`);
  return {
    root,
    workspace,
    state,
    bin,
    buildInputs,
    builder: new WorkspaceBuilder(
      "react-vite-tailwind", workspace, state, signal, timeoutMs
    )
  };
}

describe("temporary production runtime validation", () => {
  it("routes build-only and build-and-start tools to distinct runtime methods", async () => {
    const root = await temporary("code-arena-build-tool-routing-");
    const runtime: ToolRuntime = {
      installPackages: vi.fn(),
      validate: vi.fn().mockResolvedValue({ status: "success", stdout: "", stderr: "" }),
      buildAndStart: vi.fn().mockResolvedValue({ status: "success" }),
      bash: vi.fn()
    };
    const signal = new AbortController().signal;
    const react = new ToolDispatcher(root, getTemplate("react-vite-tailwind"), runtime, signal);
    const next = new ToolDispatcher(root, getTemplate("nextjs-sqlite"), runtime, signal);

    expect(JSON.parse((await react.execute("build_project", {})).content)).toEqual({
      ok: true, result: { status: "success", stdout: "", stderr: "" }
    });
    expect(runtime.validate).toHaveBeenCalledWith();
    expect(runtime.buildAndStart).not.toHaveBeenCalled();
    vi.mocked(runtime.validate).mockClear();
    const firstStart = JSON.parse((await next.execute("build_and_start", { description: "first check" })).content);
    const secondStart = JSON.parse((await next.execute("build_and_start", { description: "second check" })).content);
    expect(firstStart).toEqual({
      ok: true, result: { status: "success" }
    });
    expect(secondStart).toEqual(firstStart);
    expect(runtime.buildAndStart).toHaveBeenCalledTimes(2);
    expect(runtime.buildAndStart).toHaveBeenNthCalledWith(1);
    expect(runtime.buildAndStart).toHaveBeenNthCalledWith(2);
    expect(runtime.validate).not.toHaveBeenCalled();
    const description = toolDefinitions(["build_and_start"])[0]!.description;
    expect(description).toContain("disposable production build");
    expect(description).toContain("root-path readiness");
    expect(description).toContain("does not run browser tests or preserve the preview artifact");
  });

  it("returns exact build-project results for success, failure, timeout, and spawn failure", async () => {
    const fixture = await reactBuilder(100);
    const dispatcher = new ToolDispatcher(
      fixture.workspace,
      getTemplate("react-vite-tailwind"),
      fixture.builder,
      new AbortController().signal
    );

    expect(JSON.parse((await dispatcher.execute("build_project", {})).content)).toEqual({
      ok: true,
      result: { status: "success", stdout: "", stderr: "" }
    });

    await fs.writeFile(path.join(fixture.workspace, "build-mode"), "fail\n");
    const failed = JSON.parse((await dispatcher.execute("build_project", {})).content);
    expect(failed).toEqual({
      ok: false,
      result: {
        status: "error",
        message: "Production build failed.",
        stdout: "fixture build stdout\n",
        stderr: "fixture build stderr\n"
      }
    });
    expect(JSON.stringify(failed)).not.toMatch(/exit_code|signal/);

    await fs.writeFile(path.join(fixture.workspace, "build-mode"), "hang\n");
    expect(JSON.parse((await dispatcher.execute("build_project", {})).content)).toMatchObject({
      ok: false,
      result: {
        status: "error",
        message: "Production build timed out.",
        stdout: expect.stringContaining("fixture build hanging")
      }
    });

    const emptyBin = path.join(fixture.root, "empty-bin");
    await fs.mkdir(emptyBin);
    vi.stubEnv("PATH", emptyBin);
    const spawnFailed = JSON.parse((await dispatcher.execute("build_project", {})).content);
    expect(spawnFailed).toMatchObject({
      ok: false,
      result: {
        status: "error",
        message: "Production build failed.",
        stderr: expect.stringContaining("ENOENT")
      }
    });
    expect(JSON.stringify(spawnFailed)).not.toMatch(/exit_code|signal/);
  }, 20_000);

  it("checks Vanilla index.html without invoking npm", async () => {
    const root = await temporary("code-arena-build-project-vanilla-");
    const workspace = path.join(root, "workspace");
    const state = path.join(root, "state");
    const bin = path.join(root, "bin");
    const npmCalled = path.join(root, "npm-called");
    await Promise.all([workspace, state, bin].map((directory) => fs.mkdir(directory)));
    await fs.writeFile(path.join(bin, "npm"), `#!/bin/sh\nprintf called > '${npmCalled}'\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${systemPath}`);
    const builder = new WorkspaceBuilder("vanilla", workspace, state, new AbortController().signal, 1_000);
    const vanilla = getTemplate("vanilla");
    const dispatcher = new ToolDispatcher(
      workspace,
      { ...vanilla, tools: [...vanilla.tools, "build_project" as const] },
      builder,
      new AbortController().signal
    );

    expect(JSON.parse((await dispatcher.execute("build_project", {})).content)).toEqual({
      ok: false,
      result: { status: "error", message: "index.html is missing.", stdout: "", stderr: "" }
    });
    await fs.writeFile(path.join(workspace, "index.html"), "<!doctype html>");
    expect(JSON.parse((await dispatcher.execute("build_project", {})).content)).toEqual({
      ok: true,
      result: { status: "success", stdout: "", stderr: "" }
    });
    await expect(fs.stat(npmCalled)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("propagates build-project cancellation without returning an observation", async () => {
    const controller = new AbortController();
    const fixture = await reactBuilder(5_000, controller.signal);
    await fs.writeFile(path.join(fixture.workspace, "build-mode"), "hang\n");
    const dispatcher = new ToolDispatcher(
      fixture.workspace,
      getTemplate("react-vite-tailwind"),
      fixture.builder,
      controller.signal
    );
    const pending = dispatcher.execute("build_project", {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort(new Error("case cancelled during production build"));

    await expect(pending).rejects.toThrow("case cancelled during production build");
  });

  it("builds, starts, checks, and cleans disposable runtimes for all templates", async () => {
    const vanillaRoot = await temporary("code-arena-build-start-vanilla-");
    const vanillaWorkspace = path.join(vanillaRoot, "workspace");
    const vanillaState = path.join(vanillaRoot, "state");
    await Promise.all([vanillaWorkspace, vanillaState].map((directory) => fs.mkdir(directory)));
    await fs.writeFile(path.join(vanillaWorkspace, "index.html"), "<!doctype html><title>ready</title>");
    const vanilla = new WorkspaceBuilder(
      "vanilla", vanillaWorkspace, vanillaState, new AbortController().signal, 10_000
    );
    await expect(vanilla.buildAndStart()).resolves.toEqual({ status: "success" });
    expect((await fs.readdir(vanillaState)).filter((entry) => entry.startsWith("runtime-check-"))).toEqual([]);

    const react = await reactBuilder();
    await expect(react.builder.buildAndStart()).resolves.toEqual({ status: "success" });
    expect((await fs.readdir(react.state)).filter((entry) => entry.startsWith("runtime-check-"))).toEqual([]);

    const next = await nextFixture();
    await expect(next.builder.buildAndStart()).resolves.toEqual({ status: "success" });
    await expectPreviewClean(next.state, next.pidLog);
  }, 20_000);

  it("keeps React preview output state but cleans it for the authoritative build", async () => {
    const fixture = await reactBuilder();
    const stale = path.join(fixture.workspace, "dist", "stale.txt");
    const adjacent = path.join(fixture.workspace, "dist-cache", "keep.txt");
    const source = path.join(fixture.workspace, "src", "keep.ts");
    const database = path.join(fixture.state, "database.sqlite");
    await fs.mkdir(path.dirname(stale), { recursive: true });
    await fs.mkdir(path.dirname(adjacent), { recursive: true });
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.writeFile(stale, "old runtime");
    await fs.writeFile(adjacent, "adjacent");
    await fs.writeFile(source, "export {};\n");
    await fs.writeFile(database, "state");

    await expect(fixture.builder.buildAndStart()).resolves.toEqual({ status: "success" });
    await expect(fs.readFile(stale, "utf8")).resolves.toBe("old runtime");
    expect((await fs.readFile(fixture.buildInputs, "utf8")).trim().split("\n")).toEqual(["present"]);

    const finalRuntime = path.join(fixture.root, "final-runtime");
    await fixture.builder.buildFinalRuntime(finalRuntime);
    expect((await fs.readFile(fixture.buildInputs, "utf8")).trim().split("\n"))
      .toEqual(["present", "absent"]);
    await expect(fs.stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(finalRuntime, "app", "stale.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(adjacent, "utf8")).resolves.toBe("adjacent");
    await expect(fs.readFile(source, "utf8")).resolves.toBe("export {};\n");
    await expect(fs.readFile(database, "utf8")).resolves.toBe("state");
  }, 20_000);

  it("keeps Next.js preview output state but cleans it for the authoritative build", async () => {
    const fixture = await nextFixture();
    const stale = path.join(fixture.workspace, ".next", "standalone", "stale.txt");
    const adjacent = path.join(fixture.workspace, ".next-cache", "keep.txt");
    const source = path.join(fixture.workspace, "app", "page.tsx");
    await fs.mkdir(path.dirname(stale), { recursive: true });
    await fs.mkdir(path.dirname(adjacent), { recursive: true });
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.writeFile(stale, "old runtime");
    await fs.writeFile(adjacent, "adjacent");
    await fs.writeFile(source, "export default function Page() { return null; }\n");
    const database = new DatabaseSync(fixture.builder.database_path);
    database.exec("CREATE TABLE preserved(id INTEGER PRIMARY KEY);");
    database.close();

    await expect(fixture.builder.buildAndStart()).resolves.toEqual({ status: "success" });
    await expect(fs.readFile(stale, "utf8")).resolves.toBe("old runtime");
    expect((await fs.readFile(fixture.buildInputs, "utf8")).trim().split("\n")).toEqual(["present"]);

    const finalRuntime = path.join(fixture.root, "final-runtime");
    await fixture.builder.buildFinalRuntime(finalRuntime);
    expect((await fs.readFile(fixture.buildInputs, "utf8")).trim().split("\n"))
      .toEqual(["present", "absent"]);
    await expect(fs.stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(finalRuntime, "app", "stale.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(adjacent, "utf8")).resolves.toBe("adjacent");
    await expect(fs.readFile(source, "utf8")).resolves.toContain("function Page");
    const preserved = new DatabaseSync(fixture.builder.database_path, { readOnly: true });
    expect(preserved.prepare("SELECT name FROM sqlite_master WHERE name = 'preserved'").get()).toBeDefined();
    preserved.close();
    await expectPreviewClean(fixture.state, fixture.pidLog);
  }, 20_000);

  it("reports dependency, production, package, and process-start stages", async () => {
    const missingRoot = await temporary("code-arena-build-stage-dependency-");
    const missingWorkspace = path.join(missingRoot, "workspace");
    const missingState = path.join(missingRoot, "state");
    await fs.mkdir(missingWorkspace);
    const missingBuilder = new WorkspaceBuilder(
      "nextjs-sqlite", missingWorkspace, missingState, new AbortController().signal, 1_000
    );
    const missingDispatcher = new ToolDispatcher(
      missingWorkspace, getTemplate("nextjs-sqlite"), missingBuilder, new AbortController().signal
    );
    expect(JSON.parse((await missingDispatcher.execute("build_and_start", {})).content)).toEqual({
      ok: false,
      result: {
        status: "error",
        message: "Starter package-lock.json is missing.",
        stage: "dependency_install",
        logTail: ""
      }
    });

    const buildFailure = await nextFixture();
    await fs.writeFile(path.join(buildFailure.workspace, "runtime-mode"), "build-fail\n");
    expect(JSON.parse((await new ToolDispatcher(
      buildFailure.workspace,
      getTemplate("nextjs-sqlite"),
      buildFailure.builder,
      new AbortController().signal
    ).execute("build_and_start", {})).content)).toEqual({
      ok: false,
      result: {
        status: "error",
        message: "Production build failed.",
        stage: "production_build",
        logTail: "[stderr]\nfixture production build failed\n"
      }
    });

    const missingPackage = await nextFixture();
    await fs.writeFile(path.join(missingPackage.workspace, "runtime-mode"), "missing-package\n");
    const packageDispatcher = new ToolDispatcher(
      missingPackage.workspace,
      getTemplate("nextjs-sqlite"),
      missingPackage.builder,
      new AbortController().signal
    );
    expect(JSON.parse((await packageDispatcher.execute("build_and_start", {})).content)).toEqual({
      ok: false,
      result: {
        status: "error",
        message: 'Next.js runtime package is missing. Restore output: "standalone" in next.config.ts and retry.',
        stage: "runtime_package",
        logTail: ""
      }
    });
    await fs.writeFile(path.join(missingPackage.workspace, "runtime-mode"), "success\n");
    expect(JSON.parse((await packageDispatcher.execute("build_and_start", {})).content))
      .toEqual({ ok: true, result: { status: "success" } });

    const processFailure = await nextFixture();
    vi.stubEnv("PATH", path.join(processFailure.root, "bin"));
    expect(JSON.parse((await new ToolDispatcher(
      processFailure.workspace,
      getTemplate("nextjs-sqlite"),
      processFailure.builder,
      new AbortController().signal
    ).execute("build_and_start", {})).content)).toMatchObject({
      ok: false,
      result: {
        status: "error",
        message: "Application process failed to start.",
        stage: "process_start",
        logTail: expect.stringContaining("ENOENT")
      }
    });
  }, 30_000);

  it("keeps the primary stage when temporary runtime cleanup also fails", async () => {
    const fixture = await nextFixture();
    await fs.writeFile(path.join(fixture.workspace, "runtime-mode"), "build-fail\n");
    const originalRm = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (candidate, options) => {
      const preview = String(candidate);
      if (path.basename(preview).startsWith("runtime-check-")
        && await fs.stat(path.join(preview, "app")).then((value) => value.isDirectory(), () => false)) {
        throw new Error("fixture preview cleanup failed");
      }
      return originalRm(candidate, options);
    });
    const dispatcher = new ToolDispatcher(
      fixture.workspace,
      getTemplate("nextjs-sqlite"),
      fixture.builder,
      new AbortController().signal
    );

    expect(JSON.parse((await dispatcher.execute("build_and_start", {})).content)).toEqual({
      ok: false,
      result: {
        status: "error",
        message: "Production build failed.\nCleanup failed: fixture preview cleanup failed",
        stage: "production_build",
        logTail: "[stderr]\nfixture production build failed\n"
      }
    });
    vi.mocked(fs.rm).mockRestore();
    await originalRm(
      (await fs.readdir(fixture.state)).map((entry) => path.join(fixture.state, entry))
        .find((entry) => path.basename(entry).startsWith("runtime-check-"))!,
      { recursive: true, force: true }
    );
  });

  it("reports cleanup when a successful temporary runtime cannot be removed", async () => {
    const root = await temporary("code-arena-build-cleanup-only-");
    const workspace = path.join(root, "workspace");
    const state = path.join(root, "state");
    await Promise.all([workspace, state].map((directory) => fs.mkdir(directory)));
    await fs.writeFile(path.join(workspace, "index.html"), "<!doctype html><title>ready</title>");
    const originalRm = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (candidate, options) => {
      const preview = String(candidate);
      if (path.basename(preview).startsWith("runtime-check-")
        && await fs.stat(path.join(preview, "app")).then((value) => value.isDirectory(), () => false)) {
        throw new Error("fixture successful cleanup failed");
      }
      return originalRm(candidate, options);
    });
    const builder = new WorkspaceBuilder("vanilla", workspace, state, new AbortController().signal, 5_000);
    const dispatcher = new ToolDispatcher(
      workspace,
      { ...getTemplate("vanilla"), tools: [...getTemplate("vanilla").tools, "build_and_start" as const] },
      builder,
      new AbortController().signal
    );

    expect(JSON.parse((await dispatcher.execute("build_and_start", {})).content)).toEqual({
      ok: false,
      result: {
        status: "error",
        message: "Temporary runtime cleanup failed.",
        stage: "cleanup",
        logTail: "fixture successful cleanup failed"
      }
    });
    vi.mocked(fs.rm).mockRestore();
    const preview = (await fs.readdir(state)).map((entry) => path.join(state, entry))
      .find((entry) => path.basename(entry).startsWith("runtime-check-"));
    if (preview) await originalRm(preview, { recursive: true, force: true });
  });

  it("returns startup and root-readiness failures only after cleaning the process and runtime", async () => {
    for (const [mode, diagnostic] of [
      ["crash", "app_crash"],
      ["server-error", "readiness_timeout"]
    ] as const) {
      const fixture = await nextFixture(300);
      await fs.writeFile(path.join(fixture.workspace, "runtime-mode"), mode);
      const dispatcher = new ToolDispatcher(
        fixture.workspace,
        getTemplate("nextjs-sqlite"),
        fixture.builder,
        new AbortController().signal
      );
      const result = await dispatcher.execute("build_and_start", {});
      expect(JSON.parse(result.content)).toMatchObject({
        ok: false,
        result: {
          status: "error",
          stage: "root_readiness",
          message: "Root path readiness check failed.",
          logTail: expect.stringContaining(diagnostic)
        }
      });
      await expectPreviewClean(fixture.state, fixture.pidLog);
    }
  }, 20_000);

  it("propagates cancellation after stopping the process and deleting its runtime", async () => {
    const fixture = await nextFixture(5_000);
    await fs.writeFile(path.join(fixture.workspace, "runtime-mode"), "hang");
    const controller = new AbortController();
    const builder = new WorkspaceBuilder(
      "nextjs-sqlite", fixture.workspace, fixture.state, controller.signal, 5_000
    );
    const dispatcher = new ToolDispatcher(
      fixture.workspace, getTemplate("nextjs-sqlite"), builder, controller.signal
    );
    const running = dispatcher.execute("build_and_start", {});
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if ((await recordedPids(fixture.pidLog)).length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await recordedPids(fixture.pidLog)).not.toEqual([]);
    controller.abort(new Error("case cancelled during runtime validation"));

    await expect(running).rejects.toThrow("case cancelled during runtime validation");
    await expectPreviewClean(fixture.state, fixture.pidLog);
  }, 20_000);

  it("lets the agent repair a failed start, then rebuilds and rechecks against the same SQLite state", async () => {
    const fixture = await nextFixture(10_000);
    await fs.writeFile(path.join(fixture.workspace, "runtime-mode"), "crash");
    const template = getTemplate("nextjs-sqlite");
    const dispatcher = new ToolDispatcher(
      fixture.workspace, template, fixture.builder, new AbortController().signal
    );
    let completion = 0;
    const complete = vi.fn(async (messages: readonly ModelMessage[]): Promise<ModelResponse> => {
      completion += 1;
      if (completion === 1) {
        return {
          content: "validate", finish_reason: "tool_calls",
          tool_calls: [{
            id: "first-check", name: "build_and_start", args: {}, raw_arguments: "{}"
          }]
        };
      }
      if (completion === 2) {
        expect(messages.at(-1)).toMatchObject({
          role: "tool", tool_call_id: "first-check", content: expect.stringContaining("app_crash")
        });
        return {
          content: "repair and retry", finish_reason: "tool_calls",
          tool_calls: [
            {
              id: "repair", name: "create_file", args: { path: "runtime-mode", content: "success" },
              raw_arguments: '{"path":"runtime-mode","content":"success"}'
            },
            { id: "second-check", name: "build_and_start", args: {}, raw_arguments: "{}" }
          ]
        };
      }
      expect(messages.at(-1)).toMatchObject({
        role: "tool", tool_call_id: "second-check", content: expect.stringContaining('"ok":true')
      });
      return { content: "done", finish_reason: "stop", tool_calls: [] };
    });

    await expect(runAgent({
      query: "build", prd: "", template, max_tool_steps: 4,
      supports_image_input: false,
      model: { complete }, dispatcher, signal: new AbortController().signal
    })).resolves.toEqual({ tool_steps_used: 3, completion_count: 3 });
    expect(await fs.readFile(fixture.buildCount, "utf8")).toBe("2");
    const live = new DatabaseSync(fixture.builder.database_path);
    expect((live.prepare("SELECT count(*) AS count FROM runtime_checks").get() as { count: number }).count).toBe(1);
    live.close();

    const finalRuntime = path.join(fixture.root, "final-runtime");
    await fixture.builder.buildFinalRuntime(finalRuntime);
    expect(await fs.readFile(fixture.buildCount, "utf8")).toBe("3");
    expect(await fs.readFile(path.join(finalRuntime, "app", "generation.txt"), "utf8")).toBe("3");
    const snapshot = path.join(fixture.root, "database.sqlite");
    await createSqliteSnapshot({
      databasePath: fixture.builder.database_path,
      snapshotPath: snapshot,
      signal: new AbortController().signal
    });
    const sealed = new DatabaseSync(snapshot, { readOnly: true });
    expect((sealed.prepare("SELECT count(*) AS count FROM runtime_checks").get() as { count: number }).count).toBe(2);
    sealed.close();
    await expectPreviewClean(fixture.state, fixture.pidLog);
  }, 30_000);
});
