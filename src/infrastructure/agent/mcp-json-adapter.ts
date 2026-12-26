import type {
  AgentId,
  ComponentAdapter,
  ConfigError,
  CurrentComponentState,
  FileSystemPort,
  InspectionContext,
  JsonObject,
  ParsedConfig,
  PlanningContext,
  ProposedOperation,
  Result,
  SafeProjectPath,
  SourceDocument,
  StructuredConfigCodec,
  VerificationContext,
} from "../../domain/index.js";
import { agentLabel, asSafeProjectPath, diffFields, err, JsonStructuredConfigCodec, ok } from "../../domain/index.js";
import type { AgentTargetResolver } from "./agent-targets.js";
import type { KiroMcpComponentDefinition, McpServerDefinition, McpTransport } from "./kiro-mcp-adapter.js";
import { resolveMcpTransport } from "./kiro-mcp-adapter.js";
import { configError, isRecord, jsonAction, readJsonSource, renderJson } from "./json-document.js";
import { environmentNames, mergeObjects, safePreview, serverPatch } from "./mcp-json.js";

export const CLAUDE_MCP_PATH = ".mcp.json";
export const OPENCODE_CONFIG_PATH = "opencode.json";
export const OPENCODE_CONFIG_SCHEMA = "https://opencode.ai/config.json";

/**
 * A dialect describes how one agent spells an MCP server in its own JSON configuration. The neutral
 * transport is resolved first and only then projected, because the shapes genuinely differ: Claude
 * Code needs an explicit `type` for remote servers, while OpenCode discriminates every entry with
 * `type: "local" | "remote"` and passes the command as a single array.
 */
export interface McpJsonDialect {
  readonly agent: AgentId;
  readonly destination: string;
  /** Object holding the servers keyed by id, for example `mcpServers` or `mcp`. */
  readonly containerKey: string;
  /** Root fields added when the document is created from scratch. */
  readonly documentDefaults?: JsonObject;
  server(transport: McpTransport, definition: McpServerDefinition): JsonObject;
}

/** Environment variable names declared by a component, without any value. */
export const mcpEnvironmentNames = (definition: McpServerDefinition): readonly string[] => {
  return environmentNames(definition.env);
};

const placeholderPattern = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
/** Rewrites a `${NAME}` placeholder into the dialect's own interpolation syntax. */
const openCodePlaceholder = (value: string): string => {
  const match = placeholderPattern.exec(value);
  return match === null ? value : `{env:${match[1] as string}}`;
};

export const claudeCodeMcpDialect: McpJsonDialect = {
  agent: "claude-code",
  destination: CLAUDE_MCP_PATH,
  containerKey: "mcpServers",
  server: (transport, definition) => {
    const env = mcpEnvironmentNames(definition);
    const environment = env.length === 0 ? {} : { env: Object.fromEntries(env.map((name) => [name, `\${${name}}`])) as JsonObject };
    // A `.mcp.json` entry without `type` is read as stdio, so a remote server must declare it.
    return transport.kind === "stdio"
      ? ({
          command: transport.command,
          ...(transport.args.length === 0 ? {} : { args: [...transport.args] }),
          ...environment,
        } as JsonObject)
      : ({
          type: transport.kind,
          url: transport.url,
          ...(transport.headers === undefined ? {} : { headers: { ...transport.headers } }),
          ...environment,
        } as JsonObject);
  },
};

export const openCodeMcpDialect: McpJsonDialect = {
  agent: "opencode",
  destination: OPENCODE_CONFIG_PATH,
  containerKey: "mcp",
  documentDefaults: { $schema: OPENCODE_CONFIG_SCHEMA },
  server: (transport, definition) => {
    if (transport.kind === "stdio") {
      const env = mcpEnvironmentNames(definition);
      return {
        type: "local",
        command: [transport.command, ...transport.args],
        enabled: true,
        ...(env.length === 0 ? {} : { environment: Object.fromEntries(env.map((name) => [name, `{env:${name}}`])) as JsonObject }),
      } as JsonObject;
    }
    // OpenCode only models `local` and `remote`; sse and ws are reached through the remote type.
    return {
      type: "remote",
      url: transport.url,
      enabled: true,
      ...(transport.headers === undefined
        ? {}
        : { headers: Object.fromEntries(Object.entries(transport.headers).map(([name, value]) => [name, openCodePlaceholder(value)])) }),
    } as JsonObject;
  },
};

export interface McpJsonAdaptation {
  readonly model: JsonObject;
  readonly text: string;
  readonly serverIds: readonly string[];
  readonly changed: boolean;
}

export const mergeMcpJsonServers = (
  model: JsonObject,
  definitions: readonly McpServerDefinition[],
  dialect: McpJsonDialect,
  codec: StructuredConfigCodec<JsonObject> = new JsonStructuredConfigCodec<JsonObject>(),
): Result<JsonObject, ConfigError> => {
  const validated = codec.validate(model);
  if (!validated.ok) return validated;
  const container = validated.value[dialect.containerKey];
  if (container !== undefined && !isRecord(container))
    return err(configError(`${dialect.containerKey} must be an object`, `/${dialect.containerKey}`));
  const patch = serverPatch(definitions, dialect.containerKey, (definition) => {
    const transport = resolveMcpTransport(definition);
    return transport.ok ? ok(dialect.server(transport.value, definition)) : transport;
  });
  if (!patch.ok) return patch;
  const defaults = dialect.documentDefaults ?? {};
  // Root defaults such as `$schema` are only added when absent; a user value is never overwritten.
  const missingDefaults = Object.fromEntries(Object.entries(defaults).filter(([key]) => validated.value[key] === undefined)) as JsonObject;
  return codec.validate(mergeObjects(validated.value, { ...missingDefaults, [dialect.containerKey]: patch.value }));
};

export const adaptMcpJsonDocument = (
  source: SourceDocument,
  definitions: readonly McpServerDefinition[],
  dialect: McpJsonDialect,
  codec: StructuredConfigCodec<JsonObject> = new JsonStructuredConfigCodec<JsonObject>(),
): Result<McpJsonAdaptation, ConfigError> => {
  const parsed = codec.parse(source);
  return parsed.ok ? adaptParsed(source, parsed.value, definitions, dialect, codec) : parsed;
};

const adaptParsed = (
  source: SourceDocument,
  parsed: ParsedConfig<JsonObject>,
  definitions: readonly McpServerDefinition[],
  dialect: McpJsonDialect,
  codec: StructuredConfigCodec<JsonObject>,
): Result<McpJsonAdaptation, ConfigError> => {
  const merged = mergeMcpJsonServers(parsed.model, definitions, dialect, codec);
  if (!merged.ok) return merged;
  const rendered = renderJson(source, parsed, merged.value, codec);
  if (!rendered.ok) return rendered;
  const container = merged.value[dialect.containerKey];
  return ok({
    ...rendered.value,
    serverIds: isRecord(container) ? Object.keys(container) : [],
  });
};

/** Writes the MCP section of one agent's JSON configuration. It never starts an MCP server. */
export class McpJsonWorkspaceAdapter implements ComponentAdapter<KiroMcpComponentDefinition> {
  private readonly destination: SafeProjectPath;
  private readonly codec: StructuredConfigCodec<JsonObject>;

  public constructor(
    private readonly fileSystem: FileSystemPort,
    private readonly dialect: McpJsonDialect,
    private readonly targets: AgentTargetResolver,
    codec: StructuredConfigCodec<JsonObject> = new JsonStructuredConfigCodec<JsonObject>(),
  ) {
    const destination = asSafeProjectPath(dialect.destination);
    if (!destination.ok) throw new Error(destination.error.message);
    this.destination = destination.value;
    this.codec = codec;
  }

  public get agents(): readonly AgentId[] {
    return [this.dialect.agent];
  }

  public supports(component: KiroMcpComponentDefinition): boolean {
    return component.type === "mcp-server" && component.mcp !== undefined;
  }

  public async inspect(_ctx: InspectionContext, component: KiroMcpComponentDefinition): Promise<CurrentComponentState> {
    if (!(await this.targets.handles(this.dialect.agent, "mcp-server"))) return { present: false, destinations: [] };
    const source = await this.readSource();
    if (!source.ok) return { present: false, destinations: [this.destination] };
    const parsed = this.codec.parse(source.value);
    if (!parsed.ok) return { present: false, destinations: [this.destination] };
    const container = parsed.value.model[this.dialect.containerKey];
    const current = isRecord(container) ? container[component.mcp.id] : undefined;
    const transport = resolveMcpTransport(component.mcp);
    if (!transport.ok || !isRecord(current)) return { present: false, destinations: [this.destination] };
    const desired = this.dialect.server(transport.value, component.mcp);
    return { present: this.codec.equivalent(current, mergeObjects(current, desired)), destinations: [this.destination] };
  }

  public async propose(ctx: PlanningContext, component: KiroMcpComponentDefinition): Promise<readonly ProposedOperation[]> {
    return this.proposeAll(ctx, [component]);
  }

  /** Every MCP component of one agent shares a single destination, so they collapse into one action. */
  public async proposeAll(_ctx: PlanningContext, components: readonly KiroMcpComponentDefinition[]): Promise<readonly ProposedOperation[]> {
    if (!(await this.targets.handles(this.dialect.agent, "mcp-server"))) return [];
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
      this.dialect,
      this.codec,
    );
    if (!adapted.ok) return [];
    const existed = parsed.value.model[this.dialect.containerKey] !== undefined;
    const action = jsonAction(adapted.value.changed, existed);
    const serverIds = selected.map((component) => component.mcp.id).join(", ");
    return [
      {
        id: `mcp:${this.dialect.agent}:${componentIds.join("+")}`,
        componentId: primary.id,
        componentIds,
        destination: this.destination,
        action,
        reason: `Configure MCP ${selected.length === 1 ? "server" : "servers"} ${serverIds} for ${agentLabel(this.dialect.agent)} in ${this.dialect.destination}.`,
        conflict: action === "modify" ? "content-differs" : "none",
        preview: diffFields(safePreview(parsed.value.model, "portable"), safePreview(adapted.value.model, "portable")),
        ...(action === "preserve" ? {} : { content: adapted.value.text }),
      },
    ];
  }

  public async verify(_ctx: VerificationContext, operation: ProposedOperation): Promise<Result<void>> {
    return operation.destination === this.destination
      ? ok(undefined)
      : err({
          code: "INVALID_PLAN",
          message: `MCP operation for ${this.dialect.agent} has an unexpected destination`,
          recoverability: "none",
          path: operation.destination,
        });
  }

  private readSource(): Promise<Result<SourceDocument, ConfigError>> {
    return readJsonSource(this.fileSystem, this.destination, "Unable to read the MCP configuration");
  }
}

export const createClaudeCodeMcpAdapter = (
  fileSystem: FileSystemPort,
  targets: AgentTargetResolver,
  codec?: StructuredConfigCodec<JsonObject>,
): McpJsonWorkspaceAdapter => new McpJsonWorkspaceAdapter(fileSystem, claudeCodeMcpDialect, targets, codec);

export const createOpenCodeMcpAdapter = (
  fileSystem: FileSystemPort,
  targets: AgentTargetResolver,
  codec?: StructuredConfigCodec<JsonObject>,
): McpJsonWorkspaceAdapter => new McpJsonWorkspaceAdapter(fileSystem, openCodeMcpDialect, targets, codec);
