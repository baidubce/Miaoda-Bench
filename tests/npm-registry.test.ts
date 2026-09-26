import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceBuilder } from "../src/worker/build.js";
import { createRegistryFixture, verifyRegistry } from "./fixtures/npm-registry.mjs";

afterEach(() => vi.unstubAllEnvs());

it("uses the configured registry for locked dependencies, package tools, and Bash", async () => {
  const fixture = await createRegistryFixture();
  vi.stubEnv("CODE_ARENA_NPM_REGISTRY", fixture.registry);
  const builder = new WorkspaceBuilder(
    "react-vite-tailwind", fixture.workspace, path.join(fixture.root, "state"), new AbortController().signal, 30_000
  );
  try {
    expect(await verifyRegistry(builder, fixture)).toMatchObject({ status: "npm-registry-ok" });
    expect(new URL((await builder.bash("npm config get registry", undefined, 10_000)).stdout.trim()).href)
      .toBe(new URL(fixture.registry).href);
    expect(new URL((await builder.bash("npm config get registry --registry=https://registry.npmjs.org", undefined, 10_000)).stdout.trim()).href)
      .toBe("https://registry.npmjs.org/");
  } finally {
    await fixture.close();
  }
});
