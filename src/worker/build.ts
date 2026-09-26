import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { TemplateId } from "../contracts.js";
import { runCommand, commandEnvironment, type CommandResult } from "../rollout/runtime/command.js";
import { validateToolArgs } from "../rollout/tools/definitions.js";
import type {
  BuildAndStartResult,
  BuildProjectResult,
  BuildStage,
  ToolRuntime
} from "../rollout/tools/dispatcher.js";
import { Workspace } from "../rollout/tools/workspace.js";
import { boundedRedactedPrefixText, redactSecrets } from "../rollout/security/redaction.js";
import { writeJsonAtomic } from "../rollout/utils/atomic.js";
import { isolatedAppEnvironment, startManagedProcess, waitForHttpReady } from "../runtime/process.js";
import { templateRuntimeContract } from "../runtime/template-contract.js";

const STATIC_SERVER = [
  "import { createReadStream } from 'node:fs';",
  "import { stat } from 'node:fs/promises';",
  "import http from 'node:http';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');",
  "const types = {'.avif':'image/avif','.css':'text/css; charset=utf-8','.gif':'image/gif','.html':'text/html; charset=utf-8','.ico':'image/x-icon','.jpeg':'image/jpeg','.jpg':'image/jpeg','.js':'text/javascript; charset=utf-8','.json':'application/json','.map':'application/json','.mjs':'text/javascript; charset=utf-8','.mp4':'video/mp4','.png':'image/png','.svg':'image/svg+xml','.txt':'text/plain; charset=utf-8','.wasm':'application/wasm','.webm':'video/webm','.webp':'image/webp','.woff':'font/woff','.woff2':'font/woff2','.xml':'application/xml'};",
  "const server = http.createServer(async (request, response) => {",
  " try {",
  "  const url = new URL(request.url ?? '/', 'http://127.0.0.1');",
  "  let relative = decodeURIComponent(url.pathname).replace(/^\\/+/, '');",
  "  if (!relative || relative.endsWith('/')) relative += 'index.html';",
  "  let file = path.resolve(root, relative);",
  "  if (file !== root && !file.startsWith(root + path.sep)) throw new Error('invalid path');",
  "  let info = await stat(file).catch(() => null);",
  "  if (!info?.isFile() && !path.extname(relative)) { file = path.join(root, 'index.html'); info = await stat(file).catch(() => null); }",
  "  if (!info?.isFile()) { response.writeHead(404).end('not found'); return; }",
  "  response.writeHead(200, {'content-type': types[path.extname(file).toLowerCase()] ?? 'application/octet-stream'});",
  "  createReadStream(file).pipe(response);",
  " } catch { response.writeHead(400).end('bad request'); }",
  "});",
  "server.listen(Number(process.env.PORT ?? '3000'), process.env.HOST ?? '127.0.0.1');",
  ""
].join("\n");

const NEXT_SERVER = [
  "'use strict';",
  "const { readFileSync } = require('node:fs');",
  "const path = require('node:path');",
  "const root = path.resolve(__dirname, '..');",
  "process.chdir(root); process.env.NODE_ENV = 'production';",
  "const required = JSON.parse(readFileSync(path.join(root, '.next', 'required-server-files.json'), 'utf8'));",
  "const config = required.config;",
  "if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('invalid Next config');",
  "config.outputFileTracingRoot = root;",
  "if (config.turbopack && typeof config.turbopack === 'object') config.turbopack.root = root;",
  "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(config);",
  "require('next');",
  "const { startServer } = require('next/dist/server/lib/start-server');",
  "startServer({dir:root,isDev:false,config,hostname:process.env.HOSTNAME||process.env.HOST||'0.0.0.0',port:Number.parseInt(process.env.PORT??'3000',10),allowRetry:false})",
  " .catch((error) => { console.error(error); process.exit(1); });",
  ""
].join("\n");

export interface BuiltRuntime { root: string; database_path?: string }

const OFFICIAL_NPM_REGISTRY = "https://registry.npmjs.org";

function buildFailureMessage(stage: BuildStage, summary: string, log: string): string {
  const prefix = boundedRedactedPrefixText(`[${stage}] ${summary}`, process.env, 8_000);
  const safeLog = redactSecrets(log, process.env);
  if (!safeLog) return prefix;
  const remaining = 8_000 - prefix.length - 1;
  if (remaining <= 0) return prefix;
  if (safeLog.length <= remaining) return `${prefix}\n${safeLog}`;
  const marker = "[TRUNCATED]\n";
  const tailLength = remaining - marker.length;
  if (tailLength <= 0) return prefix;
  let start = safeLog.length - tailLength;
  if (safeLog.charCodeAt(start) >= 0xdc00 && safeLog.charCodeAt(start) <= 0xdfff) start += 1;
  return `${prefix}\n${marker}${safeLog.slice(start)}`;
}

class BuildFailure extends Error {
  constructor(
    readonly stage: BuildStage,
    readonly summary: string,
    readonly logTail = "",
    readonly stdout = "",
    readonly stderr = "",
    cause?: unknown
  ) {
    super(buildFailureMessage(stage, summary, logTail), { cause });
    this.name = "BuildFailure";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown build failure.";
}

function commandLog(result: { stdout: string; stderr: string }): string {
  const chunks: string[] = [];
  if (result.stdout) chunks.push(`[stdout]\n${result.stdout}`);
  if (result.stderr) chunks.push(`[stderr]\n${result.stderr}`);
  return chunks.join("\n");
}

function commandFailure(stage: BuildStage, label: string, result: CommandResult): BuildFailure {
  const summary = result.status === "timeout"
    ? `${label} timed out.`
    : result.status === "cancelled"
      ? `${label} was cancelled.`
      : `${label} failed.`;
  return new BuildFailure(stage, summary, commandLog(result), result.stdout, result.stderr);
}

function stageFailure(stage: BuildStage, error: unknown, summary?: string): BuildFailure {
  if (error instanceof BuildFailure) return error;
  const detail = errorMessage(error);
  return new BuildFailure(stage, summary ?? detail, detail, "", "", error);
}

function appendCleanupFailure(primary: BuildFailure, error: unknown): BuildFailure {
  return new BuildFailure(
    primary.stage,
    `${primary.summary}\nCleanup failed: ${errorMessage(error)}`,
    primary.logTail,
    primary.stdout,
    primary.stderr,
    primary
  );
}

async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (!port) throw new Error("Could not allocate an app health-check port.");
  return port;
}

async function copyIfPresent(source: string, destination: string): Promise<void> {
  if (await fs.stat(source).catch(() => null)) await fs.cp(source, destination, { recursive: true, dereference: true, force: true });
}

export async function preparePortableNextStandalone(appRoot: string): Promise<void> {
  const requiredPath = path.join(appRoot, ".next", "required-server-files.json");
  const required = JSON.parse(await fs.readFile(requiredPath, "utf8")) as Record<string, unknown>;
  const config = required.config as Record<string, unknown> | undefined;
  if (!config || Array.isArray(config)) throw new Error("Next standalone metadata has no config.");
  config.outputFileTracingRoot = ".";
  if (config.turbopack && typeof config.turbopack === "object" && !Array.isArray(config.turbopack)) {
    (config.turbopack as Record<string, unknown>).root = ".";
  }
  required.appDir = ".";
  await writeJsonAtomic(requiredPath, required);
  await fs.rm(path.join(appRoot, "server.js"), { force: true });
  await fs.mkdir(path.join(appRoot, ".code-arena"), { recursive: true });
  await fs.writeFile(path.join(appRoot, ".code-arena", "serve-next.cjs"), NEXT_SERVER);
}

export class WorkspaceBuilder implements ToolRuntime {
  private dependenciesReady = false;
  readonly database_path: string;

  constructor(
    readonly template_id: TemplateId,
    readonly workspace: string,
    readonly state_root: string,
    private readonly signal: AbortSignal,
    private readonly command_timeout_ms = 600_000,
    private readonly case_deadline_at?: number
  ) {
    this.database_path = path.join(state_root, "database.sqlite");
  }

  private async environment(): Promise<Record<string, string>> {
    return commandEnvironment(this.workspace, {
      npm_config_registry: process.env.CODE_ARENA_NPM_REGISTRY ?? OFFICIAL_NPM_REGISTRY,
      ...(this.template_id === "nextjs-sqlite" ? { DATABASE_PATH: this.database_path } : {})
    });
  }

  private checked(result: CommandResult, label: string): CommandResult {
    if (result.status !== "success") {
      throw new Error(
        `${label} failed (${result.status}, exit_code=${result.exit_code ?? "null"}, signal=${result.signal ?? "null"}): ` +
        (result.stderr || result.stdout || "no process output")
      );
    }
    return result;
  }

  private async command(command: string, args: readonly string[]): Promise<CommandResult> {
    const result = await runCommand({
      command, args, workspace: this.workspace, env: await this.environment(),
      timeout_ms: this.command_timeout_ms, deadline_at: this.case_deadline_at, signal: this.signal
    });
    if (this.signal.aborted) throw this.signal.reason ?? new Error("Command cancelled.");
    return result;
  }

  async prepareDependencies(): Promise<void> {
    if (this.template_id === "vanilla" || this.dependenciesReady) return;
    const locked = await fs.stat(path.join(this.workspace, "package-lock.json")).catch(() => null);
    if (!locked?.isFile()) {
      throw new BuildFailure("dependency_install", "Starter package-lock.json is missing.");
    }
    const result = await this.command(
      "npm",
      ["ci", "--ignore-scripts"]
    );
    if (result.status !== "success") throw commandFailure("dependency_install", "Dependency install", result);
    this.dependenciesReady = true;
  }

  async installPackages(packages: string[], deadlineAt: number): Promise<CommandResult> {
    if (this.template_id === "vanilla") throw new Error("The vanilla template does not support packages.");
    try {
      validateToolArgs("install_npm_packages", { packages });
    } catch {
      throw new Error("Unsupported package specifier.");
    }
    const result = await runCommand({
      command: "npm",
      args: ["install", "--save", ...packages],
      workspace: this.workspace,
      env: await this.environment(),
      timeout_ms: this.command_timeout_ms,
      deadline_at: deadlineAt,
      signal: this.signal
    });
    if (this.signal.aborted) throw this.signal.reason ?? new Error("Package install cancelled.");
    return this.checked(result, "Package install");
  }

  async bash(command: string, workdir: string | undefined, timeoutMs: number): Promise<CommandResult> {
    await this.prepareDependencies();
    const result = await runCommand({
      command: "/bin/bash", args: ["-lc", command], workspace: this.workspace, workdir,
      env: await this.environment(), timeout_ms: Math.min(timeoutMs, this.command_timeout_ms),
      deadline_at: this.case_deadline_at, signal: this.signal
    });
    if (this.signal.aborted) {
      throw this.signal.reason ?? new Error("Shell command cancelled.");
    }
    return result;
  }

  async validate(): Promise<BuildProjectResult> {
    if (this.template_id === "vanilla") {
      const index = await fs.stat(path.join(this.workspace, "index.html")).catch(() => null);
      return index?.isFile()
        ? { status: "success", stdout: "", stderr: "" }
        : { status: "error", message: "index.html is missing.", stdout: "", stderr: "" };
    }
    try {
      await this.prepareDependencies();
      const result = await this.command("npm", ["run", "build"]);
      if (result.status === "success") {
        return { status: "success", stdout: result.stdout, stderr: result.stderr };
      }
      const failure = commandFailure("production_build", "Production build", result);
      return {
        status: "error",
        message: failure.summary,
        stdout: failure.stdout,
        stderr: failure.stderr
      };
    } catch (error) {
      if (this.signal.aborted) throw this.signal.reason ?? error;
      const failure = stageFailure("production_build", error);
      return {
        status: "error",
        message: failure.summary,
        stdout: failure.stdout,
        stderr: failure.stderr || failure.logTail
      };
    }
  }

  private async healthCheck(runtimeRoot: string): Promise<void> {
    let app: ReturnType<typeof startManagedProcess> | undefined;
    let port = 0;
    let primary: BuildFailure | undefined;
    try {
      const contract = templateRuntimeContract(this.template_id);
      port = await unusedPort();
      const additions: Record<string, string> = {
        HOST: "127.0.0.1", HOSTNAME: "127.0.0.1", PORT: String(port),
        ...(contract.sqlite ? { DATABASE_PATH: this.database_path } : {})
      };
      app = startManagedProcess({
        argv: contract.argv,
        cwd: path.join(runtimeRoot, contract.working_directory),
        env: await isolatedAppEnvironment(this.state_root, additions),
        redaction_env: process.env,
        signal: this.signal
      });
      if (app.pid === 0) {
        await app.stop();
        const output = app.output();
        throw new BuildFailure(
          "process_start",
          "Application process failed to start.",
          commandLog(output)
        );
      }
    } catch (error) {
      if (this.signal.aborted) primary = stageFailure("process_start", this.signal.reason ?? error);
      else primary = stageFailure("process_start", error, "Application process failed to start.");
    }

    if (!primary && app) {
      try {
        await waitForHttpReady({
          url: "http://127.0.0.1:" + port + "/",
          timeout_ms: Math.min(30_000, this.command_timeout_ms),
          process: app,
          signal: this.signal
        });
      } catch (error) {
        primary = stageFailure("root_readiness", error, "Root path readiness check failed.");
      }
    }

    let cleanupError: unknown;
    if (app) {
      try {
        await app.stop();
      } catch (error) {
        cleanupError = error;
      }
    }
    if (this.signal.aborted) throw this.signal.reason ?? new Error("Runtime validation cancelled.");
    if (primary && app) {
      const output = commandLog(app.output()).trim();
      if (output && !primary.logTail.includes(output)) {
        primary = new BuildFailure(primary.stage, primary.summary, `${primary.logTail}\n${output}`);
      }
    }
    if (primary) throw cleanupError ? appendCleanupFailure(primary, cleanupError) : primary;
    if (cleanupError) {
      throw new BuildFailure(
        "cleanup",
        "Runtime process cleanup failed.",
        errorMessage(cleanupError),
        "",
        "",
        cleanupError
      );
    }
  }

  private async buildRuntime(destination: string, cleanBuildOutputs: boolean): Promise<BuiltRuntime> {
    const appRoot = path.join(destination, "app");
    try {
      await fs.rm(destination, { recursive: true, force: true });
      await fs.mkdir(appRoot, { recursive: true });
    } catch (error) {
      throw stageFailure("runtime_package", error);
    }

    if (this.template_id === "vanilla") {
      const index = await fs.stat(path.join(this.workspace, "index.html")).catch(() => null);
      if (!index?.isFile()) throw new BuildFailure("production_build", "index.html is missing.");
      try {
        for (const entry of await new Workspace(this.workspace).sourceEntries()) {
          const target = path.join(appRoot, ...entry.path.split("/"));
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, entry.data);
        }
        await fs.mkdir(path.join(appRoot, ".code-arena"), { recursive: true });
        await fs.writeFile(path.join(appRoot, ".code-arena", "serve-static.mjs"), STATIC_SERVER);
      } catch (error) {
        throw stageFailure("runtime_package", error);
      }
    } else {
      try {
        await this.prepareDependencies();
      } catch (error) {
        throw stageFailure("dependency_install", error);
      }
      let build: CommandResult;
      try {
        if (cleanBuildOutputs) {
          const output = this.template_id === "react-vite-tailwind" ? "dist" : ".next";
          await fs.rm(path.join(this.workspace, output), { recursive: true, force: true });
        }
        build = await this.command("npm", ["run", "build"]);
      } catch (error) {
        throw stageFailure("production_build", error);
      }
      if (build.status !== "success") throw commandFailure("production_build", "Production build", build);

      try {
        if (this.template_id === "react-vite-tailwind") {
          const dist = path.join(this.workspace, "dist");
          if (!(await fs.stat(dist).catch(() => null))?.isDirectory()) {
            throw new BuildFailure("runtime_package", "React production build did not create a dist directory.");
          }
          await fs.cp(dist, appRoot, { recursive: true, dereference: true });
          await fs.mkdir(path.join(appRoot, ".code-arena"), { recursive: true });
          await fs.writeFile(path.join(appRoot, ".code-arena", "serve-static.mjs"), STATIC_SERVER);
        } else {
          const standalone = path.join(this.workspace, ".next", "standalone");
          if (!(await fs.stat(standalone).catch(() => null))?.isDirectory()) {
            throw new BuildFailure(
              "runtime_package",
              'Next.js runtime package is missing. Restore output: "standalone" in next.config.ts and retry.'
            );
          }
          await fs.cp(standalone, appRoot, { recursive: true, dereference: true });
          await copyIfPresent(path.join(this.workspace, ".next", "static"), path.join(appRoot, ".next", "static"));
          await copyIfPresent(path.join(this.workspace, "public"), path.join(appRoot, "public"));
          await preparePortableNextStandalone(appRoot);
        }
      } catch (error) {
        throw stageFailure("runtime_package", error);
      }
    }
    await this.healthCheck(destination);
    return { root: destination, ...(this.template_id === "nextjs-sqlite" ? { database_path: this.database_path } : {}) };
  }

  async buildFinalRuntime(destination: string): Promise<BuiltRuntime> {
    return this.buildRuntime(destination, true);
  }

  async buildAndStart(): Promise<BuildAndStartResult> {
    let preview: string | undefined;
    let primary: BuildFailure | undefined;
    try {
      await fs.mkdir(this.state_root, { recursive: true, mode: 0o700 });
      preview = await fs.mkdtemp(path.join(this.state_root, "runtime-check-"));
      await this.buildRuntime(preview, false);
    } catch (error) {
      primary = stageFailure("runtime_package", error);
    }

    let cleanupError: unknown;
    if (preview) {
      try {
        await fs.rm(preview, { recursive: true, force: true });
      } catch (error) {
        cleanupError = error;
      }
    }
    if (this.signal.aborted) throw this.signal.reason ?? new Error("Runtime validation cancelled.");
    if (primary && cleanupError) primary = appendCleanupFailure(primary, cleanupError);
    else if (!primary && cleanupError) {
      primary = new BuildFailure(
        "cleanup",
        "Temporary runtime cleanup failed.",
        errorMessage(cleanupError),
        "",
        "",
        cleanupError
      );
    }
    return primary
      ? { status: "error", message: primary.summary, stage: primary.stage, logTail: primary.logTail }
      : { status: "success" };
  }
}
