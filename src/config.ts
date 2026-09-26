import { promises as fs } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { ZodError } from "zod";
import {
  configSchema,
  judgeKeySchema,
  modelKeySchema,
  type BenchConfig,
  type JudgeConfig,
  type JudgeReasoningEffort,
  type JudgeKey,
  type ModelConfig,
  type RolloutReasoningEffort
} from "./contracts.js";

export interface LoadedConfig { config_path: string; config: BenchConfig }
export interface ResolvedModel {
  model_key: string; model_id: string; endpoint: string; credential: string; timeout_ms: number;
  max_tokens?: number; reasoning_effort: RolloutReasoningEffort; supports_image_input: boolean;
}
export interface ResolvedJudge {
  judge_key: JudgeKey; model_id: string; endpoint: string; credential: string;
  reasoning_effort: JudgeReasoningEffort | "auto"; reasoning_summary: JudgeConfig["reasoning_summary"];
}

function zodMessage(error: ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ");
}

export async function loadConfig(configPath: string): Promise<LoadedConfig> {
  const absolute = path.resolve(configPath);
  let value: unknown;
  try { value = parseYaml(await fs.readFile(absolute, "utf8")); }
  catch (error) { throw new Error(`Could not read bench config: ${error instanceof Error ? error.message : "parse failed"}`); }
  const parsed = configSchema.safeParse(value);
  if (!parsed.success) throw new Error(`Bench config is invalid: ${zodMessage(parsed.error)}`);
  for (const judge of Object.values(parsed.data.judges)) {
    if (judge.model_catalog_json) {
      judge.model_catalog_json = path.resolve(path.dirname(absolute), judge.model_catalog_json);
    }
  }
  return { config_path: absolute, config: parsed.data };
}

function requiredCredential(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Credential environment variable ${name} is not set.`);
  return value;
}

export function configuredModel(config: BenchConfig, modelKey: string): ModelConfig {
  const key = modelKeySchema.parse(modelKey);
  if (!Object.hasOwn(config.models, key)) throw new Error(`Rollout model key ${key} is not configured.`);
  return config.models[key]!;
}

export function configuredJudge(config: BenchConfig, judgeKey: string): JudgeConfig {
  const key = judgeKeySchema.parse(judgeKey);
  if (!Object.hasOwn(config.judges, key)) throw new Error(`Judge key ${key} is not configured.`);
  return config.judges[key]!;
}

export function resolveModel(modelKey: string, config: ModelConfig, env: Record<string, string | undefined> = process.env): ResolvedModel {
  return {
    model_key: modelKeySchema.parse(modelKey), model_id: config.model_id, endpoint: config.endpoint,
    credential: requiredCredential(env, config.credential_env), timeout_ms: config.timeout_ms,
    ...(config.max_tokens === undefined ? {} : { max_tokens: config.max_tokens }), reasoning_effort: config.reasoning_effort,
    supports_image_input: config.supports_image_input
  };
}

export function resolveJudge(judgeKey: string, config: JudgeConfig, env: Record<string, string | undefined> = process.env): ResolvedJudge {
  return {
    judge_key: judgeKeySchema.parse(judgeKey), model_id: config.model_id, endpoint: config.endpoint,
    credential: requiredCredential(env, config.credential_env), reasoning_effort: config.reasoning_effort,
    reasoning_summary: config.reasoning_summary
  };
}
