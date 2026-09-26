import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BenchCase } from "../contracts.js";
export { validateSelection } from "../cli-args.js";
import {
  boundedRedactedPrefixText,
  redactSecrets,
  type EnvironmentMap
} from "../rollout/security/redaction.js";
import { randomHex, sha256 } from "../rollout/utils/hash.js";

export interface LaunchFailure {
  case_id?: string;
  stage: string;
  reason: string;
  exit_code: number | null;
}
export interface SelectedSummary { succeeded: string[]; skipped: string[]; incomplete: string[] }
export interface RolloutSummary {
  benchmark_version: string;
  model_key: string;
  selected: SelectedSummary;
  failures: LaunchFailure[];
}
export interface UsabilityJudgeAggregate {
  total_cases: number; usable: number; unusable: number; incomplete: number; usable_rate: number;
}
export interface AestheticJudgeAggregate {
  total_cases: number; completed: number; incomplete: number; score_sum: number; score: number;
}
export type JudgeAggregate = UsabilityJudgeAggregate | AestheticJudgeAggregate;
export interface JudgeSummary extends RolloutSummary {
  judge_key: string;
  aggregate: JudgeAggregate;
  aggregate_with_rollout_failures?: JudgeAggregate;
}

export function selectCases(cases: readonly BenchCase[], requested: readonly string[]): BenchCase[] {
  if (new Set(requested).size !== requested.length) throw new Error("--case values must be unique.");
  if (requested.length === 0) return [...cases];
  const byId = new Map(cases.map((item) => [item.case_id, item]));
  return requested.map((caseId) => {
    const value = byId.get(caseId);
    if (!value) throw new Error("Dataset does not contain case " + caseId + ".");
    return value;
  });
}

export function attemptId(): string {
  return "attempt_" + Date.now().toString(36) + "_" + randomHex(10);
}

export function containerName(kind: "worker" | "judge" | "serve", ...identity: string[]): string {
  const readable = identity.join("-").replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 72);
  return "code-arena-" + kind + "-" + readable + "-" + sha256(identity.join("\0")).slice(0, 12);
}

export function caseProgress(
  command: "rollout" | "judge",
  caseId: string,
  status: "started" | "succeeded" | "incomplete" | "skipped",
  completed: number,
  total: number
): void {
  process.stderr.write(`[${command}] ${caseId} ${status} (${completed}/${total} complete)\n`);
}

export async function withTemporaryJson<T>(prefix: string, value: unknown, operation: (filePath: string) => Promise<T>): Promise<T> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix + "-"));
  const file = path.join(directory, "input.json");
  try {
    await fs.writeFile(file, JSON.stringify(value) + "\n", { mode: 0o600 });
    return await operation(file);
  } finally {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

function structuredFailure(output: string): { stage: string; reason: string; exit_code: number | null } | undefined {
  for (const line of output.split(/\r?\n/).map((value) => value.trim()).filter(Boolean).reverse()) {
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      if (value.status === "failed" && typeof value.stage === "string" && typeof value.reason === "string") {
        return {
          stage: value.stage,
          reason: value.reason,
          exit_code: typeof value.exit_code === "number" && Number.isSafeInteger(value.exit_code) ? value.exit_code : null
        };
      }
    } catch {}
  }
  return undefined;
}

function normalizedFailureReason(value: string, environment?: EnvironmentMap): string {
  const normalized = value.trim() || "Case execution failed.";
  return boundedRedactedPrefixText(normalized, environment, 8_000);
}

function boundedFailureStage(value: string): string {
  let end = Math.min(value.length, 180);
  if (end < value.length && end > 0) {
    const last = value.charCodeAt(end - 1);
    const next = value.charCodeAt(end);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  }
  return value.slice(0, end);
}

export function launchFailure(options: {
  case_id?: string; fallback_stage: string; reason?: unknown; output?: string;
  exit_code?: number | null; environment?: EnvironmentMap;
}): LaunchFailure {
  const parsed = structuredFailure(options.output ?? "");
  const reason = parsed?.reason ?? options.output ??
    (options.reason instanceof Error ? options.reason.message : String(options.reason ?? "Case execution failed."));
  return {
    ...(options.case_id ? { case_id: options.case_id } : {}),
    stage: boundedFailureStage(parsed?.stage ?? options.fallback_stage),
    reason: normalizedFailureReason(reason, options.environment),
    exit_code: options.exit_code ?? parsed?.exit_code ?? null
  };
}

export function appendLaunchFailureDiagnostic(
  failure: LaunchFailure,
  label: "Cleanup failed:" | "Attempt sidecar write failed:",
  error: unknown,
  environment?: EnvironmentMap
): LaunchFailure {
  const reason = error instanceof Error ? error.message : String(error ?? "");
  const normalized = reason.trim() || "Case execution failed.";
  const diagnostic = ` ${label} ${redactSecrets(normalized, environment)}`;
  const remaining = 8_000 - failure.reason.length;
  if (remaining <= 0) return { ...failure };

  let end = Math.min(diagnostic.length, remaining);
  if (end < diagnostic.length && end > 0) {
    const last = diagnostic.charCodeAt(end - 1);
    const next = diagnostic.charCodeAt(end);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  }
  return { ...failure, reason: failure.reason + diagnostic.slice(0, end) };
}
