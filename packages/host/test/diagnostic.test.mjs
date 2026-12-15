import assert from "node:assert/strict";
import test from "node:test";
import { diagnosticObserver } from "../dist/diagnostic.js";
import { projectProgress } from "../dist/progress.js";

function collect(...chunks) {
  const events = [];
  const observe = diagnosticObserver((category, details) => {
    assert.equal(category, details.category);
    assert.ok(Number.isFinite(Date.parse(details.timestamp)));
    events.push(details);
  });
  for (const chunk of chunks) observe(chunk);
  observe.flush();
  observe.flush();
  return events;
}

test("the same records classify identically across chunk boundaries and tracing spans", () => {
  const records = [
    "INFO MCP ready", "ERROR codex_models_manager::manager: request timed out",
    "2026-12-14T14:00:00Z WARN session_init.auth_mcp{a=1}:mcp.runtime_config.project_for_step:plugins_for_config{b=2}: codex_skills::interface: ignoring interface.icon_small under plugin assets/",
    "\x1b[31mWARN\x1b[0m codex_mcp::resources: MCP server 'node_repl' error -32601",
    "WARN codex_mcp::resources: MCP server 'node_repl' error -32601",
  ].join("\r\n");
  for (const chunks of [[records], [...records]]) {
    const events = collect(...chunks);
    assert.deepEqual(events.map(e => [e.category, e.code, e.source, e.server]), [
      ["runtime", "timeout", "codex_models_manager", undefined],
      ["plugin", "warning", "codex_skills", undefined],
      ["mcp", "method_not_found", "codex_mcp", "node_repl"],
    ]);
  }
});

test("ignore contextual fields, low levels and overlong records, never forward free text", () => {
  const events = collect("INFO MCP error count zero\n", "WARN MCP " + "x".repeat(9000), " ERROR\n",
    JSON.stringify({level:"WARN", target:"private", fields:{message:"login failed private"}, span:"mcp"}) + "\n",
    "ERROR MCP server 'private' failed\n");
  assert.deepEqual(events.map(e => e.category), ["auth", "mcp"]);
  assert.doesNotMatch(JSON.stringify(events), /private|login|failed/);
});

test("only terminal MCP failures generate structured summaries", () => {
  const report = (method, params) => projectProgress({type:"native.notification", runId:"r", threadId:"t", turnId:"u",
    notification:{method, params}}).filter(e => e.notification?.method === "host/diagnostic");
  for (const status of ["ready","starting","cancelled"])
    assert.equal(report("mcpServer/startupStatus/updated", {status}).length, 0);
  assert.equal(report("item/started", {item:{type:"mcpToolCall", status:"failed"}}).length, 0);
  assert.equal(report("item/completed", {item:{type:"commandExecution", status:"failed"}}).length, 0);
  assert.equal(report("item/completed", {item:{type:"mcpToolCall", status:"completed", error:null}}).length, 0);
  assert.equal(report("item/completed", {item:{type:"mcpToolCall", result:{isError:true}}}).length, 1);
});

test("distinguishes a terminal MCP word from a tracing path and respects explicit levels", () => {
  const records = collect("WARN mcp.runtime_config.project: unrelated warning\n",
    "ERROR Failed to initialize MCP.\n", '{"level":"INFO","message":"MCP failed"}\n');
  assert.deepEqual(records.map(e => e.category), ["runtime", "mcp"]);
});
