import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import process from "node:process";
// Loaded only in the disposable CLI child. Fail the second managed rename once.
const targets = new Set([".ai/project.json", "AGENTS.md"].map((path) => resolve(process.env.BENCH_ROOT, path)));
const rename = fs.rename;
fs.rename = async (from, to) => {
  if (targets.delete(resolve(to)) && targets.size === 0) {
    process.stderr.write("BENCH_FAULT");
    throw Error("simulated commit failure");
  }
  return rename(from, to);
};
syncBuiltinESMExports();
