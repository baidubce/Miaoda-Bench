import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadOfficialDataset } from "../src/benchmark.js";
import {
  commitRolloutManifest,
  inspectJudgeSlot,
  inspectRolloutSlot,
  judgeCasePaths,
  rolloutCasePaths,
  validateJudgeManifest,
  validateRolloutManifest
} from "../src/artifacts/index.js";
import { BENCHMARK_VERSION, CASE_TIMEOUT_MAX_MS, NODE_TIMER_MAX_MS } from "../src/contracts.js";
import {
  aestheticJudgeKey,
  aestheticResult,
  judgeManifest,
  rolloutManifest,
  usabilityJudgeKey,
  vanillaCase,
  writeJudgeSlot,
  writeRolloutSlot
} from "./helpers.js";

const run = promisify(execFile);
const roots: string[] = [];
const OFFICIAL_CASES = await loadOfficialDataset();
async function temporary(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-slot-"));
  roots.push(root);
  return root;
}
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))));

describe("v0 directory artifacts", () => {
  it("uses versioned path identities and a manifest-last commit marker", async () => {
    const root = await temporary();
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    expect(paths.case_dir).toContain(path.join("rollouts", BENCHMARK_VERSION, "model", "cases", vanillaCase.case_id));
    expect((await inspectRolloutSlot({ root, modelKey: "model", caseId: vanillaCase.case_id })).status).toBe("missing");
    await writeRolloutSlot(root);
    expect((await inspectRolloutSlot({ root, modelKey: "model", caseId: vanillaCase.case_id })).status).toBe("valid");
    expect((await fs.readdir(paths.case_dir)).sort()).toEqual(["manifest.json", "runtime", "source"]);
  });

  it("rejects old fields, over-budget usage, extra artifacts, and short credentials", async () => {
    const manifest = rolloutManifest();
    expect(manifest.model.parameters).toMatchObject({ reasoning_effort: "provider_default", max_tokens: null });
    expect(() => validateRolloutManifest({
      ...manifest,
      model: { ...manifest.model, parameters: { ...manifest.model.parameters, reasoning_effort: "none" } }
    })).toThrow();
    expect(() => validateRolloutManifest({ ...manifest, spec_hash: "old" })).toThrow();
    expect(() => validateRolloutManifest({ ...manifest, usage: { ...manifest.usage, tool_steps_used: 76 } })).toThrow("max_tool_steps");
    const legacyManifest = structuredClone(manifest) as unknown as {
      model: { parameters: Record<string, unknown> };
    };
    delete legacyManifest.model.parameters.supports_image_input;
    expect(() => validateRolloutManifest(legacyManifest)).toThrow();
    expect(() => validateRolloutManifest({
      ...manifest,
      model: { ...manifest.model, endpoint: "https://provider.example/v1?key=rollout-secret" }
    })).toThrow();

    const root = await temporary();
    await writeRolloutSlot(root);
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    await fs.writeFile(path.join(paths.case_dir, "database.sqlite"), "not allowed");
    expect((await inspectRolloutSlot({ root, modelKey: "model", caseId: vanillaCase.case_id })).status).toBe("incomplete");

    const secretRoot = await temporary();
    const secretPaths = rolloutCasePaths(secretRoot, "model", vanillaCase.case_id);
    await fs.mkdir(path.join(secretPaths.case_dir, "source"), { recursive: true });
    await fs.mkdir(path.join(secretPaths.case_dir, "runtime", "app", ".code-arena"), { recursive: true });
    await fs.writeFile(path.join(secretPaths.case_dir, "source", "index.html"), "key=q7");
    await fs.writeFile(path.join(secretPaths.case_dir, "runtime", "app", ".code-arena", "serve-static.mjs"), "export {};");
    await expect(commitRolloutManifest(secretPaths.case_dir, rolloutManifest(), ["q7"])).rejects.toThrow("credential");
    await expect(fs.stat(secretPaths.manifest)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("accepts exact timer maxima and rejects unrepresentable manifest budgets", () => {
    const rollout = rolloutManifest();
    const boundedRollout = validateRolloutManifest({
      ...rollout,
      budgets: {
        ...rollout.budgets,
        case_timeout_ms: CASE_TIMEOUT_MAX_MS,
        model_timeout_ms: NODE_TIMER_MAX_MS
      }
    });
    expect(boundedRollout.budgets).toMatchObject({
      case_timeout_ms: CASE_TIMEOUT_MAX_MS,
      model_timeout_ms: NODE_TIMER_MAX_MS
    });
    expect(() => validateRolloutManifest({
      ...rollout, budgets: { ...rollout.budgets, case_timeout_ms: CASE_TIMEOUT_MAX_MS + 1 }
    })).toThrow();
    expect(() => validateRolloutManifest({
      ...rollout, budgets: { ...rollout.budgets, model_timeout_ms: NODE_TIMER_MAX_MS + 1 }
    })).toThrow();

    const judge = judgeManifest(rollout);
    expect(validateJudgeManifest({
      ...judge, budgets: { ...judge.budgets, case_timeout_ms: CASE_TIMEOUT_MAX_MS }
    }).budgets.case_timeout_ms).toBe(CASE_TIMEOUT_MAX_MS);
    expect(() => validateJudgeManifest({
      ...judge, budgets: { ...judge.budgets, case_timeout_ms: CASE_TIMEOUT_MAX_MS + 1 }
    })).toThrow();
  });

  it("does not commit a rollout manifest when cancellation wins before rename", async () => {
    const root = await temporary();
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    await fs.mkdir(path.join(paths.case_dir, "source"), { recursive: true });
    await fs.mkdir(path.join(paths.case_dir, "runtime", "app", ".code-arena"), { recursive: true });
    await fs.writeFile(path.join(paths.case_dir, "source", "index.html"), "source");
    await fs.writeFile(path.join(paths.case_dir, "runtime", "app", ".code-arena", "serve-static.mjs"), "export {};");
    const controller = new AbortController();
    const writeFile = fs.writeFile.bind(fs);
    let commitWrites = 0;
    const write = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      await Reflect.apply(writeFile, fs, args);
      commitWrites += 1;
      if (commitWrites === 1) {
        controller.abort(new Error("Worker case timed out."));
      }
    });

    try {
      await expect(commitRolloutManifest(paths.case_dir, rolloutManifest(), [], controller.signal))
        .rejects.toThrow("Worker case timed out");
      await expect(fs.stat(paths.manifest)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await fs.readdir(paths.case_dir)).sort()).toEqual(["runtime", "source"]);
    } finally {
      write.mockRestore();
    }
  });

  it("keeps a committed rollout manifest when cancellation arrives after rename", async () => {
    const root = await temporary();
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    await fs.mkdir(path.join(paths.case_dir, "source"), { recursive: true });
    await fs.mkdir(path.join(paths.case_dir, "runtime", "app", ".code-arena"), { recursive: true });
    await fs.writeFile(path.join(paths.case_dir, "source", "index.html"), "source");
    await fs.writeFile(path.join(paths.case_dir, "runtime", "app", ".code-arena", "serve-static.mjs"), "export {};");
    const controller = new AbortController();
    const renameFile = fs.rename.bind(fs);
    let commitRenames = 0;
    const rename = vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
      await Reflect.apply(renameFile, fs, args);
      commitRenames += 1;
      if (commitRenames === 1) {
        controller.abort(new Error("Worker case timed out."));
      }
    });

    try {
      await expect(commitRolloutManifest(paths.case_dir, rolloutManifest(), [], controller.signal))
        .resolves.toMatchObject({ case: { case_id: vanillaCase.case_id } });
      expect((await inspectRolloutSlot({ root, modelKey: "model", caseId: vanillaCase.case_id })).status).toBe("valid");
    } finally {
      rename.mockRestore();
    }
  });

  it("validates a sealed Next slot on a host without sqlite3", async () => {
    const root = await temporary();
    const nextCase = OFFICIAL_CASES.find((value) => value.template_id === "nextjs-sqlite")!;
    const paths = rolloutCasePaths(root, "model", nextCase.case_id);
    await fs.mkdir(path.join(paths.case_dir, "source"), { recursive: true });
    await fs.mkdir(path.join(paths.case_dir, "runtime", "app", ".code-arena"), { recursive: true });
    await fs.writeFile(path.join(paths.case_dir, "source", "page.tsx"), "export default function Page() { return null; }");
    await fs.writeFile(path.join(paths.case_dir, "runtime", "app", ".code-arena", "serve-next.cjs"), "module.exports = {};\n");
    await run("sqlite3", [path.join(paths.case_dir, "database.sqlite"), "CREATE TABLE sealed(id INTEGER PRIMARY KEY);"]);
    await commitRolloutManifest(paths.case_dir, rolloutManifest(nextCase));

    const originalPath = process.env.PATH;
    try {
      process.env.PATH = path.join(root, "host-without-sqlite");
      await expect(inspectRolloutSlot({ root, modelKey: "model", caseId: nextCase.case_id }))
        .resolves.toMatchObject({ status: "valid" });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it("stores a Judge rating and historical rollout provenance in one manifest", async () => {
    const root = await temporary();
    const rollout = await writeRolloutSlot(root);
    await writeJudgeSlot(root, rollout);
    const paths = judgeCasePaths(root, usabilityJudgeKey, "model", vanillaCase.case_id);
    expect(await fs.readdir(paths.case_dir)).toEqual(["manifest.json"]);
    await fs.rm(rolloutCasePaths(root, "model", vanillaCase.case_id).case_dir, { recursive: true, force: true });
    const inspection = await inspectJudgeSlot({ root, judgeKey: usabilityJudgeKey, modelKey: "model", caseId: vanillaCase.case_id });
    expect(inspection.status).toBe("valid");
    expect(inspection.status === "valid" && "rating" in inspection.manifest.result && inspection.manifest.result.rating).toBe("可用");
    expect(() => validateJudgeManifest({ ...judgeManifest(rollout), result: { score: 1, summary: "old" } })).toThrow();
    const invalidReasoning = judgeManifest(rollout);
    expect(() => validateJudgeManifest({
      ...invalidReasoning,
      evaluator: {
        ...invalidReasoning.evaluator,
        parameters: { reasoning_effort: "provider_default" }
      }
    })).toThrow();
    const withQuery = judgeManifest(rollout);
    expect(() => validateJudgeManifest({
      ...withQuery,
      evaluator: { ...withQuery.evaluator, endpoint: "https://judge.example/v1?key=judge-secret" }
    })).toThrow();
    expect(() => validateJudgeManifest({ ...judgeManifest(rollout), judge_key: aestheticJudgeKey })).toThrow();
    expect(() => validateJudgeManifest({
      ...judgeManifest(rollout, aestheticJudgeKey), judge_key: usabilityJudgeKey, result: aestheticResult()
    })).toThrow();
  });
});
