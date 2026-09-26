import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

type Workflow = {
  on: {
    push: { branches: string[]; tags: string[] };
    workflow_dispatch: null;
  };
  jobs: {
    publish: {
      strategy: {
        matrix: {
          include: Array<{ target: string; image: string; title: string }>;
        };
      };
      steps: Array<{
        id?: string;
        uses?: string;
        with?: Record<string, unknown>;
      }>;
    };
  };
};

describe("published image metadata", () => {
  it("assigns the matching OCI title to each published image", async () => {
    const source = await fs.readFile(
      path.join(process.cwd(), ".github", "workflows", "publish-image.yml"),
      "utf8"
    );
    const workflow = parseYaml(source) as Workflow;
    const publish = workflow.jobs.publish;

    expect(workflow.on).toEqual({
      push: { branches: ["main"], tags: ["v*"] },
      workflow_dispatch: null
    });
    expect(publish.strategy.matrix.include).toEqual([
      { target: "bench", image: "code-arena-bench", title: "Code Arena Bench" }
    ]);

    const metadata = publish.steps.find((step) => step.uses?.startsWith("docker/metadata-action@"));
    expect(metadata?.id).toBe("metadata");
    expect(metadata?.with?.images).toBe(
      "${{ env.REGISTRY }}/${{ github.repository_owner }}/${{ matrix.image }}"
    );
    expect(String(metadata?.with?.labels).trimEnd()).toBe(
      "org.opencontainers.image.title=${{ matrix.title }}"
    );
    expect(metadata?.with?.flavor).toBeUndefined();
    const tags = String(metadata?.with?.tags).trimEnd();
    expect(tags).toBe([
      "type=semver,pattern={{version}}",
      "type=semver,pattern={{major}}.{{minor}}",
      "type=sha",
      "type=raw,value=latest,enable={{is_default_branch}}"
    ].join("\n"));
    expect(tags).not.toContain("type=edge");

    const build = publish.steps.find((step) => step.uses?.startsWith("docker/build-push-action@"));
    expect(build?.with).toMatchObject({
      target: "${{ matrix.target }}",
      push: true,
      tags: "${{ steps.metadata.outputs.tags }}",
      labels: "${{ steps.metadata.outputs.labels }}"
    });
  });
});
