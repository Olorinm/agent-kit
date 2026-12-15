import { it, expect } from "vitest";
import { RunSummaryBuilder } from "../src/execution/run-summary.js";

it("pairs only matching bridge receipts one-to-one, excludes child work, persists no arguments", () => {
  const b = new RunSummaryBuilder();
  b.observe({ type: "session.bound", threadId: "root" });
  b.observe({ type: "tool.started", callId: "other", threadId: "child" });
  b.observe({ type: "tool.started", callId: "local", tool: "session_search", input: { key: "private" } });
  for (const callId of ["ag1", "ag2"])
    b.observe({
      type: "native.tool",
      callId,
      phase: "started",
      native: {
        sessionUpdate: "tool_call",
        name: "Run mcp_agent-host_session_search",
        rawInput: { key: "private", toolSummary: "summary" },
      },
    });
  expect(b.count()).toBe(2);
  b.observe({ type: "plan", steps: [{ status: "completed" }, { status: "in_progress" }] });
  b.observe({ type: "native.tool", phase: "finished", callId: "cmd", native: { status: "failed", exitCode: 1 } });
  expect(b.summary).toEqual({ plan: { done: 1, total: 2 } });
  b.observe({ type: "native.tool", phase: "finished", callId: "c", native: { status: "declined" } });
  expect(b.summary.rejected).toBe(true);
  b.observe({ type: "tool.started" });
  expect(b.count()).toBeUndefined();
});
