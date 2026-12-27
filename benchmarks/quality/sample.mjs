import { analyze, build } from "./engine.mjs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import assert from "node:assert/strict";
const root = process.argv[2];
const a = await analyze(root);
assert.equal(a.status, "ok");
assert.deepEqual(a.items.map((i) => i.id).sort(), ["framework.react", "javascript", "typescript"]);
const start = performance.now();
const result = spawnSync(
  process.execPath,
  [
    "--import",
    pathToFileURL(resolve("benchmarks/quality/rss.mjs")).href,
    join(build, "cli/bin.js"),
    "--mode",
    "auto",
    "--json",
    "--agents",
    "codex",
    "--path",
    root,
  ],
  { encoding: "utf8", timeout: 60000, maxBuffer: 16000000 },
);
const previewMs = performance.now() - start;
assert.equal(result.status, 0);
assert.equal(JSON.parse(result.stdout).status, "preview");
const previewRss = Number(/BENCH_RSS=(\d+)/.exec(result.stderr)?.[1]) * 1024;
assert(previewRss > 0);
process.stdout.write(JSON.stringify({ ...a.metrics, stackRss: process.resourceUsage().maxRSS * 1024, previewMs, previewRss }));
