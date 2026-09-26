import { promises as fs } from "node:fs";
import path from "node:path";
import {
  judgeOutputSchemaForPolicy,
  judgePolicyForKey,
  aestheticJudgeResultSchema,
  usabilityJudgeOutputSchema,
  type BenchCase,
  type JudgeKey,
  type JudgeReasoningEffort,
  type JudgeResult,
  type JudgeMetadata,
  type JudgeConfig,
} from "../contracts.js";
import { renderJudgePrompt } from "../prompts.js";
import { runCommand } from "../rollout/runtime/command.js";
import { boundedRedactedText } from "../rollout/security/redaction.js";
import { chownTree } from "../runtime/process.js";
import { judgeCatalogModelSchema, type JudgeCatalogModel } from "./model-catalog.js";
import { judgeBrowserConfig } from "./browser.js";

export function parseEvaluatorResult(text: string, judgeKey: JudgeKey): JudgeResult {
  const policy = judgePolicyForKey(judgeKey);
  try {
    if (policy === "aesthetic") return aestheticJudgeResultSchema.parse(JSON.parse(text));
    const lastLine = text.trimEnd().split(/\r?\n/).at(-1)!;
    return usabilityJudgeOutputSchema.parse(JSON.parse(lastLine));
  } catch (error) {
    throw new Error("Evaluator result is invalid: " + String(error));
  }
}

export function evaluatorInput(
  caseValue: BenchCase,
  appUrl: string,
  judgeKey: JudgeKey,
  options: Parameters<typeof renderJudgePrompt>[3] = {}
): string {
  return renderJudgePrompt(caseValue, appUrl, judgeKey, options);
}

function responsesProviderBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  let pathname = url.pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/chat/completions")) {
    pathname = pathname.slice(0, -"/chat/completions".length);
  }
  if (!pathname.endsWith("/v1")) pathname = `${pathname}/v1`;
  url.pathname = pathname || "/v1";
  return url.toString();
}

export async function runCodexEvaluator(options: {
  work_dir: string;
  app_url: string;
  case: BenchCase;
  judge_key: JudgeKey;
  judge_metadata?: JudgeMetadata;
  model_id: string;
  model_catalog?: JudgeCatalogModel;
  endpoint: string;
  credential: string;
  reasoning_effort: JudgeReasoningEffort;
  reasoning_summary?: JudgeConfig["reasoning_summary"];
  timeout_ms: number;
  max_output_bytes: number;
  signal: AbortSignal;
  uid?: number;
  gid?: number;
}): Promise<JudgeResult> {
  const policy = judgePolicyForKey(options.judge_key);
  const schemaPath = path.join(options.work_dir, "judge-result.schema.json");
  const outputPath = path.join(options.work_dir, policy === "usability" ? "evaluation.md" : "evaluation.json");
  const home = path.join(options.work_dir, "home");
  const codexHome = path.join(home, ".codex");
  const temp = path.join(options.work_dir, "tmp");
  const screenshotDir = path.join(options.work_dir, "screenshots");
  await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  const catalogArgs: string[] = [];
  if (options.model_catalog) {
    const model = judgeCatalogModelSchema.parse(options.model_catalog);
    if (model.slug !== options.model_id) throw new Error("Judge catalog model does not match model_id.");
    const serialized = JSON.stringify({ models: [model] });
    if (serialized.includes(options.credential)) throw new Error("Judge catalog must not contain the provider credential.");
    const catalogPath = path.join(codexHome, "model_catalog.json");
    await fs.writeFile(catalogPath, serialized, { mode: 0o600 });
    catalogArgs.push("--config", `model_catalog_json=${JSON.stringify(catalogPath)}`);
  }
  const skills = process.env.CODE_ARENA_JUDGE_SKILLS ?? "/opt/code-arena-judge-skills";
  // Each evaluator gets fresh skill discovery paths and a fresh Codex home.
  if (await fs.stat(skills).then((stat) => stat.isDirectory(), () => false)) {
    await fs.cp(skills, path.join(codexHome, "skills"), { recursive: true });
    await fs.mkdir(path.join(home, ".agents"), { recursive: true });
    await fs.symlink(path.join(codexHome, "skills"), path.join(home, ".agents", "skills"));
  }
  await fs.mkdir(temp, { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(options.work_dir, ".playwright"), { recursive: true, mode: 0o700 });
  const browserConfig = JSON.stringify(judgeBrowserConfig) + "\n";
  await fs.writeFile(path.join(options.work_dir, "playwright-cli.json"), browserConfig, { mode: 0o600 });
  await fs.writeFile(path.join(options.work_dir, ".playwright", "cli.config.json"), browserConfig, { mode: 0o600 });
  if (policy === "aesthetic") await fs.mkdir(screenshotDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(schemaPath, JSON.stringify(judgeOutputSchemaForPolicy(policy)) + "\n", { mode: 0o600 });
  if (options.uid !== undefined && options.gid !== undefined) await chownTree(options.work_dir, options.uid, options.gid);
  const env = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    CODEX_HOME: codexHome,
    TMPDIR: temp,
    TZ: "Asia/Shanghai",
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/ms-playwright",
    PLAYWRIGHT_MCP_BROWSER: process.env.PLAYWRIGHT_MCP_BROWSER ?? "chromium",
    ...(process.env.PLAYWRIGHT_MCP_SANDBOX !== undefined
      ? { PLAYWRIGHT_MCP_SANDBOX: process.env.PLAYWRIGHT_MCP_SANDBOX } : {}),
    OPENAI_API_KEY: options.credential,
    OPENAI_BASE_URL: options.endpoint,
    NO_COLOR: "1"
  };
  const result = await runCommand({
    command: "codex",
    args: [
      "exec", "--ignore-user-config", "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox", "--color", "never",
      "--model", options.model_id, "--cd", options.work_dir,
      ...catalogArgs,
      "--config", "model_provider=code_arena_judge",
      "--config", "model_providers.code_arena_judge.name=\"Code Arena Judge\"",
      "--config", `model_providers.code_arena_judge.base_url=${JSON.stringify(responsesProviderBaseUrl(options.endpoint))}`,
      "--config", "model_providers.code_arena_judge.env_key=\"OPENAI_API_KEY\"",
      "--config", "model_providers.code_arena_judge.requires_openai_auth=false",
      "--config", "model_providers.code_arena_judge.wire_api=\"responses\"",
      "--config", "model_reasoning_effort=" + JSON.stringify(options.reasoning_effort),
      "--config", "model_reasoning_summary=" + JSON.stringify(options.reasoning_summary ?? "detailed"),
      "--config", "shell_environment_policy.inherit=all",
      "--config", "shell_environment_policy.exclude=[\"OPENAI_API_KEY\",\"OPENAI_BASE_URL\",\"JUDGE_API_KEY\",\"MODEL_API_KEY\",\"CODE_ARENA_EVALUATOR_CREDENTIAL\"]",
      ...(policy === "aesthetic" ? ["--output-schema", schemaPath] : []),
      "--output-last-message", outputPath, "-"
    ],
    workspace: options.work_dir,
    env,
    timeout_ms: options.timeout_ms,
    signal: options.signal,
    uid: options.uid,
    gid: options.gid,
    log_path: path.join(options.work_dir, "evaluator.log"),
    stdin: evaluatorInput(
      options.case,
      options.app_url,
      options.judge_key,
      { screenshot_dir: screenshotDir, judge_metadata: options.judge_metadata }
    )
  });
  if (result.status !== "success") {
    const category = result.status === "timeout"
      ? "evaluator_timeout"
      : result.status === "cancelled" ? "evaluator_cancelled" : "evaluator_exit";
    const detail = boundedRedactedText(result.stderr || result.stdout, { credential: options.credential }, 8_000).trim();
    throw new Error(
      `${category} (exit_code=${result.exit_code ?? "null"}, signal=${result.signal ?? "null"})${detail ? `: ${detail}` : ""}`
    );
  }
  const stat = await fs.stat(outputPath);
  if (!stat.isFile() || stat.size > options.max_output_bytes) throw new Error("Evaluator output is missing or too large.");
  return parseEvaluatorResult(await fs.readFile(outputPath, "utf8"), options.judge_key);
}
