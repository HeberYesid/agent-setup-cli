import { recommendClis } from "../../domain/catalog/recommendations.js";
import {
  agentSupports,
  asSafeProjectPath,
  type ComponentId,
  type FileChange,
  createComponentSelectionView,
  digestConfirmedItems,
  resolveStackConflicts,
  type AgentId,
  type CanonicalPath,
  type CatalogSnapshot,
  type ComponentDefinition,
  type ConfirmedStack,
  type RunId,
  type RunMode,
  type SafeProjectPath,
  type SessionInput,
  type StackAnalysis,
  type UserInteraction,
} from "../../domain/index.js";
import type { SelectedComponent } from "./component-inspection.js";
import type { SessionDependencies } from "./orchestrator.js";
import { bindFileChanges } from "./plan-preview.js";
import type { PlanningFileSnapshot } from "./planning-file-snapshot.js";
import { componentIds, proposeProjectSelection, reservesPilotChrome, type ProjectSelection } from "./project-selection.js";

export const confirmStack = async (analysis: StackAnalysis, ui: UserInteraction): Promise<ConfirmedStack> => {
  if (analysis.conflicts.length === 0)
    return { items: analysis.items, resolvedConflicts: [], digest: digestConfirmedItems(analysis.items) };
  if (ui.resolveStackSelection === undefined) return ui.resolveStack(analysis.conflicts);
  const result = resolveStackConflicts(analysis, await ui.resolveStackSelection(analysis.conflicts));
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

export interface PlanningContext {
  readonly explain?: (message: string) => void;
  readonly root: CanonicalPath;
  readonly runId: RunId;
  readonly input: SessionInput;
  readonly stack: ConfirmedStack;
  readonly agents?: readonly AgentId[] | undefined;
  readonly profile?: ProjectSelection | undefined;
  readonly snapshot?: PlanningFileSnapshot | undefined;
  readonly catalog?: CatalogSnapshot | undefined;
  readonly warnings: string[];
  readonly now: () => string;
}

export const prepareSessionPlan = async (context: PlanningContext, dependencies: SessionDependencies, ui: UserInteraction) => {
  const { root, runId, input, stack, agents, profile, snapshot, catalog, warnings, now } = context;
  const definitions = [
    ...(dependencies.projectComponents ? await dependencies.projectComponents(root) : (dependencies.componentDefinitions ?? [])),
    ...(catalog?.entries ?? []).map((entry): ComponentDefinition => ({
      id: entry.id,
      type: "skill",
      name: entry.name,
      description: entry.description,
      compatibility: entry.compatibility,
      source: { kind: "catalog", origin: entry.origin.repository, revision: entry.origin.commit, digest: catalog!.manifestDigest },
    })),
  ];
  const recommendations = recommendClis(stack);

  const excluded = new Set(dependencies.excludedComponents);
  const projectionService = dependencies.projectionFactory(root, agents, snapshot);
  const agentAvailability = await projectionService.agentAvailability(definitions);
  const available = definitions.filter(({ id }) => !excluded.has(id));
  const contextView = {
    stack,
    agentAvailability,
    ...(agents ? { agents } : {}),
    cliRecommendations: recommendations,
    ...(catalog === undefined ? {} : { catalog }),
  };
  if (ui.showCatalog)
    ui.showCatalog(
      createComponentSelectionView(available, contextView, false)
        .components.map((c) => c.definition)
        .filter((d) => !agents || agents.some((agent) => agentSupports(agent, d.type))),
    );
  const mode = await ui.chooseMode(input.mode);
  const requested = input.components ?? (mode === "manual" ? undefined : profile?.components?.filter((id) => !excluded.has(id)));
  const view = createComponentSelectionView(available, contextView, mode === "manual" || requested !== undefined);
  if (input.verbose)
    for (const { definition, assessment } of view.components)
      if (assessment) context.explain?.(definition.id + " - " + String(assessment.score) + "/100 - " + assessment.reason);
  const supported = requested?.filter((id) => {
    if (agentAvailability.get(id)?.length !== 0) return true;
    warnings.push(`No selected agent supports ${id}`);
    return false;
  });
  const selections = await selectComponents(view, mode, ui, warnings, supported);
  const pilotChrome = snapshot !== undefined && profile !== undefined && (await reservesPilotChrome(snapshot, profile));
  const compatible = selections.filter(({ definition }) => {
    if (pilotChrome && definition.id === "mcp.chrome-devtools") {
      if (requested?.includes(definition.id)) warnings.push("Use the mcp command to manage Chrome DevTools");
      return false;
    }
    if (!agents || agents.some((agent) => agentSupports(agent, definition.type))) return true;
    if (agents.length > 0 && requested?.includes(definition.id)) warnings.push(`No selected agent supports ${definition.id}`);
    return false;
  });
  ui.showSelection?.(compatible.map((c) => c.definition.name));
  const selectedIds = componentIds(requested ?? compatible.map(({ definition }) => definition.id));
  const projection =
    compatible.length === 0
      ? undefined
      : await projectionService.project({
          root,
          stack,
          cliRecommendations: recommendations,
          runId,
          selected: compatible,
          ...(catalog === undefined ? {} : { catalog }),
        });
  if (projection?.ok === false) throw new Error(projection.error.message);
  const projected = projection?.value;
  warnings.push(...(projected?.warnings ?? []).map((warning) => warning.message));

  const fileContents = new Map(projected?.fileContents);
  const proposed = [...(projected?.fileChanges ?? [])];
  const methodology = input.methodology ?? (ui.includeMethodology || profile?.data.manageMethodology === true);
  if (methodology) {
    if (!snapshot || !dependencies.methodology) throw Error("Methodology requires a project filesystem");
    await appendMethodology(dependencies.methodology, snapshot, agents ?? [], proposed, fileContents);
  }
  const changes = [...(await bindFileChanges(proposed, snapshot, fileContents, input.planRequest !== undefined))];
  const openCode = changes.findIndex((change) => change.destination === "opencode.json");
  if (snapshot !== undefined && openCode !== -1 && (await snapshot.exists("opencode.jsonc" as SafeProjectPath))) {
    const change = changes[openCode]!;
    fileContents.delete(change.id);
    changes[openCode] = {
      ...change,
      action: "skip",
      conflict: "ownership-unknown",
      reason: "Review existing opencode.jsonc before writing opencode.json",
      preview: { kind: "fields", changes: [] },
    };
    warnings.push(changes[openCode].reason);
  }
  if (
    profile !== undefined &&
    agents !== undefined &&
    agents.length > 0 &&
    (methodology || selectedIds.length > 0 || profile.before !== undefined)
  ) {
    const update = proposeProjectSelection(profile, agents, selectedIds, methodology || input.methodology);
    if (update !== undefined) {
      changes.push(update.change);
      fileContents.set(update.change.id, update.bytes);
    }
  }
  if (changes.length === 0 && !projected?.externalOperations.length && input.planRequest === undefined) return undefined;

  const built = await dependencies.planner.build({
    runId,
    root,
    mode,
    stack,
    components: projected?.components.map(({ component }) => component) ?? [],
    fileChanges: changes,
    externalOperations: projected?.externalOperations ?? [],
    ...(catalog === undefined ? {} : { catalogDigest: catalog.manifestDigest, catalogSourceRevision: catalog.sourceCommit }),
    cliRecommendations: recommendations,
    now: now(),
  });
  if (!built.ok) throw new Error(built.error.message);
  return { plan: built.value, fileContents, selectedIds, omittedWork: (projected?.warnings.length ?? 0) > 0 };
};

async function appendMethodology(
  generate: NonNullable<SessionDependencies["methodology"]>,
  snapshot: PlanningFileSnapshot,
  agents: readonly AgentId[],
  changes: FileChange[],
  contents: Map<string, Uint8Array>,
) {
  const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const destination = (path: string) => {
    const safe = asSafeProjectPath(path);
    if (!safe.ok) throw Error("Invalid methodology destination");
    return safe.value;
  };
  await generate(
    [...agents],
    async (path) => {
      const target = destination(path);
      const existing = changes.find((c) => c.destination === target);
      if (existing) {
        if (existing.conflict !== "none") throw Error("Resolve instruction conflict before adding methodology: " + path);
        const bytes = contents.get(existing.id);
        if (bytes) return decode(bytes);
      }
      return (await snapshot.exists(target)) ? decode(await snapshot.read(target)) : undefined;
    },
    (path, before, after) => {
      if (before === after) return;
      const index = changes.findIndex((c) => c.destination === path);
      const previous = changes[index];
      const id = previous?.id ?? "methodology:" + path;
      const change: FileChange = {
        id,
        componentId: previous?.componentId ?? ("metodologia" as ComponentId),
        destination: destination(path),
        action: before === undefined ? "create" : "modify",
        conflict: "none",
        reason: "Include project methodology",
        preview: { kind: "text", content: "Project methodology: " + path, truncated: true },
      };
      if (index < 0) changes.push(change);
      else changes[index] = change;
      contents.set(id, new TextEncoder().encode(after));
    },
  );
}

const selectComponents = async (
  view: ReturnType<typeof createComponentSelectionView>,
  mode: RunMode,
  ui: UserInteraction,
  warnings: string[],
  requested: SessionInput["components"],
): Promise<SelectedComponent[]> => {
  const ids =
    requested !== undefined
      ? componentIds(requested)
      : mode === "manual" && view.components.length > 0
        ? await ui.selectComponents(view, mode)
        : view.components.map(({ definition }) => definition.id);
  const byId = new Map(view.components.map((candidate) => [candidate.definition.id, candidate]));
  const selections: SelectedComponent[] = [];
  for (const id of ids) {
    const candidate = byId.get(id);
    if (!candidate) throw new Error(`Unknown component: ${id}`);
    const { definition, compatibility } = candidate;
    if (!compatibility.compatible && (requested !== undefined || !(await ui.confirmIncompatible?.(definition, compatibility)))) {
      warnings.push(`Skipped incompatible component: ${definition.name}`);
      continue;
    }
    selections.push({ definition, compatibility, incompatibleOverride: !compatibility.compatible });
  }
  return selections;
};
