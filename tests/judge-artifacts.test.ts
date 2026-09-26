import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { saveEvaluatorArtifacts } from "../src/judge/artifacts.js";
import { validateJudgeArtifacts } from "../src/artifacts/manifest.js";
import { commitJudgeManifest } from "../src/artifacts/index.js";
import { judgeManifest, rolloutManifest } from "./helpers.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it("refuses to seal evaluator artifacts that contain the provider credential", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "judge-artifacts-secret-"));
  roots.push(root);
  const manifest = judgeManifest(rolloutManifest());
  const output = path.join(root, manifest.rollout.case.case_id);
  await fs.mkdir(path.join(output, "evaluator"), { recursive: true });
  await fs.writeFile(path.join(output, "evaluator/evaluator.log"), "provider-secret");
  await expect(commitJudgeManifest(output, manifest, ["provider-secret"])).rejects.toThrow("provider credential");
  await expect(fs.stat(path.join(output, "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("saves complete redacted native trajectories, logs, reports, and screenshots", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "judge-artifacts-"));
  roots.push(root);
  const work = path.join(root, "work");
  const output = path.join(root, "output");
  const sessions = path.join(work, "home/.codex/sessions/2026/09/15");
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(output);
  await fs.mkdir(path.join(work, "screenshots"));
  const events = Array.from({ length: 3000 }, (_, id) => JSON.stringify({ id, message: "secret-value " + "x".repeat(80) }));
  await fs.writeFile(path.join(sessions, "rollout.jsonl"), events.join("\n") + "\n");
  await fs.writeFile(path.join(work, "evaluation.md"), 'Report secret-value\n{"rating":"可用"}\n');
  await fs.writeFile(path.join(work, "evaluator.log"), "Log secret-value");
  await fs.writeFile(path.join(work, "home/.codex/auth.json"), "must never be copied");
  await fs.writeFile(path.join(work, "screenshots/home.png"), Buffer.from([137, 80, 78, 71]));
  await saveEvaluatorArtifacts(work, output, "secret-value");
  const trajectory = await fs.readFile(path.join(output, "evaluator/trajectory.jsonl"), "utf8");
  const saved = trajectory.trimEnd().split("\n").map((line) => JSON.parse(line));
  expect(saved).toHaveLength(3000);
  expect(saved[0].id).toBe(0);
  expect(saved[2999].id).toBe(2999);
  expect(trajectory).not.toContain("secret-value");
  expect(await fs.readFile(path.join(output, "evaluator/evaluator.log"), "utf8")).toBe("Log [REDACTED]");
  expect(await fs.readFile(path.join(output, "evaluator/evaluation.md"), "utf8")).toContain("Report [REDACTED]");
  expect((await fs.readdir(path.join(output, "evaluator"))).sort()).toEqual([
    "evaluation.md", "evaluator.log", "screenshots", "trajectory.jsonl"
  ]);
  await expect(validateJudgeArtifacts(output, false)).resolves.toBeUndefined();
  await fs.symlink(path.join(work, "home/.codex/auth.json"), path.join(output, "evaluator/leak"));
  await expect(validateJudgeArtifacts(output, false)).rejects.toThrow("regular files");
});

it("does not follow evaluator-created output symlinks", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "judge-artifacts-link-"));
  roots.push(root);
  await fs.mkdir(path.join(root, "output"));
  await fs.writeFile(path.join(root, "secret"), "private");
  await fs.symlink(path.join(root, "secret"), path.join(root, "evaluation.md"));
  await expect(saveEvaluatorArtifacts(root, path.join(root, "output"), "private")).rejects.toThrow("regular file");
});
