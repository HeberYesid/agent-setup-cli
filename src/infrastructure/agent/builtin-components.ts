import catalog from "./components.json" with { type: "json" };
import { trustFor, validCompatibility } from "../../domain/index.js";
import type { ComponentDefinition } from "../../domain/index.js";
import { commandComponents } from "./builtin-components/commands.js";
import { hookComponents } from "./builtin-components/hooks.js";
import { mcpComponents } from "./builtin-components/mcp.js";
import { ruleComponents } from "./builtin-components/rules.js";

/**
 * Components owned by auto-ai-setup rather than discovered from autoskills.
 * They only produce local configuration; no MCP process, hook command, or recommended CLI is executed.
 */
const definitions: readonly { id: string }[] = [...catalog, ...mcpComponents, ...ruleComponents, ...commandComponents, ...hookComponents];

export const builtinAgentComponents = definitions.filter((value): value is ComponentDefinition => {
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.name !== "string" ||
    !entry.name.trim() ||
    typeof entry.description !== "string" ||
    !validCompatibility(entry.compatibility)
  )
    return false;
  const trust = trustFor(value.id, value);
  return trust === "verified" || trust === "restricted";
});
export const createBuiltinAgentComponents = (): readonly ComponentDefinition[] => [...builtinAgentComponents];
