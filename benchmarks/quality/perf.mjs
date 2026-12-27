import { temporary } from "./engine.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { spawnSync, execFileSync } from "node:child_process";
import { cpus, release, totalmem } from "node:os";
import { dirname } from "node:path";
import assert from "node:assert/strict";
import process from "node:process";
const [output = ".benchmark/perf.json", reference] = process.argv.slice(2);
const runs = process.env.BENCH_FULL === "1" ? 10 : 3;
const count = runs === 10 ? 500 : 25;
const report = {
  schema: 1,
  commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  baseCommit: process.env.BASE_SHA,
  cache: "warm",
  node: process.version,
  platform: process.platform,
  os: release(),
  cpu: cpus()[0].model,
  memory: totalmem(),
  count,
  runs,
  profiles: {},
};
for (const profile of ["manifests", "excluded"]) {
  const files = { "package.json": '{"dependencies":{"react":"1","typescript":"5"}}' };
  for (let i = 1; i <= count; i++)
    files[profile === "manifests" ? "app" + i + "/package.json" : "node_modules/app" + i + "/package.json"] =
      profile === "manifests" ? files["package.json"] : "{}".padEnd(32768);
  await temporary(files, (root) => {
    const builds = reference ? { base: reference, candidate: "dist" } : { candidate: "dist" };
    const measurements = {};
    const expected = profile === "manifests" ? count + 1 : 1;
    for (let i = 0; i <= runs; i++) {
      const order = Object.entries(builds);
      if (i % 2) order.reverse();
      for (const [key, dist] of order) {
        const child = spawnSync(process.execPath, ["benchmarks/quality/sample.mjs", root], {
          encoding: "utf8",
          timeout: 90000,
          env: { ...process.env, BENCH_DIST: dist, HOME: root, USERPROFILE: root },
        });
        assert.equal(child.status, 0, child.stderr);
        const sample = JSON.parse(child.stdout);
        assert.equal(sample.files, expected);
        assert.equal(sample.reads, expected);
        assert.equal(sample.bytes, expected * files["package.json"].length);
        assert.equal(sample.inventoryBytes, sample.bytes);
        if (i) (measurements[key] ??= []).push(sample);
      }
    }
    const summary = {};
    for (const [key, samples] of Object.entries(measurements)) {
      summary[key] = {};
      for (const metric of ["validationMs", "analysisMs", "totalMs", "previewMs", "stackRss", "previewRss"]) {
        const sorted = samples.map((s) => s[metric]).sort((a, b) => a - b);
        summary[key][metric] = { p50: sorted[Math.ceil(runs * 0.5) - 1], p90: sorted[Math.ceil(runs * 0.9) - 1], max: sorted.at(-1) };
      }
    }
    const changes = {};
    if (reference)
      for (const metric of Object.keys(summary.base)) {
        const base = summary.base[metric].p50;
        changes[metric] = base ? (summary.candidate[metric].p50 / base - 1) * 100 : null;
      }
    report.profiles[profile] = { measurements, summary, medianChangePercent: changes };
    process.stdout.write(profile + " " + JSON.stringify(reference ? changes : summary) + "\n");
  });
}
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2) + "\n");
