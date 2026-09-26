import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadOfficialDataset } from "../src/benchmark.js";
import {
  commitRolloutManifest,
  judgeCasePaths,
  rolloutCasePaths,
  type RolloutManifest
} from "../src/artifacts/index.js";
import { judgeInput } from "../src/case-inputs.js";
import { runJudgeCase } from "../src/judge/case.js";
import type { JudgeKey } from "../src/contracts.js";
import {
  aestheticJudgeKey,
  aestheticResult,
  immutableImage,
  rolloutManifest,
  usabilityJudgeKey,
  usabilityModelOutput
} from "./helpers.js";

const roots: string[] = [];
const OFFICIAL_CASES = await loadOfficialDataset();

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function databaseCount(databasePath: string): number {
  const database = new DatabaseSync(databasePath);
  try {
    return (database.prepare("SELECT count(*) AS count FROM observations").get() as { count: number }).count;
  } finally {
    database.close();
  }
}

async function sealedNextRollout(root: string): Promise<{ manifest: RolloutManifest; slot: string }> {
  const caseValue = OFFICIAL_CASES.find((value) => value.template_id === "nextjs-sqlite")!;
  const paths = rolloutCasePaths(root, "model", caseValue.case_id);
  await fs.mkdir(path.join(paths.case_dir, "source"), { recursive: true });
  await fs.mkdir(path.join(paths.case_dir, "runtime", "app", ".code-arena"), { recursive: true });
  await fs.writeFile(path.join(paths.case_dir, "source", "page.tsx"), "export default function Page() { return null; }\n");
  await fs.writeFile(path.join(paths.case_dir, "runtime", "app", ".code-arena", "serve-next.cjs"), `
const http = require("node:http");
const { DatabaseSync } = require("node:sqlite");
const server = http.createServer((request, response) => {
  const database = new DatabaseSync(process.env.DATABASE_PATH);
  try {
    if (request.method === "POST" && request.url === "/mutate") {
      database.exec("INSERT INTO observations(label) VALUES ('usability-write')");
    }
    const row = database.prepare("SELECT count(*) AS count FROM observations").get();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ count: row.count }));
  } finally {
    database.close();
  }
});
server.listen(Number(process.env.PORT), process.env.HOST);
`, "utf8");
  const databasePath = path.join(paths.case_dir, "database.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec("CREATE TABLE observations(id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
  database.close();
  const manifest = await commitRolloutManifest(paths.case_dir, rolloutManifest(caseValue));
  return { manifest, slot: paths.case_dir };
}

async function installFakeCodex(root: string, logPath: string, failMarker: string): Promise<void> {
  // Judge runs Codex as a separate UID inside the image; make this fixture traversable.
  await fs.chmod(root, 0o711);
  const bin = path.join(root, "bin");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(logPath, "", { mode: 0o666 });
  await fs.chmod(logPath, 0o666);
  const aesthetic = JSON.stringify(aestheticResult(false));
  const usabilityResultJson = JSON.stringify(usabilityModelOutput());
  await fs.writeFile(path.join(bin, "codex"), `#!/usr/bin/env node
const fs = require("node:fs");

async function main() {
  const cwd = process.argv[process.argv.indexOf("--cd") + 1];
  if (cwd !== process.cwd() || fs.existsSync(require("node:path").join(cwd, "..", "source"))) {
    throw new Error("Evaluator must use its clean work directory without a source copy.");
  }
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const outputIndex = process.argv.indexOf("--output-last-message");
  const outputPath = process.argv[outputIndex + 1];
  const usability = input.includes("<任务评分规则>");
  const urlStart = input.indexOf("http");
  const urlEnd = input.indexOf(String.fromCharCode(10), urlStart);
  if (urlStart < 0) throw new Error("Prompt has no live app URL.");
  const appUrl = input.slice(urlStart, urlEnd < 0 ? undefined : urlEnd).trim();
  if (usability && fs.existsSync(${JSON.stringify(failMarker)})) process.exit(9);
  const response = await fetch(appUrl + (usability ? "/mutate" : "/"), {
    method: usability ? "POST" : "GET"
  });
  const state = await response.json();
  fs.appendFileSync(${JSON.stringify(logPath)}, (usability ? "usability" : "aesthetic") + ":" + state.count + "\\n");
  const result = usability
    ? ${usabilityResultJson}
    : ${aesthetic};
  fs.writeFileSync(outputPath, JSON.stringify(result) + "\\n");
}

main().catch((error) => { console.error(error); process.exit(1); });
`, { mode: 0o755 });
  vi.stubEnv("PATH", bin + ":" + (process.env.PATH ?? ""));
}

async function judgeOnce(options: {
  root: string;
  rollout: RolloutManifest;
  rolloutSlot: string;
  judgeKey: JudgeKey;
  attemptId: string;
}) {
  const output = judgeCasePaths(
    options.root,
    options.judgeKey,
    options.rollout.model_key,
    options.rollout.case.case_id
  ).case_dir;
  await fs.mkdir(output, { recursive: true });
  const inputPath = path.join(options.root, options.attemptId + ".json");
  const caseValue = OFFICIAL_CASES.find((value) => value.case_id === options.rollout.case.case_id)!;
  await fs.writeFile(inputPath, JSON.stringify(judgeInput({
    attempt_id: options.attemptId,
    case: caseValue,
    rollout: options.rollout,
    evaluator: {
      judge_key: options.judgeKey,
      model_id: "fake-codex",
      endpoint: "https://judge.example/v1",
      reasoning_effort: "none"
    },
    budgets: {
      case_timeout_ms: 30_000,
      evaluator_max_output_bytes: 100_000,
      memory_mb: 512,
      pids_limit: 64
    },
    judge_image: immutableImage
  })));
  return runJudgeCase({
    input_path: inputPath,
    rollout_slot: options.rolloutSlot,
    output_dir: output,
    credential: "test-credential"
  });
}

describe("dual reward Judge isolation", () => {
  it("runs usability then aesthetic with fresh app and SQLite state", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-reward-isolation-"));
    roots.push(root);
    const { manifest, slot } = await sealedNextRollout(root);
    const logPath = path.join(root, "evaluator.log");
    const failMarker = path.join(root, "fail-usability");
    await installFakeCodex(root, logPath, failMarker);

    const usability = await judgeOnce({
      root, rollout: manifest, rolloutSlot: slot, judgeKey: usabilityJudgeKey, attemptId: "attempt_usability"
    });
    expect("rating" in usability.result && usability.result.rating).toBe("基本可用");
    expect(databaseCount(path.join(slot, "database.sqlite"))).toBe(0);

    const aesthetic = await judgeOnce({
      root, rollout: manifest, rolloutSlot: slot, judgeKey: aestheticJudgeKey, attemptId: "attempt_aesthetic"
    });
    expect("dimensions" in aesthetic.result && aesthetic.result.dimensions.visual_strengths.checks.pos_distinctive_brand_aesthetic.exist).toBe(0);
    expect(await fs.readFile(logPath, "utf8")).toBe("usability:1\naesthetic:0\n");
    expect(databaseCount(path.join(slot, "database.sqlite"))).toBe(0);
  });

  it("still runs aesthetic after a usability evaluator failure", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-reward-failure-"));
    roots.push(root);
    const { manifest, slot } = await sealedNextRollout(root);
    const logPath = path.join(root, "evaluator.log");
    const failMarker = path.join(root, "fail-usability");
    await installFakeCodex(root, logPath, failMarker);
    await fs.writeFile(failMarker, "fail");

    await expect(judgeOnce({
      root, rollout: manifest, rolloutSlot: slot,
      judgeKey: "usability.failure", attemptId: "attempt_usability_failure"
    })).rejects.toMatchObject({ stage: "evaluator" });
    await fs.rm(failMarker);
    await expect(judgeOnce({
      root, rollout: manifest, rolloutSlot: slot,
      judgeKey: "aesthetic.after-failure", attemptId: "attempt_aesthetic_after_failure"
    })).resolves.toMatchObject({ judge_key: "aesthetic.after-failure", result: { top_problem: "首页首屏视觉层级仍需加强。" } });
    expect(await fs.readFile(logPath, "utf8")).toBe("aesthetic:0\n");
    expect(databaseCount(path.join(slot, "database.sqlite"))).toBe(0);
  });
});
