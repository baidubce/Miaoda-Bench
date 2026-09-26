#!/usr/bin/env node
import process from "node:process";
import {
  BENCHMARK_VERSION,
  CASE_TIMEOUT_MAX_MS,
  NODE_TIMER_MAX_MS,
  caseIdSchema,
  datasetPathSchema,
  imageReferenceSchema,
  judgeKeySchema,
  modelKeySchema
} from "./contracts.js";
import { boundedRedactedPrefixText } from "./rollout/security/redaction.js";
import { parseCommandFlags, validateSelection } from "./cli-args.js";

class CommandStageError extends Error {
  constructor(readonly stage: string, message: string) {
    super(message);
  }
}

function help(): void {
  process.stdout.write([
    "Code Arena Bench",
    "",
    "bench validate --config <file> [--dataset <file>]",
    "bench rollout --config <file> [--dataset <file>] --root <dir> --rollout-model-key <key> [--case <id>]... [--force --all]",
    "bench serve --root <dir> --rollout-model-key <key> --case <id> [--bench-image <image>]",
    "bench judge --config <file> [--dataset <file>] --root <dir> --rollout-model-key <key> --judge-model-key <key> [--case <id>]... [--force --all]",
    ""
  ].join("\n"));
}

const COMMAND_HELP: Record<string, string> = {
  validate: [
    "Usage: bench validate --config <file> [--dataset <file>]",
    "",
    "Options:",
    "  --config <file>    Bench configuration file (required)",
    "  --dataset <file>   JSONL dataset (default: bundled benchmark/v0/dataset.jsonl)",
    "  -h, --help         Show this help; must be used alone",
    ""
  ].join("\n"),
  rollout: [
    "Usage: bench rollout --config <file> [--dataset <file>] --root <dir> --rollout-model-key <key> [options]",
    "",
    "Options:",
    "  --config <file>                 Bench configuration file (required)",
    "  --dataset <file>                JSONL dataset (default: bundled benchmark/v0/dataset.jsonl)",
    "  --root <dir>                    Artifact root (required)",
    "  --rollout-model-key <key>       Model key from config (required)",
    "  --case <id>                     Select one case; repeatable (default: all dataset cases)",
    "  --force                         Remove and rerun selected slots (default: false)",
    "  --all                           Select all cases for --force (default: false)",
    "  --concurrency <count>           Parallel cases (default: rollout.concurrency, then 1)",
    `  --case-timeout-ms <ms>          Case timeout (default: rollout.case_timeout_ms, then 7200000 ms; maximum: ${CASE_TIMEOUT_MAX_MS} ms)`,
    `  --model-timeout-ms <ms>         Request timeout (default: models.<key>.timeout_ms, then 1800000 ms; maximum: ${NODE_TIMER_MAX_MS} ms)`,
    "  --model-max-attempts <count>    Total attempts per response (default: rollout.model_max_attempts, then 6)",
    "  --max-tool-steps <count>        Tool calls (default: rollout.max_tool_steps, then template: vanilla 75; react-vite-tailwind/nextjs-sqlite 150)",
    "  --memory-mb <MiB>               Container memory (default: rollout.memory_mb, then 8192 MiB)",
    "  --pids-limit <count>            Container process limit (default: rollout.pids_limit, then 1024)",
    "  -h, --help                      Show this help; must be used alone",
    "",
    "Selection:",
    "  Without --case, all dataset cases are selected and completed slots are reused.",
    "  --case may be repeated, and each case ID must be unique.",
    "  --force requires at least one --case or --all.",
    "  --all requires --force and cannot be combined with --case.",
    ""
  ].join("\n"),
  serve: [
    "Usage: bench serve --root <dir> --rollout-model-key <key> --case <id> [--bench-image <image>]",
    "",
    "Options:",
    "  --root <dir>                 Artifact root (required)",
    "  --rollout-model-key <key>    Rollout model key (required)",
    "  --case <id>                  Case to serve (required)",
    "  --bench-image <image>        Runtime image override (default: manifest.bench_image)",
    "  -h, --help                   Show this help; must be used alone",
    ""
  ].join("\n"),
  judge: [
    "Usage: bench judge --config <file> [--dataset <file>] --root <dir> --rollout-model-key <key> --judge-model-key <key> [options]",
    "",
    "Options:",
    "  --judge-input <file>                  Original JSONL with case_id/id, app_type and has_db/tagging_0906",
    "  --config <file>                       Bench configuration file (required)",
    "  --dataset <file>                      JSONL dataset (default: bundled benchmark/v0/dataset.jsonl)",
    "  --root <dir>                          Artifact root (required)",
    "  --rollout-model-key <key>             Rollout model key (required)",
    "  --judge-model-key <key>               Usability or aesthetic Judge key from config (required)",
    "  --case <id>                           Select one case; repeatable (default: all dataset cases)",
    "  --force                               Remove and rerun selected slots (default: false)",
    "  --all                                 Select all cases for --force (default: false)",
    "  --concurrency <count>                 Parallel cases (default: judge.concurrency, then 1)",
    `  --case-timeout-ms <ms>                Case timeout (default: judge.case_timeout_ms, then 7200000 ms; maximum: ${CASE_TIMEOUT_MAX_MS} ms)`,
    "  --evaluator-max-output-bytes <bytes>  Evaluator output cap (default: judge.evaluator_max_output_bytes, then 1048576 bytes)",
    "  --memory-mb <MiB>                     Container memory (default: judge.memory_mb, then 8192 MiB)",
    "  --pids-limit <count>                  Container process limit (default: judge.pids_limit, then 1024)",
    "  -h, --help                            Show this help; must be used alone",
    "",
    "Selection:",
    "  Without --case, all dataset cases are selected and completed slots are reused.",
    "  --case may be repeated, and each case ID must be unique.",
    "  --force requires at least one --case or --all.",
    "  --all requires --force and cannot be combined with --case.",
    ""
  ].join("\n")
};

function boundedTimerOverride(name: string, value: number | undefined, maximum: number): number | undefined {
  if (value !== undefined && value > maximum) throw new Error(`${name} must not exceed ${maximum} ms.`);
  return value;
}

function commandSignal(): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("Command interrupted."));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return {
    signal: controller.signal,
    dispose: () => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  };
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command) { help(); return; }
  if (["help", "--help", "-h"].includes(command)) {
    if (args.length > 0) throw new Error(command + " must be used alone.");
    help();
    return;
  }
  const commandHelp = Object.hasOwn(COMMAND_HELP, command) ? COMMAND_HELP[command] : undefined;
  if (commandHelp && args.length === 1 && ["-h", "--help"].includes(args[0]!)) {
    process.stdout.write(commandHelp);
    return;
  }
  const flags = parseCommandFlags(command, args);
  if (command === "validate") {
    const configPath = flags.required("--config");
    const datasetPath = flags.value("--dataset");
    if (datasetPath !== undefined) datasetPathSchema.parse(datasetPath);
    const { loadConfig } = await import("./config.js");
    const { loadDataset, loadOfficialDataset } = await import("./benchmark.js");
    await loadConfig(configPath);
    const cases = datasetPath === undefined ? await loadOfficialDataset() : await loadDataset(datasetPath);
    process.stdout.write(JSON.stringify({
      status: "valid", benchmark_version: BENCHMARK_VERSION, cases: cases.length
    }, null, 2) + "\n");
    return;
  }
  if (command === "worker-case") {
    const inputPath = flags.required("--input");
    const outputDir = flags.required("--output");
    const { runWorkerCase, WorkerCaseError } = await import("./worker/case.js");
    try {
      const manifest = await runWorkerCase({ input_path: inputPath, output_dir: outputDir });
      process.stdout.write(JSON.stringify({ status: "succeeded", stage: "commit", attempt_id: manifest.attempt_id }) + "\n");
    } catch (error) {
      if (error instanceof WorkerCaseError) throw new CommandStageError(error.stage, error.message);
      throw error;
    }
    return;
  }
  if (command === "judge-case") {
    const inputPath = flags.required("--input");
    const rolloutSlot = flags.required("--rollout-slot");
    const outputDir = flags.required("--output");
    const { runJudgeCase, JudgeCaseError } = await import("./judge/case.js");
    try {
      const manifest = await runJudgeCase({
        input_path: inputPath,
        rollout_slot: rolloutSlot,
        output_dir: outputDir
      });
      process.stdout.write(JSON.stringify({ status: "succeeded", stage: "commit", attempt_id: manifest.attempt_id }) + "\n");
    } catch (error) {
      if (error instanceof JudgeCaseError) throw new CommandStageError(error.stage, error.message);
      throw error;
    }
    return;
  }
  if (command === "serve-case") {
    const slotDir = flags.required("--slot");
    const modelKey = modelKeySchema.parse(flags.required("--rollout-model-key"));
    const caseId = caseIdSchema.parse(flags.required("--case"));
    const host = flags.value("--host") ?? "127.0.0.1";
    const port = flags.integer("--port") ?? 3000;
    const { runServeCase } = await import("./serve/case.js");
    const lifecycle = commandSignal();
    try {
      await runServeCase({
        slot_dir: slotDir,
        model_key: modelKey,
        case_id: caseId,
        host,
        port,
        signal: lifecycle.signal
      });
    } finally { lifecycle.dispose(); }
    return;
  }
  if (command === "serve") {
    const root = flags.required("--root");
    const modelKey = modelKeySchema.parse(flags.required("--rollout-model-key"));
    const caseId = caseIdSchema.parse(flags.required("--case"));
    const benchImage = flags.value("--bench-image");
    if (benchImage !== undefined) imageReferenceSchema.parse(benchImage);
    const [{ DockerCliEngine }, { launchServe }] = await Promise.all([
      import("./launcher/docker.js"),
      import("./launcher/serve.js")
    ]);
    const lifecycle = commandSignal();
    try {
      await launchServe({
        root,
        model_key: modelKey,
        case_id: caseId,
        bench_image: benchImage,
        engine: new DockerCliEngine(),
        signal: lifecycle.signal
      });
    } finally { lifecycle.dispose(); }
    return;
  }
  if (command === "rollout" || command === "judge") {
    const configPath = flags.required("--config");
    const datasetPath = flags.value("--dataset");
    if (datasetPath !== undefined) datasetPathSchema.parse(datasetPath);
    const root = flags.required("--root");
    const modelKey = modelKeySchema.parse(flags.required("--rollout-model-key"));
    const caseIds = flags.values("--case").map((value) => caseIdSchema.parse(value));
    const all = flags.boolean("--all");
    const force = flags.boolean("--force");
    validateSelection(force, all, caseIds);
    const concurrency = flags.integer("--concurrency");
    const caseTimeoutMs = boundedTimerOverride(
      "--case-timeout-ms", flags.integer("--case-timeout-ms"), CASE_TIMEOUT_MAX_MS
    );
    const memoryMb = flags.integer("--memory-mb");
    const pidsLimit = flags.integer("--pids-limit");
    const rolloutOverrides = command === "rollout" ? {
      concurrency,
      case_timeout_ms: caseTimeoutMs,
      model_timeout_ms: boundedTimerOverride(
        "--model-timeout-ms", flags.integer("--model-timeout-ms"), NODE_TIMER_MAX_MS
      ),
      model_max_attempts: flags.integer("--model-max-attempts"),
      max_tool_steps: flags.integer("--max-tool-steps"),
      memory_mb: memoryMb,
      pids_limit: pidsLimit
    } : undefined;
    const judgeKey = command === "judge" ? judgeKeySchema.parse(flags.required("--judge-model-key")) : undefined;
    const judgeOverrides = command === "judge" ? {
      concurrency,
      case_timeout_ms: caseTimeoutMs,
      evaluator_max_output_bytes: flags.integer("--evaluator-max-output-bytes"),
      memory_mb: memoryMb,
      pids_limit: pidsLimit
    } : undefined;
    const { loadDataset, loadOfficialDataset } = await import("./benchmark.js");
    const cases = datasetPath === undefined ? await loadOfficialDataset() : await loadDataset(datasetPath);
    const { DockerCliEngine } = await import("./launcher/docker.js");
    const common = {
      config_path: configPath,
      root,
      model_key: modelKey,
      case_ids: caseIds,
      all,
      force,
      engine: new DockerCliEngine(),
      cases
    };
    const lifecycle = commandSignal();
    try {
      const summary = command === "rollout" ? await (async () => {
        const { launchRollout } = await import("./launcher/rollout.js");
        return launchRollout({
            ...common,
            signal: lifecycle.signal,
            overrides: rolloutOverrides
          });
      })() : await (async () => {
        const { launchJudge } = await import("./launcher/judge.js");
        return launchJudge({
            ...common,
            signal: lifecycle.signal,
            judge_key: judgeKey!,
            judge_input_path: flags.value("--judge-input"),
            overrides: judgeOverrides
          });
      })();
      process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
      if (summary.selected.incomplete.length > 0) process.exitCode = 1;
    } finally { lifecycle.dispose(); }
    return;
  }
  throw new Error("Unknown command: " + command);
}

main().catch((error) => {
  const stage = error instanceof CommandStageError ? error.stage : "command";
  process.stderr.write(JSON.stringify({
    status: "failed",
    stage,
    reason: boundedRedactedPrefixText(error instanceof Error ? error.message : "Command failed.", process.env, 8_000),
    exit_code: 1
  }) + "\n");
  process.exitCode = 1;
});
