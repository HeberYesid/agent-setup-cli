import { ok } from "../../shared/types.js";
import type { TuiResult } from "../errors.js";
import type { Control, SessionState } from "../session.js";
import { canonicalizeRecoveryPaths, type RecoveryState } from "../recovery.js";
import { requiredText, type RedactionContext } from "./shared.js";

export const projectRecovery = (state: SessionState, context: RedactionContext): TuiResult<RecoveryState | undefined> => {
  const source = state.recovery;
  const resultStatus = source?.result ?? (state.result?.manualReviewPaths.length ? "partial" : "not-required");
  const sourceControls = source?.controls ?? [];
  const controls: RecoveryState["controls"][number][] = [];
  for (const [index, control] of sourceControls.entries()) {
    const id = requiredText(control.id, `recovery.controls[${index}].id`, context);
    if (!id.ok) return id;
    const label = requiredText(control.label, `recovery.controls[${index}].label`, context);
    if (!label.ok) return label;
    controls.push({ id: id.value, label: label.value, action: control.action, enabled: control.enabled });
  }

  // Canonicalize before redaction so distinct paths containing secrets are not
  // collapsed into the same redacted placeholder. The resulting values are then
  // redacted before they can reach the view model or any output sink.
  const sourcePaths = source?.unresolvedPaths ?? state.result?.manualReviewPaths ?? [];
  const canonicalPaths = canonicalizeRecoveryPaths(sourcePaths);
  if (!canonicalPaths.ok) return canonicalPaths;
  const unresolvedPaths: Array<RecoveryState["unresolvedPaths"][number]> = [];
  for (const [index, path] of canonicalPaths.value.entries()) {
    const projected = requiredText(path, `recovery.unresolvedPaths[${index}]`, context);
    if (!projected.ok) return projected;
    unresolvedPaths.push(projected.value as RecoveryState["unresolvedPaths"][number]);
  }

  // An operation failure still needs a visible recovery region even when the
  // application registered no controls. This makes the absence of controls
  // explicit instead of silently skipping the failure's recovery state.
  if (
    source === undefined &&
    controls.length === 0 &&
    unresolvedPaths.length === 0 &&
    state.errors.length === 0 &&
    state.result === undefined
  )
    return ok(undefined);
  return ok({ result: resultStatus, controls, unresolvedPaths });
};

export const recoveryControlsAsControls = (state: SessionState): readonly Control[] =>
  (state.recovery?.controls ?? []).map((control, index) => ({
    id: control.id,
    kind: "button",
    label: control.label,
    enabled: control.enabled,
    visible: true,
    action: control.action,
    bounds: { top: index as Control["bounds"]["top"], bottom: index as Control["bounds"]["bottom"] },
  }));
