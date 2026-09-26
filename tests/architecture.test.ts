import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function files(root: string): Promise<string[]> {
  const output: string[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const child = path.join(root, entry.name);
    if (entry.isDirectory()) output.push(...await files(child));
    else if (entry.isFile()) output.push(path.relative(process.cwd(), child));
  }
  return output;
}

describe("benchmark-only architecture", () => {
  it("retains Judge and artifact boundaries without retired services", async () => {
    const source = await files(path.join(process.cwd(), "src"));
    expect(source).toEqual(expect.arrayContaining([
      "src/launcher/judge.ts",
      "src/judge/case.ts",
      "src/artifacts/slot.ts"
    ]));
    expect(source.some((file) => /(?:gateway|postgres|serve\/server|serve\/preview|rollout\/run\/|rollout\/batch|templates\/selector)/i.test(file))).toBe(false);
    expect(source.some((file) => /(?:workbench|session|publication|rerun|continue|src\/app)/i.test(file))).toBe(false);
    expect(source.some((file) => /\.(?:tsx|jsx)$/.test(file))).toBe(false);
  });

  it("retains Judge commands without retired CLI implementations", async () => {
    const cli = await fs.readFile(path.join(process.cwd(), "src/cli.ts"), "utf8");
    for (const command of ["judge", "judge-case"]) {
      expect(cli).toContain(command);
    }
    expect(cli).not.toMatch(/HttpRunClient|RunManager|startServer|trajectory|preview/i);
  });

  it("has no Gateway tree or PostgreSQL template", async () => {
    const gateway = await files(path.join(process.cwd(), "gateway")).catch(() => []);
    const postgresql = await files(
      path.join(process.cwd(), "templates", "starters", "nextjs-postgresql")
    ).catch(() => []);
    expect(gateway).toEqual([]);
    expect(postgresql).toEqual([]);
    expect(await fs.stat(path.join(process.cwd(), "templates", "starters", "nextjs-sqlite"))).toBeDefined();
  });

  it("contains no retired archive, spec, or browser-proxy implementation", async () => {
    const source = await files(path.join(process.cwd(), "src"));
    expect(source).not.toEqual(expect.arrayContaining([
      "src/artifacts/runtime-bundle.ts",
      "src/artifacts/spec.ts",
      "src/launcher/specs.ts",
      "src/rollout/utils/zip.ts"
    ]));
    expect(source).toContain("src/rollout/tools/external.ts");
    const docker = await fs.readFile(path.join(process.cwd(), "Dockerfile"), "utf8");
    expect(docker).toContain("FROM runtime-base AS bench");
    expect(docker).toContain("ARG JUDGE_RUNTIME_IMAGE=code-arena-judge:0.4-codex-0.142.5");
    expect(docker).toContain("FROM judge-runtime AS judge");
    expect(docker).not.toContain("playwright/cli.js install chromium");
    expect(docker).toContain("COPY docker/judge/skills /opt/code-arena-judge-skills");
    expect(docker).not.toMatch(/code-arena-browser|app-runtime AS| AS worker/);
  });
});
