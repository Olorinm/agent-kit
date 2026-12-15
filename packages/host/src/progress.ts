import { mcpFailure } from "./diagnostic.js";
import type { AgentEvent } from "./agent.js";
import type { JsonObject, JsonValue } from "./types.js";

export type ProgressEvent =
  | { type: "reasoning.delta"; runId: string; text: string; transient?: true }
  | {
      type: "usage";
      runId: string;
      scope: "turn" | "session" | "response" | "native";
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      reasoningTokens?: number;
      costUsd?: number;
      native: JsonValue;
    }
  | {
      type: "native.tool";
      runId: string;
      phase: "started" | "updated" | "finished";
      callId?: string;
      tool?: string;
      native: JsonValue;
    };
const obj = (v: unknown): JsonObject =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : {};

/** Add projections without consuming, rewriting or hiding the original native event. */
export function projectProgress(event: AgentEvent): AgentEvent[] {
  if (event.type !== "native.notification") return [event];
  const { method } = event.notification,
    p = obj(event.notification.params);
  const output: AgentEvent[] = [event];
  // Emit a separate safe summary. Never copy the native error, arguments or result.
  const item = obj(p.item);
  const failure = method === "mcpServer/startupStatus/updated" && p.status === "failed"
    ? mcpFailure("mcp_startup_failed", p.name)
    : method === "item/completed" && item.type === "mcpToolCall" &&
        (item.status === "failed" || item.error != null || obj(item.result).isError === true)
      ? mcpFailure("mcp_call_failed", item.server) : undefined;
  if (failure) output.push({ ...event, notification: { method: "host/diagnostic", params: failure } });
  const reason = (v: unknown, transient = false) => {
    if (typeof v === "string" && v)
      output.push({ type: "reasoning.delta", runId: event.runId, text: v, ...(transient ? { transient: true as const } : {}) });
  };
  const usage = (
    native: JsonObject,
    scope: "turn" | "session" | "response" | "native",
    names: Record<string, string>,
  ) => {
    const counts: Record<string, number> = {};
    for (const [name, key] of Object.entries(names))
      if (typeof native[key] === "number" && Number.isFinite(native[key]))
        counts[name] = native[key] as number;
    output.push({
      type: "usage",
      runId: event.runId,
      scope,
      native,
      ...counts,
    });
  };
  const tool = (
    native: JsonObject,
    phase: "started" | "updated" | "finished",
  ) =>
    output.push({
      type: "native.tool",
      runId: event.runId,
      phase,
      callId: [
        native.id,
        native.toolCallId,
        native.tool_use_id,
        native.tool_id,
      ].find((value): value is string => typeof value === "string"),
      tool: [native.name, native.toolName, native.tool_name, native.tool].find(
        (value): value is string => typeof value === "string",
      ),
      native,
    });
  if (
    method === "item/reasoning/textDelta" ||
    method === "item/reasoning/summaryTextDelta"
  )
    // The completed reasoning item carries the same text.
    reason(p.delta, true);
  if (method === "thread/tokenUsage/updated")
    usage(obj(obj(p.tokenUsage).total), "session", {
      inputTokens: "inputTokens",
      outputTokens: "outputTokens",
      cachedInputTokens: "cachedInputTokens",
      reasoningTokens: "reasoningOutputTokens",
    });
  if (["item/started", "item/completed"].includes(method)) {
    if (
      [
        "commandExecution",
        "fileChange",
        "mcpToolCall",
        "webSearch",
        "dynamicToolCall",
      ].includes(String(item.type))
    )
      tool(item, method.endsWith("started") ? "started" : "finished");
  }
  if (method === "claude.message") {
    const delta = obj(obj(p.event).delta);
    if (delta.type === "thinking_delta") reason(delta.thinking);
    if (p.type === "result")
      usage({ ...obj(p.usage), cost: p.total_cost_usd }, "native", {
        inputTokens: "input_tokens",
        outputTokens: "output_tokens",
        cachedInputTokens: "cache_read_input_tokens",
        costUsd: "cost",
      });
    if (p.type === "tool_progress") tool(p, "updated");
    const content = obj(p.message).content;
    if (Array.isArray(content))
      for (const item of content) {
        const block = obj(item);
        if (p.type === "assistant" && block.type === "tool_use")
          tool(block, "started");
        if (p.type === "user" && block.type === "tool_result")
          tool(block, "finished");
      }
  }
  if (method.startsWith("pi/")) {
    const native = obj(p.event);
    if (
      [
        "tool_execution_start",
        "tool_execution_update",
        "tool_execution_end",
      ].includes(String(native.type))
    )
      tool(
        native,
        native.type === "tool_execution_start"
          ? "started"
          : native.type === "tool_execution_end"
            ? "finished"
            : "updated",
      );
    if (native.type === "message_update" && obj(native.assistantMessageEvent).type === "thinking_delta")
      reason(obj(native.assistantMessageEvent).delta);
    if (native.type === "message_end" && obj(native.message).role === "assistant")
      usage(obj(obj(native.message).usage), "response", {
        inputTokens: "input", outputTokens: "output", cachedInputTokens: "cacheRead",
      });
  }
  if (method === "session/update") {
    const update = obj(p.update);
    // Legacy OpenCode carries child events on the root session with native
    // attribution in _meta. Canonical progress has no child identity field.
    if (obj(update._meta)["opencode/child-session"]) return output;
    if (update.sessionUpdate === "agent_thought_chunk")
      reason(obj(update.content).text);
    if (update.sessionUpdate === "usage_update") {
      // ACP used/size describe context occupancy, not billable input/output tokens.
      const cost = obj(update.cost);
      usage(update, "session", {
        inputTokens: "inputTokens",
        outputTokens: "outputTokens",
      });
      const projected = output.at(-1);
      if (
        projected?.type === "usage" &&
        cost.currency === "USD" &&
        typeof cost.amount === "number" &&
        Number.isFinite(cost.amount)
      )
        projected.costUsd = cost.amount;
    }
    if (
      ["tool_call", "tool_call_update"].includes(String(update.sessionUpdate))
    )
      tool(
        { ...update, id: update.toolCallId, name: update.title },
        ["completed", "failed"].includes(String(update.status))
          ? "finished"
          : update.sessionUpdate === "tool_call"
            ? "started"
            : "updated",
      );
  }
  if (method === "event") {
    const payload = obj(p.payload);
    if (p.type === "reasoning.delta") reason(payload.text);
    if (p.type === "usage" || p.type === "message.complete") {
      const u = obj(payload.usage);
      if (Object.keys(u).length)
        usage(u, "native", {
          inputTokens:
            typeof u.input_tokens === "number" ? "input_tokens" : "input",
          outputTokens:
            typeof u.output_tokens === "number" ? "output_tokens" : "output",
        });
    }
    if (["tool.start", "tool.result", "tool.complete"].includes(String(p.type)))
      tool(payload, p.type === "tool.start" ? "started" : "finished");
  }
  if (method === "agent") {
    const data = obj(p.data);
    if (p.stream === "reasoning") reason(data.delta);
    if (p.stream === "tool")
      tool(
        data,
        data.phase === "start"
          ? "started"
          : data.phase === "result"
            ? "finished"
            : "updated",
      );
    if (p.stream === "usage")
      usage(data, "native", {
        inputTokens: "input",
        outputTokens: "output",
        cachedInputTokens: "cacheRead",
      });
  }
  return output;
}
