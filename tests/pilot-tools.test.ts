import { it, expect } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pilotTools } from "../src/infrastructure/process/pilot-tools.js";
it.each(["npm", "pnpm", "bun"])("revisa con %s sin ejecutar instalaciones", (manager) => {
  const root = mkdtempSync(join(tmpdir(), "tools "));
  try {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ packageManager: manager + "@1", aiTools: ["ctx7"], devDependencies: { ctx7: "0.13.8" } }),
    );
    expect(pilotTools(root, "update", ["ctx7@1.0.0"])).toMatchObject({
      major: ["ctx7"],
      command: [
        manager,
        ...(manager === "npm"
          ? ["install", "--save-dev", "--save-exact"]
          : manager === "bun"
            ? ["add", "--dev", "--exact"]
            : ["add", "-D", "-E"]),
        "ctx7@1.0.0",
      ],
    });
    expect(() => pilotTools(root, "update", ["ctx7@latest"])).toThrow();
    const path = join(root, ".local/revision/find-docs");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), "---\nname: find-docs\n---\nnueva");
    expect(pilotTools(root, "skills").skills?.[1]).toMatchObject({ active: null, status: "pending" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { vi } from "vitest";
import { runNodeCli } from "../src/infrastructure/process/node-cli-runtime.js";
it("valida procedencia, versiones, entradas y conflictos de gestor", () => {
  const root = mkdtempSync(join(tmpdir(), "diagnostico "));
  const pkg = (data: unknown) => writeFileSync(join(root, "package.json"), JSON.stringify(data));
  const devDependencies = { ctx7: "0.13.8", "chrome-devtools-mcp": "1.17.0" };
  const aiTools = Object.keys(devDependencies);
  const check = () => pilotTools(root, "update");
  try {
    expect(check).toThrow();
    for (const data of [
      { aiTools: [] },
      { aiTools: ["ctx7", "ctx7"] },
      { aiTools },
      { aiTools, devDependencies: true },
      { aiTools: [42], devDependencies },
      { aiTools: ["desconocida"], devDependencies },
      { aiTools, devDependencies: {} },
      { aiTools, devDependencies: { ctx7: "^1.0.0" } },
      { aiTools, devDependencies, packageManager: "otro@1" },
    ]) {
      pkg(data);
      expect(check).toThrow();
    }
    pkg({ aiTools, devDependencies });
    expect(check).toThrow(/Missing/);
    writeFileSync(join(root, "package-lock.json"), "{}");
    expect(check()).toMatchObject({ manager: "npm", command: [] });
    for (const args of [["extra@1.0.0"], ["ctx7@1.2.3", "ctx7@2.0.0"], ["chrome-devtools-mcp@2.0.0"], ["@1.0.0"], ["ctx7@"], ["ctx7"]])
      expect(() => pilotTools(root, "update", args)).toThrow();
    expect(() => pilotTools(root, "otro")).toThrow();
    const local = join(root, "node_modules/ctx7");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, "package.json"), JSON.stringify({ name: "ctx7", version: "0.13.9" }));
    expect(pilotTools(root, "setup").tools?.[0]?.status).toBe("mismatch");
    writeFileSync(join(local, "package.json"), JSON.stringify({ name: "ctx7", version: "0.13.8" }));
    expect(check().tools?.[0]?.status).toBe("ok");
    for (const folder of [".agents/skills/find-docs", ".local/revision/find-docs"]) {
      mkdirSync(join(root, folder), { recursive: true });
      writeFileSync(join(root, folder, "SKILL.md"), "---\nname: find-docs\n---\ntexto");
    }
    const skills = () => pilotTools(root, "skills").skills?.[1]?.status;
    expect(skills()).toBe("unchanged");
    writeFileSync(join(root, ".local/revision/find-docs/SKILL.md"), "---\nname: otro\n---");
    expect(skills()).toBe("conflict");
    writeFileSync(join(root, ".agents/skills/find-docs/SKILL.md"), "invalida");
    expect(skills()).toBe("conflict");
    for (const file of ["bun.lock", "pnpm-lock.yaml"]) writeFileSync(join(root, file), "");
    expect(check).toThrow(/ambiguous/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("devuelve códigos distinguibles para herramientas y metodología", async () => {
  const root = mkdtempSync(join(tmpdir(), "cli "));
  const previous = process.exitCode;
  const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ packageManager: "npm@11", aiTools: ["ctx7"], devDependencies: { ctx7: "0.13.8" } }),
    );
    for (const args of [
      ["tools"],
      ["tools", "setup"],
      ["tools", "check", "--path"],
      ["tools", "check", "--path", root, "extra"],
      ["mcp"],
      ["methodology", "--t3", "--path", root],
    ]) {
      await runNodeCli(args);
      expect(process.exitCode).toBe(2);
    }
    expect(err).toHaveBeenLastCalledWith(expect.stringContaining("Usage: methodology"));
    await runNodeCli(["tools", "update", "--path", root, "ctx7@0.14.0"]);
    expect(process.exitCode).toBe(0);
    await runNodeCli(["tools", "check", "--path", root]);
    expect(process.exitCode).toBe(1);
    await runNodeCli(["methodology", "--path", root]);
    expect(process.exitCode).toBe(0);
    await runNodeCli(["methodology", "--path", root, "--check"]);
    expect(process.exitCode).toBe(1);
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.exitCode = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

import { resolveManager, packageManagers } from "../src/domain/project/package-managers.js";
import { ruleDestinations, AGENT_DESCRIPTORS } from "../src/domain/agent/models.js";
it("admite adaptadores de prueba sin registrar agentes ni gestores en producción", () => {
  const manager = { ...packageManagers[0], id: "prueba", locks: ["prueba.lock"], run: ["prueba", "run"] };
  expect(resolveManager(undefined, new Set(["prueba.lock"]), [...packageManagers, manager])).toBe(manager);
  expect(() => resolveManager(undefined, new Set(["prueba.lock"]))).toThrow();
  const agent = { ...AGENT_DESCRIPTORS.codex, id: "prueba" };
  expect([...ruleDestinations([agent, AGENT_DESCRIPTORS.opencode])]).toEqual(["AGENTS.md"]);
  expect(() => ruleDestinations([{ ...agent, capabilities: { ...agent.capabilities, "agent-rule": { status: "deferred" } } }])).toThrow(
    /prueba/,
  );
});
