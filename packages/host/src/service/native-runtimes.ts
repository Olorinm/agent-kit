import type { CodexAppServerClient } from "../codex/client.js";
import type { SessionManager } from "../sessions.js";
import { selectableSettings, validateSettings, type AllowedSettings } from "../settings.js";
import type { CodexRunRequest } from "../codex/session.js";
import type { ClaudeRunRequest } from "../claude/session.js";
import type { PiRunRequest } from "../pi/session.js";
import type { AcpRunRequest } from "../acp/session.js";
import type { HermesRunRequest } from "../hermes/session.js";
import type { OpenClawRunRequest } from "../openclaw/session.js";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { CodexAgent, type CodexAgentOptions } from "../codex/session.js";
import { CodexNativeBridge, type CodexNativeAccess } from "../codex/native-bridge.js";
import { AcpAgent, type AcpAgentOptions } from "../acp/session.js";
import { AcpHostToolBridgeServer } from "../acp/tool-bridge.js";
import { ClaudeAgent, claudeImage, type ClaudeAgentOptions } from "../claude/session.js";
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
import { getKernelCapabilities, type Kernel } from "../capabilities.js";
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
  /** A person's own narrowing of what the harness offers. Nothing is offered because it is listed here. */
  limits?: { model?: string[]; effort?: string[] };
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
        skillsDirectory?: string;
        toolApproval?: boolean;
        runOptions?: Pick<
          PiRunRequest,
          | "thinkingLevel"
          | "extensions"
          | "onNativeEvent"
          | "beforeTurn"
        >;
      }
    | {
        kernel: "hermes";
        transport: "stdio";
        options: HermesAgentOptions;
        provider?: string;
        reasoningEffort?: string;
        fastMode?: HermesRunRequest["fastMode"];
        runOptions?: Pick<HermesRunRequest, "beforeTurn">;
      }
    | {
        kernel: "hermes";
        transport?: "acp";
        options?: HermesGatewayAgentOptions;
        reasoningEffort?: string;
        fastMode?: HermesRunRequest["fastMode"];
        runOptions?: Pick<
          AcpRunRequest,
          "config" | "additionalDirectories" | "beforeTurn" | "mcpServers"
        >;
      }
    | {
        kernel: "openclaw";
        options: OpenClawAgentOptions;
        fastMode?: OpenClawRunRequest["fastMode"];
        runOptions?: Pick<OpenClawRunRequest, "beforeTurn" | "method">;
      }
  );

/** The setting that takes one of a model's reasoning levels, under the name its harness gives it. */
const effortSettings: Record<Kernel, string> = {
  codex: "effort", claude: "effort", pi: "thinkingLevel", opencode: "effort", kimi: "effort",
  agy: "effort", dsh: "effort", hermes: "reasoningEffort", openclaw: "thinking",
};
/**
 * The words Hermes takes as a reasoning level (`hermes_constants.VALID_REASONING_EFFORTS` and `none`, Hermes
 * 2026-11-19). Its gateway reports no list: every model takes every word, and Hermes sends the nearest level the
 * model's provider has.
 */
const hermesEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

interface NativeModel { id: string; displayName?: string; efforts?: string[]; defaultEffort?: string }
const words = (value: JsonValue | undefined) => Array.isArray(value)
  ? value.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 64) : undefined;
/**
 * The harness's own menu: each model, and the reasoning levels the harness states for it. `efforts` is left out
 * when the harness states nothing for the model; an empty list is its statement that the model has none.
 */
function nativeModels(native: JsonValue | undefined) {
  const catalog = native && typeof native === "object" && !Array.isArray(native) ? native.models : undefined;
  const rows = Array.isArray(catalog) ? catalog : catalog && typeof catalog === "object" ? catalog.data : undefined;
  if (!Array.isArray(rows)) throw new Error("native_model_catalog_invalid");
  const models = new Map<string, NativeModel>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) || row.hidden === true) continue;
    const id = row.model ?? row.value ?? row.id;
    if (typeof id !== "string" || id.length === 0 || id.length > 200 || models.has(id)) continue;
    // Codex lists `{ reasoningEffort }` rows, the Claude SDK a list of levels beside `supportsEffort`.
    const efforts = words(row.efforts)
      ?? (Array.isArray(row.supportedReasoningEfforts)
        ? words(row.supportedReasoningEfforts.map(item => item && typeof item === "object" && !Array.isArray(item) ? item.reasoningEffort ?? null : null))
        : words(row.supportedEffortLevels) ?? (row.supportsEffort === false ? [] : undefined));
    const defaultEffort = row.defaultEffort ?? row.defaultReasoningEffort;
    models.set(id, {
      id,
      ...(typeof row.displayName === "string" && row.displayName ? { displayName: row.displayName } : {}),
      ...(efforts ? { efforts } : {}),
      ...(typeof defaultEffort === "string" && efforts?.includes(defaultEffort) ? { defaultEffort } : {}),
    });
  }
  return models;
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
  // Each Hermes transport exposes one setting that the other does not implement.
  const unsupportedSetting = config.kernel === "hermes"
    ? (config.transport === "stdio" ? "config" : "provider")
    : undefined;
  function validateTransportSettings(settings: object | undefined) {
    if (unsupportedSetting && settings && Object.hasOwn(settings, unsupportedSetting))
      throw new Error(`setting_not_supported_by_transport:${unsupportedSetting}`);
  }
  for (const key of Object.keys(config.allowedSettings ?? {}))
    if (!selectableSettings[config.kernel].includes(key)) throw new Error(`setting_not_allowed:${key}`);
  validateTransportSettings(config.allowedSettings);
  let sessionHandler: import("../agent.js").SessionNotificationHandler | undefined;
  const forwardSessionNotification: import("../agent.js").SessionNotificationHandler = (...args) => sessionHandler?.(...args);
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
  delete fingerprintConfig.limits;
  if (
    (config.kernel === "opencode" ||
      config.kernel === "kimi" ||
      config.kernel === "agy" ||
      config.kernel === "dsh" ||
      (config.kernel === "hermes" && config.transport !== "stdio")) &&
    config.options
  )
    // A caller-owned bridge contains mutable handles, not persisted configuration.
    // Owners use configurationRevision when its semantic configuration changes.
    fingerprintConfig.options = {
      ...config.options,
      toolBridgeProvider: undefined,
    };
  if (config.kernel === "pi" && config.options)
    fingerprintConfig.options = { ...config.options, modelRuntime: undefined };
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
  let commands: ServiceRuntime["commands"];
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
          initialModel: config.model,
          thread: {
            ...config.runOptions?.thread,
            ...config.thread,
          },
          turn: {
            ...config.runOptions?.turn,
            ...config.turn,
            ...request.settings,
            ...(request.toolOutput ? { toolOutput: request.toolOutput } : {}),
          },
        });
      discover = async () => {
        const client = await agent.connect();
        // The app-server can list models even if its separate workspace account lookup is unavailable.
        const account = client.request("account/read", { refreshToken: false }, { timeoutMs: 2_000 })
          .then(value => Boolean((value as JsonObject)?.account));
        const [models, authenticated] = await Promise.all([
          codexModelList(client),
          account.catch(() => undefined),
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
          images: request.attachments?.filter(item => claudeImage(item.mediaType)),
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
        onSessionNotification: forwardSessionNotification,
        args: config.options?.args ?? (config.kernel === "agy" ? ["acp", "--process-per-session"] : undefined),
        command,
        compaction,
        cwd,
        bindings,
      });
      ({ run, sessions, close, discover } = createAcpServiceRuntime(agent, {
        cwd,
        model: config.model,
        effort: config.effort,
        runOptions: config.runOptions,
        capabilities: () => getKernelCapabilities(config.kernel, "http"),
      }));
      commands = id => agent.sessionCommands(id);
      if (config.kernel === "opencode" || config.kernel === "agy") steer = (id, input) => agent.steer(id, input);
      nativeCompaction = compaction !== undefined;
      break;
    }
    case "pi": {
      const agent = new PiAgent({
        ...config.options,
        cwd,
        bindings,
      });
      discover = async () => ({
          capabilities: getKernelCapabilities("pi", "http"),
          native: { models: await agent.availableModels() },
        });
      run = (request) =>
        agent.run({
          ...config.runOptions,
          ...request,
          skillsDirectory: config.skillsDirectory,
          thinkingLevel: (request.settings?.thinkingLevel ??
            config.runOptions?.thinkingLevel) as PiRunRequest["thinkingLevel"],
          toolApproval: config.toolApproval === true,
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
      if (config.transport !== "stdio") {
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
          onSessionNotification: forwardSessionNotification,
          toolBridgeProvider: config.options?.toolBridgeProvider ?? ownedBridge,
        });
        ({ run, sessions, close, discover } = createAcpServiceRuntime(agent, {
          cwd,
          model: config.model,
          effort: config.reasoningEffort,
          effortSetting: "reasoningEffort",
          fastMode: config.fastMode,
          runOptions: config.runOptions,
          capabilities: () => getHermesGatewayCapabilities("http"),
        }));
        commands = id => agent.sessionCommands(id);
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
        // Hermes's own home, as in a terminal: its configuration, sign-ins, memory and skills are the ones already there.
        HERMES_HOME: config.options.env?.HERMES_HOME ?? process.env.HERMES_HOME ?? join(homedir(), ".hermes"),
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
        const slash = typeof selected === "string" ? selected.indexOf("/") : -1;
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
        const inventory = await client.request("model.options", {}, { timeoutMs: 30_000 }) as JsonObject;
        if (!Array.isArray(inventory.providers)) throw new Error("native_model_catalog_invalid");
        const models = inventory.providers.flatMap(value => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return [];
          const slug = value.slug;
          if (typeof slug !== "string" || !Array.isArray(value.models)) return [];
          const stated = value.capabilities && typeof value.capabilities === "object" && !Array.isArray(value.capabilities) ? value.capabilities : {};
          return value.models.filter((id): id is string => typeof id === "string").map(id => {
            const row = stated[id];
            // Hermes shows its reasoning dial unless its catalog says the model does not reason.
            const reasons = !(row && typeof row === "object" && !Array.isArray(row) && row.reasoning === false);
            return { id: `${slug}/${id}`, efforts: reasons ? hermesEfforts : [] };
          });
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
      const agent = new OpenClawAgent({ ...config.options, bindings, onSessionNotification: forwardSessionNotification });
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
        const inventory = await agent.client.request("models.list", {}) as JsonObject;
        if (!Array.isArray(inventory.models)) throw new Error("native_model_catalog_invalid");
        const models = inventory.models.flatMap(row => {
          if (!row || typeof row !== "object" || Array.isArray(row) || typeof row.id !== "string" || typeof row.provider !== "string") return [];
          const levels = Array.isArray(row.thinkingLevels)
            ? row.thinkingLevels.flatMap(level => level && typeof level === "object" && !Array.isArray(level) && typeof level.id === "string" ? [level.id] : [])
            : undefined;
          return [{
            id: `${row.provider}/${row.id}`,
            displayName: typeof row.name === "string" ? `${row.name} (${row.provider})` : `${row.provider}/${row.id}`,
            ...(levels ? { efforts: levels } : {}),
            ...(typeof row.thinkingDefault === "string" ? { defaultEffort: row.thinkingDefault } : {}),
          }];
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
  const effortSetting = effortSettings[config.kernel];
  let cached: { at: number; models: Map<string, NativeModel> } | undefined;
  let pending: ReturnType<typeof nativeDiscovery> | undefined;
  const discoverModels: typeof nativeDiscovery = () => {
    pending ??= nativeDiscovery().then(report => {
      const models = new Map([...nativeModels(report.native)].flatMap(([id, model]): Array<[string, NativeModel]> => {
        if (config.limits?.model && !config.limits.model.includes(id)) return [];
        const efforts = config.limits?.effort ? model.efforts?.filter(level => config.limits!.effort!.includes(level)) : model.efforts;
        const { defaultEffort, ...rest } = model;
        return [[id, { ...rest, ...(efforts ? { efforts } : {}), ...(defaultEffort && efforts?.includes(defaultEffort) ? { defaultEffort } : {}) }]];
      }));
      cached = { at: Date.now(), models };
      const modelCatalog = [...models.keys()];
      const levels = [...new Set([...models.values()].flatMap(model => model.efforts ?? []))];
      return {
        ...report,
        modelCatalog,
        modelOptions: [...models.values()],
        ...(effortSetting ? { effortSetting } : {}),
        allowedSettings: {
          ...config.allowedSettings,
          model: { values: modelCatalog },
          ...(effortSetting && levels.length ? { [effortSetting]: { values: levels } } : {}),
        },
      };
    }).finally(() => { pending = undefined; });
    return pending;
  };
  const validateRuntimeSettings = (
    selected: import("../settings.js").SettingsSelection = {},
  ) => {
    // The harness's own menu decides its model and reasoning level; the owner's lists decide the other settings.
    const { model, ...rest } = selected;
    const effort = effortSetting ? rest[effortSetting] : undefined;
    if (effort !== undefined) delete rest[effortSetting!];
    validateTransportSettings(selected);
    validateSettings(config.kernel, config.allowedSettings, rest);
    if (effort !== undefined && (typeof effort !== "string" || !effort || effort.length > 64
      || config.limits?.effort?.includes(effort) === false))
      throw new Error(`setting_not_allowed:${effortSetting}`);
    if (model === undefined && effort === undefined) return;
    const check = () => {
      if (model !== undefined && (typeof model !== "string" || !cached?.models.has(model))) throw new Error("setting_not_allowed:model");
      // A level is refused here only where the harness stated the model's levels; otherwise the harness answers.
      const selectedModel = model ?? (config.kernel === "codex" ? undefined : config.model);
      const stated = typeof selectedModel === "string" ? cached?.models.get(selectedModel)?.efforts : undefined;
      if (effort !== undefined && stated && !stated.includes(effort as string)) throw new Error(`setting_not_allowed:${effortSetting}`);
    };
    if (!cached || Date.now() - cached.at >= 60_000) return discoverModels().then(check);
    check();
  };
  return {
    id: config.id,
    kernel: config.kernel,
    ...(["opencode", "kimi", "agy", "dsh", "openclaw"].includes(config.kernel) || config.kernel === "hermes" && config.transport !== "stdio"
      ? { setSessionNotificationHandler: (handler: import("../agent.js").SessionNotificationHandler) => { sessionHandler = handler; } } : {}),
    mutableInstructions: config.kernel !== "hermes" || config.transport !== "stdio",
    cwd,
    model: config.model,
    configurationKey,
    sessions,
    native,
    adopt,
    inputItems: config.kernel === "codex",
    allowedSettings: config.allowedSettings,
    validateSettings: (selected) => validateRuntimeSettings(selected),
    discover: discoverModels,
    capabilities:
      config.kernel === "hermes" && config.transport !== "stdio"
        ? getHermesGatewayCapabilities("http")
        : getKernelCapabilities(config.kernel, "http"),
    maxConcurrentRuns: config.kernel === "hermes" && config.transport === "stdio" ? 1 : 16,
    inputs: {
      attachments: true,
      images:
        config.kernel === "hermes" && config.transport !== "stdio"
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
    commands,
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
