import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovedPlan, CanonicalPath, FileChange, RecoveryJournal, RunId, TransactionOperation } from "../src/domain/index.js";
import { asCanonicalPath, asComponentId, asSafeProjectPath, calculatePlanHash, err, ok } from "../src/domain/index.js";
import { runHistory } from "../src/cli/history.js";
import { FileSystemSkillOwnershipStore } from "../src/infrastructure/catalog/skill-ownership.js";
import { NodeTransactionalFileSystem } from "../src/infrastructure/fs/transaction-filesystem.js";
import {
  ContentFileOperation,
  createExecutionSummary,
  FileSystemRecoveryJournalReader,
  PersistentTransactionEngine,
} from "../src/infrastructure/transaction/index.js";
import { TransactionHistory } from "../src/infrastructure/transaction/history.js";
import { FakeFileSystem } from "./support/fakes.js";

const root = asCanonicalPath("/virtual/project");
if (!root.ok) throw new Error(root.error.message);
const safe = (path: string) => {
  const result = asSafeProjectPath(path);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const component = asComponentId("demo");
if (!component.ok) throw new Error(component.error.message);
const sha = (content: string) => createHash("sha256").update(content).digest("hex") as FileChange["afterDigest"];

const planFor = (
  content: string,
  action: FileChange["action"],
  beforeDigest?: FileChange["beforeDigest"],
  target?: { readonly root: CanonicalPath; readonly runId: string; readonly destination?: FileChange["destination"] },
): ApprovedPlan => {
  const change: FileChange = {
    id: "file:demo",
    componentId: component.value,
    destination: target?.destination ?? safe(".kiro/prompts/demo.md"),
    action,
    reason: "test change",
    conflict: "none",
    ...(beforeDigest === undefined ? {} : { beforeDigest }),
    afterDigest: sha(content),
    preview: { kind: "text", content, truncated: false },
  };
  const unsigned = {
    schemaVersion: 1 as const,
    runId: (target?.runId ?? "run-0001") as RunId,
    root: target?.root ?? root.value,
    mode: "manual" as const,
    confirmedStackDigest: "0".repeat(64) as never,
    createdAt: "2025-01-01T00:00:00.000Z",
    fileChanges: [change],
    externalOperations: [],
    warnings: [],
  };
  const planHash = calculatePlanHash(unsigned);
  return {
    ...unsigned,
    planHash,
    approval: { planHash, globalApproved: true, conflicts: {}, incompatibleComponents: [], networkOperations: [] },
    approvedFileChangeIds: [change.id],
    approvedExternalOperationIds: [],
  };
};

describe("PersistentTransactionEngine", () => {
  it("commits approved content and makes a second equivalent run a no-op", async () => {
    const fileSystem = new FakeFileSystem();
    const engine = new PersistentTransactionEngine({
      fileSystem,
      fileContents: new Map([["file:demo", new TextEncoder().encode("hello")]]),
    });
    const first = await engine.apply(planFor("hello", "create"), new AbortController().signal);
    expect(first.status).toBe("committed");
    expect(new TextDecoder().decode(await fileSystem.read(safe(".kiro/prompts/demo.md")))).toBe("hello");

    const secondPlan = { ...planFor("hello", "create"), runId: "run-0002" as never };
    const withoutHash = Object.fromEntries(
      Object.entries(secondPlan).filter(
        ([key]) => !["planHash", "approval", "approvedFileChangeIds", "approvedExternalOperationIds"].includes(key),
      ),
    );
    const hash = calculatePlanHash(withoutHash as never);
    const second = await engine.apply(
      { ...secondPlan, planHash: hash, approval: { ...secondPlan.approval, planHash: hash } },
      new AbortController().signal,
    );
    expect(second.status).toBe("committed");
    expect(second.applied).toEqual([]);
    expect(second.skipped).toContain("file:demo");
    expect(createExecutionSummary(secondPlan.runId, second).status).toBe("success");
  });

  it("reports equivalent files without rereading them after releasing the lock", async () => {
    const destination = safe(".kiro/prompts/demo.md");
    class LockedReads extends FakeFileSystem {
      override async read(path: typeof destination) {
        if (path === destination && !(await this.exists(safe(".auto-ai-setup/transactions/active"))))
          throw new Error("Read after lock release");
        return super.read(path);
      }
    }
    const fileSystem = new LockedReads();
    fileSystem.seed(destination, "same");
    const engine = new PersistentTransactionEngine({ fileSystem });
    const result = await engine.apply(planFor("same", "create"), new AbortController().signal);
    expect(result).toMatchObject({ status: "committed", applied: [], skipped: ["file:demo"] });
  });

  it("restores a modified destination when the approved commit fails", async () => {
    const fileSystem = new FakeFileSystem();
    fileSystem.seed(".kiro/prompts/demo.md", "old");
    const plan = planFor("new", "modify", sha("old"));
    const failing: TransactionOperation = {
      async prepare() {
        return ok({ operationId: "file:demo", destination: safe(".kiro/prompts/demo.md"), desiredDigest: sha("new") });
      },
      async verify() {
        return ok(undefined);
      },
      async commit() {
        return err({ code: "WRITE_FAILED", message: "injected write failure", recoverability: "rollback" });
      },
      async rollback() {
        return ok(undefined);
      },
    };
    const engine = new PersistentTransactionEngine({ fileSystem, operations: new Map([["file:demo", failing]]) });
    const result = await engine.apply(plan, new AbortController().signal);
    expect(result.status).toBe("rolled-back");
    expect(result.exitCode).toBe(1);
    expect(new TextDecoder().decode(await fileSystem.read(safe(".kiro/prompts/demo.md")))).toBe("old");
  });

  it("keeps the original file and releases the lock when preparation throws after backup", async () => {
    const fileSystem = new FakeFileSystem();
    const path = safe(".kiro/prompts/demo.md");
    fileSystem.seed(path, "old");
    const plan = planFor("new", "modify", sha("old"));
    const content = new TextEncoder().encode("new");
    class FailingOperation extends ContentFileOperation {
      override async prepare(): Promise<never> {
        throw new Error("preparation interrupted");
      }
    }
    const operation = new FailingOperation(fileSystem, plan.fileChanges[0]!, content);
    const engine = new PersistentTransactionEngine({ fileSystem, operations: new Map([["file:demo", operation]]) });
    const result = await engine.apply(plan, new AbortController().signal);
    expect(result).toMatchObject({ status: "rolled-back", errors: ["preparation interrupted"], manualReviewPaths: [] });
    expect(new TextDecoder().decode(await fileSystem.read(path))).toBe("old");
    const retry = new PersistentTransactionEngine({ fileSystem, fileContents: new Map([["file:demo", content]]) });
    expect((await retry.apply(plan, new AbortController().signal)).status).toBe("committed");
  });

  it("does not create a journal or acquire a lock when cancelled before prepare", async () => {
    const fileSystem = new FakeFileSystem();
    const controller = new AbortController();
    controller.abort();
    const engine = new PersistentTransactionEngine({
      fileSystem,
      fileContents: new Map([["file:demo", new TextEncoder().encode("hello")]]),
    });
    const result = await engine.apply(planFor("hello", "create"), controller.signal);
    expect(result).toMatchObject({ status: "rolled-back", exitCode: 0, applied: [] });
    expect(await fileSystem.exists(safe(".auto-ai-setup/transactions/active"))).toBe(false);
  });

  it("rejects malformed plans and terminal journals without mutating the project", async () => {
    const fileSystem = new FakeFileSystem();
    const engine = new PersistentTransactionEngine({ fileSystem });
    const valid = planFor("hello", "create");
    const invalid = await engine.apply({ ...valid, planHash: sha("invalid") }, new AbortController().signal);
    expect(invalid.status).toBe("incomplete");

    const journal = {
      schemaVersion: 1 as const,
      runId: "run-0001" as never,
      root: root.value,
      planHash: sha("journal"),
      phase: "committed" as const,
      entries: [],
      manualReviewPaths: [],
    };
    expect(await engine.recover(journal)).toMatchObject({ status: "restored", exitCode: 1 });
    expect(await engine.recover({ ...journal, schemaVersion: 2 as never })).toMatchObject({ status: "incomplete", exitCode: 3 });
  });

  it("maps prepare, verify, journal, and rollback failures to recoverable results", async () => {
    const prepareFailure: TransactionOperation = {
      async prepare() {
        return err({ code: "WRITE_FAILED", message: "prepare failed", recoverability: "rollback" });
      },
      async verify() {
        return ok(undefined);
      },
      async commit() {
        return ok({ operationId: "file:demo", destination: safe(".kiro/prompts/demo.md"), desiredDigest: sha("new") });
      },
      async rollback() {
        return ok(undefined);
      },
    };
    const prepared = await new PersistentTransactionEngine({
      fileSystem: new FakeFileSystem(),
      operations: new Map([["file:demo", prepareFailure]]),
    }).apply(planFor("new", "create"), new AbortController().signal);
    expect(prepared.status).toBe("rolled-back");

    const journalFailureFs = new FakeFileSystem();
    journalFailureFs.failures.failAt("write");
    const journalFailure = await new PersistentTransactionEngine({ fileSystem: journalFailureFs }).apply(
      planFor("new", "create"),
      new AbortController().signal,
    );
    expect(journalFailure.status).toBe("incomplete");

    const verifyFailure: TransactionOperation = {
      async prepare() {
        return ok({ operationId: "file:demo", destination: safe(".kiro/prompts/demo.md"), desiredDigest: sha("new") });
      },
      async verify() {
        return err({ code: "VERIFY_FAILED", message: "verify failed", recoverability: "rollback" });
      },
      async commit() {
        return ok({ operationId: "file:demo", destination: safe(".kiro/prompts/demo.md"), desiredDigest: sha("new") });
      },
      async rollback() {
        return ok(undefined);
      },
    };
    const verified = await new PersistentTransactionEngine({
      fileSystem: new FakeFileSystem(),
      operations: new Map([["file:demo", verifyFailure]]),
    }).apply(planFor("new", "create"), new AbortController().signal);
    expect(verified.status).toBe("rolled-back");
  });

  it("recovers a journal entry and reports manual review when restoration fails", async () => {
    const fileSystem = new FakeFileSystem();
    const engine = new PersistentTransactionEngine({ fileSystem });
    const journal = {
      schemaVersion: 1 as const,
      runId: "run-recovery" as never,
      root: root.value,
      planHash: sha("journal"),
      phase: "committing" as const,
      entries: [
        {
          operationId: "file:demo",
          destination: safe(".kiro/prompts/demo.md"),
          prior: { existed: false as const },
          desiredDigest: sha("new"),
          status: "committed" as const,
        },
      ],
      manualReviewPaths: [],
    };
    fileSystem.seed(".kiro/prompts/demo.md", "posterior");
    fileSystem.seed(".auto-ai-setup/transactions/run-recovery/journal.json", JSON.stringify(journal));
    expect(await engine.recover(journal)).toMatchObject({ status: "incomplete", manualReviewPaths: [".kiro/prompts/demo.md"] });
    expect(new TextDecoder().decode(await fileSystem.read(safe(".kiro/prompts/demo.md")))).toBe("posterior");
    fileSystem.seed(".kiro/prompts/demo.md", "new");
    const result = await engine.recover(journal);
    expect(result.status).toBe("restored");
    expect(result.restored).toContain("file:demo");
  });
});

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const diskProject = async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-ai-setup-history-"));
  temporaryDirectories.push(directory);
  const canonical = asCanonicalPath(await realpath(directory));
  if (!canonical.ok) throw new Error(canonical.error.message);
  return { root: canonical.value, fs: new NodeTransactionalFileSystem(canonical.value) };
};

const encode = (content: string) => new TextEncoder().encode(content);
const decode = (content: Uint8Array) => new TextDecoder().decode(content);
const contentsFor = (content: string) => new Map([["file:demo", encode(content)]]);
const signal = () => new AbortController().signal;
const targetPath = safe(".kiro/prompts/demo.md");
const lockPath = safe(".auto-ai-setup/transactions/active");
const journalFile = (runId: string) => safe(`.auto-ai-setup/transactions/${runId}/journal.json`);
const now = () => "2026-01-01T00:00:00.000Z";

describe("root-level transaction locking", () => {
  it("blocks simultaneous apply and recovery on the same root, even with the same run ID", async () => {
    const project = await diskProject();
    const other = await diskProject();
    const plan = planFor("new", "create", undefined, { ...project, runId: "same-run" });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    class SlowCommit extends ContentFileOperation {
      override async commit(prepared: Parameters<ContentFileOperation["commit"]>[0]) {
        entered.resolve();
        await resume.promise;
        return super.commit(prepared);
      }
    }
    const operation = new SlowCommit(project.fs, plan.fileChanges[0]!, encode("new"));
    const first = new PersistentTransactionEngine({ fileSystem: project.fs, operations: new Map([["file:demo", operation]]) });
    const contenders = new NodeTransactionalFileSystem(project.root);
    const second = new PersistentTransactionEngine({ fileSystem: contenders, fileContents: contentsFor("new") });
    const running = first.apply(plan, signal());
    try {
      await Promise.race([
        entered.promise,
        running.then((result) => {
          throw new Error(JSON.stringify(result));
        }),
      ]);
      const lock = decode(await project.fs.read(lockPath));
      const pending = await new FileSystemRecoveryJournalReader(contenders).find(project.root);
      expect(pending.kind).toBe("recoverable");
      if (pending.kind !== "recoverable") throw new Error("Missing live journal");
      const results = await Promise.all([
        second.apply(plan, signal()),
        second.recover(pending.journal),
        new PersistentTransactionEngine({ fileSystem: other.fs, fileContents: contentsFor("other") }).apply(
          planFor("other", "create", undefined, { ...other, runId: "same-run" }),
          signal(),
        ),
      ]);
      expect(results.map((result) => result.status)).toEqual(["incomplete", "incomplete", "committed"]);
      expect(decode(await project.fs.read(lockPath))).toBe(lock);
    } finally {
      resume.resolve();
      expect(await running).toMatchObject({ status: "committed" });
    }
    expect(await project.fs.exists(lockPath)).toBe(false);
  });

  it("elects one recovery owner after the previous process exits", async () => {
    const project = await diskProject();
    const child = spawn(process.execPath, ["-e", ""], { windowsHide: true });
    const pid = child.pid;
    await once(child, "exit");
    if (pid === undefined) throw new Error("Missing child PID");
    const runId = "dead-run" as RunId;
    const journal: RecoveryJournal = {
      schemaVersion: 1,
      runId,
      root: project.root,
      planHash: sha("crash")!,
      phase: "committing",
      trackAttempts: true,
      manualReviewPaths: [],
      entries: [
        { operationId: "file:demo", destination: targetPath, prior: { existed: false }, desiredDigest: sha("new")!, status: "applying" },
      ],
    };
    await project.fs.write(targetPath, encode("new"));
    await project.fs.write(journalFile(runId), encode(JSON.stringify(journal)));
    await project.fs.createExclusive(
      lockPath,
      encode(
        JSON.stringify({
          root: project.root,
          runId,
          pid,
          nonce: "87654321-abcd-4999-9222-123456789abc",
        }),
      ),
    );
    const recover = () => new PersistentTransactionEngine({ fileSystem: new NodeTransactionalFileSystem(project.root) }).recover(journal);
    const outcomes = await Promise.all([recover(), recover()]);
    expect(outcomes.map((result) => result.status).sort()).toEqual(["incomplete", "restored"]);
    expect(await project.fs.exists(targetPath)).toBe(false);
    expect(await project.fs.exists(lockPath)).toBe(false);
  });

  it("fails closed on legacy or malformed owners and discovers journals without listing the project", async () => {
    const project = await diskProject();
    class NoProjectWalk extends NodeTransactionalFileSystem {
      override list(): AsyncIterable<never> {
        throw new Error("Unexpected project walk");
      }
    }
    const fs = new NoProjectWalk(project.root);
    const plan = planFor("hello", "create", undefined, { ...project, runId: "run" });
    const engine = new PersistentTransactionEngine({ fileSystem: fs, fileContents: contentsFor("hello") });
    expect(await new FileSystemRecoveryJournalReader(fs).find(project.root)).toEqual({ kind: "none" });
    await project.fs.createExclusive(lockPath, encode('{"runId":"run-longer"}'));
    expect(await engine.apply(plan, signal())).toMatchObject({ status: "incomplete" });
    expect(decode(await project.fs.read(lockPath))).toBe('{"runId":"run-longer"}');
    await project.fs.remove(lockPath);
    expect(await engine.apply(plan, signal())).toMatchObject({ status: "committed" });
    expect(await new FileSystemRecoveryJournalReader(fs).find(project.root)).toEqual({ kind: "none" });
    await project.fs.write(journalFile("corrupt"), encode('{"phase":"committed","entries":[]}'));
    expect(await new FileSystemRecoveryJournalReader(fs).find(project.root)).toMatchObject({
      kind: "corrupt",
      path: journalFile("corrupt"),
    });
  });
});

describe("transaction history and undo", () => {
  it("retains successful changes, restores ownership, and resumes an interrupted approved undo", async () => {
    const project = await diskProject();
    const apply = (runId: string, content: string, old?: string) =>
      new PersistentTransactionEngine({
        fileSystem: project.fs,
        stateStore: new FileSystemSkillOwnershipStore(project.fs),
        fileContents: contentsFor(content),
        historyRetention: 2,
        now,
      }).apply(
        planFor(content, old === undefined ? "create" : "modify", old === undefined ? undefined : sha(old), { ...project, runId }),
        signal(),
      );
    expect(await apply("run-z", "first")).toMatchObject({ status: "committed" });
    const statePath = safe(".auto-ai-setup/state.json");
    const initialState = await project.fs.read(statePath);
    expect(await apply("run-y", "second", "first")).toMatchObject({ status: "committed" });
    expect(await apply("run-x", "third", "second")).toMatchObject({ status: "committed" });
    expect(await apply("run-w", "third")).toMatchObject({ status: "committed", applied: [] });
    const history = new TransactionHistory(project.fs, project.root, now);
    expect((await history.list()).map(({ runId }) => runId)).toEqual(["run-x", "run-y"]);
    expect(await project.fs.exists(journalFile("run-z"))).toBe(false);
    expect(await project.fs.exists(journalFile("run-w"))).toBe(false);

    const preview = await history.undoLast();
    expect(preview).toMatchObject({ status: "preview", runId: "run-x", fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(decode(await project.fs.read(targetPath))).toBe("third");
    expect(await history.undoLast("0".repeat(64))).toMatchObject({ status: "stale" });
    await project.fs.write(targetPath, encode("later edit"));
    expect(await history.undoLast(String(preview.fingerprint))).toMatchObject({ status: "blocked", manualReviewPaths: [targetPath] });
    expect(decode(await project.fs.read(targetPath))).toBe("later edit");
    await project.fs.write(targetPath, encode("third"));
    expect(await history.undoLast(String(preview.fingerprint))).toMatchObject({ status: "undone", runId: "run-x" });
    expect(decode(await project.fs.read(targetPath))).toBe("second");

    const pending = { ...(JSON.parse(decode(await project.fs.read(journalFile("run-y")))) as RecoveryJournal), phase: "undoing" as const };
    await project.fs.write(journalFile("run-y"), encode(JSON.stringify(pending)));
    const engine = new PersistentTransactionEngine({ fileSystem: project.fs, now });
    expect(await engine.recover(pending)).toMatchObject({ status: "restored" });
    expect(decode(await project.fs.read(targetPath))).toBe("first");
    expect(await project.fs.read(statePath)).toEqual(initialState);
    expect((await history.list()).map(({ status }) => status)).toEqual(["undone", "undone"]);
    expect(await history.undoLast()).toMatchObject({ status: "empty" });
  });

  it("emits a single redacted JSON value and removes a created file only with its preview fingerprint", async () => {
    const project = await diskProject();
    const destination = safe("token=hidden-value");
    const plan = planFor("password=body-secret", "create", undefined, { ...project, runId: "run-cli", destination });
    const engine = new PersistentTransactionEngine({ fileSystem: project.fs, fileContents: contentsFor("password=body-secret") });
    expect(await engine.apply(plan, signal())).toMatchObject({ status: "committed" });
    const cli = async (...args: string[]) => {
      const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        const exitCode = await runHistory([...args, "--path", project.root]);
        expect(output).toHaveBeenCalledTimes(1);
        const json = String(output.mock.calls[0]?.[0]);
        expect(json).not.toMatch(/hidden-value|body-secret/);
        return { exitCode, report: JSON.parse(json) as Record<string, unknown> };
      } finally {
        output.mockRestore();
      }
    };
    expect(await cli("history")).toMatchObject({
      exitCode: 0,
      report: { status: "history", transactions: [{ operations: [{ destination: "[REDACTED]" }] }] },
    });
    expect(await cli("undo")).toMatchObject({ exitCode: 2 });
    const { report } = await cli("undo", "--last", "--json");
    expect(report.status).toBe("preview");
    expect(await project.fs.exists(destination)).toBe(true);
    expect(await cli("undo", "--last", "--apply", String(report.fingerprint))).toMatchObject({ exitCode: 0, report: { status: "undone" } });
    expect(await project.fs.exists(destination)).toBe(false);
  });

  it("discards successful journals when history retention is zero", async () => {
    const project = await diskProject();
    const plan = planFor("content", "create", undefined, { ...project, runId: "unused-history" });
    const engine = new PersistentTransactionEngine({ fileSystem: project.fs, fileContents: contentsFor("content"), historyRetention: 0 });
    expect(await engine.apply(plan, signal())).toMatchObject({ status: "committed" });
    expect(await new TransactionHistory(project.fs, project.root).list()).toEqual([]);
    expect(await project.fs.exists(journalFile("unused-history"))).toBe(false);
  });

  it("hides expired history before deleting artifacts and retries interrupted pruning", async () => {
    let failCleanup = true;
    class InterruptPruning extends FakeFileSystem {
      override async remove(path: Parameters<FakeFileSystem["remove"]>[0]) {
        if (failCleanup && path === journalFile("expired"))
          return err({ code: "WRITE_FAILED", message: "cleanup interrupted", recoverability: "retry" });
        return super.remove(path);
      }
    }
    const fs = new InterruptPruning();
    const apply = (runId: string, content: string, previous?: string) =>
      new PersistentTransactionEngine({ fileSystem: fs, fileContents: contentsFor(content), historyRetention: 1, now }).apply(
        planFor(content, previous === undefined ? "create" : "modify", previous === undefined ? undefined : sha(previous), {
          root: root.value,
          runId,
        }),
        signal(),
      );
    expect(await apply("expired", "old")).toMatchObject({ status: "committed" });
    expect(await apply("current", "new", "old")).toMatchObject({ status: "committed", warnings: ["cleanup interrupted"] });
    const history = new TransactionHistory(fs, root.value);
    expect((await history.list()).map(({ runId }) => runId)).toEqual(["current"]);
    expect(await fs.exists(journalFile("expired"))).toBe(true);
    failCleanup = false;
    expect(await apply("noop", "new")).toMatchObject({ status: "committed", applied: [], warnings: [] });
    expect(await fs.exists(journalFile("expired"))).toBe(false);
  });
});

describe("transaction summary states", () => {
  const result = (status: "committed" | "rolled-back" | "incomplete", exitCode: 0 | 1 | 3) =>
    ({
      status,
      exitCode,
      applied: ["applied"],
      skipped: ["skipped"],
      warnings: ["warning"],
      errors: ["error"],
      manualReviewPaths: [],
    }) as never;

  it("maps committed, cancelled, recovered, incomplete, and recovery details", () => {
    expect(createExecutionSummary("run-success" as never, result("committed", 0))).toMatchObject({ status: "success" });
    expect(createExecutionSummary("run-cancelled" as never, result("rolled-back", 0))).toMatchObject({ status: "cancelled" });
    expect(createExecutionSummary("run-recovered" as never, result("rolled-back", 1))).toMatchObject({ status: "failed-recovered" });
    expect(
      createExecutionSummary("run-incomplete" as never, result("incomplete", 3), {
        status: "incomplete",
        exitCode: 3,
        restored: [],
        manualReviewPaths: [],
        errors: ["manual review"],
      }),
    ).toMatchObject({ status: "incomplete", recovery: { status: "incomplete" } });
  });
});

describe("ContentFileOperation hard branches", () => {
  it("handles cancellation and verifies the exact prepared digest", async () => {
    const fileSystem = new FakeFileSystem();
    const change = planFor("content", "create").fileChanges[0];
    if (change === undefined) throw new Error("missing fixture change");
    const operation = new ContentFileOperation(fileSystem, change, new TextEncoder().encode("content"));
    const cancelled = new AbortController();
    cancelled.abort();

    expect((await operation.prepare({ plan: planFor("content", "create"), signal: cancelled.signal })).ok).toBe(false);
    const prepared = await operation.prepare({ plan: planFor("content", "create"), signal: new AbortController().signal });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error(prepared.error.message);
    expect((await operation.verify(prepared.value)).ok).toBe(true);
    expect((await operation.verify({ ...prepared.value, desiredDigest: sha("different") })).ok).toBe(false);
    expect((await operation.rollback({ operationId: change.id, destination: change.destination })).ok).toBe(true);
  });

  it("uses fallback writes and reports atomic write or fsync failures", async () => {
    const change = planFor("content", "create").fileChanges[0];
    if (change === undefined) throw new Error("missing fixture change");
    const content = new TextEncoder().encode("content");
    const prepared = { operationId: change.id, destination: change.destination, desiredDigest: sha("content") };

    const fallback = new FakeFileSystem();
    expect((await new ContentFileOperation(fallback, change, content).commit(prepared)).ok).toBe(true);
    expect(new TextDecoder().decode(await fallback.read(change.destination))).toBe("content");

    let writeSucceeds = false;
    let syncSucceeds = true;
    const atomic = {
      writeAtomic: async () =>
        writeSucceeds ? ok(undefined) : err({ code: "WRITE_FAILED", message: "atomic failed", recoverability: "rollback" }),
      write: async () => ok(undefined),
      fsync: async () =>
        syncSucceeds ? ok(undefined) : err({ code: "WRITE_FAILED", message: "fsync failed", recoverability: "rollback" }),
    } as never;
    const operation = new ContentFileOperation(atomic, change, content);

    expect((await operation.commit(prepared)).ok).toBe(false);
    writeSucceeds = true;
    syncSucceeds = false;
    expect((await operation.commit(prepared)).ok).toBe(false);
    syncSucceeds = true;
    expect(await operation.commit(prepared)).toMatchObject({ ok: true, value: { created: true } });
  });
});

describe("transaction authorization edge cases", () => {
  const rehash = (plan: ApprovedPlan): ApprovedPlan => {
    const unsigned = Object.fromEntries(
      Object.entries(plan).filter(
        ([key]) => !["planHash", "approval", "approvedFileChangeIds", "approvedExternalOperationIds"].includes(key),
      ),
    );
    const planHash = calculatePlanHash(unsigned as never);
    return { ...plan, planHash, approval: { ...plan.approval, planHash } };
  };

  it("rejects duplicate, foreign, unapproved, and malformed operation identities", async () => {
    const base = planFor("content", "create");
    const external = {
      id: "external:demo",
      componentId: component.value,
      command: ["registered", "demo"],
      origin: "official",
      destination: safe(".staging/demo"),
      purpose: "prepare",
      usesNetwork: true,
      expectedFiles: [],
    } as const;
    const externalPlan = rehash({
      ...base,
      externalOperations: [external],
      approvedExternalOperationIds: [external.id] as never,
      approval: { ...base.approval, networkOperations: [] },
    });
    const malformedOrigin = rehash({
      ...externalPlan,
      externalOperations: [{ ...external, origin: "" }],
      approval: { ...externalPlan.approval, networkOperations: [external.id] as never },
    });
    const unsafeExpected = rehash({
      ...externalPlan,
      externalOperations: [{ ...external, expectedFiles: [{ path: "../escape", sha256: sha("x") }] }],
      approval: { ...externalPlan.approval, networkOperations: [external.id] as never },
    });
    const cases: ApprovedPlan[] = [
      { ...base, approvedFileChangeIds: ["file:demo", "file:demo"] },
      { ...base, approvedFileChangeIds: ["foreign"] },
      { ...base, approvedExternalOperationIds: ["foreign"] as never },
      externalPlan,
      malformedOrigin,
      unsafeExpected,
    ] as ApprovedPlan[];

    for (const plan of cases) {
      const result = await new PersistentTransactionEngine({ fileSystem: new FakeFileSystem() }).apply(plan, new AbortController().signal);
      expect(result).toMatchObject({ status: "incomplete", exitCode: 3 });
    }
  });

  it("rejects journals with unsafe destinations and backup paths", async () => {
    const engine = new PersistentTransactionEngine({ fileSystem: new FakeFileSystem() });
    const journal = {
      schemaVersion: 1,
      runId: "run-unsafe",
      root: root.value,
      planHash: sha("journal"),
      phase: "committing",
      entries: [
        {
          operationId: "file:demo",
          destination: "../escape",
          prior: { existed: false },
          desiredDigest: sha("new"),
          status: "pending",
        },
      ],
      manualReviewPaths: [],
    } as never;
    expect(await engine.recover(journal)).toMatchObject({ status: "incomplete", exitCode: 3 });
    expect(
      await engine.recover({
        ...journal,
        entries: [{ ...journal.entries[0], destination: safe("file"), prior: { existed: true, digest: sha("old"), backupPath: "../bad" } }],
      }),
    ).toMatchObject({ status: "incomplete", exitCode: 3 });
  });
});

describe("approved external transactions", () => {
  const signal = new AbortController().signal;
  const externalPlan = (count: number, withFiles = false): ApprovedPlan => {
    const { schemaVersion, runId, root, mode, confirmedStackDigest, createdAt, warnings, approval } = planFor("demo", "create");
    const base = { schemaVersion, runId, root, mode, confirmedStackDigest, createdAt, warnings };
    const externalOperations = Array.from({ length: count }, (_, i): ApprovedPlan["externalOperations"][number] => ({
      id: ("skills-" + i) as never,
      componentId: component.value,
      kind: "skill-install",
      command: ["npx", "--yes", "autoskills"],
      origin: "https://github.com/midudev/autoskills",
      destination: safe("skills/" + i),
      purpose: "install",
      usesNetwork: true,
      expectedFiles: withFiles ? [{ path: safe("skills/" + i + "/README.md"), size: 5, sha256: sha("ready")! }] : [],
    }));
    const unsigned = { ...base, fileChanges: [], externalOperations };
    const planHash = calculatePlanHash(unsigned);
    const ids = externalOperations.map((o) => o.id);
    return {
      ...unsigned,
      planHash,
      approval: { ...approval, planHash, networkOperations: ids },
      approvedFileChangeIds: [],
      approvedExternalOperationIds: ids,
    };
  };
  const operationFor = (i: number): TransactionOperation => {
    const item = { operationId: "skills-" + i, destination: safe("skills/" + i) };
    return {
      prepare: async () => ok(item),
      verify: async () => ok(undefined),
      commit: async () => ok({ ...item, created: true }),
      rollback: async () => ok(undefined),
    };
  };
  it("skips exact external artifacts, rejects missing handlers and retries a rolled back run", async () => {
    const fileSystem = new FakeFileSystem();
    const plan = externalPlan(2, true);
    fileSystem.seed("skills/0/README.md", "ready");
    const operations = new Map<string, TransactionOperation>();
    const engine = new PersistentTransactionEngine({ fileSystem, operations });
    expect((await engine.apply(plan, signal)).errors[0]).toContain("No approved operation");
    operations.set("skills-1", operationFor(1));
    expect(await engine.apply(plan, signal)).toMatchObject({ status: "committed", applied: ["skills-1"], skipped: ["skills-0"] });
    expect((await engine.apply(plan, signal)).errors[0]).toContain("diario");
  });
  it.each(["ok", "failure", "exception"])("runs compensation for a partial commit and retains unresolved effects (%s)", async (mode) => {
    const fileSystem = new FakeFileSystem();
    const first = operationFor(0);
    const rollback = vi.fn<TransactionOperation["rollback"]>(async () => {
      if (mode === "exception") throw Error("rollback threw");
      return mode === "ok" ? ok(undefined) : err({ message: "cannot revert" } as never);
    });
    const second: TransactionOperation = {
      ...operationFor(1),
      commit: async () => {
        throw Error("commit interrupted");
      },
    };
    const operations = new Map([
      ["skills-0", { ...first, rollback }],
      ["skills-1", second],
    ]);
    const engine = new PersistentTransactionEngine({ fileSystem, operations });
    const plan = externalPlan(2);
    const result = await engine.apply(plan, signal);
    expect(rollback).toHaveBeenCalledWith(expect.objectContaining({ operationId: "skills-0" }));
    expect(result.errors).toContain("commit interrupted");
    expect(result.status).toBe("incomplete");
    expect((await engine.apply(plan, signal)).errors[0]).toContain("pendiente");
  });
  it.each(["prepare", "commit"])("refuses a mismatched %s identity", async (stage) => {
    const op = operationFor(0);
    const operations = new Map([["skills-0", { ...op, [stage]: operationFor(1)[stage as "prepare" | "commit"] }]]);
    const result = await new PersistentTransactionEngine({ fileSystem: new FakeFileSystem(), operations }).apply(externalPlan(1), signal);
    expect(result.errors[0]).toMatch(/does not match|no coincide/);
    expect(result.applied).toEqual([]);
  });
  it("persists managed state after a write and refuses a failed state load", async () => {
    const fileContents = new Map([["file:demo", new TextEncoder().encode("new")]]);
    const save = vi.fn().mockResolvedValue(ok(undefined));
    const load = vi
      .fn()
      .mockResolvedValueOnce(err({ message: "unreadable" }))
      .mockResolvedValue(ok(undefined));
    const fs = new FakeFileSystem();
    const engine = new PersistentTransactionEngine({ fileSystem: fs, fileContents, stateStore: { save, load } });
    const plan = planFor("new", "create");
    expect((await engine.apply(plan, signal)).errors).toContain("unreadable");
    expect(save).not.toHaveBeenCalled();
    expect((await engine.apply(plan, signal)).status).toBe("committed");
    expect(save).toHaveBeenCalledOnce();
  });
  it("rejects a missing source for modification or changed bytes during prepare", async () => {
    const fileSystem = new FakeFileSystem();
    const engine = new PersistentTransactionEngine({
      fileSystem,
      fileContents: new Map([["file:demo", new TextEncoder().encode("wrong")]]),
    });
    expect((await engine.apply(planFor("new", "modify", sha("old")), signal)).errors[0]).toMatch(/precondition/);
    expect((await engine.apply(planFor("new", "create"), signal)).status).toBe("rolled-back");
    expect(await fileSystem.exists(safe(".kiro/prompts/demo.md"))).toBe(false);
  });
});

it.each(["cancel", "drift", "wrong-write"])("preserves user content on %s during a transaction", async (mode) => {
  const fs = new FakeFileSystem();
  const controller = new AbortController();
  const plan = planFor("approved", "create");
  const change = plan.fileChanges[0]!;
  const bytes = new TextEncoder().encode("approved");
  class ChangedOperation extends ContentFileOperation {
    override async verify(prepared: Parameters<ContentFileOperation["verify"]>[0]) {
      if (mode === "cancel") controller.abort();
      if (mode === "drift") fs.seed(change.destination, "independent");
      return super.verify(prepared);
    }
    override async commit(prepared: Parameters<ContentFileOperation["commit"]>[0]) {
      const receipt = await super.commit(prepared);
      if (mode === "wrong-write") fs.seed(change.destination, "independent");
      return receipt;
    }
  }
  const engine = new PersistentTransactionEngine({
    fileSystem: fs,
    operations: new Map([[change.id, new ChangedOperation(fs, change, bytes)]]),
  });
  const result = await engine.apply(plan, controller.signal);
  expect(result.status).not.toBe("committed");
  if (mode === "cancel") expect(await fs.exists(change.destination)).toBe(false);
  else expect(new TextDecoder().decode(await fs.read(change.destination))).toBe("independent");
});
