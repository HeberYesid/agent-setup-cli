import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { temporary, cli } from "./engine.mjs";
async function snapshot(root) {
  const files = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    assert(entry.isFile());
    const path = join(entry.parentPath, entry.name);
    files[path.slice(root.length)] = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  }
  return files;
}
export async function checkPlans() {
  const results = [];
  for (const [agent, path] of Object.entries({
    codex: "AGENTS.md",
    kiro: ".kiro/steering/auto-ai-setup.md",
    "claude-code": "CLAUDE.md",
    opencode: "AGENTS.md",
  })) {
    await temporary({ "notes.txt": "preserve" }, async (root) => {
      const args = ["sync", "--agents", agent, "--components", "rule.project-safety"];
      const run = (fingerprint, inject) => cli(root, fingerprint ? [...args, "--apply", fingerprint] : args, inject);
      const before = await snapshot(root);
      const first = run(),
        again = run();
      assert.equal(first.status, "preview");
      assert(first.fingerprint);
      assert.deepEqual(first.agents, [agent]);
      assert.equal(first.fingerprint, again.fingerprint);
      assert.deepEqual(first.changes, again.changes);
      assert.deepEqual(await snapshot(root), before);
      assert.deepEqual(
        first.changes.map((c) => [c.destination, c.action, c.conflict]).sort(),
        [
          [".ai/project.json", "create", "none"],
          [path, "create", "none"],
        ].sort(),
      );
      if (agent === "codex") {
        const failed = run(first.fingerprint, true);
        assert.notEqual(failed.exitCode, 0);
        assert.equal(await readFile(join(root, "notes.txt"), "utf8"), "preserve");
        const after = await snapshot(root);
        for (const name of Object.keys(after)) assert(!name.endsWith("AGENTS.md") && !name.endsWith("project.json"));
      }
      assert.equal(run(first.fingerprint).status, "success");
      const content = await readFile(join(root, path), "utf8");
      assert.match(content, /Preserva el contenido/);
      const synced = run();
      assert.equal(synced.pending, false);
      assert.equal(synced.requiresApproval, false);
      await writeFile(join(root, path), content.replace("Preserva", "Manual"));
      assert.equal(await readFile(join(root, "notes.txt"), "utf8"), "preserve");
      const manual = run();
      assert(manual.changes.some((c) => c.destination === path && c.conflict !== "none"));
      const edited = await snapshot(root);
      assert.equal(run(first.fingerprint).status, "invalid-input");
      assert.deepEqual(await snapshot(root), edited);
      assert(manual.fingerprint);
      run(manual.fingerprint);
      assert.equal(await readFile(join(root, path), "utf8"), content.replace("Preserva", "Manual"));
      const preserved = await snapshot(root);
      const denied = cli(root, ["sync", "--agents", agent, "--components", "mcp.stripe"]);
      assert(denied.warnings.some((w) => w.includes("Skipped incompatible component")));
      assert(!denied.changes.some((c) => c.destination !== ".ai/project.json" && c.components.includes("mcp.stripe")));
      assert.deepEqual(await snapshot(root), preserved);
      results.push({ agent, path, checks: ["new", "synced", "manual", "incompatible", ...(agent === "codex" ? ["rollback"] : [])] });
    });
  }
  return results;
}
