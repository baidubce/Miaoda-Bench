import { promises as fs } from "node:fs";
import path from "node:path";
import { isExcludedProjectPath } from "../security/paths.js";
import type { TemplateDefinition } from "./registry.js";

async function copyDirectory(source: string, destination: string, prefix = ""): Promise<void> {
  await fs.mkdir(destination, { recursive: true, mode: 0o700 });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const projectPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    if (entry.isSymbolicLink()) throw new Error("Starter assets must not contain symbolic links.");
    if (entry.name === ".keep" || entry.name.endsWith(".tsbuildinfo") || isExcludedProjectPath(projectPath)) continue;
    if (entry.isDirectory()) {
      await copyDirectory(sourcePath, destinationPath, projectPath);
    } else if (entry.isFile()) {
      await fs.copyFile(sourcePath, destinationPath);
    } else {
      throw new Error("Starter assets contain an unsupported entry.");
    }
  }
}

export async function initializeStarter(
  template: TemplateDefinition,
  workspaceRoot: string
): Promise<void> {
  await copyDirectory(template.starter_root, workspaceRoot);
}
