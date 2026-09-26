import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { getTemplate } from "../src/rollout/templates/registry.js";
import { ToolDispatcher } from "../src/rollout/tools/dispatcher.js";
import { WorkspaceBuilder } from "../src/worker/build.js";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))));

it("preserves writes and reports real TypeScript errors in explicit and final builds", async () => {
  const root = await fs.mkdtemp("/var/tmp/code-arena-write-build-");
  roots.push(root);
  const workspace = path.join(root, "workspace");
  await fs.mkdir(workspace);
  const compiler = path.resolve("node_modules/typescript/bin/tsc");
  const pkg = { name: "write-fixture", version: "1.0.0", scripts: { build: `node ${compiler} --noEmit --skipLibCheck src.ts` } };
  await fs.writeFile(path.join(workspace, "package.json"), JSON.stringify(pkg));
  await fs.writeFile(path.join(workspace, "package-lock.json"), JSON.stringify({
    name: pkg.name, version: pkg.version, lockfileVersion: 3, packages: { "": { name: pkg.name, version: pkg.version } }
  }));
  const controller = new AbortController();
  const builder = new WorkspaceBuilder("react-vite-tailwind", workspace, path.join(root, "state"), controller.signal, 10_000);
  const dispatcher = new ToolDispatcher(workspace, getTemplate("react-vite-tailwind"), builder, controller.signal);
  const created = JSON.parse((await dispatcher.execute("create_file", { path: "src.ts", content: "const value: number = 1;" })).content);
  expect(created).toEqual({ ok: true, result: { path: "src.ts", bytes: 24 } });
  const edited = JSON.parse((await dispatcher.execute("edit_file", { path: "src.ts", context: "= 1", replacement: "= 'bad'" })).content);
  expect(edited.ok).toBe(true);
  expect(edited.result).not.toHaveProperty("lint_error");
  expect(await fs.readFile(path.join(workspace, "src.ts"), "utf8")).toBe("const value: number = 'bad';");
  const build = JSON.parse((await dispatcher.execute("build_project", {})).content);
  expect(build).toMatchObject({ ok: false, result: { stdout: expect.stringContaining("TS2322") } });
  await expect(builder.buildFinalRuntime(path.join(root, "runtime"))).rejects.toThrow("TS2322");
}, 30_000);
