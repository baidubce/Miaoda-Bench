import { expect, it } from "vitest";
import { judgeConfigSchema } from "../src/contracts.js";
import { loadConfig } from "../src/config.js";
import { selectJudgeCatalogModel, judgeCatalogHash, loadJudgeCatalogModel } from "../src/judge/model-catalog.js";
import { catalogModel } from "./fixtures/judge-catalog.js";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { runCodexEvaluator } from "../src/judge/evaluator.js";
import { vanillaCase, usabilityJudgeKey } from "./helpers.js";

it("loads the bundled catalog for both example Judge profiles", async () => {
  const { config } = await loadConfig("config.example.yaml");
  for (const key of ["usability.example", "aesthetic.example"] as const) {
    const judge = config.judges[key]!;
    expect(judge.model_id).toBe("gpt-5.5");
    const model = await loadJudgeCatalogModel(judge.model_catalog_json!, judge.model_id);
    expect(model.slug).toBe("gpt-5.5");
    expect(model.model_messages?.instructions_template).toBeTruthy();
  }
});

it("selects exactly one model, preserves behavior and excludes unrelated configuration", () => {
  const result = selectJudgeCatalogModel(JSON.stringify({ auth: "secret", models: [
    { ...catalogModel, slug: "other", base_instructions: "private-other-model" },
    { ...catalogModel, provider_key: "secret" }
  ] }), catalogModel.slug);
  expect(result).toEqual(catalogModel);
  expect(JSON.stringify(result)).not.toContain("secret");
  expect(judgeCatalogHash(result)).toMatch(/^[a-f0-9]{64}$/);
  expect(judgeCatalogHash({ ...result, base_instructions: "changed" })).not.toBe(judgeCatalogHash(result));
});

it("fails closed on invalid JSON, missing or duplicate models and incomplete behavior", () => {
  for (const value of ["bad", "{}", JSON.stringify({models:[]}),
    JSON.stringify({models:[catalogModel,catalogModel]}), JSON.stringify({models:[{slug:catalogModel.slug}]})]) {
    expect(() => selectJudgeCatalogModel(value, catalogModel.slug)).toThrow("Judge model catalog");
  }
});

it("accepts relative and absolute catalog paths but rejects empty paths", () => {
  const config = { model_id: "test", endpoint: "https://judge.example/v1" };
  expect(judgeConfigSchema.parse({ ...config, model_catalog_json: "/private/catalog.json" }).model_catalog_json)
    .toBe("/private/catalog.json");
  expect(judgeConfigSchema.parse({ ...config, model_catalog_json: "catalog.json" }).model_catalog_json).toBe("catalog.json");
  expect(judgeConfigSchema.safeParse({ ...config, model_catalog_json: "  " }).success).toBe(false);
});

it("resolves catalog paths from the config directory independently of the working directory", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "catalog-config-"));
  try {
    const catalogPath = path.join(root, "catalog.json");
    await fs.writeFile(catalogPath, JSON.stringify({ models: [catalogModel] }));
    for (const configuredPath of ["catalog.json", catalogPath]) {
      const file = path.join(root, "config.json");
      await fs.writeFile(file, JSON.stringify({ judges: {
        "usability.test": { model_id: catalogModel.slug, endpoint: "https://judge.example/v1", model_catalog_json: configuredPath }
      } }));
      const { config } = await loadConfig(file);
      expect(config.judges["usability.test"]!.model_catalog_json).toBe(catalogPath);
      expect(await loadJudgeCatalogModel(config.judges["usability.test"]!.model_catalog_json!, catalogModel.slug)).toEqual(catalogModel);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.runIf(process.env.CODE_ARENA_CODEX_CATALOG_E2E === "1")("loads the catalog in the real Codex request despite --ignore-user-config", async () => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "judge-catalog-e2e-"));
  const model = process.env.CODE_ARENA_TEST_CATALOG_PATH
    ? await loadJudgeCatalogModel(process.env.CODE_ARENA_TEST_CATALOG_PATH, "gpt-5.5") : catalogModel;
  const requests: Array<{ instructions?: string; tools?: Array<{name?: string}>; reasoning?: {effort?:string;summary?:string} }> = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    try { requests.push(JSON.parse(Buffer.concat(chunks).toString())); } catch { /* Non-Responses discovery request. */ }
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({error:{message:"Local request capture complete",type:"invalid_request_error"}}));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    await expect(runCodexEvaluator({
      work_dir: work, app_url: "http://127.0.0.1:3000", case: vanillaCase, judge_key: usabilityJudgeKey,
      model_id: model.slug, model_catalog: model,
      endpoint: `http://127.0.0.1:${(server.address() as {port:number}).port}/v1`, credential: "local-fixture-key",
      reasoning_effort: "high", timeout_ms: 20000, max_output_bytes: 100000, signal: new AbortController().signal
    })).rejects.toThrow("evaluator_exit");
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.some(request => request.reasoning?.effort === "high" && request.reasoning.summary === "detailed")).toBe(true);
    const expectedInstructions = model.model_messages
      ? model.model_messages.instructions_template.replace("{{ personality }}", model.model_messages.instructions_variables.personality_pragmatic)
      : model.base_instructions;
    expect(requests.some(request => request.instructions?.trim() === expectedInstructions.trim())).toBe(true);
    // Codex 0.142.5 enables unified exec by default, even when the catalog declares shell_command.
    expect(requests.flatMap(request => request.tools?.map(tool => tool.name) ?? [])).toContain("exec_command");
    expect((await fs.stat(path.join(work, "home/.codex/model_catalog.json"))).mode & 0o777).toBe(0o600);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(work, {recursive:true,force:true});
  }
}, 30000);
