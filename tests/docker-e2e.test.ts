import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { loadDataset } from "../src/benchmark.js";
import { inspectRolloutSlot, rolloutCasePaths } from "../src/artifacts/index.js";
import type { BenchCase } from "../src/contracts.js";
import { DockerCliEngine } from "../src/launcher/docker.js";
import { launchRollout } from "../src/launcher/rollout.js";
import { launchServe } from "../src/launcher/serve.js";

const execute = promisify(execFile);
const enabled = process.env.CODE_ARENA_DOCKER_E2E === "1";

async function docker(...args: string[]): Promise<string> {
  const result = await execute("docker", args, { encoding: "utf8", maxBuffer: 2_000_000 });
  return String(result.stdout).trim();
}

async function waitForFixture(name: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if ((await docker("logs", name).catch(() => "")).includes("ready")) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Model fixture did not become ready.");
}

async function smokeServe(root: string, caseValue: BenchCase, engine: DockerCliEngine): Promise<void> {
  const controller = new AbortController();
  let resolveReady!: (url: string) => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<string>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const output = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    const match = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/);
    if (match) resolveReady(match[0]);
    return true;
  }) as typeof process.stdout.write);
  const serving = launchServe({
    root,
    model_key: "fixture-model",
    case_id: caseValue.case_id,
    engine,
    signal: controller.signal
  });
  void serving.catch(rejectReady);
  try {
    const url = await ready;
    const route = caseValue.template_id === "react-vite-tailwind" ? "/deep/route" : "/";
    const response = await fetch(url + route, { signal: AbortSignal.timeout(10_000) });
    expect(response.status).toBe(200);
    const html = await response.text();
    if (caseValue.template_id === "react-vite-tailwind") {
      const asset = html.match(/src="([^"?]+\.js)(?:\?[^\"]*)?"/)?.[1];
      expect(asset).toBeTruthy();
      const script = await fetch(new URL(asset!, url), { signal: AbortSignal.timeout(10_000) });
      expect(script.status).toBe(200);
      expect(await script.text()).toContain(caseValue.case_id);
    } else {
      expect(html).toContain(caseValue.case_id);
    }
    if (caseValue.template_id === "nextjs-sqlite") {
      const asset = html.match(/(?:src|href)="([^"?]+\.(?:js|css))(?:\?[^\"]*)?"/)?.[1];
      expect(asset).toBeTruthy();
      expect((await fetch(new URL(asset!, url), { signal: AbortSignal.timeout(10_000) })).status).toBe(200);
    }
  } finally {
    controller.abort(new Error("Serve smoke completed."));
    await serving;
    output.mockRestore();
  }
  expect(await docker(
    "ps", "--all", "--filter", `name=code-arena-serve-fixture-model-${caseValue.case_id}`,
    "--format", "{{.Names}}"
  )).toBe("");
}

it.runIf(enabled)("Bench runtime utilities", async () => {
  const image = process.env.CODE_ARENA_E2E_IMAGE ?? "code-arena-bench:contract-test";
  expect(await docker("run", "--rm", "--platform", "linux/amd64", "--entrypoint", "curl", image, "--version"))
    .toMatch(/^curl /);
  const python = [
    "import functools, html, http.server, json, pathlib, shutil, tempfile, threading, urllib.request",
    "with tempfile.TemporaryDirectory(prefix='code-arena-python-', dir='/var/tmp') as directory:",
    "    root = pathlib.Path(directory)",
    "    value = {'text': '<fixture>&', 'numbers': [1, 2, 3]}",
    "    source = root / 'source.json'",
    "    source.write_text(json.dumps(value), encoding='utf-8')",
    "    copied = root / 'copied.json'",
    "    shutil.copyfile(source, copied)",
    "    assert json.loads(copied.read_text(encoding='utf-8')) == value",
    "    assert html.escape(value['text']) == '&lt;fixture&gt;&amp;'",
    "    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=directory)",
    "    with http.server.HTTPServer(('127.0.0.1', 0), handler) as server:",
    "        thread = threading.Thread(target=server.serve_forever)",
    "        thread.start()",
    "        try:",
    "            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))",
    "            with opener.open(f'http://127.0.0.1:{server.server_port}/copied.json', timeout=5) as response:",
    "                assert response.status == 200",
    "                assert json.load(response) == value",
    "        finally:",
    "            server.shutdown()",
    "            thread.join()",
    "print('python-standard-library-ok')"
  ].join("\n");
  expect(await docker(
    "run", "--rm", "--platform", "linux/amd64", "--network", "none", "--entrypoint", "python3", image, "-c", python
  )).toBe("python-standard-library-ok");
  expect(await docker(
    "run", "--rm", "--platform", "linux/amd64", "--entrypoint", "node", image,
    "--input-type=module", "--eval",
    "const { default: sharp } = await import('sharp'); process.stdout.write(sharp.versions.sharp);"
  )).toBe("0.34.5");
});

it.runIf(enabled)("Bench npm registry", async () => {
  const image = process.env.CODE_ARENA_E2E_IMAGE ?? "code-arena-bench:contract-test";
  const fixturePath = path.join(process.cwd(), "tests/fixtures/npm-registry.mjs");
  const result = JSON.parse(await docker(
    "run", "--rm", "--platform", "linux/amd64", "--network", "none",
    "--volume", `${fixturePath}:/fixture/npm-registry.mjs:ro`, "--entrypoint", "node", image,
    "--input-type=module", "--eval", [
      "import { WorkspaceBuilder } from '/app/dist/worker/build.js';",
      "import { createRegistryFixture, verifyRegistry } from '/fixture/npm-registry.mjs';",
      "const fixture = await createRegistryFixture();",
      "try {",
      "  process.env.CODE_ARENA_NPM_REGISTRY = fixture.registry;",
      "  const builder = new WorkspaceBuilder('react-vite-tailwind', fixture.workspace, fixture.root + '/state', new AbortController().signal, 30000);",
      "  console.log(JSON.stringify(await verifyRegistry(builder, fixture)));",
      "} finally { await fixture.close(); }"
    ].join("\n")
  ));
  expect(result).toMatchObject({ status: "npm-registry-ok", node: expect.any(String), npm: expect.any(String) });
  console.info(`Bench npm registry: Node ${result.node}, npm ${result.npm}`);
});

it.runIf(enabled)("drives a fixed fixture for every template through real Docker rollout and serve", async () => {
  const image = process.env.CODE_ARENA_E2E_IMAGE ?? "code-arena-bench:contract-test";
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-docker-e2e-"));
  const fixtureName = `code-arena-model-fixture-${process.pid}`;
  const fixture = path.join(process.cwd(), "tests", "fixtures", "openai-chat-server.mjs");
  const config = path.join(root, "config.yaml");
  const datasetPath = path.join(root, "dataset.jsonl");
  const engine = new DockerCliEngine();
  try {
    await docker("rm", "--force", fixtureName).catch(() => "");
    await docker(
      "run", "--detach", "--rm", "--platform", "linux/amd64", "--name", fixtureName,
      "--volume", `${fixture}:/fixture/server.mjs:ro`, "--entrypoint", "node", image,
      "/fixture/server.mjs"
    );
    await waitForFixture(fixtureName);
    const address = await docker(
      "inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", fixtureName
    );
    expect(address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    await fs.writeFile(config, [
      "models:",
      "  fixture-model:",
      "    model_id: fixture-model",
      `    endpoint: http://${address}:18080`,
      "    supports_image_input: false",
      "    credential_env: FIXTURE_MODEL_CREDENTIAL",
      `bench_image: ${image}`,
      "rollout:",
      "  concurrency: 1",
      ""
    ].join("\n"));
    await fs.writeFile(datasetPath, [
      { case_id: "e2e-vanilla", template_id: "vanilla", query: "Build fixture e2e-vanilla", prd: "Show the case ID." },
      { case_id: "e2e-react", template_id: "react-vite-tailwind", query: "Build fixture e2e-react", prd: "Show the case ID." },
      { case_id: "e2e-next", template_id: "nextjs-sqlite", query: "Build fixture e2e-next", prd: "Show the case ID." }
    ].map((value) => JSON.stringify(value)).join("\n") + "\n");
    const cases = await loadDataset(datasetPath);

    const summary = await launchRollout({
      config_path: config,
      root,
      model_key: "fixture-model",
      case_ids: [],
      all: false,
      force: false,
      overrides: {
        case_timeout_ms: 900_000,
        model_timeout_ms: 30_000,
        model_max_attempts: 1,
        max_tool_steps: 2
      },
      engine,
      env: { FIXTURE_MODEL_CREDENTIAL: "fixture-secret" },
      cases
    });
    expect(summary.failures).toEqual([]);
    expect(summary.selected.succeeded).toEqual(cases.map((value) => value.case_id));

    for (const caseValue of cases) {
      const inspection = await inspectRolloutSlot({
        root,
        modelKey: "fixture-model",
        caseId: caseValue.case_id
      });
      expect(inspection.status).toBe("valid");
      const paths = rolloutCasePaths(root, "fixture-model", caseValue.case_id);
      expect((await fs.stat(path.join(paths.case_dir, "source"))).isDirectory()).toBe(true);
      expect((await fs.stat(path.join(paths.case_dir, "runtime"))).isDirectory()).toBe(true);
      expect(await docker(
        "ps", "--all", "--filter", `name=code-arena-worker-fixture-model-${caseValue.case_id}`,
        "--format", "{{.Names}}"
      )).toBe("");
      await smokeServe(root, caseValue, engine);
    }
  } finally {
    await docker("rm", "--force", fixtureName).catch(() => "");
    await fs.rm(root, { recursive: true, force: true });
  }
}, 1_200_000);
