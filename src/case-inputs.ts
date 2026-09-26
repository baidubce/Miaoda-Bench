import { z } from "zod";
import { judgeCatalogModelSchema } from "./judge/model-catalog.js";
import {
  JUDGE_INPUT_FORMAT,
  WORKER_INPUT_FORMAT,
  attemptIdSchema,
  caseTimeoutMsSchema,
  caseSchema,
  endpointSchema,
  judgeReasoningEffortSchema,
  judgeReasoningSummarySchema,
  judgeMetadataSchema,
  judgeKeySchema,
  modelKeySchema,
  nodeTimerMsSchema,
  positiveSafeIntegerSchema,
  rolloutReasoningEffortSchema,
  resolvedImageRefSchema
} from "./contracts.js";
import { rolloutManifestSchema } from "./artifacts/manifest.js";

export const workerInputSchema = z.object({
  format: z.literal(WORKER_INPUT_FORMAT),
  attempt_id: attemptIdSchema,
  case: caseSchema,
  model: z.object({
    model_key: modelKeySchema,
    model_id: z.string().min(1).max(200),
    endpoint: endpointSchema,
    supports_image_input: z.boolean(),
    timeout_ms: nodeTimerMsSchema,
    max_tokens: positiveSafeIntegerSchema.nullable(),
    reasoning_effort: rolloutReasoningEffortSchema
  }).strict(),
  budgets: z.object({
    case_timeout_ms: caseTimeoutMsSchema,
    model_max_attempts: positiveSafeIntegerSchema,
    max_tool_steps: positiveSafeIntegerSchema,
    memory_mb: positiveSafeIntegerSchema,
    pids_limit: positiveSafeIntegerSchema
  }).strict(),
  bench_image: resolvedImageRefSchema
}).strict();

export const judgeInputSchema = z.object({
  format: z.literal(JUDGE_INPUT_FORMAT),
  attempt_id: attemptIdSchema,
  case: caseSchema,
  judge_metadata: judgeMetadataSchema.optional(),
  rollout: rolloutManifestSchema,
  evaluator: z.object({
    judge_key: judgeKeySchema,
    model_catalog: judgeCatalogModelSchema.optional(),
    model_id: z.string().min(1).max(200),
    endpoint: endpointSchema,
    reasoning_effort: judgeReasoningEffortSchema,
    reasoning_summary: judgeReasoningSummarySchema.default("detailed")
  }).strict(),
  budgets: z.object({
    case_timeout_ms: caseTimeoutMsSchema,
    evaluator_max_output_bytes: positiveSafeIntegerSchema,
    memory_mb: positiveSafeIntegerSchema,
    pids_limit: positiveSafeIntegerSchema
  }).strict(),
  judge_image: resolvedImageRefSchema
}).strict();

export type WorkerCaseInput = z.infer<typeof workerInputSchema>;
export type JudgeCaseInput = z.infer<typeof judgeInputSchema>;

export function workerInput(input: Omit<WorkerCaseInput, "format">): WorkerCaseInput {
  return workerInputSchema.parse({ format: WORKER_INPUT_FORMAT, ...input });
}

export function judgeInput(input: Omit<z.input<typeof judgeInputSchema>, "format">): JudgeCaseInput {
  return judgeInputSchema.parse({ format: JUDGE_INPUT_FORMAT, ...input });
}
