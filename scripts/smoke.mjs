import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// A single command string with no args array keeps shell execution portable on
// Windows (.cmd shims) without triggering DEP0190 (passing args with shell:true).
const quote = (value) => `"${String(value).replace(/"/g, '\\"')}"`;
const runShell = (commandLine, cwd) => {
  const result = spawnSync(commandLine, { cwd, encoding: "utf8", stdio: "inherit", shell: true });
  if (result.error !== undefined) throw result.error;
  return result.status ?? 1;
};

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const temporaryRoot = await mkdtemp(join(tmpdir(), "auto-ai-setup-smoke-"));
const packDestination = join(temporaryRoot, "pack");
const installDestination = join(temporaryRoot, "sandbox");
await mkdir(packDestination, { recursive: true });
await mkdir(installDestination, { recursive: true });
await writeFile(
  join(installDestination, "package.json"),
  '{"name":"auto-ai-setup-smoke-sandbox","private":true,"packageManager":"pnpm@11.15.1"}\n',
);

try {
  const packStatus = runShell(`pnpm pack --pack-destination ${quote(packDestination)}`, repositoryRoot);
  if (packStatus !== 0) throw new Error(`pnpm pack failed with exit code ${packStatus}`);

  const tarball = (await readdir(packDestination)).find((entry) => entry.endsWith(".tgz"));
  if (tarball === undefined) throw new Error("pnpm pack did not create a tarball");

  const installStatus = runShell(
    `pnpm install --ignore-scripts --prefer-offline ${quote(join(packDestination, tarball))}`,
    installDestination,
  );
  if (installStatus !== 0) throw new Error(`sandbox installation failed with exit code ${installStatus}`);

  const installedPackage = JSON.parse(await readFile(join(installDestination, "node_modules", "auto-ai-setup", "package.json"), "utf8"));
  if (installedPackage.type !== "module" || installedPackage.bin?.["auto-ai-setup"] !== "dist/cli/bin.js") {
    throw new Error("packed package is not an ESM package with the expected CLI bin");
  }

  assert.equal(installedPackage.private, true);
  const installedRoot = join(installDestination, "node_modules", "auto-ai-setup");
  const archive = spawnSync("tar", ["-tf", join(packDestination, tarball)], { encoding: "utf8" });
  assert.equal(archive.status, 0, archive.stderr);
  for (const item of archive.stdout.trim().split(/\r?\n/)) {
    assert.ok(item.startsWith("package/") && !item.includes(".."));
    const relative = item.slice("package/".length);
    const file = join(installedRoot, relative);
    assert.match(
      relative,
      /^(?:dist\/.*\.(?:js|ts|map)|dist\/(?:domain\/catalog\/(?:cli-rules|trust)|infrastructure\/agent\/components)\.json|resources\/metodologia\/.*\.(?:md|mjs)|package\.json|LICENSE|README\.md|PROCEDENCIA\.md)$/,
    );
    const text = await readFile(file, "utf8");
    assert.doesNotMatch(
      text,
      /[a-z]:[\\/]+Users[\\/]+[^\\/\s]+[\\/]+\.t3|-----BEGIN (?:RSA |OPENSSH )?PRIVATE KEY-----|ghp_[a-zA-Z0-9]{36}|npm_[a-zA-Z0-9]{36}/i,
      relative,
    );
  }
  const cli = join(installedRoot, installedPackage.bin["auto-ai-setup"]);
  const target = join(temporaryRoot, "proyecto externo");
  await mkdir(target);
  const run = (args, status = 0) => {
    const result = spawnSync(process.execPath, args, {
      cwd: installDestination,
      encoding: "utf8",
      env: { ...process.env, AUTO_AI_SETUP_PROFILES: join(temporaryRoot, "profiles") },
    });
    assert.equal(result.status, status, result.stderr);
    return result.stdout;
  };
  const profileTarget = join(temporaryRoot, "profile project");
  await mkdir(profileTarget);
  run([cli, "profile", "save", "base", "--agents", "codex", "--components", "rule.agents-md-base", "--methodology"]);
  assert.deepEqual(JSON.parse(run([cli, "profile", "list"])), ["base"]);
  const profileArgs = [cli, "profile", "apply", "base", "--path", profileTarget];
  const rules = join(profileTarget, "AGENTS.md");
  const initial = "# Local instructions\n";
  await writeFile(rules, initial);
  const plan = JSON.parse(run(profileArgs));
  assert.equal(plan.status, "preview");
  assert.match(plan.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(await readdir(profileTarget), ["AGENTS.md"]);
  run([...profileArgs, "--apply", plan.fingerprint]);
  assert.match(await readFile(rules, "utf8"), /metodologia:begin/);
  const method = JSON.parse(run([...profileArgs, "--methodology"]));
  assert.deepEqual(method.files, []);
  const combined = await readFile(rules, "utf8");
  assert.match(combined, /metodologia:begin/);
  const history = JSON.parse(run([cli, "history", "--path", profileTarget]));
  assert.equal(history.transactions.length, 1);
  const undo = [cli, "undo", "--last", "--path", profileTarget];
  const reversal = JSON.parse(run(undo));
  assert.equal(reversal.status, "preview");
  assert.equal(await readFile(rules, "utf8"), combined);
  assert.equal(JSON.parse(run([...undo, "--apply", reversal.fingerprint])).status, "undone");
  assert.equal(await readFile(rules, "utf8"), initial);
  run([cli, "profile", "save", "excluded", "--exclude", "rule.agents-md-base"]);
  const excluded = JSON.parse(run([cli, "profile", "apply", "excluded", "--path", profileTarget]));
  assert.ok(!excluded.components.includes("rule.agents-md-base"));
  assert.ok(excluded.components.includes("rule.project-safety"));
  assert.equal(await readFile(rules, "utf8"), initial);
  assert.match(combined, /Cómo trabajar en este proyecto/);
  const doctorTarget = join(temporaryRoot, "doctor");
  await mkdir(join(doctorTarget, ".codex"), { recursive: true });
  await writeFile(join(doctorTarget, ".codex", "config.toml"), '[mcp_servers.sample]\nurl = "https://example.invalid/mcp"\n');
  const doctorReport = JSON.parse(run([cli, "doctor", "--path", doctorTarget, "--json"]));
  assert.deepEqual(doctorReport.mcp, [{ path: ".codex/config.toml", servers: 1 }]);
  const opts = [cli, "methodology", "--path", target, "--agents", "codex,opencode"];
  const preview = JSON.parse(run(opts));
  assert.deepEqual(await readdir(target), []);
  run([...opts, "--apply", preview.fingerprint]);
  assert.deepEqual(JSON.parse(run(opts)).files, []);
  const verify = join(target, ".ai/metodologia/verificar.mjs");
  const catalog = join(target, "feature_list.json");
  const task = { id: 1, name: "breve", status: "done", sdd: false };
  await writeFile(catalog, JSON.stringify({ features: [task] }));
  run([verify]);
  await writeFile(catalog, JSON.stringify({ features: [{ ...task, sdd: true }] }));
  run([verify], 1);
  assert.equal((await readFile(join(target, "AGENTS.md"), "utf8")).match(/metodologia:begin/g)?.length, 1);
  // Simular una interrupción después de escribir dos destinos sin cerrar el diario.
  const recovery = join(installDestination, "recovery.mjs");
  await writeFile(
    recovery,
    `import {PersistentTransactionEngine,NodeTransactionalFileSystem} from "auto-ai-setup";
import {mkdir,writeFile,readFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {join} from "node:path";
import assert from "node:assert/strict";
const root=process.argv[2],runId="test-recovery",base=".auto-ai-setup/transactions/"+runId;
const sha=text=>createHash("sha256").update(text).digest("hex");
await mkdir(join(root,base,"backups"),{recursive:true});
const backupPath=base+"/backups/000000.bak";
await writeFile(join(root,backupPath),"anterior");
await writeFile(join(root,"uno.md"),"aplicado");
await writeFile(join(root,"dos.md"),"posterior");
const engine=new PersistentTransactionEngine({fileSystem:new NodeTransactionalFileSystem(root)});
const journal={root,runId,phase:"committing",schemaVersion:1,planHash:sha("prueba"),manualReviewPaths:[],entries:["uno.md","dos.md"].map((destination,i)=>({destination,operationId:destination,status:"committed",prior:i?{existed:false}:{existed:true,backupPath,digest:sha("anterior")},desiredDigest:sha("aplicado")}))};
await writeFile(join(root,base,"journal.json"),JSON.stringify(journal));
const report=await engine.recover(journal);
assert.deepEqual(report.manualReviewPaths,["dos.md"]);
assert.equal(await readFile(join(root,"uno.md"),"utf8"),"anterior");
assert.equal(await readFile(join(root,"dos.md"),"utf8"),"posterior");
await writeFile(join(root,"dos.md"),"aplicado");
assert.equal((await engine.recover(journal)).status,"restored");
`,
  );
  run([recovery, target]);
  const binSource = await readFile(
    join(installDestination, "node_modules", "auto-ai-setup", installedPackage.bin["auto-ai-setup"]),
    "utf8",
  );
  if (!binSource.startsWith("#!/usr/bin/env node")) throw new Error("CLI bin does not have a portable shebang");

  // Execute the published bin exactly as consumers do, through npx against the
  // already-installed package (no network fetch thanks to --no-install).
  const pnpmStatus = runShell("pnpm exec auto-ai-setup --unknown", installDestination);
  assert.equal(pnpmStatus, 2);
  const npmProject = join(temporaryRoot, "npm");
  await mkdir(npmProject);
  await writeFile(join(npmProject, "package.json"), '{"private":true}\n');
  assert.equal(
    runShell("npm install --prefer-offline --ignore-scripts --no-audit --no-fund " + quote(join(packDestination, tarball)), npmProject),
    0,
  );
  const cliStatus = runShell("npx --no-install auto-ai-setup --unknown", npmProject);
  if (cliStatus !== 2) throw new Error(`CLI smoke validation expected exit code 2, received ${cliStatus}`);

  process.stdout.write("Smoke validation passed: packed ESM bin, shebang, sandbox install, and npx --no-install exit-code mapping.\n");
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
