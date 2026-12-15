import type { AgentEvent } from "./agent.js";
import type { JsonObject, JsonValue } from "./types.js";

export interface PlanStep {
  stepId: string;
  title: string;
  status: "pending" | "in_progress" | "completed" | "failed" | "cancelled";
  order: number;
  activeForm?: string;
}
const obj = (x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? (x as JsonObject) : {});
const label = (x: unknown) => (typeof x === "string" ? x.trim().replace(/\s+/g, " ").slice(0, 300) : "");
function status(x: unknown): PlanStep["status"] {
  switch (x) {
    case "done":
    case "completed":
      return "completed";
    case "in_progress":
    case "inProgress":
    case "running":
      return "in_progress";
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "failed":
      return "failed";
    default:
      return "pending";
  }
}
export function snapshot(rows: unknown): PlanStep[] | undefined {
  if (!Array.isArray(rows) || rows.length > 500) return;
  const steps = rows.map((x, order) => {
    const row = obj(x),
      activeForm = label(row.activeForm);
    return {
      stepId: label(row.id) || String(order),
      order,
      status: status(row.status),
      title: label(row.step ?? row.title ?? row.content),
      ...(activeForm && { activeForm }),
    };
  });
  if (steps.every((s) => s.title)) return steps;
}

// Only a successful main-thread result commits a Claude plan mutation.
export function claudePlans() {
  const pending = new Map<string, JsonObject>();
  const tasks = new Map<string, PlanStep>();
  return (event: AgentEvent): AgentEvent[] => {
    if (event.type !== "native.tool" || event.parentCallId || !event.callId) return [];
    const { callId, runId, threadId } = event,
      native = obj(event.native);
    if (event.phase === "started" && ["TodoWrite", "TaskCreate", "TaskUpdate", "ToolSearch"].includes(event.tool ?? ""))
      pending.set(callId, native);
    if (event.phase !== "finished") return [];
    const call = pending.get(callId);
    pending.delete(callId);
    if (!call) return [];
    if (call.name === "ToolSearch")
      return native.is_error || native.isError
        ? [{ type: "diagnostic", runId, threadId, code: "tool_search_failed" }]
        : [];
    if (native.is_error || native.isError) return [];
    const input = obj(call.input);
    let steps: PlanStep[] | undefined;
    if (call.name === "TodoWrite") steps = snapshot(input.todos);
    else {
      const content = Array.isArray(native.content) ? obj(native.content[0]).text : native.content;
      const message = typeof content === "string" ? content : "";
      let result: JsonValue = native.content ?? null;
      try {
        result = JSON.parse(message);
      } catch {
        /* text receipt */
      }
      const stepId =
        label(input.taskId ?? obj(result).taskId ?? obj(obj(result).task).id) ||
        /Task #(\d+) created/i.exec(message)?.[1];
      if (!stepId) return [];
      const previous = tasks.get(stepId);
      const title = label(input.subject) || previous?.title;
      if (input.status === "deleted") tasks.delete(stepId);
      else if (title)
        tasks.set(stepId, {
          stepId,
          title,
          status: status(input.status ?? previous?.status),
          order: previous?.order ?? tasks.size,
          activeForm: label(input.activeForm) || previous?.activeForm,
        });
      else return [];
      steps = [...tasks.values()].map((s, order) => ({ ...s, order }));
    }
    return steps ? [{ type: "plan", runId, threadId, steps, callId }] : [];
  };
}

// An ACP completion can carry just the call id and status. Never infer a
// successful plan from a start, nor let a previous turn populate this one.
export function acpPlans() {
  const pending = new Map<string, PlanStep[]>();
  return (event: AgentEvent): AgentEvent[] => {
    if (event.type !== "native.tool" || event.parentCallId || !event.callId) return [];
    const native = obj(event.native);
    if (!native.sessionUpdate) return [];
    const { callId, runId, threadId } = event;
    const input = obj(native.rawInput ?? native.args);
    const supplied = /^(Run )?update_steps$/.test(String(native.title)) && snapshot(input.steps);
    if (supplied) pending.set(callId, supplied);
    if (event.phase !== "finished") return [];
    const steps = pending.get(callId);
    pending.delete(callId);
    // Self-contained completions were already emitted by projectProgress.
    return steps && !supplied && native.status === "completed"
      ? [{ type: "plan", runId, threadId, callId, steps }]
      : [];
  };
}
