import { randomUUID } from "node:crypto";
import type { CanonicalPath, RecoveryJournal, RunId, SafeProjectPath } from "../../domain/index.js";
import type { AtomicFileSystemPort } from "./filesystem.js";
import { digest, jsonBytes, textError } from "./filesystem.js";
import type { CompletedJournal } from "./journal-store.js";
import { completedJournals, isTerminal, TransactionJournalStore } from "./journal-store.js";
import { withTransactionLock } from "./lock.js";
import { attemptedEntries, checkedBackup, currentDigest, finishReversal } from "./recovery.js";

const operations = (journal: RecoveryJournal) => [
  ...journal.entries
    .filter(({ status }) => status === "committed" || status === "applying" || status === "restored")
    .map(({ operationId, destination, prior }) => ({ operationId, destination, action: prior.existed ? "modify" : "create" })),
  ...(journal.externalEffects ?? []).map(({ operationId, destination }) => ({ operationId, destination, action: "external" })),
];

const summarize = (journal: CompletedJournal) => ({
  runId: journal.runId,
  status: journal.phase,
  completedAt: journal.completion.completedAt,
  ...(journal.completion.undoneAt === undefined ? {} : { undoneAt: journal.completion.undoneAt }),
  operations: operations(journal),
});

interface HistoryResponse {
  readonly status: string;
  readonly exitCode: 0 | 2 | 3;
  readonly errors?: readonly string[];
  readonly manualReviewPaths?: readonly SafeProjectPath[];
}

export class TransactionHistory {
  private readonly store: TransactionJournalStore;

  public constructor(
    private readonly fs: AtomicFileSystemPort,
    private readonly root: CanonicalPath,
    private readonly now = () => new Date().toISOString(),
  ) {
    this.store = new TransactionJournalStore(fs);
  }

  public async list() {
    return completedJournals(await this.readJournals()).map(summarize);
  }

  public async undoLast(fingerprint?: string): Promise<HistoryResponse & Record<string, unknown>> {
    try {
      if (fingerprint === undefined) return await this.undo();
      return await withTransactionLock(this.fs, this.root, randomUUID() as RunId, () => this.undo(fingerprint));
    } catch (cause) {
      return { status: "incomplete", exitCode: 3, errors: [textError(cause)] };
    }
  }

  private async undo(approved?: string): Promise<HistoryResponse & Record<string, unknown>> {
    const journals = await this.readJournals();
    if (journals.some((journal) => !isTerminal(journal) || journal.manualReviewPaths.length > 0))
      return { status: "blocked", exitCode: 3, errors: ["A transaction needs recovery or review"] };
    const last = completedJournals(journals).find((journal) => journal.phase === "committed");
    if (last === undefined) return { status: "empty", exitCode: 2, errors: ["No saved transaction to undo"] };

    const runId = last.runId;
    const entries = attemptedEntries(last);
    const changes = entries
      .map(({ operationId, destination, prior }) => ({
        operationId,
        destination,
        action: prior.existed ? "restore" : "remove",
      }))
      .reverse();
    const manualReviewPaths = (last.externalEffects ?? []).map((operation) => operation.destination);
    const errors = manualReviewPaths.length === 0 ? [] : ["Review external operations manually before undoing this transaction"];
    const fingerprint = digest(
      jsonBytes({
        purpose: "undo-last-v1",
        root: this.root,
        runId,
        planHash: last.planHash,
        completion: last.completion,
        entries,
        changes,
      }),
    );
    if (approved !== undefined && approved !== fingerprint)
      return {
        status: "stale",
        exitCode: 2,
        runId,
        errors: ["Fingerprint mismatch. Preview the latest transaction again."],
      };
    for (const entry of entries) {
      try {
        if ((await currentDigest(this.fs, entry.destination)) !== entry.desiredDigest)
          throw new Error(`File changed since setup: ${entry.destination}`);
        await checkedBackup(this.fs, entry);
      } catch (cause) {
        manualReviewPaths.push(entry.destination);
        errors.push(textError(cause));
      }
    }
    if (errors.length > 0) return { status: "blocked", exitCode: 3, runId, changes, errors, manualReviewPaths };
    if (approved === undefined) return { status: "preview", exitCode: 0, runId, changes, fingerprint };

    const reversing: RecoveryJournal = { ...last, phase: "undoing" };
    await this.store.save(reversing);
    const result = await finishReversal(this.fs, this.store, reversing, this.now);
    const complete = result.journal.phase === "undone";
    return {
      status: complete ? "undone" : "incomplete",
      exitCode: complete ? 0 : 3,
      runId,
      restored: result.restored,
      manualReviewPaths: result.journal.manualReviewPaths,
      errors: result.errors,
    };
  }

  private async readJournals(): Promise<RecoveryJournal[]> {
    const journals: RecoveryJournal[] = [];
    for await (const journal of this.store.list(this.root)) journals.push(journal);
    return journals;
  }
}
