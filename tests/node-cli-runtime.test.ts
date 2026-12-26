import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultCliDependencies, NodeCliTerminal, runNodeCli } from "../src/infrastructure/process/node-cli-runtime.js";

const originalExitCode = process.exitCode;
afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
});

describe("Node CLI runtime composition", () => {
  it("composes the real adapters and exposes a closable terminal", () => {
    const { terminal, dependencies } = createDefaultCliDependencies();
    try {
      expect(dependencies.session).toBeDefined();
      expect(dependencies.createUi).toBeDefined();
      expect(dependencies.createUi?.({ verbose: true })).toBeDefined();
      expect(dependencies.terminal).toBe(terminal);
      expect(typeof terminal.inputIsTTY).toBe("boolean");
      expect(typeof terminal.outputIsTTY).toBe("boolean");
      terminal.pauseInput();
      terminal.resumeInput();
    } finally {
      terminal.close();
    }
  });

  it("writes terminal lines and closes cleanly", () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const terminal = new NodeCliTerminal();
    try {
      terminal.write("safe line");
      expect(write).toHaveBeenCalledWith("safe line\n");
    } finally {
      terminal.close();
    }
  });

  it("lists the catalog with per-agent availability and stack requirements", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runNodeCli(["catalog", "--agents", "codex,claude-code"]);
    expect(process.exitCode).toBe(0);
    const components = JSON.parse(String(write.mock.calls[0]?.[0])) as Record<string, unknown>[];
    expect(components.find(({ id }) => id === "hook.guard-lockfile")).toMatchObject({
      compatibility: { op: "always" },
      availableAgents: ["claude-code", "codex"],
    });
    expect(components.some(({ id }) => id === "hook.format-on-save")).toBe(false);
    expect(components.find(({ type }) => type === "agent-command")?.availableAgents).toEqual(["claude-code"]);
  });

  it("maps invalid CLI arguments without starting an interactive journey", async () => {
    await runNodeCli(["--unknown"]);
    expect(process.exitCode).toBe(2);
  });
});
