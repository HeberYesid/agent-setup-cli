import { SecretRedactor } from "../security/redaction.js";
import type { Redactor } from "../shared/ports.js";
import { ok } from "../shared/types.js";
import type { TuiResult } from "./errors.js";
import type { Control, SessionState } from "./session.js";
import type { HelpEntry, PresentationState, ViewModel } from "./view.js";
import { gateAdvanceControls } from "./navigation.js";
import { BRAND_LABEL } from "./visual.js";
import { projectActivity } from "./projection/activity.js";
import { ADVANCE_ACTIONS, defaultControls, projectControls } from "./projection/controls.js";
import { projectRecovery, recoveryControlsAsControls } from "./projection/recovery.js";
import { projectPlan } from "./projection/review.js";
import { projectHelp, projectSections } from "./projection/sections.js";
import { freezeDeep, redactText, redactionFailure, requiredText, STAGE_LABELS, type RedactionContext } from "./projection/shared.js";
import { projectStatus } from "./projection/status.js";
import { projectSummary } from "./projection/summary.js";

/** Inputs supplied by the application when it has stage-specific controls. */
export interface PresentationProjectionOptions {
  readonly controls?: readonly Control[];
  readonly helpEntries?: readonly HelpEntry[];
  readonly knownSecrets?: readonly string[];
  readonly redactor?: Redactor;
  readonly primaryActionId?: string;
}

/** Build an immutable, redacted intermediate presentation state. */
export const buildPresentationState = (state: SessionState, options: PresentationProjectionOptions = {}): TuiResult<PresentationState> => {
  const context: RedactionContext = {
    redactor: options.redactor ?? new SecretRedactor(),
    knownSecrets: [...(options.knownSecrets ?? [])],
  };
  try {
    const suppliedControls = options.controls ?? defaultControls(state.stage);
    const allControls = [...suppliedControls, ...recoveryControlsAsControls(state)];
    const controls = projectControls(gateAdvanceControls(allControls, state.validation), context);
    if (!controls.ok) return controls;
    const help = projectHelp(state, options.helpEntries, context);
    if (!help.ok) return help;
    const activity = projectActivity(state.activity, context);
    if (!activity.ok) return activity;
    const plan = projectPlan(state.plan, state.displayedPlanHash, context);
    if (!plan.ok) return plan;
    const recovery = projectRecovery(state, context);
    if (!recovery.ok) return recovery;
    const summary = projectSummary(state, recovery.value, context);
    if (!summary.ok) return summary;
    const status = projectStatus(state, context);
    if (!status.ok) return status;
    const projectedControls = controls.value;
    const focusIdResult =
      state.focusByView.get(state.stage)?.controlId === undefined
        ? ok(undefined)
        : redactText(state.focusByView.get(state.stage)?.controlId, "focus.controlId", context);
    if (!focusIdResult.ok) return focusIdResult;
    const focusControlId =
      focusIdResult.value !== undefined &&
      projectedControls.some((control) => control.id === focusIdResult.value && control.visible && control.enabled)
        ? focusIdResult.value
        : projectedControls.find((control) => control.visible && control.enabled)?.id;
    const primaryActionIdResult =
      options.primaryActionId === undefined ? ok(undefined) : requiredText(options.primaryActionId, "primaryActionId", context);
    if (!primaryActionIdResult.ok) return primaryActionIdResult;
    const primaryAction = projectedControls.find(
      (control) =>
        control.visible &&
        control.enabled &&
        (primaryActionIdResult.value === undefined ? ADVANCE_ACTIONS.has(control.action) : control.id === primaryActionIdResult.value),
    );
    const sections = projectSections(state, projectedControls, context);
    if (!sections.ok) return sections;
    const presentation: PresentationState = {
      viewId: state.stage,
      brandLabel: BRAND_LABEL,
      stage: state.stage,
      stageLabel: STAGE_LABELS[state.stage],
      primaryAction,
      controls: projectedControls,
      focusControlId,
      sections: sections.value,
      help: help.value,
      status: status.value,
      activity: activity.value,
      plan: plan.value,
      recovery: recovery.value,
      summary: summary.value,
    };
    return ok(freezeDeep(presentation));
  } catch (cause: unknown) {
    return redactionFailure("presentation", cause);
  }
};

/** Convert only redaction-safe semantic state into the renderer-facing view model. */
export const createViewModel = (presentation: PresentationState): ViewModel => {
  const viewModel: ViewModel = {
    viewId: presentation.viewId,
    brandLabel: presentation.brandLabel,
    stageLabel: presentation.stageLabel,
    primaryAction: presentation.primaryAction,
    controls: presentation.controls,
    focusControlId: presentation.focusControlId,
    sections: presentation.sections,
    help: presentation.help,
    status: presentation.status,
    activity: presentation.activity,
    progress: presentation.activity?.progress,
    plan: presentation.plan,
    recovery: presentation.recovery,
    summary: presentation.summary,
  };
  return freezeDeep(viewModel);
};

/** Project session state directly to the immutable redacted semantic view model. */
export const projectSessionState = (state: SessionState, options: PresentationProjectionOptions = {}): TuiResult<ViewModel> => {
  const presentation = buildPresentationState(state, options);
  return presentation.ok ? ok(createViewModel(presentation.value)) : presentation;
};

/** Explicit alias for callers that name the operation after its output model. */
export const projectPresentation = projectSessionState;
