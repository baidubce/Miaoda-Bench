import type { ModelClient, ModelMessage, ModelUserContentPart } from "../model/types.js";
import { renderSystemPrompt, type TemplateDefinition } from "../templates/registry.js";
import { toolDefinitions } from "../tools/definitions.js";
import type { ToolDispatcher } from "../tools/dispatcher.js";

export async function runAgent(input: {
  query: string; prd: string; template: TemplateDefinition; max_tool_steps: number;
  supports_image_input: boolean;
  model: ModelClient; dispatcher: ToolDispatcher; signal: AbortSignal;
}): Promise<{ tool_steps_used: number; completion_count: number }> {
  const messages: ModelMessage[] = [
    { role: "system", content: renderSystemPrompt(input.template, input.max_tool_steps) },
    { role: "user", content: input.query + "\n\nProduct requirements:\n" + input.prd }
  ];
  const definitions = toolDefinitions(input.template.tools);
  let completionCount = 0;
  let toolStepsUsed = 0;
  while (!input.signal.aborted) {
    const response = await input.model.complete(messages, definitions, input.signal);
    if (input.signal.aborted) throw input.signal.reason ?? new Error("Run cancelled.");
    completionCount += 1;
    messages.push({
      role: "assistant",
      content: response.content,
      ...(response.reasoning_content === undefined
        ? {}
        : { reasoning_content: response.reasoning_content }),
      tool_calls: response.tool_calls
    });
    if (response.finish_reason === "stop") {
      return { tool_steps_used: toolStepsUsed, completion_count: completionCount };
    }
    const imageParts: ModelUserContentPart[] = [];
    for (const call of response.tool_calls) {
      const output = await input.dispatcher.execute(call.name, call.args);
      if (input.signal.aborted) throw input.signal.reason ?? new Error("Run cancelled.");
      toolStepsUsed += 1;
      messages.push({ role: "tool", content: output.content, tool_call_id: call.id });
      if (toolStepsUsed === input.max_tool_steps) {
        return { tool_steps_used: toolStepsUsed, completion_count: completionCount };
      }
      if (input.supports_image_input && output.image) {
        imageParts.push(
          { type: "text", text: `Tool image attachment: tool_call_id=${call.id}; path=${output.image.path}` },
          {
            type: "image_url",
            image_url: {
              url: `data:${output.image.media_type};base64,${output.image.data.toString("base64")}`,
              detail: "high"
            }
          }
        );
      }
    }
    if (imageParts.length > 0) {
      messages.push({ role: "user", content: imageParts });
    }
  }
  throw input.signal.reason ?? new Error("Run cancelled.");
}
