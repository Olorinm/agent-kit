import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAgent } from "../dist/adapters.js";
import { getKernelCapabilities, kernels } from "../dist/capabilities.js";
import { describeInteraction } from "../dist/interactions.js";
import { selectableSettings } from "../dist/settings.js";
import {
  configSchema,
  createConfiguredRuntimes,
} from "../dist/service/config.js";

// Antigravity (`agy acp`) through the shared ACP adapter. The fixture replays the shapes of a recorded local
// handshake with Antigravity CLI 1.5.15; no model is contacted here.
const fixture = resolve("test/fixtures/agy-acp-server.mjs");
const workspace = () => mkdtemp(join(tmpdir(), "agent-host-agy-"));
async function cleanup(root, runtime) {
  try { await runtime.close(); }
  finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}
function configured(root, profile = {}, log) {
  const { args = [], ...rest } = profile;
  const config = configSchema.parse({
    stateDirectory: join(root, "state"),
    runtimes: [
      {
        id: "agy",
        kernel: "agy",
        cwd: root,
        command: process.execPath,
        args: [fixture, ...args],
        ...rest,
        ...(log ? { env: { ...rest.env, ACP_TEST_LOG: log } } : {}),
      },
    ],
  });
  return createConfiguredRuntimes(config, join(root, "host.json"))[0];
}
async function turn(runtime, input, options = {}) {
  const requests = [];
  let text = "",
    outcome,
    control,
    bound;
  for await (const event of runtime.run({
    sessionId: options.sessionId ?? "product",
    runId: `run-${Math.random()}`,
    input,
    instructions: options.instructions ?? "",
    context: options.context,
    tools: options.tools ?? [],
    settings: options.settings,
    mode: options.mode ?? "turn",
    signal: AbortSignal.timeout(15_000),
    onRequest: async (request) => {
      requests.push(request);
      return options.answer?.(request);
    },
  })) {
    if (event.type === "assistant.delta") text += event.text;
    if (event.type === "session.bound") bound = event;
    if (event.type === "control.result") control = event.result;
    if (event.type === "turn.finished") outcome = event.outcome;
  }
  return { text, outcome, bound, requests, control };
}
const choose = (optionId) => async () => ({
  outcome: { outcome: "selected", optionId },
});
const calls = async (log, method) =>
  (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.method === method);

test("a blank agy answer gets one answer-only prompt in the same session, without replaying the request", async () => {
  const root = await workspace(), log = join(root, "acp.log"), runtime = configured(root, {}, log);
  try {
    const events = [];
    for await (const event of runtime.run({
      sessionId: "product", runId: "turn", input: "blank-once", instructions: "", tools: [], mode: "turn",
      signal: AbortSignal.timeout(15000),
    })) events.push(event);
    const prompts = await calls(log, "session/prompt");
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0].params.sessionId, prompts[1].params.sessionId);
    assert.equal(prompts[1].params.prompt.length, 1);
    assert.match(prompts[1].params.prompt[0].text, /Do not call tools/);
    assert.doesNotMatch(prompts[1].params.prompt[0].text, /blank-once/);
    assert.deepEqual(events.filter(e => e.type === "model.response").map(e => e.text), ["Recovered."]);
    assert.deepEqual(events.filter(e => e.type === "turn.finished").map(e => e.outcome.status), ["completed"]);
    assert.deepEqual(events.filter(e => e.type === "usage").map(e => e.scope), ["response","response"]);
  } finally { await cleanup(root, runtime); }
});

for (const [input, count, outcome] of [
  ["blank-twice", 2, { status: "failed", error: "agy_empty_response" }],
  ["blank-absent", 2, { status: "failed", error: "agy_empty_response" }],
  ["blank-tool", 2, { status: "failed", error: "agy_empty_response" }],
  ["blank-refusal", 1, { status: "failed", error: "model_refusal" }],
  ["blank-cancel", 1, { status: "cancelled" }],
  ["/status", 1, { status: "completed" }],
]) test(`Antigravity blank recovery respects ${input}`, async () => {
  const root = await workspace(), log = join(root, "acp.log"), runtime = configured(root, {}, log);
  try {
    const result = await turn(runtime, input);
    assert.deepEqual(result.outcome, outcome);
    assert.equal((await calls(log, "session/prompt")).length, count);
    assert.equal(result.requests.length, 0);
    if (input === "blank-tool") assert.equal((await calls(log, "session/cancel")).length, 1);
  } finally { await cleanup(root, runtime); }
});

test("the stable instructions reach an ACP session once; per-turn context precedes every prompt", async () => {
  const root = await workspace(), log = join(root, "acp.log"), runtime = configured(root, {}, log);
  try {
    await turn(runtime, "first", { instructions: "You advise the lead.", context: "roster: one" });
    await turn(runtime, "second", { instructions: "You advise the lead.", context: "roster: two" });
    const prompts = (await calls(log, "session/prompt")).map((entry) =>
      entry.params.prompt.map((item) => item.text ?? "").join("\n"));
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[0], /You advise the lead\./);
    assert.equal((await calls(log, "session/new"))[0].params._meta.antigravity.systemPrompt.append, "You advise the lead.");
    assert.doesNotMatch(prompts[1], /You advise the lead\./);
    assert.match(prompts[1], /roster: two/);
  } finally { await cleanup(root, runtime); }
});

test("agy is a Host kernel with ACP profile fields and caller-selectable model, effort and config", () => {
  assert.ok(kernels.includes("agy"));
  assert.deepEqual(selectableSettings.agy, ["model", "effort", "config"]);
  const parse = (runtime) =>
    configSchema.safeParse({
      runtimes: [{ id: "agy", kernel: "agy", cwd: ".", ...runtime }],
    });
  assert.equal(parse({}).success, true);
  assert.equal(
    parse({
      command: "/opt/agy/bin/agy",
      args: ["acp", "--dangerously-skip-permissions"],
      env: { HOME: "/home/user" },
      model: "gemini-4-neon",
      effort: "high",
      config: { mode: "auto" },
      allowedSettings: { model: { values: ["gemini-4-neon"] } },
    }).success,
    true,
  );
  for (const field of [
    { native: {} },
    { thinkingLevel: "high" },
    { transport: "acp" },
    { gatewayUrl: "ws://127.0.0.1:1" },
    { thread: {} },
  ]) {
    const result = parse(field);
    assert.equal(result.success, false, JSON.stringify(field));
    assert.match(
      result.error.issues[0].message,
      /is not supported by this agy CLI profile/,
    );
  }
});

test("agy capabilities declare negotiated ACP paths and local transcript compaction", () => {
  for (const mode of ["embedded", "http"]) {
    const f = getKernelCapabilities("agy", mode).features;
    assert.equal(f["interactions.approval"].status, "supported");
    assert.equal(f["tools.product"].status, "supported");
    for (const name of [
      "input.images",
      "input.documents",
      "sessions.resume",
      "sessions.list",
      "sessions.history",
      "sessions.fork",
      "sessions.delete",
    ])
      assert.equal(f[name].reason, "native_negotiation_required", name);
    assert.equal(f["controls.steer"].reason, "native_negotiation_required");
    assert.deepEqual(
      [f["controls.compact"].status, f["controls.compact"].reason],
      ["conditional", "configuration_required"],
    );
    assert.equal(f["input.nativeItems"].status, "unsupported");
  }
});

test("the agy adapter starts `agy acp` by default and selects transcript verification", {
  // The default command is found on PATH; a shell-script stand-in needs a POSIX system.
  skip: process.platform === "win32",
}, async (t) => {
  const root = await workspace(),
    log = join(root, "acp.log");
  await writeFile(
    join(root, "agy"),
    `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
  );
  await chmod(join(root, "agy"), 0o755);
  const agent = createAgent({
    kernel: "agy",
    options: {
      cwd: root,
      env: { ...process.env, PATH: root, ACP_TEST_LOG: log },
    },
  });
  try {
    const client = await agent.connect();
    assert.deepEqual((await calls(log, "initialize"))[0].argv, ["acp", "--process-per-session"]);
    assert.equal(
      agent.getInitialization(client).agentInfo.name,
      "Antigravity ACP Server",
    );
    assert.deepEqual(agent.getOperationSupport(client), {
      resume: true,
      history: true,
      steer: false,
      delete: false,
      compact: true,
      compactionTransport: "agy-transcript",
    });
  } finally {
    await cleanup(root, agent);
  }
});

test("an agy runtime sets model, thinking level and mode through native config options", async (t) => {
  const root = await workspace(),
    log = join(root, "acp.log");
  const runtime = configured(
    root,
    {
      model: "gemini-3.8-flash",
      effort: "low",
      config: { mode: "auto" },
      allowedSettings: {
        model: { values: ["gemini-3.8-flash", "gemini-4-neon-xhigh"] },
        effort: { values: ["low", "medium", "xhigh"] },
      },
    },
    log,
  );
  t.after(() => cleanup(root, runtime));
  const first = await turn(runtime, "hello");
  assert.deepEqual(first.outcome, { status: "completed" });
  assert.equal(first.text, "model=gemini-3.8-flash effort=low mode=auto");
  assert.deepEqual(
    (await calls(log, "session/set_config_option")).map(({ params }) => [
      params.configId,
      params.value,
    ]),
    [
      ["model", "gemini-3.8-flash"],
      ["mode", "auto"],
      ["thought_level", "low"],
    ],
  );
  assert.deepEqual(
    Object.fromEntries(
      first.bound.configuration.map((option) => [
        option.id,
        option.currentValue,
      ]),
    ),
    { model: "gemini-3.8-flash", thought_level: "low", mode: "auto" },
  );
  // A caller's allowed selection: the CLI's model ID that carries its thinking level is accepted as it is.
  const second = await turn(runtime, "again", {
    settings: { model: "gemini-4-neon" },
  });
  assert.equal(second.bound.resumed, true);
  assert.equal(second.text, "model=gemini-4-neon effort=low mode=auto");
  // A thinking level the selected model does not offer is the native refusal, not a silent fallback.
  await assert.rejects(turn(runtime, "third", { settings: { effort: "xhigh" } }), /setting_not_allowed:effort/);
  assert.throws(
    () => runtime.validateSettings({ model: "claude-opus-5-5" }),
    /setting_not_allowed:model/,
  );
  assert.throws(
    () => runtime.validateSettings({ config: { mode: "auto" } }),
    /setting_not_allowed:config/,
  );
});

test("an agy permission request is a Host approval with the native option IDs; unanswered it is cancelled", async (t) => {
  const root = await workspace();
  const runtime = configured(root);
  t.after(() => cleanup(root, runtime));
  const approved = await turn(runtime, "command", { answer: choose("allow") });
  assert.equal(approved.text, "command ran");
  assert.equal(approved.requests.length, 1);
  assert.equal(approved.requests[0].method, "session/request_permission");
  const card = describeInteraction(approved.requests[0]);
  assert.deepEqual(
    { kind: card.kind, title: card.title, choices: card.choices },
    {
      kind: "approval",
      title: "date > probe.txt",
      choices: [
        { id: "allow", label: "Allow", allows: true, scope: "once" },
        { id: "deny", label: "Deny", allows: false, scope: "once" },
      ],
    },
  );
  assert.equal(
    (await turn(runtime, "command", { answer: choose("deny") })).text,
    "command refused",
  );
  // Nobody answers, as in a turn that cannot ask its owner: the native request is cancelled, never approved.
  const unanswered = await turn(runtime, "command");
  assert.equal(unanswered.requests.length, 1);
  assert.equal(unanswered.text, "command refused");
  assert.deepEqual(unanswered.outcome, { status: "completed" });
});

test("agy asks about Host product tools in auto mode; --dangerously-skip-permissions is the non-interactive profile", async (t) => {
  const tools = () => {
    const calls = [];
    return {
      calls,
      list: [
        {
          name: "edit_document",
          description: "Replace the document",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
          execute: async (input) => {
            calls.push(input);
            return {
              success: true,
              contentItems: [{ type: "inputText", text: "Saved" }],
            };
          },
        },
      ],
    };
  };
  const autoRoot = await workspace(),
    auto = configured(autoRoot, { config: { mode: "auto" } });
  t.after(() => cleanup(autoRoot, auto));
  // Auto mode runs commands unasked, and still asks before a tool of the Host's MCP server.
  assert.equal((await turn(auto, "command")).requests.length, 0);
  const asked = tools();
  const refused = await turn(auto, "tool", {
    sessionId: "tools",
    tools: asked.list,
  });
  assert.equal(refused.requests.length, 1);
  assert.equal(
    describeInteraction(refused.requests[0]).title,
    "Run mcp_agent-host_edit_document",
  );
  assert.equal(refused.text, "tool refused");
  assert.deepEqual(asked.calls, []);

  const skipRoot = await workspace(),
    log = join(skipRoot, "acp.log");
  const skip = configured(
    skipRoot,
    { args: ["--dangerously-skip-permissions"] },
    log,
  );
  t.after(() => cleanup(skipRoot, skip));
  const unasked = tools();
  const ran = await turn(skip, "tool", { tools: unasked.list });
  assert.equal(ran.requests.length, 0);
  assert.deepEqual(unasked.calls, [{ text: "Saved via ACP" }]);
  assert.deepEqual(ran.outcome, { status: "completed" });
  assert.equal(
    (await turn(skip, "command", { sessionId: "commands" })).text,
    "command ran",
  );
  assert.ok(
    (await calls(log, "initialize"))[0].argv.includes(
      "--dangerously-skip-permissions",
    ),
  );
});

test("agy discovery explains the transcript requirement and fails closed without a transcript", async (t) => {
  const root = await workspace();
  const log = join(root, "calls");
  const runtime = configured(root, { env: { HOME: root } }, log);
  t.after(() => cleanup(root, runtime));
  assert.equal(runtime.supportsCompaction, true);
  assert.deepEqual(runtime.inputs, { attachments: true, images: "negotiated" });
  const { capabilities, native } = await runtime.discover();
  const status = (name) => capabilities.features[name].status;
  for (const name of [
    "input.images",
    "input.documents",
    "sessions.resume",
    "sessions.list",
    "sessions.history",
    "interactions.approval",
  ])
    assert.equal(status(name), "supported", name);
  for (const name of [
    "input.audio",
    "sessions.fork",
    "sessions.delete",
  ])
    assert.equal(status(name), "unsupported", name);
  assert.deepEqual(capabilities.features["controls.compact"], runtime.capabilities.features["controls.compact"]);
  assert.equal(status("controls.steer"), "unsupported");
  assert.equal(native.initialization.agentInfo.version, "1.5.15");
  assert.deepEqual(native._meta, {
    antigravity: { tier: true, systemPrompt: { append: true } },
  });
  assert.equal((await turn(runtime, "/compact")).outcome.error, "session_not_found");
  await turn(runtime, "hello");
  assert.equal((await turn(runtime, "", { mode: "compact" })).outcome.error, "agy_compaction_transcript_unavailable");
  assert.equal((await calls(log, "session/prompt")).length, 1);
  assert.equal((await turn(runtime, "/compact")).outcome.outcomeUnknown, true);
});

test("agy checks both compact entry points against only the new command in the bound session", async t => {
  const root = await workspace(), log = join(root, "calls");
  const profile = join(root, "custom", "native");
  const runtime = configured(root, {
    env: { AGY_TEST_PROFILE: profile },
    args: ["--gemini-dir", join(root, "custom"), "--app_data_dir=native"],
  }, log);
  t.after(() => cleanup(root, runtime));
  const { bound } = await turn(runtime, "hello");
  const compact = await turn(runtime, "", { mode: "compact", context: "do not prepend" });
  assert.deepEqual(compact.outcome, { status: "completed" });
  assert.deepEqual(compact.control, { ok: true, compacted: true });
  assert.deepEqual((await calls(log, "session/prompt")).at(-1).params.prompt, [{ type: "text", text: "/compact" }]);
  assert.equal((await turn(runtime, "/compact delayed")).control.compacted, true);
  for (const suffix of ["stale", "fake", "other"]) {
    const result = await turn(runtime, "/compact " + suffix);
    assert.deepEqual(result.outcome, { status: "failed", error: "agy_compaction_not_confirmed", outcomeUnknown: true });
    assert.equal(result.control.compacted, false);
  }
  assert.equal((await turn(runtime, "/compact fail")).outcome.error, "agy_compaction_failed");
  assert.equal((await turn(runtime, "/compact cancel")).outcome.status, "cancelled");
  assert.equal((await turn(runtime, "next")).bound.threadId, bound.threadId);
  assert.equal((await calls(log, "session/new")).length, 1);
  assert.equal((await calls(log, "session/resume")).length, 0);
});

test("agy recognizes native errors, including after a tool, and preserves quoted diagnostics", async t => {
  const root = await workspace(), runtime = configured(root, { env: { HOME: root } });
  t.after(() => cleanup(root, runtime));
  const { bound, text, outcome } = await turn(runtime, "executor-error");
  assert.deepEqual(outcome, { status: "failed", error: "agy_executor_error" });
  assert.equal(text, "");
  const dir = join(root, ".gemini", "antigravity-cli", "conversations");
  await mkdir(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, bound.threadId + ".db"));
  db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER); INSERT INTO steps VALUES(2,15),(3,17)");
  db.close();
  assert.equal((await turn(runtime, "tool-error")).outcome.error, "agy_executor_error");
  const quote = await turn(runtime, "quote-error");
  assert.equal(quote.outcome.status, "completed");
  assert.match(quote.text, /agent executor error/);
});

test("Antigravity refuses unsafe steer when _meta.steering.supported is absent, without sending a second prompt", async t => {
  const root = await workspace(), log = join(root, "steer.log");
  const runtime = configured(root, {}, log);
  t.after(() => cleanup(root, runtime));
  await assert.rejects(runtime.steer("product", "earlier"), /no_active_turn/);
  const turnResult = await turn(runtime, "command", { answer: async () => {
    await assert.rejects(runtime.steer("product", "Follow up"), /native_steering_unsupported/);
    return { outcome: { outcome: "selected", optionId: "deny" } };
  } });
  assert.equal(turnResult.outcome.status, "completed");
  assert.equal((await calls(log, "session/prompt")).length, 1);
  await assert.rejects(runtime.steer("product", "later"), /no_active_turn/);
});

test("native mode cache follows successful empty set_mode responses", async () => {
  const { AcpAgent } = await import("../dist/acp/session.js");
  const agent = new AcpAgent({ command: "mock" });
  let currentModeId = "default";
  const changes = [];
  const client = {
    onDiagnostic: () => () => {}, addRequestHandler: () => () => {}, addNotificationHandler: () => () => {},
    async request(method, params) {
      if (method === "session/new") return { sessionId: "native", modes: { currentModeId } };
      if (method === "session/set_mode") { changes.push(params.modeId); currentModeId = params.modeId; return {}; }
      assert.equal(method, "session/prompt");
      return { stopReason: "end_turn" };
    },
  };
  agent.openedSessions.set(client, new Map());
  agent.connect = async () => client;
  for (const mode of ["default", "auto", "auto", "default"]) {
    for await (const event of agent.run({ sessionId: "demo", cwd: process.cwd(), input: "test", config: { mode } }))
      if (event.type === "turn.finished") assert.equal(event.outcome.status, "completed");
    assert.equal(currentModeId, mode);
  }
  assert.deepEqual(changes, ["auto", "default"]);
});

test("model refusal invalidates discovery even during a stale refresh, never retries the prompt", async t => {
  const { AcpAgent } = await import("../dist/acp/session.js");
  const { createNativeRuntime } = await import("../dist/service/native-runtimes.js");
  let count = 0, runs = 0, reason = "native_effort_unsupported";
  const gate = Promise.withResolvers();
  t.mock.method(AcpAgent.prototype, "connect", async () => ({}));
  t.mock.method(AcpAgent.prototype, "modelOptions", async () => {
    const index = ++count;
    if (index === 2) await gate.promise;
    return [{ id: index > 2 ? "fresh" : "old", name: "model" }];
  });
  t.mock.method(AcpAgent.prototype, "run", async function* () {
    runs++;
    yield { type: "turn.finished", outcome: { status: "failed", error: reason } };
  });
  const root = await workspace(), runtime = createNativeRuntime({ id: "demo", kernel: "agy", cwd: root }, root);
  t.after(() => cleanup(root, runtime));
  const settings = { model: "old" };
  await turn(runtime, "one", { settings });
  await runtime.validateSettings(settings);
  assert.equal(count, 1);
  const old = runtime.discover();
  reason = "Unknown model ID: old";
  await turn(runtime, "two", { settings });
  gate.resolve();
  await old;
  await runtime.validateSettings({ model: "fresh" });
  assert.equal(count, 3);
  assert.equal(runs, 2);
});

test("AGY replays isolate background completions, message boundaries and tools per run", async () => {
  const root = await workspace(), runtime = configured(root, {}, join(root, "acp.log"));
  const say = (messageId, text, phase) => ({ sessionUpdate: "agent_message_chunk", messageId, phase, content: { type: "text", text } });
  const start = toolCallId => ({ sessionUpdate: "tool_call", toolCallId, status: "pending" });
  const update = (toolCallId, status = "completed") => ({ sessionUpdate: "tool_call_update", toolCallId, status });
  // Synthetic text, original relative order and step ids. The system update
  // between body and postscript refers to a much older background command.
  const replay = (task, step, count) => [
    start(task), ...Array.from({ length: count }, (_, i) => [start(String(i)), update(String(i))]).flat(),
    say(String(step), "正文"), update(task), say(String(step + 2), "尾注"),
  ];
  try {
    for (const [name, updates, answer, resets = 0, stopReason] of [
      ["background-report", [start("bg"), say("report", "结果\n\n|项目|实测|\n|---|---|\n"), start("check"), update("check"),
        say("report", "|运行|通过|"), say("status", "还在运行"), update("bg"), say("final", "已完成")],
        "结果\n\n|项目|实测|\n|---|---|\n|运行|通过|\n\n还在运行\n\n已完成"],
      ["task-114", replay("task-114", 123, 6), "正文\n\n尾注"],
      ["task-130", replay("task-130", 136, 3), "正文\n\n尾注"],
      ["progress", [say("a", "进度"), start("1"), update("1"), say("b", "答")], "进度\n\n答"],
      ["chunks", [say("a", "多"), start("1"), say("a", "块"), update("1"), say("a", "。")], "多块。"],
      ["unidentified", [say(undefined, "进度"), start("1"), update("1"), say(undefined, "答")], "进度\n\n答"],
      ["empty-suffix", [say("a", "答"), start("1"), update("1"), say("b", "\n")], "答"],
      ["update-only", [say("a", "进度"), update("1", "in_progress"), say("b", "答"), update("1")], "进度\n\n答"],
      ["orphan", [say("a", "答"), update("1"), start("1"), say("b", "尾")], "答\n\n尾"],
      ["reordered", [start("1"), start("2"), say("a", "答"), update("2"), update("1"), update("2"), say("b", "尾")], "答\n\n尾"],
      ["duplicate-start", [start("1"), say("a", "答"), start("1"), say("b", "尾")], "答\n\n尾"],
      ["no-note", [start("1"), say("a", "答"), update("1")], "答"],
      ["only-note", [start("1"), update("1"), say("b", "尾")], "尾"],
      ["wake", [start("1"), say("a", "答"), update("1"), start("2"), update("2"), say("b", "尾")], "答\n\n尾"],
      ["native", [say("a", "进度", "commentary"), say("b", "答", "final_answer"), start("1"), say("c", "尾")], "答\n\n尾", 1],
      ["native-after", [say("a", "答", "final_answer"), say("b", "进度", "commentary"), say("b", "仍是进度")], "答", 1],
      ["child", [say("a", "答"), ...[start("1"), say("child", "不要")].map(x => ({ ...x, _meta: { "opencode/child-session": "child" } })), say("a", "好")], "答好"],
      ["cancel", [start("1"), say("a", "答"), update("1")], "答", 0, "cancelled"],
    ]) {
      const events = [];
      for await (const event of runtime.run({
        sessionId: "product", runId: name, input: "replay:" + JSON.stringify({ updates, stopReason }), instructions: "", tools: [], mode: "turn",
        signal: AbortSignal.timeout(15000),
      })) events.push(event);
      assert.equal(events.find(event => event.type === "model.response")?.text, answer, name);
      assert.equal(events.filter(e => e.type === "message.phase" && e.phase === "commentary").length, resets, name);
      assert.ok(!events.some(e => e.type === "message.phase" && e.source === "inferred"));
      const streamed = new Map();
      for (const event of events) if (event.type === "assistant.delta") {
        assert.ok(event.itemId);
        streamed.set(event.itemId, (streamed.get(event.itemId) ?? "") + event.text);
      }
      const segments = events.find(e => e.type === "model.response").segments;
      assert.deepEqual(segments.map(s => [s.id, s.text]), [...streamed].filter(([, text]) => text.trim()), name);
      if (name === "background-report") assert.deepEqual(segments.map(s => s.id), ["report", "status", "final"]);
      if (stopReason) assert.equal(events.at(-1).outcome.status, "cancelled");
    }
  } finally { await cleanup(root, runtime); }
});
