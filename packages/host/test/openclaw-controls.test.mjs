import test from "node:test";
import assert from "node:assert/strict";
import { OpenClawAgent } from "../dist/openclaw/index.js";
import { startOpenClawFixture } from "./fixtures/openclaw-gateway.mjs";
import { base, outcome } from "./fixtures/native-turn.mjs";

test("OpenClaw routes only session/run-scoped native command approvals and cancels pending handlers", async (t) => {
  const gateway = await startOpenClawFixture(),
    agent = new OpenClawAgent(gateway);
  t.after(async () => {
    agent.close();
    await gateway.close();
  });
  let calls = 0;
  const events = await Array.fromAsync(
    agent.run({
      ...base,
      input: "APPROVAL",
      onInteraction: async (request) => {
        calls++;
        assert.equal(request.kind, "approval");
        return { choice: "deny" };
      },
    }),
  );
  assert.equal(outcome(events).status, "completed");
  assert.equal(calls, 1);
  assert.equal(
    gateway.calls.filter((c) => c.method === "exec.approval.resolve").length,
    1,
  );
  const control = new AbortController();
  let signal;
  const cancelled = await Array.fromAsync(
    agent.run({
      ...base,
      sessionId: "cancel",
      input: "APPROVAL",
      signal: control.signal,
      onInteraction: async (_r, c) => {
        signal = c.signal;
        control.abort();
        return new Promise(() => {});
      },
    }),
  );
  assert.equal(outcome(cancelled).status, "cancelled");
  assert.equal(signal.aborted, true);
});

test("OpenClaw delivers steering while continuing to observe the original native run", async (t) => {
  const gateway = await startOpenClawFixture();
  const agent = new OpenClawAgent({ ...gateway, waitSliceMs: 20 });
  t.after(async () => {
    agent.close();
    await gateway.close();
  });
  const events = [];
  const pending = (async () => {
    for await (const e of agent.run({ ...base, input: "HANG" })) events.push(e);
  })();
  let result;
  for (let n = 0; n < 100; n++) {
    try {
      result = await agent.steer("s", "NEW INSTRUCTION");
      break;
    } catch (e) {
      if (e.message !== "run_not_found") throw e;
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  assert.ok(result?.runId);
  await pending;
  assert.equal(outcome(events).status, "completed");
  assert.equal(
    events.findLast((e) => e.type === "model.response").text,
    "NEW INSTRUCTION",
  );
  assert.ok(
    gateway.calls.some(c => c.method === "chat.send" && c.params.queueMode === "steer"),
  );
  assert.ok(
    gateway.calls.filter(c => c.method === "agent.wait").every(c => c.params.runId !== result.runId),
  );
});
