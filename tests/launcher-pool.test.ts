import { describe, expect, it } from "vitest";
import { PoolInterruptedError, runPool } from "../src/launcher/pool.js";

describe("launcher pool interruption", () => {
  it("does not claim another case after the active operation is interrupted", async () => {
    const controller = new AbortController();
    const started: number[] = [];
    const results = await runPool([0, 1, 2], 1, async (value) => {
      started.push(value);
      controller.abort(new Error("test interruption"));
      return value;
    }, controller.signal);

    expect(started).toEqual([0]);
    expect(results[0]).toEqual({ status: "fulfilled", value: 0 });
    expect(results[1]).toMatchObject({ status: "rejected", reason: expect.any(PoolInterruptedError) });
    expect(results[2]).toMatchObject({ status: "rejected", reason: expect.any(PoolInterruptedError) });
  });
});
