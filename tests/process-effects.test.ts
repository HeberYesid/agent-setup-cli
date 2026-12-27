import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { RegisteredAutoSkillsProcessAdapter } from "../src/infrastructure/process/autoskills-process.js";
import type { CanonicalPath, Sha256 } from "../src/domain/index.js";
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
const approval = { approved: true as const, planHash: "a".repeat(64) as Sha256, operationId: "skills" };
const request = { command: "npx-autoskills" as const, cwd: process.cwd() as CanonicalPath, args: [] };
const adapter = new RegisteredAutoSkillsProcessAdapter({ expectedPlanHash: approval.planHash, maxOutputBytes: 4 });
function child() {
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(proc as never);
  return proc;
}
it("blocks expired approvals and relative paths before invoking a child", async () => {
  expect((await adapter.runApproved(request, { ...approval, planHash: "b".repeat(64) as Sha256 })).ok).toBe(false);
  expect((await adapter.runApproved({ ...request, cwd: "relative" as CanonicalPath }, approval)).ok).toBe(false);
  expect(spawn).not.toHaveBeenCalled();
});
it("captures output only up to the shared size limit", async () => {
  const proc = child();
  const result = adapter.runApproved(request, approval);
  await vi.waitFor(() => expect(proc.listenerCount("close")).toBe(1), { timeout: 5000 });
  proc.stdout.emit("data", Buffer.from("ok"));
  proc.stderr.emit("data", Buffer.from("abcd"));
  proc.emit("close", null);
  expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
  expect(await result).toMatchObject({ ok: true, value: { stdout: "ok", stderr: "ab", truncated: true, exitCode: 1 } });
});
it("terminates the process after cancellation", async () => {
  const proc = child();
  const controller = new AbortController();
  const result = adapter.runApproved(request, approval, controller.signal);
  await vi.waitFor(() => expect(proc.listenerCount("close")).toBe(1), { timeout: 5000 });
  controller.abort();
  proc.emit("close", null);
  expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
  expect(await result).toMatchObject({ ok: true, value: { timedOut: true, exitCode: 1 } });
});
it("returns both immediate and asynchronous failures as process results", async () => {
  vi.mocked(spawn).mockImplementationOnce(() => {
    throw Error("sync");
  });
  expect(await adapter.runApproved(request, approval)).toMatchObject({ ok: true, value: { exitCode: 1, stderr: "sync" } });
  const proc = child();
  const result = adapter.runApproved(request, approval);
  await vi.waitFor(() => expect(proc.listenerCount("close")).toBe(1), { timeout: 5000 });
  proc.emit("error", Error("async"));
  proc.emit("close", 0);
  expect(await result).toMatchObject({ ok: true, value: { exitCode: 1, stderr: "async" } });
});
