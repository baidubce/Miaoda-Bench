import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NODE_TIMER_MAX_MS } from "../src/contracts.js";
import { DockerCliEngine, type DockerContainerRequest } from "../src/launcher/docker.js";
import { immutableImage } from "./helpers.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function fakeDocker(): Promise<{ root: string; log: string; secretLog: string; portPid: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-docker-"));
  roots.push(root);
  const log = path.join(root, "args.log");
  const secretLog = path.join(root, "secret.log");
  const portPid = path.join(root, "port.pid");
  await fs.writeFile(path.join(root, "docker"), `#!/bin/sh
printf '%s\n' "$*" >> '${log}'
if [ "$1" = image ]; then printf '%s\n' '${immutableImage}'; exit 0; fi
if [ "$1" = run ]; then
  printf '%s' "\${CODE_ARENA_MODEL_CREDENTIAL:-}" >> '${secretLog}'
  if [ "\${CODE_ARENA_FAKE_RUN_WAIT:-}" = 1 ]; then while :; do sleep 1; done; fi
  exit 0
fi
if [ "$1" = rm ] && [ "\${CODE_ARENA_FAKE_RM_FAIL:-}" = 1 ]; then printf 'cleanup failed q7' >&2; exit 1; fi
if [ "$1" = port ]; then
  if [ "\${CODE_ARENA_FAKE_PORT_WAIT:-}" = 1 ]; then
    printf '%s' "$$" > '${portPid}'
    while :; do sleep 1; done
  fi
  if [ "\${CODE_ARENA_FAKE_PORT_OUTPUT+x}" = x ]; then
    printf '%s' "\${CODE_ARENA_FAKE_PORT_OUTPUT}"
  else
    printf '%s' '127.0.0.1:49152'
  fi
  exit "\${CODE_ARENA_FAKE_PORT_EXIT:-0}"
fi
exit 0
`, { mode: 0o755 });
  vi.stubEnv("PATH", root + ":" + (process.env.PATH ?? ""));
  return { root, log, secretLog, portPid };
}

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (await fs.stat(file).then(() => true, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for " + file);
}

function request(root: string): DockerContainerRequest {
  return {
    name: "code-arena-test",
    image: immutableImage,
    platform: "linux/amd64",
    argv: ["worker-case", "--input", "/input/case.json"],
    mounts: [{ host_path: root, container_path: "/output" }],
    env: { CODE_ARENA_MODEL_CREDENTIAL: "q7" },
    memory_mb: 512,
    pids_limit: 64
  };
}

describe("Docker execution boundary", () => {
  it("preserves the primary error identity and warns with redacted cleanup output", async () => {
    const fixture = await fakeDocker();
    vi.stubEnv("CODE_ARENA_FAKE_RUN_WAIT", "1");
    vi.stubEnv("CODE_ARENA_FAKE_RM_FAIL", "1");
    const writes = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const controller = new AbortController();
    const primary = new Error("caller cancelled");
    const running = new DockerCliEngine().run(request(fixture.root), 5_000, controller.signal);
    const assertion = expect(running).rejects.toBe(primary);
    await waitForFile(fixture.secretLog);
    controller.abort(primary);
    await assertion;
    const output = writes.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(output).toContain("Docker cleanup failed");
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain("q7");
  });

  it("throws an independent cleanup failure", async () => {
    const fixture = await fakeDocker();
    vi.stubEnv("CODE_ARENA_FAKE_RM_FAIL", "1");
    const handle = await new DockerCliEngine().start(request(fixture.root));
    await handle.exited;
    await expect(handle.stop()).rejects.toThrow("cleanup failed");
  });

  it("resolves local tags and forwards credentials only by environment name", async () => {
    const fixture = await fakeDocker();
    const engine = new DockerCliEngine();
    await expect(engine.resolveImage("code-arena-bench:test")).resolves.toBe(immutableImage);
    await expect(engine.run(request(fixture.root), 5_000)).resolves.toMatchObject({ exit_code: 0 });
    const args = await fs.readFile(fixture.log, "utf8");
    expect(args).toContain("--memory 512m");
    expect(args).toContain("--pids-limit 64");
    expect(args).toContain("--env CODE_ARENA_MODEL_CREDENTIAL");
    expect(args).not.toContain("q7");
    expect(await fs.readFile(fixture.secretLog, "utf8")).toBe("q7");
  });

  it("does not spawn Docker for a pre-aborted request", async () => {
    const fixture = await fakeDocker();
    const controller = new AbortController();
    controller.abort(new Error("cancelled before start"));
    await expect(new DockerCliEngine().start(request(fixture.root), controller.signal)).rejects.toThrow("cancelled before start");
    await expect(fs.stat(fixture.log)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects unrepresentable watchdogs before spawning Docker", async () => {
    const fixture = await fakeDocker();
    const engine = new DockerCliEngine();
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, NODE_TIMER_MAX_MS + 1]) {
      await expect(engine.run(request(fixture.root), value)).rejects.toThrow("watchdog");
    }
    await expect(fs.stat(fixture.log)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lets Docker allocate the host port and parses one loopback mapping", async () => {
    const fixture = await fakeDocker();
    const value = request(fixture.root);
    value.publish = [{ host: "127.0.0.1", container_port: 3000 }];
    const handle = await new DockerCliEngine().start(value);
    await handle.exited;
    await expect(handle.publishedPort(3000)).resolves.toBe(49_152);
    const args = await fs.readFile(fixture.log, "utf8");
    expect(args).toContain("--publish 127.0.0.1::3000");
    expect(args).toContain("port code-arena-test 3000/tcp");
  });

  it.each([
    ["", "invalid published port mapping"],
    ["0.0.0.0:49152", "invalid published port mapping"],
    ["127.0.0.1:49152\n127.0.0.1:49153", "multiple published port mappings"],
    ["127.0.0.1:0", "outside 1..65535"],
    ["127.0.0.1:65536", "outside 1..65535"]
  ])("rejects an invalid published port result %j", async (output, message) => {
    const fixture = await fakeDocker();
    vi.stubEnv("CODE_ARENA_FAKE_PORT_OUTPUT", output);
    const handle = await new DockerCliEngine().start(request(fixture.root));
    await handle.exited;
    await expect(handle.publishedPort(3000)).rejects.toThrow(message);
  });

  it("cancels and reaps an in-flight published port query", async () => {
    const fixture = await fakeDocker();
    vi.stubEnv("CODE_ARENA_FAKE_PORT_WAIT", "1");
    const handle = await new DockerCliEngine().start(request(fixture.root));
    await handle.exited;
    const controller = new AbortController();
    const query = handle.publishedPort(3000, controller.signal);
    await waitForFile(fixture.portPid);
    const pid = Number(await fs.readFile(fixture.portPid, "utf8"));
    controller.abort(new Error("cancel port query"));
    await expect(query).rejects.toThrow("cancel port query");
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
