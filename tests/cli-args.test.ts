import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { parseCommandFlags, validateSelection } from "../src/cli-args.js";
import { pathKeySchema } from "../src/contracts.js";

const run = promisify(execFile);

async function failedCli(args: string[]): Promise<Record<string, unknown>> {
  try {
    await run(process.execPath, ["--import", "tsx", path.join(process.cwd(), "src", "cli.ts"), ...args], {
      cwd: process.cwd()
    });
  } catch (error) {
    return JSON.parse((error as Error & { stderr: string }).stderr.trim()) as Record<string, unknown>;
  }
  throw new Error("CLI unexpectedly succeeded.");
}

describe("strict CLI arguments", () => {
  it("rejects unknown options, dangling values, and positional arguments", () => {
    expect(() => parseCommandFlags("rollout", ["--casee", "case-1"])).toThrow("Unknown option");
    expect(() => parseCommandFlags("rollout", ["--config"])).toThrow("--config requires a value");
    expect(() => parseCommandFlags("rollout", ["--force", "false"])).toThrow("Unexpected positional argument: false");
    expect(() => parseCommandFlags("validate", ["config.yaml"])).toThrow("Unexpected positional argument");
  });

  it("accepts repeatable cases but rejects duplicate scalar and boolean options", () => {
    const parsed = parseCommandFlags("rollout", [
      "--config", "config.yaml",
      "--root", "artifacts",
      "--rollout-model-key", "model",
      "--case", "case-a",
      "--case", "case-b",
      "--force"
    ]);
    expect(parsed.required("--config")).toBe("config.yaml");
    expect(parsed.values("--case")).toEqual(["case-a", "case-b"]);
    expect(parsed.boolean("--force")).toBe(true);

    expect(() => parseCommandFlags("rollout", ["--force", "--force"])).toThrow("only once");
    expect(() => parseCommandFlags("rollout", ["--config", "a", "--config", "b"])).toThrow("only once");
  });

  it("represents double-hyphen path identities with inline option values", () => {
    expect(pathKeySchema.safeParse("--model").success).toBe(true);
    expect(pathKeySchema.safeParse("--case").success).toBe(true);
    const parsed = parseCommandFlags("serve", [
      "--root=artifacts",
      "--rollout-model-key=--model",
      "--case=--case"
    ]);
    expect(parsed.required("--root")).toBe("artifacts");
    expect(parsed.required("--rollout-model-key")).toBe("--model");
    expect(parsed.required("--case")).toBe("--case");
    expect(() => parseCommandFlags("rollout", ["--force=false"]))
      .toThrow("does not accept a value");
  });

  it("requires explicit Serve identity flags at the image entrypoint", () => {
    const parsed = parseCommandFlags("serve-case", [
      "--slot", "/rollout",
      "--rollout-model-key", "model-a",
      "--case", "case-001",
      "--host", "0.0.0.0",
      "--port", "3000"
    ]);
    expect(parsed.required("--rollout-model-key")).toBe("model-a");
    expect(parsed.required("--case")).toBe("case-001");
    expect(() => parseCommandFlags("serve-case", ["--slot", "/rollout", "--model-key", "model-a"]))
      .toThrow("Unknown option");
  });

  it("accepts one optional Serve image override", () => {
    expect(parseCommandFlags("serve", []).value("--bench-image")).toBeUndefined();
    expect(parseCommandFlags("serve", ["--bench-image", "bench:new"]).value("--bench-image")).toBe("bench:new");
    expect(() => parseCommandFlags("serve", ["--bench-image"])).toThrow("requires a value");
    expect(() => parseCommandFlags("serve", ["--bench-image=a", "--bench-image=b"])).toThrow("only once");
  });

  it("allows --all only for an explicit full force pre-pass", () => {
    expect(() => validateSelection(false, true, [])).toThrow("only be used with --force");
    expect(() => validateSelection(true, true, ["vanilla-001"])).toThrow("mutually exclusive");
    expect(() => validateSelection(true, false, [])).toThrow("requires --all");
    expect(() => validateSelection(false, false, ["vanilla-001", "vanilla-001"])).toThrow("unique");
    expect(() => validateSelection(true, true, [])).not.toThrow();
  });

  it("accepts only decimal integer syntax for numeric flags", () => {
    expect(parseCommandFlags("rollout", ["--concurrency", "12"]).integer("--concurrency")).toBe(12);
    for (const invalid of ["1.0", "1e2", "0x10", "+1", "-1"]) {
      expect(() => parseCommandFlags("rollout", ["--concurrency", invalid]).integer("--concurrency"), invalid)
        .toThrow("decimal integer");
    }
    expect(() => parseCommandFlags("rollout", ["--concurrency", "0"]).integer("--concurrency"))
      .toThrow("positive integer");
  });

  it("reports strict argument failures as structured command summaries", async () => {
    const failures = await Promise.all([
      failedCli(["rollout", "--casee", "case-1"]),
      failedCli(["rollout", "--force", "false"]),
      failedCli(["validate", "--config"]),
      failedCli(["validate", "config.yaml"])
    ]);
    expect(failures).toEqual([
      expect.objectContaining({ status: "failed", stage: "command", exit_code: 1, reason: expect.stringContaining("Unknown option") }),
      expect.objectContaining({ status: "failed", stage: "command", exit_code: 1, reason: expect.stringContaining("positional") }),
      expect.objectContaining({ status: "failed", stage: "command", exit_code: 1, reason: expect.stringContaining("requires a value") }),
      expect.objectContaining({ status: "failed", stage: "command", exit_code: 1, reason: expect.stringContaining("positional") })
    ]);
  });
});
