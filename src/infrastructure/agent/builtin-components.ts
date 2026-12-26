import { validCompatibility } from "../../domain/catalog/autoskills.js";
import catalog from "./components.json" with { type: "json" };
import { trustFor } from "../../domain/catalog/trust.js";
import { packageManagers } from "../../domain/project/package-managers.js";
import type { ComponentDefinition, ComponentId, StackCategory } from "../../domain/index.js";
import type { AgentRuleComponentDefinition, AgentRuleDefinition } from "./agents-rules-adapter.js";
const builtinSource = { kind: "builtin" as const, origin: "auto-ai-setup" };
const stack = (category: StackCategory, ...ids: string[]) => ({ op: "stack" as const, category, oneOf: ids });
const ruleComponent = (
  id: string,
  name: string,
  description: string,
  compatibility: ComponentDefinition["compatibility"],
  priority: number,
  rule: AgentRuleDefinition,
): AgentRuleComponentDefinition => ({
  id: id as ComponentId,
  type: "agent-rule",
  name,
  description,
  compatibility,
  source: builtinSource,
  priority,
  rule,
});

/**
 * A package-manager rule is one component per manager instead of a single generic rule: the
 * `package-manager` stack category is exclusive, so at most one variant is ever compatible and the
 * emitted text can name the real command without guessing.
 */
const packageManagerRule = (
  managerId: string,
  displayName: string,
  installCommand: string,
  runCommand: string,
  priority: number,
): AgentRuleComponentDefinition =>
  ruleComponent(
    `rule.package-manager.${managerId}`,
    `Gestor de paquetes: ${displayName}`,
    `Fija ${displayName} como único gestor de paquetes para que el agente no mezcle lockfiles ni comandos de otro gestor.`,
    stack("package-manager", managerId),
    priority,
    {
      id: `package-manager-${managerId}`,
      content: [
        `## Gestor de paquetes`,
        "",
        `Este proyecto usa **${displayName}**. Detectado por su manifiesto o lockfile.`,
        "",
        `- Instala dependencias con \`${installCommand}\`.`,
        `- Ejecuta scripts con \`${runCommand} <script>\`.`,
        `- No uses otro gestor de paquetes ni generes lockfiles adicionales.`,
        `- No edites el lockfile a mano; deja que ${displayName} lo actualice.`,
      ].join("\n"),
    },
  );

// Only pinned, reviewed JSON definitions may reach the adapters.
function admitted(value: { id: string }): value is ComponentDefinition {
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.name !== "string" ||
    !entry.name.trim() ||
    typeof entry.description !== "string" ||
    !validCompatibility(entry.compatibility)
  )
    return false;
  const payload = new Map([
    ["agent-rule", "rule"],
    ["agent-command", "command"],
    ["agent-hook", "hook"],
    ["mcp-server", "mcp"],
  ]).get(String(entry.type));
  if (!payload || !entry[payload] || typeof entry[payload] !== "object") return false;
  const trust = trustFor(value.id, value);
  return trust === "verified" || trust === "restricted";
}
const definitions: readonly { id: string }[] = [
  ...catalog,
  ...packageManagers.map((m) => packageManagerRule(m.id, m.label, m.install.join(" "), m.run.join(" "), m.priority)),
];
export const builtinAgentComponents: readonly ComponentDefinition[] = definitions.filter(admitted);
export const createBuiltinAgentComponents = (): readonly ComponentDefinition[] => structuredClone(builtinAgentComponents);
