import { realpath, stat } from "node:fs/promises";
import { asCanonicalPath, redactSecrets } from "../domain/index.js";
import { NodeTransactionalFileSystem } from "../infrastructure/fs/transaction-filesystem.js";
import { TransactionHistory } from "../infrastructure/transaction/history.js";

interface HistoryInvocation {
  readonly command: "history" | "undo";
  readonly path: string;
  readonly fingerprint?: string;
}

const parse = (args: readonly string[]): HistoryInvocation | undefined => {
  const [command, ...flags] = args;
  if (command !== "history" && command !== "undo") return undefined;
  const seen = new Set<string>();
  let path: string | undefined;
  let fingerprint: string | undefined;
  for (let index = 0; index < flags.length; index++) {
    const flag = flags[index]!;
    if (seen.has(flag)) return undefined;
    seen.add(flag);
    if (flag === "--json" || (flag === "--last" && command === "undo")) continue;
    const value = flags[++index];
    if (value === undefined || value.length === 0 || value.startsWith("--")) return undefined;
    if (flag === "--path") path = value;
    else if (flag === "--apply" && command === "undo" && /^[a-f0-9]{64}$/i.test(value)) fingerprint = value.toLowerCase();
    else return undefined;
  }
  if (command === "undo" && !seen.has("--last")) return undefined;
  return { command, path: path ?? process.cwd(), ...(fingerprint === undefined ? {} : { fingerprint }) };
};

const write = (report: { readonly exitCode: number }): number => {
  process.stdout.write(`${JSON.stringify(redactSecrets(report))}\n`);
  return report.exitCode;
};

export async function runHistory(args: readonly string[]): Promise<number> {
  const invocation = parse(args);
  if (invocation === undefined) {
    const report = {
      status: "invalid-input",
      exitCode: 2,
      errors: ["Use history [--path PATH] or undo --last [--path PATH] [--apply FINGERPRINT]"],
    };
    return write(report);
  }
  const root = await realpath(invocation.path)
    .then(asCanonicalPath)
    .catch(() => undefined);
  if (
    !root?.ok ||
    !(await stat(root.value)
      .then((entry) => entry.isDirectory())
      .catch(() => false))
  ) {
    const report = { status: "invalid-input", exitCode: 2, errors: ["Choose an accessible folder"] };
    return write(report);
  }
  const history = new TransactionHistory(new NodeTransactionalFileSystem(root.value), root.value);
  try {
    if (invocation.command === "undo") return write(await history.undoLast(invocation.fingerprint));
    const report = { status: "history", exitCode: 0, transactions: await history.list() };
    return write(report);
  } catch (cause) {
    const report = {
      status: "incomplete",
      exitCode: 3,
      errors: [cause instanceof Error ? cause.message : "Cannot read transaction history"],
    };
    return write(report);
  }
}
