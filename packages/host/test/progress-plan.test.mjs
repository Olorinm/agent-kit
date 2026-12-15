import test from "node:test";
import assert from "node:assert/strict";
import { projectProgress } from "../dist/progress.js";
import { acpPlans, claudePlans } from "../dist/plans.js";

function project(method, params) {
  const event = { type: "native.notification", runId: "r", threadId: "root", notification: { method, params } };
  const [raw, ...rows] = projectProgress(event);
  assert.equal(raw, event);
  return rows;
}
test("scope, typed metadata, safe diagnostics and plan snapshot", () => {
  const [p] = project("turn/plan/updated", { plan: [{ step: "A", status: "inProgress" }] });
  assert.deepEqual(p.steps, [{ stepId: "0", order: 0, title: "A", status: "in_progress" }]);
  for (const type of ["imageView", "contextCompaction", "imageGeneration", "collabAgentToolCall"]) {
    const [row] = project("item/completed", { item: { type, id: "1", status: "completed", durationMs: 13 } });
    assert.equal(row.callId, "1");
    assert.equal(row.threadId, "root");
    assert.equal(row.durationMs, 13);
  }
  const [hook] = project("hook/completed", { status: "failed", stderr: "PRIVATE" });
  assert.equal(hook.code, "hook_failed");
  assert.ok(!JSON.stringify(hook).includes("PRIVATE"));
  const [title] = project("session/update", { update: { sessionUpdate: "session_info_update", title: "A\nB" } });
  assert.equal(title.title, "A B");
});
test("ACP sparse completion commits once", () => {
  const acp = acpPlans();
  const send = (update) => project("session/update", { update: { toolCallId: "a", ...update } }).flatMap(acp);
  assert.deepEqual(
    send({ sessionUpdate: "tool_call", title: "Run update_steps", rawInput: { steps: [{ title: "Check" }] } }),
    [],
  );
  const finish = () => send({ sessionUpdate: "tool_call_update", status: "completed" });
  assert.equal(finish()[0].steps[0].title, "Check");
  assert.deepEqual(finish(), []);
});
test("Claude task updates require matching successful root receipts; failures disclose only codes", () => {
  const apply = claudePlans();
  function call(name, input, result, parent_tool_use_id) {
    const id = "a";
    const send = (type, block) =>
      project("claude.message", { type, parent_tool_use_id, message: { content: [block] } }).flatMap(apply);
    assert.deepEqual(send("assistant", { type: "tool_use", id, name, input }), []);
    return send("user", { type: "tool_result", tool_use_id: id, ...result });
  }
  assert.deepEqual(call("TaskCreate", { subject: "X" }, { content: "Task #1 created" }, "child"), []);
  assert.equal(call("TaskCreate", { subject: "A" }, { content: "Task #1 created" })[0].steps.length, 1);
  assert.deepEqual(call("TaskUpdate", { taskId: "1", subject: "Bad" }, { is_error: true }), []);
  const [plan] = call("TaskUpdate", { taskId: "1", status: "completed" }, {});
  assert.equal(plan.steps[0].title, "A");
  assert.equal(plan.steps[0].status, "completed");
  assert.equal(call("ToolSearch", { query: "PRIVATE" }, { is_error: true })[0].code, "tool_search_failed");
});
