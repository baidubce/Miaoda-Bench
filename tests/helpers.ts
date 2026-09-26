import { promises as fs } from "node:fs";
import path from "node:path";
import { loadOfficialDataset } from "../src/benchmark.js";
import {
  commitJudgeManifest,
  commitRolloutManifest,
  judgeCasePaths,
  rolloutCasePaths,
  validateJudgeManifest,
  type JudgeManifest,
  type RolloutManifest
} from "../src/artifacts/index.js";
import {
  BENCHMARK_VERSION,
  JUDGE_MANIFEST_FORMAT,
  ROLLOUT_MANIFEST_FORMAT,
  judgePolicyForKey,
  type AestheticJudgeResult,
  type BenchCase,
  type JudgeKey,
  type JudgeResult,
  detailedUsabilityJudgeResultSchema
} from "../src/contracts.js";

export const immutableImage = "sha256:" + "a".repeat(64);
const OFFICIAL_CASES = await loadOfficialDataset();
export const vanillaCase = OFFICIAL_CASES.find((value) => value.template_id === "vanilla")!;
export const usabilityJudgeKey = "usability.test" as const;
export const aestheticJudgeKey = "aesthetic.test" as const;

export function usabilityResult(isUsable = true): import("zod").infer<typeof detailedUsabilityJudgeResultSchema> {
  const coreItem = isUsable
    ? {
        function_point: "Complete the primary workflow",
        expected_result: "The user can complete the requested task.",
        actual_result: "The primary workflow completed successfully.",
        passed: true,
        failure_reason: ""
      }
    : {
        function_point: "Complete the primary workflow",
        expected_result: "The user can complete the requested task.",
        actual_result: "The primary workflow was blocked.",
        passed: false,
        failure_reason: "A required interaction did not complete."
      };
  return {
    core_function_tests: {
      total: 1,
      passed: isUsable ? 1 : 0,
      failed: isUsable ? 0 : 1,
      items: [coreItem]
    },
    non_core_function_tests: { total: 0, passed: 0, failed: 0, items: [] },
    rating: isUsable ? "可用" : "不可用",
    rationale: isUsable
      ? "All core tests passed and no more than five non-core tests failed."
      : "A core workflow test failed."
  };
}

export function usabilityModelOutput(result = usabilityResult()) {
  return {
    rating: result.rating === "可用" ? "基本可用" as const : "不可用" as const
  };
}

const aestheticCheckKeys = {
  layout_hierarchy: ["layout_no_focal_point", "layout_first_screen_core_content_missing", "layout_information_overload", "layout_viewport_adaptation_fails"],
  content_quality: ["density_content_void", "density_core_message_unclear", "density_key_content_inaccessible", "density_substance_too_thin", "density_value_proof_missing"],
  color_quality: ["color_no_system", "color_dirty_or_chaotic", "color_context_mismatch", "color_contrast_readability_fails"],
  typography_craft: ["typo_hierarchy_flat", "typo_decision_info_not_emphasized", "typo_typeface_quality_poor", "typo_paragraph_composition_poor"],
  craftsmanship_finish: ["craft_broken_or_placeholder_assets", "craft_spacing_alignment_sloppy", "craft_component_style_inconsistent", "craft_visual_detail_overdone_or_cheap", "craft_media_quality_poor"],
  expressive_aesthetics: ["express_generic_template_pattern", "express_polished_template_without_identity", "express_visual_semantics_weak", "express_visual_style_not_earned_by_content", "express_brand_system_absent", "brand_system_superficial", "express_no_design_intent", "content_design_mismatch", "award_style_surface_only"],
  cross_page_consistency: ["consistency_pc_mobile_different_model", "inner_page_quality_collapses", "consistency_component_style_breaks"],
  global_aesthetic_quality: ["quality_global_cheap_feel", "quality_inconsistent_finish_bar"],
  visual_strengths: ["pos_has_high_quality_visual", "pos_typography_has_craft", "pos_color_palette_deliberate", "pos_distinctive_brand_aesthetic", "pos_ownable_brand_system", "pos_visual_concept_serves_content", "pos_premium_visual_finish", "pos_coherent_art_direction", "pos_complete_brand_visual_system", "pos_content_backed_visual_concept", "pos_award_grade_execution_across_views"]
} as const;

function aestheticDimension(keys: readonly string[], exist: string | undefined): AestheticJudgeResult["dimensions"]["layout_hierarchy"] {
  return {
    checks: Object.fromEntries(keys.map((key) => [key, {
      evidence: exist === key ? "The checklist item was observed in the tested view." : "No clear evidence was observed in the tested views.",
      exist: exist === key ? 1 : 0
    }])),
    suggestions: ["保持当前规则，并继续统一已观察到的页面语言。"]
  } as AestheticJudgeResult["dimensions"]["layout_hierarchy"];
}

export function aestheticResult(isPositive = true): AestheticJudgeResult {
  const negative = isPositive ? undefined : "layout_no_focal_point";
  return {
    access_status: { status: "normal", is_evaluable: 1, evidence: "Desktop and mobile views loaded." },
    top_problem: isPositive ? "继续统一关键页面的视觉规则。" : "首页首屏视觉层级仍需加强。",
    dimensions: {
      layout_hierarchy: aestheticDimension(aestheticCheckKeys.layout_hierarchy, negative),
      content_quality: aestheticDimension(aestheticCheckKeys.content_quality, undefined),
      color_quality: aestheticDimension(aestheticCheckKeys.color_quality, undefined),
      typography_craft: aestheticDimension(aestheticCheckKeys.typography_craft, undefined),
      craftsmanship_finish: aestheticDimension(aestheticCheckKeys.craftsmanship_finish, undefined),
      expressive_aesthetics: aestheticDimension(aestheticCheckKeys.expressive_aesthetics, undefined),
      cross_page_consistency: aestheticDimension(aestheticCheckKeys.cross_page_consistency, undefined),
      global_aesthetic_quality: aestheticDimension(aestheticCheckKeys.global_aesthetic_quality, undefined),
      visual_strengths: aestheticDimension(aestheticCheckKeys.visual_strengths, isPositive ? "pos_distinctive_brand_aesthetic" : undefined)
    } as unknown as AestheticJudgeResult["dimensions"]
  };
}

export function rolloutManifest(caseValue: BenchCase = vanillaCase, modelKey = "model"): RolloutManifest {
  return {
    format: ROLLOUT_MANIFEST_FORMAT,
    benchmark_version: BENCHMARK_VERSION,
    model_key: modelKey,
    attempt_id: "attempt_test",
    case: { case_id: caseValue.case_id, template_id: caseValue.template_id },
    model: {
      model_id: "provider-model",
      endpoint: "https://provider.example/proxy",
      parameters: { reasoning_effort: "provider_default", max_tokens: null, supports_image_input: false }
    },
    budgets: {
      case_timeout_ms: 3_600_000,
      model_timeout_ms: 300_000,
      model_max_attempts: 6,
      max_tool_steps: caseValue.template_id === "vanilla" ? 75 : 150,
      memory_mb: 8_192,
      pids_limit: 1_024
    },
    usage: { tool_steps_used: 1, completion_count: 2 },
    bench_image: immutableImage
  };
}

export async function writeRolloutSlot(root: string, caseValue: BenchCase = vanillaCase, modelKey = "model"): Promise<RolloutManifest> {
  const paths = rolloutCasePaths(root, modelKey, caseValue.case_id);
  await fs.mkdir(path.join(paths.case_dir, "source"), { recursive: true });
  await fs.mkdir(path.join(paths.case_dir, "runtime", "app", ".code-arena"), { recursive: true });
  await fs.writeFile(path.join(paths.case_dir, "source", "index.html"), "<!doctype html><title>source</title>");
  await fs.writeFile(path.join(paths.case_dir, "runtime", "app", "index.html"), "<!doctype html><title>runtime</title>");
  await fs.writeFile(
    path.join(paths.case_dir, "runtime", "app", ".code-arena", "serve-static.mjs"),
    "import http from 'node:http'; http.createServer((_, r) => r.end('ok')).listen(Number(process.env.PORT));\n"
  );
  return commitRolloutManifest(paths.case_dir, rolloutManifest(caseValue, modelKey));
}

export function judgeManifest(
  rollout: RolloutManifest,
  judgeKey: JudgeKey = usabilityJudgeKey,
  result?: JudgeResult
): JudgeManifest {
  const manifest = {
    format: JUDGE_MANIFEST_FORMAT,
    judge_key: judgeKey,
    attempt_id: "attempt_judge",
    evaluator: {
      model_id: "evaluator-model",
      endpoint: "https://judge.example/v1",
      parameters: { reasoning_effort: "high" }
    },
    budgets: {
      case_timeout_ms: 3_600_000,
      evaluator_max_output_bytes: 1_048_576,
      memory_mb: 8_192,
      pids_limit: 1_024
    },
    judge_image: immutableImage,
    rollout,
    result: result ?? (judgePolicyForKey(judgeKey) === "usability"
      ? usabilityResult()
      : aestheticResult())
  };
  return validateJudgeManifest(manifest);
}

export async function writeJudgeSlot(
  root: string,
  rollout: RolloutManifest,
  judgeKey: JudgeKey = usabilityJudgeKey,
  result?: JudgeResult
): Promise<JudgeManifest> {
  const paths = judgeCasePaths(root, judgeKey, rollout.model_key, rollout.case.case_id);
  await fs.mkdir(paths.case_dir, { recursive: true });
  return commitJudgeManifest(paths.case_dir, judgeManifest(rollout, judgeKey, result));
}
