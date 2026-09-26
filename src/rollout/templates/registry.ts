import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TemplateId, ToolName } from "../../contracts.js";
import { readPromptTemplate, renderPromptTemplate } from "../../prompts.js";

export interface TemplateDefinition {
  id: TemplateId;
  default_max_tool_steps: number;
  tools: readonly ToolName[];
  prompt_template: string;
  starter_root: string;
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const FILE_TOOLS = ["read_file", "create_file", "edit_file", "delete_file", "list_files", "grep_files", "glob_files"] as const;
const EXTERNAL_TOOLS = ["web_search", "web_fetch", "fetch_media", "generate_image"] as const;

function definition(id: TemplateId, defaultSteps: number, tools: readonly ToolName[]): TemplateDefinition {
  return Object.freeze({
    id,
    default_max_tool_steps: defaultSteps,
    tools: Object.freeze([...tools]),
    prompt_template: readPromptTemplate(path.join("rollout", id + ".jinja")),
    starter_root: path.join(projectRoot, "templates", "starters", id)
  });
}

const TEMPLATES: Record<TemplateId, TemplateDefinition> = {
  vanilla: definition("vanilla", 75, ["read_file", "create_file", "edit_file", "grep_files", ...EXTERNAL_TOOLS]),
  "react-vite-tailwind": definition("react-vite-tailwind", 150, [...FILE_TOOLS, "install_npm_packages", "build_project", ...EXTERNAL_TOOLS]),
  "nextjs-sqlite": definition("nextjs-sqlite", 150, [...FILE_TOOLS, "install_npm_packages", "bash", "build_and_start", ...EXTERNAL_TOOLS])
};

export function getTemplate(id: TemplateId): TemplateDefinition {
  return TEMPLATES[id];
}

export function renderSystemPrompt(template: TemplateDefinition, maxToolSteps: number): string {
  return renderPromptTemplate(template.prompt_template, { MAX_TOOL_STEPS: String(maxToolSteps) });
}
