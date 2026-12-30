import { checkOutbound, type OutboundGuard } from "./outbound.js";
import { z } from "zod";
import { ChannelHttpError } from "../http.js";
import type { HostTool } from "./tools.js";
import type { AttachmentMeta } from "../ledger/blobs-hub.js";
import type { MediaContent } from "../communication/types.js";

const segment = z.object({ id: z.string().min(1), text: z.string(), phase: z.literal("final_answer").optional() });
export type AnswerSegment = z.infer<typeof segment>;
const run = z.object({ id: z.string().min(1), sessionId: z.string().min(1), runtimeId: z.string().min(1),
  status: z.enum(["running", "completed", "cancelled", "failed"]), answer: z.string(), segments: z.array(segment).optional(),
  outputAttachmentIds: z.array(z.string().regex(/^at_[0-9A-Z]{26}$/)).max(16).optional(),
  outcome: z.object({ status: z.string(), error: z.string().optional(), outcomeUnknown: z.boolean().optional() }).optional() }).passthrough();
export type HostRun = z.infer<typeof run>;
export interface HostCall { id: string; runId: string; kind: string; name: string; namespace?: string; input: unknown; status: string; deadlineAt: string | null; result?: unknown; createdAt?: string; nativeCallId?: string; }
/** Authored by the embedding product/Router, never inferred from model text or tool names.
 * Product Host decorators must consume this field before sending the public Host request. */
export interface HostAdmission {
  kind: "owner" | "delegation" | "schedule"; owner: string; agentId: string; reference: string;
  toolGrants?: { business?: boolean | undefined; feishu?: boolean | undefined; connectedApps?: { connections: string[]; operations?: string[] | undefined } | undefined } | undefined;
  expiresAt?: string | undefined; maxToolCalls?: number | undefined;
}
export type FileInput = AttachmentMeta & { open(): Promise<import("node:stream").Readable> };
export interface SteerDispatch { dispatchId: string; files?: FileInput[] }
export interface HostStartInput {
  deadlineAt?: string;
  files?: FileInput[];
  sessionId: string; runtimeId: string; instructions: string; turnInstructions?: string; input: string;
  requestKey?: string; context?: unknown; tools?: HostTool[]; attachments?: MediaContent[];
  inputItems?: Record<string, unknown>[]; settings?: Record<string, unknown>; mode?: "turn" | "compact";
  toolOutput?: Record<string, unknown>;
  admission?: HostAdmission;
}
export interface NativeSessionInput {
  runtimeId: string; action: "list" | "bindings" | "read" | "history" | "items" | "readImage" | "fork" | "delete" | "rename" | "archive" | "unarchive" | "adopt" | "commands" | "background-events";
  sessionId?: string | undefined; targetSessionId?: string | undefined; nativeSessionId?: string | undefined; entryId?: string | undefined;
  limit?: number | undefined; cursor?: string | undefined; name?: string | undefined; turnId?: string | undefined; sortDirection?: "asc" | "desc" | undefined;
  itemsView?: "notLoaded" | "summary" | "full" | undefined; beforeEntryId?: string | undefined; archived?: boolean | undefined;
  deferImages?: boolean | undefined; itemIds?: string[] | undefined;
  deferOutput?: { commandExecution?: boolean | undefined; mcpToolCall?: boolean | undefined } | undefined;
  imageRef?: { turnId: string; itemId: string; index: number; sourceKey?: string | null | undefined;
    width?: number | null | undefined; height?: number | null | undefined } | undefined;
  searchTerm?: string | undefined; sourceKinds?: string[] | undefined; instructions?: string | undefined; tools?: HostTool[] | undefined;
}
/** How Router reaches a Host's v1 operations: plain HTTP (`ServiceHttp`) or a connection the Host opened. */
export interface HostTransport {
  readonly baseUrl: string;
  request(path: string, options?: { signal?: AbortSignal; body?: unknown; upload?: { body: import("node:stream").Readable; size: number }; download?: boolean }): Promise<any>;
}
/** Code of the `ChannelHttpError` (503) a Host raises only for a request that provably never left Router. */
export const HOST_OFFLINE = "host_offline";
export interface HostPort {
  identity?: string;
  supportsRunLookup?: boolean;
  /** Messages only: a run is sent without instructions, tools, native input items or tool output. */
  restricted?: boolean;
  streamFiles?: boolean;
  preflightFiles?(files: AttachmentMeta[]): Promise<void>;
  claimOutputs?(run: HostRun, requestKey: string): AttachmentMeta[];
  /** Set on a Host that connects to Router by itself; false while it is not connected. Work waits in the queue meanwhile. */
  online?(): boolean;
  connect(): Promise<void>;
  readonly guarded?: boolean;
  start(input: HostStartInput, beforeDispatch?: () => void): Promise<HostRun>;
  findRun?(runtimeId: string, requestKey: string): Promise<HostRun | null>;
  inspectRuntime?(runtimeId: string): Promise<unknown>;
  discoverRuntime?(runtimeId: string): Promise<unknown>;
  nativeSessions?(input: NativeSessionInput): Promise<unknown>;
  /** Trusted embedding only. Do not expose arbitrary methods to model tools or owner HTTP routes. */
  nativeRequest?(runtimeId: string, method: string, params?: Record<string, unknown>): Promise<unknown>;
  nativeNotification?(runtimeId: string, method: string, params?: Record<string, unknown>): Promise<void>;
  nativeEvents?(runtimeId: string, after?: number, limit?: number, epoch?: string): Promise<unknown>;
  nativeRequests?(runtimeId: string): Promise<unknown>;
  resolveNativeRequest?(runtimeId: string, requestId: string, response: { result?: unknown; error?: unknown }): Promise<void>;
  /** A finished history read must not run work or settle pending product calls. */
  get(id: string, options?: { readOnly: true }): Promise<HostRun>;
  cancel(id: string): Promise<void>;
  calls(id: string, options?: { readOnly: true }): Promise<HostCall[]>;
  resolve(id: string, callId: string, result: unknown): Promise<void>;
  /** `historyTruncated`: events were lost. `liveGap`: superseded streaming fragments are gone. */
  events?(id: string, after: number, limit?: number): Promise<{ events: Array<{ sequence: number; event: Record<string, unknown> }>; cursor: number; hasMore: boolean; historyTruncated: boolean; liveGap: boolean; contentTruncated?: boolean }>;
  steer?(id: string, input: string, dispatch?: SteerDispatch): Promise<void>;
  steerReceipt?(id: string, dispatchId: string): Promise<"accepted" | "not-applied" | "unknown">;
  readFile?(sessionId: string, path: string): Promise<{ content: string; encoding: string }>;
  writeFile?(sessionId: string, path: string, content: string): Promise<void>;
}

/** The run operations of Agent Host's public v1 contract, over any transport. */
export class HostRuns implements HostPort {
  readonly identity: string;
  changeWait = false;
  supportsTurnInstructions = false;
  supportsTemporaryResults = false;
  onResolved?: (runId: string) => void;
  supportsRunLookup = false;
  protected steerReceipts = false;
  streamFiles = false;
  get guarded() { return !!this.guard; }
  constructor(readonly http: HostTransport, private readonly guard?: OutboundGuard) { this.identity = http.baseUrl.replace(/\/$/, ""); }
  async connect(): Promise<void> {
    const health = await this.http.request("/v1/health");
    if (health.protocolVersion !== 1) throw new Error("unsupported_host_protocol");
    this.supportsTemporaryResults = health.capabilities?.temporaryResults === true;
    this.supportsTurnInstructions = health.capabilities?.turnInstructions === true;
    this.changeWait = health.capabilities?.changeWait === 1;
    this.steerReceipts = health.capabilities?.steerReceipts === true;
    this.streamFiles = health.capabilities?.streamFiles === true;
    this.supportsRunLookup = health.capabilities?.runIdempotency === true;
  }
  async start(input: HostStartInput, beforeDispatch?: () => void): Promise<HostRun> {
    const { admission: _admission, files, ...request } = input;
    if (request.turnInstructions && !this.supportsTurnInstructions) {
      request.instructions = [request.instructions, request.turnInstructions].filter(Boolean).join("\n\n");
      delete request.turnInstructions;
    }
    if (files?.length) throw new ChannelHttpError(422, "attachments_unsupported");
    if (request.requestKey !== undefined && !this.supportsRunLookup)
      throw new ChannelHttpError(409, "host_run_idempotency_unsupported");
    const body = this.guard ? structuredClone(request) : request;
    if (this.guard) {
      await checkOutbound(this.guard, { phase: "dispatch", operation: "agent.message",
        source: _admission?.kind ?? "channel", payload: body });
    }
    beforeDispatch?.();
    return run.parse(await this.http.request("/v1/runs", { body }));
  }
  async findRun(runtimeId: string, requestKey: string): Promise<HostRun | null> {
    if (!this.supportsRunLookup) throw new ChannelHttpError(409, "host_run_lookup_unsupported");
    const value = await this.http.request(`/v1/runs/by-request?${new URLSearchParams({ runtimeId, requestKey })}`);
    return value.run === null ? null : run.parse(value.run);
  }
  async inspectRuntime(runtimeId: string) { return this.http.request("/v1/runtimes/inspect", { body: { runtimeId } }); }
  async get(id: string): Promise<HostRun> { return run.parse(await this.http.request(`/v1/runs/${encodeURIComponent(id)}`)); }
  async cancel(id: string): Promise<void> { await this.http.request(`/v1/runs/${encodeURIComponent(id)}/cancel`, { body: {} }); }
  async calls(id: string): Promise<HostCall[]> {
    const value = await this.http.request(`/v1/runs/${encodeURIComponent(id)}/calls`);
    return z.array(z.object({ id: z.string(), runId: z.string(), kind: z.string(), name: z.string(), input: z.unknown(),
      status: z.string(), deadlineAt: z.string().nullable(), result: z.unknown().optional(), createdAt: z.string().optional(), nativeCallId: z.string().optional() }).passthrough()).parse(value.calls) as HostCall[];
  }
  async resolve(id: string, callId: string, result: unknown): Promise<void> {
    if (this.guard) {
      result = structuredClone(result);
      await checkOutbound(this.guard, { phase: "dispatch", operation: "agent.resolve", source: "unknown",
        payload: { runId: id, callId, result } });
    }
    await this.http.request(`/v1/runs/${encodeURIComponent(id)}/calls/${encodeURIComponent(callId)}/result`, { body: { result } });
    this.onResolved?.(id);
  }
  async events(id: string, after: number, limit = 200) {
    const page = z.object({ events: z.array(z.object({ sequence: z.number().int().nonnegative(),
      event: z.record(z.string(), z.unknown()) }).passthrough()), cursor: z.number().int().nonnegative(),
      hasMore: z.boolean(), historyTruncated: z.boolean(), liveGap: z.boolean() }).passthrough().parse(
        await this.http.request(`/v1/runs/${encodeURIComponent(id)}/events?after=${after}&limit=${limit}`));
    let previous = after;
    for (const item of page.events) {
      if (item.sequence <= previous || item.sequence > page.cursor) throw new Error("invalid_host_event_cursor");
      previous = item.sequence;
    }
    if (page.cursor < after) throw new Error("invalid_host_event_cursor");
    return page;
  }
  async steerReceipt(id: string, dispatchId: string) {
    if (!this.steerReceipts) return "unknown" as const;
    const result = await this.http.request(`/v1/runs/${encodeURIComponent(id)}/steer-receipt?dispatchId=${encodeURIComponent(dispatchId)}`);
    return z.enum(["accepted", "not-applied", "unknown"]).parse(result.status);
  }
  async steer(id: string, input: string, dispatch?: SteerDispatch) {
    // Linked Hosts only accept text here. Files follow the granted start path.
    if (dispatch?.files?.length) throw new ChannelHttpError(409, "steering_unsupported");
    if (this.guard) await checkOutbound(this.guard, { phase: "dispatch", operation: "agent.steer", source: "unknown", payload: { runId: id, input } });
    await this.http.request(`/v1/runs/${encodeURIComponent(id)}/steer`, { body: { input, ...(dispatch && this.steerReceipts && { dispatchId: dispatch.dispatchId }) } });
  }
}

/** Uses Agent Host's public HTTP v1 contract; no native runtime packages in the Router process. */
export class HttpAgentHost extends HostRuns {
  constructor(http: HostTransport, guard?: OutboundGuard) {
    if (guard) throw new Error("guard_requires_linked_host");
    super(http);
  }
  override async start(input: HostStartInput, beforeDispatch?: () => void) {
    const {files, ...run} = input;
    if (!files?.length) return super.start(run,beforeDispatch);
    if (!this.streamFiles) throw new ChannelHttpError(422,"attachments_unsupported");
    const workspaceAttachments = await this.upload(input, files);
    const request = { ...run, workspaceAttachments };
    return super.start(request, beforeDispatch);
  }
  override async steer(id: string, input: string, dispatch?: SteerDispatch) {
    if (!dispatch?.files?.length) return super.steer(id, input, dispatch);
    if (!this.streamFiles || !this.steerReceipts) throw new ChannelHttpError(409, "steering_unsupported");
    const run = await this.get(id);
    if (run.status !== "running") throw new ChannelHttpError(409, "turn_not_running");
    const workspaceAttachments = await this.upload(run, dispatch.files)
      .catch(() => { throw new ChannelHttpError(409, "steer_not_applied"); });
    await this.http.request(`/v1/runs/${encodeURIComponent(id)}/steer`, {
      body: { input, dispatchId: dispatch.dispatchId, workspaceAttachments },
    });
  }
  private async upload(input: Pick<HostStartInput, "runtimeId" | "sessionId">, files: FileInput[]) {
    const workspaceAttachments: AttachmentMeta[] = [];
    for (const {open,...meta} of files) {
      const query = new URLSearchParams({runtimeId:input.runtimeId,sessionId:input.sessionId,
        attachmentId:meta.attachmentId,name:meta.name,contentType:meta.contentType,sha256:meta.sha256});
      const body = await open();
      try {
        const ack = await this.http.request("/v1/attachments?" + query, {upload:{body,size:meta.size}});
        if (!ack?.ok || ack.sha256 !== meta.sha256) throw new ChannelHttpError(422,"sha256_mismatch");
        workspaceAttachments.push(meta);
      } finally { body.destroy(); }
    }
    return workspaceAttachments;
  }
  async exportAttachment(runtimeId:string, runId:string, path:string): Promise<{size:number;body:import("node:stream").Readable}> {
    return this.http.request("/v1/attachments/export?" + new URLSearchParams({runtimeId,runId,path}),{download:true});
  }
  async discoverRuntime(runtimeId: string) { return this.http.request("/v1/runtimes/discover", { body: { runtimeId } }); }
  async nativeSessions(input: NativeSessionInput) { return this.http.request("/v1/native-sessions", { body: input }); }
  async nativeRequest(runtimeId: string, method: string, params?: Record<string, unknown>) {
    const response = await this.http.request("/v1/runtimes/native", { body: { runtimeId, method, ...(params === undefined ? {} : { params }) } });
    return response.result;
  }
  async nativeNotification(runtimeId: string, method: string, params?: Record<string, unknown>) {
    await this.http.request("/v1/runtimes/native", { body: { runtimeId, method, notification: true, ...(params === undefined ? {} : { params }) } });
  }
  async nativeEvents(runtimeId: string, after = 0, limit = 200, epoch?: string) {
    return this.http.request(`/v1/runtimes/${encodeURIComponent(runtimeId)}/native-events?${new URLSearchParams({ after: String(after), limit: String(limit), ...(epoch ? { epoch } : {}) })}`);
  }
  async nativeRequests(runtimeId: string) { return this.http.request(`/v1/runtimes/${encodeURIComponent(runtimeId)}/native-requests`); }
  async resolveNativeRequest(runtimeId: string, requestId: string, response: { result?: unknown; error?: unknown }) {
    await this.http.request(`/v1/runtimes/${encodeURIComponent(runtimeId)}/native-requests/${encodeURIComponent(requestId)}/result`, { body: response });
  }
  async readFile(sessionId: string, path: string) { return this.http.request(`/v1/sessions/${encodeURIComponent(sessionId)}/files?encoding=base64&path=${encodeURIComponent(path)}`); }
  async writeFile(sessionId: string, path: string, content: string) { await this.http.request(`/v1/sessions/${encodeURIComponent(sessionId)}/files`, { body: { path, content, encoding: "base64" } }); }
}

/** Runtime-owned workspace scope, never selected by model arguments or skill paths. */
export async function runtimeWorkingDirectory(host: HostPort, runtimeId: string): Promise<string> {
  const inspect = host.inspectRuntime ?? host.discoverRuntime;
  if (!inspect) throw new ChannelHttpError(409, "host_runtime_inspection_unsupported");
  const value = z.object({ id: z.string(), cwd: z.string().min(1) }).passthrough().safeParse(await inspect.call(host, runtimeId));
  if (!value.success || value.data.id !== runtimeId) throw new ChannelHttpError(409, "host_runtime_scope_mismatch");
  return value.data.cwd;
}
