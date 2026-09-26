import { promises as fs } from "node:fs";
import path from "node:path";

const EXCLUDED_SEGMENTS = new Set([
  "node_modules", "dist", "build", ".next", ".git", ".turbo", ".code-arena-runtime"
]);

export class PathSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSafetyError";
  }
}

export function normalizeProjectPath(raw: string | undefined, allowRoot: boolean): string {
  if (raw === undefined || (allowRoot && ["", ".", "./", "/"].includes(raw.trim()))) return "";
  if (!raw.trim() || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/")) {
    throw new PathSafetyError("Path must use a non-empty POSIX path inside the workspace.");
  }
  const segments = raw.replace(/^\.\//, "").split("/");
  if (segments.includes("..") || segments.some((segment) => segment.startsWith(".env"))) {
    throw new PathSafetyError("Path escapes or targets a protected workspace location.");
  }
  const normalized = path.posix.normalize(segments.join("/"));
  if (!normalized || normalized === "." || normalized.startsWith("../")) {
    if (allowRoot) return "";
    throw new PathSafetyError("Path must name a file inside the workspace.");
  }
  return normalized;
}

export function isExcludedProjectPath(projectPath: string): boolean {
  const segments = projectPath.split("/");
  return segments.some(
    (segment) => EXCLUDED_SEGMENTS.has(segment) || segment.startsWith(".env")
  );
}

export function projectFsPath(root: string, projectPath: string): string {
  return projectPath ? path.join(root, ...projectPath.split("/")) : root;
}

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export async function assertContainedPath(
  root: string,
  target: string,
  useExistingParent = false
): Promise<void> {
  const rootReal = await fs.realpath(root);
  let candidate = target;
  while (true) {
    let candidateReal: string;
    try {
      candidateReal = await fs.realpath(candidate);
    } catch (error) {
      if (!useExistingParent || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // An unresolved existing link must not be skipped when checking a new file's parent.
      const entry = await fs.lstat(candidate).catch((statError: NodeJS.ErrnoException) => {
        if (statError.code !== "ENOENT") throw statError;
        return null;
      });
      if (entry || path.dirname(candidate) === candidate) throw error;
      candidate = path.dirname(candidate);
      continue;
    }
    if (!contained(rootReal, candidateReal)) {
      throw new PathSafetyError("Resolved path escapes the workspace root.");
    }
    return;
  }
}
