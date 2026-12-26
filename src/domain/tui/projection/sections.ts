import { ok } from "../../shared/types.js";
import type { TuiResult } from "../errors.js";
import type { Control, SessionState } from "../session.js";
import type { HelpEntry, HelpModel, SemanticToken, ViewSection } from "../view.js";
import { DEFAULT_HELP_ENTRIES } from "../visual.js";
import { requiredText, STAGE_LABELS, type RedactionContext } from "./shared.js";

const section = (id: string, token: SemanticToken, label: string, value: string | undefined): ViewSection => ({ id, token, label, value });

export const projectHelp = (
  state: SessionState,
  entries: readonly HelpEntry[] = DEFAULT_HELP_ENTRIES,
  context: RedactionContext,
): TuiResult<HelpModel> => {
  const projected: HelpEntry[] = [];
  for (const [index, entry] of entries.entries()) {
    const keys = requiredText(entry.keys, `help[${index}].keys`, context);
    if (!keys.ok) return keys;
    const description = requiredText(entry.description, `help[${index}].description`, context);
    if (!description.ok) return description;
    projected.push({ keys: keys.value, description: description.value });
  }
  return ok({ visible: state.helpVisible, entries: projected });
};

export const projectSections = (
  state: SessionState,
  controls: readonly Control[],
  context: RedactionContext,
): TuiResult<readonly ViewSection[]> => {
  const sections: ViewSection[] = [section("stage", "heading", "Etapa", STAGE_LABELS[state.stage])];
  const selectionEntries = [...state.selections].sort((left, right) =>
    `${left.viewId}:${left.controlId}`.localeCompare(`${right.viewId}:${right.controlId}`),
  );
  for (const [index, selection] of selectionEntries.entries()) {
    const viewId = requiredText(selection.viewId, `selections[${index}].viewId`, context);
    if (!viewId.ok) return viewId;
    const controlId = requiredText(selection.controlId, `selections[${index}].controlId`, context);
    if (!controlId.ok) return controlId;
    const label = requiredText(`Selección ${viewId.value}/${controlId.value}`, `selections[${index}].label`, context);
    if (!label.ok) return label;
    const value = requiredText(selection.value, `selections[${index}].value`, context);
    if (!value.ok) return value;
    sections.push(section(`selection:${viewId.value}:${controlId.value}`, "selected", label.value, value.value));
  }
  const inputEntries = [...state.unconfirmedInputs.entries()].sort(([left], [right]) => left.localeCompare(right));
  for (const [index, [key, value]] of inputEntries.entries()) {
    const label = requiredText(key, `unconfirmedInputs[${index}].label`, context);
    if (!label.ok) return label;
    const projected = requiredText(value, `unconfirmedInputs[${index}].value`, context);
    if (!projected.ok) return projected;
    sections.push(section(`input:${label.value}`, "plain", label.value, projected.value));
  }
  for (const [index, control] of controls.entries()) {
    const label = requiredText(control.label, `controls[${index}].label`, context);
    if (!label.ok) return label;
    sections.push(section(`control:${control.id}`, control.enabled ? "plain" : "muted", "Acción", label.value));
  }
  return ok(sections);
};
