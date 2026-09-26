import { pathKeySchema } from "../contracts.js";

export type IdentityKind = "case_id" | "model_key" | "judge_key";

export function assertPathSafeIdentity(value: string, kind: IdentityKind): string {
  if (!pathKeySchema.safeParse(value).success) {
    throw new Error(`${kind} must match [A-Za-z0-9._-]+ and must not be a dot path.`);
  }
  return value;
}
