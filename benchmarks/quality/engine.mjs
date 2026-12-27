import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { spawnSync } from "node:child_process";
export const build = resolve(process.env.BENCH_DIST ?? "dist");
const load = (path) => import(pathToFileURL(join(build, path)).href);
const { NodeProjectGateway } = await load("infrastructure/fs/project-gateway.js");
const { ProjectEvidenceStackAnalyzer, defaultPolicy } = await load("application/session/orchestrator.js");
const { createDefaultDetectorRegistry } = await load("domain/project/detectors.js");
const { recommendClis } = await load("domain/catalog/recommendations.js");
export async function temporary(files, fn) {
  const root = await mkdtemp(join(tmpdir(), "engine-bench-"));
  try {
    for (const [path, data] of Object.entries(files)) {
      const file = join(root, path);
      if (!resolve(file).startsWith(root + (process.platform === "win32" ? "\\" : "/"))) throw Error("Invalid fixture path");
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data);
    }
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
export function cli(root, args, inject = false) {
  const result = spawnSync(
    process.execPath,
    [
      ...(inject ? ["--import", pathToFileURL(resolve("benchmarks/quality/fault.mjs")).href] : []),
      join(build, "cli/bin.js"),
      ...args,
      "--path",
      root,
    ],
    {
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 8000000,
      env: { ...process.env, HOME: root, USERPROFILE: root, CI: "true", BENCH_ROOT: root },
    },
  );
  if (result.error || result.signal || !result.stdout)
    throw Error("CLI did not return JSON: " + (result.error ?? result.signal ?? result.status));
  if (inject && !result.stderr.includes("BENCH_FAULT")) throw Error("fault not reached");
  const doc = JSON.parse(result.stdout);
  if (doc.exitCode !== result.status) throw Error("CLI exit mismatch");
  return doc;
}
export async function analyze(root, fault = false) {
  const gateway = new NodeProjectGateway(undefined, { reuseValidationInventory: true });
  let reads = 0,
    bytes = 0;
  const read = gateway.readRecognized.bind(gateway);
  gateway.readRecognized = async (...args) => {
    reads++;
    if (fault) return { ok: false, error: { message: "simulated" } };
    const data = await read(...args);
    if (data.ok) bytes += data.value.byteLength;
    return data;
  };
  const start = performance.now();
  const validated = await gateway.validateDirectory(root, { readOnly: false });
  if (!validated.ok) throw Error(validated.error.message);
  const validatedAt = performance.now();
  const result = await new ProjectEvidenceStackAnalyzer(gateway, createDefaultDetectorRegistry()).analyze(
    validated.value.root,
    defaultPolicy ?? { maxFiles: 10000, maxBytes: 500000000, maxFileBytes: 2000000, concurrency: 8, excludedDirectories: [] },
  );
  const end = performance.now();
  const items = result.ok ? result.value.items : [];
  const recommendations = recommendClis({ items, resolvedConflicts: [] });
  return {
    status: result.ok ? "ok" : result.error.code,
    items,
    conflicts: result.ok ? result.value.conflicts.map((c) => c.category) : [],
    cli: recommendations.map((r) => r.cli),
    unexplained: recommendations.filter((r) => !r.explanation || !r.evidenceRefs.length).map((r) => r.cli),
    metrics: {
      validationMs: validatedAt - start,
      analysisMs: end - validatedAt,
      totalMs: end - start,
      reads,
      bytes,
      files: result.value?.analyzedFileCount,
      inventoryBytes: result.value?.analyzedBytes,
    },
  };
}
export function replay(c) {
  return recommendClis({
    items: c.expected.map((id) => ({
      id,
      displayName: id,
      category: c.evidence[id][1].split(".")[0],
      confidence: "explicit",
      evidence: [{ path: c.evidence[id][0], detectorId: c.evidence[id][1], location: "1:1", recognizedValue: id }],
    })),
    resolvedConflicts: [],
  }).map((r) => r.cli);
}
