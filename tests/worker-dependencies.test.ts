import { existsSync, promises as fs } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workerInput } from "../src/case-inputs.js";
import { runWorkerCase } from "../src/worker/case.js";
import { WorkspaceBuilder } from "../src/worker/build.js";
import { immutableImage, vanillaCase } from "./helpers.js";

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("worker dependency preparation", () => {
  it("installs locked dependencies once from the official registry", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-worker-deps-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    const state = path.join(root, "state");
    const bin = path.join(root, "bin");
    const calls = path.join(root, "npm-calls");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(workspace, "package-lock.json"), "{}\n");
    await fs.writeFile(
      path.join(bin, "npm"),
      `#!/bin/sh\nprintf '%s | %s\\n' "$*" "$npm_config_registry" >> '${calls}'\n`,
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    vi.stubEnv("CODE_ARENA_NPM_REGISTRY", undefined);
    vi.stubEnv("npm_config_registry", "https://host-setting.example");

    const builder = new WorkspaceBuilder(
      "nextjs-sqlite",
      workspace,
      state,
      new AbortController().signal,
      5_000
    );
    await builder.prepareDependencies();
    await builder.bash("true", undefined, 5_000);
    await builder.validate();
    await builder.validate();

    expect((await fs.readFile(calls, "utf8")).trim().split("\n")).toEqual([
      "ci --ignore-scripts | https://registry.npmjs.org",
      "run build | https://registry.npmjs.org",
      "run build | https://registry.npmjs.org"
    ]);
  });

  it("requires a starter lock file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-worker-no-lock-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    await fs.mkdir(workspace, { recursive: true });
    const builder = new WorkspaceBuilder(
      "react-vite-tailwind",
      workspace,
      path.join(root, "state"),
      new AbortController().signal,
      5_000
    );

    await expect(builder.prepareDependencies()).rejects.toThrow("Starter package-lock.json is missing.");
  });

  it("prepares dependencies before the first model request", async () => {
    let requestCount = 0;
    let installedBeforeRequest = false;
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-worker-preflight-"));
    roots.push(root);
    const bin = path.join(root, "bin");
    const installed = path.join(root, "installed");
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, "npm"), [
      "#!/bin/sh",
      `printf '%s' "$*" > '${installed}'`,
      ""
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);

    const server = createServer((request, response) => {
      requestCount += 1;
      installedBeforeRequest = existsSync(installed);
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      response.end([
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "content_filter" }] })}`,
        "data: [DONE]",
        ""
      ].join("\n\n"));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP address.");
    const inputPath = path.join(root, "input.json");
    const caseValue = { ...vanillaCase, case_id: "react-preflight", template_id: "react-vite-tailwind" as const };
    const outputDir = path.join(root, caseValue.case_id);
    await fs.writeFile(inputPath, JSON.stringify(workerInput({
      attempt_id: "attempt_preflight",
      case: caseValue,
      model: {
        model_key: "model", model_id: "provider-model", endpoint: `http://127.0.0.1:${address.port}`,
        supports_image_input: false, timeout_ms: 1_000, max_tokens: null, reasoning_effort: "provider_default"
      },
      budgets: {
        case_timeout_ms: 5_000, model_max_attempts: 1, max_tool_steps: 1, memory_mb: 512, pids_limit: 64
      },
      bench_image: immutableImage
    })));

    try {
      await expect(runWorkerCase({ input_path: inputPath, output_dir: outputDir, credential: "fixture-secret" }))
        .rejects.toMatchObject({ stage: "agent", message: expect.stringContaining("content filtering") });
      expect(requestCount).toBe(1);
      expect(installedBeforeRequest).toBe(true);
      expect(await fs.readFile(installed, "utf8")).toBe(
        "ci --ignore-scripts"
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not make a model request when dependency preparation fails", async () => {
    let requestCount = 0;
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-worker-preflight-fail-"));
    roots.push(root);
    const bin = path.join(root, "bin");
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, "npm"), "#!/bin/sh\necho fixture install failed >&2\nexit 7\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    const server = createServer((_request, response) => {
      requestCount += 1;
      response.writeHead(500).end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP address.");
    const inputPath = path.join(root, "input.json");
    const caseValue = { ...vanillaCase, case_id: "react-preflight-fail", template_id: "react-vite-tailwind" as const };
    const outputDir = path.join(root, caseValue.case_id);
    await fs.writeFile(inputPath, JSON.stringify(workerInput({
      attempt_id: "attempt_preflight_fail",
      case: caseValue,
      model: {
        model_key: "model", model_id: "provider-model", endpoint: `http://127.0.0.1:${address.port}`,
        supports_image_input: false, timeout_ms: 1_000, max_tokens: null, reasoning_effort: "provider_default"
      },
      budgets: {
        case_timeout_ms: 5_000, model_max_attempts: 1, max_tool_steps: 1, memory_mb: 512, pids_limit: 64
      },
      bench_image: immutableImage
    })));

    try {
      await expect(runWorkerCase({ input_path: inputPath, output_dir: outputDir, credential: "fixture-secret" }))
        .rejects.toMatchObject({ stage: "agent", message: expect.stringContaining("fixture install failed") });
      expect(requestCount).toBe(0);
      expect(await fs.readdir(outputDir)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps case cancellation authoritative during dependency preparation", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-worker-deps-cancel-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    const bin = path.join(root, "bin");
    await Promise.all([workspace, bin].map((directory) => fs.mkdir(directory, { recursive: true })));
    await fs.writeFile(path.join(workspace, "package-lock.json"), "{}\n");
    await fs.writeFile(path.join(bin, "npm"), "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    const controller = new AbortController();
    const builder = new WorkspaceBuilder(
      "react-vite-tailwind", workspace, path.join(root, "state"), controller.signal, 5_000
    );

    const pending = builder.prepareDependencies();
    setTimeout(() => controller.abort(new Error("case dependency cancellation")), 50);
    await expect(pending).rejects.toThrow("case dependency cancellation");
  });

  it("stops a content-filtered attempt before final build or artifact commit", async () => {
    let requestCount = 0;
    const server = createServer((request, response) => {
      requestCount += 1;
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      response.end([
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: "" }, finish_reason: "content_filter" }]
        })}`,
        "data: [DONE]",
        ""
      ].join("\n\n"));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP address.");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-worker-filtered-"));
    roots.push(root);
    const inputPath = path.join(root, "input.json");
    const outputDir = path.join(root, vanillaCase.case_id);
    await fs.writeFile(inputPath, JSON.stringify(workerInput({
      attempt_id: "attempt_filtered",
      case: vanillaCase,
      model: {
        model_key: "model",
        model_id: "provider-model",
        endpoint: `http://127.0.0.1:${address.port}`,
        supports_image_input: false,
        timeout_ms: 1_000,
        max_tokens: null,
        reasoning_effort: "provider_default"
      },
      budgets: {
        case_timeout_ms: 5_000,
        model_max_attempts: 3,
        max_tool_steps: 3,
        memory_mb: 512,
        pids_limit: 64
      },
      bench_image: immutableImage
    })));

    try {
      await expect(runWorkerCase({ input_path: inputPath, output_dir: outputDir, credential: "fixture-secret" }))
        .rejects.toMatchObject({ stage: "agent", message: expect.stringContaining("content filtering") });
      expect(requestCount).toBe(1);
      expect(await fs.readdir(outputDir)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails final Next.js packaging without committing a manifest when standalone is missing", async () => {
    let requestCount = 0;
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-worker-no-standalone-"));
    roots.push(root);
    const bin = path.join(root, "bin");
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, "npm"), [
      "#!/bin/sh",
      "if [ \"$1\" = ci ]; then exit 0; fi",
      "if [ \"$1\" = run ] && [ \"$2\" = build ]; then exit 0; fi",
      "exit 64",
      ""
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    const server = createServer((request, response) => {
      requestCount += 1;
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      response.end([
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}`,
        "data: [DONE]",
        ""
      ].join("\n\n"));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP address.");
    const inputPath = path.join(root, "input.json");
    const caseValue = { ...vanillaCase, case_id: "next-no-standalone", template_id: "nextjs-sqlite" as const };
    const outputDir = path.join(root, caseValue.case_id);
    await fs.writeFile(inputPath, JSON.stringify(workerInput({
      attempt_id: "attempt_no_standalone",
      case: caseValue,
      model: {
        model_key: "model", model_id: "provider-model", endpoint: `http://127.0.0.1:${address.port}`,
        supports_image_input: false, timeout_ms: 1_000, max_tokens: null, reasoning_effort: "provider_default"
      },
      budgets: {
        case_timeout_ms: 5_000, model_max_attempts: 1, max_tool_steps: 1, memory_mb: 512, pids_limit: 64
      },
      bench_image: immutableImage
    })));

    try {
      await expect(runWorkerCase({ input_path: inputPath, output_dir: outputDir, credential: "fixture-secret" }))
        .rejects.toMatchObject({
          stage: "build",
          message: expect.stringContaining('Restore output: "standalone" in next.config.ts and retry.')
        });
      expect(requestCount).toBe(1);
      expect(await fs.readdir(outputDir)).toEqual([]);
      await expect(fs.stat(path.join(outputDir, "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not commit a stale React runtime when the final build creates no output", async () => {
    let requestCount = 0;
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-worker-stale-react-"));
    roots.push(root);
    const bin = path.join(root, "bin");
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, "npm"), [
      "#!/bin/sh",
      "if [ \"$1\" = ci ]; then",
      "  mkdir -p dist",
      "  printf '<!doctype html><title>stale</title>' > dist/index.html",
      "  printf 'old runtime' > dist/stale.txt",
      "  exit 0",
      "fi",
      "if [ \"$1\" = run ] && [ \"$2\" = build ]; then exit 0; fi",
      "exit 64",
      ""
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    const server = createServer((request, response) => {
      requestCount += 1;
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      response.end([
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}`,
        "data: [DONE]",
        ""
      ].join("\n\n"));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP address.");
    const inputPath = path.join(root, "input.json");
    const caseValue = { ...vanillaCase, case_id: "react-stale-final", template_id: "react-vite-tailwind" as const };
    const outputDir = path.join(root, caseValue.case_id);
    await fs.writeFile(inputPath, JSON.stringify(workerInput({
      attempt_id: "attempt_stale_final",
      case: caseValue,
      model: {
        model_key: "model", model_id: "provider-model", endpoint: `http://127.0.0.1:${address.port}`,
        supports_image_input: false, timeout_ms: 1_000, max_tokens: null, reasoning_effort: "provider_default"
      },
      budgets: {
        case_timeout_ms: 5_000, model_max_attempts: 1, max_tool_steps: 1, memory_mb: 512, pids_limit: 64
      },
      bench_image: immutableImage
    })));

    try {
      await expect(runWorkerCase({ input_path: inputPath, output_dir: outputDir, credential: "fixture-secret" }))
        .rejects.toMatchObject({
          stage: "build",
          message: expect.stringContaining("[runtime_package] React production build did not create a dist directory.")
        });
      expect(requestCount).toBe(1);
      expect(await fs.readdir(outputDir)).toEqual([]);
      await expect(fs.stat(path.join(outputDir, "runtime", "app", "stale.txt")))
        .rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(path.join(outputDir, "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("finalizes a runnable artifact immediately after the last allowed tool call", async () => {
    let requestCount = 0;
    const html = "<!doctype html><html><body><h1>Budget finalization</h1></body></html>";
    const argumentsJson = JSON.stringify({ path: "index.html", content: html });
    const server = createServer((request, response) => {
      requestCount += 1;
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      response.end([
        `data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: {
              content: "",
              tool_calls: [{
                index: 0,
                id: "write-index",
                function: { name: "create_file", arguments: argumentsJson }
              }]
            },
            finish_reason: "tool_calls"
          }]
        })}`,
        "data: [DONE]",
        ""
      ].join("\n\n"));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP address.");
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-worker-budget-"));
    roots.push(root);
    const inputPath = path.join(root, "input.json");
    const outputDir = path.join(root, vanillaCase.case_id);
    await fs.writeFile(inputPath, JSON.stringify(workerInput({
      attempt_id: "attempt_budget_finalization",
      case: vanillaCase,
      model: {
        model_key: "model",
        model_id: "provider-model",
        endpoint: `http://127.0.0.1:${address.port}`,
        supports_image_input: false,
        timeout_ms: 2_000,
        max_tokens: null,
        reasoning_effort: "provider_default"
      },
      budgets: {
        case_timeout_ms: 10_000,
        model_max_attempts: 1,
        max_tool_steps: 1,
        memory_mb: 512,
        pids_limit: 64
      },
      bench_image: immutableImage
    })));

    try {
      const manifest = await runWorkerCase({
        input_path: inputPath, output_dir: outputDir, credential: "fixture-secret"
      });
      expect(requestCount).toBe(1);
      expect(manifest.usage).toEqual({ tool_steps_used: 1, completion_count: 1 });
      expect(manifest.model.parameters.supports_image_input).toBe(false);
      await expect(fs.readFile(path.join(outputDir, "source", "index.html"), "utf8")).resolves.toBe(html);
      await expect(fs.readFile(path.join(outputDir, "runtime", "app", "index.html"), "utf8")).resolves.toBe(html);
      expect((await fs.stat(path.join(outputDir, "manifest.json"))).isFile()).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
