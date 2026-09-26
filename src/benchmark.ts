import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BENCHMARK_VERSION, datasetCaseSchema, type BenchCase } from "./contracts.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const OFFICIAL_DATASET_PATH = path.join(projectRoot, "benchmark", BENCHMARK_VERSION, "dataset.jsonl");

export function parseDataset(raw: string): BenchCase[] {
  const cases: BenchCase[] = [];
  const seen = new Set<string>();
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new Error(`Dataset line ${index + 1} is not valid JSON.`); }
    const parsed = datasetCaseSchema.safeParse(value);
    if (!parsed.success) {
      const reason = parsed.error.issues.map((issue) => `${issue.path.join(".") || "case"}: ${issue.message}`).join("; ");
      throw new Error(`Dataset line ${index + 1} is invalid: ${reason}`);
    }
    if (seen.has(parsed.data.case_id)) throw new Error(`Dataset line ${index + 1} duplicates case_id ${parsed.data.case_id}.`);
    seen.add(parsed.data.case_id);
    cases.push(parsed.data);
  }
  if (cases.length === 0) throw new Error("Dataset must contain at least one case.");
  return cases;
}

export async function loadDataset(datasetPath: string): Promise<BenchCase[]> {
  const absolute = path.resolve(datasetPath);
  let raw: string;
  try { raw = await fs.readFile(absolute, "utf8"); }
  catch (error) { throw new Error(`Could not read dataset: ${error instanceof Error ? error.message : "read failed"}`); }
  return parseDataset(raw);
}

export async function loadOfficialDataset(): Promise<readonly BenchCase[]> {
  return Object.freeze(await loadDataset(OFFICIAL_DATASET_PATH));
}
