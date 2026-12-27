import manifest from "../src/domain/catalog/trust.json" with { type: "json" };
import { trustFor, INITIAL_CLI_ORDER, CLI_PROBE_ALLOWLIST } from "../src/domain/index.js";
import { builtinAgentComponents } from "../src/infrastructure/agent/builtin-components.js";
import { describe, expect, it } from "vitest";
import {
  applyIncompatibleOverrides,
  chooseRunMode,
  createComponentSelectionView,
  evaluateCompatibility,
  groupComponentsByType,
  noCliRecommendationsMessage,
  parseRunMode,
  recommendClis,
  removeRecommendations,
  toCliRecommendationPlanEntry,
} from "../src/domain/index.js";
import type { ConfirmedStack, StackItem } from "../src/domain/index.js";

const evidence = (path: string, value: string, detectorId: string) => ({
  path: path as never,
  format: "json" as const,
  location: "1:1",
  recognizedValue: value,
  detectorId,
});
const item = (category: StackItem["category"], id: string, displayName: string, path: string): StackItem => ({
  category,
  id,
  displayName,
  confidence: "explicit",
  evidence: [evidence(path, id, `detector.${id}`)],
});
const stack = (items: readonly StackItem[]): ConfirmedStack => ({ items, resolvedConflicts: [], digest: "a".repeat(64) as never });
const inputFor = (items: readonly StackItem[]) => ({ stack: stack(items), cliRecommendations: recommendClis(stack(items)) });

describe("pure CLI recommendations", () => {
  it("deduplicates related evidence and uses stable initial CLI ordering", () => {
    const confirmed = stack([
      item("tool", "tool.github-actions", "GitHub Actions", ".github/workflows/ci.yml"),
      item("tool", "tool.github", "GitHub", ".github/workflows/ci.yml"),
      item("tool", "tool.supabase", "Supabase", "supabase/config.toml"),
      item("tool", "tool.vercel", "Vercel", "vercel.json"),
      item("tool", "tool.playwright", "Playwright", "playwright.config.ts"),
    ]);
    const recommendations = recommendClis(confirmed);
    expect(recommendations.map((recommendation) => recommendation.cli)).toEqual(["gh", "supabase", "vercel", "playwright"]);
    expect(recommendations[0]?.evidenceRefs).toHaveLength(2);
    expect(recommendations[0]?.technologies).toEqual(["GitHub", "GitHub Actions"]);
    expect(recommendations.every((recommendation) => recommendation.explanation && recommendation.documentedInstructions)).toBe(true);
  });

  it("returns no recommendation for an unrelated stack and emits documentation-only plan entries", () => {
    const recommendations = recommendClis(stack([item("framework", "framework.react", "React", "package.json")]));
    expect(recommendations).toEqual([]);
    expect(noCliRecommendationsMessage).toContain("No CLI recommendations");
    const withCli = recommendClis(stack([item("tool", "tool.vercel", "Vercel", "vercel.json")]));
    const entry = toCliRecommendationPlanEntry(withCli[0]!);
    expect(entry).toMatchObject({ action: "document", executes: false, installs: false, probes: false });
  });
});

describe("compatibility and component selection", () => {
  const items = [item("framework", "next", "Next.js", "package.json"), item("tool", "tool.vercel", "Vercel", "vercel.json")];
  const input = inputFor(items);

  it("evaluates stack, CLI, all, any, not, and noneOf expressions with explanations", () => {
    const decision = evaluateCompatibility(
      {
        op: "all",
        clauses: [
          { op: "stack", category: "framework", oneOf: ["next"] },
          { op: "cli", oneOf: ["vercel"] },
        ],
      },
      input,
    );
    expect(decision.compatible).toBe(true);
    expect(decision.evidenceRefs).toContain("package.json#1:1:detector.next:next");
    const incompatible = evaluateCompatibility({ op: "noneOf", clauses: [{ op: "stack", category: "framework", oneOf: ["next"] }] }, input);
    expect(incompatible.compatible).toBe(false);
    expect(incompatible.unsatisfied[0]).toContain("none of");
  });

  it("orders automatic results, groups the manual inventory, and removes individual recommendations", () => {
    const components = builtinAgentComponents.filter((c) =>
      ["rule.project-safety", "rule.agents-md-base", "mcp.github", "command.review-project", "hook.guard-lockfile"].includes(c.id),
    );
    const automatic = createComponentSelectionView(components, input);
    expect(automatic.components.map((v) => v.definition.id).sort()).toEqual(["rule.agents-md-base", "rule.project-safety"]);
    expect(groupComponentsByType(components, input).components).toHaveLength(5);
    expect(removeRecommendations(automatic.components, ["rule.project-safety"])).toHaveLength(1);
  });

  it("requires explicit decisions for incompatible components and records approve/reject", () => {
    const component = builtinAgentComponents.find((c) => c.id === "rule.testing.jest")!;
    const pending = applyIncompatibleOverrides([component], input, [component.id]);
    expect(pending.selected).toHaveLength(0);
    expect(pending.requiresConfirmation[0]?.compatibility.unsatisfied[0]).toContain("tool.jest");
    const approved = applyIncompatibleOverrides([component], input, [component.id], [{ componentId: component.id, decision: "approve" }]);
    expect(approved.selected[0]?.incompatibleOverride).toBe("approved");
    const rejected = applyIncompatibleOverrides([component], input, [component.id], [{ componentId: component.id, decision: "reject" }]);
    expect(rejected.excluded[0]?.incompatibleOverride).toBe("rejected");
  });
});

describe("mode selection", () => {
  it("accepts only auto/manual and re-prompts with both options", async () => {
    expect(parseRunMode("auto")).toEqual({ ok: true, value: "auto" });
    const invalid = parseRunMode("headless");
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.validModes).toEqual(["auto", "manual"]);
    const prompts: unknown[] = [];
    const mode = await chooseRunMode("invalid", async (options, error) => {
      prompts.push({ options, error });
      return prompts.length === 1 ? "also-invalid" : "manual";
    });
    expect(mode).toBe("manual");
    expect(prompts).toHaveLength(2);
    expect((prompts[0] as { options: readonly { value: string }[] }).options.map((option) => option.value)).toEqual(["auto", "manual"]);
  });
});

describe("reviewed catalog", () => {
  it("rejects modified and unknown definitions even with overrides", () => {
    const c = builtinAgentComponents.find((c) => c.id === "rule.project-safety")!;
    const altered = { ...c, rule: { content: "changed" } };
    expect(trustFor(c.id, c, { ...manifest, revoked: [c.id] })).toBe("blocked");
    expect(trustFor("unknown", c)).toBe("pending");
    expect(trustFor(c.id, altered)).toBe("blocked");
    expect(createComponentSelectionView([altered], inputFor([]), true).components).toEqual([]);
    expect(applyIncompatibleOverrides([altered], inputFor([]), [c.id], [{ componentId: c.id, decision: "approve" }]).selected).toEqual([]);
  });
  it("matches all pins and requires manual MCP and hook selection", () => {
    expect([...builtinAgentComponents.map((c) => c.id), ...INITIAL_CLI_ORDER.map((id) => "cli." + id)].sort()).toEqual(
      Object.keys(manifest.entries)
        .filter((id) => !(manifest.revoked as string[]).includes(id))
        .sort(),
    );
    for (const c of builtinAgentComponents)
      if (c.type === "agent-hook" || c.type === "mcp-server") expect(trustFor(c.id, c)).toBe("restricted");
  });
  it("scores evidence, deduplicates and excludes unsupported commands", () => {
    const c = builtinAgentComponents.find((c) => c.id === "command.fix-checks")!;
    const ts = item("language", "typescript", "TypeScript", "tsconfig.json");
    const weak = inputFor([{ ...ts, confidence: "derived" }]);
    expect(createComponentSelectionView([c], weak).components).toEqual([]);
    expect(createComponentSelectionView([c], weak, true).components[0]?.assessment?.score).toBe(65);
    expect(createComponentSelectionView([c], { ...inputFor([ts]), agents: ["codex"] }).components).toEqual([]);
    expect(
      createComponentSelectionView([c, c], { ...inputFor([ts]), agents: ["kiro"] }).components.map((v) => v.assessment?.score),
    ).toEqual([85]);
  });
  it("requires explicit CLI evidence without extending probe permissions", () => {
    const d = item("tool", "tool.docker", "Docker", "Dockerfile");
    expect(
      recommendClis(
        stack([
          { ...d, confidence: "derived" },
          { ...d, evidence: [] },
          { ...d, id: "tool.other" },
        ]),
      ),
    ).toEqual([]);
    expect(recommendClis(stack([d])).map((c) => c.cli)).toEqual(["docker"]);
    expect(CLI_PROBE_ALLOWLIST).not.toContain("docker");
    expect(CLI_PROBE_ALLOWLIST).not.toContain("terraform");
  });
});
