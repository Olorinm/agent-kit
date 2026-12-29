import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { MemoryBindingStore, SessionManager } from "../dist/index.js";
import { CodexAgent } from "../dist/codex/index.js";
import { ClaudeAgent } from "../dist/claude/index.js";
import { PiAgent } from "../dist/pi/index.js";
import { AcpAgent } from "../dist/acp/index.js";
import { OpenClawAgent } from "../dist/openclaw/index.js";
import { InMemorySessionStore } from "@anthropic-ai/claude-agent-sdk";
import { modelRuntime, fixture, model } from "./fixtures/pi-stream.mjs";
import { startOpenClawFixture } from "./fixtures/openclaw-gateway.mjs";
import { command, base, outcome } from "./fixtures/native-turn.mjs";

test("session manager never drops a binding on unsupported/failed deletion and blocks concurrent native mutations", async () => {
  const bindings = new MemoryBindingStore();
  await bindings.set("s", { threadId: "native", fingerprint: "f" });
  const unsupported = new SessionManager(bindings, () => false, {});
  await assert.rejects(unsupported.delete("s"), /unsupported/);
  assert.ok(await bindings.get("s"));
  let release;
  const ready = new Promise((r) => (release = r));
  const manager = new SessionManager(bindings, () => false, {
    fork: async () => {
      await ready;
      return "fork-native";
    },
    delete: async () => {
      throw Error("denied");
    },
  });
  const fork = manager.fork("s", "target");
  await assert.rejects(manager.delete("s"), /busy/);
  assert.throws(() => manager.assertIdle("target"), /busy/);
  release();
  await fork;
  assert.equal((await bindings.get("target")).threadId, "fork-native");
  await assert.rejects(manager.delete("s"), /denied/);
  assert.ok(await bindings.get("s"));
});

test("Codex/ACP/OpenClaw native session RPCs preserve history and fork identities", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-host-management-"));
  const gateway = await startOpenClawFixture();
  const agents = [
    new CodexAgent(command("codex-server")),
    new AcpAgent({ ...command("acp-server"), cwd, compaction: "kimi" }),
    new OpenClawAgent(gateway),
  ];
  t.after(async () => {
    for (const a of agents) await a.close();
    await gateway.close();
  });
  for (const a of agents) {
    const e = await Array.fromAsync(a.run({ ...base, cwd }));
    assert.equal(outcome(e).status, "completed", JSON.stringify(outcome(e)));
    const history = await a.sessions.history("s", { cwd });
    assert.equal(history.source, "native");
    assert.ok(history.items.length);
    assert.ok((await a.sessions.list({ cwd })).items.length);
    const fork = await a.sessions.fork("s", "fork", {
      cwd,
      ...(a instanceof OpenClawAgent ? { entryId: "entry-1" } : {}),
    });
    assert.notEqual(
      fork.nativeSessionId,
      e.find((v) => v.type === "session.bound").threadId,
    );
    const continued = await Array.fromAsync(
      a.run({ ...base, cwd, sessionId: "fork" }),
    );
    assert.equal(
      outcome(continued).status,
      "completed",
      JSON.stringify(outcome(continued)),
    );
    assert.equal(
      continued.find((v) => v.type === "session.bound").threadId,
      fork.nativeSessionId,
    );
    assert.equal((await a.sessions.delete("fork", { cwd })).deleted, true);
    assert.equal(
      (await a.sessions.bindings()).some((v) => v.sessionId === "fork"),
      false,
    );
  }
});

test("Pi native durable history/list/fork and policy callback use the shared interfaces", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-host-pi-common-"));
  const agent = new PiAgent({ cwd, model, modelRuntime, streamFn: fixture([]) });
  t.after(() => agent.close());
  let called = 0,
    approvals = 0;
  const events = await Array.fromAsync(
    agent.run({
      ...base,
      cwd,
      input: "call edit",
      tools: [
        {
          name: "edit",
          description: "Edit",
          inputSchema: { type: "object" },
          execute: async () => {
            called++;
            return { success: true, contentItems: [] };
          },
        },
      ],
      onInteraction: async (request) => {
        approvals++;
        assert.equal(request.kind, "approval");
        return { choice: "deny" };
      },
    }),
  );
  assert.equal(outcome(events).status, "completed");
  assert.equal(called, 0);
  assert.ok(approvals);
  assert.ok((await agent.sessions.history("s")).items.length);
  assert.ok((await agent.sessions.list()).items.length);
  await agent.sessions.fork("s", "fork");
  assert.ok((await agent.sessions.history("fork")).items.length);
  await assert.rejects(agent.sessions.delete("fork"), /unsupported/);
});

test("Claude session management uses the actual SDK store operations, including native deletion", async (t) => {
  const cwd = await realpath(
      await mkdtemp(join(tmpdir(), "agent-host-claude-store-")),
    ),
    nativeId = randomUUID(),
    messageId = randomUUID();
  const store = new InMemorySessionStore(),
    bindings = new MemoryBindingStore();
  await store.append(
    { projectKey: cwd.replace(/[^a-zA-Z0-9]/g, "-"), sessionId: nativeId },
    [
      {
        type: "user",
        uuid: messageId,
        parentUuid: null,
        sessionId: nativeId,
        cwd,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "native history" },
      },
    ],
  );
  await bindings.set("s", { threadId: nativeId, fingerprint: "f" });
  const agent = new ClaudeAgent({ bindings, native: { sessionStore: store } });
  await assert.rejects(agent.sessions.archive("s"), /native_session_store_archive_unsupported/);
  t.after(() => agent.close());
  assert.ok((await agent.sessions.history("s", { cwd })).items.length);
  const fork = await agent.sessions.fork("s", "fork", { cwd });
  assert.notEqual(fork.nativeSessionId, nativeId);
  assert.equal((await agent.sessions.delete("fork", { cwd })).deleted, true);
  assert.ok((await agent.sessions.history("s", { cwd })).items.length);
});
