import { createExecutionSummary } from "../../domain/observability/transaction-summary.js";
import { recommendClis } from "../../domain/catalog/recommendations.js";
import { randomUUID } from "node:crypto";
import type {
  CanonicalPath,
  ApprovalPolicy,
  AutoSkillsGateway,
  ChangePlanner,
  Clock,
  ComponentDefinition,
  ComponentSelectionView,
  ConfirmedStack,
  FileSystemPort,
  ProjectGateway,
  RecoveryJournal,
  RecoveryResult,
  Result,
  RunId,
  RunMode,
  ScanPolicy,
  SessionInput,
  StackAnalysis,
  StackDetectorRegistry,
  TransactionEngine,
  UserInteraction,
  UuidGenerator,
  SessionOrchestratorPort,
  ApprovedPlan,
  CatalogSnapshot,
} from "../../domain/index.js";
import {
  AGENT_IDS,
  createComponentSelectionView,
  digestConfirmedItems,
  err,
  isRunMode,
  ok,
  parseRecognizedEvidence,
  resolveStackConflicts,
  SecretRedactor,
} from "../../domain/index.js";
import type { EvidenceError, ExitCode, Redactor } from "../../domain/index.js";
import type { AgentId } from "../../domain/index.js";
import type { ExecutionSummary, RedactedEvent } from "../../domain/observability/models.js";
import type { SelectedComponent } from "./component-inspection.js";
import { ComponentInspectionProjection } from "./component-inspection.js";
import { aggregateDetections } from "../../domain/project/stack.js";
import { formatForPath } from "../../domain/project/evidence.js";

export interface SessionStackAnalyzer {
  analyze(root: CanonicalPath, policy: ScanPolicy): Promise<Result<StackAnalysis, EvidenceError>>;
}

export type RecoveryLookup =
  | { readonly kind: "none" }
  | { readonly kind: "recoverable"; readonly journal: RecoveryJournal }
  | { readonly kind: "corrupt"; readonly path: string; readonly detail: string };

export interface RecoveryJournalReader {
  find(root: CanonicalPath): Promise<RecoveryLookup>;
}

export interface SessionTransactionContext {
  readonly plan?: ApprovedPlan;
  readonly catalog?: CatalogSnapshot;
  readonly catalogGateway?: AutoSkillsGateway;
  /** Resolved destination bytes keyed by file change id, produced by the component projection. */
  readonly fileContents?: ReadonlyMap<string, Uint8Array>;
}

export interface SessionDependencies {
  readonly projectGateway: ProjectGateway;
  readonly stackAnalyzer: SessionStackAnalyzer;
  readonly detectorRegistry?: StackDetectorRegistry;
  readonly catalogFactory?: (root: CanonicalPath) => AutoSkillsGateway;
  readonly componentDefinitions?: readonly ComponentDefinition[];
  readonly projectComponents?: (root: CanonicalPath) => Promise<readonly ComponentDefinition[]>;
  readonly projectionFactory: (root: CanonicalPath, agents?: readonly AgentId[]) => ComponentInspectionProjection;
  readonly planner: ChangePlanner;
  readonly approvalPolicy: ApprovalPolicy;
  readonly transactionFactory: (root: CanonicalPath, context?: SessionTransactionContext) => TransactionEngine;
  readonly recoveryFactory?: (root: CanonicalPath) => RecoveryJournalReader;
  /**
   * Reports which agents already have a documented footprint in the project. Used only to preselect
   * the interactive answer; it never decides the target set on its own.
   */
  readonly agentDetector?: (root: CanonicalPath) => Promise<readonly AgentId[]>;
  readonly uuid?: UuidGenerator;
  readonly clock?: Clock;
  readonly scanPolicy?: ScanPolicy;
  readonly redactor?: Redactor;
}

const defaultUuid: UuidGenerator = { next: () => randomUUID() as RunId };
const defaultClock: Clock = { now: () => new Date().toISOString(), monotonicMs: () => Date.now() };
const defaultPolicy: ScanPolicy = {
  maxFiles: 10_000,
  maxBytes: 500_000_000 as never,
  maxFileBytes: 2_000_000 as never,
  concurrency: 8,
  excludedDirectories: [],
};
export const AUTOSKILLS_HANDOFF_NOTICE = [
  "La TUI oficial de autoskills se ejecuta como un proceso externo independiente.",
  "Puede usar Internet para descargar contenido y puede crear o modificar archivos seleccionados dentro de su propia interfaz.",
  "Sus acciones no aparecen en el plan de auto-ai-setup y no están cubiertas por su journal, rollback, recuperación ni garantía de idempotencia.",
  "Su salida se muestra directamente en la terminal y no puede ser redactada por auto-ai-setup.",
  "Si se cancela o falla, podrás continuar configurando MCP, reglas y comandos.",
].join("\n");
const isCancellation = (cause: unknown): boolean =>
  cause instanceof Error && (cause.name === "AbortError" || /cancel|abort|cancelaci[oó]n/i.test(cause.message));
const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const event = (
  runId: RunId,
  clock: Clock,
  redactor: Redactor,
  level: RedactedEvent["level"],
  category: RedactedEvent["category"],
  message: string,
  context?: Record<string, unknown>,
): RedactedEvent => {
  const safeContext = context === undefined ? undefined : (redactor.redact(context) as Record<string, unknown>);
  return {
    runId,
    timestamp: clock.now(),
    level,
    category,
    message: String(redactor.redact(message)),
    ...(safeContext === undefined ? {} : { context: safeContext }),
    redacted: true,
  };
};

const baseSummary = (
  runId: RunId,
  status: ExecutionSummary["status"],
  exitCode: ExitCode,
  errors: readonly string[] = [],
): ExecutionSummary => ({
  runId,
  status,
  exitCode,
  applied: [],
  skipped: [],
  warnings: [],
  errors: [...errors],
  manualReviewPaths: [],
});

const interactionFailure = (runId: RunId, cause: unknown): ExecutionSummary =>
  isCancellation(cause) ? baseSummary(runId, "cancelled", 0) : baseSummary(runId, "invalid-input", 2, [messageOf(cause)]);

type Render = (
  level: RedactedEvent["level"],
  category: RedactedEvent["category"],
  message: string,
  context?: Record<string, unknown>,
) => void;

const withAnalysis = (summary: ExecutionSummary, analysis: StackAnalysis): ExecutionSummary => ({
  ...summary,
  analysis: {
    analyzedFileCount: analysis.analyzedFileCount,
    elapsedMs: analysis.elapsedMs,
    peakRssBytes: 0,
    withinProfile: analysis.withinPerformanceProfile,
  },
});

export class ProjectEvidenceStackAnalyzer implements SessionStackAnalyzer {
  public constructor(
    private readonly project: ProjectGateway,
    private readonly registry: StackDetectorRegistry,
  ) {}

  public async analyze(root: CanonicalPath, policy: ScanPolicy): Promise<Result<StackAnalysis, EvidenceError>> {
    const claims = [] as import("../../domain/index.js").DetectionClaim[];
    let files = 0;
    let bytes = 0;
    const started = Date.now();
    for await (const descriptor of this.project.inventory(root, policy)) {
      files += 1;
      bytes += Number(descriptor.bytes);
      const format = formatForPath(String(descriptor.path));
      if (format === undefined) continue;
      const detectors = this.registry.find(descriptor.path);
      if (detectors.length === 0) continue;
      const source = await this.project.readRecognized(descriptor.path, policy.maxFileBytes);
      if (!source.ok)
        return err({
          code: "UNREADABLE_EVIDENCE",
          message: source.error.message,
          path: String(descriptor.path),
          location: "1:1",
          recoverability: "none",
        });
      const parsed = parseRecognizedEvidence(descriptor.path, source.value, { format, maxBytes: policy.maxFileBytes });
      if (!parsed.ok) return parsed;
      for (const detector of detectors) claims.push(...detector.detect(parsed.value));
    }
    return ok(aggregateDetections(claims, { analyzedFileCount: files, analyzedBytes: bytes, elapsedMs: Date.now() - started }));
  }
}

export class FileSystemRecoveryJournalReader implements RecoveryJournalReader {
  public constructor(private readonly fileSystem: FileSystemPort) {}
  public async find(root: CanonicalPath): Promise<RecoveryLookup> {
    for await (const descriptor of this.fileSystem.list(root)) {
      const path = String(descriptor.path);
      if (!path.startsWith(".auto-ai-setup/transactions/") || !path.endsWith("/journal.json")) continue;
      let value: RecoveryJournal;
      try {
        value = JSON.parse(new TextDecoder().decode(await this.fileSystem.read(descriptor.path))) as RecoveryJournal;
      } catch (cause) {
        // A journal that cannot be read or parsed is evidence of an interrupted
        // transaction whose outcome is unknown; it must not be treated as absent.
        return { kind: "corrupt", path, detail: cause instanceof Error ? cause.message : String(cause) };
      }
      if (value.root === root && value.phase !== "committed" && value.phase !== "rolled-back")
        return { kind: "recoverable", journal: value };
    }
    return { kind: "none" };
  }
}

export class SessionOrchestrator implements SessionOrchestratorPort {
  private readonly uuid: UuidGenerator;
  private readonly clock: Clock;
  private readonly policy: ScanPolicy;
  private readonly redactor: Redactor;
  public constructor(private readonly dependencies: SessionDependencies) {
    this.uuid = dependencies.uuid ?? defaultUuid;
    this.clock = dependencies.clock ?? defaultClock;
    this.policy = dependencies.scanPolicy ?? defaultPolicy;
    this.redactor = dependencies.redactor ?? new SecretRedactor();
  }

  public async run(input: SessionInput, ui: UserInteraction): Promise<ExecutionSummary> {
    const runId = this.uuid.next();
    const render: Render = (level, category, message, context): void =>
      ui.render(event(runId, this.clock, this.redactor, level, category, message, context));
    if (input.mode !== undefined && !isRunMode(input.mode))
      return this.finish(baseSummary(runId, "invalid-input", 2, ["Modo inválido. Los únicos modos válidos son auto y manual"]), render);
    let requestedPath: string;
    try {
      requestedPath = input.targetPath ?? (await ui.chooseTarget());
    } catch (cause) {
      return this.finish(interactionFailure(runId, cause), render);
    }
    const validated = await this.dependencies.projectGateway.validateDirectory(requestedPath);
    if (!validated.ok)
      return this.finish(baseSummary(runId, "invalid-input", 2, [`${validated.error.check}: ${validated.error.message}`]), render);
    const root = validated.value.root;
    render("info", "project", `Proyecto ${validated.value.kind}: ${root}`, { projectFileCount: validated.value.projectFileCount });

    const recovery = await this.checkRecovery(root, runId, input.recover, ui, render);
    if (recovery) return this.finish(recovery, render);

    let analysis: StackAnalysis;
    try {
      const result = await this.dependencies.stackAnalyzer.analyze(root, this.policy);
      if (!result.ok) return this.finish(baseSummary(runId, "invalid-input", 2, [result.error.message]), render);
      analysis = result.value;
    } catch (cause) {
      return this.finish(baseSummary(runId, "invalid-input", 2, [messageOf(cause)]), render);
    }
    render("info", "stack", analysis.items.length === 0 ? "No se detectó un Stack compatible" : "Stack detectado", {
      items: analysis.items,
      conflicts: analysis.conflicts,
    });

    let stack: ConfirmedStack;
    try {
      stack = await this.confirmStack(analysis, ui);
    } catch (cause) {
      return this.finish(withAnalysis(interactionFailure(runId, cause), analysis), render);
    }
    // Which agents a run configures is a user decision, not an inference: without this step every
    // supported agent would receive configuration on a project that carries no footprint yet.
    let agents: readonly AgentId[] | undefined;
    try {
      agents = await this.resolveAgents(root, input, ui);
    } catch (cause) {
      return this.finish(withAnalysis(interactionFailure(runId, cause), analysis), render);
    }
    if (agents !== undefined) {
      render("info", "project", "Agentes seleccionados", { agents });
      if (agents.length === 0)
        return this.finish(
          withAnalysis(
            { ...baseSummary(runId, "success", 0), warnings: ["No se seleccionó ningún agente; no hay nada que configurar"] },
            analysis,
          ),
          render,
        );
    }

    const { catalog, catalogGateway, warnings } = await this.loadCatalog(root, ui, render);
    const definitions = [
      ...(this.dependencies.projectComponents
        ? await this.dependencies.projectComponents(root)
        : (this.dependencies.componentDefinitions ?? [])),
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
    let mode: RunMode;
    let selections: SelectedComponent[];
    try {
      mode = await ui.chooseMode(input.mode);
      const view = createComponentSelectionView(
        definitions,
        { stack, ...(agents ? { agents } : {}), cliRecommendations: recommendations, ...(catalog === undefined ? {} : { catalog }) },
        mode === "manual",
      );
      if (input.verbose)
        for (const { definition, assessment } of view.components)
          if (assessment) render("info", "catalog", definition.id + " ? " + String(assessment.score) + "/100 ? " + assessment.reason);
      selections = await this.selectComponents(view, mode, ui, warnings);
    } catch (cause) {
      return this.finish(withAnalysis(interactionFailure(runId, cause), analysis), render);
    }
    const noChanges = () => this.finish(withAnalysis({ ...baseSummary(runId, "success", 0), warnings }, analysis), render);
    if (selections.length === 0) return noChanges();

    const projection = await this.dependencies.projectionFactory(root, agents).project({
      root,
      stack,
      cliRecommendations: recommendations,
      runId,
      selected: selections,
      ...(catalog === undefined ? {} : { catalog }),
    });
    if (!projection.ok)
      return this.finish(withAnalysis(baseSummary(runId, "invalid-input", 2, [projection.error.message]), analysis), render);
    // Projection warnings explain omitted components; they must reach the summary in every path, not
    // only when nothing at all was projected.
    warnings.push(...projection.value.warnings.map((warning) => warning.message));
    if (projection.value.components.length === 0) return noChanges();
    const built = await this.dependencies.planner.build({
      runId,
      root,
      mode,
      stack,
      components: projection.value.components.map((component) => component.component),
      fileChanges: projection.value.fileChanges,
      externalOperations: projection.value.externalOperations,
      ...(catalog === undefined ? {} : { catalogDigest: catalog.manifestDigest, catalogSourceRevision: catalog.sourceCommit }),
      cliRecommendations: recommendations,
      now: this.clock.now(),
    });
    if (!built.ok) return this.finish(withAnalysis(baseSummary(runId, "invalid-input", 2, [built.error.message]), analysis), render);
    render("info", "plan", "Plan de cambios preparado", {
      planHash: built.value.planHash,
      fileChanges: built.value.fileChanges,
      externalOperations: built.value.externalOperations,
    });
    const declined = () =>
      this.finish(
        withAnalysis({ ...baseSummary(runId, "cancelled", 0), warnings: [...warnings, "Aplicación cancelada por el usuario"] }, analysis),
        render,
      );
    let decisions;
    try {
      decisions = await ui.reviewPlan(built.value);
    } catch (cause) {
      return this.finish(withAnalysis(interactionFailure(runId, cause), analysis), render);
    }
    if (
      !decisions.globalApproved &&
      built.value.fileChanges.some((change) => change.conflict === "none" && (change.action === "create" || change.action === "modify")) &&
      built.value.externalOperations.length === 0
    )
      return declined();
    const approved = this.dependencies.approvalPolicy.evaluate(built.value, decisions);
    if (!approved.ok) {
      if (approved.error.code === "MISSING_APPROVAL" && !decisions.globalApproved) return declined();
      return this.finish(withAnalysis(baseSummary(runId, "invalid-input", 2, [approved.error.message]), analysis), render);
    }
    const transaction = this.dependencies.transactionFactory(root, {
      plan: approved.value,
      ...(projection.value.fileContents === undefined ? {} : { fileContents: projection.value.fileContents }),
      ...(catalog === undefined ? {} : { catalog }),
      ...(catalogGateway === undefined ? {} : { catalogGateway }),
    });
    const result = await transaction.apply(approved.value, new AbortController().signal);
    const summary = createExecutionSummary(runId, result);
    return this.finish(withAnalysis({ ...summary, warnings: [...warnings, ...summary.warnings] }, analysis), render);
  }

  /**
   * Resolves the agents this run may configure. An explicit `--agents` list wins; otherwise the user
   * is asked. Only when the interaction cannot ask — an automated run — is the answer left undefined,
   * which preserves the existing footprint-detection fallback.
   */
  private async resolveAgents(root: CanonicalPath, input: SessionInput, ui: UserInteraction): Promise<readonly AgentId[] | undefined> {
    const normalize = (values: readonly string[]): readonly AgentId[] => {
      const requested = new Set(values.map((value) => value.trim().toLowerCase()));
      return AGENT_IDS.filter((agent) => requested.has(agent));
    };
    if (input.agents !== undefined) {
      const unknown = input.agents.filter((agent) => !(AGENT_IDS as readonly string[]).includes(agent));
      if (unknown.length > 0) throw new Error(`Agente desconocido: ${unknown.join(", ")}. Los agentes válidos son ${AGENT_IDS.join(", ")}`);
      return normalize(input.agents);
    }
    if (ui.chooseAgents === undefined) return undefined;
    const detected = (await this.dependencies.agentDetector?.(root)) ?? [];
    const chosen = await ui.chooseAgents({ candidates: AGENT_IDS, detected });
    return normalize(chosen);
  }

  private async selectComponents(
    view: ComponentSelectionView,
    mode: RunMode,
    ui: UserInteraction,
    warnings: string[],
  ): Promise<SelectedComponent[]> {
    if (mode !== "manual" || view.components.length === 0)
      return view.components.map(({ definition, compatibility }) => ({ definition, compatibility, incompatibleOverride: false }));

    const ids = await ui.selectComponents(view, mode);
    const byId = new Map(view.components.map((candidate) => [candidate.definition.id, candidate]));
    const selected = ids.map((id) => {
      const candidate = byId.get(id);
      if (!candidate) throw new Error("La selección contiene un componente desconocido");
      return candidate;
    });
    const selections: SelectedComponent[] = [];
    for (const { definition, compatibility } of selected) {
      if (!compatibility.compatible && !(await ui.confirmIncompatible?.(definition, compatibility))) {
        warnings.push(`Componente incompatible omitido: ${definition.name}`);
        continue;
      }
      selections.push({ definition, compatibility, incompatibleOverride: !compatibility.compatible });
    }
    return selections;
  }

  private async confirmStack(analysis: StackAnalysis, ui: UserInteraction): Promise<ConfirmedStack> {
    if (analysis.conflicts.length === 0)
      return { items: analysis.items, resolvedConflicts: [], digest: digestConfirmedItems(analysis.items) };
    if (ui.resolveStackSelection !== undefined) {
      const selected = await ui.resolveStackSelection(analysis.conflicts);
      const result = resolveStackConflicts(analysis, selected);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    }
    return ui.resolveStack(analysis.conflicts);
  }

  private async loadCatalog(root: CanonicalPath, ui: UserInteraction, render: Render) {
    const catalogGateway = this.dependencies.catalogFactory?.(root);
    const warnings: string[] = [];
    let catalog: CatalogSnapshot | undefined;
    if (!catalogGateway) return { catalog, catalogGateway, warnings };

    const command = ["npx", "--yes", "autoskills"] as const;
    if (!(await ui.confirmExternal?.(command, AUTOSKILLS_HANDOFF_NOTICE))) {
      warnings.push("Ejecución de autoskills cancelada");
    } else if (!catalogGateway.runInteractive) {
      const listed = await catalogGateway.list();
      if (listed.ok) catalog = listed.value;
      else warnings.push(listed.error.message);
    } else {
      ui.pauseForExternalProcess?.();
      try {
        const completed = await catalogGateway.runInteractive();
        if (completed.ok) render("info", "catalog", "Autoskills finalizó; continuando con la configuración del proyecto");
        else {
          const { message, cause } = completed.error;
          warnings.push(cause === undefined ? message : `${message}: ${cause}`);
        }
      } finally {
        ui.resumeAfterExternalProcess?.();
      }
    }
    return { catalog, catalogGateway, warnings };
  }

  private async checkRecovery(
    root: CanonicalPath,
    runId: RunId,
    requested: boolean,
    ui: UserInteraction,
    render: Render,
  ): Promise<ExecutionSummary | undefined> {
    const lookup = await this.dependencies.recoveryFactory?.(root).find(root);
    if (!lookup || lookup.kind === "none")
      return requested
        ? baseSummary(runId, "invalid-input", 2, ["No hay una transacción recuperable para la ruta seleccionada"])
        : undefined;

    if (lookup.kind === "corrupt") {
      render("error", "transaction", "Journal de transacción ilegible; se requiere revisión manual", { path: lookup.path });
      return {
        ...baseSummary(runId, "incomplete", 3, [
          `El journal de transacción no pudo leerse (${lookup.detail}); revisa el estado del proyecto manualmente`,
        ]),
        manualReviewPaths: [lookup.path as never],
      };
    }

    const { journal } = lookup;
    if (!requested && ui.confirmRecovery && !(await ui.confirmRecovery(journal)))
      return {
        ...baseSummary(runId, "cancelled", 0),
        warnings: [
          `Hay una transacción incompleta pendiente (${journal.runId}); vuelve a ejecutar con --recover para restaurar el estado previo`,
        ],
      };

    const recovery = await this.dependencies.transactionFactory(root).recover(journal);
    return this.recoverySummary(runId, recovery);
  }

  private recoverySummary(runId: RunId, recovery: RecoveryResult): ExecutionSummary {
    return {
      runId,
      status: recovery.status === "restored" ? "failed-recovered" : "incomplete",
      exitCode: recovery.exitCode,
      applied: [],
      skipped: [],
      warnings: [],
      errors: [...recovery.errors],
      recovery,
      manualReviewPaths: [...recovery.manualReviewPaths],
    };
  }

  private finish(summary: ExecutionSummary, render: Render): ExecutionSummary {
    const safeSummary = this.redactor.redact(summary) as ExecutionSummary;
    render(safeSummary.exitCode === 0 ? "info" : "error", "session", `Estado: ${safeSummary.status}`, {
      status: safeSummary.status,
      exitCode: safeSummary.exitCode,
      applied: safeSummary.applied,
      skipped: safeSummary.skipped,
      warnings: safeSummary.warnings,
      errors: safeSummary.errors,
      manualReviewPaths: safeSummary.manualReviewPaths,
    });
    return safeSummary;
  }
}

export const createSessionOrchestrator = (dependencies: SessionDependencies): SessionOrchestrator => new SessionOrchestrator(dependencies);
