import { randomUUID } from "node:crypto";
import type { CanonicalPath, RunId, SafeProjectPath } from "../../domain/index.js";
import { jsonBytes, readIfPresent, readJson } from "./filesystem.js";
import type { AtomicFileSystemPort } from "./filesystem.js";
import { ACTIVE_LOCK, isRunName, TRANSACTION_ROOT } from "./paths.js";

interface Owner {
  readonly root: CanonicalPath;
  readonly runId: RunId;
  readonly pid: number;
  readonly nonce: string;
}

const claimPath = (owner: Owner): SafeProjectPath => `${TRANSACTION_ROOT}/.claims/${owner.nonce}` as SafeProjectPath;
const sameOwner = (a: Owner, b: Owner): boolean => a.nonce === b.nonce && a.root === b.root && a.runId === b.runId && a.pid === b.pid;

const parseOwner = (bytes: Uint8Array, root: CanonicalPath): Owner => {
  let owner: Partial<Owner> | null;
  try {
    owner = readJson(bytes) as Partial<Owner> | null;
  } catch {
    throw new Error("El candado de transacción es ilegible y requiere revisión manual");
  }
  if (
    owner === null ||
    owner.root !== root ||
    !isRunName(owner.runId) ||
    typeof owner.nonce !== "string" ||
    !/^[a-f0-9-]{36}$/.test(owner.nonce) ||
    typeof owner.pid !== "number" ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0
  )
    throw new Error("No se puede verificar el propietario del candado de transacción");
  return owner as Owner;
};

const processExited = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ESRCH";
  }
};

/** Successors claim a dead owner's unique slot while the root marker stays in place. */
export const withTransactionLock = async <T>(
  fs: AtomicFileSystemPort,
  root: CanonicalPath,
  runId: RunId,
  action: () => Promise<T>,
): Promise<T> => {
  if (fs.transactionRoot !== undefined && fs.transactionRoot !== root) throw new Error("La raíz no coincide con el sistema de archivos");
  if (fs.createExclusive === undefined) throw new Error("El sistema de archivos no admite candados exclusivos");
  const owner: Owner = { root, runId, pid: process.pid, nonce: randomUUID() };
  const bytes = jsonBytes(owner);
  const fresh = await fs.createExclusive(ACTIVE_LOCK, bytes);
  const claims: SafeProjectPath[] = [];
  let anchor = owner;
  let slot = ACTIVE_LOCK;
  if (!fresh.ok) {
    const active = await readIfPresent(fs, ACTIVE_LOCK);
    if (active === undefined) throw new Error(fresh.error.message);
    anchor = parseOwner(active, root);
    let previous = anchor;
    const seen = new Set<string>();
    for (;;) {
      if (seen.has(previous.nonce)) throw new Error("La cadena de propietarios del candado es inválida");
      seen.add(previous.nonce);
      if (!processExited(previous.pid)) throw new Error("Hay una transacción activa en esta raíz");
      slot = claimPath(previous);
      const successor = await readIfPresent(fs, slot);
      claims.push(slot);
      if (successor !== undefined) {
        previous = parseOwner(successor, root);
        continue;
      }
      const claimed = await fs.createExclusive(slot, bytes);
      if (!claimed.ok) throw new Error("Otra ejecución tomó el candado de transacción");
      break;
    }
  }

  const owns = async (path: SafeProjectPath, expected: Owner): Promise<boolean> => {
    const content = await readIfPresent(fs, path);
    return content !== undefined && sameOwner(parseOwner(content, root), expected);
  };
  try {
    if (!(await owns(ACTIVE_LOCK, anchor)) || !(await owns(slot, owner))) throw new Error("El propietario del candado cambió");
    return await action();
  } finally {
    // Only the exact lease can remove the root marker. A stale contender can only publish a claim
    // below the old nonce, and always checks that the root marker still points to its generation.
    try {
      if ((await owns(slot, owner)) && (await owns(ACTIVE_LOCK, anchor))) {
        const released = await fs.remove(ACTIVE_LOCK);
        if (released.ok) for (const claim of claims) await fs.remove(claim);
      } else if (slot !== ACTIVE_LOCK && (await owns(slot, owner))) {
        await fs.remove(slot);
      }
    } catch {
      // Preserve a marker with unverified ownership for manual review.
    }
  }
};
