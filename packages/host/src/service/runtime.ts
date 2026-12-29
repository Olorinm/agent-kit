import type { SessionManager } from "../sessions.js";
import type { SettingsSelection, AllowedSettings } from "../settings.js";
import type { AgentEvent, InteractionContext, ProductTool } from "../agent.js";
import type { JsonValue } from "../types.js";
import type { RuntimeDescription, ServiceEvent } from "./protocol.js";
import type { AgentCapabilities } from "../capabilities.js";

export interface RuntimeTurn {
  /** Local workspace files have already been verified. Link grants never enter model text. */
  workspaceAttachments?: Array<{ name: string; mediaType: string; path: string; size: number; attachmentId: string; sha256: string }>;
  linkFiles?: NonNullable<import("./protocol.js").StartRun["linkFiles"]>;
  publishOutputs?: (ids: string[]) => void;
  settings?: SettingsSelection;
  policy?: ReturnType<typeof import("./permission-profiles.js").permissionOptions>;
  sessionId: string;
  runId: string;
  input: string;
  inputItems?: import("../types.js").JsonObject[];
  toolOutput?: import("../types.js").JsonObject;
  attachments?: Array<{
    name: string;
    mediaType: string;
    data: string;
    path: string;
  }>;
  instructions: string;
  turnInstructions?: string;
  context?: string;
  tools: ProductTool[];
  signal: AbortSignal;
  mode: "turn" | "compact";
  onRequest(
    request: { method: string; params?: JsonValue },
    context: InteractionContext,
  ): Promise<JsonValue | undefined>;
}
/** Optional service composition over the existing adapters; it never implements a model loop. */
export interface ServiceRuntime {
  /** Custom linked runtimes explicitly opt into receiving stream grants. */
  linkFileStreams?: boolean;
  /** The base profile whose optional bypass this Host resolved. */
  permissionModes?: import("./permission-profiles.js").NativePermissionMode[];
  id: string;
  kernel: string;
  cwd: string;
  model?: string;
  /** Must change when native runtime configuration changes. Contains no credentials. */
  configurationKey: string;
  /** Omission means unknown support, even if kernel matches a built-in name. */
  capabilities?: AgentCapabilities;
  /** Reattach by persisted ID only. Never submit again. Throw or end without a terminal for an unknown result. */
  recover?(request: Pick<RuntimeTurn, "runId" | "sessionId" | "signal"> & { sequence: number }): AsyncIterable<ServiceEvent | AgentEvent>;
  run(request: RuntimeTurn): AsyncIterable<ServiceEvent | AgentEvent>;
  setSessionNotificationHandler?(handler: import("../agent.js").SessionNotificationHandler): void;
  /** Unload just the live native session, retaining its durable binding for resume. */
  unloadSession?(sessionId: string): Promise<void>;
  commands?(sessionId: string): Promise<readonly import("../types.js").JsonObject[]>;
  steerAttachments?: boolean;
  steerTurnId?(sessionId: string): string | undefined;
  steer?(sessionId: string, input: string, dispatchId?: string, images?: RuntimeTurn["attachments"]): Promise<unknown>;
  supportsCompaction?: boolean;
  maxConcurrentRuns?: number;
  inputs?: RuntimeDescription["inputs"];
  sessions?: SessionManager;
  native?: import("../codex/native-bridge.js").CodexNativeBridge;
  adopt?(sessionId: string, nativeId: string, instructions: string, tools: import("./protocol.js").ToolDefinition[]): Promise<unknown>;
  inputItems?: boolean;
  allowedSettings?: AllowedSettings;
  validateSettings?(settings: SettingsSelection): void | Promise<void>;
  discover?(): Promise<{ capabilities: AgentCapabilities; native?: JsonValue; modelCatalog?: string[]; modelOptions?: import("./protocol.js").ModelOption[]; effortSetting?: string; speedSetting?: "serviceTier" | "fastMode"; model?: string; allowedSettings?: AllowedSettings }>;
  inspect?(): Promise<Pick<RuntimeDescription, "available" | "reason">>;
  close(): void | Promise<void>;
}
