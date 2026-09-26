import { promises as fs } from "node:fs";
import { z } from "zod";
import { caseIdSchema, judgeMetadataSchema, type BenchCase, type JudgeMetadata } from "../contracts.js";

const sourceRowSchema = z.object({
  case_id: caseIdSchema.optional(),
  id: z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative().safe()]).optional(),
  app_type: judgeMetadataSchema.shape.app_type,
  has_db: z.boolean().optional(),
  tagging_0906: z.string().optional(),
  query: z.string().optional(),
  prd: z.string().optional()
});
const dbTags: Readonly<Record<string, boolean>> = {
  "有状态需要带db": true, "复杂前端": false, "纯原生单html": false
};

// Source exports may drop Unicode line separators or normalize CRLF.
function comparableText(value: string): string {
  return value.replace(/[\u2028\u2029]/g, "").replace(/\r\n/g, "\n").trimEnd();
}

export function parseJudgeMetadata(raw: string, cases: readonly BenchCase[]): Map<string, JudgeMetadata> {
  const expected = new Map(cases.map(value => [value.case_id, value]));
  const result = new Map<string, JudgeMetadata>();
  const seen = new Set<string>();
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const error = (message: string): never => { throw new Error(`Judge input line ${index + 1}: ${message}`); };
    let value: unknown;
    try { value = JSON.parse(line); } catch { error("invalid JSON"); }
    const parsed = sourceRowSchema.safeParse(value);
    if (!parsed.success) error("invalid case_id/id, app_type, has_db, query or prd");
    const row = parsed.data!;
    if (row.case_id === undefined && row.id === undefined) error("case_id or numeric id is required");
    const id = String(row.id ?? "");
    // Numeric source IDs can address bundled miaoda_NNN cases.
    const caseId = row.case_id ?? (expected.has(id) ? id : `miaoda_${id.padStart(3, "0")}`);
    if (seen.has(caseId)) error(`duplicate case_id ${caseId}`);
    seen.add(caseId);
    const hasDb = row.has_db ?? (row.tagging_0906 !== undefined && Object.hasOwn(dbTags, row.tagging_0906)
      ? dbTags[row.tagging_0906] : undefined);
    if (hasDb === undefined) error("has_db or a supported tagging_0906 value is required");
    const target = expected.get(caseId);
    if (!target) continue;
    if (row.query !== undefined && comparableText(row.query) !== comparableText(target.query)) error(`query does not match ${caseId}`);
    if (row.prd !== undefined && comparableText(row.prd) !== comparableText(target.prd)) error(`prd does not match ${caseId}`);
    result.set(caseId, judgeMetadataSchema.parse({ app_type: row.app_type, has_db: hasDb }));
  }
  for (const { case_id } of cases) {
    if (!result.has(case_id)) throw new Error(`Judge input is missing case_id ${case_id}.`);
  }
  return result;
}

export async function loadJudgeMetadata(file: string, cases: readonly BenchCase[]): Promise<Map<string, JudgeMetadata>> {
  return parseJudgeMetadata(await fs.readFile(file, "utf8"), cases);
}
