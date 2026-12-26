import { ok } from "../../shared/types.js";
import type { ChangePlan } from "../../planning/models.js";
import type { TuiResult } from "../errors.js";
import type { SessionState } from "../session.js";
import { projectCanonicalPlan, type PlanViewModel } from "../plan-view.js";
import type { RedactionContext } from "./shared.js";

export const projectPlan = (
  plan: ChangePlan | undefined,
  displayedPlanHash: SessionState["displayedPlanHash"],
  context: RedactionContext,
): TuiResult<PlanViewModel | undefined> => {
  if (plan === undefined) return ok(undefined);
  const projected = projectCanonicalPlan(plan, { redactor: context.redactor, knownSecrets: context.knownSecrets });
  if (!projected.ok) return projected;
  return ok(displayedPlanHash === undefined ? projected.value : { ...projected.value, planHash: displayedPlanHash });
};
