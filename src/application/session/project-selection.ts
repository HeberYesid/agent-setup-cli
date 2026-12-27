import {
  AGENT_IDS,
  asComponentId,
  asSafeProjectPath,
  type AgentId,
  type ComponentId,
  type FileChange,
  type FileSystemPort,
  type JsonObject,
  type SafeProjectPath,
} from "../../domain/index.js";
import { diffFields, jsonStructuredConfigCodec } from "../../domain/config/json-codec.js";
import { fileDigest } from "./planning-file-snapshot.js";

export const PROJECT_SELECTION_PATH = ".ai/project.json" as SafeProjectPath;

export interface ProjectSelection {
  readonly data: JsonObject;
  readonly agents?: readonly AgentId[];
  readonly components?: readonly ComponentId[];
  readonly before?: Uint8Array;
}

export const componentIds = (values: readonly unknown[]): readonly ComponentId[] => {
  const ids = values.map((value) => {
    const id = typeof value === "string" ? asComponentId(value) : undefined;
    if (!id?.ok) throw new Error("Provide valid, non-empty component IDs");
    return id.value;
  });
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate component IDs");
  return ids.sort();
};

export const parseProjectSelection = (text: string): ProjectSelection => {
  const parsed = jsonStructuredConfigCodec.parse({ path: PROJECT_SELECTION_PATH, format: "json", text: text.replace(/^\uFEFF/u, "") });
  if (!parsed.ok || parsed.value.model.schemaVersion !== 1) throw new Error("Incompatible profile in .ai/project.json");
  const { model } = parsed.value;
  if (model.manageMethodology !== undefined && typeof model.manageMethodology !== "boolean") throw Error("Invalid methodology setting");
  const agents = model.agents;
  if (
    agents !== undefined &&
    (!Array.isArray(agents) || agents.some((agent) => !AGENT_IDS.includes(agent as AgentId)) || new Set(agents).size !== agents.length)
  )
    throw new Error("Invalid or duplicate agents in .ai/project.json");
  if (model.components !== undefined && !Array.isArray(model.components)) throw new Error("components must be a list in .ai/project.json");
  return {
    data: model,
    ...(agents === undefined ? {} : { agents: AGENT_IDS.filter((agent) => (agents as unknown[]).includes(agent)) }),
    ...(model.components === undefined ? {} : { components: componentIds(model.components) }),
  };
};

export const readProjectSelection = async (fs: FileSystemPort): Promise<ProjectSelection> => {
  if (!(await fs.exists(PROJECT_SELECTION_PATH))) return { data: { schemaVersion: 1 } };
  const before = await fs.read(PROJECT_SELECTION_PATH);
  return { ...parseProjectSelection(new TextDecoder("utf-8", { fatal: true }).decode(before)), before };
};

export const proposeProjectSelection = (
  previous: ProjectSelection,
  agents: readonly AgentId[],
  components: readonly ComponentId[],
  methodology?: boolean,
): { readonly change: FileChange; readonly bytes: Uint8Array } | undefined => {
  const updateAgents = JSON.stringify(previous.agents) !== JSON.stringify(agents);
  const updateComponents = JSON.stringify(previous.components) !== JSON.stringify(components);
  const updateMethodology = methodology !== undefined && methodology !== previous.data.manageMethodology;
  if (!updateAgents && !updateComponents && !updateMethodology) return undefined;
  const selection = {
    ...(updateMethodology ? { manageMethodology: methodology } : {}),
    ...(updateAgents ? { agents } : {}),
    ...(updateComponents ? { components } : {}),
  };
  const original = previous.before === undefined ? "" : new TextDecoder("utf-8", { ignoreBOM: true }).decode(previous.before);
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const indent = original.match(/^([\t ]+)"/m)?.[1] ?? "  ";
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const bytes = new TextEncoder().encode(
    bom + JSON.stringify({ ...previous.data, ...selection }, null, indent).replaceAll("\n", eol) + eol,
  );
  return {
    bytes,
    change: {
      id: "project-selection",
      componentId: "project.selection" as ComponentId,
      destination: PROJECT_SELECTION_PATH,
      action: previous.before === undefined ? "create" : "modify",
      reason: "Save selected agents and components",
      conflict: "none",
      preview: diffFields(
        {
          ...(updateMethodology && previous.data.manageMethodology !== undefined
            ? { manageMethodology: previous.data.manageMethodology }
            : {}),
          ...(updateAgents && previous.agents !== undefined ? { agents: previous.agents } : {}),
          ...(updateComponents && previous.components !== undefined ? { components: previous.components } : {}),
        },
        selection,
      ),
      ...(previous.before === undefined ? {} : { beforeDigest: fileDigest(previous.before) }),
      afterDigest: fileDigest(bytes),
    },
  };
};

/** A general setup must leave the separately managed pilot Chrome launcher alone. */
export const reservesPilotChrome = async (fs: FileSystemPort, profile: ProjectSelection): Promise<boolean> => {
  const launcher = asSafeProjectPath("scripts/chrome-mcp.mjs");
  const servers = profile.data.mcp;
  return (
    (Array.isArray(servers) && servers.some((server) => server === "chrome-devtools" || server === "chrome_devtools")) ||
    (launcher.ok && (await fs.exists(launcher.value)))
  );
};
