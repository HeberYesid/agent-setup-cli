import { subcommandUsage } from "./subcommand-usage.js";
import type { SessionInput, UserInteraction } from "../application/session/contracts.js";
import type { ExecutionSummary } from "../domain/observability/models.js";
import type { ExitCode } from "../domain/shared/types.js";
import { AGENT_IDS, type AgentId } from "../domain/agent/models.js";
import { asSha256, type ComponentId, type Sha256 } from "../domain/shared/types.js";
import { componentIds } from "../application/session/project-selection.js";
import { InteractiveUserInteraction, type CliTerminal, type InteractionPresentationOptions } from "./terminal.js";
import {
  JSON_FLAG,
  APPLY_FLAG,
  NON_INTERACTIVE_FLAG,
  NO_ANIMATION_FLAG,
  missingAutomationInput,
  planCommand,
  resolveInvocation,
  type ResolvedInvocation,
} from "./invocation.js";
import { writeJsonSummary } from "./json-output.js";
import { createAutomationUserInteraction } from "./automation.js";

export interface CliParseError {
  readonly code: "CLI_INVALID_ARGUMENT";
  readonly message: string;
  readonly argument?: string;
}

export type CliParseResult = { readonly ok: true; readonly value: SessionInput } | { readonly ok: false; readonly error: CliParseError };

export interface CliDependencies {
  readonly session?: { run(input: SessionInput, ui: UserInteraction): Promise<ExecutionSummary> };
  readonly ui?: UserInteraction;
  /**
   * Builds the interactive interaction once the invocation is parsed, so presentation preferences
   * that live outside the session contract — such as `--verbose` — actually reach the renderer. It
   * takes precedence over the pre-built {@link CliDependencies.ui}, which cannot observe them.
   */
  readonly createUi?: (preferences: CliInteractionPreferences) => UserInteraction;
  readonly terminal?: Pick<CliTerminal, "inputIsTTY" | "outputIsTTY">;
  /**
   * Sink for the machine-readable mode. It receives exactly one fully prepared, redacted, and
   * validated JSON value, or nothing at all when preparation fails. Usage and version answers are
   * also written here, because they are requested output rather than diagnostics.
   */
  readonly stdout?: (text: string) => void;
  /** Diagnostic sink. Invocation errors are never mixed into stdout data. */
  readonly stderr?: (text: string) => void;
  /** Reported by `--version`; supplied by the composition root that owns the package metadata. */
  readonly version?: string;
}

/** Presentation preferences parsed from the invocation but owned by the CLI, not by the session. */
export interface CliInteractionPreferences {
  /** Adds stack evidence and decision context to every rendered event. */
  readonly verbose: boolean;
}

export const HELP_FLAGS = ["--help", "-h"] as const;
export const VERSION_FLAGS = ["--version", "-V"] as const;

/** Usage text for `--help` and for any invocation the parser rejects. */
export const usageText = (): string =>
  [
    "Usage: auto-ai-setup [options]",
    "  ↑↓ Move   Space Select   Enter Continue   ← Back   ? Help   Esc Cancel",
    "  --path <path>          Project folder (required for automation)",
    "  --agents <list>        " + AGENT_IDS.join(", "),
    "  --mode auto|manual     Compatible defaults or custom selection",
    "  --components <list>    Select compatible component IDs",
    "  --apply <fingerprint>  Approve the current preview",
    "  --[no-]methodology    Manage project workflow, templates and verification",
    "  --verbose              Show evidence and details",
    "  --recover              Restore an interrupted transaction, even with --json",
    "  --no-animation         Disable animation",
    "  --non-interactive      Preview by default. Requires --mode auto unless recovering",
    "  --json                 Non-interactive, one JSON summary",
    "  -h, --help             Show help",
    "  -V, --version          Show version",
    "",
    "Commands:",
    "  profile catalog | profile list | profile show <name>",
    "  history [--path <path>] [--json]",
    "  undo --last [--path <path>] [--apply <fingerprint>]",
    "  profile save <name> [--agents <list>] [--components <list> | --exclude <list>] [--methodology]",
    "  profile apply <name> [--path <path>] [--methodology] [--apply <fingerprint>]",
    ...Object.values(subcommandUsage).map((line) => "  " + line),
    "",
    "NO_COLOR or TERM=dumb disables color. AUTO_AI_SETUP_NO_ANIMATION disables animation.",
    "Exit: 0 done or cancelled, 1 rolled back or pending, 2 invalid input, 3 incomplete.",
  ].join("\n");

export const parseArgsResult = (args: readonly string[]): CliParseResult => {
  const command = planCommand(args[0]);
  let targetPath: string | undefined;
  let mode: string | undefined;
  let agents: readonly AgentId[] | undefined;
  let components: readonly ComponentId[] | undefined;
  let fingerprint: Sha256 | undefined;
  let check = false;
  let methodology: boolean | undefined;
  let verbose = false;
  let recover = false;
  const invalid = (message: string, argument: string): CliParseResult => ({
    ok: false,
    error: { code: "CLI_INVALID_ARGUMENT", message, argument },
  });
  const valued = new Set<string>();
  for (let index = command === undefined ? 0 : 1; index < args.length; index += 1) {
    const argument = args[index];
    if (
      argument === "--path" ||
      argument === "--mode" ||
      argument === "--agents" ||
      argument === "--components" ||
      argument === APPLY_FLAG
    ) {
      if (valued.has(argument)) return invalid(`${argument} can only appear once`, argument);
      valued.add(argument);
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--"))
        return { ok: false, error: { code: "CLI_INVALID_ARGUMENT", message: `${argument} requires a value`, argument } };
      if (argument === "--path") targetPath = next;
      else if (argument === "--mode") mode = next;
      else if (argument === "--components") {
        try {
          components = componentIds(next.split(",").map((entry) => entry.trim()));
        } catch (cause) {
          return invalid(cause instanceof Error ? cause.message : "Invalid component selection", argument);
        }
      } else if (argument === APPLY_FLAG) {
        const digest = asSha256(next);
        if (!digest.ok) return invalid("--apply requires a 64-digit hexadecimal SHA-256 fingerprint", argument);
        fingerprint = digest.value;
      } else {
        const requested = next
          .split(",")
          .map((entry) => entry.trim().toLowerCase())
          .filter((entry) => entry.length > 0);
        const unknown = requested.filter((entry) => !(AGENT_IDS as readonly string[]).includes(entry));
        if (unknown.length > 0)
          return {
            ok: false,
            error: {
              code: "CLI_INVALID_ARGUMENT",
              message: `--agents accepts only ${AGENT_IDS.join(", ")}; unknown: ${unknown.join(", ")}`,
              argument: next,
            },
          };
        if (requested.length === 0)
          return { ok: false, error: { code: "CLI_INVALID_ARGUMENT", message: "--agents requires a value", argument } };
        agents = AGENT_IDS.filter((agent) => requested.includes(agent));
      }
      index += 1;
    } else if (argument === "--methodology" || argument === "--no-methodology") {
      if (methodology !== undefined) return invalid("Choose a single methodology option", argument);
      methodology = argument === "--methodology";
    } else if (argument === "--verbose") verbose = true;
    else if (argument === "--recover") recover = true;
    else if (argument === "--check" && command === "sync" && !check) check = true;
    else if (argument === JSON_FLAG || argument === NON_INTERACTIVE_FLAG || argument === NO_ANIMATION_FLAG) {
      // Routing and presentation switches: recognized here so the existing parser does not reject
      // them, and consumed by resolveInvocation or by the presentation boundary rather than by the
      // session input contract.
      continue;
    } else
      return {
        ok: false,
        error: {
          code: "CLI_INVALID_ARGUMENT",
          message: `Unknown argument: ${argument}`,
          ...(argument === undefined ? {} : { argument }),
        },
      };
  }
  if (recover && (methodology !== undefined || command !== undefined || fingerprint !== undefined || components !== undefined))
    return invalid("--recover cannot be combined with component selection or planning commands", "--recover");
  if (fingerprint !== undefined && (check || command === "diff"))
    return invalid("--apply requires setup or sync without --check", APPLY_FLAG);
  if (command !== undefined) mode ??= "auto";
  if (mode !== undefined && mode !== "auto" && mode !== "manual")
    return { ok: false, error: { code: "CLI_INVALID_ARGUMENT", message: "--mode accepts auto or manual", argument: mode } };
  return {
    ok: true,
    value: {
      ...(targetPath === undefined ? {} : { targetPath }),
      ...(mode === undefined ? {} : { mode }),
      ...(agents === undefined ? {} : { agents }),
      ...(components === undefined ? {} : { components }),
      ...(command === undefined && fingerprint === undefined
        ? {}
        : {
            planRequest: { check, ...(fingerprint === undefined ? {} : { fingerprint }) },
          }),
      ...(methodology === undefined ? {} : { methodology }),
      verbose,
      recover,
    },
  };
};

/**
 * Backwards-compatible parser for consumers that already use parseArgs.
 *
 * A rejected invocation no longer fabricates a value: it yields the default input instead of placing
 * the error message in `mode`, where a caller could mistake it for a selection mode. Use
 * `parseArgsResult` when the rejection itself must be observed.
 */
export const parseArgs = (args: readonly string[] = []): SessionInput => {
  const parsed = parseArgsResult(args);
  return parsed.ok ? parsed.value : { verbose: false, recover: false };
};

/**
 * Runs the CLI. The invocation mode is resolved before anything interactive is constructed: an
 * explicit `--json`/`--non-interactive` switch, a redirected standard stream, or missing automation
 * input routes to the existing pipeline with its existing stages, outputs, and exit codes, and never
 * instantiates a TUI adapter or control.
 */
export const runCli = async (args: readonly string[] = [], dependencies: CliDependencies = {}): Promise<ExitCode> => {
  const diagnose = (text: string): void => dependencies.stderr?.(`${text}\n`);
  // Usage and version are requested output, not diagnostics: they go to stdout so `$(cli --version)`
  // and `cli --help | less` work. They are answered first because they need no project, no session,
  // and no terminal.
  const answer = (text: string): void => {
    if (dependencies.stdout === undefined) diagnose(text);
    else dependencies.stdout(`${text}\n`);
  };
  if (args.some((argument) => (HELP_FLAGS as readonly string[]).includes(argument))) {
    answer(usageText());
    return 0;
  }
  if (args.some((argument) => (VERSION_FLAGS as readonly string[]).includes(argument))) {
    answer(dependencies.version ?? "unknown");
    return 0;
  }

  const parsed = parseArgsResult(args);
  if (!parsed.ok) {
    // An invocation error used to exit silently, leaving no way to tell what was wrong.
    diagnose(`auto-ai-setup: ${parsed.error.message}`);
    diagnose("");
    diagnose(usageText());
    return 2;
  }

  const invocation: ResolvedInvocation = resolveInvocation({
    args,
    inputIsTTY: dependencies.terminal?.inputIsTTY ?? true,
    outputIsTTY: dependencies.terminal?.outputIsTTY ?? true,
  });

  // A non-interactive run must never wait for input it did not receive; it finishes immediately with
  // the existing invalid-input code and leaves the project untouched.
  const missing = invocation.interactiveAllowed ? [] : missingAutomationInput(parsed.value);
  if (missing.length > 0) {
    diagnose(`auto-ai-setup: non-interactive mode requires ${missing.join(" and ")}`);
    return 2;
  }
  if (!invocation.interactiveAllowed && !parsed.value.recover && parsed.value.mode !== "auto") {
    diagnose("auto-ai-setup: non-interactive mode requires --mode auto");
    return 2;
  }
  const input: SessionInput =
    !invocation.interactiveAllowed && !parsed.value.recover && parsed.value.planRequest === undefined
      ? { ...parsed.value, planRequest: { check: false } }
      : parsed.value;

  if (dependencies.session === undefined) return 2;
  // The automation interaction supplies inputs and events. Explicit consent comes from the plan fingerprint.
  const interaction = invocation.interactiveAllowed
    ? (dependencies.createUi?.({ verbose: input.verbose }) ?? dependencies.ui)
    : createAutomationUserInteraction(input, {
        verbose: input.verbose,
        ...(invocation.mode.kind === "json" || dependencies.stdout === undefined
          ? {}
          : { write: (line: string) => dependencies.stdout?.(`${line}\n`) }),
      });
  if (interaction === undefined) return 2;
  try {
    const summary = await dependencies.session.run(input, interaction);
    if (invocation.mode.kind === "json" && dependencies.stdout !== undefined) {
      const written = writeJsonSummary(summary, dependencies.stdout);
      // A preparation or redaction failure writes zero bytes and returns the controlled error code.
      if (!written.ok) return 3;
    } else if (!invocation.interactiveAllowed && summary.preview !== undefined && summary.status === "preview") {
      for (const change of summary.preview.changes) {
        answer(`${change.action} ${change.destination}${change.conflict === "none" ? "" : ` (${change.conflict})`}`);
        if (change.difference?.kind === "text") {
          if (change.difference.removedLineCount > 0) answer(`  - ${change.difference.removedLineCount} lines removed`);
          for (const line of change.difference.added) answer(`  + ${line}`);
          if (change.difference.truncated) answer("  Diff truncated");
        } else if (change.difference?.kind === "fields") {
          for (const field of change.difference.changes)
            answer(`  ${field.action} ${field.path} ${JSON.stringify(field.after ?? field.before)}`);
        }
      }
      answer(`Fingerprint: ${summary.preview.fingerprint}`);
    }
    return summary.exitCode;
  } catch (cause) {
    return cause instanceof Error && /cancel|abort/i.test(cause.message) ? 0 : 3;
  }
};

export const createInteractiveUserInteraction = (
  terminal: CliTerminal,
  verbose = false,
  presentation: InteractionPresentationOptions = {},
): UserInteraction => new InteractiveUserInteraction(terminal, verbose, undefined, presentation);
