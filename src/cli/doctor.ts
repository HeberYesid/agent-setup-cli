import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_IDS, DEFERRED_AGENTS, agentDescriptor } from "../domain/agent/models.js";
import { packageManagerLocks, resolveManager } from "../domain/project/package-managers.js";
import { asRecord, hookConfigs, mcpConfigs, parseConfig, report, type Finding, type McpConfig } from "./doctor/config.js";
import { projectPath, projectRoot, readConfig } from "./doctor/filesystem.js";
import { checkMcp } from "./doctor/mcp.js";

const usage = "doctor [--path <ruta>] [--json]";
const deferredFootprints: Readonly<Partial<Record<string, readonly string[]>>> = {
  cursor: [".cursor"],
  "github-copilot": [".github/copilot-instructions.md"],
  "gemini-cli": [".gemini", "GEMINI.md"],
  windsurf: [".windsurf"],
};

type AgentReport = {
  readonly id: string;
  readonly label: string;
  readonly footprints: readonly string[];
  readonly deferred: readonly string[];
  readonly available: boolean;
};
type DoctorReport = {
  readonly schemaVersion: 1;
  readonly agents: AgentReport[];
  readonly mcp: { path: string; servers: number }[];
  readonly findings: Finding[];
};

function parseArgs(args: readonly string[]): string | undefined {
  if (args[0] !== "doctor") return undefined;
  let path: string | undefined;
  let json = false;
  for (let index = 1; index < args.length; index += 1) {
    if (args[index] === "--json" && !json) {
      json = true;
    } else if (args[index] === "--path" && path === undefined) {
      const value = args[++index];
      if (value === undefined || value.trim() === "" || value.startsWith("--")) return undefined;
      path = value;
    } else {
      return undefined;
    }
  }
  return path ?? ".";
}

async function detectAgents(root: string, result: DoctorReport): Promise<void> {
  const footprintExists = new Map<string, boolean>();
  const present = async (paths: readonly string[]): Promise<string[]> => {
    const found: string[] = [];
    for (const path of paths) {
      if (!footprintExists.has(path)) {
        const state = await projectPath(root, path);
        if (state === "unavailable")
          report(result.findings, { path })(
            "FOOTPRINT_UNVERIFIED",
            "No se pudo verificar esta señal del agente dentro del proyecto.",
            "warning",
          );
        const directory = !/\.(?:md|jsonc?)$/u.test(path);
        footprintExists.set(path, state === (directory ? "directory" : "file"));
      }
      if (footprintExists.get(path)) found.push(path);
    }
    return found;
  };
  for (const id of AGENT_IDS) {
    const descriptor = agentDescriptor(id);
    const footprints = await present(descriptor.footprints);
    if (footprints.length === 0) continue;
    const deferred = Object.entries(descriptor.capabilities)
      .filter(([, capability]) => capability.status === "deferred")
      .map(([type]) => type);
    result.agents.push({ id, label: descriptor.label, footprints, deferred, available: true });
  }
  for (const agent of DEFERRED_AGENTS) {
    const footprints = await present(deferredFootprints[agent.id] ?? []);
    if (footprints.length > 0) result.agents.push({ id: agent.id, label: agent.label, footprints, deferred: [], available: false });
  }
}

async function load(
  root: string,
  format: McpConfig["format"],
  findings: Finding[],
  location: { readonly path: string; readonly agent?: McpConfig["agent"]; readonly entry?: number },
  filePath = location.path,
): Promise<Record<string, unknown> | undefined> {
  const file = await readConfig(root, filePath);
  if (file.state === "file") return parseConfig(file.text, format, location, findings);
  if (file.state === "unavailable")
    report(findings, location)(
      "CONFIG_UNREADABLE",
      "No se pudo leer la configuración como archivo UTF-8 local de hasta 1 MiB. Revisa el tipo de archivo, los enlaces y los permisos.",
    );
  return undefined;
}

async function checkHooks(root: string, findings: Finding[]): Promise<void> {
  for (const config of hookConfigs) {
    const model = await load(root, "json", findings, config);
    if (model?.hooks === undefined) continue;
    const hooks = asRecord(model.hooks);
    if (
      !hooks ||
      Object.values(hooks).some((groups) => !Array.isArray(groups) || groups.some((group) => !Array.isArray(asRecord(group)?.hooks)))
    ) {
      report(findings, config)("HOOKS_INCOMPATIBLE", "La sección hooks debe agrupar listas de hooks por evento.");
    }
  }
  const path = ".kiro/hooks";
  const directory = await projectPath(root, path);
  if (directory === "missing") return;
  const location = { path, agent: "kiro" as const };
  try {
    if (directory !== "directory") throw new Error();
    const files = (await readdir(join(root, path))).filter((file) => file.endsWith(".json")).sort();
    for (const [index, file] of files.entries()) {
      const entry = { ...location, entry: index + 1 };
      const model = await load(root, "json", findings, entry, join(path, file));
      if (model?.hooks !== undefined && !Array.isArray(model.hooks))
        report(findings, entry)("HOOKS_INCOMPATIBLE", "La sección hooks de este archivo de Kiro debe ser una lista.");
    }
  } catch {
    report(findings, location)("CONFIG_UNREADABLE", "No se pudo leer el directorio local de hooks de Kiro.");
  }
}

async function checkPackageManager(root: string, findings: Finding[]): Promise<void> {
  const path = "package.json";
  const model = await load(root, "json", findings, { path });
  const locks = new Set<string>();
  for (const lock of packageManagerLocks) {
    if ((await projectPath(root, lock)) === "file") locks.add(lock);
  }
  if (model?.packageManager === undefined && locks.size === 0) return;
  try {
    resolveManager(model?.packageManager, locks);
  } catch {
    report(findings, { path })(
      "PACKAGE_MANAGER_INCOMPATIBLE",
      "Revisa que packageManager y los lockfiles de la raíz indiquen el mismo gestor compatible con auto-ai-setup.",
      "warning",
    );
  }
}

async function inspect(root: string, result: DoctorReport): Promise<void> {
  if (Number(process.versions.node.split(".")[0]) < 22)
    report(result.findings, {})("NODE_UNSUPPORTED", "Se requiere Node.js 22 o superior.");
  const documents = new Map<string, string>();
  for (const path of ["AGENTS.md", "CLAUDE.md", ".kiro/steering/auto-ai-setup.md"]) {
    const file = await readConfig(root, path);
    if (file.state !== "file") continue;
    const content = file.text.replaceAll("\r\n", "\n").trim();
    if (!content || content.includes("<!-- auto-ai-setup:")) continue;
    const original = documents.get(content);
    if (original) {
      report(result.findings, { path })(
        "DUPLICATE_INSTRUCTIONS",
        `Las instrucciones coinciden con ${original}. Revisa si deben mantenerse por separado.`,
        "warning",
      );
    } else documents.set(content, path);
  }
  await detectAgents(root, result);
  const seen = new Map<string, McpConfig["path"]>();
  for (const config of mcpConfigs) {
    const model = await load(root, config.format, result.findings, config);
    if (model === undefined) continue;
    const servers = await checkMcp(model, config, root, result.findings, seen);
    result.mcp.push({ path: config.path, servers });
  }
  await checkHooks(root, result.findings);
  await checkPackageManager(root, result.findings);
}

function renderText(result: DoctorReport, exitCode: number): string {
  const lines = ["Doctor de auto-ai-setup", "Node.js " + process.versions.node];
  if (result.agents.length === 0) lines.push("No hay señales de agentes en el diagnóstico.");
  for (const agent of result.agents) {
    const support = agent.available
      ? agent.deferred.length
        ? ` · soporte diferido para ${agent.deferred.join(", ")}`
        : ""
      : " · soporte diferido";
    lines.push(`- ${agent.label} (${agent.footprints.join(", ")})${support}`);
  }
  for (const config of result.mcp) lines.push(`- ${config.path} · ${config.servers} servidor(es) MCP`);
  for (const finding of result.findings) {
    const severity = finding.severity === "error" ? "ERROR" : "AVISO";
    const location = [
      finding.path,
      finding.line === undefined ? undefined : `línea ${finding.line}, columna ${finding.column}`,
      finding.entry === undefined ? undefined : `entrada ${finding.entry}`,
      finding.argument === undefined ? undefined : `argumento ${finding.argument}`,
    ]
      .filter((part) => part !== undefined)
      .join(" · ");
    lines.push(`[${severity}] ${location ? location + " · " : ""}${finding.message}`);
  }
  if (exitCode === 0 && result.findings.length === 0) lines.push("Sin incidencias en las comprobaciones locales.");
  return lines.join("\n");
}

/** Inspect project files and executable metadata and write exactly one report to stdout. */
export async function runDoctor(args: readonly string[]): Promise<number> {
  const result: DoctorReport = { schemaVersion: 1, agents: [], mcp: [], findings: [] };
  const requestedPath = parseArgs(args);
  let exitCode = 2;
  if (requestedPath === undefined) {
    report(result.findings, {})("INVALID_ARGUMENT", `Uso de auto-ai-setup: ${usage}`);
  } else {
    const root = await projectRoot(requestedPath);
    if (root === undefined)
      report(result.findings, {})("INVALID_ROOT", "La ruta del proyecto debe apuntar a un directorio local accesible.");
    else {
      await inspect(root, result);
      exitCode = result.findings.some((finding) => finding.severity === "error") ? 1 : 0;
    }
  }
  // Both renderers consume only static labels and numeric locations. Raw configuration, option
  // values, parser exceptions, and filesystem paths discovered at runtime never enter the report.
  const output = args.includes("--json")
    ? JSON.stringify({ ...result, nodeVersion: process.versions.node, exitCode })
    : renderText(result, exitCode);
  process.stdout.write(output + "\n");
  return exitCode;
}
