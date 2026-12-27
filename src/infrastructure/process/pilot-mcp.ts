import { subcommandUsage } from "../../cli/subcommand-usage.js";
import { resolveManager, packageManagerLocks } from "../../domain/project/package-managers.js";
import { methodology } from "./methodology.js";
import { migrateLegacy } from "./pilot-migration.js";
import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  asCanonicalPath,
  asSafeProjectPath,
  createApprovedPlan,
  createChangePlanner,
  type ComponentId,
  type FileChange,
  type RunId,
  type Sha256,
} from "../../domain/index.js";
import { NodeTransactionalFileSystem } from "../fs/index.js";
import { PersistentTransactionEngine } from "../transaction/engine.js";
import { importChrome, launcher, parseObject, pilotTargets, profilePath, readProfile, selectedAgents } from "../agent/pilot-profile.js";
import { parseProjectSelection } from "../../application/session/project-selection.js";
import { fingerprintApproval } from "../../application/session/plan-preview.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex") as Sha256;
const checkedPath = (path: string) => {
  const checked = asSafeProjectPath(path);
  if (!checked.ok) throw new Error("Unsupported path.");
  return checked.value;
};
const scriptDigest = "88d6e2e3ee577a0ea7cc930e26c3dcc76297b7d683dc31adac9e97cc49aa0db6";
export async function pilotMcp(args: readonly string[], methodOnly = false) {
  const command = methodOnly ? "methodology" : "mcp";
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i] ?? "";
    if (!["--path", "--agents", "--apply", "--t3", "--check", "--methodology"].includes(key) || options.has(key))
      throw new Error("Invalid or duplicate option for " + command + ".");
    const value = key === "--methodology" || key === "--t3" || key === "--check" ? "true" : args[++i];
    if (!value || value.startsWith("--")) throw new Error("Missing value for " + key);
    options.set(key, value);
  }
  const requested = options.get("--path");
  if (
    (options.has("--t3") && (methodOnly || options.has("--methodology"))) ||
    !requested ||
    ["--check", "--apply", "--t3"].filter((k) => options.has(k)).length > 1
  )
    throw new Error("Usage: " + subcommandUsage[command]);
  const canonical = asCanonicalPath(await realpath(requested));
  if (!canonical.ok || [...canonical.value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
    throw new Error("Invalid project path.");
  const root = canonical.value;
  const fileSystem = new NodeTransactionalFileSystem(root);
  const inputs = new Map<string, string | null>();
  const read = async (path: string) => {
    const safe = checkedPath(path);
    if (!(await fileSystem.validateContained(safe)).ok) throw new Error("Unsafe destination: " + path);
    const text = (await fileSystem.exists(safe))
      ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await fileSystem.read(safe))
      : undefined;
    inputs.set(path, text === undefined ? null : digest(text));
    return text;
  };
  const changes: FileChange[] = [];
  const fileContents = new Map<string, Uint8Array>();
  function propose(path: string, before: string | undefined, after: string) {
    if (before === after) return;
    const operation = "profile:" + path;
    changes.push({
      id: operation,
      componentId: (methodOnly ? "metodologia" : "mcp.chrome-devtools") as ComponentId,
      destination: checkedPath(path),
      action: before === undefined ? "create" : "modify",
      conflict: "none",
      reason: "Configurar el perfil local",
      preview: { kind: "text", content: id, truncated: false },
      ...(before === undefined ? {} : { beforeDigest: digest(before) }),
      afterDigest: digest(after),
    });
    fileContents.set(operation, new TextEncoder().encode(after));
  }
  const explicit = options
    .get("--agents")
    ?.split(",")
    .map((x) => x.trim());
  let agents = explicit ? selectedAgents(explicit) : [];
  let id = "metodologia";
  if (!methodOnly) {
    const script = await read(launcher);
    if (!script || digest(script.replaceAll("\r\n", "\n").trim()) !== scriptDigest) throw new Error("Chrome launcher missing or changed.");
    const packageText = (await read("package.json")) ?? "{}";
    const pkg = parseObject(packageText);
    const deps = pkg.devDependencies;
    if (typeof deps !== "object" || !deps || !("chrome-devtools-mcp" in deps) || deps["chrome-devtools-mcp"] !== "1.17.0")
      throw new Error("Required local dependency: chrome-devtools-mcp 1.17.0.");
    const beforeProfile = await read(profilePath);
    const selection = beforeProfile === undefined ? undefined : parseProjectSelection(beforeProfile);
    const chromeTool = "chrome-devtools-mcp";
    const tools = selection?.data.tools ?? [];
    if (!Array.isArray(tools) || tools.some((tool) => typeof tool !== "string"))
      throw new Error("Incompatible profile. Expected a list of tool names.");
    let saved: ReturnType<typeof readProfile> | undefined;
    if (selection?.data.mcp !== undefined) {
      if (!tools.includes(chromeTool)) throw new Error("Incompatible profile. Missing Chrome DevTools.");
      saved = readProfile(JSON.stringify({ ...selection.data, tools: [chromeTool] }));
    }
    const source = saved ? undefined : await read(".mcp.json");
    const sync = await read("scripts/mcp-sync.mjs");
    const early =
      !saved &&
      source === undefined &&
      sync === undefined &&
      pkg.name === "piloto-ai" &&
      pkg.private === true &&
      pkg.aiTools === undefined &&
      digest(((await read("scripts/ai.mjs")) ?? "").replaceAll("\r\n", "\n").trim()) ===
        "22f8d2223875f6403ac1012cb0b34905dc508735621e81248d18906159a175e7" &&
      (await read(".codex/config.toml"))?.replaceAll("\r\n", "\n").trim() ===
        '[mcp_servers.chrome_devtools]\ncommand = "node"\nargs = ["scripts/chrome-mcp.mjs"]\nstartup_timeout_sec = 60';
    id = saved?.id ?? (early ? "chrome_devtools" : importChrome(source ?? "{}"));
    const local = { command: "node", args: [join(root, launcher)] };
    if (options.has("--t3")) return { mcpServers: { [id]: local } };
    if (!explicit) agents = selectedAgents(selection?.agents);
    if (early && !agents.includes("codex")) throw Error("Keep codex when migrating the original pilot.");
    if (saved && saved.agents.some((agent) => !agents.includes(agent))) throw new Error("Import cannot remove existing targets.");
    const profile = {
      ...(selection?.data ?? { schemaVersion: 1 }),
      tools: [...new Set([...tools, chromeTool])],
      mcp: [id],
      agents,
      ...(options.has("--methodology") ? { manageMethodology: true } : {}),
    };
    if (!saved || agents.length !== saved.agents.length || (options.has("--methodology") && selection?.data.manageMethodology !== true))
      propose(profilePath, beforeProfile, JSON.stringify(profile, null, 2) + "\n");
    for (const agent of agents) {
      const target = pilotTargets[agent];
      if (!target) throw new Error("Unsupported Chrome target: " + agent);
      if (agent === "opencode" && (await read("opencode.jsonc")) !== undefined)
        throw new Error("Review opencode.jsonc before creating opencode.json.");
      const before = await read(target.path);
      const server = { id, command: "node", args: agent === "codex" ? local.args : [launcher], startupTimeoutSeconds: 60 };
      const after = target.render(
        { path: checkedPath(target.path), format: "json", text: early && agent === "codex" ? "" : (before ?? "") },
        server,
      );
      propose(target.path, before, after);
    }
    if (pkg.scripts && typeof pkg.scripts === "object" && "ai:update" in pkg.scripts && (sync !== undefined || early)) {
      const locks = new Set<string>();
      for (const lock of packageManagerLocks) {
        const path = checkedPath(lock);
        if (!(await fileSystem.validateContained(path)).ok) throw Error("Unsafe lockfile: " + lock);
        if (await fileSystem.exists(path)) locks.add(lock);
      }
      resolveManager(pkg.packageManager, locks);
      for (const lock of locks) inputs.set(lock, "present");
    }
    await migrateLegacy(read, propose, early);
    if (sync !== undefined || early) {
      const engine = (deps as Record<string, unknown>)["auto-ai-setup"];
      if (typeof engine !== "string" || !/^(?:0\.1\.0|file:(?:.*[/\\])?auto-ai-setup-0\.1\.0\.tgz)$/.test(engine))
        throw Error("Install auto-ai-setup 0.1.0 from the private package first.");
      const scripts = pkg.scripts;
      if (early) {
        const names = ["agent-browser", "chrome-devtools-mcp", "ctx7", "supabase", "vercel"];
        if (!scripts || typeof scripts !== "object" || !("ai:update" in scripts) || names.some((name) => !Object.hasOwn(deps, name)))
          throw Error("Incomplete original pilot");
        pkg.aiTools = names;
        for (const [key, suffix] of Object.entries({ "ai:mcp:sync": "", "ai:mcp:check": " --check", "ai:mcp:t3": " --t3" })) {
          if (Object.hasOwn(scripts, key)) throw Error("Review custom script: " + key);
          (scripts as Record<string, unknown>)[key] = "node scripts/mcp-sync.mjs" + suffix;
        }
      }
      if (scripts && typeof scripts === "object" && "ai:update" in scripts) {
        const previous = "pnpm update --latest --save-exact agent-browser chrome-devtools-mcp ctx7 supabase vercel";
        if (scripts["ai:update"] === previous || (early && scripts["ai:update"] === "node scripts/ai.mjs update")) {
          scripts["ai:update"] = "node scripts/ai.mjs update";
          propose("package.json", packageText, JSON.stringify(pkg, null, 2) + "\n");
        } else if (scripts["ai:update"] !== "node scripts/ai.mjs update") throw Error("Review the custom ai:update script.");
      }
    }
  }
  if (methodOnly || options.has("--methodology")) {
    if (methodOnly && !explicit) {
      const stored = await read(profilePath);
      if (stored !== undefined) agents = [...(parseProjectSelection(stored).agents ?? [])];
    }
    await methodology(
      agents,
      async (path) => {
        const pending = fileContents.get("profile:" + path);
        return pending ? new TextDecoder().decode(pending) : read(path);
      },
      (path, before, after) => {
        const i = changes.findIndex((c) => c.destination === path);
        if (i >= 0) {
          const change = changes[i]!;
          changes[i] = { ...change, afterDigest: digest(after) };
          fileContents.set(change.id, new TextEncoder().encode(after));
        } else propose(path, before, after);
      },
    );
  }
  const files = changes.map(({ destination, action }) => ({ destination, action }));
  const fingerprint = digest(JSON.stringify({ root, agents, id, inputs: [...inputs], changes }));
  const preview = { agents, ...(methodOnly ? {} : { server: id, launcher }), files, fingerprint };
  if (!options.has("--apply")) return { ...preview, status: files.length ? "pending" : "current" };
  if (options.get("--apply") !== fingerprint) throw new Error("Preview changed. Review the plan again.");
  if (!files.length) return { ...preview, status: "current" };
  const built = await createChangePlanner().build({
    root,
    runId: randomUUID() as RunId,
    mode: "auto",
    stack: { items: [], resolvedConflicts: [], digest: fingerprint },
    components: [],
    fileChanges: changes,
    externalOperations: [],
    now: new Date().toISOString(),
  });
  if (!built.ok) throw new Error(built.error.message);
  const approved = createApprovedPlan(built.value, fingerprintApproval(built.value));
  if (!approved.ok) throw new Error(approved.error.message);
  const result = await new PersistentTransactionEngine({ fileSystem, fileContents }).apply(approved.value, new AbortController().signal);
  if (result.status !== "committed") throw new Error("Transaction " + command + " " + result.status + ". " + result.errors.join(" "));
  return { ...preview, status: "applied" };
}
