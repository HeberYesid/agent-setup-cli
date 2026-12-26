import type { JournalEntry, RecoveryJournal, RecoveryResult, SafeProjectPath } from "../../domain/index.js";
import type { AtomicFileSystemPort } from "./filesystem.js";
import { digest, readIfPresent, textError, writeDurable } from "./filesystem.js";
import { isTerminal, TransactionJournalStore } from "./journal-store.js";
import { withTransactionLock } from "./lock.js";
import { validateJournal } from "./validation.js";

export const currentDigest = async (fs: AtomicFileSystemPort, path: SafeProjectPath) => {
  const bytes = await readIfPresent(fs, path);
  return bytes === undefined ? undefined : digest(bytes);
};

export const priorDigest = (entry: JournalEntry) => (entry.prior.existed ? entry.prior.digest : undefined);

export const checkedBackup = async (fs: AtomicFileSystemPort, entry: JournalEntry): Promise<Uint8Array | undefined> => {
  if (!entry.prior.existed) return undefined;
  const bytes = await readIfPresent(fs, entry.prior.backupPath);
  if (bytes === undefined || digest(bytes) !== entry.prior.digest) throw new Error(`Respaldo ausente o alterado para ${entry.destination}`);
  return bytes;
};

export const attemptedEntries = (journal: RecoveryJournal): readonly JournalEntry[] => {
  if (journal.phase === "preparing" || journal.phase === "prepared") return [];
  if (journal.trackAttempts !== true) return journal.entries;
  return journal.entries.filter((entry) => ["applying", "committed", "failed"].includes(entry.status));
};

export const restoreEntries = async (
  fs: AtomicFileSystemPort,
  entries: readonly JournalEntry[],
): Promise<{ restored: string[]; errors: string[]; manualReviewPaths: SafeProjectPath[] }> => {
  const restored: string[] = [];
  const errors: string[] = [];
  const manualReviewPaths: SafeProjectPath[] = [];
  for (const entry of [...entries].reverse()) {
    try {
      const expected = priorDigest(entry);
      const actual = await currentDigest(fs, entry.destination);
      if (actual !== expected) {
        if (actual !== entry.desiredDigest) throw new Error(`Cambio posterior en ${entry.destination}`);
        const backup = await checkedBackup(fs, entry);
        // Recheck after reading the backup, immediately before attempting a write or removal.
        if (backup !== undefined && (await currentDigest(fs, entry.destination)) !== actual)
          throw new Error(`Cambio posterior en ${entry.destination}`);
        const result = backup === undefined ? await fs.remove(entry.destination) : await writeDurable(fs, entry.destination, backup);
        if (!result.ok) throw new Error(result.error.message);
        if ((await currentDigest(fs, entry.destination)) !== expected)
          throw new Error(`La restauración no se verificó para ${entry.destination}`);
      }
      restored.push(entry.operationId);
    } catch (cause) {
      errors.push(textError(cause));
      manualReviewPaths.push(entry.destination);
    }
  }
  return { restored, errors, manualReviewPaths };
};

export const finishReversal = async (
  fs: AtomicFileSystemPort,
  store: TransactionJournalStore,
  journal: RecoveryJournal,
  now: () => string,
  entries = attemptedEntries(journal),
): Promise<{ journal: RecoveryJournal; restored: string[]; errors: string[] }> => {
  const undo = journal.phase === "undoing";
  const result = await restoreEntries(fs, entries);
  const externalPaths = (journal.externalEffects ?? []).map((effect) => effect.destination);
  const manualReviewPaths = [...new Set([...result.manualReviewPaths, ...externalPaths])];
  const restoredIds = new Set(result.restored);
  const current: RecoveryJournal = {
    ...journal,
    phase: manualReviewPaths.length === 0 ? (undo ? "undone" : "rolled-back") : journal.phase,
    entries: journal.entries.map((entry) => (restoredIds.has(entry.operationId) ? { ...entry, status: "restored" } : entry)),
    manualReviewPaths,
    ...(undo && manualReviewPaths.length === 0 && journal.completion !== undefined
      ? { completion: { ...journal.completion, undoneAt: now() } }
      : {}),
  };
  const errors = result.errors;
  if (externalPaths.length > 0) errors.push("Los efectos externos requieren revisión manual");
  try {
    await store.save(current);
  } catch (cause) {
    return { journal: { ...journal, manualReviewPaths }, restored: result.restored, errors: [...errors, textError(cause)] };
  }
  if (current.phase === "rolled-back") {
    try {
      await store.discard(current);
    } catch (cause) {
      errors.push(textError(cause));
    }
  }
  return { journal: current, restored: result.restored, errors };
};

const incomplete = (error: string): RecoveryResult => ({
  status: "incomplete",
  exitCode: 3,
  restored: [],
  manualReviewPaths: [],
  errors: [error],
});

export const recoverTransaction = async (
  fs: AtomicFileSystemPort,
  store: TransactionJournalStore,
  requested: RecoveryJournal,
  now: () => string,
): Promise<RecoveryResult> => {
  const invalid = validateJournal(requested);
  if (invalid !== undefined) return incomplete(invalid);
  if (isTerminal(requested))
    return {
      status: "restored",
      exitCode: 1,
      restored: [],
      manualReviewPaths: requested.manualReviewPaths,
      errors: ["Journal is already terminal: " + requested.phase],
    };
  try {
    return await withTransactionLock(fs, requested.root, requested.runId, async () => {
      const journal = await store.read(requested.root, requested.runId);
      if (journal === undefined || journal.planHash !== requested.planHash || isTerminal(journal))
        return incomplete("El diario ya no identifica una transacción pendiente");
      const entries = attemptedEntries(journal);
      const reversing: RecoveryJournal = { ...journal, phase: journal.phase === "undoing" ? "undoing" : "rolling-back" };
      if (journal.phase !== "preparing" && journal.phase !== "prepared") await store.save(reversing);
      const result = await finishReversal(fs, store, reversing, now, entries);
      const complete = isTerminal(result.journal);
      return {
        status: complete ? "restored" : "incomplete",
        exitCode: complete ? 1 : 3,
        restored: result.restored,
        manualReviewPaths: result.journal.manualReviewPaths,
        errors: result.errors,
      };
    });
  } catch (cause) {
    return incomplete(textError(cause));
  }
};
