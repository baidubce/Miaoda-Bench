export interface FunctionTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ModelToolCall {
  id: string;
  name: string;
  args: unknown;
  raw_arguments: string;
}

export type ModelUserContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail: "high" } };

export type ModelMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | readonly ModelUserContentPart[] }
  | { role: "assistant"; content: string; reasoning_content?: string; tool_calls: ModelToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export type ModelResponse = {
  content: string;
  reasoning_content?: string;
} & (
  | { finish_reason: "stop"; tool_calls: [] }
  | { finish_reason: "tool_calls"; tool_calls: [ModelToolCall, ...ModelToolCall[]] }
);

export interface ModelClient {
  complete(
    messages: readonly ModelMessage[],
    tools: readonly FunctionTool[],
    signal: AbortSignal
  ): Promise<ModelResponse>;
}

export class ModelClientError extends Error {
  constructor(
    readonly code: "timeout" | "protocol" | "provider" | "invalid_tool_arguments",
    message: string,
    readonly toolName?: string
  ) {
    super(message);
    this.name = "ModelClientError";
  }
}
