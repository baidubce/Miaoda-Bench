import path from "node:path";
import { validateRolloutSlot } from "../artifacts/index.js";
import { boundedRedactedText } from "../rollout/security/redaction.js";
import { attemptId, containerName } from "./common.js";
import {
  DockerPublishedPortError,
  currentDockerUser,
  type ContainerEngine,
  type DockerContainerResult
} from "./docker.js";

function reportedReady(stdout: string): boolean {
  return stdout.split(/\r?\n/).some((line) => {
    try {
      const value = JSON.parse(line) as { status?: unknown };
      return value.status === "ready";
    } catch {
      return false;
    }
  });
}

function containerDiagnostic(
  category: "app_crash" | "readiness_timeout",
  output: { stdout: string; stderr: string },
  exit?: DockerContainerResult
): string {
  const status = exit
    ? `exit_code=${exit.exit_code ?? "null"}, signal=${exit.signal ?? "null"}`
    : "exit_code=null, signal=null";
  const detail = boundedRedactedText(output.stderr || output.stdout, {}, 8_000).trim();
  return `${category} (${status})${detail ? `: ${detail}` : ""}`;
}

type PendingState<T> =
  | { kind: "value"; value: T }
  | { kind: "error"; error: unknown }
  | { kind: "exit"; exit: DockerContainerResult }
  | { kind: "aborted" };

async function whileContainerRuns<T>(
  operation: Promise<T>,
  exited: Promise<DockerContainerResult>,
  signal: AbortSignal
): Promise<PendingState<T>> {
  let removeAbort: (() => void) | undefined;
  const aborted = new Promise<PendingState<T>>((resolve) => {
    const onAbort = () => resolve({ kind: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbort = () => signal.removeEventListener("abort", onAbort);
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([
      operation.then<PendingState<T>, PendingState<T>>(
        (value) => ({ kind: "value", value }),
        (error: unknown) => ({ kind: "error", error })
      ),
      exited.then<PendingState<T>>((exit) => ({ kind: "exit", exit })),
      aborted
    ]);
  } finally {
    removeAbort?.();
  }
}

function retryDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function launchServe(options: {
  root: string; model_key: string; case_id: string; bench_image?: string; engine: ContainerEngine; signal?: AbortSignal;
}): Promise<string> {
  if (options.signal?.aborted) throw options.signal.reason ?? new Error("Serve cancelled.");
  const manifest = await validateRolloutSlot({ root: options.root, modelKey: options.model_key, caseId: options.case_id });
  const image = options.bench_image === undefined ? manifest.bench_image : await options.engine.resolveImage(options.bench_image);
  const slotDir = path.resolve(options.root, "rollouts", manifest.benchmark_version, options.model_key, "cases", options.case_id);
  const handle = await options.engine.start({
    name: containerName("serve", options.model_key, options.case_id, attemptId()),
    image,
    platform: "linux/amd64",
    user: currentDockerUser(),
    argv: [
      "serve-case", "--slot=/rollout", "--rollout-model-key=" + options.model_key,
      "--case=" + options.case_id, "--host=0.0.0.0", "--port=3000"
    ],
    mounts: [{ host_path: slotDir, container_path: "/rollout", readonly: true }],
    publish: [{ host: "127.0.0.1", container_port: 3000 }]
  }, options.signal);
  const readiness = new AbortController();
  const relay = () => readiness.abort(options.signal?.reason ?? new Error("Serve cancelled."));
  options.signal?.addEventListener("abort", relay, { once: true });
  if (options.signal?.aborted) relay();
  const deadline = Date.now() + 30_000;
  const deadlineTimer = setTimeout(
    () => readiness.abort(new Error("Serve readiness timed out.")),
    Math.max(1, deadline - Date.now())
  );
  deadlineTimer.unref();
  let failed = false;
  try {
    let port: number | undefined;
    let httpReady = false;
    let appReady = false;
    while (Date.now() < deadline) {
      if (options.signal?.aborted) throw options.signal.reason ?? new Error("Serve cancelled.");
      if (readiness.signal.aborted) break;
      if (port === undefined) {
        const query = handle.publishedPort(3000, readiness.signal);
        const mapping = await whileContainerRuns(query, handle.exited, readiness.signal);
        if (mapping.kind === "exit") {
          readiness.abort(new Error("Serve container exited."));
          await query.catch(() => undefined);
          if (options.signal?.aborted) throw options.signal.reason ?? new Error("Serve cancelled.");
          throw new Error(containerDiagnostic("app_crash", mapping.exit, mapping.exit));
        }
        if (mapping.kind === "aborted") {
          await query.catch(() => undefined);
          break;
        }
        if (mapping.kind === "error") {
          if (options.signal?.aborted) throw options.signal.reason ?? new Error("Serve cancelled.");
          if (mapping.error instanceof DockerPublishedPortError) throw mapping.error;
        } else {
          port = mapping.value;
        }
      }
      appReady ||= reportedReady(handle.output().stdout);
      if (port !== undefined && !httpReady) {
        const request = fetch("http://127.0.0.1:" + port + "/", { signal: readiness.signal });
        const state = await whileContainerRuns(request, handle.exited, readiness.signal);
        if (state.kind === "exit") {
          readiness.abort(new Error("Serve container exited."));
          await request.catch(() => undefined);
          if (options.signal?.aborted) throw options.signal.reason ?? new Error("Serve cancelled.");
          throw new Error(containerDiagnostic("app_crash", state.exit, state.exit));
        }
        if (state.kind === "aborted") break;
        if (state.kind === "value") {
          httpReady = state.value.ok;
          await state.value.body?.cancel().catch(() => undefined);
        }
      }
      appReady ||= reportedReady(handle.output().stdout);
      if (httpReady && appReady && port !== undefined && !readiness.signal.aborted && Date.now() < deadline) break;
      const delayed = await whileContainerRuns(
        retryDelay(Math.max(1, Math.min(100, deadline - Date.now())), readiness.signal),
        handle.exited,
        readiness.signal
      );
      if (delayed.kind === "exit") {
        readiness.abort(new Error("Serve container exited."));
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("Serve cancelled.");
        throw new Error(containerDiagnostic("app_crash", delayed.exit, delayed.exit));
      }
      if (delayed.kind === "aborted") break;
    }
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("Serve cancelled.");
    if (port === undefined || !httpReady || !appReady) {
      throw new Error(containerDiagnostic("readiness_timeout", handle.output()));
    }
    const url = "http://127.0.0.1:" + port;
    process.stdout.write(url + "\n");
    const foregroundSignal = options.signal ?? new AbortController().signal;
    const foreground = await whileContainerRuns(
      new Promise<never>(() => undefined), handle.exited, foregroundSignal
    );
    if (foreground.kind === "exit") {
      if (options.signal?.aborted) return url;
      throw new Error(containerDiagnostic("app_crash", foreground.exit, foreground.exit));
    }
    return url;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
    options.signal?.removeEventListener("abort", relay);
    readiness.abort(new Error("Serve cleanup."));
    try {
      await handle.stop();
    } catch (error) {
      if (!failed) throw error;
      process.stderr.write(`Docker cleanup failed: ${boundedRedactedText(String(error), process.env, 8_000)}\n`);
    }
  }
}
