type FlagKind = "single" | "repeat" | "boolean";

const RESOURCE_FLAGS: Record<string, FlagKind> = {
  "--concurrency": "single",
  "--case-timeout-ms": "single",
  "--memory-mb": "single",
  "--pids-limit": "single"
};
const COMMAND_FLAGS: Record<string, Record<string, FlagKind>> = {
  validate: { "--config": "single", "--dataset": "single" },
  "worker-case": { "--input": "single", "--output": "single" },
  "serve-case": {
    "--slot": "single", "--rollout-model-key": "single", "--case": "single",
    "--host": "single", "--port": "single"
  },
  "judge-case": { "--input": "single", "--rollout-slot": "single", "--output": "single" },
  serve: { "--root": "single", "--rollout-model-key": "single", "--case": "single", "--bench-image": "single" },
  rollout: {
    "--config": "single", "--dataset": "single", "--root": "single", "--rollout-model-key": "single",
    "--case": "repeat", "--all": "boolean", "--force": "boolean",
    "--model-timeout-ms": "single", "--model-max-attempts": "single", "--max-tool-steps": "single",
    ...RESOURCE_FLAGS
  },
  judge: {
    "--judge-input": "single",
    "--config": "single", "--dataset": "single", "--root": "single", "--rollout-model-key": "single", "--judge-model-key": "single",
    "--case": "repeat", "--all": "boolean", "--force": "boolean",
    "--evaluator-max-output-bytes": "single",
    ...RESOURCE_FLAGS
  }
};

export interface CommandFlags {
  value(name: string): string | undefined;
  values(name: string): string[];
  required(name: string): string;
  integer(name: string): number | undefined;
  boolean(name: string): boolean;
}

export function validateSelection(force: boolean, all: boolean, requested: readonly string[]): void {
  if (all && !force) throw new Error("--all may only be used with --force.");
  if (all && requested.length > 0) throw new Error("--all and --case are mutually exclusive.");
  if (force && !all && requested.length === 0) throw new Error("--force requires --all or at least one --case.");
  if (new Set(requested).size !== requested.length) throw new Error("--case values must be unique.");
}

export function parseCommandFlags(command: string, args: readonly string[]): CommandFlags {
  const specification = COMMAND_FLAGS[command];
  if (!specification) throw new Error("Unknown command: " + command);
  const found = new Map<string, string[]>();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith("--")) throw new Error("Unexpected positional argument: " + token);
    const equals = token.indexOf("=");
    const name = equals < 0 ? token : token.slice(0, equals);
    const inline = equals < 0 ? undefined : token.slice(equals + 1);
    const kind = specification[name];
    if (!kind) throw new Error("Unknown option for " + command + ": " + name);
    if (found.has(name) && kind !== "repeat") throw new Error(name + " may be specified only once.");
    if (kind === "boolean") {
      if (inline !== undefined) throw new Error(name + " does not accept a value.");
      found.set(name, []);
      continue;
    }
    const argument = inline ?? args[index + 1];
    if (!argument || (inline === undefined && argument.startsWith("--"))) throw new Error(name + " requires a value.");
    found.set(name, [...(found.get(name) ?? []), argument]);
    if (inline === undefined) index += 1;
  }
  const values = (name: string) => [...(found.get(name) ?? [])];
  const value = (name: string) => values(name)[0];
  return {
    value,
    values,
    required(name: string) {
      const result = value(name);
      if (result === undefined) throw new Error(name + " is required.");
      return result;
    },
    integer(name: string) {
      const raw = value(name);
      if (raw === undefined) return undefined;
      if (!/^[0-9]+$/.test(raw)) throw new Error(name + " must be a decimal integer.");
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed)) throw new Error(name + " must be a safe integer.");
      if (parsed < 1) throw new Error(name + " must be a positive integer.");
      return parsed;
    },
    boolean: (name: string) => found.has(name)
  };
}
