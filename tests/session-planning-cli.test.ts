import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.js";
import type { JsonSummaryDocument } from "../src/cli/json-output.js";
import { createDefaultCliDependencies } from "../src/infrastructure/process/node-cli-runtime.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const project = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "setup plan "));
  roots.push(root);
  return root;
};

const invoke = async (...args: string[]) => {
  const { terminal, dependencies } = createDefaultCliDependencies();
  const output: string[] = [];
  const errors: string[] = [];
  try {
    const code = await runCli(args, {
      ...dependencies,
      terminal: { inputIsTTY: true, outputIsTTY: true },
      createUi: () => {
        throw new Error("la planificación automatizada no debe iniciar la TUI");
      },
      stdout: (text) => output.push(text),
      stderr: (text) => errors.push(text),
    });
    expect(output.length).toBeLessThanOrEqual(1);
    const raw = output.join("");
    return { code, raw, errors: errors.join(""), doc: raw ? (JSON.parse(raw) as JsonSummaryDocument) : undefined };
  } finally {
    terminal.close();
  }
};

const selected = ["--components", "rule.project-safety,command.review-project,hook.guard-lockfile,mcp.context7"];

describe("planes locales y sincronización", () => {
  it("previsualiza en JSON, conserva la huella entre comandos y configura los destinos de cada agente compatible", async () => {
    const root = await project();
    const args = ["--path", root, "--agents", "codex,opencode,claude-code,kiro", ...selected];
    const general = await invoke(...args, "--mode", "auto", "--json");
    expect(general).toMatchObject({
      code: 0,
      doc: { status: "preview", pending: true, agents: ["kiro", "claude-code", "codex", "opencode"] },
    });
    expect(general.doc?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(general.doc).toMatchObject({
      requiresApproval: true,
      counts: { create: general.doc?.changes?.length, modify: 0, conflicts: 0 },
    });
    expect(general.doc?.changes?.map(({ destination }) => destination)).toEqual(
      expect.arrayContaining([
        ".ai/project.json",
        "AGENTS.md",
        "CLAUDE.md",
        ".kiro/steering/auto-ai-setup.md",
        ".codex/config.toml",
        ".mcp.json",
        "opencode.json",
        ".kiro/settings/mcp.json",
        ".claude/commands/review-project.md",
        ".opencode/commands/review-project.md",
        ".kiro/prompts/review-project.md",
        ".claude/settings.json",
        ".codex/hooks.json",
        ".kiro/hooks/guard-lockfile.json",
      ]),
    );
    expect(general.doc?.changes?.filter(({ destination }) => destination === "AGENTS.md")).toHaveLength(1);
    expect(general.doc?.changes?.every(({ difference }) => difference !== undefined)).toBe(true);
    expect(await readdir(root)).toEqual([]);

    const argsReordered = [
      "--path",
      root,
      "--agents",
      "opencode,kiro,claude-code,codex",
      "--components",
      "mcp.context7,hook.guard-lockfile,command.review-project,rule.project-safety",
    ];
    expect(await invoke("diff", ...argsReordered)).toMatchObject({ code: 0, doc: { fingerprint: general.doc?.fingerprint } });
    expect(await invoke("sync", ...args, "--check")).toMatchObject({ code: 1, doc: { fingerprint: general.doc?.fingerprint } });
    expect(await readdir(root)).toEqual([]);

    const applied = await invoke("sync", ...argsReordered, "--apply", general.doc!.fingerprint!);
    expect(applied).toMatchObject({
      code: 0,
      doc: { status: "success", pending: false, applied: expect.arrayContaining(["project-selection"]) },
    });
    expect(await invoke("sync", "--path", root, "--check")).toMatchObject({ code: 0, doc: { status: "preview", pending: false } });
    await rm(join(root, ".claude/commands/review-project.md"));
    expect(await invoke("sync", "--path", root, "--check")).toMatchObject({
      code: 1,
      doc: {
        changes: expect.arrayContaining([expect.objectContaining({ destination: ".claude/commands/review-project.md", action: "create" })]),
      },
    });
  }, 45_000);

  it("rechaza la huella anterior si cambian el destino, la selección o los bytes de un archivo revisado", async () => {
    const root = await project();
    const otherRoot = await project();
    const rulesPath = join(root, "AGENTS.md");
    await writeFile(rulesPath, "# Antes\n");
    const args = ["--path", root, "--agents", "codex", "--components", "rule.project-safety", "--mode", "auto", "--json"];
    const preview = await invoke(...args);
    const apply = ["--apply", preview.doc!.fingerprint!];
    expect(await invoke(...args.slice(0, 1), otherRoot, ...args.slice(2), ...apply)).toMatchObject({
      code: 2,
      doc: { status: "invalid-input" },
    });
    const changedSelection = args.map((arg) => (arg === "codex" ? "opencode" : arg));
    expect(await invoke(...changedSelection, ...apply)).toMatchObject({ code: 2, doc: { status: "invalid-input" } });
    await writeFile(rulesPath, "# Cambió durante la revisión\n");
    expect(await invoke(...args, ...apply)).toMatchObject({
      code: 2,
      doc: { status: "invalid-input", errors: [expect.stringMatching(/fingerprint changed/)] },
    });
    expect(await readdir(root)).toEqual(["AGENTS.md"]);
    const fresh = await invoke(...args);
    expect(await invoke(...args, "--apply", fresh.doc!.fingerprint!)).toMatchObject({ code: 0, doc: { status: "success" } });
    expect(await readFile(rulesPath, "utf8")).toContain("# Cambió durante la revisión\n");
  });

  it("usa un perfil del piloto, agrega configuración y conserva los campos personalizados y secretos en disco", async () => {
    const root = await project();
    await mkdir(join(root, ".ai"));
    const profile = {
      schemaVersion: 1,
      agents: ["codex", "claude-code"],
      mcp: ["chrome_devtools"],
      tools: ["chrome-devtools-mcp"],
      methodology: { owner: "equipo" },
      metadata: { token: "literal-privado-del-perfil" },
    };
    await writeFile(join(root, ".ai/project.json"), JSON.stringify(profile, null, 2) + "\n");
    const manual = { command: "local", args: ["literal-privado-del-mcp"] };
    await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { chrome_devtools: manual } }) + "\n");
    await writeFile(join(root, "AGENTS.md"), "Una personalización con una clave literal-privado-del-markdown\n");
    const args = ["sync", "--path", root, "--components", "mcp.context7,rule.project-safety"];
    const preview = await invoke(...args);
    expect(preview.doc?.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          destination: ".mcp.json",
          action: "modify",
          conflict: "none",
          difference: expect.objectContaining({ kind: "fields" }),
        }),
        expect.objectContaining({ destination: "AGENTS.md", action: "modify", difference: expect.objectContaining({ kind: "text" }) }),
      ]),
    );
    expect(preview.raw).not.toContain("literal-privado");
    expect(await invoke(...args, "--apply", preview.doc!.fingerprint!)).toMatchObject({ code: 0, doc: { status: "success" } });
    const saved = JSON.parse(await readFile(join(root, ".ai/project.json"), "utf8")) as unknown;
    expect(saved).toMatchObject({ ...profile, components: ["mcp.context7", "rule.project-safety"] });
    const mcp = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8")) as unknown;
    expect(mcp).toMatchObject({ mcpServers: { chrome_devtools: manual, context7: { url: "https://mcp.context7.com/mcp" } } });
  });

  it("preserva conflictos sin exponer sus valores y detecta el trabajo pendiente", async () => {
    const root = await project();
    const original = JSON.stringify({ mcpServers: { context7: { command: "personal", args: ["literal-privado"] } } });
    await writeFile(join(root, ".mcp.json"), original);
    const args = ["sync", "--path", root, "--agents", "claude-code", "--components", "mcp.context7"];
    const preview = await invoke(...args, "--check");
    expect(preview).toMatchObject({
      code: 1,
      doc: {
        changes: expect.arrayContaining([
          expect.objectContaining({
            destination: ".mcp.json",
            conflict: "content-differs",
            difference: expect.objectContaining({ kind: "fields" }),
          }),
        ]),
      },
    });
    expect(preview.raw).not.toContain("literal-privado");
    expect(await invoke(...args, "--apply", preview.doc!.fingerprint!)).toMatchObject({ code: 0, doc: { status: "success" } });
    expect(await readFile(join(root, ".mcp.json"), "utf8")).toBe(original);
    expect(await invoke("sync", "--path", root, "--check")).toMatchObject({ code: 1, doc: { pending: true } });
  });

  it("rechaza argumentos ambiguos, perfiles inválidos e IDs desconocidos sin crear archivos", async () => {
    const root = await project();
    for (const args of [
      ["sync", "--components", "rule.project-safety,rule.project-safety"],
      ["sync", "--components", "rule.project-safety,"],
      ["sync", "--apply", "no-válida"],
      ["sync", "--check", "--apply", "0".repeat(64)],
      ["diff", "--apply", "0".repeat(64)],
      ["diff", "--recover"],
      ["diff", "--components", "script.inexistente"],
    ]) {
      expect(await invoke(...args, "--path", root, "--agents", "codex")).toMatchObject({ code: 2 });
    }
    expect(await readdir(root)).toEqual([]);
    await mkdir(join(root, ".ai"));
    await writeFile(join(root, ".ai/project.json"), '{"schemaVersion":1,"agents":["codex"],"agents":["kiro"]}');
    expect(await invoke("sync", "--path", root)).toMatchObject({ code: 2, doc: { status: "invalid-input" } });
  });

  it("omite componentes incompatibles y conserva la configuración JSONC de OpenCode", async () => {
    const root = await project();
    await writeFile(join(root, "opencode.jsonc"), "{\n  // Configuración manual\n}\n");
    const args = ["sync", "--path", root, "--agents", "opencode", "--components", "mcp.context7,mcp.github,command.review-project"];
    const preview = await invoke(...args);
    expect(preview).toMatchObject({
      code: 0,
      doc: {
        warnings: expect.arrayContaining([expect.stringContaining("Skipped incompatible component")]),
        changes: expect.arrayContaining([expect.objectContaining({ destination: "opencode.json", conflict: "ownership-unknown" })]),
      },
    });
    expect(await invoke(...args, "--apply", preview.doc!.fingerprint!)).toMatchObject({ code: 0, doc: { status: "success" } });
    expect(await readdir(root)).not.toContain("opencode.json");
    expect(await readFile(join(root, "opencode.jsonc"), "utf8")).toContain("// Configuración manual");
    expect(await readFile(join(root, ".opencode/commands/review-project.md"), "utf8")).toContain("Review");
    expect(await invoke("sync", "--path", root, "--check")).toMatchObject({ code: 1, doc: { pending: true } });
  });
});

it("combines workflow and rules with a single persistent approval", async () => {
  const root = await project();
  const args = ["--json", "--path", root, "--agents", "codex,opencode", "--components", "rule.project-safety", "--methodology"];
  const plan = await invoke("diff", ...args);
  expect(plan.doc?.changes?.filter((c) => c.destination === "AGENTS.md")).toHaveLength(1);
  expect(await readdir(root)).toEqual([]);
  expect((await invoke("sync", ...args, "--apply", plan.doc!.fingerprint!)).code).toBe(0);
  const rules = await readFile(join(root, "AGENTS.md"), "utf8");
  expect(rules).toContain("metodologia");
  expect(rules).toContain("project-safety");
  expect((await invoke("sync", "--path", root, "--check", "--json")).code).toBe(0);
  await writeFile(join(root, ".ai/metodologia/verificar.mjs"), "custom");
  expect((await invoke("sync", "--path", root, "--check", "--json")).code).not.toBe(0);
});
