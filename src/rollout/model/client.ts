import { randomUUID } from "node:crypto";
import type { ResolvedModel } from "../../config.js";
import { boundedRedactedText } from "../security/redaction.js";
import {
  ModelClientError,
  type FunctionTool,
  type ModelClient,
  type ModelMessage,
  type ModelResponse,
  type ModelToolCall
} from "./types.js";

const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_BACKOFF_CAP_MS = 30_000;
const RETRY_AFTER_CAP_MS = 60_000;
const RETRY_JITTER_RATIO = 0.25;

class RetryableModelClientError extends ModelClientError {
  constructor(
    code: "timeout" | "protocol" | "provider" | "invalid_tool_arguments",
    message: string,
    readonly retry_after_ms = 0
  ) {
    super(code, message);
  }
}

function transportDiagnostic(error: unknown): string {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && !seen.has(current); depth += 1) {
    seen.add(current);
    if (typeof current !== "object") break;
    const value = current as { code?: unknown; cause?: unknown };
    if (typeof value.code === "string") codes.push(value.code.toUpperCase());
    current = value.cause;
  }
  if (codes.includes("EAI_AGAIN")) return "dns_temporary";
  if (codes.includes("ENOTFOUND")) return "dns_not_found";
  if (codes.some((code) => code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT")) {
    return "connect_timeout";
  }
  if (codes.includes("ECONNREFUSED")) return "connection_refused";
  if (codes.some((code) => code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET")) {
    return "connection_reset";
  }
  if (codes.some((code) =>
    code.startsWith("ERR_TLS_") ||
    code.startsWith("CERT_") ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
  )) {
    return "tls_failure";
  }
  return "network_other";
}

function retryAfterMs(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds * 1_000), RETRY_AFTER_CAP_MS);
  }
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return 0;
  return Math.min(Math.max(date - now, 0), RETRY_AFTER_CAP_MS);
}

function exhaustedRetry(error: RetryableModelClientError, maxAttempts: number): ModelClientError {
  const message = error.message.endsWith(".") ? error.message.slice(0, -1) : error.message;
  return new ModelClientError(error.code, `${message} after ${maxAttempts} attempts.`);
}

async function waitBeforeRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason ?? new Error("Model request cancelled.");
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const timeout = setTimeout(() => {
      cleanup();
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timeout);
      cleanup();
      reject(signal.reason ?? new Error("Model request cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function chatCompletionsEndpoint(baseUrl: string): string {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/chat/completions")
    ? path
    : `${path.endsWith("/v1") ? path : `${path}/v1`}/chat/completions`.replace(/^\/\//, "/");
  return url.toString();
}

function requestMessages(messages: readonly ModelMessage[]): unknown[] {
  return messages.map((message) => {
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content,
        ...(message.reasoning_content === undefined
          ? {}
          : { reasoning_content: message.reasoning_content }),
        tool_calls: message.tool_calls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.raw_arguments }
        }))
      };
    }
    if (message.role === "tool") {
      return { role: "tool", content: message.content, tool_call_id: message.tool_call_id };
    }
    return message;
  });
}

function parseToolCalls(raw: unknown): ModelToolCall[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ModelClientError("protocol", "Provider tool_calls is not an array.");
  return raw.map((item) => {
    const value = item as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const name = value.function?.name;
    const args = value.function?.arguments;
    if (typeof value.id !== "string" || !value.id || typeof name !== "string" || !name || typeof args !== "string") {
      throw new ModelClientError("protocol", "Provider returned an invalid function call.");
    }
    try {
      const parsed = JSON.parse(args) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("arguments must be an object");
      }
      return { id: value.id, name, args: parsed, raw_arguments: args };
    } catch {
      throw new ModelClientError(
        "invalid_tool_arguments",
        `Provider returned invalid JSON arguments for ${name}.`,
        name
      );
    }
  });
}

interface StreamToolCall {
  id: string | null;
  name: string;
  arguments: string;
}

interface StreamState {
  content: string;
  reasoningContent: string;
  sawReasoningContent: boolean;
  finishReason: string | null;
  sawChunk: boolean;
  sawDone: boolean;
  tools: Map<number, StreamToolCall>;
}

function eventData(block: string): string | null {
  const data = block
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart());
  return data.length === 0 ? null : data.join("\n");
}

function consumeEvent(block: string, state: StreamState): void {
  const data = eventData(block);
  if (data === null) return;
  if (data.trim() === "[DONE]") {
    state.sawDone = true;
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    throw new ModelClientError("protocol", "Provider stream contained invalid JSON.");
  }
  const value = body as {
    error?: unknown;
    choices?: Array<{
      index?: unknown;
      finish_reason?: unknown;
      delta?: { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown };
    }>;
  };
  if (value.error) throw new RetryableModelClientError("provider", "Provider stream returned an error.");
  if (!Array.isArray(value.choices)) {
    throw new ModelClientError("protocol", "Provider stream chunk has no choices array.");
  }
  const choice = value.choices.find((item) => item.index === 0) ?? value.choices[0];
  if (!choice) return;
  state.sawChunk = true;
  if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
    if (typeof choice.finish_reason !== "string") {
      throw new ModelClientError("protocol", "Provider stream has an invalid finish reason.");
    }
    if (state.finishReason !== null) {
      throw new ModelClientError(
        "protocol",
        state.finishReason === choice.finish_reason
          ? "Provider stream has more than one terminal finish reason."
          : "Provider stream has conflicting finish reasons."
      );
    }
    state.finishReason = choice.finish_reason;
  }
  const delta = choice.delta;
  if (!delta || typeof delta !== "object") return;
  if (delta.content !== undefined && delta.content !== null) {
    if (typeof delta.content !== "string") {
      throw new ModelClientError("protocol", "Provider stream has invalid text content.");
    }
    state.content += delta.content;
  }
  if (delta.reasoning_content !== undefined && delta.reasoning_content !== null) {
    if (typeof delta.reasoning_content !== "string") {
      throw new ModelClientError("protocol", "Provider stream has invalid reasoning content.");
    }
    state.reasoningContent += delta.reasoning_content;
    state.sawReasoningContent = true;
  }
  if (delta.tool_calls === undefined || delta.tool_calls === null) return;
  if (!Array.isArray(delta.tool_calls)) {
    throw new ModelClientError("protocol", "Provider stream tool_calls is not an array.");
  }

  for (const item of delta.tool_calls) {
    const call = item as {
      index?: unknown;
      id?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    if (!Number.isSafeInteger(call.index) || (call.index as number) < 0) {
      throw new ModelClientError("protocol", "Provider stream tool call has an invalid index.");
    }
    const index = call.index as number;
    const current = state.tools.get(index) ?? { id: null, name: "", arguments: "" };
    if (call.id !== undefined && call.id !== null && call.id !== "") {
      if (typeof call.id !== "string" || (current.id !== null && current.id !== call.id)) {
        throw new ModelClientError("protocol", "Provider stream tool call has an invalid id.");
      }
      current.id = call.id;
    }
    if (call.function?.name !== undefined) {
      if (typeof call.function.name !== "string") {
        throw new ModelClientError("protocol", "Provider stream tool call has an invalid name.");
      }
      current.name += call.function.name;
    }
    if (call.function?.arguments !== undefined) {
      if (typeof call.function.arguments !== "string") {
        throw new ModelClientError("protocol", "Provider stream tool call has invalid arguments.");
      }
      current.arguments += call.function.arguments;
    }
    state.tools.set(index, current);
  }
}

async function parseChatCompletionStream(response: Response): Promise<ModelResponse> {
  if (!response.body) throw new ModelClientError("protocol", "Provider stream has no response body.");
  const state: StreamState = {
    content: "",
    reasoningContent: "",
    sawReasoningContent: false,
    finishReason: null,
    sawChunk: false,
    sawDone: false,
    tools: new Map()
  };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let endedByDone = false;

  try {
    while (!endedByDone) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let delimiter = /\r?\n\r?\n/.exec(buffer);
      while (delimiter) {
        consumeEvent(buffer.slice(0, delimiter.index), state);
        buffer = buffer.slice(delimiter.index + delimiter[0].length);
        if (state.sawDone) {
          endedByDone = true;
          break;
        }
        delimiter = /\r?\n\r?\n/.exec(buffer);
      }
      if (done) break;
    }
    if (endedByDone) await reader.cancel().catch(() => undefined);
    else if (buffer.trim()) consumeEvent(buffer, state);
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (!state.sawChunk) throw new ModelClientError("protocol", "Provider stream contained no model response.");
  if (state.finishReason === null) {
    throw new ModelClientError("protocol", "Provider stream is missing a terminal finish reason.");
  }

  if (state.finishReason === "length") {
    throw new ModelClientError("protocol", "Provider response was truncated at the model output limit.");
  }
  if (state.finishReason === "content_filter") {
    throw new ModelClientError("protocol", "Provider response was blocked by content filtering.");
  }
  if (state.finishReason !== "stop" && state.finishReason !== "tool_calls") {
    throw new ModelClientError("protocol", `Provider returned unsupported finish reason: ${state.finishReason}.`);
  }
  const rawTools = [...state.tools.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, call]) => ({
      id: call.id ?? `call_${randomUUID()}`,
      function: { name: call.name, arguments: call.arguments }
    }));
  const responseValue = {
    content: state.content,
    ...(state.sawReasoningContent ? { reasoning_content: state.reasoningContent } : {}),
  };
  const calls = parseToolCalls(rawTools);
  if (state.finishReason === "stop") {
    if (calls.length > 0) {
      throw new ModelClientError("protocol", "Provider returned finish_reason=stop with tool calls.");
    }
    return { ...responseValue, finish_reason: "stop", tool_calls: [] };
  }
  const [first, ...rest] = calls;
  if (!first) {
    throw new ModelClientError("protocol", "Provider returned finish_reason=tool_calls without a tool call.");
  }
  return { ...responseValue, finish_reason: "tool_calls", tool_calls: [first, ...rest] };
}

export class DirectModelClient implements ModelClient {
  constructor(
    private readonly config: ResolvedModel,
    private readonly maxAttempts = 6,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly retryWait: (delayMs: number, signal: AbortSignal) => Promise<void> = waitBeforeRetry,
    private readonly random: () => number = Math.random
  ) {}

  async complete(
    messages: readonly ModelMessage[],
    tools: readonly FunctionTool[],
    signal: AbortSignal
  ): Promise<ModelResponse> {
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        return await this.completeOnce(messages, tools, signal);
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        if (!(error instanceof RetryableModelClientError)) throw error;
        if (attempt === this.maxAttempts) throw exhaustedRetry(error, this.maxAttempts);
        const exponential = Math.min(
          RETRY_BASE_DELAY_MS * (2 ** (attempt - 1)),
          RETRY_BACKOFF_CAP_MS
        );
        const sample = this.random();
        const normalized = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1) : 0.5;
        const jittered = Math.round(exponential * (
          1 - RETRY_JITTER_RATIO + normalized * RETRY_JITTER_RATIO * 2
        ));
        await this.retryWait(Math.max(jittered, error.retry_after_ms), signal);
      }
    }
    throw new Error("Model retry loop exhausted unexpectedly.");
  }

  private async completeOnce(
    messages: readonly ModelMessage[],
    tools: readonly FunctionTool[],
    signal: AbortSignal
  ): Promise<ModelResponse> {
    const timeout = AbortSignal.timeout(this.config.timeout_ms);
    const combined = AbortSignal.any([signal, timeout]);
    let response: Response;
    try {
      response = await this.fetchImpl(chatCompletionsEndpoint(this.config.endpoint), {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.config.credential}`,
          accept: "text/event-stream",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model: this.config.model_id,
          messages: requestMessages(messages),
          ...(tools.length === 0
            ? {}
            : {
                tools: tools.map((tool) => ({ type: "function", function: tool })),
                tool_choice: "auto",
                parallel_tool_calls: false
              }),
          stream: true,
          ...(this.config.max_tokens === undefined ? {} : { max_tokens: this.config.max_tokens }),
          ...(this.config.reasoning_effort === "provider_default"
            ? {}
            : { reasoning_effort: this.config.reasoning_effort })
        }),
        signal: combined
      });
    } catch (error) {
      if (combined.aborted) {
        if (signal.aborted) throw error;
        throw new RetryableModelClientError("timeout", "Provider request timed out.");
      }
      throw new RetryableModelClientError(
        "provider",
        `Provider request failed (${transportDiagnostic(error)}).`
      );
    }

    if (!response.ok) {
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        if (combined.aborted) {
          if (signal.aborted) throw signal.reason ?? error;
          throw new RetryableModelClientError("timeout", "Provider request timed out.");
        }
        throw new RetryableModelClientError("provider", "Provider error response stream failed.");
      }
      const message = `Provider returned HTTP ${response.status}: ${boundedRedactedText(
        text,
        { credential: this.config.credential },
        2_000
      )}`;
      if (response.status === 429 || response.status >= 500) {
        throw new RetryableModelClientError(
          "provider",
          message,
          retryAfterMs(response.headers.get("retry-after"))
        );
      }
      throw new ModelClientError("provider", message);
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.startsWith("text/event-stream")) {
      await response.body?.cancel().catch(() => undefined);
      throw new ModelClientError("protocol", "Provider did not return an SSE response.");
    }
    try {
      return await parseChatCompletionStream(response);
    } catch (error) {
      if (error instanceof ModelClientError) throw error;
      if (combined.aborted) {
        if (signal.aborted) throw signal.reason ?? error;
        throw new RetryableModelClientError("timeout", "Provider request timed out.");
      }
      throw new RetryableModelClientError("provider", "Provider stream failed.");
    }
  }
}
