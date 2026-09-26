import { promises as fs } from "node:fs";
import { BENCHMARK_VERSION } from "../contracts.js";
import { readJudgeManifest, readRolloutManifest, validateJudgeArtifacts, validateRolloutArtifacts, type JudgeManifest, type RolloutManifest } from "./manifest.js";
import { judgeCasePaths, rolloutCasePaths } from "./paths.js";

export type SlotInspection<T> =
  | { status: "missing" | "incomplete"; reason: string }
  | { status: "valid"; reason: string; manifest: T };

async function exists(candidate: string): Promise<boolean> {
  try { await fs.lstat(candidate); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

export async function validateRolloutSlot(options: {
  root: string; modelKey: string; caseId: string;
}): Promise<RolloutManifest> {
  const paths = rolloutCasePaths(options.root, options.modelKey, options.caseId);
  const manifest = await readRolloutManifest(paths.manifest);
  if (manifest.benchmark_version !== BENCHMARK_VERSION || manifest.model_key !== options.modelKey || manifest.case.case_id !== options.caseId) {
    throw new Error("Rollout manifest identity does not match its slot path.");
  }
  await validateRolloutArtifacts(paths.case_dir, manifest);
  return manifest;
}

export async function inspectRolloutSlot(options: {
  root: string; modelKey: string; caseId: string;
}): Promise<SlotInspection<RolloutManifest>> {
  const paths = rolloutCasePaths(options.root, options.modelKey, options.caseId);
  if (!await exists(paths.case_dir)) return { status: "missing", reason: "case directory is missing" };
  try { return { status: "valid", reason: "rollout slot is valid", manifest: await validateRolloutSlot(options) }; }
  catch (error) { return { status: "incomplete", reason: error instanceof Error ? error.message : "slot validation failed" }; }
}

export async function validateJudgeSlot(options: {
  root: string; judgeKey: string; modelKey: string; caseId: string;
}): Promise<JudgeManifest> {
  const paths = judgeCasePaths(options.root, options.judgeKey, options.modelKey, options.caseId);
  const manifest = await readJudgeManifest(paths.manifest);
  const rollout = manifest.rollout;
  if (manifest.judge_key !== options.judgeKey || rollout.benchmark_version !== BENCHMARK_VERSION ||
    rollout.model_key !== options.modelKey || rollout.case.case_id !== options.caseId) {
    throw new Error("Judge manifest identity does not match its slot path.");
  }
  await validateJudgeArtifacts(paths.case_dir, true);
  return manifest;
}

export async function inspectJudgeSlot(options: {
  root: string; judgeKey: string; modelKey: string; caseId: string;
}): Promise<SlotInspection<JudgeManifest>> {
  const paths = judgeCasePaths(options.root, options.judgeKey, options.modelKey, options.caseId);
  if (!await exists(paths.case_dir)) return { status: "missing", reason: "case directory is missing" };
  try { return { status: "valid", reason: "judge slot is valid", manifest: await validateJudgeSlot(options) }; }
  catch (error) { return { status: "incomplete", reason: error instanceof Error ? error.message : "slot validation failed" }; }
}

export async function removeRolloutSlot(root: string, modelKey: string, caseId: string): Promise<void> {
  await fs.rm(rolloutCasePaths(root, modelKey, caseId).case_dir, { recursive: true, force: true });
}

export async function removeJudgeSlot(root: string, judgeKey: string, modelKey: string, caseId: string): Promise<void> {
  await fs.rm(judgeCasePaths(root, judgeKey, modelKey, caseId).case_dir, { recursive: true, force: true });
}
