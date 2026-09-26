import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { z } from "zod";

// Only model behavior is forwarded. Provider settings, auth and unrelated models are excluded.
export const judgeCatalogModelSchema = z.object({
  slug: z.string().min(1),
  display_name: z.string(),
  description: z.string(),
  base_instructions: z.string().min(1),
  default_reasoning_level: z.string(),
  supported_reasoning_levels: z.array(z.object({ effort: z.string(), description: z.string() })),
  shell_type: z.string(),
  visibility: z.string(),
  supported_in_api: z.boolean(),
  priority: z.number().int(),
  model_messages: z.object({
    instructions_template: z.string(),
    instructions_variables: z.record(z.string(), z.string())
  }).optional(),
  supports_reasoning_summaries: z.boolean(),
  default_reasoning_summary: z.string(),
  support_verbosity: z.boolean(),
  default_verbosity: z.string().nullable(),
  apply_patch_tool_type: z.string().nullable(),
  web_search_tool_type: z.string().optional(),
  truncation_policy: z.object({ mode: z.string(), limit: z.number().int().positive() }),
  supports_parallel_tool_calls: z.boolean(),
  supports_image_detail_original: z.boolean().optional(),
  context_window: z.number().int().positive(),
  max_context_window: z.number().int().positive().optional(),
  effective_context_window_percent: z.number().int().min(1).max(100),
  experimental_supported_tools: z.array(z.string()),
  input_modalities: z.array(z.enum(["text", "image"])),
  supports_search_tool: z.boolean().optional(),
  use_responses_lite: z.boolean().optional()
});
export type JudgeCatalogModel = z.infer<typeof judgeCatalogModelSchema>;

export function selectJudgeCatalogModel(raw: string, modelId: string): JudgeCatalogModel {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("Judge model catalog is not valid JSON."); }
  const catalog = z.object({ models: z.array(z.unknown()) }).safeParse(value);
  if (!catalog.success) throw new Error("Judge model catalog must contain a models array.");
  const matches = catalog.data.models.filter(model => typeof model === "object" && model !== null
    && "slug" in model && model.slug === modelId);
  if (matches.length !== 1) throw new Error("Judge model catalog must contain exactly one entry for the configured model_id.");
  const model = judgeCatalogModelSchema.safeParse(matches[0]);
  if (!model.success) throw new Error("Judge model catalog entry has invalid or missing behavior fields.");
  return model.data;
}

export async function loadJudgeCatalogModel(file: string, modelId: string): Promise<JudgeCatalogModel> {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 5_000_000) throw new Error("Judge model catalog must be a file no larger than 5 MB.");
  return selectJudgeCatalogModel(await fs.readFile(file, "utf8"), modelId);
}

export function judgeCatalogHash(model: JudgeCatalogModel): string {
  return createHash("sha256").update(JSON.stringify(judgeCatalogModelSchema.parse(model))).digest("hex");
}
