import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { NodeCliTerminal, runNodeCli } from "../src/infrastructure/process/node-cli-runtime.js";

const io = vi.hoisted(() => ({
  write: vi.fn(),
  raw: vi.fn(),
  close: vi.fn(),
  question: vi.fn(),
  env: { TERM: "xterm" },
}));
vi.mock("node:process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:process")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...original,
    env: io.env,
    stdin: Object.assign(new EventEmitter(), { isTTY: true, pause: vi.fn(), resume: vi.fn(), setRawMode: io.raw }),
    stdout: Object.assign(new EventEmitter(), { isTTY: true, write: io.write, columns: 72, rows: 20 }),
    stderr: { write: io.write },
  };
});
vi.mock("node:readline", () => ({ emitKeypressEvents: vi.fn() }));
vi.mock("node:readline/promises", () => ({
  createInterface: () => Object.assign(new EventEmitter(), { question: io.question, close: io.close }),
}));
import { stdin, stdout } from "node:process";
const original = process.exitCode;
afterEach(() => {
  process.exitCode = original;
  vi.useRealTimers();
  vi.clearAllMocks();
  io.env.TERM = "xterm";
});
it("redraws on resize, accepts Enter and always restores terminal mode", async () => {
  const terminal = new NodeCliTerminal();
  const draw = vi.fn(() => ["row"]);
  const keys: string[] = [];
  const menu = terminal.menu(draw, (k) => {
    keys.push(k);
    return k === "return";
  });
  stdout.emit("resize");
  stdin.emit("keypress", "?", { name: "question" });
  stdin.emit("keypress", "", { name: "enter" });
  await menu;
  expect(keys).toEqual(["?", "return"]);
  expect(draw).toHaveBeenCalledTimes(3);
  expect(io.raw.mock.calls).toEqual([[true], [false]]);
  expect(stdin.listenerCount("keypress")).toBe(0);
  expect(stdout.listenerCount("resize")).toBe(0);
  terminal.close();
});
it.each(["interrupt", "render", "callback"])("restores the terminal on %s", async (mode) => {
  const terminal = new NodeCliTerminal();
  const menu = terminal.menu(
    () => {
      if (mode === "render") throw Error("render");
      return ["row"];
    },
    () => {
      throw Error("callback");
    },
  );
  stdin.emit("keypress", "", { name: "c", ctrl: mode === "interrupt" });
  await expect(menu).rejects.toThrow(mode === "interrupt" ? "Cancelled" : mode);
  expect(io.raw).toHaveBeenLastCalledWith(false);
  expect(stdin.listenerCount("end")).toBe(0);
});
it("normalizes line input and closes each prompt", async () => {
  io.env.TERM = "dumb";
  io.question.mockResolvedValueOnce(" ").mockResolvedValueOnce("esc").mockResolvedValueOnce("");
  const keys: string[] = [];
  await new NodeCliTerminal().menu(
    () => ["label"],
    (key) => {
      keys.push(key);
      return keys.length === 3;
    },
  );
  expect(keys).toEqual(["space", "escape", "return"]);
  expect(io.close).toHaveBeenCalledTimes(3);
});
it("stops animation before writing the result", () => {
  vi.useFakeTimers();
  const terminal = new NodeCliTerminal();
  terminal.busy();
  expect(vi.getTimerCount()).toBe(0);
  terminal.animate = true;
  terminal.busy();
  vi.advanceTimersByTime(95);
  expect(io.write).toHaveBeenCalledWith(expect.stringContaining("Applying changes"));
  terminal.write("done");
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["tools", "catalog", "profile"])("rejects invalid %s input", async (command) => {
  await runNodeCli([command, "--bad-flag"]);
  expect(process.exitCode).toBe(2);
  expect(io.write).toHaveBeenCalled();
});
it("renders built-in profiles without applying a profile", async () => {
  await runNodeCli(["profile", "catalog"]);
  expect(process.exitCode).toBe(0);
  expect(io.write).toHaveBeenCalled();
});
