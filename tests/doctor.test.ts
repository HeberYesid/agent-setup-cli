import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctor } from "../src/cli/doctor.js";

let directory: string;
let project: string;
const write = async (path: string, content: string | Buffer): Promise<void> => {
  const file = join(project, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
};

async function doctor(...args: string[]) {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    const status = await runDoctor(args);
    expect(stdout).toHaveBeenCalledTimes(1);
    const output = stdout.mock.calls[0]?.[0];
    if (typeof output !== "string") throw new Error("Expected text on stdout");
    return { status, output };
  } finally {
    stdout.mockRestore();
  }
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "auto-ai-setup-doctor-"));
  project = join(directory, "project-with-PRIVATE-PATH");
  await mkdir(project);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe("doctor", () => {
  it("reports identical instruction files without printing their contents", async () => {
    await write("AGENTS.md", "PRIVATE-RULE\r\n");
    await write("CLAUDE.md", "PRIVATE-RULE\n");
    const result = await doctor("doctor", "--path", project, "--json");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      nodeVersion: process.versions.node,
      findings: [{ code: "DUPLICATE_INSTRUCTIONS", severity: "warning", path: "CLAUDE.md" }],
    });
    expect(result.output).not.toContain("PRIVATE-RULE");
  });
  it("reports agent evidence and diagnoses MCP dialects without executing or changing project files", async () => {
    const launcher = "import { writeFileSync } from 'node:fs'; writeFileSync('executed', 'bad');";
    await write("scripts/server.mjs", launcher);
    await write("AGENTS.md", "Shared rules");
    await write(".cursor/rules/rule.mdc", "Private rule");
    await write(
      ".kiro/settings/mcp.json",
      JSON.stringify({ mcpServers: { "chrome-devtools": { command: "node", args: ["scripts/server.mjs"] } } }),
    );
    await write(".claude/settings.json", '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"node scripts/server.mjs"}]}]}}');
    await write(
      ".mcp.json",
      '{"mcpServers":{"remote":{"type":"http","url":"https://user:pass@example.invalid/?token=SECRET","headers":{"Authorization":"Bearer SECRET"}}}}',
    );
    await write(".codex/config.toml", "[mcp_servers.local]\ncommand = 'node'\nargs = [\n  'scripts/server.mjs', # local\n]\n");
    await write("opencode.json", '{"mcp": {"disabled": {"enabled": false}}}');
    await write("opencode.jsonc", '/* local settings */\n{"mcp": {"remote": {"type":"remote","url":"https://example.invalid//mcp",},},}');
    vi.stubEnv("PATH", dirname(process.execPath));

    const first = await doctor("doctor", "--path", project, "--json");
    expect(first.status).toBe(0);
    expect(JSON.parse(first.output)).toMatchObject({
      schemaVersion: 1,
      exitCode: 0,
      agents: [
        { id: "kiro", footprints: [".kiro"], available: true },
        { id: "claude-code", available: true },
        { id: "codex", footprints: [".codex", "AGENTS.md"], deferred: ["agent-command"] },
        { id: "opencode", deferred: ["agent-hook"] },
        { id: "cursor", available: false },
      ],
      mcp: [".kiro/settings/mcp.json", ".mcp.json", ".codex/config.toml", "opencode.json", "opencode.jsonc"].map((path) => ({
        path,
        servers: 1,
      })),
      findings: [],
    });
    expect(await doctor("doctor", "--json", "--path", project)).toEqual(first);
    expect(first.output).not.toMatch(/https:|server.mjs|SECRET|PRIVATE-PATH/);
    expect(await readdir(project)).not.toContain("executed");
    expect(await readFile(join(project, "scripts/server.mjs"), "utf8")).toBe(launcher);
  });

  it("locates broken files, duplicate keys, dialect problems and missing local dependencies without echoing inputs", async () => {
    vi.stubEnv("PATH", dirname(process.execPath));
    vi.stubEnv("DOCTOR_TEST_UNSET", undefined);
    await write(".mcp.json", '{"mcpServers":{"PRIVATE_KEY": {}, "PRIVATE_KEY": {}}}');
    await write(".codex/config.toml", "[mcp_servers.'PRIVATE_KEY']\ncommand='node'\n[mcp_servers.'PRIVATE_KEY']\ncommand='node'\n");
    await write(
      ".kiro/settings/mcp.json",
      JSON.stringify({
        mcpServers: {
          notFound: { command: "missing-exe-with-token-PRIVATE_KEY", args: ["--data=./PRIVATE_KEY"] },
          script: { command: "node", args: ["scripts/PRIVATE_KEY.mjs"], env: { hidden: "${DOCTOR_TEST_UNSET}" } },
          mismatch: { command: ["PRIVATE_KEY"], url: "https://SECRET.invalid" },
          escaped: { command: "node", cwd: "../PRIVATE_KEY" },
          badUrl: { url: "file:///PRIVATE_KEY" },
          disabled: { command: "missing-but-disabled", disabled: true },
          localCommand: { command: "./PRIVATE_KEY", args: [] },
        },
      }),
    );
    await write(".codex/hooks.json", '{"hooks": []}');
    await write(".kiro/hooks/z-PRIVATE_KEY.json", '{"hooks": false}');
    await write(".claude/settings.local.json", '{"other": ');
    await write("opencode.json", '{"mcp":{"PRIVATE_KEY":{"type":"remote","url":"https://example.invalid"}}}');
    await write("opencode.jsonc", '{"mcp":{"PRIVATE_KEY":{"type":"remote","url":"https://other.invalid"}}}');
    await write("package.json", '{"packageManager":"bun@1"}');
    await write("pnpm-lock.yaml", "");

    const json = await doctor("doctor", "--json", "--path", project);
    const plain = await doctor("doctor", "--path", project);
    expect(json.status).toBe(1);
    expect(plain.status).toBe(1);
    expect(plain.output).toContain("entrada 2 · argumento 1");
    expect(plain.output).toContain("[AVISO]");
    expect(json.output + plain.output).not.toMatch(/PRIVATE_KEY|PRIVATE-PATH|DOCTOR_TEST_UNSET|SECRET/);
    expect(plain.output).not.toContain("\u001b");
    expect(JSON.parse(json.output).findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "DUPLICATE_KEY", path: ".mcp.json", line: 1, column: expect.any(Number) }),
        expect.objectContaining({ code: "DUPLICATE_KEY", path: ".codex/config.toml", line: 3 }),
        expect.objectContaining({ code: "MCP_COMMAND_MISSING", entry: 1 }),
        expect.objectContaining({ code: "MCP_COMMAND_MISSING", entry: 7 }),
        expect.objectContaining({ code: "MCP_PATH_MISSING", entry: 1, argument: 1 }),
        expect.objectContaining({ code: "MCP_PATH_MISSING", entry: 2, argument: 1 }),
        expect.objectContaining({ code: "MCP_ENV_MISSING", entry: 2, severity: "warning" }),
        expect.objectContaining({ code: "MCP_INCOMPATIBLE", entry: 3 }),
        expect.objectContaining({ code: "MCP_CWD_UNVERIFIED", entry: 4 }),
        expect.objectContaining({ code: "MCP_INVALID_URL", entry: 5 }),
        expect.objectContaining({ code: "HOOKS_INCOMPATIBLE", path: ".codex/hooks.json" }),
        expect.objectContaining({ code: "HOOKS_INCOMPATIBLE", path: ".kiro/hooks", entry: 1 }),
        expect.objectContaining({ code: "INVALID_CONFIG", path: ".claude/settings.local.json" }),
        expect.objectContaining({ code: "MCP_DUPLICATE", path: "opencode.jsonc", entry: 1 }),
        expect.objectContaining({ code: "PACKAGE_MANAGER_INCOMPATIBLE" }),
      ]),
    );
    expect(JSON.parse(json.output).findings).not.toContainEqual(expect.objectContaining({ path: ".kiro/settings/mcp.json", entry: 6 }));
  });

  it("reports a warning for duplicate pilot aliases and leaves warning-only runs successful", async () => {
    await write(
      ".mcp.json",
      '{"mcpServers":{"chrome-devtools":{"type":"http","url":"https://a.invalid"},"chrome_devtools":{"type":"http","url":"https://b.invalid"}}}',
    );
    const result = await doctor("doctor", "--path", project, "--json");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.output).findings).toEqual([
      expect.objectContaining({ code: "MCP_DUPLICATE", severity: "warning", path: ".mcp.json", entry: 2 }),
    ]);
  });

  it("checks OpenCode local arrays, working directories and environment references", async () => {
    vi.stubEnv("PATH", dirname(process.execPath));
    vi.stubEnv("DOCTOR_TEST_UNSET", undefined);
    await write("scripts/server.mjs", "");
    await write(".mcp.json", '{"mcp":{}}');
    await write(
      "opencode.jsonc",
      JSON.stringify({
        mcp: {
          valid: { type: "local", command: ["node", "server.mjs"], cwd: "./scripts", environment: { TOKEN: "${DOCTOR_TEST_UNSET:-none}" } },
          badCwd: { type: "local", command: ["node", "server.mjs"], cwd: "./scripts/server.mjs" },
          dynamic: { type: "local", command: ["{env:DOCTOR_TEST_UNSET}", "//network/path"] },
          args: { type: "local", command: ["node"], args: ["server.mjs"] },
          noType: { command: ["node"] },
        },
        unrelated: null,
      }).replace(/}$/, ",}"),
    );
    const result = await doctor("doctor", "--path", project, "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.output).findings).toEqual([
      expect.objectContaining({ code: "MCP_INCOMPATIBLE", path: ".mcp.json" }),
      expect.objectContaining({ code: "INVALID_MCP_CWD", entry: 2 }),
      expect.objectContaining({ code: "MCP_ENV_MISSING", entry: 3 }),
      expect.objectContaining({ code: "MCP_COMMAND_UNVERIFIED", entry: 3 }),
      expect.objectContaining({ code: "MCP_PATH_UNVERIFIED", entry: 3, argument: 1 }),
      expect.objectContaining({ code: "MCP_INCOMPATIBLE", entry: 4 }),
      expect.objectContaining({ code: "MCP_INCOMPATIBLE", entry: 5 }),
    ]);
  });

  it("rejects malformed JSONC, invalid UTF-8 and non-files while continuing the inspection", async () => {
    await write("opencode.jsonc", "{ /* noscript */ , }");
    await write(".mcp.json", Buffer.from([0xff]));
    await mkdir(join(project, ".codex", "config.toml"), { recursive: true });
    const result = await doctor("doctor", "--path", project, "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.output).findings).toEqual([
      expect.objectContaining({ code: "CONFIG_UNREADABLE", path: ".mcp.json" }),
      expect.objectContaining({ code: "CONFIG_UNREADABLE", path: ".codex/config.toml" }),
      expect.objectContaining({ code: "INVALID_CONFIG", path: "opencode.jsonc" }),
    ]);
  });

  it("does not traverse a linked configuration directory", async () => {
    const outside = join(directory, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "config.toml"), "[mcp_servers.PRIVATE_KEY]\ncommand='PRIVATE_COMMAND'\n");
    await symlink(outside, join(project, ".codex"), "junction");
    const result = await doctor("doctor", "--path", project, "--json");
    expect(result.status).toBe(1);
    expect(result.output).not.toMatch(/PRIVATE_KEY|PRIVATE_COMMAND|outside/);
    expect(JSON.parse(result.output)).toMatchObject({
      agents: [],
      findings: expect.arrayContaining([expect.objectContaining({ code: "CONFIG_UNREADABLE", path: ".codex/config.toml" })]),
    });
  });

  it("writes a single report for an empty project and for invalid invocations or roots", async () => {
    expect(await doctor("doctor", "--path", project)).toEqual({
      status: 0,
      output: expect.stringContaining("Sin incidencias"),
    });
    for (const args of [["--path"], ["--PRIVATE_ARG"], ["--json"], ["--path", project, "--path", project]]) {
      const invalid = await doctor("doctor", "--json", ...args);
      expect(invalid.status).toBe(2);
      expect(invalid.output).not.toContain("PRIVATE");
      expect(JSON.parse(invalid.output).findings[0].code).toBe("INVALID_ARGUMENT");
    }
    const missing = await doctor("doctor", "--json", "--path", join(project, "PRIVATE_DIRECTORY"));
    expect(missing.status).toBe(2);
    expect(missing.output).not.toContain("PRIVATE");
    expect(JSON.parse(missing.output).findings[0].code).toBe("INVALID_ROOT");
  });
});
