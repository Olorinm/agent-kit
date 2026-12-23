import { mcpToolResult } from "./image-content.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ProductTool, InteractionContext, AgentEvent } from "./agent.js";
import type { AsyncEventQueue } from "./async-event-queue.js";
import type { HostToolBridge } from "./acp/tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { abortable } from "./abortable.js";
export function productToolBridge(
  tools: ProductTool[],
  context: InteractionContext,
  queue: Pick<AsyncEventQueue<AgentEvent>, "push">,
): HostToolBridge {
  let inFlight = 0;
  const calls = new Map<
    string,
    { signature: string; result: Promise<CallToolResult> }
  >();
  return {
    draining: () => inFlight > 0,
    descriptors: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: object(tool.inputSchema),
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    })),
    call: async (name, input, callId, cancellation) => {
      const signature = JSON.stringify({ name, input });
      const old = calls.get(callId);
      if (old) {
        if (old.signature !== signature) throw new Error("tool_call_id_reused");
        return old.result;
      }
      const result = (async (): Promise<CallToolResult> => {
        const tool = tools.find((tool) => tool.name === name);
        const signal = cancellation ? AbortSignal.any([context.signal, cancellation]) : context.signal;
        signal.throwIfAborted();
        if (!tool?.execute) throw new Error("tool_not_available");
        queue.push({
          type: "tool.started",
          runId: context.runId,
          callId,
          tool: name,
          input: input as JsonValue,
        });
        const pending = tool.execute(input as JsonValue, { ...context, signal, callId });
        inFlight++;
        const execution = await abortable(Promise.resolve(pending).finally(() => { inFlight--; }), signal).catch((error) => ({
          success: false,
          contentItems: [{ type: "inputText" as const, text: String(error) }],
        }));
        const { result, response } = mcpToolResult(execution);
        queue.push({
          type: "tool.finished",
          runId: context.runId,
          callId,
          tool: name,
          result,
        });
        return response;
      })();
      calls.set(callId, { signature, result });
      return result;
    },
  };
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}
