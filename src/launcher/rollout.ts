import { promises as fs } from "node:fs";
import path from "node:path";
import { loadOfficialDataset } from "../benchmark.js";
import {
  BENCHMARK_VERSION,
  CASE_TIMEOUT_MAX_MS,
  CASE_TIMEOUT_WATCHDOG_GRACE_MS,
  NODE_TIMER_MAX_MS,
  type BenchCase
} from "../contracts.js";
import { configuredModel, loadConfig, resolveModel } from "../config.js";
import {
  ATTEMPT_FORMAT,
  clearRolloutAttempt,
  inspectRolloutSlot,
  removeRolloutSlot,
  rolloutCasePaths,
  writeRolloutAttempt
} from "../artifacts/index.js";
import { workerInput } from "../case-inputs.js";
import { getTemplate } from "../rollout/templates/registry.js";
import {
  appendLaunchFailureDiagnostic,
  attemptId,
  caseProgress,
  containerName,
  launchFailure,
  selectCases,
  validateSelection,
  withTemporaryJson,
  type LaunchFailure,
  type RolloutSummary
} from "./common.js";
import { currentDockerUser, type ContainerEngine } from "./docker.js";
import { PoolInterruptedError, runPool } from "./pool.js";

export interface RolloutOverrides {
  concurrency?: number;
  case_timeout_ms?: number;
  model_timeout_ms?: number;
  model_max_attempts?: number;
  max_tool_steps?: number;
  memory_mb?: number;
  pids_limit?: number;
}

function validateOverrides(values: RolloutOverrides): void {
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error(name + " must be a positive safe integer.");
  }
  if (values.case_timeout_ms !== undefined && values.case_timeout_ms > CASE_TIMEOUT_MAX_MS) {
    throw new Error(`case_timeout_ms must not exceed ${CASE_TIMEOUT_MAX_MS} ms.`);
  }
  if (values.model_timeout_ms !== undefined && values.model_timeout_ms > NODE_TIMER_MAX_MS) {
    throw new Error(`model_timeout_ms must not exceed ${NODE_TIMER_MAX_MS} ms.`);
  }
}

export async function launchRollout(options: {
  config_path: string;
  root: string;
  model_key: string;
  case_ids: string[];
  all: boolean;
  force: boolean;
  overrides?: RolloutOverrides;
  engine: ContainerEngine;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  cases?: readonly BenchCase[];
}): Promise<RolloutSummary> {
  const overrides = options.overrides ?? {};
  validateOverrides(overrides);
  validateSelection(options.force, options.all, options.case_ids);
  const cases = options.cases ?? await loadOfficialDataset();
  const selectedCases = selectCases(cases, options.case_ids);
  const root = path.resolve(options.root);
  const summary: RolloutSummary = {
    benchmark_version: BENCHMARK_VERSION,
    model_key: options.model_key,
    selected: { succeeded: [], skipped: [], incomplete: [] },
    failures: []
  };
  let completed = 0;
  const finishCase = (caseId: string, status: "succeeded" | "incomplete" | "skipped"): void => {
    completed += 1;
    caseProgress("rollout", caseId, status, completed, selectedCases.length);
  };

  const misses: BenchCase[] = [];
  for (const caseValue of selectedCases) {
    if (options.force) {
      misses.push(caseValue);
      continue;
    }
    const inspection = await inspectRolloutSlot({ root, modelKey: options.model_key, caseId: caseValue.case_id });
    if (inspection.status === "valid" && inspection.manifest.case.template_id === caseValue.template_id) {
      summary.selected.skipped.push(caseValue.case_id);
      finishCase(caseValue.case_id, "skipped");
    }
    else misses.push(caseValue);
  }
  if (misses.length === 0) return summary;

  let configured: {
    model: Parameters<typeof resolveModel>[1];
    bench_image: string;
    concurrency: number;
    config: Awaited<ReturnType<typeof loadConfig>>["config"];
  };
  try {
    const loaded = await loadConfig(options.config_path);
    const modelConfig = configuredModel(loaded.config, options.model_key);
    const model = {
      ...modelConfig,
      ...(overrides.model_timeout_ms === undefined ? {} : { timeout_ms: overrides.model_timeout_ms })
    };
    if (!loaded.config.bench_image) throw new Error("bench_image is required for a rollout cache miss.");
    configured = {
      model,
      bench_image: loaded.config.bench_image,
      concurrency: overrides.concurrency ?? loaded.config.rollout.concurrency,
      config: loaded.config
    };
  } catch (error) {
    summary.selected.incomplete.push(...misses.map((value) => value.case_id));
    for (const caseValue of misses) finishCase(caseValue.case_id, "incomplete");
    summary.failures.push(launchFailure({ fallback_stage: "setup", reason: error }));
    return summary;
  }


  let setup: {
    model: ReturnType<typeof resolveModel>;
    bench_image: string;
    concurrency: number;
    config: Awaited<ReturnType<typeof loadConfig>>["config"];
    worker_environment: Record<string, string>;
  };
  try {
    const model = resolveModel(options.model_key, configured.model, options.env);
    const workerEnvironment: Record<string, string> = {
      CODE_ARENA_MODEL_CREDENTIAL: model.credential,
      CODE_ARENA_NPM_REGISTRY: configured.config.rollout.npm_registry,
      TAVILY_BASE_URL: configured.config.tool_endpoints.web_search,
      CODE_ARENA_BENCH_IMAGE_BASE_URL: configured.config.tool_endpoints.generate_image,
      CODE_ARENA_BENCH_IMAGE_MODEL: configured.config.tool_endpoints.generate_image_model
    };
    const environment = options.env ?? process.env;
    for (const name of ["TAVILY_API_KEY", "CODE_ARENA_BENCH_IMAGE_API_KEY"]) {
      const value = environment[name]?.trim();
      if (value) workerEnvironment[name] = value;
    }
    setup = {
      model,
      bench_image: await options.engine.resolveImage(configured.bench_image),
      concurrency: configured.concurrency,
      config: configured.config,
      worker_environment: workerEnvironment
    };
  } catch (error) {
    summary.selected.incomplete.push(...misses.map((value) => value.case_id));
    for (const caseValue of misses) finishCase(caseValue.case_id, "incomplete");
    summary.failures.push(launchFailure({ fallback_stage: "setup", reason: error }));
    return summary;
  }

  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if (options.force) {
    process.stderr.write("Removing " + selectedCases.length + " selected rollout slot(s).\n");
    try {
      for (const caseValue of selectedCases) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("Force pre-pass interrupted.");
        await removeRolloutSlot(root, options.model_key, caseValue.case_id);
      }
    } catch (error) {
      summary.selected.incomplete.push(...selectedCases.map((value) => value.case_id));
      for (const caseValue of selectedCases) finishCase(caseValue.case_id, "incomplete");
      summary.failures.push(launchFailure({ fallback_stage: "force", reason: error }));
      return summary;
    }
  }

  const results = await runPool(misses, setup.concurrency, async (caseValue) => {
    if (options.signal?.aborted) throw new PoolInterruptedError(options.signal.reason);
    caseProgress("rollout", caseValue.case_id, "started", completed, selectedCases.length);
    const attempt = attemptId();
    const paths = rolloutCasePaths(root, options.model_key, caseValue.case_id);
    const maxToolSteps = overrides.max_tool_steps ?? setup.config.rollout.max_tool_steps ??
      getTemplate(caseValue.template_id).default_max_tool_steps;
    const budgets = {
      case_timeout_ms: overrides.case_timeout_ms ?? setup.config.rollout.case_timeout_ms,
      model_max_attempts: overrides.model_max_attempts ?? setup.config.rollout.model_max_attempts,
      max_tool_steps: maxToolSteps,
      memory_mb: overrides.memory_mb ?? setup.config.rollout.memory_mb,
      pids_limit: overrides.pids_limit ?? setup.config.rollout.pids_limit
    };
    let failure: LaunchFailure | undefined;
    let exitCode: number | null = null;
    try {
      await removeRolloutSlot(root, options.model_key, caseValue.case_id);
      await fs.mkdir(paths.case_dir, { recursive: true, mode: 0o700 });
      const input = workerInput({
        attempt_id: attempt,
        case: caseValue,
        model: {
          model_key: setup.model.model_key,
          model_id: setup.model.model_id,
          endpoint: setup.model.endpoint,
          supports_image_input: setup.model.supports_image_input,
          timeout_ms: setup.model.timeout_ms,
          max_tokens: setup.model.max_tokens ?? null,
          reasoning_effort: setup.model.reasoning_effort
        },
        budgets,
        bench_image: setup.bench_image
      });
      const result = await withTemporaryJson("code-arena-worker-input", input, (inputPath) => options.engine.run({
        name: containerName("worker", options.model_key, caseValue.case_id, attempt),
        image: setup.bench_image,
        platform: "linux/amd64",
        user: currentDockerUser(),
        argv: ["worker-case", "--input", "/input/case.json", "--output", "/output/" + caseValue.case_id],
        mounts: [
          { host_path: inputPath, container_path: "/input/case.json", readonly: true },
          { host_path: paths.case_dir, container_path: "/output/" + caseValue.case_id }
        ],
        env: setup.worker_environment,
        memory_mb: budgets.memory_mb,
        pids_limit: budgets.pids_limit
      }, budgets.case_timeout_ms + CASE_TIMEOUT_WATCHDOG_GRACE_MS, options.signal));
      exitCode = result.exit_code;
      if (result.exit_code !== 0) {
        failure = launchFailure({
          case_id: caseValue.case_id, fallback_stage: "worker", output: result.stderr || result.stdout,
          exit_code: result.exit_code, environment: setup.worker_environment
        });
      }
    } catch (error) {
      failure = launchFailure({
        case_id: caseValue.case_id, fallback_stage: "launch", reason: error, exit_code: exitCode,
        environment: setup.worker_environment
      });
    }

    const inspection = await inspectRolloutSlot({ root, modelKey: options.model_key, caseId: caseValue.case_id });
    if (inspection.status === "valid") {
      try {
        await clearRolloutAttempt(root, options.model_key, caseValue.case_id);
      } catch (error) {
        const warning = launchFailure({
          case_id: caseValue.case_id, fallback_stage: "cleanup", reason: error,
          environment: setup.worker_environment
        });
        process.stderr.write("Rollout committed but attempt sidecar cleanup failed for " + caseValue.case_id + ": " + warning.reason + "\n");
      }
      if (failure) process.stderr.write("Rollout committed before cleanup failure for " + caseValue.case_id + ": " + failure.reason + "\n");
      finishCase(caseValue.case_id, "succeeded");
      return { kind: "succeeded" as const, case_id: caseValue.case_id };
    }

    failure ??= launchFailure({
      case_id: caseValue.case_id, fallback_stage: "commit", reason: inspection.reason,
      exit_code: exitCode, environment: setup.worker_environment
    });
    try { await removeRolloutSlot(root, options.model_key, caseValue.case_id); }
    catch (error) {
      failure = appendLaunchFailureDiagnostic(failure, "Cleanup failed:", error, setup.worker_environment);
    }
    try {
      await writeRolloutAttempt(root, options.model_key, {
        format: ATTEMPT_FORMAT, case_id: caseValue.case_id, attempt_id: attempt,
        stage: failure.stage, reason: failure.reason, exit_code: failure.exit_code
      });
    } catch (error) {
      failure = appendLaunchFailureDiagnostic(
        failure, "Attempt sidecar write failed:", error, setup.worker_environment
      );
    }
    finishCase(caseValue.case_id, "incomplete");
    return { kind: "incomplete" as const, case_id: caseValue.case_id, failure };
  }, options.signal);

  for (const [index, result] of results.entries()) {
    const caseId = misses[index]!.case_id;
    if (result.status === "rejected") {
      summary.selected.incomplete.push(caseId);
      finishCase(caseId, "incomplete");
      summary.failures.push(launchFailure({
        case_id: caseId,
        fallback_stage: result.reason instanceof PoolInterruptedError ? "interrupted" : "prepare",
        reason: result.reason
      }));
    } else {
      summary.selected[result.value.kind].push(result.value.case_id);
      if ("failure" in result.value && result.value.failure) summary.failures.push(result.value.failure);
    }
  }
  return summary;
}
