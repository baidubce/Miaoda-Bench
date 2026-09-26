import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rolloutCasePaths } from "../src/artifacts/index.js";
import { judgeInput } from "../src/case-inputs.js";
import { AESTHETIC_JUDGE_OUTPUT_SCHEMA, USABILITY_JUDGE_OUTPUT_SCHEMA } from "../src/contracts.js";
import { runJudgeCase } from "../src/judge/case.js";
import { evaluatorInput, parseEvaluatorResult, runCodexEvaluator } from "../src/judge/evaluator.js";
import { readPromptTemplate } from "../src/prompts.js";
import {
  aestheticJudgeKey,
  aestheticResult,
  immutableImage,
  usabilityJudgeKey,
  vanillaCase,
  writeRolloutSlot
} from "./helpers.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function writeJudgeInput(
  root: string,
  rollout: Awaited<ReturnType<typeof writeRolloutSlot>>,
  caseTimeoutMs: number
): Promise<{ inputPath: string; outputDir: string }> {
  const inputPath = path.join(root, "judge-input.json");
  const outputDir = path.join(root, "judge-output", vanillaCase.case_id);
  const input = judgeInput({
    attempt_id: "attempt_judge_contract",
    case: vanillaCase,
    rollout,
    evaluator: {
      judge_key: usabilityJudgeKey,
      model_id: "evaluator-model",
      endpoint: "https://judge.example/v1",
      reasoning_effort: "high"
    },
    budgets: {
      case_timeout_ms: caseTimeoutMs,
      evaluator_max_output_bytes: 10_000,
      memory_mb: 8_192,
      pids_limit: 1_024
    },
    judge_image: immutableImage
  });
  await fs.writeFile(inputPath, JSON.stringify(input));
  return { inputPath, outputDir };
}

describe("direct Codex Judge contract", () => {
  it("parses the final usability JSON line and validates aesthetic JSON independently", () => {
    for (const rating of ["基本可用", "优秀"]) {
      expect(parseEvaluatorResult(`## 核心功能测试\n| 功能 | 通过 |\n\n${JSON.stringify({ rating })}\r\n`, usabilityJudgeKey))
        .toEqual({ rating });
    }
    expect(parseEvaluatorResult('{"rating":"不可用"}', usabilityJudgeKey)).toEqual({ rating: "不可用" });
    for (const text of [
      '{"rating":"优秀"}\nextra', '```json\n{"rating":"优秀"}\n```',
      '{"rating":"maybe"}', '{"rating":"优秀","extra":1}', '{}', '{"rating":"可用"}'
    ]) expect(() => parseEvaluatorResult(text, usabilityJudgeKey)).toThrow("invalid");
    const aesthetic = aestheticResult();
    expect(parseEvaluatorResult(JSON.stringify(aesthetic), aestheticJudgeKey)).toEqual(aesthetic);
    expect(() => parseEvaluatorResult('{"rating":"可用"}', aestheticJudgeKey)).toThrow("invalid");
    expect(() => parseEvaluatorResult(JSON.stringify(aesthetic), usabilityJudgeKey)).toThrow("invalid");
    aesthetic.dimensions.layout_hierarchy.checks.layout_no_focal_point.exist = 2 as 0;
    expect(() => parseEvaluatorResult(JSON.stringify(aesthetic), aestheticJudgeKey)).toThrow("invalid");
  });
  it("keeps usability and aesthetic prompts and output schemas independent", () => {
    for (const policy of ["usability", "aesthetic"]) {
      const template = readPromptTemplate(`judge/${policy}.jinja`);
      expect(template).toContain("{{target_url}}");
      expect(template).toContain("{{user_query}}");
      expect(template).not.toMatch(/\{\{(?:url|query)\}\}/);
    }
    const usabilityInput = evaluatorInput(vanillaCase, "http://127.0.0.1:3000", usabilityJudgeKey);
    const aestheticInput = evaluatorInput(vanillaCase, "http://127.0.0.1:3000", aestheticJudgeKey);
    expect(usabilityInput).toContain(vanillaCase.query);
    expect(usabilityInput).toContain(vanillaCase.prd);
    expect(usabilityInput).toContain('{"rating": "基本可用"}');
    expect(usabilityInput).toContain('{"rating": "优秀"}');
    expect(usabilityInput).not.toContain("不可用 / 可用");
    expect(usabilityInput).toContain("结构化 Markdown");
    expect(usabilityInput).toContain("是否带后端");
    expect(aestheticInput).toContain(vanillaCase.query);
    expect(aestheticInput).toContain("1280x800");
    expect(aestheticInput).toContain("390x844");
    expect(aestheticInput).toContain("playwright-cli open http://127.0.0.1:3000");
    expect(aestheticInput).not.toContain("--browser chromium");
    expect(aestheticInput).toContain("playwright-cli screenshot --filename");
    expect(aestheticInput).not.toContain("screenshot --path");
    for (const prompt of [usabilityInput, aestheticInput]) {
      expect(prompt).toContain("http://127.0.0.1:3000");
      expect(prompt).toMatch(/^\[\$playwright\]\(~\/\.codex\/skills\/playwright\/SKILL\.md\)/);
      expect(prompt).not.toContain("评测环境：");
      expect(prompt).toContain("skills/playwright/SKILL.md");
      expect(prompt).not.toMatch(/\{\{[A-Za-z_][A-Za-z0-9_]*\}\}/);
      expect(prompt).not.toMatch(/\{(?:target_url|user_query|app_id|screenshot_dir|task_image)\}/);
    }
    expect(evaluatorInput(
      { ...vanillaCase, query: "Keep this literal placeholder: {{url}}" },
      "http://127.0.0.1:3000",
      usabilityJudgeKey
    )).toContain("Keep this literal placeholder: {{url}}");
    const usabilitySchema = USABILITY_JUDGE_OUTPUT_SCHEMA as {
      required?: string[]; additionalProperties?: boolean;
    };
    expect(usabilitySchema.required).toEqual(["rating"]);
    expect(usabilitySchema.additionalProperties).toBe(false);
    const aestheticSchema = AESTHETIC_JUDGE_OUTPUT_SCHEMA as {
      required?: string[]; additionalProperties?: boolean; properties?: Record<string, unknown>;
    };
    expect(aestheticSchema.required).toEqual(["access_status", "top_problem", "dimensions"]);
    expect(aestheticSchema.additionalProperties).toBe(false);
    expect(aestheticSchema.properties).toHaveProperty("dimensions");
    expect(aestheticSchema.properties).not.toHaveProperty("is_positive");
    expect(aestheticSchema.properties).not.toHaveProperty("verdict");
  });

  it.each(["不可用", "基本可用", "优秀"] as const)("preserves the evaluator rating %s in a clean work directory", async (rating) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-evaluator-"));
    roots.push(root);
    const work = path.join(root, "work");
    const argsLog = path.join(root, "args.log");
    const stdinLog = path.join(root, "stdin.log");
    await fs.mkdir(work);
    const bin = path.join(root, "bin");
    await fs.mkdir(bin);
    const output = JSON.stringify({ rating });
    const browser = rating === "优秀" ? "chrome" : "chromium";
    vi.stubEnv("PLAYWRIGHT_MCP_BROWSER", browser);
    vi.stubEnv("PLAYWRIGHT_MCP_SANDBOX", "false");
    vi.stubEnv("PLAYWRIGHT_MCP_PROXY_SERVER", "http://proxy.example:8080");
    vi.stubEnv("PLAYWRIGHT_MCP_PROXY_BYPASS", "localhost,127.0.0.1");
    vi.stubEnv("TZ", "UTC");
    await fs.writeFile(path.join(bin, "codex"), `#!/bin/sh
printf '%s\n' "$*" > '${argsLog}'
test "$PLAYWRIGHT_MCP_BROWSER" = '${browser}' || exit 19
test "$PLAYWRIGHT_MCP_SANDBOX" = false || exit 20
test -z "$PLAYWRIGHT_MCP_PROXY_SERVER" || exit 21
test -z "$PLAYWRIGHT_MCP_PROXY_BYPASS" || exit 22
test "$TZ" = Asia/Shanghai || exit 23
test "$(date -d '2026-09-15 18:00:00 UTC' '+%Y-%m-%d %H:%M %z')" = '2026-09-16 02:00 +0800' || exit 24
cat > '${stdinLog}'
output=''
source_dir=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '--output-last-message' ]; then shift; output="$1"; fi
  if [ "$1" = '--cd' ]; then shift; source_dir="$1"; fi
  shift
done
printf 'written' > "$source_dir/evaluator-touch"
printf '%s\n' '${output}' > "$output"
`, { mode: 0o755 });
    vi.stubEnv("PATH", bin + ":" + (process.env.PATH ?? ""));

    await expect(runCodexEvaluator({
      work_dir: work,
      app_url: "http://127.0.0.1:3000",
      case: vanillaCase,
      judge_key: usabilityJudgeKey,
      model_id: "evaluator-model",
      endpoint: "https://judge.example/proxy",
      credential: "q7",
      reasoning_effort: "none",
      judge_metadata: { app_type: "Game", has_db: true },
      timeout_ms: 5_000,
      max_output_bytes: 10_000,
      signal: new AbortController().signal
    })).resolves.toEqual({ rating });
    expect(await fs.readFile(path.join(work, "evaluator-touch"), "utf8")).toBe("written");
    const browserConfig = await fs.readFile(path.join(work, "playwright-cli.json"), "utf8");
    expect(await fs.readFile(path.join(work, ".playwright", "cli.config.json"), "utf8")).toBe(browserConfig);
    expect(JSON.parse(browserConfig)).toEqual({ browser: {
      launchOptions: { headless: true, chromiumSandbox: false },
      contextOptions: { ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } }
    } });
    expect(browserConfig).not.toContain("proxy.example");
    const args = await fs.readFile(argsLog, "utf8");
    expect(args).toContain("shell_environment_policy.inherit=all");
    expect(args).toContain('model_reasoning_effort="none"');
    expect(args).toContain('model_reasoning_summary="detailed"');
    expect(args).toContain('model_providers.code_arena_judge.base_url="https://judge.example/proxy/v1"');
    expect(args).toContain("OPENAI_API_KEY");
    expect(args).not.toContain("q7");
    expect(args).not.toContain("--ephemeral");
    expect(args).not.toContain("--output-schema");
    expect(await fs.readFile(stdinLog, "utf8")).toContain("[$playwright](~/.codex/skills/playwright/SKILL.md)");
    expect(await fs.readFile(stdinLog, "utf8")).toContain("类型为Game");
    expect(await fs.readFile(stdinLog, "utf8")).toContain("是（需要验证数据库）");
  });

  it("preserves evaluator failure category, exit code, and stderr", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-evaluator-failure-"));
    roots.push(root);
    const work = path.join(root, "work");
    const bin = path.join(root, "bin");
    await Promise.all([work, bin].map((directory) => fs.mkdir(directory)));
    await fs.writeFile(path.join(bin, "codex"), "#!/bin/sh\nprintf 'evaluator boom\\n' >&2\nexit 7\n", { mode: 0o755 });
    vi.stubEnv("PATH", bin + ":" + (process.env.PATH ?? ""));

    await expect(runCodexEvaluator({
      work_dir: work,
      app_url: "http://127.0.0.1:3000",
      case: vanillaCase,
      judge_key: usabilityJudgeKey,
      model_id: "evaluator-model",
      endpoint: "https://judge.example/v1",
      credential: "q7",
      reasoning_effort: "high",
      timeout_ms: 5_000,
      max_output_bytes: 10_000,
      signal: new AbortController().signal
    })).rejects.toThrow(/evaluator_exit \(exit_code=7, signal=null\): evaluator boom/);
  });

  it("distinguishes evaluator timeout and cancellation and redacts their output", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-evaluator-termination-"));
    roots.push(root);
    const bin = path.join(root, "bin");
    await Promise.all([bin].map((directory) => fs.mkdir(directory)));
    await fs.writeFile(
      path.join(bin, "codex"),
      "#!/bin/sh\nprintf 'evaluator waiting with q7\\n' >&2\nexec sleep 30\n",
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", bin + ":" + (process.env.PATH ?? ""));
    const options = {
      app_url: "http://127.0.0.1:3000",
      case: vanillaCase,
      judge_key: usabilityJudgeKey,
      model_id: "evaluator-model",
      endpoint: "https://judge.example/v1",
      credential: "q7",
      reasoning_effort: "high" as const,
      max_output_bytes: 10_000
    };

    await expect(runCodexEvaluator({
      ...options,
      work_dir: path.join(root, "timeout-work"),
      timeout_ms: 1_000,
      signal: new AbortController().signal
    })).rejects.toThrow(/evaluator_timeout \(exit_code=null, signal=SIGTERM\): evaluator waiting with \[REDACTED\]/);

    const controller = new AbortController();
    const cancelled = runCodexEvaluator({
      ...options,
      work_dir: path.join(root, "cancel-work"),
      timeout_ms: 5_000,
      signal: controller.signal
    });
    setTimeout(() => controller.abort(new Error("cancel test")), 1_000);
    await expect(cancelled).rejects.toThrow(
      /evaluator_cancelled \(exit_code=null, signal=SIGTERM\): evaluator waiting with \[REDACTED\]/
    );
  });

  it("classifies a Judge app crash before readiness with output and exit status", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-judge-app-crash-"));
    roots.push(root);
    const rollout = await writeRolloutSlot(root);
    const paths = rolloutCasePaths(root, rollout.model_key, vanillaCase.case_id);
    await fs.writeFile(
      path.join(paths.case_dir, "runtime", "app", ".code-arena", "serve-static.mjs"),
      "process.stderr.write('app boot failed\\n'); process.exit(23);\n"
    );
    const { inputPath, outputDir } = await writeJudgeInput(root, rollout, 5_000);

    await expect(runJudgeCase({
      input_path: inputPath,
      rollout_slot: paths.case_dir,
      output_dir: outputDir,
      credential: "q7"
    })).rejects.toThrow(/app_crash \(exit_code=23, signal=null\): app boot failed/);
  });

  it("preserves app and evaluator diagnostics when a Judge case times out", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-judge-timeout-"));
    roots.push(root);
    await fs.chmod(root, 0o755);
    const rollout = await writeRolloutSlot(root);
    const paths = rolloutCasePaths(root, rollout.model_key, vanillaCase.case_id);
    await fs.writeFile(
      path.join(paths.case_dir, "runtime", "app", ".code-arena", "serve-static.mjs"),
      [
        "import http from 'node:http';",
        "process.stderr.write('app was running\\n');",
        "http.createServer((_, response) => response.end('ok')).listen(Number(process.env.PORT));",
        ""
      ].join("\n")
    );
    const bin = path.join(root, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, "codex"),
      "#!/bin/sh\nprintf 'evaluator waiting with q7\\n' >&2\nexec sleep 30\n",
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", bin + ":" + (process.env.PATH ?? ""));
    const { inputPath, outputDir } = await writeJudgeInput(root, rollout, 5_000);

    await expect(runJudgeCase({
      input_path: inputPath,
      rollout_slot: paths.case_dir,
      output_dir: outputDir,
      credential: "q7"
    })).rejects.toThrow(
      /case_timeout \(app_exit_code=null, app_signal=SIGTERM\): App output: app was running Evaluator: evaluator_cancelled \(exit_code=null, signal=SIGTERM\): evaluator waiting with \[REDACTED\]/
    );
    await expect(fs.stat(path.join(outputDir, "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["graceful", "ignore"])("preserves app crash while cleaning a %s descendant", async (mode) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-judge-app-evaluation-crash-"));
    roots.push(root);
    await fs.chmod(root, 0o755);
    const rollout = await writeRolloutSlot(root);
    const paths = rolloutCasePaths(root, rollout.model_key, vanillaCase.case_id);
    const coordination = path.join(root, "coordination");
    const started = path.join(coordination, "evaluator-started");
    const terminated = path.join(coordination, "evaluator-terminated");
    const descendantReady = path.join(coordination, "descendant-ready");
    const descendantStopped = path.join(coordination, "descendant-stopped");
    await fs.mkdir(coordination, { mode: 0o777 });
    await fs.chmod(coordination, 0o777);
    await fs.writeFile(
      path.join(paths.case_dir, "runtime", "app", ".code-arena", "serve-static.mjs"),
      [
        "import fs from 'node:fs';",
        "import http from 'node:http';",
        "import { spawn } from 'node:child_process';",
        `spawn(process.execPath, ['-e', ${JSON.stringify(`const fs = require('node:fs'); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(descendantStopped)}, 'stopped'); console.error('descendant drained'); ${mode === "graceful" ? "process.exit(0);" : ""} }); fs.writeFileSync(${JSON.stringify(descendantReady)}, 'ready'); setInterval(() => {}, 1000);`)}], { stdio: 'inherit' }).unref();`,
        "const server = http.createServer((_, response) => response.end('ok'));",
        "server.listen(Number(process.env.PORT), () => {",
        "  const poll = setInterval(() => {",
        `    if (!fs.existsSync(${JSON.stringify(started)})) return;`,
        `    if (!fs.existsSync(${JSON.stringify(descendantReady)})) return;`,
        "    clearInterval(poll);",
        "    setTimeout(() => { process.stderr.write('app evaluation crash\\n'); process.exit(17); }, 100);",
        "  }, 25);",
        "});",
        ""
      ].join("\n")
    );
    const bin = path.join(root, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, "codex"),
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => {",
        `  setTimeout(() => { fs.writeFileSync(${JSON.stringify(terminated)}, 'terminated'); process.exit(143); }, 200);`,
        "});",
        `fs.writeFileSync(${JSON.stringify(started)}, 'started');`,
        "process.stderr.write('evaluator active\\n');",
        "setInterval(() => {}, 1_000);",
        ""
      ].join("\n"),
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", bin + ":" + (process.env.PATH ?? ""));
    const { inputPath, outputDir } = await writeJudgeInput(root, rollout, mode === "ignore" ? 1_500 : 5_000);

    await expect(runJudgeCase({
      input_path: inputPath,
      rollout_slot: paths.case_dir,
      output_dir: outputDir,
      credential: "q7"
    })).rejects.toThrow(/app_crash during evaluation \(exit_code=17, signal=null\): app evaluation crash/);
    await expect(fs.readFile(terminated, "utf8")).resolves.toBe("terminated");
    await expect(fs.readFile(descendantStopped, "utf8")).resolves.toBe("stopped");
    await expect(fs.stat(path.join(outputDir, "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses the aesthetic schema and accepts a dual-viewport result", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-aesthetic-evaluator-"));
    roots.push(root);
    const work = path.join(root, "work");
    const stdinLog = path.join(root, "stdin.log");
    await fs.mkdir(work);
    const bin = path.join(root, "bin");
    await fs.mkdir(bin);
    const output = JSON.stringify(aestheticResult());
    await fs.writeFile(path.join(bin, "codex"), `#!/bin/sh
cat > '${stdinLog}'
output=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '--output-last-message' ]; then shift; output="$1"; fi
  shift
done
printf '%s\n' '${output}' > "$output"
`, { mode: 0o755 });
    vi.stubEnv("PATH", bin + ":" + (process.env.PATH ?? ""));

    await expect(runCodexEvaluator({
      work_dir: work,
      app_url: "http://127.0.0.1:3000",
      case: vanillaCase,
      judge_key: aestheticJudgeKey,
      model_id: "evaluator-model",
      endpoint: "https://judge.example/v1",
      credential: "q7",
      reasoning_effort: "high",
      timeout_ms: 5_000,
      max_output_bytes: 10_000,
      signal: new AbortController().signal
    })).resolves.toEqual(aestheticResult());
    const stdin = await fs.readFile(stdinLog, "utf8");
    expect(stdin).toContain("1280x800");
    expect(stdin).toContain("390x844");
    expect(stdin).toContain("不要把截图作为额外图片输入重新加载");
    expect(stdin).toContain(path.join(work, "screenshots"));
    expect((await fs.stat(path.join(work, "screenshots"))).isDirectory()).toBe(true);
  });
});
