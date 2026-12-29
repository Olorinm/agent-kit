import { afterEach, expect, it, vi } from "vitest";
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
  await expect(send("y")).resolves.toMatchObject({ event: { body: { text: "hello", delivery: "unknown" } } });
  await send("y");
  expect(inject).toHaveBeenCalledTimes(2);
  await send("z", "later");
  expect(inject).toHaveBeenCalledTimes(3);
  h.host.finish(1,"done"); await h.round(6);
  const original = h.ledger.events(sessionId).filter(event => event.body.text === "hello");
  expect(original).toHaveLength(2);
  expect(original[1]?.body).toMatchObject({ possibleDuplicate: true, delivery: "queued" });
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
