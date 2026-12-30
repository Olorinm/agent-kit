import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
let id = 0;
const threads = new Set();
const active = new Map();
const threadModels = new Map();
const requests = new Map();
const parents = new Map();
const cwds = new Map();
const childRoots = new Map();
let lateChild;
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params });
const reply = (id, result) => send({ id, result });
const finish = (threadId, turnId, status = "completed") =>
  notify("turn/completed", { threadId, turn: { id: turnId, status } });
const ask = (method, params) =>
  new Promise((resolve) => {
    const requestId = `server-${++id}`;
    requests.set(requestId, resolve);
    send({ id: requestId, method, params });
  });
createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (!m.method) {
    requests.get(m.id)?.(m.error ?? m.result);
    requests.delete(m.id);
    return;
  }
  if (process.env.CODEX_TEST_LOG)
    appendFileSync(process.env.CODEX_TEST_LOG, JSON.stringify(m) + "\n");
  const p = m.params ?? {};
  if (m.method === "initialize")
    return reply(m.id, { userAgent: process.env.CODEX_FIXTURE_VERSION ?? "codex/0.162.0" });
  if (m.method === "initialized") return;
  if (m.method === "thread/start") {
    if (
      p.dynamicTools?.some(
        (tool) => tool.type !== "function" && tool.type !== "namespace",
      )
    )
      return send({
        id: m.id,
        error: { code: -32602, message: "missing field type in dynamicTools" },
      });
    const threadId = `thread-${++id}`;
    threads.add(threadId);
    if (process.env.CODEX_TEST_DIAGNOSTICS === "1") {
      const status = "mcpServer/startupStatus/updated";
      for (const id of [null, "other-thread", threadId])
        notify(status, { threadId: id, name: "node_repl", status: "failed", error: "private fixture" });
      process.stderr.write("INFO MCP ready\nERROR codex_models_manager::manager: request timed out\n");
    }
    if (p.model) threadModels.set(threadId, p.model);
    if (p.cwd) cwds.set(threadId, p.cwd);
    if (process.env.AGENT_HOST_FIXTURE_DELAY === "1" && id === 2)
      return setTimeout(() => reply(m.id, { thread: { id: threadId } }), 400);
    return reply(m.id, { thread: { id: threadId } });
  }
  if (m.method === "thread/list")
    return reply(m.id, {
      data: [...threads].map((id) => ({ id })),
      nextCursor: null,
    });
  if (m.method === "thread/read" && p.threadId === "relay-stream") {
    for (let i = 0; i < 300; i++)
      notify("item/agentMessage/delta", { threadId: p.threadId, delta: "a" });
  }
  if (m.method === "thread/read" && p.threadId === "relay-complete") {
    notify("thread/status/changed", { threadId: p.threadId, status: { type: "active" } });
    finish(p.threadId, "done");
  }
  if (m.method === "thread/read")
    return reply(m.id, {
      thread: {
        id: p.threadId,
        ...(parents.has(p.threadId) ? { parentThreadId: parents.get(p.threadId), source: { subAgent: { thread_spawn: { parent_thread_id: parents.get(p.threadId), depth: 1 } } } } : {}),
        turns: [
          {
            id: "native-turn",
            items: [{ type: "userMessage", text: "native history" }],
          },
        ],
      },
    });
  if (m.method === "thread/turns/list") return reply(m.id, { data: childRoots.has(p.threadId)
    ? [{ id: "child-turn", rootTurnId: childRoots.get(p.threadId), status: "inProgress", items: [] }]
    : [{ id: "native-turn", items: [{ type: "userMessage", text: "native history" }] }], nextCursor: null });
  if (m.method === "thread/metadata/list") return reply(m.id, p.cursor
    ? { data: [{ turnId: p.turnId, sourceItemId: null, firstSeenOrdinal: 1, record: { type: "attachment", path: "test" } }], unavailableTurnIds: [], nextCursor: null }
    : { data: [], unavailableTurnIds: ["pending"], nextCursor: "metadata-next" });
  if (m.method === "thread/images/read") return reply(m.id, p.sourceKey ? { url: "data:image/png;base64,AA==" } : { result: "AA==" });
  if (m.method === "thread/items/read") return reply(m.id, { data: p.itemIds.map(id => ({
    turnId: p.turnId, item: { id, type: "commandExecution", aggregatedOutput: "saved" },
  })) });
  if (m.method === "thread/items/list" && p.deferOutput?.commandExecution)
    return reply(m.id, { data: [{ turnId: p.turnId, outputDeferred: true, item: { id: "cmd", type: "commandExecution" } }] });
  if (m.method === "thread/items/list") return reply(m.id, { data: [{ turnId: "native-turn", item: { type: "userMessage", text: "native history" } }], nextCursor: null });
  if (m.method === "thread/fork") {
    const threadId = `fork-${++id}`;
    threads.add(threadId);
    return reply(m.id, { thread: { id: threadId } });
  }
  if (m.method === "thread/delete") {
    threads.delete(p.threadId);
    return reply(m.id, {});
  }
  if (m.method === "account/read") {
    if (process.env.FIXTURE_ACCOUNT_UNAVAILABLE === "error")
      return send({ id: m.id, error: { code: -32603, message: "workspace routing discovery failed" } });
    if (process.env.FIXTURE_ACCOUNT_UNAVAILABLE === "pending") return;
    return reply(m.id, { account: { type: "apiKey" } });
  }
  if (m.method === "config/read" && process.env.CODEX_TEST_SPEED)
    return reply(m.id, { config: { model: "native/second", service_tier: "priority", privateSetting: "never forward" } });
  if (m.method === "model/list")
    return reply(m.id, m.params.cursor === "next"
      ? { data: [{ id: "cursor-model", model: "native/second", ...(process.env.CODEX_TEST_SPEED ? { serviceTiers: [{ id: "priority" }, { id: "ultrafast" }] } : {}), defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }, { id: "fixture" }, { id: "hidden", hidden: true }], nextCursor: null }
      : { data: [{ id: "fixture" }], nextCursor: "next" });
  if (m.method === "thread/resume") {
    if (p.threadId === "missing")
      return send({
        id: m.id,
        error: { code: -32000, message: "session unavailable" },
      });
    return reply(m.id, { thread: { id: p.threadId } });
  }
  if (m.method === "turn/interrupt") {
    reply(m.id, {});
    return finish(p.threadId, p.turnId, "interrupted");
  }
  if (m.method === "turn/steer")
    return reply(m.id, { turnId: p.expectedTurnId });
  if (m.method !== "turn/start" && m.method !== "thread/compact/start")
    return reply(m.id, {});
  const threadId = p.threadId;
  const turnId = `turn-${++id}`;
  const fullInput = p.input?.some((item) => item.type === "image")
    ? JSON.stringify(p.input)
    : [p.additionalContext?.agent_host?.value, p.input?.map((i) => i.text ?? "").join("\n") ?? "compact"].filter(x => x !== undefined).join("\n");
  const input = p.input?.at(-1)?.text ?? "compact";
  // Like Codex, a turn's model stays the thread's model until a later turn names another.
  if (p.model) threadModels.set(threadId, p.model);
  const answer = input === "turn-settings" ? JSON.stringify({ model: threadModels.get(threadId) ?? null, effort: p.effort ?? null }) : fullInput;
  active.set(threadId, turnId);
  if (input === "mcp-diagnostics") {
    notify("mcpServer/startupStatus/updated", { threadId, name: "node_repl", status: "ready" });
    notify("item/completed", { threadId, turnId, item: { id: "call", type: "mcpToolCall",
      server: "private fixture", status: "failed", error: { message: "private fixture" } } });
    reply(m.id, { turn: { id: turnId } });
    return finish(threadId, turnId);
  }
  if (input === "relay-command" || input === "relay-command-late") {
    // A shell command stays running until the test creates relay-done in the working directory
    // (at most 60 s: refused relays each wait up to 5 s for the command to be reported).
    reply(m.id, { turn: { id: turnId } });
    // Codex can report the item after its process already started.
    if (input === "relay-command-late") await new Promise((r) => setTimeout(r, 400));
    const item = { id: "exec-relay", type: "commandExecution", command: "gws gmail +triage", status: "inProgress" };
    notify("item/started", { threadId, turnId, item });
    for (let i = 0; i < 2400 && !existsSync(`${cwds.get(threadId) ?? "."}/relay-done`); i++) await new Promise((r) => setTimeout(r, 25));
    notify("item/completed", { threadId, turnId, item: { ...item, status: "completed", aggregatedOutput: "done", exitCode: 0 } });
    notify("item/completed", { threadId, turnId, item: { id: "relay-answer", type: "agentMessage", text: "relayed" } });
    return finish(threadId, turnId);
  }
  if (input === "spawn-late-child") {
    reply(m.id, { turn: { id: turnId } });
    lateChild = `child-${++id}`;
    parents.set(lateChild, threadId); childRoots.set(lateChild, turnId);
    return finish(threadId, turnId);
  }
  if (input === "reuse-parent") {
    reply(m.id, { turn: { id: turnId } });
    const result = await ask("item/tool/call", { threadId: lateChild, turnId: "child-turn", callId: "late-call", tool: "native_probe", arguments: {} });
    notify("item/completed", { threadId, turnId, item: { id: "root-text", type: "agentMessage", text: JSON.stringify(result) } });
    return finish(threadId, turnId);
  }
  if (input === "child-tool") {
    reply(m.id, { turn: { id: turnId } });
    const child = `child-${++id}`;
    parents.set(child, threadId);
    childRoots.set(child, turnId);
    notify("item/completed", { threadId: child, turnId: "child-turn", item: { id: "child-text", type: "agentMessage", text: "must not become root answer" } });
    const denied = await ask("item/tool/call", { threadId: "unrelated", turnId: "unrelated-turn", callId: "same-call", tool: "native_probe", arguments: {} });
    const accepted = await ask("item/tool/call", { threadId: child, turnId: "child-turn", callId: "same-call", tool: "native_probe", arguments: {} });
    notify("item/completed", { threadId, turnId, item: { id: "root-text", type: "agentMessage", text: JSON.stringify({ denied, accepted }) } });
    return finish(threadId, turnId);
  }
  if (input === "stale-tool") {
    const stale = ask("item/tool/call", {
      threadId,
      turnId: "previous-turn",
      callId: "stale-call",
      tool: "edit_document",
      arguments: { text: "Stale write" },
    });
    const current = ask("item/tool/call", {
      threadId,
      turnId,
      callId: "current-call",
      tool: "edit_document",
      arguments: { text: "Current write" },
    });
    setTimeout(() => reply(m.id, { turn: { id: turnId } }), 20);
    await Promise.all([stale, current]);
    finish(threadId, turnId);
    return;
  }
  if (m.method === "thread/compact/start") {
    reply(m.id, {});
    notify("turn/started", {
      threadId,
      turn: { id: turnId, status: "inProgress" },
    });
    notify("item/completed", {
      threadId,
      turnId,
      item: { id: "compact", type: "contextCompaction" },
    });
    finish(threadId, turnId);
    return;
  }
  if (input === "lose-producer") {
    reply(m.id, { turn: { id: turnId } });
    setTimeout(() => process.exit(3), 10);
    return;
  }
  if (input === "never-acknowledge") return;
  if (input === "wait") {
    reply(m.id, { turn: { id: turnId } });
    notify("turn/started", {
      threadId,
      turn: { id: turnId, status: "inProgress" },
    });
    return;
  }
  if (input === "slow") {
    reply(m.id, { turn: { id: turnId } });
    setTimeout(() => finish(threadId, turnId), 250);
    return;
  }
  if (
    input === "tool" ||
    input === "duplicate-tool" ||
    input === "structured-tool" ||
    input === "namespaced-tool"
  ) {
    reply(m.id, { turn: { id: turnId } });
    const params = {
      threadId,
      turnId,
      callId: "call-1",
      tool: "edit_document",
      ...(input === "structured-tool" ? { supportedResultFormat: "structuredContent" } : {}),
      namespace: input === "namespaced-tool" ? "documents" : null,
      arguments: { text: "Updated by Agent" },
    };
    const responses = await Promise.all(
      Array.from({ length: input === "duplicate-tool" ? 2 : 1 }, () =>
        ask("item/tool/call", params),
      ),
    );
    notify("item/completed", {
      threadId,
      turnId,
      item: {
        id: "answer",
        type: "agentMessage",
        phase: "final_answer",
        text: JSON.stringify(responses),
      },
    });
    finish(threadId, turnId);
    return;
  }
  if (input === "approval" || input === "question") {
    reply(m.id, { turn: { id: turnId } });
    const result = await ask(
      input === "approval"
        ? "item/commandExecution/requestApproval"
        : "item/tool/requestUserInput",
      {
        threadId,
        turnId,
        itemId: "item-1",
        questions: [
          {
            id: "color",
            question: "Which color?",
            options: [{ label: "Blue", description: "Blue" }],
          },
        ],
      },
    );
    notify("item/completed", {
      threadId,
      turnId,
      item: {
        id: "answer",
        type: "agentMessage",
        text: JSON.stringify(result),
      },
    });
    finish(threadId, turnId);
    return;
  }
  // Deliberately send notifications before the start response.
  notify("item/started", {
    threadId,
    turnId,
    item: { id: "commentary", type: "agentMessage", phase: "commentary" },
  });
  notify("item/agentMessage/delta", {
    threadId,
    turnId,
    itemId: "commentary",
    delta: "Working...",
  });
  notify("item/started", {
    threadId,
    turnId,
    item: { id: "answer", type: "agentMessage", phase: "final_answer" },
  });
  notify("item/agentMessage/delta", {
    threadId,
    turnId,
    itemId: "answer",
    delta: answer,
  });
  notify("item/completed", {
    threadId,
    turnId,
    item: {
      id: "answer",
      type: "agentMessage",
      phase: "final_answer",
      text: answer,
    },
  });
  finish(threadId, turnId);
  reply(m.id, { turn: { id: turnId } });
});
