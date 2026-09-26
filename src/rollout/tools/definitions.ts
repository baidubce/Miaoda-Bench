import { z } from "zod";
import type { ToolName } from "../../contracts.js";
import type { FunctionTool } from "../model/types.js";

const STRING_LENGTH_UNIT = "JavaScript UTF-16 code units";
const PROTECTED_PATH_DESCRIPTION =
  "Protected workspace locations are rejected: node_modules, dist, build, .next, .git, .turbo, " +
  ".code-arena-runtime, and any .env-prefixed segment.";

const pathValue = z.string().min(1).max(4_096);
const npmPackageValue = z.string().min(1).max(200).refine(
  (value) => /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[A-Za-z0-9._*+~-]+)?$/.test(value),
  "must be a registry npm package name, optionally followed by a version or tag"
);
export const webRootImagePathSchema = pathValue.refine((value) => {
  const segments = value.split("/");
  return /\.(?:png|jpe?g)$/i.test(value) && !value.startsWith("/") && !value.includes("\\") &&
    !value.includes("?") && !value.includes("#") && !value.includes("%") && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) &&
    segments[0] !== "public" && segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}, "file_path must be a canonical Web-root-relative POSIX path ending in .jpg, .jpeg, or .png").describe(
  `Canonical Web-root-relative POSIX output path ending in .png, .jpg, or .jpeg, with a maximum length of 4,096 ${STRING_LENGTH_UNIT}. ` +
  "Do not start with / or public/. Vanilla writes directly to this path; React and Next.js write below public/. " +
  "Backslashes, empty, . or .. path segments, query strings, fragments, percent signs, and URI schemes are rejected. " +
  `The final extension follows the returned image format; use the returned path and web_path. ${PROTECTED_PATH_DESCRIPTION}`
);
const httpUrlValue = z.string().max(8_000).url().refine((value) => {
  const url = new URL(value);
  return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
}, "must be an http or https URL without a username or password").describe(
  `HTTP(S) URL to extract, at most 8,000 ${STRING_LENGTH_UNIT}. URLs containing a username or password are rejected.`
);

const schemas: Record<ToolName, z.ZodType<Record<string, unknown>>> = {
  read_file: z.object({
    path: pathValue.describe(
      `Project-relative POSIX path to an existing text, PNG, or JPEG file, with a maximum length of 4,096 ${STRING_LENGTH_UNIT}. ${PROTECTED_PATH_DESCRIPTION}`
    ),
    offset: z.number().int().min(1).describe(
      "One-based text line at which to start reading. Defaults to 1 and is ignored for image reads."
    ).optional(),
    limit: z.number().int().min(1).max(10_000).describe(
      "Maximum number of text lines to return, from 1 to 10,000. Defaults to 2,000 and is ignored for image reads."
    ).optional()
  }).strict(),
  create_file: z.object({
    path: pathValue.describe(
      `Project-relative POSIX path to create or overwrite, with a maximum length of 4,096 ${STRING_LENGTH_UNIT}. ${PROTECTED_PATH_DESCRIPTION}`
    ),
    content: z.string().max(2_000_000).describe(
      `Complete text content to encode as UTF-8, with a maximum length of 2,000,000 ${STRING_LENGTH_UNIT}.`
    )
  }).strict(),
  edit_file: z.object({
    path: pathValue.describe(
      `Project-relative POSIX path to an existing text file, with a maximum length of 4,096 ${STRING_LENGTH_UNIT}. ${PROTECTED_PATH_DESCRIPTION}`
    ),
    context: z.string().min(1).max(1_000_000).describe(
      `Exact non-empty text to replace, with a maximum length of 1,000,000 ${STRING_LENGTH_UNIT}. It must occur exactly once in the file.`
    ),
    replacement: z.string().max(1_000_000).describe(
      `Replacement text with a maximum length of 1,000,000 ${STRING_LENGTH_UNIT}. Use an empty string to remove the matched context.`
    )
  }).strict(),
  delete_file: z.object({
    path: pathValue.describe(
      `Project-relative POSIX path to an existing file or symbolic link to delete, with a maximum length of 4,096 ${STRING_LENGTH_UNIT}. ${PROTECTED_PATH_DESCRIPTION}`
    )
  }).strict(),
  list_files: z.object({
    path: z.string().max(4_096).describe(
      `Optional project-relative POSIX directory with a maximum length of 4,096 ${STRING_LENGTH_UNIT}. Defaults to the workspace root. ${PROTECTED_PATH_DESCRIPTION}`
    ).optional()
  }).strict(),
  grep_files: z.object({
    pattern: z.string().min(1).max(1_000).describe(
      `Safe JavaScript regular expression used to match individual text lines, with a maximum length of 1,000 ${STRING_LENGTH_UNIT}.`
    ),
    path: z.string().max(4_096).describe(
      `Optional project-relative POSIX directory in which to search, with a maximum length of 4,096 ${STRING_LENGTH_UNIT}. ` +
      `Defaults to the workspace root. ${PROTECTED_PATH_DESCRIPTION}`
    ).optional(),
    glob: z.string().max(1_000).describe(
      `Optional glob that restricts candidate project files before searching, with a maximum length of 1,000 ${STRING_LENGTH_UNIT}. ` +
      "A pattern without / matches basenames at any depth; a pattern with / matches complete project-relative paths. " +
      "Only the first 100 glob matches in Unicode code-point order are searched, and omitted candidates set truncated to true."
    ).optional(),
    context: z.number().int().min(0).max(20).describe(
      "Number of lines before and after each match, from 0 to 20. Defaults to 0."
    ).optional(),
    ignore_case: z.boolean().describe("Whether matching ignores letter case. Defaults to false.").optional()
  }).strict(),
  glob_files: z.object({
    pattern: z.string().min(1).max(1_000).describe(
      `Non-empty glob pattern used to select project files, with a maximum length of 1,000 ${STRING_LENGTH_UNIT}. ` +
      "A pattern without / matches basenames at any depth; a pattern with / matches complete project-relative paths."
    ),
    path: z.string().max(4_096).describe(
      `Optional project-relative POSIX directory in which to match, with a maximum length of 4,096 ${STRING_LENGTH_UNIT}. ` +
      `Defaults to the workspace root. ${PROTECTED_PATH_DESCRIPTION}`
    ).optional()
  }).strict(),
  install_npm_packages: z.object({
    packages: z.array(npmPackageValue).min(1).max(20).describe(
      "One to 20 lowercase npm package names, optionally scoped and followed by a version or tag, each with a " +
      `maximum length of 200 ${STRING_LENGTH_UNIT}. URLs, file paths, git specifications, and command-line options are not supported.`
    )
  }).strict(),
  build_project: z.object({}).strict(),
  bash: z.object({
    command: z.string().min(1).max(20_000).describe(
      `Non-empty command text executed by /bin/bash -lc, with a maximum length of 20,000 ${STRING_LENGTH_UNIT}.`
    ),
    workdir: z.string().max(4_096).describe(
      `Optional project-relative POSIX working directory with a maximum length of 4,096 ${STRING_LENGTH_UNIT}. ` +
      `Defaults to the workspace root. ${PROTECTED_PATH_DESCRIPTION}`
    ).optional(),
    description: z.string().max(500).describe(
      `Optional explanation of the command for readability, up to 500 ${STRING_LENGTH_UNIT}. It does not change execution.`
    ).optional(),
    timeout_ms: z.number().int().min(1_000).max(300_000).describe(
      "Requested timeout in milliseconds, from 1,000 to 300,000. Defaults to 120,000 and is also bounded by the case deadline."
    ).optional()
  }).strict(),
  build_and_start: z.object({
    description: z.string().max(500).describe(
      `Optional explanation of this validation for readability, up to 500 ${STRING_LENGTH_UNIT}. It does not change execution.`
    ).optional()
  }).strict(),
  web_search: z.object({
    query: z.string().trim().min(1).max(2_000).describe(
      `Web search query that is non-empty after trimming, with a maximum trimmed length of 2,000 ${STRING_LENGTH_UNIT}.`
    ),
    depth: z.enum(["1", "2", "3"]).describe(
      "Search level: 1 requests 3 basic results, 2 requests 5 basic results, and 3 requests 8 advanced results."
    )
  }).strict(),
  web_fetch: z.object({
    url: httpUrlValue
  }).strict(),
  fetch_media: z.object({
    query: z.string().trim().min(1).max(2_000).describe(
      `Image search query that is non-empty after trimming, with a maximum trimmed length of 2,000 ${STRING_LENGTH_UNIT}.`
    ),
    count: z.number().int().min(1).max(10).describe(
      "Maximum number of image candidates to return, from 1 to 10. Defaults to 6."
    ).default(6).optional()
  }).strict(),
  generate_image: z.object({
    file_path: webRootImagePathSchema,
    prompt: z.string().min(1).max(8_000).describe(
      `Non-empty image generation prompt with a maximum length of 8,000 ${STRING_LENGTH_UNIT}.`
    )
  }).strict()
};

const descriptions: Record<ToolName, string> = {
  read_file: "Read text with numbered lines or a signature-valid PNG/JPEG. offset and limit apply only to text. Continue only when nextOffset is present; a line longer than 10,000 Unicode code points is truncated and its omitted tail cannot be resumed. Text content is limited to 100,000 Unicode code points.",
  create_file: "Create or overwrite a project file with complete content.",
  edit_file: "Replace one unique exact text context in a project file.",
  delete_file: "Delete one project file.",
  list_files: "List up to 100 project files in Unicode code-point order, optionally below a directory. Narrow path for larger trees.",
  grep_files: "Search text files with a safe regular expression. Returns at most 100 matches and 50,000 Unicode code points of visible text.",
  glob_files: "Find up to 100 project files using a glob pattern. Narrow path or pattern if the result is truncated.",
  install_npm_packages: "Install npm packages as application dependencies within one deadline of 180 seconds or the remaining case time, whichever is shorter. A failed install can leave changes in package.json, package-lock.json, or node_modules; rollback is not guaranteed.",
  build_project: "Run the React/Vite production build. This tool takes no arguments.",
  bash: "Run a bounded command through /bin/bash -lc in the project workspace. Calls share one isolated HOME, including login-shell startup files.",
  build_and_start: "Create a disposable production build, start it briefly, and require a successful root-path readiness response. This does not run browser tests or preserve the preview artifact.",
  web_search: "Search the web through the configured Tavily API. Returns url and optional title/content. The complete tool response is limited to 50000 Unicode code points, preserving URL/title and an ordered prefix with truncated marking omitted content. Missing credentials produce a recoverable error when called.",
  web_fetch: "Extract one HTTP(S) URL as Markdown through the configured Tavily API. Missing credentials produce a recoverable error when called.",
  fetch_media: "Search Tavily for image URL candidates with optional description. The complete tool response is limited to 50000 Unicode code points, preserving URLs and an ordered prefix with truncated marking omitted content or candidates. Missing credentials produce a recoverable error when called.",
  generate_image: "Generate one PNG or JPEG at a Web-root-relative file_path and use the returned web_path in the page. Missing credentials produce a recoverable error when called. Each call uses the general tool-step budget; there is no separate image quota."
};

export function validateToolArgs(name: ToolName, value: unknown): Record<string, unknown> {
  return schemas[name].parse(value);
}

export function toolDefinitions(names: readonly ToolName[]): FunctionTool[] {
  return names.map((name) => ({
    name,
    description: descriptions[name],
    parameters: z.toJSONSchema(schemas[name], { target: "draft-07" }) as FunctionTool["parameters"]
  }));
}
