import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { spawnSync } from "node:child_process";
import { packageManagers } from "../../domain/project/package-managers.js";
import { parseObject } from "../agent/pilot-profile.js";

const allowed = ["agent-browser", "chrome-devtools-mcp", "ctx7", "supabase", "vercel"];
const exact = /^\d+\.\d+\.\d+$/;
export function pilotTools(path: string, action: string, updates: readonly string[] = []) {
  const root = realpathSync(path);
  const read = (file: string) => {
    const full = join(root, file);
    if (!existsSync(full)) return undefined;
    const rel = relative(root, realpathSync(full));
    if (isAbsolute(rel) || rel.startsWith("..")) throw Error("Recurso externo al proyecto: " + file);
    return readFileSync(full, "utf8");
  };
  const pkg = parseObject(read("package.json") ?? "{}");
  const names: unknown = pkg.aiTools;
  const deps = pkg.devDependencies;
  if (!Array.isArray(names) || !names.length || new Set(names).size !== names.length || !deps || typeof deps !== "object")
    throw Error("Revisa aiTools y devDependencies.");
  const declared = String(pkg.packageManager ?? "").split("@")[0];
  const managers = packageManagers.filter((m) => m.id === declared || m.locks.some((lock) => existsSync(join(root, lock))));
  const manager = managers[0];
  if (!manager || managers.length > 1 || (declared && declared !== manager.id))
    throw Error("Gestor ausente, incompatible o ambiguo. Indica packageManager o conserva un único lockfile.");
  const tools = names.map((name: unknown) => {
    if (typeof name !== "string" || !allowed.includes(name)) throw Error("Herramienta no admitida.");
    const version = (deps as Record<string, unknown>)[name];
    if (typeof version !== "string" || !exact.test(version)) throw Error("Fija una versión exacta de " + name);
    const local = parseObject(read("node_modules/" + name + "/package.json") ?? "{}");
    return { name, version, status: local.name === name && local.version === version ? "ok" : local.version ? "distinta" : "ausente" };
  });
  if (action === "update") {
    const proposed = new Map<string, string>();
    for (const arg of updates) {
      const parts = arg.split("@"),
        [name, version] = parts;
      if (parts.length !== 2 || !name || !version || !exact.test(version) || !names.includes(name) || proposed.has(name))
        throw Error("Usa nombre@versión exacta de aiTools.");
      if (name === "chrome-devtools-mcp" && version !== "1.17.0") throw Error("Revisa primero la compatibilidad del lanzador Chrome.");
      proposed.set(name, version);
    }
    const major = tools
      .filter((t) => proposed.has(t.name) && proposed.get(t.name)?.split(".")[0] !== t.version.split(".")[0])
      .map((t) => t.name);
    return { manager: manager.id, tools, major, command: updates.length ? [...manager.addExact, ...updates] : [], status: "revisión" };
  }
  if (action === "skills") {
    const skills = ["agent-browser", "find-docs"].map((name) => {
      const browser = name === "agent-browser";
      const source = browser ? "node_modules/agent-browser/skills/agent-browser/SKILL.md" : ".local/revision/find-docs/SKILL.md";
      const candidate = read(source),
        current = read(".agents/skills/" + name + "/SKILL.md");
      const sha = (s: string | undefined) =>
        s === undefined ? null : createHash("sha256").update(s.replaceAll("\r\n", "\n")).digest("hex");
      const valid = (s: string) =>
        s.startsWith("---") &&
        s
          .split(/^---\s*$/m)[1]
          ?.split(/\r?\n/)
          .includes("name: " + name);
      return {
        name,
        source,
        origin: browser ? "agent-browser" : "upstash/context7 (verificar procedencia)",
        revision: browser ? parseObject(read("node_modules/agent-browser/package.json") ?? "{}").version : sha(candidate),
        active: sha(current),
        candidate: sha(candidate),
        status:
          (current !== undefined && !valid(current)) || (candidate !== undefined && !valid(candidate))
            ? "conflicto"
            : !candidate
              ? "sin candidata"
              : sha(current) === sha(candidate)
                ? "igual"
                : "pendiente",
      };
    });
    return { skills };
  }
  if (action !== "check" && action !== "setup") throw Error("Acción de herramientas desconocida.");
  const gh = spawnSync("gh", ["--version"], { cwd: root, windowsHide: true, timeout: 5000, stdio: "ignore" });
  return {
    manager: manager.id,
    tools,
    gh: gh.status === 0 ? "ok" : gh.error && "code" in gh.error && gh.error.code === "ENOENT" ? "ausente" : "fallo",
    auth: "sin comprobar",
    restore: manager.restore,
    status: tools.every((t) => t.status === "ok") && gh.status === 0 ? "ok" : "pending",
  };
}
