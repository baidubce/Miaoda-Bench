import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRolloutApp } from "../runtime/rollout-app.js";
import { boundedRedactedText } from "../rollout/security/redaction.js";

export async function runServeCase(options: {
  slot_dir: string;
  model_key: string;
  case_id: string;
  host: string;
  port: number;
  signal?: AbortSignal;
}): Promise<void> {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) {
    throw new Error("serve-case port must be an integer from 1 to 65535.");
  }
  const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), "code-arena-serve-"));
  const controller = new AbortController();
  const relay = () => controller.abort(options.signal?.reason ?? new Error("Serve stopped."));
  options.signal?.addEventListener("abort", relay, { once: true });
  if (options.signal?.aborted) relay();
  let app: Awaited<ReturnType<typeof startRolloutApp>> | undefined;
  try {
    app = await startRolloutApp({
      slot_dir: options.slot_dir,
      model_key: options.model_key,
      case_id: options.case_id,
      work_root: workRoot,
      host: options.host,
      port: options.port,
      signal: controller.signal
    });
    process.stdout.write(`${JSON.stringify({ status: "ready", url: app.url })}\n`);
    await Promise.race([
      app.process.exited.then(async (exit) => {
        await app!.stop();
        const output = app!.process.output();
        const detail = boundedRedactedText(output.stderr || output.stdout, {}, 8_000).trim();
        throw new Error(
          `app_crash (exit_code=${exit.exit_code ?? "null"}, signal=${exit.signal ?? "null"})${detail ? `: ${detail}` : ""}`
        );
      }),
      new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }))
    ]);
    await app.stop();
  } finally {
    options.signal?.removeEventListener("abort", relay);
    controller.abort(new Error("serve-case cleanup."));
    await app?.stop();
    await fs.rm(workRoot, { recursive: true, force: true });
  }
}
