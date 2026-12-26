import type { ComponentDefinition } from "../../domain/index.js";
import { commandComponents } from "./builtin-components/commands.js";
import { hookComponents } from "./builtin-components/hooks.js";
import { mcpComponents } from "./builtin-components/mcp.js";
import { ruleComponents } from "./builtin-components/rules.js";

/**
 * Components owned by auto-ai-setup rather than discovered from autoskills.
 * They only produce local configuration; no MCP process, hook command, or recommended CLI is executed.
 */
export const builtinAgentComponents: readonly ComponentDefinition[] = [
  ...mcpComponents,
  ...ruleComponents,
  ...commandComponents,
  ...hookComponents,
];

export const createBuiltinAgentComponents = (): readonly ComponentDefinition[] => [...builtinAgentComponents];
