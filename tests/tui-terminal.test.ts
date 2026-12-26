import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { probeCapabilities } from "../src/cli/tui/capability-probe.js";
import { decodeInputChunk } from "../src/cli/tui/input-normalizer.js";
import { createNodeTerminalAdapter, NodeTerminalAdapter, type NodeTerminalStreams } from "../src/cli/tui/terminal-adapter.js";
import { runInteractiveLoop } from "../src/cli/tui/interactive-loop.js";
import { err, ok } from "../src/domain/shared/types.js";
import type { Control, NormalizedKey, UiEvent } from "../src/domain/tui/index.js";

function terminal(env: Record<string, string> = { TERM: "xterm", LANG: "en_US.UTF-8" }, tty = true, platform = "linux") {
  const input = Object.assign(new EventEmitter(), { isTTY: tty, setRawMode: vi.fn(), setEncoding: vi.fn(), resume: vi.fn() });
  const output = Object.assign(new EventEmitter(), { isTTY: tty, columns: 100, rows: 28, write: vi.fn(() => true) });
  const signals = new EventEmitter();
  const streams = { input, output, signals, env: (key: string) => env[key], argv: [], platform } satisfies NodeTerminalStreams;
  return { input, output, signals, streams };
}

const key = (name: NormalizedKey): UiEvent => ({ kind: "key", key: { kind: "named", name } });

describe("terminal input and lifecycle", () => {
  it("normalizes UTF-8, named keys and mouse reports while discarding unsupported control sequences", () => {
    const esc = "\u001b";
    const x10 = esc + "[M" + String.fromCharCode(32, 37, 39);
    expect(decodeInputChunk(`áb👋\t${esc}[Z${esc}[A${esc}OD\r ?\u0003\u007f${esc}[20~${x10}${esc}[<0;10;8m${esc}x${esc}`)).toEqual([
      { kind: "key", key: { kind: "printable", text: "áb👋" } },
      key("Tab"),
      key("ShiftTab"),
      key("ArrowUp"),
      key("ArrowLeft"),
      key("Enter"),
      key("Space"),
      key("Question"),
      { kind: "interrupt" },
      { kind: "mouse", button: 0, column: 5, row: 7, release: false },
      { kind: "mouse", button: 0, column: 10, row: 8, release: true },
      key("Escape"),
      { kind: "key", key: { kind: "printable", text: "x" } },
      key("Escape"),
    ]);
    for (const chunk of [esc + "[M", esc + "[<0;1", esc + "[<x;x;xM", esc + "[20", esc + "OP"]) {
      expect(decodeInputChunk(chunk)).toEqual([]);
    }
    expect(decodeInputChunk(esc + "[M" + String.fromCharCode(35, 33, 33))).toEqual([
      { kind: "mouse", button: 3, column: 1, row: 1, release: true },
    ]);
  });

  it("wires resize, normalized clicks and interrupts, then restores the terminal once", () => {
    const { input, output, signals, streams } = terminal({ TERM: "xterm", LANG: "en_US.UTF-8", AUTO_AI_SETUP_NO_ANIMATION: "yes" });
    const adapter = new NodeTerminalAdapter(
      { ...streams, argv: ["--no-animation"] },
      {
        resolveMouseTarget: ({ column }) => (column === 8 ? "proceed" : undefined),
      },
    );
    expect(adapter.probeCapabilities()).toMatchObject({ ok: true, value: { mouse: { value: true } } });
    expect(adapter.noAnimationPreference("full-visual")).toBe(true);
    expect(adapter.enterRawMode().ok).toBe(true);
    expect(adapter.hideCursor().ok).toBe(true);
    expect(adapter.enableMouseReporting().ok).toBe(true);
    const events: UiEvent[] = [];
    const subscription = adapter.subscribe((event) => events.push(event));
    expect(subscription.ok).toBe(true);
    input.emit("data", Buffer.from("\u001b[<0;8;2M\u001b[<1;8;2M\u001b[<0;5;2M\u001b[<0;8;2m\u0003"));
    signals.emit("SIGINT");
    output.columns = 83;
    output.emit("resize");
    expect(events).toEqual([
      { kind: "mouse", action: "activate", controlId: "proceed" },
      key("Escape"),
      key("Escape"),
      expect.objectContaining({
        kind: "resize",
        capabilities: expect.objectContaining({ columns: expect.objectContaining({ value: 83 }) }),
      }),
    ]);
    const cleanup = vi.fn();
    adapter.registerCleanup(cleanup);
    expect(adapter.restore().ok).toBe(true);
    expect(adapter.restore().ok).toBe(true);
    if (subscription.ok) subscription.value();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(input.listenerCount("data")).toBe(0);
    expect(output.listenerCount("resize")).toBe(0);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(output.write.mock.calls.flat()).toEqual([
      "\u001b[?25l",
      "\u001b[?1000h\u001b[?1006h",
      "\u001b[?1000l\u001b[?1006l",
      "\u001b[?25h",
    ]);
  });

  it("keeps redirected output plain and reports failed probes, effects and cleanup", () => {
    const { input, output, streams } = terminal({ TERM: "dumb", NO_COLOR: "1", LANG: "C" }, false);
    const adapter = new NodeTerminalAdapter(streams);
    expect(adapter.probeCapabilities()).toMatchObject({
      ok: true,
      value: { ansiCursor: { value: false }, color: { value: false }, unicode: { value: false }, mouse: { value: false }, noColor: true },
    });
    expect(adapter.noAnimationPreference("full-visual")).toBe(true);
    expect(adapter.enterRawMode()).toMatchObject({ ok: false, error: { code: "RAW_MODE_FAILED" } });
    expect(adapter.enableMouseReporting().ok).toBe(true);
    expect(adapter.hideCursor().ok).toBe(true);
    expect(output.write).not.toHaveBeenCalled();
    const emit = vi.fn();
    expect(adapter.subscribe(emit).ok).toBe(true);
    input.emit("data", "\u001b[<0;1;1M");
    expect(emit).not.toHaveBeenCalled();

    output.write.mockImplementation(() => {
      throw new Error("stream closed");
    });
    expect(adapter.write("frame")).toMatchObject({ ok: false, error: { code: "WRITE_FAILED" } });
    const failing = terminal();
    failing.input.setRawMode.mockImplementation(() => {
      throw new Error("raw mode unavailable");
    });
    expect(new NodeTerminalAdapter(failing.streams).enterRawMode()).toMatchObject({ ok: false, error: { code: "RAW_MODE_FAILED" } });
    failing.input.setEncoding.mockImplementation(() => {
      throw "encoding unavailable";
    });
    expect(new NodeTerminalAdapter(failing.streams).subscribe(emit)).toMatchObject({ ok: false, error: { code: "TERMINAL_UNAVAILABLE" } });
    const unreadable = new NodeTerminalAdapter({
      ...streams,
      env: () => {
        throw new Error("env unavailable");
      },
    });
    expect(unreadable.probeCapabilities()).toMatchObject({ ok: false, error: { code: "CAPABILITY_PROBE_FAILED" } });
    adapter.registerCleanup(() => {
      throw new Error("cleanup unavailable");
    });
    expect(adapter.restore()).toMatchObject({ ok: false, error: { code: "RESTORE_FAILED" } });
    expect(input.listenerCount("data")).toBe(0);
    expect(createNodeTerminalAdapter().probeCapabilities().ok).toBe(true);
  });

  it("derives conservative capabilities and preferences for uncertain environments", () => {
    const probe = (env: Record<string, string>, platform = "linux", tty = true) =>
      probeCapabilities({
        env: (key) => env[key],
        platform,
        inputIsTty: tty,
        outputIsTty: tty,
        columns: undefined,
        rows: undefined,
      });
    expect(probe({}, "linux", false)).toMatchObject({ color: { kind: "unknown" }, unicode: { kind: "unknown" }, mouse: { value: false } });
    expect(probe({ OS: "Windows_NT", WT_SESSION: "terminal", FORCE_COLOR: "1" })).toMatchObject({
      ansiCursor: { value: true },
      color: { value: true },
      unicode: { value: true },
      mouse: { value: true },
    });
    expect(probe({ TERM: "vt100", FORCE_COLOR: "false" }, "win32")).toMatchObject({
      unicode: { kind: "unknown" },
      mouse: { kind: "unknown" },
    });
    const { streams } = terminal();
    const adapter = new NodeTerminalAdapter(streams);
    expect(adapter.noAnimationPreference("degraded")).toBe(false);
    expect(adapter.noAnimationPreference("degraded", true)).toBe(true);
    expect(adapter.noAnimationPreference("linear-text")).toBe(true);
    expect(adapter.noAnimationPreference("non-interactive")).toBe(true);
    expect(new NodeTerminalAdapter({ ...streams, env: () => "yes" }).noAnimationPreference("full-visual")).toBe(true);
  });
});

describe("interactive terminal loop", () => {
  const confirm = {
    kind: "button",
    id: "confirm",
    label: "Confirmar",
    action: "confirm-cancel",
    enabled: true,
    visible: true,
    bounds: { top: 0, bottom: 0 },
  } as Control;

  it("renders the resize and cancellation states before dispatching the exit command", async () => {
    const { streams, output } = terminal();
    const adapter = new NodeTerminalAdapter(streams);
    const capabilities = adapter.probeCapabilities();
    if (!capabilities.ok) throw new Error("Expected terminal capabilities");
    const restore = vi.spyOn(adapter, "restore");
    const execute = vi.fn(async () => {
      expect(output.write.mock.calls.length).toBeGreaterThan(1);
      return { events: [] };
    });
    const result = await runInteractiveLoop(
      { terminal: adapter, executor: { execute }, reducerContext: () => ({ controls: [confirm] }) },
      capabilities.value,
      [{ kind: "resize", capabilities: capabilities.value }, key("Escape"), { kind: "mouse", action: "activate", controlId: "confirm" }],
    );
    expect(execute).toHaveBeenCalledWith({ kind: "exit", reason: "cancelled" }, undefined);
    expect(result).toMatchObject({ ok: true, value: { state: { cancelled: true, finalized: true } } });
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("restores after a write failure and after projection rejects an unredacted value", async () => {
    const { streams } = terminal();
    const adapter = new NodeTerminalAdapter(streams);
    const capabilities = adapter.probeCapabilities();
    if (!capabilities.ok) throw new Error("Expected terminal capabilities");
    const restore = vi.fn(() => ok(undefined));
    const executor = { execute: vi.fn(async () => ({ events: [] })) };
    const write = vi.fn(() => err({ code: "WRITE_FAILED", message: "closed", recoverability: "none" } as const));
    const fake = {
      probeCapabilities: adapter.probeCapabilities.bind(adapter),
      subscribe: adapter.subscribe.bind(adapter),
      enterRawMode: adapter.enterRawMode.bind(adapter),
      write,
      restore,
    };
    await expect(runInteractiveLoop({ terminal: fake, executor }, capabilities.value)).resolves.toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE_EFFECT" },
    });
    write.mockClear();
    await expect(
      runInteractiveLoop(
        {
          terminal: fake,
          executor,
          viewOptions: () => ({
            redactor: {
              redact: () => {
                throw new Error("broken redactor");
              },
            },
          }),
        },
        capabilities.value,
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: "REDACTION_INCOMPLETE" } });
    expect(write).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledTimes(2);
    expect(executor.execute).not.toHaveBeenCalled();
  });
});
