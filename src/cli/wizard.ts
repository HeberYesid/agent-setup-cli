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
  menu(draw: (height: number, width: number) => string[], key: (name: string) => boolean): Promise<void>;
}
interface Row {
  label: string;
  detail?: string;
  group?: string;
  incompatible?: boolean;
}
const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, " ");
const groups: Record<string, string> = {
  "mcp-server": "MCP",
  "agent-rule": "Rules",
  "agent-command": "Commands",
  "agent-hook": "Hooks",
  skill: "Skills",
};

export class Wizard extends InteractiveUserInteraction {
  private readonly paint;
  private readonly safe = new SecretRedactor();
  private stack = "";
  private agents: string[] = [];
  private files = new Map<string, string>();
  constructor(
    private screen: Screen,
    private detailed = false,
    color = true,
  ) {
    super(screen, detailed, undefined, { color, unicode: true });
    this.paint = createStyle(color);
  }
  private async pick(heading: string, rows: Row[], initial?: boolean[], hint = "") {
    const multi = initial !== undefined,
      selected = new Set<number>();
    initial?.forEach((v, i) => {
      if (v) selected.add(i);
    });
    const categories = [...new Set(rows.map((r) => r.group).filter(Boolean))];
    let cursor = 0,
      filter = 0,
      compatible = rows.some((r) => r.incompatible) && rows.some((r) => !r.incompatible),
      details = false,
      emptySelection = false,
      offset = 0,
      maxOffset = 0;
    const visible = () =>
      rows
        .map((_, i) => i)
        .filter((i) => (!filter || rows[i]!.group === categories[filter - 1]) && (!compatible || !rows[i]!.incompatible));
    const style = this.paint;
    await this.screen.menu(
      (height, width) => {
        const list = visible(),
          focus = rows[list[cursor] ?? -1],
          lines = [
            style.cyan((width < 55 ? " ◆ " : " ◆ Auto AI Setup  /  ") + heading) + (multi ? "  ·  " + selected.size + " selected" : ""),
          ];
        if (emptySelection) lines.push(style.yellow(" Space to select · Esc to cancel"));
        else if (hint) lines.push(style.dim(clean(hint).length > width ? clean(hint).slice(0, width - 1) + "…" : clean(hint)));
        if (categories.length && width < 54)
          lines.push(" " + (categories[filter - 1] ?? "All") + (compatible ? " · Compatible" : " · All items"));
        else if (categories.length)
          lines.push(
            " " +
              ["All", ...categories].map((g, i) => (filter === i ? "[" + g + "]" : g)).join("  ") +
              (compatible ? "  · Compatible" : ""),
          );
        const footer =
          width < 46
            ? [" ↑↓ Move  Enter Next  Esc Quit", ...(multi ? [" Space Pick  A All" + (categories.length ? "  Tab/F" : "")] : [])]
            : width < 78
              ? [
                  " ↑↓ Move  Enter Next  Esc Cancel",
                  ...(multi ? [" Space Toggle  A All" + (categories.length ? "  Tab Group  F Filter" : "")] : []),
                ]
              : [
                  " ↑↓ Move" +
                    (multi ? "  Space Toggle  A All" : "") +
                    (categories.length ? "  Tab Group  F Filter" : "") +
                    "  Enter Continue  Esc Cancel",
                ];
        if (details && focus) {
          const text = clean(focus.label) + "\n" + (focus.detail ?? "") + (hint ? "\n" + clean(hint) : "");
          const chunks = text.split("\n").flatMap((line) => clean(line).match(new RegExp(".{1," + width + "}", "gu")) ?? [""]);
          const size = Math.max(1, height - lines.length - 1);
          maxOffset = Math.max(0, chunks.length - size);
          offset = Math.min(offset, maxOffset);
          return [...lines, ...chunks.slice(offset, offset + size), style.dim(" ↑↓ Scroll  D Back  Esc Cancel")];
        }
        const room = Math.max(1, height - lines.length - footer.length - 2),
          start = Math.max(0, Math.min(cursor - Math.floor(room / 2), list.length - room));
        if (!list.length) lines.push(" No matches · F Show all");
        list.slice(start, start + room).forEach((i, k) => {
          const r = rows[i]!,
            active = start + k === cursor;
          const line =
            (active ? " › " : "   ") + (multi ? (selected.has(i) ? "[✓] " : "[ ] ") : "") + (r.incompatible ? "! " : "") + clean(r.label);
          const fit = line.length > width ? line.slice(0, width - 1) + "…" : line;
          lines.push(active ? style.cyan(fit) : selected.has(i) ? style.green(fit) : fit);
        });
        if (focus?.detail) lines.push(style.dim(" " + clean(focus.detail.split("\n")[0]!).slice(0, width - 2)));
        if (focus) lines.push(style.dim(" " + (cursor + 1) + "/" + list.length + (focus.detail ? "  D Details" : "")));
        return [...lines, ...footer];
      },
      (key) => {
        const list = visible(),
          index = list[cursor];
        emptySelection = false;
        if (key === "d" && index !== undefined && rows[index]?.detail) {
          details = !details;
          offset = 0;
          return false;
        }
        if (details) {
          offset = Math.min(maxOffset, Math.max(0, offset + (key === "down" ? 1 : key === "up" ? -1 : 0)));
          return false;
        }
        if (categories.length && (key === "tab" || key === "f")) {
          if (key === "tab") filter = (filter + 1) % (categories.length + 1);
          else compatible = !compatible;
          cursor = 0;
          return false;
        }
        if (multi && key === "return") {
          emptySelection = !selected.size;
          return !emptySelection;
        }
        if (index === undefined) return false;
        if (key === "up" || key === "down") cursor = (cursor + (key === "up" ? -1 : 1) + list.length) % list.length;
        if (multi && key === "space") {
          if (selected.has(index)) selected.delete(index);
          else selected.add(index);
        }
        if (multi && key === "a") {
          const all = list.every((i) => selected.has(i));
          for (const i of list)
            if (all) selected.delete(i);
            else selected.add(i);
        }
        if (key !== "return") return false;
        if (!multi) selected.add(index);
        return true;
      },
    );
    return rows.map((_, i) => i).filter((i) => selected.has(i));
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
  override async chooseTarget(initial = ".") {
    this.screen.write(this.paint.cyan(" ◆ Auto AI Setup  /  1 Project"));
    return (await this.screen.question("   Project folder [" + clean(initial) + "] › ")).trim() || initial;
  }
  override async chooseAgents(view: AgentSelectionView) {
    const ids = await this.pick(
      "2 Agents",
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
      view.candidates.map((id) => view.detected.includes(id)),
      this.stack,
    );
    return ids.map((i) => view.candidates[i]!);
  }
  override async chooseMode(initial?: string) {
    if (initial === "auto" || initial === "manual") return initial;
    return (
      await this.pick(
        "3 Setup",
        [
          { label: "Automatic", detail: "Use compatible components" },
          { label: "Manual", detail: "Choose components individually" },
        ],
        undefined,
        this.stack,
      )
    )[0] === 0
      ? ("auto" as const)
      : ("manual" as const);
  }
  override async confirmExternal(command: readonly string[]) {
    this.screen.write(
      "   " +
        clean(String(this.safe.redact(command.join(" ")))) +
        " · optional external process\n   Uses network and may write files. Outside plan and rollback.\n   Output is not redacted. You can continue if it fails.",
    );
    return this.yes("Optional skills", "Independent of local setup", "Open autoskills");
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
    const ids = await this.pick(
      "3 Components",
      view.components.map(({ definition: d, compatibility: c }) => ({
        label: d.name,
        group: groups[d.type] ?? d.type,
        incompatible: !c.compatible,
        detail: (c.compatible ? "" : "Incompatible · ") + d.description + " · " + d.id,
      })),
      view.components.map(() => false),
    );
    return ids.map((i) => view.components[i]!.definition.id);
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
    this.files = new Map(p.fileChanges.map((c, i) => [c.id, paths[i]!]));
    const rows = p.fileChanges.map((c, i) => ({
      label: c.action.padEnd(9) + paths[i] + (c.conflict === "none" ? "" : " · conflict"),
      detail:
        (c.componentIds ?? [c.componentId]).join(", ") +
        "\n" +
        (c.preview.kind === "text" ? c.preview.content : JSON.stringify(c.preview.changes, null, 2)),
    }));
    const changes = p.fileChanges.filter((c) => c.action === "create" || c.action === "modify");
    const hint = changes.length + " changes · " + (rows.length - changes.length) + " unchanged · " + this.agents.join(", ");
    this.screen.write("   " + clean(p.root));
    if (p.cliRecommendations?.length) this.screen.write("   Suggested only · " + p.cliRecommendations.map((r) => r.cli).join(", "));
    for (const w of p.warnings) this.screen.write(clean(w.message));
    if (this.detailed) this.screen.write("   Plan " + p.planHash);
    if (rows.length) await this.pick("4 Review", rows, undefined, hint);
    const conflicts: Record<string, "preserve" | "replace"> = {};
    for (const c of changes)
      if (c.conflict !== "none")
        conflicts[c.id] = (await this.yes("Replace existing file?", c.destination + " · " + c.conflict, "Replace"))
          ? "replace"
          : "preserve";
    const globalApproved =
      (changes.some((c) => c.conflict === "none") || p.externalOperations.length > 0) &&
      (await this.yes("Apply setup?", hint, "Apply changes"));
    const networkOperations: OperationId[] = [];
    if (globalApproved)
      for (const op of p.externalOperations)
        if (await this.yes("External operation", op.command.join(" "), "Authorize")) networkOperations.push(op.id);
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
      this.stack = " Stack · " + (c.items.map((i) => String(i.displayName)).join(", ") || "No matches");
    if (Array.isArray(c.agents)) this.agents = c.agents.map(String);
    if (this.detailed) this.screen.write(clean(JSON.stringify(c)));
    if (event.category !== "session") return;
    const items = (key: string) => (Array.isArray(c[key]) ? c[key].map(String) : []);
    const applied = items("applied");
    this.screen.write(
      this.paint.bold(" ◆ " + String(c.status) + "  ·  " + applied.length + " applied  ·  " + items("skipped").length + " skipped"),
    );
    for (const agent of this.agents) {
      const prefix: Record<string, string> = { kiro: ".kiro/", "claude-code": ".claude/", codex: ".codex/", opencode: ".opencode/" };
      const count = applied.filter((id) => {
        const path = this.files.get(id) ?? "";
        return (
          path.startsWith(prefix[agent]!) ||
          ((agent === "codex" || agent === "opencode") && path === "AGENTS.md") ||
          (agent === "claude-code" && [".mcp.json", "CLAUDE.md"].includes(path)) ||
          (agent === "opencode" && path === "opencode.json")
        );
      }).length;
      this.screen.write("   " + clean(agent) + " · " + count + (count === 1 ? " file" : " files"));
    }
    for (const key of ["warnings", "errors", "manualReviewPaths"])
      for (const msg of items(key)) if (msg !== "Skipped autoskills" && msg !== "Setup cancelled") this.screen.write("   " + clean(msg));
  }
}
