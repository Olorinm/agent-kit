import { z } from "zod";
import { guardedResolve } from "./outbound.js";
import { ChannelHttpError } from "../http.js";
import type { ChannelMessage } from "../communication/types.js";
import type { DurableStore } from "../communication/store.js";
import type { HostPort, HostRun } from "./host.js";
import type { ExecutionSession, RunBinding } from "./host-worker.js";
import { CliWork, WorkError } from "./work.js";
import { archivedEvents, runArchive } from "./run-archive.js";
import { AgentLedger } from "../ledger/ledger.js";

type Stage = "get" | "calls" | "events";
const knownCodes = new Set(["host_offline", "host_link_timeout", "host_link_interrupted",
  "invalid_service_response", "invalid_host_event_cursor", "response_too_large", "rate_limited"]);

/** Only classification data crosses the HTTP/log boundary. Keep the original
 * failure private to the existing finished-history fallback decision. */
export class ObservationError extends WorkError {
  constructor(code: string, status: number, readonly stage: Stage, readonly category: string,
    readonly upstream: unknown) { super(code, status); }
  get retryAfter() {
    const value = this.upstream instanceof ChannelHttpError ? this.upstream.retryAfter : undefined;
    if (!value || this.status !== 429) return;
    // Only propagate a normalized delay. Upstream headers may contain arbitrary text.
    const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
    return Number.isSafeInteger(seconds) && seconds >= 0 ? String(seconds) : undefined;
  }
  diagnostics() {
    const http = this.upstream instanceof ChannelHttpError ? this.upstream : undefined;
    const code = this.upstream instanceof Error ? this.upstream.message : "";
    return { stage: this.stage, category: this.category, upstreamStatus: http?.status,
      upstreamCode: knownCodes.has(code) ? code : undefined };
  }
}

function observationError(stage: Stage, error: unknown) {
  const failure = (code: string, status: number, category: string) =>
    new ObservationError(code, status, stage, category, error);
  if (error instanceof WorkError) return error;
  if (error instanceof ChannelHttpError) {
    if (error.status === 401 || error.status === 403) return failure("forbidden", 403, "access");
    if (error.status === 429) return failure("rate_limited", 429, "rate_limit");
    if (error.status === 413) return failure("host_response_too_large", 413, "size");
    if (error.status >= 500 || error.status === 408) return failure("host_unavailable", 503, "http");
  }
  if (error instanceof TypeError && error.message === "fetch failed")
    return failure("host_unavailable", 503, "network");
  if (error instanceof DOMException && error.name === "TimeoutError")
    return failure("host_unavailable", 503, "timeout");
  if (error instanceof z.ZodError || (error instanceof Error &&
    ["invalid_service_response", "invalid_host_event_cursor"].includes(error.message)))
    return failure("invalid_response", 502, "protocol");
  return failure("operation_failed", 500, "unexpected");
}

export interface TaskFilter {
  connectionId?: string | undefined;
  target?: string | undefined;
  conversationId?: string | undefined;
  before?: string | undefined;
  limit?: number | undefined;
}
export interface RunReference {
  claimId: string;
  taskId: string;
  conversationId: string;
  sessionId: string;
  runId: string | null;
  phase: RunBinding["phase"];
  error: string | null;
}
export interface CommunicationTask {
  id: string;
  conversationId: string;
  receivedAt: string;
  source: { connectionId: string; messageId: string; target: string; sender: string; scope: "direct" | "group" };
  status: string;
  cancelRequested: boolean;
  runs: RunReference[];
  replyMessageIds: string[];
  interactionMessageIds: string[];
}

/** Owner-scoped observation of Router bindings through the Host's public protocol.
 * Host owns event history for both live and finished runs. Old Router archives
 * remain a read-only fallback when a Host is unavailable.
 */
export class RunObservation {
  constructor(readonly store: DurableStore, readonly work: CliWork, readonly host: HostPort) {}
  /** Channel turns, newest first. Each is reported by its first received message, also when later messages resumed it. */
  tasks(filter: TaskFilter = {}): { data: CommunicationTask[]; next: string | null } {
    const ledger = AgentLedger.open(this.store), limit = filter.limit ?? 50;
    const origins = ledger.turnOrigins({ connectionId: filter.connectionId, sessionKey: filter.conversationId, target: filter.target, before: filter.before, limit: limit + 1 });
    if (!origins) throw new WorkError("task_cursor_not_found", 404);
    const bindings = this.store.entries<RunBinding>("communication_runs").map(({ value }) => value);
    const ids = (value: string | null | undefined) => value ? value.split(",") : [];
    const data = origins.slice(0, limit).flatMap(({ turnId, claim }): CommunicationTask[] => {
      const source = claim.source as ChannelMessage | null; if (!source) return [];
      const task = this.work.inspect(turnId), sent = ledger.turnDeliveries(turnId);
      // On a connection where the event is the delivery (web), a reply or notice without a delivery is named by its event.
      const delivered = new Set(sent.map((item) => item.eventId));
      const recorded = ledger.turnEvents(turnId).filter((event) => !delivered.has(event.eventId)).filter((event) => event.role !== "user" &&
        (event.kind === "message" && event.body.final === true || event.kind === "notice" && Boolean(event.idempotencyKey?.startsWith("notice:")))).map((event) => event.eventId);
      return [{ id: turnId, conversationId: claim.sessionKey ?? "", receivedAt: new Date(claim.receivedAt).toISOString(),
        source: { connectionId: claim.connectionId, messageId: source.externalId, target: source.reply.target, sender: source.sender, scope: source.scope },
        status: task.status, cancelRequested: task.cancelRequested,
        runs: bindings.filter((binding) => binding.taskId === turnId).map((binding) => this.reference(binding)),
        replyMessageIds: [...new Set([...(this.store.get<string[]>("communication_progress_messages", turnId) ?? []),
          ...sent.flatMap((item) => ids(item.platformMessageId)), ...recorded])],
        interactionMessageIds: sent.filter(item => item.purpose === "card").flatMap(item => ids(item.platformMessageId)) }];
    });
    return { data, next: origins.length > limit ? origins[limit - 1]!.turnId : null };
  }
  private binding(claimId: string): RunBinding {
    const binding = this.store.get<RunBinding>("communication_runs", claimId);
    if (!binding) throw new WorkError("run_not_found", 404);
    return binding;
  }
  private reference(binding: RunBinding): RunReference {
    return { claimId: binding.claimId, taskId: binding.taskId, conversationId: binding.contextId,
      sessionId: binding.sessionId, runId: binding.runId ?? null, phase: binding.phase, error: binding.error ?? null };
  }
  private async request<T>(stage: Stage | "resolve", operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (error instanceof ChannelHttpError && [400, 404, 409, 422].includes(error.status))
        throw new WorkError(error.code, error.status);
      // Keep the existing mutation contract. Only progress reads are replayable.
      if (stage === "resolve") throw error;
      throw observationError(stage, error);
    }
  }
  private verifyScope(binding: RunBinding, run: HostRun) {
    const session = this.store.get<ExecutionSession>("execution_sessions", binding.contextId);
    if (!binding.runId || run.id !== binding.runId || run.sessionId !== binding.sessionId ||
      session?.sessionId !== binding.sessionId || run.runtimeId !== session.runtimeId)
      throw new WorkError("host_run_scope_mismatch", 409);
  }
  private async scopedRun(binding: RunBinding): Promise<HostRun> {
    if (!binding.runId) throw new WorkError("host_run_unavailable", 409);
    const run = await this.request("get", () => this.host.get(binding.runId!, binding.phase === "running" ? undefined : { readOnly: true }));
    this.verifyScope(binding, run);
    return run;
  }
  private saved(binding: RunBinding) {
    const archive = binding.phase === "finished" && binding.runId ? runArchive(this.store, binding.claimId) : undefined;
    if (!archive || archive.runId !== binding.runId) return undefined;
    this.verifyScope(binding, archive.run);
    if (archive.calls.some(call => call.runId !== archive.runId) ||
      archive.events.some(item => item.event.runId !== archive.runId)) throw new WorkError("host_run_scope_mismatch", 409);
    return archive;
  }
  private fallback(binding: RunBinding, failure: unknown) {
    const error = failure instanceof ObservationError ? failure.upstream : failure;
    // Permission failures, malformed responses and scope mismatches must propagate.
    const unavailable = (error instanceof TypeError && error.message === "fetch failed") ||
      (error instanceof DOMException && error.name === "TimeoutError") ||
      (error instanceof WorkError || error instanceof ChannelHttpError) &&
      (error.status === 404 || [502, 503, 504].includes(error.status) ||
        ["environment_not_ready", "environment_host_not_ready", "host_offline", "host_events_unsupported"].includes(error.message));
    const saved = unavailable ? this.saved(binding) : undefined;
    if (!saved) throw failure;
    return saved;
  }
  async run(claimId: string) {
    const binding = this.binding(claimId);
    try {
      const run = await this.scopedRun(binding);
      const calls = await this.request("calls", () => this.host.calls(run.id, binding.phase === "running" ? undefined : { readOnly: true }));
      if (calls.some((call) => call.runId !== run.id)) throw new WorkError("host_call_scope_mismatch", 409);
      return { ...this.reference(binding), run, calls };
    } catch (error) {
      const saved = this.fallback(binding, error);
      return { ...this.reference(binding), run: saved.run, calls: saved.calls };
    }
  }
  async events(claimId: string, after = 0, limit = 200, source?: "host" | "archive") {
    const binding = this.binding(claimId);
    // New readers pin the first page's source. A Host cursor cannot be used
    // against an old compact archive (or the other way around).
    if (source === "archive") {
      const archive = this.saved(binding);
      if (!archive) throw new WorkError("run_archive_unavailable", 404);
      return archivedEvents(archive, after, limit);
    }
    try {
      const run = await this.scopedRun(binding);
      if (!this.host.events) throw new WorkError("host_events_unsupported", 409);
      const page = await this.request("events", () => this.host.events!(run.id, after, limit));
      if (page.events.some(({ event }) => event.runId !== run.id)) throw new WorkError("host_event_scope_mismatch", 409);
      return binding.phase === "running" && !source ? page : { ...page, historySource: "host" as const };
    } catch (error) {
      if (source === "host") throw error;
      return archivedEvents(this.fallback(binding, error), after, limit);
    }
  }
  async resolve(claimId: string, callId: string, result: unknown) {
    const { run, calls } = await this.run(claimId);
    const call = calls.find((item) => item.id === callId && item.kind === "interaction");
    if (!call) throw new WorkError("interaction_not_found", 404);
    // The Host arbitrates expiry, repeated identical answers and conflicting answers.
    await this.request("resolve", () => guardedResolve(this.work, this.host, run.id, callId, result));
  }
  async cancel(taskId: string) {
    // Turns of every admission (channel, work, schedule) are in the ledger (ADR 16.2).
    if (!AgentLedger.open(this.store).turn(taskId)) throw new WorkError("task_not_found", 404);
    await this.work.cancel(taskId);
  }
}
