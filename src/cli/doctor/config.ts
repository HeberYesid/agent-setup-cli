import { parse, TomlError } from "smol-toml";
import { jsonStructuredConfigCodec } from "../../domain/config/json-codec.js";
import type { AgentId } from "../../domain/agent/models.js";
import { asSafeProjectPath } from "../../domain/shared/types.js";
import { KIRO_MCP_SETTINGS_PATH } from "../../infrastructure/agent/kiro-mcp-adapter.js";
import { CODEX_CONFIG_PATH } from "../../infrastructure/agent/codex-mcp-adapter.js";
import { CLAUDE_MCP_PATH, OPENCODE_CONFIG_PATH } from "../../infrastructure/agent/mcp-json-adapter.js";
import { CLAUDE_SETTINGS_PATH, CODEX_HOOKS_PATH } from "../../infrastructure/agent/hooks-json-adapter.js";

export const mcpConfigs = [
  { path: KIRO_MCP_SETTINGS_PATH, agent: "kiro", key: "mcpServers", format: "json" },
  { path: CLAUDE_MCP_PATH, agent: "claude-code", key: "mcpServers", format: "json" },
  { path: CODEX_CONFIG_PATH, agent: "codex", key: "mcp_servers", format: "toml" },
  { path: OPENCODE_CONFIG_PATH, agent: "opencode", key: "mcp", format: "jsonc" },
  { path: "opencode.jsonc", agent: "opencode", key: "mcp", format: "jsonc" },
] as const;

export const hookConfigs = [
  { path: CLAUDE_SETTINGS_PATH, agent: "claude-code" },
  { path: ".claude/settings.local.json", agent: "claude-code" },
  { path: CODEX_HOOKS_PATH, agent: "codex" },
] as const;

export type McpConfig = (typeof mcpConfigs)[number];
export type FindingLocation = {
  readonly path?: string;
  readonly agent?: AgentId;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  readonly entry?: number;
  readonly argument?: number;
};
export type Finding = FindingLocation & {
  readonly code: string;
  readonly severity: "warning" | "error";
  readonly message: string;
};

export const report =
  (findings: Finding[], { path, agent, line, column, entry, argument }: FindingLocation) =>
  (code: string, message: string, severity: Finding["severity"] = "error"): void => {
    findings.push({
      code,
      severity,
      message,
      ...(path === undefined ? {} : { path }),
      ...(agent === undefined ? {} : { agent }),
      ...(line === undefined ? {} : { line }),
      ...(column === undefined ? {} : { column }),
      ...(entry === undefined ? {} : { entry }),
      ...(argument === undefined ? {} : { argument }),
    });
  };

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
    ? (value as Record<string, unknown>)
    : undefined;

// Keep positions intact for the strict JSON codec, which detects duplicate and unsafe keys.
const normalizeJsonc = (text: string): string =>
  text
    .replace(/"(?:[^"\\\r\n]|\\[^\r\n])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, (token) =>
      token.startsWith("/") ? token.replace(/[^\r\n]/g, " ") : token,
    )
    .replace(/"(?:[^"\\\r\n]|\\[^\r\n])*"|,(?=[ \t\r\n]*[}\]])/gu, (token, offset: number, input: string) => {
      if (token !== ",") return token;
      let previous = offset - 1;
      while (/[ \t\r\n]/u.test(input.charAt(previous))) previous -= 1;
      return /[0-9"el}\]]/u.test(input.charAt(previous)) ? " " : token;
    });

export function parseConfig(
  text: string,
  format: "json" | "jsonc" | "toml",
  location: FindingLocation & { readonly path: string },
  findings: Finding[],
): Record<string, unknown> | undefined {
  const source = format === "jsonc" ? normalizeJsonc(text) : text;
  try {
    if (format === "toml") return parse(source, { maxDepth: 64, unsafeKeyBehaviour: "throw" });
    const path = asSafeProjectPath(location.path);
    if (!path.ok) throw new Error("Invalid config path");
    const result = jsonStructuredConfigCodec.parse({ path: path.value, text: source, format: "json" });
    if (result.ok) return result.value.model;
    const at = report(findings, { ...location, line: result.error.line, column: result.error.column });
    if (result.error.code === "DUPLICATE_KEY")
      at("DUPLICATE_KEY", "La configuración declara una clave más de una vez. Revisa la línea indicada.");
    else at("INVALID_CONFIG", "El archivo contiene JSON inválido o una estructura de configuración incompatible.");
  } catch (error) {
    const at = report(findings, error instanceof TomlError ? { ...location, line: error.line, column: error.column } : location);
    if (error instanceof TomlError && /duplicate|already (?:defined|exists)|redefin/iu.test(error.message.split("\n", 1)[0] ?? "")) {
      at("DUPLICATE_KEY", "La configuración TOML repite una clave o tabla. Revisa la línea indicada.");
    } else {
      at("INVALID_CONFIG", "El archivo no se pudo interpretar como configuración válida.");
    }
  }
  return undefined;
}
