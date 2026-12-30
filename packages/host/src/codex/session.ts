import { AssistantMessages } from "../assistant-messages.js";
import { storageIdentity } from "../storage.js";
import { InvalidSessionQuery, SessionManager, sessionPage } from "../sessions.js";
import { projectProgress } from "../progress.js";
import { routeInteraction, type InteractionHandler } from "../interactions.js";
import {
  MemoryBindingStore,
  type BindingStore,
  type InteractionContext,
  type ProductTool,
  type ProductToolResult,
  type TurnOutcome,
  type AgentEvent as CodexEvent,
} from "../agent.js";
export {
  MemoryBindingStore,
  type BindingStore,
  type SessionBinding,
  type InteractionContext,
  type ProductTool,
  type TurnOutcome,
  type AgentEvent as CodexEvent,
} from "../agent.js";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { AsyncEventQueue } from "../async-event-queue.js";
import type { JsonObject, JsonValue } from "../types.js";
import { CodexAppServerClient, CodexRequestFailure } from "./client.js";
import { connectCodexTransport, type CodexRemoteEndpoint } from "./transports.js";
import type {
  CodexDynamicToolSpec,
  CodexDynamicToolCallResult,
  CodexTurnInputItem,
  ServerRequestHandler,
} from "./types.js";

export interface CodexRunRequest {
  onInteraction?: InteractionHandler;
  sessionId: string;
  runId?: string;
  cwd: string;
  /** Developer instructions applied at the start or resume of this turn. */
  instructions: string;
  /** Mutable product state belongs to the current turn, including on native resume. */
  turnInstructions?: string;
  context?: string;
  input: string | CodexTurnInputItem[];
  tools?: ProductTool[];
  /** Native options are preserved instead of simulating unsupported controls. */
  initialModel?: string;
  thread?: JsonObject;
  turn?: JsonObject;
  signal?: AbortSignal;
  mode?: "turn" | "compact";
  /** Used by an adapter to preserve an existing native binding format. */
  onRequest?(
    request: Parameters<ServerRequestHandler>[0],
    context: InteractionContext,
  ): Promise<JsonValue | undefined>;
  beforeTurn?(
    client: CodexAppServerClient,
    context: InteractionContext,
  ): Promise<void>;
}
export interface CodexAgentOptions {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  bindings?: BindingStore;
  requestTimeoutMs?: number;
  initializationTimeoutMs?: number;
  cancellationGraceMs?: number;
  /** Products can preserve their executable discovery, diagnostics and initialization. */
  connect?: () => Promise<CodexAppServerClient>;
  endpoint?: CodexRemoteEndpoint;
  /** Register connection-wide callbacks before initialize or any native notifications. */
  onClient?(client: CodexAppServerClient): void;
  /** Complete owner-selected native initialization fields, applied once per connection. */
  initialization?: JsonObject;
}

/** Native app-server execution, extracted from OpenGrove's CodexRuntime. */
export class CodexAgent {
  private client?: Promise<CodexAppServerClient>;
  private currentClient?: CodexAppServerClient;
  private readonly leases = new Map<CodexAppServerClient, number>();
  private readonly retired = new Set<CodexAppServerClient>();
  private closed = false;
  private readonly bindings: BindingStore;
  private readonly active = new Map<
    string,
    InteractionContext & { controller: AbortController }
  >();

  get sessions(): SessionManager {
    return (this.sessionManager ??= new SessionManager(
      this.bindings,
      (id) => this.active.has(id),
      {
        concurrentReads: true,
        concurrentForks: true,
        list: async (o) => {
          const native =
            object(
              await (
                await this.connect()
              ).request(
                "thread/list",
                { cwd: o.cwd, limit: o.limit ?? 100, cursor: o.cursor,
                  archived: o.archived, searchTerm: o.searchTerm, sourceKinds: o.sourceKinds },
                { signal: o.signal },
              ),
            ) ?? {};
          return sessionPage(native.data, native, native.nextCursor);
        },
        history: async (id, o) => {
          const itemsView = o.itemsView ?? (o.deferImages ? "summary" : "full");
          if (o.deferImages && itemsView !== "summary") throw new InvalidSessionQuery("defer_images_requires_summary");
          const client = await this.connect();
          const page = object(await client.request("thread/turns/list", {
            threadId: id, limit: o.limit ?? 100, cursor: o.cursor,
            sortDirection: o.sortDirection, itemsView, deferImages: o.deferImages,
          }, { signal: o.signal })) ?? {};
          return sessionPage(page.data, page, page.nextCursor);
        },
        read: async (id, o) => (await (await this.connect()).request("thread/read", { threadId: id, includeTurns: false }, { signal: o.signal })) ?? null,
        metadata: async (id, o) => {
          const page = object(await (await this.connect()).request("thread/metadata/list", {
            threadId: id, turnId: o.turnId, cursor: o.cursor, limit: o.limit,
          }, { signal: o.signal })) ?? {};
          // Empty pages can still have a cursor and unavailableTurnIds.
          return sessionPage(page.data, page, page.nextCursor);
        },
        items: async (id, o) => {
          if ((o.itemIds || o.deferOutput) && !o.turnId) throw new InvalidSessionQuery("turn_id_required");
          if (o.itemIds && (o.limit != null || o.cursor != null || o.sortDirection))
            throw new InvalidSessionQuery("item_ids_conflict_with_pagination");
          const page = object(await (await this.connect()).request(o.itemIds ? "thread/items/read" : "thread/items/list", {
            threadId: id, turnId: o.turnId, deferImages: o.deferImages, deferOutput: o.deferOutput,
            ...(o.itemIds ? { itemIds: o.itemIds } : { limit: o.limit ?? 100, cursor: o.cursor, sortDirection: o.sortDirection }),
          }, { signal: o.signal })) ?? {};
          return sessionPage(page.data, page, page.nextCursor);
        },
        readImage: async (id, { turnId, itemId, index, sourceKey }, signal) => {
          const image = object(await (await this.connect()).request("thread/images/read", {
            threadId: id, turnId, itemId, index, sourceKey: sourceKey ?? undefined,
          }, { signal }));
          if (typeof image?.url === "string") return { url: image.url };
          if (typeof image?.result === "string") return { result: image.result };
          throw new Error("invalid_native_session_image");
        },
        rename: async (id, name) => { await (await this.connect()).request("thread/name/set", { threadId: id, name }); },
        archive: async (id, archived) => { await (await this.connect()).request(archived ? "thread/archive" : "thread/unarchive", { threadId: id }); },
        fork: async (id, o) => {
          const activeSource = [...this.active.values()].find((run) => run.threadId === id);
          if (activeSource && !o.entryId && !o.beforeEntryId && !activeSource.turnId)
            throw new Error("active_turn_not_ready");
          const beforeTurnId = o.beforeEntryId ?? (!o.entryId ? activeSource?.turnId : undefined);
          const native =
            object(
              await (
                await this.connect()
              ).request(
                "thread/fork",
                {
                  threadId: id,
                  ...(o.entryId ? { lastTurnId: o.entryId } : {}),
                  ...(beforeTurnId ? { beforeTurnId } : {}),
                  excludeTurns: true,
                },
                { signal: o.signal },
              ),
            ) ?? {};
          return String(object(native.thread)?.id ?? "");
        },
        delete: async (id, o) => {
          await (
            await this.connect()
          ).request("thread/delete", { threadId: id }, { signal: o.signal });
        },
      },
    ));
  }
  private sessionManager?: SessionManager;
  private fingerprint(request: Pick<CodexRunRequest, "cwd" | "instructions" | "tools" | "thread">) {
    return storageIdentity(request.cwd, this.options);
  }
  async adoptSession(nativeId: string, request: Pick<CodexRunRequest, "sessionId" | "cwd" | "instructions" | "tools" | "thread">) {
    const native = object(await (await this.connect()).request("thread/read", { threadId: nativeId, includeTurns: false }));
    const thread = object(native?.thread);
    if (thread?.id !== nativeId) throw new Error("native_session_identity_mismatch");
    if (typeof thread.cwd === "string" && resolve(thread.cwd) !== resolve(request.cwd)) throw new Error("native_session_workspace_mismatch");
    if (object(thread.status)?.type === "active") throw new Error("native_session_busy");
    return this.sessions.adopt(request.sessionId, { threadId: nativeId, fingerprint: this.fingerprint(request), catalogHash: toolCatalogHash(request.tools ?? []) });
  }
  constructor(private readonly options: CodexAgentOptions = {}) {
    this.bindings = options.bindings ?? new MemoryBindingStore();
  }

  async connect(): Promise<CodexAppServerClient> {
    if (this.closed) throw new Error("Agent is closed");
    if (!this.client) {
      const ready = this.options.connect
        ? this.options.connect()
        : this.startClient();
      this.client = ready;
      void ready
        .then((client) => {
          if (this.options.connect) this.options.onClient?.(client);
          if (this.client === ready) this.currentClient = client;
          client.addCloseHandler(() => {
            if (this.client === ready) this.client = undefined;
          });
          if (this.closed) client.close();
        })
        .catch(() => {
          if (this.client === ready) this.client = undefined;
        });
    }
    return this.client;
  }

  private async startClient() {
    const client = this.options.endpoint
      ? CodexAppServerClient.attach(await connectCodexTransport(this.options.endpoint, this.options.initializationTimeoutMs))
      : await CodexAppServerClient.start({
      command: this.options.command ?? "codex",
      args: this.options.args ?? ["app-server", "--listen", "stdio://"],
      env: this.options.env,
    });
    try {
      this.options.onClient?.(client);
      await client.initialize(undefined, this.options.initializationTimeoutMs, undefined, this.options.initialization);
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const active of this.active.values()) active.controller.abort();
    const client = await this.client?.catch(() => undefined);
    for (const item of new Set([
      client,
      ...this.leases.keys(),
      ...this.retired,
    ]))
      item?.close();
  }

  private retire(client: CodexAppServerClient) {
    if (this.currentClient === client) {
      this.client = undefined;
      this.currentClient = undefined;
    }
    this.retired.add(client);
    if (!this.leases.get(client)) {
      this.retired.delete(client);
      client.close();
    }
  }

  private release(client: CodexAppServerClient) {
    const remaining = (this.leases.get(client) ?? 1) - 1;
    if (remaining > 0) this.leases.set(client, remaining);
    else {
      this.leases.delete(client);
      if (this.retired.delete(client)) client.close();
    }
  }

  steerTurnId(sessionId: string) { return this.active.get(sessionId)?.turnId; }
  async steer(sessionId: string, input: string, images: Array<{ data: string; mediaType: string }> = []): Promise<void> {
    const active = this.active.get(sessionId);
    if (!active?.turnId) throw new Error("active_turn_not_ready");
    const response = await (
      await this.connect()
    ).request<{ turnId?: string }>(
      "turn/steer",
      {
        threadId: active.threadId,
        expectedTurnId: active.turnId,
        input: [...(input ? [{ type: "text", text: input, text_elements: [] }] : []),
          ...images.map(item => ({ type: "image", url: `data:${item.mediaType};base64,${item.data}` }))],
      },
      { timeoutMs: this.options.requestTimeoutMs ?? 15_000 },
    );
    if (response.turnId !== active.turnId)
      throw new Error("steered_different_turn");
  }

  async *run(request: CodexRunRequest): AsyncIterable<CodexEvent> {
    const queue = new AsyncEventQueue<CodexEvent>();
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
    request: CodexRunRequest,
    controller: AbortController,
    queue: AsyncEventQueue<CodexEvent>,
  ) {
    const runId = request.runId ?? randomUUID();
    const { signal } = controller;
    const context = {
      sessionId: request.sessionId,
      runId,
      threadId: "",
      turnId: "",
      signal,
      controller,
    };
    const emit = (event: CodexEvent) => queue.push(event);
    emit({ type: "turn.started", runId });
    let outcome: TurnOutcome = {
      status: "failed",
      error: "native_terminal_missing",
      outcomeUnknown: true,
    };
    const messages = new AssistantMessages();
    const phases = new Map<string, string>();
    const cleanups: Array<() => void> = [];
    let nativeStarted = false;
    let settled = false;
    let activeRegistered = false;
    let client: CodexAppServerClient | undefined;
    let terminal: (() => void) | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let compactTimeout: ReturnType<typeof setTimeout> | undefined;
    // Duplicate native requests may be delivered before the first tool result completes.
    const toolCalls = new Map<
      string,
      { signature: string; result: Promise<ProductToolResult> }
    >();
    try {
      this.sessionManager?.assertIdle(request.sessionId);
      if (this.active.has(request.sessionId)) throw new Error("session_busy");
      this.active.set(request.sessionId, context);
      activeRegistered = true;
      signal.throwIfAborted();
      client = await this.connect();
      cleanups.push(client.onDiagnostic((_category, params) => {
        if (this.active.size === 1) emit({ type: "native.notification", runId, threadId: context.threadId ?? "", turnId: "",
          notification: { method: "host/diagnostic", params } });
      }));
      this.leases.set(client, (this.leases.get(client) ?? 0) + 1);
      signal.throwIfAborted();
      const specs = (request.tools ?? []).map(
        ({ execute: _execute, ...spec }) => spec,
      );
      const names = specs.map((spec) =>
        JSON.stringify([spec.namespace ?? null, spec.name]),
      );
      if (new Set(names).size !== names.length)
        throw new Error("duplicate_tool_name");
      const fingerprint = this.fingerprint(request);
      const existing = await this.bindings.get(request.sessionId);
      if (request.mode === "compact" && !existing)
        throw new Error("session_not_found");
      if (existing && existing.fingerprint !== fingerprint)
        throw new Error("session_storage_changed");
      const application = request.turnInstructions && client.supportsApplicationContext;
      const dynamicTools = nativeToolDefinitions(specs);
      const catalogHash = toolCatalogHash(specs);
      // Legacy bindings hashed the whole wire catalog. Upgrade an exact match in place.
      // A structural change must go through Router's visible, pre-execution session retry.
      if (existing && request.mode !== "compact" && existing.catalogHash !== catalogHash &&
          existing.catalogHash !== fingerprintJson(dynamicTools))
        throw new Error("session_storage_changed");
      const params: JsonObject = {
        ...(!existing && request.initialModel ? { model: request.initialModel } : {}),
        ...request.thread,
        cwd: resolve(request.cwd),
        ...(request.mode === "compact" && existing
          ? {}
          : { developerInstructions: !application && request.turnInstructions
            ? [request.instructions, request.turnInstructions].filter(Boolean).join("\n\n") : request.instructions }),
        ...(existing
          ? { threadId: existing.threadId, excludeTurns: true }
          : { dynamicTools }),
      };
      // Startup can finish before thread/start or resume acknowledges the thread.
      // Delay attribution until the binding is known. Never attribute process-wide notices.
      const startup = "mcpServer/startupStatus/updated";
      const early: Array<{ method: string; params?: JsonValue }> = [];
      const stopEarly = client.addNotificationHandler(notification => {
        if (notification.method === startup && early.length < 256 && typeof object(notification.params)?.threadId === "string")
          early.push(notification);
      });
      cleanups.push(stopEarly);
      const started = await client.request<{ thread?: { id?: string } }>(
        existing ? "thread/resume" : "thread/start",
        params,
        { timeoutMs: this.options.requestTimeoutMs ?? 60_000 },
      );
      const threadId = started.thread?.id;
      if (
        typeof threadId !== "string" ||
        !threadId ||
        (existing && threadId !== existing.threadId)
      )
        throw new Error("native_session_identity_mismatch");
      context.threadId = threadId;
      await this.bindings.set(request.sessionId, { threadId, fingerprint,
        catalogHash: request.mode === "compact" ? existing?.catalogHash : catalogHash });
      emit({
        type: "session.bound",
        runId,
        threadId,
        resumed: Boolean(existing),
      });
      signal.throwIfAborted();
      const done = new Promise<void>((resolveDone) => {
        terminal = resolveDone;
      });
      let confirmTurn: () => void = () => {};
      const turnReady = new Promise<void>((resolveReady) => {
        confirmTurn = resolveReady;
      });
      const pending: Array<{ method: string; params?: JsonValue }> = [];
      // Only native subagent ancestry grants access to this run's callbacks.
      // A fork or a shared session-tree root alone is not authorization.
      const descendants = new Map<string, Promise<boolean>>();
      const descendantTurns = new Map<string, Promise<boolean>>();
      const ownsThread = (candidate: string, visited = new Set<string>()): Promise<boolean> => {
        if (candidate === threadId) return Promise.resolve(true);
        if (visited.has(candidate) || visited.size >= 32) return Promise.resolve(false);
        const cached = descendants.get(candidate);
        if (cached) return cached;
        const lookup = (async () => {
          const read = object(await client!.request("thread/read", { threadId: candidate, includeTurns: false }, { signal, timeoutMs: 15_000 }));
          const thread = object(read?.thread);
          if (thread?.id !== candidate) return false;
          const spawn = object(object(object(thread?.source)?.subAgent)?.thread_spawn);
          const parent = typeof thread?.parentThreadId === "string" ? thread.parentThreadId : spawn?.parent_thread_id;
          if (typeof parent !== "string" || !parent || (spawn?.parent_thread_id && spawn.parent_thread_id !== parent)) return false;
          return ownsThread(parent, new Set([...visited, candidate]));
        })().catch(() => false);
        descendants.set(candidate, lookup);
        return lookup;
      };
      // Thread ancestry persists across parent runs. A late child must never borrow
      // a later turn's grants just because it has the same parent thread.
      const ownsChildTurn = (candidate: string, childTurnId: unknown): Promise<boolean> => {
        if (typeof childTurnId !== "string" || !childTurnId || !context.turnId)
          return Promise.resolve(false);
        const key = JSON.stringify([candidate, childTurnId]);
        const cached = descendantTurns.get(key);
        if (cached) return cached;
        const lookup = (async () => {
          if (!await ownsThread(candidate)) return false;
          const page = object(await client!.request("thread/turns/list", {
            threadId: candidate, limit: 100, sortDirection: "desc", itemsView: "notLoaded",
          }, { signal, timeoutMs: 15_000 }));
          const turn = Array.isArray(page?.data) ? page.data.map(object).find(turn => turn?.id === childTurnId) : undefined;
          return turn?.rootTurnId === context.turnId;
        })().catch(() => false);
        descendantTurns.set(key, lookup);
        return lookup;
      };
      const emitChild = async (notification: { method: string; params?: JsonValue }, childId: string) => {
        const p = object(notification.params), childTurnId = p?.turnId ?? object(p?.turn)?.id;
        if (await ownsChildTurn(childId, childTurnId) && !settled && !signal.aborted) {
          emit({ type: "native.notification", runId, notification, threadId: childId,
            turnId: String(childTurnId) });
        }
      };
      let interrupt = () => {};
      const onNotification = (notification: {
        method: string;
        params?: JsonValue;
      }) => {
        if (settled) return;
        const p = object(notification.params);
        if (notification.method === startup && p?.threadId === threadId && !p.turnId) {
          emit({ type: "native.notification", runId, notification, threadId, turnId: context.turnId });
          return;
        }
        if (!nativeStarted) return;
        if (p?.threadId !== threadId) {
          if (typeof p?.threadId === "string") void emitChild(notification, p.threadId);
          return;
        }
        if (
          !context.turnId &&
          request.mode === "compact" &&
          notification.method === "turn/started"
        ) {
          const startedTurn = object(p.turn);
          if (typeof startedTurn?.id === "string") {
            context.turnId = startedTurn.id;
            confirmTurn();
            for (const previous of pending.splice(0)) onNotification(previous);
            if (signal.aborted) interrupt();
          }
        }
        if (!context.turnId) {
          pending.push(notification);
          return;
        }
        const turn = object(p.turn);
        const eventTurn = p.turnId ?? turn?.id;
        if (eventTurn !== undefined && eventTurn !== context.turnId) return;
        emit({
          type: "native.notification",
          runId,
          notification,
          threadId,
          turnId: context.turnId,
        });
        const item = object(p.item);
        if (typeof item?.id === "string" && typeof item.phase === "string")
          { phases.set(item.id, item.phase); messages.label(item.id, item.phase); }
        if (
          notification.method === "item/agentMessage/delta" &&
          typeof p.delta === "string"
        ) {
          const id = typeof p.itemId === "string" ? p.itemId : "assistant";
          const phase = p.phase ?? phases.get(id);
          messages.label(id, phase);
          if (messages.append(id, p.delta)) {
            emit({ type: "assistant.delta", runId, itemId: id, text: p.delta, transient: true });
          }
        }
        if (
          notification.method === "item/completed" &&
          item?.type === "agentMessage" &&
          typeof item.id === "string" &&
          typeof item.text === "string" &&
          (item.phase ?? phases.get(item.id)) !== "commentary"
        )
          messages.set(item.id, item.text);
        if (notification.method === "turn/completed") {
          const status = turn?.status;
          outcome =
            status === "completed"
              ? { status: "completed" }
              : status === "interrupted"
                ? { status: "cancelled" }
                : status === "failed"
                  ? {
                      status: "failed",
                      error: String(
                        object(turn?.error)?.message ?? "native_turn_failed",
                      ),
                    }
                  : {
                      status: "failed",
                      error: `unknown_native_status:${String(status)}`,
                      outcomeUnknown: true,
                    };
          settled = true;
          terminal?.();
        }
      };
      stopEarly();
      cleanups.push(client.addNotificationHandler(onNotification));
      for (const notice of early.splice(0)) onNotification(notice);
      cleanups.push(
        client.addCloseHandler((error) => {
          if (settled) return;
          outcome = {
            status: "failed",
            error: `codex_app_server_producer_lost:${error.message}`,
            outcomeUnknown: nativeStarted,
          };
          controller.abort();
          terminal?.();
        }),
      );
      cleanups.push(
        client.addRequestHandler(async (nativeRequest) => {
          const p = object(nativeRequest.params);
          if (!nativeStarted || typeof p?.threadId !== "string" || !(await ownsThread(p.threadId)))
            return undefined;
          // A request can precede the turn/start response. Wait for the native
          // identity before dispatching; an old turn must never execute a tool.
          if (!context.turnId) await untilAborted(turnReady, signal, undefined);
          const isChild = p.threadId !== threadId;
          if (isChild && !await ownsChildTurn(p.threadId, p.turnId)) return undefined;
          const callContext = isChild ? { ...context, threadId: p.threadId, turnId: String(p.turnId ?? "") } : context;
          if (!isChild && p.turnId !== undefined && p.turnId !== context.turnId)
            return undefined;
          const fallback =
            nativeRequest.method === "item/tool/requestUserInput"
              ? { answers: {} }
              : nativeRequest.method === "mcpServer/elicitation/request"
                ? { action: "cancel" }
                : nativeRequest.method === "item/permissions/requestApproval"
                  ? { permissions: {}, scope: "turn" }
                  : { decision: "cancel" };
          if (signal.aborted) return fallback;
          if (
            nativeRequest.method === "item/tool/call" &&
            typeof p.callId === "string" &&
            typeof p.tool === "string"
          ) {
            const callId = p.callId;
            const scopedCallId = `${p.threadId}:${callId}`;
            const tool = request.tools?.find(
              (tool) =>
                tool.name === p.tool &&
                (tool.namespace ?? null) === (p.namespace ?? null),
            );
            const signature = fingerprintJson({
              namespace: p.namespace,
              tool: p.tool,
              arguments: p.arguments,
            });
            const prior = toolCalls.get(scopedCallId);
            if (prior && prior.signature !== signature)
              throw new Error("tool_call_identity_conflict");
            const interrupted: ProductToolResult = {
              success: false,
              contentItems: [
                {
                  type: "inputText",
                  text: "Tool interrupted; do not retry automatically.",
                },
              ],
            };
            // Deduplicate execution, then encode each delivery for the calling runtime.
            const respond = async (result: Promise<ProductToolResult>) =>
              codexToolResult(await untilAborted(result, signal, interrupted),
                p.supportedResultFormat === "structuredContent");
            if (prior) return respond(prior.result);
            const work = (async () => {
              const input = p.arguments ?? {};
              emit({
                type: "tool.started",
                runId,
                threadId: callContext.threadId,
                turnId: callContext.turnId,
                callId,
                tool: String(p.tool),
                input,
              });
              let result: ProductToolResult | undefined;
              try {
                result = tool?.execute
                  ? await tool.execute(input, {
                      sessionId: request.sessionId,
                      runId,
                      threadId: callContext.threadId,
                      turnId: callContext.turnId,
                      signal,
                      callId,
                    })
                  : productToolResult(await routeInteraction(request, nativeRequest, callContext));
              } catch (error) {
                result = {
                  success: false,
                  contentItems: [
                    {
                      type: "inputText",
                      text:
                        error instanceof Error ? error.message : String(error),
                    },
                  ],
                };
              }
              const output = result ?? {
                success: false,
                contentItems: [
                  { type: "inputText" as const, text: "Unknown product tool" },
                ],
              };
              return output;
            })();
            const result = untilAborted(work, signal, interrupted).then(
              (output) => {
                emit({
                  type: "tool.finished",
                  runId,
                  threadId: callContext.threadId,
                  turnId: callContext.turnId,
                  callId,
                  tool: String(p.tool),
                  result: output,
                });
                return output;
              },
            );
            toolCalls.set(scopedCallId, { signature, result });
            return respond(result);
          }
          return untilAborted(
            Promise.resolve().then(() =>
              routeInteraction(request, nativeRequest, callContext),
            ),
            signal,
            fallback,
          );
        }),
      );
      interrupt = () => {
        if (settled) return;
        if (!context.turnId) return;
        void client!
          .request(
            "turn/interrupt",
            { threadId, turnId: context.turnId },
            { timeoutMs: this.options.cancellationGraceMs ?? 15_000 },
          )
          .catch(() => undefined);
        grace ??= setTimeout(() => {
          if (settled) return;
          outcome = {
            status: "failed",
            error: "cancel_outcome_unknown",
            outcomeUnknown: true,
          };
          // A still-running producer must not be reused for the next turn.
          this.retire(client!);
          terminal?.();
        }, this.options.cancellationGraceMs ?? 15_000);
      };
      signal.addEventListener("abort", interrupt, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", interrupt));
      await request.beforeTurn?.(client, context);
      signal.throwIfAborted();
      const input: CodexTurnInputItem[] =
        typeof request.input === "string"
          ? request.turn?.toolOutput && request.input === "" ? [] : [{ type: "text", text: request.input, text_elements: [] }]
          : request.input;
      if (request.turn?.toolOutput && input.length) throw new Error("tool_output_requires_standalone_turn");
      const turnInput = input;
      nativeStarted = true;
      if (request.mode === "compact")
        compactTimeout = setTimeout(() => {
          if (settled) return;
          outcome = {
            status: "failed",
            error: "compact_outcome_unknown",
            outcomeUnknown: true,
          };
          this.retire(client!);
          terminal?.();
        }, this.options.requestTimeoutMs ?? 60_000);
      const response = await client.request<{ turn?: { id?: string } }>(
        request.mode === "compact" ? "thread/compact/start" : "turn/start",
        request.mode === "compact"
          ? { threadId }
          : { ...request.turn, threadId, input: turnInput as JsonValue,
              // Only supply this turn's context. An empty map adds nothing and does
              // not erase prior turns or the caller's other context sources.
              additionalContext: request.context || application ? {
                ...object(request.turn?.additionalContext),
                ...(request.context && { agent_host: { kind: "untrusted", value: request.context } }),
                // Codex deduplicates identical application context on consecutive turns.
                ...(application && { agent_directive: { kind: "application", value: request.turnInstructions + "\n[turn " + runId + "]" } }),
              } : request.turn?.additionalContext ?? {},
            },
        { timeoutMs: this.options.requestTimeoutMs ?? 60_000 },
      );
      context.turnId =
        typeof response.turn?.id === "string"
          ? response.turn.id
          : context.turnId;
      if (!context.turnId && request.mode !== "compact")
        throw new Error("native_turn_id_missing");
      if (context.turnId) confirmTurn();
      if (context.turnId)
        for (const notification of pending.splice(0))
          onNotification(notification);
      if (signal.aborted) interrupt();
      await done;
    } catch (error) {
      const uncertain =
        nativeStarted ||
        (error instanceof CodexRequestFailure &&
          ["aborted", "timeout", "transport", "closed"].includes(error.kind));
      if (!settled)
        outcome = {
          status: signal.aborted && !uncertain ? "cancelled" : "failed",
          error: error instanceof Error ? error.message : String(error),
          ...(uncertain ? { outcomeUnknown: true } : {}),
        };
      if (uncertain && client) this.retire(client);
    } finally {
      if (grace) clearTimeout(grace);
      if (compactTimeout) clearTimeout(compactTimeout);
      for (const cleanup of cleanups) cleanup();
      if (client) this.release(client);
      controller.abort();
      if (activeRegistered) this.active.delete(request.sessionId);
      emit(messages.response(runId));
      emit({ type: "turn.finished", runId, outcome });
    }
  }
}

// onRequest can answer with a native Code Mode result, without portable content blocks.
function productToolResult(raw: JsonValue | undefined): ProductToolResult | undefined {
  const value = object(raw);
  if (!value || typeof value.success !== "boolean") return undefined;
  if (Array.isArray(value.contentItems)) return value as unknown as ProductToolResult;
  if (value.structuredContent !== undefined)
    return {
      success: value.success,
      structuredContent: value.structuredContent,
      contentItems: [{ type: "inputText", text: JSON.stringify(value.structuredContent) }],
    };
  if (!value.success && typeof value.errorMessage === "string")
    return { success: false, contentItems: [{ type: "inputText", text: value.errorMessage }] };
  return undefined;
}

function codexToolResult(result: ProductToolResult, structured: boolean): CodexDynamicToolCallResult {
  const { success, contentItems } = result;
  if (structured) {
    if (result.structuredContent !== undefined)
      return { success, structuredContent: result.structuredContent };
    if (!success) {
      const message = contentItems.flatMap(item => item.type === "inputText" ? [item.text] : []).join("\n");
      return { success: false, errorMessage: message || "Product tool failed" };
    }
  }
  return { success, contentItems };
}

function toolCatalogHash(specs: Array<CodexDynamicToolSpec & { namespace?: string }>): string {
  return fingerprintJson(specs.map(({ namespace, name, inputSchema }) => ({
    name: [namespace ?? null, name], inputSchema,
  })).sort((a, b) => JSON.stringify(a.name).localeCompare(JSON.stringify(b.name))));
}

function nativeToolDefinitions(
  specs: Array<CodexDynamicToolSpec & { namespace?: string }>,
): JsonValue[] {
  const output: JsonValue[] = [];
  const groups = new Map<string, JsonValue[]>();
  for (const { namespace, ...spec } of specs) {
    if (!namespace) {
      output.push({ ...spec, type: "function" });
      continue;
    }
    let tools = groups.get(namespace);
    if (!tools) {
      if (
        specs.some(
          (candidate) => !candidate.namespace && candidate.name === namespace,
        )
      )
        throw new Error("tool_namespace_conflict");
      tools = [];
      groups.set(namespace, tools);
      output.push({
        type: "namespace",
        name: namespace,
        description: `Product tools: ${namespace}`,
        tools,
      });
    }
    tools.push({ ...spec, type: "function" });
  }
  return output;
}

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}
export function fingerprintJson(value: unknown): string {
  const stable = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(stable)
      : item && typeof item === "object"
        ? Object.fromEntries(
            Object.entries(item)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, value]) => [key, stable(value)]),
          )
        : item;
  return createHash("sha256")
    .update(JSON.stringify(stable(value)))
    .digest("hex");
}
function untilAborted<T>(
  task: Promise<T>,
  signal: AbortSignal,
  cancelled: T,
): Promise<T> {
  if (signal.aborted) return Promise.resolve(cancelled);
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      resolve(cancelled);
    };
    signal.addEventListener("abort", abort, { once: true });
    task
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
