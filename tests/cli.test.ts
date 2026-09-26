import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { rolloutCasePaths } from "../src/artifacts/index.js";
import { CASE_TIMEOUT_MAX_MS, NODE_TIMER_MAX_MS } from "../src/contracts.js";
import {
  usabilityJudgeKey,
  vanillaCase,
  writeJudgeSlot,
  writeRolloutSlot
} from "./helpers.js";

const run = promisify(execFile);
const roots: string[] = [];

afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))));

async function temporary(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join("/var/tmp", prefix));
  roots.push(root);
  return root;
}

async function runCli(args: string[], env: NodeJS.ProcessEnv = {}, preloads: string[] = []): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const imports = preloads.flatMap((file) => ["--import", file]);
  try {
    const result = await run(process.execPath, [...imports, "--import", "tsx", path.join(process.cwd(), "src", "cli.ts"), ...args], {
      cwd: process.cwd(),
      env: { ...process.env, TMPDIR: "/var/tmp", ...env }
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failure.code === "number" ? failure.code : 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

async function writeDataset(root: string): Promise<string> {
  const file = path.join(root, "dataset.jsonl");
  await fs.writeFile(file, JSON.stringify(vanillaCase) + "\n");
  return file;
}

async function dockerProbe(root: string): Promise<{ env: NodeJS.ProcessEnv; marker: string }> {
  const bin = path.join(root, "bin");
  const marker = path.join(root, "docker-called");
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, "docker"), `#!/bin/sh\nprintf called > '${marker}'\nexit 99\n`, { mode: 0o755 });
  return { env: { PATH: bin + ":" + (process.env.PATH ?? "") }, marker };
}

describe("public CLI data and setup ordering", () => {
  it("prints complete help for each public command without invoking Docker", async () => {
    const root = await temporary("code-arena-cli-help-");
    const probe = await dockerProbe(root);
    const pages = new Map<string, string>();
    for (const command of ["validate", "rollout", "serve", "judge"]) {
      for (const flag of ["-h", "--help"]) {
        const result = await runCli([command, flag], probe.env);
        expect(result).toMatchObject({ code: 0, stderr: "" });
        expect(result.stdout).toContain(`Usage: bench ${command} `);
        pages.set(command, result.stdout);
      }
    }

    for (const option of ["--config <file>", "--dataset <file>", "-h, --help"]) {
      expect(pages.get("validate")).toContain(option);
    }
    expect(pages.get("validate")).toContain("benchmark/v0/dataset.jsonl");

    for (const option of [
      "--config <file>", "--dataset <file>", "--root <dir>", "--rollout-model-key <key>",
      "--case <id>", "--force", "--all", "--concurrency <count>", "--case-timeout-ms <ms>",
      "--model-timeout-ms <ms>", "--model-max-attempts <count>", "--max-tool-steps <count>",
      "--memory-mb <MiB>", "--pids-limit <count>", "-h, --help"
    ]) expect(pages.get("rollout")).toContain(option);
    for (const detail of [
      "rollout.concurrency, then 1", "rollout.case_timeout_ms, then 7200000 ms",
      "models.<key>.timeout_ms, then 1800000 ms", "rollout.model_max_attempts, then 6",
      "vanilla 75; react-vite-tailwind/nextjs-sqlite 150", "rollout.memory_mb, then 8192 MiB",
      "rollout.pids_limit, then 1024"
    ]) expect(pages.get("rollout")).toContain(detail);
    expect(pages.get("rollout")).toContain(`maximum: ${CASE_TIMEOUT_MAX_MS} ms`);
    expect(pages.get("rollout")).toContain(`maximum: ${NODE_TIMER_MAX_MS} ms`);

    for (const option of ["--root <dir>", "--rollout-model-key <key>", "--case <id>", "--bench-image <image>", "-h, --help"]) {
      expect(pages.get("serve")).toContain(option);
    }
    expect(pages.get("serve")).not.toContain("--memory-mb");
    expect(pages.get("serve")).not.toContain("--pids-limit");

    for (const option of [
      "--config <file>", "--dataset <file>", "--root <dir>", "--rollout-model-key <key>",
      "--judge-model-key <key>", "--case <id>", "--force", "--all", "--concurrency <count>",
      "--case-timeout-ms <ms>", "--evaluator-max-output-bytes <bytes>", "--memory-mb <MiB>",
      "--pids-limit <count>", "-h, --help"
    ]) expect(pages.get("judge")).toContain(option);
    for (const detail of [
      "judge.concurrency, then 1", "judge.case_timeout_ms, then 7200000 ms",
      "judge.evaluator_max_output_bytes, then 1048576 bytes", "judge.memory_mb, then 8192 MiB",
      "judge.pids_limit, then 1024"
    ]) expect(pages.get("judge")).toContain(detail);
    expect(pages.get("judge")).toContain(`maximum: ${CASE_TIMEOUT_MAX_MS} ms`);

    for (const command of ["rollout", "judge"]) {
      const page = pages.get(command);
      expect(page).toContain("Without --case, all dataset cases are selected");
      expect(page).toContain("--case may be repeated, and each case ID must be unique");
      expect(page).toContain("--force requires at least one --case or --all");
      expect(page).toContain("--all requires --force and cannot be combined with --case");
    }
    await expect(fs.stat(probe.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("treats mixed help arguments as command errors and keeps internal commands private", async () => {
    const mixed = await Promise.all([
      runCli(["rollout", "--help", "--config", "/missing/config.yaml"]),
      runCli(["validate", "--config", "/missing/config.yaml", "-h"]),
      runCli(["--help", "extra"])
    ]);
    for (const result of mixed) {
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr)).toMatchObject({ status: "failed", stage: "command", exit_code: 1 });
    }

    for (const command of ["worker-case", "judge-case", "serve-case"]) {
      for (const flag of ["-h", "--help"]) {
        const result = await runCli([command, flag]);
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(JSON.parse(result.stderr)).toMatchObject({ status: "failed", stage: "command", exit_code: 1 });
      }
    }
  });

  it("validates the built-in dataset or one explicit custom dataset", async () => {
    const root = await temporary("code-arena-cli-validate-");
    const config = path.join(root, "config.yaml");
    await fs.writeFile(config, "{}\n");
    const builtIn = await runCli(["validate", "--config", config]);
    expect(builtIn.code).toBe(0);
    expect(JSON.parse(builtIn.stdout)).toMatchObject({ status: "valid", cases: 184 });

    const dataset = await writeDataset(root);
    const custom = await runCli(["validate", "--config", config, "--dataset", dataset]);
    expect(custom.code).toBe(0);
    expect(JSON.parse(custom.stdout)).toMatchObject({ status: "valid", cases: 1 });
  });

  it("reuses a Rollout cache hit without reading config or invoking Docker", async () => {
    const root = await temporary("code-arena-cli-rollout-hit-");
    const dataset = await writeDataset(root);
    await writeRolloutSlot(root);
    const probe = await dockerProbe(root);
    for (const config of [path.join(root, "missing.yaml"), path.join(root, "invalid.yaml")]) {
      if (config.endsWith("invalid.yaml")) await fs.writeFile(config, "dataset: old.jsonl\n");
      const result = await runCli([
        "rollout", "--config", config, "--dataset", dataset, "--root", root,
        "--rollout-model-key", "model", "--case", vanillaCase.case_id
      ], probe.env);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout).selected).toEqual({
        succeeded: [], skipped: [vanillaCase.case_id], incomplete: []
      });
    }
    await expect(fs.stat(probe.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reuses historical Judge output without current Rollout or config", async () => {
    const root = await temporary("code-arena-cli-judge-hit-");
    const dataset = await writeDataset(root);
    const rollout = await writeRolloutSlot(root);
    await writeJudgeSlot(root, rollout);
    await fs.rm(rolloutCasePaths(root, "model", vanillaCase.case_id).case_dir, { recursive: true, force: true });
    const probe = await dockerProbe(root);
    const result = await runCli([
      "judge", "--config", path.join(root, "missing.yaml"), "--dataset", dataset, "--root", root,
      "--rollout-model-key", "model", "--judge-model-key", usabilityJudgeKey, "--case", vanillaCase.case_id
    ], probe.env);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      selected: { succeeded: [], skipped: [vanillaCase.case_id], incomplete: [] },
      aggregate: { total_cases: 1, usable: 1, incomplete: 0 }
    });
    await expect(fs.stat(probe.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves a forced slot when setup fails without writing an attempt", async () => {
    const root = await temporary("code-arena-cli-force-");
    const dataset = await writeDataset(root);
    await writeRolloutSlot(root);
    const result = await runCli([
      "rollout", "--config", path.join(root, "missing.yaml"), "--dataset", dataset, "--root", root,
      "--rollout-model-key", "model", "--case", vanillaCase.case_id, "--force"
    ]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      selected: { incomplete: [vanillaCase.case_id] },
      failures: [{ stage: "setup", reason: expect.stringContaining("Could not read bench config") }]
    });
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    await expect(fs.stat(paths.manifest)).resolves.toMatchObject({ size: expect.any(Number) });
    await expect(fs.stat(paths.attempt)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects keys, zero budgets, and selection conflicts before file access", async () => {
    const root = await temporary("code-arena-cli-order-");
    const marker = path.join(root, "read-marker");
    const guard = path.join(root, "read-guard.mjs");
    await fs.writeFile(guard, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const guarded = new Set([process.env.GUARDED_CONFIG, process.env.GUARDED_DATASET]);
const mark = (target) => {
  if (!guarded.has(String(target))) return false;
  fs.appendFileSync(process.env.READ_MARKER, String(target) + "\\n");
  return true;
};
const readFile = fs.promises.readFile.bind(fs.promises);
fs.promises.readFile = async (target, ...args) => {
  if (mark(target)) throw new Error("guarded read");
  return readFile(target, ...args);
};
const readFileSync = fs.readFileSync.bind(fs);
fs.readFileSync = (target, ...args) => {
  if (mark(target)) throw new Error("guarded read");
  return readFileSync(target, ...args);
};
syncBuiltinESMExports();
`);
    const config = path.join(root, "missing.yaml");
    const dataset = path.join(root, "missing.jsonl");
    const probe = await dockerProbe(root);
    const env = { ...probe.env, GUARDED_CONFIG: config, GUARDED_DATASET: dataset, READ_MARKER: marker };
    const common = [
      "rollout", "--config", config, "--dataset", dataset,
      "--root", path.join(root, "artifacts")
    ];
    const failures = await Promise.all([
      runCli([...common, "--rollout-model-key", "../bad"], env, [guard]),
      runCli([...common, "--rollout-model-key", "model", "--concurrency", "0"], env, [guard]),
      runCli([...common, "--rollout-model-key", "model", "--force"], env, [guard]),
      runCli([
        ...common, "--rollout-model-key", "model", "--model-timeout-ms", String(NODE_TIMER_MAX_MS + 1)
      ], env, [guard]),
      runCli([
        ...common, "--rollout-model-key", "model", "--case-timeout-ms", String(CASE_TIMEOUT_MAX_MS + 1)
      ], env, [guard]),
      runCli([
        "judge", "--config", config, "--dataset", dataset, "--root", path.join(root, "artifacts"),
        "--rollout-model-key", "model", "--judge-model-key", usabilityJudgeKey,
        "--case-timeout-ms", String(CASE_TIMEOUT_MAX_MS + 1)
      ], env, [guard])
    ]);
    expect(failures.map((value) => JSON.parse(value.stderr).reason)).toEqual([
      expect.stringContaining("letters, digits"),
      expect.stringContaining("positive integer"),
      expect.stringContaining("--force requires"),
      expect.stringContaining(String(NODE_TIMER_MAX_MS)),
      expect.stringContaining(String(CASE_TIMEOUT_MAX_MS)),
      expect.stringContaining(String(CASE_TIMEOUT_MAX_MS))
    ]);
    expect(failures.every((value) => !value.stderr.includes("Could not read dataset"))).toBe(true);
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(probe.marker)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(root, "artifacts"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves input failure stages for internal Worker and Judge commands", async () => {
    const root = await temporary("code-arena-cli-internal-");
    const worker = await runCli([
      "worker-case", "--input", path.join(root, "missing-worker.json"), "--output", path.join(root, "worker-output")
    ]);
    const judge = await runCli([
      "judge-case", "--input", path.join(root, "missing-judge.json"),
      "--rollout-slot", path.join(root, "rollout"), "--output", path.join(root, "judge-output")
    ]);
    expect(JSON.parse(worker.stderr)).toMatchObject({ status: "failed", stage: "input", exit_code: 1 });
    expect(JSON.parse(judge.stderr)).toMatchObject({ status: "failed", stage: "input", exit_code: 1 });
  });
});
