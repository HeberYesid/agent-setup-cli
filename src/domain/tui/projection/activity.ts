import { ok } from "../../shared/types.js";
import type { TuiResult } from "../errors.js";
import type { ActivityState } from "../session.js";
import type { ProgressModel } from "../progress.js";
import type { ActivityViewModel } from "../view.js";
import { requiredText, type RedactionContext } from "./shared.js";

const projectProgress = (
  progress: ProgressModel | undefined,
  location: string,
  context: RedactionContext,
): TuiResult<ProgressModel | undefined> => {
  if (progress === undefined) return ok(undefined);
  const description = requiredText(progress.description, `${location}.description`, context);
  if (!description.ok) return description;
  return ok({ ...progress, description: description.value });
};

export const projectActivity = (
  activity: ActivityState | undefined,
  context: RedactionContext,
): TuiResult<ActivityViewModel | undefined> => {
  if (activity === undefined) return ok(undefined);
  const description = requiredText(activity.description, "activity.description", context);
  if (!description.ok) return description;
  const progress = projectProgress(activity.progress ?? activity.lastValidProgress, "activity.progress", context);
  if (!progress.ok) return progress;
  return ok({ stage: activity.stage, description: description.value, progress: progress.value });
};
