import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadDataset, loadOfficialDataset, parseDataset } from "../src/benchmark.js";
import { judgeInput, judgeInputSchema, workerInput, workerInputSchema } from "../src/case-inputs.js";
import { configuredJudge, configuredModel, loadConfig, resolveModel } from "../src/config.js";
import {
  CASE_TIMEOUT_MAX_MS,
  NODE_TIMER_MAX_MS,
  aestheticJudgeResultSchema,
  configSchema,
  endpointSchema,
  aestheticScore,
  judgeKeySchema,
  toolServiceBaseSchema,
  usabilityJudgeOutputSchema,
  usabilityJudgeResultSchema,
  detailedUsabilityJudgeResultSchema
} from "../src/contracts.js";
import {
  aestheticResult,
  immutableImage,
  rolloutManifest,
  usabilityJudgeKey,
  usabilityResult,
  usabilityModelOutput,
  vanillaCase
} from "./helpers.js";

const roots: string[] = [];
const OFFICIAL_CASES = await loadOfficialDataset();
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))));

describe("v0 dataset and config contracts", () => {
  it("loads one immutable official row per case without rewriting strings", () => {
    expect(OFFICIAL_CASES).toHaveLength(184);
    expect(new Set(OFFICIAL_CASES.map((value) => value.case_id)).size).toBe(OFFICIAL_CASES.length);
    expect(new Set(OFFICIAL_CASES.map((value) => value.template_id))).toEqual(
      new Set(["vanilla", "react-vite-tailwind", "nextjs-sqlite"])
    );
    for (const caseValue of OFFICIAL_CASES) {
      expect(Object.keys(caseValue).sort()).toEqual(["case_id", "prd", "query", "template_id"]);
    }
    const parsed = parseDataset('{"case_id":"case-1","template_id":"vanilla","query":"  keep spaces  ","prd":""}\n');
    expect(parsed[0]!.query).toBe("  keep spaces  ");
    for (const required of ["case_id", "template_id", "query", "prd"]) {
      const row: Record<string, string> = {
        case_id: "case-3", template_id: "vanilla", query: "build", prd: "requirements"
      };
      delete row[required];
      expect(() => parseDataset(JSON.stringify(row))).toThrow("invalid");
    }
    expect(() => parseDataset('{"case_id":"case-1","template_id":"vanilla","query":"x","prd":""}\n{"case_id":"case-1","template_id":"vanilla","query":"y","prd":""}')).toThrow("duplicates");
    expect(() => parseDataset('{"case_id":"case-1","template_id":"vanilla","query":"   ","prd":""}')).toThrow("non-whitespace");
    expect(parseDataset(JSON.stringify({
      case_id: "custom-case", template_id: "vanilla", query: "replacement", prd: ""
    }))).toEqual([{
      case_id: "custom-case", template_id: "vanilla", query: "replacement", prd: ""
    }]);
  });

  it("loads the full English dataset including queries longer than 64000 characters", async () => {
    const cases = await loadDataset(path.join(process.cwd(), "benchmark", "v0", "dataset_en.jsonl"));
    expect(cases).toHaveLength(184);
    expect(cases.find((value) => value.case_id === "miaoda_165")?.query.length).toBeGreaterThan(64_000);
  });

  it("accepts queries up to 128000 characters while keeping the PRD limit at 64000", () => {
    const row = { ...vanillaCase, query: "q".repeat(128_000), prd: "p".repeat(64_000) };
    expect(parseDataset(JSON.stringify(row))).toEqual([row]);
    expect(() => parseDataset(JSON.stringify({ ...row, query: row.query + "q" }))).toThrow("query:");
    expect(() => parseDataset(JSON.stringify({ ...row, prd: row.prd + "p" }))).toThrow("prd:");
  });

  it("ignores extra dataset fields without adding them to rollout inputs", () => {
    const base = { case_id: "metadata-case", template_id: "vanilla", query: "build", prd: "" };
    expect(parseDataset(JSON.stringify({
      ...base, query_difficulty: "D3", l_level: "L2", task_image: "reference.png"
    }))).toEqual([base]);
  });

  it("validates dataset Judge metadata without adding it to rollout inputs", () => {
    const base = { case_id: "metadata-case", template_id: "vanilla", query: "build", prd: "" };
    expect(parseDataset(JSON.stringify({ ...base, app_type: "Game", has_db: false }))).toEqual([base]);
    for (const metadata of [{ app_type: "unknown" }, { has_db: "false" }]) {
      expect(() => parseDataset(JSON.stringify({ ...base, ...metadata }))).toThrow("invalid");
    }
  });

  it("accepts endpoint path prefixes and rejects user information, queries, and fragments", () => {
    expect(endpointSchema.parse("https://provider.example/proxy/v1")).toBe("https://provider.example/proxy/v1");
    expect(toolServiceBaseSchema.parse("http://tools.example/proxy/v1///")).toContain("/proxy/v1///");
    for (const invalid of [
      "ftp://provider.example",
      "https://user:pass@provider.example",
      "https://@provider.example",
      "https:///user:pass@provider.example/path",
      "http:///internal.example/path",
      "https:////evil.example/api",
      "https://provider.example?",
      "https://provider.example?region=cn",
      "https://provider.example/#token",
      "https://provider.example#",
      "https://provider.example/v1?api_key=secret",
      "https://provider.example/v1?x-api-key=secret",
      "https://provider.example/v1?key=secret"
    ]) {
      expect(endpointSchema.safeParse(invalid).success, invalid).toBe(false);
      expect(toolServiceBaseSchema.safeParse(invalid).success, invalid).toBe(false);
    }
    expect(endpointSchema.parse("https://provider.example/path/%40/%3F/%23")).toContain("%40/%3F/%23");
  });

  it("keeps rollout and Judge execution config independent and strict", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-config-"));
    roots.push(root);
    const file = path.join(root, "config.yaml");
    await fs.writeFile(file, [
      "models:",
      "  local:",
      "    model_id: provider-model",
      "    endpoint: https://provider.example/v1",
      "    supports_image_input: false",
      "bench_image: code-arena-bench:local",
      "rollout:",
      "  concurrency: 2"
    ].join("\n"));
    const loaded = await loadConfig(file);
    expect(loaded.config.judges).toEqual({});
    expect(loaded.config).not.toHaveProperty("dataset");
    expect(loaded.config.judge.case_timeout_ms).toBe(7_200_000);
    expect(configSchema.parse({}).judge.case_timeout_ms).toBe(7_200_000);
    expect(configSchema.parse({ judge: {} }).judge.case_timeout_ms).toBe(7_200_000);
    expect(configSchema.parse({ judge: { case_timeout_ms: 60_000 } }).judge.case_timeout_ms).toBe(60_000);
    expect(loaded.config.rollout.concurrency).toBe(2);
    expect(loaded.config.rollout.case_timeout_ms).toBe(7_200_000);
    expect(configSchema.parse({}).rollout.case_timeout_ms).toBe(7_200_000);
    expect(configSchema.parse({}).rollout.npm_registry).toBe("https://registry.npmjs.org");
    expect(loaded.config.rollout.npm_registry).toBe("https://registry.npmjs.org");
    expect(loaded.config.models.local?.timeout_ms).toBe(1_800_000);
    expect(loaded.config.models.local?.reasoning_effort).toBe("provider_default");
    expect(loaded.config.tool_endpoints).toEqual({
      web_search: "https://api.tavily.com",
      generate_image: "https://api.openai.com/v1",
      generate_image_model: "gpt-image-2"
    });
    expect(configSchema.parse({ rollout: { concurrency: 129 } }).rollout.concurrency).toBe(129);
    expect(resolveModel("local", configuredModel(loaded.config, "local"), { MODEL_API_KEY: "k" }))
      .toMatchObject({ credential: "k", supports_image_input: false });
    expect(() => configuredModel(loaded.config, "toString")).toThrow("not configured");
    expect(() => configuredJudge(loaded.config, "usability.constructor")).toThrow("not configured");
    expect(configSchema.safeParse({ unknown: true }).success).toBe(false);
    expect(configSchema.safeParse({ dataset: "benchmark/v0/dataset.jsonl" }).success).toBe(false);
    expect(configSchema.safeParse({
      models: {
        legacy: {
          model_id: "model", endpoint: "https://provider.example/v1",
          supports_image_input: false, reasoning_effort: "none"
        }
      }
    }).success).toBe(false);
    expect(configSchema.parse({
      judges: {
        "usability.default": { model_id: "evaluator", endpoint: "https://judge.example/v1" }
      }
    }).judges["usability.default"]?.reasoning_effort).toBe("auto");
    expect(configSchema.safeParse({
      judges: {
        "usability.invalid": {
          model_id: "evaluator", endpoint: "https://judge.example/v1", reasoning_effort: "provider_default"
        }
      }
    }).success).toBe(false);
    expect(configSchema.safeParse({
      models: { missing: { model_id: "model", endpoint: "https://provider.example/v1" } }
    }).success).toBe(false);
    expect(configSchema.safeParse({
      models: {
        invalid: {
          model_id: "model", endpoint: "https://provider.example/v1", supports_image_input: "false"
        }
      }
    }).success).toBe(false);
    expect(configSchema.safeParse({
      judges: { legacy: { model_id: "evaluator", endpoint: "https://judge.example/v1" } }
    }).success).toBe(false);
    expect(configSchema.safeParse({
      judges: {
        "usability.extra": {
          model_id: "evaluator", endpoint: "https://judge.example/v1", supports_image_input: false
        }
      }
    }).success).toBe(false);
  });

  it("accepts only credential-free HTTP(S) npm registry roots", () => {
    for (const npm_registry of ["https://registry.npmmirror.com", "http://127.0.0.1:4873/"]) {
      expect(configSchema.parse({ rollout: { npm_registry } }).rollout.npm_registry).toBe(npm_registry);
    }
    for (const npm_registry of [
      "ftp://registry.example", "https://@registry.example", "https://user:pass@registry.example",
      "https://registry.example?", "https://registry.example#", "https://registry.example/prefix/"
    ]) {
      expect(configSchema.safeParse({ rollout: { npm_registry } }).success, npm_registry).toBe(false);
    }
  });

  it("bounds only timer-backed configuration and case input fields", () => {
    const config = configSchema.parse({
      models: {
        bounded: {
          model_id: "model", endpoint: "https://provider.example/v1",
          supports_image_input: false, timeout_ms: NODE_TIMER_MAX_MS
        }
      },
      rollout: { case_timeout_ms: CASE_TIMEOUT_MAX_MS, concurrency: NODE_TIMER_MAX_MS + 1 },
      judge: { case_timeout_ms: CASE_TIMEOUT_MAX_MS }
    });
    expect(config.models.bounded?.timeout_ms).toBe(NODE_TIMER_MAX_MS);
    expect(config.rollout.case_timeout_ms).toBe(CASE_TIMEOUT_MAX_MS);
    expect(config.rollout.concurrency).toBe(NODE_TIMER_MAX_MS + 1);
    expect(configSchema.safeParse({
      models: {
        invalid: {
          model_id: "model", endpoint: "https://provider.example/v1",
          supports_image_input: false, timeout_ms: NODE_TIMER_MAX_MS + 1
        }
      }
    }).success).toBe(false);
    expect(configSchema.safeParse({ rollout: { case_timeout_ms: CASE_TIMEOUT_MAX_MS + 1 } }).success).toBe(false);
    expect(configSchema.safeParse({ judge: { case_timeout_ms: CASE_TIMEOUT_MAX_MS + 1 } }).success).toBe(false);

    const worker = workerInput({
      attempt_id: "attempt_worker_timer",
      case: vanillaCase,
      model: {
        model_key: "model", model_id: "provider-model", endpoint: "https://provider.example/v1",
        supports_image_input: false, timeout_ms: NODE_TIMER_MAX_MS, max_tokens: null,
        reasoning_effort: "provider_default"
      },
      budgets: {
        case_timeout_ms: CASE_TIMEOUT_MAX_MS, model_max_attempts: 1, max_tool_steps: 1,
        memory_mb: 512, pids_limit: 64
      },
      bench_image: immutableImage
    });
    expect(workerInputSchema.safeParse({
      ...worker, model: { ...worker.model, timeout_ms: NODE_TIMER_MAX_MS + 1 }
    }).success).toBe(false);
    expect(workerInputSchema.safeParse({
      ...worker, budgets: { ...worker.budgets, case_timeout_ms: CASE_TIMEOUT_MAX_MS + 1 }
    }).success).toBe(false);

    const judge = judgeInput({
      attempt_id: "attempt_judge_timer",
      case: vanillaCase,
      rollout: rolloutManifest(),
      evaluator: {
        judge_key: usabilityJudgeKey, model_id: "judge-model", endpoint: "https://judge.example/v1",
        reasoning_effort: "none"
      },
      budgets: {
        case_timeout_ms: CASE_TIMEOUT_MAX_MS, evaluator_max_output_bytes: 10_000, memory_mb: 512, pids_limit: 64
      },
      judge_image: immutableImage
    });
    expect(judgeInputSchema.safeParse({
      ...judge, budgets: { ...judge.budgets, case_timeout_ms: CASE_TIMEOUT_MAX_MS + 1 }
    }).success).toBe(false);
  });

  it("requires policy-prefixed Judge keys", () => {
    expect(judgeKeySchema.parse("usability.gpt-5-5")).toBe("usability.gpt-5-5");
    expect(judgeKeySchema.parse("aesthetic.gpt-5-5")).toBe("aesthetic.gpt-5-5");
    for (const invalid of ["judge", "usability.", "aesthetic.", "other.profile"]) {
      expect(judgeKeySchema.safeParse(invalid).success, invalid).toBe(false);
    }
  });

  it("rejects endpoint queries in Worker and Judge inputs", () => {
    const rollout = rolloutManifest();
    expect(() => workerInput({
      attempt_id: "attempt_worker_endpoint",
      case: vanillaCase,
      model: {
        model_key: "model",
        model_id: "provider-model",
        endpoint: "https://provider.example/v1?key=worker-secret",
        supports_image_input: false,
        timeout_ms: 1_000,
        max_tokens: null,
        reasoning_effort: "provider_default"
      },
      budgets: {
        case_timeout_ms: 10_000,
        model_max_attempts: 1,
        max_tool_steps: 1,
        memory_mb: 512,
        pids_limit: 64
      },
      bench_image: immutableImage
    })).toThrow();
    expect(() => judgeInput({
      attempt_id: "attempt_judge_endpoint",
      case: vanillaCase,
      rollout,
      evaluator: {
        judge_key: usabilityJudgeKey,
        model_id: "judge-model",
        endpoint: "https://judge.example/v1?key=judge-secret",
        reasoning_effort: "none"
      },
      budgets: {
        case_timeout_ms: 10_000,
        evaluator_max_output_bytes: 10_000,
        memory_mb: 512,
        pids_limit: 64
      },
      judge_image: immutableImage
    })).toThrow();
  });

  it("requires an explicit image capability in Worker input", () => {
    const input = workerInput({
      attempt_id: "attempt_worker_capability",
      case: vanillaCase,
      model: {
        model_key: "model",
        model_id: "provider-model",
        endpoint: "https://provider.example/v1",
        supports_image_input: true,
        timeout_ms: 1_000,
        max_tokens: null,
        reasoning_effort: "provider_default"
      },
      budgets: {
        case_timeout_ms: 10_000,
        model_max_attempts: 1,
        max_tool_steps: 1,
        memory_mb: 512,
        pids_limit: 64
      },
      bench_image: immutableImage
    });
    expect(input.model.supports_image_input).toBe(true);
    const legacyInput = structuredClone(input) as unknown as { model: Record<string, unknown> };
    delete legacyInput.model.supports_image_input;
    expect(workerInputSchema.safeParse(legacyInput).success).toBe(false);
  });

  it("keeps Rollout and Judge reasoning efforts distinct in case inputs", () => {
    const rollout = rolloutManifest();
    const worker = workerInput({
      attempt_id: "attempt_worker_reasoning",
      case: vanillaCase,
      model: {
        model_key: "model", model_id: "provider-model", endpoint: "https://provider.example/v1",
        supports_image_input: false, timeout_ms: 1_000, max_tokens: null,
        reasoning_effort: "provider_default"
      },
      budgets: {
        case_timeout_ms: 10_000, model_max_attempts: 1, max_tool_steps: 1, memory_mb: 512, pids_limit: 64
      },
      bench_image: immutableImage
    });
    expect(worker.model).toMatchObject({ reasoning_effort: "provider_default", max_tokens: null });
    expect(workerInputSchema.safeParse({
      ...worker, model: { ...worker.model, reasoning_effort: "none" }
    }).success).toBe(false);

    const judge = judgeInput({
      attempt_id: "attempt_judge_reasoning",
      case: vanillaCase,
      rollout,
      evaluator: {
        judge_key: usabilityJudgeKey, model_id: "judge-model", endpoint: "https://judge.example/v1",
        reasoning_effort: "none"
      },
      budgets: { case_timeout_ms: 10_000, evaluator_max_output_bytes: 10_000, memory_mb: 512, pids_limit: 64 },
      judge_image: immutableImage
    });
    expect(judge.evaluator.reasoning_effort).toBe("none");
    expect(judgeInputSchema.safeParse({
      ...judge, evaluator: { ...judge.evaluator, reasoning_effort: "provider_default" }
    }).success).toBe(false);
  });

  it("accepts only the new usability rating output", () => {
    const output = usabilityModelOutput();
    expect(usabilityJudgeOutputSchema.parse(output)).toEqual(output);
    for (const rating of ["不可用", "基本可用", "优秀"]) {
      expect(usabilityJudgeOutputSchema.parse({ rating })).toEqual({ rating });
    }
    expect(usabilityJudgeOutputSchema.safeParse({ rating: "可用" }).success).toBe(false);
    expect(usabilityJudgeResultSchema.parse({ rating: "可用" })).toEqual({ rating: "可用" });
    expect(usabilityJudgeOutputSchema.safeParse(usabilityResult()).success).toBe(false);
    expect(usabilityJudgeOutputSchema.safeParse({ ...output, core_function_tests: { items: [] } }).success).toBe(false);
    expect(usabilityJudgeOutputSchema.safeParse({
      rating: "unknown"
    }).success).toBe(false);
  });

  it("normalizes bounded policy-specific evidence and enforces aesthetic access invariants", () => {
    const usability = usabilityResult();
    expect(detailedUsabilityJudgeResultSchema.parse({ ...usability, rationale: "  evidence  " }).rationale).toBe("evidence");
    expect(usabilityJudgeResultSchema.safeParse({ ...usability, rating: "excellent" }).success).toBe(false);
    expect(usabilityJudgeResultSchema.safeParse({ ...usability, rationale: "界".repeat(2_667) }).success).toBe(false);
    expect(usabilityJudgeResultSchema.safeParse({
      ...usability,
      core_function_tests: { ...usability.core_function_tests, failed: 1 }
    }).success).toBe(false);
    expect(usabilityJudgeResultSchema.safeParse({ ...usability, rating: "不可用" }).success).toBe(false);
    expect(usabilityJudgeResultSchema.safeParse({
      ...usability,
      database_verification: {
        expected: true,
        found: true,
        create: "passed",
        read: "passed",
        update: "passed",
        delete: "passed",
        evidence: "Legacy database evidence."
      }
    }).success).toBe(false);
    const unusable = usabilityResult(false);
    expect(usabilityJudgeResultSchema.parse(unusable).rating).toBe("不可用");
    expect(usabilityJudgeResultSchema.safeParse({ ...unusable, rating: "可用" }).success).toBe(false);
    const failedItem = {
      function_point: "Use an auxiliary control",
      expected_result: "The control responds.",
      actual_result: "The control did not respond.",
      passed: false,
      failure_reason: "No visible response."
    };
    const sixNonCoreFailures = {
      ...usability,
      non_core_function_tests: { total: 6, passed: 0, failed: 6, items: Array(6).fill(failedItem) },
      rating: "不可用" as const
    };
    expect(usabilityJudgeResultSchema.parse(sixNonCoreFailures).rating).toBe("不可用");
    expect(usabilityJudgeResultSchema.safeParse({ ...sixNonCoreFailures, rating: "可用" }).success).toBe(false);
    expect(usabilityJudgeResultSchema.parse({
      ...usability,
      non_core_function_tests: { total: 5, passed: 0, failed: 5, items: Array(5).fill(failedItem) }
    }).rating).toBe("可用");
    expect(aestheticScore(aestheticJudgeResultSchema.parse(aestheticResult()))).toBe(0);

    const negativeWithStrength = aestheticResult();
    negativeWithStrength.dimensions.layout_hierarchy.checks.layout_no_focal_point.exist = 1;
    expect(aestheticScore(aestheticJudgeResultSchema.parse(negativeWithStrength))).toBe(0);

    const noStrength = aestheticResult();
    for (const check of Object.values(noStrength.dimensions.visual_strengths.checks)) check.exist = 0;
    expect(aestheticScore(aestheticJudgeResultSchema.parse(noStrength))).toBe(0);

    const unavailable = aestheticResult(false);
    unavailable.access_status = { status: "unavailable_blank", is_evaluable: 0, evidence: "The app rendered no readable content." };
    for (const dimension of Object.values(unavailable.dimensions)) {
      for (const check of Object.values(dimension.checks)) check.exist = 0;
    }
    expect(aestheticScore(aestheticJudgeResultSchema.parse(unavailable))).toBe(0);
    expect(aestheticJudgeResultSchema.safeParse({ ...unavailable, is_positive: true }).success).toBe(false);
    expect(aestheticJudgeResultSchema.safeParse({
      ...aestheticResult(), access_status: { status: "partial_failure", is_evaluable: 0, evidence: "One page failed." }
    }).success).toBe(false);
    expect(aestheticJudgeResultSchema.safeParse({
      ...unavailable,
      dimensions: {
        ...unavailable.dimensions,
        layout_hierarchy: {
          ...unavailable.dimensions.layout_hierarchy,
          checks: {
            ...unavailable.dimensions.layout_hierarchy.checks,
            layout_no_focal_point: { evidence: "Not visible.", exist: 1 }
          }
        }
      }
    }).success).toBe(false);
    expect(aestheticJudgeResultSchema.safeParse({ ...aestheticResult(), extra: true }).success).toBe(false);
  });
});
