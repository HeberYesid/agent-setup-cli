import { it, expect } from "vitest";
import { Wizard, type Screen } from "../src/cli/wizard.js";
import type { ChangePlan, ComponentSelectionView, RedactedEvent } from "../src/domain/index.js";
import { createBuiltinAgentComponents } from "../src/infrastructure/agent/builtin-components.js";

function setup(...keys: string[]) {
  const frames: string[] = [];
  const screen: Screen = {
    inputIsTTY: true,
    outputIsTTY: true,
    question: async () => "",
    write: (s) => frames.push(s),
    async menu(draw, press) {
      for (;;) {
        const lines = draw(12, 64);
        frames.push(lines.join("\n"));
        const k = keys.shift();
        if (!k) throw Error("Missing test input");
        if (press(k)) return;
      }
    },
  };
  return { ui: new Wizard(screen, false, false), frames };
}
it("lets Esc close help and clear search without cancelling", async () => {
  const view = {
    components: createBuiltinAgentComponents().map((definition) => ({ definition, compatibility: { compatible: true } })),
  } as ComponentSelectionView;
  const { ui, frames } = setup("?", "escape", "/", "x", "escape", "/", "r", "e", "v", "i", "e", "w", "down", "space", "escape", "return");
  expect(await ui.selectComponents(view)).toEqual(["command.review-project"]);
  expect(frames.join(" ")).toContain("■ Review project");
});
it("keeps incompatible selections visible after restoring the filter", async () => {
  const view = {
    components: createBuiltinAgentComponents().map((definition, i) => ({ definition, compatibility: { compatible: i !== 0 } })),
  } as ComponentSelectionView;
  const { ui, frames } = setup("f", "space", "f", "space", "space", "return");
  expect(await ui.selectComponents(view)).toEqual([view.components[1]!.definition.id]);
  expect(frames[3]).toContain("■ ! " + view.components[0]!.definition.name);
});
it("searches across groups and leaves the filtered choice selected", async () => {
  const view = {
    components: createBuiltinAgentComponents().map((definition) => ({ definition, compatibility: { compatible: true } })),
  } as ComponentSelectionView;
  const { ui, frames } = setup("?", "?", "/", "r", "e", "v", "i", "e", "w", "return", "space", "tab", "return");
  const ids = await ui.selectComponents(view);
  expect(ids).toEqual(["command.review-project"]);
  expect(frames.join(" ")).toContain("Search across categories");
});
it("keeps a saved selection editable and removes duplicate stack labels", async () => {
  const view = {
    components: createBuiltinAgentComponents().map((definition) => ({ definition, compatibility: { compatible: true } })),
  } as ComponentSelectionView;
  const { ui, frames } = setup("return", "space", "down", "space", "return", "return");
  const saved = view.components[0]!.definition.id;
  expect(await ui.startSetup(plan.root, { verbose: false, recover: false }, true, ["codex"], [saved])).toBe("components");
  expect(await ui.selectComponents(view)).toEqual([view.components[1]!.definition.id]);
  ui.render({
    category: "stack",
    context: { items: [{ displayName: "Playwright" }, { displayName: "Playwright" }] },
  } as unknown as RedactedEvent);
  await ui.chooseMode();
  expect(frames.join(" ")).not.toContain("Playwright, Playwright");
});
it("never keeps a replacement approval after cancelling the final prompt", async () => {
  const { ui } = setup("return", "down", "return", "return");
  expect(await ui.reviewPlan(plan)).toMatchObject({ globalApproved: false, conflicts: { other: "preserve" } });
});
it("skips the setup menu when a mode was supplied", async () => {
  const { ui, frames } = setup();
  expect(await ui.chooseMode("manual")).toBe("manual");
  expect(await ui.chooseMode("auto")).toBe("auto");
  expect(frames).toEqual([]);
});
it("guides an empty selection without leaving the menu", async () => {
  const { ui, frames } = setup("return", "space", "return");
  expect(await ui.chooseAgents({ candidates: ["codex"], detected: [] })).toEqual(["codex"]);
  expect(frames.join(" ")).toContain("Space to select");
});
it("shows detected agents, supports wrapping, select all and space", async () => {
  const { ui, frames } = setup("up", "a", "a", "space", "return", "down", "return");
  expect(await ui.chooseTarget()).toBe(".");
  expect(await ui.chooseAgents({ candidates: ["codex", "kiro"], detected: ["codex"] })).toEqual(["kiro"]);
  expect(frames.join(" ")).toContain("detected");
  expect(await ui.chooseMode()).toBe("manual");
});
it("keeps selected items across groups and filters, with scrollable details", async () => {
  const view = {
    components: createBuiltinAgentComponents().map((definition, i) => ({ definition, compatibility: { compatible: i !== 0 } })),
  } as ComponentSelectionView;
  const { ui, frames } = setup("space", "d", "down", "up", "d", "f", "space", "return");
  expect(await ui.selectComponents(view)).toEqual(view.components.slice(0, 2).map((x) => x.definition.id));
  expect(frames.some((s) => s.includes("D Back"))).toBe(true);
  expect(frames.some((s) => s.includes("! " + view.components[0]!.definition.name.split(" ")[0]!))).toBe(true);
});
it("does not start external work on Enter", async () => {
  const { ui, frames } = setup("return");
  expect(await ui.confirmExternal(["npx", "--yes", "autoskills"])).toBe(false);
  expect(frames.join(" ")).toContain("Outside plan and rollback");
});
const plan = {
  root: "/shop",
  planHash: "a".repeat(64),
  externalOperations: [],
  warnings: [],
  cliRecommendations: [{ cli: "gh" }],
  fileChanges: [
    { id: "abc", action: "create", destination: "AGENTS.md", conflict: "none", preview: { kind: "text", content: "Project guidance" } },
    { id: "other", action: "modify", destination: "other.json", conflict: "content-differs", preview: { kind: "fields", changes: [] } },
  ],
} as unknown as ChangePlan;
it("shows a readable diff before optional JSON and explains replacement risks", async () => {
  const { ui, frames } = setup("down", "return", "down", "d", "j", "escape", "left", "return", "return", "return");
  const changed = {
    ...plan.fileChanges[1]!,
    preview: { kind: "fields", changes: [{ action: "change", path: "/label", before: "old", after: "new" }] },
  };
  await ui.reviewPlan({ ...plan, fileChanges: [plan.fileChanges[0]!, changed] } as ChangePlan);
  expect(frames.join(" ")).toContain('~ /label  "old" → "new"');
  expect(frames.join(" ")).toContain('"action": "change"');
  expect(frames.join(" ")).toContain("Existing content differs");
});
it("defaults to preserving conflicts and declining writes", async () => {
  const { ui } = setup("return", "return", "return");
  expect(await ui.reviewPlan(plan)).toMatchObject({ globalApproved: false, conflicts: { other: "preserve" }, planHash: plan.planHash });
});
it("requires deliberate approval and summarizes the shared file for both agents", async () => {
  const { ui, frames } = setup("down", "return", "d", "d", "return", "return", "return", "down", "return");
  const event = (category: string, context: object) => ui.render({ category, context } as RedactedEvent);
  event("project", { agents: ["codex", "opencode"] });
  expect((await ui.reviewPlan(plan)).globalApproved).toBe(true);
  event("session", { status: "success", applied: ["abc"], warnings: ["Skipped autoskills"] });
  expect(frames.join(" ")).toContain("Project guidance");
  expect(frames.join(" ")).toContain("OpenCode");
  expect(frames.join(" ")).not.toContain("Skipped autoskills");
});

it("reviews a previous setup and binds undo to its preview fingerprint", async () => {
  const calls: (string | undefined)[] = [];
  const keys = [
    "e",
    "return",
    "down",
    "down",
    "down",
    "return",
    "return",
    "down",
    "down",
    "down",
    "down",
    "return",
    "return",
    "down",
    "return",
  ];
  const lines: string[] = [];
  const screen: Screen = {
    inputIsTTY: true,
    outputIsTTY: true,
    question: async () => "/shop",
    write: (s) => lines.push(s),
    async menu(draw, press) {
      for (;;) {
        lines.push(...draw(20, 90));
        const k = keys.shift();
        if (!k) throw Error("Unexpected prompt");
        if (press(k)) return;
      }
    },
  };
  const history = {
    list: async () => [{ completedAt: "2025-03-14", status: "committed", operations: [{ action: "create", destination: "AGENTS.md" }] }],
    undoLast: async (fingerprint?: string) => {
      calls.push(fingerprint);
      return fingerprint
        ? { status: "undone", exitCode: 0 }
        : { status: "preview", fingerprint: "confirmed", changes: [{ action: "remove", destination: "AGENTS.md" }] };
    },
  };
  const ui = new Wizard(screen, true, false, () => history as never);
  expect(await ui.chooseTarget("/other")).toBe("/shop");
  expect(await ui.startSetup(plan.root, { verbose: false, recover: false }, true, ["codex"], [])).toBe("exit");
  expect(calls).toEqual([undefined, "confirmed"]);
  expect(lines.join(" ")).toContain("Last setup undone");
});
it("checks a plan and handles explicit choices without initiating external commands twice", async () => {
  const { ui, frames } = setup("down", "return", "down", "return", "down", "return", "return");
  ui.showCatalog(createBuiltinAgentComponents());
  ui.showSelection(["prompt"]);
  await ui.showCheck(plan);
  expect(frames.join(" ")).toContain("AGENTS.md");
  expect(await ui.startSetup(plan.root, { verbose: false, recover: false }, false, [], [])).toBe("setup");
  expect(await ui.confirmExternal(["npx", "--yes", "autoskills"])).toBe(true);
  expect(await ui.confirmExternal(["npx", "--yes", "autoskills"])).toBe(false);
  expect(
    await ui.resolveStackSelection([
      {
        category: "framework",
        candidates: [
          { displayName: "React", id: "react" },
          { displayName: "Vue", id: "vue" },
        ],
      },
    ] as never),
  ).toEqual({ framework: "vue" });
  expect(await ui.confirmRecovery({ runId: "run-1" } as never)).toBe(true);
  expect(await ui.confirmIncompatible(createBuiltinAgentComponents()[0]!, { compatible: false, unsatisfied: ["React"] } as never)).toBe(
    false,
  );
  ui.render({ category: "session", context: { status: "cancelled" } } as RedactedEvent);
  expect(frames.join(" ")).toContain("Setup cancelled");
});
