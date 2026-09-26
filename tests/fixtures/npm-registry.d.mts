import type { WorkspaceBuilder } from "../../src/worker/build.js";

export interface RegistryFixture {
  root: string;
  workspace: string;
  registry: string;
  requests: string[];
  close(): Promise<void>;
}
export function createRegistryFixture(): Promise<RegistryFixture>;
export function verifyRegistry(
  builder: Pick<WorkspaceBuilder, "prepareDependencies" | "installPackages" | "bash">,
  fixture: RegistryFixture
): Promise<{ status: string; node: string; npm: string }>;
