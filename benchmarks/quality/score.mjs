import assert from "node:assert/strict";
export function evaluate(c, a, rules) {
  const errors = [];
  function compare(stage, expected, actual) {
    if (JSON.stringify(expected) !== JSON.stringify(actual)) errors.push({ stage, expected, actual });
  }
  function classify(stage, expected, actual, optional = []) {
    const predictions = actual.filter((x) => !optional.includes(x));
    const missing = expected.filter((x) => !predictions.includes(x));
    const extra = predictions.filter((x, i) => !expected.includes(x) || predictions.indexOf(x) !== i);
    if (extra.length || missing.length) errors.push({ stage, missing, extra });
    return { hits: expected.length - missing.length, missing, extra };
  }
  compare("status", c.status, a.status);
  compare("conflicts", c.conflicts, a.conflicts);
  compare("explanations", [], a.unexplained);
  compare("rules", c.cli, rules);
  const detection = classify(
    "stack",
    c.expected,
    a.items.map((i) => i.id),
    c.optional,
  );
  const recommendations = classify("cli", c.cli, a.cli);
  const badEvidence = [];
  for (const item of a.items) {
    if (!c.expected.includes(item.id)) continue;
    const [path, detector] = c.evidence[item.id];
    if (!item.evidence.some((e) => e.path === path && e.detectorId === detector)) badEvidence.push(item.id);
  }
  compare("evidence", [], badEvidence);
  const prohibited = (c.forbidden ?? []).filter((id) => a.items.some((i) => i.id === id) || a.cli.includes(id));
  return {
    id: c.id,
    family: c.family,
    errors,
    prohibited,
    detection,
    recommendations,
    badEvidence,
    negative: c.cli.length === 0,
    metrics: a.metrics,
  };
}
const ratio = (n, d) => (d ? n / d : null);
function summarize(rows, key) {
  let tp = 0,
    fp = 0,
    fn = 0;
  for (const row of rows) {
    tp += row[key].hits;
    fp += row[key].extra.length;
    fn += row[key].missing.length;
  }
  return { tp, fp, fn, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), f1: ratio(2 * tp, 2 * tp + fp + fn) };
}
export function summary(rows) {
  const families = Object.fromEntries(
    [...new Set(rows.map((r) => r.family))].map((name) => {
      const group = rows.filter((r) => r.family === name);
      return [name, { detection: summarize(group, "detection"), recommendations: summarize(group, "recommendations") }];
    }),
  );
  const macro = {};
  for (const key of ["detection", "recommendations"]) {
    const values = Object.values(families)
      .map((f) => f[key].f1)
      .filter((x) => x !== null);
    macro[key] = ratio(
      values.reduce((a, b) => a + b, 0),
      values.length,
    );
  }
  const detection = summarize(rows, "detection");
  return {
    families,
    macro,
    detection,
    recommendations: summarize(rows, "recommendations"),
    evidence: ratio(detection.tp - rows.reduce((n, r) => n + r.badEvidence.length, 0), detection.tp),
    negativeSuggestions: rows.filter((r) => r.negative && r.recommendations.extra.length).length,
    correctStatus: rows.filter((r) => !r.errors.some((e) => e.stage === "status")).length,
    total: rows.length,
    passed: rows.filter((r) => !r.errors.length && !r.prohibited.length).length,
  };
}
export function compareReports(base, current) {
  for (const key of ["schema", "corpus", "seed", "platform", "node"]) assert.equal(current[key], base[key], key);
  const index = (rows) => new Map(rows.map((row) => [row.id, row]));
  const prior = index(base.rows);
  assert.equal(prior.size, base.rows.length);
  assert.equal(current.rows.length, prior.size);
  assert.equal(index(current.rows).size, prior.size);
  const diff = { fixed: [], known: [], regressions: [] };
  for (const row of current.rows) {
    assert(prior.has(row.id), row.id);
    const issues = (r) =>
      r.errors.flatMap((e) =>
        e.missing
          ? [...e.missing.map((id) => e.stage + " missing " + id), ...e.extra.map((id) => e.stage + " extra " + id)]
          : [JSON.stringify(e)],
      );
    const old = issues(prior.get(row.id));
    for (const issue of issues(row)) {
      const i = old.indexOf(issue);
      diff[i < 0 ? "regressions" : "known"].push(row.id + " " + issue);
      if (i >= 0) old.splice(i, 1);
    }
    diff.fixed.push(...old.map((issue) => row.id + " " + issue));
    diff.regressions.push(...row.prohibited.map((id) => row.id + " prohibited " + id));
  }
  return diff;
}
