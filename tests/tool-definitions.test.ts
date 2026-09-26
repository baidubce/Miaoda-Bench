import { describe, expect, it } from "vitest";
import type { ToolName } from "../src/contracts.js";
import { toolDefinitions, validateToolArgs } from "../src/rollout/tools/definitions.js";

const toolProperties: Record<ToolName, readonly string[]> = {
  read_file: ["path", "offset", "limit"],
  create_file: ["path", "content"],
  edit_file: ["path", "context", "replacement"],
  delete_file: ["path"],
  list_files: ["path"],
  grep_files: ["pattern", "path", "glob", "context", "ignore_case"],
  glob_files: ["pattern", "path"],
  install_npm_packages: ["packages"],
  build_project: [],
  bash: ["command", "workdir", "description", "timeout_ms"],
  build_and_start: ["description"],
  web_search: ["query", "depth"],
  web_fetch: ["url"],
  fetch_media: ["query", "count"],
  generate_image: ["file_path", "prompt"]
};

const requiredProperties: Record<ToolName, readonly string[]> = {
  read_file: ["path"],
  create_file: ["path", "content"],
  edit_file: ["path", "context", "replacement"],
  delete_file: ["path"],
  list_files: [],
  grep_files: ["pattern"],
  glob_files: ["pattern"],
  install_npm_packages: ["packages"],
  build_project: [],
  bash: ["command"],
  build_and_start: [],
  web_search: ["query", "depth"],
  web_fetch: ["url"],
  fetch_media: ["query"],
  generate_image: ["file_path", "prompt"]
};

const propertyDescriptionPatterns: Record<ToolName, Record<string, readonly RegExp[]>> = {
  read_file: {
    path: [/project-relative POSIX/i, /4,096 JavaScript UTF-16 code units/, /protected workspace location/i],
    offset: [/one-based/i, /Defaults to 1/, /ignored for image reads/],
    limit: [/1 to 10,000/, /Defaults to 2,000/, /ignored for image reads/]
  },
  create_file: {
    path: [/project-relative POSIX/i, /4,096 JavaScript UTF-16 code units/, /protected workspace location/i],
    content: [/UTF-8/, /2,000,000 JavaScript UTF-16 code units/]
  },
  edit_file: {
    path: [/project-relative POSIX/i, /4,096 JavaScript UTF-16 code units/, /protected workspace location/i],
    context: [/exact non-empty text/i, /1,000,000 JavaScript UTF-16 code units/, /exactly once/],
    replacement: [/1,000,000 JavaScript UTF-16 code units/, /empty string/]
  },
  delete_file: {
    path: [/project-relative POSIX/i, /4,096 JavaScript UTF-16 code units/, /protected workspace location/i]
  },
  list_files: {
    path: [/optional project-relative POSIX directory/i, /4,096 JavaScript UTF-16 code units/, /workspace root/, /protected workspace location/i]
  },
  grep_files: {
    pattern: [/safe JavaScript regular expression/i, /1,000 JavaScript UTF-16 code units/],
    path: [/optional project-relative POSIX directory/i, /4,096 JavaScript UTF-16 code units/, /workspace root/, /protected workspace location/i],
    glob: [
      /optional glob/i, /1,000 JavaScript UTF-16 code units/, /without \/.*basenames at any depth/,
      /with \/.*complete project-relative paths/, /first 100 glob matches.*Unicode code-point order.*truncated/
    ],
    context: [/before and after/, /0 to 20/, /Defaults to 0/],
    ignore_case: [/ignores letter case/, /Defaults to false/]
  },
  glob_files: {
    pattern: [
      /non-empty glob pattern/i, /1,000 JavaScript UTF-16 code units/,
      /without \/.*basenames at any depth/, /with \/.*complete project-relative paths/
    ],
    path: [/optional project-relative POSIX directory/i, /4,096 JavaScript UTF-16 code units/, /workspace root/, /protected workspace location/i]
  },
  install_npm_packages: {
    packages: [/one to 20/i, /application dependencies|package names/i, /200 JavaScript UTF-16 code units/, /URLs/, /git specifications/, /command-line options/]
  },
  build_project: {},
  bash: {
    command: [/non-empty command text/i, /\/bin\/bash -lc/, /20,000 JavaScript UTF-16 code units/],
    workdir: [/optional project-relative POSIX working directory/i, /4,096 JavaScript UTF-16 code units/, /workspace root/, /protected workspace location/i],
    description: [/optional explanation/i, /500 JavaScript UTF-16 code units/, /does not change execution/],
    timeout_ms: [/milliseconds/, /1,000 to 300,000/, /Defaults to 120,000/, /case deadline/]
  },
  build_and_start: {
    description: [/optional explanation/i, /500 JavaScript UTF-16 code units/, /does not change execution/]
  },
  web_search: {
    query: [/non-empty after trimming/, /2,000 JavaScript UTF-16 code units/],
    depth: [/1 requests 3 basic/, /2 requests 5 basic/, /3 requests 8 advanced/]
  },
  web_fetch: {
    url: [/HTTP\(S\)/, /8,000 JavaScript UTF-16 code units/, /username or password/]
  },
  fetch_media: {
    query: [/non-empty after trimming/, /2,000 JavaScript UTF-16 code units/],
    count: [/image candidates/, /1 to 10/, /Defaults to 6/]
  },
  generate_image: {
    file_path: [
      /Web-root-relative POSIX/, /4,096 JavaScript UTF-16 code units/, /Vanilla/, /React and Next\.js/,
      /public\//, /backslashes/i, /empty.*\. or \.\..*segments/, /query strings/, /fragments/, /percent signs/,
      /URI schemes/, /final extension.*returned image format/, /path and web_path/, /protected workspace location/i
    ],
    prompt: [/non-empty image generation prompt/i, /8,000 JavaScript UTF-16 code units/]
  }
};

const propertySchemaExpectations: Record<ToolName, Record<string, Record<string, unknown>>> = {
  read_file: {
    path: { type: "string", minLength: 1, maxLength: 4_096 },
    offset: { type: "integer", minimum: 1 },
    limit: { type: "integer", minimum: 1, maximum: 10_000 }
  },
  create_file: {
    path: { type: "string", minLength: 1, maxLength: 4_096 },
    content: { type: "string", maxLength: 2_000_000 }
  },
  edit_file: {
    path: { type: "string", minLength: 1, maxLength: 4_096 },
    context: { type: "string", minLength: 1, maxLength: 1_000_000 },
    replacement: { type: "string", maxLength: 1_000_000 }
  },
  delete_file: { path: { type: "string", minLength: 1, maxLength: 4_096 } },
  list_files: { path: { type: "string", maxLength: 4_096 } },
  grep_files: {
    pattern: { type: "string", minLength: 1, maxLength: 1_000 },
    path: { type: "string", maxLength: 4_096 },
    glob: { type: "string", maxLength: 1_000 },
    context: { type: "integer", minimum: 0, maximum: 20 },
    ignore_case: { type: "boolean" }
  },
  glob_files: {
    pattern: { type: "string", minLength: 1, maxLength: 1_000 },
    path: { type: "string", maxLength: 4_096 }
  },
  install_npm_packages: {
    packages: {
      type: "array", minItems: 1, maxItems: 20,
      items: { type: "string", minLength: 1, maxLength: 200 }
    }
  },
  build_project: {},
  bash: {
    command: { type: "string", minLength: 1, maxLength: 20_000 },
    workdir: { type: "string", maxLength: 4_096 },
    description: { type: "string", maxLength: 500 },
    timeout_ms: { type: "integer", minimum: 1_000, maximum: 300_000 }
  },
  build_and_start: { description: { type: "string", maxLength: 500 } },
  web_search: {
    query: { type: "string", minLength: 1, maxLength: 2_000 },
    depth: { type: "string", enum: ["1", "2", "3"] }
  },
  web_fetch: {
    url: { type: "string", maxLength: 8_000, format: "uri" }
  },
  fetch_media: {
    query: { type: "string", minLength: 1, maxLength: 2_000 },
    count: { type: "integer", minimum: 1, maximum: 10, default: 6 }
  },
  generate_image: {
    file_path: { type: "string", minLength: 1, maxLength: 4_096 },
    prompt: { type: "string", minLength: 1, maxLength: 8_000 }
  }
};

describe("rollout tool definitions", () => {
  it("publishes a strict, described parameter table for every tool", () => {
    const names = Object.keys(toolProperties) as ToolName[];
    const definitions = toolDefinitions(names);

    expect(definitions.map((definition) => definition.name)).toEqual(names);
    for (const definition of definitions) {
      const parameters = definition.parameters as {
        additionalProperties?: boolean;
        properties?: Record<string, { description?: unknown }>;
        required?: string[];
      };
      const expected = toolProperties[definition.name as ToolName];
      const descriptionPatterns = propertyDescriptionPatterns[definition.name as ToolName];
      const schemaExpectations = propertySchemaExpectations[definition.name as ToolName];
      expect(definition.description, definition.name).toEqual(expect.any(String));
      expect(Object.keys(parameters.properties ?? {}).sort(), definition.name).toEqual([...expected].sort());
      expect(Object.keys(descriptionPatterns).sort(), definition.name).toEqual([...expected].sort());
      expect(Object.keys(schemaExpectations).sort(), definition.name).toEqual([...expected].sort());
      expect([...(parameters.required ?? [])].sort(), definition.name)
        .toEqual([...requiredProperties[definition.name as ToolName]].sort());
      expect(parameters.additionalProperties, definition.name).toBe(false);
      for (const [property, schema] of Object.entries(parameters.properties ?? {})) {
        expect(schema, `${definition.name}.${property}`).toMatchObject(schemaExpectations[property]!);
        expect(schema.description, `${definition.name}.${property}`).toEqual(expect.any(String));
        for (const pattern of descriptionPatterns[property]!) {
          expect(schema.description, `${definition.name}.${property}: ${pattern}`).toMatch(pattern);
        }
      }
    }
  });

  it("publishes top-level quota and recoverable-failure semantics", () => {
    const definitions = Object.fromEntries(toolDefinitions([
      "install_npm_packages", "web_search", "web_fetch", "fetch_media", "generate_image"
    ]).map((definition) => [definition.name, definition]));
    expect(definitions.generate_image!.description).toMatch(/no separate image quota/);
    expect(definitions.install_npm_packages!.description)
      .toMatch(/failed install.*package\.json.*package-lock\.json.*node_modules.*rollback is not guaranteed/i);
    for (const name of ["web_search", "web_fetch", "fetch_media", "generate_image"] as const) {
      expect(definitions[name]!.description).toMatch(/recoverable error when called/);
    }
  });

  it("lists every protected project path in each path argument", () => {
    const definitions = Object.fromEntries(toolDefinitions(Object.keys(toolProperties) as ToolName[])
      .map((definition) => [definition.name, definition]));
    const protectedPathFields = [
      ["read_file", "path"], ["create_file", "path"], ["edit_file", "path"], ["delete_file", "path"],
      ["list_files", "path"], ["grep_files", "path"], ["glob_files", "path"], ["bash", "workdir"],
      ["generate_image", "file_path"]
    ] as const;
    const protectedSegments = [
      "node_modules", "dist", "build", ".next", ".git", ".turbo", ".code-arena-runtime", ".env-prefixed"
    ];

    for (const [tool, field] of protectedPathFields) {
      const properties = definitions[tool]!.parameters.properties as Record<string, { description: string }>;
      for (const segment of protectedSegments) {
        expect(properties[field]!.description, `${tool}.${field}: ${segment}`).toContain(segment);
      }
    }
  });

  it("rejects removed, unknown, and out-of-range arguments", () => {
    expect(validateToolArgs("build_project", {})).toEqual({});
    expect(() => validateToolArgs("build_project", { reason: "please build" })).toThrow();
    expect(validateToolArgs("bash", { command: "true", description: "verify the build" }))
      .toEqual({ command: "true", description: "verify the build" });
    expect(() => validateToolArgs("bash", { command: "true", timeout_ms: 999 })).toThrow();
    expect(() => validateToolArgs("grep_files", { pattern: "x", context: 21 })).toThrow();
    expect(() => validateToolArgs("web_search", { query: "docs" })).toThrow();
    expect(() => validateToolArgs("web_search", { query: "docs", depth: 1 })).toThrow();
    expect(() => validateToolArgs("web_search", { query: "docs", depth: "4" })).toThrow();
    expect(() => validateToolArgs("web_fetch", { url: "ftp://example.com/file" })).toThrow();
    expect(() => validateToolArgs("web_fetch", { url: "https://user:pass@example.com/file" })).toThrow();
    expect(() => validateToolArgs("web_fetch", { url: `${" ".repeat(8_000)}https://example.com` })).toThrow();
    expect(validateToolArgs("web_fetch", { url: "http://127.0.0.1/private?x=1#part" }))
      .toEqual({ url: "http://127.0.0.1/private?x=1#part" });
  });

  it("enforces string limits in JavaScript UTF-16 code units", () => {
    const promptAtLimit = "\u{1f642}".repeat(4_000);
    expect(validateToolArgs("generate_image", { file_path: "image.png", prompt: promptAtLimit }))
      .toEqual({ file_path: "image.png", prompt: promptAtLimit });
    expect(() => validateToolArgs("generate_image", {
      file_path: "image.png",
      prompt: `${promptAtLimit}x`
    })).toThrow();
  });

  it("describes text pagination without claiming that truncated line tails are resumable", () => {
    const description = toolDefinitions(["read_file"])[0]!.description;
    expect(description).toMatch(/nextOffset is present/);
    expect(description).toMatch(/10,000 Unicode code points.*omitted tail cannot be resumed/);
    expect(description).toMatch(/100,000 Unicode code points/);
  });
});
