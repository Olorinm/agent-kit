import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { MemoryBindingStore } from "../dist/index.js";
import { createNativeRuntime } from "../dist/service/index.js";
import { ClaudeAgent } from "../dist/claude/index.js";
import { createClaudeQueryFixture } from "./fixtures/claude-query.mjs";
import { base, outcome } from "./fixtures/native-turn.mjs";

test("Claude compact requires a native boundary and steer enters the open native input stream", async (t) => {
  let observed;
  const query = ({ prompt, options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      const iterator = prompt[Symbol.asyncIterator]();
      const initial = (await iterator.next()).value;
      yield {
        type: "system",
        subtype: "init",
        session_id: options.resume ?? options.sessionId,
      };
      if (String(initial.message.content).startsWith("/compact")) {
        yield {
          type: "system",
          subtype: "compact_boundary",
          session_id: options.resume,
        };
      } else if (initial.message.content === "steer") {
        yield { type: "system", subtype: "compact_boundary", session_id: options.resume };
        yield {
          type: "stream_event",
          event: {
            type: "content_block_delta",
            delta: { type: "text_delta", text: "ready" },
          },
        };
        observed = (await iterator.next()).value;
      }
      yield {
        ...(observed && { user_message_uuids: [observed.uuid] }),
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
      };
    },
  });
  const agent = new ClaudeAgent({ query });
  t.after(() => agent.close());
  assert.equal(
    outcome(
      await Array.fromAsync(agent.run({ ...base, mode: "compact", input: "" })),
    ).error,
    "session_not_found",
  );
  for await (const event of agent.run({ ...base, input: "steer" }))
    if (event.type === "assistant.delta") await agent.steer("s", "correction");
  assert.equal(observed.priority, "now");
  assert.equal(observed.message.content, "correction");
  assert.equal(
    outcome(
      await Array.fromAsync(agent.run({ ...base, mode: "compact", input: "" })),
    ).status,
    "completed",
  );
  const missing = new ClaudeAgent({ query: createClaudeQueryFixture() });
  t.after(() => missing.close());
  await Array.fromAsync(missing.run(base));
  assert.equal(
    outcome(
      await Array.fromAsync(
        missing.run({ ...base, mode: "compact", input: "" }),
      ),
    ).error,
    "compaction_not_confirmed",
  );
});

test("Claude native PDF blocks are preserved alongside images", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-host-pdf-"));
  let received;
  const query = ({ prompt, options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      received = (await prompt[Symbol.asyncIterator]().next()).value.message
        .content;
      yield { type: "system", subtype: "init", session_id: options.sessionId };
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
      };
    },
  });
  const runtime = createNativeRuntime(
    { id: "claude", kernel: "claude", cwd, options: { query } },
    cwd,
  );
  t.after(() => runtime.close());
  const events = await Array.fromAsync(
    runtime.run({
      ...base,
      runId: "pdf",
      signal: new AbortController().signal,
      mode: "turn",
      tools: [],
      onRequest: async () => undefined,
      attachments: [
        {
          name: "test.pdf",
          mediaType: "application/pdf",
          data: "JVBERg==",
          path: join(cwd, "test.pdf"),
        },
        {
          name: "test.png",
          mediaType: "image/png",
          data: "aGVsbG8=",
          path: join(cwd, "test.png"),
        },
      ],
    }),
  );
  assert.equal(outcome(events).status, "completed");
  assert.equal(
    received.find((c) => c.type === "document").source.data,
    "JVBERg==",
  );
  assert.equal(
    received.find((c) => c.type === "image").source.data,
    "aGVsbG8=",
  );
});

test("Claude native helpers use an explicitly configured native home without changing process environment", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-host-claude-home-"));
  const configured = join(cwd, "native-home"),
    previous = process.env.CLAUDE_CONFIG_DIR;
  const bindings = new MemoryBindingStore();
  const agent = new ClaudeAgent({ bindings, env: { CLAUDE_CONFIG_DIR: configured } });
  t.after(() => agent.close());
  assert.deepEqual((await agent.sessions.list({ cwd })).items, []);
  const threadId = randomUUID();
  const project = join(configured, "projects", (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(project, { recursive: true });
  const row = { type: "user", sessionId: threadId, uuid: randomUUID(), parentUuid: null, cwd,
    timestamp: new Date().toISOString(), message: { role: "user", content: "Test transcript" } };
  await writeFile(join(project, threadId + ".jsonl"), JSON.stringify(row) + "\n");
  await bindings.set("local", { threadId, fingerprint: "fixture" });
  await agent.sessions.rename("local", "test title");
  await agent.sessions.archive("local");
  const info = await agent.sessions.read("local", { cwd });
  assert.equal(info.customTitle, "test title");
  assert.equal(info.archived, true);
  await agent.sessions.archive("local", false);
  assert.ok(!(await agent.sessions.read("local", { cwd })).archived);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, previous);
});

for (const [reported, expected] of [[[], "steer_not_applied"], [undefined, "steer_outcome_unknown"]]) {
  test("Claude does not count eagerly drained input as consumption: " + expected, async t => {
    const query = ({ prompt, options }) => ({
      close() {},
      async *[Symbol.asyncIterator]() {
        const inputs = prompt[Symbol.asyncIterator]();
        await inputs.next();
        yield { type:"system", subtype:"init", session_id:options.sessionId };
        yield { type:"stream_event", event:{ type:"content_block_delta", delta:{type:"text_delta",text:"ready"} } };
        assert.equal((await inputs.next()).value.message.content, "correction");
        yield { type:"result", subtype:"success", is_error:false, result:"done", user_message_uuids:reported };
      },
    });
    const agent = new ClaudeAgent({query});
    t.after(() => agent.close());
    for await (const event of agent.run({...base, input:"start"})) {
      if (event.type === "assistant.delta") await assert.rejects(agent.steer("s","correction"),new RegExp(expected));
    }
  });
}
