import { describe, expect, it } from "vitest";
import { boundedRedactedText } from "../src/rollout/security/redaction.js";

describe("log redaction", () => {
  it("removes a database URL and its decoded password", () => {
    const databaseUrl = "postgresql://app:p%40ssword@127.0.0.1:5432/bench";
    const output = boundedRedactedText(
      `connected with ${databaseUrl}\npassword=p@ssword`,
      { DATABASE_URL: databaseUrl, DATABASE_PASSWORD: "p@ssword" }
    );

    expect(output).not.toContain(databaseUrl);
    expect(output).not.toContain("p@ssword");
    expect(output).toContain("[REDACTED]");
  });

  it("derives URL passwords from the environment map", () => {
    const databaseUrl = "postgresql://app:long%40database%23password@127.0.0.1:5432/bench";
    const output = boundedRedactedText("long@database#password", { DATABASE_URL: databaseUrl });
    expect(output).toBe("[REDACTED]");
  });

  it("redacts a complete credential that contains the redaction marker", () => {
    const credential = "abc[REDACTED]xyz";
    expect(boundedRedactedText(
      `provider returned ${credential}`,
      { MODEL_CREDENTIAL: credential }
    )).toBe("provider returned [REDACTED]");
  });
});
