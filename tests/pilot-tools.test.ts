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
    expect(pilotTools(root, "skills").skills?.[1]).toMatchObject({ active: null, status: "pendiente" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
