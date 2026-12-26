import type { StackCategory } from "../../../domain/index.js";

export const builtinSource = { kind: "builtin" as const, origin: "auto-ai-setup" };
export const always = { op: "always" as const };
export const stack = (category: StackCategory, ...ids: string[]) => ({ op: "stack" as const, category, oneOf: ids });
export const anyOf = (...clauses: ReturnType<typeof stack>[]) => ({ op: "any" as const, clauses });
