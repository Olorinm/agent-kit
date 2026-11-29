import { SessionManager, sessionPage } from "../sessions.js";
import { projectProgress } from "../progress.js";
import { routeInteraction, type InteractionHandler } from "../interactions.js";
import { inlineImage } from "../image-content.js";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT as background,
  withAbortSignal,
} from "@earendil-works/chord/context";
import {
  type Api,
  type Model,
  type Models,
  type ModelThinkingLevel,
  type AssistantMessage,
  type Context as ModelContext,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  ToolTask,
  GenerationTask,
  hook,
  AssistantEntry,
  type Conversation,
  type ConversationId,
  type Registry,
  type Extension,
  type HarnessSettings,
  type Storage,
  type ToolHookCall,
  type ToolHooks,
  type NestedToolExecutionResult,
} from "@earendil-works/pi-durable";
import { observeEvents, type AgentEvent as PiEvent } from "./events.js";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  MemoryBindingStore,
  type AgentEvent,
  type BindingStore,
  type ProductTool,
  type ProductToolResult,
  type InteractionContext,
  type TurnOutcome,
} from "../agent.js";
import { FileBindingStore } from "../file-bindings.js";
import { AsyncEventQueue } from "../async-event-queue.js";
import type { JsonValue } from "../types.js";

function piToolSchema(schema: JsonValue): object {
  if (!schema || typeof schema !== "object" || Array.isArray(schema))
    throw new Error("pi_tool_schema_must_be_an_object");
  return schema;
}

export interface PiAgentOptions {
  cwd?: string;
  sessionRoot?: string;
  /** Runtime owning the durable store; conversation IDs are local to that store. */
  shellRuntimeId?: string;
  models?: Models;
  model?: Model<Api> | ((id?: string) => Model<Api>);
  streamFn?: Models["streamSimple"];
  bindings?: BindingStore;
  settings?: HarnessSettings;
  abortSettleTimeoutMs?: number;
  /** Injectable native storage and environment for non-Node hosts. */
  storage?: Storage;
  env?: Parameters<typeof Harness.open>[1]["env"];
}
export interface PiRunRequest {
  onInteraction?: InteractionHandler;
  onRequest?(
    request: { method: string; params?: JsonValue },
    context: InteractionContext,
  ): Promise<JsonValue | undefined>;
  sessionId: string;
  runId?: string;
  cwd: string;
  input: string;
  instructions: string;
  context?: string;
  bindingFingerprint?: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  tools?: ProductTool[];
  signal?: AbortSignal;
  model?: string;
  thinkingLevel?: ModelThinkingLevel;
  /** Extensions, such as the official CodingTools, remain native Pi features. */
  extensions?: Extension[];
  onBeforeTool?(
    call: ToolHookCall,
    context: InteractionContext,
  ): Promise<Awaited<ReturnType<ToolHooks["beforeTool"]>>>;
  onModelRequest?(model: Model<Api>, context: ModelContext): void;
  onNativeEvent?(event: PiEvent): void;
  beforeTurn?(ports: {
    harness: Harness;
    conversation: Conversation;
    registry: Registry;
  }): Promise<void>;
}
/** Native durable conversations. No model loop or transcript replay is implemented here. */
export class PiAgent {
  private readonly registry = createRegistry();
  private readonly models: Models;
  private readonly bindings: BindingStore;
  private opening?: Promise<Harness>;
  private readonly active = new Map<string, AbortController>();
  private retired = false;
  private closing?: Promise<void>;
  get sessions(): SessionManager {
    const ctx = (signal?: AbortSignal) =>
      signal ? withAbortSignal(signal, background) : background;
    return (this.sessionManager ??= new SessionManager(
      this.bindings,
      (id) => this.active.has(id),
      {
        list: async (o) => {
          const h = await this.open();
          const page = await h.commit(
            (tx) =>
              tx.scanConversations(
                { order: "descending" },
                o.limit ?? 100,
                o.cursor ? JSON.parse(o.cursor) : undefined,
              ),
            ctx(o.signal),
          );
          return sessionPage(
            json(page.items),
            undefined,
            page.next ? JSON.stringify(page.next) : undefined,
          );
        },
        history: async (id, o) => {
          const c = await (
            await this.open()
          ).conversation(parseConversationId(id), ctx(o.signal));
          if (!c) throw new Error("native_session_not_found");
          const page = await c.entries(
            { order: "ascending" },
            o.limit ?? 100,
            o.cursor ? JSON.parse(o.cursor) : undefined,
            ctx(o.signal),
          );
          return sessionPage(
            json(page.items),
            undefined,
            page.next ? JSON.stringify(page.next) : undefined,
          );
        },
        fork: async (id, o) => {
          const c = await (
            await this.open()
          ).conversation(parseConversationId(id), ctx(o.signal));
          if (!c) throw new Error("native_session_not_found");
          const entries = await c.entries(
            { order: "descending" },
            1,
            undefined,
            ctx(o.signal),
          );
          const at = o.entryId
            ? (Number(o.entryId) as Parameters<Conversation["fork"]>[0])
            : entries.items[0]?.id;
          if (!at) throw new Error("empty_session_cannot_fork");
          return String(
            (
              await c.fork(
                at,
                { ownership: { kind: "ownerless" } },
                ctx(o.signal),
              )
            ).id,
          );
        },
      },
    ));
  }
  private sessionManager?: SessionManager;
  constructor(private readonly options: PiAgentOptions = {}) {
    this.bindings =
      options.bindings ??
      (options.sessionRoot
        ? new FileBindingStore(join(options.sessionRoot, "bindings"))
        : new MemoryBindingStore());
    const catalog = options.models ?? builtinModels();
    this.models = new Proxy(catalog, {
      get: (target, key, receiver) => {
        if (key === "getModel")
          return (provider: string, id: string) => {
            const selected =
              typeof options.model === "function"
                ? options.model(id)
                : options.model;
            return selected?.provider === provider && selected.id === id
              ? selected
              : target.getModel(provider, id);
          };
        if (key === "streamSimple")
          return ((model, context, native) => {
            // Native beforeRequest events are exposed below; stream transforms remain provider-owned.
            return options.streamFn
              ? options.streamFn(model, context, native)
              : target.streamSimple(model, context, native);
          }) satisfies Models["streamSimple"];
        const member = Reflect.get(target, key, receiver);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
  }
  async availableModels() {
    await this.models.refresh();
    return (await this.models.getAvailable()).map(model => ({
      id: `${model.provider}/${model.id}`, displayName: `${model.name} (${model.provider})`,
    }));
  }
  private open(): Promise<Harness> {
    if (this.retired || this.closing)
      return Promise.reject(new Error("pi_producer_retiring"));
    this.opening ??= (async () => {
      const storage =
        this.options.storage ??
        (this.options.sessionRoot
          ? await openNodeJsonlStorage(
              join(this.options.sessionRoot, "durable-v1"),
              background,
              { fsync: true },
            )
          : new MemoryStorage());
      return Harness.open(
        storage,
        {
          models: this.models,
          registry: this.registry,
          settings: this.options.settings,
          env:
            this.options.env ??
            ((target) =>
              new NodeExecutionEnv({
                cwd: target.cwd ?? this.options.cwd ?? process.cwd(),
                shellEnv: {
                  PI_DURABLE_CONVERSATION_ID: this.options.shellRuntimeId
                    ? `${this.options.shellRuntimeId}:${target.conversationId}`
                    : String(target.conversationId),
                },
              })),
        },
        background,
      );
    })().catch((error) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }
  async close() {
    for (const controller of this.active.values()) controller.abort();
    const opening = this.opening;
    this.opening = undefined;
    if (opening) await (await opening).close(background);
  }
  async conversation(sessionId: string): Promise<Conversation | undefined> {
    const binding = await this.bindings.get(sessionId);
    return binding
      ? (await this.open()).conversation(
          parseConversationId(binding.threadId),
          background,
        )
      : undefined;
  }
  async listSessions() {
    if (!this.bindings.list) throw new Error("binding_store_list_unsupported");
    return (await this.bindings.list()).map(({ sessionId, binding }) => ({
      sessionId,
      nativeSessionId: binding.threadId,
    }));
  }
  async deleteSession(_id: string): Promise<never> {
    throw new Error("pi_durable_native_delete_unsupported");
  }
  async compact(sessionId: string, reason?: string, signal?: AbortSignal) {
    this.sessions.assertIdle(sessionId);
    const controller = new AbortController(),
      waitController = new AbortController();
    const combined = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    this.active.set(sessionId, controller);
    let stop: (() => void) | undefined,
      timer: ReturnType<typeof setTimeout> | undefined;
    try {
      combined.throwIfAborted();
      const conversation = await this.conversation(sessionId);
      if (!conversation)
        return { ok: false, compacted: false, error: "session_not_found" };
      const harness = await this.open();
      const id = await conversation.compact(reason, background);
      stop = () => {
        timer ??= setTimeout(
          () =>
            waitController.abort(new Error("pi_compaction_cancel_unsettled")),
          this.options.abortSettleTimeoutMs ?? 15_000,
        );
        void harness
          .abortTask(id, background)
          .catch((error) => waitController.abort(error));
      };
      combined.addEventListener("abort", stop, { once: true });
      if (combined.aborted) stop();
      const context = withAbortSignal(waitController.signal, background);
      const task = await harness.waitForTask(id, context);
      const outcome = task.state.outcome;
      if (outcome.status !== "completed")
        return {
          ok: false,
          compacted: false,
          cancelled: outcome.status === "aborted",
          error: `compaction_${outcome.status}`,
        };
      if (outcome.result.entryId) return { ok: true, compacted: true };
      // Native completed {} is a confirmed no-op, not a missing receipt.
      if (!outcome.result.submissionId) return { ok: true, compacted: false };
      const submission = await harness.submission(
        outcome.result.submissionId,
        context,
      );
      const receipt = await submission?.wait(context);
      return receipt?.status === "done"
        ? { ok: true, compacted: true }
        : { ok: false, compacted: false, error: "compaction_not_placed" };
    } catch (error) {
      return {
        ok: false,
        compacted: false,
        error: error instanceof Error ? error.message : String(error),
        outcomeUnknown: true,
      };
    } finally {
      if (stop) combined.removeEventListener("abort", stop);
      if (timer) clearTimeout(timer);
      this.active.delete(sessionId);
    }
  }
  async steer(sessionId: string, input: string) {
    const conversation = await this.conversation(sessionId);
    if (!conversation || !this.active.has(sessionId))
      throw new Error("run_not_found");
    await conversation.submit(
      { type: "input", content: input, whenBusy: "steer" },
      background,
    );
  }
  async forkSession(source: string, target: string) {
    if (this.active.has(source) || this.active.has(target))
      throw new Error("session_busy");
    if (await this.bindings.get(target)) return "target_exists";
    const conversation = await this.conversation(source);
    if (!conversation) return "source_not_found";
    const entries = await conversation.entries(
      { order: "descending" },
      1,
      undefined,
      background,
    );
    if (!entries.items[0]) throw new Error("empty_session_cannot_fork");
    const fork = await conversation.fork(
      entries.items[0].id,
      { ownership: { kind: "ownerless" } },
      background,
    );
    const binding = (await this.bindings.get(source))!;
    await this.bindings.set(target, { ...binding, threadId: String(fork.id) });
    return "forked";
  }
  async *run(request: PiRunRequest): AsyncIterable<AgentEvent> {
    const queue = new AsyncEventQueue<AgentEvent>();
    const controller = new AbortController();
    const abort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) abort();
    const task = this.execute(request, controller, queue).finally(() =>
      queue.close(),
    );
    try {
      for await (const event of queue) yield* projectProgress(event);
    } finally {
      controller.abort();
      request.signal?.removeEventListener("abort", abort);
      await task;
    }
  }
  private async execute(
    request: PiRunRequest,
    controller: AbortController,
    queue: AsyncEventQueue<AgentEvent>,
  ) {
    const runId = request.runId ?? randomUUID();
    let outcome: TurnOutcome = {
      status: "failed",
      error: "native_terminal_missing",
      outcomeUnknown: true,
    };
    let text = "";
    let nativeError = "";
    let registered = false;
    let started = false;
    let detach: (() => Promise<void>) | undefined;
    let nativeListener = request.onNativeEvent;
    let cleanupAbort: (() => void) | undefined;
    let abortTask: Promise<void> | undefined;
    let abortError: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitController = new AbortController();
    queue.push({ type: "turn.started", runId });
    try {
      this.sessionManager?.assertIdle(request.sessionId);
      if (this.active.has(request.sessionId)) throw new Error("session_busy");
      if (this.retired || this.closing) throw new Error("pi_producer_retiring");
      this.active.set(request.sessionId, controller);
      registered = true;
      controller.signal.throwIfAborted();
      const fingerprint =
        request.bindingFingerprint ??
        createHash("sha256")
          .update(
            JSON.stringify({
              cwd: request.cwd,
              instructions: request.instructions,
              tools: request.tools?.map(({ execute: _, ...spec }) => spec),
              extensions: request.extensions?.map(
                (extension) => extension.name,
              ),
            }),
          )
          .digest("hex");
      const bound = await this.bindings.get(request.sessionId);
      if (bound && bound.fingerprint !== fingerprint)
        throw new Error("session_configuration_changed");
      const configured =
        typeof this.options.model === "function"
          ? this.options.model(request.model)
          : this.options.model;
      const model =
        !request.model ||
        (configured &&
          [configured.id, `${configured.provider}/${configured.id}`].includes(
            request.model,
          ))
          ? configured
          : this.models
              .getModels()
              .find((m) => `${m.provider}/${m.id}` === request.model);
      if (!model) throw new Error("pi_model_selection_required");
      const harness = await this.open();
      const conversation = bound
        ? await harness.conversation(
            parseConversationId(bound.threadId),
            background,
          )
        : await harness.createConversation(
            { ownership: { kind: "ownerless" } },
            background,
          );
      if (!conversation) throw new Error("native_session_not_found");
      const interaction: InteractionContext = {
        runId,
        sessionId: request.sessionId,
        threadId: String(conversation.id),
        turnId: runId,
        signal: controller.signal,
      };
      const product = defineExtension({
        name: `agent-host:${request.sessionId}`,
        tools: (request.tools ?? []).map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: piToolSchema(tool.inputSchema),
          ...(tool.deferLoading ? { deferred: true as const } : {}),
          replay: "unsafe" as const,
          execute: async (input, api, nativeContext) => {
            const signal = nativeContext.abortSignal
              ? AbortSignal.any([nativeContext.abortSignal, controller.signal])
              : controller.signal;
            signal.throwIfAborted();
            controller.signal.throwIfAborted();
            if (!tool.execute) throw new Error("tool_not_available");
            const result = await abortable(
              () =>
                tool.execute!(json(input), {
                  ...interaction,
                  signal,
                  callId: api.callId,
                }),
              signal,
            );
            return {
              isError: !result.success,
              output: result.contentItems.map((item) => {
                if (item.type === "inputText")
                  return { type: "text" as const, text: item.text };
                const image = inlineImage(item.imageUrl);
                if (!image) throw new Error("pi_tool_image_requires_data_uri");
                return { type: "image" as const, ...image };
              }),
            };
          },
        })),
        hooks: [
          hook(ToolTask, {
            beforeTool: async (call, _api, nativeContext) => {
              controller.signal.throwIfAborted();
              const signal = nativeContext.abortSignal
                ? AbortSignal.any([
                    nativeContext.abortSignal,
                    controller.signal,
                  ])
                : controller.signal;
              return await abortable(async () => {
                const policy = await request.onBeforeTool?.(call, {
                  ...interaction,
                  signal,
                });
                if (
                  policy?.block ||
                  (!request.onInteraction && !request.onRequest)
                )
                  return policy;
                const answer = await routeInteraction(
                  request,
                  {
                    method: "pi/toolApproval",
                    params: json({
                      name: call.name,
                      input: policy?.arguments ?? call.arguments,
                      toolCallId: call.id,
                      parent: call.parent,
                    }),
                  },
                  { ...interaction, signal },
                );
                return answer &&
                  typeof answer === "object" &&
                  !Array.isArray(answer) &&
                  typeof answer.block === "string"
                  ? { block: answer.block }
                  : policy;
              }, signal);
            },
          }),
          hook(GenerationTask, {
            beforeRequest: (native) => {
              request.onModelRequest?.(model, {
                messages: [...native.messages],
              });
              return undefined;
            },
          }),
        ],
      });
      this.registry.install(product);
      for (const extension of request.extensions ?? [])
        this.registry.install(extension);
      await conversation.configure(
        {
          model: { provider: model.provider, modelId: model.id },
          cwd: request.cwd,
          instructions: request.instructions,
          thinkingLevel: request.thinkingLevel,
          extensions: [product, ...(request.extensions ?? [])],
        },
        background,
      );
      await this.bindings.set(request.sessionId, {
        threadId: String(conversation.id),
        fingerprint,
      });
      queue.push({
        type: "session.bound",
        runId,
        threadId: String(conversation.id),
        resumed: !!bound,
      });
      await abortable(
        () =>
          request.beforeTurn?.({
            harness,
            conversation,
            registry: this.registry,
          }),
        controller.signal,
      );
      detach = await observeEvents(harness, conversation.id, background, (events) => {
        for (const event of events) {
          try {
            nativeListener?.(event);
          } catch {
            // As with a native Pi observer, a listener that throws is detached.
            nativeListener = undefined;
          }
          queue.push({
            type: "native.notification",
            runId,
            threadId: String(conversation.id),
            turnId: runId,
            notification: {
              method: `pi/${event.type}`,
              params: { event: json(event) },
            },
          });
          if (event.type === "message_update")
            for (const change of event.changes)
              if (change.type === "text_delta")
                queue.push({
                  type: "assistant.delta",
                  runId,
                  text: change.delta,
                });
          if (event.type === "message_end" && AssistantEntry.is(event.entry)) {
            const message = event.entry.model?.find(
              (message) => message.role === "assistant",
            ) as AssistantMessage | undefined;
            if (message) {
              text = message.content
                .filter((item) => item.type === "text")
                .map((item) => item.text)
                .join("");
              nativeError = message.errorMessage ?? nativeError;
            }
          }
          if (event.type === "tool_execution_start")
            queue.push({
              type: "tool.started",
              runId,
              callId: event.toolCallId,
              tool: event.toolName,
              input: json(event.args),
            });
          if (event.type === "tool_execution_end") {
            const result = event.entry?.model?.find(
              (message) => message.role === "toolResult",
            );
            queue.push({
              type: "tool.finished",
              runId,
              callId: event.toolCallId,
              tool: event.toolName,
              result: event.result
                ? nestedToolResult(event.result)
                : {
                    success: result?.role === "toolResult" && !result.isError,
                    contentItems:
                      result?.role === "toolResult"
                        ? result.content.map((item) =>
                            item.type === "text"
                              ? { type: "inputText" as const, text: item.text }
                              : {
                                  type: "inputImage" as const,
                                  imageUrl: `data:${item.mimeType};base64,${item.data}`,
                                },
                          )
                        : [
                            {
                              type: "inputText",
                              text: "Native tool did not produce a result",
                            },
                          ],
                  },
            });
          }
        }
      });
      controller.signal.throwIfAborted();
      const submission = await conversation.submit(
        {
          type: "input",
          content: request.images?.length
            ? [
                {
                  type: "text",
                  text: [request.context, request.input]
                    .filter(Boolean)
                    .join("\n\n"),
                },
                ...request.images,
              ]
            : [request.context, request.input].filter(Boolean).join("\n\n"),
          requestId: runId,
          whenBusy: "reject",
        },
        background,
      );
      started = true;
      const abort = () => {
        if (abortTask) return;
        timer = setTimeout(
          () => waitController.abort(new Error("pi_abort_settlement_timeout")),
          this.options.abortSettleTimeoutMs ?? 15_000,
        );
        abortTask = conversation.abort(background).catch((error) => {
          abortError = error;
          waitController.abort(error);
        });
      };
      controller.signal.addEventListener("abort", abort, { once: true });
      cleanupAbort = () =>
        controller.signal.removeEventListener("abort", abort);
      if (controller.signal.aborted) abort();
      const receipt = await submission.wait(
        withAbortSignal(waitController.signal, background),
      );
      await detach();
      detach = undefined;
      if (receipt.status === "done" && receipt.type === "input") {
        const answer = await conversation.commit(
          (tx) => tx.entry(AssistantEntry, receipt.answer),
          background,
        );
        const message = answer?.model?.find(
          (message) => message.role === "assistant",
        );
        if (message?.role === "assistant")
          text = message.content
            .filter((item) => item.type === "text")
            .map((item) => item.text)
            .join("");
        outcome = { status: "completed" };
      } else
        outcome = {
          status: receipt.reason === "aborted" ? "cancelled" : "failed",
          error:
            nativeError ||
            (receipt.detail ? JSON.stringify(receipt.detail) : receipt.reason),
        };
    } catch (error) {
      outcome = {
        status: controller.signal.aborted && !started ? "cancelled" : "failed",
        error: String(error),
        ...(started ? { outcomeUnknown: true } : {}),
      };
    } finally {
      cleanupAbort?.();
      if (timer) clearTimeout(timer);
      if (waitController.signal.aborted) this.retired = true;
      if (abortTask && !waitController.signal.aborted) await abortTask;
      await detach?.().catch(() => {}); // Preserve the turn’s original failure during cleanup.
      if (registered) this.active.delete(request.sessionId);
      if (this.retired && this.active.size === 0 && !this.closing) {
        const opening = this.opening;
        this.closing = (async () => {
          if (opening) await (await opening).close(background);
        })().finally(() => {
          this.opening = undefined;
          this.retired = false;
          this.closing = undefined;
        });
        await this.closing.catch((error) => {
          abortError = error;
        });
      }
      if (abortError)
        outcome = {
          status: "failed",
          error: String(abortError),
          outcomeUnknown: true,
        };
    }
    queue.push({ type: "model.response", runId, text });
    queue.push({ type: "turn.finished", runId, outcome });
  }
}
/** Nested calls have no transcript entry; keep their native receipt intact in notifications. */
function nestedToolResult(
  result: NestedToolExecutionResult,
): ProductToolResult {
  const value = result.structuredOutput;
  const values = Array.isArray(value)
    ? value
    : value === undefined
      ? []
      : [value];
  const contentItems: ProductToolResult["contentItems"] = values.map((item) => {
    if (typeof item === "string") return { type: "inputText", text: item };
    if (item && typeof item === "object" && !Array.isArray(item)) {
      if (item.type === "text" && typeof item.text === "string")
        return { type: "inputText", text: item.text };
      if (
        item.type === "image" &&
        typeof item.mimeType === "string" &&
        typeof item.data === "string"
      )
        return {
          type: "inputImage",
          imageUrl: `data:${item.mimeType};base64,${item.data}`,
        };
    }
    return { type: "inputText", text: JSON.stringify(item) };
  });
  if (value === undefined)
    for (const diagnostic of result.diagnostics)
      contentItems.push({ type: "inputText", text: diagnostic.message });
  return { success: !result.isError, contentItems };
}
function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function parseConversationId(value: string): ConversationId {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 0 || String(id) !== value)
    throw new Error("invalid_native_conversation_id");
  return id as ConversationId;
}

function abortable<T>(
  task: () => T | Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      reject(signal.reason ?? new Error("aborted"));
    };
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return task();
      })
      .then(
        (value) => {
          signal.removeEventListener("abort", aborted);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", aborted);
          reject(error);
        },
      );
  });
}
