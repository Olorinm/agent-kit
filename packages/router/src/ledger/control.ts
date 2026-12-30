import { checkBatch, quotedUploads } from "./blobs-hub.js";
import { steerRun, type Dispatch } from "../execution/steer.js";
import { OutboundBlockedError } from "../execution/outbound.js";
import { randomUUID } from "node:crypto";
import { ChannelHttpError } from "../http.js";
import type { ChannelInput, CommunicationCore } from "../communication/core.js";
import { interaction, type ApprovalOutcome } from "../communication/interaction.js";
import type { DurableStore } from "../communication/store.js";
import type { HostAdmission, HostCall, HostPort } from "../execution/host.js";
import type { RunBinding } from "../execution/host-worker.js";
import type { RunObservation } from "../execution/observation.js";
import { digest, key } from "../execution/protocol.js";
import { WorkError, type CliWork } from "../execution/work.js";
import { RETRY_CALL_PREFIX, type AgentLedger, type CardKind, type CardRecord, type CardStatus, type CardSurface, type LedgerEvent } from "./ledger.js";
import { closedRequestReply, expireRequests, requestInput, type WorkDisplay } from "./requests.js";
import type { WorkSender } from "../execution/delivery.js";
import { WEB_CONNECTION } from "./surfaces.js";

/** ADR 0005 16.1: the private browser link of a handoff card is never stored in the transcript. */
export const HANDOFF_LINK = "[私密链接，仅在卡片待处理时显示]";
export const redactLinks = (text: string) => text.replace(/https:\/\/[^\s"'<>）)]+/g, HANDOFF_LINK);
const redactDeep = (value: unknown): unknown => typeof value === "string" ? redactLinks(value) : Array.isArray(value) ? value.map(redactDeep)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactDeep(item)])) : value;
/** Chat commands that stop or steer the running turn (`HostWorker.handleInput`). They are never an answer to a card. */
export const STOP_COMMAND = /^(\/(?:cancel|stop)(?:@\w+)?|停止|停一下|取消|取消当前任务)$/i, STEER_COMMAND = /^\/steer\s+/i;
const approvalMethod = (name: string) => name === "approval" || name === "permission" || name === "session/request_permission" || /requestApproval$/.test(name);

/** Card kind of a Host interaction (ADR 4.1 `ledger_cards.kind`). */
export function cardKind(call: Pick<HostCall, "id" | "name">, sensitive: boolean): CardKind {
  if (sensitive) return "sensitive";
  if (call.id.startsWith("mau-approval:")) return "connector_approval";
  return approvalMethod(call.name) && !call.id.startsWith("mau-handoff:") ? "approval" : "question";
}
/**
 * Who started the turn a card belongs to, when that was not the owner: the admission of the work submission
 * (`WorkSessions.submit`) and its `sender`, both authored by the embedding product. Absent on a card of a turn the
 * owner started.
 */
export interface CardOrigin { kind: "delegation" | "schedule"; reference: string; sender?: WorkSender }
/** The first line of such a card's text, so every surface that shows the text says whose turn asks. */
export const cardOriginLine = (origin: CardOrigin) => origin.kind === "schedule" ? "［这一轮由定时任务发起，不是你发起的］"
  : origin.sender ? `［这一轮由 Agent「${origin.sender.name.replace(/\s+/g, " ")}」的消息发起，不是你发起的］` : "［这一轮由其他 Agent 的委托发起，不是你发起的］";
/** The card body stored in the `card` event. Handoff cards keep no private link (decision 15.2.14). */
export function cardBody(input: { cardId: string; agentId: string; turnId: string; claimId: string; call: HostCall; text: string;
  choices: CardView["choices"]; kind: CardKind; origin?: CardOrigin }) {
  const handoff = input.call.id.startsWith("mau-handoff:"), deadline = Date.parse(input.call.deadlineAt ?? "");
  return { cardId: input.cardId, agentId: input.agentId, turnId: input.turnId, claimId: input.claimId, callId: input.call.id, kind: input.kind,
    source: input.call.id.startsWith("mau-approval:") ? "mau-approval" : handoff ? "mau-handoff" : "host",
    text: handoff ? redactLinks(input.text) : input.text, choices: input.choices,
    freeText: input.kind === "question", native: { method: input.call.name, params: handoff ? redactDeep(input.call.input) : input.call.input ?? null },
    deadlineAt: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null, ...(input.origin ? { origin: input.origin } : {}) };
}
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export interface CardView {
  cardId: string; agentId: string; turnId: string; claimId: string; callId: string; kind: CardKind; source: string; text: string;
  choices: Array<{ choiceId: string; label: string; style?: "primary" | "danger"; outcome?: ApprovalOutcome }>; freeText: boolean; native?: { method: string; params: unknown };
  deadlineAt: string | null; status: CardStatus;
  /** What the product attached to an owner request (`WorkSessions.request` `display`). Router does not interpret it. */
  display?: WorkDisplay;
  /** Set when the card's turn was started by delegated or scheduled work, not by the owner. */
  origin?: CardOrigin;
  canRetry?: boolean;
}
export interface AnswerInput {
  key: string; by: string | null; surface: CardSurface;
  choiceId?: string | undefined; text?: string | undefined; result?: unknown; hasResult?: boolean;
}
export interface ControlDependencies {
  agentId: string; ownerPersonId: string; store: DurableStore; ledger: AgentLedger; core: CommunicationCore; work: CliWork;
  observation?: RunObservation | undefined; host?: HostPort | undefined;
  queueSteer?: (event: LedgerEvent, duplicate: boolean) => Promise<void>;
  /** Close an unknown run after the owner decided (HostWorker.closeUnknown). */
  closeUnknown?: ((claimId: string) => Promise<void>) | undefined;
  /** Drop the blob references of purged ledger attachments (`OwnerAttachments.releaseAgent`); set with `attachments`. */
  releaseAttachments?: ((attachmentIds: string[]) => void) | undefined;
  /** Wakes the worker loop immediately after a cancel or retry. */
  onWake?: (() => void) | undefined;
  /** Re-submit an owner-authored work turn (used by unknown-turn "重新执行" inside threads). */
  resubmitOwnerWork?: ((sessionKey: string, input: { text: string; admission: HostAdmission; retryOfTurnId: string }) => Promise<void>) | undefined;
}

/**
 * Phase 4 owner control over the ledger (ADR 0005 section 16): card answers from every surface into one card record,
 * the unknown-turn retry card, cancel, steer, reset and purge. Network calls never run inside a ledger transaction.
 */
type SteerInput = { personId: string; idempotencyKey: string; text: string; attachments?: string[] | undefined; attachmentSource?: string | string[] | undefined;
  /** Trusted product presentation. The ledger and a queue fallback keep the original text. */
  deliveryText?: string | undefined; display?: WorkDisplay | undefined };
type SteeringResult = { status: "accepted"; event: LedgerEvent } | { status: "unsupported" | "busy" | "not-applied" };

export class LedgerControl {
  private readonly steering = new Map<string, { hash: string; promise: Promise<SteeringResult> }>();
  /** A planned answer younger than this is still owned by its in-flight request. */
  replanGraceMs = 5_000;
  constructor(readonly deps: ControlDependencies) {}
  private get ledger() { return this.deps.ledger; }
  private tx<T>(work: () => T): T { return this.deps.store.db.isTransaction ? work() : this.deps.store.transaction(work); }

  card(cardId: string): CardRecord | undefined { return this.ledger.cardRecord(cardId); }
  /** The API `Card`: stored body, current status. A pending handoff card shows the live text (with its private link). */
  async view(cardId: string, live = false): Promise<CardView> {
    const record = this.card(cardId); if (!record) throw new WorkError("card_not_found", 404);
    const stored = (this.ledger.event(record.eventId)?.body.card ?? {}) as Partial<CardView>;
    const view = { ...stored, cardId, source: record.source, kind: record.kind, status: record.status } as CardView;
    if (record.source === "router") view.canRetry = !!this.ownerRetry(record.turnId);
    if (live && record.status === "pending" && record.source === "mau-handoff") {
      const call = await this.liveCall(record).catch(() => undefined);
      if (call) return { ...view, text: interaction(call).text, native: { method: call.name, params: call.input ?? null } };
    }
    return view;
  }
  private async liveCall(card: CardRecord): Promise<HostCall | undefined> {
    if (!this.deps.observation) return undefined;
    const { calls } = await this.deps.observation.run(card.claimId);
    return calls.find((item) => item.id === card.callId);
  }

  /** Status mapping (ADR 16.1): approvals by their allow/deny choice, everything else `answered`. */
  outcome(card: CardRecord, result: unknown): Exclude<CardStatus, "pending"> {
    if (card.kind === "connector_approval") return (result as { choice?: unknown } | null)?.choice === "once" ? "approved" : "rejected";
    if (card.kind !== "approval") return "answered";
    const body = this.ledger.event(card.eventId)?.body.card as {
      native?: { method?: string; params?: { options?: Array<{ optionId?: string; kind?: string }> } };
      choices?: CardView["choices"];
    } | undefined;
    const native = body?.native;
    if (native?.method === "session/request_permission") {
      const id = (result as { outcome?: { optionId?: unknown } } | null)?.outcome?.optionId;
      const kind = native.params?.options?.find((option) => option.optionId === id)?.kind ?? "";
      return kind.startsWith("allow") ? "approved" : kind.startsWith("reject") ? "rejected" : "answered";
    }
    for (const choice of body?.choices ?? []) {
      if (!choice.outcome) continue;
      const stored = this.ledger.cardChoice(card.cardId, choice.choiceId);
      if (stored && same(JSON.parse(String(stored.result)), result)) return choice.outcome;
    }
    const allow = this.ledger.cardChoice(card.cardId, "0"), deny = this.ledger.cardChoice(card.cardId, "1");
    if (allow && same(JSON.parse(String(allow.result)), result)) return "approved";
    if (deny && same(JSON.parse(String(deny.result)), result)) return "rejected";
    return "answered";
  }
  /** Commit (ADR 16.1 step 7). `closed` is false when another surface closed the card first. */
  commit(card: CardRecord, result: unknown, fields: { by?: string | null; summary?: string | null; surface?: CardSurface } = {}): boolean {
    const closed = this.tx(() => this.ledger.cardStatus(card.cardId, this.outcome(card, result), { answeredBy: fields.by ?? card.answeredBy, summary: fields.summary ?? card.summary,
      ...(fields.surface ? { surface: fields.surface } : {}) }));
    // An answer given in the web is announced in the external conversation the card was sent to.
    if (closed && (fields.surface ?? card.surface) === "web") {
      const input = card.source === "product" ? requestInput(this.deps.core, card)
        : typeof card.route === "string" ? this.deps.core.inputById(card.route) : undefined;
      if (input && input.connectionId !== "web" && this.deps.core.capabilitiesOf(input)) {
        try { this.deps.core.notice(input, "已在网页回答。", `web-answer:${card.cardId}`); } catch { /* The card state is already committed. */ }
      }
    }
    return closed;
  }
  /** Close a card whose call ended without a Router answer. A planned answer that reached the Host is committed. */
  close(card: CardRecord, reason: "ended" | "left", at = Date.now()): void {
    const fresh = this.card(card.cardId); if (!fresh || fresh.status !== "pending") return;
    if (fresh.answerKey) { this.commit(fresh, fresh.result); return; }
    const expired = fresh.deadlineAt !== null && fresh.deadlineAt <= at;
    this.tx(() => this.ledger.cardStatus(fresh.cardId, expired ? "expired" : reason === "ended" ? "canceled" : "answered", { surface: "host" }));
  }
  /** Worker observation: open cards of a running run whose call is no longer pending. */
  observe(runId: string, pending: HostCall[]): void {
    const ids = new Set(pending.filter((call) => call.kind === "interaction").map((call) => call.id));
    for (const card of this.ledger.openCards({ runId })) if (!ids.has(card.callId)) this.close(card, "left");
  }
  /** The run finished: every open card of it closes. */
  ended(runId: string): void { for (const card of this.ledger.openCards({ runId })) this.close(card, "ended"); }

  /**
   * Answer a card (ADR 16.1 steps 3-7). Scope and HTTP idempotency are checked by the caller. Returns `stale` when the
   * card was answered elsewhere, expired or its call is gone. A Host or network failure leaves the planned answer in
   * place (503 `card_answer_pending`); the worker re-resolves it.
   */
  async answer(cardId: string, input: AnswerInput): Promise<{ status: "accepted" | "stale"; card: CardView }> {
    let card = this.card(cardId); if (!card) throw new WorkError("card_not_found", 404);
    // An owner request past its deadline is expired before it can be answered.
    if (card.source === "product" && card.status === "pending") { expireRequests(this.ledger, this.deps.core); card = this.card(cardId)!; }
    const stale = async () => ({ status: "stale" as const, card: await this.view(cardId) });
    // The worker completed this request's planned answer (after a Host failure or crash): it is this request's answer.
    if (card.status !== "pending" && card.answerKey === input.key) return { status: "accepted", card: await this.view(cardId) };
    if (card.status !== "pending" || card.answerKey && card.answerKey !== input.key) return stale();
    if (card.kind === "sensitive") throw new WorkError("sensitive_input_requires_native_entry", 422);
    let result: unknown, summary: string | undefined;
    if (card.answerKey === input.key) { result = card.result; summary = card.summary ?? undefined; }
    else {
      const body = (this.ledger.event(card.eventId)?.body.card ?? {}) as Partial<CardView>;
      if (input.choiceId !== undefined) {
        const choice = this.ledger.cardChoice(cardId, input.choiceId);
        if (!choice) throw new WorkError("choice_not_found", 422);
        result = JSON.parse(String(choice.result)); summary = body.choices?.find((item) => item.choiceId === input.choiceId)?.label ?? input.choiceId;
      } else if (input.text !== undefined) {
        // An approval is a choice on every surface; text is not a decision.
        if (card.kind === "approval" || card.kind === "connector_approval") throw new WorkError("invalid_answer", 422).with({ detail: "approval_requires_choice" });
        summary = Array.from(input.text).slice(0, 140).join("");
        if (card.source === "router" || card.source === "product") {
          const index = (body.choices ?? []).findIndex((item) => item.label === input.text!.trim());
          const choice = index >= 0 ? this.ledger.cardChoice(cardId, String(index)) : undefined;
          if (!choice) throw new WorkError("invalid_answer", 422).with({ detail: "interaction_choice_required" });
          result = JSON.parse(String(choice.result));
        } else {
          const call = await this.liveCall(card);
          if (!call || call.status !== "pending") { this.close(card, "left"); return stale(); }
          try { result = interaction(call).answer(input.text); }
          catch (error) { throw new WorkError("invalid_answer", 422).with({ detail: error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : "invalid_answer" }); }
        }
      } else if (input.hasResult) {
        if (card.source !== "host" || card.kind !== "question") throw new WorkError("choice_or_text_required", 422);
        result = input.result; summary = "";
      } else throw new WorkError("choice_or_text_required", 422);
      const answer = { key: input.key, result, by: input.by, surface: input.surface, ...(summary ? { summary } : {}) };
      // An owner request has no call to resolve: its answer is the card, planned and committed as one step.
      const planned = this.tx(() => {
        const state = this.ledger.planAnswer(cardId, answer);
        if (state !== "closed" && state !== "taken" && card!.source === "product") this.commit(this.card(cardId)!, result, { by: input.by, ...(summary !== undefined ? { summary } : {}), surface: input.surface });
        return state;
      });
      if (planned === "closed" || planned === "taken") return stale();
      card = this.card(cardId)!;
      if (card.source === "product") return { status: "accepted", card: await this.view(cardId) };
    }
    const settled = await this.deliver(card, result);
    if (settled === "stale") return stale();
    this.commit(card, result, { by: input.by, ...(summary !== undefined ? { summary } : {}), surface: input.surface });
    return { status: "accepted", card: await this.view(cardId) };
  }
  /** Step 6: resolve through RunObservation (Host, or Mau's synthetic calls), or run a Router-native card. */
  private async deliver(card: CardRecord, result: unknown): Promise<"done" | "stale"> {
    if (card.source === "router") { await this.retryDecision(card, result); return "done"; }
    if (card.source === "product") return "done";
    const observation = this.deps.observation;
    if (!observation) throw new WorkError("host_observation_unavailable", 409);
    try { await observation.resolve(card.claimId, card.callId, result); return "done"; }
    catch (error) {
      if (error instanceof OutboundBlockedError) throw error;
      const status = error instanceof WorkError ? error.status : error instanceof ChannelHttpError ? error.status : 0;
      const code = error instanceof Error ? error.message : "";
      if (status === 404) { this.tx(() => this.ledger.cardStatus(card.cardId, "expired", { surface: "host" })); return "stale"; }
      if (status === 409) { this.tx(() => this.ledger.unplanAnswer(card.cardId, card.answerKey ?? "")); return "stale"; }
      if (status === 400 || status === 422) {
        this.tx(() => this.ledger.unplanAnswer(card.cardId, card.answerKey ?? ""));
        throw new WorkError("invalid_answer", 422).with({ detail: /^[a-z0-9_]+$/.test(code) ? code : "invalid_answer" });
      }
      throw new WorkError("card_answer_pending", 503).with({ retryAfterMs: 1000 });
    }
  }
  /** Answers from the run API and Mau's call endpoint (ADR 16.1 "one record"): plan, resolve, commit. */
  async record(runId: string, callId: string, input: { by: string | null; surface: CardSurface; result: unknown }, resolve: () => Promise<void>): Promise<"accepted" | "stale"> {
    const card = this.ledger.cardByCall(runId, callId);
    if (!card) { await resolve(); return "accepted"; }
    const key = `${input.surface}:${randomUUID()}`;
    const planned = this.tx(() => this.ledger.planAnswer(card.cardId, { key, result: input.result, by: input.by, surface: input.surface }));
    if (planned !== "planned") return "stale";
    try { await resolve(); } catch (error) { this.tx(() => this.ledger.unplanAnswer(card.cardId, key)); throw error; }
    this.commit(this.card(card.cardId)!, input.result, { by: input.by, surface: input.surface });
    return "accepted";
  }
  /** Worker tick: planned answers whose resolve did not complete (crash or Host failure) are resolved again once more. */
  async reresolve(now = Date.now(), graceMs = this.replanGraceMs): Promise<void> {
    for (const card of this.ledger.plannedCards()) {
      if (card.updatedAt > now - graceMs) continue;
      try { if ((await this.deliver(card, card.result)) === "done") this.commit(this.card(card.cardId) ?? card, card.result); }
      catch { /* Retried on the next tick; the Host arbitrates repeated identical answers. */ }
    }
  }

  private ownerRetry(turnId: string) {
    const turn = this.ledger.turn(turnId);
    const origin = turn?.originEventId ? this.ledger.event(turn.originEventId) : undefined;
    const saved = this.deps.store.get<{ admission?: HostAdmission; input?: string }>("work_session_inputs", turnId);
    if (!this.deps.resubmitOwnerWork || turn?.admission !== "work" || turn.replyRoute || origin?.senderType !== "person"
        || origin.senderId !== this.deps.ownerPersonId || origin.body.redacted || saved?.admission?.kind !== "owner"
        || saved.admission.agentId !== this.deps.agentId || typeof saved.input !== "string") return;
    return { sessionKey: turn.sessionKey, text: saved.input, admission: saved.admission, retryOfTurnId: turnId };
  }
  /** ADR 6.2.4: an unknown turn gets a "重新执行 / 不用了" card. It is never replayed automatically. */
  unknownTurn(binding: Pick<RunBinding, "claimId" | "taskId" | "contextId">): void {
    const ledger = this.ledger, turn = ledger.turn(binding.taskId); if (!turn) return;
    const callId = `${RETRY_CALL_PREFIX}${binding.taskId}`, runId = `router:${binding.claimId}`;
    const cardId = `cd_${digest(key(runId, callId)).slice(0, 40)}`;
    if (ledger.card(cardId)) return;
    const text = "这一轮执行中断，结果无法确认，系统不会自动重复执行。要重新执行吗？";
    const labels = ["重新执行", "不用了"], results = [{ action: "retry" }, { action: "skip" }];
    // Work retries are available only on the owner transcript.
    const input = this.deps.core.input(binding.taskId), external = input && !input.routed && input.connectionId !== "web";
    const nativeButtons = external ? this.deps.core.capabilities(binding.taskId)?.buttons : undefined;
    const tokens = labels.map((_label, index) => digest(key(callId, String(index))).slice(0, 32));
    this.tx(() => {
      const event = ledger.append(turn.sessionKey, { kind: "card", role: "assistant", senderType: "system", senderId: "router", turnId: binding.taskId,
        idempotencyKey: `card:${cardId}`, body: { card: { cardId, agentId: this.deps.agentId, turnId: binding.taskId, claimId: binding.claimId, callId,
          kind: "question", source: "router", text, canRetry: !!this.ownerRetry(binding.taskId), choices: labels.map((label, index) => ({ choiceId: String(index), label, style: index ? "danger" : "primary" })),
          freeText: false, deadlineAt: null } } }).event;
      ledger.addCard({ cardId, callId, runId, claimId: binding.claimId, turnId: binding.taskId, sessionKey: turn.sessionKey, eventId: event.eventId,
        kind: "question", source: "router", deadlineAt: null });
      labels.forEach((_label, index) => ledger.addCardToken(tokens[index]!, cardId, String(index), results[index]));
      if (external) {
        const body = `${text}\n${nativeButtons ? "可点击选项，或直接回复“重新执行”或“不用了”。" : "请回复“重新执行”或“不用了”。"}`;
        const noticeId = this.deps.core.notice(input!, body, `question:${callId}`, { text: body, ...(nativeButtons ? { buttons: labels.map((label, index) => ({ label, token: tokens[index]! })) } : {}) });
        ledger.attachDelivery(noticeId, event.eventId);
      }
    });
  }
  /** The unknown turn was reconciled or closed elsewhere: its unanswered retry card is withdrawn. */
  unknownSettled(turnId: string): void {
    for (const card of this.ledger.openCards({ turnId })) if (card.source === "router" && !card.answerKey)
      this.tx(() => this.ledger.cardStatus(card.cardId, "canceled", { surface: "host" }));
  }
  /** "重新执行": close the unknown run, then queue a copy of the original input marked as a possible duplicate. */
  private async retryDecision(card: CardRecord, result: unknown): Promise<void> {
    const retry = (result as { action?: unknown } | null)?.action === "retry";
    const unplan = () => this.tx(() => this.ledger.unplanAnswer(card.cardId, card.answerKey ?? ""));
    if (retry && this.ledger.turn(card.turnId)?.admission === "work" && !this.ownerRetry(card.turnId)) {
      unplan();
      throw new WorkError("retry_not_allowed", 403);
    }
    try { await this.deps.closeUnknown?.(card.claimId); }
    catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "host_run_still_running") { this.tx(() => this.ledger.unplanAnswer(card.cardId, card.answerKey ?? "")); throw new WorkError("turn_still_running", 409); }
      if (code !== "unknown_run_not_found" && code !== "claim_not_current") throw new WorkError("card_answer_pending", 503).with({ retryAfterMs: 1000 });
    }
    if (!retry) return;
    const original = this.deps.core.input(card.turnId);
    if (!original) {
      const input = this.ownerRetry(card.turnId);
      if (!input || !this.deps.resubmitOwnerWork) { unplan(); throw new WorkError("retry_not_allowed", 403); }
      try { await this.deps.resubmitOwnerWork(input.sessionKey, input); }
      catch (error) { unplan(); throw error; }
      this.deps.onWake?.();
      return;
    }
    // Product work is the product's to submit again; only a received message is queued a second time.
    if (original.routed) return;
    const ledger = this.ledger, externalId = `${original.source.externalId}:retry:${card.turnId}`.slice(0, 512);
    this.tx(() => {
      const record = this.deps.core.receive(original.connectionId, { ...original.source, externalId,
        ...(original.connectionId === "web" ? { reply: { ...original.source.reply, messageId: externalId } } : {}) });
      const claim = ledger.claimFor(original.connectionId, externalId);
      if (!claim?.eventId) return;
      ledger.annotate(claim.eventId, { body: { possibleDuplicate: true } });
      ledger.markRetry(record.id, original.id);
    });
    this.deps.onWake?.();
  }

  /** A submitting or running Host may already have received the text. Withdrawal must not stop it. */
  async cancelUnsubmitted(turnId: string): Promise<boolean> {
    if (this.ledger.turn(turnId)?.state !== "queued" || !this.ledger.allInputsRedacted(turnId) || !this.deps.work.has(turnId)) return false;
    const { claimId } = this.deps.work.inspect(turnId);
    const binding = claimId && this.deps.store.get<RunBinding>("communication_runs", claimId);
    if (binding && binding.phase !== "checking") return false;
    await this.deps.work.cancel(turnId);
    this.deps.onWake?.();
    return true;
  }

  /** Redact an owner-authored message in a work/thread session, canceling its queued turn if it has not started yet. */
  async redactWork(sessionKey: string, eventId: string, personId: string, idempotencyKey: string): Promise<{ duplicate: boolean; event: LedgerEvent; dropped: boolean }> {
    const ledger = this.ledger, target = ledger.event(eventId);
    if (!target || target.sessionKey !== sessionKey) throw new WorkError("event_not_found", 404);
    const allowedKey = target.idempotencyKey?.startsWith("work:") || target.idempotencyKey?.startsWith(`web:${personId}:`);
    if (target.kind !== "message" || target.senderType !== "person" || target.senderId !== personId || !allowedKey)
      throw new WorkError("redaction_not_allowed", 403);
    const keyName = `redact:${personId}:${idempotencyKey}`;
    const prior = ledger.eventByKey(sessionKey, keyName);
    if (prior && prior.refEventId !== eventId) throw new WorkError("idempotency_conflict", 409);
    if (prior) return { duplicate: true, event: prior, dropped: false };
    const existing = ledger.references(eventId, "redaction")[0];
    if (existing) return { duplicate: true, event: existing, dropped: false };
    let dropped = false, released: string[] = [];
    const queuedTurnId = target.turnId && ledger.turn(target.turnId)?.state === "queued" ? target.turnId : undefined;
    const event = this.tx(() => {
      const pending = ledger.inputForEvent(eventId), inputId = pending?.input_id as string | undefined;
      if (pending?.state === "queued" && inputId) {
        ledger.updateInput(inputId, "dropped", { reason: "redacted" });
        dropped = true;
      }
      if (inputId) ledger.clearText(inputId);
      released = ledger.detachAttachments(eventId);
      ledger.redactBody(eventId);
      if (target.turnId && ledger.turn(target.turnId)?.originEventId === eventId) {
        const saved = this.deps.store.get<Record<string, unknown>>("work_session_inputs", target.turnId);
        if (saved) {
          const { inputItems, context, ...rest } = saved;
          this.deps.store.set("work_session_inputs", target.turnId, { ...rest, input: "" });
        }
      }
      return ledger.append(sessionKey, {
        kind: "redaction", role: "system", senderType: "person", senderId: personId,
        refEventId: eventId, idempotencyKey: keyName, body: { targetEventId: eventId },
      }).event;
    });
    if (released.length) this.deps.releaseAttachments?.(released);
    if (queuedTurnId) dropped = await this.cancelUnsubmitted(queuedTurnId);
    return { duplicate: false, event, dropped };
  }

  /** ADR 16.2 cancel. The Host cancel follows through the worker; the turn becomes `canceled` by its turn event. */
  async cancel(sessionKey: string, turnId: string): Promise<{ status: "accepted" } | { status: "already_finished"; state: string }> {
    const turn = this.ledger.turn(turnId);
    if (!turn || turn.sessionKey !== sessionKey) throw new WorkError("turn_not_found", 404);
    if (["completed", "failed", "canceled"].includes(turn.state)) return { status: "already_finished", state: turn.state };
    await this.deps.work.cancel(turnId);
    this.tx(() => this.ledger.append(sessionKey, { kind: "notice", role: "system", senderType: "system", senderId: "router", turnId,
      idempotencyKey: `cancel:${turnId}`, body: { code: "cancel_requested", text: "正在停止当前任务。", level: "info" } }));
    this.deps.onWake?.();
    return { status: "accepted" };
  }
  /** The event and dispatch intent commit together. No dispatcher can take the input mid-injection. */
  async steer(sessionKey: string, turnId: string, input: SteerInput): Promise<SteeringResult> {
    const id = digest(key(sessionKey, input.personId, input.idempotencyKey));
    const hash = digest([turnId, input.text, input.attachments ?? [], input.attachmentSource ?? null,
      ...(input.display || input.deliveryText !== undefined ? [input.display, input.deliveryText] : [])]);
    const active = this.steering.get(id);
    if (active) {
      if (active.hash !== hash) throw new WorkError("idempotency_conflict", 409);
      return active.promise;
    }
    const promise = this.inject(sessionKey, turnId, input, id, hash);
    this.steering.set(id, { hash, promise });
    try { return await promise; } finally { this.steering.delete(id); }
  }
  private async inject(sessionKey: string, turnId: string, input: SteerInput, id: string, hash: string): Promise<SteeringResult> {
    const { store, core, host, agentId } = this.deps, ledger = this.ledger;
    const turn = ledger.turn(turnId);
    if (!turn || turn.sessionKey !== sessionKey) throw new WorkError("turn_not_found", 404);
    const idempotencyKey = `web:${input.personId}:${input.idempotencyKey}`, prior = ledger.eventByKey(sessionKey, idempotencyKey);
    if (prior) {
      if (prior.body.dispatchHash !== hash && !prior.body.redacted) throw new WorkError("idempotency_conflict", 409);
      if (prior.body.steerStatus === "failed") throw new WorkError(String(prior.body.steerError ?? "steer_failed"), 409);
      if (prior.body.steerStatus === "blocked") throw new OutboundBlockedError("policy_block");
      return { status: "accepted", event: prior };
    }
    if (ledger.session(sessionKey)?.window !== turn.window) throw new WorkError("turn_not_running", 409);
    const binding = store.runs.byTask(turnId).map(({ value }) => value)
      .find(item => item.taskId === turnId && item.phase === "running");
    const busy = ledger.busy(sessionKey);
    const runId = busy.activeTurns.some(other => other !== turnId) || busy.queuedInputs.length ||
      ["completed", "failed", "canceled"].includes(turn.state) ||
      this.deps.work.has(turnId) && this.deps.work.inspect(turnId).cancelRequested ? undefined : binding?.runId;
    const ids = input.attachments ?? [], uploads = core.ownerUploads;
    const quoted = input.attachmentSource ? quotedUploads(ledger, input.attachmentSource) : [];
    if (input.attachmentSource && !quoted.length) throw new WorkError("attachment_not_found", 422);
    checkBatch(quoted);
    if ((!input.text.trim() && !ids.length && !quoted.length) || (ids.length && quoted.length)) throw new WorkError("invalid_steer", 422);
    if ((ids.length || quoted.length) && !uploads) throw new WorkError("attachments_unsupported", 422);
    const owner = { ownerId: uploads?.ownerId ?? "", personId: input.personId };
    const files = ids.length ? uploads!.service.reserve(owner, ids, { agentId }) : [];
    let event: LedgerEvent;
    try {
      event = ledger.atomic(() => {
        const { event } = ledger.append(sessionKey, { kind: "message", role: "user", senderType: "person", senderId: input.personId, turnId,
          idempotencyKey, body: { text: input.text, steer: true, channel: "web", targetTurn: turnId, dispatchHash: hash, steerStatus: "sending",
            ...(input.display && { display: input.display }), ...(files.length && { attachments: files }), ...(input.attachmentSource && { attachmentSource: input.attachmentSource }) } });
        if (files.length) uploads!.service.writeLedger(ledger, files, event.eventId);
        store.set("steer_pending", id, { eventId: event.eventId, turnId, runId, hash, status: "sending" } satisfies Dispatch);
        return event;
      });
    } catch (error) {
      if (files.length) uploads!.service.abort(owner.ownerId, ids, { agentId });
      throw error;
    }
    if (files.length) uploads!.service.commit(owner, ids);
    const attachments = [...quoted, ...files].map(file => ({ ...file, open: () => uploads!.service.stream(owner.ownerId, file) }));
    const result = await steerRun(host, runId, id, input.deliveryText ?? input.text, attachments);
    if (result.status === "blocked") { this.settle(id, event.eventId, "blocked"); throw result.error; }
    if (result.status === "accepted") this.settle(id, event.eventId, "accepted");
    else {
      const status = result.status === "unknown" ? "unknown" : "not-applied";
      ledger.atomic(() => {
        store.set("steer_pending", id, { eventId: event.eventId, turnId, runId, hash, status } satisfies Dispatch);
        this.ledger.updateSteer(event.eventId, status);
      });
      if (status === "not-applied") await this.reconcileOne(id);
    }
    return { status: "accepted", event: ledger.event(event.eventId) ?? event };
  }
  private settle(id: string, eventId: string, status: string, error?: string) {
    this.ledger.atomic(() => {
      this.ledger.updateSteer(eventId, status, error ? { error } : {});
      this.deps.store.delete("steer_pending", id);
    });
  }
  // Count attempts independently across ticks and restarts. A failed lookup says nothing about delivery.
  private readonly maxSteerAttempts = 3;
  private readonly reconciling = new Set<string>();
  /** Unknown delivery never reserves the next turn. A lost HTTP response may have a durable Host receipt. */
  async reconcileSteers() {
    for (const { id, value } of this.deps.store.documents<Dispatch>("steer_pending", "reconcile",
      "SELECT id,value FROM documents WHERE collection='steer_pending' ORDER BY rowid")) {
      if (!value.eventId || this.steering.has(id)) continue;
      try {
        const turn = this.ledger.turn(value.turnId);
        if (value.status !== "not-applied" && turn && !["completed", "failed", "canceled"].includes(turn.state)) continue;
        await this.reconcileOne(id);
      } catch (error) {
        console.warn(JSON.stringify({ event: "steer_reconcile_failed", id, code: error instanceof WorkError ? error.message : "unexpected_error" }));
      }
    }
  }
  private async reconcileOne(id: string) {
    const { store, host } = this.deps, ledger = this.ledger;
    const intent = store.get<Dispatch>("steer_pending", id);
    if (!intent || this.reconciling.has(id)) return;
    this.reconciling.add(id);
    let fallback = intent.fallback;
    try {
      let receipt: "accepted" | "not-applied" | "unknown" | undefined = fallback;
      if (!receipt) {
        try {
          receipt = intent.status === "not-applied" || !intent.runId ? "not-applied"
            : await host?.steerReceipt?.(intent.runId, id) ?? "unknown";
        } catch {
          const receiptFailures = (intent.receiptFailures ?? 0) + 1;
          if (receiptFailures < this.maxSteerAttempts) {
            store.set("steer_pending", id, { ...intent, receiptFailures });
            return;
          }
          receipt = "unknown";
        }
      }
      const event = ledger.event(intent.eventId);
      if (!event || event.body.redacted || ledger.session(event.sessionKey)?.window !== event.window)
        throw new WorkError("steer_expired", 409);
      if (receipt === "accepted") return this.settle(id, event.eventId, "accepted");
      fallback = receipt;
      if (fallback === "unknown") ledger.updateSteer(event.eventId, "unknown", { duplicate: true });
      if (intent.channelInput) {
        const state = ledger.input(intent.channelInput)?.state;
        if (state === "control" || state === "starting") ledger.updateInput(intent.channelInput, "queued",
          { reason: fallback === "unknown" ? "steer_duplicate" : "steer_queue" });
      } else {
        if (!this.deps.queueSteer) throw new WorkError("steer_queue_unavailable", 409);
        await this.deps.queueSteer(event, fallback === "unknown");
      }
      this.settle(id, event.eventId, "queued");
      this.deps.onWake?.();
    } catch (error) {
      if (error instanceof OutboundBlockedError) {
        this.settle(id, intent.eventId, "blocked");
        throw error;
      }
      const status = error instanceof WorkError || error instanceof ChannelHttpError ? error.status : 0;
      const code = error instanceof Error ? error.message : "";
      const terminal = (status >= 400 && status < 500 && ![408, 425, 429].includes(status)
        && !["session_busy", "work_session_busy"].includes(code))
        || ["steer_expired", "attachment_not_found", "session_archived", "session_not_found",
          "too_many_attachments", "attachments_too_large", "steer_queue_unavailable"].includes(code);
      const queueFailures = (intent.queueFailures ?? 0) + 1;
      if (terminal || queueFailures >= this.maxSteerAttempts) {
        // Never expose a transport error or upstream response in the ledger.
        const reason = terminal && /^[a-z][a-z0-9_]{0,80}$/.test(code) ? code : "steer_queue_failed";
        this.settle(id, intent.eventId, "failed", reason);
        throw new WorkError(reason, 409);
      }
      // Keep the fallback decision stable: the queue uses a deterministic id and payload fingerprint.
      store.set("steer_pending", id, { ...intent, fallback, queueFailures });
      throw error;
    } finally { this.reconciling.delete(id); }
  }
  /**
   * Cancel active turns and drop inputs that are not turns yet (reset or purge with `cancelActive`). `except` is the
   * input that carries the command itself, which the dispatcher holds while it runs.
   */
  private async clear(sessionKey: string, reason: string, cancelActive: boolean, except?: string): Promise<void> {
    const pending = this.ledger.busy(sessionKey);
    const busy = { activeTurns: pending.activeTurns, queuedInputs: pending.queuedInputs.filter((inputId) => inputId !== except) };
    if (!busy.activeTurns.length && !busy.queuedInputs.length) return;
    if (!cancelActive) throw new WorkError("session_busy", 409).with({ activeTurns: busy.activeTurns, queuedInputs: busy.queuedInputs.length });
    for (const turnId of busy.activeTurns) await this.deps.work.cancel(turnId).catch(() => undefined);
    this.tx(() => {
      for (const inputId of busy.queuedInputs) this.ledger.updateInput(inputId, "dropped", { reason });
    });
  }
  /** ADR 16.3 reset of the shared session: every owner channel continues in the new window. */
  async reset(sessionKey: string, options: { cancelActive?: boolean; commandInput?: string } = {}): Promise<{ window: number; event: LedgerEvent }> {
    if (!this.ledger.session(sessionKey)) throw new WorkError("chat_not_found", 404);
    await this.clear(sessionKey, "reset", Boolean(options.cancelActive), options.commandInput);
    return this.tx(() => this.ledger.reset(sessionKey));
  }
  /**
   * ADR 16.4 purge: the transcript is deleted, claims are tombstoned without their content (hashes and ids are kept)
   * and the chat continues in a new window. Media read for the model from the session's messages goes too.
   */
  async purge(sessionKey: string, options: { cancelActive?: boolean; beforeCommit?(nextWindow: number, native: string[]): void } = {}): Promise<{ generation: number; purgedEvents: number; window: number }> {
    if (!this.ledger.session(sessionKey)) throw new WorkError("chat_not_found", 404);
    await this.clear(sessionKey, "purge", Boolean(options.cancelActive));
    const result = this.tx(() => {
      const purged = this.ledger.purge(sessionKey);
      for (const inputId of purged.inputIds) this.deps.store.delete("communication_media", inputId);
      // The ledger retains window identities for late deliveries. Strip execution copies
      // while the same transaction still fences new turns.
      const native = new Set<string>();
      const store = this.deps.store;
      const windows = store.db.prepare("SELECT context_id FROM ledger_session_windows WHERE session_key=?").all(sessionKey);
      for (const window of windows) {
        const context = String(window.context_id);
        const session = store.get<{ sessionId: string }>("execution_sessions", context);
        if (session) native.add(session.sessionId);
        for (const { id, value } of store.runs.byContext(context)) {
          native.add(value.sessionId);
          store.delete("communication_run_archives", id);
          store.delete("execution_results", value.taskId);
          store.set("communication_runs", id, { ...value, input: "" });
        }
      }
      options.beforeCommit?.(purged.window,[...native]);
      return { generation: purged.generation, purgedEvents: purged.purgedEvents, window: purged.window, attachmentIds: purged.attachmentIds };
    });
    // ADR 16.4: the purged rows' blob references go too (the hub is another file, so after the agent transaction; the
    // blob itself is swept after its grace period).
    if (result.attachmentIds.length) this.deps.releaseAttachments?.(result.attachmentIds);
    return { generation: result.generation, purgedEvents: result.purgedEvents, window: result.window };
  }

  /**
   * Control commands from any owner channel (ADR 16.3): `/new`, `/reset`, `新对话`. The reply goes to that conversation
   * only. Also answers to the retry card by its button or its exact label.
   */
  async command(input: ChannelInput): Promise<boolean> {
    const text = input.source.text.trim(), core = this.deps.core;
    if (/^(\/(?:new|reset)(?:@\w+)?|新对话)$/i.test(text) && core.isOwnerInput(input) && this.ledger.session(input.conversationId)?.kind === "owner_main") {
      try { await this.reset(input.conversationId, { commandInput: input.id }); core.notice(input, "已开始新对话。", "reset"); }
      catch (error) {
        if (!(error instanceof WorkError) || error.message !== "session_busy") throw error;
        core.notice(input, "当前任务进行中，请先停止。", "reset-busy");
      }
      return true;
    }
    if (!core.isOwnerInput(input)) return false;
    const token = input.source.action ? this.ledger.cardToken(input.source.action.token) : undefined;
    if (await this.requestAnswer(input, token ? { cardId: String(token.card_id), choiceId: String(token.choice_id) } : undefined, text)) return true;
    const cards = this.ledger.openCards({ sessionKey: input.conversationId }).filter((card) => card.source === "router");
    const card = token ? cards.find((item) => item.cardId === token.card_id) : cards.length === 1 ? cards[0] : undefined;
    if (!card || !token && !["重新执行", "不用了"].includes(text)) return false;
    const answered = await this.answer(card.cardId, { key: `channel:${input.id}`, by: core.ownerPersonId ?? null, surface: "channel",
      ...(token ? { choiceId: String(token.choice_id) } : { text }) });
    core.notice(input, answered.status === "stale" ? "这个问题已经回答过了。" : "已收到回答。", "retry-answer");
    return true;
  }
  /**
   * The owner's answer to an owner request from a channel (ADR 20.3): its button, or for a `question` request a reply
   * with the exact label or the number of a choice (an `approval` request takes its button only). A reply names its request by quoting the card's message. Without a quote a label must
   * belong to one request while only requests wait in the session. A number is taken only for a card that was sent to
   * this conversation as a numbered list, and without a quote only while it is the only card waiting. A stop or steer
   * command is never an answer. Anything else is an ordinary message, or an answer to a question of a run.
   */
  private async requestAnswer(input: ChannelInput, token: { cardId: string; choiceId: string } | undefined, text: string): Promise<boolean> {
    const core = this.deps.core, ledger = this.ledger, key = `channel:${input.id}`;
    const labels = (card: CardRecord) => ((ledger.event(card.eventId)?.body.card as Partial<CardView> | undefined)?.choices ?? []).map((choice) => choice.label);
    const confirm = (card: CardRecord) => core.notice(input, card.answerKey === key ? `已收到回答：${card.summary ?? ""}。` : closedRequestReply(card), "request-answer");
    // This message already answered a request (a restart between the answer and the end of dispatch): it is not read again.
    const answeredBefore = ledger.cardByAnswer(key);
    if (answeredBefore?.source === "product") { confirm(answeredBefore); return true; }
    if (!token && (STOP_COMMAND.test(text) || STEER_COMMAND.test(text))) return false;
    expireRequests(ledger, core);
    let cardId: string, choiceId: string;
    if (token) {
      const card = this.card(token.cardId);
      if (!card || card.source !== "product" || card.sessionKey !== input.conversationId) return false;
      cardId = card.cardId; choiceId = token.choiceId;
    } else {
      // An approval request is answered by its button or in the web console, never by a typed label or number.
      const open = ledger.openCards({ sessionKey: input.conversationId }).filter((card) => card.source === "product" && card.kind === "question");
      if (!open.length || !text) return false;
      // The owner saw numbers only where the card was sent without buttons.
      const listed = (card: CardRecord) => ledger.deliveriesFor(card.eventId).some((row) => row.purpose === "card" && row.connectionId === input.connectionId &&
        !(row.content as { buttons?: unknown[] } | null)?.buttons?.length);
      const quotedId = input.source.quoted?.messageId, waiting = ledger.pendingCards(input.conversationId);
      const candidates = quotedId ? open.filter((card) => ledger.deliveriesFor(card.eventId).some((row) => row.platformMessageId?.split(",").includes(quotedId))) : open;
      // A reply that quotes something else is not about a request.
      if (!candidates.length) return false;
      const named = candidates.filter((card) => labels(card).includes(text));
      const numbered = !named.length && /^[1-9]$/.test(text) && (quotedId ? candidates.length === 1 : waiting === 1) && listed(candidates[0]!) && Number(text) <= labels(candidates[0]!).length;
      if (!named.length && !numbered) return false;
      // Several requests carry the label, or a question of a run waits as well: the owner has to say which one is meant.
      if (named.length > 1 || named.length && !quotedId && waiting > open.length) { core.notice(input, "有多个问题等待回答，请点击对应问题的选项，或引用对应的消息回复。", "ambiguous-question"); return true; }
      const card = named[0] ?? candidates[0]!;
      cardId = card.cardId; choiceId = String(named.length ? labels(card).indexOf(text) : Number(text) - 1);
    }
    // An answer typed in the web chat is a web answer: the conversation the card was sent to is told.
    await this.answer(cardId, { key, by: core.ownerPersonId ?? null, surface: input.connectionId === WEB_CONNECTION ? "web" : "channel", choiceId });
    confirm(this.card(cardId)!);
    return true;
  }
}
