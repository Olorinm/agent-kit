import type { JsonObject, JsonValue } from "./types.js";
/** A notification with an explicit native session identity. */
export type SessionNotificationHandler = (threadId: string, method: string, params: JsonObject) => void;
/** Ordered, root-thread text. IDs are scoped to a single run. */
export interface AnswerSegment { id: string; text: string; phase?: "final_answer" }
export interface ProductToolResult {
  success: boolean;
  /** Optional native JSON result. Keep contentItems for runtimes without structured output. */
  structuredContent?: JsonValue;
  contentItems: Array<
    | { type: "inputText"; text: string }
    | { type: "inputImage"; imageUrl: string }
  >;
}
export interface SessionBinding {
  threadId: string;
  fingerprint: string;
  catalogHash?: string;
  /** Original Host identity used by session-derived configuration fingerprints. Preserve on native forks. */
  configurationSessionId?: string;
  /** Last duty accepted by a native ACP session. */
  instructionsHash?: string;
  agyRuntimeId?: string;
}
/** One writer per product session. A store failure prevents starting the turn. */
export interface BindingStore {
  list?(): Promise<Array<{ sessionId: string; binding: SessionBinding }>>;
  delete?(sessionId: string): Promise<void>;
  get(sessionId: string): Promise<SessionBinding | undefined>;
  set(sessionId: string, binding: SessionBinding): Promise<void>;
}
export class MemoryBindingStore implements BindingStore {
  private readonly bindings = new Map<string, SessionBinding>();
  async list() {
    return [...this.bindings].map(([sessionId, binding]) => ({
      sessionId,
      binding,
    }));
  }
  async delete(id: string) {
    this.bindings.delete(id);
  }
  async get(id: string) {
    return this.bindings.get(id);
  }
  async set(id: string, binding: SessionBinding) {
    this.bindings.set(id, { ...binding });
  }
}
export interface InteractionContext {
  sessionId: string;
  runId: string;
  threadId: string;
  turnId: string;
  signal: AbortSignal;
}
export interface ProductTool {
  name: string;
  description: string;
  inputSchema: JsonValue;
  /** Native output contract for structured results. MCP requires an object schema. */
  outputSchema?: JsonObject;
  annotations?: import("@modelcontextprotocol/sdk/types.js").ToolAnnotations;
  deferLoading?: boolean;
  /** Optional native tool namespace; currently used by the Codex adapter. */
  namespace?: string;
  execute?(
    input: JsonValue,
    context: InteractionContext & { callId: string },
  ): Promise<ProductToolResult>;
}
export interface TurnOutcome {
  status: "completed" | "cancelled" | "failed";
  error?: string;
  outcomeUnknown?: boolean;
}
export type AgentEvent =
  | import("./progress.js").ProgressEvent
  | { type: "turn.started"; runId: string }
  | {
      type: "control.result";
      runId: string;
      control: "compact";
      result: JsonObject;
    }
  | {
      type: "session.bound";
      runId: string;
      threadId: string;
      resumed: boolean;
      configuration?: JsonObject[];
      commands?: JsonObject[];
    }
  | {
      type: "native.notification";
      runId: string;
      notification: { method: string; params?: JsonValue };
      threadId: string;
      turnId: string;
    }
  /** `transient`: superseded by a completed native item; not kept after the run. */
  | { type: "assistant.delta"; runId: string; text: string; itemId?: string; transient?: true }
  | {
      type: "tool.started";
      runId: string;
      threadId?: string;
      turnId?: string;
      callId: string;
      tool: string;
      input: JsonValue;
    }
  | {
      type: "tool.finished";
      runId: string;
      threadId?: string;
      turnId?: string;
      callId: string;
      tool: string;
      result: ProductToolResult;
    }
  | { type: "model.response"; runId: string; text: string; segments?: AnswerSegment[] }
  | { type: "turn.finished"; runId: string; outcome: TurnOutcome };
