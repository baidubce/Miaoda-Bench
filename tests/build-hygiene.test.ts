import { exec } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(exec);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("production build hygiene", () => {
  it("cleans only dist and routes build plus prepack through the clean build", async () => {
    const packageJson = JSON.parse(await fs.readFile(path.join(process.cwd(), "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(packageJson.scripts.build).toBe("npm run clean:dist && tsc -p tsconfig.build.json");
    expect(packageJson.scripts.prepack).toBe("npm run check");

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-clean-dist-"));
    roots.push(root);
    await fs.mkdir(path.join(root, "dist"));
    await fs.writeFile(path.join(root, "dist", "retired-module.js"), "stale\n");
    await fs.mkdir(path.join(root, "dist-preserved"));
    await fs.writeFile(path.join(root, "dist-preserved", "source.js"), "keep\n");

    await run(packageJson.scripts["clean:dist"]!, { cwd: root });

    await expect(fs.stat(path.join(root, "dist"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(path.join(root, "dist-preserved", "source.js"), "utf8")).resolves.toBe("keep\n");
  });

  it("excludes local template dependencies and build outputs from npm packages", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-pack-ignore-"));
    roots.push(root);
    const templates = path.join(root, "templates");
    await fs.mkdir(path.join(templates, "starter", "src"), { recursive: true });
    await fs.mkdir(path.join(templates, "starter", "node_modules", "pkg"), { recursive: true });
    await fs.mkdir(path.join(templates, "starter", ".next"), { recursive: true });
    await fs.mkdir(path.join(templates, "starter", "dist"), { recursive: true });
    await fs.copyFile(path.join(process.cwd(), "templates", ".npmignore"), path.join(templates, ".npmignore"));
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "code-arena-pack-ignore-test",
      version: "1.0.0",
      files: ["templates"]
    }));
    await fs.writeFile(path.join(templates, "starter", "src", "index.js"), "export {};\n");
    await fs.writeFile(path.join(templates, "starter", "node_modules", "pkg", "index.js"), "dependency\n");
    await fs.writeFile(path.join(templates, "starter", ".next", "output.js"), "build\n");
    await fs.writeFile(path.join(templates, "starter", "dist", "output.js"), "build\n");
    await fs.writeFile(path.join(templates, "starter", "tsconfig.tsbuildinfo"), "build\n");

    const { stdout } = await run("npm pack --dry-run --ignore-scripts --json", { cwd: root });
    type PackResult = { files: Array<{ path: string }> };
    const packed = JSON.parse(stdout) as PackResult[] | Record<string, PackResult>;
    const packageResult = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
    expect(packageResult).toBeDefined();
    const files = packageResult!.files.map((entry) => entry.path);
    expect(files).toContain("templates/starter/src/index.js");
    expect(files.some((file) => file.includes("node_modules") || file.includes("/.next/") ||
      file.includes("/dist/") || file.endsWith(".tsbuildinfo")))
      .toBe(false);
  });
});
