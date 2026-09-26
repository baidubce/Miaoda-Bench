import type { JudgeCatalogModel } from "../../src/judge/model-catalog.js";

export const catalogModel: JudgeCatalogModel = {
  slug: "evaluator-model", display_name: "Fixture evaluator", description: "Local catalog test",
  base_instructions: "CATALOG_PROBE_INSTRUCTIONS: Return only the requested JSON rating.",
  default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "high", description: "High" }],
  shell_type: "shell_command", visibility: "list", supported_in_api: true, priority: 1,
  supports_reasoning_summaries: true, default_reasoning_summary: "none",
  support_verbosity: true, default_verbosity: "low", apply_patch_tool_type: "freeform",
  truncation_policy: { mode: "tokens", limit: 10000 }, supports_parallel_tool_calls: true,
  supports_image_detail_original: true, context_window: 272000, max_context_window: 272000,
  effective_context_window_percent: 95, experimental_supported_tools: [], input_modalities: ["text", "image"]
};
