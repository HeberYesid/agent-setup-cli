import test from "node:test";
import assert from "node:assert/strict";
import { compareReports, evaluate, summary } from "./score.mjs";
import cases from "./cases.mjs";
import { analyze, temporary } from "./engine.mjs";
const c = cases.find((c) => c.id === "ts");
const good = {
  items: [{ id: "typescript", evidence: [{ path: "main.ts", detectorId: "language.typescript" }] }],
  status: "ok",
  cli: [],
  conflicts: [],
  unexplained: [],
};
const report = (a) => ({ rows: [evaluate(c, a, [])] });
test("reject omitted labels, invented CLIs, invalid evidence and silent errors", () => {
  for (const change of [{ items: [] }, { cli: ["gh"] }, { items: [{ id: "typescript", evidence: [] }] }, { status: "failed" }]) {
    const bad = report({ ...good, ...change });
    assert.equal(compareReports(report(good), bad).regressions.length, 1);
    assert.equal(compareReports(bad, report(good)).fixed.length, 1);
  }
  const broken = cases.find((c) => c.id === "broken");
  assert.equal(evaluate(broken, { ...good, items: [] }, []).errors[0].stage, "status");
});
test("refuse incomplete or incompatible runs", () => {
  const base = report(good);
  for (const patch of [{ rows: [] }, { corpus: "other" }, { node: "other" }, { rows: [...base.rows, ...base.rows] }])
    assert.throws(() => compareReports(base, { ...base, ...patch }));
});
test("undefined ratios are not perfect scores", () => {
  const s = summary(report({ ...good, items: [] }).rows);
  assert.equal(s.detection.precision, null);
  assert.equal(s.detection.recall, 0);
  assert.equal(s.detection.f1, 0);
  assert.equal(s.recommendations.f1, null);
});
test("reordering and excluded noise preserve recommendations, removing evidence withdraws them", async () => {
  const run = (files) =>
    temporary(files, async (root) => {
      const a = await analyze(root);
      assert.equal(a.status, "ok");
      return [a.items.map((i) => i.id), a.cli];
    });
  const first = await run({ "package.json": '{"name":"app","dependencies":{"vercel":"1"}}' });
  assert.deepEqual(first[1], ["vercel"]);
  assert.deepEqual(
    await run({
      "package.json": '{"dependencies":{"vercel":"1"},"name":"app"}',
      "node_modules/x/package.json": '{"dependencies":{"playwright":"1"}}',
    }),
    first,
  );
  assert.deepEqual((await run({ "package.json": "{}" }))[1], []);
});
