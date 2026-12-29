import { contextData } from "../turn-context.js";
import { AssistantMessages } from "../assistant-messages.js";
import { storageIdentity } from "../storage.js";
import { convertibleImage, convertImage } from "./convert-image.js";
import { diagnosticObserver } from "../diagnostic.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  listSessions as listNativeSessions,
  getSessionMessages,
  getSessionInfo,
  renameSession,
  archiveSession,
  unarchiveSession,
  forkSession as forkNativeSession,
  deleteSession as deleteNativeSession,
} from "@anthropic-ai/claude-agent-sdk";
import { SessionManager, sessionPage } from "../sessions.js";
import { claudePlans } from "../plans.js";
import { projectProgress } from "../progress.js";
import {
  routeInteraction,
  unlessUnanswered,
  UNANSWERED,
  type InteractionHandler,
} from "../interactions.js";
import { mcpToolResult } from "../image-content.js";
import { randomUUID } from "node:crypto";
import {
  query as nativeQuery,
  type Options,
  type PermissionResult,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { AsyncEventQueue } from "../async-event-queue.js";
import {
  MemoryBindingStore,
  type AgentEvent,
  type BindingStore,
  type InteractionContext,
  type ProductTool,
  type TurnOutcome,
} from "../agent.js";
import type { JsonObject, JsonValue } from "../types.js";
import { ClaudeQueryHost, type ClaudeQueryFunction } from "./query.js";
import { userMessage } from "./query.js";
import { createClaudeMcpServer } from "./schema.js";

export interface ClaudeRunRequest {
  onInteraction?: InteractionHandler;
  sessionId: string;
  runId?: string;
  cwd: string;
  instructions: string;
  turnInstructions?: string;
  context?: string;
  input: string;
  mode?: "turn" | "compact";
  /** Native message blocks, including document input. */
  content?: SDKUserMessage["message"]["content"];
  images?: Array<{ mediaType: string; data: string }>;
  tools?: ProductTool[];
  signal?: AbortSignal;
  model?: string;
  /** Native SDK options, including hooks, effort, MCP, budget and settings. */
  native?: Options;
  bindings?: BindingStore;
  onRequest?(
    request: { method: string; params: JsonObject },
    context: InteractionContext,
  ): Promise<JsonValue | undefined>;
}
/** The media type the Messages API takes this image under as an image block, when it takes it at all. */
export function claudeImage(mediaType: string) {
  const type = mediaType.split(";")[0]!.trim().toLowerCase();
  return ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(type)
    ? (type as "image/png" | "image/jpeg" | "image/gif" | "image/webp")
    : undefined;
}

export interface ClaudeAgentOptions {
  command?: string;
  env?: NodeJS.ProcessEnv;
  bindings?: BindingStore;
  query?: ClaudeQueryFunction;
  cancellationGraceMs?: number;
  native?: Options;
}

export class ClaudeAgent {
  private readonly host: ClaudeQueryHost;
  private readonly bindings: BindingStore;
  private readonly active = new Map<string, AbortController>();
  private readonly inputs = new Map<
    string,
    { sessionId: string; queue: AsyncEventQueue<SDKUserMessage>; receipts: Map<string, (taken: boolean | undefined) => void> }
  >();
  async steer(sessionId: string, input: string, images: Array<{ data: string; mediaType: string }> = []) {
    const active = this.inputs.get(sessionId);
    if (!active) throw new Error("run_not_found");
    const message = userMessage(input, active.sessionId);
    if (images.length) {
      message.message.content = [
        ...(input ? [{ type: "text" as const, text: input }] : []),
        ...images.map(image => ({ type: "image" as const, source: {
          type: "base64" as const, media_type: claudeImage(image.mediaType)!, data: image.data,
        } })),
      ];
    }
    const uuid = randomUUID();
    const taken = new Promise<boolean | undefined>(resolve => active.receipts.set(uuid, resolve));
    active.queue.push({
      ...message,
      uuid,
      priority: "now",
    });
    const consumed = await taken;
    if (consumed === undefined) throw new Error("steer_outcome_unknown");
    if (!consumed) throw new Error("steer_not_applied");
  }
  // The bundled CLI accepts settings over initialize. Preserve explicit transports
  // and the SDK's compatibility defaults when owners supply an external CLI.
  private launchOptions(native: Options = {}) {
    const pathToClaudeCodeExecutable = this.options.command ?? native.pathToClaudeCodeExecutable;
    return {
      ...native,
      ...(!pathToClaudeCodeExecutable && !native.settingsDelivery
        ? { settingsDelivery: "initialize" as const } : {}),
      pathToClaudeCodeExecutable,
      env: { ...process.env, ...this.options.env, ...native.env },
    };
  }
  async discover(cwd: string): Promise<JsonObject> {
    const input = new AsyncEventQueue<SDKUserMessage>();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    const query = (this.options.query ?? nativeQuery)({
      prompt: input,
      options: {
        ...this.launchOptions(this.options.native),
        cwd,
        abortController: controller,
      },
    });
    try {
      const initialized = object(await query.initializationResult());
      return object(
        json({
          commands: initialized.commands ?? [],
          models: initialized.models ?? await query.supportedModels(),
          ...(typeof initialized.claude_code_version === "string"
            ? { claude_code_version: initialized.claude_code_version }
            : {}),
          accountConfigured: Boolean(initialized.account),
        }),
      );
    } finally {
      clearTimeout(timeout);
      input.close();
      query.close();
    }
  }
  get sessions(): SessionManager {
    const sdkOptions = (cwd?: string) => ({
      dir: cwd,
      sessionStore: this.options.native?.sessionStore,
    });
    const env = {
      ...process.env,
      ...this.options.env,
      ...this.options.native?.env,
    };
    const isolated =
      !this.options.native?.sessionStore &&
      env.CLAUDE_CONFIG_DIR !== process.env.CLAUDE_CONFIG_DIR;
    const offset = (cursor?: string) => {
      if (cursor !== undefined && !/^\d+$/.test(cursor))
        throw new Error("invalid_session_cursor");
      return cursor ? Number(cursor) : 0;
    };
    const page = async (
      action: "list" | "history",
      id: string | undefined,
      o: import("../sessions.js").SessionQuery,
    ) => {
      o.signal?.throwIfAborted();
      const from = offset(o.cursor),
        limit = o.limit ?? 100;
      const options = {
        ...sdkOptions(o.cwd),
        limit,
        offset: from,
        ...(action === "history" ? { includeSystemMessages: true } : {}),
      };
      const items = isolated
        ? await sdkSessionWorker(action, id, options, env, o.signal)
        : action === "list"
          ? await listNativeSessions(options)
          : await getSessionMessages(id!, options);
      return sessionPage(
        items,
        undefined,
        Array.isArray(items) && items.length === limit
          ? String(from + limit)
          : undefined,
      );
    };
    return (this.sessionManager ??= new SessionManager(
      this.bindings,
      (id) => this.active.has(id),
      {
        list: (o) => page("list", undefined, o),
        history: (id, o) => page("history", id, o),
        read: async (id, o) => {
          o.signal?.throwIfAborted();
          const info = isolated
            ? await sdkSessionWorker("read", id, sdkOptions(o.cwd), env, o.signal)
            : await getSessionInfo(id, sdkOptions(o.cwd));
          if (!info) throw new Error("native_session_not_found");
          return json(info);
        },
        rename: async (id, name) => {
          if (isolated) await sdkSessionWorker("rename", id, { name }, env);
          else await renameSession(id, name, sdkOptions());
        },
        archive: async (id, archived) => {
          if (this.options.native?.sessionStore)
            throw new Error("native_session_store_archive_unsupported");
          if (isolated) await sdkSessionWorker(archived ? "archive" : "unarchive", id, {}, env);
          else await (archived ? archiveSession : unarchiveSession)(id);
        },
        fork: async (id, o) => {
          const options = { ...sdkOptions(o.cwd), upToMessageId: o.entryId };
          const result = isolated
            ? await sdkSessionWorker("fork", id, options, env, o.signal)
            : await forkNativeSession(id, options);
          return String(object(result).sessionId ?? "");
        },
        delete: async (id, o) => {
          if (
            this.options.native?.sessionStore &&
            !this.options.native.sessionStore.delete
          )
            throw new Error("native_session_store_delete_unsupported");
          if (isolated)
            await sdkSessionWorker(
              "delete",
              id,
              sdkOptions(o.cwd),
              env,
              o.signal,
            );
          else await deleteNativeSession(id, sdkOptions(o.cwd));
        },
      },
    ));
  }
  private sessionManager?: SessionManager;
  constructor(private readonly options: ClaudeAgentOptions = {}) {
    this.host = new ClaudeQueryHost(options.query);
    this.bindings = options.bindings ?? new MemoryBindingStore();
  }
  async close(): Promise<void> {
    for (const controller of this.active.values()) controller.abort();
    this.host.close();
  }
  async *run(request: ClaudeRunRequest): AsyncIterable<AgentEvent> {
    const queue = new AsyncEventQueue<AgentEvent>();
    const controller = new AbortController();
    const abort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) abort();
    const producer = this.execute(request, controller, queue).finally(() =>
      queue.close(),
    );
    try {
      const plans = claudePlans();
      for await (const event of queue) for (const row of projectProgress(event)) {
        yield row;
        yield* plans(row);
      }
    } finally {
      controller.abort();
      request.signal?.removeEventListener("abort", abort);
      await producer;
    }
  }

  private async execute(
    request: ClaudeRunRequest,
    controller: AbortController,
    queue: AsyncEventQueue<AgentEvent>,
  ) {
    const runId = request.runId ?? randomUUID();
    const context: InteractionContext = {
      sessionId: request.sessionId,
      runId,
      threadId: "",
      turnId: "",
      signal: controller.signal,
    };
    const emit = (event: AgentEvent) => queue.push(event);
    emit({ type: "turn.started", runId });
    const messages = new AssistantMessages();
    const streamed = new Set<string>();
    let itemId = "claude:0";
    let registered = false;
    let started = false;
    let resultSeen = false;
    let compacted = false;
    let flushDiagnostic: (() => void) | undefined;
    let inputQueue: AsyncEventQueue<SDKUserMessage> | undefined;
    const forwarded = new Set<string>();
    const receipts = new Map<string, (taken: boolean | undefined) => void>();
    let outcome: TurnOutcome = {
      status: "failed",
      error: "native_terminal_missing",
      outcomeUnknown: true,
    };
    try {
      this.sessionManager?.assertIdle(request.sessionId);
      if (this.active.has(request.sessionId)) throw new Error("session_busy");
      this.active.set(request.sessionId, controller);
      registered = true;
      context.signal.throwIfAborted();
      const native = { ...this.options.native, ...request.native };
      const fingerprint = storageIdentity(request.cwd, this.options);
      const store = request.bindings ?? this.bindings;
      const binding = await store.get(request.sessionId);
      if (binding && binding.fingerprint !== fingerprint)
        throw new Error("session_storage_changed");
      if (request.mode === "compact" && !binding)
        throw new Error("session_not_found");
      const sessionId = binding?.threadId ?? randomUUID();
      context.threadId = sessionId;
      let callSequence = 0;
      const toolNames = new Set(request.tools?.map((tool) => tool.name) ?? []);
      const mcp = request.tools?.length
        ? createClaudeMcpServer({
            name: "agent_host",
            version: "0.1.0",
            tools: request.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: object(tool.inputSchema),
              ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
              annotations: tool.annotations,
            })),
            call: async (name, input) => {
              const tool = request.tools!.find((tool) => tool.name === name);
              if (!tool) throw new Error("tool_not_available");
              const callId = `${runId}:tool:${++callSequence}`;
              context.signal.throwIfAborted();
              if (!tool.execute) throw new Error("tool_not_available");
              emit({
                type: "tool.started",
                runId,
                callId,
                tool: tool.name,
                input: json(input),
              });
              const execution = await abortable(
                tool.execute(json(input), { ...context, callId }),
                context.signal,
              ).catch((error) => ({
                success: false,
                contentItems: [
                  { type: "inputText" as const, text: String(error) },
                ],
              }));
              const { result, response } = mcpToolResult(execution);
              emit({
                type: "tool.finished",
                runId,
                callId,
                tool: tool.name,
                result,
              });
              return response;
            },
          })
        : undefined;
      const diagnostic = diagnosticObserver((_category, params) => emit({ type: "native.notification", runId, threadId: sessionId, turnId: "",
        notification: { method: "host/diagnostic", params } }));
      flushDiagnostic = diagnostic.flush;
      const nativePermission = native.canUseTool;
      const nativeElicitation = native.onElicitation;
      const options: Options = {
        ...this.launchOptions(native),
        stderr: chunk => { diagnostic(chunk); native.stderr?.(chunk); },
        cwd: request.cwd,
        abortController: controller,
        includePartialMessages: true,
        includeHookEvents: true,
        supportedDialogKinds: native.supportedDialogKinds ?? (request.onInteraction || request.onRequest ? ["refusal_fallback_prompt"] : []),
        onUserDialog: native.onUserDialog ?? (async (dialog, options) => {
          if (dialog.dialogKind !== "refusal_fallback_prompt" || typeof dialog.payload.fallbackModel !== "string")
            return { behavior: "cancelled" };
          const signal = AbortSignal.any([context.signal, options.signal]);
          const answer = object(await abortable(routeInteraction(request, {
            method: "claude/refusal_fallback_prompt", params: object(json(dialog.payload)),
          }, { ...context, signal }), signal));
          return answer.behavior === "completed" && (answer.result === "retry_fallback" || answer.result === "edit_prompt")
            ? { behavior: "completed", result: answer.result } : { behavior: "cancelled" };
        }),
        settingSources: native.settingSources ?? ["user", "project", "local"],
        model: request.model ?? native.model,
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          append: [request.instructions, request.turnInstructions].filter(Boolean).join("\n\n"),
        },
        ...(binding
          ? { resume: sessionId, sessionId: undefined }
          : { sessionId, resume: undefined }),
        mcpServers: {
          ...native.mcpServers,
          ...(mcp ? { agent_host: mcp } : {}),
        },
        canUseTool: async (name, input, options) => {
          const signal = AbortSignal.any([context.signal, options.signal]);
          signal.throwIfAborted();
          if (
            name.startsWith("mcp__agent_host__") &&
            toolNames.has(name.slice("mcp__agent_host__".length)) &&
            options.mcpServer?.name === "agent_host" &&
            options.mcpServer.source === "sdk"
          )
            return { behavior: "allow", toolUseID: options.toolUseID };
          if (nativePermission)
            return await abortable(
              nativePermission(name, input, options),
              signal,
            );
          const { signal: _signal, ...metadata } = options;
          const answer = object(
            await unlessUnanswered(
              abortable(
                routeInteraction(
                  request,
                  {
                    method:
                      name === "AskUserQuestion"
                        ? "AskUserQuestion"
                        : "permission",
                    params: object(
                      json({
                        name,
                        input,
                        ...metadata,
                      }),
                    ),
                  },
                  { ...context, signal },
                ),
                signal,
              ),
              { behavior: "deny", message: UNANSWERED },
            ),
          );
          if (answer.behavior === "allow")
            return {
              behavior: "allow",
              toolUseID: options.toolUseID,
              updatedInput: object(answer.updatedInput ?? input),
              ...(Array.isArray(answer.updatedPermissions)
                ? { updatedPermissions: answer.updatedPermissions }
                : {}),
              ...(answer.decisionClassification !== undefined
                ? { decisionClassification: answer.decisionClassification }
                : {}),
            } as PermissionResult;
          return {
            behavior: "deny",
            toolUseID: options.toolUseID,
            message:
              typeof answer.message === "string"
                ? answer.message
                : "The product declined this operation.",
            ...(typeof answer.interrupt === "boolean"
              ? { interrupt: answer.interrupt }
              : {}),
            ...(answer.decisionClassification !== undefined
              ? { decisionClassification: answer.decisionClassification }
              : {}),
          } as PermissionResult;
        },
        onElicitation: async (elicitation, options) => {
          const signal = AbortSignal.any([context.signal, options.signal]);
          signal.throwIfAborted();
          if (nativeElicitation)
            return await abortable(
              nativeElicitation(elicitation, options),
              signal,
            );
          const answer = object(
            await unlessUnanswered(
              abortable(
                routeInteraction(
                  request,
                  {
                    method: "elicitation/create",
                    params: object(
                      json({ ...elicitation, requestId: options.requestId }),
                    ),
                  },
                  { ...context, signal },
                ),
                signal,
              ),
              { action: "cancel" },
            ),
          );
          if (answer.action !== "accept")
            return {
              action: answer.action === "cancel" ? "cancel" : "decline",
            };
          const content: Record<string, string | number | boolean | string[]> =
            {};
          for (const [key, value] of Object.entries(object(answer.content))) {
            if (
              typeof value === "string" ||
              typeof value === "number" ||
              typeof value === "boolean" ||
              (Array.isArray(value) &&
                value.every((item) => typeof item === "string"))
            )
              content[key] = value as string | number | boolean | string[];
          }
          return { action: "accept", content };
        },
      };
      // A resumed CLI can reuse its first system prompt. Attach current data to the
      // initial submission only, preserving user content, steering and native hooks.
      if (request.context && request.mode !== "compact") {
        let pending = contextData(request.context)!;
        options.hooks = {
          ...native.hooks,
          UserPromptSubmit: [
            ...(native.hooks?.UserPromptSubmit ?? []),
            { hooks: [async (input) => {
              if (!pending || input.session_id !== sessionId) return {};
              const additionalContext = pending;
              pending = "";
              return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } };
            }] },
          ],
        };
      }
      const prompt =
        request.mode === "compact"
          ? `/compact${request.input ? " " + request.input : ""}`
          : request.input;
      const images = request.mode === "compact" ? undefined : await Promise.all((request.images ?? []).map(async image =>
        convertibleImage(image.mediaType)
          ? { mediaType: "image/png", data: await convertImage(image.data, image.mediaType, context.signal) }
          : image));
      if (images?.some(image => !claudeImage(image.mediaType)))
        throw new Error("unsupported_image_media_type");
      inputQueue = new AsyncEventQueue<SDKUserMessage>();
      const initial = userMessage(prompt, sessionId);
      if (request.content && request.mode !== "compact")
        initial.message.content = Array.isArray(request.content)
          ? [{ type: "text", text: prompt }, ...request.content]
          : prompt + "\n" + request.content;
      else if (images?.length)
        initial.message.content = [
          { type: "text", text: prompt },
          ...images.map((image) => ({
            type: "image" as const,
            source: {
              type: "base64" as const,
              media_type: claudeImage(image.mediaType)!,
              data: image.data,
            },
          })),
        ];
      inputQueue.push(initial);
      context.signal.addEventListener("abort", () => inputQueue?.close(), {
        once: true,
      });
      if (request.mode !== "compact")
        this.inputs.set(request.sessionId, { sessionId, queue: inputQueue, receipts });
      started = true;
      for await (const message of this.host.stream({
        sessionId,
        // The SDK can drain the queue before Claude consumes the prompt.
        // Only a native acknowledgement of this exact UUID confirms delivery.
        prompt: (async function* (queue) {
          for await (const item of queue) {
            if (item.uuid && receipts.has(item.uuid)) forwarded.add(item.uuid);
            yield item;
          }
        })(inputQueue),
        afterMessage: async (message) => {
          if (message.type === "assistant" || message.type === "stream_event" || message.type === "result") {
            const ids = new Set([...(message.user_message_uuids ?? []), message.user_message_uuid]);
            for (const [id, settle] of receipts) {
              if (ids.has(id)) settle(true);
              else if (message.type === "result" && Array.isArray(message.user_message_uuids)) settle(false);
              else continue;
              receipts.delete(id);
              forwarded.delete(id);
            }
          }
          if (
            message.type === "result" ||
            (request.mode === "compact" && message.type === "system" &&
              message.subtype === "compact_boundary")
          ) {
            this.inputs.delete(request.sessionId);
            inputQueue?.close();
          }
        },
        options:
          request.mode === "compact"
            ? { ...options, verbatimPrompts: false }
            : options,
        cancellationGraceMs: this.options.cancellationGraceMs,
      })) {
        if (message.type === "system" && message.subtype === "init") {
          if (message.session_id !== sessionId)
            throw new Error("native_session_id_mismatch");
          await store.set(request.sessionId, {
            threadId: sessionId,
            fingerprint,
          });
          emit({
            type: "session.bound",
            runId,
            threadId: sessionId,
            resumed: !!binding,
          });
        }
        emit({
          type: "native.notification",
          runId,
          threadId: sessionId,
          turnId: "",
          notification: { method: "claude.message", params: json(message) },
        });
        if (message.type === "stream_event" && !message.parent_tool_use_id && message.event.type === "message_start")
          itemId = message.event.message.id;
        if (message.type === "assistant" && !message.parent_tool_use_id) {
          itemId = message.message.id;
          const content = message.message.content.filter(block => block.type === "text").map(block => block.text).join("");
          // SDK assistant snapshots can be partial (one per content block).
          if (content && !streamed.has(itemId)) {
            messages.append(itemId, content);
            emit({ type: "assistant.delta", runId, itemId, text: content });
          }
        }
        if (
          message.type === "stream_event" && !message.parent_tool_use_id &&
          message.event.type === "content_block_delta" &&
          message.event.delta.type === "text_delta"
        ) {
          streamed.add(itemId);
          messages.append(itemId, message.event.delta.text);
          emit({
            type: "assistant.delta",
            runId,
            itemId, text: message.event.delta.text,
          });
        }
        if (message.type === "system" && message.subtype === "compact_boundary")
          compacted = true;
        if (message.type === "result") {
          resultSeen = true;
          if (message.subtype === "success" && message.result && !messages.segments.length) messages.set(itemId, message.result);
          outcome = message.is_error
            ? {
                status: "failed",
                error:
                  message.subtype === "success"
                    ? message.result
                    : message.errors.join("\n"),
              }
            : { status: "completed" };
        }
      }
      if (request.mode === "compact")
        outcome = compacted
          ? { status: "completed" }
          : {
              status: "failed",
              error: "compaction_not_confirmed",
              outcomeUnknown: true,
            };
    } catch (error) {
      outcome =
        context.signal.aborted && !started
          ? { status: "cancelled" }
          : {
              status: context.signal.aborted ? "cancelled" : "failed",
              error: error instanceof Error ? error.message : String(error),
              ...(started && !resultSeen ? { outcomeUnknown: true } : {}),
            };
    } finally {
      flushDiagnostic?.();
      for (const [id, settle] of receipts) settle(forwarded.has(id) ? undefined : false);
      inputQueue?.close();
      if (registered) this.inputs.delete(request.sessionId);
      controller.abort();
      if (registered) this.active.delete(request.sessionId);
      emit(messages.response(runId));
      emit({ type: "turn.finished", runId, outcome });
    }
  }
}
function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value));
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

function sdkSessionWorker(
  action: string,
  id: string | undefined,
  options: unknown,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./session-worker.js", import.meta.url))],
      { env, stdio: ["pipe", "pipe", "pipe"], signal },
    );
    let output = "",
      error = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      if (output.length > 32_000_000) child.kill();
    });
    child.stderr.on("data", (chunk) => {
      error = (error + String(chunk)).slice(-4000);
    });
    child.once("error", reject);
    child.stdin.on("error", reject);
    child.once("close", (code) => {
      if (code !== 0)
        return reject(new Error(error || "native_session_helper_failed"));
      try {
        resolve(JSON.parse(output));
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.end(JSON.stringify({ action, id, options }));
  });
}
