import { basename, resolve } from "node:path";
import { asRecord, report, type Finding, type FindingLocation, type McpConfig } from "./config.js";
import { executableOnPath, isExecutable, projectPath } from "./filesystem.js";

const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
const stringMap = (value: unknown): value is Record<string, string> => {
  const map = asRecord(value);
  return map !== undefined && Object.values(map).every((item) => typeof item === "string");
};
const optionalStringMap = (value: unknown): boolean => value === undefined || stringMap(value);
const environmentName = /^[A-Za-z_][A-Za-z_0-9]*$/u;
const envReference = /\$\{([A-Za-z_][A-Za-z_0-9]*)(?::-([^}]*))?\}|\{env:([A-Za-z_][A-Za-z_0-9]*)\}/gu;
const absent = (name: string): boolean => {
  const value = process.env[name];
  return typeof value !== "string" || value.length === 0;
};
const fileReference = /(?:^|[/\\])~[/\\]|\{file:/u;
const pathArgument = /^(?:\.{1,2}(?:[/\\]|$)|[/\\]|[a-z]:[/\\]|~[/\\])/iu;
const knownScript = /\.(?:[cm]?js|tsx?|py|rb|sh|ps1)$/iu;
const evalOrModule = /^(?:-e|-c|-m|-Command|-EncodedCommand|--eval|--print)(?:=|$)/iu;
const runtimes = /^(?:node|nodejs|deno|bun|python(?:3(?:\.\d+)?)?|ruby|bash|sh|pwsh|powershell)(?:\.(?:exe|cmd|bat))?$/iu;

type Launch = { readonly command: string; readonly args: readonly string[]; readonly cwd?: string };
type Transport = { readonly url: string } | Launch | { readonly disabled: true };

function transport(server: Record<string, unknown>, config: McpConfig): Transport | undefined {
  const { type, url, args, cwd } = server;
  let { command } = server;
  if (
    config.agent === "opencode" &&
    type === undefined &&
    Object.keys(server).every((key) => key === "enabled") &&
    server.enabled === false
  ) {
    return { disabled: true };
  }
  const isRemote = url !== undefined;
  const expected = config.agent === "opencode" ? (isRemote ? ["remote"] : ["local"]) : isRemote ? ["http", "sse", "ws"] : ["stdio"];
  if (type === undefined && (config.agent === "opencode" || (config.agent === "claude-code" && isRemote))) return undefined;
  if (type !== undefined && (typeof type !== "string" || !expected.includes(type))) return undefined;
  if (isRemote) return text(url) && command === undefined && args === undefined && cwd === undefined ? { url } : undefined;

  let commandArgs: readonly string[] = [];
  if (config.agent === "opencode") {
    if (!strings(command) || args !== undefined) return undefined;
    commandArgs = command.slice(1);
    command = command[0];
  } else if (args !== undefined) {
    if (!strings(args)) return undefined;
    commandArgs = args;
  }
  if (!text(command) || (cwd !== undefined && !text(cwd))) return undefined;
  return cwd === undefined ? { command, args: commandArgs } : { command, args: commandArgs, cwd };
}

function environmentIsValid(server: Record<string, unknown>): boolean {
  return (
    [server.env, server.environment, server.headers, server.http_headers, server.env_http_headers].every(optionalStringMap) &&
    (server.env_vars === undefined || (strings(server.env_vars) && server.env_vars.every((name) => environmentName.test(name)))) &&
    (server.bearer_token_env_var === undefined ||
      (typeof server.bearer_token_env_var === "string" && environmentName.test(server.bearer_token_env_var))) &&
    (!stringMap(server.env_http_headers) || Object.values(server.env_http_headers).every((name) => environmentName.test(name)))
  );
}

function missingEnvironment(server: Record<string, unknown>, values: readonly string[]): number {
  const names = new Set([
    ...(strings(server.env_vars) ? server.env_vars : []),
    ...(stringMap(server.env_http_headers) ? Object.values(server.env_http_headers) : []),
    ...(text(server.bearer_token_env_var) ? [server.bearer_token_env_var] : []),
  ]);
  const maps = [server.env, server.environment, server.headers, server.http_headers].filter(stringMap);
  for (const value of [...values, ...maps.flatMap((map) => Object.values(map))]) {
    for (const [, shellName, fallback, openCodeName] of value.matchAll(envReference)) {
      const name = shellName ?? openCodeName;
      if (name !== undefined && !fallback) names.add(name);
    }
  }
  return [...names].filter(absent).length;
}

const isDynamic = (value: string): boolean => [...value.matchAll(envReference)].length > 0 || fileReference.test(value);

async function checkLaunch(root: string, launch: Launch, location: FindingLocation, findings: Finding[]): Promise<void> {
  const issue = report(findings, location);
  const cwd = launch.cwd ?? ".";
  const cwdState = isDynamic(cwd) ? "unavailable" : await projectPath(root, cwd);
  if (cwdState === "missing" || cwdState === "file")
    issue("INVALID_MCP_CWD", "El directorio de trabajo local del servidor MCP no existe o no es un directorio.");
  else if (cwdState === "unavailable")
    issue("MCP_CWD_UNVERIFIED", "No se pudo verificar el directorio de trabajo del servidor MCP dentro del proyecto.", "warning");

  const command = launch.command;
  if (isDynamic(command)) {
    issue(
      "MCP_COMMAND_UNVERIFIED",
      "El ejecutable usa una referencia dinámica. Comprueba el entorno con el que se inicia el agente.",
      "warning",
    );
  } else if (/[/\\]/u.test(command) || /^[a-z]:/iu.test(command)) {
    const state = cwdState === "directory" ? await projectPath(root, command, resolve(root, cwd)) : "unavailable";
    if (state === "unavailable")
      issue("MCP_COMMAND_UNVERIFIED", "No se pudo verificar la ruta del ejecutable dentro del proyecto.", "warning");
    else if (state !== "file" || !(await isExecutable(resolve(root, cwd, command))))
      issue("MCP_COMMAND_MISSING", "La ruta local del ejecutable MCP no existe o el archivo carece de permisos de ejecución.");
  } else if (!(await executableOnPath(command))) {
    issue("MCP_COMMAND_MISSING", "El ejecutable MCP no está disponible en el PATH actual. Revisa command y el PATH del agente.");
  }

  if (cwdState !== "directory") return;
  const script =
    runtimes.test(basename(command.replaceAll("\\", "/"))) && !launch.args.some((argument) => evalOrModule.test(argument))
      ? launch.args.findIndex((argument) => !argument.startsWith("-"))
      : -1;
  for (const [index, raw] of launch.args.entries()) {
    const optionValue = /^--[\w-]+=(.*)$/su.exec(raw)?.[1];
    const value = optionValue ?? raw;
    const scriptArgument = index === script && knownScript.test(value);
    if (!pathArgument.test(value) && !scriptArgument) continue;
    const at = report(findings, { ...location, argument: index + 1 });
    const state = isDynamic(value) ? "unavailable" : await projectPath(root, value, resolve(root, cwd));
    if (state === "missing" || (state === "directory" && scriptArgument))
      at("MCP_PATH_MISSING", "La ruta local declarada en args no existe o el script no es un archivo.");
    else if (state === "unavailable") at("MCP_PATH_UNVERIFIED", "No se pudo verificar esta ruta de args dentro del proyecto.", "warning");
  }
}

async function checkServer(value: unknown, config: McpConfig, root: string, location: FindingLocation, findings: Finding[]): Promise<void> {
  const issue = report(findings, location);
  const server = asRecord(value);
  const launch = server && transport(server, config);
  if (
    !server ||
    !launch ||
    !environmentIsValid(server) ||
    [server.enabled, server.disabled].some((flag) => flag !== undefined && typeof flag !== "boolean")
  ) {
    issue(
      "MCP_INCOMPATIBLE",
      "La entrada MCP tiene campos o un transporte incompatibles con el formato del agente. Revisa command, args, url y el entorno.",
    );
    return;
  }
  if ("disabled" in launch || server.enabled === false || server.disabled === true) return;
  if ("url" in launch) {
    const candidate = launch.url.replace(envReference, "variable");
    const url = URL.canParse(candidate) ? new URL(candidate) : undefined;
    if (!fileReference.test(candidate) && (!url || !["http:", "https:", "ws:", "wss:"].includes(url.protocol))) {
      issue("MCP_INVALID_URL", "La URL del servidor remoto es inválida. Revisa el esquema y el host.");
    }
  }
  const values = "url" in launch ? [launch.url] : [launch.command, ...launch.args, ...(launch.cwd === undefined ? [] : [launch.cwd])];
  const missing = missingEnvironment(server, values);
  if (missing > 0)
    issue(
      "MCP_ENV_MISSING",
      `El entorno actual carece de ${missing} variable(s) referenciada(s) por la entrada. Revisa las referencias del archivo.`,
      "warning",
    );
  if ("command" in launch) await checkLaunch(root, launch, location, findings);
}

export async function checkMcp(
  model: Record<string, unknown>,
  config: McpConfig,
  root: string,
  findings: Finding[],
  seen: Map<string, McpConfig["path"]>,
): Promise<number> {
  const location = { agent: config.agent, path: config.path };
  const raw = model[config.key];
  if (raw === undefined) {
    const otherDialect = ["mcpServers", "mcp_servers", "mcp"].some((key) => key !== config.key && Object.hasOwn(model, key));
    if (otherDialect)
      report(findings, location)("MCP_INCOMPATIBLE", `Este agente espera las definiciones MCP en la sección ${config.key}.`);
    return 0;
  }
  const servers = asRecord(raw);
  if (servers === undefined) {
    report(findings, location)("MCP_INCOMPATIBLE", `La sección ${config.key} debe ser un objeto con una entrada por servidor.`);
    return 0;
  }
  const entries = Object.entries(servers);
  for (const [index, [name, value]] of entries.entries()) {
    const entry = { ...location, entry: index + 1 };
    const key = `${config.agent}:${name === "chrome_devtools" ? "chrome-devtools" : name}`;
    const prior = seen.get(key);
    if (prior !== undefined) {
      report(findings, entry)(
        "MCP_DUPLICATE",
        prior === config.path
          ? "Dos entradas de este archivo identifican el mismo servidor del piloto."
          : `Otra entrada del agente identifica el mismo servidor en ${prior}. Revisa las dos definiciones.`,
        "warning",
      );
    } else {
      seen.set(key, config.path);
    }
    await checkServer(value, config, root, entry, findings);
  }
  return entries.length;
}
