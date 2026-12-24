import { storageIdentity } from "../storage.js";
import { agyLaunch, type AgyLaunch } from "./agy-launch.js";
import { AgyHttpBridge } from "./agy-http.js";
import { SessionManager, sessionPage } from "../sessions.js";
import { acpPlans } from "../plans.js";
import { usageEvidence, projectProgress } from "../progress.js";
import { routeInteraction, type InteractionHandler } from "../interactions.js";
import { createHash, randomUUID } from "node:crypto";
import { productToolBridge } from "../product-tool-bridge.js";
import { AsyncEventQueue } from "../async-event-queue.js";
import type { JsonObject, JsonValue } from "../types.js";
import {
  MemoryBindingStore,
  type BindingStore,
  type AgentEvent,
  type InteractionContext,
  type ProductTool,
  type TurnOutcome,
} from "../agent.js";
import {
  JsonRpcRequestFailure,
  StdioJsonRpcClient,
  type JsonRpcRequestHandler,
} from "../transport/stdio-json-rpc-client.js";
import {
  AcpHostToolBridgeServer,
  type AcpHostToolBridgeProvider,
} from "./tool-bridge.js";
import {
  compactKimi,
  compactOpenCodeAcp,
} from "./compaction.js";
import { agyExecutorFailed, watchAgyCompaction } from "./antigravity.js";

export type AcpEvent =
  | AgentEvent
  | { type: "native.response"; runId: string; response: JsonValue | undefined };
export interface AcpRunRequest {
  onInteraction?: InteractionHandler;
  sessionId: string;
  runId?: string;
  cwd: string;
  instructions: string;
  context?: string;
  input: string | JsonObject[];
  mode?: "turn" | "compact";
  tools?: ProductTool[];
  mcpServers?: JsonObject[];
  model?: string;
  effort?: string;
  config?: JsonObject;
  additionalDirectories?: string[];
  signal?: AbortSignal;
  bindings?: BindingStore;
  onRequest?(
    request: Parameters<JsonRpcRequestHandler>[0],
    context: InteractionContext,
  ): Promise<JsonValue | undefined>;
  beforeTurn?(
    client: StdioJsonRpcClient,
    context: InteractionContext & { resumed: boolean; imageSupported: boolean },
  ): Promise<void>;
}
export interface AcpAgentOptions {
  agyLaunch?: AgyLaunch;
  command: string;
  onSessionNotification?: import("../agent.js").SessionNotificationHandler;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  bindings?: BindingStore;
  clientInfo?: JsonObject;
  /** Only advertise modes the consuming product can handle. */
  elicitation?: { form?: JsonObject; url?: JsonObject };
  requestTimeoutMs?: number;
  controlRequestTimeoutMs?: number;
  initializationTimeoutMs?: number;
  cancellationGraceMs?: number;
  resumeSessions?: boolean;
  /** Caller-owned tool transport. Keep its native MCP descriptor stable when the harness freezes session configuration. */
  toolBridgeProvider?: AcpHostToolBridgeProvider;
  /** Select the native compaction implementation; no substitute conversation is created. */
  compaction?: "opencode" | "kimi" | "agy";
}

/** ACP process/session lifecycle extracted from OpenGrove's AcpCliRuntime. */
export class AcpAgent {
  private readonly http = new WeakMap<StdioJsonRpcClient, AgyHttpBridge>();
  private generation = 0;
  // Guard the product session even across a client crash or replacement.
  private readonly draining = new Map<string, () => boolean>();
  private readonly transport = new WeakMap<StdioJsonRpcClient, { processMode: string; toolTransport: string; generation: number }>();
  private readonly launch;
  private ready?: Promise<StdioJsonRpcClient>;
  private client?: StdioJsonRpcClient;
  private closed = false;
  private readonly bindings: BindingStore;
  // Native IDs can collide across processes. Keep the owning logical session with each open ID.
  private readonly openedSessions = new WeakMap<StdioJsonRpcClient, Map<string, string>>();
  private readonly capabilities = new WeakMap<StdioJsonRpcClient, JsonObject>();
  private readonly initialization = new WeakMap<
    StdioJsonRpcClient,
    JsonObject
  >();
  private readonly modes = new WeakMap<StdioJsonRpcClient, Map<string, JsonObject>>();
  private readonly commands = new WeakMap<
    StdioJsonRpcClient,
    Map<string, JsonObject[]>
  >();
  private readonly configuration = new WeakMap<
    StdioJsonRpcClient,
    Map<string, JsonObject[]>
  >();
  private readonly selectors = new WeakMap<
    StdioJsonRpcClient,
    Map<
      string,
      { configId?: string; options: Array<{ id: string; name: string }> }
    >
  >();
  // ACP advertises model choices on a session, not on initialize. Share a single
  // prompt-free inspection session per connection when no real session has advertised them.
  private readonly catalogSession = new WeakMap<StdioJsonRpcClient, string>();
  private readonly catalogRead = new WeakMap<StdioJsonRpcClient, Promise<void>>();
  private readonly catalogUpdated = new WeakMap<StdioJsonRpcClient, number>();
  // ACP states a model's reasoning levels only while a session has that model selected.
  // `null`: the harness was asked and stated none of its own for the model.
  private readonly serviceTiers = new WeakMap<StdioJsonRpcClient, Map<string, string[]>>();
  private readonly efforts = new WeakMap<StdioJsonRpcClient, Map<string, string[] | null>>();
  // OpenCode 2 resolves a Code Mode tool name against the process-wide catalog.
  // Only one product session may install that namespace on a given process.
  private readonly openCodeScope = new WeakMap<StdioJsonRpcClient, string | null>();
  private readonly leases = new Map<StdioJsonRpcClient, number>();
  private readonly retired = new Set<StdioJsonRpcClient>();
  private readonly steering = new Map<string, (text: string) => Promise<JsonValue | undefined>>();

  async steer(sessionId: string, text: string) {
    const send = this.steering.get(sessionId);
    if (!send) {
      if (this.active.has(sessionId)) throw new Error("native_steering_unsupported");
      throw new Error("no_active_turn");
    }
    return send(text);
  }

  private readonly active = new Map<string, AbortController>();
  private readonly bridge: AcpHostToolBridgeProvider;
  get sessions(): SessionManager {
    const cwd = (path?: string) => path ?? this.options.cwd ?? process.cwd();
    const rpc = async (
      method: string,
      params: JsonObject,
      signal?: AbortSignal,
    ) =>
      object(
        await (
          await this.connect()
        ).request(method, params, { signal, timeoutMs: 30_000 }),
      );
    const requireCapability = async (name: string) => {
      const c = await this.connect();
      if (object(this.getCapabilities(c).sessionCapabilities)[name] == null)
        throw new Error(`native_session_${name}_unsupported`);
    };
    return (this.sessionManager ??= new SessionManager(
      this.bindings,
      (id) => this.active.has(id),
      {
        list: async (o) => {
          await requireCapability("list");
          const n = await rpc(
            "session/list",
            { cwd: cwd(o.cwd), cursor: o.cursor },
            o.signal,
          );
          return sessionPage(n.sessions, n, n.nextCursor);
        },
        history: async (id, o) => {
          const connected = await this.connect();
          // Native ACP load replays its transcript. A separate process keeps that replay out of active turns.
          const reader = new AcpAgent({
            ...this.options,
            onSessionNotification: undefined,
            bindings: new MemoryBindingStore(),
            toolBridgeProvider: this.bridge,
          });
          try {
            const client = await reader.connect();
            if (reader.getCapabilities(client).loadSession !== true)
              throw new Error("native_session_history_unsupported");
            const items: JsonValue[] = [];
            const stop = client.addNotificationHandler((n) => {
              const p = object(n.params);
              if (p.sessionId === id) items.push(p.update ?? p);
            });
            try {
              await client.request(
                "session/load",
                {
                  sessionId: id,
                  cwd: cwd(o.cwd),
                  mcpServers: [],
                  ...(await this.preserveDirectories(
                    connected,
                    id,
                    cwd(o.cwd),
                    o.signal,
                  )),
                },
                { signal: o.signal, timeoutMs: 30_000 },
              );
              return sessionPage(items);
            } finally {
              stop();
            }
          } finally {
            await reader.close();
          }
        },
        fork: async (id, o) => {
          if (o.entryId) throw new Error("native_fork_entry_id_unsupported");
          await requireCapability("fork");
          const n = await rpc(
            "session/fork",
            {
              sessionId: id,
              cwd: cwd(o.cwd),
              mcpServers: [],
              ...(await this.preserveDirectories(
                await this.connect(),
                id,
                cwd(o.cwd),
                o.signal,
              )),
            },
            o.signal,
          );
          return String(n.sessionId ?? "");
        },
        delete: async (id, o) => {
          await requireCapability("delete");
          await rpc("session/delete", { sessionId: id }, o.signal);
          if (this.client) this.openedSessions.get(this.client)?.delete(id);
        },
      },
    ));
  }
  private sessionManager?: SessionManager;
  constructor(private readonly options: AcpAgentOptions) {
    this.launch = options.agyLaunch && agyLaunch(options.args, options.agyLaunch);
    this.bindings = options.bindings ?? new MemoryBindingStore();
    // OpenCode 2 exposes MCP servers as Code Mode namespaces; use an identifier
    // that can also be referenced directly from native Code Mode scripts.
    this.bridge =
      options.toolBridgeProvider ??
      new AcpHostToolBridgeServer(
        options.compaction === "opencode" ? "agent_host" : "agent-host",
      );
  }

  async connect(): Promise<StdioJsonRpcClient> {
    if (this.closed) throw new Error("agent_closed");
    if (!this.ready) {
      const client = StdioJsonRpcClient.start({
        command: this.options.command,
        args: this.launch?.args ?? this.options.args ?? ["acp"],
        cwd: this.options.cwd,
        env: this.options.env,
      });
      this.client = client;
      this.openedSessions.set(client, new Map());
      // Configuration/commands may arrive before session/new returns or while idle.
      client.addNotificationHandler((notification) => {
        const params = object(notification.params);
        const root = notification.method === "opencode/session/child_update" ? params.rootSessionId : params.sessionId;
        if (typeof root === "string") this.options.onSessionNotification?.(root, notification.method, params);
        if (typeof params.sessionId !== "string") return;
        const update = object(params.update);
        if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string")
          this.rememberMode(client, params.sessionId, update.currentModeId);
        if (update.sessionUpdate === "config_option_update")
          this.rememberModels(client, params.sessionId, update);
        if (
          update.sessionUpdate === "available_commands_update" &&
          Array.isArray(update.availableCommands)
        ) {
          const sessions = this.commands.get(client) ?? new Map();
          sessions.set(params.sessionId, update.availableCommands.map(object));
          this.commands.set(client, sessions);
        }
      });
      const ready = (async () => {
        const response = object(
          await client.request(
            "initialize",
            {
              protocolVersion: 1,
              clientInfo: this.options.clientInfo ?? {
                name: "agent-host",
                version: "0.1.0",
              },
              clientCapabilities: {
                auth: { terminal: false },
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
                // Without notices, Kimi sends retry diagnostics as assistant text.
                session: { compaction: {}, notices: {} },
                ...(this.options.compaction === "opencode" ? { _meta: { "opencode/child-session-updates": true } } : {}),
                ...(this.options.elicitation
                  ? { elicitation: this.options.elicitation }
                  : {}),
              },
            },
            { timeoutMs: this.options.initializationTimeoutMs ?? 30_000 },
          ),
        );
        if (response.protocolVersion !== 1)
          throw new Error("acp_protocol_version_unsupported");
        this.capabilities.set(client, object(response.agentCapabilities));
        const launch = this.options.agyLaunch;
        if (launch && this.launch) {
          const supported = this.launch.http && !this.options.toolBridgeProvider &&
            object(response.agentInfo).name === "Antigravity ACP Server" &&
            object(object(response.agentCapabilities).mcpCapabilities).http === true;
          const selected = launch.toolTransport ?? "stdio";
          if (selected === "http" && !supported && !this.options.toolBridgeProvider)
            throw new Error("agy_http_unsupported");
          const useHttp = selected !== "stdio" && supported;
          if (useHttp) {
            if (!client.processId || client.isClosed()) throw new Error("agy_process_unavailable");
            this.http.set(client, new AgyHttpBridge(client.processId));
          }
          const info = { processMode: this.launch.processMode, toolTransport: useHttp ? "http" : "stdio", generation: ++this.generation };
          this.transport.set(client, info);
          if (launch.runtimeId && !this.options.toolBridgeProvider)
            console.error(JSON.stringify({ event: "agy_transport", runtimeId: launch.runtimeId, ...info }));
        }
        this.initialization.set(client, response);
        if (this.options.compaction === "opencode" &&
            typeof object(response.agentInfo).version === "string" && !this.isOpenCodeV2(client))
          throw new Error("opencode_version_unsupported: requires OpenCode 2 or later");
        if (this.closed) {
          client.close();
          throw new Error("agent_closed");
        }
        return client;
      })();
      this.ready = ready;
      client.addCloseHandler(() => {
        this.http.get(client)?.close();
        if (this.client === client) {
          this.ready = undefined;
          this.client = undefined;
        }
      });
      void ready.catch(() => {
        if (this.ready === ready) {
          this.ready = undefined;
          this.client = undefined;
        }
        client.close();
      });
    }
    return this.ready;
  }

  getTransport(client: StdioJsonRpcClient) { return this.transport.get(client); }

  getCapabilities(client: StdioJsonRpcClient): JsonObject {
    return this.capabilities.get(client) ?? {};
  }
  /** Discover the model menu without submitting a prompt. */
  async modelOptions(client: StdioJsonRpcClient, cwd: string, refresh = false) {
    const latest = () => ([...(this.selectors.get(client)?.values() ?? [])].at(-1)?.options ?? []).map(option => {
      const efforts = this.efforts.get(client)?.get(option.id);
      const serviceTiers = this.serviceTiers.get(client)?.get(option.id);
      return { ...option, ...(efforts ? { efforts } : {}), ...(serviceTiers?.length ? { serviceTiers } : {}) };
    });
    if (!refresh && Date.now() - (this.catalogUpdated.get(client) ?? 0) < 60_000) return latest();
    let pending = this.catalogRead.get(client);
    if (!pending) {
      const read = async () => {
        const sessionId = this.catalogSession.get(client);
        const caps = this.getCapabilities(client);
        const sessions = object(caps.sessionCapabilities);
        const resume = sessions.resume != null ? "session/resume" : caps.loadSession === true ? "session/load" : undefined;
        // A kernel with no lifecycle controls can keep one inspection session for this connection.
        if (sessionId && !resume && !sessions.close && !sessions.delete) {
          await this.readEfforts(client, sessionId);
          this.catalogUpdated.set(client, Date.now());
          return;
        }
        const method = sessionId && resume ? resume : "session/new";
        const timeout = { timeoutMs: this.options.controlRequestTimeoutMs ?? 30_000 };
        const response = object(await client.request(method, {
          cwd, mcpServers: [], ...(method === "session/new" ? {} : { sessionId }),
        }, timeout));
        const id = method === "session/new" ? response.sessionId : sessionId;
        if (typeof id !== "string" || !id) throw new Error("native_session_id_missing");
        this.catalogSession.set(client, id);
        try {
          this.rememberModels(client, id, response);
          await this.readEfforts(client, id);
        } finally {
          const release = sessions.close ? "session/close" : sessions.delete ? "session/delete" : undefined;
          if (release) {
            await client.request(release, { sessionId: id }, timeout);
            if (release === "session/delete" || !resume) this.catalogSession.delete(client);
          }
        }
        this.catalogUpdated.set(client, Date.now());
      };
      pending = read().finally(() => this.catalogRead.delete(client));
      this.catalogRead.set(client, pending);
    }
    await pending;
    return latest();
  }
  /**
   * Select each model the harness has not yet described on the inspection session and keep the reasoning
   * levels it then offers. The session carries no prompt, and its first selection is put back.
   */
  private async readEfforts(client: StdioJsonRpcClient, sessionId: string) {
    const selector = this.selectors.get(client)?.get(sessionId);
    if (!selector?.configId) return;
    const first = this.configuration.get(client)?.get(sessionId)?.find(option => option.id === selector.configId)?.currentValue;
    const select = async (value: string) => {
      try {
        this.rememberModels(client, sessionId, object(await client.request(
          "session/set_config_option", { sessionId, configId: selector.configId!, value },
          { timeoutMs: this.options.controlRequestTimeoutMs ?? 15_000 },
        )));
        return true;
      } catch (error) {
        if (error instanceof JsonRpcRequestFailure && error.kind !== "remote") throw error;
        return false;
      }
    };
    const deadline = Date.now() + 10_000;
    let moved = false;
    for (const { id } of selector.options) {
      const known = this.efforts.get(client) ?? new Map<string, string[] | null>();
      this.efforts.set(client, known);
      if (known.has(id)) continue;
      if (Date.now() >= deadline) break;
      moved = true;
      // A harness that answers without restating the selection is not asked again on this connection.
      if (await select(id) && !known.has(id)) known.set(id, null);
    }
    if (moved && typeof first === "string") await select(first);
  }
  /** The native identity, authentication methods and negotiated capabilities. */
  getInitialization(client: StdioJsonRpcClient): JsonObject {
    return this.initialization.get(client) ?? {};
  }
  /** Implemented native ACP paths for capability discovery. */
  getOperationSupport(client: StdioJsonRpcClient) {
    const native = this.getCapabilities(client);
    const transport = this.options.compaction && {
      agy: object(this.getInitialization(client).agentInfo).name === "Antigravity ACP Server"
        ? "agy-transcript" as const : undefined,
      kimi: "kimi-command" as const,
      opencode: "opencode-acp" as const,
    }[this.options.compaction];
    return {
      resume:
        this.options.resumeSessions !== false &&
        (native.loadSession === true ||
          object(native.sessionCapabilities).resume != null),
      history: native.loadSession === true,
      delete:
        object(native.sessionCapabilities).delete != null,
      compact: transport !== undefined,
      compactionTransport: transport,
    };
  }
  /** Native commands are an extension surface, not Host-defined model prompts. */
  async sessionCommands(id: string) {
    const binding = await this.bindings.get(id);
    if (!binding || !this.client || !this.commands.get(this.client)?.has(binding.threadId)) throw new Error("native_commands_unavailable");
    return this.getSessionCommands(this.client, binding.threadId);
  }
  getSessionCommands(
    client: StdioJsonRpcClient,
    sessionId: string,
  ): readonly JsonObject[] {
    return this.commands.get(client)?.get(sessionId) ?? [];
  }
  private isOpenCodeV2(client: StdioJsonRpcClient): boolean {
    if (this.options.compaction !== "opencode") return false;
    const info = object(this.getInitialization(client).agentInfo);
    return (
      typeof info.version === "string" &&
      Number(/^v?(\d+)\./.exec(info.version)?.[1]) >= 2
    );
  }
  private async preserveDirectories(
    client: StdioJsonRpcClient,
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<JsonObject> {
    // V2 load/fork replaces grants. Reading history must not silently revoke them.
    if (!this.isOpenCodeV2(client)) return {};
    if (object(this.getCapabilities(client).sessionCapabilities).list == null)
      throw new Error("native_session_directory_lookup_unsupported");
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = object(
        await client.request(
          "session/list",
          { cwd, ...(cursor ? { cursor } : {}) },
          { signal, timeoutMs: 30_000 },
        ),
      );
      const entry = Array.isArray(page.sessions)
        ? page.sessions.map(object).find((item) => item.sessionId === sessionId)
        : undefined;
      if (entry)
        return {
          additionalDirectories: Array.isArray(entry.additionalDirectories)
            ? entry.additionalDirectories
            : [],
        };
      cursor =
        typeof page.nextCursor === "string" && page.nextCursor
          ? page.nextCursor
          : undefined;
      if (cursor && seen.has(cursor))
        throw new Error("native_session_cursor_repeated");
      if (cursor) seen.add(cursor);
    } while (cursor);
    throw new Error("native_session_not_found");
  }
  async unloadSession(sessionId: string): Promise<void> {
    const clients = [...this.retired, ...(this.client ? [this.client] : [])];
    if (!clients.length) return;
    const binding = await this.bindings.get(sessionId);
    if (!binding) return;
    for (const client of clients) {
      const opened = this.openedSessions.get(client);
      if (opened?.get(binding.threadId) !== sessionId) continue;
      if (client === this.client && object(this.getCapabilities(client).sessionCapabilities).close) {
        await client.request("session/close", { sessionId: binding.threadId }, { timeoutMs: 10_000 });
        opened.delete(binding.threadId);
      } else {
        // No session/close: let unrelated turns finish, then wait for physical exit before resuming.
        this.retire(client);
        await new Promise<void>(resolve => client.addExitHandler(resolve));
      }
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.active.values()) controller.abort();
    for (const client of new Set([
      this.client,
      ...this.leases.keys(),
      ...this.retired,
    ]))
      client?.close();
    if (!this.options.toolBridgeProvider) this.bridge.close();
  }
  private retire(client: StdioJsonRpcClient) {
    if (this.client === client) {
      this.client = undefined;
      this.ready = undefined;
    }
    this.retired.add(client);
    if (!this.leases.get(client)) {
      this.retired.delete(client);
      client.close();
    }
  }
  private release(client: StdioJsonRpcClient) {
    const count = (this.leases.get(client) ?? 1) - 1;
    if (count) this.leases.set(client, count);
    else {
      this.leases.delete(client);
      if (this.retired.delete(client)) client.close();
    }
  }

  async *run(request: AcpRunRequest): AsyncIterable<AcpEvent> {
    const queue = new AsyncEventQueue<AcpEvent>();
    const controller = new AbortController();
    const abort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) abort();
    const task = this.execute(request, controller, queue).finally(() =>
      queue.close(),
    );
    try {
      const plans = acpPlans();
      for await (const event of queue) {
        if (event.type === "native.response") { yield event; continue; }
        for (const projected of projectProgress(event)) {
          yield projected;
          yield* plans(projected);
        }
      }
    } finally {
      controller.abort();
      request.signal?.removeEventListener("abort", abort);
      await task;
    }
  }

  private async execute(
    request: AcpRunRequest,
    controller: AbortController,
    queue: AsyncEventQueue<AcpEvent>,
  ) {
    const runId = request.runId ?? randomUUID();
    const context: InteractionContext = {
      sessionId: request.sessionId,
      runId,
      threadId: "",
      turnId: "",
      signal: controller.signal,
    };
    const { signal } = context;
    queue.push({ type: "turn.started", runId });
    let outcome: TurnOutcome = {
      status: "failed",
      error: "native_terminal_missing",
      outcomeUnknown: true,
    };
    let text = "", boundary = 0;
    // Scoped to this run. A background command can finish several messages later.
    const tools = new Map<string, "running" | "finished">();
    let messageId: string | undefined, nativePhase: "final_answer" | undefined;
    let pendingStart = false, protectedAnswer = false, commentId: string | undefined;
    let recovering = false, recoveryTool = false, nonTextMessage = false;
    let deactivateTools: (() => void) | undefined;
    let registered = false;
    let sent = false;
    let client: StdioJsonRpcClient | undefined;
    const cleanup: Array<() => void> = [];
    try {
      this.sessionManager?.assertIdle(request.sessionId);
      if (this.active.has(request.sessionId)) throw new Error("session_busy");
      if (this.draining.get(request.sessionId)?.()) throw new Error("agy_http_tools_draining");
      this.draining.delete(request.sessionId);
      this.active.set(request.sessionId, controller);
      registered = true;
      signal.throwIfAborted();
      if (request.mode === "compact" && !this.options.compaction)
        throw new Error("compaction_unsupported");
      if (
        request.mode === "compact" &&
        (typeof request.input !== "string" || (this.options.compaction !== "kimi" && request.input.trim()))
      )
        throw new Error("compaction_reason_unsupported");
      for (;;) {
        const candidate = await this.connect();
        if (this.isOpenCodeV2(candidate)) {
          if (candidate !== this.client) continue;
          const scope = request.tools?.length ? request.sessionId : null;
          if (this.openCodeScope.has(candidate) && this.openCodeScope.get(candidate) !== scope) {
            // An overlapping run keeps its lease until completion. Never replace
            // its agent_host tools with another session's callbacks.
            this.retire(candidate);
            continue;
          }
          this.openCodeScope.set(candidate, scope);
        }
        client = candidate;
        this.leases.set(client, (this.leases.get(client) ?? 0) + 1);
        break;
      }
      cleanup.push(client.onDiagnostic((_category, params) => {
        if (this.active.size !== 1) return;
        queue.push({ type: "native.notification", runId, threadId: context.threadId ?? "", turnId: "",
          notification: { method: "host/diagnostic", params } });
      }));
      signal.throwIfAborted();
      const fingerprint = storageIdentity(request.cwd, this.options);
      const bindingStore = request.bindings ?? this.bindings;
      const binding = await bindingStore.get(request.sessionId);
      const agy = object(this.getInitialization(client).agentInfo).name === "Antigravity ACP Server";
      const agyControl = request.mode === "compact" && this.options.compaction === "agy";
      if (agyControl && !agy) throw new Error("compaction_unsupported");
      // An empty Antigravity session would send /compact to the model as a normal prompt.
      const firstText = typeof request.input === "string" ? request.input : request.input[0]?.text;
      const agyCommand = agyControl ? "/compact"
        : agy && typeof firstText === "string" && /^\/compact(?:\s|$)/.test(firstText) ? firstText : undefined;
      if ((request.mode === "compact" || agyCommand) && !binding)
        throw new Error("session_not_found");
      if (binding?.agyRuntimeId && binding.agyRuntimeId !== this.options.agyLaunch?.runtimeId)
        throw new Error("session_storage_changed");
      if (binding && binding.fingerprint !== fingerprint)
        throw new Error("session_storage_changed");
      const mcpServers = [...(request.mcpServers ?? [])];
      let listed: Promise<void> | undefined;
      let activate: (() => void) | undefined;
      if (request.tools?.length) {
        const bridge = productToolBridge(request.tools, context, queue);
        // These clients attach the supplied MCP transport on resume. Hermes
        // instead persists the original spec and requires it across forks.
        const branchTransport = this.isOpenCodeV2(client) ||
          object(this.getInitialization(client).agentInfo).name === "Antigravity ACP Server";
        const http = this.http.get(client);
        const toolBinding = await (http ?? this.bridge).prepare({
          scope: JSON.stringify({
            sessionId: branchTransport ? request.sessionId : binding?.configurationSessionId ?? request.sessionId,
            fingerprint,
          }),
          bridge,
        });
        mcpServers.push(toolBinding.mcpServer);
        deactivateTools = () => toolBinding.deactivate(bridge);
        cleanup.push(() => deactivateTools?.());
        if (http) {
          activate = () => toolBinding.activate(bridge);
          cleanup.push(() => {
            if (bridge.draining?.()) this.draining.set(request.sessionId, bridge.draining);
          });
        }
        else toolBinding.activate(bridge);
        if (http || this.isOpenCodeV2(client)) listed = toolBinding.toolsListed;
      }
      const catalogHash = createHash("sha256").update(JSON.stringify(mcpServers) +
        JSON.stringify(request.tools?.map(({ execute, ...spec }) => spec))).digest("hex");
      const opened = this.openedSessions.get(client)!;
      const instructionsHash = createHash("sha256").update(request.instructions ?? "").digest("hex");
      const dutyChanged = binding?.instructionsHash !== instructionsHash;
      const antigravity = object(object(this.getCapabilities(client)._meta).antigravity);
      const usesSystemPrompt = object(antigravity.systemPrompt).append === true;
      const systemMeta = usesSystemPrompt
        ? { _meta: { antigravity: { systemPrompt: { append: request.instructions ?? "" } } } } : {};
      let threadId = binding?.threadId;
      if (
        request.additionalDirectories?.length &&
        object(this.getCapabilities(client).sessionCapabilities)
          .additionalDirectories == null
      )
        throw new Error("native_additional_directories_unsupported");
      if (threadId && (!opened.has(threadId) || binding?.catalogHash !== catalogHash || (usesSystemPrompt && dutyChanged))) {
        if (this.options.resumeSessions === false)
          throw new Error("native_resume_disabled");
        const canResume =
          object(this.getCapabilities(client).sessionCapabilities).resume !=
          null;
        if (!canResume && this.getCapabilities(client).loadSession !== true)
          throw new Error("native_resume_unsupported");
        const loaded = object(
          await client.request(
            canResume ? "session/resume" : "session/load",
            {
              sessionId: threadId,
              cwd: request.cwd,
              mcpServers,
              ...systemMeta,
              ...(request.additionalDirectories
                ? { additionalDirectories: request.additionalDirectories }
                : {}),
            },
            {
              signal,
              timeoutMs: this.options.controlRequestTimeoutMs ?? 30_000,
            },
          ),
        );
        if (loaded.sessionId !== undefined && loaded.sessionId !== threadId)
          throw new Error("native_resume_session_mismatch");
        this.rememberModels(client, threadId, loaded);
      } else if (!threadId) {
        const created = object(
          await client.request(
            "session/new",
            {
              cwd: request.cwd,
              mcpServers,
              ...systemMeta,
              ...(request.additionalDirectories
                ? { additionalDirectories: request.additionalDirectories }
                : {}),
              ...(request.model && object(this.getInitialization(client).agentInfo).name !== "hermes-agent" ? { model: request.model } : {}),
            },
            {
              signal,
              timeoutMs: this.options.controlRequestTimeoutMs ?? 30_000,
            },
          ),
        );
        if (typeof created.sessionId !== "string" || !created.sessionId)
          throw new Error("acp_session_id_missing");
        threadId = created.sessionId;
        this.rememberModels(client, threadId, created);
      }
      const awaitCatalogue = !opened.has(threadId);
      context.threadId = threadId;
      opened.set(threadId, request.sessionId);
      const currentBinding = { ...binding, threadId, fingerprint, catalogHash,
        ...(this.options.agyLaunch?.runtimeId && { agyRuntimeId: this.options.agyLaunch.runtimeId }) };
      await bindingStore.set(request.sessionId, currentBinding);
      if (listed && awaitCatalogue) {
        const ready = AbortSignal.any([signal, AbortSignal.timeout(this.options.controlRequestTimeoutMs ?? 15_000)]);
        try { await abortable(listed, ready); }
        catch (error) {
          opened.delete(threadId);
          signal.throwIfAborted();
          throw new Error(this.http.has(client) ? "agy_mcp_catalog_unavailable" : "opencode_mcp_catalog_unavailable", { cause: error });
        }
      }
      await this.setModel(client, threadId, request.model, signal);
      const config = { ...request.config };
      if (request.effort) {
        const selector = this.configuration
          .get(client)
          ?.get(threadId)
          ?.find((item) => item.category === "thought_level");
        if (typeof selector?.id !== "string")
          throw new Error("native_effort_unsupported");
        config[selector.id] = request.effort;
      }
      for (const [configId, value] of Object.entries(config)) {
        const options = this.getSessionConfiguration(client, threadId);
        if (object(this.getInitialization(client).agentInfo).name === "hermes-agent"
          && configId !== "mode" && !options.some(option => option.id === configId))
          throw new Error(`native_config_option_unavailable:${configId}`);
        const currentOption = options.find((item) => item.id === configId);
        if (currentOption && currentOption.currentValue === value) continue;
        const nativeMode = configId === "mode" && this.modes.get(client)?.has(threadId)
          && !options.some(item => item.id === configId);
        if (nativeMode && this.modes.get(client)?.get(threadId)?.currentModeId === value) continue;
        const result = await client.request(
          nativeMode ? "session/set_mode" : "session/set_config_option",
          nativeMode ? { sessionId: threadId, modeId: value } : { sessionId: threadId, configId, value },
          { signal, timeoutMs: this.options.controlRequestTimeoutMs ?? 15_000 },
        );
        if (nativeMode) this.rememberMode(client, threadId, value);
        else if (currentOption && this.getSessionConfiguration(client, threadId) === options)
          this.configuration.get(client)?.set(threadId, options.map(item => item === currentOption ? { ...item, currentValue: value } : item));
        this.rememberModels(client, threadId, object(result));
      }
      queue.push({
        type: "session.bound",
        runId,
        threadId,
        resumed: !!binding,
        configuration: [...this.getSessionConfiguration(client, threadId)],
        commands: [...this.getSessionCommands(client, threadId)],
      });
      const children = new Set<string>();
      let warning: { messageId: string; text: string } | undefined;
      const commentary = () => {
        if (!text.slice(boundary).trim()) return;
        boundary = text.length;
        queue.push({ type: "message.phase", runId, threadId, phase: "commentary",
          source: "inferred", ...(messageId ? { itemId: messageId } : {}) });
      };
      const emitText = (value: string, update: JsonObject = {}) => {
        if (agy && value) {
          const id = typeof update.messageId === "string" ? update.messageId : undefined;
          const phase = update.phase ?? object(update._meta).phase;
          // Like Codex, keep provider-labelled commentary in native progress only.
          // It never joins the answer stream, even after an explicit final message.
          if (phase === "commentary" || (id && id === commentId && phase !== "final_answer")) {
            if (!id || id !== commentId) queue.push({ type: "message.phase", runId, threadId,
              phase: "commentary", source: "native", ...(id ? { itemId: id } : {}) });
            commentId = id;
            return;
          }
          commentId = undefined;
          const next = !id || id !== messageId;
          // Wait for the next message when the provider identifies chunks. A tool
          // notification interleaved in one message cannot split that message.
          if (next && pendingStart && !protectedAnswer && !value.trim()) {
            // Do not reset the stream on a trailing newline if no new answer follows.
            text += value;
            queue.push({ type: "assistant.delta", runId, text: value });
            return;
          }
          if (next && pendingStart && !protectedAnswer) commentary();
          if (next && id && messageId && text.length > boundary && !text.endsWith("\n") && !value.startsWith("\n"))
            value = "\n\n" + value;
          if (next) nativePhase = undefined;
          if (phase === "final_answer") { nativePhase = phase; protectedAnswer = true; }
          pendingStart = false;
          messageId = id;
        }
        text += value;
        queue.push({ type: "assistant.delta", runId, text: value });
      };
      // Replayed updates from session/load are deliberately excluded from the new turn.
      cleanup.push(
        client.addNotificationHandler((notification) => {
          const params = object(notification.params);
          const childUpdate =
            notification.method === "opencode/session/child_update" &&
            params.rootSessionId === threadId;
          if (params.sessionId !== threadId && !childUpdate) return;
          const update = object(params.update);
          if (childUpdate && typeof params.childSessionId === "string") children.add(params.childSessionId);
          queue.push({
            type: "native.notification",
            runId,
            notification,
            threadId,
            turnId: "",
          });
          if (!childUpdate && !object(update._meta)["opencode/child-session"] &&
              (update.sessionUpdate === "tool_call" || (agy && update.sessionUpdate === "tool_call_update"))) {
            const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
            const known = agy && id && tools.get(id);
            const finished = update.status === "completed" || update.status === "failed" || update.status === "cancelled";
            if (agy && id && known !== "finished") tools.set(id, finished ? "finished" : "running");
            const start = update.sessionUpdate === "tool_call" || update.status === "pending" ||
              update.status === "in_progress" || (update.status == null && update.rawInput != null);
            if (!known && start) {
              if (recovering && !recoveryTool) { recoveryTool = true; cancel(); }
              if (agy) pendingStart = true;
              else commentary();
            } else if (agy && known === "running" && finished && !pendingStart && text.slice(boundary).trim()) {
              // Preserve an answer already in flight across a background wake and follow-up tools.
              protectedAnswer = true;
            }
          }
          // Child output remains native and attributed; it is never the root answer.
          if (
            !childUpdate &&
            !object(update._meta)["opencode/child-session"] &&
            update.sessionUpdate === "agent_message_chunk"
          ) {
            const content = object(update.content);
            if (content.type === "text" && typeof content.text === "string") {
              // Defer only a potential terminal diagnostic. Native notifications stay intact.
              if (warning) { emitText(warning.text); warning = undefined; }
              if (agy && typeof update.messageId === "string" &&
                  /^\n⚠\uFE0F? agent executor error: /.test(content.text))
                warning = { messageId: update.messageId, text: content.text };
              else emitText(content.text, update);
            } else nonTextMessage = true;
          }
        }),
      );
      cleanup.push(
        client.addRequestHandler(async (rpc) => {
          const params = object(rpc.params);
          if (params.sessionId !== threadId && !(typeof params.sessionId === "string" && children.has(params.sessionId))) return undefined;
          const fallback =
            rpc.method === "elicitation/create"
              ? { action: "cancel" }
              : [
                    "session/request_permission",
                    "session/requestPermission",
                  ].includes(rpc.method)
                ? { outcome: { outcome: "cancelled" } }
                : undefined;
          if (signal.aborted) return fallback;
          if (recovering) return fallback;
          return (
            (await abortable(
              routeInteraction(request, rpc, { ...context, threadId: params.sessionId as string }),
              signal,
            ).catch(() => undefined)) ?? fallback
          );
        }),
      );
      const imageSupported =
        object(this.getCapabilities(client).promptCapabilities).image === true;
      await request.beforeTurn?.(client, {
        ...context,
        resumed: !!binding,
        imageSupported,
      });
      signal.throwIfAborted();
      if (request.mode === "compact" && !agyControl) {
        sent = true;
        const compactSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(this.options.requestTimeoutMs ?? 120_000),
        ]);
        const result =
          this.options.compaction === "kimi"
            ? await compactKimi({
                reason: typeof request.input === "string" ? request.input.trim() : undefined,
                client,
                sessionId: threadId,
                signal: compactSignal,
                timeoutMs: this.options.requestTimeoutMs,
              })
            : await compactOpenCodeAcp({
                client,
                sessionId: threadId,
                signal: compactSignal,
                timeoutMs: this.options.requestTimeoutMs,
              });
        if (result.ok && result.compacted) {
          const { instructionsHash: _, ...compactedBinding } = currentBinding;
          await bindingStore.set(request.sessionId, compactedBinding);
        }
        outcome =
          result.ok && result.compacted
            ? // The summary replaces the conversation: the next turn states the instructions again.
              { status: "completed" }
            : {
                status: "failed",
                error: result.error ?? "compaction_not_confirmed",
                // Dispatch occurred; a missing receipt cannot establish that native work stopped.
                outcomeUnknown: result.outcomeUnknown ?? true,
              };
        if (outcome.outcomeUnknown) this.retire(client);
        return;
      }
      const promptController = new AbortController();
      let grace: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        client!.notify("session/cancel", { sessionId: threadId });
        grace ??= setTimeout(
          () => promptController.abort(),
          this.options.cancellationGraceMs ?? 15_000,
        );
      };
      signal.addEventListener("abort", cancel, { once: true });
      cleanup.push(() => {
        signal.removeEventListener("abort", cancel);
        if (grace) clearTimeout(grace);
      });
      const duty = dutyChanged && !usesSystemPrompt
        ? request.instructions || (binding?.instructionsHash ? "The previous role instructions have been withdrawn." : undefined)
        : undefined;
      const prefix = [duty, request.context].filter(Boolean).join("\n\n");
      const value = agyControl ? "/compact" : request.input;
      const input = typeof value === "string" ? [{ type: "text", text: value }] : value;
      if (input.some((block) => block.type === "image") && !imageSupported)
        throw new Error("native_image_input_unsupported");
      const promptCapabilities = object(
        this.getCapabilities(client).promptCapabilities,
      );
      if (
        input.some((block) => block.type === "audio") &&
        promptCapabilities.audio !== true
      )
        throw new Error("native_audio_input_unsupported");
      if (
        input.some((block) => block.type === "resource") &&
        promptCapabilities.embeddedContext !== true
      )
        throw new Error("native_embedded_context_unsupported");
      if (
        this.options.compaction === "kimi" &&
        input.some(
          (block) =>
            block.type === "resource" &&
            typeof object(block.resource).blob === "string",
        )
      )
        throw new Error("native_blob_resource_unsupported");
      const first = input[0];
      const slash = first?.type === "text" && typeof first.text === "string" && /^\/[\w-]+(?:\s|$)/.test(first.text);
      const prompt: JsonObject[] = [
        ...(prefix && (!slash || this.isOpenCodeV2(client))
          ? [
              {
                type: "text",
                text: prefix,
                ...(this.isOpenCodeV2(client)
                  ? { annotations: { audience: ["assistant"] } }
                  : {}),
              },
            ]
          : []),
        ...input,
      ];
      if (prefix && !slash && first?.type === "text" && typeof first.text === "string"
          && object(this.getInitialization(client).agentInfo).name === "deepseek-harness-acp") {
        prompt.splice(0, 2, { ...first, text: prefix + "\n\n" + first.text });
      }
      const extensionSteer = object(object(this.getCapabilities(client)._meta).steering).supported === true;
      const verify = agyCommand ? await watchAgyCompaction(this.options, threadId, agyCommand) : undefined;
      if (agyControl && !verify) throw new Error("agy_compaction_transcript_unavailable");
      if (!agyCommand && extensionSteer) {
        const transport = client;
        const sessionId = threadId;
        this.steering.set(request.sessionId, async text => {
          signal.throwIfAborted();
          const response = await transport.request("_session/steering",
            { sessionId, prompt: [{ type: "text", text }] }, { signal, timeoutMs: this.options.controlRequestTimeoutMs ?? 30_000 });
          if (object(response).outcome !== "injected") throw new Error("steer_not_applied");
          return response;
        });
        cleanup.push(() => this.steering.delete(request.sessionId));
      }
      const sendPrompt = (blocks: JsonObject[]) => client!.request(
        "session/prompt",
        {
          sessionId: threadId,
          prompt: blocks,
        },
        {
          signal: promptController.signal,
          timeoutMs: this.options.requestTimeoutMs ?? (agyCommand ? 120_000 : undefined),
        },
      );
      const hermes = object(this.getInitialization(client).agentInfo).name === "hermes-agent";
      const recordResponse = (response: JsonValue | undefined) => {
        queue.push({ type: "native.response", runId, response });
        const usage = object(object(response).usage);
        if (!Object.keys(usage).length) return;
        const counts: Record<string, number> = {};
        for (const [name, value] of Object.entries({
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cachedInputTokens: usage.cachedInputTokens ?? usage.cachedReadTokens,
          reasoningTokens: usage.reasoningTokens ?? usage.thoughtTokens,
        })) {
          if (typeof value === "number" && Number.isFinite(value)) counts[name] = value;
        }
        queue.push({
          type: "usage",
          runId,
          // Hermes returns the session's cumulative counters on every prompt.
          scope: hermes ? "session" : recovering ? "response" : "turn",
          native: usage,
          threadId, ...usageEvidence(usage, object(response)),
          semantics: hermes ? "cumulative" : recovering ? "incremental" : "aggregate",
          ...counts,
        });
      };
      signal.throwIfAborted();
      activate?.();
      sent = true;
      let response = await sendPrompt(prompt);
      // Antigravity sometimes acknowledges a turn with only a newline. Never replay the
      // original request, commands or attachments. Ask for prose once in the same session.
      const expectsText = agy && !agyCommand && !slash && !nonTextMessage;
      recovering = expectsText && !warning && !text.trim() && !signal.aborted &&
        object(response).stopReason === "end_turn";
      recordResponse(response);
      // The prompt reached the native session: from here the instructions are part of its conversation.
      if (dutyChanged && (usesSystemPrompt || !slash || this.isOpenCodeV2(client)) && object(response).stopReason === "end_turn")
        await bindingStore.set(request.sessionId, { ...currentBinding, instructionsHash });
      if (recovering && !signal.aborted) {
        deactivateTools?.();
        deactivateTools = undefined;
        text = "";
        boundary = 0;
        tools.clear();
        messageId = commentId = nativePhase = undefined;
        pendingStart = protectedAnswer = false;
        response = await sendPrompt([{
          type: "text",
          text: "The previous reply was blank. Give only the missing final answer in the user's language using the results already available. Do not call tools, repeat actions or execute commands. If information is missing, say what is missing.",
        }]);
        recordResponse(response);
      }
      const stopReason = object(response).stopReason;
      const executorFailed = warning && await agyExecutorFailed(
        this.options, threadId, warning.messageId, Object.keys(object(object(response).usage)).length > 0,
      );
      if (warning && !executorFailed) emitText(warning.text);
      if (recoveryTool && !signal.aborted) outcome = { status: "failed", error: "agy_empty_response" };
      else if (stopReason === "cancelled" || (expectsText && signal.aborted)) outcome = { status: "cancelled" };
      else if (stopReason === "refusal") outcome = { status: "failed", error: "model_refusal" };
      else if (executorFailed)
        outcome = { status: "failed", error: agyCommand ? "agy_compaction_failed" : "agy_executor_error" };
      else if (agyCommand) {
        const confirmed = stopReason === "end_turn" && await verify?.(signal);
        outcome = confirmed ? { status: "completed" }
          : { status: "failed", error: "agy_compaction_not_confirmed", outcomeUnknown: true };
      } else if (
        ["end_turn", "max_tokens", "max_turn_requests"].includes(
          String(stopReason),
        )
      )
        outcome = expectsText && !text.trim()
          ? { status: "failed", error: "agy_empty_response" }
          : { status: "completed" };
      else
        outcome = {
          status: "failed",
          error: "acp_stop_reason_missing",
          outcomeUnknown: true,
        };
      if (agyCommand) {
        const { status, ...details } = outcome;
        const confirmed = status === "completed";
        queue.push({
          type: "control.result", runId, control: "compact",
          result: { ok: confirmed, compacted: confirmed, ...details,
            ...(status === "cancelled" && { cancelled: true }) },
        });
      }
    } catch (error) {
      const remoteReply = error instanceof JsonRpcRequestFailure && error.kind === "remote" && error.method === "session/prompt";
      const cancelled = signal.aborted && (!sent || (remoteReply && error.code === -32800));
      if (client && !remoteReply && (sent || error instanceof JsonRpcRequestFailure && error.kind !== "remote"))
        this.retire(client);
      const auth = error instanceof JsonRpcRequestFailure && error.kind === "remote" && error.code === -32000
        && (this.options.compaction === "kimi" || this.options.compaction === "opencode");
      outcome = auth ? { status: "failed", error: "native_login_required:" + this.options.compaction } :
        cancelled
          ? { status: "cancelled" }
          : {
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
              ...(sent ? { outcomeUnknown: true } : {}),
            };
    } finally {
      for (const remove of cleanup.reverse()) remove();
      controller.abort();
      if (sent && outcome.outcomeUnknown && client && this.http.has(client)) {
        const generation = client;
        this.retire(generation);
        const pending = this.draining.get(request.sessionId);
        this.draining.set(request.sessionId, () => !generation.isClosed() || !!pending?.());
      }
      if (registered) this.active.delete(request.sessionId);
      if (client) this.release(client);
      const final = text.slice(boundary);
      if (final.trim()) queue.push({ type: "message.phase", runId, threadId: context.threadId,
        phase: nativePhase ?? "final_answer", source: nativePhase ? "native" : "inferred", ...(messageId ? { itemId: messageId } : {}) });
      queue.push({ type: "model.response", runId, text: final.trim() ? final : text });
      queue.push({ type: "turn.finished", runId, outcome });
    }
  }

  getSessionConfiguration(
    client: StdioJsonRpcClient,
    sessionId: string,
  ): readonly JsonObject[] {
    return this.configuration.get(client)?.get(sessionId) ?? [];
  }
  private rememberMode(client: StdioJsonRpcClient, sessionId: string, value: unknown) {
    const sessions = this.modes.get(client), modes = sessions?.get(sessionId);
    if (sessions && modes) sessions.set(sessionId, { ...modes, currentModeId: typeof value === "string" ? value : null });
  }
  private rememberModels(
    client: StdioJsonRpcClient,
    sessionId: string,
    setup: JsonObject,
  ) {
    if (setup.modes && typeof setup.modes === "object") {
      const modes = this.modes.get(client) ?? new Map<string, JsonObject>();
      modes.set(sessionId, object(setup.modes));
      this.modes.set(client, modes);
    }
    if (Array.isArray(setup.configOptions)) {
      const sessions = this.configuration.get(client) ?? new Map();
      sessions.set(sessionId, setup.configOptions.map(object));
      this.configuration.set(client, sessions);
    }
    const models = object(setup.models);
    if (
      !Array.isArray(setup.configOptions) &&
      !Array.isArray(models.availableModels)
    )
      return;
    const selector = (
      Array.isArray(setup.configOptions) ? setup.configOptions.map(object) : []
    ).find(
      (option) =>
        option.type === "select" &&
        (option.category === "model" || option.id === "model"),
    );
    const choices = (option: JsonObject | undefined) => Array.isArray(option?.options)
      ? option.options.flatMap((value) => {
          const choice = object(value);
          return Array.isArray(choice.options) ? choice.options : [choice];
        })
      : [];
    const values = choices(selector);
    if (selector && typeof selector.currentValue === "string" && Array.isArray(setup.configOptions)) {
      const levels = setup.configOptions.map(object).find(
        (option) => option.type === "select" && option.category === "thought_level",
      );
      const known = this.efforts.get(client) ?? new Map<string, string[] | null>();
      // An empty value is a harness's "provider default" row, not a level a caller can name.
      known.set(selector.currentValue, choices(levels).flatMap((value) => {
        const level = object(value).value;
        return typeof level === "string" && level ? [level] : [];
      }));
      this.efforts.set(client, known);
      const tier = setup.configOptions.map(object).find(option => option.type === "select" && option.id === "service_tier");
      const tiers = this.serviceTiers.get(client) ?? new Map<string, string[]>();
      tiers.set(selector.currentValue, choices(tier).flatMap(choice => {
        const value = object(choice).value;
        return typeof value === "string" && value ? [value] : [];
      }));
      this.serviceTiers.set(client, tiers);
    }
    const options = (
      selector
        ? values
        : Array.isArray(models.availableModels)
          ? models.availableModels
          : []
    ).flatMap((value) => {
      const option = object(value);
      const id = option.value ?? option.modelId;
      return typeof id === "string"
        ? [{ id, name: typeof option.name === "string" ? option.name : id }]
        : [];
    });
    const sessions = this.selectors.get(client) ?? new Map();
    if (!selector && !Array.isArray(models.availableModels)) return;
    sessions.delete(sessionId);
    sessions.set(sessionId, {
      configId: typeof selector?.id === "string" ? selector.id : undefined,
      options,
    });
    this.selectors.set(client, sessions);
    this.catalogUpdated.set(client, Date.now());
  }
  private async setModel(
    client: StdioJsonRpcClient,
    sessionId: string,
    model: string | undefined,
    signal: AbortSignal,
  ) {
    if (!model) return;
    const selector = this.selectors.get(client)?.get(sessionId);
    const named =
      selector?.options.filter((option) => option.name === model) ?? [];
    const modelId =
      selector?.options.some((option) => option.id === model) ||
      named.length !== 1
        ? model
        : named[0]!.id;
    const currentConfig = selector?.configId
      ? this.getSessionConfiguration(client, sessionId).find((item) => item.id === selector.configId)
      : undefined;
    if (currentConfig && currentConfig.currentValue === modelId) return;
    const result = await client.request(
      selector?.configId ? "session/set_config_option" : "session/set_model",
      selector?.configId
        ? { sessionId, configId: selector.configId, value: modelId }
        : { sessionId, modelId },
      { signal, timeoutMs: this.options.controlRequestTimeoutMs ?? 15_000 },
    );
    this.rememberModels(client, sessionId, object(result));
  }
}
function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
