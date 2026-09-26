import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { judgePolicyForKey, type BenchCase, type JudgeKey, type JudgeMetadata } from "./contracts.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const promptRoot = path.join(projectRoot, "templates", "prompts");
const placeholderPattern = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;

export function readPromptTemplate(relativePath: string): string {
  if (path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes("..")) {
    throw new Error("Prompt template path must stay inside templates/prompts.");
  }
  return readFileSync(path.join(promptRoot, relativePath), "utf8").trimEnd();
}

export function renderPromptTemplate(template: string, variables: Readonly<Record<string, string>>): string {
  return template.replace(placeholderPattern, (_placeholder, name: string) => {
    if (!Object.hasOwn(variables, name)) throw new Error(`Prompt variable ${name} is not defined.`);
    return variables[name]!;
  });
}

const JUDGE_PROMPT_TEMPLATES = Object.freeze({
  usability: readPromptTemplate("judge/usability.jinja"),
  aesthetic: readPromptTemplate("judge/aesthetic.jinja")
});

export interface JudgePromptOptions {
  /** Writable evaluator-local directory where the visual evaluator must save screenshots. */
  screenshot_dir?: string;
  app_id?: string;
  judge_metadata?: JudgeMetadata;
}

export function renderJudgePrompt(
  caseValue: BenchCase,
  appUrl: string,
  judgeKey: JudgeKey,
  options: JudgePromptOptions = {}
): string {
  const metadata = options.judge_metadata;
  return renderPromptTemplate(JUDGE_PROMPT_TEMPLATES[judgePolicyForKey(judgeKey)], {
    prd: caseValue.prd,
    user_query: caseValue.query,
    target_url: appUrl,
    app_id: options.app_id ?? caseValue.case_id,
    app_type: metadata?.app_type ?? "web",
    attachments: "无",
    has_db: metadata
      ? (metadata.has_db ? "是（需要验证数据库）" : "否")
      : (caseValue.template_id === "nextjs-sqlite" ? "是（SQLite）" : "否"),
    task_image: "保存本次 PC/mobile 截图作为过程留档",
    screenshot_dir: options.screenshot_dir ?? "screenshots"
  });
}
