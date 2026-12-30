import { mcpFailure } from "./diagnostic.js";
import type { AgentEvent } from "./agent.js";
import type { JsonObject, JsonValue } from "./types.js";

import { snapshot, type PlanStep } from "./plans.js";
export type { PlanStep } from "./plans.js";
type Scope = {threadId?: string; turnId?: string; parentCallId?: string};
export type ProgressEvent = Scope & (
  | {type:"plan";runId:string;steps:PlanStep[];callId?:string}
  | {type:"session_info";runId:string;title:string}
  | {type:"incoming";runId:string;itemId:string;source:string}
  | {type:"tool.summary";runId:string;summary:string;callIds:string[]}
  | {type:"message.phase";runId:string;phase:"commentary"|"final_answer";itemId?:string;source:"native"|"inferred"}
  | {type:"diagnostic";runId:string;code:"hook_failed"|"tool_search_failed"|"retry"|"rate_limit"|"runtime_error"}

  | { type: "reasoning.delta"; runId: string; text: string; transient?: true }
  | {
      type: "usage";
      runId: string;
      scope: "turn" | "session" | "response" | "native";
      provider?: string; model?: string; requestId?: string; responseId?: string;
      semantics?: "incremental" | "cumulative" | "occupancy" | "aggregate" | "unknown";
      cacheWriteInputTokens?: number; inputIncludesCache?: boolean;
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      reasoningTokens?: number;
      costUsd?: number; contextUsed?:number; contextSize?:number;
      native: JsonValue;
    }
  | {
      type: "native.tool";
      runId: string;
      phase: "started" | "updated" | "finished";
      callId?: string;
      tool?: string;
      server?:string; status?:string; durationMs?:number; exitCode?:number;
      summary?:string; effect?:"none"|"external"|"local"; diffs?:JsonValue[];
      native: JsonValue;
    });
const obj = (v: unknown): JsonObject =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : {};

/** Use only response evidence, never the requested model. */
export function usageEvidence(u: JsonObject, msg: JsonObject) {
  const ids: Partial<Record<"model"|"provider"|"responseId"|"requestId",string>> = {};
  const names = {model:["model","modelId","model_id"],provider:["provider","providerId","provider_id"],
    responseId:["responseId","response_id"],requestId:["requestId","request_id"]};
  for(const key of Object.keys(names) as (keyof typeof names)[]) {
    const value = names[key].flatMap(k=>[u[k],msg[k]]).find(x=>typeof x==="string" && x.trim());
    if(typeof value==="string") ids[key]=value;
  }
  const write = u.cacheWriteInputTokens ?? u.cache_creation_input_tokens ?? u.cacheWrite ?? u.cachedWriteTokens;
  const usd = u.costUsd ?? u.total_cost_usd;
  return { ...ids, ...(typeof write==="number" && {cacheWriteInputTokens:write}),
    ...(typeof usd==="number" && {costUsd:usd}), ...(typeof u.inputIncludesCache==="boolean" && {inputIncludesCache:u.inputIncludesCache}) };
}

/** Add projections without consuming, rewriting or hiding the original native event. */
export function projectProgress(event: AgentEvent): AgentEvent[] {
  if (event.type !== "native.notification") return [event];
  const { method } = event.notification,
    p = obj(event.notification.params);
  const output: AgentEvent[] = [event];
  const runId = event.runId;
  const scope = {threadId:event.threadId,turnId:event.turnId,
    ...(typeof p.parent_tool_use_id === "string" && {parentCallId:p.parent_tool_use_id})};
  const plan = (rows: unknown, callId?: string) => {
    const steps = snapshot(rows);
    if (steps) output.push({type:"plan",runId,...scope,steps,callId});
  };
  const diagnostic = (code: Extract<ProgressEvent,{type:"diagnostic"}>["code"]) =>
    output.push({type:"diagnostic",runId,...scope,code});
  if (method === "turn/plan/updated") plan(p.plan);
  if (method.startsWith("hook/") && ["failed","blocked","error"].includes(String(p.status ?? obj(p.hook).status ?? obj(p.run).status))) diagnostic("hook_failed");
  if (method === "error") diagnostic(p.willRetry ? "retry" : "runtime_error");
  if (method === "claude.message" && p.type === "rate_limit_event" && obj(p.rate_limit_info).status === "rejected") diagnostic("rate_limit");
  if (method === "claude.message" && p.type === "tool_use_summary" && typeof p.summary === "string" && Array.isArray(p.preceding_tool_use_ids))
    output.push({type:"tool.summary",runId,...scope,summary:p.summary.slice(0,240),callIds:p.preceding_tool_use_ids.filter((x): x is string => typeof x === "string")});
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
      output.push({ type: "reasoning.delta", ...scope, runId: event.runId, text: v, ...(transient ? { transient: true as const } : {}) });
  };
  const usage = (
    native: JsonObject,
    scope: "turn" | "session" | "response" | "native",
    names: Record<string, string>,
  ) => {
    const claude = method === "claude.message", pi = method.startsWith("pi/");
    const msg = claude && p.type === "assistant" ? obj(p.message) : pi ? obj(obj(p.event).message) : p;
    const evidence = usageEvidence(native, msg);
    if (claude && typeof msg.id === "string") evidence.responseId = msg.id;
    const counts: Record<string, number> = {};
    for (const [name, key] of Object.entries(names))
      if (typeof native[key] === "number" && Number.isFinite(native[key]))
        counts[name] = native[key] as number;
    output.push({
      type: "usage",
      runId: event.runId,
      scope,
      threadId:event.threadId,turnId:event.turnId, ...evidence,
      ...(typeof p.parent_tool_use_id === "string" && {parentCallId:p.parent_tool_use_id}),
      ...(method === "thread/tokenUsage/updated" ? {inputIncludesCache:true,semantics:"cumulative" as const} :
        method === "session/update" ? {semantics:"occupancy" as const} :
        claude || pi ? {inputIncludesCache:false, semantics:scope === "response" ? "incremental" as const : "aggregate" as const} :
          {semantics:"unknown" as const}),
      native,
      ...counts,
    });
  };
  const tool = (
    native: JsonObject,
    phase: "started" | "updated" | "finished",
  ) => {
    const input = obj(native.rawInput ?? native.input ?? native.args ?? native.arguments);
    const result = obj(native.rawOutput ?? native.result);
    const name = [native.name,native.toolName,native.tool_name,native.tool,native.type].find((x): x is string => typeof x === "string");
    const server = typeof native.server === "string" ? native.server : /^mcp__(.+?)__/.exec(name ?? "")?.[1];
    const exits = [native, result, obj(native.result), obj(native.output)].flatMap(x => [x.exitCode,x.exit_code]).filter((x): x is number => typeof x === "number");
    const exitCode = exits.find(x => x !== 0) ?? exits[0];
    const state = String(native.status ?? result.status ?? "").toLowerCase();
    const status = ["cancelled","canceled","interrupted","unknown","declined","rejected","blocked","incomplete"].includes(state) ? state :
      exitCode || ["failed","error"].includes(state) || [native,result,obj(native.result)].some(x => x.error != null || x.success === false || x.ok === false || x.isError || x.is_error) ? "failed" :
      typeof native.status === "string" ? native.status : undefined;
    const summary = input.toolSummary ?? input.description ?? input.title;
    const diffs = Array.isArray(native.content) ? native.content.filter(x=>obj(x).type==="diff") : [];
    const external = server === "cua_repl" || /^(?:Run mcp_agent-host_|mcp__agent_host__)?(?:channel|partners|threads)$/.test(name ?? "");
    output.push({
      type: "native.tool",...scope,server,
      status,
      effect:external ? "external" : native.kind === "edit" || native.type === "fileChange" || input.run_in_background ? "local" : "none",
      ...(typeof summary==="string" && {summary:summary.slice(0,240)}),
      ...(typeof exitCode==="number" && {exitCode}),
      ...(typeof native.durationMs==="number" && {durationMs:native.durationMs}),
      ...(diffs.length && {diffs}),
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
  };
  if (method === "item/completed") {
    if (item.type==="agentMessage" && typeof item.id==="string" && (item.phase==="commentary" || item.phase==="final_answer"))
      output.push({type:"message.phase",runId,...scope,itemId:item.id,phase:item.phase,source:"native"});
    if (item.type==="functionCallOutput" && item.namespace==="mau" && typeof item.id==="string" && item.name==="partners")
      output.push({type:"incoming",runId,...scope,itemId:item.id,source:"partners"});
    if (item.type==="plan") plan(item.steps);
  }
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
  if (method === "item/mcpToolCall/progress" && typeof p.itemId === "string" && p.itemId && typeof p.message === "string")
    output.push({ type: "native.tool", ...scope, runId, phase: "updated", callId: p.itemId,
      summary: p.message.slice(0, 240), native: p });
  if (["item/started", "item/completed"].includes(method)) {
    if (
      [
        "commandExecution",
        "fileChange",
        "mcpToolCall",
        "webSearch",
        "dynamicToolCall","imageView","imageGeneration","contextCompaction","collabAgentToolCall","subAgentActivity",
      ].includes(String(item.type))
    )
      tool(item, method.endsWith("started") ? "started" : "finished");
  }
  if (method === "claude.message") {
    const delta = obj(obj(p.event).delta);
    if (delta.type === "thinking_delta") reason(delta.thinking);
    if (p.type === "assistant" && obj(p.message).usage)
      usage(obj(obj(p.message).usage), "response", {
        inputTokens:"input_tokens", cachedInputTokens:"cache_read_input_tokens", outputTokens:"output_tokens"
      });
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
    if (update.sessionUpdate === "session_info_update" && typeof update.title === "string" && update.title.trim())
      output.push({type:"session_info",runId,...scope,title:update.title.trim().replace(/\s+/g," ").slice(0,200)});
    if (update.sessionUpdate === "plan") plan(update.entries);
    if (update.status === "completed" && /^(Run )?update_steps$/.test(String(update.title)))
      plan(obj(update.rawInput ?? update.args).steps, typeof update.toolCallId === "string" ? update.toolCallId : undefined);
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
      if (projected?.type==="usage") {
        if (typeof update.used==="number") projected.contextUsed = update.used;
        if (typeof update.size==="number") projected.contextSize = update.size;
      }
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
        ["completed","failed","cancelled","canceled","rejected","interrupted","error"].includes(String(update.status))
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
  if (method === "openclaw/session.usage" && event.threadId && p.key === event.threadId) {
    // Gateway contextTokens is the window budget. Only a fresh total is occupancy.
    const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
    const capacity = count(p.contextTokens) && p.contextTokens > 0 ? p.contextTokens : undefined;
    const used = p.totalTokensFresh === true && count(p.totalTokens) ? p.totalTokens : undefined;
    if (capacity !== undefined || used !== undefined)
      output.push({ type: "usage", runId, ...scope, scope: "session", semantics: "occupancy", native: p,
        ...(capacity !== undefined && {contextSize: capacity}), ...(used !== undefined && {contextUsed: used}) });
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
