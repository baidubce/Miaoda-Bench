import { expect, it } from "vitest";
import { judgeConfigSchema, judgeMetadataSchema } from "../src/contracts.js";
import { resolveJudgeEffort } from "../src/judge/reasoning.js";

it.each(["Web", "Tool", "H5", "Game", "Mobile App", "Mini Program"] as const)("resolves automatic effort for %s", app_type => {
  const metadata = judgeMetadataSchema.parse({app_type,has_db:false});
  expect(resolveJudgeEffort("auto", "usability.test", metadata)).toBe(app_type === "Game" ? "xhigh" : "high");
  expect(resolveJudgeEffort("auto", "aesthetic.test", metadata)).toBe("high");
  expect(resolveJudgeEffort("low", "usability.test", metadata)).toBe("low");
});

it("defaults to automatic effort and detailed summary without choosing a model", () => {
  const config = judgeConfigSchema.parse({model_id:"runtime-model",endpoint:"https://provider.example/v1"});
  expect(config).toMatchObject({model_id:"runtime-model",reasoning_effort:"auto",reasoning_summary:"detailed"});
  expect(resolveJudgeEffort(config.reasoning_effort,"usability.test")).toBe("high");
  expect(judgeConfigSchema.parse({...config,reasoning_summary:"none"}).reasoning_summary).toBe("none");
  expect(judgeConfigSchema.safeParse({...config,reasoning_summary:"invalid"}).success).toBe(false);
});
