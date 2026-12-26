import { ok } from "../../shared/types.js";
import type { TuiResult } from "../errors.js";
import type { SessionState } from "../session.js";
import { hasVisibleRecoveryResult, type RecoveryState, type SummaryViewModel } from "../recovery.js";
import { requiredText, type RedactionContext } from "./shared.js";

const summaryStatus = (
  status: NonNullable<SessionState["result"]>["status"],
  recovery: RecoveryState | undefined,
): SummaryViewModel["status"] => {
  switch (status) {
    case "preview":
    case "success":
      return "success";
    case "cancelled":
      return "cancelled";
    case "failed-recovered":
      return "partial";
    case "incomplete":
      return recovery?.result === "partial" ? "partial" : "failed";
    case "invalid-input":
      return "failed";
  }
};

const isMutationFailure = (result: NonNullable<SessionState["result"]>): boolean =>
  result.status === "failed-recovered" || result.status === "incomplete";

export const projectSummary = (
  state: SessionState,
  recovery: RecoveryState | undefined,
  context: RedactionContext,
): TuiResult<SummaryViewModel | undefined> => {
  const result = state.result;
  if (result === undefined) return ok(undefined);

  // A failed mutation must expose its recovery outcome before a final summary
  // can be shown. Returning no summary is deliberate: the renderer can still
  // present the failure and registered recovery controls from the same state.
  if (isMutationFailure(result) && !hasVisibleRecoveryResult(recovery)) return ok(undefined);

  const changes: SummaryViewModel["changes"][number][] = [];
  for (const [index, operationId] of result.applied.entries()) {
    const id = requiredText(operationId, `summary.changes[${index}].operationId`, context);
    if (!id.ok) return id;
    const description = requiredText(operationId, `summary.changes[${index}].description`, context);
    if (!description.ok) return description;
    changes.push({ operationId: id.value, description: description.value });
  }
  const omissions: string[] = [];
  for (const [index, omission] of result.skipped.entries()) {
    const projected = requiredText(omission, `summary.omissions[${index}]`, context);
    if (!projected.ok) return projected;
    omissions.push(projected.value);
  }

  const errors: SummaryViewModel["errors"][number][] = [];
  for (const [index, failure] of state.errors.entries()) {
    const operation = requiredText(failure.operation, `summary.sessionErrors[${index}].operation`, context);
    if (!operation.ok) return operation;
    const message = requiredText(failure.cause, `summary.sessionErrors[${index}].cause`, context);
    if (!message.ok) return message;
    errors.push({ stage: failure.stage, operation: operation.value, message: message.value });
  }
  for (const [index, message] of result.errors.entries()) {
    const projected = requiredText(message, `summary.errors[${index}]`, context);
    if (!projected.ok) return projected;
    errors.push({ stage: state.stage, operation: "ejecución", message: projected.value });
  }

  const warnings: string[] = [];
  for (const [index, message] of [...state.warnings, ...result.warnings].entries()) {
    const projected = requiredText(message, `summary.warnings[${index}]`, context);
    if (!projected.ok) return projected;
    warnings.push(projected.value);
  }
  return ok({
    status: summaryStatus(result.status, recovery),
    changes,
    omissions,
    recovery: recovery ?? { result: "not-required", controls: [], unresolvedPaths: [] },
    errors,
    warnings,
    exitCode: result.exitCode,
  });
};
