import type { ConfigError, JsonObject, JsonValue, Result } from "../../domain/index.js";
import { err, ok } from "../../domain/index.js";
import type { EnvironmentVariableInput, McpServerDefinition } from "./kiro-mcp-adapter.js";
import { configError, isRecord } from "./json-document.js";

export const environmentNames = (env: EnvironmentVariableInput | undefined): readonly string[] => {
  if (env === undefined) return [];
  return (Array.isArray(env) ? env : Object.keys(env)).filter(
    (name, index, names) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && names.indexOf(name) === index,
  );
};

export const mergeObjects = (base: JsonObject, patch: JsonObject): JsonObject => {
  const result: Record<string, JsonValue> = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) {
    const current = result[key];
    result[key] = isRecord(current) && isRecord(value) ? mergeObjects(current, value) : structuredClone(value);
  }
  return result;
};

// Collect all selected servers before merging so unrelated settings are copied only once.
export function serverPatch(
  definitions: readonly McpServerDefinition[],
  containerKey: string,
  build: (definition: McpServerDefinition) => Result<JsonObject, ConfigError>,
): Result<JsonObject, ConfigError> {
  const servers = new Map<string, JsonObject>();
  for (const definition of definitions) {
    const { id } = definition;
    if (servers.has(id)) return err(configError(`Duplicate MCP server id: ${id}`, `/${containerKey}/${id}`));
    const server = build(definition);
    if (!server.ok) return server;
    servers.set(id, server.value);
  }
  return ok(Object.fromEntries(servers));
}

export const safePreview = (value: JsonValue, syntax: "kiro" | "portable"): JsonValue => {
  if (Array.isArray(value)) return value.map((entry) => safePreview(entry, syntax));
  if (!isRecord(value)) return value;
  const result: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    if ((key === "env" || (syntax === "portable" && key === "environment")) && isRecord(entry)) {
      result[key] = Object.fromEntries(Object.keys(entry).map((name) => [name, `\${${name}}`])) as JsonObject;
      continue;
    }
    if (key === "headers" && isRecord(entry)) {
      result[key] = Object.fromEntries(
        Object.entries(entry).map(([name, header]) => [
          name,
          typeof header === "string" &&
          (isPlaceholder(header) || (syntax === "portable" && /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/.test(header)))
            ? header
            : "***",
        ]),
      ) as JsonObject;
      continue;
    }
    result[key] = safePreview(entry, syntax);
  }
  return result;
};

export const isPlaceholder = (value: string): boolean => /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value);
