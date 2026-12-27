#!/usr/bin/env node
import { Buffer } from "node:buffer";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
  ProjectEvidenceStackAnalyzer,
  createBuiltinAgentComponents,
  createComponentSelectionView,
  createDefaultDetectorRegistry,
  recommendClis,
  resolveStackConflicts,
} from "../dist/index.js";
import { recommendationCases } from "./recommendation-cases.mjs";

const root = "/synthetic-project";
const policy = { maxFileBytes: 1_000_000 };

async function recommendForFiles({ files, id }) {
  const sources = new Map(Object.entries(files).map(([path, content]) => [path, Buffer.from(content)]));
  const project = {
    async *inventory() {
      for (const [path, source] of sources) yield { path, bytes: source.byteLength };
    },
    async readRecognized(path) {
      return { ok: true, value: sources.get(path) };
    },
  };
  const analyzer = new ProjectEvidenceStackAnalyzer(project, createDefaultDetectorRegistry());
  const analysis = await analyzer.analyze(root, policy);
  if (!analysis.ok) throw new Error(`${id}: ${analysis.error.message} (${analysis.error.path}): ${analysis.error.cause}`);
  const resolved = resolveStackConflicts(analysis.value, []);
  if (!resolved.ok) throw new Error(`${id}: ${resolved.error.message}`);
  const stack = resolved.value;
  const cliRecommendations = recommendClis(stack);
  const { components } = createComponentSelectionView(createBuiltinAgentComponents(), { stack, cliRecommendations });
  return {
    clis: cliRecommendations.map(({ cli }) => cli),
    components: components.map(({ definition }) => definition.id),
  };
}

function compare(expectedIds, actualIds) {
  const expected = new Set(expectedIds);
  const actual = new Set(actualIds);
  const falsePositives = [...actual].filter((id) => !expected.has(id)).sort();
  const falseNegatives = [...expected].filter((id) => !actual.has(id)).sort();
  const seen = new Set();
  const repeated = new Set();
  for (const id of actualIds) {
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  const duplicates = [...repeated].sort();
  return {
    expected: [...expected].sort(),
    actual: actualIds,
    truePositives: expected.size - falseNegatives.length,
    falsePositives,
    falseNegatives,
    duplicates,
  };
}

function summarize(cases, kind) {
  const counts = { truePositives: 0, falsePositives: 0, falseNegatives: 0, duplicates: 0 };
  for (const result of cases) {
    counts.truePositives += result[kind].truePositives;
    counts.falsePositives += result[kind].falsePositives.length;
    counts.falseNegatives += result[kind].falseNegatives.length;
    counts.duplicates += result[kind].duplicates.length;
  }
  const predictions = counts.truePositives + counts.falsePositives;
  const expected = counts.truePositives + counts.falseNegatives;
  return {
    ...counts,
    precision: predictions === 0 ? null : counts.truePositives / predictions,
    coverage: expected === 0 ? null : counts.truePositives / expected,
  };
}

export async function runRecommendationBenchmark(fixtures = recommendationCases) {
  const cases = [];
  for (const fixture of fixtures) {
    const actual = await recommendForFiles(fixture);
    const clis = compare(fixture.expectedClis, actual.clis);
    const components = compare(fixture.expectedComponents, actual.components);
    const passed = [clis, components].every(
      (result) => result.falsePositives.length === 0 && result.falseNegatives.length === 0 && result.duplicates.length === 0,
    );
    cases.push({ id: fixture.id, passed, clis, components });
  }
  return {
    schemaVersion: 1,
    clis: summarize(cases, "clis"),
    components: summarize(cases, "components"),
    regressions: cases.filter(({ passed }) => !passed).map(({ id }) => id),
    cases,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--gate")) {
    process.stderr.write("Usage: node benchmarks/run-recommendation-benchmark.mjs [--gate]\n");
    process.exitCode = 2;
  } else {
    const report = await runRecommendationBenchmark();
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    if (args.includes("--gate") && report.regressions.length > 0) process.exitCode = 1;
  }
}
