import { judgePolicyForKey, type JudgeConfig, type JudgeKey, type JudgeMetadata, type JudgeReasoningEffort } from "../contracts.js";

/** Automatic effort is xhigh for usability games and high for other evaluations. */
export function resolveJudgeEffort(
  configured: JudgeConfig["reasoning_effort"], judgeKey: JudgeKey, metadata?: JudgeMetadata
): JudgeReasoningEffort {
  if (configured !== "auto") return configured;
  return judgePolicyForKey(judgeKey) === "usability" && metadata?.app_type === "Game" ? "xhigh" : "high";
}
