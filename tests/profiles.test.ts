import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runNodeCli } from "../src/infrastructure/process/node-cli-runtime.js";
import { profileCommand } from "../src/infrastructure/process/profiles.js";

describe("perfiles reutilizables", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "auto-ai-profile-"));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const run = (...args: string[]) => profileCommand(args, directory);

  it("separa los resultados JSON de los errores del comando de perfiles", async () => {
    const original = process.exitCode;
    vi.stubEnv("AUTO_AI_SETUP_PROFILES", directory);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await runNodeCli(["profile", "save", "demo", "--agents", "codex"]);
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({ name: "demo", agents: ["codex"] });
      await runNodeCli(["profile", "save", "demo"]);
      expect(process.exitCode).toBe(2);
      expect(stdout).toHaveBeenCalledTimes(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("already exists"));
    } finally {
      process.exitCode = original;
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it("reutiliza selecciones, con aprobación independiente por proyecto y metodología", async () => {
    const saved = await run("save", "backend", "--agents", "codex", "--components", "rule.project-safety,mcp.context7", "--methodology");
    expect(await run("list")).toEqual({ output: ["backend"] });
    expect(await run("show", "backend")).toEqual(saved);
    expect(await run("apply", "backend", "--path", "proyecto 1")).toEqual({
      invocation: [
        "--path",
        "proyecto 1",
        "--mode",
        "auto",
        "--json",
        "--agents",
        "codex",
        "--components",
        "rule.project-safety,mcp.context7",
        "--methodology",
      ],
    });
    expect(await run("apply", "backend", "--methodology", "--apply", "abc")).toEqual({
      invocation: ["methodology", "--path", ".", "--agents", "codex", "--apply", "abc"],
    });
    await expect(run("save", "backend")).rejects.toThrow(/already exists/);
    expect(await run("show", "backend")).toEqual(saved);
  });
  it("permite detección automática y enumera componentes seleccionables", async () => {
    await run("save", "minimal", "--exclude", "mcp.context7");
    expect(await run("apply", "minimal")).toMatchObject({ exclude: ["mcp.context7"] });
    await expect(run("save", "bad", "--exclude", "mcp.context7", "--components", "mcp.github")).rejects.toThrow(/exclude/);
    expect(await run("catalog")).toMatchObject({
      output: expect.arrayContaining([expect.objectContaining({ id: "rule.project-safety" })]),
    });
    await run("save", "auto");
    expect(await run("apply", "auto")).toEqual({ invocation: ["--path", ".", "--mode", "auto", "--json"] });
    await expect(run("apply", "auto", "--methodology")).rejects.toThrow(/does not include/);
  });
  it("rechaza nombres inseguros, selecciones inválidas y opciones inyectadas", async () => {
    for (const args of [
      ["save", "../x"],
      ["save", "con"],
      ["save", "a", "--agents", "invalid"],
      ["save", "a", "--components", "missing"],
      ["save", "a", "--apply", "x"],
      ["apply", "a", "--path", "--recover"],
      ["save", "a", "--agents", "codex", "--agents", "kiro"],
      ["show", "a"],
    ])
      await expect(run(...args)).rejects.toThrow();
    await writeFile(
      join(directory, "a.json"),
      JSON.stringify({ version: 1, agents: "auto", components: ["--recover"], methodology: false }),
    );
    await expect(run("apply", "a")).rejects.toThrow(/Component/);
  });
});
