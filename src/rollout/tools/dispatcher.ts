import type { ToolName } from "../../contracts.js";
import type { CommandResult } from "../runtime/command.js";
import { boundedRedactedText, redactSecrets, type EnvironmentMap } from "../security/redaction.js";
import type { TemplateDefinition } from "../templates/registry.js";
import { validateToolArgs } from "./definitions.js";
import { executeExternal } from "./external.js";
import { Workspace, type GrepMatch, type WorkspaceImageAttachment } from "./workspace.js";

const MAX_GREP_TEXT_CODE_POINTS = 50_000;
const INSTALL_PACKAGE_TIMEOUT_MS = 180_000;
const INSTALL_PACKAGE_TIMEOUT_MESSAGE = "Package installation exceeded its tool deadline.";
const MAX_EXECUTABLE_OUTPUT_CODE_POINTS = 10_000;
const EXECUTABLE_TRUNCATION_MARKER = "[TRUNCATED]\n";

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function boundSearchResult(value: unknown, name: "web_search" | "fetch_media"): unknown {
  const limit = 50_000;
  const length = (result: unknown) => codePointLength(JSON.stringify({ ok: true, result }));
  if (length(value) <= limit) return value;
  const key = name === "web_search" ? "results" : "images";
  const body = name === "web_search" ? "content" : "description";
  const input = value as { truncated: boolean } & Record<string, unknown>;
  const entries = input[key] as Record<string, string>[];
  const prefix: Record<string, string>[] = [];
  const result = { ...input, [key]: prefix, truncated: false };
  if (length(result) > limit) throw new Error("Search result metadata exceeds the tool response limit.");
  for (const entry of entries) {
    prefix.push(entry);
    if (length(result) <= limit) continue;
    prefix.pop();
    if (typeof entry[body] === "string") {
      const points = Array.from(entry[body]);
      const shortened = { ...entry, [body]: "" };
      prefix.push(shortened);
      if (length(result) > limit) prefix.pop();
      else {
        let low = 0;
        let high = points.length;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          shortened[body] = points.slice(0, middle).join("");
          if (length(result) <= limit) low = middle;
          else high = middle - 1;
        }
        shortened[body] = points.slice(0, low).join("");
      }
    }
    break;
  }
  result.truncated = true;
  return result;
}

function boundedCodePointTail(value: string, limit: number, marker: string): string {
  const points = Array.from(value);
  if (points.length <= limit) return value;
  const markerLength = codePointLength(marker);
  return marker + points.slice(points.length - (limit - markerLength)).join("");
}

function boundGrepContent(
  result: { matches: GrepMatch[]; truncated: boolean }
): { matches: GrepMatch[]; truncated: boolean } {
  let remaining = MAX_GREP_TEXT_CODE_POINTS;
  let truncated = result.truncated;
  const matches: GrepMatch[] = [];
  for (const match of result.matches) {
    const matchLength = codePointLength(match.path) + codePointLength(match.text);
    if (matchLength > remaining) {
      truncated = true;
      break;
    }
    remaining -= matchLength;
    const bounded: GrepMatch = { ...match, before: [], after: [] };
    let contextTruncated = false;
    for (const side of ["before", "after"] as const) {
      for (const line of match[side]) {
        const length = codePointLength(line.text);
        if (length > remaining) {
          truncated = true;
          contextTruncated = true;
          break;
        }
        remaining -= length;
        bounded[side].push(line);
      }
      if (contextTruncated) break;
    }
    matches.push(bounded);
    if (contextTruncated) break;
  }
  return { matches, truncated };
}

export interface ToolExecution { content: string; image?: WorkspaceImageAttachment }
export type BuildStage =
  | "dependency_install"
  | "production_build"
  | "runtime_package"
  | "process_start"
  | "root_readiness"
  | "cleanup";
export type BuildProjectResult =
  | { status: "success"; stdout: string; stderr: string }
  | { status: "error"; message: string; stdout: string; stderr: string };
export type BuildAndStartResult =
  | { status: "success" }
  | { status: "error"; message: string; stage: BuildStage; logTail: string };
export interface ToolTimingOptions {
  case_deadline_at?: number;
  install_package_timeout_ms?: number;
}
export interface ToolRuntime {
  installPackages(packages: string[], deadlineAt: number): Promise<CommandResult>;
  validate(): Promise<BuildProjectResult>;
  buildAndStart(): Promise<BuildAndStartResult>;
  bash(command: string, workdir: string | undefined, timeoutMs: number): Promise<CommandResult>;
}

export class ToolDispatcher {
  private readonly workspace: Workspace;

  constructor(
    workspaceRoot: string,
    private readonly template: TemplateDefinition,
    private readonly runtime: ToolRuntime,
    private readonly signal: AbortSignal,
    private readonly env: EnvironmentMap = process.env,
    private readonly timing: ToolTimingOptions = {}
  ) {
    this.workspace = new Workspace(workspaceRoot);
  }

  async execute(incomingName: string, rawArgs: unknown): Promise<ToolExecution> {
    let result: unknown;
    let image: WorkspaceImageAttachment | undefined;
    let ok = false;
    let installWindow: { deadlineAt: number; caseBound: boolean } | undefined;
    try {
      if (this.signal.aborted) throw this.signal.reason ?? new Error("Run cancelled.");
      if (!this.template.tools.includes(incomingName as ToolName)) throw new Error("Tool " + incomingName + " is not authorized.");
      const name = incomingName as ToolName;
      if (name === "install_npm_packages") {
        const toolDeadline = Date.now() + (this.timing.install_package_timeout_ms ?? INSTALL_PACKAGE_TIMEOUT_MS);
        const caseDeadline = this.timing.case_deadline_at ?? Number.POSITIVE_INFINITY;
        installWindow = {
          deadlineAt: Math.min(toolDeadline, caseDeadline),
          caseBound: caseDeadline <= toolDeadline
        };
        this.assertInstallWindow(installWindow);
      }
      const args = validateToolArgs(name, rawArgs);
      if (name === "read_file") {
        const read = await this.workspace.readFile(
          args.path as string,
          args.offset as number | undefined,
          args.limit as number | undefined
        );
        result = read.result;
        image = read.image;
      } else if (name === "install_npm_packages") {
        result = await this.runtime.installPackages(args.packages as string[], installWindow!.deadlineAt);
      } else {
        result = await this.dispatch(name, args);
      }
      if (name === "bash" || name === "build_project" || name === "build_and_start") {
        result = this.boundExecutableResult(name, result);
        ok = (result as { status: string }).status === "success";
      } else {
        result = name === "grep_files"
          ? boundGrepContent(redactSecrets(result, this.env) as { matches: GrepMatch[]; truncated: boolean })
          : redactSecrets(result, this.env);
        if (name === "web_search" || name === "fetch_media") result = boundSearchResult(result, name);
        ok = true;
      }
      if (this.signal.aborted) throw this.signal.reason ?? new Error("Run cancelled.");
    } catch (error) {
      if (this.signal.aborted) throw this.signal.reason ?? error;
      if (installWindow && Date.now() >= installWindow.deadlineAt) {
        if (installWindow.caseBound) throw new Error("Case deadline reached during package installation.");
        error = new Error(INSTALL_PACKAGE_TIMEOUT_MESSAGE);
      }
      image = undefined;
      result = { error: boundedRedactedText(error instanceof Error ? error.message : "Tool failed.", this.env, 4_000) };
    }
    let content = JSON.stringify({ ok, result });
    if (installWindow && this.signal.aborted) throw this.signal.reason ?? new Error("Run cancelled.");
    if (installWindow && Date.now() >= installWindow.deadlineAt) {
      if (installWindow.caseBound) throw new Error("Case deadline reached during package installation.");
      ok = false;
      image = undefined;
      content = JSON.stringify({ ok, result: { error: INSTALL_PACKAGE_TIMEOUT_MESSAGE } });
      if (this.signal.aborted) throw this.signal.reason ?? new Error("Run cancelled.");
    }
    return { content, ...(image ? { image } : {}) };
  }

  private assertInstallWindow(window: { deadlineAt: number; caseBound: boolean }): void {
    if (this.signal.aborted) throw this.signal.reason ?? new Error("Run cancelled.");
    if (Date.now() < window.deadlineAt) return;
    if (window.caseBound) throw new Error("Case deadline reached during package installation.");
    throw new Error(INSTALL_PACKAGE_TIMEOUT_MESSAGE);
  }

  private boundExecutableText(value: string): string {
    return boundedCodePointTail(
      redactSecrets(value, this.env),
      MAX_EXECUTABLE_OUTPUT_CODE_POINTS,
      EXECUTABLE_TRUNCATION_MARKER
    );
  }

  private boundExecutableResult(
    name: "bash" | "build_project" | "build_and_start",
    result: unknown
  ): unknown {
    if (name === "bash") {
      const command = result as CommandResult;
      return {
        ...command,
        stdout: this.boundExecutableText(command.stdout),
        stderr: this.boundExecutableText(command.stderr)
      };
    }
    if (name === "build_project") {
      const build = result as BuildProjectResult;
      return {
        ...build,
        ...(build.status === "error" ? { message: this.boundExecutableText(build.message) } : {}),
        stdout: this.boundExecutableText(build.stdout),
        stderr: this.boundExecutableText(build.stderr)
      };
    }
    const started = result as BuildAndStartResult;
    return started.status === "success" ? started : {
      ...started,
      message: this.boundExecutableText(started.message),
      logTail: this.boundExecutableText(started.logTail)
    };
  }

  private async dispatch(
    name: Exclude<ToolName, "read_file" | "install_npm_packages">,
    args: Record<string, unknown>
  ): Promise<unknown> {
    if (this.signal.aborted) throw this.signal.reason ?? new Error("Run cancelled.");
    switch (name) {
      case "create_file": {
        return this.workspace.writeText(args.path as string, args.content as string);
      }
      case "edit_file": {
        return this.workspace.editText(
          args.path as string,
          args.context as string,
          args.replacement as string
        );
      }
      case "delete_file": return this.workspace.deleteFile(args.path as string);
      case "list_files": {
        const paths = await this.workspace.list(args.path as string | undefined);
        return { paths: paths.slice(0, 100), truncated: paths.length > 100 };
      }
      case "glob_files": return this.workspace.glob(args.pattern as string, args.path as string | undefined);
      case "grep_files": {
        return this.workspace.grep(args.pattern as string, {
          path: args.path as string | undefined,
          glob: args.glob as string | undefined,
          ignoreCase: args.ignore_case as boolean | undefined,
          context: Number(args.context ?? 0)
        });
      }
      case "build_project": return this.runtime.validate();
      case "bash": return this.runtime.bash(args.command as string, args.workdir as string | undefined, Number(args.timeout_ms ?? 120_000));
      case "build_and_start": return this.runtime.buildAndStart();
      case "web_search":
      case "web_fetch":
      case "fetch_media":
      case "generate_image": return executeExternal(name, args, this.workspace, this.template.id, this.signal, this.env);
    }
  }
}
