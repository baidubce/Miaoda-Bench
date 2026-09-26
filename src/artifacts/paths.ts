import path from "node:path";
import { BENCHMARK_VERSION, judgeKeySchema } from "../contracts.js";
import { assertPathSafeIdentity } from "./identity.js";

export interface CasePaths {
  case_dir: string;
  manifest: string;
  attempt: string;
}

export function rolloutCasePaths(root: string, modelKey: string, caseId: string): CasePaths {
  assertPathSafeIdentity(modelKey, "model_key");
  assertPathSafeIdentity(caseId, "case_id");
  const modelDir = path.resolve(root, "rollouts", BENCHMARK_VERSION, modelKey);
  const caseDir = path.join(modelDir, "cases", caseId);
  return {
    case_dir: caseDir,
    manifest: path.join(caseDir, "manifest.json"),
    attempt: path.join(modelDir, ".attempts", `${caseId}.json`)
  };
}

export function judgeCasePaths(root: string, judgeKey: string, modelKey: string, caseId: string): CasePaths {
  judgeKeySchema.parse(judgeKey);
  assertPathSafeIdentity(modelKey, "model_key");
  assertPathSafeIdentity(caseId, "case_id");
  const modelDir = path.resolve(root, "judges", BENCHMARK_VERSION, judgeKey, modelKey);
  const caseDir = path.join(modelDir, "cases", caseId);
  return {
    case_dir: caseDir,
    manifest: path.join(caseDir, "manifest.json"),
    attempt: path.join(modelDir, ".attempts", `${caseId}.json`)
  };
}
