import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = ".artifacts/archify";
const version = "v3.4.0";
const archify = `${output}/${version}/archify/bin/archify.mjs`;

if (!existsSync(new URL(`../${archify}`, import.meta.url))) {
  console.error(`Falta Archify ${version}. Consulta la instalación en docs/archify/README.md.`);
  process.exitCode = 1;
} else {
  const reviewDir = mkdtempSync(fileURLToPath(new URL(`../${output}/revision-`, import.meta.url)));
  const env = { ...process.env, ARCHIFY_UPDATE_CHECK_DISABLED: "1", ARCHIFY_UPDATE_NOTICE_DISABLED: "1" };
  const diagram = [
    "finalize",
    "architecture",
    "docs/archify/arquitectura.json",
    `${output}/arquitectura.html`,
    "--repo-root",
    ".",
    "--quality",
    "showcase",
    "--out-dir",
    reviewDir,
    "--json",
  ];
  const analysis = [
    "code-analysis",
    "prepare",
    ".",
    "--out",
    `${output}/diagnostico`,
    "--language",
    "ts",
    "--locale",
    "en",
    "--config",
    "docs/archify/analysis.config.json",
  ];

  for (const args of [diagram, analysis]) {
    const result = spawnSync(process.execPath, [archify, ...args], { cwd: root, env, stdio: "inherit" });
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) process.exitCode = result.status ?? 1;
  }
}
