import type { CliRecommendation, ConfirmedStack, InitialCli, StackItem } from "../project/models.js";
import { evidenceReference } from "../project/stack.js";
import type { ComponentDefinition, CompatibilityDecision, CompatibilityExpression } from "../planning/models.js";
import type { CompatibilityInput, ComponentGroup, ComponentSelectionView, ComponentView } from "./models.js";

import rules from "./cli-rules.json" with { type: "json" };
import { trustFor, assessRelevance } from "./trust.js";
const COMPONENT_TYPE_ORDER: readonly ComponentDefinition["type"][] = ["skill", "mcp-server", "agent-rule", "agent-command", "agent-hook"];

interface CliRule {
  readonly cli: InitialCli;
  readonly ids: readonly string[];

  readonly explanation: string;
  readonly instructions: readonly string[];
}

const CLI_RULES = rules.filter((rule): rule is (typeof rules)[number] & CliRule => trustFor("cli." + rule.cli, rule) === "verified");
export const INITIAL_CLI_ORDER: readonly InitialCli[] = CLI_RULES.map((rule) => rule.cli);
const isMatchingItem = (item: StackItem, rule: CliRule): boolean =>
  item.category === "tool" &&
  item.confidence === "explicit" &&
  item.evidence.length > 0 &&
  rule.ids.some((id) => item.id === id || item.id === "tool." + id || item.id === "tool." + id + ".config");

const uniqueSorted = (values: readonly string[]): readonly string[] =>
  [...new Set(values)].sort((left, right) => left.localeCompare(right));

/**
 * Purely maps confirmed stack evidence to one recommendation per initial CLI.
 * It has no process, filesystem, network, installation, or environment dependencies.
 */
export const recommendClis = (stack: ConfirmedStack): readonly CliRecommendation[] => {
  if (stack.items.length === 0) return [];
  return CLI_RULES.flatMap((rule): readonly CliRecommendation[] => {
    const matches = stack.items.filter((item) => isMatchingItem(item, rule));
    if (matches.length === 0) return [];
    const technologies = uniqueSorted(matches.map((item) => item.displayName));
    const evidenceRefs = uniqueSorted(matches.flatMap((item) => item.evidence.map(evidenceReference)));
    return [
      {
        cli: rule.cli,
        reason: `Detected ${technologies.join(" and ")} in the confirmed stack.`,
        evidenceRefs,
        technologies,
        explanation: rule.explanation,
        documentedInstructions: rule.instructions,
      },
    ];
  });
};

export const noCliRecommendationsMessage = "No CLI recommendations are available from the confirmed stack.";
export const getCliRecommendations = recommendClis;

/** A plan-safe representation: documentation only, never an executable operation. */
export interface CliRecommendationPlanEntry {
  readonly cli: InitialCli;
  readonly reason: string;
  readonly evidenceRefs: readonly string[];
  readonly instructions: readonly string[];
  readonly action: "document";
  readonly executes: false;
  readonly installs: false;
  readonly probes: false;
}

export const toCliRecommendationPlanEntry = (recommendation: CliRecommendation): CliRecommendationPlanEntry => ({
  cli: recommendation.cli,
  reason: recommendation.reason,
  evidenceRefs: [...recommendation.evidenceRefs],
  instructions: [...(recommendation.documentedInstructions ?? [])],
  action: "document",
  executes: false,
  installs: false,
  probes: false,
});

export interface RecommendationEngine {
  recommendClis(stack: ConfirmedStack): readonly CliRecommendation[];
}

export class PureRecommendationEngine implements RecommendationEngine {
  recommendClis(stack: ConfirmedStack): readonly CliRecommendation[] {
    return recommendClis(stack);
  }
}

export const recommendationEngine = new PureRecommendationEngine();

export const evaluateCompatibility = (expression: CompatibilityExpression, input: CompatibilityInput): CompatibilityDecision => {
  const result = evaluateExpression(expression, input);
  return {
    compatible: result.compatible,
    satisfied: uniqueSorted(result.satisfied),
    unsatisfied: uniqueSorted(result.unsatisfied),
    evidenceRefs: uniqueSorted(result.evidenceRefs),
  };
};

interface ExpressionResult {
  readonly compatible: boolean;
  readonly satisfied: readonly string[];
  readonly unsatisfied: readonly string[];
  readonly evidenceRefs: readonly string[];
}

const expressionLabel = (expression: CompatibilityExpression): string => {
  switch (expression.op) {
    case "always":
      return "always";
    case "stack":
      return `stack:${expression.category} in [${expression.oneOf.join(", ")}]`;
    case "cli":
      return `cli in [${expression.oneOf.join(", ")}]`;
    case "not":
      return `not (${expressionLabel(expression.clause)})`;
    case "noneOf":
      return `none of [${expression.clauses.map(expressionLabel).join(", ")}]`;
    case "all":
      return expression.clauses.map(expressionLabel).join(" and ");
    case "any":
      return expression.clauses.map(expressionLabel).join(" or ");
  }
};

const evaluateExpression = (expression: CompatibilityExpression, input: CompatibilityInput): ExpressionResult => {
  switch (expression.op) {
    case "always":
      return { compatible: true, satisfied: ["always"], unsatisfied: [], evidenceRefs: [] };
    case "stack": {
      const candidates = input.stack.items.filter((item) => item.category === expression.category && expression.oneOf.includes(item.id));
      if (candidates.length > 0) {
        return {
          compatible: true,
          satisfied: candidates.map((item) => `stack:${item.category}=${item.id}`),
          unsatisfied: [],
          evidenceRefs: candidates.flatMap((item) => item.evidence.map(evidenceReference)),
        };
      }
      return {
        compatible: false,
        satisfied: [],
        unsatisfied: [`Requires ${expressionLabel(expression)}`],
        evidenceRefs: [],
      };
    }
    case "cli": {
      const candidates = input.cliRecommendations.filter(
        (recommendation) => !recommendation.pending && expression.oneOf.includes(recommendation.cli),
      );
      if (candidates.length > 0) {
        return {
          compatible: true,
          satisfied: candidates.map((recommendation) => `cli=${recommendation.cli}`),
          unsatisfied: [],
          evidenceRefs: candidates.flatMap((recommendation) => recommendation.evidenceRefs),
        };
      }
      return {
        compatible: false,
        satisfied: [],
        unsatisfied: [`Requires ${expressionLabel(expression)}`],
        evidenceRefs: [],
      };
    }
    case "all": {
      const clauses = expression.clauses.map((clause) => evaluateExpression(clause, input));
      return {
        compatible: clauses.every((clause) => clause.compatible),
        satisfied: clauses.flatMap((clause) => clause.satisfied),
        unsatisfied: clauses.flatMap((clause) => clause.unsatisfied),
        evidenceRefs: clauses.flatMap((clause) => clause.evidenceRefs),
      };
    }
    case "any": {
      const clauses = expression.clauses.map((clause) => evaluateExpression(clause, input));
      const compatible = clauses.some((clause) => clause.compatible);
      return {
        compatible,
        satisfied: clauses.filter((clause) => clause.compatible).flatMap((clause) => clause.satisfied),
        unsatisfied: compatible ? [] : clauses.flatMap((clause) => clause.unsatisfied),
        evidenceRefs: clauses.filter((clause) => clause.compatible).flatMap((clause) => clause.evidenceRefs),
      };
    }
    case "not": {
      const clause = evaluateExpression(expression.clause, input);
      return clause.compatible
        ? { compatible: false, satisfied: [], unsatisfied: [`Requires ${expressionLabel(expression)}`], evidenceRefs: [] }
        : { compatible: true, satisfied: [`not (${expressionLabel(expression.clause)})`], unsatisfied: [], evidenceRefs: [] };
    }
    case "noneOf": {
      const clauses = expression.clauses.map((clause) => evaluateExpression(clause, input));
      const compatible = clauses.every((clause) => !clause.compatible);
      return {
        compatible,
        satisfied: compatible ? [`${expressionLabel(expression)}`] : [],
        unsatisfied: compatible ? [] : [`Requires ${expressionLabel(expression)}`],
        evidenceRefs: compatible ? [] : clauses.filter((clause) => clause.compatible).flatMap((clause) => clause.evidenceRefs),
      };
    }
  }
};

const componentOrigin = (component: ComponentDefinition): string => component.source.origin;
const numericPriority = (component: ComponentDefinition): number =>
  Number.isFinite(component.priority ?? 0) ? (component.priority ?? 0) : 0;
const compareComponents = (left: ComponentDefinition, right: ComponentDefinition): number =>
  COMPONENT_TYPE_ORDER.indexOf(left.type) - COMPONENT_TYPE_ORDER.indexOf(right.type) ||
  numericPriority(right) - numericPriority(left) ||
  left.id.localeCompare(right.id);

const viewFor = (
  definition: ComponentDefinition,
  input: CompatibilityInput,
  incompatibleOverride?: "approved" | "rejected",
): ComponentView => {
  const availableAgents = input.agentAvailability?.get(definition.id);
  const compatibility = evaluateCompatibility(definition.compatibility, input);
  return {
    assessment: assessRelevance(definition, compatibility, input),
    definition,
    ...(availableAgents === undefined ? {} : { availableAgents }),
    compatibility,
    origin: componentOrigin(definition),
    ...(incompatibleOverride === undefined ? {} : { incompatibleOverride }),
  };
};

export const compareComponentDefinitions = compareComponents;

const selectable = (components: readonly ComponentDefinition[]) => {
  const seen = new Set<string>();
  return components.filter((c) => {
    if (seen.has(c.id) || !["verified", "restricted"].includes(trustFor(c.id, c))) return false;
    seen.add(c.id);
    return true;
  });
};
export const recommendComponents = (components: readonly ComponentDefinition[], input: CompatibilityInput): readonly ComponentView[] =>
  selectable(components)
    .map((component) => viewFor(component, input))
    .filter((view) => view.assessment?.trust === "verified" && view.assessment.score >= 80)
    .sort((a, b) => (b.assessment?.score ?? 0) - (a.assessment?.score ?? 0) || compareComponents(a.definition, b.definition));

export interface ManualComponentGroups {
  readonly groups: readonly ComponentGroup[];
  readonly components: readonly ComponentView[];
}

/** Returns the complete manual inventory, grouped without dropping incompatible entries. */
export const groupComponentsByType = (components: readonly ComponentDefinition[], input: CompatibilityInput): ManualComponentGroups => {
  const views = selectable(components)
    .sort(compareComponents)
    .map((component) => viewFor(component, input));
  const groups = COMPONENT_TYPE_ORDER.map((type) => ({
    type,
    components: views.filter((view) => view.definition.type === type),
  })).filter((group) => group.components.length > 0);
  return { groups, components: views };
};

export const createComponentSelectionView = (
  components: readonly ComponentDefinition[],
  input: CompatibilityInput,
  manual = false,
): ComponentSelectionView => {
  const available = components.filter((component) => input.agentAvailability?.get(component.id)?.length !== 0);
  if (manual) {
    const grouped = groupComponentsByType(available, input);
    return { components: grouped.components, groups: grouped.groups, cliRecommendations: input.cliRecommendations };
  }
  return { components: recommendComponents(available, input), cliRecommendations: input.cliRecommendations };
};

export const removeComponentRecommendations = <T extends { readonly definition: ComponentDefinition }>(
  recommendations: readonly T[],
  removedIds: readonly string[],
): readonly T[] => {
  const removed = new Set(removedIds);
  return recommendations.filter((recommendation) => !removed.has(recommendation.definition.id));
};

export const removeRecommendations = removeComponentRecommendations;

export type IncompatibleOverride = "approve" | "reject";

export interface ComponentOverrideDecision {
  readonly componentId: string;
  readonly decision: IncompatibleOverride;
}

export interface ComponentSelectionResolution {
  readonly selected: readonly ComponentView[];
  readonly excluded: readonly ComponentView[];
  readonly requiresConfirmation: readonly ComponentView[];
  readonly incompatible: readonly ComponentView[];
}

/**
 * Applies explicit user decisions to selected component IDs. An incompatible
 * component without a decision is not selected and remains in requiresConfirmation.
 */
export const resolveComponentSelection = (
  components: readonly ComponentDefinition[],
  input: CompatibilityInput,
  selectedIds: readonly string[],
  overrides: readonly ComponentOverrideDecision[] = [],
): ComponentSelectionResolution => {
  const selected = new Set(selectedIds);
  const decisions = new Map(overrides.map((override) => [override.componentId, override.decision]));
  const selectedViews: ComponentView[] = [];
  const excluded: ComponentView[] = [];
  const requiresConfirmation: ComponentView[] = [];
  const incompatible: ComponentView[] = [];
  for (const definition of selectable(components).sort(compareComponents)) {
    if (!selected.has(definition.id)) continue;
    const override = decisions.get(definition.id);
    const view = viewFor(definition, input, override === "approve" ? "approved" : override === "reject" ? "rejected" : undefined);
    if (view.compatibility.compatible) {
      selectedViews.push(view);
      continue;
    }
    incompatible.push(view);
    if (override === "approve") selectedViews.push(viewFor(definition, input, "approved"));
    else if (override === "reject") excluded.push(viewFor(definition, input, "rejected"));
    else requiresConfirmation.push(view);
  }
  return { selected: selectedViews, excluded, requiresConfirmation, incompatible };
};

export const applyIncompatibleOverrides = resolveComponentSelection;

export interface ModeOption {
  readonly value: "auto" | "manual";
  readonly label: string;
}

export const VALID_MODE_OPTIONS: readonly ModeOption[] = [
  { value: "auto", label: "Automatic" },
  { value: "manual", label: "Manual" },
];

export interface InvalidModeError {
  readonly code: "INVALID_MODE";
  readonly message: string;
  readonly received: unknown;
  readonly validModes: readonly ("auto" | "manual")[];
}

export const isRunMode = (value: unknown): value is "auto" | "manual" => value === "auto" || value === "manual";

export const parseRunMode = (
  value: unknown,
): { readonly ok: true; readonly value: "auto" | "manual" } | { readonly ok: false; readonly error: InvalidModeError } =>
  isRunMode(value)
    ? { ok: true, value }
    : {
        ok: false,
        error: { code: "INVALID_MODE", message: "Mode must be auto or manual", received: value, validModes: ["auto", "manual"] },
      };

export const parseMode = parseRunMode;
export const modeOptions = (): readonly ModeOption[] => VALID_MODE_OPTIONS.map((option) => ({ ...option }));

/** Pure mode-selection helper for an injected prompt. */
export const chooseRunMode = async (
  initial: unknown,
  prompt: (options: readonly ModeOption[], invalid?: InvalidModeError) => Promise<unknown>,
): Promise<"auto" | "manual"> => {
  const parsed = parseRunMode(initial);
  if (parsed.ok) return parsed.value;
  let candidate: unknown = await prompt(modeOptions(), parsed.error);
  while (true) {
    const next = parseRunMode(candidate);
    if (next.ok) return next.value;
    candidate = await prompt(modeOptions(), next.error);
  }
};

export const buildCliRecommendationPlanEntries = (recommendations: readonly CliRecommendation[]): readonly CliRecommendationPlanEntry[] =>
  recommendations.map(toCliRecommendationPlanEntry);
export const evaluateCompatibilityExpression = evaluateCompatibility;
export const recommendComponentSelection = recommendComponents;
export const groupComponents = groupComponentsByType;
