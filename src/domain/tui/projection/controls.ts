import { ok } from "../../shared/types.js";
import type { TuiResult } from "../errors.js";
import type { Control, Stage } from "../session.js";
import type { RegisteredAction } from "../events.js";
import { ACTION_LABELS } from "../visual.js";
import { requiredText, type RedactionContext } from "./shared.js";

export const ADVANCE_ACTIONS: ReadonlySet<RegisteredAction> = new Set(["advance", "confirm", "approve-plan", "confirm-cancel", "finish"]);

const DEFAULT_ACTIONS: Readonly<Record<Stage, readonly { id: string; action: RegisteredAction; label: string }[]>> = {
  inspect: [{ id: "continue", action: "advance", label: ACTION_LABELS.advance }],
  select: [
    { id: "back", action: "back", label: ACTION_LABELS.back },
    { id: "continue", action: "advance", label: ACTION_LABELS.advance },
  ],
  review: [
    { id: "back", action: "back", label: ACTION_LABELS.back },
    { id: "continue", action: "advance", label: ACTION_LABELS.advance },
  ],
  approve: [
    { id: "reject", action: "reject-plan", label: ACTION_LABELS["reject-plan"] },
    { id: "approve", action: "approve-plan", label: ACTION_LABELS["approve-plan"] },
  ],
  apply: [],
  recover: [],
  summary: [{ id: "finish", action: "finish", label: ACTION_LABELS.finish }],
  cancelled: [{ id: "finish", action: "finish", label: ACTION_LABELS.finish }],
  failed: [{ id: "finish", action: "finish", label: ACTION_LABELS.finish }],
};

const zero = 0 as Control["bounds"]["top"];

export const defaultControls = (stage: Stage): readonly Control[] =>
  DEFAULT_ACTIONS[stage].map((entry, index) => ({
    id: entry.id,
    kind: "button",
    label: entry.label,
    enabled: true,
    visible: true,
    action: entry.action,
    bounds: { top: (zero + index) as Control["bounds"]["top"], bottom: (zero + index) as Control["bounds"]["bottom"] },
  }));

const comparableControl = (control: Control): string =>
  `${control.bounds.top}:${control.bounds.bottom}:${control.id}:${control.action}:${control.label}`;

const sortControls = (controls: readonly Control[]): readonly Control[] =>
  [...controls]
    .map((control) => ({ ...control, bounds: { ...control.bounds } }))
    .sort(
      (left, right) =>
        left.bounds.top - right.bounds.top ||
        left.bounds.bottom - right.bounds.bottom ||
        comparableControl(left).localeCompare(comparableControl(right)),
    );

const projectControl = (control: Control, index: number, context: RedactionContext): TuiResult<Control> => {
  const id = requiredText(control.id, `controls[${index}].id`, context);
  if (!id.ok) return id;
  const label = requiredText(control.label, `controls[${index}].label`, context);
  if (!label.ok) return label;
  return ok({
    ...control,
    id: id.value,
    label: label.value,
    bounds: { ...control.bounds },
  });
};

export const projectControls = (controls: readonly Control[], context: RedactionContext): TuiResult<readonly Control[]> => {
  const projected: Control[] = [];
  for (const [index, control] of controls.entries()) {
    const result = projectControl(control, index, context);
    if (!result.ok) return result;
    projected.push(result.value);
  }
  return ok(sortControls(projected));
};
