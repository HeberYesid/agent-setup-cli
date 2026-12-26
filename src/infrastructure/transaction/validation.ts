import type { ApprovedPlan, RecoveryJournal } from "../../domain/index.js";
import { asCanonicalPath, autoSkillsPolicyFailure, calculatePlanHash, isAllowedAutoSkillsOperation } from "../../domain/index.js";
import { backupPath, isDestination, isRunName, MANAGED_STATE_DESTINATION, MANAGED_STATE_OPERATION } from "./paths.js";

const unsignedPlan = (
  plan: ApprovedPlan,
): Omit<ApprovedPlan, "planHash" | "approval" | "approvedFileChangeIds" | "approvedExternalOperationIds"> =>
  Object.fromEntries(
    Object.entries(plan).filter(
      ([key]) => !["planHash", "approval", "approvedFileChangeIds", "approvedExternalOperationIds"].includes(key),
    ),
  ) as Omit<ApprovedPlan, "planHash" | "approval" | "approvedFileChangeIds" | "approvedExternalOperationIds">;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isDigest = (value: unknown): boolean => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isOperationId = (value: unknown): boolean => typeof value === "string" && value.length > 0;
const isTimestamp = (value: unknown): boolean => typeof value === "string" && Number.isFinite(Date.parse(value));
const phases: readonly RecoveryJournal["phase"][] = [
  "preparing",
  "prepared",
  "committing",
  "rolling-back",
  "committed",
  "rolled-back",
  "undoing",
  "undone",
];

export const validateJournal = (journal: unknown): string | undefined => {
  if (
    !isRecord(journal) ||
    journal.schemaVersion !== 1 ||
    !isRunName(journal.runId) ||
    typeof journal.root !== "string" ||
    !asCanonicalPath(journal.root).ok ||
    !isDigest(journal.planHash)
  )
    return "Transaction journal has an invalid identity or schema";
  if (
    !phases.some((phase) => phase === journal.phase) ||
    !Array.isArray(journal.entries) ||
    !Array.isArray(journal.manualReviewPaths) ||
    !journal.manualReviewPaths.every((path) => isDestination(path) || path === MANAGED_STATE_DESTINATION) ||
    (journal.trackAttempts !== undefined && journal.trackAttempts !== true)
  )
    return "Transaction journal has an invalid phase or entry list";
  const ids = new Set<unknown>();
  const destinations = new Set<string>();
  for (const [index, entry] of journal.entries.entries()) {
    if (
      !isRecord(entry) ||
      !isOperationId(entry.operationId) ||
      !(entry.operationId === MANAGED_STATE_OPERATION
        ? entry.destination === MANAGED_STATE_DESTINATION
        : isDestination(entry.destination)) ||
      typeof entry.destination !== "string"
    )
      return "Transaction journal has an unsafe destination or operation";
    const destination = entry.destination.toLowerCase();
    if (ids.has(entry.operationId) || destinations.has(destination)) return "Transaction journal has duplicate entries";
    ids.add(entry.operationId);
    destinations.add(destination);
    const statuses = ["pending", "backed-up", "applying", "committed", "restored", "failed"];
    if (
      !statuses.some((status) => status === entry.status) ||
      !(isDigest(entry.desiredDigest) || (entry.desiredDigest === "" && (entry.status === "pending" || journal.trackAttempts !== true))) ||
      !isRecord(entry.prior) ||
      typeof entry.prior.existed !== "boolean"
    )
      return "Transaction journal has an invalid entry";
    if (entry.prior.existed && (!isDigest(entry.prior.digest) || entry.prior.backupPath !== backupPath(journal.runId, index)))
      return "Transaction journal has an unsafe backup path or digest";
  }
  if (
    journal.externalEffects !== undefined &&
    (!Array.isArray(journal.externalEffects) ||
      !journal.externalEffects.every(
        (effect) =>
          isRecord(effect) &&
          isOperationId(effect.operationId) &&
          (isDestination(effect.destination) ||
            (effect.operationId === MANAGED_STATE_OPERATION && effect.destination === MANAGED_STATE_DESTINATION)),
      ))
  )
    return "Transaction journal has invalid external effects";
  const completion = journal.completion;
  if (
    journal.pruning !== undefined &&
    (journal.pruning !== true || (journal.phase !== "committed" && journal.phase !== "undone") || completion === undefined)
  )
    return "Transaction journal has invalid retention metadata";
  if (completion !== undefined || journal.phase === "undoing" || journal.phase === "undone") {
    if (
      !isRecord(completion) ||
      typeof completion.order !== "number" ||
      !Number.isSafeInteger(completion.order) ||
      completion.order < 1 ||
      !isTimestamp(completion.completedAt) ||
      (journal.phase === "undone" ? !isTimestamp(completion.undoneAt) : completion.undoneAt !== undefined) ||
      !phases.slice(4).some((phase) => phase !== "rolled-back" && phase === journal.phase)
    )
      return "Transaction journal has invalid completion metadata";
  }
  return undefined;
};

export const validatePlan = (plan: ApprovedPlan): string | undefined => {
  if (!isRunName(plan.runId)) return "The approved run ID is invalid";
  if (calculatePlanHash(unsignedPlan(plan)) !== plan.planHash || plan.approval.planHash !== plan.planHash)
    return "The approved plan hash is stale or inconsistent";
  const fileIds = new Set(plan.fileChanges.map((change) => change.id));
  const externalIds = new Set<string>(plan.externalOperations.map((operation) => operation.id));
  if (
    fileIds.size !== plan.fileChanges.length ||
    externalIds.size !== plan.externalOperations.length ||
    externalIds.has(MANAGED_STATE_OPERATION) ||
    fileIds.has(MANAGED_STATE_OPERATION) ||
    [...externalIds].some((id) => fileIds.has(id))
  )
    return "The plan has duplicate or reserved operation IDs";
  if (
    new Set(plan.approvedFileChangeIds).size !== plan.approvedFileChangeIds.length ||
    plan.approvedFileChangeIds.some((id) => !fileIds.has(id))
  )
    return "Approved file operation IDs are not a subset of the plan";
  if (
    new Set(plan.approvedExternalOperationIds).size !== plan.approvedExternalOperationIds.length ||
    plan.approvedExternalOperationIds.some((id) => !externalIds.has(id))
  )
    return "Approved external operation IDs are not a subset of the plan";
  if (plan.approvedExternalOperationIds.some((id) => !plan.approval.networkOperations.includes(id)))
    return "An external operation is not explicitly network-approved";
  const destinations = new Set<string>();
  for (const change of plan.fileChanges) {
    if (!isDestination(change.destination)) return `Unsafe destination: ${change.destination}`;
    const destination = change.destination.toLowerCase();
    if (destinations.has(destination)) return `Duplicate destination: ${change.destination}`;
    destinations.add(destination);
  }
  for (const operation of plan.externalOperations) {
    if (!isAllowedAutoSkillsOperation(operation)) return autoSkillsPolicyFailure(operation);
    if (!isDestination(operation.destination) || operation.origin.length === 0 || operation.purpose.length === 0)
      return `Invalid external operation: ${operation.id}`;
    for (const expected of operation.expectedFiles) if (!isDestination(expected.path)) return `Unsafe expected file: ${expected.path}`;
  }
  return undefined;
};
