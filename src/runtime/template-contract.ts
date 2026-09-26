import type { TemplateId } from "../contracts.js";

export interface TemplateRuntimeContract {
  working_directory: string;
  argv: readonly [string, ...string[]];
  sqlite: boolean;
}

const CONTRACTS: Record<TemplateId, TemplateRuntimeContract> = {
  vanilla: {
    working_directory: "app",
    argv: ["node", ".code-arena/serve-static.mjs"],
    sqlite: false
  },
  "react-vite-tailwind": {
    working_directory: "app",
    argv: ["node", ".code-arena/serve-static.mjs"],
    sqlite: false
  },
  "nextjs-sqlite": {
    working_directory: "app",
    argv: ["node", ".code-arena/serve-next.cjs"],
    sqlite: true
  }
};

export function templateRuntimeContract(templateId: TemplateId): TemplateRuntimeContract {
  return CONTRACTS[templateId];
}
