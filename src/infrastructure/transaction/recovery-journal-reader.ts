import type { CanonicalPath } from "../../domain/index.js";
import type { RecoveryJournalReader, RecoveryLookup } from "../../application/session/orchestrator.js";
import type { AtomicFileSystemPort } from "./filesystem.js";
import { textError } from "./filesystem.js";
import { isTerminal, JournalReadError, TransactionJournalStore } from "./journal-store.js";
import { journalPath, TRANSACTION_ROOT } from "./paths.js";

export class FileSystemRecoveryJournalReader implements RecoveryJournalReader {
  private readonly store: TransactionJournalStore;

  public constructor(fileSystem: AtomicFileSystemPort) {
    this.store = new TransactionJournalStore(fileSystem);
  }

  public async find(root: CanonicalPath): Promise<RecoveryLookup> {
    try {
      for await (const journal of this.store.list(root)) {
        if (!isTerminal(journal)) return { kind: "recoverable", journal };
        if (journal.manualReviewPaths.length > 0)
          return { kind: "corrupt", path: journalPath(journal.runId), detail: "El diario requiere revisión manual" };
      }
      return { kind: "none" };
    } catch (cause) {
      return { kind: "corrupt", path: cause instanceof JournalReadError ? cause.path : TRANSACTION_ROOT, detail: textError(cause) };
    }
  }
}
