import { readFile, writeFile, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import process from "node:process";
import assert from "node:assert/strict";
import cases from "./cases.mjs";
import { temporary, analyze, replay, cli, build } from "./engine.mjs";
import { checkPlans } from "./plans.mjs";
import { evaluate, summary, compareReports } from "./score.mjs";
const hash = (data) => createHash("sha256").update(data).digest("hex");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const [output = ".benchmark/quality.json", basePath] = process.argv.slice(2);
const extra = process.env.BENCH_CASES ? JSON.parse((await readFile(process.env.BENCH_CASES, "utf8")).replace(/^\uFEFF/, "")) : [];
assert.equal(cases.length, 30);
const corpus = [...cases, ...extra];
assert.equal(new Set(corpus.map((c) => c.id)).size, corpus.length);
const rows = [];
const plans = await checkPlans();
for (const c of corpus) {
  if (c.family === "plan") {
    const agents = plans.filter((p) => p.checks.includes(c.id)).map((p) => p.agent);
    assert.equal(agents.length, 4, c.id);
    rows.push({ ...evaluate(c, { status: "ok", cli: [], items: [], unexplained: [], conflicts: [] }, []), agents });
    continue;
  }
  const files = c.oversize ? { "package.json": "{}".padEnd(2000001) } : c.files;
  await temporary(files, async (root) => {
    const a = await analyze(root, c.fault);
    const row = evaluate(c, a, replay(c));
    if (["react", "broken", "supabase", "github", "deps", "codex"].includes(c.id)) {
      const doc = cli(root, ["--mode", "auto", "--agents", "codex", "--json"]);
      assert.equal(doc.status, c.id === "broken" ? "invalid-input" : "preview", c.id);
      if (c.id === "broken") assert(!doc.requiresApproval && !doc.fingerprint);
    }
    rows.push(row);
  });
}
const report = {
  schema: 1,
  seed: 42,
  corpus: hash(JSON.stringify(corpus)),
  catalog: hash(await readFile(join(build, "domain/catalog/recommendations.js"))),
  commit: process.env.BENCH_COMMIT ?? git("rev-parse", "HEAD"),
  dirty: Boolean(git("status", "--porcelain")),
  node: process.version,
  platform: process.platform + "-" + process.arch,
  rows,
  plans,
  summary: summary(rows),
};
const baseline = basePath ? JSON.parse(await readFile(basePath, "utf8")) : report;
report.diff = compareReports(baseline, report);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2) + "\n");
const { passed, total } = report.summary;
const message =
  [
    "## Engine quality " + passed + "/" + total,
    "",
    ...Object.entries(report.diff).flatMap(([key, issues]) => ["### " + key + " (" + issues.length + ")", ...issues.map((i) => "- " + i)]),
  ].join("\n") + "\n";
process.stdout.write(message);
if (process.env.GITHUB_STEP_SUMMARY) await writeFile(process.env.GITHUB_STEP_SUMMARY, message, { flag: "a" });
if (report.diff.regressions.length || (process.env.BENCH_STRICT && passed < total)) process.exitCode = 1;
