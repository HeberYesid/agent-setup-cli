import { expect, it, vi } from "vitest";
import { calculatePlanHash, ok, err, type ChangePlan, type ExternalOperation, type Sha256 } from "../src/domain/index.js";
import { ApprovedEffectGate, recoverTransaction, type ApprovedEffectRequest } from "../src/application/session/approved-effects.js";
import { createInteractiveSessionCoordinator } from "../src/application/session/interactive-session.js";
import type { EffectPorts } from "../src/application/session/effect-ports.js";

const operation: ExternalOperation = {
  id: "skills" as never,
  componentId: "skills" as never,
  kind: "skill-install",
  command: ["npx", "--yes", "autoskills"],
  origin: "https://github.com/midudev/autoskills",
  destination: "skills" as never,
  purpose: "install",
  usesNetwork: true,
  expectedFiles: [],
};
const unsigned: Omit<ChangePlan, "planHash"> = {
  schemaVersion: 1,
  runId: "run1" as never,
  root: "/virtual" as never,
  mode: "manual",
  confirmedStackDigest: "a".repeat(64) as Sha256,
  createdAt: "2025-01-01T00:00:00.000Z",
  fileChanges: [],
  externalOperations: [operation],
  warnings: [],
};
const hash = calculatePlanHash(unsigned);
const plan = { ...unsigned, planHash: hash };
const request: ApprovedEffectRequest = {
  plan,
  displayedHash: hash,
  approval: { decision: "approved", hash },
  decisions: { planHash: hash, globalApproved: true, conflicts: {}, networkOperations: [operation.id], incompatibleComponents: [] },
};
const command = { command: "npx-autoskills" as const, args: [], cwd: plan.root };
const applyCommand = { kind: "apply-approved-plan" as const, hash };
const signal = new AbortController().signal;
const setup = () => {
  const apply = vi.fn().mockResolvedValue({ status: "committed", errors: [] });
  const recover = vi.fn().mockResolvedValue({ status: "restored" });
  const runApproved = vi.fn().mockResolvedValue(ok({ exitCode: 0 }));
  const network = vi.fn().mockResolvedValue(ok(Uint8Array.of(1)));
  const emit = vi.fn();
  const ports = {
    filesystem: { apply, recover },
    process: { runApproved },
    network: { request: network },
    events: { emit },
    clock: { now: () => plan.createdAt },
  } as unknown as EffectPorts;
  const gate = new ApprovedEffectGate(ports.filesystem, ports.process, ports.network);
  return { gate, ports, apply, recover, runApproved, network, emit };
};

it("denies stale, changed, conflicted and missing approvals before any effect", async () => {
  const { gate, apply, runApproved, network } = setup();
  const invalid: ApprovedEffectRequest[] = [
    { ...request, plan: undefined },
    { ...request, plan: { ...plan, mode: "auto" } as ChangePlan },
    { ...request, approval: { decision: "conflicted", hash } },
    { ...request, approval: { decision: "rejected", hash } },
    { ...request, decisions: { ...request.decisions, planHash: unsigned.confirmedStackDigest } },
    { ...request, decisions: { ...request.decisions, networkOperations: [] } },
  ];
  for (const bad of invalid) {
    expect(gate.verify(bad).ok).toBe(false);
    expect((await gate.apply(bad, signal)).ok).toBe(false);
    expect((await gate.runExternal(bad, operation, command)).ok).toBe(false);
    expect((await gate.requestNetwork(bad, operation)).ok).toBe(false);
  }
  for (const invalidOperation of [
    { ...operation, id: "outside" as never },
    { ...operation, origin: "other" },
  ]) {
    expect((await gate.runExternal(request, invalidOperation, command)).ok).toBe(false);
    expect((await gate.requestNetwork(request, invalidOperation)).ok).toBe(false);
  }
  for (const call of [apply, runApproved, network]) expect(call).not.toHaveBeenCalled();
});

it("binds the exact approval and signal to each permitted effect and propagates failure", async () => {
  const { gate, ports, runApproved, network, recover } = setup();
  const consent = { planHash: hash, operationId: operation.id, approved: true };
  expect(await gate.runExternal(request, operation, command, signal)).toEqual(ok({ exitCode: 0 }));
  expect(runApproved).toHaveBeenCalledWith(command, consent, signal);
  expect(await gate.requestNetwork(request, operation, signal)).toEqual(ok(Uint8Array.of(1)));
  expect(network).toHaveBeenCalledWith(operation, consent, signal);
  const failure = err({ message: "offline" });
  runApproved.mockResolvedValueOnce(failure);
  network.mockResolvedValueOnce(failure);
  expect(await gate.runExternal(request, operation, command)).toMatchObject({ ok: false, error: { message: "offline" } });
  expect(await gate.requestNetwork(request, operation)).toMatchObject({ ok: false, error: { message: "offline" } });
  const journal = { runId: plan.runId } as never;
  expect(await recoverTransaction(ports.filesystem, journal)).toEqual(ok({ status: "restored" }));
  expect(recover).toHaveBeenCalledWith(journal);
});

it("serializes pending stages and records only redacted results", async () => {
  const { ports, emit } = setup();
  const calls: string[] = [];
  const session = createInteractiveSessionCoordinator({
    ports,
    runId: plan.runId,
    runStage: async (stage) => {
      calls.push(stage);
      await Promise.resolve();
      calls.push("done");
      return ok({});
    },
    runRecovery: async () => ok({}),
  });
  await Promise.all([
    session.execute({ kind: "run-stage", stage: "inspect" }, signal),
    session.execute({ kind: "run-stage", stage: "review" }),
  ]);
  expect(calls).toEqual(["inspect", "done", "review", "done"]);
  expect(await session.execute({ kind: "recover", controlId: "resume" })).toMatchObject({
    events: [{ operationId: "recover:resume", result: { ok: true } }],
  });
  expect(session.outcome).toEqual({});
  expect(emit).toHaveBeenCalledTimes(3);
  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({ redacted: true, runId: plan.runId, context: { operation: "stage:inspect" } }),
  );
  expect(await session.execute({ kind: "none" })).toEqual({ events: [] });
  await session.execute({ kind: "exit", reason: "cancelled" });
  expect(session.exitReason).toBe("cancelled");
});

it("fails closed when recovery or approval is unavailable and keeps queue usable", async () => {
  const { ports, apply } = setup();
  const session = createInteractiveSessionCoordinator({
    ports,
    runStage: async () => {
      throw new Error("unavailable");
    },
  });
  await expect(session.execute({ kind: "run-stage", stage: "review" })).rejects.toThrow("unavailable");
  for (const action of [applyCommand, { kind: "recover" as const, controlId: "restore" }]) {
    expect(await session.execute(action)).toMatchObject({ events: [{ result: { ok: false, error: { code: "UNKNOWN_ACTION" } } }] });
  }
  expect(apply).not.toHaveBeenCalled();
});

it("rechecks approval at execution and preserves the journal when recovery is needed", async () => {
  const { ports, apply, emit } = setup();
  let current: ApprovedEffectRequest = { ...request, plan: undefined };
  const session = createInteractiveSessionCoordinator({
    ports,
    runStage: async () => ok({}),
    runId: plan.runId,
    approvalRequest: () => current,
  });
  expect(await session.execute(applyCommand)).toMatchObject({ events: [{ result: { ok: false, error: { code: "APPROVAL_STALE" } } }] });
  expect(apply).not.toHaveBeenCalled();
  current = request;
  expect(await session.execute(applyCommand, signal)).toMatchObject({ events: [{ result: { ok: true } }] });
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ planHash: hash }), signal);
  const journal = { runId: plan.runId };
  apply
    .mockResolvedValueOnce({ status: "incomplete", journal, errors: ["interrupted"] })
    .mockResolvedValueOnce({ status: "rolled-back", errors: [] });
  for (const recoverability of ["manual-review", "rollback"]) {
    expect(await session.execute(applyCommand)).toMatchObject({ events: [{ result: { ok: false, error: { recoverability } } }] });
    if (recoverability === "manual-review") expect(session.outcome).toEqual({ journal });
  }
  expect(emit).toHaveBeenCalledTimes(4);
});
