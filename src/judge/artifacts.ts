import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { redactSecrets } from "../rollout/security/redaction.js";

async function regularFiles(root: string): Promise<string[]> {
  const stat = await fs.lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error("Evaluator artifact root must be a regular directory.");
  const entries = await fs.readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const candidate = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...await regularFiles(candidate));
    else if (entry.isFile()) files.push(candidate);
    else throw new Error("Evaluator artifact must not be a symlink or special file.");
  }
  return files;
}

export async function saveEvaluatorArtifacts(work: string, output: string, credential: string): Promise<void> {
  const destination = path.join(output, "evaluator");
  await fs.mkdir(destination, { mode: 0o700 });
  const environment = { credential };
  for (const name of ["evaluation.md", "evaluation.json", "evaluator.log"]) {
    const source = path.join(work, name);
    const stat = await fs.lstat(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) continue;
    if (!stat.isFile()) throw new Error("Evaluator output must be a regular file.");
    await fs.writeFile(path.join(destination, name), redactSecrets(await fs.readFile(source, "utf8"), environment), { mode: 0o600 });
  }
  const trajectory = await fs.open(path.join(destination, "trajectory.jsonl"), "wx", 0o600);
  try {
    for (const file of await regularFiles(path.join(work, "home/.codex/sessions"))) {
      if (!file.endsWith(".jsonl")) continue;
      const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
      for await (const line of lines) await trajectory.write(redactSecrets(line, environment) + "\n");
    }
  } finally {
    await trajectory.close();
  }
  const screenshots = path.join(work, "screenshots");
  for (const file of await regularFiles(screenshots)) {
    if (!/\.(png|jpe?g|webp)$/i.test(file)) continue;
    const target = path.join(destination, "screenshots", path.relative(screenshots, file));
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.copyFile(file, target);
    await fs.chmod(target, 0o600);
  }
}
