import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTemplate } from "../src/rollout/templates/registry.js";
import { ToolDispatcher, type ToolRuntime } from "../src/rollout/tools/dispatcher.js";
import { toolDefinitions, validateToolArgs } from "../src/rollout/tools/definitions.js";
import { executeExternal } from "../src/rollout/tools/external.js";
import { Workspace } from "../src/rollout/tools/workspace.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function workspace(): Promise<Workspace> {
  const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-external-"));
  roots.push(root);
  return new Workspace(root);
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function extractResponseWithBytes(bytes: number, headers?: Record<string, string>): Response {
  const prefix = '{"results":[{"raw_content":"';
  const suffix = '"}]}';
  const contentLength = bytes - Buffer.byteLength(prefix + suffix);
  if (contentLength < 0) throw new Error("Response size is too small for the JSON envelope.");
  return new Response(prefix + "x".repeat(contentLength) + suffix, {
    headers: { "content-type": "application/json", ...headers }
  });
}

const runtime: ToolRuntime = {
  installPackages: async () => ({
    status: "success", exit_code: 0, signal: null, stdout: "", stderr: "",
    started_at: "2026-01-01T00:00:00.000Z", ended_at: "2026-01-01T00:00:00.000Z", duration_ms: 0
  }),
  validate: async () => ({ status: "success", stdout: "", stderr: "" }),
  buildAndStart: async () => ({ status: "success" }),
  bash: async () => ({
    status: "success", exit_code: 0, signal: null, stdout: "", stderr: "",
    started_at: "2026-01-01T00:00:00.000Z", ended_at: "2026-01-01T00:00:00.000Z", duration_ms: 0
  })
};

describe("rollout external tools", () => {
  it("projects search and image candidates preserving order and duplicates", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const longSearchText = "\u{1f642}".repeat(20_001);
    const repeated = { url: "https://example.com", title: "Repeated", content: longSearchText, unknown: { nested: [1, true, null] } };
    const results = [repeated, "provider-string", repeated, ...Array.from({ length: 6 }, (_, index) => ({ index }))];
    const images = [
      "https://img.example/a.jpg",
      { url: "https://img.example/b.jpg", description: "x".repeat(20_001), extra: [1, false] },
      "https://img.example/a.jpg",
      ...Array.from({ length: 5 }, (_, index) => ({ url: `https://img.example/${index}.jpg` }))
    ];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      if (String(input).endsWith("/extract")) return jsonResponse({ results: [{ raw_content: "page" }] });
      return jsonResponse({ results, images });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ws = await workspace();
    const env = { TAVILY_BASE_URL: "https://search.example/api/%2F///", TAVILY_API_KEY: "tavily-secret" };
    await expect(executeExternal("web_search", { query: "docs", depth: "3" }, ws, "vanilla", new AbortController().signal, env))
      .resolves.toEqual({ provider: "tavily", query: "docs", results: [
        { url: repeated.url, title: repeated.title, content: repeated.content },
        { url: repeated.url, title: repeated.title, content: repeated.content }
      ], truncated: false });
    await expect(executeExternal("web_fetch", { url: "https://example.com/docs" }, ws, "vanilla", new AbortController().signal, env)).resolves.toMatchObject({
      provider: "tavily", url: "https://example.com/docs"
    });
    await expect(executeExternal("fetch_media", { query: "mountains", count: 2 }, ws, "vanilla", new AbortController().signal, env))
      .resolves.toEqual({ provider: "tavily", query: "mountains", images: [
        { url: "https://img.example/a.jpg" }, { url: "https://img.example/b.jpg", description: "x".repeat(20_001) }
      ], truncated: true });
    await expect(executeExternal("fetch_media", { query: "default count" }, ws, "vanilla", new AbortController().signal, env))
      .resolves.toMatchObject({ provider: "tavily", query: "default count", images: expect.any(Array), truncated: true });
    expect(requests.map((request) => request.url)).toEqual([
      "https://search.example/api/%2F/search", "https://search.example/api/%2F/extract",
      "https://search.example/api/%2F/search", "https://search.example/api/%2F/search"
    ]);
    expect(requests[0]?.body).toMatchObject({ query: "docs", search_depth: "advanced", max_results: 8, include_images: false });
    expect(requests[1]?.body).toMatchObject({
      urls: ["https://example.com/docs"], extract_depth: "advanced", format: "markdown"
    });
    expect(requests[2]?.body).toMatchObject({ query: "mountains", max_results: 2, include_images: true });
    expect(requests[3]?.body).toMatchObject({ query: "default count", max_results: 6, include_images: true });
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: "Bearer tavily-secret" });
  });

  it.each(["web_search", "fetch_media"] as const)("bounds final %s JSON after redaction without splitting URLs", async (name) => {
    const ws = await workspace();
    const key = name === "web_search" ? "results" : "images";
    const field = name === "web_search" ? "content" : "description";
    const dispatcher = new ToolDispatcher(ws.root, getTemplate("vanilla"), runtime, new AbortController().signal, { TAVILY_API_KEY: "q7" });
    const args = name === "web_search" ? { query: "docs", depth: "3" } : { query: "docs", count: 10 };
    const entry = { url: "https://example.com/full", ...(name === "web_search" ? { title: "Complete title" } : {}), [field]: "" };
    const wrapper = { ok: true, result: { provider: "tavily", query: "docs", [key]: [entry], truncated: false } };
    const available = 50_000 - Array.from(JSON.stringify(wrapper)).length;
    let candidates: object[] = [{ ...entry, [field]: "\u{1f642}".repeat(available) }];
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ [key]: candidates })));
    const exact = await dispatcher.execute(name, args);
    expect(Array.from(exact.content)).toHaveLength(50_000);
    expect(JSON.parse(exact.content).result.truncated).toBe(false);
    candidates = [{ ...entry, [field]: "x".repeat(available - 2) + "q7" }];
    expect(Array.from(JSON.stringify({ ...wrapper, result: { ...wrapper.result, [key]: candidates } }))).toHaveLength(50_000);
    const expanded = await dispatcher.execute(name, args);
    expect(Array.from(expanded.content).length).toBeLessThanOrEqual(50_000);
    expect(JSON.parse(expanded.content).result.truncated).toBe(true);
    candidates = [{ ...entry, [field]: 'q7"\n\u{1f642}'.repeat(10_000) }, { url: "https://tail.example" }];
    const bounded = await dispatcher.execute(name, args);
    const result = JSON.parse(bounded.content).result;
    expect(Array.from(bounded.content).length).toBeLessThanOrEqual(50_000);
    expect(result.truncated).toBe(true);
    expect(result[key]).toHaveLength(1);
    expect(result[key][0].url).toBe(entry.url);
    if (name === "web_search") expect(result[key][0].title).toBe(entry.title);
    expect(bounded.content).not.toContain("q7");
    expect(bounded.content).toContain("[REDACTED]");
    expect(bounded.content).not.toContain("\ufffd");
    candidates = [{ url: "https://huge.example/" + "x".repeat(50_000), [field]: "" }, { url: "https://tail.example" }];
    expect(JSON.parse((await dispatcher.execute(name, args)).content).result).toMatchObject({ [key]: [], truncated: true });
  });

  it.each([
    ["1", 3, "basic"],
    ["2", 5, "basic"],
    ["3", 8, "advanced"]
  ] as const)("maps web_search depth %s to %i %s results", async (depth, maxResults, searchDepth) => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ results: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const ws = await workspace();
    const dispatcher = new ToolDispatcher(ws.root, getTemplate("vanilla"), runtime, new AbortController().signal, {
      TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token"
    });

    await expect(dispatcher.execute("web_search", { query: "documentation", depth }))
      .resolves.toMatchObject({ content: expect.stringContaining('"ok":true') });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      query: "documentation",
      max_results: maxResults,
      search_depth: searchDepth
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://search.example/search");
  });

  it("extracts Markdown with only a URL and rejects the removed format argument", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ results: [{ raw_content: "page" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const ws = await workspace();
    const dispatcher = new ToolDispatcher(ws.root, getTemplate("vanilla"), runtime, new AbortController().signal, {
      TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token"
    });
    const output = JSON.parse((await dispatcher.execute("web_fetch", {
      url: "https://example.com/docs"
    })).content);

    expect(output).toMatchObject({ ok: true, result: { content: "page" } });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ format: "markdown" });

    fetchMock.mockClear();
    const rejected = JSON.parse((await dispatcher.execute("web_fetch", {
      url: "https://example.com/docs", format: "markdown"
    })).content);
    expect(rejected).toMatchObject({ ok: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("publishes and applies the strict fetch_media count contract", () => {
    expect(validateToolArgs("fetch_media", { query: "mountains" })).toEqual({ query: "mountains", count: 6 });
    expect(validateToolArgs("fetch_media", { query: "mountains", count: 1 })).toEqual({ query: "mountains", count: 1 });
    expect(validateToolArgs("fetch_media", { query: "mountains", count: 10 })).toEqual({ query: "mountains", count: 10 });
    for (const value of [
      { query: "mountains", count: 0 }, { query: "mountains", count: 11 },
      { query: "mountains", media_type: "image" }, { query: "mountains", orientation: "landscape" },
      { query: "mountains", size: "large" }, { query: "mountains", locale: "en-US" }
    ]) expect(() => validateToolArgs("fetch_media", value)).toThrow();

    const definition = toolDefinitions(["fetch_media"])[0]!;
    const properties = definition.parameters.properties as Record<string, Record<string, unknown>>;
    expect(definition.description).toMatch(/Tavily.*image URL/);
    expect(definition.description).not.toMatch(/video|orientation|locale/i);
    expect(definition.parameters.required).toEqual(["query"]);
    expect(properties.count).toMatchObject({ default: 6, minimum: 1, maximum: 10 });
    expect(Object.keys(properties).sort()).toEqual(["count", "query"]);
  });

  it("accepts an exact 4 MiB extract response without Content-Length", async () => {
    const response = extractResponseWithBytes(4 * 1024 * 1024);
    expect(response.headers.get("content-length")).toBeNull();
    const fetchMock = vi.fn<typeof fetch>(async () => response);
    vi.stubGlobal("fetch", fetchMock);
    const result = await executeExternal(
      "web_fetch", { url: "https://example.com/large" }, await workspace(), "vanilla",
      new AbortController().signal, { TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token" }
    ) as Record<string, unknown>;

    expect(result).toMatchObject({ provider: "tavily", status: "success", truncated: true });
    expect(Object.keys(result).sort()).toEqual(["content", "provider", "status", "truncated", "url"]);
    expect(Array.from(result.content as string)).toHaveLength(100_000);
  });

  it("returns a structured error after the first byte beyond 4 MiB", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4 * 1024 * 1024));
        controller.enqueue(Uint8Array.of(0));
      },
      cancel() { cancelled = true; }
    });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(body)));
    const ws = await workspace();
    const dispatcher = new ToolDispatcher(ws.root, getTemplate("vanilla"), runtime, new AbortController().signal, {
      TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token"
    });
    const output = await dispatcher.execute("web_fetch", { url: "https://example.com/too-large" });

    expect(Object.keys(output)).toEqual(["content"]);
    expect(JSON.parse(output.content)).toMatchObject({
      ok: false,
      result: { error: expect.stringContaining("4 MiB size limit") }
    });
    expect(cancelled).toBe(true);
  });

  it("rejects an oversized Content-Length before parsing the response", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => extractResponseWithBytes(64, {
      "content-length": String(4 * 1024 * 1024 + 1)
    })));
    const ws = await workspace();
    const dispatcher = new ToolDispatcher(ws.root, getTemplate("vanilla"), runtime, new AbortController().signal, {
      TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token"
    });

    expect(JSON.parse((await dispatcher.execute("web_fetch", { url: "https://example.com/declared-large" })).content))
      .toMatchObject({ ok: false, result: { error: expect.stringContaining("4 MiB size limit") } });
  });

  it("truncates extracted Unicode content without duplicating the provider payload", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => jsonResponse({
      results: [{ title: "Large page", raw_content: "\u{1f642}".repeat(100_001) }]
    })));
    const result = await executeExternal(
      "web_fetch", { url: "https://example.com/unicode" }, await workspace(), "vanilla",
      new AbortController().signal, { TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token" }
    ) as Record<string, unknown>;

    expect(result).toMatchObject({ title: "Large page", truncated: true });
    expect(Array.from(result.content as string)).toHaveLength(100_000);
    expect(result.content).not.toContain("\ufffd");
    expect(result).not.toHaveProperty("results");
    expect(result).not.toHaveProperty("raw_content");
  });

  it("requires an extraction result with string content while accepting empty and fallback content", async () => {
    const payloads: Record<string, unknown>[] = [
      { results: [null, 1, []] },
      { results: [{ raw_content: 3, content: false }] }
    ];
    let responseIndex = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(payloads[responseIndex++]));
    vi.stubGlobal("fetch", fetchMock);
    const ws = await workspace();
    const dispatcher = new ToolDispatcher(ws.root, getTemplate("vanilla"), runtime, new AbortController().signal, {
      TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token"
    });
    for (const index of payloads.keys()) {
      const parsed = JSON.parse((await dispatcher.execute("web_fetch", { url: `https://example.com/malformed-${index}` })).content);
      expect(parsed).toMatchObject({ ok: false, result: { error: expect.stringMatching(/extraction result|text content/) } });
    }

    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ results: [{ raw_content: "", content: "fallback" }] }))
      .mockResolvedValueOnce(jsonResponse({ results: [{ content: "fallback" }] })));
    await expect(executeExternal(
      "web_fetch", { url: "https://example.com/empty" }, ws, "vanilla", new AbortController().signal,
      { TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token" }
    )).resolves.toMatchObject({ content: "", truncated: false });
    await expect(executeExternal(
      "web_fetch", { url: "https://example.com/fallback" }, ws, "vanilla", new AbortController().signal,
      { TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token" }
    )).resolves.toMatchObject({ content: "fallback", truncated: false });
  });

  it("keeps the exact 100,000-code-point web content boundary", async () => {
    const exact = "\u{1f642}".repeat(100_000);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => jsonResponse({ results: [{ raw_content: exact }] })));
    const result = await executeExternal(
      "web_fetch", { url: "https://example.com/exact" }, await workspace(), "vanilla",
      new AbortController().signal, { TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token" }
    ) as Record<string, unknown>;
    expect(Array.from(result.content as string)).toHaveLength(100_000);
    expect(result.truncated).toBe(false);
  });

  it("maps Tavily's oversized-document marker to a distinct structured error", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => jsonResponse({
      results: [], failed_results: [{ url: "https://example.com/document", error: "Document too large" }]
    })));
    const ws = await workspace();
    const dispatcher = new ToolDispatcher(ws.root, getTemplate("vanilla"), runtime, new AbortController().signal, {
      TAVILY_BASE_URL: "https://search.example", TAVILY_API_KEY: "token"
    });
    const parsed = JSON.parse((await dispatcher.execute("web_fetch", { url: "https://example.com/document" })).content);

    expect(parsed).toMatchObject({
      ok: false,
      result: { error: "Tavily could not extract the document because it was too large." }
    });
    expect(parsed.result.error).not.toContain("4 MiB");
  });

  it.each([
    ["vanilla", "art/hero.png"],
    ["react-vite-tailwind", "public/art/hero.png"],
    ["nextjs-sqlite", "public/art/hero.png"]
  ] as const)("maps generated image paths for %s", async (templateId, expectedPath) => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({
      data: [{ b64_json: png.toString("base64") }]
    }));
    vi.stubGlobal("fetch", fetchMock);
    const ws = await workspace();
    const result = await executeExternal("generate_image", {
      file_path: "art/hero.jpg", prompt: "a clean geometric hero"
    }, ws, templateId, new AbortController().signal, {
      CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/openai/v1///",
      CODE_ARENA_BENCH_IMAGE_MODEL: "test-image-model",
      CODE_ARENA_BENCH_IMAGE_API_KEY: "image-secret"
    });
    expect(result).toMatchObject({ web_path: "/art/hero.png", path: expectedPath });
    await expect(fs.readFile(path.join(ws.root, expectedPath))).resolves.toEqual(png);
    expect(JSON.stringify(result)).not.toContain("image-secret");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://images.example/openai/v1/images/generations");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ model: "test-image-model" });

  });

  it("uses the configured default image model", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ data: [{ b64_json: png.toString("base64") }] }));
    vi.stubGlobal("fetch", fetchMock);
    await executeExternal("generate_image", { file_path: "art/default.jpg", prompt: "art" }, await workspace(), "vanilla",
      new AbortController().signal, {
        CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1",
        CODE_ARENA_BENCH_IMAGE_API_KEY: "image-secret"
      });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ model: "gpt-image-2" });
  });

  it.each([0, 1])("bounds decoded images at 20 MiB with %i extra bytes inside a 28 MiB JSON response", async (extra) => {
    const data = Buffer.alloc(20 * 1024 * 1024 + extra);
    data.set([0x89, 0x50, 0x4e, 0x47]);
    const json = JSON.stringify({ data: [{ b64_json: data.toString("base64") }] });
    const body = json.padEnd(28 * 1024 * 1024, " ");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(body)));
    const ws = await workspace();
    const result = executeExternal(
      "generate_image", { file_path: "art/image.png", prompt: "art" }, ws, "vanilla",
      new AbortController().signal, {
        CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1",
        CODE_ARENA_BENCH_IMAGE_API_KEY: "image-secret"
      }
    );
    if (extra === 0) {
      await expect(result).resolves.toMatchObject({ path: "art/image.png", bytes: data.byteLength });
      expect((await fs.readFile(path.join(ws.root, "art/image.png"))).equals(data)).toBe(true);
    } else {
      await expect(result).rejects.toThrow("Generated image exceeded the size limit");
      await expect(fs.stat(path.join(ws.root, "art/image.png"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  }, 15_000);

  it.each(["stream", "content-length"])("rejects image JSON beyond 28 MiB via %s without writing a file", async (mode) => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (mode === "stream") {
          controller.enqueue(new Uint8Array(28 * 1024 * 1024));
          controller.enqueue(Uint8Array.of(0));
        }
      },
      cancel() { cancelled = true; }
    });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(body, {
      headers: mode === "content-length" ? { "content-length": String(28 * 1024 * 1024 + 1) } : {}
    })));
    const ws = await workspace();
    await expect(executeExternal(
      "generate_image", { file_path: "art/image.png", prompt: "art" }, ws, "vanilla",
      new AbortController().signal, {
        CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1",
        CODE_ARENA_BENCH_IMAGE_API_KEY: "image-secret"
      }
    )).rejects.toThrow("28 MiB size limit");
    expect(cancelled).toBe(true);
    await expect(fs.stat(path.join(ws.root, "art/image.png"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("accepts an exact 20 MiB image downloaded from a URL", async () => {
    const data = Buffer.alloc(20 * 1024 * 1024);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: [{ url: "https://cdn.example/exact.png" }] }))
      .mockResolvedValueOnce(new Response(data, { headers: { "content-length": String(data.byteLength) } }));
    vi.stubGlobal("fetch", fetchMock);
    const ws = await workspace();
    await expect(executeExternal(
      "generate_image", { file_path: "art/exact.png", prompt: "art" }, ws, "vanilla",
      new AbortController().signal, {
        CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1",
        CODE_ARENA_BENCH_IMAGE_API_KEY: "image-secret"
      }
    )).resolves.toMatchObject({ path: "art/exact.png", bytes: data.byteLength });
    await expect(fs.stat(path.join(ws.root, "art/exact.png"))).resolves.toMatchObject({ size: data.byteLength });
  }, 15_000);

  it("cancels a URL image stream on the first byte beyond 20 MiB", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const exact = new Uint8Array(20 * 1024 * 1024);
        exact.set([0x89, 0x50, 0x4e, 0x47]);
        controller.enqueue(exact);
        controller.enqueue(Uint8Array.of(0));
      },
      cancel() { cancelled = true; }
    });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: [{ url: "https://cdn.example/too-large.png" }] }))
      .mockResolvedValueOnce(new Response(body)));
    await expect(executeExternal(
      "generate_image", { file_path: "art/too-large.png", prompt: "art" }, await workspace(), "vanilla",
      new AbortController().signal, {
        CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1",
        CODE_ARENA_BENCH_IMAGE_API_KEY: "image-secret"
      }
    )).rejects.toThrow("Generated image exceeded the size limit");
    expect(cancelled).toBe(true);
  }, 15_000);

  it("rejects an oversized URL image Content-Length before reading", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Uint8Array.of(0x89, 0x50, 0x4e, 0x47)); },
      cancel() { cancelled = true; }
    });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: [{ url: "https://cdn.example/declared-large.png" }] }))
      .mockResolvedValueOnce(new Response(body, {
        headers: { "content-length": String(20 * 1024 * 1024 + 1) }
      })));
    await expect(executeExternal(
      "generate_image", { file_path: "art/declared-large.png", prompt: "art" }, await workspace(), "vanilla",
      new AbortController().signal, {
        CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1",
        CODE_ARENA_BENCH_IMAGE_API_KEY: "image-secret"
      }
    )).rejects.toThrow("Generated image exceeded the size limit");
    expect(cancelled).toBe(true);
  });

  it("makes every image generation request without exposing an independent quota", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ data: [{ b64_json: png.toString("base64") }] }));
    vi.stubGlobal("fetch", fetchMock);
    const ws = await workspace();
    const dispatcher = new ToolDispatcher(ws.root, getTemplate("vanilla"), runtime, new AbortController().signal, {
      CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1",
      CODE_ARENA_BENCH_IMAGE_API_KEY: "image-secret"
    });
    const results = [];
    for (let index = 1; index <= 5; index += 1) {
      results.push(JSON.parse((await dispatcher.execute("generate_image", {
        file_path: `art/generated-${index}.png`, prompt: `image ${index}`
      })).content));
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(results).toHaveLength(5);
    for (const result of results) {
      expect(result).toMatchObject({ ok: true, result: { web_path: expect.stringMatching(/^\/art\/generated-/) } });
      expect(result.result).not.toHaveProperty("remaining_images");
    }
  });

  it("rejects non-Web-root image paths", () => {
    for (const filePath of [
      "/hero.png", "public/hero.png", "art/../hero.png", "art\\hero.png", "./hero.png", "art//hero.png",
      "art/%2e%2e/hero.png", "hero%20x.png", "hero.png?download=.png", "hero.png#preview.png",
      "https://images.example/hero.png"
    ]) {
      expect(() => validateToolArgs("generate_image", { file_path: filePath, prompt: "art" }), filePath).toThrow();
    }
    const description = (toolDefinitions(["generate_image"])[0]!.parameters.properties as Record<string, { description: string }>).file_path!.description;
    for (const restriction of [
      "backslashes", "empty", ".", "..", "query strings", "fragments", "percent signs", "URI schemes"
    ]) expect(description.toLowerCase(), restriction).toContain(restriction.toLowerCase());
  });

  it("returns structured errors before fetching invalid runtime service bases", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const ws = await workspace();
    const dispatcher = new ToolDispatcher(ws.root, getTemplate("vanilla"), runtime, new AbortController().signal, {
      TAVILY_BASE_URL: "https://search.example/api?leak=tavily-marker",
      TAVILY_API_KEY: "token",
      CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1#image-marker",
      CODE_ARENA_BENCH_IMAGE_API_KEY: "token"
    });
    const search = await dispatcher.execute("web_search", { query: "docs", depth: "1" });
    const image = await dispatcher.execute("generate_image", { file_path: "hero.png", prompt: "art" });
    expect(JSON.parse(search.content)).toMatchObject({ ok: false, result: { error: expect.stringContaining("service base") } });
    expect(JSON.parse(image.content)).toMatchObject({ ok: false, result: { error: expect.stringContaining("service base") } });
    expect(search.content + image.content).not.toMatch(/tavily-marker|image-marker/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns recoverable errors without network calls when external credentials are missing", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const ws = await workspace();
    const dispatcher = new ToolDispatcher(ws.root, getTemplate("vanilla"), runtime, new AbortController().signal, {
      TAVILY_BASE_URL: "https://search.example",
      CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1"
    });
    const search = JSON.parse((await dispatcher.execute("web_search", { query: "docs", depth: "1" })).content);
    const image = JSON.parse((await dispatcher.execute("generate_image", { file_path: "hero.png", prompt: "art" })).content);
    expect(search).toMatchObject({ ok: false, result: { error: "TAVILY_API_KEY is required for this tool." } });
    expect(image).toMatchObject({
      ok: false, result: { error: "CODE_ARENA_BENCH_IMAGE_API_KEY is required for this tool." }
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails clearly when image bytes are invalid", async () => {
    const ws = await workspace();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      data: [{ b64_json: Buffer.from("not-an-image").toString("base64") }]
    })));
    await expect(executeExternal("generate_image", { file_path: "hero.png", prompt: "art" }, ws, "vanilla", new AbortController().signal, {
      CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1",
      CODE_ARENA_BENCH_IMAGE_API_KEY: "image-secret"
    })).rejects.toThrow("not PNG or JPEG");
  });
});
