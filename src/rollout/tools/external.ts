import path from "node:path";
import { toolServiceBaseSchema, type TemplateId, type ToolName } from "../../contracts.js";
import { boundedRedactedText } from "../security/redaction.js";
import { webRootImagePathSchema } from "./definitions.js";
import { Workspace } from "./workspace.js";

type ExternalName = Extract<ToolName, "web_search" | "web_fetch" | "fetch_media" | "generate_image">;
const MAX_EXTERNAL_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_RESPONSE_BYTES = 28 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_WEB_FETCH_CONTENT_CODE_POINTS = 100_000;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required for this tool.`);
  return value;
}

function serviceBase(env: NodeJS.ProcessEnv, name: string, fallback?: string): string {
  const parsed = toolServiceBaseSchema.safeParse(env[name]?.trim() || fallback || required(env, name));
  if (!parsed.success) throw new Error(`${name} must be an HTTP(S) service base without user information, query parameters, or fragments.`);
  return parsed.data;
}

function appendToolOperation(base: string, operation: string): string {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${operation}`;
  return url.toString();
}

async function boundedResponseBytes(response: Response, maxBytes: number, limitMessage: string): Promise<Buffer> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength && /^\d+$/.test(declaredLength) && BigInt(declaredLength) > BigInt(maxBytes)) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(limitMessage);
  }
  const chunks: Buffer[] = [];
  let received = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        received += part.value.byteLength;
        if (received > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(limitMessage);
        }
        chunks.push(Buffer.from(part.value));
      }
    } finally {
      reader.releaseLock();
    }
  }
  return Buffer.concat(chunks, received);
}

async function post(
  url: string,
  token: string,
  body: unknown,
  signal: AbortSignal,
  timeout = 60_000,
  maxResponseBytes = MAX_EXTERNAL_RESPONSE_BYTES
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)])
  });
  const text = (await boundedResponseBytes(
    response,
    maxResponseBytes,
    `External service response exceeded the ${maxResponseBytes / (1024 * 1024)} MiB size limit.`
  )).toString("utf8");
  if (!response.ok) {
    throw new Error(`External service returned HTTP ${response.status}: ${boundedRedactedText(text, { token }, 1_000)}`);
  }
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("External service returned invalid JSON.");
  return parsed as Record<string, unknown>;
}

function boundedWebContent(value: string): { content: string; truncated: boolean } {
  const prefix: string[] = [];
  for (const point of value) {
    if (prefix.length === MAX_WEB_FETCH_CONTENT_CODE_POINTS) {
      return { content: prefix.join(""), truncated: true };
    }
    prefix.push(point);
  }
  return { content: value, truncated: false };
}

function extractionTooLarge(payload: Record<string, unknown>): boolean {
  if (!Array.isArray(payload.failed_results)) return false;
  return payload.failed_results.some((failure) => {
    if (typeof failure === "string") return /document too large|too large to extract/i.test(failure);
    if (!failure || typeof failure !== "object" || Array.isArray(failure)) return false;
    const item = failure as Record<string, unknown>;
    return [item.error, item.message, item.detail]
      .some((value) => typeof value === "string" && /document too large|too large to extract/i.test(value));
  });
}

function httpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const value = new URL(raw);
    return ["http:", "https:"].includes(value.protocol) && !value.username && !value.password ? value.toString() : null;
  } catch {
    return null;
  }
}

async function imageBytes(item: Record<string, unknown>, signal: AbortSignal): Promise<Buffer> {
  if (typeof item.b64_json === "string") {
    const data = Buffer.from(item.b64_json, "base64");
    if (data.byteLength > MAX_IMAGE_BYTES) throw new Error("Generated image exceeded the size limit.");
    return data;
  }
  const url = httpUrl(item.url);
  if (!url) throw new Error("Image response contains neither b64_json nor a URL.");
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
  if (!response.ok) throw new Error(`Image download returned HTTP ${response.status}.`);
  return boundedResponseBytes(response, MAX_IMAGE_BYTES, "Generated image exceeded the size limit.");
}

function imageExtension(data: Buffer): ".png" | ".jpg" {
  if (data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return ".png";
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return ".jpg";
  throw new Error("Generated image is not PNG or JPEG.");
}

export async function executeExternal(
  name: ExternalName,
  args: Record<string, unknown>,
  workspace: Workspace,
  templateId: TemplateId,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
  imageModelId = "gpt-image-2"
): Promise<unknown> {
  if (signal.aborted) throw signal.reason ?? new Error("Tool cancelled.");
  if (name === "generate_image") {
    const base = serviceBase(env, "CODE_ARENA_BENCH_IMAGE_BASE_URL");
    const token = required(env, "CODE_ARENA_BENCH_IMAGE_API_KEY");
    const configuredImageModel = env.CODE_ARENA_BENCH_IMAGE_MODEL?.trim();
    const payload = await post(appendToolOperation(base, "images/generations"), token, {
      model: configuredImageModel || imageModelId, prompt: args.prompt, n: 1, size: "1024x1024"
    }, signal, 120_000, MAX_IMAGE_RESPONSE_BYTES);
    const item = Array.isArray(payload.data)
      ? payload.data.find((value) => value && typeof value === "object") as Record<string, unknown> | undefined
      : undefined;
    if (!item) throw new Error("Image service returned no image data.");
    const data = await imageBytes(item, signal);
    const extension = imageExtension(data);
    const raw = webRootImagePathSchema.parse(args.file_path);
    const logicalPath = raw.replace(/\.(?:png|jpe?g)$/i, "") + extension;
    const output = templateId === "vanilla" ? logicalPath : path.posix.join("public", logicalPath);
    const written = await workspace.writeBuffer(output, data);
    return { message: `Generated image at ${written.path}.`, ...written, web_path: `/${logicalPath}` };
  }

  const tavilyBase = serviceBase(env, "TAVILY_BASE_URL", "https://api.tavily.com");
  const token = required(env, "TAVILY_API_KEY");
  if (name === "web_fetch") {
    const payload = await post(appendToolOperation(tavilyBase, "extract"), token, {
      urls: [args.url], extract_depth: "advanced", format: "markdown"
    }, signal);
    if (extractionTooLarge(payload)) throw new Error("Tavily could not extract the document because it was too large.");
    const results = Array.isArray(payload.results) ? payload.results : [];
    const first = results.find((value) => value && typeof value === "object" && !Array.isArray(value)) as
      Record<string, unknown> | undefined;
    if (!first) throw new Error("Tavily returned no extraction result.");
    const body = typeof first.raw_content === "string" ? first.raw_content :
      typeof first.content === "string" ? first.content : undefined;
    if (body === undefined) throw new Error("Tavily extraction result contains no text content.");
    return {
      provider: "tavily",
      url: args.url,
      status: "success",
      ...(typeof first?.title === "string" ? { title: first.title } : {}),
      ...boundedWebContent(body)
    };
  }

  const count = name === "fetch_media"
    ? Number(args.count ?? 6)
    : ({ "1": 3, "2": 5, "3": 8 } as const)[String(args.depth) as "1" | "2" | "3"];
  const payload = await post(appendToolOperation(tavilyBase, "search"), token, {
    query: args.query,
    search_depth: args.depth === "3" ? "advanced" : "basic",
    max_results: count,
    include_images: name === "fetch_media",
    include_image_descriptions: name === "fetch_media"
  }, signal);
  if (name === "fetch_media") {
    const candidates = Array.isArray(payload.images) ? payload.images : [];
    const images = candidates.flatMap((value) => {
      if (typeof value === "string") return [{ url: value }];
      if (!value || typeof value !== "object" || typeof value.url !== "string") return [];
      return [{ url: value.url, ...(typeof value.description === "string" ? { description: value.description } : {}) }];
    });
    return { provider: "tavily", query: args.query, images: images.slice(0, count), truncated: images.length > count };
  }
  const results = (Array.isArray(payload.results) ? payload.results : []).flatMap((value) => {
    if (!value || typeof value !== "object" || typeof value.url !== "string") return [];
    return [{
      url: value.url,
      ...(typeof value.title === "string" ? { title: value.title } : {}),
      ...(typeof value.content === "string" ? { content: value.content } : {})
    }];
  });
  return { provider: "tavily", query: args.query, results, truncated: false };
}
