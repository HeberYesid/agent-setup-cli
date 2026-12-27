import { readFile, writeFile } from "node:fs/promises";
import process from "node:process";
import assert from "node:assert/strict";
const [output, ...files] = process.argv.slice(2);
assert(files.length, "Pass an output HTML file and quality reports in chronological order");
const reports = await Promise.all(files.map(async (file) => JSON.parse(await readFile(file, "utf8"))));
const rows = reports.map((r) => {
  for (const key of ["schema", "corpus", "platform", "node"]) assert.equal(r[key], reports[0][key], key);
  assert.match(r.commit, /^[a-f0-9]{40,64}$/);
  const s = r.summary;
  const values = [s.passed / s.total, s.detection.f1, s.recommendations.f1, s.evidence];
  return (
    "<tr><th>" +
    r.commit.slice(0, 10) +
    (r.dirty ? "*" : "") +
    "</th>" +
    values
      .map((v) => {
        if (v === null) return "<td>—</td>";
        assert(Number.isFinite(v) && v >= 0 && v <= 1);
        return '<td><meter min="0" max="1" value="' + v + '"></meter> ' + (100 * v).toFixed(1) + "%</td>";
      })
      .join("") +
    "</tr>"
  );
});
await writeFile(
  output,
  '<!doctype html><html lang="es"><meta charset="utf-8"><title>Calidad del motor</title><style>body{font:16px system-ui;margin:5%;color:#173042}td,th{padding:12px;border-bottom:1px solid #ddd;text-align:left}meter{width:8em}</style><h1>Calidad del motor</h1><table><thead><tr><th>Commit</th><th>Casos correctos</th><th>F1 detección</th><th>F1 recomendaciones</th><th>Evidencia válida</th></tr></thead><tbody>' +
    rows.join("") +
    "</tbody></table><p>* Incluye cambios locales.</p></html>",
);
