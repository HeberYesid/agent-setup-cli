import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentId, ApprovalDecisions, ChangePlan, ComponentId, FileChange, Redactor, RunId, Sha256 } from "../../domain/index.js";
import { jsonStructuredConfigCodec } from "../../domain/config/json-codec.js";
import type { JsonObject, JsonValue } from "../../domain/config/models.js";
import type { PlanPreview } from "../../domain/observability/models.js";
import { canonicalPlanSerialization } from "../../domain/planning/planner.js";
import { fileDigest, type PlanningFileSnapshot } from "./planning-file-snapshot.js";

const actionable = (change: FileChange): boolean => change.action === "create" || change.action === "modify";

const secretField =
  /(?:authorization|cookie|environment|headers|(?:^|[/.])env(?:$|[/.])|secret|token|password|passwd|credential|private.?key|api.?key)/i;

const preservesExisting = (before: JsonValue, after: JsonValue | undefined): boolean => {
  if (Array.isArray(before)) return Array.isArray(after) && before.every((entry, index) => isDeepStrictEqual(entry, after[index]));
  if (before === null || typeof before !== "object") return before === after;
  if (after === null || typeof after !== "object" || Array.isArray(after)) return false;
  return Object.entries(before).every(([key, value]) => preservesExisting(value, (after as JsonObject)[key]));
};

const isAdditiveConfigChange = (change: FileChange, before: Uint8Array, after: Uint8Array): boolean => {
  if (change.conflict !== "content-differs" || change.preview.kind !== "fields") return false;
  const parse = (bytes: Uint8Array) =>
    jsonStructuredConfigCodec.parse({
      path: change.destination,
      format: "json",
      text: new TextDecoder().decode(bytes),
    });
  const original = parse(before);
  const desired = parse(after);
  if (!original.ok || !desired.ok || !preservesExisting(original.value.model, desired.value.model)) return false;
  // For MCP, adding fields to an existing server can change its transport or how it starts.
  if (change.componentId.startsWith("mcp.")) {
    for (const key of ["mcpServers", "mcp"]) {
      const previous = original.value.model[key];
      if (previous === undefined) continue;
      if (previous === null || typeof previous !== "object" || Array.isArray(previous)) return false;
      const next = desired.value.model[key] as JsonObject;
      if (!Object.entries(previous).every(([id, server]) => isDeepStrictEqual(next[id], server))) return false;
    }
  }
  return true;
};

const addedLines = (before: readonly string[], after: readonly string[]): string[] => {
  const counts = new Map<string, number>();
  for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
  return after.filter((line) => {
    const count = counts.get(line) ?? 0;
    if (count > 0) counts.set(line, count - 1);
    return count === 0;
  });
};

/** Bind approval to the source and output bytes even for adapters that omit their digests. */
export const bindFileChanges = async (
  changes: readonly FileChange[],
  snapshot: PlanningFileSnapshot | undefined,
  contents: ReadonlyMap<string, Uint8Array>,
  autoPreserve: boolean,
): Promise<readonly FileChange[]> =>
  Promise.all(
    changes.map(async (change) => {
      if (snapshot === undefined || !actionable(change)) return change;
      const bytes = contents.get(change.id);
      if (bytes === undefined) throw new Error(`Falta el contenido planificado para ${change.destination}`);
      const before = (await snapshot.exists(change.destination)) ? await snapshot.read(change.destination) : undefined;
      return {
        ...change,
        action: before === undefined ? "create" : "modify",
        conflict: autoPreserve && before !== undefined && isAdditiveConfigChange(change, before, bytes) ? "none" : change.conflict,
        ...(before === undefined ? {} : { beforeDigest: fileDigest(before) }),
        afterDigest: fileDigest(bytes),
      };
    }),
  );

const differenceFor = async (
  change: FileChange,
  snapshot: PlanningFileSnapshot | undefined,
  contents: ReadonlyMap<string, Uint8Array>,
  redactor: Redactor,
): Promise<PlanPreview["changes"][number]["difference"]> => {
  if (!actionable(change)) return undefined;
  if (change.preview.kind === "fields") {
    return {
      kind: "fields",
      changes: change.preview.changes.map(({ path, action, before, after }) => {
        const hideValues = change.conflict !== "none" || secretField.test(path);
        return {
          path,
          action,
          ...(before === undefined ? {} : { before: hideValues ? "[REDACTED]" : redactor.redact(before) }),
          ...(after === undefined ? {} : { after: hideValues ? "[REDACTED]" : redactor.redact(after) }),
        };
      }),
    };
  }
  const desired = contents.get(change.id);
  if (desired === undefined || (change.action === "modify" && snapshot === undefined)) return undefined;
  const decoder = new TextDecoder();
  const original = change.action === "modify" && snapshot !== undefined ? decoder.decode(await snapshot.read(change.destination)) : "";
  // Omit unchanged lines and never emit arbitrary removed user content.
  const lines = (text: string) => (text.length === 0 ? [] : text.replaceAll("\r\n", "\n").split("\n"));
  const before = lines(original);
  const after = lines(decoder.decode(desired));
  const added = addedLines(before, after);
  const safeText =
    change.conflict !== "none"
      ? "[REDACTED]"
      : String(redactor.redact(added.join("\n"))).replace(
          /^([^\r\n:=]*?(?:token|password|secret|api[_-]?key|credential|authorization)\s*["']?\s*[:=]).*$/gim,
          "$1 [REDACTED]",
        );
  const safeLines = safeText.length === 0 ? [] : safeText.slice(0, 8_000).split("\n").slice(0, 80);
  return {
    kind: "text",
    added: safeLines,
    addedLineCount: added.length,
    removedLineCount: addedLines(after, before).length,
    truncated: safeText.length > 8_000 || safeText.split("\n").length > 80,
  };
};

export const createPlanPreview = async (
  plan: ChangePlan,
  agents: readonly AgentId[],
  components: readonly ComponentId[],
  snapshot: PlanningFileSnapshot | undefined,
  contents: ReadonlyMap<string, Uint8Array>,
  redactor: Redactor,
  omittedWork: boolean,
): Promise<PlanPreview> => {
  const stablePlan = canonicalPlanSerialization({ ...plan, createdAt: "", runId: "" as RunId });
  const inputs = await snapshot?.identity();
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(["auto-ai-setup:plan:v1", agents, components, inputs, stablePlan]))
    .digest("hex") as Sha256;
  const changes = await Promise.all(
    plan.fileChanges.map(async (change) => {
      const difference = await differenceFor(change, snapshot, contents, redactor);
      return {
        destination: change.destination,
        action: change.action,
        components: change.componentIds ?? [change.componentId],
        conflict: change.conflict,
        reason: change.reason,
        ...(difference === undefined ? {} : { difference }),
      };
    }),
  );
  return {
    agents,
    components,
    fingerprint,
    changes,
    counts: {
      create: changes.filter(({ action }) => action === "create").length,
      modify: changes.filter(({ action }) => action === "modify").length,
      conflicts: changes.filter(({ conflict }) => conflict !== "none").length,
    },
    requiresApproval: plan.fileChanges.some((change) => actionable(change) && change.conflict === "none"),
    pending: omittedWork || plan.fileChanges.some((change) => change.action !== "preserve" || change.conflict !== "none"),
  };
};

export const fingerprintApproval = (plan: ChangePlan): ApprovalDecisions => ({
  planHash: plan.planHash,
  globalApproved: true,
  conflicts: Object.fromEntries(
    plan.fileChanges.filter((change) => actionable(change) && change.conflict !== "none").map((change) => [change.id, "preserve"]),
  ),
  incompatibleComponents: [],
  networkOperations: [],
});
