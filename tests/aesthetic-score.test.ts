import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { aestheticJudgeResultSchema, aestheticScore } from "../src/contracts.js";
import { predictAesthetic, type AestheticStrategy } from "../src/judge/aesthetic.js";
import rules from "../src/judge/aesthetic-two-stage-rules.json" with { type: "json" };
import parity from "./fixtures/aesthetic-two-stage-parity.json" with { type: "json" };
import { aestheticResult } from "./helpers.js";

function sampleResult(bits: string) {
  const result = aestheticResult();
  for (const dimension of Object.values(result.dimensions)) {
    for (const [key, check] of Object.entries(dimension.checks)) check.exist = Number(bits[parity.keys.indexOf(key)]) as 0 | 1;
  }
  return aestheticJudgeResultSchema.parse(result);
}
const named = (label: string) => sampleResult(parity.samples.find(s => s.label === label)!.bits);

it("matches all four reference strategies on 1134 frozen samples", () => {
  expect(createHash("sha256").update(readFileSync(new URL("../src/judge/aesthetic-two-stage-rules.json", import.meta.url))).digest("hex"))
    .toBe(parity.rules_sha256);
  expect(rules.dimensions).toEqual(Object.fromEntries(Object.entries(aestheticResult().dimensions)
    .map(([key, dimension]) => [key, Object.keys(dimension.checks)])));
  expect([...rules.expected_checks].sort()).toEqual(parity.keys);
  const covered = new Set<string>();
  const decisions = new Set<string>();
  for (const sample of parity.samples) {
    const result = sampleResult(sample.bits);
    for (const [strategy, expected] of Object.entries(sample.predictions)) {
      const actual = predictAesthetic(result, strategy as AestheticStrategy);
      const clauses = (s: string) => s ? s.split("|") : [];
      expect(actual, `${sample.label}:${strategy}`).toMatchObject({
        is_positive: expected.pred_beauty === 1, strategy, rule_version: rules.version,
        fast_pass: expected.fast_pass === 1, slow_pass: expected.slow_pass === 1,
        aggregate_pass: expected.aggregate_pass === 1, total_good_vote: expected.total_good_vote,
        total_good_mean: expected.total_good_mean, decision: expected.decision,
        matched_fast_clauses: clauses(expected.matched_fast_clauses),
        matched_slow_clauses: clauses(expected.matched_slow_clauses),
        matched_rescue_fast_clauses: clauses(expected.matched_rescue_fast_clauses),
        matched_rescue_slow_clauses: clauses(expected.matched_rescue_slow_clauses),
        matched_aggregate_clauses: clauses(expected.matched_aggregate_clauses),
        dimension_good_votes: JSON.parse(expected.dimension_good_votes), missing_checks: [], unexpected_checks: []
      });
      expect(actual.matched_rule_count).toBe(actual.matched_rules.length);
      actual.matched_rules.forEach(id => covered.add(id));
      if (strategy === "robust_precision") decisions.add(actual.decision);
    }
    expect(aestheticScore(result)).toBe(sample.predictions.robust_precision.pred_beauty);
  }
  for (const clause of [...rules.fast_clauses, ...rules.slow_clauses]) expect(covered.has(clause.id)).toBe(true);
  for (const id of ["D01", "D02", "D03", "TOTAL_GOOD_VOTE_GE_46", "STABLE_AND_TOTAL_GOOD_VOTE_GE_17"]) expect(covered.has(id)).toBe(true);
  expect(decisions).toEqual(new Set(["confirmed_beauty", "rejected_total_good_vote", "rejected_dimension_vote"]));
});

it("supports the 46-vote consensus path without fast-stage evidence", () => {
  const result = named("single_bad:pos_has_high_quality_visual");
  expect(predictAesthetic(result)).toMatchObject({ is_positive: true, fast_pass: false, total_good_vote: 46 });
  expect(predictAesthetic(result, "stable").is_positive).toBe(false);
  result.dimensions.visual_strengths.checks.pos_typography_has_craft.exist = 0;
  expect(predictAesthetic(result)).toMatchObject({ is_positive: false, total_good_vote: 45, decision: "rejected_total_good_vote" });
});

it("requires every cross-page check and at least four positive checks", () => {
  const result = named("all_good");
  result.dimensions.cross_page_consistency.checks.inner_page_quality_collapses.exist = 1;
  expect(predictAesthetic(result)).toMatchObject({ is_positive: false, total_good_vote: 46, decision: "rejected_dimension_vote" });
  result.dimensions.cross_page_consistency.checks.inner_page_quality_collapses.exist = 0;
  const positive = Object.values(result.dimensions.visual_strengths.checks);
  positive.forEach((check, i) => { check.exist = i < 3 ? 1 : 0; });
  expect(aestheticScore(result)).toBe(0);
  positive[3].exist = 1;
  expect(aestheticScore(result)).toBe(1);
  result.access_status.status = "partial_failure";
  expect(aestheticScore(aestheticJudgeResultSchema.parse(result))).toBe(1);
});

it("never turns positive into negative by adding good-direction evidence", () => {
  for (const sample of parity.samples.filter(s => s.predictions.robust_precision.pred_beauty === 1)) {
    for (const key of parity.keys) {
      const result = sampleResult(sample.bits);
      for (const dimension of Object.values(result.dimensions)) {
        const check = Object.entries(dimension.checks).find(([name]) => name === key)?.[1];
        if (check) check.exist = key.startsWith("pos_") ? 1 : 0;
      }
      expect(predictAesthetic(result).is_positive, `${sample.label}:${key}`).toBe(true);
    }
  }
});

it("rejects incomplete schemas and gives unavailable pages zero reward", () => {
  const result = named("all_good");
  const missing = structuredClone(result);
  Reflect.deleteProperty(missing.dimensions.visual_strengths.checks, "pos_has_high_quality_visual");
  expect(predictAesthetic(missing)).toMatchObject({ is_positive: false, decision: "invalid_check_schema", missing_checks: ["pos_has_high_quality_visual"] });
  const extra = structuredClone(result);
  Object.assign(extra.dimensions.visual_strengths.checks, { unknown: { exist: 1, evidence: "Unexpected" } });
  expect(predictAesthetic(extra)).toMatchObject({ is_positive: false, decision: "invalid_check_schema", unexpected_checks: ["unknown"] });
  result.access_status = { status: "unavailable_blank", is_evaluable: 0, evidence: "Blank page." };
  expect(aestheticScore(result)).toBe(0);
  expect(aestheticJudgeResultSchema.safeParse(result).success).toBe(false);
  for (const dimension of Object.values(result.dimensions)) for (const check of Object.values(dimension.checks)) check.exist = 0;
  expect(predictAesthetic(aestheticJudgeResultSchema.parse(result))).toMatchObject({ is_positive: false, matched_rules: [], decision: "filtered_unevaluable", total_good_vote: 0 });
});
