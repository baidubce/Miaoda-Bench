import { spawn } from "node:child_process";
import path from "node:path";
import { NODE_TIMER_MAX_MS, resolvedImageRefSchema } from "../contracts.js";
import { boundedRedactedText } from "../rollout/security/redaction.js";

export interface DockerMount { host_path: string; container_path: string; readonly?: boolean }
export interface DockerContainerRequest {
  name: string;
  image: string;
  platform: "linux/amd64";
  argv: string[];
  user?: { uid: number; gid: number };
  mounts: DockerMount[];
  env?: Record<string, string>;
  publish?: Array<{ host: string; host_port?: number; container_port: number }>;
  memory_mb?: number;
  pids_limit?: number;
}
export interface DockerContainerResult {
  exit_code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string;
}
export interface DockerContainerHandle {
  readonly name: string;
  readonly exited: Promise<DockerContainerResult>;
  output(): { stdout: string; stderr: string };
  publishedPort(containerPort: number, signal?: AbortSignal): Promise<number>;
  stop(): Promise<void>;
}
export interface ContainerEngine {
  resolveImage(reference: string): Promise<string>;
  run(request: DockerContainerRequest, watchdogMs: number, signal?: AbortSignal): Promise<DockerContainerResult>;
  start(request: DockerContainerRequest, signal?: AbortSignal): Promise<DockerContainerHandle>;
}

export function currentDockerUser(): DockerContainerRequest["user"] {
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return undefined;
  return { uid: process.getuid(), gid: process.getgid() };
}

function validateRequest(request: DockerContainerRequest): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(request.name)) throw new Error("Docker container name is invalid.");
  if (!request.image.trim() || /[\r\n\0]/.test(request.image)) throw new Error("Docker image reference is invalid.");
  if (request.argv.some((value) => !value || value.includes("\0"))) throw new Error("Container argv is invalid.");
  for (const value of [request.memory_mb, request.pids_limit]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error("Container resource limit is invalid.");
  }
  for (const mount of request.mounts) {
    if (!path.isAbsolute(mount.host_path) || !path.posix.isAbsolute(mount.container_path) ||
      mount.host_path.includes(":") || /[\r\n\0]/.test(mount.host_path + mount.container_path)) {
      throw new Error("Docker mount path is invalid.");
    }
  }
  for (const name of Object.keys(request.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error("Invalid container environment name.");
  }
}

function dockerArgs(request: DockerContainerRequest): string[] {
  const args = ["run", "--name", request.name, "--platform", request.platform, "--rm"];
  if (request.user) args.push("--user", request.user.uid + ":" + request.user.gid);
  if (request.memory_mb) args.push("--memory", request.memory_mb + "m");
  if (request.pids_limit) args.push("--pids-limit", String(request.pids_limit));
  for (const mount of request.mounts) {
    args.push("--volume", mount.host_path + ":" + mount.container_path + ":" + (mount.readonly ? "ro" : "rw"));
  }
  for (const name of Object.keys(request.env ?? {})) args.push("--env", name);
  for (const item of request.publish ?? []) {
    args.push("--publish", item.host + ":" + (item.host_port ?? "") + ":" + item.container_port);
  }
  args.push(request.image, ...request.argv);
  return args;
}

async function dockerOutput(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) throw signal.reason ?? new Error("Docker command cancelled.");
  return new Promise<string>((resolve, reject) => {
    const detached = signal !== undefined && process.platform !== "win32";
    const child = spawn("docker", args, { env, detached, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let spawnError: Error | undefined;
    let aborted = false;
    child.stdout.on("data", (value: Buffer) => stdout.push(value));
    child.stderr.on("data", (value: Buffer) => stderr.push(value));
    child.once("error", (error) => { spawnError = error; });
    const onAbort = () => {
      aborted = true;
      if (child.pid === undefined) return;
      try {
        if (detached) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.once("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (aborted) reject(signal?.reason ?? new Error("Docker command cancelled."));
      else if (spawnError) reject(spawnError);
      else if (code === 0) resolve(Buffer.concat(stdout).toString("utf8"));
      else reject(new Error(Buffer.concat(stderr).toString("utf8").trim() || "docker command failed"));
    });
  });
}

export class DockerPublishedPortError extends Error {}

function parsePublishedPort(output: string): number {
  const line = output.endsWith("\r\n") ? output.slice(0, -2) : output.endsWith("\n") ? output.slice(0, -1) : output;
  if (/[\r\n]/.test(line)) throw new DockerPublishedPortError("Docker returned multiple published port mappings.");
  const match = /^127\.0\.0\.1:([0-9]+)$/.exec(line);
  if (!match) throw new DockerPublishedPortError("Docker returned an invalid published port mapping.");
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new DockerPublishedPortError("Docker returned a published port outside 1..65535.");
  }
  return port;
}

export class DockerCliEngine implements ContainerEngine {
  async resolveImage(reference: string): Promise<string> {
    const immutable = resolvedImageRefSchema.safeParse(reference);
    if (immutable.success) return immutable.data;
    const value = (await dockerOutput(["image", "inspect", "--format", "{{.Id}}", reference])).trim();
    return resolvedImageRefSchema.parse(value);
  }

  async start(request: DockerContainerRequest, signal?: AbortSignal): Promise<DockerContainerHandle> {
    validateRequest(request);
    if (signal?.aborted) throw signal.reason ?? new Error("Container start cancelled.");
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(request.env ?? {}) };
    const child = spawn("docker", dockerArgs(request), {
      env: childEnv, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let stopping: Promise<void> | undefined;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout = (stdout + chunk).slice(-200_000); });
    child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-200_000); });
    const exited = new Promise<DockerContainerResult>((resolve) => {
      let settled = false;
      const finish = (result: DockerContainerResult) => {
        if (!settled) { settled = true; resolve(result); }
      };
      child.once("error", (error) => finish({ exit_code: null, signal: null, stdout: "", stderr: error.message }));
      child.once("close", (exitCode, exitSignal) => finish({
        exit_code: exitCode, signal: exitSignal,
        stdout: boundedRedactedText(stdout, request.env, 200_000),
        stderr: boundedRedactedText(stderr, request.env, 200_000)
      }));
    });
    const stop = async (): Promise<void> => {
      if (stopping) return stopping;
      stopping = (async () => {
        let cleanupError: unknown;
        try {
          await dockerOutput(["rm", "--force", request.name], childEnv);
        } catch (error) {
          if (!String(error).includes("No such container")) cleanupError = error;
        }
        if (child.exitCode === null && child.signalCode === null) {
          try { process.kill(process.platform === "win32" ? child.pid! : -child.pid!, "SIGTERM"); } catch {}
        }
        await exited;
        if (cleanupError) throw cleanupError;
      })();
      return stopping;
    };
    const onAbort = () => { void stop().catch(() => undefined); };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    void exited.then(
      () => signal?.removeEventListener("abort", onAbort),
      () => signal?.removeEventListener("abort", onAbort)
    );
    return {
      name: request.name, exited,
      output: () => ({
        stdout: boundedRedactedText(stdout, request.env, 200_000),
        stderr: boundedRedactedText(stderr, request.env, 200_000)
      }),
      publishedPort: async (containerPort, portSignal) => {
        if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65_535) {
          throw new Error("Container port must be an integer from 1 to 65535.");
        }
        return parsePublishedPort(await dockerOutput(
          ["port", request.name, containerPort + "/tcp"], process.env, portSignal
        ));
      },
      stop
    };
  }

  async run(request: DockerContainerRequest, watchdogMs: number, signal?: AbortSignal): Promise<DockerContainerResult> {
    if (!Number.isSafeInteger(watchdogMs) || watchdogMs < 1 || watchdogMs > NODE_TIMER_MAX_MS) {
      throw new Error(`Container watchdog must be an integer from 1 to ${NODE_TIMER_MAX_MS} ms.`);
    }
    if (signal?.aborted) throw signal.reason ?? new Error("Container run cancelled.");
    const controller = new AbortController();
    const relay = () => controller.abort(signal?.reason ?? new Error("Container run cancelled."));
    signal?.addEventListener("abort", relay, { once: true });
    if (signal?.aborted) relay();
    const timeout = setTimeout(() => controller.abort(new Error("Container host watchdog timed out.")), watchdogMs);
    timeout.unref();
    let handle: DockerContainerHandle | undefined;
    let failed = false;
    try {
      handle = await this.start(request, controller.signal);
      const result = await handle.exited;
      if (controller.signal.aborted) throw controller.signal.reason;
      return result;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", relay);
      if (controller.signal.aborted) {
        try {
          await handle?.stop();
        } catch (error) {
          if (!failed) throw error;
          process.stderr.write(`Docker cleanup failed: ${boundedRedactedText(String(error), request.env, 8_000)}\n`);
        }
      }
    }
  }
}
