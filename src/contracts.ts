import { isIP } from "node:net";
import { z } from "zod";
import { predictAesthetic } from "./judge/aesthetic.js";

export const BENCHMARK_VERSION = "v0" as const;
export const ROLLOUT_MANIFEST_FORMAT = "code-arena-rollout-manifest@1" as const;
export const JUDGE_MANIFEST_FORMAT = "code-arena-judge-manifest@1" as const;
export const WORKER_INPUT_FORMAT = "code-arena-worker-input@1" as const;
export const JUDGE_INPUT_FORMAT = "code-arena-judge-input@1" as const;

export const templateIdSchema = z.enum(["vanilla", "react-vite-tailwind", "nextjs-sqlite"]);
export const pathKeySchema = z.string()
  .regex(/^[A-Za-z0-9._-]+$/, "must contain only letters, digits, dot, underscore, or hyphen")
  .refine((value) => value !== "." && value !== "..", "must not be . or ..");
export const caseIdSchema = pathKeySchema;
export const modelKeySchema = pathKeySchema;
export type JudgePolicy = "usability" | "aesthetic";
export type UsabilityJudgeKey = `usability.${string}`;
export type AestheticJudgeKey = `aesthetic.${string}`;

export const usabilityJudgeKeySchema = pathKeySchema
  .refine((value) => value.startsWith("usability.") && value.length > "usability.".length,
    "must use usability.<non-empty-profile>")
  .transform((value) => value as UsabilityJudgeKey);
export const aestheticJudgeKeySchema = pathKeySchema
  .refine((value) => value.startsWith("aesthetic.") && value.length > "aesthetic.".length,
    "must use aesthetic.<non-empty-profile>")
  .transform((value) => value as AestheticJudgeKey);
export const judgeKeySchema = z.union([usabilityJudgeKeySchema, aestheticJudgeKeySchema]);
export const attemptIdSchema = pathKeySchema;
export const positiveSafeIntegerSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const NODE_TIMER_MAX_MS = 2_147_483_647;
export const CASE_TIMEOUT_WATCHDOG_GRACE_MS = 60_000;
export const CASE_TIMEOUT_MAX_MS = NODE_TIMER_MAX_MS - CASE_TIMEOUT_WATCHDOG_GRACE_MS;
export const nodeTimerMsSchema = z.number().int().positive().max(NODE_TIMER_MAX_MS);
export const caseTimeoutMsSchema = z.number().int().positive().max(CASE_TIMEOUT_MAX_MS);
export const rolloutReasoningEffortSchema = z.enum([
  "provider_default", "minimal", "low", "medium", "high", "xhigh", "max"
]);
export const judgeReasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const judgeReasoningSummarySchema = z.enum(["auto", "concise", "detailed", "none"]);

export const caseSchema = z.object({
  case_id: caseIdSchema,
  template_id: templateIdSchema,
  query: z.string().max(128_000).refine((value) => value.trim().length > 0, "must contain non-whitespace text"),
  prd: z.string().max(64_000)
}).strict();

export const judgeMetadataSchema = z.object({
  app_type: z.enum(["Web", "Tool", "H5", "Game", "Mobile App", "Mini Program"]),
  has_db: z.boolean()
}).strict();
export type JudgeMetadata = z.infer<typeof judgeMetadataSchema>;

// Dataset metadata stays out of rollout inputs; Judge reads its fields separately.
export const datasetCaseSchema = caseSchema.extend({
  app_type: judgeMetadataSchema.shape.app_type.optional(),
  has_db: judgeMetadataSchema.shape.has_db.optional()
}).strip().transform(({ app_type: _appType, has_db: _hasDb, ...caseValue }) => caseValue);

const environmentNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be an environment variable name");

function validQueryFreeHttpUrl(raw: string): boolean {
  try {
    const value = new URL(raw);
    const authority = raw.match(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/)?.[1];
    return ["http:", "https:"].includes(value.protocol) && authority !== undefined && authority.length > 0 &&
      !authority.includes("@") && !value.username && !value.password && !raw.includes("?") && !raw.includes("#");
  } catch {
    return false;
  }
}

export const endpointSchema = z.string().min(1).max(2_000)
  .refine(validQueryFreeHttpUrl, "must be an HTTP(S) URL without user information, query parameters, or fragments");
export const toolServiceBaseSchema = z.string().min(1).max(2_000)
  .refine(validQueryFreeHttpUrl, "must be an HTTP(S) service base without user information, query parameters, or fragments");
export const imageReferenceSchema = z.string().min(1).max(1_000)
  .refine((value) => value === value.trim() && !/[\r\n\0]/.test(value), "must be a valid image reference");
export const datasetPathSchema = z.string().min(1).max(4_096)
  .refine((value) => value === value.trim() && !/[\r\n\0]/.test(value), "must be a valid dataset path");

const repositoryComponentPattern = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

function validRegistry(value: string): boolean {
  if (value.startsWith("[")) {
    const bracket = value.indexOf("]");
    if (bracket <= 1 || isIP(value.slice(1, bracket)) !== 6) return false;
    return /^$|^:[0-9]+$/.test(value.slice(bracket + 1));
  }
  const [host, port, extra] = value.split(":");
  if (!host || extra || (port !== undefined && !/^[0-9]+$/.test(port))) return false;
  return host.split(".").every((part) => /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(part));
}

function validRepoDigest(value: string): boolean {
  const [name, digest, extra] = value.split("@");
  if (!name || !digest || extra || !/^sha256:[a-f0-9]{64}$/.test(digest)) return false;
  const parts = name.split("/");
  if (parts.some((part) => !part)) return false;
  const repositoryStart = parts.length > 1 && (parts[0]!.includes(".") || parts[0]!.includes(":")) ? 1 : 0;
  if (repositoryStart && !validRegistry(parts[0]!)) return false;
  return parts.slice(repositoryStart).every((part) => repositoryComponentPattern.test(part));
}

export const resolvedImageRefSchema = z.string().refine(
  (value) => /^sha256:[a-f0-9]{64}$/.test(value) || validRepoDigest(value),
  "must be an immutable image ID or repository digest"
);

export const modelConfigSchema = z.object({
  model_id: z.string().trim().min(1).max(200),
  endpoint: endpointSchema,
  supports_image_input: z.boolean(),
  credential_env: environmentNameSchema.default("MODEL_API_KEY"),
  timeout_ms: nodeTimerMsSchema.default(1_800_000),
  max_tokens: positiveSafeIntegerSchema.optional(),
  reasoning_effort: rolloutReasoningEffortSchema.default("provider_default")
}).strict();

export const judgeConfigSchema = z.object({
  model_catalog_json: z.string().trim().min(1).optional(),
  model_id: z.string().trim().min(1).max(200),
  endpoint: endpointSchema,
  credential_env: environmentNameSchema.default("JUDGE_API_KEY"),
  reasoning_effort: z.union([z.literal("auto"), judgeReasoningEffortSchema]).default("auto"),
  reasoning_summary: judgeReasoningSummarySchema.default("detailed")
}).strict();

export const toolEndpointsSchema = z.object({
  web_search: toolServiceBaseSchema.default("https://api.tavily.com"),
  generate_image: toolServiceBaseSchema.default("https://api.openai.com/v1"),
  generate_image_model: z.string().trim().min(1).max(200).default("gpt-image-2")
}).strict().default({
  web_search: "https://api.tavily.com",
  generate_image: "https://api.openai.com/v1",
  generate_image_model: "gpt-image-2"
});

const rolloutRuntimeConfigSchema = z.object({
  concurrency: positiveSafeIntegerSchema.default(1),
  npm_registry: endpointSchema.refine((value) => {
    try { return new URL(value).pathname === "/"; } catch { return false; }
  }, "must be an npm registry root without a path prefix").default("https://registry.npmjs.org"),
  case_timeout_ms: caseTimeoutMsSchema.default(7_200_000),
  model_max_attempts: positiveSafeIntegerSchema.default(6),
  max_tool_steps: positiveSafeIntegerSchema.optional(),
  memory_mb: positiveSafeIntegerSchema.default(8_192),
  pids_limit: positiveSafeIntegerSchema.default(1_024)
}).strict().default({
  concurrency: 1,
  npm_registry: "https://registry.npmjs.org",
  case_timeout_ms: 7_200_000,
  model_max_attempts: 6,
  memory_mb: 8_192,
  pids_limit: 1_024
});

const judgeRuntimeConfigSchema = z.object({
  concurrency: positiveSafeIntegerSchema.default(1),
  case_timeout_ms: caseTimeoutMsSchema.default(7_200_000),
  evaluator_max_output_bytes: positiveSafeIntegerSchema.default(1_048_576),
  memory_mb: positiveSafeIntegerSchema.default(8_192),
  pids_limit: positiveSafeIntegerSchema.default(1_024)
}).strict().default({
  concurrency: 1,
  case_timeout_ms: 7_200_000,
  evaluator_max_output_bytes: 1_048_576,
  memory_mb: 8_192,
  pids_limit: 1_024
});

export const configSchema = z.object({
  models: z.record(pathKeySchema, modelConfigSchema).default({}),
  judges: z.record(judgeKeySchema, judgeConfigSchema).default({}),
  tool_endpoints: toolEndpointsSchema,
  bench_image: imageReferenceSchema.optional(),
  judge_image: imageReferenceSchema.optional(),
  rollout: rolloutRuntimeConfigSchema,
  judge: judgeRuntimeConfigSchema
}).strict();

const boundedJudgeTextSchema = z.string().transform((value) => value.trim()).pipe(
  z.string().min(1).refine((value) => Buffer.byteLength(value, "utf8") <= 8_000, "must not exceed 8000 UTF-8 bytes")
);

const boundedOptionalJudgeTextSchema = z.string().transform((value) => value.trim()).pipe(
  z.string().refine((value) => Buffer.byteLength(value, "utf8") <= 8_000, "must not exceed 8000 UTF-8 bytes")
);
const nonnegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const usabilityTestItemSchema = z.object({
  function_point: boundedJudgeTextSchema,
  expected_result: boundedJudgeTextSchema,
  actual_result: boundedJudgeTextSchema,
  passed: z.boolean(),
  failure_reason: boundedOptionalJudgeTextSchema
}).strict().superRefine((value, context) => {
  if (value.passed && value.failure_reason !== "") {
    context.addIssue({ code: "custom", path: ["failure_reason"], message: "must be empty when passed is true" });
  }
  if (!value.passed && value.failure_reason === "") {
    context.addIssue({ code: "custom", path: ["failure_reason"], message: "must explain a failed test" });
  }
});

function usabilityTestSectionSchema(minItems: number) {
  return z.object({
    total: nonnegativeSafeIntegerSchema,
    passed: nonnegativeSafeIntegerSchema,
    failed: nonnegativeSafeIntegerSchema,
    items: z.array(usabilityTestItemSchema).min(minItems)
  }).strict().superRefine((value, context) => {
    const passed = value.items.filter((item) => item.passed).length;
    const failed = value.items.length - passed;
    if (value.total !== value.items.length) {
      context.addIssue({ code: "custom", path: ["total"], message: "must equal items.length" });
    }
    if (value.passed !== passed) {
      context.addIssue({ code: "custom", path: ["passed"], message: "must equal the number of passed items" });
    }
    if (value.failed !== failed) {
      context.addIssue({ code: "custom", path: ["failed"], message: "must equal the number of failed items" });
    }
  });
}

export const detailedUsabilityJudgeResultSchema = z.object({
  core_function_tests: usabilityTestSectionSchema(1),
  non_core_function_tests: usabilityTestSectionSchema(0),
  rating: z.enum(["不可用", "可用"]),
  rationale: boundedJudgeTextSchema
}).strict().superRefine((value, context) => {
  const expectedRating = value.core_function_tests.failed > 0 ||
    value.non_core_function_tests.failed > 5 ? "不可用" : "可用";
  if (value.rating !== expectedRating) {
    context.addIssue({
      code: "custom",
      path: ["rating"],
      message: `must be ${expectedRating} under the usability rubric`
    });
  }
});

const binaryJudgeValueSchema = z.union([z.literal(0), z.literal(1)]);

export const aestheticCheckResultSchema = z.object({
  evidence: boundedJudgeTextSchema,
  exist: binaryJudgeValueSchema
}).strict();

const aestheticChecklist = {
  layout_hierarchy: [
    "layout_no_focal_point",
    "layout_first_screen_core_content_missing",
    "layout_information_overload",
    "layout_viewport_adaptation_fails"
  ],
  content_quality: [
    "density_content_void",
    "density_core_message_unclear",
    "density_key_content_inaccessible",
    "density_substance_too_thin",
    "density_value_proof_missing"
  ],
  color_quality: [
    "color_no_system",
    "color_dirty_or_chaotic",
    "color_context_mismatch",
    "color_contrast_readability_fails"
  ],
  typography_craft: [
    "typo_hierarchy_flat",
    "typo_decision_info_not_emphasized",
    "typo_typeface_quality_poor",
    "typo_paragraph_composition_poor"
  ],
  craftsmanship_finish: [
    "craft_broken_or_placeholder_assets",
    "craft_spacing_alignment_sloppy",
    "craft_component_style_inconsistent",
    "craft_visual_detail_overdone_or_cheap",
    "craft_media_quality_poor"
  ],
  expressive_aesthetics: [
    "express_generic_template_pattern",
    "express_polished_template_without_identity",
    "express_visual_semantics_weak",
    "express_visual_style_not_earned_by_content",
    "express_brand_system_absent",
    "brand_system_superficial",
    "express_no_design_intent",
    "content_design_mismatch",
    "award_style_surface_only"
  ],
  cross_page_consistency: [
    "consistency_pc_mobile_different_model",
    "inner_page_quality_collapses",
    "consistency_component_style_breaks"
  ],
  global_aesthetic_quality: [
    "quality_global_cheap_feel",
    "quality_inconsistent_finish_bar"
  ],
  visual_strengths: [
    "pos_has_high_quality_visual",
    "pos_typography_has_craft",
    "pos_color_palette_deliberate",
    "pos_distinctive_brand_aesthetic",
    "pos_ownable_brand_system",
    "pos_visual_concept_serves_content",
    "pos_premium_visual_finish",
    "pos_coherent_art_direction",
    "pos_complete_brand_visual_system",
    "pos_content_backed_visual_concept",
    "pos_award_grade_execution_across_views"
  ]
} as const;

type AestheticChecklist = typeof aestheticChecklist;
type ChecklistShape<Keys extends readonly string[]> = {
  [Key in Keys[number]]: typeof aestheticCheckResultSchema;
};

function aestheticChecklistSchema<Keys extends readonly string[]>(keys: Keys) {
  const shape = Object.fromEntries(keys.map((key) => [key, aestheticCheckResultSchema])) as ChecklistShape<Keys>;
  return z.object(shape).strict();
}

function aestheticDimensionSchema<Keys extends readonly string[]>(keys: Keys) {
  return z.object({
    checks: aestheticChecklistSchema(keys),
    suggestions: z.array(boundedJudgeTextSchema).min(1)
  }).strict();
}

export const aestheticDimensionResultSchema = z.object({
  checks: z.record(z.string(), aestheticCheckResultSchema),
  suggestions: z.array(boundedJudgeTextSchema).min(1)
}).strict();

export const aestheticJudgeResultSchema = z.object({
  access_status: z.object({
    status: z.enum(["normal", "partial_failure", "unavailable_blank"]),
    is_evaluable: binaryJudgeValueSchema,
    evidence: boundedJudgeTextSchema
  }).strict(),
  top_problem: boundedJudgeTextSchema,
  dimensions: z.object({
    layout_hierarchy: aestheticDimensionSchema(aestheticChecklist.layout_hierarchy),
    content_quality: aestheticDimensionSchema(aestheticChecklist.content_quality),
    color_quality: aestheticDimensionSchema(aestheticChecklist.color_quality),
    typography_craft: aestheticDimensionSchema(aestheticChecklist.typography_craft),
    craftsmanship_finish: aestheticDimensionSchema(aestheticChecklist.craftsmanship_finish),
    expressive_aesthetics: aestheticDimensionSchema(aestheticChecklist.expressive_aesthetics),
    cross_page_consistency: aestheticDimensionSchema(aestheticChecklist.cross_page_consistency),
    global_aesthetic_quality: aestheticDimensionSchema(aestheticChecklist.global_aesthetic_quality),
    visual_strengths: aestheticDimensionSchema(aestheticChecklist.visual_strengths)
  }).strict()
}).strict().superRefine((value, context) => {
  const unavailable = value.access_status.status === "unavailable_blank";
  if ((value.access_status.is_evaluable === 1) !== !unavailable) {
    context.addIssue({
      code: "custom",
      path: ["access_status", "is_evaluable"],
      message: unavailable ? "must be 0 for unavailable_blank" : "must be 1 for normal or partial_failure"
    });
  }
  if (!unavailable) return;
  for (const [dimensionKey, dimension] of Object.entries(value.dimensions)) {
    for (const [checkKey, check] of Object.entries(dimension.checks)) {
      if (check.exist !== 0) {
        context.addIssue({
          code: "custom",
          path: ["dimensions", dimensionKey, "checks", checkKey, "exist"],
          message: "must be 0 for unavailable_blank"
        });
      }
    }
  }
});

export type AestheticChecklistDimension = keyof AestheticChecklist;

/** Binary positive-screening reward; unavailable pages contribute zero. */
export function aestheticScore(result: AestheticJudgeResult): number {
  return Number(predictAesthetic(result).is_positive);
}

export const usabilityJudgeOutputSchema = z.object({
  rating: z.enum(["不可用", "基本可用", "优秀"])
}).strict();
const legacyUsabilityJudgeOutputSchema = z.object({
  rating: z.enum(["不可用", "可用"])
}).strict();
// Existing sealed results retain their original detailed validation.
export const usabilityJudgeResultSchema = z.union([
  usabilityJudgeOutputSchema, legacyUsabilityJudgeOutputSchema, detailedUsabilityJudgeResultSchema
]);
export const judgeResultSchema = z.union([usabilityJudgeResultSchema, aestheticJudgeResultSchema]);
export const USABILITY_JUDGE_OUTPUT_SCHEMA = z.toJSONSchema(usabilityJudgeOutputSchema, { target: "draft-07" });
export const AESTHETIC_JUDGE_OUTPUT_SCHEMA = z.toJSONSchema(aestheticJudgeResultSchema, { target: "draft-07" });

export function judgePolicyForKey(value: string): JudgePolicy {
  const key = judgeKeySchema.parse(value);
  return key.startsWith("usability.") ? "usability" : "aesthetic";
}

export function judgeResultSchemaForPolicy(policy: JudgePolicy) {
  return policy === "usability" ? usabilityJudgeResultSchema : aestheticJudgeResultSchema;
}

export function judgeOutputSchemaForPolicy(policy: JudgePolicy): object {
  return policy === "usability" ? USABILITY_JUDGE_OUTPUT_SCHEMA : AESTHETIC_JUDGE_OUTPUT_SCHEMA;
}

export type BenchConfig = z.infer<typeof configSchema>;
export type BenchCase = z.infer<typeof caseSchema>;
export type ModelConfig = z.infer<typeof modelConfigSchema>;
export type JudgeConfig = z.infer<typeof judgeConfigSchema>;
export type JudgeResult = z.infer<typeof judgeResultSchema>;
export type JudgeKey = z.infer<typeof judgeKeySchema>;
export type UsabilityJudgeResult = z.infer<typeof usabilityJudgeResultSchema>;
export type AestheticDimensionResult = z.infer<typeof aestheticDimensionResultSchema>;
export type AestheticJudgeResult = z.infer<typeof aestheticJudgeResultSchema>;
export type TemplateId = z.infer<typeof templateIdSchema>;
export type RolloutReasoningEffort = z.infer<typeof rolloutReasoningEffortSchema>;
export type JudgeReasoningEffort = z.infer<typeof judgeReasoningEffortSchema>;
export type ToolName = "read_file" | "create_file" | "edit_file" | "delete_file" | "list_files" |
  "grep_files" | "glob_files" | "install_npm_packages" | "build_project" | "bash" | "build_and_start" |
  "web_search" | "web_fetch" | "fetch_media" | "generate_image";
