import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { JUDGE_MANIFEST_FORMAT } from "../contracts.js";
import { commitJudgeManifest, validateJudgeManifest, type JudgeManifest } from "../artifacts/index.js";
import { judgeInputSchema, type JudgeCaseInput } from "../case-inputs.js";
import { startRolloutApp, readMountedRollout } from "../runtime/rollout-app.js";
import { chownTree } from "../runtime/process.js";
import { boundedRedactedText } from "../rollout/security/redaction.js";
import { runCodexEvaluator } from "./evaluator.js";
import { saveEvaluatorArtifacts } from "./artifacts.js";
import { judgeCatalogHash } from "./model-catalog.js";

export type JudgeStage = "input" | "rollout" | "app" | "evaluator" | "commit";
export class JudgeCaseError extends Error {
  constructor(readonly stage: JudgeStage, cause: unknown) {
    super(cause instanceof Error ? cause.message : "Judge case failed.", { cause });
    this.name = "JudgeCaseError";
  }
}

async function readInput(filePath: string): Promise<JudgeCaseInput> {
  try {
    const input = judgeInputSchema.parse(JSON.parse(await fs.readFile(filePath, "utf8")));
    if (input.case.case_id !== input.rollout.case.case_id || input.case.template_id !== input.rollout.case.template_id) {
      throw new Error("Judge case does not match its rollout manifest.");
    }
    return input;
  }
  catch (error) { throw new JudgeCaseError("input", error); }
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
  if (!port) throw new Error("Could not allocate a judge app port.");
  return port;
}

function numericId(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative safe integer.`);
  return parsed;
}

function appCrash(
  app: Awaited<ReturnType<typeof startRolloutApp>>,
  exit: { exit_code: number | null; signal: NodeJS.Signals | null },
  phase: string
): Error {
  const output = app.process.output();
  const detail = boundedRedactedText(output.stderr || output.stdout, {}, 8_000).trim();
  return new Error(
    `app_crash ${phase} (exit_code=${exit.exit_code ?? "null"}, signal=${exit.signal ?? "null"})${detail ? `: ${detail}` : ""}`
  );
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(signal.reason ?? new Error("Judge case cancelled."));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

function environmentOwner(prefix: "APP" | "EVALUATOR" | "OUTPUT", defaults?: { uid: number; gid: number }): { uid: number; gid: number } | undefined {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return undefined;
  const uid = process.env[`CODE_ARENA_${prefix}_UID`] ?? (defaults ? String(defaults.uid) : undefined);
  const gid = process.env[`CODE_ARENA_${prefix}_GID`] ?? (defaults ? String(defaults.gid) : undefined);
  if (uid === undefined && gid === undefined) return undefined;
  if (uid === undefined || gid === undefined) throw new Error(`${prefix} UID and GID must be provided together.`);
  return { uid: numericId(uid, `${prefix} UID`), gid: numericId(gid, `${prefix} GID`) };
}

export async function runJudgeCase(options: {
  input_path: string; rollout_slot: string; output_dir: string; credential?: string;
}): Promise<JudgeManifest> {
  const input = await readInput(options.input_path);
  const credential = options.credential ?? process.env.CODE_ARENA_EVALUATOR_CREDENTIAL;
  if (!credential) throw new JudgeCaseError("input", new Error("Evaluator credential is not available."));
  const outputDir = path.resolve(options.output_dir);
  if (path.basename(outputDir) !== input.case.case_id) throw new JudgeCaseError("input", new Error("Output slot does not match case_id."));
  await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
  if ((await fs.readdir(outputDir)).length > 0) throw new JudgeCaseError("input", new Error("Judge output slot is not empty."));

  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-judge-" + input.case.case_id + "-"));
  const appRoot = path.join(temporary, "app");
  const evaluatorRoot = path.join(temporary, "evaluator");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("Judge case timed out.")), input.budgets.case_timeout_ms);
  timeout.unref();
  let evalOwner: { uid: number; gid: number } | undefined;
  let appOwner: { uid: number; gid: number } | undefined;
  let owner: { uid: number; gid: number } | undefined;
  try {
    appOwner = environmentOwner("APP", { uid: 10002, gid: 10002 });
    evalOwner = environmentOwner("EVALUATOR", { uid: 10003, gid: 10003 });
    owner = environmentOwner("OUTPUT");
  } catch (error) {
    throw new JudgeCaseError("input", error);
  }
  let stage: JudgeStage = "rollout";
  let app: Awaited<ReturnType<typeof startRolloutApp>> | undefined;
  let evaluationTask: ReturnType<typeof runCodexEvaluator> | undefined;
  try {
    const mounted = await readMountedRollout({
      slot_dir: options.rollout_slot,
      model_key: input.rollout.model_key,
      case_id: input.case.case_id
    });
    if (JSON.stringify(mounted) !== JSON.stringify(input.rollout)) throw new Error("Mounted rollout changed after Judge scheduling.");
    await fs.mkdir(evaluatorRoot, { recursive: true, mode: 0o700 });
    if (evalOwner) {
      await fs.chmod(temporary, 0o711);
      await chownTree(evaluatorRoot, evalOwner.uid, evalOwner.gid);
    }

    stage = "app";
    app = await startRolloutApp({
      slot_dir: options.rollout_slot,
      model_key: input.rollout.model_key,
      case_id: input.case.case_id,
      work_root: appRoot,
      host: "127.0.0.1",
      port: await unusedPort(),
      signal: controller.signal,
      uid: appOwner?.uid,
      gid: appOwner?.gid
    });

    stage = "evaluator";
    evaluationTask = runCodexEvaluator({
      work_dir: evaluatorRoot, app_url: app.url, case: input.case,
      judge_key: input.evaluator.judge_key,
      judge_metadata: input.judge_metadata,
      model_id: input.evaluator.model_id, endpoint: input.evaluator.endpoint, credential,
      model_catalog: input.evaluator.model_catalog,
      reasoning_effort: input.evaluator.reasoning_effort,
      reasoning_summary: input.evaluator.reasoning_summary,
      timeout_ms: input.budgets.case_timeout_ms,
      max_output_bytes: input.budgets.evaluator_max_output_bytes,
      signal: controller.signal,
      uid: evalOwner?.uid,
      gid: evalOwner?.gid
    });
    const outcome = await Promise.race([
      evaluationTask.then((value) => ({ kind: "evaluation" as const, value })),
      app.process.exited.then((exit) => ({ kind: "exit" as const, exit })),
      aborted(controller.signal)
    ]);
    if (outcome.kind === "exit") {
      clearTimeout(timeout);
      await app.stop();
      throw appCrash(app, outcome.exit, "during evaluation");
    }
    const evaluation = outcome.value;

    stage = "commit";
    await saveEvaluatorArtifacts(evaluatorRoot, outputDir, credential);
    const manifest = validateJudgeManifest({
      format: JUDGE_MANIFEST_FORMAT,
      judge_key: input.evaluator.judge_key,
      attempt_id: input.attempt_id,
      evaluator: {
        model_id: input.evaluator.model_id,
        endpoint: input.evaluator.endpoint,
        parameters: {
          reasoning_effort: input.evaluator.reasoning_effort,
          reasoning_summary: input.evaluator.reasoning_summary,
          ...(input.evaluator.model_catalog ? { model_catalog_sha256: judgeCatalogHash(input.evaluator.model_catalog) } : {})
        }
      },
      budgets: input.budgets,
      judge_image: input.judge_image,
      ...(input.judge_metadata ? { judge_metadata: input.judge_metadata } : {}),
      rollout: input.rollout,
      result: evaluation
    });
    const commit = commitJudgeManifest(outputDir, manifest, [credential], owner);
    let winner: { kind: "commit"; value: JudgeManifest } | {
      kind: "exit";
      exit: { exit_code: number | null; signal: NodeJS.Signals | null };
    };
    try {
      winner = await Promise.race([
        commit.then((value) => ({ kind: "commit" as const, value })),
        app.process.exited.then((exit) => ({ kind: "exit" as const, exit })),
        aborted(controller.signal)
      ]);
    } catch (error) {
      await commit.catch(() => undefined);
      await fs.rm(path.join(outputDir, "manifest.json"), { force: true });
      throw error;
    }
    if (winner.kind === "commit") return winner.value;
    clearTimeout(timeout);
    await commit.catch(() => undefined);
    await fs.rm(path.join(outputDir, "manifest.json"), { force: true });
    await app.stop();
    throw appCrash(app, winner.exit, "before Judge manifest commit");
  } catch (error) {
    let reason = error;
    if (controller.signal.aborted) {
      const details: string[] = [];
      let appStatus = "app_exit_code=null, app_signal=null";
      if (app) {
        await app.stop();
        const exit = await app.process.exited;
        appStatus = `app_exit_code=${exit.exit_code ?? "null"}, app_signal=${exit.signal ?? "null"}`;
        const output = app.process.output();
        const detail = boundedRedactedText(output.stderr || output.stdout, {}, 8_000).trim();
        if (detail) details.push(`App output: ${detail}`);
      }
      if (evaluationTask) {
        const evaluation = await Promise.allSettled([evaluationTask]);
        if (evaluation[0]!.status === "rejected") {
          const detail = boundedRedactedText(
            evaluation[0]!.reason instanceof Error ? evaluation[0]!.reason.message : String(evaluation[0]!.reason),
            { credential },
            8_000
          ).trim();
          if (detail) details.push(`Evaluator: ${detail}`);
        }
      }
      const original = boundedRedactedText(
        error instanceof Error ? error.message : String(error),
        { credential },
        8_000
      ).trim();
      const timeoutMessage = controller.signal.reason instanceof Error
        ? controller.signal.reason.message
        : "Judge case timed out.";
      if (original && original !== timeoutMessage && !details.some((detail) => detail.includes(original))) {
        details.push(`Cause: ${original}`);
      }
      reason = new Error(
        `case_timeout (${appStatus})${details.length > 0 ? `: ${details.join(" ")}` : ""}`,
        { cause: error }
      );
    }
    throw reason instanceof JudgeCaseError ? reason : new JudgeCaseError(stage, reason);
  } finally {
    clearTimeout(timeout);
    controller.abort(new Error("Judge case finished."));
    await evaluationTask?.catch(() => undefined);
    await app?.stop().catch(() => undefined);
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    if (owner) await chownTree(outputDir, owner.uid, owner.gid).catch(() => undefined);
  }
}
