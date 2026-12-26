import type { ApprovedPlan, RecoveryJournal } from "../../domain/index.js";
import { autoSkillsPolicyFailure, calculatePlanHash, isAllowedAutoSkillsOperation, isSafeRelativePath } from "../../domain/index.js";

const unsignedPlan = (
  plan: ApprovedPlan,
): Omit<ApprovedPlan, "planHash" | "approval" | "approvedFileChangeIds" | "approvedExternalOperationIds"> =>
  Object.fromEntries(
    Object.entries(plan).filter(
      ([key]) => !["planHash", "approval", "approvedFileChangeIds", "approvedExternalOperationIds"].includes(key),
    ),
  ) as Omit<ApprovedPlan, "planHash" | "approval" | "approvedFileChangeIds" | "approvedExternalOperationIds">;

export const validateJournal = (journal: RecoveryJournal): string | undefined => {
  if (journal.schemaVersion !== 1 || journal.runId.length === 0 || journal.root.length === 0 || journal.planHash.length !== 64)
    return "Transaction journal has an invalid identity or schema";
  for (const entry of journal.entries) {
    if (entry.operationId.length === 0 || !isSafeRelativePath(String(entry.destination)))
      return `Transaction journal has an unsafe destination: ${entry.destination}`;
    if (entry.prior.existed && !isSafeRelativePath(String(entry.prior.backupPath)))
      return `Transaction journal has an unsafe backup path: ${entry.prior.backupPath}`;
  }
  return undefined;
};

export const validatePlan = (plan: ApprovedPlan): string | undefined => {
  if (calculatePlanHash(unsignedPlan(plan)) !== plan.planHash || plan.approval.planHash !== plan.planHash)
    return "The approved plan hash is stale or inconsistent";
  const fileIds = new Set(plan.fileChanges.map((change) => change.id));
  const externalIds = new Set(plan.externalOperations.map((operation) => operation.id));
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
  for (const change of plan.fileChanges)
    if (!isSafeRelativePath(String(change.destination))) return `Unsafe destination: ${change.destination}`;
  for (const operation of plan.externalOperations) {
    if (!isAllowedAutoSkillsOperation(operation)) return autoSkillsPolicyFailure(operation);
    if (!isSafeRelativePath(String(operation.destination)) || operation.origin.length === 0 || operation.purpose.length === 0)
      return `Invalid external operation: ${operation.id}`;
    for (const expected of operation.expectedFiles) if (!isSafeRelativePath(expected.path)) return `Unsafe expected file: ${expected.path}`;
  }
  return undefined;
};
