import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createBuiltinAgentComponents } from "../agent/builtin-components.js";
import { parseObject, selectedAgents } from "../agent/pilot-profile.js";

const namePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/u;
const validName = (name: string) => namePattern.test(name) && !reserved.test(name);

function validate(data: Record<string, unknown>) {
  if (
    data.version !== 1 ||
    typeof data.methodology !== "boolean" ||
    Object.keys(data).some((key) => !["version", "agents", "components", "exclude", "methodology"].includes(key))
  )
    throw Error("Invalid profile format.");
  const agents = data.agents === "auto" ? "auto" : selectedAgents(data.agents);
  const ids = new Set<string>(createBuiltinAgentComponents().map((c) => c.id));
  const components = data.components;
  const exclude = data.exclude === undefined ? [] : data.exclude;
  if (!Array.isArray(exclude) || exclude.some((id) => typeof id !== "string" || !ids.has(id)) || (exclude.length && components !== "auto"))
    throw Error("Use --exclude with known components and without --components.");
  if (
    components !== "auto" &&
    (!Array.isArray(components) || !components.length || components.some((id) => typeof id !== "string" || !ids.has(id)))
  )
    throw Error("Component not found. See profile catalog.");
  return {
    version: 1,
    agents,
    exclude: [...new Set<string>(exclude)],
    components: components === "auto" ? "auto" : [...new Set<string>(components)],
    methodology: data.methodology,
  };
}

function optionsFor(action: string, args: readonly string[]) {
  const allowed =
    action === "save"
      ? ["--agents", "--components", "--exclude", "--methodology"]
      : action === "apply"
        ? ["--path", "--apply", "--methodology", "--json"]
        : [];
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (!allowed.includes(key) || options.has(key)) throw Error("Invalid or duplicate profile option.");
    const value = ["--json", "--methodology"].includes(key) ? "true" : args[++i];
    if (!value?.trim() || value.startsWith("-")) throw Error("Missing value for " + key);
    options.set(key, value);
  }
  return options;
}

type ProfileResult = { output: unknown } | { invocation: readonly string[]; exclude?: readonly string[] };

/** Store selections only. Never persist a target path, a previous approval, or generated file contents. */
export async function profileCommand(
  args: readonly string[],
  directory = process.env.AUTO_AI_SETUP_PROFILES || join(homedir(), ".auto-ai-setup", "profiles"),
): Promise<ProfileResult> {
  const [action, name, ...rest] = args;
  if (action === "catalog" && args.length === 1)
    return { output: createBuiltinAgentComponents().map(({ id, type, name }) => ({ id, type, name })) };
  if (action === "list" && args.length === 1) {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw Error("Could not list profiles.");
    });
    return {
      output: entries
        .filter((e) => e.isFile() && e.name.endsWith(".json"))
        .map((e) => e.name.slice(0, -5))
        .filter(validName)
        .sort(),
    };
  }
  if (!action || !["save", "show", "apply"].includes(action) || !name || !validName(name))
    throw Error("Use profile save|show|apply <name> with lowercase letters, numbers, hyphens or underscores.");
  const options = optionsFor(action, rest);
  const path = join(directory, name + ".json");
  if (action === "save") {
    const selection = (key: string) =>
      options
        .get(key)
        ?.split(",")
        .map((s) => s.trim()) ?? "auto";
    const profile = validate({
      version: 1,
      agents: selection("--agents"),
      components: selection("--components"),
      exclude: options.has("--exclude") ? selection("--exclude") : [],
      methodology: options.has("--methodology"),
    });
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(path, JSON.stringify(profile, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw Error("Profile already exists. Choose another name.");
      throw Error("Could not save profile.");
    }
    return { output: { name, ...profile } };
  }
  const file = await lstat(path).catch(() => undefined);
  if (!file?.isFile() || file.size > 65536) throw Error("Missing or invalid profile.");
  const profile = validate(parseObject(await readFile(path, "utf8")));
  if (action === "show") return { output: { name, ...profile } };
  const target = options.get("--path") ?? ".";
  const agents = typeof profile.agents === "string" ? [] : ["--agents", profile.agents.join(",")];
  const approval = options.has("--apply") ? ["--apply", options.get("--apply")!] : [];
  if (options.has("--methodology")) {
    if (!profile.methodology) throw Error("This profile does not include methodology.");
    return { invocation: ["methodology", "--path", target, ...agents, ...approval] };
  }
  const components = typeof profile.components === "string" ? [] : ["--components", profile.components.join(",")];
  return {
    invocation: [
      "--path",
      target,
      "--mode",
      "auto",
      "--json",
      ...agents,
      ...components,
      ...(profile.methodology ? ["--methodology"] : []),
      ...approval,
    ],
    ...(profile.exclude.length ? { exclude: profile.exclude } : {}),
  };
}
