import type {
  ApprovedPlan,
  CommitReceipt,
  ComponentDefinition,
  FileChange,
  JournalEntry,
  ManagedState,
  PreparedOperation,
  RecoveryJournal,
  RecoveryResult,
  Result,
  SafeProjectPath,
  Sha256,
  SkillOwnershipStore,
  TransactionEngine,
  TransactionOperation,
  TransactionResult,
  TxContext,
} from "../../domain/index.js";
import { err, mergeManagedState, ok } from "../../domain/index.js";
import type { ExternalOperation } from "../../domain/planning/models.js";
import type { AtomicFileSystemPort } from "./filesystem.js";
import { digest, failure, readIfPresent, textError, writeDurable } from "./filesystem.js";
import { completedJournals, historyRetention, isTerminal, TransactionJournalStore } from "./journal-store.js";
import { withTransactionLock } from "./lock.js";
import { backupPath, MANAGED_STATE_DESTINATION, MANAGED_STATE_OPERATION } from "./paths.js";
import { attemptedEntries, currentDigest, finishReversal, priorDigest, recoverTransaction } from "./recovery.js";
import { validatePlan } from "./validation.js";

export type { AtomicFileSystemPort } from "./filesystem.js";

interface TransactionStateStore extends SkillOwnershipStore {
  encodeTransactional?(state: ManagedState): Result<Uint8Array>;
}

export interface TransactionEngineOptions {
  readonly fileSystem: AtomicFileSystemPort;
  readonly stateStore?: TransactionStateStore;
  readonly operations?: ReadonlyMap<string, TransactionOperation>;
  readonly fileContents?: ReadonlyMap<string, Uint8Array>;
  readonly componentDefinitions?: readonly ComponentDefinition[];
  readonly now?: () => string;
  readonly historyRetention?: number;
}

interface PreparedItem {
  readonly operation: TransactionOperation;
  readonly prepared: PreparedOperation;
  readonly journalIndex?: number;
}

const incomplete = (error: string): TransactionResult => ({
  status: "incomplete",
  exitCode: 3,
  applied: [],
  skipped: [],
  warnings: [],
  errors: [error],
  manualReviewPaths: [],
});

const cancelled = (): TransactionResult => ({
  status: "rolled-back",
  exitCode: 0,
  applied: [],
  skipped: [],
  warnings: ["Execution cancelled before prepare"],
  errors: [],
  manualReviewPaths: [],
});

export class PersistentTransactionEngine implements TransactionEngine {
  private readonly fileSystem: AtomicFileSystemPort;
  private readonly store: TransactionJournalStore;
  private readonly now: () => string;
  private readonly operations: ReadonlyMap<string, TransactionOperation>;
  private readonly contents: ReadonlyMap<string, Uint8Array>;

  public constructor(private readonly options: TransactionEngineOptions) {
    this.fileSystem = options.fileSystem;
    this.store = new TransactionJournalStore(options.fileSystem);
    this.now = options.now ?? (() => new Date().toISOString());
    this.operations = options.operations ?? new Map();
    this.contents = options.fileContents ?? new Map();
  }

  public async apply(plan: ApprovedPlan, signal: AbortSignal): Promise<TransactionResult> {
    try {
      const invalid = validatePlan(plan);
      if (invalid !== undefined) return incomplete(invalid);
      if (signal.aborted) return cancelled();
      const retention = historyRetention(this.options.historyRetention);
      return await withTransactionLock(this.fileSystem, plan.root, plan.runId, async () => {
        const existing: RecoveryJournal[] = [];
        for await (const journal of this.store.list(plan.root)) {
          if (!isTerminal(journal) || journal.manualReviewPaths.length > 0)
            return incomplete("Hay un diario pendiente de recuperación: " + journal.runId);
          if (journal.runId.toLowerCase() === plan.runId.toLowerCase()) {
            if (journal.phase !== "rolled-back") return incomplete("El ID de ejecución ya tiene un diario");
            await this.store.discard(journal);
            continue;
          }
          existing.push(journal);
        }
        if (signal.aborted) return cancelled();
        await this.validatePlanContainment(plan);
        return this.execute(plan, signal, existing, retention);
      });
    } catch (cause) {
      return incomplete(textError(cause));
    }
  }

  public recover(journal: RecoveryJournal): Promise<RecoveryResult> {
    return recoverTransaction(this.fileSystem, this.store, journal, this.now);
  }

  private async execute(
    plan: ApprovedPlan,
    signal: AbortSignal,
    existing: readonly RecoveryJournal[],
    retention: number,
  ): Promise<TransactionResult> {
    const approved = new Set(plan.approvedFileChangeIds);
    const changes = plan.fileChanges
      .filter((change) => approved.has(change.id) && change.action !== "preserve" && change.action !== "skip")
      .sort((a, b) => a.destination.localeCompare(b.destination) || a.id.localeCompare(b.id));
    const entries: JournalEntry[] = changes.map((change) => {
      const content = this.contents.get(change.id);
      return {
        operationId: change.id,
        destination: change.destination,
        prior: { existed: false },
        desiredDigest: change.afterDigest ?? (content === undefined ? ("" as Sha256) : digest(content)),
        status: "pending",
      };
    });
    const stateIndex = entries.length;
    if (this.options.stateStore?.encodeTransactional !== undefined) {
      entries.push({
        operationId: MANAGED_STATE_OPERATION,
        destination: MANAGED_STATE_DESTINATION,
        prior: { existed: false },
        desiredDigest: "" as Sha256,
        status: "pending",
      });
    }
    let journal: RecoveryJournal = {
      schemaVersion: 1,
      runId: plan.runId,
      root: plan.root,
      planHash: plan.planHash,
      phase: "preparing",
      entries,
      trackAttempts: true,
      manualReviewPaths: [],
    };
    await this.store.save(journal);
    const receipts: CommitReceipt[] = [];
    try {
      const prepared = await this.prepare(plan, changes, entries, signal);
      const ownership = await this.prepareOwnership(plan, changes, entries, stateIndex);
      if (ownership !== undefined) prepared.push(ownership);
      if (signal.aborted) throw new Error("Execution cancelled during prepare");
      journal = { ...journal, phase: "committing" };
      await this.store.save(journal);
      for (const item of prepared) {
        if (signal.aborted) throw new Error("Execution cancelled during commit");
        if (item.journalIndex === undefined) {
          const { operationId, destination } = item.prepared;
          journal = { ...journal, externalEffects: [...(journal.externalEffects ?? []), { operationId, destination }] };
        } else {
          const entry = entries[item.journalIndex]!;
          if ((await currentDigest(this.fileSystem, entry.destination)) !== priorDigest(entry))
            throw new Error("Cambio posterior en " + entry.destination);
          entries[item.journalIndex] = { ...entry, status: "applying" };
        }
        await this.store.save(journal);
        const receipt = await item.operation.commit(item.prepared);
        if (!receipt.ok) throw new Error(receipt.error.message);
        if (receipt.value.operationId !== item.prepared.operationId || receipt.value.destination !== item.prepared.destination)
          throw new Error("El resultado de la operación no coincide con el plan");
        receipts.push(receipt.value);
        if (
          item.prepared.desiredDigest !== undefined &&
          (await currentDigest(this.fileSystem, item.prepared.destination)) !== item.prepared.desiredDigest
        )
          throw new Error("Committed digest mismatch at " + item.prepared.destination);
        if (item.journalIndex !== undefined) {
          const entry = entries[item.journalIndex]!;
          entries[item.journalIndex] = { ...entry, status: "committed" };
        }
      }
      const history = completedJournals(existing);
      const changed = receipts.length > 0;
      const committed: RecoveryJournal = {
        ...journal,
        phase: "committed",
        ...(changed && retention > 0 ? { completion: { order: (history[0]?.completion.order ?? 0) + 1, completedAt: this.now() } } : {}),
      };
      await this.store.save(committed);
      const warnings = await this.store.prune([committed, ...existing], retention);
      const applied = receipts.map((receipt) => receipt.operationId).filter((id) => id !== MANAGED_STATE_OPERATION);
      const appliedSet = new Set(applied);
      const skipped = [...plan.fileChanges, ...plan.externalOperations]
        .map((operation) => operation.id)
        .filter((id) => !appliedSet.has(id))
        .sort();
      return { status: "committed", exitCode: 0, applied, skipped, warnings, errors: [], manualReviewPaths: [] };
    } catch (cause) {
      return this.rollback(journal, receipts, textError(cause), signal.aborted);
    }
  }

  private async prepare(
    plan: ApprovedPlan,
    changes: readonly FileChange[],
    entries: JournalEntry[],
    signal: AbortSignal,
  ): Promise<PreparedItem[]> {
    const prepared: PreparedItem[] = [];
    for (const [index, change] of changes.entries()) {
      if (signal.aborted) throw new Error("Execution cancelled during prepare");
      const bytes = await readIfPresent(this.fileSystem, change.destination);
      const prior = bytes === undefined ? undefined : digest(bytes);
      const entry = entries[index]!;
      if (entry.desiredDigest === prior) continue;
      if (
        (bytes === undefined && (change.action === "modify" || change.beforeDigest !== undefined)) ||
        (bytes !== undefined && (change.action === "create" || (change.beforeDigest !== undefined && prior !== change.beforeDigest)))
      )
        throw new Error("File precondition failed for " + change.destination);
      const content = this.contents.get(change.id);
      const operation =
        this.operations.get(change.id) ??
        (content === undefined ? undefined : new ContentFileOperation(this.fileSystem, change, content.slice()));
      const item = await this.prepareOperation(operation, change.id, change.destination, { plan, signal });
      const expected = item.prepared.desiredDigest ?? (entry.desiredDigest === "" ? undefined : entry.desiredDigest);
      if (expected === undefined || (entry.desiredDigest !== "" && entry.desiredDigest !== expected))
        throw new Error("Prepared digest does not match the approved digest for " + change.id);
      entries[index] = await this.snapshot(plan, { ...entry, desiredDigest: expected }, index, bytes);
      prepared.push({ ...item, prepared: { ...item.prepared, desiredDigest: expected }, journalIndex: index });
    }
    const externalIds = new Set(plan.approvedExternalOperationIds);
    const external = plan.externalOperations
      .filter((operation) => externalIds.has(operation.id))
      .sort((a, b) => a.destination.localeCompare(b.destination) || a.id.localeCompare(b.id));
    for (const operation of external) {
      if (signal.aborted) throw new Error("Execution cancelled during prepare");
      if (await this.externalEquivalent(operation)) continue;
      prepared.push(await this.prepareOperation(this.operations.get(operation.id), operation.id, operation.destination, { plan, signal }));
    }
    return prepared;
  }

  private async prepareOperation(
    operation: TransactionOperation | undefined,
    id: string,
    destination: SafeProjectPath,
    context: TxContext,
  ): Promise<PreparedItem> {
    if (operation === undefined) throw new Error("No approved operation implementation exists for " + id);
    const prepared = await operation.prepare(context);
    if (!prepared.ok) throw new Error(prepared.error.message);
    if (prepared.value.operationId !== id || prepared.value.destination !== destination)
      throw new Error("Prepared operation does not match the approved operation " + id);
    const verified = await operation.verify(prepared.value);
    if (!verified.ok) throw new Error(verified.error.message);
    return { operation, prepared: prepared.value };
  }

  private async snapshot(plan: ApprovedPlan, entry: JournalEntry, index: number, bytes: Uint8Array | undefined): Promise<JournalEntry> {
    if (bytes === undefined) return entry;
    await this.store.backup(plan.runId, index, bytes);
    return {
      ...entry,
      status: "backed-up",
      prior: { existed: true, digest: digest(bytes), backupPath: backupPath(plan.runId, index) },
    };
  }

  private async externalEquivalent(operation: ExternalOperation): Promise<boolean> {
    if (operation.expectedFiles.length === 0) return false;
    for (const expected of operation.expectedFiles) {
      if ((await currentDigest(this.fileSystem, expected.path as SafeProjectPath)) !== expected.sha256) return false;
    }
    return true;
  }

  private async prepareOwnership(
    plan: ApprovedPlan,
    changes: readonly FileChange[],
    entries: JournalEntry[],
    index: number,
  ): Promise<PreparedItem | undefined> {
    const stateStore = this.options.stateStore;
    if (stateStore === undefined || changes.length === 0) return undefined;
    const prior =
      stateStore.encodeTransactional === undefined ? undefined : await readIfPresent(this.fileSystem, MANAGED_STATE_DESTINATION);
    const loaded = await stateStore.load();
    if (!loaded.ok) throw new Error(loaded.error.message);
    const state = this.managedState(plan, changes, loaded.value);
    if (JSON.stringify(state.components) === JSON.stringify(loaded.value?.components)) return undefined;
    if (stateStore.encodeTransactional === undefined) {
      const prepared = { operationId: MANAGED_STATE_OPERATION, destination: MANAGED_STATE_DESTINATION };
      const operation: TransactionOperation = {
        prepare: async () => ok(prepared),
        verify: async () => ok(undefined),
        commit: async () => {
          const saved = await stateStore.save(state);
          return saved.ok ? ok({ ...prepared, created: loaded.value === undefined }) : saved;
        },
        rollback: async () => err(failure("El almacén de estado requiere revisión manual", "VERIFY_FAILED")),
      };
      return { operation, prepared };
    }
    const encoded = stateStore.encodeTransactional(state);
    if (!encoded.ok) throw new Error(encoded.error.message);
    const desiredDigest = digest(encoded.value);
    const prepared = { operationId: MANAGED_STATE_OPERATION, destination: MANAGED_STATE_DESTINATION, desiredDigest };
    entries[index] = await this.snapshot(plan, { ...entries[index]!, desiredDigest }, index, prior);
    const operation: TransactionOperation = {
      prepare: async () => ok(prepared),
      verify: async () => ok(undefined),
      commit: async () => {
        const saved = await writeDurable(this.fileSystem, prepared.destination, encoded.value);
        return saved.ok ? ok({ ...prepared, created: prior === undefined }) : saved;
      },
      rollback: async () => ok(undefined),
    };
    return { operation, prepared, journalIndex: index };
  }

  private managedState(plan: ApprovedPlan, changes: readonly FileChange[], previous: ManagedState | undefined): ManagedState {
    const definitions = new Map((this.options.componentDefinitions ?? []).map((component) => [String(component.id), component]));
    const records = new Map<
      string,
      { component: Pick<ComponentDefinition, "id" | "type" | "source">; destinations: SafeProjectPath[]; contentDigest: Sha256 }
    >();
    for (const change of changes) {
      const content = this.contents.get(change.id);
      for (const id of change.componentIds ?? [change.componentId]) {
        const definition = definitions.get(String(id));
        const known = Object.entries(previous?.components ?? {}).find(([key]) => key.endsWith(":" + id))?.[1];
        const type = definition?.type ?? known?.type ?? "agent-command";
        const source = definition?.source ?? { kind: "builtin" as const, origin: change.origin ?? "plan" };
        const key = type + ":" + id;
        const existing = records.get(key);
        records.set(key, {
          component: { id, type, source },
          destinations: [...(existing?.destinations ?? []), change.destination],
          contentDigest:
            change.afterDigest ?? (content === undefined ? (existing?.contentDigest ?? ("0".repeat(64) as Sha256)) : digest(content)),
        });
      }
    }
    return mergeManagedState(previous, [...records.values()], plan.runId);
  }

  private async rollback(
    journal: RecoveryJournal,
    receipts: readonly CommitReceipt[],
    reason: string,
    wasCancelled: boolean,
  ): Promise<TransactionResult> {
    const errors = [reason];
    const externalEffects = [...(journal.externalEffects ?? [])];
    for (const receipt of [...receipts].reverse()) {
      const position = externalEffects.findIndex((effect) => effect.operationId === receipt.operationId);
      const operation = this.operations.get(receipt.operationId);
      if (position === -1 || operation === undefined) continue;
      try {
        const result = await operation.rollback(receipt);
        if (result.ok) externalEffects.splice(position, 1);
        else errors.push(result.error.message);
      } catch (cause) {
        errors.push(textError(cause));
      }
    }
    const reversing: RecoveryJournal = { ...journal, phase: "rolling-back", externalEffects };
    const result = await finishReversal(this.fileSystem, this.store, reversing, this.now, attemptedEntries(journal));
    const complete = isTerminal(result.journal);
    return {
      status: complete ? "rolled-back" : "incomplete",
      exitCode: complete ? (wasCancelled ? 0 : 1) : 3,
      applied: complete ? [] : receipts.map((receipt) => receipt.operationId).filter((id) => id !== MANAGED_STATE_OPERATION),
      skipped: [],
      warnings: wasCancelled ? ["Execution cancelled"] : [],
      errors: [...errors, ...result.errors],
      manualReviewPaths: result.journal.manualReviewPaths,
      journal: result.journal,
    };
  }

  private async validatePlanContainment(plan: ApprovedPlan): Promise<void> {
    const paths = new Set<SafeProjectPath>(plan.fileChanges.map((change) => change.destination));
    for (const operation of plan.externalOperations) {
      paths.add(operation.destination);
      for (const expected of operation.expectedFiles) paths.add(expected.path as SafeProjectPath);
    }
    for (const path of paths) {
      const checked = await this.fileSystem.validateContained?.(path);
      if (checked?.ok === false) throw new Error("Unsafe planned destination " + path + ": " + checked.error.message);
    }
  }
}

export class ContentFileOperation implements TransactionOperation {
  public constructor(
    private readonly fileSystem: AtomicFileSystemPort,
    private readonly change: FileChange,
    private readonly content: Uint8Array,
  ) {}
  public async prepare(signalContext: TxContext): Promise<Result<PreparedOperation>> {
    if (signalContext.signal.aborted) return err(failure("Execution cancelled during prepare"));
    return ok({ operationId: this.change.id, destination: this.change.destination, desiredDigest: digest(this.content) });
  }
  public async verify(prepared: PreparedOperation): Promise<Result<void>> {
    return prepared.desiredDigest === digest(this.content)
      ? ok(undefined)
      : err(failure(`Prepared content digest mismatch for ${this.change.id}`, "VERIFY_FAILED"));
  }
  public async commit(prepared: PreparedOperation): Promise<Result<CommitReceipt>> {
    const written =
      this.fileSystem.writeAtomic !== undefined
        ? await this.fileSystem.writeAtomic(prepared.destination, this.content.slice())
        : await this.fileSystem.write(prepared.destination, this.content.slice());
    if (!written.ok) return written;
    if (this.fileSystem.fsync !== undefined) {
      const synced = await this.fileSystem.fsync(prepared.destination);
      if (!synced.ok) return synced;
    }
    return ok({ operationId: prepared.operationId, destination: prepared.destination, created: this.change.action === "create" });
  }
  public async rollback(receipt: CommitReceipt): Promise<Result<void>> {
    void receipt;
    return ok(undefined);
  }
}

export const createTransactionEngine = (options: TransactionEngineOptions): PersistentTransactionEngine =>
  new PersistentTransactionEngine(options);
export const RecoverableTransactionEngine = PersistentTransactionEngine;
