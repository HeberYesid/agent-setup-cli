import type { RunId, SafeProjectPath } from "../../domain/index.js";
import { isSafeRelativePath } from "../../domain/index.js";
import { MANAGED_STATE_PATH } from "../catalog/skill-ownership.js";

export const TRANSACTION_ROOT = ".auto-ai-setup/transactions" as SafeProjectPath;
export const ACTIVE_LOCK = `${TRANSACTION_ROOT}/active` as SafeProjectPath;
export const MANAGED_STATE_DESTINATION = MANAGED_STATE_PATH as SafeProjectPath;
export const MANAGED_STATE_OPERATION = "internal:managed-state";

export const isRunName = (name: unknown): name is RunId =>
  typeof name === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(name) && !/^(?:active|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name);

export const runPath = (runId: RunId): SafeProjectPath => `${TRANSACTION_ROOT}/${runId}` as SafeProjectPath;
export const journalPath = (runId: RunId): SafeProjectPath => `${runPath(runId)}/journal.json` as SafeProjectPath;
export const backupsPath = (runId: RunId): SafeProjectPath => `${runPath(runId)}/backups` as SafeProjectPath;
export const backupPath = (runId: RunId, index: number): SafeProjectPath =>
  `${backupsPath(runId)}/${String(index).padStart(6, "0")}.bak` as SafeProjectPath;

export const isDestination = (path: unknown): path is SafeProjectPath => {
  if (typeof path !== "string" || !isSafeRelativePath(path) || path.split("/").some((part) => /[:]|[. ]$/.test(part))) return false;
  const lower = path.toLowerCase();
  return (
    lower !== ".auto-ai-setup" &&
    lower !== MANAGED_STATE_DESTINATION &&
    !lower.startsWith(`${MANAGED_STATE_DESTINATION}/`) &&
    lower !== TRANSACTION_ROOT &&
    !lower.startsWith(`${TRANSACTION_ROOT}/`)
  );
};
