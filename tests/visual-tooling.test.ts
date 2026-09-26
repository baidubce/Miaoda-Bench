import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const roots: string[] = [];
const script = path.join(process.cwd(), "scripts", "smoke-aesthetic-visual.sh");

afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))));

async function invoke(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  try {
    const result = await run("bash", [script, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...env }
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? ""
    };
  }
}

describe("visual tooling smoke contracts", () => {
  it("keeps the Playwright skill on the image-provided CLI", async () => {
    const skill = await fs.readFile("docker/judge/skills/playwright/SKILL.md", "utf8");
    expect(skill).toContain('name: "playwright"');
    const wrapper = await fs.readFile("docker/judge/skills/playwright/scripts/playwright_cli.sh", "utf8");
    expect(wrapper).toContain("cmd=(playwright-cli)");
    expect(wrapper).not.toContain("npx --yes --package");
  });
  it("builds Judge separately from Bench in Compose", async () => {
    const { parse } = await import("yaml");
    const compose = parse(await fs.readFile("docker-compose.yml", "utf8"));
    expect(compose.services["judge-image"].image).toContain("code-arena-judge:local");
    expect(compose.services["judge-image"].build.target).toBe("judge");
    expect(compose.services["bench-image"].build.target).toBe("bench");
  });

  it("pins Judge tools and registry artifacts for source builds", async () => {
    const tools = JSON.parse(await fs.readFile("docker/judge/package.json", "utf8"));
    const lock = JSON.parse(await fs.readFile("docker/judge/package-lock.json", "utf8"));
    expect(tools.dependencies).toEqual({ "@openai/codex": "0.142.5", "@playwright/cli": "0.1.15" });
    expect(lock.packages[""].dependencies).toEqual(tools.dependencies);
    for (const [name, entry] of Object.entries(lock.packages) as Array<[string, { resolved?: string; integrity?: string }]>) {
      if (!name) continue;
      expect(entry.resolved).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      expect(entry.integrity).toMatch(/^sha512-/);
    }
  });

  it("locks every public runtime download and installs system packages offline", async () => {
    const downloads = JSON.parse(await fs.readFile("docker/judge/package-downloads.json", "utf8")) as Array<{
      filename: string; url: string; sha256: string;
    }>;
    const sums = (await fs.readFile("docker/judge/packages.sha256", "utf8")).trim().split("\n");
    expect(new Set(downloads.map(row => row.filename)).size).toBe(downloads.length);
    expect(sums).toEqual(downloads.map(row => `${row.sha256}  ${row.filename}`));
    for (const row of downloads) {
      expect(row.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(new URL(row.url).protocol).toBe("https:");
      expect(row.filename).toMatch(/^[A-Za-z0-9_.+~%-]+\.deb$/);
    }
    const recipe = await fs.readFile("docker/judge/Dockerfile.runtime", "utf8");
    expect(recipe).toMatch(/^FROM node:22\.20\.0-bookworm-slim@sha256:[a-f0-9]{64}/);
    expect(recipe).toContain("RUN --network=none");
    expect(recipe).toContain("diff -u /tmp/system-packages.txt /tmp/installed-packages.txt");
    expect(recipe).not.toMatch(/FROM code-arena-judge|COPY --from=/);
  });

  it("documents the opt-in inputs without invoking Docker", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-visual-help-"));
    roots.push(root);
    const marker = path.join(root, "docker-called");
    await fs.writeFile(path.join(root, "docker"), `#!/bin/sh\nprintf called > '${marker}'\nexit 99\n`, { mode: 0o755 });
    for (const flag of ["-h", "--help"]) {
      const result = await invoke([flag], { PATH: root + ":" + (process.env.PATH ?? "") });
      expect(result).toMatchObject({ code: 0, stderr: "" });
      for (const text of [
        "CODE_ARENA_AESTHETIC_VISUAL_SMOKE=1", "--judge-image IMAGE", "--model MODEL",
        "--endpoint URL", "--credential-env NAME", "/var/tmp", "view_image"
      ]) expect(result.stdout).toContain(text);
    }
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("requires explicit enablement before invoking Docker", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-visual-disabled-"));
    roots.push(root);
    const marker = path.join(root, "docker-called");
    await fs.writeFile(path.join(root, "docker"), `#!/bin/sh\nprintf called > '${marker}'\nexit 99\n`, { mode: 0o755 });
    const result = await invoke([
      "--judge-image", "judge:test", "--model", "model", "--endpoint", "https://judge.example",
      "--credential-env", "VISUAL_TEST_CREDENTIAL"
    ], {
      PATH: root + ":" + (process.env.PATH ?? ""),
      VISUAL_TEST_CREDENTIAL: "credential-must-not-leak",
      CODE_ARENA_AESTHETIC_VISUAL_SMOKE: "0"
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("CODE_ARENA_AESTHETIC_VISUAL_SMOKE=1");
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects endpoints outside the public URL contract before invoking Docker", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-visual-endpoint-"));
    roots.push(root);
    const marker = path.join(root, "docker-called");
    await fs.writeFile(path.join(root, "docker"), `#!/bin/sh\nprintf called > '${marker}'\nexit 99\n`, { mode: 0o755 });
    for (const endpoint of [
      "https:judge.example/path", "https://@judge.example", "https://judge.example?", "ftp://judge.example",
      `https://judge.example/${"a".repeat(2_000)}`
    ]) {
      const result = await invoke([
        "--judge-image", "judge:test", "--model", "model", "--endpoint", endpoint,
        "--credential-env", "VISUAL_TEST_CREDENTIAL"
      ], {
        PATH: root + ":" + (process.env.PATH ?? ""),
        VISUAL_TEST_CREDENTIAL: "credential-must-not-leak",
        CODE_ARENA_AESTHETIC_VISUAL_SMOKE: "1"
      });
      expect(result.code, endpoint).toBe(2);
      expect(result.stderr, endpoint).toContain("--endpoint must be an HTTP(S) URL");
    }
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("passes credentials by name and retains unparsed process output", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-visual-fake-"));
    roots.push(root);
    const argsLog = path.join(root, "docker-args.json");
    await fs.writeFile(path.join(root, "docker"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_DOCKER_ARGS, JSON.stringify(args));
const mount = args[args.indexOf("--volume") + 1];
const output = mount.slice(0, -":/smoke".length);
fs.mkdirSync(path.join(output, "screenshots"), { recursive: true });
for (const [name, width, height] of [["pc.png", 1280, 800], ["mobile.png", 390, 844]]) {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  fs.writeFileSync(path.join(output, "screenshots", name), png);
}
process.stdout.write('{"type":"tool_call","name":"view_image"}\\n');
`, { mode: 0o755 });
    const result = await invoke([
      "--judge-image", "judge:test", "--model", "visual-model", "--endpoint", "https://judge.example/proxy@edge",
      "--credential-env", "VISUAL_TEST_CREDENTIAL"
    ], {
      PATH: root + ":" + (process.env.PATH ?? ""),
      FAKE_DOCKER_ARGS: argsLog,
      VISUAL_TEST_CREDENTIAL: "credential-must-not-leak",
      CODE_ARENA_AESTHETIC_VISUAL_SMOKE: "1"
    });
    expect(result.code).toBe(0);
    const retained = result.stdout.match(/Visual smoke artifacts retained at (\/var\/tmp\/[^\n]+)/)?.[1];
    expect(retained).toBeTruthy();
    roots.push(retained!);
    const dockerArgs = JSON.parse(await fs.readFile(argsLog, "utf8")) as string[];
    expect(dockerArgs).toContain("VISUAL_TEST_CREDENTIAL");
    expect(dockerArgs).toContain("CODE_ARENA_SMOKE_ENDPOINT=https://judge.example/proxy@edge/v1");
    expect(JSON.stringify(dockerArgs)).not.toContain("credential-must-not-leak");
    expect(await fs.readFile(path.join(retained!, "codex-events.jsonl"), "utf8"))
      .toContain('"name":"view_image"');
  });

  it("keeps CI and visual smoke checks aligned with the image contracts", async () => {
    const workflow = await fs.readFile(path.join(process.cwd(), ".github", "workflows", "ci.yml"), "utf8");
    for (const expected of [
      "work=$(mktemp -d /var/tmp/code-arena-playwright-smoke.XXXXXX)", 'cd "$work"',
      "playwright-cli resize 1280 800", "playwright-cli resize 390 844",
      "playwright-cli screenshot --filename smoke-pc.png",
      "playwright-cli screenshot --filename smoke-mobile.png"
    ]) expect(workflow).toContain(expected);
    expect(workflow).not.toContain("smoke-aesthetic-visual.sh");
    const publishWorkflow = await fs.readFile(
      path.join(process.cwd(), ".github", "workflows", "publish-image.yml"), "utf8"
    );
    expect(publishWorkflow).not.toContain("smoke-aesthetic-visual.sh");

    const smoke = await fs.readFile(script, "utf8");
    expect(smoke).toContain("codex exec --json");
    expect(smoke).toContain('tee "$run_dir/codex-events.jsonl"');
    expect(smoke).toContain("1280x800");
    expect(smoke).toContain("390x844");
    expect(smoke).not.toMatch(/(?:grep|jq)[^\n]*codex-events/);
  });
});
