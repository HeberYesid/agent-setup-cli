import { createHash } from "node:crypto";
import type { AppError, CanonicalPath, FileSystemPort, Result, SafeProjectPath, Sha256 } from "../../domain/index.js";
import { err, ok } from "../../domain/index.js";

export interface AtomicFileSystemPort extends FileSystemPort {
  readonly transactionRoot?: CanonicalPath;
  validateContained?(path: SafeProjectPath): Promise<Result<void>>;
  listTransactionJournals?(): Promise<readonly SafeProjectPath[]>;
  readIfPresent?(path: SafeProjectPath): Promise<Uint8Array | undefined>;
  writeAtomic?(path: SafeProjectPath, content: Uint8Array): Promise<Result<void>>;
  /** Publishes a complete file without replacing any existing file. */
  createExclusive?(path: SafeProjectPath, content: Uint8Array): Promise<Result<void>>;
  fsync?(path: SafeProjectPath): Promise<Result<void>>;
  /** Removes an empty directory without recursion. */
  removeDirectory?(path: SafeProjectPath): Promise<Result<void>>;
}

export const digest = (bytes: Uint8Array): Sha256 => createHash("sha256").update(bytes).digest("hex") as Sha256;
export const textError = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
export const failure = (message: string, code: "UNEXPECTED_ERROR" | "VERIFY_FAILED" | "WRITE_FAILED" = "UNEXPECTED_ERROR"): AppError => ({
  code,
  message,
  recoverability: "rollback",
});

export const readIfPresent = async (fs: AtomicFileSystemPort, path: SafeProjectPath): Promise<Uint8Array | undefined> =>
  fs.readIfPresent === undefined ? ((await fs.exists(path)) ? fs.read(path) : undefined) : fs.readIfPresent(path);

export const writeDurable = async (fs: AtomicFileSystemPort, path: SafeProjectPath, content: Uint8Array): Promise<Result<void>> => {
  try {
    if (fs.writeAtomic !== undefined) return await fs.writeAtomic(path, content);
    const written = await fs.write(path, content);
    if (!written.ok) return written;
    return fs.fsync === undefined ? ok(undefined) : await fs.fsync(path);
  } catch (cause) {
    return err(failure(`Durable write failed for ${path}: ${textError(cause)}`, "WRITE_FAILED"));
  }
};

export const jsonBytes = (value: unknown): Uint8Array => new TextEncoder().encode(`${JSON.stringify(value)}\n`);
export const readJson = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
