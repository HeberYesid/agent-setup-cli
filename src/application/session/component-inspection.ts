import type {
  AgentId,
  CatalogSnapshot,
  ComponentId,
  CompatibilityDecision,
  ComponentAdapter,
  ComponentDefinition,
  ComponentProjection,
  ComponentProjectionResult,
  ConfirmedStack,
  ExternalOperation,
  FileChange,
  FileSystemPort,
  ProposedOperation,
  Result,
  RunId,
  Sha256,
} from "../../domain/index.js";
import { AGENT_IDS, agentSupports, err, evaluateCompatibility, ok } from "../../domain/index.js";
import type { CompatibilityInput } from "../../domain/catalog/models.js";
import { createHash } from "node:crypto";

export interface SelectedComponent {
  readonly definition: ComponentDefinition;
  readonly compatibility?: CompatibilityDecision;
  /** Required to project an incompatible component. */
  readonly incompatibleOverride?: boolean;
}

export interface ComponentInspectionInput {
  readonly root: import("../../domain/index.js").CanonicalPath;
  readonly stack: ConfirmedStack;
  readonly cliRecommendations?: readonly import("../../domain/index.js").CliRecommendation[];
  readonly runId: RunId;
  readonly selected: readonly SelectedComponent[];
  readonly catalog?: CatalogSnapshot;
}

export interface ComponentInspectionProjectionOptions {
  readonly adapters: readonly ComponentAdapter[];
  readonly agentTargets?: () => Promise<ReadonlySet<AgentId>>;
  readonly fileSystem: FileSystemPort;
}

interface AdapterGroupMember {
  readonly component: ComponentDefinition;
  readonly safeDefinition: ComponentDefinition;
  readonly decision: CompatibilityDecision;
  readonly override: boolean;
}

interface AdapterGroup {
  readonly adapter: ComponentAdapter;
  readonly members: AdapterGroupMember[];
}

export interface ProjectionError {
  readonly code: "INVALID_PLAN" | "UNSUPPORTED_COMPONENT" | "CATALOG_SOURCE_MISMATCH";
  readonly message: string;
  readonly recoverability: "none";
  readonly componentId?: import("../../domain/index.js").ComponentId;
}

const sha256 = (value: string): Sha256 => createHash("sha256").update(value, "utf8").digest("hex") as Sha256;
const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_key, child: unknown) => {
    if (child === null || typeof child !== "object" || Array.isArray(child)) return child;
    return Object.fromEntries(Object.entries(child as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)));
  });
const originFor = (component: ComponentDefinition): string =>
  component.source.kind === "catalog" ? `${component.source.origin}@${component.source.revision}` : component.source.origin;
const sensitiveKey = /(secret|token|password|credential|private.?key|authorization|api.?key)/i;
const sanitize = (value: unknown, key = ""): unknown => {
  if (typeof value === "string" && /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) return value;
  if (sensitiveKey.test(key)) return "[REDACTED]";
  if (typeof value === "string") {
    return value
      .replace(/(bearer\s+)[^\s]+/gi, "$1[REDACTED]")
      .replace(/((?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
      .replace(/(https?:\/\/)([^\s/@]+):([^\s/@]+)@/gi, "$1[REDACTED]@");
  }
  if (Array.isArray(value)) return value.map((item) => sanitize(item));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([childKey, child]) => [childKey, sanitize(child, childKey)]),
    );
  return value;
};
const safeOperation = (
  operation: ProposedOperation,
  component: ComponentDefinition,
  decision: CompatibilityDecision,
  override: boolean,
): FileChange => {
  // `content` is resolved destination bytes, not plan metadata: it must never reach the plan.
  const { content, ...rest } = operation;
  void content;
  return {
    ...rest,
    origin: operation.origin ?? originFor(component),
    preview: sanitize(operation.preview) as FileChange["preview"],
    ...(override ? { incompatibleOverride: decision } : {}),
  };
};
const canonicalComponent = (component: ComponentDefinition): string =>
  stableJson({
    id: component.id,
    type: component.type,
    name: component.name,
    description: component.description,
    compatibility: component.compatibility,
    origin: originFor(component),
  });

/**
 * Shared adapter coordinator. It performs inspection before projection and
 * treats managed state as metadata only; adapters remain the authority for
 * observed filesystem/configuration state.
 */
export class ComponentInspectionProjection {
  public constructor(private readonly options: ComponentInspectionProjectionOptions) {}

  private eligibleAgents(component: ComponentDefinition, targets: ReadonlySet<AgentId>): readonly AgentId[] {
    return AGENT_IDS.filter((agent) => targets.has(agent) && agentSupports(agent, component.type));
  }

  private matchingAdapters(component: ComponentDefinition, eligible?: readonly AgentId[]): readonly ComponentAdapter[] {
    return this.options.adapters.filter(
      (adapter) =>
        adapter.supports(component) &&
        (eligible === undefined || adapter.agents === undefined || eligible.some((agent) => adapter.agents?.includes(agent))),
    );
  }

  public async agentAvailability(components: readonly ComponentDefinition[]): Promise<ReadonlyMap<ComponentId, readonly AgentId[]>> {
    const availability = new Map<ComponentId, readonly AgentId[]>();
    const targets = await this.options.agentTargets?.();
    if (targets === undefined) return availability;

    for (const component of components) {
      if (component.type === "skill") continue;
      const eligible = this.eligibleAgents(component, targets);
      const matching = this.matchingAdapters(component, eligible);
      availability.set(
        component.id,
        eligible.filter((agent) => matching.some((adapter) => adapter.agents?.includes(agent))),
      );
    }
    return availability;
  }

  public async project(input: ComponentInspectionInput): Promise<Result<ComponentProjectionResult, ProjectionError>> {
    const cliRecommendations = input.cliRecommendations ?? [];
    const compatibilityInput: CompatibilityInput = { stack: input.stack, cliRecommendations };
    const seen = new Set<string>();
    const components: ComponentProjection[] = [];
    const fileChanges: FileChange[] = [];
    const externalOperations: ExternalOperation[] = [];
    const fileContents = new Map<string, Uint8Array>();
    const warnings: { code: string; message: string; componentId?: import("../../domain/index.js").ComponentId }[] = [];
    const groups: AdapterGroup[] = [];
    const targets = await this.options.agentTargets?.();

    for (const selection of input.selected) {
      const component = selection.definition;
      if (seen.has(component.id))
        return err({
          code: "INVALID_PLAN",
          message: `Duplicate component identity: ${component.id}`,
          recoverability: "none",
          componentId: component.id,
        });
      seen.add(component.id);
      const decision = selection.compatibility ?? evaluateCompatibility(component.compatibility, compatibilityInput);
      const override = selection.incompatibleOverride === true;
      if (!decision.compatible && !override) {
        warnings.push({
          code: "INCOMPATIBLE_COMPONENT",
          message: `Component ${component.id} was not projected because it is incompatible with the confirmed stack.`,
          componentId: component.id,
        });
        continue;
      }

      const safeDefinition = sanitize(component) as ComponentDefinition;
      if (component.type === "skill")
        return err({
          code: "CATALOG_SOURCE_MISMATCH",
          message: "Choose skills in the external autoskills app.",
          recoverability: "none",
          componentId: component.id,
        });

      const eligible = targets === undefined ? undefined : this.eligibleAgents(component, targets);
      const matching = this.matchingAdapters(component, eligible);
      if (matching.length === 0 && targets !== undefined) {
        warnings.push({
          code: "COMPONENT_NOT_PROJECTED",
          message: "No hay un destino compatible para " + component.id + " entre los agentes seleccionados.",
          componentId: component.id,
        });
        continue;
      }
      if (matching.length === 0)
        return err({
          code: "UNSUPPORTED_COMPONENT",
          message: `No adapter supports component ${component.id} (${component.type}).`,
          recoverability: "none",
          componentId: component.id,
        });
      const member: AdapterGroupMember = { component, safeDefinition, decision, override };
      // One component can reach several agents, so every adapter that supports it gets a group. Each
      // adapter owns a different destination, which keeps the one-action-per-destination rule intact.
      for (const adapter of matching) {
        const existing = groups.find((candidate) => candidate.adapter === adapter);
        if (existing === undefined) groups.push({ adapter, members: [member] });
        else existing.members.push(member);
      }
    }

    const projectedByComponent = new Map<string, ProposedOperation[]>();
    const participated = new Set<string>();
    const destinationsByComponent = new Map<string, import("../../domain/index.js").SafeProjectPath[]>();
    const presenceByComponent = new Map<string, boolean>();
    const blockedDestinations = new Set<string>();
    const orderedMembers: AdapterGroupMember[] = [];
    const seenMembers = new Set<string>();
    for (const group of groups)
      for (const member of group.members)
        if (!seenMembers.has(member.component.id)) {
          seenMembers.add(member.component.id);
          orderedMembers.push(member);
        }

    for (const group of groups) {
      // Components served by one adapter may share a destination, and a plan admits at most one
      // action per destination. They are therefore projected together whenever the adapter supports
      // it; otherwise each component is projected alone, which is safe because its destinations are
      // then component-specific.
      const planningContext = { root: input.root, stack: input.stack, runId: input.runId };
      const projected: ProposedOperation[] = [];
      if (group.adapter.proposeAll === undefined) {
        for (const member of group.members) projected.push(...(await group.adapter.propose(planningContext, member.component)));
      } else {
        projected.push(
          ...(await group.adapter.proposeAll(
            planningContext,
            group.members.map((member) => member.component),
          )),
        );
      }
      const destinationsSeen = new Set<string>();
      for (const operation of projected) {
        if (destinationsSeen.has(String(operation.destination)))
          return err({
            code: "INVALID_PLAN",
            message: `An adapter projected more than one action for ${operation.destination}`,
            recoverability: "none",
          });
        destinationsSeen.add(String(operation.destination));
      }
      for (const member of group.members) {
        const owned = projected.filter(
          (operation) => operation.componentId === member.component.id || (operation.componentIds ?? []).includes(member.component.id),
        );
        const inspection = await group.adapter.inspect({ root: input.root, stack: input.stack }, member.component);
        const destinations = destinationsByComponent.get(member.component.id) ?? [];
        for (const destination of [...inspection.destinations, ...owned.map((operation) => operation.destination)])
          if (!destinations.some((known) => String(known) === String(destination))) destinations.push(destination);
        destinationsByComponent.set(member.component.id, destinations);
        // A component counts as present only when every adapter that owns it already has it in place.
        // An adapter that reports no destination is not applicable to this run and does not vote.
        if (inspection.destinations.length > 0) {
          const previous = presenceByComponent.get(member.component.id);
          presenceByComponent.set(member.component.id, previous === undefined ? inspection.present : previous && inspection.present);
        }
        if (owned.length === 0) {
          if (!inspection.present) for (const destination of inspection.destinations) blockedDestinations.add(destination);
          continue;
        }
        participated.add(member.component.id);
        const collected = projectedByComponent.get(member.component.id) ?? [];
        collected.push(...owned.filter((operation) => operation.componentId === member.component.id));
        projectedByComponent.set(member.component.id, collected);
      }
    }

    for (const member of orderedMembers) {
      const owned = projectedByComponent.get(member.component.id) ?? [];
      if (!participated.has(member.component.id)) {
        // Nothing was projected for this component by any adapter: either every target agent lacks the
        // capability, or the destination file could not be interpreted. The file is left untouched, but
        // the omission must be reported instead of finishing as a silent success.
        warnings.push({
          code: "COMPONENT_NOT_PROJECTED",
          message: `Skipped ${member.component.id}. No compatible agent or readable target configuration.`,
          componentId: member.component.id,
        });
        continue;
      }
      const changes = owned.map((operation) => safeOperation(operation, member.component, member.decision, member.override));
      components.push({
        component: member.safeDefinition,
        compatibility: member.decision,
        incompatibleOverride: member.override,
        present: presenceByComponent.get(member.component.id) === true,
        destinations: destinationsByComponent.get(member.component.id) ?? [],
        fileChanges: changes,
        externalOperations: [],
      });
      fileChanges.push(...changes);
      for (const operation of owned)
        if (operation.content !== undefined) fileContents.set(operation.id, new TextEncoder().encode(operation.content));
    }
    for (const destination of [...blockedDestinations].sort())
      warnings.push({ code: "DESTINATION_NOT_PROJECTED", message: `No se pudo preparar ${destination}; se conserva su contenido` });
    return ok({ components, fileChanges, externalOperations, warnings, fileContents });
  }
}

export const createComponentInspectionProjection = (options: ComponentInspectionProjectionOptions): ComponentInspectionProjection =>
  new ComponentInspectionProjection(options);
export const ComponentInspector = ComponentInspectionProjection;
export const ComponentProjectionService = ComponentInspectionProjection;

/** Secret-free content identity used when creating a managed ownership record. */
export const componentContentDigest = (component: ComponentDefinition): Sha256 => sha256(canonicalComponent(component));
