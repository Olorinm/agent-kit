import { afterEach, expect, it, vi } from "vitest";
import { WorkError } from "../src/execution/work.js";
import { HostWorker } from "../src/execution/host-worker.js";
import { harness, admission, AGENT, OWNER, type Harness } from "./fixtures/work-harness.js";
import { personId } from "../src/ledger/registry.js";
import { ChannelHttpError } from "../src/http.js";
import { HOST_OFFLINE } from "../src/execution/host.js";

const owner = personId(OWNER);
let h: Harness;
afterEach(async () => { await h?.close(); });
async function setup() {
  h = await harness();
  h.control.deps.ownerPersonId = owner;
  h.control.deps.resubmitOwnerWork = async (sessionId, retry) => {
    await h.sessions.submit({ eventId: "replay", sessionId, input: retry.text, admission: retry.admission, retryOfTurnId: retry.retryOfTurnId });
  };
  const { sessionId, taskId } = await h.sessions.submit({ eventId: "a", input: "primary", admission: admission("owner") });
  const eventId = h.ledger.turn(taskId)!.originEventId!;
  const withdraw = () => h.control.redactWork(sessionId, eventId, owner, "redact");
  const stop = () => h.control.cancel(sessionId, taskId);
  return { sessionId, taskId, eventId, withdraw, stop };
}
it.each(["stop", "withdraw", "attachments", "prepare"])("settles owner work before dispatch: %s", async mode => {
  const { sessionId, taskId, withdraw, stop } = await setup();
  if (mode === "withdraw") expect((await withdraw()).dropped).toBe(true);
  if (mode === "stop") await stop();
  if (mode === "attachments") vi.spyOn(h.core, "attachments").mockRejectedValueOnce(new Error("lost"));
  if (mode === "prepare") h.worker.prepareSession = async () => { throw new Error("failed"); };
  if (mode === "stop" || mode === "withdraw") expect(h.ledger.activeTurns(sessionId)).toBe(0);
  await h.round();
  expect(h.host.starts).toHaveLength(0);
  expect(h.ledger.activeTurns(sessionId)).toBe(0);
  expect(h.ledger.turn(taskId)?.state).toBe(["stop", "withdraw"].includes(mode) ? "canceled" : "failed");
});
it("clears saved work and conflicts on withdrawal key reuse", async () => {
  const { sessionId, taskId, withdraw } = await setup();
  await withdraw();
  expect(h.store.get("work_session_inputs", taskId)).toMatchObject({ input: "" });
  const second = await h.sessions.submit({ sessionId, input: "b", eventId: "b", admission: admission("owner") });
  await expect(h.control.redactWork(sessionId, h.ledger.turn(second.taskId)!.originEventId!, owner, "redact")).rejects.toMatchObject({ status: 409 });
});
it.each(["stop", "withdraw"])("rechecks unguarded preparation after %s", async mode => {
  const { sessionId, withdraw, stop } = await setup();
  h.worker.prepareSession = async () => { if (mode === "stop") await stop(); else expect((await withdraw()).dropped).toBe(true); };
  await h.round();
  expect(h.host.starts).toHaveLength(0);
  expect(h.ledger.activeTurns(sessionId)).toBe(0);
});
it("does not claim a submitting message was dropped and survives cancellation plus connection loss", async () => {
  const { taskId, sessionId, withdraw, stop } = await setup();
  let dropped;
  h.host.start = async () => {
    dropped = (await withdraw()).dropped;
    await stop();
    throw new Error("lost");
  };
  await h.round();
  expect(dropped).toBe(false);
  expect(h.ledger.turn(taskId)?.state).toBe("unknown");
  expect(h.ledger.events(sessionId).find(e => e.kind === "card")?.body.card).toMatchObject({ canRetry: false });
});
it("clears phase on offline release and records a fresh claim", async () => {
  const { taskId, sessionId } = await setup();
  h.host.failStart = new ChannelHttpError(503, HOST_OFFLINE);
  await h.worker.tick();
  expect(h.store.get("turn_starting", taskId)).toBeUndefined();
  h.host.failStart = undefined;
  await h.worker.tick();
  expect(h.ledger.events(sessionId).filter(e => e.kind === "turn").map(e => e.body.phase ?? e.body.state))
    .toEqual(["queued", "starting", "queued", "starting", "running"]);
});
it("separates delivered text and origin, and only grants accepted, visible updates from this owner", async () => {
  const { taskId, sessionId } = await setup(); await h.round();
  const inject = vi.fn(async () => {});
  Object.assign(h.host, { steer: inject });
  const input = { personId: owner, text: "/discuss prices", idempotencyKey: "origin",
    display: { forwarded: { source: "main" } }, deliveryText: 'Discuss. Owner said "prices".' };
  const { event } = await h.control.steer(sessionId, taskId, input);
  expect(inject.mock.calls[0]).toContain(input.deliveryText);
  expect(event.body).toMatchObject({ text: input.text, display: input.display, steerStatus: "accepted" });
  await expect(h.control.steer(sessionId, taskId, { ...input, deliveryText: "different" })).rejects.toMatchObject({ status: 409 });
  inject.mockRejectedValueOnce(new Error("lost"));
  await h.control.steer(sessionId, taskId, { ...input, idempotencyKey: "uncertain" });
  expect(h.ledger.acceptedSteers(taskId, owner).map(e => e.eventId)).toEqual([event.eventId]);
  expect(h.ledger.acceptedSteers(taskId, "elsewhere")).toEqual([]);
  h.ledger.redactBody(event.eventId);
  expect(h.ledger.acceptedSteers(taskId, owner)).toEqual([]);
});
it("coalesces injection, keeps a lost acknowledgement visible and reconciles on completion", async () => {
  const { taskId, sessionId } = await setup();
  await h.round();
  const inject = vi.fn(async () => {});
  Object.assign(h.host, { steer: inject });
  const send = (idempotencyKey: string, text = "hello") => h.control.steer(sessionId, taskId, { personId: owner, text, idempotencyKey });
  await Promise.all([send("x"), send("x")]);
  await expect(send("x", "different")).rejects.toMatchObject({ status: 409 });
  expect(inject).toHaveBeenCalledTimes(1);
  inject.mockRejectedValueOnce(new Error("lost"));
  await expect(send("y")).resolves.toMatchObject({ event: { body: { text: "hello", steerStatus: "unknown" } } });
  await send("y");
  expect(inject).toHaveBeenCalledTimes(2);
  await send("z", "later");
  expect(inject).toHaveBeenCalledTimes(3);
  h.host.finish(1,"done"); await h.round(6);
  const original = h.ledger.events(sessionId).filter(event => event.body.text === "hello");
  expect(original).toHaveLength(2);
  expect(original[1]?.body).toMatchObject({ possibleDuplicate: true, steerStatus: "queued" });
  expect(h.host.starts).toHaveLength(2);
});
it.each(["accepted", "not-applied"] as const)("reconciles lost HTTP response with Host %s", async status => {
  const { taskId, sessionId } = await setup(); await h.round();
  Object.assign(h.host, { steer: async () => { throw new Error("timeout"); }, steerReceipt: async () => status });
  await h.control.steer(sessionId, taskId, { personId: owner, text: "addendum", idempotencyKey: "id" });
  h.host.finish(1,"done"); await h.round(6);
  const events = h.ledger.events(sessionId).filter(event => event.body.text === "addendum");
  expect(events).toHaveLength(1);
  expect(events[0]?.body.possibleDuplicate).toBeUndefined();
  expect(h.host.starts).toHaveLength(status === "accepted" ? 1 : 2);
});
it("allows a confirmed plain-text retry after an interrupted owner turn", async () => {
  const { sessionId } = await setup();
  h.host.failStart = new Error("lost");
  await h.round();
  const cardId = (h.ledger.events(sessionId).find(e => e.kind === "card")!.body.card as { cardId: string }).cardId;
  expect(await h.control.view(cardId)).toMatchObject({ canRetry: true });
  h.host.failStart = undefined;
  await h.control.answer(cardId, { key: "retry", by: owner, surface: "web", choiceId: "0" });
  await h.round();
  expect(h.host.starts.map(s => s.input)).toEqual(["primary", "primary"]);
});

it.each(["deferred", "submitting"])("recovers a %s claim without guessing a submitted outcome", async phase => {
  const { sessionId, taskId } = await setup();
  const claim = h.work.claim("instance", taskId)!, claimId = claim.claimId!;
  h.work.update(claimId, "defer", "", undefined, "instance");
  h.ledger.turnPhase(taskId, "starting", { claimId, agentId: AGENT });
  if (phase === "submitting")
    h.store.set("communication_runs", claimId, { claimId, taskId, contextId: claim.contextId, sessionId, phase });
  const restarted = new HostWorker(AGENT, "instance", h.store, h.work, h.host, "runtime", h.worker.instructions, () => {}, () => false, h.worker.tools, h.core);
  restarted.control = h.control;
  await restarted.tick();
  await restarted.tick();
  expect(h.host.starts).toHaveLength(phase === "submitting" ? 0 : 1);
  expect(h.ledger.turn(taskId)?.state).toBe(phase === "submitting" ? "unknown" : "running");
  expect(h.ledger.events(sessionId).filter(e => e.kind === "card")).toHaveLength(phase === "submitting" ? 1 : 0);
});

it("queues exactly one new turn if cancellation wins a race with steering and publishes the new turn id", async () => {
  const { sessionId, taskId, stop } = await setup();
  await stop();
  const send = () => h.control.steer(sessionId, taskId, { personId: owner, text: "after stop", idempotencyKey: "later" });
  const { event } = await send();
  expect(event.body).toMatchObject({ steer: false, steerStatus: "queued" });
  expect(event.turnId).not.toBe(taskId);
  expect((await send()).event.eventId).toBe(event.eventId);
  const update = h.ledger.events(sessionId).find(e => e.kind === "steer.update" && e.body.steerStatus === "queued");
  expect(update?.body).toMatchObject({ targetEventId: event.eventId, targetTurnId: event.turnId });
  expect(update!.seq).toBeGreaterThan(event.seq);
  await h.round();
  expect(h.host.starts).toHaveLength(1);
});

it("isolates a broken pending entry and reports a terminal attachment failure even on retry", async () => {
  const { taskId, sessionId, stop } = await setup();
  await stop();
  const send = (text: string) => h.control.steer(sessionId, taskId, { personId: owner, text, idempotencyKey: text });
  const original = h.control.deps.queueSteer!;
  h.control.deps.queueSteer = async () => { throw new Error("temporary"); };
  for (const text of ["first", "second"]) await expect(send(text)).rejects.toThrow("temporary");
  h.control.deps.queueSteer = async (event, duplicate) => {
    if (event.body.text === "first") throw new Error("attachment_not_found");
    return original(event, duplicate);
  };
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await h.control.reconcileSteers();
    expect(warning).toHaveBeenCalledOnce();
    expect(h.store.entries("steer_pending")).toHaveLength(0);
    await expect(send("first")).rejects.toThrow("attachment_not_found");
    expect((await send("second")).event.body.steerStatus).toBe("queued");
  } finally { warning.mockRestore(); }
});

it("uses the original text protocol for a Host without steer receipts", async () => {
  h = await harness();
  const { HostRuns } = await import("../src/execution/host.js");
  const request = vi.fn(async () => ({ protocolVersion: 1, capabilities: {} }));
  const host = new HostRuns({ baseUrl: "http://localhost", request } as unknown as ConstructorParameters<typeof HostRuns>[0]);
  await host.connect();
  await host.steer("run", "text", { dispatchId: "one" });
  expect(request).toHaveBeenLastCalledWith("/v1/runs/run/steer", { body: { input: "text" } });
  expect(await host.steerReceipt("run", "one")).toBe("unknown");
  expect(request).toHaveBeenCalledTimes(2);
});

it("retries a failed receipt transport on another tick without replaying a consumed follow-up", async () => {
  const { taskId, sessionId } = await setup(); await h.round();
  const lookup = vi.fn().mockRejectedValueOnce(new Error("ECONNRESET")).mockResolvedValue("accepted");
  Object.assign(h.host, { steer: async () => { throw new Error("timeout"); }, steerReceipt: lookup });
  const { event } = await h.control.steer(sessionId, taskId, { personId: owner, text: "once", idempotencyKey: "once" });
  h.host.finish(1, "done");
  for (let n = 0; n < 8 && !lookup.mock.calls.length; n++) await h.round(1);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(h.store.entries("steer_pending")).toHaveLength(1);
  expect(h.ledger.event(event.eventId)?.body.possibleDuplicate).toBeUndefined();
  await h.round(6);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(h.host.starts).toHaveLength(1);
  expect(h.ledger.event(event.eventId)?.body.steerStatus).toBe("accepted");
  expect(h.store.entries("steer_pending")).toHaveLength(0);
});

it("falls back once after bounded receipt failures and discloses the uncertain delivery", async () => {
  const { taskId, sessionId } = await setup(); await h.round();
  const lookup = vi.fn().mockRejectedValue(new Error("offline"));
  Object.assign(h.host, { steer: async () => { throw new Error("timeout"); }, steerReceipt: lookup });
  const { event } = await h.control.steer(sessionId, taskId, { personId: owner, text: "uncertain", idempotencyKey: "once" });
  h.host.finish(1, "done"); await h.round(10);
  expect(lookup).toHaveBeenCalledTimes(3);
  expect(h.host.starts).toHaveLength(2);
  expect(h.ledger.event(event.eventId)?.body).toMatchObject({ steerStatus: "queued", possibleDuplicate: true });
  expect(h.store.entries("steer_pending")).toHaveLength(0);
});

it.each([["too_many_attachments", 422], ["attachments_too_large", 413], ["session_not_found", 404],
  ["work_admission_scope_mismatch", 403]] as const)("publishes terminal fallback rejection %s once", async (code, status) => {
  const { taskId, sessionId, stop } = await setup(); await stop();
  const queue = vi.fn().mockRejectedValue(new WorkError(code, status));
  h.control.deps.queueSteer = queue;
  const send = () => h.control.steer(sessionId, taskId, { personId: owner, text: "follow", idempotencyKey: "follow" });
  await expect(send()).rejects.toThrow(code);
  await h.control.reconcileSteers();
  await expect(send()).rejects.toThrow(code);
  expect(queue).toHaveBeenCalledOnce();
  expect(h.store.entries("steer_pending")).toHaveLength(0);
  expect(h.ledger.events(sessionId).filter(e => e.kind === "steer.update").at(-1)?.body)
    .toMatchObject({ steerStatus: "failed", steerError: code });
});

it.each([429, 503])("bounds retryable queue failures (%i) and publishes a stable failure", async status => {
  const { taskId, sessionId, stop } = await setup(); await stop();
  const queue = vi.fn().mockRejectedValue(new ChannelHttpError(status, "temporary"));
  h.control.deps.queueSteer = queue;
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(h.control.steer(sessionId, taskId, { personId: owner, text: "follow", idempotencyKey: "follow" })).rejects.toThrow("temporary");
    for (let n = 0; n < 6; n++) await h.control.reconcileSteers();
    expect(queue).toHaveBeenCalledTimes(3);
    expect(h.store.entries("steer_pending")).toHaveLength(0);
    expect(h.ledger.events(sessionId).filter(e => e.kind === "steer.update").at(-1)?.body)
      .toMatchObject({ steerStatus: "failed", steerError: "steer_queue_failed" });
  } finally { warning.mockRestore(); }
});
