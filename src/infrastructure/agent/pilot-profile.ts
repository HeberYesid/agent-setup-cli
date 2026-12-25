import { isDeepStrictEqual } from "node:util";
import { AGENT_IDS, type AgentId, type SourceDocument } from "../../domain/index.js";
import { adaptCodexMcpDocument, CODEX_CONFIG_PATH } from "./codex-mcp-adapter.js";
import { adaptKiroMcpDocument, KIRO_MCP_SETTINGS_PATH, type McpServerDefinition } from "./kiro-mcp-adapter.js";
import {
  adaptMcpJsonDocument,
  claudeCodeMcpDialect,
  openCodeMcpDialect,
  CLAUDE_MCP_PATH,
  OPENCODE_CONFIG_PATH,
} from "./mcp-json-adapter.js";

export const launcher = "scripts/chrome-mcp.mjs";
export const profilePath = ".ai/project.json";
const aliases = ["chrome_devtools", "chrome-devtools"];
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export function parseObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch {
    throw new Error("JSON inválido en el proyecto.");
  }
  if (!isObject(value)) throw new Error("Se esperaba un objeto JSON.");
  return value;
}
export function selectedAgents(value: unknown): AgentId[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== "string" || !AGENT_IDS.includes(v as AgentId)))
    throw new Error("Selecciona destinos válidos con --agents " + AGENT_IDS.join(","));
  return AGENT_IDS.filter((id) => value.includes(id));
}
export function importChrome(text: string): string {
  const servers = parseObject(text).mcpServers;
  if (!isObject(servers)) throw new Error("Falta mcpServers en .mcp.json.");
  const found = aliases.filter((id) => Object.hasOwn(servers, id));
  const id = found[0];
  if (!id || found.length !== 1 || !isDeepStrictEqual(servers[id], { command: "node", args: [launcher] }))
    throw new Error("Chrome ausente, ambiguo o ajeno al piloto. Se conserva .mcp.json.");
  return id;
}
export function readProfile(text: string) {
  const data = parseObject(text);
  const id = Array.isArray(data.mcp) ? data.mcp[0] : undefined;
  if (
    data.schemaVersion !== 1 ||
    typeof id !== "string" ||
    !aliases.includes(id) ||
    !isDeepStrictEqual(data.mcp, [id]) ||
    !isDeepStrictEqual(data.tools, ["chrome-devtools-mcp"])
  )
    throw new Error("Perfil incompatible. Esta fase solo admite Chrome del piloto.");
  return { data, id, agents: selectedAgents(data.agents) };
}

type Target = { path: string; render: (source: SourceDocument, server: McpServerDefinition) => string };
const conflict = (path: string): never => {
  throw new Error("Configuración manual, incompatible o ambigua en " + path + ". No se aplicaron cambios.");
};

function codex(source: SourceDocument, server: McpServerDefinition): string {
  const eol = source.text.includes("\r\n") ? "\r\n" : "\n";
  const fail = () => conflict(source.path);
  const lines = source.text.split(eol);
  const markers = lines.flatMap((line, i) =>
    /^\s*#\s*(?:(?:BEGIN|END) piloto-ai MCP|auto-ai-setup:mcp:chrome[-_]devtools:)/.test(line) ? [i] : [],
  );
  const tables = lines.filter((line) => /^\s*\[\s*["']?mcp_servers["']?\s*\.\s*["']?chrome[-_]devtools["']?\s*[.\]]/.test(line));
  const generated = adaptCodexMcpDocument({ ...source, text: "" }, [server]);
  if (!generated.ok) return fail();
  const block = generated.value.text.trimEnd().split("\n");
  if (!markers.length) {
    if (tables.length) return fail();
    return source.text + (source.text && !source.text.endsWith("\n") ? eol : "") + block.join(eol) + eol;
  }
  const [first, last] = markers;
  if (first === undefined || last === undefined || markers.length !== 2 || tables.length !== 1) return fail();
  const legacy = lines[first] === "# BEGIN piloto-ai MCP";
  const expected = legacy
    ? ["# BEGIN piloto-ai MCP", "# Generado desde .mcp.json por scripts/mcp-sync.mjs", "", ...block.slice(1, -1), "", "# END piloto-ai MCP"]
    : block;
  const current = lines.slice(first, last + 1);
  const argIndex = legacy ? 5 : 3;
  const argLine = current[argIndex] ?? "";
  if (!argLine.startsWith("args = ")) return fail();
  let args: unknown;
  try {
    args = JSON.parse(argLine.slice(7));
  } catch {
    return fail();
  }
  // A moved clone changes only the absolute prefix of the known launcher.
  if (
    !Array.isArray(args) ||
    args.length !== 1 ||
    typeof args[0] !== "string" ||
    !/^(?:[A-Za-z]:)?\/.*\/scripts\/chrome-mcp\.mjs$/u.test(args[0].replaceAll("\\", "/"))
  )
    return fail();
  current[argIndex] = expected[argIndex] ?? "";
  if (!isDeepStrictEqual(current, expected)) return fail();
  return [...lines.slice(0, first), ...block, ...lines.slice(last + 1)].join(eol);
}

function jsonTarget(
  path: string,
  key: string,
  render: (source: SourceDocument, server: McpServerDefinition) => { ok: true; value: { text: string } } | { ok: false },
): Target {
  return {
    path,
    render(source, server) {
      const input = { ...source, text: source.text || "{}" };
      const model = parseObject(input.text);
      const container = model[key];
      if (container !== undefined && !isObject(container)) return conflict(path);
      const result = render(input, server);
      if (!result.ok) return conflict(path);
      if (isObject(container)) {
        for (const alias of aliases) {
          if (!Object.hasOwn(container, alias)) continue;
          if (alias !== server.id) return conflict(path);
          const clean = render({ ...input, text: "{}" }, server);
          if (!clean.ok) return conflict(path);
          const generated = parseObject(clean.value.text)[key];
          if (!isObject(generated) || !isDeepStrictEqual(container[alias], generated[alias])) return conflict(path);
        }
        if (Object.hasOwn(container, server.id)) return source.text;
      }
      return result.value.text;
    },
  };
}
export const pilotTargets: Partial<Record<AgentId, Target>> = {
  codex: { path: CODEX_CONFIG_PATH, render: codex },
  "claude-code": jsonTarget(CLAUDE_MCP_PATH, "mcpServers", (s, d) => adaptMcpJsonDocument(s, [d], claudeCodeMcpDialect)),
  kiro: jsonTarget(KIRO_MCP_SETTINGS_PATH, "mcpServers", (s, d) => adaptKiroMcpDocument(s, [d])),
  opencode: jsonTarget(OPENCODE_CONFIG_PATH, "mcp", (s, d) => adaptMcpJsonDocument(s, [d], openCodeMcpDialect)),
};
