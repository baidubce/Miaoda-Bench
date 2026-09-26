const SECRET_KEY = /(api[_-]?key|token|secret|password|authorization|cookie|credential)/i;
const TOKEN_VALUE = /\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g;
const TRUNCATION_SUFFIX = "\n[TRUNCATED]";

export type EnvironmentMap = Record<string, string | undefined>;

function redactString(value: string, env?: EnvironmentMap): string {
  let result = value;
  const secrets = new Set<string>();
  for (const [name, candidate] of Object.entries(env ?? {})) {
    if (!candidate) continue;
    if (SECRET_KEY.test(name)) secrets.add(candidate);
    try {
      const parsed = new URL(candidate);
      if (parsed.password) {
        secrets.add(parsed.password);
        secrets.add(decodeURIComponent(parsed.password));
      }
    } catch {}
  }
  for (const secret of secrets) result = result.split(secret).join("[REDACTED]");
  return result.replace(TOKEN_VALUE, "[REDACTED]");
}

export function redactSecrets<T>(value: T, env?: EnvironmentMap): T {
  const visit = (current: unknown, seen: WeakSet<object>, depth: number): unknown => {
    if (depth > 40) return "[TRUNCATED]";
    if (typeof current === "string") return redactString(current, env);
    if (!current || typeof current !== "object") return current;
    if (seen.has(current)) return "[Circular]";
    seen.add(current);
    const output = Array.isArray(current)
      ? current.map((item) => visit(item, seen, depth + 1))
      : Object.fromEntries(
          Object.entries(current).map(([key, item]) => [
            key,
            SECRET_KEY.test(key) ? "[REDACTED]" : visit(item, seen, depth + 1)
          ])
        );
    seen.delete(current);
    return output;
  };
  return visit(value, new WeakSet<object>(), 0) as T;
}

export function boundedRedactedText(
  value: string,
  env?: EnvironmentMap,
  limit = 10_000
): string {
  const safe = redactString(value, env);
  if (Buffer.byteLength(safe, "utf8") <= limit) return safe;
  const buffer = Buffer.from(safe, "utf8");
  return `[TRUNCATED]\n${buffer.subarray(buffer.byteLength - limit).toString("utf8")}`;
}

export function boundedRedactedPrefixText(
  value: string,
  env: EnvironmentMap | undefined,
  limit: number
): string {
  const safe = redactString(value, env);
  if (safe.length <= limit) return safe;
  let end = limit - TRUNCATION_SUFFIX.length;
  if (end > 0) {
    const last = safe.charCodeAt(end - 1);
    const next = safe.charCodeAt(end);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  }
  return safe.slice(0, Math.max(0, end)) + TRUNCATION_SUFFIX.slice(0, limit);
}
