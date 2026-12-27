import type {
  ComponentAdapter,
  ComponentDefinition,
  CurrentComponentState,
  FileSystemPort,
  InspectionContext,
  PlanningContext,
  ProposedOperation,
  Result,
  VerificationContext,
  JsonObject,
  JsonValue,
  ManagedPatch,
  ParsedConfig,
  SourceDocument,
  StructuredConfigCodec,
  ConfigError,
  SafeProjectPath,
} from "../../domain/index.js";
import { asSafeProjectPath, err, ok } from "../../domain/index.js";
import { JsonStructuredConfigCodec, diffFields } from "../../domain/index.js";
import { configError, isRecord, jsonAction, readJsonSource, renderJson } from "./json-document.js";
import { environmentNames, mergeObjects, safePreview, serverPatch, isPlaceholder } from "./mcp-json.js";

export const KIRO_MCP_SETTINGS_PATH = ".kiro/settings/mcp.json";
export const MCP_SETTINGS_PATH = KIRO_MCP_SETTINGS_PATH;

export type EnvironmentVariableInput = readonly string[] | Readonly<Record<string, string>>;

/**
 * Transport of an MCP server, kept agent-neutral on purpose: every agent spells the same transport
 * differently (Kiro infers it from `url`, Claude Code requires `type`, VS Code nests servers under
 * another key), so the dialect belongs to the adapter and not to the component definition.
 */
export type McpTransportKind = "stdio" | "http" | "sse" | "ws";
export const MCP_REMOTE_TRANSPORTS: readonly McpTransportKind[] = ["http", "sse", "ws"];

export interface McpStdioTransport {
  readonly kind: "stdio";
  readonly command: string;
  readonly args: readonly string[];
}

export interface McpRemoteTransport {
  readonly kind: "http" | "sse" | "ws";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type McpTransport = McpStdioTransport | McpRemoteTransport;

/** A catalog-provided MCP definition. `env` values are deliberately ignored. */
export interface McpServerDefinition {
  readonly id: string;
  readonly startupTimeoutSeconds?: number;
  readonly transport?: McpTransportKind;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: EnvironmentVariableInput;
  readonly configuration?: JsonObject;
  readonly options?: JsonObject;
}

export interface KiroMcpComponentDefinition extends ComponentDefinition {
  readonly type: "mcp-server";
  readonly mcp: McpServerDefinition;
}

export interface McpWorkspaceAdaptation {
  readonly model: JsonObject;
  readonly text: string;
  readonly style: ParsedConfig<JsonObject>["style"];
  readonly serverIds: readonly string[];
  readonly environmentVariableNames: readonly string[];
  readonly changed: boolean;
}

const isNonEmpty = (value: string): boolean => value.trim().length > 0;
const environmentObject = (value: JsonValue | undefined, path: string): Result<JsonObject, ConfigError> => {
  if (value === undefined) return ok({});
  if (Array.isArray(value)) {
    if (!value.every((entry) => typeof entry === "string")) return err(configError("MCP env must contain variable names", path));
    const names = environmentNames(value as readonly string[]);
    if (names.length !== value.length) return err(configError("MCP env contains an invalid variable name", path));
    return ok(Object.fromEntries(names.map((name) => [name, `\${${name}}`])) as JsonObject);
  }
  if (!isRecord(value)) return err(configError("MCP env must be an object or a list of names", path));
  const names = Object.keys(value);
  if (names.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))
    return err(configError("MCP env contains an invalid variable name", path));
  return ok(Object.fromEntries(names.map((name) => [name, `\${${name}}`])) as JsonObject);
};

const isLoopbackHost = (hostname: string): boolean =>
  hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";

/**
 * Remote MCP endpoints must be HTTPS; plain HTTP is only tolerated for loopback, mirroring the rule
 * every supported agent enforces. Rejecting here keeps an invalid endpoint out of the change plan.
 */
const isAllowedRemoteUrl = (raw: string): boolean => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopbackHost(url.hostname);
};

const definitionUrl = (definition: McpServerDefinition): string | undefined => {
  if (definition.url !== undefined) return definition.url;
  const fromConfiguration = definition.configuration?.url;
  return typeof fromConfiguration === "string" ? fromConfiguration : undefined;
};

/**
 * Resolves the transport without inspecting the target dialect. Returns `ok(undefined)` when the
 * definition carries no transport hint at all, so a definition that only patches unknown fields of an
 * existing entry stays valid.
 */
const resolveOptionalTransport = (definition: McpServerDefinition): Result<McpTransport | undefined, ConfigError> => {
  const path = `/mcpServers/${definition.id}`;
  const url = definitionUrl(definition);
  const kind: McpTransportKind | undefined =
    definition.transport ?? (definition.command !== undefined ? "stdio" : url !== undefined ? "http" : undefined);
  if (kind === undefined) return ok(undefined);
  if (kind === "stdio") {
    if (definition.command === undefined || !isNonEmpty(definition.command))
      return err(configError("A stdio MCP server requires a command", path));
    if (url !== undefined) return err(configError("A stdio MCP server must not declare a url", path));
    return ok({ kind, command: definition.command, args: definition.args === undefined ? [] : [...definition.args] });
  }
  if (url === undefined || !isNonEmpty(url)) return err(configError(`A ${kind} MCP server requires a url`, path));
  if (!isAllowedRemoteUrl(url)) return err(configError("A remote MCP url must use https, or http on loopback", path));
  if (definition.command !== undefined) return err(configError(`A ${kind} MCP server must not declare a command`, path));
  const headers = definition.headers;
  if (headers !== undefined) {
    for (const [name, value] of Object.entries(headers))
      if (!isPlaceholder(value))
        return err(configError(`MCP header ${name} must reference an environment variable such as \${TOKEN}`, `${path}/headers`));
  }
  return ok(headers === undefined ? { kind, url } : { kind, url, headers });
};

/** Public resolver for adapters that must know the transport, e.g. to emit an explicit `type` field. */
export const resolveMcpTransport = (definition: McpServerDefinition): Result<McpTransport, ConfigError> => {
  const resolved = resolveOptionalTransport(definition);
  if (!resolved.ok) return resolved;
  return resolved.value === undefined
    ? err(configError("MCP server declares no transport", `/mcpServers/${definition.id}`))
    : ok(resolved.value);
};

/**
 * Kiro dialect: a stdio server is `command`/`args` and a remote server is a bare `url`, with no
 * explicit `type` discriminator. Other agents require different shapes, which is why the transport is
 * resolved from the neutral definition instead of being copied verbatim.
 */
const kiroTransportFields = (transport: McpTransport): JsonObject =>
  transport.kind === "stdio"
    ? ({ command: transport.command, ...(transport.args.length === 0 ? {} : { args: [...transport.args] }) } as JsonObject)
    : ({ url: transport.url, ...(transport.headers === undefined ? {} : { headers: { ...transport.headers } }) } as JsonObject);

const desiredServer = (definition: McpServerDefinition): Result<JsonObject, ConfigError> => {
  if (!isNonEmpty(definition.id)) return err(configError("MCP server id must not be empty", "/mcpServers"));
  if (definition.command !== undefined && !isNonEmpty(definition.command))
    return err(configError("MCP command must not be empty", "/mcpServers"));
  if (definition.args !== undefined && !definition.args.every((arg) => typeof arg === "string"))
    return err(configError("MCP args must contain strings", "/mcpServers"));
  let result: JsonObject = definition.configuration === undefined ? {} : structuredClone(definition.configuration);
  if (definition.options !== undefined) result = mergeObjects(result, definition.options);
  const envResult = environmentObject(result.env, `/mcpServers/${definition.id}/env`);
  if (!envResult.ok) return envResult;
  if (definition.env !== undefined) {
    const names = environmentNames(definition.env);
    if (names.length !== (Array.isArray(definition.env) ? definition.env.length : Object.keys(definition.env).length))
      return err(configError("MCP env contains an invalid variable name", `/mcpServers/${definition.id}/env`));
    result = mergeObjects(result, {
      env: mergeObjects(envResult.value, Object.fromEntries(names.map((name) => [name, `\${${name}}`])) as JsonObject),
    });
  } else if (result.env !== undefined) {
    result = mergeObjects(result, { env: envResult.value });
  }
  const transport = resolveOptionalTransport(definition);
  if (!transport.ok) return transport;
  if (transport.value !== undefined) result = mergeObjects(result, kiroTransportFields(transport.value));
  return ok(result);
};

const serversFromModel = (model: JsonObject): Result<JsonObject, ConfigError> => {
  const servers = model.mcpServers;
  if (servers === undefined) return ok({});
  if (!isRecord(servers)) return err(configError("mcpServers must be an object", "/mcpServers"));
  for (const [id, value] of Object.entries(servers))
    if (!isRecord(value)) return err(configError(`MCP server ${id} must be an object`, `/mcpServers/${id}`));
  return ok(servers);
};

export const mergeMcpServers = (
  model: JsonObject,
  definitions: readonly McpServerDefinition[],
  codec: StructuredConfigCodec<JsonObject> = new JsonStructuredConfigCodec<JsonObject>(),
): Result<JsonObject, ConfigError> => {
  const validated = codec.validate(model);
  if (!validated.ok) return validated;
  const existingResult = serversFromModel(validated.value);
  if (!existingResult.ok) return existingResult;
  const patch = serverPatch(definitions, "mcpServers", desiredServer);
  if (!patch.ok) return patch;
  const merged = mergeObjects(validated.value, { mcpServers: patch.value });
  return codec.validate(merged);
};

export const adaptKiroMcpDocument = (
  source: SourceDocument,
  definitions: readonly McpServerDefinition[],
  codec: StructuredConfigCodec<JsonObject> = new JsonStructuredConfigCodec<JsonObject>(),
): Result<McpWorkspaceAdaptation, ConfigError> => {
  const parsed = codec.parse(source);
  return parsed.ok ? adaptParsed(source, parsed.value, definitions, codec) : parsed;
};

const adaptParsed = (
  source: SourceDocument,
  parsed: ParsedConfig<JsonObject>,
  definitions: readonly McpServerDefinition[],
  codec: StructuredConfigCodec<JsonObject>,
): Result<McpWorkspaceAdaptation, ConfigError> => {
  const merged = mergeMcpServers(parsed.model, definitions, codec);
  if (!merged.ok) return merged;
  const rendered = renderJson(source, parsed, merged.value, codec);
  if (!rendered.ok) return rendered;
  const names = definitions.flatMap((definition) => environmentNames(definition.env));
  return ok({
    ...rendered.value,
    style: parsed.style,
    serverIds: Object.keys(merged.value.mcpServers as JsonObject),
    environmentVariableNames: [...new Set(names)].sort(),
  });
};

export class KiroMcpWorkspaceAdapter implements ComponentAdapter<KiroMcpComponentDefinition> {
  private readonly codec: StructuredConfigCodec<JsonObject>;
  private readonly destination: SafeProjectPath;

  public constructor(
    private readonly fileSystem: FileSystemPort,
    codec: StructuredConfigCodec<JsonObject> = new JsonStructuredConfigCodec<JsonObject>(),
    private readonly targets?: import("./agent-targets.js").AgentTargetResolver,
  ) {
    this.codec = codec;
    const destination = asSafeProjectPath(KIRO_MCP_SETTINGS_PATH);
    if (!destination.ok) throw new Error(destination.error.message);
    this.destination = destination.value;
  }

  public readonly agents = ["kiro"] as const;

  public supports(component: KiroMcpComponentDefinition): boolean {
    return component.type === "mcp-server" && component.mcp !== undefined;
  }

  /** Without a resolver the adapter is unconditional, which keeps a Kiro-only setup simple. */
  private async applies(): Promise<boolean> {
    return this.targets === undefined || (await this.targets.handles("kiro", "mcp-server"));
  }

  public async inspect(_ctx: InspectionContext, component: KiroMcpComponentDefinition): Promise<CurrentComponentState> {
    if (!(await this.applies())) return { present: false, destinations: [] };
    const source = await this.readSource();
    if (!source.ok) return { present: false, destinations: [] };
    const parsed = this.codec.parse(source.value);
    if (!parsed.ok) return { present: false, destinations: [this.destination] };
    const current = isRecord(parsed.value.model.mcpServers) ? parsed.value.model.mcpServers[component.mcp.id] : undefined;
    const desired = desiredServer(component.mcp);
    return {
      present: desired.ok && isRecord(current) && this.codec.equivalent(current, mergeObjects(current, desired.value)),
      destinations: [this.destination],
    };
  }

  public async propose(_ctx: PlanningContext, component: KiroMcpComponentDefinition): Promise<readonly ProposedOperation[]> {
    return this.proposeAll(_ctx, [component]);
  }

  /**
   * Every MCP component writes the same workspace settings file, so the selection is merged into one
   * operation. Proposing one action per component would produce several actions for a single
   * destination, which a change plan rejects.
   */
  public async proposeAll(_ctx: PlanningContext, components: readonly KiroMcpComponentDefinition[]): Promise<readonly ProposedOperation[]> {
    if (!(await this.applies())) return [];
    const selected = [...components].sort((left, right) => left.id.localeCompare(right.id));
    const primary = selected[0];
    if (primary === undefined) return [];
    const componentIds = selected.map((component) => component.id);
    const source = await this.readSource();
    if (!source.ok) return [];
    const parsed = this.codec.parse(source.value);
    if (!parsed.ok) return [];
    const adapted = adaptParsed(
      source.value,
      parsed.value,
      selected.map((component) => component.mcp),
      this.codec,
    );
    if (!adapted.ok) return [];
    const action = jsonAction(adapted.value.changed, parsed.value.model.mcpServers !== undefined);
    const preview = diffFields(safePreview(parsed.value.model, "kiro"), safePreview(adapted.value.model, "kiro"));
    const serverIds = selected.map((component) => component.mcp.id).join(", ");
    return [
      {
        id: `mcp:kiro:${componentIds.join("+")}`,
        componentId: primary.id,
        componentIds,
        destination: this.destination,
        action,
        reason: `Configure MCP ${selected.length === 1 ? "server" : "servers"} ${serverIds} in the Kiro workspace settings.`,
        conflict: action === "modify" ? "content-differs" : "none",
        preview,
        ...(action === "preserve" ? {} : { content: adapted.value.text }),
      },
    ];
  }

  public async verify(_ctx: VerificationContext, operation: ProposedOperation): Promise<Result<void>> {
    return operation.destination === this.destination
      ? ok(undefined)
      : err({
          code: "INVALID_PLAN",
          message: "MCP operation has an unexpected destination",
          recoverability: "none",
          path: operation.destination,
        });
  }

  private readSource(): Promise<Result<SourceDocument, ConfigError>> {
    return readJsonSource(this.fileSystem, this.destination, "Unable to read MCP settings");
  }
}

export const createKiroMcpWorkspaceAdapter = (
  fileSystem: FileSystemPort,
  codec?: StructuredConfigCodec<JsonObject>,
  targets?: import("./agent-targets.js").AgentTargetResolver,
): KiroMcpWorkspaceAdapter => new KiroMcpWorkspaceAdapter(fileSystem, codec, targets);
export const kiroMcpWorkspaceAdapter = KiroMcpWorkspaceAdapter;
export type { ManagedPatch };
