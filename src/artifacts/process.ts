import { spawn } from "node:child_process";

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export async function runCommand(
  executable: string,
  argv: readonly string[],
  options: { cwd?: string; maxOutputBytes?: number } = {}
): Promise<CommandResult> {
  const maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...argv], {
      cwd: options.cwd,
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutSize = 0;
    let stderrSize = 0;
    let outputError: Error | undefined;
    const collect = (chunks: Buffer[], chunk: Buffer, stream: "stdout" | "stderr"): void => {
      const nextSize = (stream === "stdout" ? stdoutSize : stderrSize) + chunk.byteLength;
      if (stream === "stdout") stdoutSize = nextSize;
      else stderrSize = nextSize;
      if (nextSize > maxOutputBytes) {
        outputError ??= new Error(`${executable} ${stream} exceeded ${maxOutputBytes} bytes.`);
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk, "stdout"));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk, "stderr"));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (outputError) return reject(outputError);
      const result = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8")
      };
      if (code !== 0) {
        reject(new Error(`${executable} exited with ${code ?? signal ?? "unknown"}: ${result.stderr.trim()}`));
      } else {
        resolve(result);
      }
    });
  });
}
