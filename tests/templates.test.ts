import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commitRolloutManifest, copyDirectory, copySourceDirectory, rolloutCasePaths } from "../src/artifacts/index.js";
import type { TemplateId } from "../src/contracts.js";
import { initializeStarter } from "../src/rollout/templates/initialize.js";
import { getTemplate, renderSystemPrompt } from "../src/rollout/templates/registry.js";
import { executeExternal } from "../src/rollout/tools/external.js";
import { Workspace } from "../src/rollout/tools/workspace.js";
import { startRolloutApp } from "../src/runtime/rollout-app.js";
import { templateRuntimeContract } from "../src/runtime/template-contract.js";
import { WorkspaceBuilder } from "../src/worker/build.js";
import { rolloutManifest, vanillaCase } from "./helpers.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === "object" && address ? address.port : 0;
}

async function initializedStarterFiles(templateId: TemplateId): Promise<string[]> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-starter-"));
  roots.push(root);
  await initializeStarter(getTemplate(templateId), root);

  async function walk(directory: string): Promise<string[]> {
    const output: string[] = [];
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) output.push(...await walk(child));
      else if (entry.isFile()) output.push(path.relative(root, child));
    }
    return output;
  }

  return (await walk(root)).sort();
}

describe("fixed template contract", () => {
  it.each(["react-vite-tailwind", "nextjs-sqlite"] as const)(
    "keeps the %s dependency lock on the official registry",
    async (templateId) => {
      const starterRoot = getTemplate(templateId).starter_root;
      const packageJson = JSON.parse(await fs.readFile(path.join(starterRoot, "package.json"), "utf8")) as {
        name: string;
        version: string;
        dependencies: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      const lock = JSON.parse(await fs.readFile(path.join(starterRoot, "package-lock.json"), "utf8")) as {
        name: string;
        version: string;
        lockfileVersion: number;
        requires: boolean;
        packages: Record<string, {
          name?: string;
          version?: string;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          resolved?: string;
          integrity?: string;
        }>;
      };
      expect(lock).toMatchObject({
        name: packageJson.name,
        version: packageJson.version,
        lockfileVersion: 3,
        requires: true
      });
      expect(lock.packages[""]).toMatchObject({
        name: packageJson.name,
        version: packageJson.version,
        dependencies: packageJson.dependencies,
        devDependencies: packageJson.devDependencies
      });
      const downloads = Object.values(lock.packages).filter((entry) => entry.resolved !== undefined);
      expect(downloads.length).toBeGreaterThan(0);
      for (const entry of downloads) {
        expect(entry.resolved).toMatch(/^https:\/\/registry\.npmjs\.org\//);
        expect(entry.integrity).toMatch(/^sha512-/);
      }
    }
  );

  it("keeps all rollout and Judge prompts in the namespaced Jinja layout", async () => {
    const promptRoot = path.join(process.cwd(), "templates", "prompts");
    expect((await fs.readdir(promptRoot)).sort()).toEqual(["judge", "rollout"]);
    expect((await fs.readdir(path.join(promptRoot, "judge"))).sort()).toEqual([
      "aesthetic.jinja",
      "usability.jinja"
    ]);
    expect((await fs.readdir(path.join(promptRoot, "rollout"))).filter((name) => name.endsWith(".jinja")).sort()).toEqual([
      "nextjs-sqlite.jinja",
      "react-vite-tailwind.jinja",
      "vanilla.jinja"
    ]);
  });

  it("ships the official starter layouts adapted to the v0 SQLite contract", async () => {
    expect(await initializedStarterFiles("vanilla")).toEqual([]);
    expect(await initializedStarterFiles("react-vite-tailwind")).toEqual([
      "index.html",
      "package-lock.json",
      "package.json",
      "src/App.tsx",
      "src/index.css",
      "src/main.tsx",
      "src/utils/cn.ts",
      "tsconfig.json",
      "vite.config.ts"
    ]);
    expect(await initializedStarterFiles("nextjs-sqlite")).toEqual([
      "next-env.d.ts",
      "next.config.ts",
      "package-lock.json",
      "package.json",
      "postcss.config.mjs",
      "src/app/api/health/route.ts",
      "src/app/globals.css",
      "src/app/layout.tsx",
      "src/app/page.tsx",
      "src/db/index.ts",
      "src/db/schema.ts",
      "tsconfig.json"
    ]);

    const nextRoot = getTemplate("nextjs-sqlite").starter_root;
    const packageJson = JSON.parse(await fs.readFile(path.join(nextRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(packageJson.scripts.start).toBe("next start");
    expect(packageJson.devDependencies["@types/node"]).toBe("22.20.1");
    expect(packageJson.devDependencies).not.toHaveProperty("eslint");
    expect(packageJson.devDependencies).not.toHaveProperty("eslint-config-next");
    expect(await fs.readFile(path.join(nextRoot, "src/app/api/health/route.ts"), "utf8"))
      .toContain('db.prepare("SELECT 1 AS ok").get()');
  });

  it("omits Turborepo caches while initializing a starter", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-starter-cache-"));
    roots.push(root);
    const starter = path.join(root, "starter");
    const workspace = path.join(root, "workspace");
    await fs.mkdir(path.join(starter, ".turbo"), { recursive: true });
    await fs.mkdir(path.join(starter, ".turbo-notes"), { recursive: true });
    await fs.writeFile(path.join(starter, ".turbo", "cache.json"), "cached");
    await fs.writeFile(path.join(starter, ".turbo-notes", "notes.txt"), "keep");

    await initializeStarter({ ...getTemplate("vanilla"), starter_root: starter }, workspace);

    await expect(fs.stat(path.join(workspace, ".turbo"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(path.join(workspace, ".turbo-notes", "notes.txt"), "utf8"))
      .resolves.toBe("keep");
  });

  it("uses only v0 tools, defaults, and one runtime contract", async () => {
    expect(getTemplate("vanilla").default_max_tool_steps).toBe(75);
    expect(getTemplate("react-vite-tailwind").default_max_tool_steps).toBe(150);
    expect(getTemplate("nextjs-sqlite").default_max_tool_steps).toBe(150);
    const tools = Object.values(["vanilla", "react-vite-tailwind", "nextjs-sqlite"].map((id) => getTemplate(id as never)))
      .flatMap((value) => value.tools);
    expect(tools).toEqual(expect.arrayContaining(["web_search", "web_fetch", "fetch_media", "generate_image"]));
    for (const templateId of ["vanilla", "react-vite-tailwind", "nextjs-sqlite"] as const) {
      expect(getTemplate(templateId).tools).toEqual(expect.arrayContaining(["fetch_media", "generate_image"]));
    }
    const vanillaPrompt = renderSystemPrompt(getTemplate("vanilla"), 17);
    const reactPrompt = renderSystemPrompt(getTemplate("react-vite-tailwind"), 23);
    const nextPrompt = renderSystemPrompt(getTemplate("nextjs-sqlite"), 31);
    const prompts = [vanillaPrompt, reactPrompt, nextPrompt];

    expect(vanillaPrompt).toContain("single index.html file");
    expect(vanillaPrompt).toContain("all HTML, CSS, and JavaScript code in the single index.html file");
    expect(vanillaPrompt).toContain("Generated PNG or JPEG files may be used as auxiliary static assets");
    expect(vanillaPrompt).toContain("proper DOCTYPE");
    expect(vanillaPrompt).toContain("Prefer inline CSS");
    expect(vanillaPrompt).toContain("CDN resources remain allowed");
    expect(vanillaPrompt).not.toContain("cdn.jsdelivr.net/npm/@tailwindcss/browser");
    for (const prompt of [reactPrompt, nextPrompt]) {
      expect(prompt).toMatch(/critical scripts and styles through project dependencies and the production build/);
      expect(prompt).toContain("CDN resources remain allowed");
    }
    expect(reactPrompt).toContain("src/App.tsx");
    expect(reactPrompt).toContain("install_npm_packages");
    expect(reactPrompt).toContain("build_project");
    expect(nextPrompt).toContain("DATABASE_PATH");
    expect(nextPrompt).toContain("node:sqlite");
    expect(nextPrompt).toMatch(/initial read-only media in `public\/`.*packaged/);
    expect(nextPrompt).toMatch(/persistent media.*SQLite, including the media bytes/);
    expect(nextPrompt).toMatch(/remove only records created by your own tests.*not intended delivery content/);
    expect(nextPrompt).toMatch(/Keep the same database, its schema, and legitimate example data/);
    expect(nextPrompt).toContain("explicitly migrate the existing database");
    expect(nextPrompt).toContain("one fresh, atomic attempt");
    expect(nextPrompt).toContain("build_and_start");
    expect(nextPrompt).toContain("temporary production build");
    expect(nextPrompt).toContain("clean, authoritative production build");
    expect(nextPrompt).toContain("root-path readiness check");
    expect(nextPrompt).toContain('`next.config.ts`');
    expect(nextPrompt).toContain('`output: "standalone"`');
    expect(nextPrompt).toContain("`.next/standalone`");
    expect(nextPrompt).toContain("do not run a separate production build through `bash`");
    expect(nextPrompt).not.toContain("use `bash` to run the type checks and production build");
    expect(nextPrompt).not.toMatch(/environment variable secrets|API keys|NEXT_PUBLIC|process\.env\.KEY_NAME/i);
    expect(nextPrompt).not.toMatch(/builds and starts the preview|preview is rebuilt|persistent preview|for the turn/i);
    for (const prompt of prompts) {
      expect(prompt).not.toMatch(/fetch_media|generate_image|Web-root-relative `file_path`|returned `web_path`/);
      expect(prompt).not.toContain("asset under `public/`");
    }
    expect(prompts.join("\n")).toMatch(/Web Research|web_search|web_fetch/);
    expect(prompts.join("\n")).not.toMatch(/Drizzle|DATABASE_URL|pg-core|psql|PostgreSQL/);
    expect(prompts.join("\n")).not.toMatch(/\bsession\b|\bresume\b/i);
    expect(prompts.join("\n")).toContain("For each file you create or edit");
    expect(prompts.join("\n")).toContain("ALWAYS use build_project");
    expect(vanillaPrompt).toContain("maximum of 17");
    expect(reactPrompt).toContain("maximum of 23");
    expect(nextPrompt).toContain("maximum of 31");
    expect(prompts.join("\n")).not.toContain("{{MAX_TOOL_STEPS}}");
    expect(await fs.readFile(path.join(getTemplate("nextjs-sqlite").starter_root, "next.config.ts"), "utf8"))
      .toContain('output: "standalone"');
    expect(templateRuntimeContract("nextjs-sqlite")).toEqual({
      working_directory: "app", argv: ["node", ".code-arena/serve-next.cjs"], sqlite: true
    });
  });

  it("builds, restores, and serves a vanilla directory artifact with correct routing and MIME", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-runtime-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    const state = path.join(root, "state");
    const built = path.join(root, "built");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(state, { recursive: true });
    await fs.writeFile(path.join(workspace, "index.html"), '<!doctype html><script type="module" src="/main.js"></script>');
    await fs.writeFile(path.join(workspace, "main.js"), "document.body.textContent = 'ready';");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      data: [{ b64_json: png.toString("base64") }]
    })));
    await expect(executeExternal("generate_image", { file_path: "art/hero.jpg", prompt: "art" },
      new Workspace(workspace), "vanilla", new AbortController().signal, {
        CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1",
        CODE_ARENA_BENCH_IMAGE_API_KEY: "token"
      })).resolves.toMatchObject({ path: "art/hero.png", web_path: "/art/hero.png" });
    vi.unstubAllGlobals();
    const builder = new WorkspaceBuilder("vanilla", workspace, state, new AbortController().signal, 10_000);
    await builder.buildFinalRuntime(built);

    const paths = rolloutCasePaths(root, "model", vanillaCase.case_id);
    await copySourceDirectory(workspace, path.join(paths.case_dir, "source"));
    await copyDirectory(built, path.join(paths.case_dir, "runtime"));
    await commitRolloutManifest(paths.case_dir, rolloutManifest());

    const port = await unusedPort();
    const app = await startRolloutApp({
      slot_dir: paths.case_dir,
      model_key: "model",
      case_id: vanillaCase.case_id,
      work_root: path.join(root, "serve"),
      host: "127.0.0.1",
      port,
      readiness_timeout_ms: 10_000
    });
    try {
      const module = await fetch(app.url + "/main.js");
      expect(module.headers.get("content-type")).toContain("text/javascript");
      expect(await module.text()).toContain("ready");
      expect((await fetch(app.url + "/deep/route")).status).toBe(200);
      expect((await fetch(app.url + "/missing.png")).status).toBe(404);
      const generated = await fetch(app.url + "/art/hero.png");
      expect(generated.status).toBe(200);
      expect(generated.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await generated.arrayBuffer())).toEqual(png);
      expect((await fetch(app.url + "/public/art/hero.png")).status).toBe(404);
    } finally {
      await app.stop();
    }
  });
});

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}
