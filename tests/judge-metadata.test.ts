import { describe, expect, it } from "vitest";
import { parseJudgeMetadata } from "../src/judge/metadata.js";
import { renderJudgePrompt } from "../src/prompts.js";
import { judgeMetadataSchema } from "../src/contracts.js";
import { parseCommandFlags } from "../src/cli-args.js";
import { vanillaCase } from "./helpers.js";
import { readFileSync } from "node:fs";
import { OFFICIAL_DATASET_PATH, parseDataset } from "../src/benchmark.js";

const sample = { ...vanillaCase, case_id: "miaoda_004" };
const row = { id: "4", app_type: "Game", tagging_0906: "有状态需要带db", query: sample.query, prd: sample.prd };
const parse = (value: object) => parseJudgeMetadata(JSON.stringify(value), [sample]);

describe("original Judge input metadata", () => {
  it("loads metadata for every bundled dataset case", () => {
    const raw = readFileSync(OFFICIAL_DATASET_PATH, "utf8");
    const cases = parseDataset(raw);
    const metadata = parseJudgeMetadata(raw, cases);
    expect(metadata.size).toBe(184);
    for (const line of raw.trim().split("\n")) {
      const row = JSON.parse(line);
      expect(metadata.get(row.case_id)).toEqual({ app_type: row.app_type, has_db: row.has_db });
    }
  });

  it("joins source IDs independently of row order and strips unrelated input fields", () => {
    const other = { ...sample, case_id: "miaoda_007" };
    const raw = [row, { ...row, id: 7, app_type: "Tool", has_db: false, token: "not-forwarded" }].map(value => JSON.stringify(value)).join("\n");
    const metadata = parseJudgeMetadata(raw, [other, sample]);
    expect(metadata.get(sample.case_id)).toEqual({ app_type: "Game", has_db: true });
    expect(metadata.get(other.case_id)).toEqual({ app_type: "Tool", has_db: false });
  });

  it.each(["复杂前端", "纯原生单html"])("reads database requirements from %s", tagging_0906 => {
    expect(parse({ ...row, tagging_0906 }).get(sample.case_id)?.has_db).toBe(false);
  });

  it("accepts explicit case IDs and gives explicit has_db precedence", () => {
    expect(parse({ case_id: sample.case_id, app_type: "Web", has_db: false, tagging_0906: row.tagging_0906 }).get(sample.case_id))
      .toEqual({ app_type: "Web", has_db: false });
    expect(parseJudgeMetadata(JSON.stringify({ id: "4", app_type: "Web", has_db: true }), [{ ...sample, case_id: "4" }]).has("4"))
      .toBe(true);
  });

  it("rejects missing, duplicate or mismatched rows before evaluation", () => {
    expect(() => parseJudgeMetadata("", [sample])).toThrow("missing case_id");
    expect(() => parseJudgeMetadata([row, row].map(value => JSON.stringify(value)).join("\n"), [sample])).toThrow("duplicate");
    expect(() => parse({ ...row, query: "another task" })).toThrow("query does not match");
    expect(() => parse({ ...row, prd: "another PRD" })).toThrow("prd does not match");
    expect(() => parseJudgeMetadata("not JSON", [sample])).toThrow("invalid JSON");
    expect(() => parse({ app_type: "Web", has_db: true })).toThrow("case_id or numeric id");
  });

  it("rejects ambiguous database requirements and unsupported types without coercion", () => {
    expect(() => parse({ ...row, has_db: "false" })).toThrow("invalid");
    expect(() => parse({ ...row, tagging_0906: "unknown" })).toThrow("has_db");
    expect(() => parse({ ...row, app_type: "unknown" })).toThrow("invalid");
  });

  it("tolerates export line-separator differences without replacing the task text", () => {
    const cases = [{ ...sample, query: "first\u2028second\r\n" }];
    expect(parseJudgeMetadata(JSON.stringify({ ...row, query: "firstsecond\n" }), cases).size).toBe(1);
    expect(cases[0].query).toBe("first\u2028second\r\n");
  });

  it.each([
    ["Web", true], ["Web", false],
    ["Tool", false], ["H5", false],
    ["Game", true], ["Mobile App", false],
    ["Mini Program", false]
  ] as const)("renders %s database=%s metadata", (app_type, has_db) => {
    const metadata = judgeMetadataSchema.parse({ app_type, has_db });
    const prompt = renderJudgePrompt(sample, "http://localhost:3000", "usability.test", { judge_metadata: metadata });
    expect(prompt).toContain(`类型为${app_type}`);
    expect(prompt).toContain(has_db ? "是（需要验证数据库）" : "\n否\n");
    expect(prompt).not.toMatch(/\{\{\w+\}\}/);
    const aesthetic = renderJudgePrompt(sample, "http://localhost:3000", "aesthetic.test", { judge_metadata: metadata });
    expect(aesthetic).toBe(renderJudgePrompt(sample, "http://localhost:3000", "aesthetic.test"));
  });

  it("only accepts --judge-input for the Judge launcher", () => {
    expect(parseCommandFlags("judge", ["--judge-input", "/source.jsonl"]).value("--judge-input")).toBe("/source.jsonl");
    expect(() => parseCommandFlags("rollout", ["--judge-input", "/source.jsonl"])).toThrow("Unknown option");
    expect(() => parseCommandFlags("judge", ["--judge-input"])).toThrow("requires a value");
  });
});
