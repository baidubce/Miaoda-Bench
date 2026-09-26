import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const packageName = (kind) => `code-arena-fixture-${kind}`;
const tarballPath = (name) => `/${name}/-/${name}-1.0.0.tgz`;

export async function createRegistryFixture() {
  const root = await fs.mkdtemp("/var/tmp/code-arena-npm-registry-");
  const workspace = path.join(root, "workspace");
  const packages = new Map();
  const requests = [];
  let registry;
  const server = createServer((request, response) => {
    request.resume();
    requests.push(request.url);
    for (const [name, value] of packages) {
      if (request.url === tarballPath(name)) {
        response.writeHead(200, { "content-type": "application/octet-stream" }).end(value.tarball);
        return;
      }
      if (request.url === `/${name}`) {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          name, "dist-tags": { latest: "1.0.0" },
          versions: { "1.0.0": { name, version: "1.0.0", dist: {
            tarball: registry + tarballPath(name), integrity: value.integrity
          } } }
        }));
        return;
      }
    }
    response.writeHead(404).end("fixture package not found");
  });
  const close = async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  };
  try {
    await fs.mkdir(workspace);
    for (const kind of ["locked", "tool", "bash"]) {
      const name = packageName(kind);
      const directory = path.join(root, name);
      await fs.mkdir(path.join(directory, "package"), { recursive: true });
      await fs.writeFile(path.join(directory, "package/package.json"), JSON.stringify({ name, version: "1.0.0" }));
      await fs.writeFile(path.join(directory, "package/index.js"), `module.exports = '${kind}';\n`);
      await execute("tar", ["-czf", path.join(directory, "package.tgz"), "-C", directory, "package"]);
      const tarball = await fs.readFile(path.join(directory, "package.tgz"));
      packages.set(name, { tarball, integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}` });
    }
    const name = packageName("locked");
    const project = { name: "registry-fixture", version: "1.0.0", dependencies: { [name]: "1.0.0" } };
    await fs.writeFile(path.join(workspace, "package.json"), JSON.stringify(project));
    await fs.writeFile(path.join(workspace, "package-lock.json"), JSON.stringify({
      name: project.name, version: project.version, lockfileVersion: 3, requires: true,
      packages: { "": project, [`node_modules/${name}`]: {
        version: "1.0.0", resolved: "https://registry.npmjs.org" + tarballPath(name),
        integrity: packages.get(name).integrity
      } }
    }, null, 2) + "\n");
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    registry = `http://127.0.0.1:${server.address().port}`;
    return { root, workspace, registry, requests, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function verifyRegistry(builder, fixture) {
  const lockPath = path.join(fixture.workspace, "package-lock.json");
  const locked = await fs.readFile(lockPath);
  await builder.prepareDependencies();
  assert.deepEqual(await fs.readFile(lockPath), locked);
  const installed = async (kind) => {
    const name = packageName(kind);
    assert.ok(fixture.requests.includes(tarballPath(name)), `${kind} tarball must reach the selected registry`);
    assert.equal(await fs.readFile(path.join(fixture.workspace, "node_modules", name, "index.js"), "utf8"),
      `module.exports = '${kind}';\n`);
  };
  await installed("locked");
  assert.equal((await builder.installPackages([`${packageName("tool")}@1.0.0`], Date.now() + 30_000)).status, "success");
  await installed("tool");
  const bash = await builder.bash(`npm install --save ${packageName("bash")}@1.0.0`, undefined, 30_000);
  assert.equal(bash.status, "success", bash.stderr);
  await installed("bash");
  const version = await builder.bash("npm --version", undefined, 10_000);
  assert.equal(version.status, "success", version.stderr);
  return { status: "npm-registry-ok", node: process.version, npm: version.stdout.trim() };
}
