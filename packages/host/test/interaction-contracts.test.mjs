import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describeInteraction, answerInteraction, routeInteraction } from "../dist/index.js";
import { ClaudeAgent } from "../dist/claude/index.js";
import { createClaudeQueryFixture } from "./fixtures/claude-query.mjs";
import { context, base, outcome } from "./fixtures/native-turn.mjs";

test("OpenClaw approval choices honor native allowed and unavailable decisions", () => {
  for (const request of [
    { allowedDecisions: ["allow-once", "deny"] },
    { unavailableDecisions: ["allow-always"] },
    {
      allowedDecisions: ["allow-once", "allow-always", "deny"],
      unavailableDecisions: ["allow-always"],
    },
  ]) {
    const interaction = describeInteraction({
      method: "exec.approval.requested",
      params: { request },
    });
    assert.deepEqual(
      interaction.choices.map((c) => c.id),
      ["allow-once", "deny"],
    );
    assert.throws(
      () => answerInteraction(interaction, { choice: "allow-always" }),
      /invalid_interaction_choice/,
    );
  }
});

test("Codex MCP approvals preserve explicit persistence choices without treating arbitrary forms as approvals", () => {
  for (const persist of [undefined, "session", ["session", "always"]]) {
    const native = {
      method: "mcpServer/elicitation/request",
      params: {
        message: "Allow test tool?",
        _meta: { codex_approval_kind: "mcp_tool_call", persist },
        requestedSchema: { type: "object", properties: {} },
      },
    };
    const interaction = describeInteraction(native);
    assert.equal(interaction.kind, "approval");
    assert.equal(interaction.native, native);
    assert.deepEqual(answerInteraction(interaction, { choice: "accept" }), {
      action: "accept",
    });
    for (const action of ["decline", "cancel"])
      assert.deepEqual(answerInteraction(interaction, { action }), { action });
    for (const scope of ["session", "always"])
      if ([persist].flat().includes(scope))
        assert.deepEqual(answerInteraction(interaction, { choice: scope }), {
          action: "accept",
          _meta: { persist: scope },
        });
      else
        assert.throws(
          () => answerInteraction(interaction, { choice: scope }),
          /invalid_interaction_choice/,
        );
  }
  assert.equal(
    describeInteraction({
      method: "mcpServer/elicitation/request",
      params: { requestedSchema: { type: "object", properties: {} } },
    }).kind,
    "form",
  );
  assert.equal(
    describeInteraction({
      method: "elicitation/create",
      params: { _meta: { codex_approval_kind: "mcp_tool_call" } },
    }).kind,
    "form",
  );
});

test("Claude elicitation keeps cancel distinct from decline through the SDK callback", async (t) => {
  const agent = new ClaudeAgent({ query: createClaudeQueryFixture() });
  t.after(() => agent.close());
  for (const action of ["cancel", "decline"]) {
    const events = await Array.fromAsync(
      agent.run({
        ...base,
        sessionId: randomUUID(),
        input: "fixture question",
        onInteraction: async () => ({ action }),
      }),
    );
    assert.equal(outcome(events).status, "completed");
    assert.deepEqual(
      JSON.parse(events.find((e) => e.type === "model.response").text),
      { action },
    );
  }
});

test("common interactions preserve exact native options, scopes, multi-questions and form/url payloads", async () => {
  const cases = [
    [
      {
        method: "item/commandExecution/requestApproval",
        params: { availableDecisions: ["accept", "decline"] },
      },
      { choice: "accept" },
      { decision: "accept" },
    ],
    [
      {
        method: "session/request_permission",
        params: {
          options: [{ optionId: "once-7", kind: "allow_once", name: "Allow" }],
        },
      },
      { choice: "once-7" },
      { outcome: { outcome: "selected", optionId: "once-7" } },
    ],
    [
      {
        method: "permission",
        params: { name: "Bash", input: { command: "pwd" } },
      },
      { choice: "allow" },
      { behavior: "allow", updatedInput: { command: "pwd" } },
    ],
    [
      { method: "pi/toolApproval", params: { name: "edit" } },
      { choice: "deny" },
      { block: "Declined by user" },
    ],
    [
      { method: "approval", params: { choices: ["once", "deny"] } },
      { choice: "once" },
      { choice: "once" },
    ],
    [
      {
        method: "exec.approval.requested",
        params: { request: { command: "pwd" } },
      },
      { choice: "allow-once" },
      { decision: "allow-once" },
    ],
    [
      {
        method: "item/tool/requestUserInput",
        params: { questions: [{ id: "a", question: "Color?" }] },
      },
      { answers: { a: ["Blue"] } },
      { answers: { a: { answers: ["Blue"] } } },
    ],
    [
      {
        method: "AskUserQuestion",
        params: {
          input: { questions: [{ question: "Color?", multiSelect: true }] },
        },
      },
      { answers: { "Color?": ["Blue", "Red"] } },
      {
        behavior: "allow",
        updatedInput: {
          questions: [{ question: "Color?", multiSelect: true }],
          answers: { "Color?": "Blue, Red" },
        },
      },
    ],
    [
      {
        method: "clarify",
        params: { questions: [{ qid: "a", question: "Color?" }] },
      },
      { answers: { a: "Blue" } },
      { answers: { a: "Blue" } },
    ],
    [
      {
        method: "elicitation/create",
        params: { message: "Name", requestedSchema: { type: "object" } },
      },
      { action: "accept", content: { name: "Oak" } },
      { action: "accept", content: { name: "Oak" } },
    ],
    [
      {
        method: "mcpServer/elicitation/request",
        params: { mode: "url", url: "https://example.org/login" },
      },
      { action: "cancel" },
      { action: "cancel" },
    ],
  ];
  for (const [native, answer, expected] of cases) {
    const i = describeInteraction(native);
    assert.deepEqual(i.native, native);
    assert.deepEqual(answerInteraction(i, answer), expected);
    assert.deepEqual(
      await routeInteraction(
        { onInteraction: async () => answer },
        native,
        context,
      ),
      expected,
    );
  }
  assert.throws(
    () =>
      answerInteraction(describeInteraction(cases[0][0]), {
        choice: "acceptForSession",
      }),
    /invalid_interaction_choice/,
  );
  assert.throws(
    () =>
      answerInteraction(describeInteraction(cases[4][0]), { choice: "always" }),
    /invalid_interaction_choice/,
  );
  const original = { method: "future/form", params: { arbitrary: true } };
  assert.equal(describeInteraction(original).kind, "native");
  assert.deepEqual(
    await routeInteraction(
      {
        onInteraction: async () => {
          throw Error("must preserve escape hatch");
        },
        onRequest: async (request) => request.params,
      },
      original,
      context,
    ),
    { arbitrary: true },
  );
  const c = new AbortController();
  c.abort();
  await assert.rejects(
    routeInteraction(
      { onInteraction: async () => ({ choice: "allow" }) },
      cases[0][0],
      { ...context, signal: c.signal },
    ),
  );
});

test("new Codex permission grants keep the requested scope and payload visible", () => {
  const permissions = {
    network: { enabled: true },
    fileSystem: { write: ["/workspace/project"] },
  };
  const request = describeInteraction({
    method: "item/permissions/requestApproval",
    params: { permissions },
  });
  assert.deepEqual(request.permissions, permissions);
  assert.deepEqual(answerInteraction(request, { choice: "turn" }), {
    permissions,
    scope: "turn",
  });
  assert.deepEqual(answerInteraction(request, { action: "cancel" }), {
    permissions: {},
    scope: "turn",
  });
});
