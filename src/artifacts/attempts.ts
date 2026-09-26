import { promises as fs } from "node:fs";
import { z } from "zod";
import { attemptIdSchema, caseIdSchema } from "../contracts.js";
import { writeJsonAtomic } from "../rollout/utils/atomic.js";
import { judgeCasePaths, rolloutCasePaths } from "./paths.js";

export const ATTEMPT_FORMAT = "code-arena-attempt@1" as const;
const attemptSchema = z.object({
  format: z.literal(ATTEMPT_FORMAT),
  case_id: caseIdSchema,
  attempt_id: attemptIdSchema,
  stage: z.string().min(1).max(200),
  reason: z.string().min(1).max(8_000),
  exit_code: z.number().int().nonnegative().nullable()
}).strict();
export type AttemptRecord = z.infer<typeof attemptSchema>;

export async function readRolloutAttempt(root: string, modelKey: string, caseId: string): Promise<AttemptRecord | undefined> {
  let raw: string;
  try { raw = await fs.readFile(rolloutCasePaths(root, modelKey, caseId).attempt, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  const parsed = attemptSchema.safeParse(value);
  return parsed.success && parsed.data.case_id === caseId ? parsed.data : undefined;
}

async function writeAttempt(filePath: string, record: AttemptRecord): Promise<void> {
  await writeJsonAtomic(filePath, attemptSchema.parse(record));
}

export async function writeRolloutAttempt(root: string, modelKey: string, record: AttemptRecord): Promise<void> {
  await writeAttempt(rolloutCasePaths(root, modelKey, record.case_id).attempt, record);
}

export async function writeJudgeAttempt(root: string, judgeKey: string, modelKey: string, record: AttemptRecord): Promise<void> {
  await writeAttempt(judgeCasePaths(root, judgeKey, modelKey, record.case_id).attempt, record);
}

export async function clearRolloutAttempt(root: string, modelKey: string, caseId: string): Promise<void> {
  await fs.rm(rolloutCasePaths(root, modelKey, caseId).attempt, { force: true });
}

export async function clearJudgeAttempt(root: string, judgeKey: string, modelKey: string, caseId: string): Promise<void> {
  await fs.rm(judgeCasePaths(root, judgeKey, modelKey, caseId).attempt, { force: true });
}
