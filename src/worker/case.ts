import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BENCHMARK_VERSION, ROLLOUT_MANIFEST_FORMAT } from "../contracts.js";
import { workerInputSchema, type WorkerCaseInput } from "../case-inputs.js";
import { commitRolloutManifest, copyDirectory, copySourceDirectory, createSqliteSnapshot, type RolloutManifest } from "../artifacts/index.js";
import { runAgent } from "../rollout/agent/loop.js";
import { DirectModelClient } from "../rollout/model/client.js";
import { initializeStarter } from "../rollout/templates/initialize.js";
import { getTemplate } from "../rollout/templates/registry.js";
import { ToolDispatcher } from "../rollout/tools/dispatcher.js";
import { WorkspaceBuilder } from "./build.js";

export type WorkerStage = "input" | "starter" | "agent" | "build" | "snapshot" | "artifacts" | "commit";
export class WorkerCaseError extends Error {
  constructor(readonly stage: WorkerStage, cause: unknown) {
    super(cause instanceof Error ? cause.message : "Worker case failed.", { cause });
    this.name = "WorkerCaseError";
  }
}

function assertCaseActive(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new Error("Worker case timed out.");
}

async function readInput(filePath: string): Promise<WorkerCaseInput> {
  try {
    const input = workerInputSchema.parse(JSON.parse(await fs.readFile(filePath, "utf8")));
    return input;
  }
  catch (error) { throw new WorkerCaseError("input", error); }
}

function toolEnvironment(credential: string): Record<string, string> {
  const output: Record<string, string> = { CODE_ARENA_MODEL_CREDENTIAL: credential };
  for (const name of [
    "TAVILY_BASE_URL", "TAVILY_API_KEY", "CODE_ARENA_BENCH_IMAGE_BASE_URL", "CODE_ARENA_BENCH_IMAGE_MODEL",
    "CODE_ARENA_BENCH_IMAGE_API_KEY"
  ]) {
    const value = process.env[name]?.trim();
    if (value) output[name] = value;
  }
  return output;
}

function toolCredentials(credential: string): string[] {
  return [credential, process.env.TAVILY_API_KEY, process.env.CODE_ARENA_BENCH_IMAGE_API_KEY]
    .filter((value): value is string => Boolean(value?.trim()));
}

export async function runWorkerCase(options: {
  input_path: string; output_dir: string; credential?: string;
}): Promise<RolloutManifest> {
  const input = await readInput(options.input_path);
  const credential = options.credential ?? process.env.CODE_ARENA_MODEL_CREDENTIAL;
  if (!credential) throw new WorkerCaseError("input", new Error("Model credential is not available."));
  const outputDir = path.resolve(options.output_dir);
  if (path.basename(outputDir) !== input.case.case_id) throw new WorkerCaseError("input", new Error("Output slot does not match case_id."));
  await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
  if ((await fs.readdir(outputDir)).length > 0) throw new WorkerCaseError("input", new Error("Output slot is not empty."));

  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-worker-" + input.case.case_id + "-"));
  const workspace = path.join(temporary, "workspace");
  const state = path.join(temporary, "state");
  const builtRuntime = path.join(temporary, "runtime");
  const controller = new AbortController();
  const caseDeadlineAt = Date.now() + input.budgets.case_timeout_ms;
  const timeout = setTimeout(() => controller.abort(new Error("Worker case timed out.")), input.budgets.case_timeout_ms);
  timeout.unref();
  let stage: WorkerStage = "starter";
  try {
    const template = getTemplate(input.case.template_id);
    await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
    await fs.mkdir(state, { recursive: true, mode: 0o700 });
    await initializeStarter(template, workspace);
    const builder = new WorkspaceBuilder(
      input.case.template_id, workspace, state, controller.signal,
      input.budgets.case_timeout_ms, caseDeadlineAt
    );

    stage = "agent";
    await builder.prepareDependencies();
    const model = new DirectModelClient({
      model_key: input.model.model_key,
      model_id: input.model.model_id,
      endpoint: input.model.endpoint,
      credential,
      supports_image_input: input.model.supports_image_input,
      timeout_ms: input.model.timeout_ms,
      ...(input.model.max_tokens === null ? {} : { max_tokens: input.model.max_tokens }),
      reasoning_effort: input.model.reasoning_effort
    }, input.budgets.model_max_attempts);
    const dispatcher = new ToolDispatcher(
      workspace, template, builder, controller.signal,
      toolEnvironment(credential),
      { case_deadline_at: caseDeadlineAt }
    );
    const usage = await runAgent({
      query: input.case.query, prd: input.case.prd, template,
      max_tool_steps: input.budgets.max_tool_steps, supports_image_input: input.model.supports_image_input,
      model, dispatcher, signal: controller.signal
    });

    stage = "build";
    const built = await builder.buildFinalRuntime(builtRuntime);
    stage = "artifacts";
    assertCaseActive(controller.signal);
    await copySourceDirectory(workspace, path.join(outputDir, "source"), controller.signal);
    assertCaseActive(controller.signal);
    await copyDirectory(built.root, path.join(outputDir, "runtime"), controller.signal);
    assertCaseActive(controller.signal);
    stage = "snapshot";
    if (input.case.template_id === "nextjs-sqlite") {
      if (!built.database_path) throw new Error("SQLite runtime has no working database.");
      await createSqliteSnapshot({
        databasePath: built.database_path,
        snapshotPath: path.join(outputDir, "database.sqlite"),
        signal: controller.signal
      });
    }

    stage = "commit";
    assertCaseActive(controller.signal);
    const manifest: RolloutManifest = {
      format: ROLLOUT_MANIFEST_FORMAT,
      benchmark_version: BENCHMARK_VERSION,
      model_key: input.model.model_key,
      attempt_id: input.attempt_id,
      case: { case_id: input.case.case_id, template_id: input.case.template_id },
      model: {
        model_id: input.model.model_id,
        endpoint: input.model.endpoint,
        parameters: {
          reasoning_effort: input.model.reasoning_effort,
          max_tokens: input.model.max_tokens,
          supports_image_input: input.model.supports_image_input
        }
      },
      budgets: {
        case_timeout_ms: input.budgets.case_timeout_ms,
        model_timeout_ms: input.model.timeout_ms,
        model_max_attempts: input.budgets.model_max_attempts,
        max_tool_steps: input.budgets.max_tool_steps,
        memory_mb: input.budgets.memory_mb,
        pids_limit: input.budgets.pids_limit
      },
      usage,
      bench_image: input.bench_image
    };
    return await commitRolloutManifest(outputDir, manifest, toolCredentials(credential), controller.signal);
  } catch (error) {
    throw error instanceof WorkerCaseError ? error : new WorkerCaseError(stage, error);
  } finally {
    clearTimeout(timeout);
    controller.abort(new Error("Worker case finished."));
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}
