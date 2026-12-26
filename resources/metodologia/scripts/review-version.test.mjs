import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reviewVersion } from "./review-version.mjs";

test("la huella distingue cambios locales, archivos nuevos e ignorados", (t) => {
  const root = mkdtempSync(join(tmpdir(), "review-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  const write = (name, value) => writeFileSync(join(root, name), value);
  write(".gitignore", "privado\n");
  write("base", "uno");
  git("add", ".gitignore", "base");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "base");
  const initial = reviewVersion(root);
  write("privado", "local");
  assert.deepEqual(reviewVersion(root), initial);
  write("nuevo", "dos");
  const next = reviewVersion(root);
  assert.notEqual(next.fingerprint, initial.fingerprint);
  write("base", "tres");
  assert.notEqual(reviewVersion(root).fingerprint, next.fingerprint);
});
