import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpenClawAgent,
  OpenClawGatewayClient,
  OpenClawGatewayError,
} from "../dist/openclaw/index.js";
import { MemoryBindingStore, FileBindingStore } from "../dist/index.js";
import { createNativeRuntime } from "../dist/service/index.js";
import { startOpenClawFixture } from "./fixtures/openclaw-gateway.mjs";
const request = {
  sessionId: "product-session",
  instructions: "Stable",
  context: "Current context",
  input: "hello",
  model: "provider/model",
};
test("OpenClaw preserves protocol inventories without refusing hidden compatibility methods", async (t) => {
  const gateway = await startOpenClawFixture({
    features: {
      methods: ["sessions.list"],
      events: ["chat"],
      capabilities: ["native-test-capability"],
    },
  });
  const client = new OpenClawGatewayClient(gateway);
  t.after(async () => {
    client.close();
    await gateway.close();
  });
  assert.equal(client.supportsMethod("sessions.list"), undefined);
  await client.ensureConnected();
  assert.equal(client.protocol, 4);
  assert.equal(client.serverVersion, "2026.10.3");
  assert.deepEqual(client.events, ["chat"]);
  assert.deepEqual(client.capabilities, ["native-test-capability"]);
  assert.equal(client.supportsMethod("sessions.list"), true);
  assert.equal(client.supportsMethod("sessions.resolve"), undefined);
  assert.deepEqual(
    await client.request("sessions.resolve", {
      key: "test",
      allowMissing: true,
    }),
    { ok: false, key: "test" },
  );
  assert.equal(
    gateway.calls.some((call) => call.method === "sessions.resolve"),
    true,
  );
  assert.deepEqual(await client.request("sessions.list", {}), { sessions: [] });
});

test("OpenClaw rejects mismatched handshakes and preserves native structured refusal metadata", async (t) => {
  const mismatch = await startOpenClawFixture({ protocol: 5 });
  const wrong = new OpenClawGatewayClient(mismatch);
  t.after(async () => {
    wrong.close();
    await mismatch.close();
  });
  await assert.rejects(wrong.ensureConnected(), /protocol_mismatch/);
  const native = {
    code: "UNAVAILABLE",
    message: "gateway draining",
    details: { reason: "draining" },
    retryable: true,
    retryAfterMs: 2000,
  };
  const gateway = await startOpenClawFixture({
    rpcError: { method: "sessions.list", error: native },
  });
  const client = new OpenClawGatewayClient(gateway);
  t.after(async () => {
    client.close();
    await gateway.close();
  });
  await assert.rejects(client.request("sessions.list", {}), (error) => {
    assert.ok(error instanceof OpenClawGatewayError);
    for (const key of Object.keys(native))
      assert.deepEqual(error[key], native[key]);
    assert.equal(error.method, "sessions.list");
    return true;
  });
});

test("OpenClaw uses the session fast-mode setting and sends the workspace through agent", async (t) => {
  const gateway = await startOpenClawFixture();
  const agent = new OpenClawAgent(gateway);
  t.after(async () => {
    agent.close();
    await gateway.close();
  });
  for (const fastMode of [true, false, "auto", "ultrafast"]) {
    const events = await Array.fromAsync(agent.run({ ...request, fastMode }));
    assert.equal(events.at(-1).outcome.status, "completed");
  }
  assert.deepEqual(
    gateway.calls
      .filter((c) => c.method === "sessions.patch" && "fastMode" in c.params)
      .map((c) => c.params.fastMode),
    [true, false, "auto", "ultrafast"],
  );
  const turns = gateway.calls.filter(c => c.method === "agent");
  assert.equal(turns.length, 4);
  for (const turn of turns) assert.equal(turn.params.extraSystemPrompt, request.instructions);

});
test("OpenClaw native forks survive restart and retain configuration checks across nested forks", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-fork-bindings-"));
  const gateway = await startOpenClawFixture();
  const bindings = new FileBindingStore(directory);
  let agent = new OpenClawAgent({ ...gateway, bindings });
  t.after(async () => {
    agent.close();
    await gateway.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 10 });
  });
  const run = async (input) => {
    const events = await Array.fromAsync(agent.run({ ...request, ...input }));
    return {
      outcome: events.at(-1).outcome,
      binding: events.find((e) => e.type === "session.bound"),
    };
  };
  assert.equal((await run({})).outcome.status, "completed");
  const child = await agent.sessions.fork(request.sessionId, "child", {
    entryId: "entry-1",
  });
  agent.close();
  agent = new OpenClawAgent({
    ...gateway,
    bindings: new FileBindingStore(directory),
  });
  const resumed = await run({ sessionId: "child" });
  assert.equal(
    resumed.outcome.status,
    "completed",
    JSON.stringify(resumed.outcome),
  );
  assert.equal(resumed.binding.threadId, child.nativeSessionId);
  const grandchild = await agent.sessions.fork("child", "grandchild", {
    entryId: "entry-1",
  });
  assert.equal(
    (await run({ sessionId: "grandchild" })).binding.threadId,
    grandchild.nativeSessionId,
  );
  assert.equal((await run({ sessionId: "child", instructions: "Changed" })).binding.threadId, child.nativeSessionId);
  for (const changed of [
    { sessionKey: "another-key" },
  ]) {
    assert.equal(
      (await run({ sessionId: "child", ...changed })).outcome.error,
      "session_storage_changed",
    );
  }
});
test("OpenClaw correlates early events and overlapping agent/chat streams without replaying stale history", async () => {
  const gateway = await startOpenClawFixture(),
    agent = new OpenClawAgent(gateway);
  try {
    const events = await Array.fromAsync(agent.run(request));
    assert.equal(events.at(-1).outcome.status, "completed");
    assert.equal(
      events.find((e) => e.type === "model.response").text,
      "native reply",
    );
    assert.equal(
      events
        .filter((e) => e.type === "assistant.delta")
        .map((e) => e.text)
        .join(""),
      "native reply",
    );
    const empty = await Array.fromAsync(
      agent.run({ ...request, input: "EMPTY" }),
    );
    assert.equal(
      empty.some((e) => e.type === "model.response"),
      false,
    );
    assert.equal(
      gateway.calls.some((c) => c.method === "chat.history"),
      false,
    );
  } finally {
    agent.close();
    await gateway.close();
  }
});
test("OpenClaw native plugin scopes product tools, deduplicates calls, rejects edits and reopens native keys", async () => {
  const gateway = await startOpenClawFixture(),
    bindings = new MemoryBindingStore();
  let agent = new OpenClawAgent({ ...gateway, bindings }),
    calls = 0,
    allow = false;
  const tools = [
    {
      name: "host.edit_document",
      description: "Edit",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      async execute() {
        calls++;
        return {
          success: allow,
          contentItems: [
            { type: "inputText", text: allow ? "saved" : "rejected" },
          ],
        };
      },
    },
  ];
  try {
    const first = await Array.fromAsync(
      agent.run({ ...request, input: "TOOL", tools }),
    );
    assert.equal(
      first.at(-1).outcome.status,
      "completed",
      JSON.stringify(first.at(-1)),
    );
    assert.equal(calls, 1);
    assert.match(
      first.find((e) => e.type === "model.response").text,
      /rejected/,
    );
    const key = first.find((e) => e.type === "session.bound").threadId;
    agent.close();
    allow = true;
    agent = new OpenClawAgent({ ...gateway, bindings });
    const second = await Array.fromAsync(
      agent.run({ ...request, input: "TOOL", tools }),
    );
    assert.equal(
      second.at(-1).outcome.status,
      "completed",
      JSON.stringify(second.at(-1)),
    );
    assert.equal(calls, 2);
    assert.equal(second.find((e) => e.type === "session.bound").threadId, key);
    assert.equal(second.find((e) => e.type === "session.bound").resumed, true);
  } finally {
    agent.close();
    await gateway.close();
  }
});
test("OpenClaw product image results remain native image blocks outside text-only catalog wrappers", async () => {
  const gateway = await startOpenClawFixture();
  const agent = new OpenClawAgent(gateway);
  try {
    const events = await Array.fromAsync(
      agent.run({
        ...request,
        input: "TOOL",
        tools: [
          {
            name: "picture",
            description: "Return an image",
            inputSchema: { type: "object" },
            execute: async () => ({
              success: true,
              contentItems: [
                { type: "inputImage", imageUrl: "data:image/png;base64,AAH/" },
              ],
            }),
          },
        ],
      }),
    );
    assert.equal(events.at(-1).outcome.status, "completed");
    assert.deepEqual(
      JSON.parse(events.find((e) => e.type === "model.response").text),
      [{ type: "image", mimeType: "image/png", data: "AAH/" }],
    );
  } finally {
    agent.close();
    await gateway.close();
  }
});

test("OpenClaw unknown cancellation blocks another turn on the same native producer", async () => {
  const gateway = await startOpenClawFixture({ ignoreCancel: true }),
    agent = new OpenClawAgent({ ...gateway, cancellationGraceMs: 20 });
  try {
    const controller = new AbortController();
    let result;
    for await (const e of agent.run({
      ...request,
      input: "HANG",
      signal: controller.signal,
    })) {
      if (e.type === "session.bound") setTimeout(() => controller.abort(), 20);
      if (e.type === "turn.finished") result = e.outcome;
    }
    assert.equal(result.status, "cancelled");
    assert.equal(result.outcomeUnknown, true);
    const retry = await Array.fromAsync(agent.run(request));
    assert.match(retry.at(-1).outcome.error, /outcome_unresolved/);
    assert.equal(
      gateway.calls.filter((c) => c.method === "agent").length,
      1,
    );
  } finally {
    agent.close();
    await gateway.close();
  }
});
test("OpenClaw product tools fail explicitly without the native plugin", async () => {
  const gateway = await startOpenClawFixture({ pluginEnabled: false }),
    agent = new OpenClawAgent(gateway);
  try {
    const events = await Array.fromAsync(
      agent.run({
        ...request,
        tools: [
          {
            name: "edit_document",
            description: "Edit",
            inputSchema: { type: "object" },
          },
        ],
      }),
    );
    assert.equal(events.at(-1).outcome.status, "failed");
    assert.equal(
      gateway.calls.some((c) => c.method === "agent"),
      false,
    );
  } finally {
    agent.close();
    await gateway.close();
  }
});

test("OpenClaw persists the canonical native key and refuses to recreate deleted native history", async () => {
  const gateway = await startOpenClawFixture({ canonicalize: true }),
    bindings = new MemoryBindingStore();
  let agent = new OpenClawAgent({ ...gateway, bindings });
  try {
    const first = await Array.fromAsync(
      agent.run({ ...request, sessionKey: "product-key" }),
    );
    assert.equal(first.at(-1).outcome.status, "completed");
    assert.equal(
      first.find((e) => e.type === "session.bound").threadId,
      "agent:main:product-key",
    );
    agent.close();
    agent = new OpenClawAgent({ ...gateway, bindings });
    const next = await Array.fromAsync(
      agent.run({ ...request, sessionKey: "product-key" }),
    );
    assert.equal(next.at(-1).outcome.status, "completed");
    gateway.deleteSession("agent:main:product-key");
    const before = gateway.calls.length;
    const missing = await Array.fromAsync(
      agent.run({ ...request, sessionKey: "product-key" }),
    );
    assert.match(missing.at(-1).outcome.error, /native_session_missing/);
    assert.equal(
      gateway.calls
        .slice(before)
        .some((c) => ["sessions.patch", "chat.send", "agent"].includes(c.method)),
      false,
    );
  } finally {
    agent.close();
    await gateway.close();
  }
});

for (const ignoreCancel of [false, true]) {
  test(`OpenClaw error after abort requires a native cancellation receipt (${ignoreCancel})`, async () => {
    const gateway = await startOpenClawFixture({
      cancelStatus: "error",
      ignoreCancel,
    });
    const agent = new OpenClawAgent({ ...gateway, cancellationGraceMs: 40 });
    try {
      const controller = new AbortController();
      const events = [];
      for await (const event of agent.run({
        ...request,
        method: "agent",
        input: "HANG",
        signal: controller.signal,
      })) {
        events.push(event);
        if (event.type === "session.bound")
          setTimeout(() => controller.abort(), 20);
      }
      assert.equal(events.at(-1).outcome.status, "cancelled");
      assert.equal(events.at(-1).outcome.outcomeUnknown === true, ignoreCancel);
      assert.equal(
        events.filter((event) => event.type === "turn.finished").length,
        1,
      );
      assert.equal(
        gateway.calls.filter((call) => call.method === "chat.abort").length,
        1,
      );
    } finally {
      agent.close();
      await gateway.close();
    }
  });
}

test("Gateway questions require owner opt-in and correlate, deduplicate and cancel private inputs", { timeout: 10000 }, async t => {
  const gateway = await startOpenClawFixture();
  const off = new OpenClawAgent(gateway);
  const background = [], asked = [];
  const agent = new OpenClawAgent({ ...gateway, questionInput: true,
    onSessionNotification: (_, method) => background.push(method) });
  t.after(async () => { off.close(); agent.close(); await gateway.close(); });
  await off.client.ensureConnected();
  await agent.client.ensureConnected();
  const [disabled, enabled] = gateway.calls.filter(row => row.method === "connect");
  assert.ok(disabled.params.caps.includes("no-question-input"));
  assert.ok(!enabled.params.caps.includes("no-question-input"));
  const onInteraction = async interaction => {
    asked.push(interaction);
    return { answers: { choices: ["a", "b"] } };
  };
  for (const input of ["QUESTION", "SECRET QUESTION"]) {
    const events = await Array.fromAsync(agent.run({ ...request, input, onInteraction }));
    assert.equal(events.at(-1).outcome.status, "completed");
    assert.ok(!events.some(e => e.notification?.method?.startsWith("question.")));
  }
  assert.equal(asked.length, 1);
  assert.equal(asked[0].kind, "questions");
  assert.equal(asked[0].questions[0].id, "choices");
  assert.equal(asked[0].questions[0].options[0].value, "a");
  const replies = gateway.calls.filter(row => row.method === "question.resolve");
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[0].params.answers, { answers: { choices: ["a", "b"] } });
  assert.equal(replies[1].params.cancel, true);
  assert.ok(!background.includes("question.requested"));
});

test("HTTP question support follows owner opt-in and the connected Gateway inventory", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "gateway-questions-"));
  const gateway = await startOpenClawFixture({
    features: { methods: ["question.resolve"], events: ["question.requested"] },
  });
  t.after(async () => { await gateway.close(); await rm(cwd, { recursive: true, force: true }); });
  for (const questionInput of [false, true]) {
    const runtime = createNativeRuntime({
      id: "gateway", kernel: "openclaw", cwd, options: { url: gateway.url, token: gateway.token, questionInput },
    }, cwd);
    try {
      const live = await runtime.discover();
      assert.equal(live.capabilities.features["interactions.questions"].status, questionInput ? "supported" : "unsupported");
      assert.equal(runtime.capabilities.features["interactions.questions"].status, questionInput ? "conditional" : "unsupported");
    } finally { await runtime.close(); }
  }
});

test("OpenClaw reads the bound session only, and never uses its budget or a stale total as occupancy", async t => {
  for (const totalTokensFresh of [true, false]) {
    const gateway = await startOpenClawFixture({occupancy:{contextTokens:200000, totalTokens:4321, totalTokensFresh, title:"private"}});
    const agent = new OpenClawAgent(gateway);
    t.after(async () => { agent.close(); await gateway.close(); });
    const events = await Array.fromAsync(agent.run(request));
    const usage = events.find(e => e.type === "usage" && e.scope === "session");
    assert.equal(usage.contextSize,200000);
    assert.equal(usage.contextUsed,totalTokensFresh ? 4321 : undefined);
    assert.equal(usage.native.title,undefined);
  }
});

test("disconnect during agent.wait fails the active OpenClaw run without waiting for the slice", { timeout: 7000 }, async () => {
  const gateway = await startOpenClawFixture({});
  const agent = new OpenClawAgent({ ...gateway, waitSliceMs: 60000 });
  let closed;
  const monitor = setInterval(() => {
    if (!closed && gateway.calls.some(call => call.method === "agent.wait")) closed = gateway.close();
  }, 5);
  try {
    const events = [];
    for await (const event of agent.run({ ...request, method: "agent", input: "HANG" })) events.push(event);
    assert.ok(closed);
    assert.equal(events.at(-1).outcome.status, "failed");
    assert.equal(events.filter(event => event.type === "turn.finished").length, 1);
  } finally {
    clearInterval(monitor);
    agent.close();
    await (closed ?? gateway.close());
  }
});
