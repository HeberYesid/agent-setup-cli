import { realpath, mkdtemp, mkdir, readFile, writeFile, readdir, rm, rename } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, afterEach } from "vitest";
import { pilotMcp } from "../src/infrastructure/process/pilot-mcp.js";
import { migrateLegacy } from "../src/infrastructure/process/pilot-migration.js";
import { launcher, profilePath } from "../src/infrastructure/agent/pilot-profile.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true });
});
const chrome = { command: "node", args: [launcher] };
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mcp piloto ")));
  roots.push(root);
  await mkdir(join(root, "scripts"));
  await mkdir(join(root, ".codex"));
  await writeFile(join(root, "package.json"), JSON.stringify({ devDependencies: { "chrome-devtools-mcp": "1.17.0" } }));
  await writeFile(
    join(root, launcher),
    [
      "import { createRequire } from 'node:module'",
      "import { pathToFileURL } from 'node:url'",
      "const require = createRequire(import.meta.url)",
      "const pkg = require('../node_modules/chrome-devtools-mcp/package.json')",
      "const entry = require.resolve('../node_modules/chrome-devtools-mcp/' + pkg.bin['chrome-devtools-mcp'])",
      "process.argv = [process.execPath, entry, '--isolated', '--no-usage-statistics', '--no-performance-crux']",
      "await import(pathToFileURL(entry).href)",
    ].join("\r\n"),
  );
  const claude = JSON.stringify({
    mcpServers: {
      chrome_devtools: chrome,
      manual: { type: "http", url: "https://example.org/mcp", headers: { custom: "manual" }, env: { MODE: "test" } },
    },
  });
  await writeFile(join(root, ".mcp.json"), claude);
  const toml = join(root, ".codex/config.toml");
  const original = [
    "# personal",
    "# BEGIN piloto-ai MCP",
    "# Generado desde .mcp.json por scripts/mcp-sync.mjs",
    "",
    "[mcp_servers.chrome_devtools]",
    'command = "node"',
    "args = " + JSON.stringify([join(root, launcher)]),
    "startup_timeout_sec = 60",
    "",
    "# END piloto-ai MCP",
    "# fin",
    "",
  ].join("\r\n");
  await writeFile(toml, original);
  const args = ["--path", root, "--agents", "codex,kiro,opencode,claude-code"];
  return { root, args, original, toml, claude };
}
async function preview(args: string[]) {
  const plan = await pilotMcp(args);
  if (!("fingerprint" in plan)) throw new Error("Missing preview");
  return plan;
}
it("previews, migrates a single Chrome through the transaction engine and stays current after reapplying", async () => {
  const { args, original, toml, root, claude } = await fixture();
  const before = await readdir(root);
  const plan = await preview(args);
  expect(await readdir(root)).toEqual(before);
  expect(await readFile(toml, "utf8")).toBe(original);
  expect(plan.files).toHaveLength(4);
  expect(await pilotMcp([...args, "--apply", plan.fingerprint])).toMatchObject({ status: "applied" });
  const updated = await readFile(toml, "utf8");
  expect(updated.match(/\[mcp_servers\./g)).toHaveLength(1);
  expect(updated).toContain("startup_timeout_sec = 60");
  expect(updated.startsWith("# personal\r\n")).toBe(true);
  expect(updated.endsWith("# fin\r\n")).toBe(true);
  expect(await readFile(join(root, ".mcp.json"), "utf8")).toBe(claude);
  expect(await readFile(join(root, profilePath), "utf8")).not.toContain(root);
  expect(await pilotMcp(["--path", root, "--check"])).toMatchObject({ status: "current", files: [] });
  const moved = root + " moved";
  await rename(root, moved);
  roots.push(moved);
  const next = await preview(["--path", moved]);
  expect(next.files).toEqual([{ destination: ".codex/config.toml", action: "modify" }]);
});
it("uses only the saved destinations when reusing a Chrome profile", async () => {
  const { root, toml, original } = await fixture();
  const args = ["--path", root, "--agents", "kiro"];
  const plan = await preview(args);
  expect(plan.files.map(({ destination }) => destination)).toEqual([profilePath, ".kiro/settings/mcp.json"]);
  await pilotMcp([...args, "--apply", plan.fingerprint]);
  expect(await preview(["--path", root])).toMatchObject({ agents: ["kiro"], files: [] });
  expect(await readFile(toml, "utf8")).toBe(original);
});

it("rejects changed input after consent and leaves manual edits alone", async () => {
  const { args, toml, original, root } = await fixture();
  const plan = await preview(args);
  await writeFile(toml, original + "# user");
  await expect(pilotMcp([...args, "--apply", plan.fingerprint])).rejects.toThrow(/changed/);
  expect(await readFile(toml, "utf8")).toBe(original + "# user");
  expect(await readdir(root)).not.toContain(".ai");
});
it.each(["[mcp_servers.chrome-devtools]", "[mcp_servers.'chrome_devtools']", "# BEGIN piloto-ai MCP"])(
  "blocks conflicting TOML %s",
  async (extra) => {
    const { args, toml, original } = await fixture();
    await writeFile(toml, original + extra);
    await expect(pilotMcp(args)).rejects.toThrow(/ambiguous/);
  },
);
it("rejects duplicate aliases and modified launchers", async () => {
  const { root, args } = await fixture();
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { chrome_devtools: chrome, "chrome-devtools": chrome } }));
  await expect(pilotMcp(args)).rejects.toThrow(/ambiguous/);
  await writeFile(join(root, launcher), "throw new Error()");
  await expect(pilotMcp(args)).rejects.toThrow(/launcher/);
});
it("exports T3 only and does not infer a harness", async () => {
  const { root } = await fixture();
  const args = ["--path", root];
  await expect(pilotMcp(args)).rejects.toThrow(/--agents/);
  expect(await pilotMcp([...args, "--t3"])).toEqual({ mcpServers: { chrome_devtools: { command: "node", args: [join(root, launcher)] } } });
  expect(await readdir(root)).not.toContain(".ai");
});

it("bloquea un escritor del piloto modificado antes de tocar el TOML", async () => {
  const { root, args, toml, original } = await fixture();
  await writeFile(join(root, "scripts/mcp-sync.mjs"), "// manual");
  await expect(pilotMcp(args)).rejects.toThrow(/custom/);
  expect(await readFile(toml, "utf8")).toBe(original);
});

it("instala metodología sin herramientas, conserva el catálogo y agrupa las reglas", async () => {
  const root = await mkdtemp(join(tmpdir(), "metodologia "));
  roots.push(root);
  const args = ["--path", root, "--agents", "codex,opencode"];
  await writeFile(join(root, "AGENTS.md"), "Manual\n");
  const catalog = JSON.stringify({ features: [{ id: 1, name: "breve", sdd: false, status: "done" }] });
  await writeFile(join(root, "feature_list.json"), catalog);
  const plan = await pilotMcp(args, true);
  if (!("fingerprint" in plan)) throw Error();
  expect(await readdir(root)).toHaveLength(2);
  await pilotMcp([...args, "--apply", plan.fingerprint], true);
  expect(await readFile(join(root, "feature_list.json"), "utf8")).toBe(catalog);
  const rules = await readFile(join(root, "AGENTS.md"), "utf8");
  expect(rules.startsWith("Manual")).toBe(true);
  expect(rules.match(/metodologia:begin/g)).toHaveLength(1);
  expect(await pilotMcp(args, true)).toMatchObject({ files: [] });
  await writeFile(join(root, "AGENTS.md"), rules.replace("Consulta", "Manual"));
  await expect(pilotMcp(args, true)).rejects.toThrow(/conflict/);
});
it("admite metodología sin agente", async () => {
  const root = await mkdtemp(join(tmpdir(), "solo "));
  roots.push(root);
  expect(await pilotMcp(["--path", root], true)).toMatchObject({ agents: [], status: "pending" });
});

it("reutiliza los agentes del perfil general y conserva su selección y herramientas al importar Chrome", async () => {
  const { root } = await fixture();
  const stored = { schemaVersion: 1, agents: ["claude-code"], components: ["rule.project-safety"], tools: ["personal"], custom: true };
  await mkdir(join(root, ".ai"), { recursive: true });
  await writeFile(join(root, profilePath), JSON.stringify(stored));
  const args = ["--path", root];
  const method = await pilotMcp(args, true);
  expect(method).toMatchObject({
    agents: ["claude-code"],
    files: expect.arrayContaining([expect.objectContaining({ destination: "CLAUDE.md" })]),
  });
  const chrome = await preview(args);
  expect(await pilotMcp([...args, "--apply", chrome.fingerprint])).toMatchObject({ status: "applied", agents: ["claude-code"] });
  expect(JSON.parse(await readFile(join(root, profilePath), "utf8"))).toMatchObject({
    ...stored,
    mcp: ["chrome_devtools"],
    tools: ["personal", "chrome-devtools-mcp"],
  });
  expect(await pilotMcp(args)).toMatchObject({ status: "current" });
});

it("rechaza opciones incompatibles y configuraciones no reconocidas", async () => {
  const { args, root, toml, original } = await fixture();
  for (const more of [["--apply"], ["--path", root], ["--otro"], ["--check", "--t3"], ["--apply", "--check"]])
    await expect(pilotMcp([...args, ...more])).rejects.toThrow();
  for (const text of ["{", "[]", "{}"]) {
    await writeFile(join(root, ".mcp.json"), text);
    await expect(pilotMcp(args)).rejects.toThrow();
  }
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { chrome_devtools: chrome } }));
  for (const arg of ["absent", "args = nope", "args = []", 'args = ["./otro"]']) {
    await writeFile(toml, original.replace(/^args = .*$/m, arg));
    await expect(pilotMcp(args)).rejects.toThrow();
  }
  await writeFile(toml, "# sin servidores");
  await writeFile(join(root, "opencode.jsonc"), "{}");
  await expect(pilotMcp(args)).rejects.toThrow(/jsonc/);
  await rm(join(root, "opencode.jsonc"));
  for (const mcp of [42, { "chrome-devtools": chrome }, { chrome_devtools: { command: "ajeno" } }]) {
    await writeFile(join(root, "opencode.json"), JSON.stringify({ mcp }));
    await expect(pilotMcp(args)).rejects.toThrow();
  }
  await rm(join(root, "opencode.json"));
  const plan = await preview([...args, "--methodology"]);
  await pilotMcp([...args, "--methodology", "--apply", plan.fingerprint]);
  expect(JSON.parse(await readFile(join(root, profilePath), "utf8"))).toMatchObject({ manageMethodology: true });
  await expect(pilotMcp(["--path", root, "--agents", "codex"])).rejects.toThrow(/remove/);
  const next = await preview(args);
  expect(await pilotMcp([...args, "--apply", next.fingerprint])).toMatchObject({ status: "current" });
  await writeFile(join(root, ".ai/metodologia/verificar.mjs"), "manual");
  await expect(pilotMcp([...args, "--methodology"])).rejects.toThrow(/custom/);
  await writeFile(join(root, profilePath), "{}");
  await expect(pilotMcp(args)).rejects.toThrow(/incompatible profile/i);
  await writeFile(join(root, "package.json"), "{}");
  await expect(pilotMcp(args)).rejects.toThrow(/dependency/);
});

it("rechaza señales incompatibles en la raíz de un monorepo sin modificar el consumidor", async () => {
  const { root, args, toml, original } = await fixture();
  const manifest = JSON.stringify({
    workspaces: ["packages/*"],
    packageManager: "pnpm@11.15.1",
    scripts: { "ai:update": "manual" },
    devDependencies: { "chrome-devtools-mcp": "1.17.0" },
  });
  await writeFile(join(root, "package.json"), manifest);
  await writeFile(join(root, "scripts/mcp-sync.mjs"), "manual");
  await writeFile(join(root, "bun.lockb"), new Uint8Array([255, 254]));
  await expect(pilotMcp(args)).rejects.toThrow(/package.json.*bun.lockb/);
  expect(await readFile(join(root, "package.json"), "utf8")).toBe(manifest);
  expect([...(await readFile(join(root, "bun.lockb")))]).toEqual([255, 254]);
  expect(await readFile(toml, "utf8")).toBe(original);
  expect(await readdir(root)).not.toContain(".ai");
});

it("adds missing setup resources only for the original pilot and preserves custom instructions", async () => {
  const planned = new Map<string, string>();
  const read = async (path: string) => (path === "AGENTS.md" ? "Local notes" : undefined);
  const propose = (path: string, _before: string | undefined, after: string) => {
    planned.set(path, after);
  };
  await migrateLegacy(read, propose);
  expect(planned.size).toBe(0);
  await migrateLegacy(read, propose, true);
  expect([...planned.keys()].sort()).toEqual([".agents/skills/setup-project/SKILL.md", "scripts/mcp-sync.mjs", "test/mcp.test.mjs"]);
  expect(planned.get(".agents/skills/setup-project/SKILL.md")).toContain(".ai/project.json");
});
