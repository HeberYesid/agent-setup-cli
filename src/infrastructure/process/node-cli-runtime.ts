import { stripVTControlCharacters } from "node:util";
import { TransactionHistory } from "../transaction/history.js";
import { Wizard } from "../../cli/wizard.js";
import { emitKeypressEvents, type Key } from "node:readline";
import { subcommandUsage } from "../../cli/subcommand-usage.js";
import { createInterface } from "node:readline/promises";
import { selectedAgents } from "../agent/pilot-profile.js";
import { pilotTools } from "./pilot-tools.js";
import { methodology } from "./methodology.js";
import { pilotMcp } from "./pilot-mcp.js";
import { profileCommand } from "./profiles.js";
import { runHistory } from "../../cli/history.js";
import { runDoctor } from "../../cli/doctor.js";
import { createRequire } from "node:module";
import { stdin, stdout, stderr, env } from "node:process";
import type { AgentId, CanonicalPath } from "../../domain/index.js";
import {
  createAgentTargetResolver,
  createFixedAgentTargetResolver,
  createClaudeCodeCommandAdapter,
  createClaudeCodeHookAdapter,
  createClaudeCodeMcpAdapter,
  createClaudeRulesAdapter,
  createCodexHookAdapter,
  createCodexMcpAdapter,
  createKiroSteeringAdapter,
  createOpenCodeCommandAdapter,
  createOpenCodeMcpAdapter,
  createSharedAgentsRuleAdapter,
  createBuiltinAgentComponents,
  createKiroCommandAdapter,
  createKiroHookAdapter,
  createKiroMcpWorkspaceAdapter,
} from "../agent/index.js";
import { createMidudevAutoSkillsGateway, createFileSystemSkillOwnershipStore } from "../catalog/index.js";
import { NodeProjectGateway, NodeTransactionalFileSystem } from "../fs/index.js";
import { createDefaultDetectorRegistry } from "../../domain/project/detectors.js";
import { createRegisteredAutoSkillsProcessAdapter } from "./autoskills-process.js";
import { PersistentTransactionEngine } from "../transaction/engine.js";
import { ComponentInspectionProjection } from "../../application/session/component-inspection.js";
import {
  FileSystemRecoveryJournalReader,
  ProjectEvidenceStackAnalyzer,
  createSessionOrchestrator,
} from "../../application/session/orchestrator.js";
import {
  AGENT_IDS,
  asCanonicalPath,
  compareComponentDefinitions,
  createChangePlanner,
  ImmutableApprovalPolicy,
} from "../../domain/index.js";
import { runCli, type CliDependencies, type CliInteractionPreferences } from "../../cli/index.js";
import type { CliTerminal } from "../../cli/terminal.js";
import type { UserInteraction } from "../../application/session/contracts.js";

export class NodeCliTerminal implements CliTerminal {
  public readonly inputIsTTY = Boolean(stdin.isTTY);
  public readonly outputIsTTY = Boolean(stdout.isTTY);
  public get columns(): number | undefined {
    return typeof stdout.columns === "number" ? stdout.columns : undefined;
  }
  public async question(prompt: string) {
    const reader = createInterface({ input: stdin, output: stdout });
    const abort = new AbortController();
    reader.once("SIGINT", () => abort.abort());
    try {
      return await reader.question(prompt, { signal: abort.signal });
    } finally {
      reader.close();
    }
  }
  public animate = false;
  private spinner: ReturnType<typeof setInterval> | undefined;
  public busy() {
    if (!this.animate) return;
    let frame = 0;
    this.spinner = setInterval(() => stdout.write("\r " + "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[frame++ % 10] + " Applying changes…"), 90);
    this.spinner.unref();
  }
  private stop() {
    if (this.spinner) {
      clearInterval(this.spinner);
      this.spinner = undefined;
      stdout.write("\r\x1b[2K");
    }
  }
  public write(line: string) {
    this.stop();
    stdout.write(line + "\n");
  }
  public pauseInput() {
    stdin.pause();
  }
  public resumeInput() {
    /* Input resumes when the next menu opens. */
  }
  public close() {
    this.stop();
    if (this.inputIsTTY) stdin.pause();
  }
  private async lineMenu(draw: (height: number, width: number) => string[], key: (name: string) => boolean) {
    for (;;) {
      this.write(draw(16, 72).join("\n"));
      const input = await this.question("Type a key name or press Enter › ");
      const answer = input === " " ? "space" : input.trim().toLowerCase();
      if (key(answer === "esc" ? "escape" : !answer || answer === "enter" ? "return" : answer)) return;
    }
  }
  public menu(draw: (height: number, width: number) => string[], key: (name: string) => boolean) {
    if (env.TERM === "dumb" || !stdin.isTTY || !stdout.isTTY) return this.lineMenu(draw, key);
    return new Promise<void>((resolve, reject) => {
      let count = 0;
      const raw = Boolean(stdin.isRaw);
      const clear = () => {
        if (count) stdout.write("\x1b[" + count + "A\r\x1b[J");
      };
      const finish = (err?: unknown) => {
        stdin.off("keypress", press);
        stdout.off("resize", refresh);
        stdin.off("end", cancel);
        stdin.setRawMode(raw);
        stdin.pause();
        clear();
        stdout.write("\x1b[?25h");
        if (err) reject(err);
        else resolve();
      };
      const cancel = () => finish(new Error("Cancelled"));
      const refresh = () => {
        try {
          const width = Math.max(10, (stdout.columns || 80) - 2);
          const lines = draw(Math.max(5, (stdout.rows || 24) - 3), width);
          clear();
          count = 0;
          for (const line of lines) {
            stdout.write(line + "\n");
            count += Math.max(1, Math.ceil(stripVTControlCharacters(line).length / (width + 2)));
          }
        } catch (error) {
          finish(error);
        }
      };
      const press = (_: string, k: Key) => {
        if (k.ctrl && (k.name === "c" || k.name === "d")) return cancel();
        try {
          if (key(_ === "?" || _ === "/" ? _ : k.name === "enter" ? "return" : (k.name ?? ""))) return finish();
        } catch (error) {
          return finish(error);
        }
        refresh();
      };
      emitKeypressEvents(stdin);
      stdin.setRawMode(true);
      stdin.on("keypress", press);
      stdin.once("end", cancel);
      stdout.on("resize", refresh);
      stdin.resume();
      stdout.write("\x1b[?25l");
      refresh();
    });
  }
}
const createRootFileSystem = (root: CanonicalPath): NodeTransactionalFileSystem => new NodeTransactionalFileSystem(root);

const createAgentProjection = (
  root: CanonicalPath,
  agents?: readonly AgentId[],
  snapshot?: import("../../domain/index.js").FileSystemPort,
): ComponentInspectionProjection => {
  const fileSystem = snapshot ?? createRootFileSystem(root);
  // One resolver per projection: the target agents must be identical for every adapter in a run,
  // otherwise the plan would not be deterministic. An explicit user selection is honoured as-is;
  // only without one does the run fall back to detecting footprints.
  const targets = agents === undefined ? createAgentTargetResolver(fileSystem) : createFixedAgentTargetResolver(agents);
  return new ComponentInspectionProjection({
    fileSystem,
    agentTargets: () => targets.targets(),
    adapters: [
      createKiroMcpWorkspaceAdapter(fileSystem, undefined, targets),
      createClaudeCodeMcpAdapter(fileSystem, targets),
      createCodexMcpAdapter(fileSystem, targets),
      createOpenCodeMcpAdapter(fileSystem, targets),
      createSharedAgentsRuleAdapter(fileSystem, targets),
      createClaudeRulesAdapter(fileSystem, targets),
      createKiroSteeringAdapter(fileSystem, targets),
      createKiroCommandAdapter(fileSystem, undefined, targets),
      createClaudeCodeCommandAdapter(fileSystem, targets),
      createOpenCodeCommandAdapter(fileSystem, targets),
      createKiroHookAdapter(fileSystem, undefined, targets),
      createClaudeCodeHookAdapter(fileSystem, targets),
      createCodexHookAdapter(fileSystem, targets),
    ],
  });
};

/** Reads the published version from the package manifest that ships next to `dist/`. */
const packageVersion = (): string | undefined => {
  try {
    const manifest = createRequire(import.meta.url)("../../../package.json") as { readonly version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : undefined;
  } catch {
    return undefined;
  }
};

export const createDefaultCliDependencies = (
  exclude: readonly string[] = [],
): { readonly terminal: NodeCliTerminal; readonly dependencies: CliDependencies } => {
  const terminal = new NodeCliTerminal();
  // Styling is a presentation preference resolved once, here at the composition root: a live output
  // TTY that has not opted out through NO_COLOR / TERM=dumb. Everything downstream stays plain text.
  const noColor = (env.NO_COLOR ?? "").length > 0 || env.TERM === "dumb";
  const presentation = {
    color: terminal.outputIsTTY && !noColor,
    unicode: /utf-?8/iu.test(env.LC_ALL ?? env.LC_CTYPE ?? env.LANG ?? "") || (env.WT_SESSION ?? "").length > 0,
  };
  // The interaction is built after the invocation is parsed, so `--verbose` reaches the renderer
  // instead of being fixed at composition time.
  const createUi = (preferences: CliInteractionPreferences): UserInteraction =>
    new Wizard(
      terminal,
      preferences.verbose,
      presentation.color,
      (root) => new TransactionHistory(createRootFileSystem(root), root),
      packageVersion() ?? "",
    );
  const projectGateway = new NodeProjectGateway(undefined, { reuseValidationInventory: true });
  const registry = createDefaultDetectorRegistry();
  const processExecutor = createRegisteredAutoSkillsProcessAdapter();
  const stackAnalyzer = new ProjectEvidenceStackAnalyzer(projectGateway, registry);
  const session = createSessionOrchestrator({
    projectGateway,
    stackAnalyzer,
    componentDefinitions: createBuiltinAgentComponents(),
    excludedComponents: exclude,
    methodology,
    planningFileSystem: createRootFileSystem,
    planner: createChangePlanner(),
    approvalPolicy: new ImmutableApprovalPolicy(),
    projectionFactory: createAgentProjection,
    transactionFactory: (root, context) => {
      const fileSystem = createRootFileSystem(root);
      return new PersistentTransactionEngine({
        fileSystem,
        stateStore: createFileSystemSkillOwnershipStore(fileSystem),
        componentDefinitions: createBuiltinAgentComponents(),
        // Without the resolved contents the engine has no implementation for an approved file
        // operation and the whole transaction fails closed.
        ...(context?.fileContents === undefined ? {} : { fileContents: context.fileContents }),
      });
    },
    catalogFactory: (root) => {
      const fileSystem = createRootFileSystem(root);
      return createMidudevAutoSkillsGateway(processExecutor, {
        root,
        authorizeListing: () => true,
        fileSystem,
        ownershipStore: createFileSystemSkillOwnershipStore(fileSystem),
      });
    },
    recoveryFactory: (root) => new FileSystemRecoveryJournalReader(createRootFileSystem(root)),
    // Detection only preselects the interactive answer, so the fallback is empty: "nothing detected"
    // must be reported as such instead of as "every agent".
    agentDetector: async (root) => [...(await createAgentTargetResolver(createRootFileSystem(root), []).targets())],
  });
  return {
    terminal,
    dependencies: {
      session,
      createUi,
      terminal,
      // Machine-readable mode writes exactly one fully prepared, redacted JSON value; usage and
      // version answers also belong to stdout because the user asked for them.
      stdout: (text: string) => {
        stdout.write(text);
      },
      // Diagnostics never contaminate the data stream.
      stderr: (text: string) => {
        stderr.write(text);
      },
      version: packageVersion() ?? "unknown",
    },
  };
};

function runTools(args: readonly string[]) {
  const [action, flag, path, ...updates] = args;
  if (!action || flag !== "--path" || !path || path.startsWith("--") || (action !== "update" && updates.length))
    throw Error("Usage: " + subcommandUsage.tools + " or " + subcommandUsage.update);
  return pilotTools(path, action, updates);
}

async function listCatalog(args: readonly string[]) {
  const [flag, list] = args;
  if (args.length !== 0 && (args.length !== 2 || flag !== "--agents" || !list)) throw new Error("Uso: " + subcommandUsage.catalog);
  const agents = list === undefined ? AGENT_IDS : selectedAgents(list.split(",").map((agent) => agent.trim()));
  const root = asCanonicalPath(process.cwd());
  if (!root.ok) throw new Error(root.error.message);
  const definitions = [...createBuiltinAgentComponents()].sort(compareComponentDefinitions);
  const availability = await createAgentProjection(root.value, agents).agentAvailability(definitions);
  return definitions.flatMap(({ id, type, name, description, compatibility }) => {
    const availableAgents = availability.get(id) ?? [];
    return availableAgents.length === 0 ? [] : [{ id, type, name, description, compatibility, availableAgents }];
  });
}

export const runNodeCli = async (args: readonly string[] = process.argv.slice(2)): Promise<void> => {
  const [command, ...options] = args;
  if (command === "doctor") {
    process.exitCode = await runDoctor(args);
    return;
  }
  if (command === "history" || command === "undo") {
    process.exitCode = await runHistory(args);
    return;
  }
  if (command === "profile") {
    try {
      const result = await profileCommand(options);
      if ("invocation" in result) return result.exclude ? runSession(result.invocation, result.exclude) : runNodeCli(result.invocation);
      stdout.write(JSON.stringify(result.output) + "\n");
      process.exitCode = 0;
    } catch (error) {
      stderr.write((error instanceof Error ? error.message : "Profile error") + "\n");
      process.exitCode = 2;
    }
    return;
  }
  if (command === "catalog" || command === "tools" || command === "mcp" || command === "methodology") {
    try {
      const result =
        command === "catalog"
          ? await listCatalog(options)
          : command === "tools"
            ? runTools(options)
            : await pilotMcp(options, command === "methodology");
      stdout.write(JSON.stringify(result) + "\n");
      const checking = command === "tools" || options.includes("--check");
      process.exitCode = checking && "status" in result && result.status === "pending" ? 1 : 0;
    } catch (error) {
      stderr.write((error instanceof Error ? error.message : "Error in " + command) + "\n");
      process.exitCode = 2;
    }
    return;
  }
  return runSession(args);
};

async function runSession(args: readonly string[], exclude?: readonly string[]) {
  const { terminal, dependencies } = createDefaultCliDependencies(exclude);
  terminal.animate =
    terminal.outputIsTTY &&
    terminal.inputIsTTY &&
    env.TERM !== "dumb" &&
    !env.AUTO_AI_SETUP_NO_ANIMATION &&
    !args.includes("--no-animation");
  try {
    process.exitCode = await runCli(args, dependencies);
  } finally {
    terminal.close();
  }
}
