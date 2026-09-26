import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commandEnvironment, runCommand } from "../src/rollout/runtime/command.js";
import { Workspace } from "../src/rollout/tools/workspace.js";
import { isolatedAppEnvironment } from "../src/runtime/process.js";

const roots: string[] = [];
async function temporary(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-bench-test-"));
  roots.push(root);
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

describe("workspace isolation", () => {
  it("reports missing targets without side effects and still allows creating them", async () => {
    const root = await temporary();
    const workspace = new Workspace(root);
    for (const operation of [
      () => workspace.readFile("nested/missing.txt"),
      () => workspace.editText("nested/missing.txt", "before", "after"),
      () => workspace.deleteFile("nested/missing.txt")
    ]) {
      await expect(operation()).rejects.toMatchObject({ code: "ENOENT", message: expect.stringContaining("no such file") });
    }
    await expect(fs.stat(path.join(root, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
    await workspace.writeText("nested/missing.txt", "before");
    expect((await workspace.readText("nested/missing.txt")).content).toBe("1: before");
    await workspace.editText("nested/missing.txt", "before", "after");
    expect((await workspace.readText("nested/missing.txt")).content).toBe("1: after");
    await workspace.deleteFile("nested/missing.txt");
    await expect(fs.stat(path.join(root, "nested/missing.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects external directory links and does not follow dangling links when creating files", async () => {
    const root = await temporary();
    const outside = await temporary();
    const workspace = new Workspace(root);
    await fs.writeFile(path.join(outside, "existing.txt"), "unchanged");
    await fs.symlink(outside, path.join(root, "external"));
    await expect(workspace.readText("external/existing.txt")).rejects.toThrow("escapes the workspace root");
    await expect(workspace.writeText("external/new/file.txt", "blocked")).rejects.toThrow("escapes the workspace root");
    await expect(fs.stat(path.join(outside, "new"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(outside, "existing.txt"), "utf8")).toBe("unchanged");

    await fs.symlink(path.join(outside, "missing.txt"), path.join(root, "dangling.txt"));
    await expect(workspace.writeText("dangling.txt", "blocked")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(workspace.writeBuffer("dangling.txt", Buffer.from("blocked"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(outside, "missing.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.lstat(path.join(root, "dangling.txt"))).isSymbolicLink()).toBe(true);
  });

  it("preserves other filesystem errors", async () => {
    const root = await temporary();
    await fs.writeFile(path.join(root, "file.txt"), "not a directory");
    await expect(new Workspace(root).readFile("file.txt/child.txt")).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  it("blocks traversal, secrets, dependencies, and runtime files", async () => {
    const root = await temporary();
    await fs.writeFile(path.join(root, "index.html"), "one\ntwo\nthree");
    const workspace = new Workspace(root);
    await expect(workspace.readText("../secret")).rejects.toThrow();
    await expect(workspace.writeText(".env", "secret")).rejects.toThrow();
    await fs.mkdir(path.join(root, "node_modules"));
    await fs.mkdir(path.join(root, ".code-arena-runtime"));
    expect(await workspace.list()).toEqual(["index.html"]);
    expect((await workspace.readText("index.html", 2, 1)).content)
      .toBe("2: two\n[truncated; continue with offset 3]");
  });

  it("edits only a unique exact context and leaves rejected files unchanged", async () => {
    const root = await temporary();
    await fs.writeFile(path.join(root, "unique.txt"), "before exact after");
    await fs.writeFile(path.join(root, "overlap.txt"), "aaaa");
    await fs.writeFile(path.join(root, "whitespace.txt"), "\tindented\n");
    const workspace = new Workspace(root);

    await expect(workspace.editText("unique.txt", " exact ", " changed ")).resolves.toEqual({
      path: "unique.txt",
      replacements: 1
    });
    await expect(fs.readFile(path.join(root, "unique.txt"), "utf8")).resolves.toBe("before changed after");

    await expect(workspace.editText("overlap.txt", "aaa", "changed"))
      .rejects.toThrow("multiple matches were found");
    await expect(workspace.editText("whitespace.txt", "  indented\n", "changed"))
      .rejects.toThrow("Exact context was not found");
    await expect(fs.readFile(path.join(root, "unique.txt"), "utf8")).resolves.toBe("before changed after");
    await expect(fs.readFile(path.join(root, "overlap.txt"), "utf8")).resolves.toBe("aaaa");
    await expect(fs.readFile(path.join(root, "whitespace.txt"), "utf8")).resolves.toBe("\tindented\n");
  });

  it("hides exact Turborepo cache segments from file tools but not Bash or similar names", async () => {
    const root = await temporary();
    await fs.mkdir(path.join(root, ".turbo"));
    await fs.mkdir(path.join(root, ".turbo-notes"));
    await fs.writeFile(path.join(root, ".turbo", "cache.txt"), "hidden match");
    await fs.writeFile(path.join(root, ".turbo-notes", "notes.txt"), "visible match");
    const workspace = new Workspace(root);

    expect(await workspace.list()).toEqual([".turbo-notes/notes.txt"]);
    expect(await workspace.glob("**/*.txt")).toEqual({
      paths: [".turbo-notes/notes.txt"],
      truncated: false
    });
    expect(await workspace.grep("match", {})).toEqual({
      matches: [{
        path: ".turbo-notes/notes.txt",
        line: 1,
        text: "visible match",
        before: [],
        after: []
      }],
      truncated: false
    });
    await expect(workspace.readText(".turbo/cache.txt")).rejects.toThrow("excluded");
    await expect(workspace.writeText("nested/.turbo/new.txt", "blocked")).rejects.toThrow("excluded");

    const command = await runCommand({
      command: "/bin/bash",
      args: ["-lc", "printf 'from bash' > .turbo/bash.txt"],
      workspace: root,
      env: await commandEnvironment(root),
      timeout_ms: 1_000,
      signal: new AbortController().signal
    });
    expect(command.status).toBe("success");
    await expect(fs.readFile(path.join(root, ".turbo", "bash.txt"), "utf8")).resolves.toBe("from bash");
  });

  it("does not inherit provider credentials into generated commands", async () => {
    const root = await temporary();
    const env = await commandEnvironment(root, {}, { PATH: "/bin", MODEL_API_KEY: "secret", LANG: "C" });
    expect(env.PATH).toBe("/bin");
    expect(env.LANG).toBe("C");
    expect(env.MODEL_API_KEY).toBeUndefined();
    const appEnv = await isolatedAppEnvironment(path.join(root, "app-state"), {}, {
      PATH: "/bin", CODE_ARENA_EVALUATOR_CREDENTIAL: "q7", JUDGE_API_KEY: "j1"
    });
    expect(appEnv.PATH).toBe("/bin");
    expect(appEnv.CODE_ARENA_EVALUATOR_CREDENTIAL).toBeUndefined();
    expect(appEnv.JUDGE_API_KEY).toBeUndefined();
  });
});
