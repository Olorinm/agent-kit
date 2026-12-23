import type { CodexAppServerClient } from "../codex/client.js";
import type { SessionManager } from "../sessions.js";
import { selectableSettings, validateSettings, type AllowedSettings } from "../settings.js";
import type { CodexRunRequest } from "../codex/session.js";
import type { ClaudeRunRequest } from "../claude/session.js";
import type { PiRunRequest } from "../pi/session.js";
import type { AcpRunRequest } from "../acp/session.js";
import { convertibleImage, convertImage } from "../claude/convert-image.js";
import type { OpenClawRunRequest } from "../openclaw/session.js";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { CodexAgent, type CodexAgentOptions } from "../codex/session.js";
import { CodexNativeBridge, type CodexNativeAccess } from "../codex/native-bridge.js";
import { AcpAgent, type AcpAgentOptions } from "../acp/session.js";
import { AcpHostToolBridgeServer } from "../acp/tool-bridge.js";
import { ClaudeAgent, claudeImage, type ClaudeAgentOptions } from "../claude/session.js";
import { PiAgent, type PiAgentOptions } from "../pi/session.js";
import {
  OpenClawAgent,
  type OpenClawAgentOptions,
} from "../openclaw/session.js";
import { FileBindingStore } from "../file-bindings.js";
import type { JsonObject, JsonValue } from "../types.js";
import type { RuntimeTurn, ServiceRuntime } from "./runtime.js";
import type { ModelOption as NativeModel, ServiceEvent } from "./protocol.js";
import { getKernelCapabilities, type Kernel } from "../capabilities.js";
import { createAcpServiceRuntime } from "./acp-runtime.js";
import {
  HermesGatewayAgent,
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
        agyLaunch?: import("../acp/agy-launch.js").AgyLaunch;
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
        transport?: "acp";
        options?: HermesGatewayAgentOptions;
        reasoningEffort?: string;
        fastMode?: "fast" | "normal" | "auto" | "cold" | "ultrafast";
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

const words = (value: JsonValue | undefined) => Array.isArray(value)
  ? value.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 64) : undefined;
function speedKey(kernel: Kernel): "serviceTier" | "fastMode" | undefined {
  if (kernel === "codex") return "serviceTier";
  if (kernel === "claude" || kernel === "hermes" || kernel === "openclaw") return "fastMode";
}

/** Intersect the native menu with the owner's choices. Never infer premium tiers from a model name. */
function speedOptions(config: NativeRuntimeConfig, row: JsonObject, configuredTier?: JsonValue) {
  const key = speedKey(config.kernel);
  const allowed = key && config.allowedSettings?.[key]?.values;
  if (!allowed) return {};
  let choices: (string | boolean)[] = [];
  let current: JsonValue | undefined;
  const tiers = Array.isArray(row.serviceTiers) ? row.serviceTiers.flatMap(item => {
    const id = item && typeof item === "object" && !Array.isArray(item) ? item.id : item;
    return typeof id === "string" ? [id] : [];
  }) : words(row.additionalSpeedTiers) ?? [];
  switch (config.kernel) {
    case "codex": {
      if (!Array.isArray(row.serviceTiers) && !Array.isArray(row.additionalSpeedTiers)) return {};
      const fast = allowed.includes("fast") && (!tiers.includes("priority") || !allowed.includes("priority")) ? "fast" : "priority";
      if (tiers.some(tier => tier === "priority" || tier === "fast")) choices.push(fast);
      if (tiers.includes("ultrafast")) choices.push("ultrafast");
      if (choices.length) choices.unshift("default");
      current = config.turn?.serviceTier ?? config.runOptions?.turn?.serviceTier ?? config.thread?.serviceTier
        ?? config.runOptions?.thread?.serviceTier ?? configuredTier ?? row.defaultServiceTier ?? "default";
      if (current === "priority" || current === "fast") current = fast;
      break;
    }
    case "claude": {
      const settings = config.runOptions?.native?.settings ?? config.options?.native?.settings;
      // A path is an opaque SDK setting source. Never replace it with a partial object.
      if (row.supportsFastMode === true && typeof settings !== "string") {
        choices = [false, true];
        current = settings?.fastMode;
      }
      break;
    }
    case "hermes":
      if (!Array.isArray(row.serviceTiers)) return {};
      choices = tiers;
      current = config.fastMode;
      break;
    case "openclaw":
      if (row.supportsFastMode === undefined && !Array.isArray(row.serviceTiers)) return {};
      if (row.supportsFastMode !== false) {
        if (tiers.includes("priority") || tiers.includes("fast") || (!Array.isArray(row.serviceTiers) && row.supportsFastMode === true))
          choices.push(true, "auto");
        if (tiers.includes("ultrafast")) choices.push("ultrafast");
        if (choices.length) choices.unshift(false);
        current = config.fastMode ?? row.effectiveFastMode;
      }
      break;
  }
  const speeds = [...new Set(choices.filter(choice => allowed.includes(choice)))];
  return { speeds, ...((typeof current === "boolean" || typeof current === "string") && speeds.includes(current)
    ? { defaultSpeed: current } : {}) };
}

/**
 * The harness's own menu: each model, and the reasoning levels the harness states for it. `efforts` is left out
 * when the harness states nothing for the model; an empty list is its statement that the model has none.
 */
function nativeModels(native: JsonValue | undefined, config: NativeRuntimeConfig) {
  const discovery = native && typeof native === "object" && !Array.isArray(native) ? native : undefined;
  const catalog = discovery?.models;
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
      ...speedOptions(config, row, discovery?.configuredTier),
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
  for (const key of Object.keys(config.allowedSettings ?? {}))
    if (!selectableSettings[config.kernel].includes(key)) throw new Error(`setting_not_allowed:${key}`);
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
  // Generated launch policy is independent of the logical profile/permission variant.
  if (config.kernel === "agy") delete fingerprintConfig.agyLaunch;
  // The owner's list of selectable values is not thread configuration either; a selection is checked on each run.
  delete fingerprintConfig.allowedSettings;
  delete fingerprintConfig.limits;
  if (
    (config.kernel === "opencode" ||
      config.kernel === "kimi" ||
      config.kernel === "agy" ||
      config.kernel === "dsh" ||
      (config.kernel === "hermes")) &&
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
  const capabilities = getKernelCapabilities(config.kernel, "http");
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
        // Retain only the two public preferences. The rest of config/read can contain private settings.
        const preferences = config.allowedSettings?.serviceTier
          ? client.request<{ config?: JsonObject }>("config/read", { cwd, includeLayers: false }, { timeoutMs: 2_000 })
            .then(result => result.config).catch(() => undefined)
          : undefined;
        const [models, authenticated, prefs] = await Promise.all([
          codexModelList(client),
          account.catch(() => undefined), preferences,
        ]);
        const fallback = Array.isArray(models.data) && models.data.find((row): row is JsonObject =>
          !!row && typeof row === "object" && !Array.isArray(row) && row.isDefault === true);
        const model = config.model ?? config.turn?.model ?? config.thread?.model ?? prefs?.model ?? (fallback && (fallback.model ?? fallback.id));
        return {
          capabilities: getKernelCapabilities("codex", "http"),
          ...(config.allowedSettings?.serviceTier && typeof model === "string" ? { model } : {}),
          native: {
            ...(typeof prefs?.service_tier === "string" ? { configuredTier: prefs.service_tier } : {}),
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
      run = async function* (request) {
        const content: Exclude<NonNullable<ClaudeRunRequest["content"]>, string> = [];
        for (const item of request.attachments ?? []) {
          if (item.mediaType === "application/pdf") {
            content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: item.data } });
          } else if (convertibleImage(item.mediaType)) {
            const data = await convertImage(item.data, item.mediaType, request.signal);
            content.push({ type: "image", source: { type: "base64", media_type: "image/png", data } });
          } else {
            const type = claudeImage(item.mediaType);
            if (type) content.push({ type: "image", source: { type: "base64", media_type: type, data: item.data } });
          }
        }
        const { fastMode, ...selected } = request.settings ?? {};
        const settings = config.runOptions?.native?.settings ?? config.options?.native?.settings;
        if (fastMode !== undefined && (typeof fastMode !== "boolean" || typeof settings === "string"))
          throw new Error("setting_not_allowed:fastMode");
        yield* agent.run({
          ...config.runOptions, ...request, cwd,
          native: { ...config.runOptions?.native, ...selected,
            ...(fastMode !== undefined ? { settings: { ...(typeof settings === "object" ? settings : {}), fastMode } } : {}) },
          content: content.length ? content : undefined,
          model: typeof request.settings?.model === "string" ? request.settings.model : config.model,
        });
      };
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
      const compaction = config.kernel === "dsh" ? undefined : config.kernel;
      const agent = new AcpAgent({
        elicitation: { form: {} },
        ...config.options,
        onSessionNotification: forwardSessionNotification,
        agyLaunch: config.kernel === "agy" ? config.agyLaunch : undefined,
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
        capabilities: () => getKernelCapabilities("hermes", "http"),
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
    case "openclaw": {
      const agent = new OpenClawAgent({ ...config.options, bindings, onSessionNotification: forwardSessionNotification });
      capabilities.features["interactions.questions"] = agent.client.questionInput
        ? { status: "conditional", reason: "native_negotiation_required",
            details: "Requires Gateway question.requested and question.resolve for this run." }
        : { status: "unsupported", reason: "configuration_required",
            details: "This Gateway connection has questionInput disabled." };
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
          if (!row || typeof row !== "object" || Array.isArray(row) || typeof row.id !== "string" || typeof row.provider !== "string" || row.available === false) return [];
          const levels = Array.isArray(row.thinkingLevels)
            ? row.thinkingLevels.flatMap(level => level && typeof level === "object" && !Array.isArray(level) && typeof level.id === "string" ? [level.id] : [])
            : undefined;
          return [{
            id: `${row.provider}/${row.id}`,
            ...(typeof row.supportsFastMode === "boolean" ? { supportsFastMode: row.supportsFastMode } : {}),
            ...(Array.isArray(row.serviceTiers) ? { serviceTiers: row.serviceTiers } : {}),
            ...(row.effectiveFastMode !== undefined ? { effectiveFastMode: row.effectiveFastMode } : {}),
            displayName: typeof row.name === "string" ? `${row.name} (${row.provider})` : `${row.provider}/${row.id}`,
            ...(levels ? { efforts: levels } : {}),
            ...(typeof row.thinkingDefault === "string" ? { defaultEffort: row.thinkingDefault } : {}),
          }];
        });
        const negotiated = structuredClone(capabilities);
        if (agent.client.questionInput && agent.client.methods?.includes("question.resolve") &&
            agent.client.events?.includes("question.requested"))
          negotiated.features["interactions.questions"] = {
            status: "supported", details: "Run-scoped text and choice questions only.",
          };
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
            negotiated.features[name] = enabled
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
          capabilities: negotiated,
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
  const speedSetting = speedKey(config.kernel);
  const MODEL_CACHE_STALE_MS = 30 * 60_000;
  let cached: { at: number; models: Map<string, NativeModel>; model?: string } | undefined;
  let revision = 0, retryRefreshAt = 0;
  let pending: ReturnType<typeof nativeDiscovery> | undefined;
  const invalidateModel = (reason: unknown, observed: number) => {
    if (observed !== revision || typeof reason !== "string" ||
        !/(?:\b(?:model_not_found|invalid_model|unsupported_model|unknown model id)\b|^setting_not_allowed:model$)/i.test(reason)) return;
    revision++;
    cached = pending = undefined;
    retryRefreshAt = 0;
  };
  const discoverModels: typeof nativeDiscovery = () => {
    const observed = revision;
    const discoverFresh: (refresh?: boolean) => ReturnType<typeof nativeDiscovery> = nativeDiscovery;
    pending ??= discoverFresh(observed > 0 || !!cached).then<Awaited<ReturnType<typeof nativeDiscovery>>>(report => {
      if (observed !== revision) return discoverModels();
      const models = new Map([...nativeModels(report.native, config)].flatMap(([id, model]): Array<[string, NativeModel]> => {
        if (config.limits?.model && !config.limits.model.includes(id)) return [];
        const efforts = config.limits?.effort ? model.efforts?.filter(level => config.limits!.effort!.includes(level)) : model.efforts;
        const { defaultEffort, ...rest } = model;
        return [[id, { ...rest, ...(efforts ? { efforts } : {}), ...(defaultEffort && efforts?.includes(defaultEffort) ? { defaultEffort } : {}) }]];
      }));
      const preferred = config.model ?? report.model ?? (config.kernel === "claude" ? config.options?.native?.model ?? "default" : undefined);
      const model = preferred && models.has(preferred) ? preferred : undefined;
      cached = { at: Date.now(), models, model };
      const modelCatalog = [...models.keys()];
      const levels = [...new Set([...models.values()].flatMap(model => model.efforts ?? []))];
      return {
        ...report,
        modelCatalog,
        ...(speedSetting && config.allowedSettings?.[speedSetting] ? { speedSetting, ...(model ? { model } : {}) } : {}),
        modelOptions: [...models.values()],
        ...(effortSetting ? { effortSetting } : {}),
        allowedSettings: {
          ...config.allowedSettings,
          model: { values: modelCatalog },
          ...(effortSetting && levels.length ? { [effortSetting]: { values: levels } } : {}),
        },
      };
    }).finally(() => { if (observed === revision) pending = undefined; });
    return pending;
  };
  const validateRuntimeSettings = (
    selected: import("../settings.js").SettingsSelection = {},
  ) => {
    // The harness's own menu decides its model and reasoning level; the owner's lists decide the other settings.
    const { model, ...rest } = selected;
    const effort = effortSetting ? rest[effortSetting] : undefined;
    if (effort !== undefined) delete rest[effortSetting!];
    validateSettings(config.kernel, config.allowedSettings, rest);
    if (effort !== undefined && (typeof effort !== "string" || !effort || effort.length > 64
      || config.limits?.effort?.includes(effort) === false))
      throw new Error(`setting_not_allowed:${effortSetting}`);
    const speed = speedSetting && selected[speedSetting];
    if (speed !== undefined && config.kernel === "claude" && typeof speed !== "boolean")
      throw new Error("setting_not_allowed:fastMode");
    if (model === undefined && effort === undefined && speed === undefined) return;
    const speedAllowed = () => {
      if (speed === undefined) return true;
      const id = model ?? cached?.model;
      const menu = typeof id === "string" ? cached?.models.get(id)?.speeds : undefined;
      // Existing owner-approved native controls without a catalog are negotiated by their kernel.
      if (menu === undefined) return config.kernel !== "claude";
      if (config.kernel === "codex") {
        if (speed === "priority" || speed === "fast") return menu.includes("priority") || menu.includes("fast");
        // Other owner-configured native values (including null to clear an override) retain their meaning.
        if (speed !== "ultrafast") return true;
      }
      return (typeof speed === "boolean" || typeof speed === "string") && menu.includes(speed);
    };
    const matchesCache = () => {
      if (!cached) return false;
      if (model !== undefined && (typeof model !== "string" || !cached.models.has(model))) return false;
      const selectedModel = model ?? (config.kernel === "codex" ? undefined : config.model);
      const stated = typeof selectedModel === "string" ? cached.models.get(selectedModel)?.efforts : undefined;
      if (effort !== undefined && stated && !stated.includes(effort as string)) return false;
      return speedAllowed();
    };
    const check = () => {
      if (model !== undefined && (typeof model !== "string" || !cached?.models.has(model))) throw new Error("setting_not_allowed:model");
      if (!speedAllowed()) throw new Error(`setting_not_allowed:${speedSetting}`);
      // A level is refused here only where the harness stated the model's levels; otherwise the harness answers.
      const selectedModel = model ?? (config.kernel === "codex" ? undefined : config.model);
      const stated = typeof selectedModel === "string" ? cached?.models.get(selectedModel)?.efforts : undefined;
      if (effort !== undefined && stated && !stated.includes(effort as string)) throw new Error(`setting_not_allowed:${effortSetting}`);
    };
    if (cached && matchesCache()) {
      // Previously verified settings never block the critical path; stale catalogs refresh in the background.
      if (Date.now() - cached.at >= MODEL_CACHE_STALE_MS && Date.now() >= retryRefreshAt) {
        const observed = revision;
        void discoverModels().catch(() => { if (observed === revision) retryRefreshAt = Date.now() + 60_000; });
      }
      return;
    }
    if (!cached || Date.now() - cached.at >= 5_000) return discoverModels().then(check);
    check();
  };
  return {
    id: config.id,
    kernel: config.kernel,
    ...(["opencode", "kimi", "agy", "dsh", "openclaw"].includes(config.kernel) || config.kernel === "hermes"
      ? { setSessionNotificationHandler: (handler: import("../agent.js").SessionNotificationHandler) => { sessionHandler = handler; } } : {}),
    mutableInstructions: true,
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
    capabilities,
    maxConcurrentRuns: 16,
    inputs: {
      attachments: true,
      images:
        config.kernel === "hermes"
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
        const observed = revision;
        try {
          for await (const event of run(request)) {
            if (event.type === "turn.finished" && event.outcome.status === "failed") invalidateModel(event.outcome.error, observed);
            yield event;
          }
        } catch (error) {
          invalidateModel(error instanceof Error ? error.message : error, observed);
          throw error;
        }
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
