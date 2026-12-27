import { EditSetup } from "../../domain/shared/ports.js";
import { createExecutionSummary } from "../../domain/observability/transaction-summary.js";
import { randomUUID } from "node:crypto";
import type {
  CanonicalPath,
  ApprovalPolicy,
  AutoSkillsGateway,
  ChangePlanner,
  Clock,
  ComponentDefinition,
  ProjectGateway,
  RecoveryJournal,
  RecoveryResult,
  Result,
  RunId,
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
import { AGENT_IDS, err, isRunMode, ok, parseRecognizedEvidence, SecretRedactor } from "../../domain/index.js";
import type { EvidenceError, ExitCode, Redactor } from "../../domain/index.js";
import type { AgentId } from "../../domain/index.js";
import type { ExecutionSummary, RedactedEvent } from "../../domain/observability/models.js";
import { ComponentInspectionProjection } from "./component-inspection.js";
import { aggregateDetections } from "../../domain/project/stack.js";
import { formatForPath } from "../../domain/project/evidence.js";
import { confirmStack, prepareSessionPlan } from "./session-planning.js";
import { createPlanPreview, fingerprintApproval } from "./plan-preview.js";
import { PlanningFileSnapshot } from "./planning-file-snapshot.js";
import { readProjectSelection, type ProjectSelection } from "./project-selection.js";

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
  readonly excludedComponents?: readonly string[];
  readonly projectComponents?: (root: CanonicalPath) => Promise<readonly ComponentDefinition[]>;
  readonly methodology?: (
    agents: AgentId[],
    read: (path: string) => Promise<string | undefined>,
    propose: (path: string, before: string | undefined, after: string) => void,
  ) => Promise<void>;
  readonly planningFileSystem?: (root: CanonicalPath) => ConstructorParameters<typeof PlanningFileSnapshot>[0];
  readonly projectionFactory: (
    root: CanonicalPath,
    agents?: readonly AgentId[],
    snapshot?: PlanningFileSnapshot,
  ) => ComponentInspectionProjection;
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
export const defaultPolicy: ScanPolicy = {
  maxFiles: 10_000,
  maxBytes: 500_000_000 as never,
  maxFileBytes: 2_000_000 as never,
  concurrency: 8,
  excludedDirectories: [],
};
export const AUTOSKILLS_HANDOFF_NOTICE = [
  "Autoskills runs independently.",
  "It may use the Internet and write files.",
  "Changes are outside the plan, journal, rollback and recovery. Repeated runs may change files.",
  "Terminal output is not redacted.",
  "Setup can continue after cancellation or failure.",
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
      // This file is an agent destination. Its basename also matches the Supabase detector.
      if (/(?:^|\/)\.codex\/config\.toml$/i.test(descriptor.path)) continue;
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

export { FileSystemRecoveryJournalReader } from "../../infrastructure/transaction/recovery-journal-reader.js";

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
      return this.finish(baseSummary(runId, "invalid-input", 2, ["Choose auto or manual mode"]), render);
    let requestedPath: string;
    try {
      requestedPath = input.targetPath ?? (await ui.chooseTarget());
    } catch (cause) {
      return this.finish(interactionFailure(runId, cause), render);
    }
    const validated = await this.dependencies.projectGateway.validateDirectory(requestedPath, {
      readOnly: input.planRequest !== undefined,
    });
    if (!validated.ok)
      return this.finish(baseSummary(runId, "invalid-input", 2, [`${validated.error.check}: ${validated.error.message}`]), render);
    const root = validated.value.root;
    render("info", "project", `Project ${validated.value.kind}: ${root}`, { projectFileCount: validated.value.projectFileCount });

    const recovery = await this.checkRecovery(root, runId, input.recover, ui, render, input.planRequest !== undefined);
    if (recovery) return this.finish(recovery, render);

    let analysis: StackAnalysis;
    try {
      const result = await this.dependencies.stackAnalyzer.analyze(root, this.policy);
      if (!result.ok) return this.finish(baseSummary(runId, "invalid-input", 2, [result.error.message]), render);
      analysis = result.value;
    } catch (cause) {
      return this.finish(baseSummary(runId, "invalid-input", 2, [messageOf(cause)]), render);
    }
    render("info", "stack", analysis.items.length === 0 ? "No supported stack detected" : "Stack detected", {
      items: analysis.items,
      conflicts: analysis.conflicts,
    });

    const snapshot = this.dependencies.planningFileSystem && new PlanningFileSnapshot(this.dependencies.planningFileSystem(root));
    try {
      const stack = await confirmStack(analysis, ui);
      const profile = snapshot && (await readProjectSelection(snapshot));
      const action = await ui.startSetup?.(
        root,
        input,
        profile?.before !== undefined,
        profile?.agents,
        profile?.components,
        profile?.data.manageMethodology === true,
      );
      if (action === "exit") return baseSummary(runId, "cancelled", 0);
      const options =
        action === "methodology"
          ? { ...input, mode: "auto" as const, methodology: profile?.data.manageMethodology !== true }
          : action === "check" || action === "agents"
            ? { ...input, mode: "auto" as const }
            : action === "components"
              ? { ...input, mode: "manual" as const }
              : input;
      const agents = await this.resolveAgents(root, options, ui, action === "agents" ? undefined : profile);
      if (agents !== undefined) render("info", "project", "Agents selected", { agents });
      const warnings: string[] = [];
      if (agents?.length === 0) {
        warnings.push("No agents selected. Nothing to configure.");
        if (input.planRequest === undefined && input.components === undefined)
          return this.finish(withAnalysis({ ...baseSummary(runId, "success", 0), warnings }, analysis), render);
      }

      const catalogContext =
        (!action || action === "setup") && input.planRequest === undefined && input.components === undefined
          ? await this.loadCatalog(root, ui, render)
          : undefined;
      warnings.push(...(catalogContext?.warnings ?? []));
      const prepared = await prepareSessionPlan(
        {
          explain: (message) => render("info", "catalog", message),
          root,
          runId,
          input: options,
          stack,
          agents,
          profile,
          snapshot,
          warnings,
          catalog: catalogContext?.catalog,
          now: () => this.clock.now(),
        },
        this.dependencies,
        ui,
      );
      if (prepared === undefined) return this.finish(withAnalysis({ ...baseSummary(runId, "success", 0), warnings }, analysis), render);

      if (
        action === "check" ||
        (ui.showCheck &&
          !prepared.omittedWork &&
          !prepared.plan.externalOperations.length &&
          prepared.plan.fileChanges.every((c) => c.action === "preserve" && c.conflict === "none"))
      ) {
        for (const warning of warnings) if (warning !== "Skipped autoskills") render("warn", "plan", warning, { warnings: [warning] });
        await ui.showCheck?.(prepared.plan);
        return baseSummary(runId, "success", 0);
      }
      const summary = await this.reviewAndApply(input, prepared, agents ?? [], warnings, ui, render, snapshot, catalogContext);
      return this.finish(withAnalysis(summary, analysis), render);
    } catch (cause) {
      if (cause instanceof EditSetup) return this.run(input, ui);
      const failure =
        input.planRequest === undefined ? interactionFailure(runId, cause) : baseSummary(runId, "invalid-input", 2, [messageOf(cause)]);
      return this.finish(withAnalysis(failure, analysis), render);
    }
  }

  private async reviewAndApply(
    input: SessionInput,
    prepared: NonNullable<Awaited<ReturnType<typeof prepareSessionPlan>>>,
    agents: readonly AgentId[],
    warnings: readonly string[],
    ui: UserInteraction,
    render: Render,
    snapshot: PlanningFileSnapshot | undefined,
    context: Awaited<ReturnType<SessionOrchestrator["loadCatalog"]>> | undefined,
  ): Promise<ExecutionSummary> {
    const { plan, fileContents, selectedIds, omittedWork } = prepared;
    const runId = plan.runId;
    const request = input.planRequest;
    const preview = request && (await createPlanPreview(plan, agents, selectedIds, snapshot, fileContents, this.redactor, omittedWork));
    if (preview !== undefined && request !== undefined) {
      if (request.fingerprint === undefined)
        return { ...baseSummary(runId, "preview", request.check && preview.pending ? 1 : 0), warnings, preview };
      if (request.fingerprint !== preview.fingerprint)
        return baseSummary(runId, "invalid-input", 2, ["The fingerprint changed. Preview the plan again."]);
    } else {
      render("info", "plan", "Plan ready", {
        planHash: plan.planHash,
        fileChanges: plan.fileChanges,
        externalOperations: plan.externalOperations,
      });
    }

    const decisions = preview === undefined ? await ui.reviewPlan(plan) : fingerprintApproval(plan);
    const declined = () => ({
      ...baseSummary(runId, "cancelled", 0),
      warnings: [...warnings, "Setup cancelled"],
    });
    if (
      !decisions.globalApproved &&
      plan.fileChanges.some((change) => change.conflict === "none" && (change.action === "create" || change.action === "modify")) &&
      plan.externalOperations.length === 0
    )
      return declined();
    const approved = this.dependencies.approvalPolicy.evaluate(plan, decisions);
    if (!approved.ok) {
      if (approved.error.code === "MISSING_APPROVAL" && !decisions.globalApproved) return declined();
      return baseSummary(runId, "invalid-input", 2, [approved.error.message]);
    }
    if (snapshot !== undefined && !(await snapshot.stillCurrent()))
      return baseSummary(runId, "invalid-input", 2, ["Files changed during review. Preview the plan again."]);
    const { approvedFileChangeIds, approvedExternalOperationIds } = approved.value;
    if (preview !== undefined && approvedFileChangeIds.length === 0 && approvedExternalOperationIds.length === 0)
      return {
        ...baseSummary(runId, "success", 0),
        skipped: plan.fileChanges.filter((change) => change.action !== "preserve" || change.conflict !== "none").map(({ id }) => id),
        warnings,
        preview,
      };

    const transaction = this.dependencies.transactionFactory(plan.root, {
      plan: approved.value,
      fileContents,
      ...(context?.catalog === undefined ? {} : { catalog: context.catalog }),
      ...(context?.catalogGateway === undefined ? {} : { catalogGateway: context.catalogGateway }),
    });
    const result = await transaction.apply(approved.value, new AbortController().signal);
    const summary = createExecutionSummary(runId, result);
    const pending =
      result.status === "committed" ? omittedWork || plan.fileChanges.some(({ conflict }) => conflict !== "none") : preview?.pending;
    return {
      ...summary,
      warnings: [...warnings, ...summary.warnings],
      ...(preview === undefined ? {} : { preview: { ...preview, requiresApproval: false, pending: pending ?? preview.pending } }),
    };
  }

  private async resolveAgents(
    root: CanonicalPath,
    input: SessionInput,
    ui: UserInteraction,
    profile?: ProjectSelection,
  ): Promise<readonly AgentId[] | undefined> {
    const normalize = (values: readonly string[]): readonly AgentId[] => {
      const requested = new Set(values.map((value) => value.trim().toLowerCase()));
      return AGENT_IDS.filter((agent) => requested.has(agent));
    };
    if (input.agents !== undefined) {
      const unknown = input.agents.filter((agent) => !AGENT_IDS.includes(agent));
      if (unknown.length > 0) throw new Error(`Unknown agent: ${unknown.join(", ")}. Valid agents are ${AGENT_IDS.join(", ")}`);
      return normalize(input.agents);
    }
    if (profile?.agents !== undefined) return profile.agents;
    if (ui.chooseAgents === undefined && this.dependencies.agentDetector === undefined && input.planRequest === undefined) return undefined;
    const detected = normalize((await this.dependencies.agentDetector?.(root)) ?? []);
    return ui.chooseAgents === undefined ? detected : normalize(await ui.chooseAgents({ candidates: AGENT_IDS, detected }));
  }

  private async loadCatalog(root: CanonicalPath, ui: UserInteraction, render: Render) {
    const catalogGateway = this.dependencies.catalogFactory?.(root);
    const warnings: string[] = [];
    let catalog: CatalogSnapshot | undefined;
    if (!catalogGateway) return { catalog, catalogGateway, warnings };

    const command = ["npx", "--yes", "autoskills"] as const;
    if (!(await ui.confirmExternal?.(command, AUTOSKILLS_HANDOFF_NOTICE))) {
      warnings.push("Skipped autoskills");
    } else if (!catalogGateway.runInteractive) {
      const listed = await catalogGateway.list();
      if (listed.ok) catalog = listed.value;
      else warnings.push(listed.error.message);
    } else {
      ui.pauseForExternalProcess?.();
      try {
        const completed = await catalogGateway.runInteractive();
        if (completed.ok) render("info", "catalog", "Autoskills finished. Resuming setup.");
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
    readOnly: boolean,
  ): Promise<ExecutionSummary | undefined> {
    const lookup = await this.dependencies.recoveryFactory?.(root).find(root);
    if (!lookup || lookup.kind === "none")
      return requested ? baseSummary(runId, "invalid-input", 2, ["No recoverable transaction found in this folder"]) : undefined;

    if (lookup.kind === "corrupt") {
      render("error", "transaction", "Unreadable transaction journal. Manual review required.", { path: lookup.path });
      return {
        ...baseSummary(runId, "incomplete", 3, [`Cannot read transaction journal (${lookup.detail}). Review project files manually.`]),
        manualReviewPaths: [lookup.path as never],
      };
    }

    const { journal } = lookup;
    if (readOnly) return baseSummary(runId, "incomplete", 3, ["Interrupted setup. Run --recover before continuing."]);
    if (!requested && ui.confirmRecovery && !(await ui.confirmRecovery(journal)))
      return {
        ...baseSummary(runId, "cancelled", 0),
        warnings: [`Interrupted setup (${journal.runId}). Run --recover to restore previous files.`],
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
    render(safeSummary.exitCode === 0 ? "info" : "error", "session", `Status: ${safeSummary.status}`, {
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
