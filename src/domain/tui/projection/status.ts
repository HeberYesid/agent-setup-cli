import { ok } from "../../shared/types.js";
import type { TuiResult } from "../errors.js";
import type { SessionState } from "../session.js";
import type { StatusMessage } from "../view.js";
import { STATUS_LABELS } from "../visual.js";
import { requiredText, STAGE_LABELS, type RedactionContext } from "./shared.js";

export const projectStatus = (state: SessionState, context: RedactionContext): TuiResult<readonly StatusMessage[]> => {
  const statuses: StatusMessage[] = [];
  for (const [index, warning] of [...state.warnings].entries()) {
    const text = requiredText(warning, `warnings[${index}]`, context);
    if (!text.ok) return text;
    statuses.push({ severity: "warning", label: STATUS_LABELS.warning, text: text.value });
  }
  for (const [index, failure] of [...state.errors].entries()) {
    const cause = requiredText(failure.cause, `errors[${index}].cause`, context);
    if (!cause.ok) return cause;
    const operation = requiredText(failure.operation, `errors[${index}].operation`, context);
    if (!operation.ok) return operation;
    statuses.push({
      severity: "error",
      label: STATUS_LABELS.error,
      text: `${STAGE_LABELS[failure.stage]} · ${operation.value}: ${cause.value}`,
    });
  }
  if (state.result !== undefined) {
    const resultText = requiredText(state.result.status, "result.status", context);
    if (!resultText.ok) return resultText;
    const severity = state.result.status === "success" ? "success" : state.result.status === "cancelled" ? "info" : "error";
    statuses.push({
      severity,
      label:
        state.result.status === "success" ? STATUS_LABELS.success : state.result.status === "cancelled" ? "CANCELADO" : STATUS_LABELS.error,
      text: resultText.value,
    });
    for (const [index, warning] of state.result.warnings.entries()) {
      const text = requiredText(warning, `result.warnings[${index}]`, context);
      if (!text.ok) return text;
      statuses.push({ severity: "warning", label: STATUS_LABELS.warning, text: text.value });
    }
    for (const [index, error] of state.result.errors.entries()) {
      const text = requiredText(error, `result.errors[${index}]`, context);
      if (!text.ok) return text;
      statuses.push({ severity: "error", label: STATUS_LABELS.error, text: text.value });
    }
  }
  return ok(statuses);
};
