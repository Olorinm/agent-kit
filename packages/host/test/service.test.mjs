import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createNativeRuntime,
  startAgentHostServer,
} from "../dist/service/index.js";
import { AgentHostClient } from "../dist/service/client.js";
import { modelRuntime, model, fixture as piStream } from "./fixtures/pi-stream.mjs";
import { startOpenClawFixture } from "./fixtures/openclaw-gateway.mjs";
import { createClaudeQueryFixture } from "./fixtures/claude-query.mjs";

const token = "service-test-owner-token";
const tool = {
  name: "edit_document",
  description: "Edit",
  inputSchema: { type: "object" },
};
async function fixture(t, options = {}) {
  const { configure, ...serverOptions } = options;
  const root = await mkdtemp(join(tmpdir(), "agent-host-http-"));
  let host;
  const launch = async () =>
    (host = await startAgentHostServer({
      runtimes: configure
        ? await configure(root)
        : [
            createNativeRuntime(
              {
                id: "codex",
                kernel: "codex",
                cwd: root,
                options: {
                  command: resolve("test/fixtures/codex-server.mjs"),
                  args: [],
                  cancellationGraceMs: 1_000,
                  requestTimeoutMs: 5_000,
                },
              },
              root,
            ),
          ],
      stateDirectory: root,
      token,
      ...serverOptions,
    }));
  await launch();
  t.after(async () => {
    await host.close();
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  const api = async (path, body, expected = 200, extra = {}) => {
    const response = await fetch(`${host.url}/v1${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  };
  return {
    root,
    api,
    host,
    client: () => new AgentHostClient({ baseUrl: host.url, token }),
    restart: async () => {
      await host.close();
      await launch();
    },
  };
}
async function until(read, predicate) {
  const end = Date.now() + 5_000;
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    assert.ok(Date.now() < end, "condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
test("adapter storage conflicts are definite rejections while other thrown outcomes stay unknown", async t => {
  const { api } = await fixture(t, { configure: cwd => [{
    id: "probe", kernel: "codex", cwd, configurationKey: "test", close() {},
    async *run(request) { throw new Error(request.input); },
  }] });
  for (const input of ["session_storage_changed", "transport_failure"]) {
    const run = await api("/runs", { sessionId: input, runtimeId: "probe", input }, 202);
    const result = await until(() => api("/runs/" + run.id), value => value.status !== "running");
    assert.equal(result.outcome.error, input);
    assert.equal(Boolean(result.outcome.outcomeUnknown), input !== "session_storage_changed");
  }
});

test("streaming deltas are live-only: completed items survive, deltas never evict them and are dropped at finish", async (t) => {
  // A live window of one transient event: every new delta evicts the previous one.
  const { api } = await fixture(t, { eventLimit: 1 });
  const run = await api("/runs", { sessionId: "durable", runtimeId: "codex", input: "hello" }, 202);
  await until(() => api(`/runs/${run.id}`), (value) => value.status !== "running");
  const page = await api(`/runs/${run.id}/events`);
  assert.equal(page.historyTruncated, false);
  assert.equal(page.liveGap, true);
  const kinds = page.events.map(({ event }) => event.type === "native.notification" ? event.notification.method : event.type);
  assert.ok(!kinds.some((kind) => kind === "assistant.delta" || kind.endsWith("/delta")), kinds.join());
  assert.ok(kinds.includes("item/started") && kinds.includes("item/completed"), kinds.join());
  const completed = page.events.find(({ event }) => event.notification?.params?.item?.id === "answer" && event.notification.method === "item/completed");
  assert.equal(completed.event.notification.params.item.text.includes("hello"), true);
  assert.equal(page.events.at(-1).event.type, "turn.finished");
  // Reading after the last dropped fragment reports no gap.
  assert.equal((await api(`/runs/${run.id}/events?after=${page.cursor}`)).liveGap, false);
});

test("only a running shell command can relay a product tool call, through its own run and broker", async (t) => {
  const { api, host, root } = await fixture(t);
  const appsTool = { name: "connected_apps", description: "Apps", inputSchema: { type: "object" }, timeoutMs: 30_000 };
  const run = await api("/runs", { sessionId: "relay", runtimeId: "codex", input: "relay-command", tools: [appsTool] }, 202);
  const started = await until(() => api(`/runs/${run.id}/events`), (page) => page.events.some(({ event }) =>
    event.notification?.method === "item/started" && event.notification.params.item.type === "commandExecution"));
  const threadId = started.events.find(({ event }) => event.notification?.method === "item/started").event.notification.params.threadId;
  const relay = (body) => fetch(`${host.url}/v1/relay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  // No owner token is needed, but the thread and call must be a command running now.
  assert.equal((await relay({ threadId, callId: "exec-other", tool: "connected_apps", input: {} })).status, 403);
  assert.equal((await relay({ threadId: "other-thread", callId: "exec-relay", tool: "connected_apps", input: {} })).status, 403);
  assert.equal((await relay({ threadId, callId: "exec-relay", tool: "not_offered", input: {} })).status, 404);
  const pending = relay({ threadId, callId: "exec-relay", tool: "connected_apps", input: { action: "tools" } });
  const { calls } = await until(() => api(`/runs/${run.id}/calls`), (value) => value.calls.length === 1);
  assert.equal(calls[0].name, "connected_apps");
  assert.deepEqual(calls[0].input, { action: "tools" });
  assert.equal(calls[0].nativeCallId, "relay:exec-relay:1");
  const result = { success: true, contentItems: [{ type: "inputText", text: "{\"status\":\"completed\",\"tools\":[]}" }] };
  await api(`/runs/${run.id}/calls/${calls[0].id}/result`, { result });
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).result, result);
  const events = (await api(`/runs/${run.id}/events`)).events.map(({ event }) => event);
  assert.ok(events.some((event) => event.type === "tool.started" && event.callId === "relay:exec-relay:1"));
  assert.ok(events.some((event) => event.type === "tool.finished" && event.callId === "relay:exec-relay:1"));
  writeFileSync(join(root, "relay-done"), "");
  await until(() => api(`/runs/${run.id}`), (value) => value.status !== "running");
  // Once the command finished, the same identity no longer relays.
  assert.equal((await relay({ threadId, callId: "exec-relay", tool: "connected_apps", input: {} })).status, 403);
});

test("a relay sent before Codex reports its command waits for the report instead of being refused", async (t) => {
  const { api, host, root } = await fixture(t);
  const appsTool = { name: "connected_apps", description: "Apps", inputSchema: { type: "object" }, timeoutMs: 30_000 };
  const run = await api("/runs", { sessionId: "relay-late", runtimeId: "codex", input: "relay-command-late", tools: [appsTool] }, 202);
  // The thread id is known from the run's session once the turn started; the command is not reported yet.
  const { thread } = await until(async () => ({ thread: (await api(`/runs/${run.id}/events`)).events.find(({ event }) => event.threadId)?.event.threadId }), (value) => value.thread);
  const response = fetch(`${host.url}/v1/relay`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ threadId: thread, callId: "exec-relay", tool: "connected_apps", input: { action: "tools" } }) });
  const { calls } = await until(() => api(`/runs/${run.id}/calls`), (value) => value.calls.length === 1);
  await api(`/runs/${run.id}/calls/${calls[0].id}/result`, { result: { success: true, contentItems: [{ type: "inputText", text: "ok" }] } });
  assert.equal((await response).status, 200);
  writeFileSync(join(root, "relay-done"), "");
  await until(() => api(`/runs/${run.id}`), (value) => value.status !== "running");
});

test("HTTP product tools remain scoped, duplicate results are idempotent, results survive restart", async (t) => {
  const { api, restart } = await fixture(t, { durableEventLimit: 3 });
  const input = {
    sessionId: "document",
    runtimeId: "codex",
    instructions: "Use product tools",
    tools: [tool],
    input: "duplicate-tool",
  };
  const run = await api("/runs", input, 202);
  await api("/runs", input, 409);
  const { calls } = await until(
    () => api(`/runs/${run.id}/calls`),
    (value) => value.calls.length,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "edit_document");
  const result = {
    success: true,
    contentItems: [{ type: "inputText", text: "Saved" }],
  };
  await api(`/runs/${run.id}/calls/${calls[0].id}/result`, { result });
  const done = await until(
    () => api(`/runs/${run.id}`),
    (value) => value.status !== "running",
  );
  assert.equal(done.status, "completed");
  assert.ok(done.answer);
  await api(`/runs/${run.id}/calls/${calls[0].id}/result`, { result });
  await api(
    `/runs/${run.id}/calls/${calls[0].id}/result`,
    { result: { success: false, contentItems: [] } },
    409,
  );
  assert.equal((await api(`/runs/${run.id}/events`)).historyTruncated, true);
  await restart();
  assert.deepEqual(await api(`/runs/${run.id}`), done);
  await api(`/runs/${run.id}/calls/${calls[0].id}/result`, { result });
  const next = await api("/runs", { ...input, input: "hello" }, 202);
  await until(
    () => api(`/runs/${next.id}`),
    (value) => value.status !== "running",
  );
  const changed = await api("/runs", { ...input, input: "hello", instructions: "Changed" }, 202);
  assert.equal(changed.sessionId, input.sessionId);
  const finished = await until(() => api(`/runs/${changed.id}`), value => value.status !== "running");
  assert.equal(finished.status, "completed");
  await api("/runs", { ...input, input: "hello", tools: [] }, 202);
});
test("HTTP cancellation closes pending calls and does not accept late tool results", async (t) => {
  const { api } = await fixture(t);
  const run = await api(
    "/runs",
    { sessionId: "cancel", runtimeId: "codex", input: "tool", tools: [tool] },
    202,
  );
  const { calls } = await until(
    () => api(`/runs/${run.id}/calls`),
    (value) => value.calls.length,
  );
  await api(`/runs/${run.id}/cancel`, {});
  const done = await until(
    () => api(`/runs/${run.id}`),
    (value) => value.status !== "running",
  );
  assert.equal(done.status, "cancelled", JSON.stringify(done.outcome));
  await api(
    `/runs/${run.id}/calls/${calls[0].id}/result`,
    { result: { success: true, contentItems: [] } },
    409,
  );
  assert.equal(
    (await api(`/runs/${run.id}/calls`)).calls[0].status,
    "cancelled",
  );
});

test("native approval and structured questions cross HTTP without losing native response shapes", async (t) => {
  const { client } = await fixture(t);
  const remote = await client().connect();
  const session = remote.session({
    sessionId: "interactions",
    runtimeId: "codex",
  });
  for (const input of ["approval", "question"]) {
    const task = await session.run(input);
    const result = await task.wait({
      pollMs: 20,
      signal: AbortSignal.timeout(5_000),
      onRequest: async (request, context) => {
        assert.ok(context.threadId);
        assert.ok(context.turnId);
        if (input === "approval") {
          assert.equal(request.method, "item/commandExecution/requestApproval");
          return { decision: "decline" };
        }
        assert.equal(request.method, "item/tool/requestUserInput");
        assert.equal(request.params.questions[0].id, "color");
        return { answers: { color: { answers: ["Blue"] } } };
      },
    });
    assert.equal(result.status, "completed");
    assert.match(result.answer, input === "approval" ? /decline/ : /Blue/);
  }
  const compact = await session.compact();
  assert.equal((await compact.wait({ pollMs: 20 })).status, "completed");
});

test("stopping observation keeps the run alive and re-observing the same task never repeats a pending handler", async (t) => {
  const { client } = await fixture(t);
  let finish,
    count = 0,
    started;
  const didStart = new Promise((resolve) => {
    started = resolve;
  });
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const task = await client()
    .session({
      sessionId: "observe",
      runtimeId: "codex",
      tools: [
        {
          ...tool,
          execute: async () => {
            count++;
            started();
            await pending;
            return { success: true, contentItems: [] };
          },
        },
      ],
    })
    .run("tool");
  const control = new AbortController();
  const first = task.wait({ signal: control.signal, pollMs: 20 });
  await didStart;
  control.abort(new Error("stop_observation"));
  await assert.rejects(first, /stop_observation/);
  assert.equal((await task.result()).status, "running");
  const second = task.wait({ signal: AbortSignal.timeout(5_000), pollMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(count, 1);
  finish();
  assert.equal((await second).status, "completed");
  assert.equal(count, 1);
});

test("expired product calls propagate deadlines and reject late success", async (t) => {
  const { client } = await fixture(t);
  let aborted = false;
  const task = await client()
    .session({
      sessionId: "deadline",
      runtimeId: "codex",
      tools: [
        {
          ...tool,
          // Leave room for HTTP polling on loaded Windows runners. The test
          // checks expiry/late-result rejection, not sub-100ms dispatch latency.
          timeoutMs: 1_000,
          execute: async (_input, { signal }) => {
            await new Promise((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener("abort", resolve, { once: true });
            });
            aborted = true;
            return { success: true, contentItems: [] };
          },
        },
      ],
    })
    .run("tool");
  await task.wait({ pollMs: 20, signal: AbortSignal.timeout(10_000) });
  assert.equal(aborted, true);
  const [call] = await task.client.calls(task.runId);
  assert.equal(call.status, "timed_out");
  await assert.rejects(
    task.client.resolveCall(task.runId, call.id, {
      success: true,
      contentItems: [],
    }),
    /call_not_pending/,
  );
});

test("HTTP authentication, origins, profile binding and file revision boundaries", async (t) => {
  const { api, host, client } = await fixture(t, { workspaceFiles: true });
  assert.equal((await fetch(`${host.url}/v1/health`)).status, 401);
  await api("/health", undefined, 403, { origin: "https://untrusted.example" });
  await api(
    "/runs",
    { sessionId: "s", runtimeId: "codex", input: "hello", command: "/bin/sh" },
    400,
  );
  const task = await client()
    .session({ sessionId: "files", runtimeId: "codex" })
    .run("hello");
  await task.wait({ pollMs: 20 });
  const written = await client().writeFile(
    "files",
    "notes/result.txt",
    "First",
    null,
  );
  assert.equal(
    (await client().readFile("files", "notes/result.txt")).content,
    "First",
  );
  await client().writeFile(
    "files",
    "notes/result.txt",
    "Second",
    written.revision,
  );
  await assert.rejects(
    client().writeFile("files", "notes/result.txt", "Stale", written.revision),
    /revision_conflict/,
  );
  await assert.rejects(
    client().readFile("files", "../outside"),
    /outside_root/,
  );
  assert.deepEqual(await client().listFiles("files", "notes"), [
    { path: "notes/result.txt", directory: false },
  ]);
  assert.equal((await client().inspect("codex")).available, true);
});

for (const kernel of [
  "codex",
  "claude",
  "pi",
  "opencode",
  "kimi",
  "agy",
  "dsh",
  "hermes",
  "openclaw",
]) {
  test(`${kernel} HTTP consumer approves, rejects and resumes the native binding after Host restart (fixture)`, async (t) => {
    const gateway =
      kernel === "openclaw" ? await startOpenClawFixture() : undefined;
    t.after(() => gateway?.close());
    const config = (root) => {
      const base = { id: kernel, kernel, cwd: root };
      if (kernel === "codex")
        return {
          ...base,
          options: {
            command: resolve("test/fixtures/codex-server.mjs"),
            args: [],
          },
        };
      if (["kimi", "opencode", "agy", "dsh", "hermes"].includes(kernel))
        return {
          ...base,
          options: {
            command: resolve("test/fixtures/acp-server.mjs"),
            args: [],
          },
        };
      if (kernel === "claude")
        return { ...base, options: { query: createClaudeQueryFixture() } };
      if (kernel === "pi")
        return {
          ...base,
          options: { model, modelRuntime, streamFn: piStream([], "edit_document") },
        };
      return { ...base, options: { url: gateway.url, token: gateway.token } };
    };
    const { client, restart } = await fixture(t, {
      configure: (root) => [createNativeRuntime(config(root), root)],
    });
    const prompt = {
      codex: "tool",
      claude: "fixture tool",
      pi: "call edit",
      opencode: "tool",
      kimi: "tool",
      agy: "tool",
      dsh: "tool",
      hermes: "tool",
      openclaw: "TOOL",
    }[kernel];
    let allows = true,
      edits = 0;
    const tools = [
      {
        ...tool,
        execute: async () => {
          if (allows) edits++;
          return {
            success: allows,
            contentItems: [
              { type: "inputText", text: allows ? "Saved" : "Rejected" },
            ],
          };
        },
      },
    ];
    const run = async () => {
      const task = await client()
        .session({ sessionId: "product", runtimeId: kernel, tools })
        .run(prompt);
      const events = [];
      const result = await task.wait({
        pollMs: 20,
        signal: AbortSignal.timeout(15_000),
        onEvent: ({ event }) => events.push(event),
      });
      assert.equal(result.status, "completed", JSON.stringify(result));
      return events;
    };
    const first = await run();
    assert.equal(edits, 1);
    const threadId = first.find(
      (event) => event.type === "session.bound",
    ).threadId;
    allows = false;
    await restart();
    const second = await run();
    assert.equal(edits, 1);
    const binding = second.find((event) => event.type === "session.bound");
    assert.equal(binding.resumed, true);
    assert.equal(binding.threadId, threadId);
    assert.equal(
      second.find((event) => event.type === "tool.finished").result.success,
      false,
    );
  });
}

test("HTTP attachments preserve binary bytes, reject oversized input and stay within the runtime workspace", async (t) => {
  let received;
  const { api, root } = await fixture(t, {
    workspaceFiles: true,
    configure: (cwd) => [
      {
        id: "media",
        kernel: "fixture",
        cwd,
        configurationKey: "media-test",
        close() {},
        inputs: { attachments: true, images: "workspace" },
        async *run(input) {
          received = input;
          yield {
            type: "turn.finished",
            runId: input.runId,
            outcome: { status: "completed" },
          };
        },
      },
    ],
  });
  const data = Buffer.from([0, 255, 1, 128]).toString("base64");
  const run = await api(
    "/runs",
    {
      sessionId: "media",
      runtimeId: "media",
      input: "",
      attachments: [
        { name: "../../音频.bin", mediaType: "audio/octet-stream", data },
      ],
    },
    202,
  );
  await until(
    () => api(`/runs/${run.id}`),
    (value) => value.status === "completed",
  );
  const { relative, sep } = await import("node:path");
  const { realpath } = await import("node:fs/promises");
  const path = relative(
    await realpath(root),
    await realpath(received.attachments[0].path),
  );
  assert.ok(path.startsWith(join(".agent-host", "attachments", "media") + sep));
  const output = await api(
    `/sessions/media/files?encoding=base64&path=${encodeURIComponent(path)}`,
  );
  assert.equal(output.encoding, "base64");
  assert.equal(output.content, data);
  const { readFile, stat } = await import("node:fs/promises");
  assert.equal(
    await readFile(join(root, ".agent-host/.gitignore"), "utf8"),
    "*\n",
  );
  if (process.platform !== "win32")
    assert.equal(
      (await stat(received.attachments[0].path)).mode & 0o777,
      0o600,
    );
  await api(
    "/runs",
    {
      sessionId: "bad",
      runtimeId: "media",
      input: "",
      attachments: [
        { name: "bad", mediaType: "image/png", data: "not valid base64!" },
      ],
    },
    400,
  );
  await api(
    "/runs",
    {
      sessionId: "huge",
      runtimeId: "media",
      input: "",
      attachments: [
        {
          name: "big",
          mediaType: "application/octet-stream",
          data: Buffer.alloc(30 * 1024 * 1024 + 1).toString("base64"),
        },
      ],
    },
    400,
  );
});

test("HTTP image input reaches Claude's native multimodal prompt", async (t) => {
  const data = Buffer.from("image fixture").toString("base64");
  const { api } = await fixture(t, {
    configure: (root) => [
      createNativeRuntime(
        {
          id: "claude-image",
          kernel: "claude",
          cwd: root,
          options: { query: createClaudeQueryFixture() },
        },
        root,
      ),
    ],
  });
  const run = await api(
    "/runs",
    {
      sessionId: "image",
      runtimeId: "claude-image",
      input: "Describe",
      attachments: [{ name: "image.png", mediaType: "image/png", data }],
    },
    202,
  );
  const done = await until(
    () => api(`/runs/${run.id}`),
    (value) => value.status !== "running",
  );
  assert.equal(done.status, "completed");
  const blocks = JSON.parse(done.answer);
  assert.equal(blocks[1].type, "image");
  assert.equal(blocks[1].source.data, data);
  assert.equal(blocks[1].source.media_type, "image/png");
  const runtime = await api("/runtimes/inspect", { runtimeId: "claude-image" });
  assert.deepEqual(runtime.inputs, { attachments: true, images: "native" });
});
for (const kernel of ["codex", "opencode", "kimi", "pi", "openclaw"]) {
  test(`HTTP image input reaches ${kernel}'s native interface (fixture)`, async (t) => {
    const observed = [],
      data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC";
    const gateway =
      kernel === "openclaw" ? await startOpenClawFixture() : undefined;
    t.after(() => gateway?.close());
    const { api } = await fixture(t, {
      configure: (cwd) => [
        createNativeRuntime(
          {
            id: kernel,
            kernel,
            cwd,
            options:
              kernel === "pi"
                ? {
                    modelRuntime, model: { ...model, input: ["text", "image"] },
                    streamFn: piStream(observed),
                  }
                : kernel === "openclaw"
                  ? { url: gateway.url, token: "fixture" }
                  : {
                      command: process.execPath,
                      args: [
                        resolve(
                          `test/fixtures/${kernel === "codex" ? "codex" : "acp"}-server.mjs`,
                        ),
                      ],
                    },
          },
          cwd,
        ),
      ],
    });
    const run = await api(
      "/runs",
      {
        sessionId: "image",
        runtimeId: kernel,
        input: "Describe",
        attachments: [{ name: "image.png", mediaType: "image/png", data }],
      },
      202,
    );
    const done = await until(
      () => api(`/runs/${run.id}`),
      (value) => value.status !== "running",
    );
    assert.equal(done.status, "completed", JSON.stringify(done.outcome));
    if (kernel === "pi") {
      const input = observed
        .flatMap((entry) => entry.messages)
        .find(
          (message) =>
            message.role === "user" &&
            message.content.some((item) => item.type === "image"),
        );
      assert.equal(
        input.content.find((item) => item.type === "image").data,
        data,
      );
    } else if (kernel === "openclaw") {
      const input = gateway.calls.find((call) => call.method === "agent")
        .params.attachments[0];
      assert.equal(input.content, data);
      assert.equal(input.mimeType, "image/png");
    } else {
      const input = JSON.parse(done.answer).find(
        (item) => item.type === "image",
      );
      if (kernel === "codex")
        assert.equal(input.url, `data:image/png;base64,${data}`);
      else {
        assert.equal(input.data, data);
        assert.equal(input.mimeType, "image/png");
      }
    }
  });
}
test("HTTP binary writes preserve bytes and reject invalid data", async (t) => {
  const { client, api } = await fixture(t, { workspaceFiles: true });
  const session = client().session({ sessionId: "binary", runtimeId: "codex" });
  await (await session.run("hello")).wait({ pollMs: 20 });
  const data = Buffer.from([0, 255, 128]).toString("base64");
  const file = await client().writeBinaryFile(
    "binary",
    "results/image.png",
    data,
  );
  assert.equal(
    (await client().readBinaryFile("binary", file.path)).content,
    data,
  );
  await api(
    "/sessions/binary/files",
    { path: "bad.bin", encoding: "base64", content: "invalid!" },
    400,
  );
});
for (const kernel of ["claude", "pi", "opencode"]) {
  test(`HTTP tool image stays native through ${kernel}'s tool bridge (fixture)`, async (t) => {
    const observed = [],
      data = Buffer.from("tool-image").toString("base64");
    const { client } = await fixture(t, {
      configure: (cwd) => [
        createNativeRuntime(
          {
            id: kernel,
            kernel,
            cwd,
            options:
              kernel === "claude"
                ? { query: createClaudeQueryFixture() }
                : kernel === "pi"
                  ? {
                      modelRuntime, model: { ...model, input: ["text", "image"] },
                      streamFn: piStream(observed, "edit_document"),
                    }
                  : {
                      command: process.execPath,
                      args: [resolve("test/fixtures/acp-server.mjs")],
                    },
          },
          cwd,
        ),
      ],
    });
    const session = client().session({
      sessionId: "tool-image",
      runtimeId: kernel,
      tools: [
        {
          ...tool,
          outputSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
          execute: async () => ({
            success: true,
            structuredContent: { count: 1 },
            contentItems: [
              { type: "inputImage", imageUrl: `data:image/png;base64,${data}` },
            ],
          }),
        },
      ],
    });
    const events = [];
    const result = await (
      await session.run(
        { claude: "fixture tool", pi: "call edit", opencode: "tool" }[kernel],
      )
    ).wait({ pollMs: 20, onEvent: ({ event }) => events.push(event) });
    assert.equal(result.status, "completed", JSON.stringify(result.outcome));
    const content =
      kernel === "pi"
        ? observed.at(-1).messages.at(-1).content
        : JSON.parse(result.answer).content;
    assert.equal(content[0].type, "image");
    assert.equal(content[0].data, data);
    assert.equal(content[0].mimeType, "image/png");
    assert.deepEqual(events.find(event => event.type === "tool.finished").result.structuredContent, { count: 1 });
    if (kernel !== "pi") assert.deepEqual(JSON.parse(result.answer).structuredContent, { count: 1 });
    assert.equal(
      events.find((event) => event.type === "tool.finished").result
        .contentItems[0].imageUrl,
      `data:image/png;base64,${data}`,
    );
  });
}

test("runtime inspection says whether native input items and standalone tool output are accepted", async (t) => {
  const custom = (id, extra = {}) => ({
    id,
    kernel: "fixture",
    cwd: process.cwd(),
    configurationKey: `${id}-test`,
    close() {},
    async *run(input) {
      yield {
        type: "turn.finished",
        runId: input.runId,
        outcome: { status: "completed" },
      };
    },
    ...extra,
  });
  const { api, client } = await fixture(t, {
    configure: (cwd) => [
      createNativeRuntime(
        {
          id: "codex",
          kernel: "codex",
          cwd,
          options: {
            command: resolve("test/fixtures/codex-server.mjs"),
            args: [],
          },
        },
        cwd,
      ),
      createNativeRuntime({ id: "claude", kernel: "claude", cwd }, cwd),
      custom("plain"),
      custom("typed", { inputItems: true }),
    ],
  });
  const feature = async (runtimeId) =>
    (await api("/runtimes/inspect", { runtimeId })).capabilities.features[
      "input.nativeItems"
    ];
  assert.equal((await feature("codex")).status, "supported");
  assert.deepEqual(await feature("claude"), {
    status: "unsupported",
    reason: "host_not_integrated",
  });
  assert.deepEqual(await feature("plain"), {
    status: "unsupported",
    reason: "host_not_integrated",
  });
  assert.deepEqual(await feature("typed"), { status: "supported" });
  // The description and the submission gate agree: a runtime that reports it unsupported refuses both forms.
  const toolOutput = { namespace: "product", name: "delivery", output: "task" };
  assert.equal(
    (
      await api(
        "/runs",
        { sessionId: "refused", runtimeId: "plain", input: "", toolOutput },
        409,
      )
    ).error,
    "native_tool_output_unsupported",
  );
  assert.equal(
    (
      await api(
        "/runs",
        {
          sessionId: "refused",
          runtimeId: "plain",
          input: "task",
          inputItems: [{ type: "skill", name: "plan", path: "/skills/plan" }],
        },
        409,
      )
    ).error,
    "native_input_items_unsupported",
  );
  await api(
    "/runs",
    { sessionId: "accepted", runtimeId: "typed", input: "", toolOutput },
    202,
  );
  // The capability is part of the description only: a session's stored definition does not contain it.
  const [session] = await client().sessions();
  assert.deepEqual(
    { ...session, createdAt: "" },
    {
      id: "accepted",
      runtimeId: "typed",
      instructions: "",
      tools: [],
      configurationKey: "typed-test",
      createdAt: "",
    },
  );
});
test("compaction rejects attachments before creating a task or saving media", async (t) => {
  const { api, client, root } = await fixture(t);
  await api(
    "/runs",
    {
      sessionId: "compact-media",
      runtimeId: "codex",
      mode: "compact",
      input: "",
      attachments: [
        { name: "file", mediaType: "application/octet-stream", data: "AA==" },
      ],
    },
    400,
  );
  assert.deepEqual(await client().sessions(), []);
  const { access } = await import("node:fs/promises");
  await assert.rejects(access(join(root, ".agent-host/attachments")));
});

test("changing the owner's selectable settings keeps existing sessions; selections are still checked on each run", async (t) => {
  let limits = { effort: ["low"] };
  const keys = [];
  const { client, restart } = await fixture(t, {
    configure: (root) => {
      const runtime = createNativeRuntime(
        {
          id: "codex",
          kernel: "codex",
          cwd: root,
          model: "fixture",
          options: {
            command: resolve("test/fixtures/codex-server.mjs"),
            args: [],
            cancellationGraceMs: 1_000,
            requestTimeoutMs: 5_000,
          },
          limits,
        },
        root,
      );
      keys.push(runtime.configurationKey);
      return [runtime];
    },
  });
  const turn = async (sessionId, settings) => {
    const task = await client().start({
      runtimeId: "codex",
      sessionId,
      input: "hello",
      ...(settings ? { settings } : {}),
    });
    return (await task.wait({ pollMs: 5 })).status;
  };
  assert.equal(await turn("before"), "completed");
  await assert.rejects(turn("before", { effort: "high" }), /setting_not_allowed/);

  limits = { model: ["fixture", "native/second"], effort: ["low", "high"] };
  await restart();
  assert.equal(await turn("before"), "completed");
  assert.equal(await turn("before", { effort: "high" }), "completed");
  assert.equal(
    await turn("after", { model: "native/second", effort: "low" }),
    "completed",
  );
  await assert.rejects(turn("before", { effort: "xhigh" }), /setting_not_allowed/);
  await assert.rejects(turn("before", { command: "other" }), /setting_not_allowed/);

  limits = { model: ["fixture"], effort: ["low"] };
  await restart();
  assert.equal(await turn("before", { effort: "low" }), "completed");
  await assert.rejects(turn("after", { model: "native/second" }), /setting_not_allowed/);

  limits = undefined;
  await restart();
  assert.equal(await turn("after"), "completed");
  assert.equal(new Set(keys).size, 1, "the selectable list is not part of the configuration key");
  assert.equal(keys.length, 4);
});

test("a Codex thread keeps its selected model on subsequent turns", async (t) => {
  const { client } = await fixture(t, {
    configure: (root) => [
      createNativeRuntime(
        {
          id: "codex",
          kernel: "codex",
          cwd: root,
          model: "fixture",
          turn: { effort: "high" },
          options: {
            command: resolve("test/fixtures/codex-server.mjs"),
            args: [],
            cancellationGraceMs: 1_000,
            requestTimeoutMs: 5_000,
          },
          allowedSettings: {
            model: { values: ["fixture", "native/second"] },
            effort: { values: ["low", "high"] },
          },
        },
        root,
      ),
    ],
  });
  // The fixture, like Codex, keeps a turn's model for the thread's following turns.
  const turn = async (settings) => {
    const task = await client().start({
      runtimeId: "codex",
      sessionId: "one-thread",
      input: "turn-settings",
      ...(settings ? { settings } : {}),
    });
    return JSON.parse((await task.wait({ pollMs: 5 })).answer);
  };
  assert.deepEqual(await turn(), { model: "fixture", effort: "high" });
  assert.deepEqual(await turn({ model: "native/second", effort: "low" }), { model: "native/second", effort: "low" });
  assert.deepEqual(await turn(), { model: "native/second", effort: "high" });
});

test("a local session can relay only its enabled tool to its own active runtime", async (t) => {
  const release = new Map();
  const { api, host } = await fixture(t, { sessionRelayTools: ["connected_apps"],
    configure: (cwd) => ["claude", "dsh", "agy"].map(kernel => ({
      id: kernel, kernel, cwd, configurationKey: kernel, close() {},
      async *run({ runId, sessionId, signal }) {
        const done = new Promise(resolve => { release.set(sessionId, resolve); signal.addEventListener("abort", resolve, { once: true }); });
        yield { type: "session.bound", runId, threadId: "same-native-id", resumed: false };
        await done;
        yield { type: "turn.finished", runId, outcome: { status: "completed" } };
      },
    })),
  });
  const apps = { name: "connected_apps", description: "Apps", inputSchema: { type: "object" } };
  const start = async (runtimeId, sessionId, tools) => {
    const run = await api("/runs", { runtimeId, sessionId, input: "hello", tools }, 202);
    await until(() => api(`/runs/${run.id}/events`), page => page.events.some(e => e.event.type === "session.bound"));
    return run.id;
  };
  const relay = (kernel, threadId = "same-native-id", tool = "connected_apps") => fetch(`${host.url}/v1/relay`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ kernel, threadId, tool, input: { action: "tools" } }) });
  const lead = await start("claude", "lead", [apps]), backend = await start("dsh", "backend", [apps]);
  assert.equal((await relay("claude", "unknown")).status, 403);
  assert.equal((await relay("claude", "same-native-id", "other")).status, 403);
  await start("agy", "advisor", []);
  assert.equal((await relay("agy")).status, 404);
  const pending = relay("dsh");
  const { calls } = await until(() => api(`/runs/${backend}/calls`), data => data.calls.length);
  assert.equal((await api(`/runs/${lead}/calls`)).calls.length, 0);
  await api(`/runs/${backend}/calls/${calls[0].id}/result`, { result: { success: true, contentItems: [{ type: "inputText", text: "ok" }] } });
  assert.equal((await pending).status, 200);
  await start("claude", "second", [apps]);
  assert.equal((await relay("claude")).status, 403); // Duplicate native binding is ambiguous.
  for (const resolve of release.values()) resolve();
  await until(() => api(`/runs/${backend}`), data => data.status !== "running");
  assert.equal((await relay("dsh")).status, 403);
});


test("interactions stay open without affecting individual tool deadlines", async t => {
  const { TaskStore } = await import("../dist/service/store.js");
  const { CallBroker } = await import("../dist/service/calls.js");
  const dir = await mkdtemp(join(tmpdir(), "host-deadline-"));
  const store = new TaskStore(join(dir, "tasks.db"));
  const signal = new AbortController().signal;
  const broker = new CallBroker(store, "run", signal);
  const keepAlive = setInterval(() => {}, 500);
  t.after(async () => { clearInterval(keepAlive); broker.close(); store.close(); await rm(dir, { recursive: true }); });
  const context = { sessionId: "one", threadId: "thread", turnId: "turn", signal };
  const waiting = broker.interaction({ method: "item/tool/requestUserInput", params: {} }, context);
  const question = store.calls("run")[0];
  assert.equal(question.deadlineAt, null);
  broker.resolve(question.id, { answers: {} });
  assert.deepEqual(await waiting, { answers: {} });
  const pending = broker.interaction({ method: "exec.approval.requested", params: {} }, context);
  const approval = store.calls("run").find(call => call.name === "exec.approval.requested");
  assert.throws(() => broker.resolve(approval.id, { decision: "typo" }), /invalid_approval_decision/);
  assert.equal(store.call(approval.id).status, "pending");
  broker.resolve(approval.id, { decision: "deny" });
  assert.deepEqual(await pending, { decision: "deny" });
  const [tool] = broker.tools([{ name: "lookup", description: "Find", inputSchema: { type: "object" }, timeoutMs: 1000 }]);
  const running = tool.execute({}, context);
  const call = store.calls("run").find(call => call.name === "lookup");
  await new Promise(done => setTimeout(done, 30));
  broker.resolve(call.id, { success: true, contentItems: [] });
  assert.equal((await running).success, true);
});

test("session notifications survive restart and stay with an unambiguous bound session", async t => {
  let publish;
  const h = await fixture(t, { configure: () => [{
    id: "acp", kernel: "opencode", cwd: ".", configurationKey: "profile", sessions: {},
    setSessionNotificationHandler: handler => { publish = handler; },
    async *run({ runId, sessionId }) {
      yield { type: "session.bound", runId, threadId: sessionId === "alias" ? "first" : sessionId, resumed: false };
      publish(sessionId, "session/update", { text: "ordinary running update" });
      yield { type: "turn.finished", runId, outcome: { status: "completed" } };
    },
    close() {},
  }] });
  const run = async id => {
    const res = await h.api("/runs", { sessionId: id, runtimeId: "acp", input: "test" }, 202);
    await until(() => h.api("/runs/" + res.id), run => run.status !== "running");
  };
  const page = sessionId => h.api("/native-sessions", { runtimeId: "acp", sessionId, action: "background-events" });
  await run("first"); await run("second");
  const baseline = await h.api("/changes");
  publish("unbound", "session/update", { text: "unrelated" });
  publish("first", "session/update", { text: "late" });
  publish("second", "session/update", { text: "other" });
  assert.deepEqual(await h.api("/changes"), baseline);
  publish("first", "chat", { state: "delta" });
  assert.deepEqual(await h.api("/changes"), baseline);
  publish("first", "chat", { state: "final", runId: "background", message: { text: "complete" } });
  const cursor = await h.api(`/changes?epoch=${baseline.epoch}&after=${baseline.version}&waitMs=1000`);
  assert.equal(cursor.nativeVersion, baseline.nativeVersion + 1);
  assert.equal(cursor.workVersion, baseline.workVersion);
  assert.equal(cursor.nativeVersions.acp, cursor.nativeVersion);
  assert.ok(cursor.version > baseline.version);
  assert.deepEqual((await page("first")).events.map(row => row.event.params.state ?? row.event.params.text), ["late", "delta", "final"]);
  await h.restart();
  assert.equal((await page("second")).events[0].event.params.text, "other");
  await run("alias");
  publish("first", "session/update", { text: "ambiguous" });
  assert.deepEqual((await page("first")).events.map(row => row.event.params.state ?? row.event.params.text), ["late", "delta", "final"]);
});

test("workspace image tool output, steer receipts, conflicts and native reconciliation survive restart", async t => {
  const { createHash } = await import("node:crypto");
  const { Readable } = await import("node:stream");
  const { streamInput } = await import("../dist/service/files.js");
  const gate = Promise.withResolvers(), calls = [];
  let submitted;
  const { api, root, restart } = await fixture(t, { configure: cwd => [{
    id: "native", kernel: "codex", configurationKey: "fixture", cwd,
    inputs: { attachments: true, images: "native" }, inputItems: true,
    async *run(request) {
      submitted = request;
      await gate.promise;
      yield { type: "turn.finished", runId: request.runId, outcome: { status: "completed" } };
    },
    steerAttachments: true, steerTurnId: () => "turn",
    async steer(_session, input, dispatch, images) {
      calls.push({ input, dispatch, images });
      if (input === "saved" || input === "missed") throw new Error("lost_native_response");
    },
    sessions: { history: async () => ({ items: [{ id: "turn", status: "completed", items: ["original", "saved"].map(text =>
      ({ type: "userMessage", content: [{ type: "text", text }] })) }] }) },
    close() {},
  }] });
  t.after(() => gate.resolve());
  const bytes = Buffer.from("image-data"), sessionId = "session";
  const file = { attachmentId: "at_" + "A".repeat(26), name: "note.png", contentType: "image/png", size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") };
  await streamInput(root, sessionId, file, Readable.from([bytes]));
  const run = await api("/runs", { runtimeId: "native", sessionId, input: "", workspaceAttachments: [file],
    toolOutput: { name: "partners", output: JSON.stringify({ message: "read" }) } }, 202);
  try {
    await until(() => submitted, Boolean);
    const [text, image] = submitted.toolOutput.output;
    assert.equal(JSON.parse(text.text).message, "read");
    assert.deepEqual(image, { type: "input_image", image_url: "data:image/png;base64," + bytes.toString("base64") });
    assert.equal(submitted.attachments.length, 0);
    const path = "/runs/" + run.id + "/steer";
    const body = { dispatchId: "one", input: "look", workspaceAttachments: [file] };
    await api(path, body);
    await api(path, body);
    await api(path, { ...body, input: "different" }, 409);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].images[0].data, bytes.toString("base64"));
    for (const value of ["saved", "missed"]) await api(path, { dispatchId: value, input: value }, 500);
    gate.resolve();
    await until(() => api("/runs/" + run.id), row => row.status === "completed");
    await restart();
    for (const [receipt, status] of [["one","accepted"], ["saved","accepted"], ["missed","not-applied"], ["no-request","not-applied"]])
      assert.deepEqual(await api(path + "-receipt?dispatchId=" + receipt), { status });
    await api(path, body);
    assert.equal(calls.length, 3);
  } finally { gate.resolve(); }
});

test("Host changes are versioned, wake on terminal, cancel on close and reset on restart", async t => {
  const done = Promise.withResolvers();
  const { api, host, restart } = await fixture(t, { configure: cwd => [{
    id: "probe", kernel: "codex", cwd, configurationKey: "test", close() {},
    async *run({ runId }) { await done.promise; yield { type: "turn.finished", runId, outcome: { status: "completed" } }; },
  }] });
  assert.equal((await api("/health")).capabilities.changeWait, 1);
  const cursor = await api("/changes");
  const wait = c => api(`/changes?epoch=${c.epoch}&after=${c.version}&waitMs=20000`);
  await api("/runs", { sessionId: "s", runtimeId: "probe", input: "private text" }, 202);
  const changed = wait(cursor);
  done.resolve();
  const next = await changed;
  assert.ok(next.workVersion > cursor.workVersion);
  assert.deepEqual(next, { ...cursor, version: cursor.version + 1, workVersion: next.workVersion });
  assert.equal((await wait(cursor)).version, next.version);
  const pending = wait(next);
  await api("/health");
  await host.close();
  assert.deepEqual(await pending, next);
  await restart();
  assert.notEqual((await wait(next)).epoch, cursor.epoch);
});
test("only matching runtimes recover a ticket, keep the session busy and never resubmit", async t => {
  let started = 0;
  const finish = Promise.withResolvers();
  const { api, restart } = await fixture(t, { configure: cwd => [{
    id: "remote", kernel: "remote", cwd, configurationKey: "v1", close() {},
    async *run({ signal }) {
      started++;
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
    async *recover({ runId, sessionId }) {
      if (sessionId === "missing") throw Error("no_ticket");
      await finish.promise;
      yield { type: "model.response", runId, text: "reattached" };
      yield { type: "turn.finished", runId, outcome: { status: "completed" } };
    },
  }] });
  const submit = sessionId => api("/runs", { sessionId, runtimeId: "remote", input: "once" }, 202);
  const run = await submit("existing"), missing = await submit("missing");
  await restart();
  const read = id => until(() => api("/runs/" + id), r => r.status !== "running");
  assert.equal((await read(missing.id)).outcome.outcomeUnknown, true);
  assert.equal((await api("/health")).activeRuns, 1);
  await api("/runs", { sessionId: "existing", runtimeId: "remote", input: "again" }, 409);
  finish.resolve();
  assert.equal((await read(run.id)).answer, "reattached");
  assert.equal(started, 2);
});

test("recovery refuses a changed configuration and a timed-out lookup never repeats a run", async t => {
  let configurationKey = "one", submissions = 0;
  const recoveries = [];
  const { api, restart } = await fixture(t, { configure: cwd =>
    ["changed", "slow"].map(id => ({
      id, kernel: "remote", cwd, configurationKey: id === "changed" ? configurationKey : "stable", close() {},
      async *run({ signal }) {
        submissions++;
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      },
      async *recover(request) {
        recoveries.push(Object.keys(request).sort());
        assert.equal(id, "slow");
        const lookup = AbortSignal.any([request.signal, AbortSignal.timeout(10)]);
        await new Promise((_, reject) => lookup.addEventListener("abort", () => reject(lookup.reason), { once: true }));
      },
    })) });
  const submit = name => api("/runs", { sessionId: name, runtimeId: name, input: "do not repeat" }, 202);
  const changed = await submit("changed"), slow = await submit("slow");
  configurationKey = "two";
  await restart();
  for (const { id } of [changed, slow]) {
    const result = await until(() => api("/runs/" + id), r => r.status !== "running");
    assert.equal(result.outcome.error, "host_restarted");
    assert.equal(result.outcome.outcomeUnknown, true);
  }
  assert.equal(submissions, 2);
  assert.deepEqual(recoveries, [["runId", "sequence", "sessionId", "signal"]]);
});

test("temporary results are private to the active run and removed on completion", async t => {
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  const { api, root } = await fixture(t, { workspaceFiles: true, configure: cwd => [{
    id: "probe", kernel: "pi", cwd, inputs: { attachments: true, images: "native" }, configurationKey: "test", close() {},
    async *run({runId}) {
      await wait;
      yield { type: "native.notification", runId, threadId: "t", turnId: "1",
        notification: {method:"pi/compaction_end", params:{event:{result:{summary:"ok"}, aborted:false}}} };
      yield { type: "turn.finished", runId, outcome: {status:"completed"} };
    }
  }] });
  const run = await api("/runs", {sessionId:"local",runtimeId:"probe",input:"test"}, 202);
  const endpoint = "/runs/" + run.id + "/result-file", content = "中文🌼".repeat(20000);
  let path;
  try {
    assert.equal((await api("/health")).capabilities.turnInstructions, true);
    const saved = await api(endpoint, {content});
    assert.match(saved.path, /^\.agent-host\/results\/[\da-f-]+\.json$/);
    path = join(root, saved.path);
    assert.equal(readFileSync(path, "utf8"), content);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally { finish(); }
  const done = await until(() => api("/runs/"+run.id), r => r.status !== "running");
  assert.equal(done.compacted, true);
  assert.equal(existsSync(path), false);
  await api(endpoint, {content}, 409);
});
