import { randomUUID } from "node:crypto";
import { preflightMessage, type OutboundGuard } from "./outbound.js";
import { SendMessageRequest, TaskState } from "@a2a-js/sdk";
import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import { notificationId, replyDeliveryId, type ChannelInput, type CommunicationCore, type OwnerRoute, type SendState } from "../communication/core.js";
import type { DurableStore } from "../communication/store.js";
import { ChannelHttpError } from "../http.js";
import type { HostAdmission, HostPort, HostRun, HostStartInput, NativeSessionInput } from "./host.js";
import { fileName } from "./link-files.js";
import { HttpAgentHost, runtimeWorkingDirectory } from "./host.js";
import { DEFAULT_SETTINGS, nativeSessionId, type ExecutionSession, type RunBinding } from "./host-worker.js";
import { digest, key } from "./protocol.js";
import { CliWork, WorkError } from "./work.js";
import { jsonObject, type WorkInput, type WorkSender } from "./delivery.js";
import { closeRequest, createRequest, displaySchema, expireRequests, ownerRequestSchema, requestCardId, requestDeliveryId,
  type OwnerRequestInput, type WorkDisplay } from "../ledger/requests.js";
import { AgentLedger, legacySession, type CardKind } from "../ledger/ledger.js";
import type { CardOrigin, CardView } from "../ledger/control.js";
import { personId } from "../ledger/registry.js";
import { WEB_CONNECTION } from "../ledger/surfaces.js";
import { ATTACHMENT_LIMITS, quotedUploads, type MessageAttachment } from "../ledger/blobs-hub.js";

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/);
const settingsSchema = z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,63}$/), z.json())
  .refine(value => Object.keys(value).length <= 16 && Buffer.byteLength(JSON.stringify(value)) <= 4096, "settings_too_large");
const admissionSchema = z.object({ kind: z.enum(["owner", "delegation", "schedule"]), owner: z.string().min(1), agentId: z.string().min(1), reference: z.string().min(1),
  expiresAt: z.iso.datetime().optional(), maxToolCalls: z.number().int().min(0).max(1_000_000).optional(),
  toolGrants: z.object({ business: z.boolean().optional(), feishu: z.boolean().optional(),
    connectedApps: z.object({ connections: z.array(z.string().min(1)).max(100), operations: z.array(z.string().min(1)).max(1000).optional() }).strict().optional(),
  }).strict().optional(),
}).strict();
const replySchema = z.object({ connectionId: z.string().min(1).max(160).optional() }).strict();
const senderSchema = z.object({ kind: z.literal("agent"), id: identifier, name: z.string().trim().min(1).max(200) }).strict();
export interface WorkSessionSubmission {
  eventId: string; sessionId?: string | undefined; input: string; admission: HostAdmission;
  /** Optional client idempotency key from web/thread composer so LedgerClient settles optimistic sends by exact key. */
  clientKey?: string | undefined;
  replyTo?: string | undefined;
  replySegment?: { id: string; text: string } | undefined;
  retryOfTurnId?: string | undefined;
  /** Owner turns only. Unbound web upload IDs and, separately, a message in the owner's main chat to quote. */
  /** Ids staged for this destination and delegation reference. */
  delegatedAttachments?: string[];
  attachments?: string[] | undefined;
  attachmentSource?: string | string[] | undefined;
  context?: unknown | undefined; inputItems?: Record<string, unknown>[] | undefined; settings?: Record<string, unknown> | undefined; mode?: "turn" | "compact" | undefined;
  /**
   * Answer the owner: the turn's answer, notices and cards go to the owner as a channel turn's do. Only for the owner
   * conversation (`openOwnerConversation`). `connectionId` follows the rule of `deliver`: omitted, the connection the owner
   * was last on; `web`, the transcript only; a notify connection, the transcript and a push; another connection, the
   * owner's conversation on it.
   */
  reply?: { connectionId?: string | undefined } | undefined;
  /**
   * Who the input is from when it is another agent's message. It is recorded as the sender of the input event and
   * told to the model as `from` of the delivery. Only for delegated and scheduled work: the owner's own work
   * is the owner's.
   */
  sender?: WorkSender | undefined;
  /**
   * `input` is the text of a JSON object. Its members are delivered to the model beside `from` in place of `message`.
   * Only for delegated and scheduled work.
   */
  json?: true | undefined;
  /**
   * What to show for this input: a JSON object the product defines, at most 64,000 bytes serialized. For example the
   * message as its sender wrote it, when `input` is the text written for the model. It is recorded on the input event
   * and returned by the web chat API as the event's `display`. Router does not interpret it, and it never reaches the
   * model: it is no part of the input, the context, the admission or the Host request. Like every other member it
   * belongs to the submission, so the same `eventId` with another `display` is `work_event_id_reused`.
   */
  display?: WorkDisplay | undefined;
}
/**
 * Where a turn that answers the owner sends its answer, and what became of that send. `pending` until the answer is
 * recorded; `web`: recorded on the transcript, which is its delivery; `suppressed`: recorded only, because the owner
 * has no conversation on the named connection (`error`); otherwise the state of the send on `connectionId`.
 */
export interface WorkReplyReceipt { connectionId: string; state: "pending" | "web" | "suppressed" | SendState; externalId: string | null; error: string | null }
interface SessionMetadata { createdAt: string; title?: string; parentSessionId?: string; archived?: boolean; }
/** What a routed output reports about its route: the connection, whether that is a push, and why it is only recorded. */
interface RouteFacts { connectionId: string; push?: boolean; error?: string }
interface WorkEvent { eventId: string; sessionId: string; hash: string; taskId: string; reply?: RouteFacts; }
interface RequestRecord { hash: string; cardId: string; route: RouteFacts; expiresAt: string | null }
export type { OwnerRequestInput, WorkDisplay } from "../ledger/requests.js";
export type { WorkSender } from "./delivery.js";
/** An owner request as the product reads it (`WorkSessions.request`). */
export interface OwnerRequestResult {
  eventId: string; cardId: string; sessionId: string; expiresAt: string | null;
  /** `expired`: nobody answered before `expiresAt`, or the owner cleared the conversation. `withdrawn`: `withdrawRequest`. */
  status: "pending" | "answered" | "expired" | "withdrawn";
  /** The `id` of the chosen choice, when answered. */
  choice?: string;
  /** The person who answered, and where. */
  answeredBy?: string; surface?: "web" | "channel";
  settledAt?: string;
  /** Where the card was sent beside the transcript, and what became of that send. */
  delivery: WorkReplyReceipt;
}
/** One entry of `WorkSessions.settlements`: a work event whose turn ended, or an owner request that was closed. */
export type Settlement = { seq: number; settledAt: string } & ({ kind: "work"; event: WorkEventResult } | { kind: "request"; request: OwnerRequestResult });
/** A card of a work event's turn that waits for the owner: an approval or question its run asked. */
export interface WorkPendingCard {
  cardId: string;
  /** The web chat that shows the card and takes its answer: `dm:<agentId>` for the owner conversation, else `obs:<agentId>:<sessionId>`. */
  chatId: string;
  kind: CardKind; text: string; choices: CardView["choices"]; deadlineAt: string | null;
  origin?: CardOrigin;
}
export interface WorkEventResult {
  eventId: string; taskId: string; sessionId: string; status: string; answer: string;
  outputAttachments?: MessageAttachment[];
  runId?: string; error?: string; outcomeUnknown: boolean;
  /** Present while the turn waits for the owner to answer; the turn continues when every card is answered or closed. */
  pendingCards?: WorkPendingCard[];
  /** Present for a submission with `reply`. */
  reply?: WorkReplyReceipt;
}
const routeFacts = (route: OwnerRoute, requested: string | undefined): RouteFacts =>
  route.push ? { connectionId: route.push, push: true } : route.error ? { connectionId: requested ?? route.connectionId, error: route.error } : { connectionId: route.connectionId };
export interface WorkSessionWaitOptions {
  after?: string | undefined; timeoutMs?: number | undefined; signal?: AbortSignal | undefined;
  /** Trusted tool-execution context. Never accept these fields from model input. */
  waitingRunId?: string | undefined; waitingReference?: string | undefined; waitingCallId?: string | undefined;
}
export interface WorkDependencyWait {
  runId: string; reference: string; callId: string; taskIds: string[]; deadlineAt: number; reserve: boolean;
}

/** One agent's authenticated embedding boundary. Callers must authenticate the owner before
 * obtaining this object. Model text and channel ingress never have access to this port. */
export function turnStatus(status: string) {
  return status === "cancelled" ? "canceled" : status;
}
export function turnEnded(status: string) {
  return ["completed", "failed", "canceled", "rejected", "unknown"].includes(turnStatus(status));
}

export class WorkSessions {
  private channelForks: Promise<void> = Promise.resolve();
  constructor(readonly agentId: string, readonly owner: string, readonly runtimeId: string,
    readonly instanceId: string, readonly store: DurableStore, readonly work: CliWork,
    readonly host: HostPort, readonly communication: CommunicationCore,
    private readonly validate: () => void = () => {},
    private readonly dependencyWait?: (input: WorkDependencyWait) => () => void,
    private readonly guard?: OutboundGuard,
    private readonly steering?: Pick<import("../ledger/control.js").LedgerControl,"steer">) {
    // A work event's turn ended: recorded with the task's terminal state, in the same transaction (`settlements`).
    work.settled = (task) => {
      const ledger = AgentLedger.open(this.store), inputId = ledger.inputForTurn(task.id);
      if (!inputId?.startsWith("work:") || !this.store.get("work_session_inputs", task.id)) return;
      ledger.settle("work", inputId.slice("work:".length));
      // Routed work is finalized by publishResults. Internal work can end without ever reaching a worker.
      if (!ledger.turn(task.id)?.replyRoute && (task.status?.state === TaskState.TASK_STATE_CANCELED || task.status?.state === TaskState.TASK_STATE_FAILED))
        ledger.turnState(task.id, task.status.state === TaskState.TASK_STATE_CANCELED ? "canceled" : "failed", { agentId: this.agentId });
    };
  }

  private async forward<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (error instanceof ChannelHttpError) {
        const native = error.nativeError as { code?: unknown } | undefined;
        if (native?.code === -32601) throw new WorkError("native_method_unsupported", 409, error.nativeError);
        if (native?.code === -32600 || native?.code === -32602) throw new WorkError("native_request_invalid", 400, error.nativeError);
        if ([400, 401, 403, 404, 409, 413, 422].includes(error.status)) throw new WorkError(error.code, error.status, error.nativeError);
        if (error.nativeError !== undefined) throw new WorkError("native_request_failed", 502, error.nativeError);
      }
      if (error instanceof WorkError) throw error;
      throw new WorkError("host_request_failed", 502);
    }
  }

  list() {
    this.validate();
    const grouped = new Map<string, ReturnType<WorkSessions["runSummary"]>[]>();
    for (const { value } of this.store.runs.summaries()) {
      const runs = grouped.get(value.contextId) ?? [];
      runs.push(this.runSummary(value));
      grouped.set(value.contextId, runs);
    }
    return this.store.documents<ExecutionSession>("execution_sessions", "list",
      "SELECT id,value FROM documents WHERE collection='execution_sessions' ORDER BY rowid")
      .map(({ id, value }) => this.describe(id, value, grouped.get(id) ?? []));
  }
  private runSummary(run: Pick<RunBinding, "taskId" | "runId" | "phase" | "error">) {
    return { taskId: run.taskId, runId: run.runId ?? null, phase: run.phase, error: run.error ?? null };
  }
  private describe(sessionId: string, binding: ExecutionSession, runs: ReturnType<WorkSessions["runSummary"]>[]) {
    const metadata = this.store.get<SessionMetadata>("work_sessions", sessionId);
    return { sessionId, runtimeId: binding.runtimeId, ...metadata, ownerConversation: Boolean(this.ownerInput(sessionId)), runs };
  }
  getSession(sessionId: string) {
    return this.describe(sessionId, this.binding(sessionId), this.store.runs.byContext(sessionId).map(({ value }) => this.runSummary(value)));
  }
  sessionForRun(runId: string) {
    this.validate();
    for (const { value } of this.store.runs.byRun(runId)) {
      if (this.store.get("execution_sessions", value.contextId))
        return { sessionId: value.contextId, taskId: value.taskId, ownerConversation: Boolean(this.ownerInput(value.contextId)) };
    }
  }
  hasSession(sessionId: string) {
    this.validate();
    return Boolean(this.store.get("execution_sessions", sessionId));
  }
  hasActiveRuns() {
    this.validate();
    return this.store.runs.active();
  }
  private ownerInput(sessionId: string): ChannelInput | undefined { return this.ownerInputs(sessionId)[0]; }
  /** The session's owner messages that became turns, newest first. */
  private ownerInputs(sessionId: string): ChannelInput[] {
    return this.communication.sessionInputs(sessionId).filter(input => this.communication.isOwnerInput(input));
  }
  private get ownerSession(): string { return legacySession(this.agentId, "owner-main"); }
  private hostSession(contextId: string): string { return nativeSessionId(this.store, this.agentId, this.instanceId, contextId); }
  /**
   * The agent's owner conversation: the one session every owner channel shares. It exists after this call even when
   * the owner has never written, as the session an owner message would have opened: the same ledger session (the
   * agent's writable chat in the web), the same Host session and so the same native thread, with the definition an
   * owner turn gives it. A later owner message continues it.
   */
  openOwnerConversation(): { sessionId: string } {
    this.validate();
    const sessionId = this.ownerSession, ledger = AgentLedger.open(this.store);
    ledger.atomic(() => {
      ledger.ensureSession(sessionId, "owner_main", "owner-main");
      // The session and its current window (a reset opens another context).
      for (const contextId of new Set([sessionId, ledger.contextFor(sessionId)])) {
        if (this.store.get("execution_sessions", contextId)) continue;
        this.store.set("execution_sessions", contextId, { sessionId: this.hostSession(contextId), runtimeId: this.runtimeId, channelTools: true } satisfies ExecutionSession);
        this.store.set("work_sessions", contextId, { createdAt: new Date().toISOString() } satisfies SessionMetadata);
      }
    });
    return { sessionId };
  }
  /**
   * Continue the owner conversation in a new window, as the owner's own reset does (ADR 0005 16.3): the transcript
   * stays one history with a divider, and the next turn opens a new Host session with the product's current
   * instructions and tools. For a product whose session definition changed. It cancels nothing: a conversation with a
   * turn that still runs or an input that waits is refused (`session_busy`), and the product tries again later.
   * `null` when the owner conversation does not exist yet.
   */
  resetOwnerConversation(): { window: number } | null {
    this.validate();
    const sessionId = this.ownerSession, ledger = AgentLedger.open(this.store);
    if (!ledger.session(sessionId)) return null;
    return ledger.atomic(() => {
      const busy = ledger.busy(sessionId);
      if (busy.activeTurns.length || busy.queuedInputs.length) throw new WorkError("session_busy", 409);
      return { window: ledger.reset(sessionId).window };
    });
  }
  /** Record a work opening without enqueueing a turn. A previously forked
   * binding survives this operation. A replay must name the same opening. */
  openTranscript(input: { sessionId: string; eventId: string; text: string; display: Record<string, unknown> }) {
    this.validate();
    const { sessionId, eventId, text } = input;
    identifier.parse(sessionId); identifier.parse(eventId);
    const display = displaySchema.parse(input.display);
    const ledger = this.communication.ledger, idempotencyKey = "opening:" + eventId;
    return ledger.atomic(() => {
      const previous = ledger.eventByKey(sessionId, idempotencyKey);
      if (previous) {
        if (previous.body.text !== text) throw new WorkError("work_event_id_reused", 409);
        return previous;
      }
      if (sessionId === this.ownerSession || ledger.session(sessionId)) throw new WorkError("target_session_exists", 409);
      ledger.ensureSession(sessionId, "work", "work:" + sessionId);
      if (!this.store.get("execution_sessions", sessionId)) {
        this.store.set("execution_sessions", sessionId, { sessionId: this.hostSession(sessionId), runtimeId: this.runtimeId } satisfies ExecutionSession);
        this.store.set("work_sessions", sessionId, { createdAt: new Date().toISOString() } satisfies SessionMetadata);
      }
      return ledger.append(sessionId, { kind: "message", role: "user", senderType: "agent", senderId: this.agentId,
        idempotencyKey, body: { text, origin: "work", display } }).event;
    });
  }
  /** A channel turn finishes when its result has been published. */
  turnEnded(taskId: string) {
    this.validate();
    const input = this.communication.input(taskId);
    return input ? input.state === "done" : turnEnded(this.work.inspect(taskId).status);
  }
  validateTarget(sessionId: string) {
    this.binding(sessionId);
    if (!this.ownerInput(sessionId)) throw new WorkError("notification_requires_owner_conversation", 403);
    return { sessionId, ownerConversation: true as const };
  }
  private binding(sessionId: string) {
    this.validate(); identifier.parse(sessionId);
    const binding = this.store.get<ExecutionSession>("execution_sessions", sessionId);
    if (!binding) throw new WorkError("session_not_found", 404);
    return binding;
  }
  private reserve(sessionId: string) {
    identifier.parse(sessionId);
    if (!this.store.get<ExecutionSession>("execution_sessions", sessionId)) {
      this.store.set("execution_sessions", sessionId, { sessionId: this.hostSession(sessionId), runtimeId: this.runtimeId } satisfies ExecutionSession);
      this.store.set("work_sessions", sessionId, { createdAt: new Date().toISOString() } satisfies SessionMetadata);
    }
    return this.binding(sessionId);
  }
  get supportsAttachments(): boolean { return this.communication.ownerUploads?.ownerId === this.owner; }

  private recipient(reference: string) {
    identifier.parse(reference);
    return { ownerId:this.owner, personId:"delegation:" + digest([this.owner,this.agentId,reference]) };
  }

  /** Product-only API. The embedding product authorizes the pair and obtains both session handles. */
  private destination(target: WorkSessions, reference: string) {
    this.validate(); target.validate();
    const uploads = this.communication.ownerUploads;
    if (!uploads || this.owner !== target.owner || uploads.ownerId !== this.owner ||
        target.communication.ownerUploads?.service !== uploads.service)
      throw new WorkError("work_attachment_admission_mismatch",403);
    return { service:uploads.service, recipient:target.recipient(reference) };
  }
  shareResult(eventId: string, target: WorkSessions, reference: string, ids: string[]) {
    const {service,recipient} = this.destination(target,reference);
    const result = this.get(eventId);
    const final = this.communication.ledger.turn(result.taskId)?.finalEventId;
    if (!final || result.status !== "completed" || !ids.every(id => result.outputAttachments?.some(item => item.attachmentId === id)))
      throw new WorkError("attachment_not_found",404);
    return service.share(this.owner,this.agentId,final,ids,recipient.personId);
  }
  /** Re-delegate a live event attachment visible to this exact running conversation. */
  shareAttachment(runId: string, attachmentId: string, target: WorkSessions, reference: string) {
    const { service, recipient } = this.destination(target, reference);
    const binding = this.store.runs.byRun(runId)
      .find(({ value }) => value.phase === "running" && value.runId === runId)?.value;
    if (!binding || this.work.inspect(binding.claimId).cancelRequested)
      throw new WorkError("attachment_export_denied", 403);
    const ledger = this.communication.ledger;
    const turn = ledger.turn(binding.taskId);
    const row = ledger.store.db.prepare("SELECT event_id FROM ledger_attachments WHERE attachment_id=?").get(attachmentId);
    const event = row && ledger.event(String(row.event_id));
    const origin = turn?.originEventId && ledger.event(turn.originEventId);
    if (!turn || !origin || !event || event.body.redacted || origin.body.redacted)
      throw new WorkError("attachment_not_found", 404);
    const quotes = (input: typeof event) => quotedUploads(ledger, input.body.attachmentSource)
      .some(file => file.attachmentId === attachmentId);
    if (event.sessionKey !== turn.sessionKey && !quotes(origin) &&
        !ledger.acceptedSteers(turn.turnId, personId(this.owner)).some(quotes))
      throw new WorkError("attachment_not_found", 404);
    return service.share(this.owner, this.agentId, event.eventId, [attachmentId], recipient.personId)[0]!;
  }
  async stageFile(runId:string, path:string, contentType:string, target:WorkSessions, reference:string) {
    const {service,recipient} = this.destination(target,reference);
    if (!(this.host instanceof HttpAgentHost) || !/^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,96}$/.test(contentType))
      throw new WorkError("attachment_export_denied",403);
    const binding = this.store.runs.byRun(runId).find(({value}) => value.phase === "running" && value.runId === runId);
    if (!binding || this.work.inspect(binding.value.claimId).cancelRequested) throw new WorkError("attachment_export_denied",403);
    const name = fileName(path.split("/").at(-1) ?? "");
    await target.host.preflightFiles?.([]);
    const {body,size} = await this.host.exportAttachment(this.runtimeId,runId,path);
    try { return await service.upload(recipient,body,{name,size,contentType}); }
    finally { body.destroy(); }
  }
  discardDelegation(reference: string, ids: string[]) {
    this.validate();
    this.communication.ownerUploads?.service.discard(this.recipient(reference), ids);
  }
  async preflightDelegation(reference:string, ids:string[]) {
    const uploads = this.communication.ownerUploads;
    if (!uploads || uploads.ownerId !== this.owner || !ids.length || ids.length > ATTACHMENT_LIMITS.perMessage || new Set(ids).size !== ids.length)
      throw new WorkError("work_attachment_admission_mismatch",403);
    const files = uploads.service.preview(this.recipient(reference),ids);
    await this.host.preflightFiles?.(files);
    return files;
  }

  private retryFiles(input: WorkSessionSubmission): MessageAttachment[] {
    if (!input.retryOfTurnId) return [];
    const ledger = this.communication.ledger, turn = ledger.turn(input.retryOfTurnId);
    const origin = turn?.originEventId && ledger.event(turn.originEventId);
    if (!turn || turn.admission !== "work" || turn.sessionKey !== input.sessionId || !origin ||
        origin.senderType !== "person" || origin.senderId !== personId(this.owner) || origin.body.redacted ||
        input.admission.kind !== "owner" || input.attachments?.length || input.attachmentSource)
      throw new WorkError("retry_not_allowed", 403);
    const files = quotedUploads(ledger, origin.body.attachmentSource);
    if (origin.body.attachmentSource && !files.length) throw new WorkError("attachment_not_found", 422);
    if (Array.isArray(origin.body.attachments)) files.push(...origin.body.attachments as MessageAttachment[]);
    return files;
  }

  /** Bind new uploads exactly once. Quoted files retain their original binding and count towards the same limits. */
  private withUploads(input: WorkSessionSubmission, enqueue: (files: MessageAttachment[]) => void) {
    const delegated = input.delegatedAttachments?.length;
    if (delegated && (input.admission.kind !== "delegation" || input.attachments?.length || input.attachmentSource || input.retryOfTurnId))
      throw new WorkError("work_attachment_admission_mismatch",403);
    const ids = delegated ? input.delegatedAttachments! : input.attachments ?? [];
    const copies = this.retryFiles(input);
    if (copies.length) {
      const uploads = this.communication.ownerUploads;
      if (!uploads || uploads.ownerId !== this.owner) throw new WorkError("attachments_unsupported", 422);
      const files = uploads.service.copyBound(this.owner, this.agentId, copies);
      try { enqueue(files); }
      catch (error) { uploads.service.releaseAgent(this.owner, this.agentId, files.map(file => file.attachmentId)); throw error; }
      return;
    }
    if (!ids.length && !input.attachmentSource) return enqueue([]);
    if (!delegated && input.admission.kind !== "owner") throw new WorkError("work_attachment_admission_mismatch", 403);
    const uploads = this.communication.ownerUploads;
    if (!uploads || uploads.ownerId !== this.owner || input.mode === "compact") throw new WorkError("attachments_unsupported", 422);
    const ledger = this.communication.ledger;
    const quoted = input.attachmentSource ? quotedUploads(ledger, input.attachmentSource) : [];
    if (input.attachmentSource && !quoted.length) throw new WorkError("attachment_not_found", 422);
    if (ids.length + quoted.length > ATTACHMENT_LIMITS.perMessage) throw new WorkError("too_many_attachments", 422);
    const owner = delegated ? this.recipient(input.admission.reference) : { ownerId: this.owner, personId: personId(this.owner) }, target = { agentId: this.agentId };
    const files = uploads.service.reserve(owner, ids, target);
    try {
      if ([...quoted, ...files].reduce((sum, file) => sum + file.size, 0) > ATTACHMENT_LIMITS.messageBytes)
        throw new WorkError("attachments_too_large", 413);
      enqueue(files);
    } catch (error) {
      if (files.length) uploads.service.abort(this.owner, ids, target);
      throw error;
    }
    uploads.service.commit(owner, ids);
  }
  submit(input: WorkSessionSubmission) { return this.enqueue(input); }
  async queueSteer(event: import("../ledger/ledger.js").LedgerEvent, duplicate: boolean) {
    const eventId = "steer-" + event.eventId;
    await this.enqueue({ eventId, sessionId: event.sessionKey, input: String(event.body.text ?? ""),
      admission: { kind: "owner", owner: this.owner, agentId: this.agentId, reference: eventId },
      ...(duplicate && { context: { possibleDuplicate: true } }),
    }, event.eventId);
  }

  private async enqueue(input: WorkSessionSubmission, steerEvent?: string): Promise<WorkEventResult> {
    this.validate(); identifier.parse(input.eventId);
    admissionSchema.parse(input.admission);
    if (input.admission.agentId !== this.agentId || input.admission.owner !== this.owner || !input.admission.reference)
      throw new WorkError("work_admission_scope_mismatch", 403);
    const { clientKey: _transportKey, display: _display, ...intent } = input;
    const hash = digest(intent), existing = this.store.get<WorkEvent>("work_session_events", input.eventId);
    if (existing) {
      if (existing.hash !== hash && existing.hash !== digest(input)) throw new WorkError("work_event_id_reused", 409);
      return this.get(input.eventId);
    }
    if (input.admission.expiresAt && Date.parse(input.admission.expiresAt) <= Date.now()) throw new WorkError("work_admission_expired", 403);
    if (input.admission.kind === "schedule" && !input.admission.toolGrants) throw new WorkError("scheduled_work_grants_required", 403);
    const sessionId = input.sessionId ?? `w-${digest(key(this.agentId, input.eventId)).slice(0, 40)}`;
    const reply = input.reply === undefined ? undefined : replySchema.parse(input.reply);
    const sender = input.sender === undefined ? undefined : senderSchema.parse(input.sender);
    if (sender && input.admission.kind === "owner") throw new WorkError("work_sender_admission_mismatch", 403);
    if (input.json && (input.admission.kind === "owner" || !jsonObject(input.input))) throw new WorkError("work_input_not_delivered_json", 400);
    const display = input.display === undefined ? undefined : displaySchema.parse(input.display);
    if (reply) {
      if (sessionId !== this.ownerSession) throw new WorkError("reply_requires_owner_conversation", 403);
      if (input.mode === "compact") throw new WorkError("compaction_reply_unsupported", 400);
      if (reply.connectionId !== undefined && reply.connectionId !== WEB_CONNECTION && !this.communication.connected(reply.connectionId))
        throw new WorkError("delivery_connection_not_found", 404);
    }
    if (input.delegatedAttachments?.length) {
      if (input.admission.kind !== "delegation") throw new WorkError("work_attachment_admission_mismatch",403);
      await this.preflightDelegation(input.admission.reference,input.delegatedAttachments);
      this.validate();
      const prior = this.store.get<WorkEvent>("work_session_events",input.eventId);
      if (prior) {
        if (prior.hash !== hash) throw new WorkError("work_event_id_reused",409);
        return this.get(input.eventId);
      }
    }
    if ((this.guard || this.host.preflightFiles) && input.admission.kind === "owner") {
      const uploads = this.communication.ownerUploads, ids = input.attachments ?? [];
      const files: MessageAttachment[] = steerEvent ? await this.communication.eventFiles(steerEvent)
        : input.attachmentSource ? quotedUploads(this.communication.ledger, input.attachmentSource) : this.retryFiles(input);
      if (input.attachmentSource && !files.length) throw new WorkError("attachment_not_found", 422);
      if (ids.length + files.length > ATTACHMENT_LIMITS.perMessage) throw new WorkError("too_many_attachments", 422);
      if (ids.length || files.length) {
        if (!uploads || uploads.ownerId !== this.owner) throw new WorkError("attachments_unsupported", 422);
        files.push(...uploads.service.preview({ ownerId: this.owner, personId: personId(this.owner) }, ids));
        if (files.reduce((n, file) => n + file.size, 0) > ATTACHMENT_LIMITS.messageBytes) throw new WorkError("attachments_too_large", 413);
      }
      if (files.length) await this.host.preflightFiles?.(files);
      const attachments = this.host.preflightFiles ? [] : await Promise.all(files.map(file => uploads!.service.readMedia(this.owner, file)));
      if (this.guard) await preflightMessage(this.guard, { admission: input.admission, input: input.input, ...(attachments.length ? { attachments } : {}) });
      this.validate();
      const prior = this.store.get<WorkEvent>("work_session_events", input.eventId);
      if (prior) {
        if (prior.hash !== hash && prior.hash !== digest(input)) throw new WorkError("work_event_id_reused", 409);
        return this.get(input.eventId);
      }
    }
    // Work in the owner conversation never opens it as anything else, whether or not the owner has written yet.
    if (sessionId === this.ownerSession) this.openOwnerConversation();
    // A ledger session that was reset (ADR 0005 16.3) runs new work in its current window's execution context.
    const contextId = AgentLedger.open(this.store).contextFor(sessionId);
    // Existing owner chats retain their native catalog, but this work has no channel reply route.
    // The execution handler denies channel tools without a separately admitted channel message.
    if (contextId !== sessionId && !this.store.get<ExecutionSession>("execution_sessions", contextId) && this.ownerInput(sessionId))
      this.store.set("execution_sessions", contextId, { sessionId: this.hostSession(contextId), runtimeId: this.runtimeId, channelTools: true } satisfies ExecutionSession);
    if (this.store.get<SessionMetadata>("work_sessions", sessionId)?.archived) throw new WorkError("session_archived", 409);
    // Frozen at submission, as a channel turn's reply route is frozen at receipt.
    const route = reply ? this.communication.ownerRoute(sessionId, reply.connectionId) : undefined;
    if (steerEvent) {
      const origin = this.communication.ledger.event(steerEvent);
      if (!origin || origin.body.redacted || origin.sessionKey !== sessionId ||
          this.communication.ledger.session(sessionId)?.window !== origin.window) throw new WorkError("steer_expired", 409);
    }
    this.withUploads(input, files => this.work.submit(SendMessageRequest.fromJSON({ message: {
      messageId: `work-event-${digest(key(this.agentId, input.eventId))}`, contextId,
      role: input.admission.kind === "owner" ? "ROLE_USER" : "ROLE_AGENT", parts: [{ text: input.input }],
    }, configuration: { returnImmediately: true } }), {
      sender: `product:${this.agentId}`, room: `work:${sessionId}`, approved: true,
    }, task => {
      const binding = this.reserve(contextId);
      this.store.set("work_session_inputs", task.id, { sessionId: binding.sessionId, runtimeId: binding.runtimeId,
        instructions: "", input: input.input, admission: input.admission,
        ...(input.context === undefined ? {} : { context: input.context }),
        ...(input.inputItems ? { inputItems: input.inputItems } : {}),
        ...(input.settings ? { settings: input.settings } : {}), ...(input.mode ? { mode: input.mode } : {}),
        ...(sender ? { sender } : {}),
        ...(input.json ? { json: true as const } : {}),
      } satisfies WorkInput);
      this.store.set("work_session_events", input.eventId, { eventId: input.eventId, sessionId, taskId: task.id, hash,
        ...(route ? { reply: routeFacts(route, reply!.connectionId) } : {}) } satisfies WorkEvent);
      this.record({ ...input, sender, display }, sessionId, task.id, files, route, steerEvent);
    }));
    return this.get(input.eventId);
  }
  /**
   * ADR 0005 6.7: the submitted input and its turn, in the target or a fresh work session, with the admission. With an
   * owner route (ADR 20.2) the input keeps it, and the turn answers along it. `display` is kept here only: on the event.
   */
  private record(input: WorkSessionSubmission, sessionId: string, taskId: string, files: MessageAttachment[], route?: OwnerRoute, steerEvent?: string) {
    const ledger = AgentLedger.open(this.store);
    ledger.atomic(() => {
      const kind = input.admission.kind === "owner" ? "work" : input.admission.kind;
      if (sessionId === this.ownerSession) ledger.ensureSession(sessionId, "owner_main", "owner-main");
      else ledger.ensureSession(sessionId, kind, `${kind}:${sessionId}`);
      const owner = input.admission.kind === "owner", sender = input.sender;
      if (steerEvent) ledger.updateSteer(steerEvent, "queued", { turnId: taskId });
      const event = steerEvent ? ledger.event(steerEvent)! : ledger.append(sessionId, { kind: "message", role: "user", senderType: owner ? "person" : sender ? "agent" : "system",
        senderId: owner ? personId(this.owner) : sender ? sender.id : input.admission.kind, idempotencyKey: `work:${input.eventId}`, turnId: taskId,
        ...(route?.conversationId ? { conversationId: route.conversationId } : {}),
        body: { text: input.input, origin: owner ? "work" : input.admission.kind, reference: input.admission.reference,
          ...(input.retryOfTurnId ? { possibleDuplicate: true } : {}),
          ...(input.clientKey ? { clientKey: input.clientKey } : {}),
          ...(input.replyTo ? { replyTo: input.replyTo, replySegment: input.replySegment } : {}),
          ...(files.length ? { attachments: files } : {}),
          ...(input.attachmentSource ? { attachmentSource: input.attachmentSource } : {}),
          ...(sender ? { sender: { kind: sender.kind, id: sender.id, name: sender.name } } : {}),
          ...(input.display ? { display: input.display } : {}) } }).event;
      if (files.length) this.communication.ownerUploads!.service.writeLedger(ledger, files, event.eventId);
      ledger.queueInput(`work:${input.eventId}`, sessionId, event.eventId, undefined, route ? { route } : {});
      ledger.updateInput(`work:${input.eventId}`, "started", { turnId: taskId });
      ledger.ensureTurn({ turnId: taskId, sessionKey: sessionId, admission: kind, originEventId: event.eventId, originConversationId: route?.conversationId ?? null,
        replyRoute: route ? { connectionId: route.connectionId, target: route.target, messageId: route.messageId, data: route.data } : null });
      ledger.turnState(taskId, "queued", { agentId: this.agentId });
    });
  }
  /**
   * What became of routed output: `deliveryId` is its channel send, `ref` the reference of its push, and `recorded`
   * says its event is on the transcript.
   */
  private receipt(facts: RouteFacts, deliveryId: string, ref: string, recorded: boolean): WorkReplyReceipt {
    const none = { externalId: null, error: null };
    if (!recorded) return { connectionId: facts.connectionId, state: "pending", ...none };
    if (facts.error) return { connectionId: facts.connectionId, state: "suppressed", externalId: null, error: facts.error };
    // A push that was not queued (an empty or canceled answer) leaves the transcript as the delivery.
    const sent = this.communication.sent(facts.push ? notificationId(ref, facts.connectionId) : deliveryId);
    return sent ? { connectionId: facts.connectionId, ...sent } : { connectionId: facts.connectionId, state: "web", ...none };
  }
  lookup(eventId: string): WorkEventResult | null {
    this.validate();
    return this.store.get("work_session_events", eventId) ? this.get(eventId) : null;
  }
  get(eventId: string): WorkEventResult {
    this.validate();
    const event = this.store.get<WorkEvent>("work_session_events", eventId);
    if (!event) throw new WorkError("work_event_not_found", 404);
    const task = this.work.inspect(event.taskId), native = this.store.get<HostRun>("execution_results", event.taskId);
    const run = this.store.runs.latestForTask(event.taskId);
    const ledger = this.communication.ledger, chatId = ledger.session(event.sessionId)?.kind === "owner_main" ? `dm:${this.agentId}` : `obs:${this.agentId}:${event.sessionId}`;
    const pendingCards = ledger.openCards({ turnId: event.taskId }).filter(card => card.source !== "router" && !card.answerKey).map((card): WorkPendingCard => {
      const body = (ledger.event(card.eventId)?.body.card ?? {}) as Partial<CardView>;
      return { cardId: card.cardId, chatId, kind: card.kind, text: body.text ?? "", choices: body.choices ?? [],
        deadlineAt: card.deadlineAt === null ? null : new Date(card.deadlineAt).toISOString(), ...(body.origin ? { origin: body.origin } : {}) };
    });
    const outputAttachments = this.store.get<MessageAttachment[]>("work_output_files",event.taskId);
    return { eventId, taskId: event.taskId, sessionId: event.sessionId,
      ...(outputAttachments?.length ? {outputAttachments} : {}),
      status: run?.phase === "unknown" ? "unknown" : turnStatus(task.status),
      answer: native?.answer ?? "", ...(run?.runId ? { runId: run.runId } : {}),
      ...(run?.error ? { error: run.error } : native?.outcome?.error ? { error: native.outcome.error } : {}),
      outcomeUnknown: run?.phase === "unknown" || native?.outcome?.outcomeUnknown === true,
      ...(pendingCards.length ? { pendingCards } : {}),
      // The answer is recorded when the channel core has published the turn's result.
      ...(event.reply ? { reply: this.receipt(event.reply, replyDeliveryId(event.taskId), `turn:${event.taskId}`,
        Boolean(AgentLedger.open(this.store).turn(event.taskId)?.finalEventId)) } : {}) };
  }
  async cancel(eventId: string) { const event = this.get(eventId); await this.work.cancel(event.taskId); return this.get(eventId); }
  read(sessionId: string) { return this.native(sessionId, { action: "read" }); }
  history(sessionId: string, options: { cursor?: string; limit?: number; itemsView?: "notLoaded" | "summary" | "full"; sortDirection?: "asc" | "desc" } = {}) {
    return this.native(sessionId, { action: "history", ...options });
  }
  async steer(sessionId: string, input: string, idempotencyKey: string = randomUUID(), attachments?: string[]) {
    const ledger = this.communication.ledger, control = this.steering;
    const binding = this.binding(sessionId);
    const run = this.store.runs.open().map(({ value }) => value)
      .find(run => run.sessionId === binding.sessionId && run.phase === "running" && run.runId);
    const person = personId(this.owner);
    const prior = ledger.eventByKey(sessionId, `web:${person}:${idempotencyKey}`);
    const turnId = prior?.body.targetTurn as string | undefined ?? run?.taskId;
    if (!turnId || !control) throw new WorkError("active_run_not_found", 404);
    await control.steer(sessionId, turnId, { personId: person, idempotencyKey, text: input, attachments });
  }
  /** Wait on durable Router observations; it does not wake a Host or hold the worker's dispatch loop. */
  async wait(eventIds: string[], options: WorkSessionWaitOptions = {}) {
    if (!eventIds.length || eventIds.length > 8 || new Set(eventIds).size !== eventIds.length) throw new WorkError("invalid_wait_targets", 400);
    const deadline = Date.now() + Math.max(0, Math.min(options.timeoutMs ?? 30_000, 60_000));
    const first = eventIds.map(id => this.get(id));
    const contextual = options.waitingRunId !== undefined || options.waitingReference !== undefined || options.waitingCallId !== undefined;
    const after = options.after ?? (contextual ? digest(first) : undefined);
    const finished = (data: WorkEventResult[]) => contextual && data.every(value => value.outcomeUnknown || turnEnded(value.status));
    let release: (() => void) | undefined;
    if (contextual) {
      if (!options.waitingRunId || !options.waitingReference || !options.waitingCallId) throw new WorkError("invalid_dependency_wait_context", 400);
      if (!this.dependencyWait) throw new WorkError("work_dependency_wait_unsupported", 409);
      release = this.dependencyWait({ runId: options.waitingRunId, reference: options.waitingReference, callId: options.waitingCallId,
        taskIds: first.map(value => value.taskId), deadlineAt: deadline, reserve: digest(first) === after && Date.now() < deadline && !finished(first) });
    }
    try {
      for (;;) {
        const data = eventIds.map(id => this.get(id)), cursor = digest(data);
        if (cursor !== after || Date.now() >= deadline || finished(data)) return { data, cursor };
        await sleep(Math.min(250, deadline - Date.now()), undefined, options.signal ? { signal: options.signal } : {});
      }
    } finally { release?.(); }
  }
  async native(sessionId: string, options: Omit<NativeSessionInput, "runtimeId" | "sessionId" | "targetSessionId" | "nativeSessionId">) {
    const binding = this.binding(sessionId);
    if (["list", "bindings", "adopt", "fork"].includes(options.action)) throw new WorkError("use_scoped_session_operation", 400);
    if (!this.host.nativeSessions) throw new WorkError("host_native_sessions_unsupported", 409);
    const result = await this.forward(() => this.host.nativeSessions!({ ...options, runtimeId: binding.runtimeId, sessionId: binding.sessionId }));
    if (["rename", "archive", "unarchive"].includes(options.action)) {
      const metadata = this.store.get<SessionMetadata>("work_sessions", sessionId) ?? { createdAt: new Date().toISOString() };
      this.store.set("work_sessions", sessionId, { ...metadata,
        ...(options.action === "rename" ? { title: options.name } : { archived: options.action === "archive" }) });
    }
    return result;
  }
  async fork(sessionId: string, targetSessionId: string, options: { entryId?: string | undefined; beforeEntryId?: string | undefined } = {}) {
    const binding = this.binding(sessionId); identifier.parse(targetSessionId);
    if (this.store.get("execution_sessions", targetSessionId)) throw new WorkError("target_session_exists", 409);
    if (!this.host.nativeSessions) throw new WorkError("host_native_sessions_unsupported", 409);
    const target = this.hostSession(targetSessionId);
    const result = await this.forward(() => this.host.nativeSessions!({ action: "fork", runtimeId: binding.runtimeId, sessionId: binding.sessionId, targetSessionId: target, ...options }));
    this.store.transaction(() => {
      this.store.set("execution_sessions", targetSessionId, { ...binding, sessionId: target });
      this.store.set("work_sessions", targetSessionId, { createdAt: new Date().toISOString(), parentSessionId: sessionId });
    });
    return { ...this.getSession(targetSessionId), native: result };
  }
  /** Internal channel dispatch only. Parent scope is derived by CommunicationCore, never supplied by model text. */
  prepareChannelSession(contextId: string, taskId: string): Promise<void> {
    if (!this.communication.input(taskId)?.forkFromContextId || this.store.get("execution_sessions", contextId)) return Promise.resolve();
    // Host serializes management operations on the source. Do not race first messages from sibling topics.
    const next = this.channelForks.then(() => this.prepareChannelFork(contextId, taskId));
    this.channelForks = next.catch(() => {});
    return next;
  }
  private async prepareChannelFork(contextId: string, taskId: string): Promise<void> {
    this.validate();
    const input = this.communication.input(taskId);
    // Later reset windows deliberately start fresh. Existing topic bindings are always resumed.
    if (!input?.forkFromContextId || input.source.scope !== "group" || contextId !== input.conversationId ||
      this.store.get("execution_sessions", contextId)) return;
    const parent = input.forkFromContextId;
    const previous = this.store.get("channel_session_forks", contextId);
    if (previous) throw new WorkError("channel_session_fork_unconfirmed", 409);
    if (!this.store.get("execution_sessions", parent)) return; // No previous native group context exists to inherit.
    // Host fork is not retry-idempotent. Persist intent before the request; an interrupted/uncertain fork must
    // be reconciled explicitly, rather than silently starting empty or forking twice with a different target.
    this.store.set("channel_session_forks", contextId, { parentSessionId: parent, state: "submitting" });
    try {
      await this.fork(parent, contextId);
      this.store.set("channel_session_forks", contextId, { parentSessionId: parent, state: "completed" });
    } catch (error) {
      this.store.set("channel_session_forks", contextId, { parentSessionId: parent, state: "unconfirmed" });
      throw error;
    }
  }
  async discover() {
    this.validate();
    if (!this.host.discoverRuntime) throw new WorkError("host_discovery_unsupported", 409);
    return this.forward(() => this.host.discoverRuntime!(this.runtimeId));
  }
  /** The runtime's description as its Host reports it, including the owner's allowed settings. No native handshake. */
  async inspect() {
    this.validate();
    if (!this.host.inspectRuntime) throw new WorkError("host_runtime_inspection_unsupported", 409);
    return this.forward(() => this.host.inspectRuntime!(this.runtimeId));
  }
  /** Native settings (model, effort, ...) sent with every turn of this agent that does not select its own. */
  defaultSettings(): Record<string, unknown> {
    this.validate();
    return this.store.get<Record<string, unknown>>(DEFAULT_SETTINGS, "default") ?? {};
  }
  /**
   * Replace the agent's default settings; an empty selection removes them. Host checks every value against the
   * runtime owner's allowed list when a turn starts, so a selection that is no longer allowed fails that turn openly.
   */
  setDefaultSettings(selection: Record<string, unknown>) {
    this.validate();
    const settings = settingsSchema.parse(selection);
    if (Object.keys(settings).length) this.store.set(DEFAULT_SETTINGS, "default", settings);
    else this.store.delete(DEFAULT_SETTINGS, "default");
    return settings;
  }
  private nativeRequest(method: string, params: Record<string, unknown> = {}, runtimeId = this.runtimeId) {
    this.validate();
    if (!this.host.nativeRequest) throw new WorkError("host_native_extension_unsupported", 409);
    return this.forward(() => this.host.nativeRequest!(runtimeId, method, params));
  }
  async skills(forceReload = false) {
    this.validate();
    const cwd = await this.forward(() => runtimeWorkingDirectory(this.host, this.runtimeId));
    return this.nativeRequest("skills/list", { forceReload, cwds: [cwd] });
  }
  async configureSkill(path: string, enabled: boolean) {
    const inventory = await this.skills(true) as { data?: Array<{ skills?: Array<{ path?: string }> }> };
    if (!inventory?.data?.some(entry => entry.skills?.some(skill => skill.path === path))) throw new WorkError("skill_not_in_runtime_catalog", 403);
    return this.nativeRequest("skills/config/write", { path, enabled });
  }
  memoryStatus() { return this.nativeRequest("memory/status"); }
  private async nativeBinding(sessionId: string) {
    const binding = this.binding(sessionId);
    if (!this.host.nativeSessions) throw new WorkError("host_native_sessions_unsupported", 409);
    const response = await this.forward(() => this.host.nativeSessions!({ runtimeId: binding.runtimeId, action: "bindings" })) as { bindings?: Array<{ sessionId: string; nativeSessionId: string }> };
    const native = response.bindings?.find(row => row.sessionId === binding.sessionId);
    if (!native) throw new WorkError("native_session_binding_not_found", 404);
    return { runtimeId: binding.runtimeId, nativeSessionId: native.nativeSessionId };
  }
  async memoryMode(sessionId: string, mode: "enabled" | "disabled") {
    const binding = await this.nativeBinding(sessionId);
    return this.nativeRequest("thread/memoryMode/set", { threadId: binding.nativeSessionId, mode: z.enum(["enabled", "disabled"]).parse(mode) }, binding.runtimeId);
  }
  async readMemory(sessionId: string) {
    const binding = await this.nativeBinding(sessionId);
    return this.nativeRequest("thread/memory/read", { threadId: binding.nativeSessionId }, binding.runtimeId);
  }
  /**
   * A schedule notice (ADR 16.6). It is always recorded on the target session, which is its web delivery. `connectionId`:
   * - omitted: delivered on the newest owner conversation whose connection still exists (follows the owner);
   * - `web`: recorded only (channels that notify the owner may still push it, as for every web-only notice);
   * - a notify connection (push): recorded and pushed there, whether or not a browser has the chat open;
   * - another connection: delivered on its newest owner conversation, or recorded only with the receipt
   *   `suppressed` / `no_conversation_on_connection` when the owner has none there.
   */
  deliver(input: { eventId: string; targetSessionId: string; text: string; connectionId?: string | undefined }) {
    this.validate(); identifier.parse(input.eventId); this.validateTarget(input.targetSessionId);
    const target = input.connectionId;
    if (target !== undefined && target !== WEB_CONNECTION && !this.communication.connected(target)) throw new WorkError("delivery_connection_not_found", 404);
    const hash = digest(input), prior = this.store.get<{ hash: string }>("work_session_deliveries", input.eventId);
    if (prior && prior.hash !== hash) throw new WorkError("delivery_event_id_reused", 409);
    if (!prior) this.store.transaction(() => {
      // The newest route that still exists: an owner-main session outlives the channels it came through.
      const inputs = this.ownerInputs(input.targetSessionId);
      const push = target !== undefined && this.communication.notifies(target);
      const chosen = target === undefined ? inputs.find(item => this.communication.connected(item.connectionId)) ?? inputs[0]!
        : inputs.find(item => item.connectionId === (push ? WEB_CONNECTION : target));
      const record = chosen ?? inputs[0]!, transcript = target !== undefined && (!chosen || target === WEB_CONNECTION);
      const options = { notice: `schedule:${input.eventId}`, ...(transcript ? { transcript: true } : {}), ...(push ? { push: target } : {}) };
      const deliveryId = this.communication.queueContent(record.taskId!, { text: input.text }, `work-event:${input.eventId}`, options);
      const receipt = push ? { push: digest(key(`schedule:${input.eventId}`, target, "notify")) }
        : target === WEB_CONNECTION ? { state: "web" } : transcript ? { state: "suppressed", error: "no_conversation_on_connection" } : {};
      this.store.set("work_session_deliveries", input.eventId, { hash, taskId: record.taskId!, deliveryId, ...receipt });
    });
    return this.lookupDelivery(input.eventId)!;
  }
  /**
   * Ask the owner (ADR 0005 20.3): a card with choices in the owner conversation that belongs to no run, for a decision
   * the product needs from the owner about something that happens elsewhere. It is shown and answered like a card of a
   * run, on the web and on the route `connectionId` selects (the rule of `deliver`); the first answer wins. The same
   * `eventId` returns the same request. It ends answered, `expired` at `expiresAt`, or `withdrawn`. `display` is a JSON
   * object for the web chat API (`card.display`), as for `submit`.
   */
  request(input: OwnerRequestInput): OwnerRequestResult {
    this.validate();
    const request = ownerRequestSchema.parse(input), target = request.connectionId;
    const hash = digest(request), prior = this.store.get<RequestRecord>("work_session_requests", request.eventId);
    if (prior && prior.hash !== hash) throw new WorkError("owner_request_event_id_reused", 409);
    if (!prior) {
      if (request.expiresAt !== null && !(Date.parse(request.expiresAt) > Date.now())) throw new WorkError("owner_request_expired", 400);
      if (target !== undefined && target !== WEB_CONNECTION && !this.communication.connected(target)) throw new WorkError("delivery_connection_not_found", 404);
      const { sessionId } = this.openOwnerConversation();
      this.store.transaction(() => {
        const route = this.communication.ownerRoute(sessionId, target);
        createRequest(this.communication.ledger, this.communication, this.agentId, sessionId, request, route);
        this.store.set("work_session_requests", request.eventId, { hash, cardId: requestCardId(request.eventId), route: routeFacts(route, target),
          expiresAt: request.expiresAt } satisfies RequestRecord);
      });
    }
    return this.lookupRequest(request.eventId)!;
  }
  /** The request and its result, read from the ledger; a request past its deadline reads as `expired`. */
  lookupRequest(eventId: string): OwnerRequestResult | null {
    this.validate();
    const record = this.store.get<RequestRecord>("work_session_requests", eventId);
    if (!record) return null;
    const ledger = this.communication.ledger;
    expireRequests(ledger, this.communication);
    const card = ledger.cardRecord(record.cardId), base = { eventId, cardId: record.cardId, sessionId: this.ownerSession, expiresAt: record.expiresAt };
    const delivery = this.receipt(record.route, requestDeliveryId(eventId), `notice:${requestDeliveryId(eventId)}`, true);
    // The owner cleared the conversation: the card is gone and can no longer be answered.
    if (!card) { const at = ledger.settledAt("request", eventId); return { ...base, status: "expired", ...(at === undefined ? {} : { settledAt: new Date(at).toISOString() }), delivery }; }
    if (card.status === "pending") return { ...base, status: "pending", delivery };
    const settledAt = new Date(card.updatedAt).toISOString();
    if (card.status === "expired" || card.status === "canceled") return { ...base, status: card.status === "expired" ? "expired" : "withdrawn", settledAt, delivery };
    const choice = (card.result as { choice?: unknown } | null)?.choice;
    return { ...base, status: "answered", ...(typeof choice === "string" ? { choice } : {}), ...(card.answeredBy ? { answeredBy: card.answeredBy } : {}),
      ...(card.surface === "web" || card.surface === "channel" ? { surface: card.surface } : {}), settledAt, delivery };
  }
  /** Withdraw an unanswered request: its card closes, and an answer that arrives later is refused. Returns the request as it is now. */
  withdrawRequest(eventId: string): OwnerRequestResult {
    const current = this.lookupRequest(eventId);
    if (!current) throw new WorkError("owner_request_not_found", 404);
    const card = this.communication.ledger.cardRecord(current.cardId);
    if (card?.status === "pending") closeRequest(this.communication.ledger, this.communication, card, "canceled");
    return this.lookupRequest(eventId)!;
  }
  /**
   * What ended since a cursor (ADR 20.4): work events whose turn reached a terminal state, and owner requests that
   * were answered, expired or withdrawn, in the order that happened. The record is durable and its `seq` only grows,
   * so a reader that keeps the returned `cursor` sees every ending once, also after a restart of either side.
   */
  settlements(options: { after?: number | undefined; limit?: number | undefined } = {}): { data: Settlement[]; cursor: number } {
    this.validate();
    const after = z.number().int().min(0).parse(options.after ?? 0), limit = z.number().int().min(1).max(500).parse(options.limit ?? 100);
    expireRequests(this.communication.ledger, this.communication);
    const rows = this.communication.ledger.settlements(after, limit);
    const data = rows.flatMap((row): Settlement[] => {
      const head = { seq: row.seq, settledAt: new Date(row.settledAt).toISOString() };
      if (row.kind === "work") return this.store.get("work_session_events", row.eventId) ? [{ ...head, kind: "work", event: this.get(row.eventId) }] : [];
      const request = this.lookupRequest(row.eventId);
      return request ? [{ ...head, kind: "request", request }] : [];
    });
    return { data, cursor: rows.at(-1)?.seq ?? after };
  }
  /** Connections a schedule notice can name (`deliver` `connectionId`): `web` and every registered connection. */
  deliveryConnections(): string[] { return [...new Set([WEB_CONNECTION, ...this.communication.connectionIds()])]; }
  /** The connection `deliver` without `connectionId` would use now (`web` when the session has no live route). */
  deliveryConnection(sessionId: string): string {
    this.validate(); this.validateTarget(sessionId);
    return this.ownerInputs(sessionId).find(item => this.communication.connected(item.connectionId))?.connectionId ?? WEB_CONNECTION;
  }
  lookupDelivery(eventId: string) {
    this.validate();
    const prior = this.store.get<{ taskId: string; deliveryId: string; push?: string; state?: string; error?: string }>("work_session_deliveries", eventId);
    if (!prior) return null;
    if (prior.push) return this.communication.notification(prior.push);
    if (prior.state) return { id: prior.deliveryId, state: prior.state, externalId: null, error: prior.error ?? null };
    try { return this.communication.delivery(prior.taskId, prior.deliveryId, `schedule:${eventId}`); }
    catch (error) {
      // The notice was recorded on a transcript (its delivery) that was purged since.
      if (!(error instanceof Error) || error.message !== "channel_delivery_not_found") throw error;
      return { id: prior.deliveryId, state: "accepted", externalId: null, error: null };
    }
  }

}
