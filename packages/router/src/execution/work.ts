import { randomUUID } from "node:crypto";
import { Artifact, Message, Task, TaskState, type SendMessageRequest } from "@a2a-js/sdk";
import type { ExecutionBackend, ExecutionSource } from "./types.js";
import { DurableStore } from "../communication/store.js";
import { digest, encodeResult, newTask, statusMessage, terminal } from "./protocol.js";

// The worker wait acknowledgement travels to adapters but never becomes a second chat notice.
export const cancelReceiptId = (turnId: string) => `cancel:${turnId}`;

interface Claim { id: string; worker: string; revision: number; deferred?: boolean; }
export interface Work { task: Task; input: Message; source: ExecutionSource; revision: number; claim?: Claim; cancelRequested?: boolean; }
interface Receipt { workId: string; revision: number; worker: string; actions: Record<string, unknown>; }
export type WorkAction = "progress" | "defer" | "reply" | "need-input" | "fail" | "cancelled";
export class WorkError extends Error {
  /** Extra response members beside `error` (for example `detail`, `activeTurns`). */
  fields?: Record<string, unknown>;
  constructor(message: string, readonly status = 409, readonly nativeError?: unknown) { super(message); }
  with(fields: Record<string, unknown>): this { this.fields = { ...this.fields, ...fields }; return this; }
}

/** The default execution adapter is a durable CLI inbox, with no additional HTTP agent service. */
export class CliWork implements ExecutionBackend {
  /** Called once when a task reaches a terminal state, inside the transaction that records it. */
  onChange?: (kind: "input" | "event" | "terminal") => void;
  settled?: (task: Task) => void;
  constructor(readonly store: DurableStore) {}
  private load(id: string): Work {
    const work = this.store.get<Work>("cli_work", id);
    if (!work) throw new WorkError("work_not_found", 404);
    return work;
  }
  async send(request: SendMessageRequest, source?: ExecutionSource): Promise<Task> {
    return this.submit(request, source);
  }
  /** The task a message id already created, whatever the message says now. */
  taskForMessage(messageId: string): Task | undefined {
    const prior = this.store.get<{ id: string }>("cli_message_ids", messageId);
    return prior ? this.result(this.load(prior.id).task) : undefined;
  }
  /** Synchronous embedding hook: attach trusted task context in the same transaction as admission. */
  submit(request: SendMessageRequest, source?: ExecutionSource, admitted?: (task: Task) => void): Task {
    if (!source || !request.message) throw new WorkError("work_source_required");
    if (!source.approved) throw new WorkError("work_source_not_admitted", 403);
    const message = structuredClone(request.message);
    return this.store.transaction(() => {
      const prior = this.store.get<{ hash: string; id: string }>("cli_message_ids", message.messageId);
      const hash = digest({ request, source });
      if (prior) {
        if (prior.hash !== hash) throw new WorkError("work_message_id_reused");
        const task = this.result(this.load(prior.id).task);
        admitted?.(task);
        return task;
      }
      let work: Work;
      if (message.taskId) {
        work = this.load(message.taskId);
        if (work.source.sender !== source.sender || work.source.room !== source.room ||
          (message.contextId && message.contextId !== work.task.contextId)) throw new WorkError("work_scope_mismatch");
        if (terminal(work.task) || work.cancelRequested) throw new WorkError("work_closed");
        work.task.history.push(message); work.input = message; work.revision++;
        work.source = source;
        if (work.claim) delete work.claim.deferred;
        if (!work.claim) work.task.status = { state: TaskState.TASK_STATE_SUBMITTED, timestamp: new Date().toISOString(), message: undefined };
      } else {
        work = { task: newTask(randomUUID(), message.contextId || randomUUID(), message), input: message, source, revision: 1 };
      }
      this.fit(work.task);
      this.store.set("cli_work", work.task.id, work);
      this.store.set("cli_message_ids", message.messageId, { id: work.task.id, hash });
      this.onChange?.("input");
      admitted?.(work.task);
      return work.task;
    });
  }
  async get(id: string): Promise<Task> {
    return this.result(this.load(id).task);
  }
  /** Only hydrate final results for a reader. Claims, receipts and queued events stay bounded. */
  result(task: Task): Task {
    if (!task.artifacts.length) return task;
    const full = this.store.get<Task["artifacts"]>("work_artifacts", task.id);
    return full ? { ...task, artifacts: full } : task;
  }
  list(all = false) {
    return (all ? this.store.entries<Work>("cli_work") : this.store.work.open()).map((r) => r.value)
      .filter((w) => all || !terminal(w.task)).map((w) => this.view(w));
  }
  inspect(id: string) {
    const receipt = this.store.get<Receipt>("cli_claims", id);
    return this.view(this.load(receipt?.workId ?? id));
  }
  has(id: string): boolean { return Boolean(this.store.get("cli_work", id)); }
  private select(worker: string, id: string | undefined, pinContext: boolean, hostCompatibleOnly: boolean, blockedContexts?: ReadonlySet<string>, eligible?: (context: string, task: string) => boolean) {
    const rows = this.store.work.open().map((r) => r.value)
      .filter((work) => !blockedContexts?.has(work.task.contextId));
    // Retrying a lost claim response with the same worker returns the existing assignment.
    const owned = rows.find((w) => w.claim?.worker === worker && !w.claim.deferred && !terminal(w.task));
    if (owned && id && id !== owned.task.id) throw new WorkError("worker_already_has_work");
    // The public Host runtime contract cannot apply per-task execution overrides.
    // Leave these tasks for a worker that implements the server-authored policy.
    if (owned && hostCompatibleOnly && owned.source.execution) return undefined;
    return owned ?? rows.find((w) => (!id || w.task.id === id) && (!eligible || eligible(w.task.contextId, w.task.id)) && !w.claim &&
      (!hostCompatibleOnly || !w.source.execution) &&
      w.task.status?.state === TaskState.TASK_STATE_SUBMITTED && w.source.approved &&
      (!pinContext || !this.store.get<string>("context_workers", w.task.contextId) || this.store.get<string>("context_workers", w.task.contextId) === worker) &&
      !rows.some((other) => other.claim && !terminal(other.task) && other.task.contextId === w.task.contextId));
  }
  /** Whether this worker has work to observe or claim, without claiming anything. */
  claimable(worker: string, pinContext = false, hostCompatibleOnly = false, blockedContexts?: ReadonlySet<string>): boolean {
    return this.select(worker, undefined, pinContext, hostCompatibleOnly, blockedContexts) !== undefined;
  }
  claim(worker: string, id?: string, pinContext = false, hostCompatibleOnly = false, blockedContexts?: ReadonlySet<string>, eligible?: (context: string, task: string) => boolean) {
    return this.store.transaction(() => {
      const work = this.select(worker, id, pinContext, hostCompatibleOnly, blockedContexts, eligible);
      if (!work) return null;
      if (work.claim?.revision !== work.revision) {
        if (pinContext) this.store.set("context_workers", work.task.contextId, worker);
        work.claim = { id: randomUUID(), worker, revision: work.revision };
        this.store.set("cli_claims", work.claim.id, { workId: work.task.id, revision: work.revision, worker, actions: {} } satisfies Receipt);
        this.change(work, TaskState.TASK_STATE_WORKING);
      }
      return this.view(work);
    });
  }
  update(claimId: string, action: WorkAction, text: string, data?: Record<string, unknown>, worker?: string, hostTerminal = false) {
    return this.store.transaction(() => {
      const receipt = this.store.get<Receipt>("cli_claims", claimId);
      if (!receipt) throw new WorkError("claim_not_found", 404);
      if (worker && receipt.worker !== worker) throw new WorkError("claim_belongs_to_another_instance", 403);
      const actionId = digest({ action, text, data });
      if (Object.hasOwn(receipt.actions, actionId)) return receipt.actions[actionId];
      const work = this.load(receipt.workId);
      if (work.claim?.id !== claimId || terminal(work.task)) throw new WorkError("claim_closed");
      if (work.revision !== receipt.revision && action !== "cancelled") throw new WorkError("new_input_available_claim_again");
      if (work.cancelRequested && !hostTerminal && action !== "cancelled") {
        throw new WorkError("cancellation_requested_stop_and_acknowledge");
      }
      if (action === "cancelled" && !work.cancelRequested) throw new WorkError("cancellation_not_requested");
      const state = { progress: TaskState.TASK_STATE_WORKING, defer: TaskState.TASK_STATE_WORKING, reply: TaskState.TASK_STATE_COMPLETED,
        "need-input": TaskState.TASK_STATE_INPUT_REQUIRED, fail: TaskState.TASK_STATE_FAILED, cancelled: TaskState.TASK_STATE_CANCELED }[action];
      if (action === "reply") {
        work.task.artifacts = [Artifact.fromJSON({ artifactId: digest(claimId), name: "result",
          parts: [...(text ? [{ text }] : []), ...(data ? [{ data }] : [])] })];
      }
      // Retain the original claim and revision for authenticated late completion,
      // but release this instance's foreground slot. The A2A task remains working.
      if (action === "defer") work.claim.deferred = true;
      if (action !== "progress" && action !== "defer") delete work.claim;
      this.change(work, state, action === "reply" ? "Completed." : text);
      const result = this.view(work);
      receipt.actions[actionId] = result; this.store.set("cli_claims", claimId, receipt);
      return result;
    });
  }
  /**
   * Return a claim whose work provably never reached an executor: the task waits to be claimed again.
   * `released` runs in the same transaction, for the worker's own record of the claim.
   */
  release(claimId: string, worker: string, released?: () => void): void {
    this.store.transaction(() => {
      const receipt = this.store.get<Receipt>("cli_claims", claimId);
      if (!receipt || receipt.worker !== worker) throw new WorkError("claim_not_found", 404);
      const work = this.load(receipt.workId);
      if (work.claim?.id !== claimId || terminal(work.task)) throw new WorkError("claim_closed");
      delete work.claim; this.store.delete("cli_claims", claimId);
      this.change(work, TaskState.TASK_STATE_SUBMITTED);
      released?.();
    });
  }
  /** A worker abandoning an unsubmitted claim records both the request and acknowledgement atomically. */
  cancelBeforeDispatch(claimId: string, worker: string) {
    this.store.transaction(() => {
      const receipt = this.store.get<Receipt>("cli_claims", claimId);
      if (!receipt || receipt.worker !== worker) throw new WorkError("claim_not_found", 404);
      const work = this.load(receipt.workId);
      if (work.claim?.id !== claimId || terminal(work.task)) throw new WorkError("claim_closed");
      work.cancelRequested = true;
      delete work.claim;
      this.change(work, TaskState.TASK_STATE_CANCELED, "Canceled before execution.");
    });
  }
  async cancel(id: string, onCancel?: () => void): Promise<Task> {
    return this.store.transaction(() => {
      const work = this.load(id);
      onCancel?.();
      if (terminal(work.task) || work.cancelRequested) return work.task;
      work.cancelRequested = true;
      this.onChange?.("input");
      this.change(work, work.claim ? TaskState.TASK_STATE_WORKING : TaskState.TASK_STATE_CANCELED,
        work.claim ? "Cancellation requested; waiting for the worker to stop and acknowledge." : "Canceled before execution.");
      return work.task;
    });
  }
  events(): Array<{ id: string; value: Task }> {
    return this.store.documents<Task>("cli_work_events", "pendingEvents",
      "SELECT id,value FROM documents WHERE collection='cli_work_events' ORDER BY rowid");
  }
  ack(id: string): void { this.store.delete("cli_work_events", id); }
  private change(work: Work, state: TaskState, text?: string): void {
    const message = text ? statusMessage(work.task, text) : undefined;
    work.task.status = { state, timestamp: new Date().toISOString(), message };
    if (message && work.cancelRequested && state === TaskState.TASK_STATE_WORKING)
      message.messageId = cancelReceiptId(work.task.id);
    if (message) work.task.history.push(message);
    this.fit(work.task);
    this.store.set("cli_work", work.task.id, work);
    this.store.set("cli_work_events", randomUUID(), work.task);
    if (terminal(work.task)) this.settled?.(work.task);
    this.onChange?.(terminal(work.task) ? "terminal" : "event");
  }
  private fit(task: Task): void {
    const overBudget = () => Buffer.byteLength(JSON.stringify(encodeResult(task))) > 44_000;
    task.history = task.history.slice(-20);
    // Keep result contents intact; recent history is a bounded projection, not an archive.
    while (task.history.length && overBudget()) task.history.shift();
    if (task.artifacts.length && overBudget()) {
      this.store.set("work_artifacts", task.id, task.artifacts);
      task.artifacts = [Artifact.fromJSON({ artifactId: task.artifacts[0]!.artifactId, name: "result",
        parts: [{ text: "完整回复已保存。" }, { data: { taskId: task.id } }] })];
    }
    if (overBudget()) throw new WorkError("result_too_large_use_file_reference", 413);
  }
  private view(work: Work) {
    return { id: work.task.id, from: work.source.sender, conversation: work.source.room, contextId: work.task.contextId,
      ...(work.source.execution ? { execution: work.source.execution } : {}),
      ...(work.source.documents ? { documents: work.source.documents } : {}),
      status: (TaskState[work.task.status?.state ?? 0] ?? "TASK_STATE_UNSPECIFIED").replace("TASK_STATE_", "").toLowerCase(),
      cancelRequested: Boolean(work.cancelRequested),
      claimId: work.claim?.id ?? null, worker: work.claim?.worker ?? null,
      deferred: Boolean(work.claim?.deferred),
      newInput: Boolean(work.claim && work.claim.revision !== work.revision),
      input: Message.toJSON(work.input),
      history: work.task.history.map((m) => Message.toJSON(m)),
      artifacts: work.task.artifacts.map((a) => Artifact.toJSON(a)) };
  }
}
