import rules from "./aesthetic-two-stage-rules.json" with { type: "json" };
import type { AestheticJudgeResult } from "../contracts.js";

export type AestheticStrategy = "robust_precision" | "stable" | "precision" | "f1";
interface VoteGate {
  dimension_order: string[];
  aggregate_vote_clauses: Record<string, number[]>;
}
export interface AestheticPrediction {
  is_positive: boolean;
  strategy: AestheticStrategy;
  rule_version: string;
  matched_rules: string[];
  matched_rule_count: number;
  fast_pass: boolean;
  slow_pass: boolean;
  aggregate_pass: boolean;
  total_good_vote: number;
  total_good_mean: number;
  decision: string;
  matched_fast_clauses: string[];
  matched_slow_clauses: string[];
  matched_rescue_fast_clauses: string[];
  matched_rescue_slow_clauses: string[];
  matched_aggregate_clauses: string[];
  dimension_good_votes: Record<string, number>;
  missing_checks: string[];
  unexpected_checks: string[];
}

/** Frozen two-stage inference. Callers supply a schema-validated checklist. */
export function predictAesthetic(
  result: AestheticJudgeResult, strategy: AestheticStrategy = "robust_precision"
): AestheticPrediction {
  const checks = new Map(Object.values(result.dimensions).flatMap(dimension =>
    Object.entries(dimension.checks).map(([key, check]) => [key, check.exist] as const)));
  const missing = rules.expected_checks.filter(key => !checks.has(key)).sort();
  const unexpected = [...checks.keys()].filter(key => !rules.expected_checks.includes(key)).sort();
  // Keep the benchmark's explicit blank-page guard, including contradictory direct calls.
  const evaluable = result.access_status.is_evaluable === 1 && result.access_status.status !== "unavailable_blank";
  const valid = evaluable && !missing.length && !unexpected.length
    && [...checks.values()].every(value => value === 0 || value === 1);
  const features = new Map<string, number>();
  if (valid) for (const [key, value] of checks) {
    features.set(key.startsWith("pos_") ? `good__${key}` : `good__not_${key}`,
      key.startsWith("pos_") ? value : 1 - value);
  }
  const matching = (clauses: { id: string; all_of: string[] }[]) => clauses
    .filter(clause => clause.all_of.every(feature => features.get(feature) === 1)).map(clause => clause.id);
  const fast = matching(rules.fast_clauses);
  const slow = matching(rules.slow_clauses);
  const rescueFast = matching(rules.rescue_fast_clauses);
  const rescueSlow = matching(rules.rescue_slow_clauses);
  const stable = fast.length > 0 && slow.length > 0;
  const full = (fast.length > 0 || rescueFast.length > 0) && (slow.length > 0 || rescueSlow.length > 0);
  const votes: Record<string, number> = valid ? Object.fromEntries(Object.entries(rules.dimensions).map(([dimension, keys]) =>
    [dimension, keys.reduce((sum, key) => sum + (features.get(key.startsWith("pos_") ? `good__${key}` : `good__not_${key}`) ?? 0), 0)])) : {};
  const total = Object.values(votes).reduce((sum, value) => sum + value, 0);
  const matchingVotes = (gate: VoteGate) => Object.entries(gate.aggregate_vote_clauses)
    .filter(([, thresholds]) => gate.dimension_order.every((dimension, index) => votes[dimension] >= thresholds[index]))
    .map(([id]) => id);
  let aggregate: string[] = [];
  let aggregatePass = false;
  let voteBase = false;
  if (valid && (strategy === "precision" || strategy === "f1")) {
    aggregate = matchingVotes(rules.aggregate_strategies[strategy]);
    aggregatePass = aggregate.length > 0;
  }
  if (valid && strategy === "robust_precision") {
    const fusion = rules.vote_fusion_strategies.robust_precision;
    if (total >= fusion.total_good_vote_high) {
      aggregate.push(`TOTAL_GOOD_VOTE_GE_${fusion.total_good_vote_high}`);
      voteBase = true;
    } else if (stable && total >= fusion.total_good_vote_low) {
      aggregate.push(`STABLE_AND_TOTAL_GOOD_VOTE_GE_${fusion.total_good_vote_low}`);
      voteBase = true;
    }
    const dimensionHits = matchingVotes(fusion.dimension_gate);
    aggregate.push(...dimensionHits);
    aggregatePass = dimensionHits.length > 0;
  }
  let positive: boolean;
  switch (strategy) {
    case "robust_precision": positive = valid && voteBase && aggregatePass; break;
    case "stable": positive = valid && stable; break;
    case "precision": positive = valid && stable && aggregatePass; break;
    case "f1": positive = valid && (stable || (full && aggregatePass)); break;
    default: throw new Error(`Unknown aesthetic strategy: ${strategy}`);
  }
  const decision = !evaluable ? "filtered_unevaluable" : !valid ? "invalid_check_schema"
    : positive ? "confirmed_beauty"
    : strategy === "precision" && stable ? "rejected_aggregate"
    : strategy === "f1" && full ? "rejected_aggregate_rescue"
    : strategy === "robust_precision" ? (voteBase ? "rejected_dimension_vote" : "rejected_total_good_vote")
    : !fast.length && !rescueFast.length ? "rejected_fast"
    : !slow.length && !rescueSlow.length ? "rejected_slow" : "not_confirmed";
  const matched = [...fast, ...slow, ...rescueFast, ...rescueSlow, ...aggregate];
  return {
    is_positive: positive, strategy, rule_version: rules.version,
    matched_rules: matched, matched_rule_count: matched.length,
    fast_pass: fast.length > 0, slow_pass: slow.length > 0, aggregate_pass: aggregatePass,
    total_good_vote: total, total_good_mean: total / rules.expected_checks.length, decision,
    matched_fast_clauses: fast, matched_slow_clauses: slow,
    matched_rescue_fast_clauses: rescueFast, matched_rescue_slow_clauses: rescueSlow,
    matched_aggregate_clauses: aggregate, dimension_good_votes: votes,
    missing_checks: missing, unexpected_checks: unexpected
  };
}
