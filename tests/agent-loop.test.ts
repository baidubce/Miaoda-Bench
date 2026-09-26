import { promises as fs } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/rollout/agent/loop.js";
import { DirectModelClient } from "../src/rollout/model/client.js";
import type {
  ModelClient,
  ModelMessage,
  ModelResponse,
  ModelUserContentPart
} from "../src/rollout/model/types.js";
import { getTemplate, renderSystemPrompt } from "../src/rollout/templates/registry.js";
import { ToolDispatcher, type ToolRuntime } from "../src/rollout/tools/dispatcher.js";
import { Workspace } from "../src/rollout/tools/workspace.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

const runtime: ToolRuntime = {
  installPackages: vi.fn(),
  validate: vi.fn(),
  buildAndStart: vi.fn(),
  bash: vi.fn()
};

describe("agent tool budget", () => {
  it("executes the final allowed call and enters finalization without another completion", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-agent-"));
    roots.push(root);
    const template = getTemplate("vanilla");
    const model: ModelClient = {
      complete: vi.fn().mockResolvedValue({
        content: "",
        finish_reason: "tool_calls",
        tool_calls: [
          {
            id: "one", name: "create_file", args: { path: "one.txt", content: "one" },
            raw_arguments: '{"path":"one.txt","content":"one"}'
          },
          {
            id: "two", name: "create_file", args: { path: "two.txt", content: "two" },
            raw_arguments: '{"path":"two.txt","content":"two"}'
          }
        ]
      })
    };
    const dispatcher = new ToolDispatcher(root, template, runtime, new AbortController().signal);
    await expect(runAgent({
      query: "build", prd: "", template, max_tool_steps: 1,
      supports_image_input: false,
      model, dispatcher, signal: new AbortController().signal
    })).resolves.toEqual({ tool_steps_used: 1, completion_count: 1 });
    expect(await fs.readFile(path.join(root, "one.txt"), "utf8")).toBe("one");
    await expect(fs.stat(path.join(root, "two.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(model.complete).toHaveBeenCalledTimes(1);
  });

  it("succeeds only when the model ends voluntarily and reports exact usage", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-agent-done-"));
    roots.push(root);
    const template = getTemplate("vanilla");
    const model: ModelClient = {
      complete: vi.fn().mockResolvedValue({ content: "done", finish_reason: "stop", tool_calls: [] })
    };
    const dispatcher = new ToolDispatcher(root, template, runtime, new AbortController().signal);
    await expect(runAgent({
      query: "build", prd: "", template, max_tool_steps: 3,
      supports_image_input: false,
      model, dispatcher, signal: new AbortController().signal
    })).resolves.toEqual({ tool_steps_used: 0, completion_count: 1 });
    expect(renderSystemPrompt(template, 3)).toContain("3");
  });

  it("passes the complete ordered message history to every completion", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-agent-history-"));
    roots.push(root);
    const template = getTemplate("vanilla");
    const histories: Array<readonly ModelMessage[]> = [];
    const query = "  Build the exact query {{prd}}.\nKeep this spacing.  ";
    const prd = "  Keep the exact PRD {{query}}.\nKeep this spacing too.  ";
    const rawCreate = '{\n  "path": "one.txt", "content": "\\u006fne"\n}';
    const rawRead = '{ "path" : "one.txt" }';
    const responses: ModelResponse[] = [
      {
        content: "creating the file",
        reasoning_content: "plan creation",
        finish_reason: "tool_calls",
        tool_calls: [{
          id: "create", name: "create_file", args: { path: "one.txt", content: "one" }, raw_arguments: rawCreate
        }]
      },
      {
        content: "checking the file",
        reasoning_content: "plan verification",
        finish_reason: "tool_calls",
        tool_calls: [{ id: "read", name: "read_file", args: { path: "one.txt" }, raw_arguments: rawRead }]
      },
      { content: "done", finish_reason: "stop", tool_calls: [] }
    ];
    const complete = vi.fn(async (messages: readonly ModelMessage[]): Promise<ModelResponse> => {
      histories.push(structuredClone(messages));
      return responses[histories.length - 1]!;
    });
    const dispatcher = new ToolDispatcher(root, template, runtime, new AbortController().signal);

    await expect(runAgent({
      query, prd, template, max_tool_steps: 3,
      supports_image_input: false,
      model: { complete }, dispatcher, signal: new AbortController().signal
    })).resolves.toEqual({ tool_steps_used: 2, completion_count: 3 });

    expect(histories.map((messages) => messages.length)).toEqual([2, 4, 6]);
    expect(histories[0]![1]).toEqual({
      role: "user",
      content: query + "\n\nProduct requirements:\n" + prd
    });
    expect((histories[0]![0] as { role: "system"; content: string }).content).not.toMatch(
      /(?:query|prd|product requirements?).{0,80}(?:priority|precedence|override|wins?)|(?:priority|precedence|override).{0,80}(?:query|prd|product requirements?)/is
    );
    expect(histories[2]).toEqual([
      histories[0]![0],
      histories[0]![1],
      {
        role: "assistant",
        content: "creating the file",
        reasoning_content: "plan creation",
        tool_calls: responses[0]!.tool_calls
      },
      { role: "tool", content: expect.stringContaining('"path":"one.txt"'), tool_call_id: "create" },
      {
        role: "assistant",
        content: "checking the file",
        reasoning_content: "plan verification",
        tool_calls: responses[1]!.tool_calls
      },
      { role: "tool", content: expect.stringContaining('"totalLines":1'), tool_call_id: "read" }
    ]);
    expect((histories[2]![2] as { tool_calls: Array<{ raw_arguments: string }> }).tool_calls[0]?.raw_arguments)
      .toBe(rawCreate);
    expect((histories[2]![4] as { tool_calls: Array<{ raw_arguments: string }> }).tool_calls[0]?.raw_arguments)
      .toBe(rawRead);
  });

  it("closes all tool replies before one ordered multimodal message and preserves its pixels", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-agent-images-"));
    roots.push(root);
    const template = getTemplate("vanilla");
    const png = await sharp({
      create: { width: 8, height: 4, channels: 4, background: "#2468ac" }
    }).png().toBuffer();
    const jpeg = await sharp({
      create: { width: 3, height: 6, channels: 3, background: "#97531f" }
    }).jpeg().toBuffer();
    await fs.writeFile(path.join(root, "first.png"), png);
    await fs.writeFile(path.join(root, "second.jpg"), jpeg);
    const workspace = new Workspace(root);
    const expectedPng = (await workspace.readFile("first.png")).image!;
    const expectedJpeg = (await workspace.readFile("second.jpg")).image!;
    const requests: Array<Record<string, unknown>> = [];
    const responses = [
      {
        choices: [{
          index: 0,
          delta: {
            content: "inspect both images",
            tool_calls: [
              {
                index: 0, id: "image-a",
                function: { name: "read_file", arguments: '{"path":"first.png"}' }
              },
              {
                index: 1, id: "image-b",
                function: { name: "read_file", arguments: '{"path":"second.jpg"}' }
              }
            ]
          },
          finish_reason: "tool_calls"
        }]
      },
      {
        choices: [{
          index: 0,
          delta: {
            content: "replace the first source",
            tool_calls: [{
              index: 0, id: "replace-a",
              function: { name: "create_file", arguments: '{"path":"first.png","content":"replaced"}' }
            }]
          },
          finish_reason: "tool_calls"
        }]
      },
      { choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] }
    ];
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (requests.length === 3) {
        await expect(fs.readFile(path.join(root, "first.png"), "utf8")).resolves.toBe("replaced");
      }
      return new Response(`data: ${JSON.stringify(responses[requests.length - 1])}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" }
      });
    });
    const model = new DirectModelClient({
      model_key: "model",
      model_id: "provider-model",
      endpoint: "https://provider.example/v1",
      credential: "fixture-credential",
      timeout_ms: 1_000,
      reasoning_effort: "provider_default",
      supports_image_input: true
    }, 1, fetchImpl);
    const dispatcher = new ToolDispatcher(root, template, runtime, new AbortController().signal);

    await expect(runAgent({
      query: "build", prd: "requirements", template, max_tool_steps: 4,
      supports_image_input: true,
      model, dispatcher, signal: new AbortController().signal
    })).resolves.toEqual({ tool_steps_used: 3, completion_count: 3 });

    const requestMessages = requests.map((request) => request.messages as Array<Record<string, unknown>>);
    expect(requestMessages.map((messages) => messages.length)).toEqual([2, 6, 8]);
    expect(requestMessages[1]!.slice(2, 6).map((message) => message.role))
      .toEqual(["assistant", "tool", "tool", "user"]);
    const visualMessage = requestMessages[1]![5] as unknown as {
      role: "user"; content: readonly ModelUserContentPart[];
    };
    expect(visualMessage.content).toHaveLength(4);
    expect(visualMessage.content[0]).toEqual({
      type: "text", text: "Tool image attachment: tool_call_id=image-a; path=first.png"
    });
    expect(visualMessage.content[2]).toEqual({
      type: "text", text: "Tool image attachment: tool_call_id=image-b; path=second.jpg"
    });
    const firstUrl = (visualMessage.content[1] as Extract<ModelUserContentPart, { type: "image_url" }>).image_url;
    const secondUrl = (visualMessage.content[3] as Extract<ModelUserContentPart, { type: "image_url" }>).image_url;
    expect(firstUrl.detail).toBe("high");
    expect(secondUrl.detail).toBe("high");
    expect(Buffer.from(firstUrl.url.split(",")[1]!, "base64")).toEqual(expectedPng.data);
    expect(Buffer.from(secondUrl.url.split(",")[1]!, "base64")).toEqual(expectedJpeg.data);
    expect(firstUrl.url).toMatch(/^data:image\/png;base64,/);
    expect(secondUrl.url).toMatch(/^data:image\/jpeg;base64,/);
    expect(requestMessages[2]![5]).toEqual(requestMessages[1]![5]);
    expect(requestMessages[1]![3]!.content).not.toMatch(/base64|data:image/);
    expect(requestMessages[1]![4]!.content).not.toMatch(/base64|data:image/);
  });

  it("keeps image reads reference-only when the model capability is disabled", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-agent-image-disabled-"));
    roots.push(root);
    await fs.writeFile(
      path.join(root, "image.png"),
      await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer()
    );
    const template = getTemplate("vanilla");
    const histories: Array<readonly ModelMessage[]> = [];
    const complete = vi.fn(async (messages: readonly ModelMessage[]): Promise<ModelResponse> => {
      histories.push(structuredClone(messages));
      return histories.length === 1
        ? {
            content: "inspect", finish_reason: "tool_calls",
            tool_calls: [{
              id: "image", name: "read_file", args: { path: "image.png" },
              raw_arguments: '{"path":"image.png"}'
            }]
          }
        : { content: "done", finish_reason: "stop", tool_calls: [] };
    });
    const dispatcher = new ToolDispatcher(root, template, runtime, new AbortController().signal);

    await expect(runAgent({
      query: "build", prd: "", template, max_tool_steps: 2,
      supports_image_input: false,
      model: { complete }, dispatcher, signal: new AbortController().signal
    })).resolves.toEqual({ tool_steps_used: 1, completion_count: 2 });
    expect(histories.map((messages) => messages.length)).toEqual([2, 4]);
    expect(histories[1]!.at(-1)).toMatchObject({
      role: "tool", tool_call_id: "image", content: expect.stringContaining('"path":"image.png"')
    });
    expect(histories[1]!.some((message) => Array.isArray(message.content))).toBe(false);
  });

  it("does not encode or send an image that consumes the final tool step", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-agent-image-budget-"));
    roots.push(root);
    const template = getTemplate("vanilla");
    const dispatcher = new ToolDispatcher(root, template, runtime, new AbortController().signal);
    const data = Buffer.from("must not be encoded");
    const encode = vi.spyOn(data, "toString");
    vi.spyOn(dispatcher, "execute").mockResolvedValue({
      content: '{"ok":true,"result":{"path":"image.png","metadata":{}}}',
      image: { path: "image.png", media_type: "image/png", data }
    });
    const complete = vi.fn().mockResolvedValue({
      content: "inspect", finish_reason: "tool_calls",
      tool_calls: [{
        id: "image", name: "read_file", args: { path: "image.png" },
        raw_arguments: '{"path":"image.png"}'
      }]
    });

    await expect(runAgent({
      query: "build", prd: "", template, max_tool_steps: 1,
      supports_image_input: true,
      model: { complete }, dispatcher, signal: new AbortController().signal
    })).resolves.toEqual({ tool_steps_used: 1, completion_count: 1 });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(encode).not.toHaveBeenCalled();
  });

  it("records a structured tool error as one step and lets the model recover", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-agent-tool-error-"));
    roots.push(root);
    const template = getTemplate("vanilla");
    const complete = vi.fn()
      .mockResolvedValueOnce({
        content: "", finish_reason: "tool_calls",
        tool_calls: [{ id: "missing", name: "read_file", args: { path: "missing.txt" }, raw_arguments: '{"path":"missing.txt"}' }]
      })
      .mockImplementationOnce(async (messages: readonly ModelMessage[]) => {
        expect(messages.at(-1)).toMatchObject({
          role: "tool", tool_call_id: "missing", content: expect.stringContaining('"ok":false')
        });
        expect(messages.at(-1)?.content).toContain("no such file or directory");
        return { content: "recovered", finish_reason: "stop", tool_calls: [] };
      });
    const dispatcher = new ToolDispatcher(root, template, runtime, new AbortController().signal);

    await expect(runAgent({
      query: "build", prd: "", template, max_tool_steps: 2,
      supports_image_input: false,
      model: { complete }, dispatcher, signal: new AbortController().signal
    })).resolves.toEqual({ tool_steps_used: 1, completion_count: 2 });
  });

  it("counts missing external credentials as recoverable tool steps", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-agent-external-error-"));
    roots.push(root);
    const template = getTemplate("vanilla");
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const complete = vi.fn()
      .mockResolvedValueOnce({
        content: "", finish_reason: "tool_calls",
        tool_calls: [
          {
            id: "search", name: "web_search", args: { query: "docs", depth: "1" },
            raw_arguments: '{"query":"docs","depth":"1"}'
          },
          {
            id: "image", name: "generate_image", args: { file_path: "hero.png", prompt: "art" },
            raw_arguments: '{"file_path":"hero.png","prompt":"art"}'
          }
        ]
      })
      .mockImplementationOnce(async (messages: readonly ModelMessage[]) => {
        expect(messages.at(-2)).toMatchObject({
          role: "tool", tool_call_id: "search",
          content: expect.stringContaining('"error":"TAVILY_API_KEY is required for this tool."')
        });
        expect(messages.at(-1)).toMatchObject({
          role: "tool", tool_call_id: "image",
          content: expect.stringContaining('"error":"CODE_ARENA_BENCH_IMAGE_API_KEY is required for this tool."')
        });
        return { content: "recovered", finish_reason: "stop", tool_calls: [] };
      });
    const dispatcher = new ToolDispatcher(
      root,
      template,
      runtime,
      new AbortController().signal,
      {
        TAVILY_BASE_URL: "https://search.example",
        CODE_ARENA_BENCH_IMAGE_BASE_URL: "https://images.example/v1"
      }
    );

    await expect(runAgent({
      query: "build", prd: "", template, max_tool_steps: 3,
      supports_image_input: false,
      model: { complete }, dispatcher, signal: new AbortController().signal
    })).resolves.toEqual({ tool_steps_used: 2, completion_count: 2 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats content_filter as a non-retryable failure instead of voluntary completion", async () => {
    const root = await fs.mkdtemp(path.join("/var/tmp", "code-arena-agent-filtered-"));
    roots.push(root);
    const template = getTemplate("vanilla");
    const complete = vi.fn().mockRejectedValue(new Error("Provider response was blocked by content filtering."));
    const filteredRuntime: ToolRuntime = {
      installPackages: vi.fn(), validate: vi.fn(), buildAndStart: vi.fn(), bash: vi.fn()
    };
    const dispatcher = new ToolDispatcher(root, template, filteredRuntime, new AbortController().signal);

    await expect(runAgent({
      query: "build", prd: "", template, max_tool_steps: 3,
      supports_image_input: false,
      model: { complete }, dispatcher, signal: new AbortController().signal
    })).rejects.toThrow("content filtering");
    expect(complete).toHaveBeenCalledTimes(1);
    expect(filteredRuntime.installPackages).not.toHaveBeenCalled();
    expect(filteredRuntime.validate).not.toHaveBeenCalled();
    expect(filteredRuntime.buildAndStart).not.toHaveBeenCalled();
    expect(filteredRuntime.bash).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual([]);
  });

});
