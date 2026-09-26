import { promises as fs } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadOfficialDataset } from "../src/benchmark.js";
import {
  ATTEMPT_FORMAT,
  commitJudgeManifest,
  commitRolloutManifest,
  inspectJudgeSlot,
  inspectRolloutSlot,
  judgeCasePaths,
  rolloutCasePaths,
  writeRolloutAttempt,
  validateJudgeManifest
} from "../src/artifacts/index.js";
import type { JudgeCaseInput, WorkerCaseInput } from "../src/case-inputs.js";
import {
  CASE_TIMEOUT_MAX_MS,
  NODE_TIMER_MAX_MS,
  JUDGE_MANIFEST_FORMAT,
  ROLLOUT_MANIFEST_FORMAT,
  usabilityJudgeResultSchema
} from "../src/contracts.js";
import { appendLaunchFailureDiagnostic, launchFailure, type LaunchFailure } from "../src/launcher/common.js";
import { aggregateJudgeResults, launchJudge } from "../src/launcher/judge.js";
import { catalogModel } from "./fixtures/judge-catalog.js";
import { judgeCatalogHash } from "../src/judge/model-catalog.js";
import { launchRollout } from "../src/launcher/rollout.js";
import { DockerPublishedPortError, currentDockerUser, type ContainerEngine, type DockerContainerRequest, type DockerContainerResult } from "../src/launcher/docker.js";
import { launchServe } from "../src/launcher/serve.js";
import {
  aestheticJudgeKey,
  aestheticResult,
  immutableImage,
  usabilityJudgeKey,
  usabilityResult,
  vanillaCase,
  writeJudgeSlot,
  writeRolloutSlot
} from "./helpers.js";

const roots: string[] = [];
const OFFICIAL_CASES = await loadOfficialDataset();
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function temporary(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-launcher-"));
  roots.push(root);
  return root;
}

async function config(root: string, endpoint = "https://provider.example/v1"): Promise<string> {
  const file = path.join(root, "config.yaml");
  await fs.writeFile(file, [
    "models:",
    "  model:",
    "    model_id: provider-model",
    `    endpoint: ${endpoint}`,
    "    supports_image_input: true",
    "    credential_env: TEST_MODEL_KEY",
    "judges:",
    `  ${usabilityJudgeKey}:`,
    "    model_id: evaluator-model",
    "    endpoint: https://judge.example/v1",
    "    credential_env: TEST_JUDGE_KEY",
    `  ${aestheticJudgeKey}:`,
    "    model_id: evaluator-model",
    "    endpoint: https://judge.example/v1",
    "    credential_env: TEST_JUDGE_KEY",
    "bench_image: code-arena-bench:test",
    "judge_image: code-arena-judge:test",
    "tool_endpoints:",
    "  web_search: https://search.example",
    "  generate_image: https://images.example/v1",
    "  generate_image_model: test-image-model"
  ].join("\n"));
  return file;
}

const successResult: DockerContainerResult = { exit_code: 0, signal: null, stdout: "", stderr: "" };

class FakeEngine implements ContainerEngine {
  readonly requests: DockerContainerRequest[] = [];
  readonly watchdogs: number[] = [];
  resolve_count = 0;
  constructor(private readonly execute?: (request: DockerContainerRequest) => Promise<DockerContainerResult>) {}
  async resolveImage(): Promise<string> { this.resolve_count += 1; return immutableImage; }
  async run(request: DockerContainerRequest, watchdogMs: number): Promise<DockerContainerResult> {
    this.requests.push(request);
    this.watchdogs.push(watchdogMs);
    return this.execute ? this.execute(request) : successResult;
  }
  async start(): Promise<never> { throw new Error("unexpected foreground container"); }
}

function mount(request: DockerContainerRequest, containerPath: string): string {
  return request.mounts.find((value) => value.container_path === containerPath)!.host_path;
}

async function runWorkerCli(request: DockerContainerRequest, env: NodeJS.ProcessEnv): Promise<DockerContainerResult> {
  const output = request.argv[request.argv.indexOf("--output") + 1]!;
  const child = spawn(process.execPath, [
    "--import", "tsx", "src/cli.ts", "worker-case",
    "--input", mount(request, "/input/case.json"), "--output", mount(request, output)
  ], { env: { ...process.env, TMPDIR: "/var/tmp", ...env, ...request.env } });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exit_code, signal) => resolve({ exit_code, signal, stdout, stderr }));
  });
}

async function commitFakeWorker(request: DockerContainerRequest): Promise<DockerContainerResult> {
  const input = JSON.parse(await fs.readFile(mount(request, "/input/case.json"), "utf8")) as WorkerCaseInput;
  const output = mount(request, "/output/" + input.case.case_id);
  await fs.mkdir(path.join(output, "source"), { recursive: true });
  await fs.mkdir(path.join(output, "runtime", "app", ".code-arena"), { recursive: true });
  await fs.writeFile(path.join(output, "source", "index.html"), "source");
  await fs.writeFile(path.join(output, "runtime", "app", ".code-arena", "serve-static.mjs"), "export {};");
  await commitRolloutManifest(output, {
    format: ROLLOUT_MANIFEST_FORMAT,
    benchmark_version: "v0",
    model_key: input.model.model_key,
    attempt_id: input.attempt_id,
    case: { case_id: input.case.case_id, template_id: input.case.template_id },
    model: {
      model_id: input.model.model_id,
      endpoint: input.model.endpoint,
      parameters: {
        reasoning_effort: input.model.reasoning_effort,
        max_tokens: input.model.max_tokens,
        supports_image_input: input.model.supports_image_input
      }
    },
    budgets: { ...input.budgets, model_timeout_ms: input.model.timeout_ms },
    usage: { tool_steps_used: 0, completion_count: 1 },
    bench_image: input.bench_image
  });
  return successResult;
}

async function commitFakeJudge(request: DockerContainerRequest): Promise<DockerContainerResult> {
  const input = JSON.parse(await fs.readFile(mount(request, "/input/case.json"), "utf8")) as JudgeCaseInput;
  const output = mount(request, "/output/" + input.case.case_id);
  await commitJudgeManifest(output, validateJudgeManifest({
    format: JUDGE_MANIFEST_FORMAT,
    judge_key: input.evaluator.judge_key,
    attempt_id: input.attempt_id,
    evaluator: {
      model_id: input.evaluator.model_id,
      endpoint: input.evaluator.endpoint,
      parameters: {
        reasoning_effort: input.evaluator.reasoning_effort,
        reasoning_summary: input.evaluator.reasoning_summary,
        ...(input.evaluator.model_catalog ? { model_catalog_sha256: judgeCatalogHash(input.evaluator.model_catalog) } : {})
      }
    },
    budgets: input.budgets,
    judge_image: input.judge_image,
    ...(input.judge_metadata ? { judge_metadata: input.judge_metadata } : {}),
    rollout: input.rollout,
    result: input.evaluator.judge_key.startsWith("usability.")
      ? usabilityResult()
      : aestheticResult(false)
  }));
  return successResult;
}

async function blockAttemptWrites(attemptPath: string): Promise<void> {
  const attemptsDirectory = path.dirname(attemptPath);
  await fs.mkdir(path.dirname(attemptsDirectory), { recursive: true });
  await fs.writeFile(attemptsDirectory, "blocked");
}

function failPostAttemptSlotCleanup(slotPath: string, message: string): () => void {
  const originalRm = fs.rm.bind(fs);
  let armed = false;
  let failed = false;
  vi.spyOn(fs, "rm").mockImplementation(async (candidate, options) => {
    if (armed && !failed && path.resolve(String(candidate)) === path.resolve(slotPath)) {
      failed = true;
      throw new Error(message);
    }
    return originalRm(candidate, options);
  });
  return () => { armed = true; };
}

function failedContainer(stage: string, reason: string, exitCode: number): DockerContainerResult {
  return {
    exit_code: exitCode,
    signal: null,
    stdout: "",
    stderr: JSON.stringify({ status: "failed", stage, reason, exit_code: exitCode })
  };
}

describe("v0 launcher cache and attempt state", () => {
  it.each([undefined, "code-arena-bench:replacement", "registry.example/bench@sha256:" + "b".repeat(64)])(
    "runs artifact-only Serve without rewriting its manifest (image override: %s)", async (benchImage) => {
    const root = await temporary();
    await writeRolloutSlot(root, vanillaCase, "--model");
    const paths = rolloutCasePaths(root, "--model", vanillaCase.case_id);
    const before = await fs.readFile(paths.manifest);
    const replacementImage = "sha256:" + "b".repeat(64);
    const resolveImage = vi.fn(async () => replacementImage);
    const controller = new AbortController();
    let request: DockerContainerRequest | undefined;
    const engine: ContainerEngine = {
      resolveImage,
      async run(): Promise<DockerContainerResult> { return successResult; },
      async start(value) {
        request = value;
        controller.abort(new Error("test complete"));
        return {
          name: value.name,
          exited: Promise.resolve(successResult),
          output: () => ({ stdout: "", stderr: "" }),
          async publishedPort(): Promise<number> { return 49_152; },
          async stop(): Promise<void> {}
        };
      }
    };

    await expect(launchServe({
      root, model_key: "--model", case_id: vanillaCase.case_id, bench_image: benchImage, engine, signal: controller.signal
    })).rejects.toThrow("test complete");
    expect(request?.image).toBe(benchImage === undefined ? immutableImage : replacementImage);
    if (benchImage === undefined) expect(resolveImage).not.toHaveBeenCalled();
    else expect(resolveImage).toHaveBeenCalledWith(benchImage);
    expect(await fs.readFile(paths.manifest)).toEqual(before);
    expect(request?.mounts).toEqual([{ host_path: paths.case_dir, container_path: "/rollout", readonly: true }]);
    expect(request?.user).toEqual(currentDockerUser());
    expect(request?.argv).toEqual([
      "serve-case", "--slot=/rollout", "--rollout-model-key=--model",
      `--case=${vanillaCase.case_id}`, "--host=0.0.0.0", "--port=3000"
    ]);
    expect(request?.publish).toEqual([{ host: "127.0.0.1", container_port: 3000 }]);
    expect(request).not.toHaveProperty("memory_mb");
    expect(request).not.toHaveProperty("pids_limit");
  });

  it.each(["format", "identity", "runtime"])("keeps Serve artifact validation with an image override: %s", async (invalid) => {
    const root = await temporary();
    const manifest = await writeRolloutSlot(root);
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    if (invalid === "runtime") await fs.rm(path.join(paths.case_dir, "runtime"), { recursive: true });
    else await fs.writeFile(paths.manifest, JSON.stringify({
      ...manifest,
      ...(invalid === "format" ? { format: "invalid" } : { model_key: "wrong-model" })
    }));
    const before = await fs.readFile(paths.manifest);
    const engine = new FakeEngine();
    const start = vi.spyOn(engine, "start");
    await expect(launchServe({
      root, model_key: "model", case_id: vanillaCase.case_id, bench_image: "bench:replacement", engine
    })).rejects.toThrow();
    expect(engine.resolve_count).toBe(0);
    expect(start).not.toHaveBeenCalled();
    expect(await fs.readFile(paths.manifest)).toEqual(before);
  });

  it("reports Serve crash output and uses an invocation-unique container name", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const names: string[] = [];
    let stops = 0;
    const crash = { exit_code: 23, signal: null, stdout: "", stderr: "app boot failed" };
    const engine: ContainerEngine = {
      async resolveImage(): Promise<string> { return immutableImage; },
      async run(): Promise<DockerContainerResult> { return successResult; },
      async start(request) {
        names.push(request.name);
        return {
          name: request.name,
          exited: Promise.resolve(crash),
          output: () => ({ stdout: crash.stdout, stderr: crash.stderr }),
          async publishedPort(): Promise<number> { return 49_152; },
          async stop(): Promise<void> { stops += 1; }
        };
      }
    };

    for (let invocation = 0; invocation < 2; invocation += 1) {
      await expect(launchServe({
        root, model_key: "model", case_id: vanillaCase.case_id, engine
      })).rejects.toThrow(/app_crash \(exit_code=23, signal=null\): app boot failed/);
    }
    expect(new Set(names).size).toBe(2);
    expect(stops).toBe(2);
  });

  it("uses the queried Docker port and accepts HTTP readiness before the app marker", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const controller = new AbortController();
    const requests: DockerContainerRequest[] = [];
    const queried: number[] = [];
    let outputCalls = 0;
    let stops = 0;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok", { status: 200 }));
    const writes: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      controller.abort(new Error("test complete"));
      return true;
    }) as typeof process.stdout.write);
    const engine: ContainerEngine = {
      async resolveImage(): Promise<string> { return immutableImage; },
      async run(): Promise<DockerContainerResult> { return successResult; },
      async start(request) {
        requests.push(request);
        const exited = new Promise<DockerContainerResult>((resolve) => {
          controller.signal.addEventListener("abort", () => resolve(successResult), { once: true });
        });
        return {
          name: request.name,
          exited,
          output: () => ({
            stdout: ++outputCalls >= 4 ? '{"status":"ready"}\n' : "",
            stderr: ""
          }),
          async publishedPort(containerPort): Promise<number> {
            queried.push(containerPort);
            if (queried.length === 1) throw new Error("container mapping is not visible yet");
            return 43_210;
          },
          async stop(): Promise<void> { stops += 1; }
        };
      }
    };

    await expect(launchServe({
      root, model_key: "model", case_id: vanillaCase.case_id, engine, signal: controller.signal
    })).resolves.toBe("http://127.0.0.1:43210");
    expect(queried).toEqual([3000, 3000]);
    expect(writes).toEqual(["http://127.0.0.1:43210\n"]);
    expect(requests[0]?.publish).toEqual([{ host: "127.0.0.1", container_port: 3000 }]);
    expect(requests[0]).not.toHaveProperty("memory_mb");
    expect(requests[0]).not.toHaveProperty("pids_limit");
    expect(stops).toBe(1);
  });

  it("keeps the original Serve failure when Docker cleanup also fails", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const primary = new DockerPublishedPortError("invalid port");
    vi.stubEnv("TEST_API_KEY", "q7");
    const writes = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const engine: ContainerEngine = {
      async resolveImage() { return immutableImage; }, async run() { return successResult; },
      async start(request) {
        return {
          name: request.name, exited: new Promise(() => undefined),
          output: () => ({ stdout: "", stderr: "" }),
          async publishedPort(): Promise<number> { throw primary; },
          async stop() { throw new Error("cleanup q7"); }
        };
      }
    };
    await expect(launchServe({ root, model_key: "model", case_id: vanillaCase.case_id, engine })).rejects.toBe(primary);
    const output = writes.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(output).toContain("Docker cleanup failed");
    expect(output).not.toContain("q7");
  });

  it("accepts slow healthy HTTP headers within the overall Serve budget", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const controller = new AbortController();
    const server = createServer((_, response) => setTimeout(() => response.end("ready"), 1_200));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    vi.spyOn(process.stdout, "write").mockImplementation(() => {
      controller.abort();
      return true;
    });
    const engine: ContainerEngine = {
      async resolveImage() { return immutableImage; },
      async run() { return successResult; },
      async start(request) {
        return {
          name: request.name, exited: new Promise(() => undefined),
          output: () => ({ stdout: '{"status":"ready"}\n', stderr: "" }),
          async publishedPort() { return port; }, async stop() {}
        };
      }
    };
    try {
      await expect(launchServe({ root, model_key: "model", case_id: vanillaCase.case_id, engine, signal: controller.signal }))
        .resolves.toBe(`http://127.0.0.1:${port}`);
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps polling after the app marker until the root path returns 2xx", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const controller = new AbortController();
    let stops = 0;
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("not ready", { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      if (String(chunk).includes("http://127.0.0.1:43211")) controller.abort(new Error("test complete"));
      return true;
    }) as typeof process.stdout.write);
    const engine: ContainerEngine = {
      async resolveImage(): Promise<string> { return immutableImage; },
      async run(): Promise<DockerContainerResult> { return successResult; },
      async start(request) {
        return {
          name: request.name,
          exited: new Promise(() => undefined),
          output: () => ({ stdout: '{"status":"ready"}\n', stderr: "" }),
          async publishedPort(): Promise<number> { return 43_211; },
          async stop(): Promise<void> { stops += 1; }
        };
      }
    };

    await expect(launchServe({
      root, model_key: "model", case_id: vanillaCase.case_id, engine, signal: controller.signal
    })).resolves.toBe("http://127.0.0.1:43211");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(stops).toBe(1);
  });

  it.each([
    ["app marker only", '{"status":"ready"}\n', 503],
    ["HTTP only", "", 200]
  ])("times out when Serve reaches only %s", async (_label, stdout, status) => {
    const root = await temporary();
    await writeRolloutSlot(root);
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let stops = 0;
    const engine: ContainerEngine = {
      async resolveImage(): Promise<string> { return immutableImage; },
      async run(): Promise<DockerContainerResult> { return successResult; },
      async start(request) {
        markStarted();
        return {
          name: request.name,
          exited: new Promise(() => undefined),
          output: () => ({ stdout, stderr: "" }),
          async publishedPort(): Promise<number> { return 43_212; },
          async stop(): Promise<void> { stops += 1; }
        };
      }
    };

    const serving = launchServe({ root, model_key: "model", case_id: vanillaCase.case_id, engine });
    const rejected = expect(serving).rejects.toThrow(/readiness_timeout/);
    await started;
    await vi.advanceTimersByTimeAsync(30_001);
    await rejected;
    expect(stops).toBe(1);
  });

  it("preserves cancellation while waiting for the Docker port and cleans up", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const controller = new AbortController();
    let querySignal: AbortSignal | undefined;
    let markQueryStarted!: () => void;
    const queryStarted = new Promise<void>((resolve) => { markQueryStarted = resolve; });
    let stops = 0;
    const engine: ContainerEngine = {
      async resolveImage(): Promise<string> { return immutableImage; },
      async run(): Promise<DockerContainerResult> { return successResult; },
      async start(request) {
        return {
          name: request.name,
          exited: new Promise(() => undefined),
          output: () => ({ stdout: "", stderr: "" }),
          publishedPort(_containerPort, signal): Promise<number> {
            querySignal = signal;
            markQueryStarted();
            return new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          },
          async stop(): Promise<void> { stops += 1; }
        };
      }
    };

    const serving = launchServe({
      root, model_key: "model", case_id: vanillaCase.case_id, engine, signal: controller.signal
    });
    await queryStarted;
    controller.abort(new Error("caller cancelled Serve"));
    await expect(serving).rejects.toThrow("caller cancelled Serve");
    expect(querySignal?.aborted).toBe(true);
    expect(stops).toBe(1);
  });

  it("cancels an in-flight port query when the Serve container crashes", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    let resolveExit!: (result: DockerContainerResult) => void;
    const exited = new Promise<DockerContainerResult>((resolve) => { resolveExit = resolve; });
    let querySignal: AbortSignal | undefined;
    let markQueryStarted!: () => void;
    const queryStarted = new Promise<void>((resolve) => { markQueryStarted = resolve; });
    let stops = 0;
    const engine: ContainerEngine = {
      async resolveImage(): Promise<string> { return immutableImage; },
      async run(): Promise<DockerContainerResult> { return successResult; },
      async start(request) {
        return {
          name: request.name,
          exited,
          output: () => ({ stdout: "", stderr: "app boot failed" }),
          publishedPort(_containerPort, signal): Promise<number> {
            querySignal = signal;
            markQueryStarted();
            return new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          },
          async stop(): Promise<void> { stops += 1; }
        };
      }
    };

    const serving = launchServe({ root, model_key: "model", case_id: vanillaCase.case_id, engine });
    const rejected = expect(serving).rejects.toThrow(/app_crash \(exit_code=23, signal=null\): app boot failed/);
    await queryStarted;
    resolveExit({ exit_code: 23, signal: null, stdout: "", stderr: "app boot failed" });
    await rejected;
    expect(querySignal?.aborted).toBe(true);
    expect(stops).toBe(1);
  });

  it("reports per-case rollout progress on stderr", async () => {
    const root = await temporary();
    const configPath = await config(root);
    const output = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const options = {
        config_path: configPath,
        root,
        model_key: "model",
        case_ids: [vanillaCase.case_id],
        all: false,
        cases: [vanillaCase],
        env: { TEST_MODEL_KEY: "q7" }
      };
      await launchRollout({ ...options, force: false, engine: new FakeEngine(commitFakeWorker) });
      await launchRollout({ ...options, force: false, engine: new FakeEngine() });
      await launchRollout({
        ...options,
        force: true,
        engine: new FakeEngine(async () => ({ exit_code: 1, signal: null, stdout: "", stderr: "failed" }))
      });
      const text = output.mock.calls.map(([chunk]) => String(chunk)).join("");
      for (const status of ["started", "succeeded", "skipped", "incomplete"]) {
        expect(text).toContain(`[rollout] ${vanillaCase.case_id} ${status}`);
      }
    } finally {
      output.mockRestore();
    }
  });

  it("reports per-case Judge progress on stderr", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const configPath = await config(root);
    const output = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const options = {
        config_path: configPath,
        root,
        model_key: "model",
        judge_key: usabilityJudgeKey,
        case_ids: [vanillaCase.case_id],
        all: false,
        cases: [vanillaCase],
        env: { TEST_JUDGE_KEY: "j1" }
      };
      await launchJudge({ ...options, force: false, engine: new FakeEngine(commitFakeJudge) });
      await launchJudge({ ...options, force: false, engine: new FakeEngine() });
      await launchJudge({
        ...options,
        force: true,
        engine: new FakeEngine(async () => ({ exit_code: 1, signal: null, stdout: "", stderr: "failed" }))
      });
      const text = output.mock.calls.map(([chunk]) => String(chunk)).join("");
      for (const status of ["started", "succeeded", "skipped", "incomplete"]) {
        expect(text).toContain(`[judge] ${vanillaCase.case_id} ${status}`);
      }
    } finally {
      output.mockRestore();
    }
  });

  it("serves a pure rollout cache hit without reading config or resolving an image", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const engine = new FakeEngine();
    const summary = await launchRollout({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false, engine, cases: [vanillaCase]
    });
    expect(summary.selected).toEqual({ succeeded: [], skipped: [vanillaCase.case_id], incomplete: [] });
    expect(engine.resolve_count).toBe(0);
    expect(engine.requests).toEqual([]);
  });

  it("replaces a rollout cache whose template does not match the dataset", async () => {
    const root = await temporary();
    const wrongCase = { ...vanillaCase, template_id: "react-vite-tailwind" as const };
    await writeRolloutSlot(root, wrongCase);
    const engine = new FakeEngine(commitFakeWorker);
    const summary = await launchRollout({
      config_path: await config(root), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false, engine, cases: [vanillaCase],
      env: { TEST_MODEL_KEY: "q7" }
    });
    expect(summary.selected).toEqual({ succeeded: [vanillaCase.case_id], skipped: [], incomplete: [] });
    expect(engine.requests).toHaveLength(1);
    const manifest = JSON.parse(
      await fs.readFile(rolloutCasePaths(root, "model", vanillaCase.case_id).manifest, "utf8")
    ) as { case: { template_id: string } };
    expect(manifest.case.template_id).toBe(vanillaCase.template_id);
  });

  it("does not delete or write an attempt sidecar when setup fails before an attempt", async () => {
    const root = await temporary();
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    await fs.mkdir(paths.case_dir, { recursive: true });
    await fs.writeFile(path.join(paths.case_dir, "partial"), "keep");
    const summary = await launchRollout({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false, engine: new FakeEngine(), cases: [vanillaCase]
    });
    expect(summary.selected.incomplete).toEqual([vanillaCase.case_id]);
    await expect(fs.readFile(path.join(paths.case_dir, "partial"), "utf8")).resolves.toBe("keep");
    await expect(fs.stat(paths.attempt)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["credential", "image"])("preserves forced slots when %s setup fails", async (failure) => {
    const root = await temporary();
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    await writeRolloutSlot(root);
    const engine = new FakeEngine();
    if (failure === "image") vi.spyOn(engine, "resolveImage").mockRejectedValue(new Error("image unavailable"));
    const summary = await launchRollout({
      config_path: await config(root), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: true, engine, cases: [vanillaCase],
      env: failure === "credential" ? {} : { TEST_MODEL_KEY: "q7" }
    });
    expect(summary.failures).toEqual([expect.objectContaining({ stage: "setup" })]);
    await expect(fs.stat(paths.manifest)).resolves.toBeDefined();
    await expect(fs.stat(paths.attempt)).rejects.toMatchObject({ code: "ENOENT" });
    expect(engine.requests).toEqual([]);
  });

  it.each(["success", "delete failure", "cancel"])("clears all selected slots after setup: %s", async (mode) => {
    const root = await temporary();
    const cases = [vanillaCase, { ...vanillaCase, case_id: "second" }, { ...vanillaCase, case_id: "unselected" }];
    for (const value of cases) await writeRolloutSlot(root, value);
    const engine = new FakeEngine();
    const controller = new AbortController();
    const originalRm = fs.rm.bind(fs);
    const first = rolloutCasePaths(root, "model", cases[0]!.case_id);
    const second = rolloutCasePaths(root, "model", "second");
    vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (String(target) === first.case_dir || String(target) === second.case_dir) expect(engine.resolve_count).toBe(1);
      if (String(target) === second.case_dir && mode === "delete failure") throw new Error("fixture delete failure");
      await originalRm(target, options);
      if (String(target) === first.case_dir && mode === "cancel") controller.abort(new Error("force cancelled"));
    });
    vi.spyOn(engine, "run").mockImplementation(async () => {
      await expect(fs.stat(first.manifest)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(second.manifest)).rejects.toMatchObject({ code: "ENOENT" });
      return successResult;
    });
    const summary = await launchRollout({
      config_path: await config(root), root, model_key: "model", case_ids: [cases[0]!.case_id, "second"],
      all: false, force: true, engine, cases, env: { TEST_MODEL_KEY: "q7" }, signal: controller.signal
    });
    await expect(fs.stat(rolloutCasePaths(root, "model", "unselected").manifest)).resolves.toBeDefined();
    if (mode === "success") expect(engine.run).toHaveBeenCalledTimes(2);
    else {
      expect(engine.run).not.toHaveBeenCalled();
      expect(summary.failures).toEqual([expect.objectContaining({ stage: "force" })]);
      expect(summary.selected.incomplete).toEqual([cases[0]!.case_id, "second"]);
      await expect(fs.stat(first.case_dir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(second.manifest)).resolves.toBeDefined();
      await expect(fs.stat(first.attempt)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("preserves forced slots when config setup fails", async () => {
    const root = await temporary();
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    await writeRolloutSlot(root);
    const summary = await launchRollout({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: true, engine: new FakeEngine(), cases: [vanillaCase]
    });
    expect(summary.selected.incomplete).toEqual([vanillaCase.case_id]);
    await expect(fs.stat(paths.manifest)).resolves.toMatchObject({ size: expect.any(Number) });
  });

  it("rejects timer overrides before filesystem or Docker side effects", async () => {
    const parent = await temporary();
    const root = path.join(parent, "must-not-be-created");
    const engine = new FakeEngine();
    const common = {
      config_path: path.join(parent, "missing.yaml"), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: true, engine, cases: [vanillaCase]
    };
    await expect(launchRollout({
      ...common, overrides: { case_timeout_ms: CASE_TIMEOUT_MAX_MS + 1 }
    })).rejects.toThrow(String(CASE_TIMEOUT_MAX_MS));
    await expect(launchRollout({
      ...common, overrides: { model_timeout_ms: NODE_TIMER_MAX_MS + 1 }
    })).rejects.toThrow(String(NODE_TIMER_MAX_MS));
    await expect(launchJudge({
      ...common, judge_key: usabilityJudgeKey,
      overrides: { case_timeout_ms: CASE_TIMEOUT_MAX_MS + 1 }
    })).rejects.toThrow(String(CASE_TIMEOUT_MAX_MS));
    await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(engine.resolve_count).toBe(0);
    expect(engine.requests).toEqual([]);
  });

  it("validates over-limit config before creating roots or removing forced slots", async () => {
    const root = await temporary();
    const rolloutPaths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    const rollout = await writeRolloutSlot(root);
    const rolloutConfig = await config(root);
    await fs.appendFile(rolloutConfig, `\nrollout:\n  case_timeout_ms: ${CASE_TIMEOUT_MAX_MS + 1}\n`);
    const rolloutEngine = new FakeEngine();
    const rolloutSummary = await launchRollout({
      config_path: rolloutConfig, root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: true,
      engine: rolloutEngine, cases: [vanillaCase], env: { TEST_MODEL_KEY: "q7" }
    });
    expect(rolloutSummary.failures).toEqual([expect.objectContaining({ stage: "setup" })]);
    await expect(fs.stat(rolloutPaths.manifest)).resolves.toMatchObject({ size: expect.any(Number) });
    await expect(fs.stat(rolloutPaths.attempt)).rejects.toMatchObject({ code: "ENOENT" });
    expect(rolloutEngine.resolve_count).toBe(0);
    expect(rolloutEngine.requests).toEqual([]);

    const judgePaths = judgeCasePaths(root, usabilityJudgeKey, "model", vanillaCase.case_id);
    await writeJudgeSlot(root, rollout);
    const judgeConfig = await config(root);
    await fs.appendFile(judgeConfig, `\njudge:\n  case_timeout_ms: ${CASE_TIMEOUT_MAX_MS + 1}\n`);
    const judgeEngine = new FakeEngine();
    const judgeSummary = await launchJudge({
      config_path: judgeConfig, root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: true,
      engine: judgeEngine, cases: [vanillaCase], env: { TEST_JUDGE_KEY: "j1" }
    });
    expect(judgeSummary.failures).toEqual([expect.objectContaining({ stage: "setup" })]);
    await expect(fs.stat(judgePaths.manifest)).resolves.toMatchObject({ size: expect.any(Number) });
    await expect(fs.stat(judgePaths.attempt)).rejects.toMatchObject({ code: "ENOENT" });
    expect(judgeEngine.resolve_count).toBe(0);
    expect(judgeEngine.requests).toEqual([]);

    const absentRoot = path.join(root, "absent-root");
    await launchRollout({
      config_path: rolloutConfig, root: absentRoot, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false,
      engine: new FakeEngine(), cases: [vanillaCase], env: { TEST_MODEL_KEY: "q7" }
    });
    await expect(fs.stat(absentRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("passes the exact maximum host watchdog for maximum case timeouts", async () => {
    const root = await temporary();
    const rolloutEngine = new FakeEngine(commitFakeWorker);
    await launchRollout({
      config_path: await config(root), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false,
      engine: rolloutEngine, cases: [vanillaCase], env: { TEST_MODEL_KEY: "q7" },
      overrides: { case_timeout_ms: CASE_TIMEOUT_MAX_MS, model_timeout_ms: NODE_TIMER_MAX_MS }
    });
    expect(rolloutEngine.watchdogs).toEqual([NODE_TIMER_MAX_MS]);

    const judgeEngine = new FakeEngine(commitFakeJudge);
    await launchJudge({
      config_path: await config(root), root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false,
      engine: judgeEngine, cases: [vanillaCase], env: { TEST_JUDGE_KEY: "j1" },
      overrides: { case_timeout_ms: CASE_TIMEOUT_MAX_MS }
    });
    expect(judgeEngine.watchdogs).toEqual([NODE_TIMER_MAX_MS]);
  });

  it("runs a cache miss without external credentials and propagates effective budgets", async () => {
    const root = await temporary();
    let capturedInput: WorkerCaseInput | undefined;
    const engine = new FakeEngine(async (request) => {
      capturedInput = JSON.parse(
        await fs.readFile(mount(request, "/input/case.json"), "utf8")
      ) as WorkerCaseInput;
      return commitFakeWorker(request);
    });
    const summary = await launchRollout({
      config_path: await config(root), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false, engine, cases: [vanillaCase],
      env: { TEST_MODEL_KEY: "fixture-secret-never-in-manifest", CODE_ARENA_NPM_REGISTRY: "https://host-setting.example" },
      overrides: { max_tool_steps: 9, model_timeout_ms: 12_345, memory_mb: 512, pids_limit: 64 }
    });
    expect(summary.selected.succeeded).toEqual([vanillaCase.case_id]);
    expect(engine.requests[0]).toMatchObject({ image: immutableImage, memory_mb: 512, pids_limit: 64 });
    expect(capturedInput?.model).toMatchObject({
      supports_image_input: true, reasoning_effort: "provider_default", max_tokens: null
    });
    expect(engine.requests[0]?.env).toMatchObject({
      TAVILY_BASE_URL: "https://search.example",
      CODE_ARENA_NPM_REGISTRY: "https://registry.npmjs.org",
      CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1",
      CODE_ARENA_BENCH_IMAGE_MODEL: "test-image-model"
    });
    expect(engine.requests[0]?.env).not.toHaveProperty("TAVILY_API_KEY");
    expect(engine.requests[0]?.env).not.toHaveProperty("CODE_ARENA_BENCH_IMAGE_API_KEY");
    const manifest = JSON.parse(await fs.readFile(rolloutCasePaths(root, "model", vanillaCase.case_id).manifest, "utf8"));
    expect(manifest.budgets).toMatchObject({ max_tool_steps: 9, model_timeout_ms: 12_345, memory_mb: 512, pids_limit: 64 });
    expect(manifest.model.parameters).toMatchObject({
      supports_image_input: true, reasoning_effort: "provider_default", max_tokens: null
    });
    expect(JSON.stringify(manifest)).not.toContain("fixture-secret-never-in-manifest");
  });

  it("writes a redacted failure-only sidecar after a started attempt", async () => {
    const root = await temporary();
    const engine = new FakeEngine(async () => ({ exit_code: 1, signal: null, stdout: "", stderr: "provider echoed q7" }));
    await launchRollout({
      config_path: await config(root), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false, engine, cases: [vanillaCase],
      env: { TEST_MODEL_KEY: "q7" }
    });
    const record = await fs.readFile(rolloutCasePaths(root, "model", vanillaCase.case_id).attempt, "utf8");
    expect(JSON.parse(record)).toMatchObject({ format: ATTEMPT_FORMAT, case_id: vanillaCase.case_id, exit_code: 1 });
    expect(record).not.toContain("q7");
    await expect(fs.stat(rolloutCasePaths(root, "model", vanillaCase.case_id).case_dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves build diagnostics through the real Worker CLI and attempt sidecar", async () => {
    const root = await temporary();
    const bin = path.join(root, "bin");
    await fs.mkdir(bin);
    const secret = "fixture-build-secret";
    const log = `discarded-head\n${"界🙂".repeat(6_000)}\n ${secret}\ncritical-diagnostic-tail\n`;
    await fs.writeFile(path.join(bin, "npm"), [
      `#!${process.execPath}`,
      `if (process.argv[2] === 'ci') process.exit(0);`,
      `process.stderr.write(${JSON.stringify(log)}, () => process.exit(7));`
    ].join("\n"), { mode: 0o755 });
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as { port: number };
      const caseValue = { ...vanillaCase, template_id: "react-vite-tailwind" as const };
      let cliResult: DockerContainerResult | undefined;
      const engine = new FakeEngine(async (request) => {
        cliResult = await runWorkerCli(request, { PATH: `${bin}:${process.env.PATH}` });
        return cliResult;
      });
      const summary = await launchRollout({
        config_path: await config(root, `http://127.0.0.1:${address.port}/v1`), root, model_key: "model",
        case_ids: [caseValue.case_id], all: false, force: false, engine, cases: [caseValue],
        env: { TEST_MODEL_KEY: secret }, overrides: { case_timeout_ms: 30_000, max_tool_steps: 1 }
      });
      expect(requests).toBe(1);
      expect(cliResult?.exit_code).toBe(1);
      const failure = JSON.parse(cliResult!.stderr.trim());
      expect(failure).toMatchObject({ status: "failed", stage: "build", exit_code: 1 });
      expect(failure.reason).toMatch(/^\[production_build\] Production build failed\./);
      expect(failure.reason).toContain("[TRUNCATED]");
      expect(failure.reason).toContain("[REDACTED]");
      expect(failure.reason).toMatch(/critical-diagnostic-tail\n?$/);
      expect(failure.reason).not.toContain(secret);
      expect(failure.reason).not.toContain("discarded-head");
      expect(failure.reason).not.toContain("\uFFFD");
      expect(Buffer.from(failure.reason).toString("utf8")).toBe(failure.reason);
      expect(failure.reason.length).toBeLessThanOrEqual(8_000);
      expect(summary.failures[0]).toMatchObject({ stage: "build", reason: failure.reason.trim(), exit_code: 1 });
      const paths = rolloutCasePaths(root, "model", caseValue.case_id);
      expect(JSON.parse(await fs.readFile(paths.attempt, "utf8"))).toMatchObject({
        format: ATTEMPT_FORMAT, case_id: caseValue.case_id, stage: "build", reason: failure.reason.trim(), exit_code: 1
      });
      await expect(fs.stat(paths.case_dir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("records a real configured-registry failure before making any model request", async () => {
    const root = await temporary();
    let modelRequests = 0;
    const registryRequests: string[] = [];
    const server = createServer((request, response) => {
      request.resume();
      if (request.url === "/v1/chat/completions") modelRequests += 1;
      else registryRequests.push(request.url!);
      response.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "fixture-registry-denied" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const registry = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const configPath = await config(root, registry + "/v1");
      await fs.appendFile(configPath, `\nrollout:\n  npm_registry: ${registry}\n`);
      const caseValue = { ...vanillaCase, template_id: "react-vite-tailwind" as const };
      let cliResult: DockerContainerResult | undefined;
      const engine = new FakeEngine(async (request) => {
        expect(request.env?.CODE_ARENA_NPM_REGISTRY).toBe(registry);
        cliResult = await runWorkerCli(request, {});
        return cliResult;
      });
      const summary = await launchRollout({
        config_path: configPath, root, model_key: "model", case_ids: [caseValue.case_id],
        all: false, force: false, engine, cases: [caseValue], env: { TEST_MODEL_KEY: "fixture-registry-secret" },
        overrides: { case_timeout_ms: 20_000, max_tool_steps: 1 }
      });
      expect(registryRequests.some((url) => url.endsWith(".tgz"))).toBe(true);
      expect(modelRequests).toBe(0);
      expect(cliResult?.exit_code).toBe(1);
      const failure = JSON.parse(cliResult!.stderr.trim());
      expect(failure).toMatchObject({ status: "failed", stage: "agent", exit_code: 1 });
      expect(failure.reason).toMatch(/^\[dependency_install\] Dependency install failed\./);
      expect(failure.reason).toContain("E403");
      expect(summary.failures[0]).toMatchObject({ stage: "agent", reason: failure.reason.trim(), exit_code: 1 });
      const paths = rolloutCasePaths(root, "model", caseValue.case_id);
      expect(JSON.parse(await fs.readFile(paths.attempt, "utf8"))).toMatchObject({
        case_id: caseValue.case_id, stage: "agent", reason: failure.reason.trim(), exit_code: 1
      });
      await expect(fs.stat(paths.case_dir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uses a non-empty fallback reason for a silent nonzero exit", () => {
    expect(launchFailure({ fallback_stage: "launch", output: "", exit_code: 1 })).toMatchObject({
      stage: "launch", reason: "Case execution failed.", exit_code: 1
    });
  });

  it("keeps the truncation marker inside the 8,000-code-unit reason limit", () => {
    const failure = launchFailure({
      fallback_stage: "launch",
      output: `actionable root cause:${"x".repeat(9_000)}discarded tail`,
      exit_code: 1
    });
    expect(failure.reason).toHaveLength(8_000);
    expect(failure.reason.startsWith("actionable root cause:")).toBe(true);
    expect(failure.reason.endsWith("\n[TRUNCATED]")).toBe(true);
    expect(failure.reason).not.toContain("discarded tail");
  });

  it("preserves Rollout and Judge sidecar structure across credential collisions", async () => {
    const rolloutRoot = await temporary();
    const longReason = `actionable root cause:${"[REDACTED]".repeat(900)}discarded tail`;
    const rollout = await launchRollout({
      config_path: await config(rolloutRoot), root: rolloutRoot, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false,
      engine: new FakeEngine(async () => failedContainer("agent", longReason, 23)),
      cases: [vanillaCase],
      env: {
        TEST_MODEL_KEY: "E",
        TAVILY_API_KEY: "agent",
        CODE_ARENA_BENCH_IMAGE_API_KEY: vanillaCase.case_id
      }
    });
    const rolloutFailure = rollout.failures[0]!;
    expect(rolloutFailure).toMatchObject({
      case_id: vanillaCase.case_id, stage: "agent", exit_code: 23
    });
    expect(rolloutFailure.reason.length).toBeLessThanOrEqual(8_000);
    expect(rolloutFailure.reason.startsWith("actionable root cause:")).toBe(true);
    expect(rolloutFailure.reason.endsWith("\n[TRUNCATED]")).toBe(true);
    const rolloutAttempt = JSON.parse(await fs.readFile(
      rolloutCasePaths(rolloutRoot, "model", vanillaCase.case_id).attempt,
      "utf8"
    ));
    expect(rolloutAttempt).toMatchObject({
      case_id: vanillaCase.case_id, stage: "agent", reason: rolloutFailure.reason, exit_code: 23
    });
    expect(rolloutAttempt.reason.length).toBeLessThanOrEqual(8_000);

    const judgeRoot = await temporary();
    await writeRolloutSlot(judgeRoot);
    const judge = await launchJudge({
      config_path: await config(judgeRoot), root: judgeRoot,
      model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false,
      engine: new FakeEngine(async () => failedContainer("evaluator", "judge evaluator failure", 29)),
      cases: [vanillaCase], env: { TEST_JUDGE_KEY: "evaluator" }
    });
    const judgeFailure = judge.failures[0]!;
    expect(judgeFailure).toMatchObject({
      case_id: vanillaCase.case_id,
      stage: "evaluator",
      reason: "judge [REDACTED] failure",
      exit_code: 29
    });
    const judgeAttempt = JSON.parse(await fs.readFile(
      judgeCasePaths(judgeRoot, usabilityJudgeKey, "model", vanillaCase.case_id).attempt,
      "utf8"
    ));
    expect(judgeAttempt).toMatchObject({
      case_id: vanillaCase.case_id,
      stage: "evaluator",
      reason: "judge [REDACTED] failure",
      exit_code: 29
    });
  });

  it("appends redacted diagnostics within the remaining UTF-16 reason budget", () => {
    const base: LaunchFailure = {
      case_id: vanillaCase.case_id,
      stage: "worker",
      reason: "p".repeat(7_970),
      exit_code: 23
    };
    const supplementary = appendLaunchFailureDiagnostic(
      base, "Cleanup failed:", "😀".repeat(20)
    );
    expect(supplementary).toMatchObject({
      case_id: vanillaCase.case_id, stage: "worker", exit_code: 23
    });
    expect(supplementary.reason.startsWith(base.reason)).toBe(true);
    expect(supplementary.reason.length).toBeLessThanOrEqual(8_000);
    expect(supplementary.reason.endsWith("😀")).toBe(true);

    const redactionBase = { ...base, reason: "p".repeat(7_980) };
    const redacted = appendLaunchFailureDiagnostic(
      redactionBase, "Cleanup failed:", new Error("q"), { TEST_SECRET: "q" }
    );
    expect(redacted.reason).toHaveLength(8_000);
    expect(redacted.reason.startsWith(redactionBase.reason)).toBe(true);
    expect(redacted.reason.slice(redactionBase.reason.length)).toMatch(/^ Cleanup failed:/);
    expect(redacted.reason).not.toContain("q");

    const full = { ...base, reason: "p".repeat(8_000) };
    expect(appendLaunchFailureDiagnostic(full, "Cleanup failed:", "ignored")).toEqual(full);
  });

  it("keeps secondary diagnostics in occurrence order", () => {
    const primary: LaunchFailure = { stage: "judge", reason: "primary", exit_code: 19 };
    const cleaned = appendLaunchFailureDiagnostic(primary, "Cleanup failed:", "cleanup detail");
    const recorded = appendLaunchFailureDiagnostic(
      cleaned, "Attempt sidecar write failed:", "sidecar detail"
    );
    expect(recorded).toEqual({
      stage: "judge",
      reason: "primary Cleanup failed: cleanup detail Attempt sidecar write failed: sidecar detail",
      exit_code: 19
    });
  });

  it("keeps a Rollout failure when its attempt sidecar cannot be written", async () => {
    const root = await temporary();
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    await blockAttemptWrites(paths.attempt);
    const summary = await launchRollout({
      config_path: await config(root), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false,
      engine: new FakeEngine(async () => failedContainer("agent", "rollout primary", 23)),
      cases: [vanillaCase], env: { TEST_MODEL_KEY: "q7" }
    });

    expect(summary.selected).toEqual({ succeeded: [], skipped: [], incomplete: [vanillaCase.case_id] });
    expect(summary.failures).toEqual([expect.objectContaining({
      case_id: vanillaCase.case_id,
      stage: "agent",
      reason: expect.stringMatching(/^rollout primary Attempt sidecar write failed:/),
      exit_code: 23
    })]);
    await expect(fs.readFile(path.dirname(paths.attempt), "utf8")).resolves.toBe("blocked");
    await expect(fs.stat(paths.attempt)).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  it("keeps Rollout cleanup and sidecar diagnostics behind the primary failure", async () => {
    const root = await temporary();
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    await fs.mkdir(paths.case_dir, { recursive: true });
    await fs.writeFile(path.join(paths.case_dir, "stale"), "old attempt");
    await blockAttemptWrites(paths.attempt);
    const armCleanupFailure = failPostAttemptSlotCleanup(paths.case_dir, "rollout cleanup detail");
    const summary = await launchRollout({
      config_path: await config(root), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false,
      engine: new FakeEngine(async (request) => {
        expect(await fs.readdir(mount(request, "/output/" + vanillaCase.case_id))).toEqual([]);
        armCleanupFailure();
        return failedContainer("build", "rollout primary", 31);
      }),
      cases: [vanillaCase], env: { TEST_MODEL_KEY: "q7" }
    });

    expect(summary.failures).toEqual([{
      case_id: vanillaCase.case_id,
      stage: "build",
      reason: expect.stringMatching(
        /^rollout primary Cleanup failed: rollout cleanup detail Attempt sidecar write failed:/
      ),
      exit_code: 31
    }]);
    await expect(fs.stat(paths.case_dir)).resolves.toBeDefined();
  });

  it("keeps a Judge failure when its attempt sidecar cannot be written", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const paths = judgeCasePaths(root, usabilityJudgeKey, "model", vanillaCase.case_id);
    await blockAttemptWrites(paths.attempt);
    const summary = await launchJudge({
      config_path: await config(root), root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false,
      engine: new FakeEngine(async () => failedContainer("evaluator", "judge primary", 29)),
      cases: [vanillaCase], env: { TEST_JUDGE_KEY: "j1" }
    });

    expect(summary.selected).toEqual({ succeeded: [], skipped: [], incomplete: [vanillaCase.case_id] });
    expect(summary.failures).toEqual([expect.objectContaining({
      case_id: vanillaCase.case_id,
      stage: "evaluator",
      reason: expect.stringMatching(/^judge primary Attempt sidecar write failed:/),
      exit_code: 29
    })]);
    await expect(fs.readFile(path.dirname(paths.attempt), "utf8")).resolves.toBe("blocked");
    await expect(fs.stat(paths.attempt)).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  it("keeps Judge cleanup and sidecar diagnostics behind the primary failure", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const paths = judgeCasePaths(root, usabilityJudgeKey, "model", vanillaCase.case_id);
    await fs.mkdir(paths.case_dir, { recursive: true });
    await fs.writeFile(path.join(paths.case_dir, "stale"), "old attempt");
    await blockAttemptWrites(paths.attempt);
    const armCleanupFailure = failPostAttemptSlotCleanup(paths.case_dir, "judge cleanup detail");
    const summary = await launchJudge({
      config_path: await config(root), root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false,
      engine: new FakeEngine(async (request) => {
        expect(await fs.readdir(mount(request, "/output/" + vanillaCase.case_id))).toEqual([]);
        armCleanupFailure();
        return failedContainer("evaluator", "judge primary", 37);
      }),
      cases: [vanillaCase], env: { TEST_JUDGE_KEY: "j1" }
    });

    expect(summary.failures).toEqual([{
      case_id: vanillaCase.case_id,
      stage: "evaluator",
      reason: expect.stringMatching(
        /^judge primary Cleanup failed: judge cleanup detail Attempt sidecar write failed:/
      ),
      exit_code: 37
    }]);
    await expect(fs.stat(paths.case_dir)).resolves.toBeDefined();
  });

  it("does not reverse committed manifests when old sidecar cleanup fails", async () => {
    const root = await temporary();
    const configPath = await config(root);
    const warning = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const rolloutPaths = rolloutCasePaths(root, "model", vanillaCase.case_id);
      await fs.mkdir(rolloutPaths.attempt, { recursive: true });
      const rollout = await launchRollout({
        config_path: configPath, root, model_key: "model",
        case_ids: [vanillaCase.case_id], all: false, force: false,
        engine: new FakeEngine(commitFakeWorker), cases: [vanillaCase], env: { TEST_MODEL_KEY: "q7" }
      });
      expect(rollout.selected).toEqual({ succeeded: [vanillaCase.case_id], skipped: [], incomplete: [] });

      const judgePaths = judgeCasePaths(root, usabilityJudgeKey, "model", vanillaCase.case_id);
      await fs.mkdir(judgePaths.attempt, { recursive: true });
      const judge = await launchJudge({
        config_path: configPath, root, model_key: "model", judge_key: usabilityJudgeKey,
        case_ids: [vanillaCase.case_id], all: false, force: false,
        engine: new FakeEngine(commitFakeJudge), cases: [vanillaCase], env: { TEST_JUDGE_KEY: "j1" }
      });
      expect(judge.selected).toEqual({ succeeded: [vanillaCase.case_id], skipped: [], incomplete: [] });
      expect(warning.mock.calls.flat().join(" ")).toContain("sidecar cleanup failed");
    } finally {
      warning.mockRestore();
    }
  });

  it("keeps a committed rollout when cancellation arrives after the manifest", async () => {
    const root = await temporary();
    const controller = new AbortController();
    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    const summary = await launchRollout({
      config_path: await config(root), root, model_key: "model",
      case_ids: [vanillaCase.case_id], all: false, force: false,
      engine: new FakeEngine(async (request) => {
        await commitFakeWorker(request);
        controller.abort(new Error("late cancellation after commit"));
        return failedContainer("worker", "late cancellation after commit", 1);
      }),
      cases: [vanillaCase], env: { TEST_MODEL_KEY: "q7" }, signal: controller.signal
    });

    expect(summary.selected).toEqual({ succeeded: [vanillaCase.case_id], skipped: [], incomplete: [] });
    expect(summary.failures).toEqual([]);
    expect((await inspectRolloutSlot({ root, modelKey: "model", caseId: vanillaCase.case_id })).status).toBe("valid");
    await expect(fs.stat(paths.attempt)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reuses a historical Judge result without current rollout or config", async () => {
    const root = await temporary();
    const rollout = await writeRolloutSlot(root);
    await writeJudgeSlot(root, rollout);
    await fs.rm(rolloutCasePaths(root, "model", vanillaCase.case_id).case_dir, { recursive: true, force: true });
    const engine = new FakeEngine();
    const summary = await launchJudge({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false, engine, cases: [vanillaCase]
    });
    expect(summary.selected.skipped).toEqual([vanillaCase.case_id]);
    expect(summary.aggregate).toMatchObject({ usable: 1 });
    expect(engine.resolve_count).toBe(0);
  });

  it("does not select a rollout whose template differs from the dataset", async () => {
    const root = await temporary();
    await writeRolloutSlot(root, { ...vanillaCase, template_id: "react-vite-tailwind" });
    const engine = new FakeEngine();
    const summary = await launchJudge({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false, engine, cases: [vanillaCase]
    });
    expect(summary.selected).toEqual({ succeeded: [], skipped: [], incomplete: [vanillaCase.case_id] });
    expect(summary.failures).toEqual([
      expect.objectContaining({ stage: "rollout", reason: "Rollout template does not match dataset case." })
    ]);
    expect(engine.resolve_count).toBe(0);
    expect(engine.requests).toEqual([]);
  });

  it("keeps a wrong-template historical Judge valid but does not reuse or aggregate it", async () => {
    const root = await temporary();
    const wrongRollout = await writeRolloutSlot(root, {
      ...vanillaCase, template_id: "react-vite-tailwind"
    });
    await writeJudgeSlot(root, wrongRollout);
    await fs.rm(rolloutCasePaths(root, "model", vanillaCase.case_id).case_dir, { recursive: true, force: true });
    await expect(inspectJudgeSlot({
      root, judgeKey: usabilityJudgeKey, modelKey: "model", caseId: vanillaCase.case_id
    })).resolves.toMatchObject({ status: "valid" });

    const engine = new FakeEngine();
    const summary = await launchJudge({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false, engine, cases: [vanillaCase]
    });
    expect(summary.selected).toEqual({ succeeded: [], skipped: [], incomplete: [vanillaCase.case_id] });
    expect(summary.aggregate).toEqual({
      total_cases: 1, usable: 0, unusable: 0, incomplete: 1, usable_rate: 0
    });
    expect(engine.resolve_count).toBe(0);
  });

  it("does not aggregate a wrong-template aesthetic Judge result", async () => {
    const root = await temporary();
    const wrongRollout = await writeRolloutSlot(root, {
      ...vanillaCase, template_id: "react-vite-tailwind"
    });
    await writeJudgeSlot(root, wrongRollout, aestheticJudgeKey, aestheticResult(true));
    await expect(aggregateJudgeResults(root, aestheticJudgeKey, "model", [vanillaCase])).resolves.toEqual({
      total_cases: 1, completed: 0, incomplete: 1, score_sum: 0, score: 0
    });
  });

  it("leaves an invalid Judge slot untouched when no rollout exists", async () => {
    const root = await temporary();
    const paths = judgeCasePaths(root, usabilityJudgeKey, "model", vanillaCase.case_id);
    await fs.mkdir(paths.case_dir, { recursive: true });
    await fs.writeFile(path.join(paths.case_dir, "partial"), "keep");
    const summary = await launchJudge({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false, engine: new FakeEngine(), cases: [vanillaCase]
    });
    expect(summary.selected.incomplete).toEqual([vanillaCase.case_id]);
    await expect(fs.readFile(path.join(paths.case_dir, "partial"), "utf8")).resolves.toBe("keep");
    await expect(fs.stat(paths.attempt)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes a forced Judge slot after valid config even when its rollout is missing", async () => {
    const root = await temporary();
    const rollout = await writeRolloutSlot(root);
    await writeJudgeSlot(root, rollout);
    const judgePaths = judgeCasePaths(root, usabilityJudgeKey, "model", vanillaCase.case_id);
    await fs.rm(rolloutCasePaths(root, "model", vanillaCase.case_id).case_dir, { recursive: true, force: true });
    const engine = new FakeEngine();
    const summary = await launchJudge({
      config_path: await config(root), root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: true,
      engine, cases: [vanillaCase]
    });
    expect(summary.selected).toEqual({ succeeded: [], skipped: [], incomplete: [vanillaCase.case_id] });
    expect(summary.aggregate).toMatchObject({ usable: 0, unusable: 0, incomplete: 1 });
    await expect(fs.stat(judgePaths.case_dir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(engine.resolve_count).toBe(0);
    expect(engine.requests).toEqual([]);
  });

  it("rejects an unknown reward policy before cache inspection", async () => {
    const parent = await temporary();
    const root = path.join(parent, "must-not-be-created");
    const engine = new FakeEngine();
    await expect(launchJudge({
      config_path: path.join(parent, "missing.yaml"), root, model_key: "model", judge_key: "judge",
      case_ids: [vanillaCase.case_id], all: false, force: false, engine, cases: [vanillaCase]
    })).rejects.toThrow("Invalid input");
    await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(engine.requests).toEqual([]);
  });

  it("passes only the selected external catalog model into the Judge container", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const configPath = await config(root);
    const catalogPath = path.join(root, "catalog.json");
    await fs.writeFile(catalogPath, JSON.stringify({auth:"not-forwarded", models:[catalogModel]}));
    await fs.writeFile(configPath, (await fs.readFile(configPath,"utf8")).replace(
      `  ${usabilityJudgeKey}:`, `  ${usabilityJudgeKey}:\n    model_catalog_json: ${catalogPath}`
    ));
    const engine = new FakeEngine(async request => {
      const input = JSON.parse(await fs.readFile(mount(request,"/input/case.json"),"utf8"));
      expect(input.evaluator.model_catalog).toEqual(catalogModel);
      expect(JSON.stringify(input)).not.toContain("not-forwarded");
      return commitFakeJudge(request);
    });
    expect((await launchJudge({
      config_path: configPath, root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all:false, force:false, engine,
      env:{TEST_JUDGE_KEY:"j1"}, cases:[vanillaCase]
    })).selected.succeeded).toEqual([vanillaCase.case_id]);
    const manifest = JSON.parse(await fs.readFile(mount(engine.requests[0], "/output/" + vanillaCase.case_id) + "/manifest.json", "utf8"));
    expect(manifest.evaluator.parameters.model_catalog_sha256).toBe(judgeCatalogHash(catalogModel));
    expect(JSON.stringify(manifest)).not.toContain(catalogModel.base_instructions);
    await fs.writeFile(catalogPath, JSON.stringify({models:[]}));
    const invalid = await launchJudge({
      config_path: configPath, root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all:false, force:true, engine,
      env:{TEST_JUDGE_KEY:"j1"}, cases:[vanillaCase]
    });
    expect(invalid.selected.incomplete).toEqual([vanillaCase.case_id]);
    expect(engine.requests).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(mount(engine.requests[0], "/output/" + vanillaCase.case_id) + "/manifest.json", "utf8")))
      .toEqual(manifest);
  });

  it("passes original metadata to Judge and prevents reusing results with different metadata", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const source = path.join(root, "original.jsonl");
    const writeSource = (has_db: boolean) => fs.writeFile(source, JSON.stringify({
      case_id: vanillaCase.case_id, app_type: "Game", has_db, token: "not-forwarded"
    }));
    await writeSource(true);
    const received: JudgeCaseInput[] = [];
    const engine = new FakeEngine(async request => {
      received.push(JSON.parse(await fs.readFile(mount(request, "/input/case.json"), "utf8")));
      return commitFakeJudge(request);
    });
    const options = {
      config_path: await config(root), root, model_key: "model", judge_key: usabilityJudgeKey,
      judge_input_path: source, case_ids: [vanillaCase.case_id], all: false, force: false, engine,
      env: { TEST_JUDGE_KEY: "j1", PLAYWRIGHT_MCP_PROXY_SERVER: "http://proxy.example:8080",
        PLAYWRIGHT_MCP_PROXY_BYPASS: "localhost,127.0.0.1", UNRELATED_SECRET: "not-forwarded" }, cases: [vanillaCase]
    };
    expect((await launchJudge(options)).selected.succeeded).toEqual([vanillaCase.case_id]);
    expect(received[0].judge_metadata).toEqual({ app_type: "Game", has_db: true });
    expect(received[0].evaluator).toMatchObject({reasoning_effort:"xhigh", reasoning_summary:"detailed"});
    expect(engine.requests[0].env).not.toHaveProperty("PLAYWRIGHT_MCP_PROXY_SERVER");
    expect(engine.requests[0].env).not.toHaveProperty("PLAYWRIGHT_MCP_PROXY_BYPASS");
    expect(engine.requests[0].env).not.toHaveProperty("UNRELATED_SECRET");
    expect(JSON.stringify(received[0])).not.toContain("proxy.example");
    expect(JSON.stringify(received[0])).not.toContain("not-forwarded");
    expect((await launchJudge(options)).selected.skipped).toEqual([vanillaCase.case_id]);
    await writeSource(false);
    await expect(launchJudge(options)).rejects.toThrow("Judge metadata changed");
    expect(received).toHaveLength(1);
    expect((await launchJudge({ ...options, force: true })).selected.succeeded).toEqual([vanillaCase.case_id]);
    expect(received[1].judge_metadata).toEqual({ app_type: "Game", has_db: false });
  });

  it("counts failed rollouts as unusable without fabricating Judge results, and respects successful retries", async () => {
    const root = await temporary();
    const aggregate = () => aggregateJudgeResults(root, usabilityJudgeKey, "model", [vanillaCase]);
    expect(await aggregate()).toMatchObject({ unusable: 0, incomplete: 1 });
    await writeRolloutAttempt(root, "model", {
      format: ATTEMPT_FORMAT, case_id: vanillaCase.case_id, attempt_id: "failed_rollout",
      stage: "build", reason: "Build failed", exit_code: 1
    });
    const engine = new FakeEngine();
    const summarize = () => launchJudge({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [], all: false, force: false, engine, cases: [vanillaCase]
    });
    const summary = await summarize();
    expect(summary.aggregate).toEqual({ total_cases: 1, usable: 0, unusable: 0, incomplete: 1, usable_rate: 0 });
    expect(summary.aggregate_with_rollout_failures).toEqual({ total_cases: 1, usable: 0, unusable: 1, incomplete: 0, usable_rate: 0 });
    expect(await aggregate()).toEqual(summary.aggregate);
    expect(engine.requests).toEqual([]);
    expect((await inspectJudgeSlot({ root, judgeKey: usabilityJudgeKey, modelKey: "model", caseId: vanillaCase.case_id })).status).toBe("missing");
    const rollout = await writeRolloutSlot(root);
    expect(await aggregate()).toMatchObject({ unusable: 0, incomplete: 1 });
    const retried = await summarize();
    expect(retried.aggregate_with_rollout_failures).toEqual(retried.aggregate);
    await writeJudgeSlot(root, rollout);
    expect(await aggregate()).toMatchObject({ usable: 1, unusable: 0, incomplete: 0 });
    const judged = await summarize();
    expect(judged.aggregate_with_rollout_failures).toEqual(judged.aggregate);
  });

  it("does not treat malformed or mismatched rollout failure records as unusable", async () => {
    const root = await temporary();
    const file = rolloutCasePaths(root, "model", vanillaCase.case_id).attempt;
    await fs.mkdir(path.dirname(file), { recursive: true });
    for (const raw of ["invalid", JSON.stringify({
      format: ATTEMPT_FORMAT, case_id: "different-case", attempt_id: "failed_rollout",
      stage: "build", reason: "Build failed", exit_code: 1
    })]) {
      await fs.writeFile(file, raw);
      expect(await aggregateJudgeResults(root, usabilityJudgeKey, "model", [vanillaCase]))
        .toMatchObject({ unusable: 0, incomplete: 1 });
      const summary = await launchJudge({
        config_path: path.join(root, "missing.yaml"), root, model_key: "model", judge_key: usabilityJudgeKey,
        case_ids: [], all: false, force: false, engine: new FakeEngine(), cases: [vanillaCase]
      });
      expect(summary.aggregate_with_rollout_failures).toEqual(summary.aggregate);
    }
  });

  it("commits a Judge result and aggregates over the full dataset denominator", async () => {
    const root = await temporary();
    await writeRolloutSlot(root);
    const engine = new FakeEngine(commitFakeJudge);
    const summary = await launchJudge({
      config_path: await config(root), root, model_key: "model", judge_key: usabilityJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false, engine,
      env: { TEST_JUDGE_KEY: "j1" }, cases: OFFICIAL_CASES
    });
    expect(summary.selected.succeeded).toEqual([vanillaCase.case_id]);
    expect(summary.aggregate).toMatchObject({
      total_cases: OFFICIAL_CASES.length, usable: 1, unusable: 0, incomplete: OFFICIAL_CASES.length - 1
    });
    await expect(aggregateJudgeResults(root, usabilityJudgeKey, "model", OFFICIAL_CASES))
      .resolves.toMatchObject({ usable_rate: 1 / OFFICIAL_CASES.length });
  });

  it.each(["不可用", "基本可用", "优秀", "可用"] as const)("aggregates sealed rating %s with the full dataset denominator", async (rating) => {
    const root = await temporary();
    const rollout = await writeRolloutSlot(root);
    await writeJudgeSlot(root, rollout, usabilityJudgeKey, usabilityJudgeResultSchema.parse({ rating }));
    const usable = rating === "不可用" ? 0 : 1;
    await expect(aggregateJudgeResults(root, usabilityJudgeKey, "model", OFFICIAL_CASES)).resolves.toEqual({
      total_cases: OFFICIAL_CASES.length,
      usable,
      unusable: 1 - usable,
      incomplete: OFFICIAL_CASES.length - 1,
      usable_rate: usable / OFFICIAL_CASES.length
    });
  });

  it("keeps aesthetic cache and aggregate independent from usability", async () => {
    const root = await temporary();
    const rollout = await writeRolloutSlot(root);
    await writeJudgeSlot(root, rollout, usabilityJudgeKey);
    const engine = new FakeEngine(commitFakeJudge);
    const summary = await launchJudge({
      config_path: await config(root), root, model_key: "model", judge_key: aestheticJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false, engine,
      env: { TEST_JUDGE_KEY: "j1" }, cases: OFFICIAL_CASES
    });
    expect(summary.selected).toEqual({ succeeded: [vanillaCase.case_id], skipped: [], incomplete: [] });
    expect(summary.aggregate).toEqual({
      total_cases: OFFICIAL_CASES.length,
      completed: 1,
      incomplete: OFFICIAL_CASES.length - 1,
      score_sum: 0,
      score: 0
    });
    expect(engine.requests).toHaveLength(1);
    await expect(aggregateJudgeResults(root, usabilityJudgeKey, "model", OFFICIAL_CASES))
      .resolves.toMatchObject({ usable: 1, incomplete: OFFICIAL_CASES.length - 1 });
  });

  it("returns both aesthetic aggregates for failed rollouts and respects retries", async () => {
    const root = await temporary();
    const engine = new FakeEngine();
    const summarize = () => launchJudge({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model", judge_key: aestheticJudgeKey,
      case_ids: [], all: false, force: false, engine, cases: [vanillaCase]
    });
    const missing = await summarize();
    expect(missing.aggregate_with_rollout_failures).toEqual(missing.aggregate);
    await writeRolloutAttempt(root, "model", {
      format: ATTEMPT_FORMAT, case_id: vanillaCase.case_id, attempt_id: "failed_rollout",
      stage: "build", reason: "Build failed", exit_code: 1
    });
    const failed = await summarize();
    expect(failed.aggregate).toEqual({ total_cases: 1, completed: 0, incomplete: 1, score_sum: 0, score: 0 });
    expect(failed.aggregate_with_rollout_failures).toEqual({ total_cases: 1, completed: 1, incomplete: 0, score_sum: 0, score: 0 });
    expect(engine.requests).toEqual([]);
    expect((await inspectJudgeSlot({ root, judgeKey: aestheticJudgeKey, modelKey: "model", caseId: vanillaCase.case_id })).status).toBe("missing");
    const rollout = await writeRolloutSlot(root);
    const retried = await summarize();
    expect(retried.aggregate_with_rollout_failures).toEqual(retried.aggregate);
    expect(retried.aggregate).toMatchObject({ completed: 0, incomplete: 1 });
    const positive = aestheticResult(true);
    for (const check of Object.values(positive.dimensions.visual_strengths.checks)) check.exist = 1;
    await writeJudgeSlot(root, rollout, aestheticJudgeKey, positive);
    const judged = await summarize();
    expect(judged.aggregate_with_rollout_failures).toEqual(judged.aggregate);
    expect(judged.aggregate).toMatchObject({ completed: 1, incomplete: 0, score_sum: 1, score: 1 });
  });

  it("recomputes cached checklist rules and counts unavailable_blank as completed with zero reward", async () => {
    const root = await temporary();
    const rollout = await writeRolloutSlot(root);
    const positiveKey = "aesthetic.positive" as const;
    const positive = aestheticResult(true);
    for (const check of Object.values(positive.dimensions.visual_strengths.checks)) check.exist = 1;
    await writeJudgeSlot(root, rollout, positiveKey, positive);
    await fs.rm(rolloutCasePaths(root, "model", vanillaCase.case_id).case_dir, { recursive: true, force: true });
    const engine = new FakeEngine();
    const cached = await launchJudge({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model", judge_key: positiveKey,
      case_ids: [vanillaCase.case_id], all: false, force: false, engine, cases: OFFICIAL_CASES
    });
    expect(cached.selected.skipped).toEqual([vanillaCase.case_id]);
    expect(cached.aggregate).toMatchObject({
      completed: 1, score_sum: 1, score: 1 / OFFICIAL_CASES.length
    });
    expect(engine.resolve_count).toBe(0);

    const blank = aestheticResult(false);
    blank.access_status = {
      status: "unavailable_blank", is_evaluable: 0, evidence: "The app loaded without readable content."
    };
    for (const dimension of Object.values(blank.dimensions)) {
      for (const check of Object.values(dimension.checks)) check.exist = 0;
    }
    await writeJudgeSlot(root, rollout, "aesthetic.blank", blank);
    const blankSummary = await launchJudge({
      config_path: path.join(root, "missing.yaml"), root, model_key: "model", judge_key: "aesthetic.blank",
      case_ids: [vanillaCase.case_id], all: false, force: false, engine, cases: OFFICIAL_CASES
    });
    expect(blankSummary.aggregate_with_rollout_failures).toEqual(blankSummary.aggregate);
    expect(blankSummary.aggregate_with_rollout_failures).toMatchObject({ completed: 1, score_sum: 0, score: 0 });
    await expect(aggregateJudgeResults(root, "aesthetic.blank", "model", OFFICIAL_CASES)).resolves.toEqual({
      total_cases: OFFICIAL_CASES.length,
      completed: 1,
      incomplete: OFFICIAL_CASES.length - 1,
      score_sum: 0,
      score: 0
    });
  });

  it("isolates an aesthetic attempt failure from a committed usability result", async () => {
    const root = await temporary();
    const rollout = await writeRolloutSlot(root);
    await writeJudgeSlot(root, rollout, usabilityJudgeKey);
    const engine = new FakeEngine(async () => ({
      exit_code: 1,
      signal: null,
      stdout: "",
      stderr: JSON.stringify({ status: "failed", stage: "evaluator", reason: "invalid aesthetic output", exit_code: 1 })
    }));
    const summary = await launchJudge({
      config_path: await config(root), root, model_key: "model", judge_key: aestheticJudgeKey,
      case_ids: [vanillaCase.case_id], all: false, force: false, engine,
      env: { TEST_JUDGE_KEY: "j1" }, cases: OFFICIAL_CASES
    });
    expect(summary.selected.incomplete).toEqual([vanillaCase.case_id]);
    expect(summary.aggregate).toMatchObject({ completed: 0, score_sum: 0, score: 0, incomplete: OFFICIAL_CASES.length });
    const aestheticPaths = judgeCasePaths(root, aestheticJudgeKey, "model", vanillaCase.case_id);
    await expect(fs.stat(aestheticPaths.manifest)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(aestheticPaths.attempt, "utf8")).resolves.toContain("invalid aesthetic output");
    await expect(aggregateJudgeResults(root, usabilityJudgeKey, "model", OFFICIAL_CASES))
      .resolves.toMatchObject({ usable: 1, incomplete: OFFICIAL_CASES.length - 1 });
  });
});
