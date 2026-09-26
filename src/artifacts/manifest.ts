import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  BENCHMARK_VERSION,
  JUDGE_MANIFEST_FORMAT,
  ROLLOUT_MANIFEST_FORMAT,
  attemptIdSchema,
  aestheticJudgeKeySchema,
  aestheticJudgeResultSchema,
  caseTimeoutMsSchema,
  caseIdSchema,
  endpointSchema,
  judgeReasoningEffortSchema,
  judgeReasoningSummarySchema,
  judgeMetadataSchema,
  modelKeySchema,
  nodeTimerMsSchema,
  positiveSafeIntegerSchema,
  resolvedImageRefSchema,
  rolloutReasoningEffortSchema,
  templateIdSchema,
  usabilityJudgeKeySchema,
  usabilityJudgeResultSchema
} from "../contracts.js";
import { writeJsonAtomic, type FileOwner } from "../rollout/utils/atomic.js";
import { templateRuntimeContract } from "../runtime/template-contract.js";
import { inspectSqliteSnapshot } from "./sqlite.js";

const caseIdentitySchema = z.object({ case_id: caseIdSchema, template_id: templateIdSchema }).strict();

export const rolloutManifestSchema = z.object({
  format: z.literal(ROLLOUT_MANIFEST_FORMAT),
  benchmark_version: z.literal(BENCHMARK_VERSION),
  model_key: modelKeySchema,
  attempt_id: attemptIdSchema,
  case: caseIdentitySchema,
  model: z.object({
    model_id: z.string().min(1).max(200),
    endpoint: endpointSchema,
    parameters: z.object({
      reasoning_effort: rolloutReasoningEffortSchema,
      max_tokens: positiveSafeIntegerSchema.nullable(),
      supports_image_input: z.boolean()
    }).strict()
  }).strict(),
  budgets: z.object({
    case_timeout_ms: caseTimeoutMsSchema,
    model_timeout_ms: nodeTimerMsSchema,
    model_max_attempts: positiveSafeIntegerSchema,
    max_tool_steps: positiveSafeIntegerSchema,
    memory_mb: positiveSafeIntegerSchema,
    pids_limit: positiveSafeIntegerSchema
  }).strict(),
  usage: z.object({
    tool_steps_used: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    completion_count: positiveSafeIntegerSchema
  }).strict(),
  bench_image: resolvedImageRefSchema
}).strict().superRefine((value, context) => {
  if (value.usage.tool_steps_used > value.budgets.max_tool_steps) {
    context.addIssue({ code: "custom", path: ["usage", "tool_steps_used"], message: "must not exceed max_tool_steps" });
  }
});

const judgeManifestBaseSchema = z.object({
  format: z.literal(JUDGE_MANIFEST_FORMAT),
  attempt_id: attemptIdSchema,
  evaluator: z.object({
    model_id: z.string().min(1).max(200),
    endpoint: endpointSchema,
    parameters: z.object({
      reasoning_effort: judgeReasoningEffortSchema,
      reasoning_summary: judgeReasoningSummarySchema.optional(),
      model_catalog_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional()
    }).strict()
  }).strict(),
  budgets: z.object({
    case_timeout_ms: caseTimeoutMsSchema,
    evaluator_max_output_bytes: positiveSafeIntegerSchema,
    memory_mb: positiveSafeIntegerSchema,
    pids_limit: positiveSafeIntegerSchema
  }).strict(),
  judge_image: resolvedImageRefSchema,
  judge_metadata: judgeMetadataSchema.optional(),
  rollout: rolloutManifestSchema
}).strict();

export const judgeManifestSchema = z.union([
  judgeManifestBaseSchema.extend({
    judge_key: usabilityJudgeKeySchema,
    result: usabilityJudgeResultSchema
  }),
  judgeManifestBaseSchema.extend({
    judge_key: aestheticJudgeKeySchema,
    result: aestheticJudgeResultSchema
  })
]);

export type RolloutManifest = z.infer<typeof rolloutManifestSchema>;
export type JudgeManifest = z.infer<typeof judgeManifestSchema>;

async function parseJson(filePath: string): Promise<unknown> {
  try { return JSON.parse(await fs.readFile(filePath, "utf8")); }
  catch (error) { throw new Error(`Cannot read manifest: ${error instanceof Error ? error.message : "invalid JSON"}`); }
}

export function validateRolloutManifest(value: unknown): RolloutManifest {
  return rolloutManifestSchema.parse(value);
}

export function validateJudgeManifest(value: unknown): JudgeManifest {
  return judgeManifestSchema.parse(value);
}

export async function readRolloutManifest(filePath: string): Promise<RolloutManifest> {
  return validateRolloutManifest(await parseJson(filePath));
}

export async function readJudgeManifest(filePath: string): Promise<JudgeManifest> {
  return validateJudgeManifest(await parseJson(filePath));
}

async function regularDirectory(directory: string, label: string): Promise<void> {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory()) throw new Error(`${label} must be a directory.`);
}

async function regularFile(filePath: string, label: string): Promise<void> {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile()) throw new Error(`${label} must be a regular file.`);
}

async function exactEntries(caseDir: string, manifestPresent: boolean, sqlite: boolean): Promise<void> {
  const expected = ["source", "runtime", ...(sqlite ? ["database.sqlite"] : []), ...(manifestPresent ? ["manifest.json"] : [])].sort();
  const actual = (await fs.readdir(caseDir)).sort();
  if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
    throw new Error(`Rollout slot must contain exactly: ${expected.join(", ")}.`);
  }
}

async function validateArtifactLayout(
  caseDir: string,
  templateId: RolloutManifest["case"]["template_id"],
  manifestPresent: boolean,
  inspectSqliteContents: boolean
): Promise<void> {
  const contract = templateRuntimeContract(templateId);
  await exactEntries(caseDir, manifestPresent, contract.sqlite);
  const source = path.join(caseDir, "source");
  const runtime = path.join(caseDir, "runtime");
  await regularDirectory(source, "source");
  await regularDirectory(runtime, "runtime");
  const workingDirectory = path.join(runtime, contract.working_directory);
  await regularDirectory(workingDirectory, "runtime working directory");
  if (contract.argv[0] === "node" && contract.argv[1]) {
    await regularFile(path.join(workingDirectory, contract.argv[1]), "runtime entrypoint");
  }
  if (contract.sqlite) {
    const database = path.join(caseDir, "database.sqlite");
    await regularFile(database, "SQLite snapshot");
    if (inspectSqliteContents) await inspectSqliteSnapshot(database);
  }
}

async function assertCredentialFree(
  root: string,
  manifest: unknown,
  prohibitedValues: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  const secrets = prohibitedValues.filter((value) => value.length > 0).map((value) => Buffer.from(value));
  if (secrets.length === 0) return;
  if (secrets.some((secret) => Buffer.from(JSON.stringify(manifest)).includes(secret))) {
    throw new Error("Manifest contains a provider credential.");
  }
  const visit = async (candidate: string): Promise<void> => {
    if (signal?.aborted) throw signal.reason ?? new Error("Artifact validation cancelled.");
    const stat = await fs.lstat(candidate);
    if (stat.isSymbolicLink()) throw new Error("Artifact trees must not contain symbolic links.");
    if (stat.isDirectory()) {
      for (const name of await fs.readdir(candidate)) await visit(path.join(candidate, name));
      return;
    }
    if (!stat.isFile()) throw new Error("Artifact trees must contain only files and directories.");
    const bytes = await fs.readFile(candidate);
    if (secrets.some((secret) => bytes.includes(secret))) throw new Error("Artifact contains a provider credential.");
  };
  for (const name of await fs.readdir(root)) {
    if (signal?.aborted) throw signal.reason ?? new Error("Artifact validation cancelled.");
    if (name !== "manifest.json") await visit(path.join(root, name));
  }
}

export async function commitRolloutManifest(
  caseDir: string,
  value: RolloutManifest,
  prohibitedValues: readonly string[] = [],
  signal?: AbortSignal
): Promise<RolloutManifest> {
  if (signal?.aborted) throw signal.reason ?? new Error("Rollout manifest commit cancelled.");
  const manifest = validateRolloutManifest(value);
  if (path.basename(path.resolve(caseDir)) !== manifest.case.case_id) throw new Error("Rollout case path does not match manifest.");
  await validateArtifactLayout(caseDir, manifest.case.template_id, false, true);
  await assertCredentialFree(caseDir, manifest, prohibitedValues, signal);
  if (signal?.aborted) throw signal.reason ?? new Error("Rollout manifest commit cancelled.");
  await writeJsonAtomic(path.join(caseDir, "manifest.json"), manifest, undefined, signal);
  return manifest;
}

export async function commitJudgeManifest(
  caseDir: string,
  value: JudgeManifest,
  prohibitedValues: readonly string[] = [],
  owner?: FileOwner
): Promise<JudgeManifest> {
  const manifest = validateJudgeManifest(value);
  if (path.basename(path.resolve(caseDir)) !== manifest.rollout.case.case_id) throw new Error("Judge case path does not match manifest.");
  const serialized = JSON.stringify(manifest);
  if (prohibitedValues.some((secret) => secret && serialized.includes(secret))) throw new Error("Judge manifest contains a provider credential.");
  await validateJudgeArtifacts(caseDir, false);
  await assertCredentialFree(caseDir, manifest, prohibitedValues);
  await writeJsonAtomic(path.join(caseDir, "manifest.json"), manifest, owner);
  return manifest;
}

export async function validateJudgeArtifacts(caseDir: string, manifestPresent: boolean): Promise<void> {
  const entries = await fs.readdir(caseDir);
  const allowed = new Set(["evaluator", ...(manifestPresent ? ["manifest.json"] : [])]);
  if (entries.some((entry) => !allowed.has(entry))) throw new Error("Unexpected Judge slot entry.");
  if (entries.includes("evaluator")) {
    const visit = async (candidate: string): Promise<void> => {
      const stat = await fs.lstat(candidate);
      if (stat.isDirectory()) {
        for (const name of await fs.readdir(candidate)) await visit(path.join(candidate, name));
      } else if (!stat.isFile()) throw new Error("Judge artifacts must be regular files or directories.");
    };
    await regularDirectory(path.join(caseDir, "evaluator"), "evaluator");
    await visit(path.join(caseDir, "evaluator"));
  }
}

export async function validateRolloutArtifacts(caseDir: string, manifest: RolloutManifest): Promise<void> {
  await validateArtifactLayout(caseDir, manifest.case.template_id, true, false);
}
