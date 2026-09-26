import { describe, expect, it, vi } from "vitest";
import type { ResolvedModel } from "../src/config.js";
import { chatCompletionsEndpoint, DirectModelClient } from "../src/rollout/model/client.js";
import type { ModelMessage } from "../src/rollout/model/types.js";

const config: ResolvedModel = {
  model_key: "model",
  model_id: "provider-model",
  endpoint: "https://provider.example/proxy",
  credential: "q7",
  timeout_ms: 1_000,
  reasoning_effort: "provider_default",
  supports_image_input: false
};

function sse(body: unknown, done = false): Response {
  return new Response(`data: ${JSON.stringify(body)}\n\n${done ? "data: [DONE]\n\n" : ""}`, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

describe("direct Chat Completions client", () => {
  it("completes query-free URL paths structurally", () => {
    expect(chatCompletionsEndpoint("https://host.example")).toBe("https://host.example/v1/chat/completions");
    expect(chatCompletionsEndpoint("https://host.example/proxy/v1")).toBe("https://host.example/proxy/v1/chat/completions");
    expect(chatCompletionsEndpoint("https://host.example/custom/chat/completions")).toBe("https://host.example/custom/chat/completions");
  });

  it("accepts a valid SSE EOF without requiring a DONE event", async () => {
    let requestUrl = "";
    let requestBody: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (input, init) => {
      requestUrl = String(input);
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sse({ choices: [{ index: 0, delta: { content: "finished" }, finish_reason: "stop" }] });
    };
    const result = await new DirectModelClient(config, 1, fetchImpl).complete(
      [{ role: "user", content: "hello" }],
      [{ name: "read_file", description: "read", parameters: { type: "object" } }],
      new AbortController().signal
    );
    expect(result).toEqual({ content: "finished", tool_calls: [], finish_reason: "stop" });
    expect(requestUrl).toBe("https://provider.example/proxy/v1/chat/completions");
    expect(requestBody.parallel_tool_calls).toBe(false);
    expect(requestBody).not.toHaveProperty("reasoning_effort");
    expect(requestBody).not.toHaveProperty("max_tokens");
  });

  it("sends explicit Rollout model parameters unchanged", async () => {
    let requestBody: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sse({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] }, true);
    };
    await new DirectModelClient({ ...config, reasoning_effort: "high", max_tokens: 4_096 }, 1, fetchImpl).complete(
      [{ role: "user", content: "hello" }], [], new AbortController().signal
    );
    expect(requestBody).toMatchObject({ reasoning_effort: "high", max_tokens: 4_096 });
  });

  it("preserves parsed and raw tool arguments across the complete request history", async () => {
    const rawArguments = '{\n  "path": "x.txt",\n  "content": "\\u0061"\n}';
    const splitAt = rawArguments.indexOf("content");
    const requests: Array<Record<string, unknown>> = [];
    const firstBody = [
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: { reasoning_content: "inspect " },
          finish_reason: null
        }]
      })}`,
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: { reasoning_content: "the request" },
          finish_reason: null
        }]
      })}`,
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            content: "working",
            tool_calls: [{
              index: 0,
              id: "call-1",
              function: { name: "create_file", arguments: rawArguments.slice(0, splitAt) }
            }]
          },
          finish_reason: null
        }]
      })}`,
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "", function: { arguments: rawArguments.slice(splitAt) } }] },
          finish_reason: "tool_calls"
        }]
      })}`,
      "data: [DONE]",
      ""
    ].join("\n\n");
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return requests.length === 1
        ? new Response(firstBody, { headers: { "content-type": "text/event-stream" } })
        : sse({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] }, true);
    });
    const client = new DirectModelClient(config, 1, fetchImpl);
    const initial = { role: "user", content: "keep this entire request" } as const;
    const first = await client.complete([initial], [], new AbortController().signal);

    expect(first.tool_calls).toEqual([{
      id: "call-1",
      name: "create_file",
      args: { path: "x.txt", content: "a" },
      raw_arguments: rawArguments
    }]);
    expect(first.reasoning_content).toBe("inspect the request");
    await client.complete([
      initial,
      {
        role: "assistant",
        content: first.content,
        reasoning_content: first.reasoning_content,
        tool_calls: first.tool_calls
      },
      { role: "tool", content: '{"ok":true,"result":{"path":"x.txt"}}', tool_call_id: "call-1" }
    ], [], new AbortController().signal);
    const sentMessages = requests[1]?.messages as Array<Record<string, unknown>>;
    expect(sentMessages).toHaveLength(3);
    expect(sentMessages[0]).toEqual(initial);
    expect((sentMessages[1]?.tool_calls as Array<{ function: { arguments: string } }>)[0]?.function.arguments)
      .toBe(rawArguments);
    expect(sentMessages[1]?.reasoning_content).toBe("inspect the request");
    expect(sentMessages[2]).toEqual({
      role: "tool", content: '{"ok":true,"result":{"path":"x.txt"}}', tool_call_id: "call-1"
    });
  });

  it("assigns an id when indexed stream tool calls omit one", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const firstBody = [
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 1, id: "", function: { name: "read_file", arguments: '{"path":' } },
              { index: 0, function: { name: "read_file", arguments: '{"path":' } }
            ]
          },
          finish_reason: null
        }]
      })}`,
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "", function: { arguments: '"a.txt"}' } },
              { index: 1, function: { arguments: '"b.txt"}' } }
            ]
          },
          finish_reason: "tool_calls"
        }]
      })}`,
      "data: [DONE]",
      ""
    ].join("\n\n");
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return requests.length === 1
        ? new Response(firstBody, { headers: { "content-type": "text/event-stream" } })
        : sse({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] }, true);
    });
    const client = new DirectModelClient(config, 1, fetchImpl);
    const first = await client.complete([{ role: "user", content: "read both" }], [], new AbortController().signal);

    expect(first.tool_calls.map((call) => call.args)).toEqual([{ path: "a.txt" }, { path: "b.txt" }]);
    expect(first.tool_calls[0]?.id).toBeTruthy();
    expect(first.tool_calls[1]?.id).toBeTruthy();
    expect(first.tool_calls[0]?.id).not.toBe(first.tool_calls[1]?.id);

    const [firstCall, secondCall] = first.tool_calls;
    await client.complete([
      { role: "user", content: "read both" },
      { role: "assistant", content: first.content, tool_calls: first.tool_calls },
      { role: "tool", content: "first", tool_call_id: firstCall!.id },
      { role: "tool", content: "second", tool_call_id: secondCall!.id }
    ], [], new AbortController().signal);
    const sent = requests[1]?.messages as Array<Record<string, unknown>>;
    expect((sent[1]?.tool_calls as Array<{ id: string }>).map((call) => call.id))
      .toEqual([firstCall!.id, secondCall!.id]);
    expect([sent[2]?.tool_call_id, sent[3]?.tool_call_id]).toEqual([firstCall!.id, secondCall!.id]);
  });

  it("projects persistent image parts onto the standard Chat Completions request body", async () => {
    let requestBody: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sse({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] }, true);
    };
    const imageUrl = `data:image/png;base64,${Buffer.from("fixed pixels").toString("base64")}`;
    const messages: ModelMessage[] = [
      { role: "system", content: "system" },
      { role: "user", content: "task" },
      {
        role: "assistant",
        content: "inspect",
        tool_calls: [
          { id: "image", name: "read_file", args: { path: "image.png" }, raw_arguments: '{"path":"image.png"}' },
          { id: "text", name: "read_file", args: { path: "note.txt" }, raw_arguments: '{"path":"note.txt"}' }
        ]
      },
      { role: "tool", content: '{"ok":true,"result":{"path":"image.png"}}', tool_call_id: "image" },
      { role: "tool", content: '{"ok":true,"result":{"path":"note.txt"}}', tool_call_id: "text" },
      {
        role: "user",
        content: [
          { type: "text", text: "Tool image attachment: tool_call_id=image; path=image.png" },
          { type: "image_url", image_url: { url: imageUrl, detail: "high" } }
        ]
      }
    ];

    await new DirectModelClient({ ...config, supports_image_input: true }, 1, fetchImpl).complete(
      messages, [], new AbortController().signal
    );
    const sent = requestBody.messages as Array<Record<string, unknown>>;
    expect(sent.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool", "tool", "user"]);
    expect(sent[5]).toEqual(messages[5]);
    expect((sent[2]?.tool_calls as Array<{ function: { arguments: string } }>).map((call) => call.function.arguments))
      .toEqual(['{"path":"image.png"}', '{"path":"note.txt"}']);
    expect(requestBody).not.toHaveProperty("supports_image_input");
  });

  it("uses one bounded retry layer and redacts even a short credential", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response("provider echoed q7", { status: 500 }));
    const waits: number[] = [];
    const client = new DirectModelClient(config, 2, fetchImpl, async (delay) => { waits.push(delay); }, () => 0.5);
    await expect(client.complete([], [], new AbortController().signal)).rejects.toThrow(/after 2 attempts/);
    try {
      await client.complete([], [], new AbortController().signal);
    } catch (error) {
      expect(String(error)).not.toContain("q7");
      expect(String(error)).toContain("provider echoed [REDACTED]");
      expect(String(error)).toContain("after 2 attempts");
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(waits).toEqual([1_000, 1_000]);
  });

  it.each(["length", "content_filter"])("diagnoses %s before parsing incomplete tool arguments", async (reason) => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => sse({
      choices: [{ index: 0, finish_reason: reason, delta: {
        tool_calls: [{ index: 0, id: "call", function: { name: "create_file", arguments: '{"path":' } }]
      } }]
    }, true));
    await expect(new DirectModelClient(config, 2, fetchImpl).complete([], [], new AbortController().signal))
      .rejects.toThrow(reason === "length" ? "truncated at the model output limit" : "content filtering");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects provider stream errors, request timeouts, and invalid tool arguments", async () => {
    const providerError = vi.fn<typeof fetch>().mockResolvedValue(sse({ error: { message: "failed" } }));
    await expect(new DirectModelClient(config, 1, providerError).complete(
      [], [], new AbortController().signal
    )).rejects.toThrow(/Provider stream returned an error.*after 1 attempt/);

    const timedOut: typeof fetch = async (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
    await expect(new DirectModelClient({ ...config, timeout_ms: 10 }, 1, timedOut).complete(
      [], [], new AbortController().signal
    )).rejects.toThrow(/timed out.*after 1 attempt/);

    const invalidArguments = vi.fn<typeof fetch>().mockResolvedValue(sse({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{ index: 0, id: "call", function: { name: "create_file", arguments: "{" } }]
        },
        finish_reason: "tool_calls"
      }]
    }, true));
    await expect(new DirectModelClient(config, 1, invalidArguments).complete(
      [], [], new AbortController().signal
    )).rejects.toThrow("invalid JSON arguments for create_file");
  });

  it("requires one supported terminal reason consistent with the tool calls", async () => {
    const cases: Array<{ body: string; message: string }> = [
      {
        body: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] })}\n\n`,
        message: "missing a terminal finish reason"
      },
      {
        body: `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
        message: "without a tool call"
      },
      {
        body: `data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: "call", function: { name: "create_file", arguments: "{}" } }] },
            finish_reason: "stop"
          }]
        })}\n\n`,
        message: "stop with tool calls"
      },
      {
        body: [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] })}`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
          ""
        ].join("\n\n"),
        message: "conflicting finish reasons"
      },
      {
        body: [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
          ""
        ].join("\n\n"),
        message: "more than one terminal finish reason"
      },
      {
        body: `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "other" }] })}\n\n`,
        message: "unsupported finish reason"
      }
    ];

    for (const testCase of cases) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(testCase.body, {
        headers: { "content-type": "text/event-stream" }
      }));
      await expect(new DirectModelClient(config, 1, fetchImpl).complete(
        [], [], new AbortController().signal
      )).rejects.toThrow(testCase.message);
    }
  });

  it("finishes at DONE without waiting for response EOF", async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "finished" }, finish_reason: "stop" }] })}`,
          "data: [DONE]",
          ""
        ].join("\n\n")));
      },
      cancel() { cancelled = true; }
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, {
      headers: { "content-type": "text/event-stream" }
    }));

    await expect(new DirectModelClient(config, 1, fetchImpl).complete(
      [], [], new AbortController().signal
    )).resolves.toMatchObject({ content: "finished", finish_reason: "stop" });
    expect(cancelled).toBe(true);
  });

  it("cancels a successful response body that is not SSE", async () => {
    let cancelled = false;
    const body = new ReadableStream({ cancel: () => { cancelled = true; } });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    await expect(new DirectModelClient(config, 1, fetchImpl).complete(
      [], [], new AbortController().signal
    )).rejects.toThrow("SSE response");
    expect(cancelled).toBe(true);
  });
});
