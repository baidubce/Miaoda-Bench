import { promises as fs } from "node:fs";
import path from "node:path";
import { loadOfficialDataset } from "../benchmark.js";
import {
  BENCHMARK_VERSION,
  CASE_TIMEOUT_MAX_MS,
  CASE_TIMEOUT_WATCHDOG_GRACE_MS,
  aestheticJudgeResultSchema,
  aestheticScore,
  judgePolicyForKey,
  usabilityJudgeResultSchema,
  type BenchCase,
  type JudgePolicy
} from "../contracts.js";
import { configuredJudge, loadConfig, resolveJudge } from "../config.js";
import {
  ATTEMPT_FORMAT,
  clearJudgeAttempt,
  inspectJudgeSlot,
  inspectRolloutSlot,
  judgeCasePaths,
  readRolloutAttempt,
  removeJudgeSlot,
  rolloutCasePaths,
  writeJudgeAttempt,
  type RolloutManifest
} from "../artifacts/index.js";
import { judgeInput } from "../case-inputs.js";
import { loadJudgeMetadata } from "../judge/metadata.js";
import { resolveJudgeEffort } from "../judge/reasoning.js";
import { loadJudgeCatalogModel, type JudgeCatalogModel } from "../judge/model-catalog.js";
import {
  appendLaunchFailureDiagnostic,
  attemptId,
  caseProgress,
  containerName,
  launchFailure,
  selectCases,
  validateSelection,
  withTemporaryJson,
  type JudgeAggregate,
  type AestheticJudgeAggregate,
  type JudgeSummary,
  type LaunchFailure,
  type UsabilityJudgeAggregate
} from "./common.js";
import { currentDockerUser, type ContainerEngine } from "./docker.js";
import { PoolInterruptedError, runPool } from "./pool.js";

export interface JudgeOverrides {
  concurrency?: number;
  case_timeout_ms?: number;
  evaluator_max_output_bytes?: number;
  memory_mb?: number;
  pids_limit?: number;
}

function validateOverrides(values: JudgeOverrides): void {
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error(name + " must be a positive safe integer.");
  }
  if (values.case_timeout_ms !== undefined && values.case_timeout_ms > CASE_TIMEOUT_MAX_MS) {
    throw new Error(`case_timeout_ms must not exceed ${CASE_TIMEOUT_MAX_MS} ms.`);
  }
}

export async function aggregateJudgeResults(
  root: string,
  judgeKey: string,
  modelKey: string,
  cases?: readonly BenchCase[]
): Promise<JudgeAggregate> {
  return (await aggregateJudgeSummary(root, judgeKey, modelKey, cases)).aggregate;
}

async function hasFailedRollout(root: string, modelKey: string, caseId: string): Promise<boolean> {
  if (!await readRolloutAttempt(root, modelKey, caseId)) return false;
  return (await inspectRolloutSlot({ root, modelKey, caseId })).status !== "valid";
}

async function aggregateJudgeSummary(
  root: string,
  judgeKey: string,
  modelKey: string,
  cases?: readonly BenchCase[]
): Promise<Pick<JudgeSummary, "aggregate" | "aggregate_with_rollout_failures">> {
  const policy = judgePolicyForKey(judgeKey);
  const datasetCases = cases ?? await loadOfficialDataset();
  if (policy === "aesthetic") {
    let completed = 0;
    let scoreSum = 0;
    let rolloutFailed = 0;
    for (const caseValue of datasetCases) {
      const inspection = await inspectJudgeSlot({ root, judgeKey, modelKey, caseId: caseValue.case_id });
      if (inspection.status !== "valid" || inspection.manifest.rollout.case.template_id !== caseValue.template_id) {
        if (await hasFailedRollout(root, modelKey, caseValue.case_id)) rolloutFailed += 1;
        continue;
      }
      const result = aestheticJudgeResultSchema.parse(inspection.manifest.result);
      scoreSum += aestheticScore(result);
      completed += 1;
    }
    const total = datasetCases.length;
    const aggregate: AestheticJudgeAggregate = {
      total_cases: total,
      completed,
      incomplete: total - completed,
      score_sum: scoreSum,
      score: total === 0 ? 0 : scoreSum / total
    };
    return {
      aggregate,
      aggregate_with_rollout_failures: {
        ...aggregate,
        completed: completed + rolloutFailed,
        incomplete: aggregate.incomplete - rolloutFailed
      }
    };
  }
  let usable = 0;
  let unusable = 0;
  let rolloutFailed = 0;
  for (const caseValue of datasetCases) {
    const inspection = await inspectJudgeSlot({ root, judgeKey, modelKey, caseId: caseValue.case_id });
    if (inspection.status !== "valid" || inspection.manifest.rollout.case.template_id !== caseValue.template_id) {
      if (await hasFailedRollout(root, modelKey, caseValue.case_id)) rolloutFailed += 1;
      continue;
    }
    const result = usabilityJudgeResultSchema.parse(inspection.manifest.result);
    if (result.rating === "基本可用" || result.rating === "优秀" || result.rating === "可用") usable += 1;
    else unusable += 1;
  }
  const total = datasetCases.length;
  const aggregate: UsabilityJudgeAggregate = {
    total_cases: total,
    usable,
    unusable,
    incomplete: total - usable - unusable,
    usable_rate: total === 0 ? 0 : usable / total
  };
  return {
    aggregate,
    aggregate_with_rollout_failures: {
      ...aggregate,
      unusable: unusable + rolloutFailed,
      incomplete: aggregate.incomplete - rolloutFailed
    }
  };
}

function emptyAggregate(policy: JudgePolicy, total: number): UsabilityJudgeAggregate | AestheticJudgeAggregate {
  return policy === "usability"
    ? {
        total_cases: total, usable: 0, unusable: 0, incomplete: total, usable_rate: 0
      }
    : { total_cases: total, completed: 0, incomplete: total, score_sum: 0, score: 0 };
}

export async function launchJudge(options: {
  config_path: string;
  root: string;
  model_key: string;
  judge_key: string;
  judge_input_path?: string;
  case_ids: string[];
  all: boolean;
  force: boolean;
  overrides?: JudgeOverrides;
  engine: ContainerEngine;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  cases?: readonly BenchCase[];
}): Promise<JudgeSummary> {
  const overrides = options.overrides ?? {};
  validateOverrides(overrides);
  validateSelection(options.force, options.all, options.case_ids);
  const policy = judgePolicyForKey(options.judge_key);
  const cases = options.cases ?? await loadOfficialDataset();
  const selectedCases = selectCases(cases, options.case_ids);
  const metadata = options.judge_input_path === undefined ? undefined
    : await loadJudgeMetadata(options.judge_input_path, selectedCases);
  const root = path.resolve(options.root);
  const summary: JudgeSummary = {
    benchmark_version: BENCHMARK_VERSION,
    model_key: options.model_key,
    judge_key: options.judge_key,
    selected: { succeeded: [], skipped: [], incomplete: [] },
    failures: [],
    aggregate: emptyAggregate(policy, cases.length)
  };
  let completed = 0;
  const finishCase = (caseId: string, status: "succeeded" | "incomplete" | "skipped"): void => {
    completed += 1;
    caseProgress("judge", caseId, status, completed, selectedCases.length);
  };
  const finish = async (): Promise<JudgeSummary> => {
    Object.assign(summary, await aggregateJudgeSummary(root, options.judge_key, options.model_key, cases));
    return summary;
  };

  const misses: BenchCase[] = [];
  for (const caseValue of selectedCases) {
    if (options.force) {
      misses.push(caseValue);
      continue;
    }
    const inspection = await inspectJudgeSlot({
      root, judgeKey: options.judge_key, modelKey: options.model_key, caseId: caseValue.case_id
    });
    if (inspection.status === "valid" && inspection.manifest.rollout.case.template_id === caseValue.template_id) {
      if (metadata && JSON.stringify(inspection.manifest.judge_metadata) !== JSON.stringify(metadata.get(caseValue.case_id))) {
        throw new Error(`Judge metadata changed for ${caseValue.case_id}; use a new judge key or explicit --force.`);
      }
      summary.selected.skipped.push(caseValue.case_id);
      finishCase(caseValue.case_id, "skipped");
    }
    else misses.push(caseValue);
  }
  if (misses.length === 0) return finish();

  type ConfiguredJudge = {
    model_catalog?: JudgeCatalogModel;
    judge: Parameters<typeof resolveJudge>[1];
    judge_image: string;
    concurrency: number;
    budgets: { case_timeout_ms: number; evaluator_max_output_bytes: number; memory_mb: number; pids_limit: number };
  };
  const loadConfiguredJudge = async (): Promise<ConfiguredJudge> => {
    const loaded = await loadConfig(options.config_path);
    const judge = configuredJudge(loaded.config, options.judge_key);
    if (!loaded.config.judge_image) throw new Error("judge_image is required for a Judge cache miss.");
    return {
      ...(judge.model_catalog_json ? { model_catalog: await loadJudgeCatalogModel(judge.model_catalog_json, judge.model_id) } : {}),
      judge,
      judge_image: loaded.config.judge_image,
      concurrency: overrides.concurrency ?? loaded.config.judge.concurrency,
      budgets: {
        case_timeout_ms: overrides.case_timeout_ms ?? loaded.config.judge.case_timeout_ms,
        evaluator_max_output_bytes: overrides.evaluator_max_output_bytes ?? loaded.config.judge.evaluator_max_output_bytes,
        memory_mb: overrides.memory_mb ?? loaded.config.judge.memory_mb,
        pids_limit: overrides.pids_limit ?? loaded.config.judge.pids_limit
      }
    };
  };
  let configured: ConfiguredJudge | undefined;
  if (options.force) {
    try {
      configured = await loadConfiguredJudge();
    } catch (error) {
      summary.selected.incomplete.push(...misses.map((value) => value.case_id));
      for (const caseValue of misses) finishCase(caseValue.case_id, "incomplete");
      summary.failures.push(launchFailure({ fallback_stage: "setup", reason: error }));
      return finish();
    }
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    process.stderr.write("Removing " + selectedCases.length + " selected Judge slot(s).\n");
    try {
      for (const caseValue of selectedCases) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("Force pre-pass interrupted.");
        await removeJudgeSlot(root, options.judge_key, options.model_key, caseValue.case_id);
      }
    } catch (error) {
      summary.selected.incomplete.push(...selectedCases.map((value) => value.case_id));
      for (const caseValue of selectedCases) finishCase(caseValue.case_id, "incomplete");
      summary.failures.push(launchFailure({ fallback_stage: "force", reason: error }));
      return finish();
    }
  }

  const executable: Array<{ caseValue: BenchCase; rollout: RolloutManifest }> = [];
  for (const caseValue of misses) {
    const rollout = await inspectRolloutSlot({ root, modelKey: options.model_key, caseId: caseValue.case_id });
    if (rollout.status === "valid" && rollout.manifest.case.template_id === caseValue.template_id) {
      executable.push({ caseValue, rollout: rollout.manifest });
    }
    else {
      summary.selected.incomplete.push(caseValue.case_id);
      finishCase(caseValue.case_id, "incomplete");
      summary.failures.push(launchFailure({
        case_id: caseValue.case_id,
        fallback_stage: "rollout",
        reason: rollout.status === "valid" ? "Rollout template does not match dataset case." : rollout.reason
      }));
    }
  }
  if (executable.length === 0) return finish();

  if (!configured) {
    try {
      configured = await loadConfiguredJudge();
    } catch (error) {
      summary.selected.incomplete.push(...executable.map(({ caseValue }) => caseValue.case_id));
      for (const { caseValue } of executable) finishCase(caseValue.case_id, "incomplete");
      summary.failures.push(launchFailure({ fallback_stage: "setup", reason: error }));
      return finish();
    }
  }
  let setup: {
    model_catalog?: JudgeCatalogModel;
    judge: ReturnType<typeof resolveJudge>;
    judge_image: string;
    concurrency: number;
    budgets: { case_timeout_ms: number; evaluator_max_output_bytes: number; memory_mb: number; pids_limit: number };
  };
  try {
    const judge = resolveJudge(options.judge_key, configured.judge, options.env);
    if (configured.model_catalog && JSON.stringify(configured.model_catalog).includes(judge.credential)) {
      throw new Error("Judge catalog must not contain the provider credential.");
    }
    setup = {
      model_catalog: configured.model_catalog,
      judge,
      judge_image: await options.engine.resolveImage(configured.judge_image),
      concurrency: configured.concurrency,
      budgets: configured.budgets
    };
  } catch (error) {
    summary.selected.incomplete.push(...executable.map(({ caseValue }) => caseValue.case_id));
    for (const { caseValue } of executable) finishCase(caseValue.case_id, "incomplete");
    summary.failures.push(launchFailure({ fallback_stage: "setup", reason: error }));
    return finish();
  }

  if (!options.force) await fs.mkdir(root, { recursive: true, mode: 0o700 });

  const results = await runPool(executable, setup.concurrency, async ({ caseValue, rollout }) => {
    if (options.signal?.aborted) throw new PoolInterruptedError(options.signal.reason);
    caseProgress("judge", caseValue.case_id, "started", completed, selectedCases.length);
    const attempt = attemptId();
    const paths = judgeCasePaths(root, options.judge_key, options.model_key, caseValue.case_id);
    const rolloutPaths = rolloutCasePaths(root, options.model_key, caseValue.case_id);
    let failure: LaunchFailure | undefined;
    let exitCode: number | null = null;
    try {
      await removeJudgeSlot(root, options.judge_key, options.model_key, caseValue.case_id);
      await fs.mkdir(paths.case_dir, { recursive: true, mode: 0o700 });
      const input = judgeInput({
        attempt_id: attempt,
        case: caseValue,
        ...(metadata ? { judge_metadata: metadata.get(caseValue.case_id)! } : {}),
        rollout,
        evaluator: {
          ...(setup.model_catalog ? { model_catalog: setup.model_catalog } : {}),
          judge_key: setup.judge.judge_key,
          model_id: setup.judge.model_id,
          endpoint: setup.judge.endpoint,
          reasoning_effort: resolveJudgeEffort(setup.judge.reasoning_effort, setup.judge.judge_key, metadata?.get(caseValue.case_id)),
          reasoning_summary: setup.judge.reasoning_summary
        },
        budgets: setup.budgets,
        judge_image: setup.judge_image
      });
      const hostUser = currentDockerUser();
      const result = await withTemporaryJson("code-arena-judge-input", input, (inputPath) => options.engine.run({
        name: containerName("judge", options.judge_key, options.model_key, caseValue.case_id, attempt),
        image: setup.judge_image,
        platform: "linux/amd64",
        argv: [
          "judge-case", "--input", "/input/case.json", "--rollout-slot", "/rollout",
          "--output", "/output/" + caseValue.case_id
        ],
        mounts: [
          { host_path: inputPath, container_path: "/input/case.json", readonly: true },
          { host_path: rolloutPaths.case_dir, container_path: "/rollout", readonly: true },
          { host_path: paths.case_dir, container_path: "/output/" + caseValue.case_id }
        ],
        env: {
          CODE_ARENA_EVALUATOR_CREDENTIAL: setup.judge.credential,
          ...(hostUser ? {
            CODE_ARENA_OUTPUT_UID: String(hostUser.uid),
            CODE_ARENA_OUTPUT_GID: String(hostUser.gid)
          } : {})
        },
        memory_mb: setup.budgets.memory_mb,
        pids_limit: setup.budgets.pids_limit
      }, setup.budgets.case_timeout_ms + CASE_TIMEOUT_WATCHDOG_GRACE_MS, options.signal));
      exitCode = result.exit_code;
      if (result.exit_code !== 0) {
        failure = launchFailure({
          case_id: caseValue.case_id, fallback_stage: "judge", output: result.stderr || result.stdout,
          exit_code: result.exit_code, environment: { credential: setup.judge.credential }
        });
      }
    } catch (error) {
      failure = launchFailure({
        case_id: caseValue.case_id, fallback_stage: "launch", reason: error, exit_code: exitCode,
        environment: { credential: setup.judge.credential }
      });
    }

    const inspection = await inspectJudgeSlot({
      root, judgeKey: options.judge_key, modelKey: options.model_key, caseId: caseValue.case_id
    });
    if (inspection.status === "valid") {
      try {
        await clearJudgeAttempt(root, options.judge_key, options.model_key, caseValue.case_id);
      } catch (error) {
        const warning = launchFailure({
          case_id: caseValue.case_id, fallback_stage: "cleanup", reason: error,
          environment: { credential: setup.judge.credential }
        });
        process.stderr.write("Judge committed but attempt sidecar cleanup failed for " + caseValue.case_id + ": " + warning.reason + "\n");
      }
      if (failure) process.stderr.write("Judge committed before cleanup failure for " + caseValue.case_id + ": " + failure.reason + "\n");
      finishCase(caseValue.case_id, "succeeded");
      return { kind: "succeeded" as const, case_id: caseValue.case_id };
    }
    failure ??= launchFailure({
      case_id: caseValue.case_id, fallback_stage: "commit", reason: inspection.reason,
      exit_code: exitCode, environment: { credential: setup.judge.credential }
    });
    try { await removeJudgeSlot(root, options.judge_key, options.model_key, caseValue.case_id); }
    catch (error) {
      failure = appendLaunchFailureDiagnostic(
        failure, "Cleanup failed:", error, { credential: setup.judge.credential }
      );
    }
    try {
      await writeJudgeAttempt(root, options.judge_key, options.model_key, {
        format: ATTEMPT_FORMAT, case_id: caseValue.case_id, attempt_id: attempt,
        stage: failure.stage, reason: failure.reason, exit_code: failure.exit_code
      });
    } catch (error) {
      failure = appendLaunchFailureDiagnostic(
        failure, "Attempt sidecar write failed:", error, { credential: setup.judge.credential }
      );
    }
    finishCase(caseValue.case_id, "incomplete");
    return { kind: "incomplete" as const, case_id: caseValue.case_id, failure };
  }, options.signal);

  for (const [index, result] of results.entries()) {
    const caseId = executable[index]!.caseValue.case_id;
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
  return finish();
}
