import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordFeedback, summarizeFeedback } from "../benchmarks/recommendation-feedback.mjs";
import { runRecommendationBenchmark } from "../benchmarks/run-recommendation-benchmark.mjs";

test("the production recommendation engine meets the labelled benchmark", async () => {
  const report = await runRecommendationBenchmark();
  assert.deepEqual(
    report.regressions,
    [],
    JSON.stringify(
      report.cases.filter(({ passed }) => !passed),
      null,
      2,
    ),
  );
  assert.equal(report.clis.precision, 1);
  assert.equal(report.clis.coverage, 1);
  assert.equal(report.components.precision, 1);
  assert.equal(report.components.coverage, 1);
});

test("unexpected and missing recommendations are reported per case and affect the metrics", async () => {
  const report = await runRecommendationBenchmark([
    {
      id: "regression",
      files: { "vercel.json": "{}" },
      expectedClis: ["gh"],
      expectedComponents: ["rule.agents-md-base", "rule.project-safety"],
    },
  ]);
  assert.deepEqual(report.regressions, ["regression"]);
  assert.deepEqual(report.cases[0].clis.falsePositives, ["vercel"]);
  assert.deepEqual(report.cases[0].clis.falseNegatives, ["gh"]);
  assert.equal(report.clis.precision, 0);
  assert.equal(report.clis.coverage, 0);
});

test("empty fixture sets have undefined ratio denominators", async () => {
  const report = await runRecommendationBenchmark([]);
  assert.deepEqual(report.regressions, []);
  assert.equal(report.clis.precision, null);
  assert.equal(report.components.coverage, null);
});

test("feedback stays explicit and produces review proposals grouped by outcome and target", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "recommendation-metrics-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const file = join(directory, "feedback.jsonl");
  await recordFeedback(file, { outcome: "accepted", target: "cli.gh", note: "Confirmed workflow" });
  await recordFeedback(file, { outcome: "discarded", target: "cli.gh" });
  await recordFeedback(file, { outcome: "false-positive", target: "cli.docker" });
  await recordFeedback(file, { outcome: "false-positive", target: "cli.docker" });
  await recordFeedback(file, { outcome: "unmet-need", target: "monorepo tests" });
  const before = await readFile(file, "utf8");
  await assert.rejects(recordFeedback(file, { outcome: "verified", target: "cli.gh" }), /Unknown feedback outcome/u);
  const summary = await summarizeFeedback(file);
  assert.deepEqual(summary.counts, { accepted: 1, discarded: 1, "false-positive": 2, "unmet-need": 1 });
  assert.deepEqual(
    summary.proposals.map(({ outcome, target, reports }) => ({ outcome, target, reports })),
    [
      { outcome: "false-positive", target: "cli.docker", reports: 2 },
      { outcome: "discarded", target: "cli.gh", reports: 1 },
      { outcome: "unmet-need", target: "monorepo tests", reports: 1 },
    ],
  );
  assert.equal(await readFile(file, "utf8"), before);
  assert.equal(
    summary.proposals.some(({ note }) => note !== undefined),
    false,
  );
  await writeFile(file, before + "malformed\n", "utf8");
  await assert.rejects(summarizeFeedback(file), /Invalid feedback on line 6/u);
});
