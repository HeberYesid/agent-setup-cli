import { describe, expect, it, vi } from "vitest";
import { TerminalOutputSink } from "../src/cli/tui/output-sink.js";
import { probeCapabilities } from "../src/cli/tui/capability-probe.js";
import { err, ok, type Sha256 } from "../src/domain/shared/types.js";
import {
  ASCII_SYMBOLS,
  applyFrameDelta,
  applyPresentationTransition,
  computeFrameDelta,
  createInitialSession,
  deltaText,
  frameText,
  generateFrame,
  selectRenderProfile,
  type FrameLine,
  type LayoutDocument,
  type PlanViewModel,
} from "../src/domain/tui/index.js";
import { planWindowNotice, windowPlanOperations, windowPlanView } from "../src/domain/tui/plan-window.js";
import { observeActivity, persistentActivityText, startActivity, updateActivityProgress } from "../src/domain/tui/progress.js";
import {
  activityStatusText,
  colorIsEnhancementOnly,
  inputLabel,
  isTitleToken,
  semanticMarker,
  statusMarker,
  statusMessage,
} from "../src/domain/tui/visual.js";

const capabilities = (columns = 100, rows = 30, tty = true, env: Record<string, string> = { TERM: "xterm", LANG: "en_US.UTF-8" }) =>
  probeCapabilities({ inputIsTty: tty, outputIsTty: tty, columns, rows, env: (name) => env[name], platform: "linux" });
const profile = selectRenderProfile({ kind: "interactive" }, capabilities());
const row = (regionId: string, text: string): FrameLine => ({ regionId, spans: [{ token: "plain", text }] });
const layout = (lines: readonly FrameLine[], width = 100): LayoutDocument => ({
  mode: "full-visual",
  width,
  height: undefined,
  lines,
  visibleLines: lines,
  viewport: { scrollTop: 0, start: 0, end: lines.length, totalLines: lines.length, viewportHeight: lines.length },
  controlBounds: new Map(),
  focusControlId: undefined,
});

describe("TUI rendering and transitions", () => {
  it("repaints changed regions completely, clears stale rows and leaves unchanged frames alone", () => {
    const previous = generateFrame(
      layout([row("title", "header"), row("body", "old"), row("body", "same"), row("help", "stale")]),
      profile,
    );
    const next = generateFrame(layout([row("title", "header"), row("body", "new"), row("body", "same")]), profile, previous);
    expect(next.changedRegions).toEqual(["body", "help"]);
    const delta = computeFrameDelta(previous, next);
    expect(delta).toMatchObject({ kind: "partial", clearedRows: [3], changedRegions: ["body", "help"] });
    expect(delta.updates.map(({ row: index }) => index)).toEqual([1, 2]);
    expect(applyFrameDelta(previous, delta)).toEqual(frameText(next));
    expect(deltaText(computeFrameDelta(next, generateFrame(layout([row("title", "header")], 80), profile)))).toEqual(["header"]);

    const write = vi.fn((output: string) =>
      output.includes("retry") ? err({ code: "WRITE_FAILED", message: "failure", recoverability: "none" } as const) : ok(undefined),
    );
    const sink = new TerminalOutputSink({ write });
    expect(sink.render(previous).ok).toBe(true);
    expect(sink.render(next).ok).toBe(true);
    expect(write.mock.calls[1]?.[0]).toBe("\u001b[2;1H\u001b[2Knew\u001b[3;1H\u001b[2Ksame\u001b[4;1H\u001b[2K");
    expect(sink.render(next).ok).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
    expect(sink.render(generateFrame(layout([row("body", "retry")]), profile)).ok).toBe(false);
    expect(sink.render(next).ok).toBe(true);
    expect(write).toHaveBeenCalledTimes(3);
    sink.invalidate();
    expect(sink.render(next).ok).toBe(true);
    expect(write).toHaveBeenCalledTimes(4);
  });

  it("renders append-only for linear output and uses a bounded fallback for invalid dimensions", () => {
    const first = generateFrame(layout([row("title", "one"), row("help", "old")]), profile);
    const linear = selectRenderProfile({ kind: "json" }, capabilities());
    const next = generateFrame(layout([row("title", "two")], 0), linear, first);
    const delta = computeFrameDelta(first, next);
    expect(delta).toMatchObject({ kind: "full", ansiAllowed: false, appendOnly: true, width: 1, clearedRows: [] });
    expect(applyFrameDelta(first, delta)).toEqual(["two"]);
    const write = vi.fn(() => ok(undefined));
    expect(new TerminalOutputSink({ write }).render(next).ok).toBe(true);
    expect(write).toHaveBeenCalledWith("two\n");
  });

  it("retains selections through successful and impossible resizes and exposes recovery when clipped", () => {
    const initial = { ...createInitialSession(profile), unconfirmedInputs: new Map([["path", "workspace"]]) };
    const degraded = applyPresentationTransition(initial, capabilities(60, 15));
    expect(degraded).toMatchObject({ preserved: true, profile: { mode: "degraded" } });
    expect(degraded.state.unconfirmedInputs).toBe(initial.unconfirmedInputs);
    const small = applyPresentationTransition(initial, capabilities(10, 2, true, { TERM: "dumb", LANG: "C" }));
    expect(small).toMatchObject({
      preserved: false,
      nonPreservable: "essential-width",
      error: { code: "PRESENTATION_TRANSITION_IMPOSSIBLE" },
    });
    expect(small.profile.mode).toBe(profile.mode);
    expect(small.suppressed).toEqual(["ansi", "color", "unicode", "animation", "mouse"]);
    expect(small.state.recovery?.controls.map((item) => item.action)).toEqual(["correct", "retry"]);
    const same = applyPresentationTransition(small.state, capabilities(10, 2, true, { TERM: "dumb", LANG: "C" }));
    expect(same.state.warnings).toBe(small.state.warnings);
    expect(same.state.recovery?.controls).toBe(small.state.recovery?.controls);
    expect(applyPresentationTransition(initial, capabilities(50, 2)).nonPreservable).toBe("essential-height");
    expect(applyPresentationTransition(initial, capabilities(100, 30, false)).nonPreservable).toBe("interactive-controls");
    expect(applyPresentationTransition({ ...initial, finalized: true }, capabilities(100, 30, false)).preserved).toBe(true);
  });

  it("bounds review windows and preserves both canonical order and displayed hash", () => {
    const operations = Array.from({ length: 1_004 }, (_, index) => ({
      operationId: String(index),
      action: "create",
      destination: "example.md",
      source: "local",
      reason: "test",
      conflict: "none",
      semanticChange: undefined,
      external: undefined,
    }));
    const plan: PlanViewModel = { operations, approvalDefault: "reject", planHash: "a".repeat(64) as Sha256 };
    const window = windowPlanOperations(plan, 3, 2);
    expect(window.operations.map((operation) => operation.operationId)).toEqual(["3", "4"]);
    expect(planWindowNotice(window)).toBe("Mostrando 2 de 1004 operaciones (desde 4)");
    expect(windowPlanOperations(plan, -1, Infinity)).toMatchObject({ offset: 0, limit: 1_000 });
    expect(windowPlanView(plan, 2_000, 10)).toMatchObject({ planHash: plan.planHash, operations: operations.slice(-10) });
    const short = { ...plan, operations: operations.slice(0, 1) };
    expect(windowPlanView(short)).toBe(short);
    expect(planWindowNotice(windowPlanOperations(short))).toBeUndefined();
  });
});

describe("TUI activity and semantic labels", () => {
  it("retains valid progress after rejected updates and enables persistent text at one second", () => {
    const initial = startActivity("apply", "Aplicando", 100);
    const update = (completed: number, total: number) => ({ kind: "determined" as const, description: "Evaluando", completed, total });
    const zero = updateActivityProgress(initial, update(0, 0));
    expect(zero.progress).toMatchObject({ percent: 0 });
    const valid = updateActivityProgress(zero, update(2, 3));
    expect(valid.progress).toMatchObject({ completed: 2, total: 3, percent: 66 });
    expect(activityStatusText("Aplicando", valid.progress)).toBe("Aplicando (2/3, 66%)");
    const invalid = updateActivityProgress(valid, update(1, 0));
    expect(invalid.progress).toBe(valid.progress);
    expect(invalid.violations.map(({ rule }) => rule)).toEqual(["completed-monotonic", "completed-not-over-total"]);
    expect(updateActivityProgress(valid, update(-1.5, -1.5)).violations.map(({ rule }) => rule)).toEqual([
      "completed-integer",
      "completed-non-negative",
      "total-integer",
      "total-non-negative",
    ]);
    const unknown = updateActivityProgress(invalid, { kind: "indeterminate", description: "Aplicando" });
    expect(activityStatusText("Aplicando", unknown.progress)).toBe("Aplicando (en curso)");
    expect(activityStatusText("Aplicando", undefined)).toBe("Aplicando");
    expect(observeActivity(unknown, 1_099)).toBe(unknown);
    expect(persistentActivityText(unknown, NaN)).toBeUndefined();
    expect(persistentActivityText(unknown, 1_100)).toBe("Aplicando");
    const persistent = observeActivity(unknown, 1_100);
    expect(persistent.persistent).toBe(true);
    expect(observeActivity(persistent, 1_101)).toBe(persistent);
  });

  it("preserves text labels and semantic markers without depending on color", () => {
    expect(isTitleToken("heading")).toBe(true);
    expect(isTitleToken("secondary")).toBe(false);
    expect(semanticMarker("secondary", ASCII_SYMBOLS)).toBe("--");
    expect(inputLabel("Ruta", undefined)).toBe("Ruta");
    expect(inputLabel("Ruta", "")).toBe("Ruta");
    expect(inputLabel("Ruta", "/project")).toBe("Ruta: /project");
    expect(colorIsEnhancementOnly(profile)).toBe(true);
    expect(statusMessage("info", "result")).toEqual({ severity: "info", label: "INFORMACIÓN", text: "result" });
    expect(statusMarker("info", ASCII_SYMBOLS)).toBe(ASCII_SYMBOLS.bulletMarker);
    expect(statusMarker("error", ASCII_SYMBOLS)).toBe(ASCII_SYMBOLS.errorIcon);
    expect(statusMarker("success", ASCII_SYMBOLS)).toBe(ASCII_SYMBOLS.successIcon);
    expect(statusMarker("warning", ASCII_SYMBOLS)).toBe(ASCII_SYMBOLS.warningIcon);
  });
});
