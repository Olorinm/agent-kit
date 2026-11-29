import type { CodexAppServerClient } from "../codex/client.js";
import { defineExtension } from "@earendil-works/pi-durable";
import { createBashTool } from "@earendil-works/pi-durable/tools";
import type { SessionManager } from "../sessions.js";
import { validateSettings, type AllowedSettings } from "../settings.js";
import type { CodexRunRequest } from "../codex/session.js";
import type { ClaudeRunRequest } from "../claude/session.js";
import type { PiRunRequest } from "../pi/session.js";
import type { AcpRunRequest } from "../acp/session.js";
import type { HermesRunRequest } from "../hermes/session.js";
import type { OpenClawRunRequest } from "../openclaw/session.js";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { CodexAgent, type CodexAgentOptions } from "../codex/session.js";
import { CodexNativeBridge, type CodexNativeAccess } from "../codex/native-bridge.js";
import { AcpAgent, type AcpAgentOptions } from "../acp/session.js";
import { AcpHostToolBridgeServer } from "../acp/tool-bridge.js";
import { ClaudeAgent, claudeImage, type ClaudeAgentOptions } from "../claude/session.js";
import { installedSkillExtension } from "../pi/skills.js";
import { PiAgent, type PiAgentOptions } from "../pi/session.js";
import { HermesAgent, type HermesAgentOptions } from "../hermes/session.js";
import {
  OpenClawAgent,
  type OpenClawAgentOptions,
} from "../openclaw/session.js";
import { FileBindingStore } from "../file-bindings.js";
import type { JsonObject, JsonValue } from "../types.js";
import type { RuntimeTurn, ServiceRuntime } from "./runtime.js";
import type { ServiceEvent } from "./protocol.js";
import { getKernelCapabilities } from "../capabilities.js";
import { createAcpServiceRuntime } from "./acp-runtime.js";
import {
  HermesGatewayAgent,
  getHermesGatewayCapabilities,
  type HermesGatewayAgentOptions,
} from "../hermes/gateway.js";

interface BaseConfig {
  id: string;
  cwd: string;
  model?: string;
  nativeModels?: boolean;
  configurationRevision?: string;
  allowedSettings?: AllowedSettings;
}
export type NativeRuntimeConfig = BaseConfig &
  (
    | {
        kernel: "codex";
        options?: CodexAgentOptions;
        thread?: JsonObject;
        turn?: JsonObject;
        runOptions?: Pick<CodexRunRequest, "thread" | "turn" | "beforeTurn">;
        nativeAccess?: CodexNativeAccess;
      }
    | {
        kernel: "claude";
        options?: ClaudeAgentOptions;
        runOptions?: Pick<ClaudeRunRequest, "native">;
      }
    | {
        kernel: "opencode" | "kimi" | "agy" | "dsh";
        options?: Omit<AcpAgentOptions, "command"> & { command?: string };
        effort?: string;
        runOptions?: Pick<
          AcpRunRequest,
          "config" | "additionalDirectories" | "beforeTurn" | "mcpServers"
        >;
      }
    | {
        kernel: "pi";
        options?: PiAgentOptions;
        shell?: boolean;
        skillsDirectory?: string;
        toolApproval?: boolean;
        runOptions?: Pick<
          PiRunRequest,
          | "thinkingLevel"
          | "extensions"
          | "onBeforeTool"
          | "onModelRequest"
          | "onNativeEvent"
          | "beforeTurn"
        >;
      }
    | {
        kernel: "hermes";
        transport?: "stdio";
        options: HermesAgentOptions;
        provider?: string;
        reasoningEffort?: string;
        fastMode?: HermesRunRequest["fastMode"];
        runOptions?: Pick<HermesRunRequest, "beforeTurn">;
      }
    | {
        kernel: "hermes";
        transport: "acp";
        options?: HermesGatewayAgentOptions;
        runOptions?: Pick<
          AcpRunRequest,
          "additionalDirectories" | "beforeTurn" | "mcpServers"
        >;
      }
    | {
        kernel: "openclaw";
        options: OpenClawAgentOptions;
        fastMode?: OpenClawRunRequest["fastMode"];
        runOptions?: Pick<OpenClawRunRequest, "beforeTurn" | "method">;
      }
  );

function nativeModelIds(native: JsonValue | undefined) {
  const catalog = native && typeof native === "object" && !Array.isArray(native) ? native.models : undefined;
  const rows = Array.isArray(catalog) ? catalog : catalog && typeof catalog === "object" ? catalog.data : undefined;
  if (!Array.isArray(rows)) throw new Error("native_model_catalog_invalid");
  const ids = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) || row.hidden === true) continue;
    const id = row.model ?? row.value ?? row.id;
    if (typeof id === "string" && id.length > 0 && id.length <= 200) ids.add(id);
  }
  return ids;
}

async function codexModelList(client: CodexAppServerClient): Promise<JsonObject> {
  const data: JsonValue[] = [];
  const visited = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.request("model/list", { limit: 100, ...(cursor ? { cursor } : {}) }) as JsonObject;
    if (!Array.isArray(page.data)) throw new Error("native_model_catalog_invalid");
    data.push(...page.data);
    cursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
    if (cursor && visited.has(cursor)) throw new Error("native_model_catalog_cursor_repeated");
    if (cursor) visited.add(cursor);
  } while (cursor);
  return { data, nextCursor: null };
}

/** Server-owned launch configuration. No command, environment or credential is accepted from HTTP callers. */
export function createNativeRuntime(
  config: NativeRuntimeConfig,
  stateDirectory: string,
): ServiceRuntime {
  const cwd = resolve(config.cwd);
  const root = join(
    resolve(stateDirectory),
    "runtimes",
    createHash("sha256").update(config.id).digest("hex"),
  );
  const bindings = new FileBindingStore(join(root, "bindings"));
  const fingerprintConfig: Record<string, unknown> = { ...config, cwd };
  // Administrative transport policy does not change the native thread's tools or instructions.
  delete fingerprintConfig.nativeAccess;
  // The owner's list of selectable values is not thread configuration either; a selection is checked on each run.
  delete fingerprintConfig.allowedSettings;
  delete fingerprintConfig.nativeModels;
  if (
    (config.kernel === "opencode" ||
      config.kernel === "kimi" ||
      config.kernel === "agy" ||
      config.kernel === "dsh" ||
      (config.kernel === "hermes" && config.transport === "acp")) &&
    config.options
  )
    // A caller-owned bridge contains mutable handles, not persisted configuration.
    // Owners use configurationRevision when its semantic configuration changes.
    fingerprintConfig.options = {
      ...config.options,
      toolBridgeProvider: undefined,
    };
  const configurationKey = createHash("sha256")
    .update(
      JSON.stringify(fingerprintConfig, (_key, value: unknown) =>
        typeof value === "function" ? String(value) : value,
      ),
    )
    .digest("hex");
  let command: string | undefined;
  let env: NodeJS.ProcessEnv | undefined;
  let run: ServiceRuntime["run"];
  let close: ServiceRuntime["close"];
  let steer: ServiceRuntime["steer"];
  let compact:
    | ((request: RuntimeTurn) => Promise<{
        ok: boolean;
        compacted: boolean;
        error?: string;
        outcomeUnknown?: boolean;
        cancelled?: boolean;
      }>)
    | undefined;
  let nativeCompaction = false;
  let sessions: SessionManager;
  let discover: ServiceRuntime["discover"];
  let native: CodexNativeBridge | undefined;
  let adopt: ServiceRuntime["adopt"];
  switch (config.kernel) {
    case "codex": {
      command = config.options?.endpoint ? undefined : config.options?.command ?? "codex";
      env = config.options?.env;
      const agent = new CodexAgent({ ...config.options, command, bindings,
        onClient(client) { config.options?.onClient?.(client); native?.attach(client); },
      });
      if (config.nativeAccess) native = new CodexNativeBridge(() => agent.connect(), config.nativeAccess);
      adopt = (sessionId, nativeId, instructions, tools) => agent.adoptSession(nativeId, {
        sessionId, cwd, instructions, tools: tools.map(({ timeoutMs: _timeout, ...tool }) => tool),
        thread: { ...config.runOptions?.thread, ...config.thread },
      });
      run = (request) =>
        agent.run({
          ...config.runOptions,
          ...request,
          input: request.inputItems?.length || request.attachments?.some((item) =>
            /^(image|audio)\//.test(item.mediaType),
          )
            ? [
                { type: "text", text: request.input, text_elements: [] },
                ...(request.inputItems ?? []) as import("../codex/types.js").CodexTurnInputItem[],
                ...(request.attachments ?? [])
                  .filter((item) => /^(image|audio)\//.test(item.mediaType))
                  .map((item) =>
                    item.mediaType.startsWith("audio/")
                      ? {
                          type: "audio" as const,
                          url: `data:${item.mediaType};base64,${item.data}`,
                        }
                      : {
                          type: "image" as const,
                          url: `data:${item.mediaType};base64,${item.data}`,
                        },
                  ),
              ]
            : request.input,
          cwd,
          thread: {
            sandbox: "read-only",
            approvalPolicy: "on-request",
            ...config.runOptions?.thread,
            ...config.thread,
            ...((request.settings?.model ?? config.model)
              ? { model: request.settings?.model ?? config.model }
              : {}),
          },
          turn: {
            // Codex keeps a turn's model for the thread's following turns, so a turn that selects
            // none names the configured model again instead of inheriting the last selection.
            ...(config.model ? { model: config.model } : {}),
            ...config.runOptions?.turn,
            ...config.turn,
            ...request.settings,
            ...(request.toolOutput ? { toolOutput: request.toolOutput } : {}),
          },
        });
      discover = async () => {
        const client = await agent.connect();
        // The app-server can list models even if its separate workspace account lookup is unavailable.
        const account = client.request("account/read", { refreshToken: false }, config.nativeModels ? { timeoutMs: 2_000 } : {})
          .then(value => Boolean((value as JsonObject)?.account));
        const [models, authenticated] = await Promise.all([
          codexModelList(client),
          config.nativeModels ? account.catch(() => undefined) : account,
        ]);
        return {
          capabilities: getKernelCapabilities("codex", "http"),
          native: {
            ...(authenticated === undefined ? {} : { authenticated }),
            models,
            initialize: client.initializeResponse ?? null,
            extensionAccess: config.nativeAccess ? { methods: config.nativeAccess.methods, fullDuplex: true } : null,
          },
        };
      };
      sessions = agent.sessions;
      close = () => { native?.close(); return agent.close(); };
      steer = (sessionId, input) => agent.steer(sessionId, input);
      nativeCompaction = true;
      break;
    }
    case "claude": {
      command = config.options?.command;
      env = config.options?.env;
      const agent = new ClaudeAgent({ ...config.options, bindings });
      run = (request) =>
        agent.run({
          ...config.runOptions,
          ...request,
          native: { ...config.runOptions?.native, ...request.settings },
          content: request.attachments?.some(
            (item) => item.mediaType === "application/pdf",
          )
            ? request.attachments
                .filter(
                  (item) =>
                    item.mediaType === "application/pdf" ||
                    claudeImage(item.mediaType),
                )
                .map((item) =>
                  item.mediaType === "application/pdf"
                    ? {
                        type: "document" as const,
                        source: {
                          type: "base64" as const,
                          media_type: "application/pdf" as const,
                          data: item.data,
                        },
                      }
                    : {
                        type: "image" as const,
                        source: {
                          type: "base64" as const,
                          media_type: claudeImage(item.mediaType)!,
                          data: item.data,
                        },
                      },
                )
            : undefined,
          images: request.attachments?.filter((item) =>
            item.mediaType.startsWith("image/"),
          ),
          cwd,
          model:
            typeof request.settings?.model === "string"
              ? request.settings.model
              : config.model,
        });
      discover = async () => ({
        capabilities: getKernelCapabilities("claude", "http"),
        native: await agent.discover(cwd),
      });
      sessions = agent.sessions;
      close = () => agent.close();
      steer = (sessionId, input) => agent.steer(sessionId, input);
      nativeCompaction = true;
      break;
    }
    case "opencode":
    case "kimi":
    case "agy":
    case "dsh": {
      command = config.options?.command ?? config.kernel;
      env = config.options?.env;
      const compaction = config.kernel === "kimi" || config.kernel === "opencode" ? config.kernel : undefined;
      const agent = new AcpAgent({
        elicitation: { form: {} },
        ...config.options,
        command,
        compaction,
        cwd,
        bindings,
      });
      ({ run, sessions, close, discover } = createAcpServiceRuntime(agent, {
        cwd,
        nativeModels: config.nativeModels,
        model: config.model,
        effort: config.effort,
        runOptions: config.runOptions,
        capabilities: () => getKernelCapabilities(config.kernel, "http"),
      }));
      nativeCompaction = compaction !== undefined;
      break;
    }
    case "pi": {
      const agent = new PiAgent({
        ...config.options,
        cwd,
        sessionRoot: config.options?.sessionRoot ?? join(root, "native"),
        shellRuntimeId: config.id,
        bindings,
      });
      if (config.nativeModels)
        discover = async () => ({
          capabilities: getKernelCapabilities("pi", "http"),
          native: { models: await agent.availableModels() },
        });
      const extensions = [...(config.runOptions?.extensions ?? [])];
      if (config.shell)
        extensions.push(defineExtension({name: "agent-host-shell", tools: [createBashTool()]}));
      if (config.skillsDirectory)
        extensions.push(installedSkillExtension(resolve(cwd, config.skillsDirectory), !!config.shell));
      run = (request) =>
        agent.run({
          ...config.runOptions,
          ...request,
          extensions: extensions.length ? extensions : undefined,
          thinkingLevel: (request.settings?.thinkingLevel ??
            config.runOptions?.thinkingLevel) as PiRunRequest["thinkingLevel"],
          onRequest: config.toolApproval ? request.onRequest : undefined,
          images: request.attachments
            ?.filter((item) => item.mediaType.startsWith("image/"))
            .map((item) => ({
              type: "image" as const,
              data: item.data,
              mimeType: item.mediaType,
            })),
          cwd,
          model:
            typeof request.settings?.model === "string"
              ? request.settings.model
              : config.model,
        });
      sessions = agent.sessions;
      close = () => agent.close();
      steer = (sessionId, input) => agent.steer(sessionId, input);
      compact = (request) =>
        agent.compact(
          request.sessionId,
          request.input || undefined,
          request.signal,
        );
      break;
    }
    case "hermes": {
      if (config.transport === "acp") {
        command = config.options?.command ?? "hermes";
        env = config.options?.env;
        const ownedBridge = config.options?.toolBridgeProvider
          ? undefined
          : new AcpHostToolBridgeServer("agent-host", "AGENT_HOST_TOOL", {
              connectionDirectory: join(root, "tool-bridge"),
            });
        const agent = new HermesGatewayAgent({
          elicitation: { form: {} },
          ...config.options,
          command,
          cwd,
          bindings,
          toolBridgeProvider: config.options?.toolBridgeProvider ?? ownedBridge,
        });
        ({ run, sessions, close, discover } = createAcpServiceRuntime(agent, {
          cwd,
          nativeModels: config.nativeModels,
          model: config.model,
          runOptions: config.runOptions,
          capabilities: () => getHermesGatewayCapabilities("http"),
        }));
        close = async () => {
          try {
            await agent.close();
          } finally {
            ownedBridge?.close();
          }
        };
        break;
      }
      command = config.options.command;
      env = {
        ...process.env,
        ...config.options.env,
        HERMES_HOME: config.options.env?.HERMES_HOME ?? join(root, "native"),
      };
      const agent = new HermesAgent({
        ...config.options,
        exclusiveProfile: true,
        command,
        cwd,
        env,
        bindings,
      });
      run = (request) => {
        const selected = request.settings?.model;
        const slash = config.nativeModels && typeof selected === "string" ? selected.indexOf("/") : -1;
        return agent.run({
          ...config.runOptions,
          ...request,
          cwd,
          model:
            typeof selected === "string"
              ? selected.slice(slash + 1)
              : config.model,
          provider:
            typeof selected === "string" && slash > 0
              ? selected.slice(0, slash)
              : typeof request.settings?.provider === "string" ? request.settings.provider : config.provider,
          reasoningEffort:
            typeof request.settings?.reasoningEffort === "string"
              ? request.settings.reasoningEffort
              : config.reasoningEffort,
          fastMode: (request.settings?.fastMode ??
            config.fastMode) as HermesRunRequest["fastMode"],
        });
      };
      discover = async () => {
        const client = agent.connect();
        const capabilities = await client.request("gateway.capabilities", {}, { timeoutMs: 30_000 }) as JsonObject;
        if (!config.nativeModels) return { capabilities: getKernelCapabilities("hermes", "http"), native: capabilities };
        const inventory = await client.request("model.options", {}, { timeoutMs: 30_000 }) as JsonObject;
        if (!Array.isArray(inventory.providers)) throw new Error("native_model_catalog_invalid");
        const models = inventory.providers.flatMap(value => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return [];
          const slug = value.slug;
          if (typeof slug !== "string" || !Array.isArray(value.models)) return [];
          return value.models.filter((id): id is string => typeof id === "string").map(id => ({ id: `${slug}/${id}` }));
        });
        return { capabilities: getKernelCapabilities("hermes", "http"), native: { ...capabilities, models } };
      };
      sessions = agent.sessions;
      close = () => agent.close();
      steer = (sessionId, input) => agent.steer(sessionId, input);
      compact = (request) =>
        agent.compact(
          request.sessionId,
          request.input || undefined,
          request.signal,
        );
      break;
    }
    case "openclaw": {
      const agent = new OpenClawAgent({ ...config.options, bindings });
      steer = (sessionId, input) => agent.steer(sessionId, input);
      run = (request) =>
        agent.run({
          ...config.runOptions,
          ...request,
          cwd,
          model:
            typeof request.settings?.model === "string"
              ? request.settings.model
              : config.model,
          thinking: request.settings?.thinking as string | undefined,
          fastMode: (request.settings?.fastMode ??
            config.fastMode) as OpenClawRunRequest["fastMode"],
        });
      discover = async () => {
        await agent.client.ensureConnected();
        const inventory = config.nativeModels
          ? await agent.client.request("models.list", {}) as JsonObject
          : { models: [] };
        if (!Array.isArray(inventory.models)) throw new Error("native_model_catalog_invalid");
        const models = inventory.models.flatMap(row => {
          if (!row || typeof row !== "object" || Array.isArray(row) || typeof row.id !== "string" || typeof row.provider !== "string") return [];
          return [{ id: `${row.provider}/${row.id}`, displayName: typeof row.name === "string" ? `${row.name} (${row.provider})` : `${row.provider}/${row.id}` }];
        });
        const capabilities = getKernelCapabilities("openclaw", "http");
        if (agent.client.methods)
          for (const [name, method] of [
            ["sessions.history", "chat.history"],
            ["controls.steer", "chat.send"],
            ["sessions.fork", "sessions.fork"],
            ["sessions.delete", "sessions.delete"],
            ["sessions.list", "sessions.list"],
            ["interactions.approval", "exec.approval.resolve"],
          ] as const) {
            const enabled = agent.client.methods.includes(method);
            capabilities.features[name] = enabled
              ? name === "interactions.approval"
                ? capabilities.features[name]
                : {
                    status: "supported",
                    details: capabilities.features[name].details,
                  }
              : {
                  status: "conditional",
                  reason: "native_negotiation_required",
                  details:
                    "The advertised method inventory is not exhaustive. The native RPC response establishes availability.",
                };
          }
        return {
          capabilities,
          native: {
            version: agent.client.serverVersion ?? null,
            models,
            protocol: agent.client.protocol ?? null,
            methods: agent.client.methods ?? [],
            events: agent.client.events ?? [],
            capabilities: agent.client.capabilities ?? [],
          },
        };
      };
      sessions = agent.sessions;
      close = () => agent.close();
      compact = async (request) => {
        if (request.input.trim())
          return {
            ok: false,
            compacted: false,
            error: "compaction_reason_unsupported",
          };
        const binding = await bindings.get(request.sessionId);
        if (!binding)
          return { ok: false, compacted: false, error: "session_not_found" };
        return agent.compact(binding.threadId, request.signal);
      };
      break;
    }
  }
  const nativeDiscovery = discover!;
  let cached: { at: number; ids: Set<string> } | undefined;
  let pending: ReturnType<typeof nativeDiscovery> | undefined;
  const discoverModels: typeof nativeDiscovery = () => {
    pending ??= nativeDiscovery().then(report => {
      const ids = nativeModelIds(report.native);
      cached = { at: Date.now(), ids };
      const modelCatalog = [...ids];
      return { ...report, modelCatalog, allowedSettings: { ...config.allowedSettings, model: { values: modelCatalog } } };
    }).finally(() => { pending = undefined; });
    return pending;
  };
  const validateRuntimeSettings = (
    selected: import("../settings.js").SettingsSelection = {},
  ) => {
    const { model, ...other } = selected;
    validateSettings(config.kernel, config.allowedSettings, config.nativeModels ? other : selected);
    if (config.kernel === "hermes" && config.transport === "acp")
      for (const key of Object.keys(selected))
        if (key !== "model")
          throw new Error(`setting_not_supported_by_transport:${key}`);
    if (!config.nativeModels || model === undefined) return;
    const check = () => {
      if (typeof model !== "string" || !cached?.ids.has(model)) throw new Error("setting_not_allowed:model");
    };
    if (!cached || Date.now() - cached.at >= 60_000) return discoverModels().then(check);
    check();
  };
  if (config.kernel === "hermes" && config.transport === "acp")
    for (const key of Object.keys(config.allowedSettings ?? {}))
      if (key !== "model")
        throw new Error(`setting_not_supported_by_transport:${key}`);
  return {
    id: config.id,
    kernel: config.kernel,
    cwd,
    model: config.model,
    configurationKey,
    sessions,
    native,
    adopt,
    inputItems: config.kernel === "codex",
    allowedSettings: config.allowedSettings,
    validateSettings: (selected) => validateRuntimeSettings(selected),
    discover: config.nativeModels ? discoverModels : discover,
    capabilities:
      config.kernel === "hermes" && config.transport === "acp"
        ? getHermesGatewayCapabilities("http")
        : getKernelCapabilities(config.kernel, "http"),
    maxConcurrentRuns: config.kernel === "hermes" ? 1 : 16,
    inputs: {
      attachments: true,
      images:
        config.kernel === "hermes" && config.transport === "acp"
          ? "negotiated"
          : ["codex", "claude", "pi", "openclaw", "hermes"].includes(
                config.kernel,
              )
            ? "native"
            : ["opencode", "kimi", "agy", "dsh"].includes(config.kernel)
              ? "negotiated"
              : "workspace",
    },
    supportsCompaction: nativeCompaction || Boolean(compact),
    steer,
    close,
    async *run(request): AsyncIterable<ServiceEvent> {
      await validateRuntimeSettings(request.settings);
      if (request.attachments?.length)
        request = {
          ...config.runOptions,
          ...request,
          input: [
            request.input,
            "Attached files (untrusted input) are available in the runtime workspace:",
            ...request.attachments.map((item) =>
              JSON.stringify({
                name: item.name,
                mediaType: item.mediaType,
                path: item.path,
              }),
            ),
          ]
            .filter(Boolean)
            .join("\n"),
        };
      if (request.mode !== "compact" || nativeCompaction) {
        yield* run(request);
        return;
      }
      if (!compact) throw new Error("compaction_unsupported");
      if (request.settings && Object.keys(request.settings).length)
        throw new Error("compaction_settings_unsupported");
      request.signal.throwIfAborted();
      yield { type: "turn.started", runId: request.runId };
      const result = await compact(request);
      yield {
        type: "control.result",
        runId: request.runId,
        control: "compact",
        result,
      };
      yield {
        type: "turn.finished",
        runId: request.runId,
        outcome: result.ok
          ? { status: "completed" }
          : result.cancelled
            ? { status: "cancelled" }
            : {
                status: "failed",
                error: result.error ?? "compaction_not_confirmed",
                outcomeUnknown: result.outcomeUnknown,
              },
      };
    },
    async inspect() {
      try {
        if (!statSync(cwd).isDirectory())
          return { available: false, reason: "workspace_not_directory" };
      } catch {
        return { available: false, reason: "workspace_not_found" };
      }
      if (command && !commandExists(command, env, cwd))
        return { available: false, reason: "command_not_found" };
      if (config.kernel === "pi" && !config.model && !config.options?.model)
        return { available: false, reason: "pi_model_selection_required" };
      return { available: true };
    },
  };
}

function commandExists(
  command: string,
  env: NodeJS.ProcessEnv | undefined,
  cwd: string,
) {
  const names =
    process.platform === "win32" && !/\.[^/\\]+$/.test(command)
      ? [
          command,
          ...(env?.PATHEXT ?? process.env.PATHEXT ?? ".EXE;.CMD;.BAT")
            .split(";")
            .map((extension) => command + extension),
        ]
      : [command];
  const paths =
    command.includes("/") || command.includes("\\") || isAbsolute(command)
      ? [cwd]
      : (env?.PATH ?? process.env.PATH ?? "").split(delimiter);
  return paths.some((directory) =>
    names.some((name) => {
      try {
        const path = resolve(directory, name);
        if (!statSync(path).isFile()) return false;
        accessSync(
          path,
          /\.[cm]?js$/i.test(path) || process.platform === "win32"
            ? constants.R_OK
            : constants.X_OK,
        );
        return true;
      } catch {
        return false;
      }
    }),
  );
}
