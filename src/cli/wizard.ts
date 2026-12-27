import { resolve, basename } from "node:path";
import { EditSetup, type SessionInput } from "../domain/shared/ports.js";
import type { CanonicalPath } from "../domain/index.js";
import type { TransactionHistory } from "../infrastructure/transaction/history.js";
import { menu, clean, type Row } from "./setup-menu.js";
import {
  agentDescriptor,
  SecretRedactor,
  type AgentSelectionView,
  type ChangePlan,
  type ComponentSelectionView,
  type ComponentDefinition,
  type CompatibilityDecision,
  type RedactedEvent,
  type StackConflict,
  type OperationId,
} from "../domain/index.js";
import { InteractiveUserInteraction, type CliTerminal } from "./terminal.js";
import { createStyle } from "./presentation.js";

export interface Screen extends CliTerminal {
  busy?(): void;
  menu(draw: (height: number, width: number) => string[], key: (name: string) => boolean): Promise<void>;
}
const groups: Record<string, string> = {
  "mcp-server": "MCP",
  "agent-rule": "Rules",
  "agent-command": "Commands",
  "agent-hook": "Hooks",
  skill: "Skills",
};

const conflictText = {
  none: "",
  "content-differs": "Existing content differs from the proposal.",
  "invalid-managed-markers": "The managed section has missing or damaged markers.",
  "ownership-unknown": "This file may contain settings managed by another tool.",
};
function describeFile(c: ChangePlan["fileChanges"][number]) {
  const warning = conflictText[c.conflict];
  const preview = c.preview;
  const value = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join(", ") : (JSON.stringify(v) ?? "—"));
  const summary =
    preview.kind === "text"
      ? preview.content
      : preview.changes
          .map((f) => {
            if (f.action === "add") return "+ " + f.path + "  " + value(f.after);
            if (f.action === "remove") return "− " + f.path + "  " + value(f.before);
            return "~ " + f.path + "  " + value(f.before) + " → " + value(f.after);
          })
          .join("\n");
  return {
    detail: [warning, summary || "No field changes"].filter(Boolean).join("\n"),
    ...(preview.kind === "text" ? {} : { json: JSON.stringify(preview.changes, null, 2) }),
  };
}
export class Wizard extends InteractiveUserInteraction {
  private readonly paint;
  private readonly safe = new SecretRedactor();
  private stack = "";
  private agents: string[] = [];

  constructor(
    private screen: Screen,
    private detailed = false,
    color = true,
    private history?: (root: CanonicalPath) => Pick<TransactionHistory, "list" | "undoLast">,
    private version = "",
  ) {
    super(screen, detailed, undefined, { color, unicode: true });
    this.paint = createStyle(color);
  }

  private project = "";
  private root = "";
  private next = "";
  private saved = false;
  private action = "setup";
  private fixedComponents = false;
  private fixedAgents = false;
  private draft: string[] | undefined;
  private agentDraft: string[] | undefined;
  private externalDone = false;
  private catalog: readonly ComponentDefinition[] = [];
  private names: readonly string[] = [];
  private unchanged = 0;
  private pick(heading: string, rows: Row[], initial?: boolean[], hint = "", back?: (selected: number[]) => void, step = 0) {
    return menu(this.screen, this.paint, heading, rows, initial, hint, back, step);
  }
  private inspect(heading: string, rows: Row[]) {
    return menu(this.screen, this.paint, heading, rows, undefined, "", undefined, 0, true);
  }
  private back = (stage: string) => () => {
    this.next = stage;
    throw new EditSetup();
  };
  async startSetup(
    root: CanonicalPath,
    input: SessionInput,
    saved: boolean,
    agents: SessionInput["agents"],
    components: SessionInput["components"],
    methodology = false,
  ) {
    if (this.root !== root) {
      this.draft = components?.slice();
      this.agentDraft = agents?.slice();
      this.externalDone = false;
      this.includeMethodology = false;
      this.next = "";
      this.action = "setup";
    }
    this.root = root;
    this.project = basename(root);
    this.saved = saved;
    this.fixedComponents = !!input.components;
    this.fixedAgents = !!input.agents;
    if (!saved || input.methodology !== undefined || input.mode || input.components || input.agents) return "setup" as const;
    if (this.next === "components" || this.next === "agents") return this.next;
    this.next = "";
    for (;;) {
      const [i] = await this.pick(
        "Manage " + this.project,
        [
          { label: "Manage components", detail: "Edit saved choices. Existing files are kept when deselected." },
          { label: "Manage agents", detail: "Choose targets for future updates. Existing files are kept." },
          { label: "Check configuration", detail: "Check saved choices without writing files" },
          { label: "View history" },
          { label: "Undo last setup" },
          {
            label: methodology ? "Stop managing methodology" : "Add methodology",
            detail: "Existing files are kept. Review changes before applying.",
          },
          { label: "Exit" },
        ],
        undefined,
        "Existing configuration · " + (agents?.length ?? 0) + " agents · " + (components?.length ?? 0) + " components",
        this.canEditPath ? this.back("project") : undefined,
      );
      if (i === 0 || i === 1 || i === 2) {
        const action = i === 0 ? "components" : i === 1 ? "agents" : "check";
        this.action = action;
        return action;
      }
      if (i === 5) {
        this.action = "methodology";
        return "methodology" as const;
      }
      if (i === 6 || !this.history) return "exit" as const;
      const history = this.history(root);
      if (i === 3) {
        const entries = await history.list();
        await this.inspect(
          "Setup history",
          entries.length
            ? entries.map((e) => ({
                label: e.completedAt + " · " + (e.undoneAt ? "undone" : e.status),
                detail: e.operations.map((o) => o.action + " " + o.destination).join("\n"),
              }))
            : [{ label: "No saved transactions" }],
        );
      } else {
        const preview = await history.undoLast();
        if (preview.status !== "preview" || typeof preview.fingerprint !== "string") {
          await this.pick("Undo unavailable", [{ label: "Back" }], undefined, preview.errors?.join("\n") ?? preview.status);
          continue;
        }
        const changes = preview.changes as { action: string; destination: string }[];
        await this.pick(
          "Undo · " + changes.length + " files",
          changes.map((c) => ({ label: c.action + " " + c.destination, detail: c.destination })),
          undefined,
          "Review before confirming",
        );
        if (await this.yes("Undo last setup?", changes.length + " files will be restored or removed", "Undo now")) {
          const result = await history.undoLast(preview.fingerprint);
          if (result.exitCode !== 0) throw Error(result.errors?.join(" ") ?? result.status);
          this.screen.write(this.paint.green(" ✓ Last setup undone"));
          return "exit" as const;
        }
      }
    }
  }
  async showCheck(plan: ChangePlan) {
    const files = plan.fileChanges.filter((c) => c.action !== "preserve" || c.conflict !== "none");
    this.screen.write(
      files.length
        ? this.paint.yellow(" " + files.length + " items need attention")
        : this.paint.green(" ✓ Already up to date · " + plan.fileChanges.length + " files unchanged"),
    );
    for (const c of files) this.screen.write(clean(" " + c.action + " " + c.destination));
    for (const w of plan.warnings) this.screen.write(clean(w.message));
  }
  showCatalog(items: readonly ComponentDefinition[]) {
    this.catalog = items;
  }
  showSelection(names: readonly string[]) {
    this.names = names;
  }
  private canEditPath = false;
  private path = ".";
  override async chooseTarget(initial = ".") {
    this.canEditPath = true;
    if (this.next && this.next !== "project") return this.path;
    this.next = "";
    this.path = this.root || initial;
    if (!this.history) return (await this.screen.question("Project folder › ")).trim() || initial;
    for (;;) {
      const [i] = await this.pick(
        "AUTO AI SETUP  " + this.version,
        [
          { label: "Continue with " + basename(resolve(this.path)), detail: resolve(this.path) },
          { label: "E  Edit project folder", shortcut: "e", detail: "Enter a relative or absolute path" },
        ],
        undefined,
        "Configure your AI coding environment",
        undefined,
        1,
      );
      if (!i) return this.path;
      this.path = (await this.screen.question(" Project folder [" + clean(this.path) + "] › ")).trim() || this.path;
    }
  }
  override async chooseAgents(view: AgentSelectionView) {
    if (this.agentDraft && ["skills", "mode", "components"].includes(this.next))
      return view.candidates.filter((id) => this.agentDraft?.includes(id));
    this.next = "";
    const ids = await this.pick(
      "Choose agents",
      view.candidates.map((id) => {
        const a = agentDescriptor(id);
        return {
          label: a.label + (view.detected.includes(id) ? " · detected" : ""),
          detail: Object.entries(a.capabilities)
            .filter(([k, v]) => k !== "skill" && v.status === "supported")
            .map(([k]) => groups[k])
            .join(" · "),
        };
      }),
      view.candidates.map((id) => (this.agentDraft ?? view.detected).includes(id)),
      this.project + "\n" + this.stack,
      this.saved || this.canEditPath
        ? (selected) => {
            this.agentDraft = selected.map((i) => view.candidates[i]!);
            this.back(this.saved ? "home" : "project")();
          }
        : undefined,
      2,
    );
    const picked = ids.map((i) => view.candidates[i]!);
    this.agentDraft = picked;
    return picked;
  }
  includeMethodology = false;
  private modeFixed = false;
  override async chooseMode(initial?: string) {
    this.modeFixed = !!initial;
    if (this.fixedComponents) return "auto" as const;
    if (this.next === "components") {
      this.draft ??= this.catalog.map((d) => d.id);
      return "manual" as const;
    }
    if (initial === "auto" || initial === "manual") return initial;
    this.next = "";
    const [choice] = await this.pick(
      "How would you like to set up?",
      [
        { label: "Recommended", detail: "Use " + this.catalog.length + " compatible components" },
        { label: "Customize", detail: "Choose components individually" },
        { label: "Recommended + methodology", detail: "Include project workflow, templates, task tracking and verifier" },
        { label: "Customize + methodology", detail: "Choose components and include the project workflow" },
      ],
      undefined,
      this.stack,
      this.back(this.externalDone ? "agents" : "skills"),
      3,
    );
    this.includeMethodology = choice === 2 || choice === 3;
    return choice === 0 || choice === 2 ? ("auto" as const) : ("manual" as const);
  }
  override async confirmExternal(command: readonly string[]) {
    if (this.externalDone || this.next === "mode" || this.next === "components") return false;
    this.next = "";
    const [i] = await this.pick(
      "Optional skills",
      [{ label: "Skip for now" }, { label: "Open autoskills ↗", detail: clean(command.join(" ")) }],
      undefined,
      "Discover skills for your project.\nExternal tool · Network access · May write files\nOutside plan and rollback · Output is not redacted",
      this.fixedAgents || this.saved ? (this.canEditPath ? this.back("project") : undefined) : this.back("agents"),
      2,
    );
    this.externalDone = i === 1;
    return this.externalDone;
  }
  private async yes(prompt: string, detail: string, action = "Continue") {
    return (
      (
        await this.pick(prompt, [
          { label: action === "Open autoskills" ? "Skip" : action === "Replace" ? "Keep existing file" : "Cancel", detail },
          { label: action, detail },
        ])
      )[0] === 1
    );
  }
  override async resolveStackSelection(conflicts: readonly StackConflict[]) {
    const choices: Partial<Record<StackConflict["category"], string>> = {};
    for (const c of conflicts) {
      const [index] = await this.pick(
        "Choose " + c.category,
        c.candidates.map((item) => ({ label: item.displayName, detail: item.id })),
      );
      choices[c.category] = c.candidates[index!]!.id;
    }
    return choices;
  }

  override async selectComponents(view: ComponentSelectionView) {
    this.next = "";
    const rows = view.components.map(({ definition: d, compatibility: c }) => ({
      label: d.name,
      group: groups[d.type] ?? d.type,
      incompatible: !c.compatible,
      detail: (c.compatible ? "" : "Incompatible · ") + d.description + "\n" + d.id,
    }));
    const ids = await this.pick(
      "Customize",
      rows,
      view.components.map((c) => this.draft?.includes(c.definition.id) ?? false),
      "",
      (selected) => {
        this.draft = selected.map((i) => view.components[i]!.definition.id);
        this.back(this.saved && this.action !== "setup" ? "home" : this.modeFixed ? "skills" : "mode")();
      },
      3,
    );
    const picked = ids.map((i) => view.components[i]!.definition.id);
    this.draft = picked;
    return picked;
  }
  override async confirmIncompatible(d: ComponentDefinition, decision: CompatibilityDecision) {
    return this.yes("Incompatible component", d.id + " · " + decision.unsatisfied.join(", "), "Include anyway");
  }
  override async confirmRecovery(j: import("../domain/index.js").RecoveryJournal) {
    return this.yes("Restore interrupted setup?", j.runId, "Restore previous files");
  }
  override async reviewPlan(plan: ChangePlan) {
    const p = this.safe.redact(plan) as ChangePlan;
    const paths = p.fileChanges.map((c) => c.destination.replaceAll("\\", "/").replace(p.root.replaceAll("\\", "/") + "/", ""));

    const rows = p.fileChanges.map((c, i) => ({
      label: c.action.padEnd(9) + paths[i] + (c.conflict === "none" ? "" : " · conflict"),
      ...describeFile(c),
    }));
    const changes = p.fileChanges.filter((c) => c.action === "create" || c.action === "modify");

    this.unchanged = p.fileChanges.filter((c) => c.action === "preserve" && c.conflict === "none").length;
    const created = changes.filter((c) => c.action === "create").length;
    const hint =
      created +
      " new · " +
      (changes.length - created) +
      " modified · " +
      changes.filter((c) => c.conflict !== "none").length +
      " conflicts";
    const edit = this.fixedComponents ? undefined : this.back(this.action === "agents" ? "agents" : "components");
    if (this.detailed) this.screen.write(" Plan " + p.planHash);
    for (const w of p.warnings) this.screen.write(this.paint.yellow(clean(w.message)));
    if (this.detailed && p.cliRecommendations?.length)
      this.screen.write(this.paint.dim(" Suggested tools only · " + p.cliRecommendations.map((r) => r.cli).join(", ")));
    const conflicts: Record<string, "preserve" | "replace"> = {};
    let globalApproved = false;
    if (changes.length || p.externalOperations.length) {
      for (;;) {
        const preview = this.names.slice(0, 4).join(" · ") + (this.names.length > 4 ? " +" + (this.names.length - 4) : "");
        const [i] = await this.pick(
          "Review " + (this.project || basename(p.root)),
          [
            { label: "Continue to confirmation" },
            { label: "View files (" + rows.length + ")", detail: "Select a file and press D to inspect it" },
            { label: "View components (" + this.names.length + ")", detail: "Review your selection" },
            ...(edit ? [{ label: "Edit selection" }] : []),
          ],
          undefined,
          [this.agents.length + " agents · " + this.names.length + " components", preview, hint].filter(Boolean).join("\n"),
          edit,
          4,
        );
        if (i === 3) edit?.();
        if (i === 1) {
          if (rows.length) await this.inspect("File changes", rows);
          continue;
        }
        if (i === 2) {
          if (this.names.length)
            await this.inspect(
              "Components",
              this.names.map((label) => ({ label })),
            );
          continue;
        }
        for (const c of changes)
          if (c.conflict !== "none")
            conflicts[c.id] =
              (
                await this.pick(
                  "Resolve conflict",
                  [
                    { label: "Keep existing file", ...describeFile(c) },
                    { label: "Replace with proposed changes", ...describeFile(c) },
                  ],
                  undefined,
                  c.destination + "\n" + conflictText[c.conflict],
                )
              )[0] === 1
                ? "replace"
                : "preserve";
        const writes = changes.filter((c) => c.conflict === "none" || conflicts[c.id] === "replace");
        if (!writes.length && !p.externalOperations.length) break;
        const [decision] = await this.pick(
          "Ready to configure " + (this.project || basename(p.root)),
          [{ label: "Cancel" }, { label: "Apply changes" }, { label: "Review selection" }],
          undefined,
          writes.length + " files to write · " + writes.filter((c) => c.action === "modify").length + " existing files affected\n" + p.root,
          edit,
          4,
        );
        if (decision === 2) continue;
        globalApproved = decision === 1;
        if (!globalApproved) for (const id of Object.keys(conflicts)) conflicts[id] = "preserve";
        break;
      }
    }
    const networkOperations: OperationId[] = [];
    if (globalApproved)
      for (const op of p.externalOperations)
        if (await this.yes("External operation", op.command.join(" "), "Authorize")) networkOperations.push(op.id);
    if (globalApproved) this.screen.busy?.();
    return {
      planHash: plan.planHash,
      globalApproved,
      conflicts,
      incompatibleComponents: [...new Set(plan.fileChanges.filter((c) => c.incompatibleOverride).map((c) => c.componentId))],
      networkOperations,
    };
  }
  override render(event: RedactedEvent) {
    const c = this.safe.redact(event.context ?? {}) as Record<string, unknown>;
    if (event.category === "stack" && Array.isArray(c.items))
      this.stack = "Stack · " + ([...new Set(c.items.map((i) => String(i.displayName)))].join(", ") || "No matches");
    if (Array.isArray(c.agents)) this.agents = c.agents.map(String);
    if (this.detailed) this.screen.write(clean(JSON.stringify(c)));
    if (event.category === "plan" && Array.isArray(c.warnings))
      for (const w of c.warnings) this.screen.write(this.paint.yellow(clean(String(w))));
    if (event.category !== "session") return;
    const items = (key: string) => (Array.isArray(c[key]) ? c[key].map(String) : []);
    const applied = items("applied");

    const success = c.status === "success";
    const skipped = items("skipped").length;
    if (!success) this.screen.write(c.status === "cancelled" ? " Setup cancelled" : this.paint.red(" Setup failed · " + String(c.status)));
    else if (!applied.length && this.unchanged && skipped === this.unchanged)
      this.screen.write(this.paint.green(" ✓ Already up to date · " + this.unchanged + " files unchanged"));
    else {
      this.screen.write(this.paint.green(" ✓ Setup complete · " + clean(this.project)));
      for (const agent of this.agents)
        this.screen.write(
          this.paint.green("   ✓ ") +
            (agent === "codex"
              ? "OpenAI Codex"
              : agent === "claude-code"
                ? "Claude Code"
                : clean(agent === "opencode" ? "OpenCode" : "Kiro")),
        );
      this.screen.write(
        " " +
          this.names.length +
          " components selected · " +
          applied.length +
          " changes applied" +
          (skipped ? " · " + skipped + " skipped" : ""),
      );
      if (applied.length) this.screen.write(" Open your agent to get started. Run auto-ai-setup again to manage settings.");
    }
    for (const key of ["warnings", "errors", "manualReviewPaths"])
      for (const msg of items(key)) if (msg !== "Skipped autoskills" && msg !== "Setup cancelled") this.screen.write("   " + clean(msg));
  }
}
