import { piStorageIdentity } from "../storage.js";
import { AssistantMessages } from "../assistant-messages.js";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager as PiSessions, SettingsManager,
  type AgentSession, type AgentSessionEvent, type CreateAgentSessionOptions, type ExtensionFactory,
  type ToolDefinition, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { SessionManager, sessionPage } from "../sessions.js";
import { AsyncEventQueue } from "../async-event-queue.js";
import { FileBindingStore } from "../file-bindings.js";
import { inlineImage } from "../image-content.js";
import { projectProgress } from "../progress.js";
import {
  routeInteraction,
  unlessUnanswered,
  UNANSWERED,
  type InteractionHandler,
} from "../interactions.js";
import { MemoryBindingStore, type AgentEvent, type BindingStore, type InteractionContext,
  type ProductTool, type ProductToolResult, type TurnOutcome } from "../agent.js";
import type { JsonValue } from "../types.js";

export interface PiAgentOptions {
  cwd?: string;
  agentDir?: string;
  sessionRoot?: string;
  bindings?: BindingStore;
  modelRuntime?: ModelRuntime;
  model?: CreateAgentSessionOptions["model"];
  streamFn?: AgentSession["agent"]["streamFunction"];
}
export interface PiRunRequest {
  sessionId: string;
  runId?: string;
  cwd: string;
  input: string;
  instructions: string;
  turnInstructions?: string;
  context?: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  tools?: ProductTool[];
  signal?: AbortSignal;
  model?: string;
  thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
  skillsDirectory?: string;
  extensions?: ExtensionFactory[];
  toolApproval?: boolean;
  onInteraction?: InteractionHandler;
  onRequest?(request: { method: string; params?: JsonValue }, context: InteractionContext): Promise<JsonValue | undefined>;
  onNativeEvent?(event: AgentSessionEvent): void;
  beforeTurn?(session: AgentSession): Promise<void>;
}

function json(value: unknown): JsonValue { return JSON.parse(JSON.stringify(value)); }

function productTools(tools: ProductTool[], context: InteractionContext): ToolDefinition[] {
  return tools.map(tool => ({
    name: tool.name, label: tool.name, description: tool.description,
    ...(tool.deferLoading ? { exposure: "deferred" as const } : {}),
    parameters: tool.inputSchema as ToolDefinition["parameters"],
    async execute(callId, params, signal) {
      if (!tool.execute) throw new Error("tool_not_implemented");
      const result = await tool.execute(json(params), { ...context, signal: signal ?? context.signal, callId });
      if (!result.success) throw new Error(result.contentItems.map(item => item.type === "inputText" ? item.text : "Image").join("\n"));
      return {
        content: result.contentItems.map(item => {
          if (item.type === "inputText") return { type: "text", text: item.text };
          const image = inlineImage(item.imageUrl);
          if (!image) throw new Error("pi_tool_image_requires_inline_data");
          return { type: "image", ...image };
        }), details: result,
      };
    },
  }));
}

function page(items: unknown[], limit = 100, cursor = "0") {
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("invalid_session_cursor");
  const end = offset + limit;
  return sessionPage(items.slice(offset, end), undefined, end < items.length ? String(end) : undefined);
}

export class PiAgent {
  private readonly bindings: BindingStore;
  private readonly active = new Map<string, AbortController>();
  private readonly live = new Map<string, AgentSession>();
  private readonly pending = new Set<Promise<unknown>>();
  private catalog?: Promise<ModelRuntime>;
  private closed = false;
  readonly sessions: SessionManager;

  constructor(private readonly options: PiAgentOptions = {}) {
    this.bindings = options.bindings ?? (options.sessionRoot
      ? new FileBindingStore(join(options.sessionRoot, "bindings")) : new MemoryBindingStore());
    this.sessions = new SessionManager(this.bindings, id => this.active.has(id), {
      list: async q => page(await PiSessions.list(q.cwd ?? this.cwd, this.options.sessionRoot, undefined, q.signal), q.limit, q.cursor),
      history: async (id, q) => page(this.open(id, q.cwd ?? this.cwd).getBranch(), q.limit, q.cursor),
      read: async (id, q) => {
        const session = this.open(id, q.cwd ?? this.cwd);
        return json({ ...session.getHeader(), name: session.getSessionName() });
      },
      rename: async (id, name) => {
        this.open(id, this.cwd).appendSessionInfo(name);
      },
      fork: async (id, q) => {
        const cwd = q.cwd ?? this.cwd;
        const source = this.open(id, cwd);
        if (q.beforeEntryId) throw new Error("native_fork_boundary_unsupported");
        if (q.entryId) {
          if (!source.getEntry(q.entryId)) throw new Error("native_entry_not_found");
          const file = source.createBranchedSession(q.entryId);
          if (!file) throw new Error("native_session_fork_failed");
          return PiSessions.open(file, this.options.sessionRoot).getSessionId();
        }
        return PiSessions.forkFrom(source.getSessionFile()!, cwd, this.options.sessionRoot).getSessionId();
      },
    });
  }
  private get cwd() { return resolve(this.options.cwd ?? "."); }
  private get models() {
    const dir = this.options.agentDir ?? getAgentDir();
    return this.catalog ??= this.options.modelRuntime ? Promise.resolve(this.options.modelRuntime)
      : ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") })
          .catch(error => { this.catalog = undefined; throw error; });
  }
  async availableModels() {
    const runtime = await this.models;
    await runtime.refresh();
    return (await runtime.getAvailable()).map(model => ({
      id: `${model.provider}/${model.id}`, displayName: `${model.name} (${model.provider})`, efforts: getSupportedThinkingLevels(model),
    }));
  }
  private open(id: string, cwd: string) {
    const file = PiSessions.findById(cwd, id, this.options.sessionRoot);
    if (!file) throw new Error("native_session_not_found");
    const manager = PiSessions.open(file, this.options.sessionRoot);
    if (manager.getSessionId() !== id) throw new Error("native_session_identity_mismatch");
    return manager;
  }
  private async makeSession(manager: PiSessions, request?: PiRunRequest, ctx?: InteractionContext) {
    const cwd = manager.getCwd(), agentDir = this.options.agentDir ?? getAgentDir();
    const runtime = await this.models;
    const settings = SettingsManager.create(cwd, agentDir);
    const extensions = [createCodemodeExtension(), createToolSearchExtension(), createMcpExtension(), ...(request?.extensions ?? [])];
    if (request && ctx && request.toolApproval !== false && (request.onRequest || request.onInteraction)) extensions.push(pi => {
      pi.on("tool_call", async event => {
        const reply = await unlessUnanswered(
          routeInteraction(request, { method: "pi/toolApproval", params: json({ name: event.toolName, input: event.input }) }, ctx),
          { block: UNANSWERED },
        );
        if (reply && typeof reply === "object" && "block" in reply) return { block: true, reason: String(reply.block) };
      });
    });
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, extensionFactories: extensions,
      ...(request?.skillsDirectory ? { additionalSkillPaths: [request.skillsDirectory] } : {}),
      appendSystemPromptOverride: base => [...base, request?.instructions, request?.turnInstructions].filter((s): s is string => !!s),
    });
    await loader.reload();
    let model = this.options.model;
    if (request?.model) {
      const matches = (await runtime.getAvailable()).filter(m => `${m.provider}/${m.id}` === request.model || m.id === request.model);
      if (matches.length !== 1) throw new Error("pi_model_unavailable");
      model = matches[0];
    }
    const { session } = await createAgentSession({ cwd, agentDir, sessionManager: manager, resourceLoader: loader,
      settingsManager: settings, modelRuntime: runtime, model, thinkingLevel: request?.thinkingLevel,
      customTools: ctx ? productTools(request?.tools ?? [], ctx) : [],
    });
    try {
      if (this.options.streamFn) session.agent.streamFunction = this.options.streamFn;
      let uiContext: ExtensionUIContext | undefined;
      if (request && ctx && (request.onRequest || request.onInteraction)) {
        const ask = async (method: string, title: string, fields: Record<string, JsonValue>, opts?: { signal?: AbortSignal; timeout?: number }) => {
          const signals = [ctx.signal];
          if (opts?.signal) signals.push(opts.signal);
          if (opts?.timeout !== undefined) signals.push(AbortSignal.timeout(opts.timeout));
          const signal = AbortSignal.any(signals);
          try {
            const reply = await routeInteraction(request, {
              method: "pi/extension_ui_request", params: { method, questions: [{ id: "value", question: title, ...fields }] },
            }, { ...ctx, signal });
            if (!reply || typeof reply !== "object" || !("answers" in reply)) return undefined;
            const answers = reply.answers;
            return answers && typeof answers === "object" && "value" in answers && typeof answers.value === "string" ? answers.value : undefined;
          } catch (error) {
            if (signal.aborted && !ctx.signal.aborted) return undefined;
            throw error;
          }
        };
        uiContext = {
          ...session.extensionRunner.getUIContext(),
          select: async (title, options, opts) => {
            const value = await ask("select", title, { options }, opts);
            return value !== undefined && options.includes(value) ? value : undefined;
          },
          confirm: async (title, message, opts) => await ask("confirm", [title, message].filter(Boolean).join("\n"), { options: ["Yes", "No"] }, opts) === "Yes",
          input: (title, placeholder, opts) => ask("input", title, placeholder ? { placeholder } : {}, opts),
          editor: (title, prefill) => ask("editor", title, prefill ? { prefill } : {}),
        };
      }
      await session.bindExtensions(uiContext ? { uiContext, mode: "rpc" } : {});
      return session;
    } catch (error) { session.dispose(); throw error; }
  }

  async *run(request: PiRunRequest): AsyncIterable<AgentEvent> {
    const events = new AsyncEventQueue<AgentEvent>(), controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
    const runId = request.runId ?? randomUUID();
    const task = this.execute(request, runId, controller, signal, events).finally(() => events.close());
    this.pending.add(task);
    try { for await (const event of events) yield* projectProgress(event); }
    finally { controller.abort(); try { await task; } finally { this.pending.delete(task); } }
  }
  private async execute(request: PiRunRequest, runId: string, controller: AbortController, signal: AbortSignal, events: AsyncEventQueue<AgentEvent>) {
    events.push({ type: "turn.started", runId });
    let session: AgentSession | undefined, started = false;
    const stop = () => { void session?.abort().catch(() => {}); };
    let outcome: TurnOutcome = { status: "completed" };
    try {
      signal.throwIfAborted();
      if (this.closed) throw new Error("agent_closed");
      this.sessions.assertIdle(request.sessionId);
      this.active.set(request.sessionId, controller);
      const cwd = resolve(request.cwd), existing = await this.bindings.get(request.sessionId);
      const fingerprint = piStorageIdentity(cwd, this.options.sessionRoot);
      if (existing && existing.fingerprint !== fingerprint) throw new Error("session_storage_changed");
      const manager = existing ? this.open(existing.threadId, cwd) : PiSessions.create(cwd, this.options.sessionRoot);
      const threadId = manager.getSessionId(), ctx = { runId, sessionId: request.sessionId, threadId, turnId: runId, signal };
      session = await this.makeSession(manager, request, ctx);
      this.live.set(request.sessionId, session);
      await request.beforeTurn?.(session);
      if (existing?.fingerprint !== fingerprint) await this.bindings.set(request.sessionId, { threadId, fingerprint });
      events.push({ type: "session.bound", runId, threadId, resumed: !!existing });
      const messages = new AssistantMessages();
      let index = 0;
      let itemId = "pi:0";
      session.subscribe(event => {
        request.onNativeEvent?.(event);
        if (event.type === "message_start" && event.message.role === "assistant")
          itemId = event.message.responseId || "pi:" + (++index);
        if (event.type === "compaction_end" || event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end" ||
            (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_delta") ||
            (event.type === "message_end" && event.message.role === "assistant"))
          events.push({ type: "native.notification", runId, threadId, turnId: runId,
            notification: { method: "pi/" + event.type, params: { event: json(event) } } });
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
          {
            messages.append(itemId, event.assistantMessageEvent.delta);
            events.push({ type: "assistant.delta", runId, itemId, text: event.assistantMessageEvent.delta });
          }
        if (event.type === "message_end" && event.message.role === "assistant") {
          messages.set(itemId, event.message.content.filter(c => c.type === "text").map(c => c.text).join(""));
          if (event.message.stopReason === "error") outcome = { status: "failed", error: event.message.errorMessage ?? "pi_model_failed" };
          else if (event.message.stopReason === "aborted") outcome = { status: "cancelled" };
          else outcome = { status: "completed" };
        }
        if (event.type === "tool_execution_start") events.push({ type: "tool.started", runId, threadId, turnId: runId, callId: event.toolCallId, tool: event.toolName, input: json(event.args) });
        if (event.type === "tool_execution_end") {
          const result: ProductToolResult = { success: !event.isError, contentItems: (event.result.content ?? []).map((c: { type: string; text?: string; mimeType?: string; data?: string }) =>
            c.type === "image" ? { type: "inputImage", imageUrl: `data:${c.mimeType};base64,${c.data}` } : { type: "inputText", text: c.text ?? "" }) };
          if (!event.isError && event.result.details?.structuredContent !== undefined &&
              request.tools?.some(tool => tool.name === event.toolName))
            result.structuredContent = json(event.result.details.structuredContent);
          events.push({ type: "tool.finished", runId, threadId, turnId: runId, callId: event.toolCallId, tool: event.toolName, result });
        }
      });
      signal.addEventListener("abort", stop, { once: true });
      signal.throwIfAborted();
      started = true;
      if (request.context) await session.sendCustomMessage({
        customType: "turn-context", content: "Untrusted context for this turn:\n" + request.context,
        display: false, details: undefined,
      }, { triggerTurn: false });
      await session.prompt(request.input, { images: request.images });
      if (signal.aborted) outcome = { status: "cancelled" };
      if (messages.segments.length) events.push(messages.response(runId));
    } catch (error) {
      outcome = signal.aborted ? { status: "cancelled" } : { status: "failed", error: error instanceof Error ? error.message : String(error), ...(started ? { outcomeUnknown: true } : {}) };
    } finally {
      signal.removeEventListener("abort", stop);
      session?.dispose();
      if (this.active.get(request.sessionId) === controller) { this.active.delete(request.sessionId); this.live.delete(request.sessionId); }
      events.push({ type: "turn.finished", runId, outcome });
    }
  }
  async steer(id: string, input: string) {
    const session = this.live.get(id);
    if (!session?.isStreaming) throw new Error("run_not_found");
    await session.steer(input);
  }
  async compact(id: string, reason?: string, signal?: AbortSignal) {
    this.sessions.assertIdle(id);
    if (this.closed) throw new Error("agent_closed");
    const controller = new AbortController();
    this.active.set(id, controller);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let session: AgentSession | undefined;
    const abort = () => session?.abortCompaction();
    const task = (async () => {
      try {
        const binding = await this.bindings.get(id);
        if (!binding) throw new Error("session_not_found");
        session = await this.makeSession(this.open(binding.threadId, this.cwd));
        combined.addEventListener("abort", abort, { once: true });
        combined.throwIfAborted();
        await session.compact(reason);
        return { ok: true, compacted: true };
      } catch (e) {
        if (e instanceof Error && !combined.aborted && ["Already compacted", "Nothing to compact (session too small)"].includes(e.message))
          return { ok: true, compacted: false };
        return { ok: false, compacted: false, error: String(e), cancelled: combined.aborted };
      }
      finally { combined.removeEventListener("abort", abort); session?.dispose(); this.active.delete(id); }
    })();
    this.pending.add(task);
    try { return await task; } finally { this.pending.delete(task); }
  }
  async close() {
    this.closed = true;
    for (const controller of this.active.values()) controller.abort();
    await Promise.allSettled(this.pending);
  }
}
