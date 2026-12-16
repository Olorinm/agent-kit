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
it("coalesces injection and never retries a lost acknowledgement", async () => {
  const { taskId, sessionId } = await setup();
  await h.round();
  const inject = vi.fn(async () => {});
  Object.assign(h.host, { steer: inject });
  const send = (idempotencyKey: string, text = "hello") => h.control.steer(sessionId, taskId, { personId: owner, text, idempotencyKey });
  await Promise.all([send("x"), send("x")]);
  await expect(send("x", "different")).rejects.toMatchObject({ status: 409 });
  expect(inject).toHaveBeenCalledTimes(1);
  inject.mockRejectedValueOnce(new Error("lost"));
  await expect(send("y")).rejects.toMatchObject({ status: 503 });
  await expect(send("y")).rejects.toThrow("steer_outcome_unknown");
  expect(inject).toHaveBeenCalledTimes(2);
  for (const status of [401, 403, 409, 429, 503]) {
    inject.mockRejectedValueOnce(new ChannelHttpError(status, "conflict"));
    await expect(send(String(status))).rejects.toMatchObject({ status });
  }
  inject.mockRejectedValueOnce(new ChannelHttpError(409, "native_steering_unsupported"));
  expect(await send("unsupported")).toEqual({ status: "unsupported" });
  for (const [code, status] of [["steer_busy", "busy"], ["steer_not_applied", "not-applied"]] as const) {
    inject.mockRejectedValueOnce(new ChannelHttpError(409, code));
    expect(await send(code)).toEqual({ status });
    expect((await send(code)).status).toBe("accepted");
  }
  inject.mockRejectedValueOnce(new ChannelHttpError(503, "steer_not_applied"));
  await expect(send("ambiguous")).rejects.toMatchObject({ status: 503 });
  await expect(send("ambiguous")).rejects.toThrow("steer_outcome_unknown");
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
