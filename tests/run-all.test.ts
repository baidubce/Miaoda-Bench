import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const roots: string[] = [];
const script = path.join(process.cwd(), "scripts", "run-all.sh");

afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))));

async function fixture(): Promise<{ root: string; log: string; pathValue: string }> {
  const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-run-all-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  const log = path.join(root, "npm.jsonl");
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, "npm"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify(args) + "\\n");
const command = args.find((value) => value === "validate" || value === "rollout" || value === "judge");
let status = process.env.FAKE_DEFAULT_STATUS || "0";
if (command === "validate") status = process.env.FAKE_VALIDATE_STATUS || status;
if (command === "rollout") status = process.env.FAKE_ROLLOUT_STATUS || status;
if (command === "judge") {
  const key = args[args.indexOf("--judge-model-key") + 1] || "";
  status = key.startsWith("usability.")
    ? process.env.FAKE_USABILITY_STATUS || status
    : process.env.FAKE_AESTHETIC_STATUS || status;
}
process.exit(Number(status));
`, { mode: 0o755 });
  return { root, log, pathValue: bin + ":" + (process.env.PATH ?? "") };
}

async function runScript(
  options: Record<string, string> = {},
  extraArgs: string[] = []
): Promise<{ code: number; calls: string[][]; stdout: string; stderr: string }> {
  const value = await fixture();
  const args = [
    script,
    "--config", "custom-config.yaml",
    "--dataset", "custom-dataset.jsonl",
    "--root", "custom-output",
    "--rollout-model-key", "rollout-under-test",
    "--usability-judge-key", "usability.under-test",
    "--aesthetic-judge-key", "aesthetic.under-test",
    "--concurrency", "7",
    "--no-env-file",
    ...extraArgs
  ];
  let code = 0;
  let stdout = "";
  let stderr = "";
  try {
    const result = await run("bash", args, {
      cwd: process.cwd(),
      env: { ...process.env, PATH: value.pathValue, FAKE_NPM_LOG: value.log, ...options }
    });
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (error) {
    const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
    code = typeof failure.code === "number" ? failure.code : 1;
    stdout = failure.stdout ?? "";
    stderr = failure.stderr ?? "";
  }
  const raw = await fs.readFile(value.log, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const calls = raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
  return { code, calls, stdout, stderr };
}

describe("full benchmark workflow", () => {
  it("passes one dataset through Validate, Rollout, and both Judges in order", async () => {
    const result = await runScript();
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([
      ["run", "--silent", "bench", "--", "validate",
        "--config", "custom-config.yaml", "--dataset", "custom-dataset.jsonl"],
      ["run", "--silent", "bench", "--", "rollout",
        "--config", "custom-config.yaml", "--dataset", "custom-dataset.jsonl",
        "--root", "custom-output", "--rollout-model-key", "rollout-under-test", "--concurrency", "7"],
      ["run", "--silent", "bench", "--", "judge",
        "--config", "custom-config.yaml", "--dataset", "custom-dataset.jsonl",
        "--root", "custom-output", "--rollout-model-key", "rollout-under-test",
        "--judge-model-key", "usability.under-test", "--concurrency", "7"],
      ["run", "--silent", "bench", "--", "judge",
        "--config", "custom-config.yaml", "--dataset", "custom-dataset.jsonl",
        "--root", "custom-output", "--rollout-model-key", "rollout-under-test",
        "--judge-model-key", "aesthetic.under-test", "--concurrency", "7"]
    ]);
  });

  it("stops immediately when Validate fails", async () => {
    const result = await runScript({ FAKE_VALIDATE_STATUS: "17" });
    expect(result.code).toBe(17);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.[4]).toBe("validate");
  });

  it("passes explicit metadata only to both Judges, preserving paths with spaces", async () => {
    const metadata = "metadata directory/judge input.jsonl";
    const result = await runScript({}, ["--judge-input", metadata]);
    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(4);
    for (const args of result.calls.slice(0, 2)) expect(args).not.toContain("--judge-input");
    for (const args of result.calls.slice(2)) {
      expect(args[4]).toBe("judge");
      expect(args[args.indexOf("--judge-input") + 1]).toBe(metadata);
      expect(args[args.indexOf("--dataset") + 1]).toBe("custom-dataset.jsonl");
    }
  });

  it("rejects --judge-input without a value before starting any stage", async () => {
    const result = await runScript({}, ["--judge-input"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Option --judge-input requires a value.");
    expect(result.calls).toEqual([]);
  });

  it("continues both Judges after stage failures and returns the first nonzero status", async () => {
    const result = await runScript({
      FAKE_ROLLOUT_STATUS: "7",
      FAKE_USABILITY_STATUS: "9",
      FAKE_AESTHETIC_STATUS: "11"
    });
    expect(result.code).toBe(7);
    expect(result.calls.map((args) => args[4])).toEqual(["validate", "rollout", "judge", "judge"]);
    expect(result.calls[2]).toContain("usability.under-test");
    expect(result.calls[3]).toContain("aesthetic.under-test");
  });
});
