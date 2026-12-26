import type { CanonicalPath, RecoveryJournal, RunId, SafeProjectPath } from "../../domain/index.js";
import type { AtomicFileSystemPort } from "./filesystem.js";
import { jsonBytes, readIfPresent, readJson, writeDurable } from "./filesystem.js";
import { backupPath, backupsPath, journalPath, runPath, TRANSACTION_ROOT } from "./paths.js";
import { validateJournal } from "./validation.js";

export const isTerminal = (journal: RecoveryJournal): boolean =>
  journal.phase === "committed" || journal.phase === "rolled-back" || journal.phase === "undone";

export type CompletedJournal = RecoveryJournal & { readonly completion: NonNullable<RecoveryJournal["completion"]> };

export const completedJournals = (journals: readonly RecoveryJournal[]): CompletedJournal[] =>
  journals
    .filter((journal): journal is CompletedJournal => journal.completion !== undefined && journal.pruning !== true && isTerminal(journal))
    .sort((left, right) => right.completion.order - left.completion.order || right.runId.localeCompare(left.runId));

export const DEFAULT_HISTORY_RETENTION = 20;

export const historyRetention = (value: number | undefined, environment = process.env.AUTO_AI_SETUP_HISTORY_RETENTION): number => {
  const count = value ?? (environment === undefined || environment === "" ? DEFAULT_HISTORY_RETENTION : Number(environment));
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("La retención del historial debe ser un entero no negativo");
  return count;
};

export class JournalReadError extends Error {
  public constructor(
    public readonly path: SafeProjectPath,
    message: string,
  ) {
    super(message);
  }
}

export class TransactionJournalStore {
  public constructor(private readonly fileSystem: AtomicFileSystemPort) {}

  public async *list(root: CanonicalPath): AsyncIterable<RecoveryJournal> {
    if (this.fileSystem.transactionRoot !== undefined && this.fileSystem.transactionRoot !== root)
      throw new JournalReadError(TRANSACTION_ROOT, "La raíz del diario no coincide con el sistema de archivos");
    let paths: readonly SafeProjectPath[];
    try {
      if (this.fileSystem.listTransactionJournals === undefined)
        throw new Error("El sistema de archivos no admite búsqueda directa de diarios");
      paths = await this.fileSystem.listTransactionJournals();
    } catch {
      throw new JournalReadError(TRANSACTION_ROOT, "No se pudo consultar el directorio de transacciones");
    }
    for (const path of paths) {
      const journal = await this.readPath(root, path);
      if (journal !== undefined) yield journal;
    }
  }

  public async read(root: CanonicalPath, runId: RunId): Promise<RecoveryJournal | undefined> {
    return this.readPath(root, journalPath(runId));
  }

  public async save(journal: RecoveryJournal): Promise<void> {
    const invalid = validateJournal(journal);
    if (invalid !== undefined) throw new Error(invalid);
    const result = await writeDurable(this.fileSystem, journalPath(journal.runId), jsonBytes(journal));
    if (!result.ok) throw new Error(result.error.message);
  }

  public async backup(runId: RunId, index: number, bytes: Uint8Array): Promise<void> {
    const result = await writeDurable(this.fileSystem, backupPath(runId, index), bytes);
    if (!result.ok) throw new Error(result.error.message);
  }

  public async discard(journal: RecoveryJournal): Promise<void> {
    if (!isTerminal(journal) || journal.manualReviewPaths.length !== 0) return;
    if (journal.completion !== undefined && journal.pruning !== true) await this.save({ ...journal, pruning: true });
    for (let index = 0; index < journal.entries.length; index++) {
      const removed = await this.fileSystem.remove(backupPath(journal.runId, index));
      if (!removed.ok) throw new Error(removed.error.message);
    }
    const removed = await this.fileSystem.remove(journalPath(journal.runId));
    if (!removed.ok) throw new Error(removed.error.message);
    await this.fileSystem.removeDirectory?.(backupsPath(journal.runId));
    await this.fileSystem.removeDirectory?.(runPath(journal.runId));
  }

  public async prune(journals: readonly RecoveryJournal[], retain: number): Promise<string[]> {
    const expired = [
      ...journals.filter((journal) => journal.completion === undefined || journal.pruning === true),
      ...completedJournals(journals).slice(retain),
    ];
    const warnings: string[] = [];
    for (const journal of expired) {
      try {
        await this.discard(journal);
      } catch (cause) {
        warnings.push(cause instanceof Error ? cause.message : String(cause));
      }
    }
    return warnings;
  }

  private async readPath(root: CanonicalPath, path: SafeProjectPath): Promise<RecoveryJournal | undefined> {
    let value: unknown;
    try {
      const bytes = await readIfPresent(this.fileSystem, path);
      if (bytes === undefined) return undefined;
      value = readJson(bytes);
    } catch {
      throw new JournalReadError(path, "No se pudo leer el diario de transacción");
    }
    const invalid = validateJournal(value);
    if (invalid !== undefined) throw new JournalReadError(path, invalid);
    const journal = value as RecoveryJournal;
    if (journal.root !== root || journalPath(journal.runId) !== path)
      throw new JournalReadError(path, "El diario no coincide con su raíz o directorio");
    return journal;
  }
}
