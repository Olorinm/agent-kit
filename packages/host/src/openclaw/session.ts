import { contextData } from "../turn-context.js";
import { gatewayStorageIdentity } from "../storage.js";
import { SessionManager, sessionPage } from "../sessions.js";
import { projectProgress } from "../progress.js";
import {
  InteractionUnanswered,
  routeInteraction,
  type InteractionHandler,
} from "../interactions.js";
import { createHash, randomUUID } from "node:crypto";
import { AsyncEventQueue } from "../async-event-queue.js";
import { abortable } from "../abortable.js";
import {
  MemoryBindingStore,
  type AgentEvent,
  type BindingStore,
  type InteractionContext,
  type ProductTool,
  type TurnOutcome,
} from "../agent.js";
import type { JsonObject, JsonValue } from "../types.js";
import { productToolBridge } from "../product-tool-bridge.js";
import { AcpHostToolBridgeServer } from "../acp/tool-bridge.js";
import type { HostToolBridge } from "../acp/tools.js";
import {
  OpenClawGatewayClient,
  type GatewayEventFrame,
  type OpenClawGatewayConnection,
} from "./client.js";

export interface OpenClawAgentOptions extends OpenClawGatewayConnection {
  onSessionNotification?: import("../agent.js").SessionNotificationHandler;
  bindings?: BindingStore;
  client?: OpenClawGatewayClient;
  waitSliceMs?: number;
  cancellationGraceMs?: number;
}
export interface OpenClawRunRequest {
  onInteraction?: InteractionHandler;
  onRequest?(
    request: { method: string; params?: JsonValue },
    context: InteractionContext,
  ): Promise<JsonValue | undefined>;
  sessionId: string;
  runId?: string;
  sessionKey?: string;
  cwd?: string;
  input: string;
  attachments?: Array<{ name: string; mediaType: string; data: string }>;
  instructions: string;
  turnInstructions?: string;
  context?: string;
  model?: string;
  thinking?: string;
  /** Native one-turn chat.send setting; availability remains model/provider owned. */
  fastMode?: boolean | "auto" | "ultrafast";
  tools?: ProductTool[];
  toolBridge?: HostToolBridge;
  bindings?: BindingStore;
  signal?: AbortSignal;
  /** Native agent RPC places stable instructions in extraSystemPrompt. */
  method?: "chat.send" | "agent";
  beforeTurn?(
    client: OpenClawGatewayClient,
    context: InteractionContext & { selectedModel?: JsonObject },
  ): Promise<void>;
}

/** Protocol 4 Gateway sessions. Product tools require the optional bundled Gateway plugin. */
export class OpenClawAgent {
  readonly client: OpenClawGatewayClient;
  private readonly bindings: BindingStore;
  private readonly bridge = new AcpHostToolBridgeServer();
  private readonly active = new Map<string, AbortController>();
  private readonly unsettled = new Set<string>();
  private closed = false;
  get sessions(): SessionManager {
    return (this.sessionManager ??= new SessionManager(
      this.bindings,
      () => this.active.size > 0,
      {
        list: async (o) => {
          const n = object(
            await this.client.request(
              "sessions.list",
              { limit: o.limit ?? 100 },
              { signal: o.signal, timeoutMs: 30_000 },
            ),
          );
          return sessionPage(n.sessions, n);
        },
        history: async (id, o) => {
          const n = object(
            await this.client.request(
              "chat.history",
              { sessionKey: id, limit: o.limit ?? 100 },
              { signal: o.signal, timeoutMs: 30_000 },
            ),
          );
          return sessionPage(n.messages, n);
        },
        fork: async (id, o) => {
          if (!o.entryId) throw new Error("native_fork_entry_id_required");
          const n = object(
            await this.client.request(
              "sessions.fork",
              { sessionKey: id, entryId: o.entryId },
              { signal: o.signal, timeoutMs: 30_000 },
            ),
          );
          return String(n.sessionKey ?? "");
        },
        delete: async (id, o) => {
          const n = object(
            await this.client.request(
              "sessions.delete",
              { key: id, deleteTranscript: true },
              { signal: o.signal, timeoutMs: 30_000 },
            ),
          );
          if (n.ok !== true || n.deleted !== true)
            throw new Error("native_delete_not_confirmed");
        },
      },
    ));
  }
  private readonly steering = new Map<
    string,
    (input: string, dispatchId?: string) => Promise<JsonObject>
  >();
  async steer(sessionId: string, input: string, dispatchId?: string) {
    const send = this.steering.get(sessionId);
    if (!send) throw new Error("run_not_found");
    return send(input, dispatchId);
  }
  private sessionManager?: SessionManager;
  private readonly removeSessionListener?: () => void;
  constructor(private readonly options: OpenClawAgentOptions) {
    this.client = options.client ?? new OpenClawGatewayClient(options);
    this.bindings = options.bindings ?? new MemoryBindingStore();
    if (options.onSessionNotification) this.removeSessionListener = this.client.addEventListener(frame => {
      const params = object(frame.payload);
      // Questions belong only to the matching live interaction. Never journal
      // operator answers or secret-store prompts as background session events.
      if (frame.event.startsWith("question.")) return;
      if (typeof params.sessionKey === "string") options.onSessionNotification!(params.sessionKey, frame.event, params);
    });
  }
  close() {
    this.closed = true;
    this.removeSessionListener?.();
    for (const controller of this.active.values())
      controller.abort(new Error("agent_closed"));
    this.client.close();
    this.bridge.close();
  }
  async *run(request: OpenClawRunRequest): AsyncIterable<AgentEvent> {
    const queue = new AsyncEventQueue<AgentEvent>();
    const controller = new AbortController();
    const cancel = () => controller.abort(request.signal?.reason);
    if (request.signal?.aborted) cancel();
    request.signal?.addEventListener("abort", cancel, { once: true });
    const producer = this.produce(request, controller, queue).finally(() =>
      queue.close(),
    );
    try {
      for await (const event of queue) yield* projectProgress(event);
      await producer;
    } finally {
      controller.abort(new Error("consumer_closed"));
      request.signal?.removeEventListener("abort", cancel);
      await producer;
    }
  }
  private async produce(
    request: OpenClawRunRequest,
    controller: AbortController,
    queue: AsyncEventQueue<AgentEvent>,
  ) {
    const runId = request.runId ?? randomUUID();
    const lockKey =
      request.sessionKey ??
      this.options.sessionKey ??
      `agent:main:agent-host-${createHash("sha256").update(request.sessionId).digest("hex")}`;
    let sessionKey = lockKey;
    const context: InteractionContext = {
      sessionId: request.sessionId,
      runId,
      threadId: sessionKey,
      turnId: runId,
      signal: controller.signal,
    };
    let owns = false,
      sent = false,
      settled = false,
      text = "",
      nativeRunId = runId,
      terminalError = "";
    let outcome: TurnOutcome = {
      status: "failed",
      error: "native_terminal_missing",
      outcomeUnknown: true,
    };
    const cleanup: Array<() => void> = [];
    let toolsBound = false;
    queue.push({ type: "turn.started", runId });
    try {
      const method = request.method ?? "agent";
      this.sessionManager?.assertIdle(request.sessionId);
      if (this.closed) throw new Error("agent_closed");
      if (this.active.has(lockKey)) throw new Error("session_busy");
      if (this.unsettled.has(lockKey))
        throw new Error("native_run_outcome_unresolved");
      this.active.set(lockKey, controller);
      owns = true;
      context.signal.throwIfAborted();
      await this.client.ensureConnected();
      context.signal.throwIfAborted();
      const store = request.bindings ?? this.bindings;
      const binding = await store.get(request.sessionId);
      // A native fork changes its storage key, not the source configuration.
      // Retaining the source identity also preserves pre-fork/older fingerprints.
      const configurationKey =
        request.sessionKey ??
        this.options.sessionKey ??
        `agent:main:agent-host-${createHash("sha256")
          .update(binding?.configurationSessionId ?? request.sessionId)
          .digest("hex")}`;
      const fingerprint = gatewayStorageIdentity(this.options.url, configurationKey);
      if (binding && binding.fingerprint !== fingerprint)
        throw new Error("session_storage_changed");
      if (binding) {
        const restored = object(
          await this.client.request(
            "sessions.resolve",
            { key: binding.threadId, allowMissing: true },
            { timeoutMs: 15_000, signal: context.signal },
          ),
        );
        if (restored.ok !== true || typeof restored.key !== "string")
          throw new Error("native_session_missing");
        sessionKey = restored.key;
      }
      const selectedModel = request.model
        ? await selectOpenClawModel(
            this.client,
            sessionKey,
            request.model,
            context.signal,
          )
        : undefined;
      if (typeof selectedModel?.sessionKey === "string")
        sessionKey = selectedModel.sessionKey;
      if (request.fastMode !== undefined && method === "agent") {
        const patch = object(await this.client.request("sessions.patch", { key: sessionKey, fastMode: request.fastMode }, { timeoutMs: 15_000, signal: context.signal }));
        if (object(patch.entry).fastMode !== request.fastMode)
          throw new Error("openclaw_gateway_fast_mode_mismatch");
      }
      context.threadId = sessionKey;
      const toolBridge =
        request.toolBridge ??
        (request.tools?.length
          ? productToolBridge(request.tools, context, queue)
          : undefined);
      if (toolBridge) {
        if (
          !["localhost", "127.0.0.1", "[::1]"].includes(
            new URL(this.options.url).hostname,
          )
        )
          throw new Error("openclaw_product_tools_require_local_gateway");
        const capabilities = object(
          await this.client.request(
            "agent-host.describe",
            {},
            { timeoutMs: 15_000, signal: context.signal },
          ),
        );
        if (capabilities.protocol !== 1 || capabilities.productTools !== true)
          throw new Error("openclaw_product_tools_plugin_required");
        const scoped = await this.bridge.prepare({
          scope: JSON.stringify({ sessionKey, runId }),
          bridge: toolBridge,
        });
        scoped.activate(toolBridge);
        cleanup.push(() => scoped.deactivate(toolBridge));
        const env = Object.fromEntries(
          scoped.mcpServer.env.map((e) => [e.name, e.value]),
        );
        const bind = async () => {
          const bound = object(await this.client.request("agent-host.bind", {
            sessionKey, runId, endpoint: env.AGENT_HOST_TOOL_ENDPOINT, token: env.AGENT_HOST_TOOL_TOKEN,
            tools: toolBridge.descriptors,
          }, { timeoutMs: 15_000, signal: context.signal }));
          if (bound.ok !== true) throw new Error("openclaw_product_tools_binding_failed");
        };
        await bind();
        toolsBound = true;
        let renewing = false;
        const renewal = setInterval(async () => {
          if (renewing || context.signal.aborted) return;
          renewing = true;
          try {
            const result = object(await this.client.request("agent-host.renew", { sessionKey, runId },
              { timeoutMs: 15_000, signal: context.signal }));
            if (result.error === "binding_missing" && toolsBound) await bind();
          } catch {
            // A missed heartbeat does not establish that the native turn ended.
          } finally { renewing = false; }
        }, 20_000);
        renewal.unref();
        cleanup.push(() => clearInterval(renewal));
      }
      await store.set(request.sessionId, {
        threadId: sessionKey,
        fingerprint,
        ...(binding?.configurationSessionId
          ? { configurationSessionId: binding.configurationSessionId }
          : {}),
      });
      queue.push({
        type: "session.bound",
        runId,
        threadId: sessionKey,
        resumed: !!binding,
      });
      await abortable(
        request.beforeTurn?.(this.client, { ...context, selectedModel }) ??
          Promise.resolve(),
        context.signal,
      );
      const accepted = new Set([runId]);
      const early: GatewayEventFrame[] = [];
      let acknowledged = false;
      let streamingSource: "agent" | "chat" | undefined;
      let agentText = "",
        chatText = "",
        finalChatText: string | undefined;
      // The same native ID can occur in both namespaces. A resolved or repeated
      // event must never prompt the product a second time.
      const interactions = new Map<string, AbortController>();
      cleanup.push(() => {
        for (const c of interactions.values()) c.abort();
        interactions.clear();
      });
      const project = (frame: GatewayEventFrame) => {
        const payload = object(frame.payload);
        if (frame.event.startsWith("question.") || frame.event === "exec.approval.requested" ||
            frame.event === "exec.approval.resolved") {
          handleGatewayInteraction({
            client: this.client, request, context, controller, accepted, interactions,
          }, frame.event, payload);
          return;
        }
        if (typeof payload.runId !== "string" || !accepted.has(payload.runId))
          return;
        if (frame.event === "chat" && payload.sessionKey !== sessionKey) return;
        queue.push({
          type: "native.notification",
          runId,
          notification: { method: frame.event, params: payload },
          threadId: sessionKey,
          turnId: nativeRunId,
        });
        const data = object(payload.data);
        const source =
          frame.event === "agent" && payload.stream === "assistant"
            ? "agent"
            : frame.event === "chat"
              ? "chat"
              : undefined;
        if (source) {
          let next =
            source === "agent"
              ? extractText(data) || extractText(payload)
              : extractText(payload.message);
          if (source === "chat" && typeof payload.deltaText === "string")
            next = chatText + payload.deltaText;
          if (
            source === "agent" &&
            (next.trim() === "NO_REPLY" ||
              (next.includes('"payloads"') && next.includes('"runId"')))
          )
            next = "";
          if (next) {
            const previous = source === "agent" ? agentText : chatText;
            const delta = next.startsWith(previous)
              ? next.slice(previous.length)
              : next;
            const updated = next.startsWith(previous) ? next : previous + next;
            if (source === "agent") agentText = updated;
            else chatText = updated;
            streamingSource ??= source;
            if (streamingSource === source && delta) {
              text = updated;
              queue.push({ type: "assistant.delta", runId, text: delta });
            }
          }
          if (source === "chat" && payload.state === "final")
            finalChatText = extractText(payload.message) || chatText;
          if (source === "chat" && payload.state === "error")
            terminalError = String(
              payload.errorMessage ?? "openclaw_gateway_run_failed",
            );
        }
        if (
          frame.event === "agent" &&
          payload.stream === "lifecycle" &&
          data.phase === "error"
        )
          terminalError = String(data.error ?? "openclaw_gateway_run_failed");
      };
      cleanup.push(
        this.client.addEventListener((frame) => {
          if (!acknowledged) {
            if (early.length < 1024) early.push(frame);
          } else project(frame);
        }),
      );
      const waitController = new AbortController();
      cleanup.push(this.client.onDisconnect(() => waitController.abort(new Error("openclaw_gateway_disconnected"))));
      let grace: ReturnType<typeof setTimeout> | undefined;
      let cancelFailure: unknown;
      let cancellation: Promise<boolean> | undefined;
      let cancelRunId: string | undefined;
      const abort = () => {
        if (!sent || settled) return;
        if (cancelRunId === nativeRunId) return;
        cancelRunId = nativeRunId;
        cancellation = this.client
          .request(
            "chat.abort",
            { sessionKey, runId: nativeRunId },
            { timeoutMs: 10_000 },
          )
          .then((receipt) => object(receipt).aborted === true)
          .catch((error) => {
            cancelFailure = error;
            return false;
          });
        grace ??= setTimeout(
          () =>
            waitController.abort(
              new Error(
                `openclaw_cancel_unsettled${cancelFailure ? ":" + String(cancelFailure) : ""}`,
              ),
            ),
          this.options.cancellationGraceMs ?? 15_000,
        );
      };
      context.signal.addEventListener("abort", abort, { once: true });
      cleanup.push(() => {
        context.signal.removeEventListener("abort", abort);
        if (grace) clearTimeout(grace);
      });
      context.signal.throwIfAborted();
      // Mark admission before sending. Lost acknowledgements never mean the task did not run.
      sent = true;
      const reply = object(
        await this.client.request(
          method,
          {
            sessionKey,
            message: [
              ...(method === "agent" ? [] : [request.instructions, request.turnInstructions]),
              contextData(request.context),
              request.input,
            ]
              .filter(Boolean)
              .join("\n\n"),
            ...(request.thinking ? { thinking: request.thinking } : {}),
            ...(request.fastMode !== undefined && method === "chat.send"
              ? { fastMode: request.fastMode }
              : {}),
            deliver: false,
            idempotencyKey: runId,
            ...(request.attachments?.length
              ? {
                  attachments: request.attachments.map((item) => ({
                    type: "file",
                    fileName: item.name,
                    mimeType: item.mediaType,
                    content: item.data,
                  })),
                }
              : {}),
            ...(method === "agent"
              ? {
                  extraSystemPrompt: [request.instructions, request.turnInstructions].filter(Boolean).join("\n\n"),
                  ...(request.cwd ? { cwd: request.cwd } : {}),
                }
              : {}),
          },
          { timeoutMs: 30_000 },
        ),
      );
      if (typeof reply.runId !== "string" || !reply.runId)
        throw new Error("openclaw_run_id_missing");
      nativeRunId = reply.runId;
      context.turnId = nativeRunId;
      accepted.add(nativeRunId);
      acknowledged = true;
      for (const frame of early.splice(0)) project(frame);
      let steeringPending = false;
      this.steering.set(request.sessionId, async (input, dispatchId) => {
        if (steeringPending) throw new Error("steer_busy");
        if (settled || context.signal.aborted) throw new Error("run_not_found");
        steeringPending = true;
        try {
          // The message has its own delivery receipt. The active run retains its tools, approvals and output.
          return object(await this.client.request("chat.send", {
            sessionKey, message: input, queueMode: "steer", deliver: false, idempotencyKey: dispatchId ?? randomUUID(),
          }, { timeoutMs: 30_000, signal: context.signal }));
        } finally { steeringPending = false; }
      });
      cleanup.push(() => this.steering.delete(request.sessionId));
      if (context.signal.aborted) abort();
      const slice = this.options.waitSliceMs ?? 30_000;
      let status = "";
      while (true) {
        const waitedRunId = nativeRunId;
        const receipt = object(
          await this.client.request(
            "agent.wait",
            { runId: waitedRunId, timeoutMs: slice },
            { timeoutMs: slice + 5_000, signal: waitController.signal },
          ),
        );
        status = String(receipt.status ?? "").toLowerCase();
        if (!["timeout", "pending", "running", "working"].includes(status))
          break;
      }
      // agent.wait may report error for an aborted run; only the correlated
      // native acknowledgement, not the caller's signal, confirms cancellation.
      const nativeCanceled =
        (await cancellation) === true ||
        ["aborted", "cancelled", "canceled", "interrupted"].includes(status);
      settled =
        nativeCanceled ||
        [
          "ok",
          "complete",
          "completed",
          "success",
          "aborted",
          "cancelled",
          "canceled",
          "interrupted",
          "error",
          "failed",
        ].includes(status);
      outcome = nativeCanceled
        ? { status: "cancelled" }
        : terminalError
          ? { status: "failed", error: terminalError }
          : ["ok", "complete", "completed", "success"].includes(status)
            ? { status: "completed" }
            : {
                status: "failed",
                error: `openclaw_gateway_${status || "terminal_unknown"}`,
                ...(!settled ? { outcomeUnknown: true } : {}),
              };
      // An optional post-turn snapshot. Never forward unrelated session rows or use
      // an old provider total as context. Gateway failures cannot change the run outcome.
      if (outcome.status === "completed" && !context.signal.aborted) {
        try {
          const page = object(await this.client.request("sessions.list", {limit: 100},
            {timeoutMs: 2500, signal: context.signal}));
          const row = Array.isArray(page.sessions) && page.sessions.map(object).find(item => item.key === sessionKey);
          if (row && (typeof row.contextTokens === "number" || row.totalTokensFresh === true))
            queue.push({type: "native.notification", runId, threadId: sessionKey, turnId: nativeRunId,
              notification: {method: "openclaw/session.usage", params: {key: sessionKey,
                ...(typeof row.contextTokens === "number" && {contextTokens: row.contextTokens}),
                ...(row.totalTokensFresh === true && typeof row.totalTokens === "number" &&
                  {totalTokensFresh: true, totalTokens: row.totalTokens})}}});
        } catch { /* This Gateway may not expose session statistics. */ }
      }
      // Only this run's events can supply its answer. Old chat.history entries are not a result.
      text = finalChatText ?? text;
      if (text.trim())
        queue.push({ type: "model.response", runId, text: text.trimEnd() });
    } catch (error) {
      outcome = {
        status: controller.signal.aborted ? "cancelled" : "failed",
        error: error instanceof Error ? error.message : String(error),
        ...(sent && !settled ? { outcomeUnknown: true } : {}),
      };
    } finally {
      if (sent && !settled) this.unsettled.add(lockKey);
      controller.abort(new Error("openclaw_turn_ended"));
      if (toolsBound && !this.closed)
        try {
          await this.client.request(
            "agent-host.unbind",
            { sessionKey, runId },
            { timeoutMs: 5_000 },
          );
        } catch (error) {
          outcome = {
            ...outcome,
            error:
              outcome.error ?? `openclaw_tool_cleanup_failed:${String(error)}`,
          };
        }
      for (const stop of cleanup.reverse()) stop();
      if (owns) this.active.delete(lockKey);
      queue.push({ type: "turn.finished", runId, outcome });
    }
  }
  async compact(sessionKey: string, signal?: AbortSignal) {
    return compactOpenClaw(this.client, sessionKey, signal);
  }
}
export async function selectOpenClawModel(
  client: OpenClawGatewayClient,
  sessionKey: string,
  requestedModel: string,
  signal?: AbortSignal,
): Promise<JsonObject> {
  const selected = object(
    await client.request(
      "sessions.patch",
      { key: sessionKey, model: requestedModel },
      { timeoutMs: 30_000, signal },
    ),
  );
  const route = object(selected.resolved);
  const provider = String(route.modelProvider ?? ""),
    model = String(route.model ?? "");
  const canonical =
    provider && model
      ? model.toLowerCase().startsWith(`${provider.toLowerCase()}/`)
        ? model
        : `${provider}/${model}`
      : "";
  if (
    !canonical ||
    canonical.toLowerCase() !== requestedModel.trim().toLowerCase()
  )
    throw new Error(
      `openclaw_gateway_model_mismatch:${requestedModel}:${canonical || "unknown"}`,
    );
  return {
    sessionKey: typeof selected.key === "string" ? selected.key : sessionKey,
    requestedModel,
    canonicalModel: canonical,
  };
}
export async function compactOpenClaw(
  client: OpenClawGatewayClient,
  sessionKey: string,
  signal?: AbortSignal,
) {
  const result = object(
    await client.request(
      "sessions.compact",
      { key: sessionKey },
      { timeoutMs: 120_000, signal },
    ),
  );
  return result.compacted === true
    ? { ok: true, compacted: true }
    : {
        ok: false,
        compacted: false,
        error: String(result.reason ?? "openclaw_compaction_not_confirmed"),
      };
}
/** Keep Gateway prompts and replies off the native notification and background feeds. */
function handleGatewayInteraction(
  { client, request, context, controller, accepted, interactions }: {
    client: OpenClawGatewayClient;
    request: OpenClawRunRequest;
    context: InteractionContext;
    controller: AbortController;
    accepted: ReadonlySet<string>;
    interactions: Map<string, AbortController>;
  },
  event: string,
  payload: JsonObject,
) {
  const question = event.startsWith("question.");
  if (question && event !== "question.requested" && event !== "question.resolved") return;
  const id = payload.id;
  if (typeof id !== "string" || !id || (question && !client.questionInput)) return;
  const kind = question ? "question" : "exec.approval";
  const key = kind + ":" + id;
  if (event.endsWith(".resolved")) {
    interactions.get(key)?.abort(new Error("native_request_withdrawn"));
    return;
  }
  const native = question ? payload : object(payload.request);
  if (native.sessionKey !== context.threadId || interactions.has(key)) return;
  if (question) {
    if (native.status !== "pending" || typeof native.runId !== "string" || !accepted.has(native.runId)
        || (native.requesterSessionKey !== undefined && native.requesterSessionKey !== context.threadId)) return;
  } else if (native.runId && !accepted.has(String(native.runId))) return;
  const expiry = typeof payload.expiresAtMs === "number" ? payload.expiresAtMs - Date.now() : Infinity;
  if (expiry <= 0 || context.signal.aborted) return;
  const control = new AbortController();
  interactions.set(key, control);
  const signal = AbortSignal.any([context.signal, control.signal, ...(Number.isFinite(expiry) ? [AbortSignal.timeout(Math.min(expiry, 2_147_483_647))] : [])]);
  const ask = async () => {
    // These require a dedicated secret store or file picker. Never route
    // their values through a product's durable question/answer log.
    if (question && (!Array.isArray(payload.questions) || !payload.questions.length ||
        payload.questions.some(item => {
          const q = object(item);
          return typeof q.questionId !== "string" || q.isSecret || q.secretStore || q.secretStoreExisting || q.resource;
        }))) return { cancel: true };
    return routeInteraction(request, { method: event, params: payload }, { ...context, signal });
  };
  const resolve = async () => {
      let answer = await abortable(ask(), signal);
      if (!question && !["allow-once", "allow-always", "deny"].includes(String(object(answer).decision))) {
        answer = await abortable(routeInteraction(request, { method: event, params: { ...payload, error: "invalid_approval_decision", message: "请选择允许一次、始终允许或拒绝。" } }, { ...context, signal }), signal);
      }
      if (signal.aborted) return;
      const reply = object(answer);
      const decision = reply.decision;
      if (!question && !["allow-once", "allow-always", "deny"].includes(String(decision))) throw new Error("invalid_approval_decision");
      const params = question
        ? reply.cancel === true || !reply.answers ? { id, cancel: true } : { id, answers: reply.answers }
        : { id, decision };
      return client.request(kind + ".resolve", params, { timeoutMs: 10_000, signal });
  };
  void resolve().catch(error => {
      if (error instanceof InteractionUnanswered) return;
      if (!signal.aborted) controller.abort(error);
    })
    .finally(() => control.abort());
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}
function extractText(value: unknown): string {
  const obj = object(value);
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.delta === "string") return obj.delta;
  if (typeof obj.content === "string") return obj.content;
  return Array.isArray(obj.content)
    ? obj.content
        .map((value) => object(value))
        .filter((value) => value.type === "text")
        .map((value) => String(value.text ?? ""))
        .join("")
    : "";
}
