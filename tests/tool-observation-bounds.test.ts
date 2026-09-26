import { promises as fs } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandResult } from "../src/rollout/runtime/command.js";
import { getTemplate } from "../src/rollout/templates/registry.js";
import { toolDefinitions } from "../src/rollout/tools/definitions.js";
import { ToolDispatcher, type ToolRuntime } from "../src/rollout/tools/dispatcher.js";
import { Workspace } from "../src/rollout/tools/workspace.js";
import { WorkspaceBuilder } from "../src/worker/build.js";

const roots: string[] = [];

async function temporary(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join("/var/tmp", prefix));
  roots.push(root);
  return root;
}

async function matchingFiles(root: string, pathLengths: number[], text: (index: number) => string): Promise<string[]> {
  const filename = "f".repeat(250);
  const paths: string[] = [];
  for (const [index, pathLength] of pathLengths.entries()) {
    const directoryLength = pathLength - filename.length - 1;
    const directory = `${String(index).padStart(3, "0")}${"d".repeat(directoryLength - 3)}`;
    await fs.mkdir(path.join(root, directory));
    const projectPath = `${directory}/${filename}`;
    await fs.writeFile(path.join(root, projectPath), text(index));
    paths.push(projectPath);
  }
  return paths;
}

function visibleCodePoints(value: unknown): number {
  if (typeof value === "string") return Array.from(value).length;
  if (Array.isArray(value)) return value.reduce((total, item) => total + visibleCodePoints(item), 0);
  if (!value || typeof value !== "object") return 0;
  return Object.entries(value).reduce((total, [key, item]) =>
    total + (typeof item === "number" && key !== "line" ? Array.from(key).length : 0) + visibleCodePoints(item), 0);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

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

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function padJpeg(jpeg: Buffer, target: number): Buffer {
  const padding = target - jpeg.byteLength;
  if (padding === 0) return jpeg;
  const count = Math.ceil(padding / 65_537);
  if (padding < count * 4) throw new Error("JPEG padding cannot be represented by APP segments.");
  const base = Math.floor(padding / count);
  const extra = padding % count;
  const segments = Array.from({ length: count }, (_, index) => {
    const total = base + (index < extra ? 1 : 0);
    const segment = Buffer.alloc(total);
    segment[0] = 0xff;
    segment[1] = 0xef;
    segment.writeUInt16BE(total - 2, 2);
    return segment;
  });
  return Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)], target);
}

describe("bounded workspace observations", () => {
  it("pages text by complete lines and preserves trailing empty lines", async () => {
    const root = await temporary("code-arena-read-page-");
    await fs.writeFile(path.join(root, "page.txt"), "one\ntwo\nthree\n");
    const workspace = new Workspace(root);

    await expect(workspace.readText("page.txt", 2, 2)).resolves.toEqual({
      path: "page.txt",
      content: "2: two\n3: three\n[truncated; continue with offset 4]",
      totalLines: 4,
      truncated: true,
      nextOffset: 4
    });
    await expect(workspace.readText("page.txt", 4, 1)).resolves.toEqual({
      path: "page.txt", content: "4: ", totalLines: 4, truncated: false
    });
  });

  it("defaults to 2000 lines and advances from the actual last returned line", async () => {
    const root = await temporary("code-arena-read-default-");
    const lines = Array.from({ length: 2_001 }, (_, index) => `line-${index + 1}`);
    await fs.writeFile(path.join(root, "default.txt"), lines.join("\n"));
    const result = await new Workspace(root).readText("default.txt");

    expect(result.totalLines).toBe(2_001);
    expect(result.nextOffset).toBe(2_001);
    expect(result.truncated).toBe(true);
    expect(result.content).toContain("2000: line-2000");
    expect(result.content).not.toContain("2001: line-2001");
  });

  it("bounds a 5 MiB Unicode line without offering an invalid continuation", async () => {
    const root = await temporary("code-arena-read-long-");
    const longLine = "\u{1f600}".repeat((5 * 1024 * 1024) / 4);
    await fs.writeFile(path.join(root, "long.txt"), longLine);
    const result = await new Workspace(root).readText("long.txt");

    expect(result.totalLines).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.nextOffset).toBeUndefined();
    expect(result.content).toBe(`1: ${"\u{1f600}".repeat(10_000)} ... [line truncated]`);
    expect(result.content).not.toContain("\ufffd");
  });

  it("keeps formatted content below 100000 code points and leaves whole lines for the next page", async () => {
    const root = await temporary("code-arena-read-content-");
    const lines = Array.from({ length: 12 }, () => "\u{1f642}".repeat(9_990));
    await fs.writeFile(path.join(root, "content.txt"), lines.join("\n"));
    const workspace = new Workspace(root);
    const first = await workspace.readText("content.txt", 1, 12);

    expect(Array.from(first.content).length).toBeLessThanOrEqual(100_000);
    expect(first.nextOffset).toBeGreaterThan(1);
    expect(first.nextOffset).toBeLessThanOrEqual(12);
    expect(first.content).not.toContain(`${first.nextOffset}: `);
    const second = await workspace.readText("content.txt", first.nextOffset, 12);
    expect(second.content.startsWith(`${first.nextOffset}: `)).toBe(true);
    expect(first.content + second.content).not.toContain("\ufffd");
  });

  it("marks only searches with more than 100 returned items as truncated", async () => {
    const root = await temporary("code-arena-search-bound-");
    const exact = path.join(root, "exact");
    const extra = path.join(root, "extra");
    await Promise.all([exact, extra].map((directory) => fs.mkdir(directory)));
    await Promise.all(Array.from({ length: 100 }, (_, index) =>
      fs.writeFile(path.join(exact, `${String(index).padStart(3, "0")}.txt`), "hit")));
    await Promise.all(Array.from({ length: 101 }, (_, index) =>
      fs.writeFile(path.join(extra, `${String(index).padStart(3, "0")}.txt`), "hit")));
    const workspace = new Workspace(root);

    expect(await workspace.glob("*.txt", "exact")).toMatchObject({ paths: { length: 100 }, truncated: false });
    expect(await workspace.glob("*.txt", "extra")).toMatchObject({ paths: { length: 100 }, truncated: true });
    expect(await workspace.grep("hit", { path: "exact" })).toMatchObject({ matches: { length: 100 }, truncated: false });
    expect(await workspace.grep("hit", { path: "extra" })).toMatchObject({ matches: { length: 100 }, truncated: true });
  });

  it("matches slashless globs by basename and slash-containing globs by complete project path", async () => {
    const root = await temporary("code-arena-glob-semantics-");
    await fs.mkdir(path.join(root, "src/components"), { recursive: true });
    await fs.writeFile(path.join(root, "src/card.tsx"), "root card");
    await fs.writeFile(path.join(root, "src/components/card.tsx"), "nested card");
    const workspace = new Workspace(root);

    await expect(workspace.glob("*.tsx", "src")).resolves.toEqual({
      paths: ["src/card.tsx", "src/components/card.tsx"], truncated: false
    });
    await expect(workspace.glob("src/components/*.tsx", "src")).resolves.toEqual({
      paths: ["src/components/card.tsx"], truncated: false
    });
    await expect(workspace.glob("components/*.tsx", "src")).resolves.toEqual({
      paths: [], truncated: false
    });
  });

  it("propagates truncated glob candidates through grep matches", async () => {
    const root = await temporary("code-arena-grep-glob-");
    await Promise.all(Array.from({ length: 101 }, (_, index) =>
      fs.writeFile(path.join(root, `${String(index).padStart(3, "0")}.txt`), index === 100 ? "wanted" : "no match")));
    const dispatcher = new ToolDispatcher(
      root, getTemplate("vanilla"), runtime, new AbortController().signal
    );

    const output = await dispatcher.execute("grep_files", { pattern: "wanted", glob: "*.txt" });
    expect(JSON.parse(output.content)).toEqual({ ok: true, result: { matches: [], truncated: true } });
  });

  it("limits model-visible file lists without truncating internal enumeration", async () => {
    const root = await temporary("code-arena-list-bound-");
    const names = [
      ...Array.from({ length: 99 }, (_, index) => `${String(index).padStart(3, "0")}.txt`),
      "\ue000.txt",
      "\u{10000}.txt"
    ];
    await Promise.all(names.map((name) => fs.writeFile(path.join(root, name), name)));
    const workspace = new Workspace(root);

    const allPaths = await workspace.list();
    expect(allPaths).toHaveLength(101);
    expect(allPaths.slice(-2)).toEqual(["\ue000.txt", "\u{10000}.txt"]);
    await expect(workspace.sourceEntries()).resolves.toHaveLength(101);
    await expect(workspace.glob("\u{10000}.txt")).resolves.toEqual({ paths: ["\u{10000}.txt"], truncated: false });
    await expect(workspace.grep("\u{10000}", {})).resolves.toMatchObject({
      matches: [{ path: "\u{10000}.txt" }],
      truncated: false
    });

    const output = await new ToolDispatcher(
      root, getTemplate("react-vite-tailwind"), runtime, new AbortController().signal
    ).execute("list_files", {});
    const observation = JSON.parse(output.content) as {
      result: { paths: string[]; truncated: boolean };
    };
    expect(observation.result.paths).toHaveLength(100);
    expect(observation.result.paths.at(-1)).toBe("\ue000.txt");
    expect(observation.result.paths).not.toContain("\u{10000}.txt");
    expect(observation.result.truncated).toBe(true);

    const exactRoot = await temporary("code-arena-list-exact-");
    await Promise.all(Array.from({ length: 100 }, (_, index) =>
      fs.writeFile(path.join(exactRoot, `${String(index).padStart(3, "0")}.txt`), "file")));
    const exactOutput = await new ToolDispatcher(
      exactRoot, getTemplate("react-vite-tailwind"), runtime, new AbortController().signal
    ).execute("list_files", {});
    expect(JSON.parse(exactOutput.content)).toMatchObject({
      ok: true,
      result: { paths: { length: 100 }, truncated: false }
    });

    const commonRoot = await temporary("code-arena-list-common-prefix-");
    await Promise.all(["prefix", "prefix-long"].map((name) => fs.writeFile(path.join(commonRoot, name), name)));
    await expect(new Workspace(commonRoot).list()).resolves.toEqual(["prefix", "prefix-long"]);
  });

  it.each(["-A", "-B", "-C", "-i", "output_mode"])("rejects removed grep parameter %s", async (parameter) => {
    const root = await temporary("code-arena-grep-removed-");
    const dispatcher = new ToolDispatcher(root, getTemplate("vanilla"), runtime, new AbortController().signal);
    const output = await dispatcher.execute("grep_files", { pattern: "x", [parameter]: parameter === "output_mode" ? "content" : 1 });
    expect(JSON.parse(output.content).ok).toBe(false);
  });

  it("returns symmetric grep context and supports ignore_case", async () => {
    const root = await temporary("code-arena-grep-context-");
    await fs.writeFile(path.join(root, "context.txt"), "zero\none\ntwo\nMATCH\nfour\nfive");
    const dispatcher = new ToolDispatcher(
      root, getTemplate("vanilla"), runtime, new AbortController().signal
    );

    const output = await dispatcher.execute("grep_files", {
      pattern: "match", context: 1, ignore_case: true
    });
    expect(JSON.parse(output.content)).toEqual({
      ok: true,
      result: {
        matches: [{
          path: "context.txt",
          line: 4,
          text: "MATCH",
          before: [{ line: 3, text: "two" }],
          after: [{ line: 5, text: "four" }]
        }],
        truncated: false
      }
    });

    const symmetric = await dispatcher.execute("grep_files", {
      pattern: "MATCH", context: 2
    });
    expect(JSON.parse(symmetric.content)).toMatchObject({
      result: {
        matches: [{
          before: [{ line: 2, text: "one" }, { line: 3, text: "two" }],
          after: [{ line: 5, text: "four" }, { line: 6, text: "five" }]
        }]
      }
    });

    for (const parameter of ["context"] as const) {
      for (const valid of [0, 20]) {
        const boundary = await dispatcher.execute("grep_files", { pattern: "MATCH", [parameter]: valid });
        expect(JSON.parse(boundary.content)).toMatchObject({ ok: true });
      }
      for (const invalid of [-1, 1.5, 21]) {
        const rejected = await dispatcher.execute("grep_files", { pattern: "MATCH", [parameter]: invalid });
        expect(JSON.parse(rejected.content)).toMatchObject({ ok: false });
      }
    }
  });

  it("keeps separate context at file boundaries and around adjacent matches", async () => {
    const root = await temporary("code-arena-grep-adjacent-");
    await fs.writeFile(path.join(root, "adjacent.txt"), "MATCH\nMATCH");
    const output = await new ToolDispatcher(
      root, getTemplate("vanilla"), runtime, new AbortController().signal
    ).execute("grep_files", { pattern: "MATCH", context: 1 });

    expect(JSON.parse(output.content)).toMatchObject({
      ok: true,
      result: {
        matches: [
          {
            line: 1,
            before: [],
            after: [{ line: 2, text: "MATCH" }]
          },
          {
            line: 2,
            before: [{ line: 1, text: "MATCH" }],
            after: []
          }
        ],
        truncated: false
      }
    });
  });

  it("bounds grep strings after redaction without slicing a match or context line", async () => {
    const root = await temporary("code-arena-grep-text-bound-");
    const huge = "\u{1f642}".repeat(60_000);
    await fs.writeFile(path.join(root, "context.txt"), `hit\n${huge}`);
    const contextDispatcher = new ToolDispatcher(
      root, getTemplate("vanilla"), runtime, new AbortController().signal
    );
    const contextOutput = JSON.parse((await contextDispatcher.execute("grep_files", {
      pattern: "hit", context: 1
    })).content) as {
      result: { matches: Array<{ text: string; after: Array<{ text: string }> }>; truncated: boolean };
    };
    expect(contextOutput.result).toEqual({
      matches: [{ path: "context.txt", line: 1, text: "hit", before: [], after: [] }],
      truncated: true
    });

    const secret = "\u{1f600}".repeat(60_000);
    await fs.writeFile(path.join(root, "redacted.txt"), `${secret} hit`);
    const redactedDispatcher = new ToolDispatcher(
      root,
      getTemplate("vanilla"),
      runtime,
      new AbortController().signal,
      { MODEL_API_KEY: secret }
    );
    const redactedOutput = JSON.parse((await redactedDispatcher.execute("grep_files", {
      pattern: "hit", glob: "redacted.txt"
    })).content) as {
      result: { matches: Array<{ text: string }>; truncated: boolean };
    };
    expect(redactedOutput.result.matches).toHaveLength(1);
    expect(redactedOutput.result.matches[0]!.text).toBe("[REDACTED] hit");
    expect(redactedOutput.result.truncated).toBe(false);
    expect(redactedOutput.result.matches[0]!.text).not.toContain("\ufffd");
  });

  it("applies the 50000-code-point grep matches budget", async () => {
    const contentExactRoot = await temporary("code-arena-grep-content-exact-");
    await matchingFiles(contentExactRoot, Array(100).fill(490), () => "x");
    const contentExact = JSON.parse((await new ToolDispatcher(
      contentExactRoot, getTemplate("vanilla"), runtime, new AbortController().signal, { MODEL_API_KEY: "x" }
    ).execute("grep_files", { pattern: "x" })).content) as {
      result: { matches: unknown[]; truncated: boolean };
    };
    expect(visibleCodePoints(contentExact.result)).toBe(50_000);
    expect(contentExact.result.matches).toHaveLength(100);
    expect(contentExact.result.truncated).toBe(false);

    const contentOverRoot = await temporary("code-arena-grep-content-over-");
    await matchingFiles(contentOverRoot, Array(100).fill(490), (index) => index === 99 ? "xy" : "x");
    const contentOver = JSON.parse((await new ToolDispatcher(
      contentOverRoot, getTemplate("vanilla"), runtime, new AbortController().signal, { MODEL_API_KEY: "x" }
    ).execute("grep_files", { pattern: "x" })).content) as {
      result: { matches: Array<{ text: string }>; truncated: boolean };
    };
    expect(visibleCodePoints(contentOver.result)).toBeLessThanOrEqual(50_000);
    expect(contentOver.result.matches).toHaveLength(99);
    expect(contentOver.result.matches.every((match) => match.text === "[REDACTED]")).toBe(true);
    expect(contentOver.result.truncated).toBe(true);

  });
});

describe("bounded image observations", () => {
  it("validates signatures, rotates JPEGs, resizes long edges, and keeps pixels outside tool JSON", async () => {
    const root = await temporary("code-arena-read-image-");
    const dispatcher = new ToolDispatcher(
      root, getTemplate("vanilla"), runtime, new AbortController().signal
    );
    const png = await sharp({
      create: { width: 4_096, height: 1_024, channels: 4, background: "#2468ac" }
    }).png().toBuffer();
    await fs.writeFile(path.join(root, "wide.asset"), png);

    const pngRead = await dispatcher.execute("read_file", { path: "wide.asset", offset: 999, limit: 1 });
    const pngObservation = JSON.parse(pngRead.content) as {
      ok: boolean;
      result: { path: string; metadata: Record<string, unknown> };
    };
    expect(pngObservation).toEqual({
      ok: true,
      result: {
        path: "wide.asset",
        metadata: {
          source: {
            mediaType: "image/png", width: 4_096, height: 1_024, sizeBytes: png.byteLength
          },
          processed: {
            mediaType: "image/png", width: 2_048, height: 512, sizeBytes: pngRead.image?.data.byteLength
          }
        }
      }
    });
    expect(pngRead.content).not.toMatch(/base64|data:image|Buffer|"data"/i);
    expect(pngRead.image).toMatchObject({ path: "wide.asset", media_type: "image/png" });
    expect(pngRead.image?.data.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );

    const jpeg = await sharp({
      create: { width: 100, height: 200, channels: 3, background: "#13579b" }
    }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    await fs.writeFile(path.join(root, "rotated.jpeg"), jpeg);
    const jpegRead = await dispatcher.execute("read_file", { path: "rotated.jpeg" });
    const jpegObservation = JSON.parse(jpegRead.content) as {
      result: { metadata: { source: unknown; processed: unknown } };
    };
    expect(jpegObservation.result.metadata).toEqual({
      source: { mediaType: "image/jpeg", width: 100, height: 200, sizeBytes: jpeg.byteLength },
      processed: {
        mediaType: "image/jpeg", width: 200, height: 100, sizeBytes: jpegRead.image?.data.byteLength
      }
    });
    expect(jpegRead.image?.data.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  });

  it("rejects corrupt signature matches and other binary formats as structured tool errors", async () => {
    const root = await temporary("code-arena-read-invalid-image-");
    await fs.writeFile(
      path.join(root, "broken.png"),
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("broken")])
    );
    await fs.writeFile(path.join(root, "broken.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0x00]));
    await fs.writeFile(
      path.join(root, "other.webp"),
      await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).webp().toBuffer()
    );
    const dispatcher = new ToolDispatcher(
      root, getTemplate("vanilla"), runtime, new AbortController().signal
    );

    for (const file of ["broken.png", "broken.jpg", "other.webp"]) {
      const output = await dispatcher.execute("read_file", { path: file });
      expect(JSON.parse(output.content)).toMatchObject({ ok: false, result: { error: expect.any(String) } });
      expect(output.image).toBeUndefined();
    }
  });

  it("accepts a valid image at exactly 10 MiB and rejects one additional source byte", async () => {
    const root = await temporary("code-arena-read-image-size-");
    const base = await sharp({
      create: { width: 32, height: 16, channels: 3, background: "#123456" }
    }).jpeg().toBuffer();
    const exact = padJpeg(base, MAX_IMAGE_BYTES);
    await fs.writeFile(path.join(root, "exact.jpg"), exact);
    const accepted = await new Workspace(root).readFile("exact.jpg");
    expect(accepted.result).toMatchObject({
      path: "exact.jpg",
      metadata: { source: { mediaType: "image/jpeg", sizeBytes: MAX_IMAGE_BYTES } }
    });
    expect(accepted.image).toBeDefined();

    await fs.writeFile(path.join(root, "too-large.jpg"), Buffer.concat([exact, Buffer.alloc(1)]));
    const rejected = await new ToolDispatcher(
      root, getTemplate("vanilla"), runtime, new AbortController().signal
    ).execute("read_file", { path: "too-large.jpg" });
    expect(JSON.parse(rejected.content)).toMatchObject({
      ok: false,
      result: { error: expect.stringContaining("exceeds the 10 MiB source size limit") }
    });
    expect(rejected.image).toBeUndefined();
  }, 20_000);

  it("accepts exactly 40000000 decoded pixels and rejects one row beyond the limit", async () => {
    const root = await temporary("code-arena-read-image-pixels-");
    const exact = await sharp({
      create: { width: 8_000, height: 5_000, channels: 3, background: "#102030" }
    }).jpeg({ quality: 1 }).toBuffer();
    await fs.writeFile(path.join(root, "exact-pixels.jpg"), exact);
    await expect(new Workspace(root).readFile("exact-pixels.jpg")).resolves.toMatchObject({
      result: {
        metadata: {
          source: { width: 8_000, height: 5_000 },
          processed: { width: 2_048, height: 1_280 }
        }
      }
    });

    const over = await sharp({
      create: { width: 8_001, height: 5_000, channels: 3, background: "#102030" }
    }).jpeg({ quality: 1 }).toBuffer();
    await fs.writeFile(path.join(root, "too-many-pixels.jpg"), over);
    const rejected = await new ToolDispatcher(
      root, getTemplate("vanilla"), runtime, new AbortController().signal
    ).execute("read_file", { path: "too-many-pixels.jpg" });
    expect(JSON.parse(rejected.content)).toMatchObject({
      ok: false, result: { error: expect.stringMatching(/pixel limit/i) }
    });
    expect(rejected.image).toBeUndefined();
  }, 20_000);

  it("rejects a processed attachment larger than 10 MiB", async () => {
    const root = await temporary("code-arena-read-image-output-");
    const width = 2_048;
    const height = 2_048;
    const raw = Buffer.allocUnsafe(width * height * 3);
    let state = 0x12345678;
    for (let index = 0; index < raw.length; index += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      raw[index] = state;
    }
    const source = await sharp(raw, { raw: { width, height, channels: 3 } })
      .png({ palette: true, colours: 256, dither: 0, compressionLevel: 9 })
      .toBuffer();
    expect(source.byteLength).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    await fs.writeFile(path.join(root, "large-output.png"), source);

    const output = await new ToolDispatcher(
      root, getTemplate("vanilla"), runtime, new AbortController().signal
    ).execute("read_file", { path: "large-output.png" });
    expect(JSON.parse(output.content)).toEqual({
      ok: false,
      result: { error: "Processed image \"large-output.png\" exceeds the 10 MiB size limit." }
    });
    expect(output.image).toBeUndefined();
  }, 20_000);

  it("keeps cancellation authoritative and advertises image reads without changing text pagination", async () => {
    const root = await temporary("code-arena-read-image-cancel-");
    await fs.writeFile(path.join(root, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const controller = new AbortController();
    controller.abort(new Error("case cancelled before image read"));
    const dispatcher = new ToolDispatcher(root, getTemplate("vanilla"), runtime, controller.signal);

    await expect(dispatcher.execute("read_file", { path: "image.png" }))
      .rejects.toThrow("case cancelled before image read");
    const definition = toolDefinitions(["read_file"])[0]!;
    expect(definition.description).toMatch(/PNG\/JPEG/);
    expect(definition.description).toContain("offset and limit apply only to text");
    expect(definition.description).not.toMatch(/only (?:reads?|supports?) text/i);
  });
});

describe("bounded bash observations", () => {
  it("bounds executable tool fields after redaction", async () => {
    const root = await temporary("code-arena-executable-output-");
    const secret = "q7";
    const long = `${"\u{1f642}".repeat(12_000)}${secret}tail`;
    const environment = { MODEL_API_KEY: secret };
    const reactRuntime: ToolRuntime = {
      ...runtime,
      validate: async () => ({ status: "error", message: long, stdout: long, stderr: long })
    };
    const buildProject = JSON.parse((await new ToolDispatcher(
      root,
      getTemplate("react-vite-tailwind"),
      reactRuntime,
      new AbortController().signal,
      environment
    ).execute("build_project", {})).content) as {
      ok: boolean;
      result: { message: string; stdout: string; stderr: string };
    };
    expect(buildProject.ok).toBe(false);
    for (const value of [buildProject.result.message, buildProject.result.stdout, buildProject.result.stderr]) {
      expect(Array.from(value)).toHaveLength(10_000);
      expect(value.startsWith("[TRUNCATED]\n")).toBe(true);
      expect(value).toContain("[REDACTED]tail");
      expect(value).not.toContain(secret);
      expect(value).not.toContain("\ufffd");
    }

    const nextRuntime: ToolRuntime = {
      ...runtime,
      buildAndStart: async () => ({
        status: "error", message: long, stage: "root_readiness", logTail: long
      })
    };
    const buildAndStart = JSON.parse((await new ToolDispatcher(
      root,
      getTemplate("nextjs-sqlite"),
      nextRuntime,
      new AbortController().signal,
      environment
    ).execute("build_and_start", {})).content) as {
      ok: boolean;
      result: { message: string; logTail: string };
    };
    expect(buildAndStart.ok).toBe(false);
    for (const value of [buildAndStart.result.message, buildAndStart.result.logTail]) {
      expect(Array.from(value)).toHaveLength(10_000);
      expect(value.startsWith("[TRUNCATED]\n")).toBe(true);
      expect(value).toContain("[REDACTED]tail");
      expect(value).not.toContain(secret);
    }
  });

  it("does not redact executable protocol discriminants that match credentials", async () => {
    const root = await temporary("code-arena-executable-discriminants-");
    const environment = {
      MODEL_API_KEY: "success",
      BUILD_STAGE_SECRET: "production_build",
      PROCESS_SIGNAL_TOKEN: "SIGTERM"
    };

    const reactRuntime: ToolRuntime = {
      ...runtime,
      validate: async () => ({ status: "success", stdout: "success", stderr: "" })
    };
    expect(JSON.parse((await new ToolDispatcher(
      root,
      getTemplate("react-vite-tailwind"),
      reactRuntime,
      new AbortController().signal,
      environment
    ).execute("build_project", {})).content)).toEqual({
      ok: true,
      result: { status: "success", stdout: "[REDACTED]", stderr: "" }
    });

    const nextRuntime: ToolRuntime = {
      ...runtime,
      buildAndStart: async () => ({
        status: "error",
        message: "production_build failed",
        stage: "production_build",
        logTail: "production_build diagnostics"
      })
    };
    expect(JSON.parse((await new ToolDispatcher(
      root,
      getTemplate("nextjs-sqlite"),
      nextRuntime,
      new AbortController().signal,
      environment
    ).execute("build_and_start", {})).content)).toEqual({
      ok: false,
      result: {
        status: "error",
        message: "[REDACTED] failed",
        stage: "production_build",
        logTail: "[REDACTED] diagnostics"
      }
    });

    const vanilla = getTemplate("vanilla");
    const bashRuntime: ToolRuntime = {
      ...runtime,
      bash: async () => ({
        status: "timeout", exit_code: null, signal: "SIGTERM", stdout: "SIGTERM", stderr: "",
        started_at: "2026-01-01T00:00:00.000Z",
        ended_at: "2026-01-01T00:00:00.000Z",
        duration_ms: 0
      })
    };
    expect(JSON.parse((await new ToolDispatcher(
      root,
      { ...vanilla, tools: [...vanilla.tools, "bash" as const] },
      bashRuntime,
      new AbortController().signal,
      environment
    ).execute("bash", { command: "sleep 1" })).content)).toMatchObject({
      ok: false,
      result: { status: "timeout", signal: "SIGTERM", stdout: "[REDACTED]" }
    });
  });

  it("uses one isolated HOME whose login-shell startup state persists across calls", async () => {
    const root = await temporary("code-arena-bash-login-home-");
    const state = await temporary("code-arena-bash-login-state-");
    const builder = new WorkspaceBuilder("vanilla", root, state, new AbortController().signal, 5_000);

    const configured = await builder.bash(
      `printf '%s\n' 'export CODE_ARENA_LOGIN_STATE=persisted' > "$HOME/.bash_profile"`,
      undefined,
      5_000
    ) as CommandResult;
    const observed = await builder.bash(`printf '%s' "$CODE_ARENA_LOGIN_STATE"`, undefined, 5_000) as CommandResult;

    expect(configured.status).toBe("success");
    expect(observed).toMatchObject({ status: "success", stdout: "persisted" });
    await expect(fs.readFile(path.join(root, ".code-arena-runtime/home/.bash_profile"), "utf8"))
      .resolves.toBe("export CODE_ARENA_LOGIN_STATE=persisted\n");
  });

  it("rejects a protected Bash working directory without sandboxing command access", async () => {
    const root = await temporary("code-arena-bash-workdir-");
    const state = await temporary("code-arena-bash-workdir-state-");
    await fs.mkdir(path.join(root, "node_modules"));
    const builder = new WorkspaceBuilder("vanilla", root, state, new AbortController().signal, 5_000);

    await expect(builder.bash("pwd", "node_modules", 5_000))
      .rejects.toThrow("protected workspace location");

    const command = await builder.bash("test -d node_modules", undefined, 5_000) as CommandResult;
    expect(command.status).toBe("success");
  });

  it("does not pass the explanatory Bash description to the runtime", async () => {
    const root = await temporary("code-arena-bash-description-");
    const vanilla = getTemplate("vanilla");
    const bash = vi.fn(runtime.bash);
    const dispatcher = new ToolDispatcher(
      root,
      { ...vanilla, tools: [...vanilla.tools, "bash" as const] },
      { ...runtime, bash },
      new AbortController().signal
    );

    const first = await dispatcher.execute("bash", {
      command: "pwd", workdir: "src", timeout_ms: 4_000, description: "first explanation"
    });
    const second = await dispatcher.execute("bash", {
      command: "pwd", workdir: "src", timeout_ms: 4_000, description: "second explanation"
    });

    expect(second.content).toBe(first.content);
    expect(bash).toHaveBeenNthCalledWith(1, "pwd", "src", 4_000);
    expect(bash).toHaveBeenNthCalledWith(2, "pwd", "src", 4_000);
  });

  it("retains nonzero and timeout states while bounding stdout and stderr independently", async () => {
    const root = await temporary("code-arena-bash-");
    const state = await temporary("code-arena-bash-state-");
    const builder = new WorkspaceBuilder("vanilla", root, state, new AbortController().signal, 5_000);
    const vanilla = getTemplate("vanilla");
    const dispatcher = new ToolDispatcher(
      root,
      { ...vanilla, tools: [...vanilla.tools, "bash" as const] },
      builder,
      new AbortController().signal,
      { MODEL_API_KEY: "q7" }
    );
    const failedEnvelope = JSON.parse((await dispatcher.execute("bash", {
      command: `node -e 'process.stdout.write("\\u{1f600}".repeat(12_000) + "q7tail"); process.stderr.write("\\u754c".repeat(12_000) + "q7tail"); process.exit(7)'`,
      timeout_ms: 5_000
    })).content) as { ok: boolean; result: CommandResult };
    const failed = failedEnvelope.result;

    expect(failedEnvelope.ok).toBe(false);
    expect(failed.status).toBe("error");
    expect(failed.exit_code).toBe(7);
    expect(Array.from(failed.stdout)).toHaveLength(10_000);
    expect(Array.from(failed.stderr)).toHaveLength(10_000);
    expect(failed.stdout.startsWith("[TRUNCATED]\n")).toBe(true);
    expect(failed.stderr.startsWith("[TRUNCATED]\n")).toBe(true);
    expect(failed.stdout + failed.stderr).toContain("[REDACTED]tail");
    expect(failed.stdout + failed.stderr).not.toContain("q7");
    expect(failed.stdout + failed.stderr).not.toContain("\ufffd");

    const shortBuilder = new WorkspaceBuilder("vanilla", root, state, new AbortController().signal, 20);
    const timedOutEnvelope = JSON.parse((await new ToolDispatcher(
      root,
      { ...vanilla, tools: [...vanilla.tools, "bash" as const] },
      shortBuilder,
      new AbortController().signal
    ).execute("bash", { command: "sleep 2", timeout_ms: 1_000 })).content) as {
      ok: boolean;
      result: CommandResult;
    };
    expect(timedOutEnvelope.ok).toBe(false);
    const timedOut = timedOutEnvelope.result;
    expect(timedOut).toMatchObject({ status: "timeout", exit_code: null, signal: "SIGTERM" });
  });

  it("marks Bash success and spawn-style failures from the runtime explicitly", async () => {
    const root = await temporary("code-arena-bash-status-");
    const vanilla = getTemplate("vanilla");
    const template = { ...vanilla, tools: [...vanilla.tools, "bash" as const] };
    const successful = { ...runtime, bash: async () => ({
      status: "success" as const, exit_code: 0, signal: null, stdout: "done", stderr: "",
      started_at: "2026-01-01T00:00:00.000Z", ended_at: "2026-01-01T00:00:00.000Z", duration_ms: 0
    }) };
    expect(JSON.parse((await new ToolDispatcher(
      root, template, successful, new AbortController().signal
    ).execute("bash", { command: "true" })).content)).toMatchObject({
      ok: true, result: { status: "success", stdout: "done" }
    });

    const spawnFailure = { ...runtime, bash: async () => ({
      status: "error" as const, exit_code: null, signal: null, stdout: "", stderr: "spawn ENOENT",
      started_at: "2026-01-01T00:00:00.000Z", ended_at: "2026-01-01T00:00:00.000Z", duration_ms: 0
    }) };
    expect(JSON.parse((await new ToolDispatcher(
      root, template, spawnFailure, new AbortController().signal
    ).execute("bash", { command: "missing" })).content)).toMatchObject({
      ok: false,
      result: { status: "error", exit_code: null, signal: null, stderr: "spawn ENOENT" }
    });
  });

  it("propagates case cancellation instead of returning a tool observation", async () => {
    const root = await temporary("code-arena-bash-cancel-");
    const state = await temporary("code-arena-bash-cancel-state-");
    const controller = new AbortController();
    const builder = new WorkspaceBuilder("vanilla", root, state, controller.signal, 5_000);
    const vanilla = getTemplate("vanilla");
    const template = { ...vanilla, tools: [...vanilla.tools, "bash" as const] };
    const dispatcher = new ToolDispatcher(root, template, builder, controller.signal);
    const running = dispatcher.execute("bash", { command: "sleep 30", timeout_ms: 5_000 });
    setTimeout(() => controller.abort(new Error("case cancelled")), 50);

    await expect(running).rejects.toThrow("case cancelled");
  });

  it("keeps case cancellation authoritative when it arrives during timeout cleanup", async () => {
    const root = await temporary("code-arena-bash-timeout-cancel-");
    const state = await temporary("code-arena-bash-timeout-cancel-state-");
    const controller = new AbortController();
    const builder = new WorkspaceBuilder("vanilla", root, state, controller.signal, 250);
    const vanilla = getTemplate("vanilla");
    const dispatcher = new ToolDispatcher(
      root, { ...vanilla, tools: [...vanilla.tools, "bash" as const] }, builder, controller.signal
    );
    const running = dispatcher.execute("bash", {
      command: "trap '' TERM; printf ready > timeout-ready; while :; do sleep 1; done",
      timeout_ms: 5_000
    });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (await fs.stat(path.join(root, "timeout-ready")).catch(() => null)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await expect(fs.readFile(path.join(root, "timeout-ready"), "utf8")).resolves.toBe("ready");
    await new Promise((resolve) => setTimeout(resolve, 350));
    controller.abort(new Error("case cancelled during cleanup"));

    await expect(running).rejects.toThrow("case cancelled during cleanup");
  });
});
