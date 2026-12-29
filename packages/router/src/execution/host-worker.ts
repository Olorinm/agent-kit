import { randomUUID } from "node:crypto";
import { steerRun, type Dispatch } from "./steer.js";
import { RunSummaryBuilder, type RunSummary } from "./run-summary.js";
import { APPROVAL_BY_BUTTON, APPROVAL_ELSEWHERE, interaction } from "../communication/interaction.js";
import type { ChannelInput, CommunicationCore } from "../communication/core.js";
import { Message } from "@a2a-js/sdk";
import { ChannelHttpError } from "../http.js";
import { DurableStore } from "../communication/store.js";
import { digest, key } from "./protocol.js";
import { CliWork, WorkError } from "./work.js";
import type { AnswerSegment, HostAdmission, HostCall, HostPort, HostStartInput } from "./host.js";
import { guardedResolve, OutboundBlockedError } from "./outbound.js";
import { HOST_OFFLINE, runtimeWorkingDirectory } from "./host.js";
import type { HostTools, HostToolResult } from "./tools.js";
import type { WorkDependencyWait } from "./sessions.js";
import { AgentLedger, type CardRecord, type TurnState } from "../ledger/ledger.js";
import { cardBody, cardKind, cardOriginLine, STEER_COMMAND, STOP_COMMAND, type CardOrigin, type LedgerControl } from "../ledger/control.js";
import { delivered, toolDelivery, type WorkInput, type WorkSender } from "./delivery.js";

interface ToolReceipt { hash: string; phase: "executing" | "completed" | "uncertain"; result?: HostToolResult; }

/** Collection holding an agent's default native settings, written through `WorkSessions.setDefaultSettings`. */
export const DEFAULT_SETTINGS = "execution_default_settings";
/** Explicit Host replacement starts fresh kernel contexts while retaining the worker that owns queued messages. */
export function nativeSessionId(store: DurableStore, agentId: string, instanceId: string, contextId: string): string {
  const generation = store.get<string>("communication_host", "session_generation");
  const identity = generation ? key(agentId, instanceId, contextId, generation) : key(agentId, instanceId, contextId);
  return "h-" + digest(identity).slice(0, 40);
}
export interface ExecutionSession { sessionId: string; runtimeId: string; channelTools?: boolean; fresh?: boolean; renewOnDispatch?: boolean; }

export interface RunBinding {
  claimId: string; taskId: string; contextId: string; sessionId: string; input: string;
  toolCount?: number; summary?: RunSummary;
  claimedAt?: number; submittedAt?: number; runningAt?: number;
  phase: "checking" | "submitting" | "running" | "finished" | "unknown"; runId?: string; error?: string; requestKey?: string;
}
export class HostWorker {
  private busy = false;
  private pending: HostCall[] = [];
  private connected = false;
  private readonly dirty = new Set<string>();
  onWake?: () => void;
  onBinding?: () => void;
  onConnected?: (ready: boolean) => void;
  changed(runId?: string) {
    if (!this.onWake) return;
    // A tick can see this claim still observing its old snapshot. Retry it once after that observation.
    for (const id of this.observing.keys()) {
      const run = runId && this.store.get<RunBinding>("communication_runs", id)?.runId;
      if (!run || run === runId) this.dirty.add(id);
    }
    this.onWake?.();
  }
  private readonly observing = new Map<string, Promise<void>>();
  private readonly executingTools = new Map<string, Promise<void>>();
  // Active runs only. The native adapter and Host can both announce one call.
  private readonly toolStarts = new Map<string, RunSummaryBuilder>();
  private readonly pendingByRun = new Map<string, HostCall[]>();
  private readonly dependencyWaits = new Map<string, WorkDependencyWait>();
  lastError = "";
  /** Phase 4 card and control ledger (ADR 0005 section 16); absent without an agent ledger. */
  control?: LedgerControl | undefined;
  /** Trusted session initialization (for example, a provider topic's native fork), before any run is reserved. */
  prepareSession?: (contextId: string, taskId: string) => Promise<void>;
  constructor(readonly agentId: string, readonly instanceId: string, readonly store: DurableStore, readonly work: CliWork,
    readonly host: HostPort, readonly runtimeId: string, readonly instructions = "", private readonly validate: () => void = () => {},
    private readonly saveResult: (taskId: string, answer: string) => boolean = () => false, readonly tools?: HostTools, readonly communication?: CommunicationCore,
    private readonly wake?: () => void,
    private readonly options: { maxConcurrentRuns?: number; maxDependencyRuns?: number; admission?: (contextId: string, taskId: string) => HostAdmission | undefined } = {}) {
    if (!Number.isInteger(options.maxConcurrentRuns ?? 4) || (options.maxConcurrentRuns ?? 4) < 1 || (options.maxConcurrentRuns ?? 4) > 32)
      throw new Error("invalid_host_concurrency");
    if (!Number.isInteger(options.maxDependencyRuns ?? options.maxConcurrentRuns ?? 4) || (options.maxDependencyRuns ?? options.maxConcurrentRuns ?? 4) < 0 || (options.maxDependencyRuns ?? options.maxConcurrentRuns ?? 4) > 32)
      throw new Error("invalid_host_dependency_concurrency");
    const scope = "storage:" + digest({ agentId, instanceId, runtimeId, host: host.identity ?? "embedded" });
    const prior = store.get<string>("communication_host", "scope");
    store.transaction(() => {
      if (prior && prior !== scope) {
        // Reconcile outstanding work against its original binding. Rotate only on its next safe dispatch.
        const retained = new Set(store.runs.open()
          .filter(({ value }) => value.phase !== "finished" && value.phase !== "checking")
          .map(({ value }) => value.contextId));
        for (const { id, value } of store.entries<ExecutionSession>("execution_sessions"))
          store.set("execution_sessions", id, retained.has(id) ? { ...value, renewOnDispatch: true } : this.renew(value));
      }
      store.set("communication_host", "scope", scope);
    });
    // A deferred claim without a dispatch marker cannot have reached Host. Recover after a crash in preparation.
    for (const claim of work.list()) {
      if (claim.worker !== instanceId || !claim.deferred || !claim.claimId || store.get("communication_runs", claim.claimId)) continue;
      if (claim.cancelRequested) {
        work.update(claim.claimId, "cancelled", "已取消。", undefined, instanceId);
        this.finishWork(claim.id, "canceled");
      } else this.release(claim.claimId, claim.id);
    }
    for (const { id, value } of store.runs.open()) {
      // No transport call can occur before the synchronous dispatch marker.
      if (value.phase === "checking") {
        const claim = work.inspect(value.claimId);
        if (claim.claimId === value.claimId) {
          if (claim.cancelRequested) {
            work.update(value.claimId, "cancelled", "已取消。", undefined, instanceId);
            this.finishWork(claim.id, "canceled");
            store.delete("communication_runs", id);
          } else this.release(value.claimId, claim.id);
        } else store.delete("communication_runs", id);
      }
      if (value.phase === "submitting") store.set("communication_runs", id, { ...value, phase: "unknown", error: "host_submission_interrupted" });
    }
  }
  private release(claimId: string, taskId: string) {
    this.work.release(claimId, this.instanceId, () => {
      this.store.delete("communication_runs", claimId);
      AgentLedger.open(this.store).turnPhase(taskId, "queued", { agentId: this.agentId, claimId });
    });
  }
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      let bindings = this.store.runs.open().map(({ value }) => value);
      if (this.toolStarts.size) {
        const active = new Set(bindings.filter(run => run.phase === "running").map(run => run.runId));
        for (const id of this.toolStarts.keys()) if (!active.has(id)) this.toolStarts.delete(id);
      }
      let uncertain = bindings.filter(binding => binding.phase === "unknown");
      let blockedContexts = new Set(uncertain.map(binding => binding.contextId));
      // A restart between the dispatch marker and the Host acknowledgement has no
      // transport error handler. Restore its decision card even while Host is offline.
      for (const binding of uncertain) if (binding.error === "host_submission_interrupted" && this.control) {
        this.ledger(ledger => {
          if (ledger.turn(binding.taskId)?.state !== "unknown") ledger.turnState(binding.taskId, "unknown", { agentId: this.agentId, error: "host_submission_interrupted" });
          this.control!.unknownTurn(binding);
        });
      }
      try { this.validate(); }
      catch (error) {
        this.connected = false; this.onConnected?.(false);
        if (this.wake && this.work.claimable(this.instanceId, true, true, blockedContexts)) this.wake();
        throw error;
      }
      // A Host that connects by itself is asked again after every absence; nothing is claimed while it is away.
      if (this.host.online?.() === false) { this.connected = false; this.onConnected?.(false); throw new ChannelHttpError(503, HOST_OFFLINE); }
      const refresh = !this.connected || !!this.control;
      if (!this.connected) { await this.host.connect(); this.connected = true; this.onConnected?.(true); }
      // Planned card answers whose Host call did not complete (ADR 16.1 step 6) are resolved again.
      if (this.control) await this.control.reresolve().catch(() => undefined);
      await this.control?.reconcileSteers();
      if (refresh) {
        bindings = this.store.runs.open().map(({ value }) => value);
        uncertain = bindings.filter(binding => binding.phase === "unknown");
        blockedContexts = new Set(uncertain.map(binding => binding.contextId));
      }
      for (const binding of uncertain) if (binding.error !== "host_outcome_unknown" && binding.requestKey && this.host.findRun && this.host.supportsRunLookup !== false && !this.observing.has(binding.claimId)) {
        this.launch(binding.claimId, async () => {
          const found = await this.host.findRun!(this.session(binding.contextId).runtimeId, binding.requestKey!);
          if (found) await this.reconcile(binding.claimId, found.id);
        });
      }
      for (const binding of bindings) {
        if (binding.phase !== "running" || this.observing.has(binding.claimId)) continue;
        const claim = this.work.inspect(binding.claimId);
        if (claim.claimId === binding.claimId) this.launch(binding.claimId, () => this.processClaim(claim));
      }
      const slots = this.concurrency - this.occupied(bindings).size;
      for (let slot = 0; slot < slots + 1; slot++) {
        const claim = this.work.claim(this.instanceId, undefined, true, true, blockedContexts,
          slot === slots ? (context, task) => {
            const admission = this.store.get<HostStartInput>("work_session_inputs", task)?.admission ?? this.options.admission?.(context, task);
            const input = this.communication?.input(task);
            return !!input && (admission ? admission.kind === "owner" : !!this.communication?.isOwnerInput(input));
          } : undefined);
        if (!claim?.claimId || this.observing.has(claim.claimId)) break;
        // A deferred claim retains its native session and completion authority while freeing the foreground slot.
        // CliWork still serializes every context, including these deferred claims.
        if (!claim.deferred && !claim.cancelRequested) this.work.update(claim.claimId, "defer", "", undefined, this.instanceId);
        this.launch(claim.claimId, () => this.processClaim(claim));
      }
      // A trusted dependency wait may borrow a fixed reserve. Only its explicitly
      // awaited tasks qualify; unrelated queued work never consumes this reserve.
      const waiting = this.activeDependencyWaits();
      const ceiling = Math.min(this.hardConcurrency, this.concurrency + new Set(waiting.map(wait => wait.runId)).size);
      let reserve = waiting.length ? ceiling - this.occupied().size : 0;
      for (const taskId of new Set(waiting.flatMap(wait => wait.taskIds))) {
        if (reserve <= 0) break;
        const claim = this.work.claim(this.instanceId, taskId, true, true, blockedContexts);
        if (!claim?.claimId || this.observing.has(claim.claimId)) continue;
        if (!claim.deferred && !claim.cancelRequested) this.work.update(claim.claimId, "defer", "", undefined, this.instanceId);
        this.launch(claim.claimId, () => this.processClaim(claim));
        reserve--;
      }
      // Complete inexpensive local work in this tick, but never wait for remote tools or a sibling's completion.
      await Promise.race([Promise.allSettled([...this.observing.values()]), new Promise<void>(resolve => setImmediate(resolve))]);
      await Promise.race([Promise.allSettled([...this.executingTools.values()]), new Promise<void>(resolve => setImmediate(resolve))]);
      // Internal work is observed through its saved task/run records, not the channel outbox. Work that answers the
      // owner is the exception: the channel core publishes its result along its owner route, like a channel turn's.
      this.validate();
      for (const event of this.work.events()) if (this.internal(event.value.id)) this.work.ack(event.id);
      if (uncertain.length && !this.lastError) this.lastError = uncertain[0]!.error ?? "host_submission_unknown";
    } catch (error) { await this.recordFailure(error); }
    finally { this.busy = false; }
  }
  /** Transcript notes of the run (turn states, cards); the run does not depend on them (`AgentLedger.guarded`). */
  private ledger(work: (ledger: AgentLedger) => void) { const ledger = AgentLedger.open(this.store); ledger.guarded(() => work(ledger)); }
  private turn(taskId: string, state: TurnState, error?: string) { this.ledger((ledger) => ledger.turnState(taskId, state, { agentId: this.agentId, ...(error ? { error } : {}) })); }
  /** Product-submitted work without an owner route: nothing is delivered for it, and the channel core does not see it. */
  private internal(taskId: string): boolean {
    return Boolean(this.store.get("work_session_inputs", taskId)) && !this.communication?.input(taskId);
  }
  /** Owner work and schedules have no channel input, so their final transcript entry is written here. */
  private finishWork(taskId: string, state: TurnState, answer?: string, error?: string, segments?: AnswerSegment[]) {
    if (!this.internal(taskId)) return;
    this.ledger((ledger) => {
      const turn = ledger.turn(taskId); if (!turn) return;
      const files = this.store.get<import("../ledger/blobs-hub.js").AttachmentMeta[]>("work_output_files",taskId);
      const final = answer ? ledger.append(turn.sessionKey, { kind: "message", role: "assistant", senderType: "agent", senderId: this.agentId, turnId: taskId,
        idempotencyKey: `turn:${taskId}:final`, body: { text: answer, final: true, ...(segments?.length ? { segments } : {}), ...(files?.length ? {attachments:files} : {}) } }).event : undefined;
      if (files?.length && final) this.communication!.ownerUploads!.service.writeLedger(ledger,files,final.eventId);
      ledger.turnState(taskId, state, { agentId: this.agentId, ...(error ? { error } : {}), ...(final ? { finalEventId: final.eventId } : {}) });
    });
  }
  private static card(call: HostCall) { return `cd_${digest(key(call.runId, call.id)).slice(0, 40)}`; }
  private get concurrency() { return this.options.maxConcurrentRuns ?? 4; }
  private get hardConcurrency() { return this.concurrency + (this.options.maxDependencyRuns ?? this.concurrency); }
  private occupied(bindings = this.store.runs.open().map(({ value }) => value)) {
    // A lost response may still have started native work. Keep its reservation until
    // a trusted reconciliation or explicit owner closure confirms the outcome.
    return new Set([...this.observing.keys()]
      .concat(bindings.filter(value => value.phase === "running" || value.phase === "checking" || value.phase === "submitting" || (value.phase === "unknown" && value.error !== "host_outcome_unknown")).map(value => value.claimId)));
  }
  private dependencyParent(input: WorkDependencyWait) {
    const binding = this.store.runs.byRun(input.runId).map(({ value }) => value)
      .find(value => value.runId === input.runId && value.phase === "running");
    if (!binding) throw new WorkError("work_dependency_run_not_active", 409);
    const claim = this.work.inspect(binding.claimId);
    if (claim.claimId !== binding.claimId || claim.newInput || claim.cancelRequested) throw new WorkError("work_dependency_run_not_current", 409);
    const reference = this.store.get<HostStartInput>("work_session_inputs", binding.taskId)?.admission?.reference
      ?? this.options.admission?.(binding.contextId, binding.taskId)?.reference;
    if (reference !== input.reference || !input.callId) throw new WorkError("work_dependency_context_mismatch", 403);
    return binding;
  }
  private activeDependencyWaits() {
    for (const [id, wait] of this.dependencyWaits) {
      try { if (wait.deadlineAt <= Date.now()) throw new Error("expired"); this.dependencyParent(wait); }
      catch { this.dependencyWaits.delete(id); }
    }
    return [...this.dependencyWaits.values()];
  }
  /** Called only with server-authored tool context, never model arguments. Waiting
   * parents remain live at Host; reserve admission never exceeds the fixed ceiling. */
  dependencyWait(input: WorkDependencyWait): () => void {
    this.validate();
    const parent = this.dependencyParent(input);
    if (!input.taskIds.length || input.taskIds.length > 8 || !Number.isFinite(input.deadlineAt) || input.deadlineAt > Date.now() + 60_000)
      throw new WorkError("invalid_dependency_wait_context", 400);
    const targets = input.taskIds.map(taskId => this.work.inspect(taskId));
    const unfinished = targets.filter(task => !["completed", "failed", "canceled", "rejected"].includes(task.status));
    if (unfinished.some(task => task.contextId === parent.contextId)) throw new WorkError("work_dependency_same_session", 409);
    if (!input.reserve) return () => {};
    this.activeDependencyWaits();
    const queued = unfinished.some(task => task.status === "submitted");
    if (queued && this.occupied().size >= this.hardConcurrency) throw new WorkError("work_dependency_capacity_exhausted", 409);
    const id = key(input.runId, input.callId);
    if (this.dependencyWaits.has(id)) throw new WorkError("work_dependency_wait_in_progress", 409);
    if ([...this.dependencyWaits.values()].filter(wait => wait.runId === input.runId).length >= 8) throw new WorkError("work_dependency_capacity_exhausted", 409);
    this.dependencyWaits.set(id, input);
    if (queued) this.onWake?.();
    return () => { if (this.dependencyWaits.get(id) === input) this.dependencyWaits.delete(id); };
  }
  private launch(id: string, operation: () => Promise<void>) {
    if (this.observing.has(id)) return;
    const pending = Promise.resolve().then(operation).catch(error => this.recordFailure(error)).finally(() => {
      this.observing.delete(id);
      if (this.dirty.delete(id)) this.onWake?.();
    });
    this.observing.set(id, pending);
  }
  private refreshPending() { this.pending = [...this.pendingByRun.values()].flat(); }
  private launchTool(call: HostCall, allowed: boolean) {
    const id = key(call.runId, call.id);
    if (this.executingTools.has(id)) return;
    const pending = this.executeTool(call, allowed).catch(error => this.recordFailure(error)).finally(() => this.executingTools.delete(id));
    this.executingTools.set(id, pending);
  }
  private renew({ renewOnDispatch: _, ...session }: ExecutionSession): ExecutionSession {
    return { ...session, runtimeId: this.runtimeId, sessionId: "h-" + randomUUID(), fresh: true };
  }
  /** Only a definite pre-execution storage rejection is safe to requeue. */
  private freshSession(binding: RunBinding) {
    const { contextId, taskId, claimId } = binding;
    if (this.work.inspect(claimId).cancelRequested || this.store.get("session_retries", taskId)) return false;
    this.store.transaction(() => {
      this.store.set("session_retries", taskId, true);
      this.store.set("execution_sessions", contextId, this.renew(this.session(contextId)));
      this.release(claimId, taskId);
    });
    this.onWake?.();
    return true;
  }
  private async processClaim(claim: ReturnType<CliWork["inspect"]>): Promise<void> {
    if (!claim.claimId) return;
    try {
      const latest = this.work.inspect(claim.claimId);
      if (latest.claimId !== claim.claimId || latest.newInput) return;
      let binding = this.store.get<RunBinding>("communication_runs", claim.claimId);
      if (!binding) {
        const claimId = claim.claimId, ledger = AgentLedger.open(this.store);
        const stale = () => {
          const current = this.work.inspect(claimId);
          return current.claimId !== claimId || current.newInput || current.cancelRequested || ledger.allInputsRedacted(claim.id);
        };
        const stopBeforeDispatch = () => {
          const current = this.work.inspect(claimId);
          if (current.claimId !== claimId) return;
          if (current.cancelRequested || ledger.allInputsRedacted(claim.id)) {
            this.work.cancelBeforeDispatch(claimId, this.instanceId);
            this.finishWork(claim.id, "canceled");
          } else this.release(claimId, claim.id);
        };
        if (stale()) { stopBeforeDispatch(); return; }
        const claimedAt = Date.now();
        this.ledger((ledger) => ledger.turnPhase(claim.id, "starting", { claimId, agentId: this.agentId, at: claimedAt }));
        // A revised A2A task may supersede an active turn. Stop it before using the session again.
        for (const { id, value } of this.store.runs.open()) {
          if (value.contextId !== claim.contextId || value.phase !== "running" || !value.runId) continue;
          await this.host.cancel(value.runId);
          if ((await this.host.get(value.runId)).status === "running") return;
          this.store.set("communication_runs", id, { ...value, phase: "finished" });
        }
        let attachments = undefined as import("../communication/types.js").MediaContent[] | undefined;
        let files: HostStartInput["files"];
        try {
          if (this.host.streamFiles) files = await this.communication?.fileInputs(claim.id, !!this.host.restricted);
          if (!files?.length) attachments = await this.communication?.attachments(claim.id);
        }
        catch (error) { if (stale()) { stopBeforeDispatch(); return; } this.work.update(claim.claimId, "fail", `附件读取失败：${error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : "attachment_read_failed"}。请重新发送或检查渠道权限。`, undefined, this.instanceId); return; }
        if (stale()) { stopBeforeDispatch(); return; }
        const restricted = this.host.restricted === true;
        const authored = this.store.get<WorkInput>("work_session_inputs", claim.id);
        const input = Message.fromJSON(claim.input).parts.filter((part) => part.content?.$case === "text").map((part) => part.content!.value).join("\n");
        if (!input.trim() && !files?.length && !attachments?.length && !authored?.inputItems?.length && authored?.mode !== "compact") { this.work.update(claim.claimId, "fail", "此执行入口目前需要文字输入。", undefined, this.instanceId); return; }
        const blocked = this.store.runs.open().some(({ value }) => value.contextId === claim.contextId && value.phase === "unknown");
        if (blocked) { this.work.update(claim.claimId, "fail", "上一轮执行结果尚未确认，请先检查运行状态。", undefined, this.instanceId); return; }
        const prior = this.store.get<ExecutionSession>("execution_sessions", claim.contextId);
        if (prior?.renewOnDispatch) this.store.set("execution_sessions", claim.contextId, this.renew(prior));
        try { await this.prepareSession?.(claim.contextId, claim.id); }
        catch (error) {
          await this.recordFailure(error);
          if (stale()) { stopBeforeDispatch(); return; }
          this.work.update(claim.claimId, "fail", "话题上下文继承失败，请检查运行状态后重试。", undefined, this.instanceId);
          return; // Never replace a failed native fork with an empty conversation.
        }
        if (stale()) { stopBeforeDispatch(); return; }
        const { sessionId, runtimeId } = this.session(claim.contextId);
        binding = { claimId: claim.claimId, taskId: claim.id, contextId: claim.contextId, sessionId, input, claimedAt, phase: "checking", requestKey: `router-${digest(key(this.agentId, claim.claimId))}` };
        this.store.set("communication_runs", claim.claimId, binding);
        let submissionAttempted = false;
        try {
          const savedSession = this.session(claim.contextId);
          if (savedSession.fresh) {
            this.ledger(ledger => {
              const turn = ledger.turn(claim.id);
              // Renewal changes the native session within this window. Resetting the ledger here
              // would detach the already queued input and split the product's searchable history.
              if (turn) ledger.append(turn.sessionKey, { kind: "window", role: "system", senderType: "system",
                senderId: "router", turnId: claim.id, idempotencyKey: "fresh:" + sessionId,
                body: { window: turn.window, reason: "migration" } });
            });
            delete savedSession.fresh;
            this.store.set("execution_sessions", claim.contextId, savedSession);
          }
          const channelAllowed = this.tools?.allowed(claim.contextId, claim.id) === true;
          // Only trusted internally admitted work may reuse a catalog without a new channel message.
          // A forged external context ID must never inherit its owner's tool definitions.
          const withTools = !restricted && Boolean(this.tools) && savedSession.channelTools !== false && (authored ? savedSession.channelTools ?? channelAllowed : channelAllowed);
          if (savedSession.channelTools === undefined && (channelAllowed || authored))
            this.store.set("execution_sessions", claim.contextId, { ...savedSession, channelTools: withTools });
          const origin = this.communication?.ledger.turn(claim.id)?.originEventId;
          const duplicate = origin && this.communication?.ledger.event(origin)?.body.possibleDuplicate === true;
          const admission = authored?.admission ?? this.options.admission?.(claim.contextId, claim.id);
          const delivered = admission && admission.kind !== "owner" && authored?.mode !== "compact"
            ? await this.deliveryInput(runtimeId, input, admission, authored?.inputItems, authored?.sender, authored?.json) : undefined;
          // The agent's default settings apply to every turn; a turn's own selection wins. Compaction takes none.
          const defaults = authored?.mode === "compact" ? undefined : this.store.get<Record<string, unknown>>(DEFAULT_SETTINGS, "default");
          const settings = defaults || authored?.settings ? { ...defaults, ...authored?.settings } : undefined;
          const beginDispatch = () => {
            if (stale()) throw new WorkError("claim_no_longer_active");
            binding = { ...binding!, phase: "submitting" };
            this.store.set("communication_runs", claimId, binding);
            submissionAttempted = true;
          };
          if (!this.host.guarded) beginDispatch();
          else if (stale()) throw new WorkError("claim_no_longer_active");
          const submittedAt = Date.now();
          const started = await this.host.start({ sessionId, runtimeId,
            instructions: restricted ? "" : this.instructions + (withTools ? this.tools!.instructions : ""), input: delivered ? delivered.input : input,
            requestKey: binding.requestKey!,
            ...(delivered ? delivered.toolOutput ? { toolOutput: delivered.toolOutput } : {} : authored?.inputItems ? { inputItems: authored.inputItems } : {}),
            ...(settings ? { settings } : {}),
            ...(authored?.mode ? { mode: authored.mode } : {}),
            ...(admission ? { admission } : {}),
            ...(files?.length ? { files } : {}),
            ...(attachments?.length ? { attachments } : {}),
            ...(withTools ? { tools: this.tools!.definitions } : {}),
            // A restricted Host is told who is asking and nothing else.
            context: restricted ? { agentId: this.agentId, conversationId: claim.contextId, source: authored?.admission
                ? { kind: authored.admission.kind, reference: authored.admission.reference, ...(authored.sender ? { sender: authored.sender } : {}) } : { kind: "channel", sender: claim.from } }
              // The model sees the product's per-turn context only. Agent, conversation and source are routing facts,
              // recorded on the run and its ledger input; repeating them every turn is input the model cannot use.
              : authored?.context && typeof authored.context === "object" ? authored.context
              : authored?.context !== undefined ? { data: authored.context } : duplicate ? { possibleDuplicate: true } : undefined }, this.host.guarded ? beginDispatch : undefined);
          if (started.sessionId !== sessionId || started.runtimeId !== runtimeId) throw new Error("host_run_scope_mismatch");
          binding = { ...binding, phase: "running", runId: started.id, submittedAt, runningAt: Date.now() };
          this.store.set("communication_runs", claim.claimId, binding);
          this.onBinding?.();
          this.communication?.accepted(claim.id);
          this.turn(claim.id, "running");
        } catch (error) {
          if (!submissionAttempted && stale()) {
            stopBeforeDispatch();
            this.store.delete("communication_runs", claimId);
            return;
          }
          if (error instanceof ChannelHttpError && (error.code === HOST_OFFLINE || error.code === "runtime_busy")) {
            // Nothing reached the Host: the task returns to the queue and is claimed again once the Host is connected.
            if (stale()) { stopBeforeDispatch(); this.store.delete("communication_runs", claimId); }
            else this.release(claim.claimId, claim.id);
            this.lastError = error.code; return;
          }
          if (error instanceof OutboundBlockedError) {
            const cancelled = this.work.inspect(claim.claimId).cancelRequested;
            this.store.set("communication_runs", claim.claimId, { ...binding, phase: "finished", error: error.code });
            this.work.update(claim.claimId, cancelled ? "cancelled" : "fail", error.code === "policy_block"
              ? "出站策略已拦截，消息未发送。请修订正文。" : "出站检查不可用，消息未发送。请检查本机配置。", undefined, this.instanceId);
            this.finishWork(claim.id, cancelled ? "canceled" : "failed");
            return;
          }
          if (error instanceof ChannelHttpError && error.status === 409 && error.code === "session_storage_changed" &&
              this.freshSession(binding)) return;
          const rejected = !submissionAttempted || (error instanceof ChannelHttpError || error instanceof WorkError) && [400, 401, 403, 404, 409, 413, 422].includes(error.status);
          const preparationError = !submissionAttempted && error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : undefined;
          // Host names the setting it refused; say so instead of the general rejection.
          const refusedSetting = rejected && error instanceof ChannelHttpError && /^setting_not_allowed:[a-zA-Z0-9]{1,64}$/.test(error.code) ? error.code : undefined;
          const attachmentCode = rejected && (files?.length || attachments?.length) && error instanceof ChannelHttpError ? error.code : undefined;
          const attachmentFailure = attachmentCode && ["host_link_attachments_unsupported", "attachments_unsupported", "link_field_not_allowed:attachments"].includes(attachmentCode)
            ? "这个 Agent 目前只接收文字消息，无法接收附件。"
            : attachmentCode === "host_link_request_too_large" ? "附件过大，请缩小后重新发送。"
            : attachmentCode === "host_link_check_failed" ? "暂时无法确认对方能否接收附件，消息未发送，请稍后重试。" : undefined;
          binding = { ...binding, phase: rejected ? "finished" : "unknown", error: preparationError ?? refusedSetting ?? (attachmentFailure && attachmentCode) ?? (rejected ? "host_submission_rejected" : "host_submission_unknown") };
          this.store.set("communication_runs", claim.claimId, binding);
          const canceled = this.work.inspect(claimId).cancelRequested;
          if (rejected && canceled) { stopBeforeDispatch(); return; }
          if (!canceled) this.work.update(claim.claimId, rejected ? "fail" : "progress", attachmentFailure ? attachmentFailure : refusedSetting ? "所选的模型设置当前不可用，请重新选择后再试。" : rejected ? "执行服务未接受本轮请求，请检查配置与运行状态。" : "本轮是否已经执行暂时无法确认，系统不会自动重复执行。", undefined, this.instanceId);
          if (rejected) this.finishWork(claim.id, "failed"); else { this.turn(claim.id, "unknown", binding.error); this.ledger(() => this.control?.unknownTurn(binding!)); }
          return;
        }
      }
      if (binding.phase === "finished") {
        // Recover a crash between persisting a known rejection and closing the work claim.
        this.work.update(claim.claimId, claim.cancelRequested ? "cancelled" : "fail", "执行服务未接受本轮请求，请检查配置与运行状态。", undefined, this.instanceId);
        return;
      }
      if (binding.phase === "unknown") {
        this.lastError = binding.error ?? "host_submission_unknown"; return;
      }
      if (!binding.runId) return;
      const result = await this.host.get(binding.runId);
      if (result.id !== binding.runId || result.sessionId !== binding.sessionId || result.runtimeId !== this.session(binding.contextId).runtimeId) throw new Error("host_run_scope_mismatch");
      if (result.status === "failed" && result.outcome?.error === "session_storage_changed" &&
          !result.outcome.outcomeUnknown && !result.answer && this.freshSession(binding)) return;
      this.store.setIfChanged("execution_results", binding.taskId, result);
      try {
        const count = await this.observe(binding, result.answer, result.status !== "running");
        if (result.status !== "running") {
          if (count) binding.toolCount = count;
          const durationMs = Date.parse(String(result.finishedAt)) - Date.parse(String(result.createdAt));
          binding.summary = {...binding.summary,status:result.status,...(Number.isFinite(durationMs) && durationMs >= 0 && {durationMs})};
        }
      } catch { this.lastError = "channel_progress_failed"; }
      finally { if (result.status !== "running") this.toolStarts.delete(binding.runId); }
      if (result.status === "running") {
        if (this.work.inspect(claim.claimId).cancelRequested) { await this.host.cancel(binding.runId); return; }
        const calls = (await this.host.calls(binding.runId)).filter((call) => call.status === "pending" && call.runId === binding!.runId);
        this.pendingByRun.set(binding.runId, calls); this.refreshPending();
        const current = this.work.inspect(binding.claimId);
        if (current.claimId !== binding.claimId || current.newInput) return;
        if (!current.cancelRequested && this.tools) {
          for (const call of calls) if (call.kind === "tool" && this.tools.definitions.some((definition) => definition.name === call.name && definition.namespace === call.namespace))
            this.launchTool(call, this.tools.allowed(binding.contextId, binding.taskId));
        }
        if (this.communication) for (const call of calls) if (call.kind === "interaction") this.present(binding, call);
        // A call that left `pending` without a Router answer closes its card (answered in the Host, or expired).
        this.ledger(() => this.control?.observe(binding!.runId!, calls));
        return;
      }
      this.ledger(ledger => {
        if (this.control) this.control.ended(binding!.runId!);
        else for (const card of ledger.openCards({ runId: binding!.runId! })) ledger.cardStatus(card.cardId, "expired");
      });
      this.pendingByRun.delete(binding.runId); this.refreshPending();
      this.validate();
      const current = this.work.inspect(claim.claimId);
      if (current.newInput) return; // Reclaim the new revision on the next tick.
      if (this.host.claimOutputs && binding.requestKey) {
        try {
          const files = this.store.get<import("../ledger/blobs-hub.js").AttachmentMeta[]>("work_output_files",claim.id) ??
            this.host.claimOutputs(result,binding.requestKey);
          if (files.length) {
            this.store.set("work_output_files",claim.id,files);
            if (!result.answer.trim()) {
              result.answer = "附件：" + files.map(f => f.name).join("、");
              this.store.set("execution_results",claim.id,result);
            }
          }
        } catch {
          binding.error = "attachment_delivery_failed";
          result.answer = [result.answer, "附件交付失败。"].filter(Boolean).join("\n\n");
        }
      }
      if (result.outcome?.outcomeUnknown) {
        this.store.set("communication_runs", claim.claimId, { ...binding, phase: "unknown", error: "host_outcome_unknown" });
        if (!current.cancelRequested) this.work.update(claim.claimId, "progress", "执行中断，结果尚未确认，系统不会自动重复执行。", undefined, this.instanceId);
        this.turn(claim.id, "unknown", "host_outcome_unknown"); this.ledger(() => this.control?.unknownTurn(binding!)); return;
      }
      const missing = result.outcome?.error === "agy_empty_response" ||
        (result.status === "completed" && result.answer.length > 0 && !result.answer.trim());
      const noText = "模型没有返回正文。已有操作可能已完成，请先核对结果，或让它只补充回答。";
      const cancelled = result.status === "cancelled";
      const reason = missing ? noText : result.outcome?.error ?? (cancelled ? "run_cancelled" : "host_run_failed");
      const success = result.status === "completed" && !missing;
      if (success) this.saveResult(claim.id, result.answer);
      else binding.error = reason;
      const requested = cancelled && current.cancelRequested;
      this.work.update(claim.claimId, success ? "reply" : requested ? "cancelled" : "fail",
        success ? result.answer || "已完成。" : reason, undefined, this.instanceId, true);
      this.store.set("communication_runs", claim.claimId, { ...binding, phase: "finished" });
      this.finishWork(claim.id, success ? "completed" : cancelled ? "canceled" : "failed",
        success ? result.answer || "已完成。" : result.segments?.length ? result.answer : missing ? noText : undefined,
        success ? undefined : reason, result.segments);
      this.lastError = "";
    } catch (error) { await this.recordFailure(error); }
  }
  /**
   * Whether the runtime takes a standalone native tool output, as its Host describes it now (`input.nativeItems`).
   * Only an explicit `unsupported` selects the text form: a Host that does not describe its runtimes, or does not
   * answer, is sent the tool output, as before. A restricted Host never takes one.
   */
  private async acceptsToolOutput(runtimeId: string): Promise<boolean> {
    if (this.host.restricted) return false;
    if (!this.host.inspectRuntime) return true;
    try {
      const description = await this.host.inspectRuntime(runtimeId) as { capabilities?: { features?: Record<string, { status?: unknown } | undefined> } } | null;
      return description?.capabilities?.features?.["input.nativeItems"]?.status !== "unsupported";
    } catch { return true; }
  }
  /**
   * Delegated and scheduled input is never a human user message: it is one JSON object that says who it is from
   * (`delivered`). A runtime that accepts native tool output gets it as one; any other runtime gets it as its text.
   */
  private async deliveryInput(runtimeId: string, input: string, admission: HostAdmission, items?: Record<string, unknown>[],
    sender?: WorkSender, json?: boolean): Promise<{ input: string; toolOutput?: Record<string, unknown> }> {
    if (!(await this.acceptsToolOutput(runtimeId))) {
      // Typed items are a native input form too; a text delivery cannot carry them.
      if (items?.length) throw new WorkError("native_tool_delivery_typed_input_unsupported", 422);
      return { input: delivered(admission, input, sender, json) };
    }
    let skills: Array<{ name: string; path: string }> | undefined;
    if (items?.length) {
      if (items.some(item => item.type !== "skill" || typeof item.name !== "string" || typeof item.path !== "string"))
        throw new WorkError("native_tool_delivery_typed_input_unsupported", 422);
      if (!this.host.nativeRequest) throw new WorkError("host_skill_discovery_unsupported", 409);
      const cwd = await runtimeWorkingDirectory(this.host, runtimeId);
      const result = await this.host.nativeRequest(runtimeId, "skills/list", { forceReload: true, cwds: [cwd] }) as { data?: Array<{ skills?: Array<{ name?: string; path?: string; enabled?: boolean }> }> };
      const discovered = result?.data?.flatMap(row => row.skills ?? []) ?? [];
      skills = items.map(item => {
        if (!discovered.some(skill => skill.path === item.path && skill.name === item.name && skill.enabled !== false))
          throw new WorkError("skill_not_in_runtime_catalog", 403);
        return { name: item.name as string, path: item.path as string };
      });
    }
    // Native tool output is deliberately distinct from a human user message. Native Codex
    // cannot combine it with typed skill input; verified skill references remain evidence
    // for on-demand loading, not a claim that native explicit skill injection occurred.
    return { input: "", toolOutput: toolDelivery(admission, input, sender, json, skills) };
  }
  private async recordFailure(error: unknown) {
      this.lastError = error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : "host_observation_failed";
      if (error instanceof WorkError && error.status === 401 && error.message === "instance_unauthorized") {
        // Revocation cancels already known runs; losing the store lease must never cancel a new owner's run.
        for (const { id, value } of this.store.runs.open()) {
          if (value.phase !== "running" || !value.runId) continue;
          try {
            if ((await this.host.get(value.runId)).status === "running") await this.host.cancel(value.runId);
            if ((await this.host.get(value.runId)).status === "running") continue;
            const current = this.work.inspect(value.claimId);
            if (current.claimId === value.claimId && current.cancelRequested) this.work.update(value.claimId, "cancelled", "已取消。", undefined, this.instanceId);
            this.store.set("communication_runs", id, { ...value, phase: "finished", error: "instance_revoked" });
          } catch { /* The next tick retries observation/cancellation, never submission. */ }
        }
      }
  }
  private session(contextId: string): ExecutionSession {
    const existing = this.store.get<ExecutionSession>("execution_sessions", contextId);
    if (existing) {
      if (!existing.sessionId || !existing.runtimeId || (existing.channelTools !== undefined && typeof existing.channelTools !== "boolean")) throw new Error("invalid_execution_session");
      return existing;
    }
    const session = { sessionId: nativeSessionId(this.store, this.agentId, this.instanceId, contextId), runtimeId: this.runtimeId };
    this.store.set("execution_sessions", contextId, session);
    return session;
  }
  private async observe(binding: RunBinding, fallback: string, terminal = false) {
    if (!this.communication || !binding.runId) return;
    const prior = this.store.get<{ cursor: number; text: string; segments?: AnswerSegment[] }>("communication_run_events", binding.runId) ?? { cursor: 0, text: "" };
    let { cursor, text } = prior;
    const items = new Map(prior.segments?.map(item => [item.id, item]));
    // Count starts even when a call is interrupted. Omit the summary if we
    // resumed mid-run after a restart, missed events or cannot identify a call.
    let starts = cursor === 0 ? new RunSummaryBuilder() : this.toolStarts.get(binding.runId);
    let caughtUp = false;
    if (this.host.events) {
      let pages = 0;
      for (;;) {
        const page = await this.host.events(binding.runId, cursor);
        // Missing fragments cannot be re-streamed; use the delivered text until the final answer.
        if (page.historyTruncated || page.liveGap) starts = undefined;
        const gap = page.historyTruncated || !!page.liveGap;
        if (gap) { text = fallback; items.clear(); }
        for (const { event } of page.events) {
          starts?.observe(event);
          if (event.type === "assistant.delta" && !gap) {
            const delta = String(event.text ?? "");
            if (typeof event.itemId === "string") {
              const id = event.itemId;
              items.set(id, { id, text: (items.get(id)?.text ?? "") + delta });
            } else text += delta;
          }
          if (event.type === "model.response") {
            text = String(event.text ?? "");
            if (Array.isArray(event.segments)) {
              items.clear();
              for (const item of event.segments as AnswerSegment[]) items.set(item.id, item);
            }
          }
        }
        if (page.hasMore && page.cursor <= cursor) { starts = undefined; break; }
        cursor = page.cursor;
        if (!page.hasMore) { caughtUp = true; break; }
        if (++pages >= 10 && !terminal) break;
      }
    } else if (fallback) text = fallback;
    const segments = [...items.values()];
    const visible = segments.filter(item => item.text.trim());
    if (visible.length) text = visible.map(item => item.text).join("\n\n");
    if (text && text !== prior.text) {
      try {
        const ledger = AgentLedger.open(this.store);
        ledger.stream(ledger.sessionForContext(binding.contextId) ?? binding.contextId, binding.taskId, text, visible);
      } catch { /* Streams are best effort and never delay progress. */ }
      if (!visible.length) await this.communication.progress(binding.taskId, text);
      else if (!terminal) {
        const previous = prior.segments?.filter(item => item.text.trim());
        for (const [index, item] of visible.entries()) if (item.text !== previous?.[index]?.text)
          await this.communication.progress(binding.taskId, item.text, index);
      }
    }
    if (cursor !== prior.cursor || text !== prior.text || JSON.stringify(segments) !== JSON.stringify(prior.segments ?? []))
      this.store.set("communication_run_events", binding.runId, { cursor, text, ...(segments.length ? { segments } : {}) });
    if (starts) this.toolStarts.set(binding.runId, starts);
    else this.toolStarts.delete(binding.runId);
    if (caughtUp && starts) binding.summary = starts.summary;
    return caughtUp ? starts?.count() : undefined;
  }
  /** Who started the turn, when it was work the owner did not submit: the admission and sender of its submission. */
  private origin(taskId: string): CardOrigin | undefined {
    const authored = this.store.get<WorkInput>("work_session_inputs", taskId), admission = authored?.admission;
    if (!admission || admission.kind === "owner") return undefined;
    return { kind: admission.kind, reference: admission.reference, ...(authored.sender ? { sender: authored.sender } : {}) };
  }
  /**
   * An interaction of a run becomes a card in the turn's session. A turn with a channel input (a received message, or
   * work with an owner route) also gets the question as a message on that route. A turn without one has the card
   * only: it is shown and answered where cards are (the web API, the run API), never in a channel.
   */
  private present(binding: RunBinding, call: HostCall) {
    const core = this.communication!, input = core.input(binding.taskId), cardId = HostWorker.card(call);
    const ledger = core.ledger;
    ledger.atomic(() => {
      if (ledger.card(cardId)) return;
      const sessionKey = ledger.sessionForContext(binding.contextId) ?? ledger.turn(binding.taskId)?.sessionKey;
      if (!sessionKey) return;
      const view = interaction(call), origin = this.origin(binding.taskId);
      // Whoever decides sees whose turn this is before what it asks for.
      const question = origin ? `${cardOriginLine(origin)}\n${view.text}` : view.text;
      const choices = view.choices.map((choice, index) => ({
        choiceId: choice.choiceId ?? String(index), label: choice.label, ...(choice.outcome ? { outcome: choice.outcome } : {}),
      }));
      const buttons = choices.map(({ choiceId, label }) => ({ label, token: digest(key(cardId, choiceId)).slice(0, 32) }));
      let noticeId: string | undefined;
      if (input) {
        const nativeButtons = core.capabilities(binding.taskId)?.buttons;
        // An approval is decided by a button; a channel without buttons shows the request and points to the web console.
        const choices = buttons.length && !nativeButtons && !view.approval ? "\n" + buttons.map((button, index) => `${index + 1}. ${button.label}`).join("\n") : "";
        const instructions = view.sensitive ? "" : view.approval ? `\n${nativeButtons ? APPROVAL_BY_BUTTON : APPROVAL_ELSEWHERE}` : buttons.length ? nativeButtons ? "\n可点击选项，或直接回复选项名称/编号。" : "\n请回复选项名称或编号。" : "\n请直接回复答案；多个问题请用 JSON 按问题填写。";
        const text = question + choices + instructions;
        noticeId = core.notice(input, text, `question:${call.id}`, { text, ...(nativeButtons ? { buttons } : {}) });
      }
      const kind = cardKind(call, Boolean(view.sensitive)), deadline = Date.parse(call.deadlineAt ?? "");
      const card = cardBody({ cardId, agentId: this.agentId, turnId: binding.taskId, claimId: binding.claimId, call, text: question,
        choices, kind, ...(origin ? { origin } : {}) });
      const event = ledger.append(sessionKey, { kind: "card", role: "assistant", senderType: "agent", senderId: this.agentId, turnId: binding.taskId,
        idempotencyKey: `card:${cardId}`, body: { card } }).event;
      ledger.addCard({ cardId, callId: call.id, runId: call.runId, claimId: binding.claimId, turnId: binding.taskId, sessionKey, eventId: event.eventId,
        kind, deadlineAt: Number.isFinite(deadline) ? deadline : null, route: input?.id });
      buttons.forEach((button, index) => ledger.addCardToken(button.token, cardId, choices[index]!.choiceId, view.choices[index]!.result));
      if (noticeId) ledger.attachDelivery(noticeId, event.eventId);
    });
  }
  /** Execution contexts of later windows (`<key>.w<n>`) belong to the same session (ADR 16.3). */
  private sessionOf(contextId: string): string { return AgentLedger.open(this.store).sessionForContext(contextId) ?? contextId; }
  private answerer(input: ChannelInput): string | null {
    const core = this.communication;
    return core?.isOwnerInput(input) ? core.ownerPersonId ?? null : core?.persons?.(input.connectionId, input.source.sender) ?? null;
  }
  private async deliverChannelAnswer(input: ChannelInput, card: CardRecord) {
    const core = this.communication!;
    if (card.status === "pending") {
      try { await guardedResolve(this.work, this.host, card.runId, card.callId, card.result); }
      catch (error) {
        if (!(error instanceof OutboundBlockedError)) throw error;
        core.notice(input, "回答未发送，已请求取消本轮：" + error.code, "answer-blocked");
        return true;
      }
      core.ledger.atomic(() => {
        if (this.control) this.control.commit(card, card.result);
        else core.ledger.cardStatus(card.cardId, "answered", { summary: card.summary });
      });
    }
    core.notice(input, "已收到回答，继续执行。", "answer");
    return true;
  }
  async handleInput(input: ChannelInput): Promise<boolean> {
    const core = this.communication; if (!core) return false;
    const ledger = core.ledger, text = input.source.text.trim(), answerKey = `channel:${input.id}`;
    const receipt = ledger.cardByAnswer(answerKey);
    if (receipt && typeof receipt.route === "string") return this.deliverChannelAnswer(input, receipt);
    const active = this.store.runs.open().map(({ value }) => value).reverse().find((item) => this.sessionOf(item.contextId) === input.conversationId && item.phase === "running");
    if (STOP_COMMAND.test(text)) {
      const task = active?.taskId ?? this.work.list().find((item) => this.sessionOf(item.contextId) === input.conversationId)?.id;
      const original = task ? core.input(task) : undefined;
      if (original && original.source.sender !== input.source.sender && !(core.isOwnerInput(input) && core.isOwnerInput(original))) { core.notice(input, "这轮任务属于另一位发送者。", "control-scope"); return true; }
      if (task) await this.work.cancel(task);
      core.notice(input, task ? "正在停止当前任务。" : "当前没有正在执行的任务。", "cancel"); return true;
    }
    if (STEER_COMMAND.test(text)) {
      const original = active ? core.input(active.taskId) : undefined;
      if (original && original.source.sender !== input.source.sender && !(core.isOwnerInput(input) && core.isOwnerInput(original))) { core.notice(input, "这轮任务属于另一位发送者。", "control-scope"); return true; }
      const id = "channel:" + input.id, hash = digest(input.source);
      const eventId = ledger.claimByInput(input.id)?.eventId;
      if (!eventId || this.store.get("steer_receipts", id) === hash || this.store.get("steer_pending", id)) return true;
      const content = text.replace(STEER_COMMAND, "");
      if (!active?.runId) { input.source.text = content; return false; }
      const intent: Dispatch = { eventId, turnId: active.taskId, runId: active.runId, hash, status: "sending", channelInput: input.id };
      this.store.set("steer_pending", id, intent);
      const files = input.source.attachments?.length ? await core.eventFiles(eventId, true).catch(() => []) : [];
      const result = files.length !== (input.source.attachments?.length ?? 0)
        ? { status: "unsupported" as const } : await steerRun(this.host, active.runId, id, content, files);
      if (result.status === "unknown") {
        this.store.set("steer_pending", id, { ...intent, status: "unknown" });
        return true;
      }
      this.store.transaction(() => {
        this.store.delete("steer_pending", id);
        if (result.status === "accepted" || result.status === "blocked") this.store.set("steer_receipts", id, hash);
      });
      if (result.status === "accepted") core.notice(input, "补充内容已交给当前运行。", "steer");
      else if (result.status === "blocked") core.notice(input, "补充内容未发送：" + result.error.code, "steer-unavailable");
      else { input.source.text = content; return false; }
      return true;
    }
    if (!active?.runId) return false;
    const action = input.source.action ? ledger.cardToken(input.source.action.token) : undefined;
    if (input.source.action && !action) return false;
    const quote = input.source.quoted?.messageId;
    const cards = ledger.openCards({ sessionKey: input.conversationId }).filter(card => {
      if (card.runId !== active.runId || typeof card.route !== "string" || (card.deadlineAt !== null && card.deadlineAt <= Date.now())) return false;
      if (action ? card.cardId !== action.card_id : card.kind === "approval" || card.kind === "connector_approval") return false;
      if (!action && card.callId.startsWith("mau-site:")) return false;
      const original = core.inputById(card.route);
      if (!original || !(original.connectionId === input.connectionId && original.source.sender === input.source.sender ||
        core.isOwnerInput(input) && core.isOwnerInput(original))) return false;
      return !quote || ledger.deliveriesFor(card.eventId).some(delivery => delivery.connectionId === input.connectionId && delivery.platformMessageId?.split(",").includes(quote));
    });
    if (!cards.length) return false;
    const pending = await this.host.calls(active.runId);
    const candidates = cards.flatMap(card => {
      const call = pending.find(item => item.runId === card.runId && item.id === card.callId && item.status === "pending");
      return call && (action || !interaction(call).approval) ? [{ card, call }] : [];
    });
    if (!candidates.length) return Boolean(action);
    if (candidates.length !== 1) { core.notice(input, "有多个问题等待回答，请点击对应问题的选项。", "ambiguous-question"); return true; }
    const { card, call } = candidates[0]!, view = interaction(call);
    if (view.sensitive) { core.notice(input, "请在 Host 原生交互入口完成敏感输入。", "native-sensitive-input"); return true; }
    let result;
    try { result = action ? JSON.parse(String(action.result)) : view.answer(text.replace(/^\/answer\s+/i, "")); }
    catch { core.notice(input, "答案格式不正确，请根据问题中的选项或填写说明重试。", "invalid-answer"); return true; }
    const summary = action ? (ledger.event(card.eventId)?.body.card as { choices?: Array<{ choiceId: string; label: string }> })?.choices?.find(choice => choice.choiceId === action.choice_id)?.label ?? "" : Array.from(text).slice(0, 140).join("");
    const gate = ledger.atomic(() => ledger.planAnswer(card.cardId, { key: answerKey, by: this.answerer(input), result, summary, surface: "channel" }));
    if (gate === "taken" || gate === "closed") { core.notice(input, "这个问题已在其他入口回答。", "answer-stale"); return true; }
    return this.deliverChannelAnswer(input, ledger.cardRecord(card.cardId)!);
  }
  status() { return { instanceId: this.instanceId, runtimeId: this.runtimeId, error: this.lastError || null,
    runs: this.store.runs.recent(100).map(({ value }) => ({ claimId: value.claimId, taskId: value.taskId,
      conversationId: value.contextId, sessionId: value.sessionId, runId: value.runId ?? null, phase: value.phase, error: value.error ?? null })),
    calls: this.pending,
    tools: this.store.recent<ToolReceipt>("communication_tools", 100).map(({ id, value }) => ({ id, phase: value.phase })) }; }
  private async executeTool(call: HostCall, allowed: boolean): Promise<void> {
    this.validate();
    if (call.deadlineAt !== null && !(Date.parse(call.deadlineAt) > Date.now())) return;
    const id = key(call.runId, call.id), hash = digest({ name: call.name, ...(call.namespace ? { namespace: call.namespace } : {}), input: call.input });
    let receipt = this.store.get<ToolReceipt>("communication_tools", id);
    if (receipt && receipt.hash !== hash) throw new Error("host_tool_call_payload_changed");
    if (!receipt) {
      this.store.set("communication_tools", id, { hash, phase: "executing" } satisfies ToolReceipt);
      try {
        const result = allowed ? await this.tools!.execute(call) : { success: false, contentItems: [{ type: "inputText" as const, text: "channel_tool_not_authorized_for_this_task" }] };
        receipt = { hash, phase: "completed", result };
      } catch (error) {
        const channel = call.name === "channel";
        const op = (call.input as { operation?: unknown } | null)?.operation;
        const read = channel && ["capabilities", "message", "body", "delivery"].includes(String(op));
        const known = error instanceof Error && ["body_unavailable", "channel_delivery_not_found", "channel_run_not_active",
          "channel_task_not_found", "channel_native_operation_unsupported", "host_file_transfer_unavailable",
          "host_binary_transfer_required", "attachments_too_large", "channel_capabilities_unavailable", "channel_body_unavailable",
          "channel_message_unavailable", "channel_delivery_unavailable"].includes(error.message) ? error.message : undefined;
        const notRun = read || (channel && known && known !== "channel_delivery_not_found");
        const code = known ?? (read ? "channel_read_failed" : "tool_execution_unknown");
        receipt = { hash, phase: notRun ? "completed" : "uncertain", result: { success: false, contentItems: [{ type: "inputText",
          text: JSON.stringify({ error: code, outcome: notRun ? "not_run" : "unknown",
            instruction: notRun ? "Check channel capabilities and the referenced resource before retrying."
              : "Inspect the outcome before attempting another write." }) }] } };
      }
      this.store.set("communication_tools", id, receipt);
    } else if (receipt.phase === "executing") {
      // A process crash cannot prove that a CLI write did not reach Feishu. Never replay it.
      receipt = { hash, phase: "uncertain", result: { success: false, contentItems: [{ type: "inputText",
        text: "tool_execution_interrupted: Operation outcome is unknown. Inspect it before another write." }] } };
      this.store.set("communication_tools", id, receipt);
    }
    this.validate();
    if (receipt.result) {
      await guardedResolve(this.work, this.host, call.runId, call.id, receipt.result);
      this.changed(call.runId);
    }
  }
  async resolve(callId: string, result: unknown): Promise<void> {
    this.validate();
    const call = this.pending.find((item) => item.id === callId);
    if (!call) throw new WorkError("pending_call_not_found", 404);
    const binding = this.store.runs.byRun(call.runId).find(({ value }) => value.runId === call.runId && value.phase === "running")?.value;
    if (!binding) throw new WorkError("call_run_not_active");
    await guardedResolve(this.work, this.host, call.runId, call.id, result);
    this.changed(call.runId);
  }
  /** Owner explicitly associates a lost submission with an observed Host run; no model rerun. */
  async reconcile(claimId: string, runId: string): Promise<void> {
    this.validate();
    const binding = this.store.get<RunBinding>("communication_runs", claimId);
    if (!binding || binding.phase !== "unknown") throw new WorkError("unknown_run_not_found", 404);
    const current = this.work.inspect(claimId);
    if (current.claimId !== claimId || current.newInput) throw new WorkError("claim_not_current");
    const result = await this.host.get(runId);
    if (result.sessionId !== binding.sessionId || result.runtimeId !== this.session(binding.contextId).runtimeId || result.outcome?.outcomeUnknown) throw new WorkError("host_run_not_reconcilable");
    this.store.set("communication_runs", claimId, { ...binding, phase: "running", runId });
    this.onBinding?.();
    this.changed(runId);
    this.communication?.accepted(binding.taskId);
    this.turn(binding.taskId, "running");
    this.ledger(() => this.control?.unknownSettled(binding.taskId));
  }
  /** Close a stopped, uncertain turn after owner inspection. This never submits another run. */
  async closeUnknown(claimId: string): Promise<void> {
    this.validate();
    const binding = this.store.get<RunBinding>("communication_runs", claimId);
    if (!binding || binding.phase !== "unknown") throw new WorkError("unknown_run_not_found", 404);
    if (binding.runId && (await this.host.get(binding.runId)).status === "running") throw new WorkError("host_run_still_running");
    const current = this.work.inspect(claimId);
    if (current.claimId !== claimId || current.newInput) throw new WorkError("claim_not_current");
    this.store.set("communication_runs", claimId, { ...binding, phase: "finished", error: "unknown_run_closed_by_owner" });
    this.work.update(claimId, current.cancelRequested ? "cancelled" : "fail", "本轮执行已结束；未确认的结果需要人工检查。", undefined, this.instanceId);
    this.finishWork(binding.taskId, current.cancelRequested ? "canceled" : "failed");
    this.ledger(() => this.control?.unknownSettled(binding.taskId));
  }
}
