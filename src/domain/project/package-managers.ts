/** Consumer tooling only. The CLI build is independent of these choices. */
export interface PackageManagerAdapter {
  readonly id: string;
  readonly label: string;
  readonly locks: readonly string[];
  readonly install: readonly string[];
  readonly restore: readonly string[];
  readonly run: readonly string[];
  readonly addExact: readonly string[];
  readonly priority: number;
}
export const packageManagers = [
  {
    id: "pnpm",
    label: "pnpm",
    locks: ["pnpm-lock.yaml"],
    install: ["pnpm", "install"],
    restore: ["pnpm", "install", "--frozen-lockfile"],
    run: ["pnpm", "run"],
    addExact: ["pnpm", "add", "-D", "-E"],
    priority: 27,
  },
  {
    id: "npm",
    label: "npm",
    locks: ["package-lock.json", "npm-shrinkwrap.json"],
    install: ["npm", "install"],
    restore: ["npm", "ci"],
    run: ["npm", "run"],
    addExact: ["npm", "install", "--save-dev", "--save-exact"],
    priority: 26,
  },
  {
    id: "bun",
    label: "Bun",
    locks: ["bun.lock", "bun.lockb"],
    install: ["bun", "install"],
    restore: ["bun", "install", "--frozen-lockfile"],
    run: ["bun", "run"],
    addExact: ["bun", "add", "--dev", "--exact"],
    priority: 24,
  },
] as const satisfies readonly PackageManagerAdapter[];
export type PackageManagerId = (typeof packageManagers)[number]["id"];
export const packageManagerLocks: ReadonlySet<string> = new Set(packageManagers.flatMap((manager) => [...manager.locks]));

export function resolveManager(
  declaration: unknown,
  locks: ReadonlySet<string>,
  registry: readonly PackageManagerAdapter[] = packageManagers,
): PackageManagerAdapter {
  const declared = String(declaration ?? "").split("@")[0];
  const matches = registry.filter((m) => m.id === declared || m.locks.some((lock) => locks.has(lock)));
  const manager = matches[0];
  if (!manager || matches.length !== 1 || (declared && declared !== manager.id)) {
    const sources = [...(declared ? ["package.json (packageManager)"] : []), ...locks];
    throw Error("Gestor ausente, incompatible o ambiguo. Revisa la raíz y las señales de " + (sources.join(", ") || "package.json") + ".");
  }
  return manager;
}
