import test from "node:test";
import assert from "node:assert/strict";
import { projectProgress } from "../dist/index.js";

test("progress keeps raw messages and marks usage scope rather than inventing totals", () => {
  const native = {
    type: "native.notification",
    runId: "r",
    threadId: "t",
    turnId: "u",
    notification: {
      method: "claude.message",
      params: {
        type: "stream_event",
        event: {
          delta: {
            type: "thinking_delta",
            thinking: "A public reasoning update",
          },
        },
      },
    },
  };
  assert.deepEqual(projectProgress(native), [
    native,
    { type: "reasoning.delta", threadId:"t",turnId:"u", runId: "r", text: "A public reasoning update" },
  ]);
  const usage = {
    ...native,
    notification: {
      method: "thread/tokenUsage/updated",
      params: { tokenUsage: { total: { inputTokens: 15, outputTokens: 4 } } },
    },
  };
  assert.equal(projectProgress(usage)[1].scope, "session");
  assert.equal(projectProgress(usage)[1].inputTokens, 15);
});

test("tool progress projects actual Codex, Claude, Pi, Hermes and OpenClaw event shapes with stable call IDs", () => {
  const cases = [
    ["item/started", { item: { type: "mcpToolCall", id: "call", tool: "lookup" } }, "started"],
    ["item/mcpToolCall/progress", { threadId: "t", turnId: "u", itemId: "call", message: "page 2" }, "updated"],
    ["item/completed", { item: { type: "mcpToolCall", id: "call", tool: "lookup" } }, "finished"],
    [
      "claude.message",
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "call", name: "read", input: {} }],
        },
      },
      "started",
    ],
    [
      "claude.message",
      {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "call", content: "done" },
          ],
        },
      },
      "finished",
    ],
    [
      "claude.message",
      { type: "tool_progress", tool_use_id: "call", tool_name: "read" },
      "updated",
    ],
    [
      "pi/tool_execution_start",
      {
        event: {
          type: "tool_execution_start",
          toolCallId: "call",
          toolName: "read",
          args: {},
        },
      },
      "started",
    ],
    [
      "pi/tool_execution_end",
      {
        event: {
          type: "tool_execution_end",
          toolCallId: "call",
          toolName: "read",
          entry: {},
        },
      },
      "finished",
    ],
    [
      "event",
      {
        type: "tool.complete",
        payload: { tool_id: "call", name: "read", result: "done" },
      },
      "finished",
    ],
    [
      "agent",
      {
        stream: "tool",
        data: {
          phase: "result",
          toolCallId: "call",
          name: "read",
          result: "done",
        },
      },
      "finished",
    ],
  ];
  for (const [method, params, phase] of cases) {
    const event = {
      type: "native.notification",
      runId: "r",
      notification: { method, params },
    };
    const projected = projectProgress(event);
    assert.equal(projected[0], event);
    assert.equal(projected.length, 2);
    assert.equal(projected[1].type, "native.tool");
    assert.equal(projected[1].callId, "call");
    assert.equal(projected[1].phase, phase);
    if (method === "item/mcpToolCall/progress") {
      assert.equal(projected[1].summary, params.message);
      assert.deepEqual(projected[1].native, params);
    }
  }
});
