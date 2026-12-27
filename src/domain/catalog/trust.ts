import { createHash } from "node:crypto";
import { agentSupports } from "../agent/models.js";
import type { ComponentDefinition, CompatibilityDecision } from "../planning/models.js";
import { evidenceReference } from "../project/stack.js";
import type { CompatibilityInput } from "./models.js";
import manifest from "./trust.json" with { type: "json" };

export type Trust = "verified" | "restricted" | "pending" | "blocked";
export interface Assessment {
  readonly trust: Trust;
  readonly score: number;
  readonly reason: string;
}
interface Policy {
  readonly schemaVersion: number;
  readonly revoked: readonly string[];
  readonly entries: Readonly<Record<string, { readonly status: string; readonly sha256: string }>>;
}

// Pins cover the complete payload, including commands, prompts, permissions and compatibility.
export function trustFor(id: string, payload: object, policy: Policy = manifest): Trust {
  if (policy.schemaVersion !== 1 || !Array.isArray(policy.revoked) || policy.revoked.includes(id)) return "blocked";
  const entry = policy.entries?.[id];
  if (!entry) return "pending";
  if (entry.status !== "verified" && entry.status !== "restricted") return "blocked";
  const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return digest === entry.sha256 ? entry.status : "blocked";
}

export function assessRelevance(
  definition: ComponentDefinition,
  compatibility: CompatibilityDecision,
  input: CompatibilityInput,
): Assessment {
  const trust = trustFor(definition.id, definition);
  if (trust !== "verified")
    return {
      trust,
      score: 0,
      reason:
        trust === "restricted"
          ? "Solo selección manual. Revisa permisos, red y ejecución antes de aprobar."
          : "Sin autorización de catálogo",
    };
  if (!compatibility.compatible) return { trust, score: 0, reason: "Faltan requisitos" };
  if (input.agents && !input.agents.some((agent) => agentSupports(agent, definition.type)))
    return { trust, score: 0, reason: "Agente incompatible" };
  if (["rule.project-safety", "rule.agents-md-base"].includes(definition.id))
    return { trust, score: 80, reason: "Regla base del proyecto" };
  const refs = new Set(compatibility.evidenceRefs);
  const matches = input.stack.items.filter((item) => item.evidence.some((e) => refs.has(evidenceReference(e))));
  if (!matches.length) return { trust, score: 0, reason: "Sin necesidad acreditada" };
  const explicit = matches.some((item) => item.confidence === "explicit");
  const score = (explicit ? 80 : 65) + (explicit && refs.size > 1 ? 10 : 0) + (input.agents?.length ? 5 : 0);
  return {
    trust,
    score,
    reason: (explicit ? "Evidencia explícita" : "Evidencia derivada, opcional") + " · " + compatibility.satisfied.join(", "),
  };
}
