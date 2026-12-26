#!/usr/bin/env node
import { appendFile, readFile } from "node:fs/promises";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const proposalActions = {
  discarded: "Review relevance and presentation for the reported context.",
  "false-positive": "Reproduce the reported context and add a negative benchmark case.",
  "unmet-need": "Confirm supporting evidence and add a positive benchmark case.",
};
const outcomes = ["accepted", ...Object.keys(proposalActions)];

function validateFeedback({ outcome, target, note }) {
  if (!outcomes.includes(outcome)) throw new Error("Unknown feedback outcome.");
  if (typeof target !== "string" || !target.trim() || target.length > 160 || /[\r\n]/u.test(target)) {
    throw new Error("Target must be a one-line recommendation ID or category, up to 160 characters.");
  }
  if (note !== undefined && (typeof note !== "string" || note.length > 1000)) {
    throw new Error("Note must be a string up to 1000 characters.");
  }
  return { schemaVersion: 1, outcome, target: target.trim(), ...(note === undefined ? {} : { note }) };
}

export async function recordFeedback(file, feedback) {
  const entry = validateFeedback(feedback);
  await appendFile(file, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
}

export async function summarizeFeedback(file) {
  const contents = await readFile(file, "utf8");
  const counts = Object.fromEntries(outcomes.map((outcome) => [outcome, 0]));
  const proposals = new Map();
  for (const [index, line] of contents.split(/\r?\n/u).entries()) {
    if (!line.trim()) continue;
    let entry;
    try {
      const parsed = JSON.parse(line);
      if (parsed?.schemaVersion !== 1) throw new Error("Unsupported feedback schema.");
      entry = validateFeedback(parsed);
    } catch (error) {
      throw new Error(`Invalid feedback on line ${index + 1}: ${error.message}`);
    }
    counts[entry.outcome] += 1;
    if (entry.outcome === "accepted") continue;
    const key = JSON.stringify([entry.outcome, entry.target]);
    const proposal = proposals.get(key) ?? {
      outcome: entry.outcome,
      target: entry.target,
      reports: 0,
      action: proposalActions[entry.outcome],
    };
    proposal.reports += 1;
    proposals.set(key, proposal);
  }
  return {
    schemaVersion: 1,
    counts,
    proposals: [...proposals.values()].sort(
      (left, right) => right.reports - left.reports || left.outcome.localeCompare(right.outcome) || left.target.localeCompare(right.target),
    ),
  };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const { values } = parseArgs({
    args,
    options: { file: { type: "string" }, outcome: { type: "string" }, target: { type: "string" }, note: { type: "string" } },
  });
  if (!values.file) throw new Error("A local --file path is required.");
  if (command === "record") {
    await recordFeedback(values.file, values);
    return;
  }
  if (command === "summary" && Object.keys(values).length === 1) {
    process.stdout.write(JSON.stringify(await summarizeFeedback(values.file), null, 2) + "\n");
    return;
  }
  throw new Error(
    "Usage: node benchmarks/recommendation-feedback.mjs record|summary --file <path> [--outcome <outcome> --target <id> --note <text>]",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 2;
  }
}
