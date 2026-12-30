import { randomBytes } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import type { DurableStore } from "../communication/store.js";
import { digest, key } from "../execution/protocol.js";
import { AGENT_LEDGER_SCHEMA } from "./schema.js";

export type SessionKind = "owner_main" | "peer" | "group" | "room" | "schedule" | "work" | "delegation";
export type Admission = "owner" | "peer" | "group" | "schedule" | "work" | "delegation";
export type TurnState = "queued" | "running" | "waiting" | "completed" | "failed" | "canceled" | "unknown";
export type DeliveryStatus = "created" | "queued" | "sending" | "sent" | "suppressed" | "rejected" | "unknown" | "replied";
export type DeliveryPurpose = "reply" | "notice" | "card" | "content" | "activity" | "mirror";
export type CardKind = "question" | "approval" | "connector_approval" | "sensitive";
export type CardStatus = "pending" | "answered" | "approved" | "rejected" | "expired" | "canceled";
/**
 * `router` marks Router-native cards (the unknown-turn retry card, ADR 6.2.4) and `product` a card the embedding product
 * put in the owner conversation without a run (ADR 20.3); the others come from the callId prefix.
 */
export type CardSource = "host" | "mau-approval" | "mau-handoff" | "router" | "product";
export type CardSurface = "web" | "channel" | "run-api" | "host";
export interface CardRecord {
  cardId: string; callId: string; runId: string; claimId: string; turnId: string; sessionKey: string; eventId: string; kind: CardKind;
  status: CardStatus; source: CardSource; deadlineAt: number | null; answeredBy: string | null; answerKey: string | null; result: unknown;
  surface: CardSurface | null; summary: string | null; updatedAt: number;
  /** Product requests store an owner route. Host cards sent to a channel store the originating input ID. */
  route: unknown;
}
export const RETRY_CALL_PREFIX = "router-retry:";
export const REQUEST_CALL_PREFIX = "product-request:";
export const cardSource = (callId: string): CardSource => callId.startsWith("mau-approval:") ? "mau-approval" : callId.startsWith("mau-handoff:") ? "mau-handoff" :
  callId.startsWith(RETRY_CALL_PREFIX) ? "router" : callId.startsWith(REQUEST_CALL_PREFIX) ? "product" : "host";
export type InputState = "queued" | "starting" | "started" | "control" | "dropped" | "unknown";
export interface EventInput {
  kind: string; role: "user" | "assistant" | "system"; senderType: "person" | "agent" | "external" | "system"; senderId: string;
  conversationId?: string | null | undefined; turnId?: string | null | undefined; refEventId?: string | null | undefined;
  idempotencyKey?: string | null | undefined; createdAt?: number | undefined; body: Record<string, unknown>;
}
export interface LedgerEvent {
  sessionKey: string; seq: number; eventId: string; window: number; kind: string; role: EventInput["role"];
  senderType: EventInput["senderType"]; senderId: string; conversationId: string | null; turnId: string | null;
  refEventId: string | null; idempotencyKey: string | null; createdAt: number; body: Record<string, unknown>;
}
export interface LedgerSession {
  sessionKey: string; kind: SessionKind; label: string; roomId: string | null; window: number; lastSeq: number;
  generation: number; publishedSeq: number; title: string | null; archived: boolean; createdAt: number; updatedAt: number;
}
export interface ConversationInput {
  connectionId: string; channel: string; accountId: string; kind: "direct" | "group" | "channel"; peerId: string;
  parentId?: string | undefined; threadId?: string | undefined; sessionKey: string; personId?: string | undefined;
  replyRoute: unknown; title?: string | undefined; at: number;
}
export interface Claim {
  connectionId: string; externalId: string; inputId: string; hash: string; state: "accepted" | "ignored" | "tombstone";
  reason: string | null; eventId: string | null; conversationId: string | null; receivedAt: number; expiresAt: number | null;
  /** The received channel message as the adapter delivered it; null once it was removed (tombstone). */
  source: unknown; sessionKey: string | null; forkFrom: string | null;
}
export interface Turn {
  turnId: string; sessionKey: string; window: number; admission: Admission; originConversationId: string | null;
  originEventId: string | null; replyRoute: unknown; state: TurnState; finalEventId: string | null; error: string | null;
  createdAt: number; startedAt: number | null; finishedAt: number | null;
}
export interface Delivery {
  deliveryId: string; eventId: string | null; conversationId: string; connectionId: string; route: unknown;
  purpose: DeliveryPurpose; status: DeliveryStatus; attempts: number; nextAt: number; platformMessageId: string | null;
  error: string | null; createdAt: number; updatedAt: number;
  /** What is sent: plain text, or native content when the channel supports it. */
  text: string; content: unknown;
  /** The turn this delivery answers (final reply, notices, activity), or the turn a content send came from. */
  turnId: string | null; originTurnId: string | null;
  /** A working marker on the input message (`key` is the input id). */
  activity: { key: string; active: boolean } | null;
}
/** A product-started thing that reached its end (ADR 20.4): a work event, or an owner request. */
export interface SettlementRecord { seq: number; kind: "work" | "request"; eventId: string; settledAt: number }
export interface IngressFailure { connectionId: string; externalId: string; inputId: string; hash: string; source: unknown; error: string; receivedAt: number }
type Row = Record<string, SQLInputValue>;
const TOMBSTONE_MS = 30 * 24 * 3600_000;
const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Lexicographically time-ordered id (ULID layout: 48-bit ms time, 80 random bits). */
export function ulid(now = Date.now()): string {
  let time = "", t = now;
  for (let i = 0; i < 10; i++) { time = crockford[t % 32] + time; t = Math.floor(t / 32); }
  const bytes = randomBytes(16); let random = "";
  for (let i = 0; i < 16; i++) random += crockford[bytes[i]! % 32];
  return time + random;
}
export const legacySession = (agentId: string, scope: string) => `c-${digest(key(agentId, scope)).slice(0, 40)}`;
export const conversationKey = (input: Pick<ConversationInput, "channel" | "accountId" | "kind" | "peerId" | "parentId" | "threadId">) =>
  `cv_${digest([input.channel, input.accountId, input.kind, input.peerId, input.parentId ?? "", input.threadId ?? ""]).slice(0, 40)}`;
const terminalTurn = new Set<TurnState>(["completed", "failed", "canceled"]);

/**
 * The per-agent transcript ledger (ADR 0005 section 4.1) inside the agent's existing SQLite file.
 * Seq is assigned only here. No network call runs inside its transactions.
 */
export class AgentLedger {
  private static readonly ledgers = new WeakMap<DurableStore, AgentLedger>();
  /** The store's ledger; the tables are created or migrated on first use. */
  static open(store: DurableStore): AgentLedger {
    let ledger = this.ledgers.get(store);
    if (!ledger) {
      store.transaction(() => store.db.exec(AGENT_LEDGER_SCHEMA));
      ledger = new AgentLedger(store); this.ledgers.set(store, ledger);
    }
    return ledger;
  }
  /** The last error of a guarded write (`guarded`). */
  lastError = "";
  onChange?: (reason: "dispatch" | "redact" | "settlement" | "card" | "terminal") => void;
  private readonly listeners = new Set<(sessionKey: string) => void>();
  private readonly streams = new Set<(sessionKey: string, turnId: string, text: string, segments?: import("../execution/host.js").AnswerSegment[]) => void>();
  private dirty = new Set<string>();
  private scheduled = false;
  private constructor(readonly store: DurableStore) {
    this.db.exec("CREATE TABLE IF NOT EXISTS ledger_bodies(event_id TEXT PRIMARY KEY, body TEXT NOT NULL)");
  }
  private encodeBody(id: string, body: Record<string, unknown>) {
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded) <= 256 * 1024) {
      this.run("DELETE FROM ledger_bodies WHERE event_id=?", id);
      return encoded;
    }
    this.run("INSERT OR REPLACE INTO ledger_bodies(event_id,body) VALUES(?,?)", id, encoded);
    const { text, display, card, ...metadata } = body;
    return JSON.stringify({ ...metadata, bodyRef: id });
  }
  private decodeEvent = (row: Row) => {
    const event = eventRow(row);
    if (event.body.bodyRef === event.eventId) {
      const stored = this.row("SELECT body FROM ledger_bodies WHERE event_id=?", event.eventId);
      if (stored) event.body = JSON.parse(String(stored.body));
    }
    return event;
  };
  private get db() { return this.store.db; }
  private row(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).get(...args) as Row | undefined; }
  private rows(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).all(...args) as Row[]; }
  private run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args); }

  /** Publication signal (ADR 6.6). Fired after the writing call stack, so the commit is visible. */
  listen(listener: (sessionKey: string) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  listenStream(listener: (sessionKey: string, turnId: string, text: string, segments?: import("../execution/host.js").AnswerSegment[]) => void): () => void { this.streams.add(listener); return () => { this.streams.delete(listener); }; }
  stream(sessionKey: string, turnId: string, text: string, segments?: import("../execution/host.js").AnswerSegment[]): void { for (const listener of this.streams) try { listener(sessionKey, turnId, text, segments); } catch { /* Streams are best effort. */ } }
  private touch(sessionKey: string) {
    this.dirty.add(sessionKey);
    if (this.scheduled || !this.listeners.size) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false; const keys = [...this.dirty]; this.dirty = new Set();
      for (const sessionKey of keys) for (const listener of this.listeners) try { listener(sessionKey); } catch { /* The hub catches up later. */ }
    });
  }
  /** One transaction for the work, or the caller's when there is one. */
  atomic<T>(work: () => T): T { return this.db.isTransaction ? work() : this.store.transaction(work); }
  /** The work as a unit that rolls back alone: its own transaction, or a savepoint inside the caller's. */
  unit<T>(work: () => T): T {
    if (!this.db.isTransaction) return this.store.transaction(work);
    this.db.exec("SAVEPOINT ledger_unit");
    try { const result = work(); this.db.exec("RELEASE ledger_unit"); return result; }
    catch (error) { if (this.db.isTransaction) { this.db.exec("ROLLBACK TO ledger_unit"); this.db.exec("RELEASE ledger_unit"); } throw error; }
  }
  /**
   * A transcript note beside execution work (turn states and cards written by the Host worker). The run does not depend
   * on it: an error rolls back only the note and is kept in `lastError`. When SQLite itself ended the caller's
   * transaction (SQLITE_IOERR, SQLITE_FULL), the caller's writes are gone as well, so the error propagates.
   */
  guarded<T>(work: () => T): T | undefined {
    const outer = this.db.isTransaction;
    try { return this.unit(work); }
    catch (error) {
      if (outer && !this.db.isTransaction) throw error;
      this.lastError = error instanceof Error && /^[a-z0-9_:-]+$/.test(error.message) ? error.message : "ledger_write_failed";
      return undefined;
    }
  }

  ensureSession(sessionKey: string, kind: SessionKind, label: string, at = Date.now(), roomId?: string): LedgerSession {
    if (this.run(`INSERT OR IGNORE INTO ledger_sessions(session_key,kind,label,room_id,created_at,updated_at) VALUES(?,?,?,?,?,?)`,
      sessionKey, kind, label, roomId ?? null, at, at).changes)
      this.run(`INSERT OR IGNORE INTO ledger_session_windows(session_key,window,context_id,opened_at) VALUES(?,1,?,?)`, sessionKey, sessionKey, at);
    return this.session(sessionKey)!;
  }
  session(sessionKey: string): LedgerSession | undefined {
    const row = this.row("SELECT * FROM ledger_sessions WHERE session_key=?", sessionKey);
    return row ? sessionRow(row) : undefined;
  }
  sessions(): LedgerSession[] { return this.rows("SELECT * FROM ledger_sessions ORDER BY created_at, session_key").map(sessionRow); }
  /** Map an execution context id (a session key or a later window's context id) to its session. */
  sessionForContext(contextId: string): string | undefined {
    return this.row("SELECT session_key FROM ledger_session_windows WHERE context_id=?", contextId)?.session_key as string | undefined;
  }
  markPublished(sessionKey: string, seq: number): void {
    this.run("UPDATE ledger_sessions SET published_seq=MAX(published_seq,?) WHERE session_key=?", seq, sessionKey);
  }

  /** A conversation never moves to another session; a later receipt only refreshes its reply route. */
  ensureConversation(input: ConversationInput, role: "primary" | "participant" | "related" = "participant"): string {
    const id = conversationKey(input);
    this.run(`INSERT INTO ledger_conversations(conversation_id,connection_id,channel,account_id,kind,peer_id,parent_id,thread_id,
      session_key,person_id,reply_route,title,created_at,last_inbound_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(conversation_id) DO UPDATE SET reply_route=excluded.reply_route, last_inbound_at=excluded.last_inbound_at,
      person_id=COALESCE(ledger_conversations.person_id, excluded.person_id)`,
      id, input.connectionId, input.channel, input.accountId, input.kind, input.peerId, input.parentId ?? "", input.threadId ?? "",
      input.sessionKey, input.personId ?? null, JSON.stringify(input.replyRoute ?? null), input.title ?? null, input.at, input.at);
    const sessionKey = this.row("SELECT session_key FROM ledger_conversations WHERE conversation_id=?", id)!.session_key as string;
    this.run(`INSERT INTO ledger_session_conversations(session_key,conversation_id,role,last_inbound_at) VALUES(?,?,?,?)
      ON CONFLICT(session_key,conversation_id) DO UPDATE SET last_inbound_at=excluded.last_inbound_at`, sessionKey, id, role, input.at);
    return id;
  }
  conversationSession(conversationId: string): string | undefined {
    return this.row("SELECT session_key FROM ledger_conversations WHERE conversation_id=?", conversationId)?.session_key as string | undefined;
  }

  /** Append with a gapless seq. An idempotency key returns the stored event instead of a second copy. */
  append(sessionKey: string, input: EventInput): { event: LedgerEvent; duplicate: boolean } {
    if (input.idempotencyKey) {
      const prior = this.row("SELECT * FROM ledger_events WHERE session_key=? AND idempotency_key=?", sessionKey, input.idempotencyKey);
      if (prior) return { event: this.decodeEvent(prior), duplicate: true };
    }
    const session = this.session(sessionKey);
    if (!session) throw new Error("ledger_session_not_found");
    const at = input.createdAt ?? Date.now(), seq = session.lastSeq + 1, eventId = `ev_${ulid(at)}`;
    // Late events of a turn keep the turn's window after a reset (ADR 16.3).
    const window = input.turnId ? Number(this.row("SELECT window FROM ledger_turns WHERE turn_id=? AND session_key=?", input.turnId, sessionKey)?.window ?? session.window) : session.window;
    this.run(`INSERT INTO ledger_events(session_key,seq,event_id,window,kind,role,sender_type,sender_id,conversation_id,turn_id,
      ref_event_id,idempotency_key,created_at,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, sessionKey, seq, eventId, window,
      input.kind, input.role, input.senderType, input.senderId, input.conversationId ?? null, input.turnId ?? null,
      input.refEventId ?? null, input.idempotencyKey ?? null, at, this.encodeBody(eventId, input.body));
    this.run("UPDATE ledger_sessions SET last_seq=?, updated_at=MAX(updated_at,?) WHERE session_key=?", seq, at, sessionKey);
    this.touch(sessionKey);
    return { event: this.event(eventId)!, duplicate: false };
  }
  event(eventId: string): LedgerEvent | undefined {
    const row = this.row("SELECT * FROM ledger_events WHERE event_id=?", eventId);
    return row ? this.decodeEvent(row) : undefined;
  }
  eventByKey(sessionKey: string, idempotencyKey: string): LedgerEvent | undefined {
    const row = this.row("SELECT * FROM ledger_events WHERE session_key=? AND idempotency_key=?", sessionKey, idempotencyKey);
    return row ? this.decodeEvent(row) : undefined;
  }
  /** Ascending seq. `after`/`before` are exclusive bounds; `latest` returns the newest `limit` events. */
  events(sessionKey: string, options: { after?: number; before?: number; limit?: number; latest?: boolean } = {}): LedgerEvent[] {
    const limit = options.limit ?? 200;
    if (options.latest || options.before !== undefined) {
      return this.rows(`SELECT * FROM ledger_events WHERE session_key=? AND seq<? ORDER BY seq DESC LIMIT ?`,
        sessionKey, options.before ?? Number.MAX_SAFE_INTEGER, limit).map(this.decodeEvent).reverse();
    }
    return this.rows("SELECT * FROM ledger_events WHERE session_key=? AND seq>? ORDER BY seq LIMIT ?", sessionKey, options.after ?? 0, limit).map(this.decodeEvent);
  }
  /** `message` and `card` events after `afterSeq` that the reader did not send (ADR 8.2 unread rule). */
  unread(sessionKey: string, afterSeq: number, personId: string): number {
    return Number(this.row(`SELECT COUNT(*) AS n FROM ledger_events WHERE session_key=? AND seq>? AND kind IN ('message','card')
      AND NOT (sender_type='person' AND sender_id=?)`, sessionKey, afterSeq, personId)!.n);
  }
  /** Only a completed, visible final answer covers delegated work. Seek on the session/seq
   * primary key and follow turn IDs back to the product input, even on a later history page. */
  reportedInputs(sessionKey: string, after: number, through: number): LedgerEvent[] {
    return this.rows(`SELECT i.* FROM ledger_events f
      JOIN ledger_turns t ON t.turn_id=f.turn_id AND t.final_event_id=f.event_id
      JOIN ledger_events i ON i.event_id=t.origin_event_id AND i.session_key=f.session_key
      WHERE f.session_key=? AND f.seq>? AND f.seq<=? AND f.kind='message' AND f.role='assistant'
        AND t.admission='delegation' AND t.state='completed'
        AND json_extract(f.body,'$.redacted') IS NOT 1 AND json_extract(i.body,'$.redacted') IS NOT 1`,
      sessionKey, after, through).map(this.decodeEvent);
  }
  /** The newest event worth a chat-list preview. */
  latestVisible(sessionKey: string): LedgerEvent | undefined {
    const row = this.row(`SELECT * FROM ledger_events WHERE session_key=? AND kind IN ('message','notice','card') ORDER BY seq DESC LIMIT 1`, sessionKey);
    return row ? this.decodeEvent(row) : undefined;
  }
  /** Events that refer to a target (redactions, edits, reactions), oldest first. */
  references(eventId: string, kind: string): LedgerEvent[] {
    return this.rows("SELECT * FROM ledger_events WHERE ref_event_id=? AND kind=? ORDER BY seq", eventId, kind).map(this.decodeEvent);
  }
  /** Only updates actually injected into this turn belong to its input. Queued messages own a separate turn. */
  acceptedSteers(turnId: string, personId: string) {
    const turn = this.turn(turnId);
    return turn ? this.turnEvents(turnId).filter(e => e.sessionKey === turn.sessionKey && e.window === turn.window &&
      e.kind === "message" && e.role === "user" && e.senderType === "person" && e.senderId === personId &&
      e.body.channel === "web" && e.body.steer === true && e.body.steerStatus === "accepted" && !e.body.redacted) : [];
  }
  turnEvents(turnId: string): LedgerEvent[] { return this.rows("SELECT * FROM ledger_events WHERE turn_id=? ORDER BY session_key, seq", turnId).map(this.decodeEvent); }
  /** Patch an event that has not changed meaning (backfill linking only). */
  annotate(eventId: string, patch: { turnId?: string; body?: Record<string, unknown> }): void {
    const event = this.event(eventId); if (!event) return;
    this.run("UPDATE ledger_events SET turn_id=COALESCE(?,turn_id), body=? WHERE event_id=?", patch.turnId ?? null,
      this.encodeBody(eventId, { ...event.body, ...patch.body }), eventId);
  }
  /** Update the materialized message and publish its new sequence in the same transaction.
   * A queue transition also moves the input to its new turn for history and redaction queries. */
  updateSteer(eventId: string, steerStatus: string, options: { turnId?: string; duplicate?: boolean; error?: string } = {}) {
    this.atomic(() => {
      const event = this.event(eventId);
      if (!event || event.body.redacted) return;
      const targetTurnId = options.turnId ?? event.turnId;
      const patch = { steerStatus, ...(options.error && { steerError: options.error }),
        ...(steerStatus === "queued" && { steer: false }),
        ...((options.duplicate || event.body.possibleDuplicate === true) && { possibleDuplicate: true }) };
      if (event.turnId === targetTurnId && Object.entries(patch).every(([k, v]) => event.body[k] === v)) return;
      this.run("UPDATE ledger_events SET turn_id=?, body=? WHERE event_id=?", targetTurnId ?? null,
        this.encodeBody(eventId, { ...event.body, ...patch }), eventId);
      this.append(event.sessionKey, { kind: "steer.update", role: "system", senderType: "system", senderId: "router",
        refEventId: eventId, body: { targetEventId: eventId, ...patch, ...(targetTurnId && { targetTurnId }) } });
    });
  }
  /** Redaction removes the content of the target and keeps its place (seq, sender, channel). */
  redactBody(eventId: string, at = Date.now()): void {
    const event = this.event(eventId); if (!event) return;
    this.run("DELETE FROM ledger_bodies WHERE event_id=?", eventId);
    this.run("UPDATE ledger_events SET body=? WHERE event_id=?", JSON.stringify({ text: "", redacted: true, redactedAt: new Date(at).toISOString(),
      ...(typeof event.body.channel === "string" ? { channel: event.body.channel } : {}),
      ...(event.body.steer === true ? { steer: true } : {}),
      ...(typeof event.body.origin === "string" ? { origin: event.body.origin } : {}),
      ...(typeof event.body.clientKey === "string" ? { clientKey: event.body.clientKey } : {}) }), eventId);
    this.onChange?.("redact");
  }


  /**
   * Durable ingress claim with the received message. Same hash: the stored claim (duplicate). Different hash: rejected.
   */
  claim(input: { connectionId: string; externalId: string; inputId: string; hash: string; at?: number;
    source?: unknown; sessionKey?: string | undefined; forkFrom?: string | undefined }): { claim: Claim; duplicate: boolean } {
    const prior = this.claimFor(input.connectionId, input.externalId);
    if (prior) {
      if (prior.hash !== input.hash) throw new Error("channel_event_id_reused_with_different_payload");
      return { claim: prior, duplicate: true };
    }
    this.run(`INSERT INTO ledger_ingress(connection_id,external_id,input_id,hash,state,received_at,source,session_key,fork_from) VALUES(?,?,?,?,'accepted',?,?,?,?)`,
      input.connectionId, input.externalId, input.inputId, input.hash, input.at ?? Date.now(),
      input.source === undefined ? null : JSON.stringify(input.source), input.sessionKey ?? null, input.forkFrom ?? null);
    return { claim: this.claimFor(input.connectionId, input.externalId)!, duplicate: false };
  }
  claimFor(connectionId: string, externalId: string): Claim | undefined {
    const row = this.row("SELECT * FROM ledger_ingress WHERE connection_id=? AND external_id=?", connectionId, externalId);
    return row ? claimRow(row) : undefined;
  }
  claimByInput(inputId: string): Claim | undefined {
    const row = this.row("SELECT * FROM ledger_ingress WHERE input_id=?", inputId);
    return row ? claimRow(row) : undefined;
  }
  settleClaim(connectionId: string, externalId: string, state: "accepted" | "ignored", fields: { reason?: string; eventId?: string; conversationId?: string } = {}): void {
    this.run("UPDATE ledger_ingress SET state=?, reason=?, event_id=?, conversation_id=? WHERE connection_id=? AND external_id=? AND state<>'tombstone'",
      state, fields.reason ?? null, fields.eventId ?? null, fields.conversationId ?? null, connectionId, externalId);
  }
  /** Keep only the hash so redelivery is still recognised; the row expires after 30 days. */
  tombstone(connectionId: string, externalId: string, at = Date.now()): void {
    this.run("UPDATE ledger_ingress SET state='tombstone', event_id=NULL, source=NULL, expires_at=? WHERE connection_id=? AND external_id=?",
      at + TOMBSTONE_MS, connectionId, externalId);
  }
  /** Redaction: the received message loses its text and keeps its routing facts, attachment references and hash. */
  clearText(inputId: string): void {
    this.run(`UPDATE ledger_ingress SET source=json_set(source,'$.text','') WHERE input_id=? AND source IS NOT NULL`, inputId);
  }
  /** Received messages, newest last (status views). */
  recentClaims(limit = 100): Claim[] {
    return this.rows("SELECT * FROM (SELECT rowid AS position, * FROM ledger_ingress ORDER BY rowid DESC LIMIT ?) ORDER BY position", limit).map(claimRow);
  }
  /** A receipt that could not be recorded: kept with its message so the channel can acknowledge it. */
  failIngress(input: { connectionId: string; externalId: string; inputId: string; hash: string; source: unknown; error: string; at?: number }): void {
    this.run(`INSERT INTO ledger_ingress_failures(connection_id,external_id,input_id,hash,source,error,received_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(connection_id,external_id) DO UPDATE SET error=excluded.error`, input.connectionId, input.externalId, input.inputId, input.hash,
      JSON.stringify(input.source), input.error, input.at ?? Date.now());
  }
  clearIngressFailure(connectionId: string, externalId: string): void {
    this.run("DELETE FROM ledger_ingress_failures WHERE connection_id=? AND external_id=?", connectionId, externalId);
  }
  ingressFailures(limit = 20): IngressFailure[] {
    return this.rows("SELECT * FROM ledger_ingress_failures ORDER BY received_at DESC, rowid DESC LIMIT ?", limit).map((row) => ({
      connectionId: row.connection_id as string, externalId: row.external_id as string, inputId: row.input_id as string, hash: row.hash as string,
      source: JSON.parse(row.source as string), error: row.error as string, receivedAt: Number(row.received_at) }));
  }
  pruneTombstones(at = Date.now()): number {
    return Number(this.run("DELETE FROM ledger_ingress WHERE state='tombstone' AND expires_at<=?", at).changes);
  }

  indexPlatform(connectionId: string, platformIds: string[], eventId: string): void {
    platformIds.filter(Boolean).forEach((id, part) =>
      this.run("INSERT OR IGNORE INTO ledger_platform_messages(connection_id,platform_message_id,event_id,part) VALUES(?,?,?,?)", connectionId, id, eventId, part));
  }
  platformEvent(connectionId: string, platformId: string): string | undefined {
    return this.row("SELECT event_id FROM ledger_platform_messages WHERE connection_id=? AND platform_message_id=?", connectionId, platformId)?.event_id as string | undefined;
  }

  /** `route`: the owner route of an input that is not a received message (a work turn that answers the owner). */
  queueInput(inputId: string, sessionKey: string, eventId: string, at = Date.now(), fields: { retryOf?: string; route?: unknown } = {}): void {
    if (this.run(`INSERT OR IGNORE INTO ledger_pending_inputs(input_id,session_key,event_id,state,retry_of,created_at,updated_at,route) VALUES(?,?,?,'queued',?,?,?,?)`,
      inputId, sessionKey, eventId, fields.retryOf ?? null, at, at, fields.route === undefined ? null : JSON.stringify(fields.route)).changes) this.onChange?.("dispatch");
  }
  updateInput(inputId: string, state: InputState, fields: { turnId?: string; reason?: string } = {}, at = Date.now()): void {
    this.run("UPDATE ledger_pending_inputs SET state=?, turn_id=COALESCE(?,turn_id), reason=COALESCE(?,reason), updated_at=? WHERE input_id=?",
      state, fields.turnId ?? null, fields.reason ?? null, at, inputId);
  }
  /** A retry (ADR 6.2.4) points at the input whose outcome stayed unknown. */
  markRetry(inputId: string, retryOf: string): void { this.run("UPDATE ledger_pending_inputs SET retry_of=? WHERE input_id=?", retryOf, inputId); }
  input(inputId: string) { return this.row("SELECT * FROM ledger_pending_inputs WHERE input_id=?", inputId); }
  /** Dispatch order (ADR 6.2): accepted inputs not yet consumed, oldest first, in receipt order within one millisecond. */
  dueInputs(limit = 500): string[] {
    return this.rows("SELECT input_id FROM ledger_pending_inputs WHERE state IN ('queued','starting') ORDER BY created_at, rowid LIMIT ?", limit)
      .map((row) => row.input_id as string);
  }
  /** The newest input of a turn (a resumed turn has several). */
  inputForTurn(turnId: string): string | undefined {
    return this.row("SELECT input_id FROM ledger_pending_inputs WHERE turn_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1", turnId)?.input_id as string | undefined;
  }
  inputForEvent(eventId: string) { return this.row("SELECT * FROM ledger_pending_inputs WHERE event_id=?", eventId); }
  /**
   * The newest channel message that became a turn, for each connection and sender of one session, newest first.
   * Work submissions have no claim and are left out. Used to resume a waiting turn and to pick a reply route.
   */
  startedClaims(sessionKey: string): Claim[] {
    return this.rows(`SELECT i.* FROM (SELECT MAX(p.rowid) AS position FROM ledger_pending_inputs p JOIN ledger_ingress j ON j.input_id=p.input_id
      WHERE p.session_key=? AND p.turn_id IS NOT NULL GROUP BY j.connection_id, json_extract(j.source,'$.sender')) latest
      JOIN ledger_pending_inputs q ON q.rowid=latest.position JOIN ledger_ingress i ON i.input_id=q.input_id ORDER BY q.rowid DESC`, sessionKey).map(claimRow);
  }
  /** The stored message with a platform message id in a chat of a connection (a quote names that id). */
  claimByMessage(connectionId: string, target: string, messageId: string): Claim | undefined {
    const row = this.row(`SELECT * FROM ledger_ingress WHERE connection_id=? AND json_extract(source,'$.reply.messageId')=?
      AND json_extract(source,'$.reply.target')=? ORDER BY rowid LIMIT 1`, connectionId, messageId, target);
    return row ? claimRow(row) : undefined;
  }
  /**
   * The first received message of each channel turn (its origin, also for a resumed turn), newest first.
   * `before` is a turn id: only origins received before that turn's origin.
   */
  turnOrigins(filter: { connectionId?: string | undefined; sessionKey?: string | undefined; target?: string | undefined; before?: string | undefined; limit: number }): Array<{ turnId: string; claim: Claim }> | undefined {
    const origin = `(SELECT MIN(q.rowid) FROM ledger_pending_inputs q JOIN ledger_ingress j ON j.input_id=q.input_id WHERE q.turn_id=p.turn_id)`;
    let before: number | undefined;
    if (filter.before !== undefined) {
      const row = this.row(`SELECT MIN(q.rowid) AS position FROM ledger_pending_inputs q JOIN ledger_ingress j ON j.input_id=q.input_id WHERE q.turn_id=?`, filter.before);
      if (row?.position === null || row?.position === undefined) return undefined;
      before = Number(row.position);
    }
    return this.rows(`SELECT p.turn_id AS origin_turn_id, i.* FROM ledger_pending_inputs p JOIN ledger_ingress i ON i.input_id=p.input_id
      WHERE p.turn_id IS NOT NULL AND p.rowid=${origin} AND (? IS NULL OR i.connection_id=?) AND (? IS NULL OR i.session_key=?)
      AND (? IS NULL OR json_extract(i.source,'$.reply.target')=?) AND (? IS NULL OR p.rowid<?) ORDER BY p.rowid DESC LIMIT ?`,
      filter.connectionId ?? null, filter.connectionId ?? null, filter.sessionKey ?? null, filter.sessionKey ?? null,
      filter.target ?? null, filter.target ?? null, before ?? null, before ?? null, filter.limit)
      .map((row) => ({ turnId: row.origin_turn_id as string, claim: claimRow(row) }));
  }
  allInputsRedacted(turnId: string): boolean {
    const inputs = this.turnInputs(turnId);
    return inputs.length > 0 && inputs.every(id => this.event(id)?.body.redacted === true);
  }
  turnInputs(turnId: string): string[] {
    return this.rows("SELECT event_id FROM ledger_pending_inputs WHERE turn_id=? ORDER BY created_at", turnId).map((row) => row.event_id as string);
  }

  ensureTurn(input: { turnId: string; sessionKey: string; admission: Admission; originConversationId?: string | null; originEventId?: string | null;
    replyRoute?: unknown; state?: TurnState; at?: number }): Turn {
    const session = this.session(input.sessionKey); if (!session) throw new Error("ledger_session_not_found");
    this.run(`INSERT OR IGNORE INTO ledger_turns(turn_id,session_key,window,admission,origin_conversation_id,origin_event_id,reply_route,state,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`, input.turnId, input.sessionKey, session.window, input.admission, input.originConversationId ?? null,
      input.originEventId ?? null, input.replyRoute == null ? null : JSON.stringify(input.replyRoute), input.state ?? "queued", input.at ?? Date.now());
    return this.turn(input.turnId)!;
  }
  turn(turnId: string): Turn | undefined {
    const row = this.row("SELECT * FROM ledger_turns WHERE turn_id=?", turnId);
    return row ? turnRow(row) : undefined;
  }
  /** Backfill only: attach an imported final message without appending turn events out of time order. */
  turns(sessionKey: string): Turn[] { return this.rows("SELECT * FROM ledger_turns WHERE session_key=? ORDER BY created_at", sessionKey).map(turnRow); }
  /**
   * Move a turn and append a `turn` event once per state. A terminal turn does not move back.
   * Returns the event when the state changed.
   */
  turnState(turnId: string, state: TurnState, fields: { error?: string; finalEventId?: string; agentId?: string; at?: number } = {}): LedgerEvent | undefined {
    const turn = this.turn(turnId); if (!turn) return undefined;
    if (state !== "queued") this.store.delete("turn_starting", turnId);
    if (terminalTurn.has(turn.state) && !(turn.state === state)) return undefined;
    const at = fields.at ?? Date.now();
    this.run(`UPDATE ledger_turns SET state=?, error=COALESCE(?,error), final_event_id=COALESCE(?,final_event_id),
      started_at=CASE WHEN ?='running' THEN COALESCE(started_at,?) ELSE started_at END,
      finished_at=CASE WHEN ? IN ('completed','failed','canceled') THEN COALESCE(finished_at,?) ELSE finished_at END WHERE turn_id=?`,
      state, fields.error ?? null, fields.finalEventId ?? null, state, at, state, at, turnId);
    // Unknown work is never replayed (ADR 6.2.4): its inputs leave the started set until the outcome is known.
    if (state === "unknown") this.run("UPDATE ledger_pending_inputs SET state='unknown', updated_at=? WHERE turn_id=? AND state='started'", at, turnId);
    else if (turn.state === "unknown") this.run("UPDATE ledger_pending_inputs SET state='started', updated_at=? WHERE turn_id=? AND state='unknown'", at, turnId);
    if (turn.state === state && state !== "queued") return undefined;
    if (terminalTurn.has(state)) this.onChange?.("terminal");
    return this.append(turn.sessionKey, { kind: "turn", role: "system", senderType: "system", senderId: "router", turnId,
      idempotencyKey: `turn:${turnId}:${state}`, createdAt: at,
      body: { agentId: fields.agentId ?? "", state, inputEventIds: this.turnInputs(turnId), ...(fields.error ? { error: fields.error } : {}) } }).event;
  }
  /** Mark a queued turn as actively starting (claimed by worker, preparing session/host) without changing the SQLite state column. */
  turnPhase(turnId: string, phase: "starting" | "queued", fields: { claimId: string; agentId?: string; at?: number }): LedgerEvent | undefined {
    const turn = this.turn(turnId);
    if (!turn || turn.state !== "queued") return undefined;
    const at = fields.at ?? Date.now();
    if (phase === "starting") this.store.set("turn_starting", turnId, fields.claimId);
    else this.store.delete("turn_starting", turnId);
    return this.append(turn.sessionKey, { kind: "turn", role: "system", senderType: "system", senderId: "router", turnId,
      idempotencyKey: `turn:${turnId}:phase:${fields.claimId}:${phase}`, createdAt: at,
      body: { agentId: fields.agentId ?? "", state: "queued", ...(phase === "starting" ? { phase } : {}), inputEventIds: this.turnInputs(turnId) } }).event;
  }
  activeTurns(sessionKey: string): number {
    return Number(this.row("SELECT COUNT(*) AS n FROM ledger_turns WHERE session_key=? AND state IN ('queued','running','waiting')", sessionKey)!.n);
  }

  /** Queue a delivery. Returns false when the id was already recorded. */
  createDelivery(input: { deliveryId: string; eventId: string | null; conversationId: string; connectionId: string; route: unknown;
    purpose: DeliveryPurpose; status?: DeliveryStatus; text?: string; content?: unknown; turnId?: string | null | undefined; originTurnId?: string | null | undefined;
    activity?: { key: string; active: boolean } | undefined; at?: number; platformMessageId?: string }): boolean {
    const at = input.at ?? Date.now();
    const inserted = this.run(`INSERT OR IGNORE INTO ledger_deliveries(delivery_id,event_id,conversation_id,connection_id,route,purpose,status,content,
      platform_message_id,created_at,updated_at,text,turn_id,origin_turn_id,activity) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, input.deliveryId, input.eventId, input.conversationId,
      input.connectionId, JSON.stringify(input.route), input.purpose, input.status ?? "queued",
      input.content === undefined ? null : JSON.stringify(input.content), input.platformMessageId ?? null, at, at,
      input.text ?? "", input.turnId ?? null, input.originTurnId ?? null, input.activity ? JSON.stringify(input.activity) : null).changes === 1;
    if (inserted && (!input.status || input.status === "queued")) this.onChange?.("dispatch");
    return inserted;
  }
  /** Flush order (ADR 6.4): queued deliveries that are due. */
  dueDeliveries(now = Date.now(), limit = 500): string[] {
    return this.rows("SELECT delivery_id FROM ledger_deliveries WHERE status='queued' AND next_at<=? ORDER BY next_at, created_at, rowid LIMIT ?", now, limit)
      .map((row) => row.delivery_id as string);
  }
  delivery(deliveryId: string): Delivery | undefined {
    const row = this.row("SELECT * FROM ledger_deliveries WHERE delivery_id=?", deliveryId);
    return row ? deliveryRow(row) : undefined;
  }
  deliveriesFor(eventId: string): Delivery[] {
    return this.rows("SELECT * FROM ledger_deliveries WHERE event_id=? ORDER BY created_at", eventId).map(deliveryRow);
  }
  /** Bind a queued delivery to the event it carries (a question notice and its `card` event). */
  attachDelivery(deliveryId: string, eventId: string): void {
    this.run("UPDATE ledger_deliveries SET event_id=? WHERE delivery_id=? AND event_id IS NULL", eventId, deliveryId);
  }
  /** Deliveries that answer a turn (its reply and notices; activity markers excluded), oldest first. */
  turnDeliveries(turnId: string): Delivery[] {
    return this.rows("SELECT * FROM ledger_deliveries WHERE turn_id=? AND purpose<>'activity' ORDER BY created_at, rowid", turnId).map(deliveryRow);
  }
  /** Sends that were in flight when the process stopped. */
  sendingDeliveries(connectionId: string): Delivery[] {
    return this.rows("SELECT * FROM ledger_deliveries WHERE connection_id=? AND status='sending' ORDER BY rowid", connectionId).map(deliveryRow);
  }
  /** Deliveries, newest last (status views). */
  recentDeliveries(limit = 100): Delivery[] {
    return this.rows("SELECT * FROM (SELECT rowid AS position, * FROM ledger_deliveries ORDER BY rowid DESC LIMIT ?) ORDER BY position", limit).map(deliveryRow);
  }
  /** Track a delivery; reaching sent/unknown/rejected appends a `delivery` event and indexes platform ids. */
  deliveryStatus(deliveryId: string, status: DeliveryStatus, fields: { attempts?: number; nextAt?: number; platformMessageId?: string; error?: string } = {}, at = Date.now()): void {
    const prior = this.delivery(deliveryId); if (!prior) return;
    this.run(`UPDATE ledger_deliveries SET status=?, attempts=COALESCE(?,attempts), next_at=COALESCE(?,next_at),
      platform_message_id=COALESCE(?,platform_message_id), error=?, updated_at=? WHERE delivery_id=?`, status, fields.attempts ?? null,
      fields.nextAt ?? null, fields.platformMessageId ?? null, fields.error ?? null, at, deliveryId);
    if (!prior.eventId || prior.status === status || !["sent", "unknown", "rejected", "suppressed"].includes(status)) return;
    const target = this.event(prior.eventId); if (!target) return;
    if (fields.platformMessageId) this.indexPlatform(prior.connectionId, fields.platformMessageId.split(","), prior.eventId);
    const channel = prior.route && typeof prior.route === "object" ? (prior.route as { channel?: string }).channel : undefined;
    this.append(target.sessionKey, { kind: "delivery", role: "system", senderType: "system", senderId: "router", refEventId: prior.eventId,
      turnId: target.turnId, idempotencyKey: `delivery:${deliveryId}:${status}`, createdAt: at,
      body: { targetEventId: prior.eventId, delivery: { deliveryId, connectionId: prior.connectionId, ...(channel ? { channel } : {}), status,
        ...(fields.error ? { error: fields.error } : {}) } } });
  }

  addCard(input: { cardId: string; callId: string; runId: string; claimId: string; turnId: string; sessionKey: string; eventId: string;
    kind: CardKind; source?: CardSource; deadlineAt?: number | null; at?: number; route?: unknown }): void {
    if (this.run(`INSERT OR IGNORE INTO ledger_cards(card_id,call_id,run_id,claim_id,turn_id,session_key,event_id,kind,status,deadline_at,updated_at,source,route)
      VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?,?)`, input.cardId, input.callId, input.runId, input.claimId, input.turnId, input.sessionKey,
      input.eventId, input.kind, input.deadlineAt ?? null, input.at ?? Date.now(), input.source ?? cardSource(input.callId),
      input.route === undefined ? null : JSON.stringify(input.route)).changes) this.onChange?.("card");
  }
  addCardToken(token: string, cardId: string, choiceId: string, result: unknown): void {
    this.run("INSERT OR IGNORE INTO ledger_card_tokens(token,card_id,choice_id,result) VALUES(?,?,?,?)", token, cardId, choiceId, JSON.stringify(result ?? null));
  }
  cardToken(token: string) { return this.row("SELECT * FROM ledger_card_tokens WHERE token=?", token); }
  cardChoice(cardId: string, choiceId: string) { return this.row("SELECT * FROM ledger_card_tokens WHERE card_id=? AND choice_id=?", cardId, choiceId); }
  card(cardId: string) { return this.row("SELECT * FROM ledger_cards WHERE card_id=?", cardId); }
  cardRecord(cardId: string): CardRecord | undefined { const row = this.card(cardId); return row ? cardRow(row) : undefined; }
  /** The card an answer key was planned or committed on (a channel answer is keyed by its input). */
  cardByAnswer(answerKey: string): CardRecord | undefined {
    const row = this.row("SELECT * FROM ledger_cards WHERE answer_key=?", answerKey); return row ? cardRow(row) : undefined;
  }
  cardByCall(runId: string, callId: string): CardRecord | undefined {
    const row = this.row("SELECT * FROM ledger_cards WHERE run_id=? AND call_id=?", runId, callId); return row ? cardRow(row) : undefined;
  }
  /** Open cards of a run (call observation) or of a turn (Router-native cards). */
  openCards(filter: { runId?: string; turnId?: string; sessionKey?: string }): CardRecord[] {
    const [column, value] = filter.runId !== undefined ? ["run_id", filter.runId] : filter.turnId !== undefined ? ["turn_id", filter.turnId] : ["session_key", filter.sessionKey ?? ""];
    return this.rows(`SELECT * FROM ledger_cards WHERE ${column}=? AND status='pending' ORDER BY updated_at`, value).map(cardRow);
  }
  nextDeadline() {
    const now = Date.now();
    const card = this.row("SELECT min(deadline_at) AS due FROM ledger_cards WHERE status='pending' AND source='product' AND answer_key IS NULL AND deadline_at>?", now);
    const delivery = this.row("SELECT min(next_at) AS due FROM ledger_deliveries WHERE status='queued' AND next_at>?", now);
    return Math.min(Number(card?.due ?? Infinity), Number(delivery?.due ?? Infinity));
  }
  /** Unanswered product cards whose deadline has passed (ADR 20.3); cards of a run close with their call. */
  overdueCards(now = Date.now(), limit = 100): CardRecord[] {
    return this.rows(`SELECT * FROM ledger_cards WHERE status='pending' AND source='product' AND answer_key IS NULL AND deadline_at IS NOT NULL AND deadline_at<=?
      ORDER BY deadline_at LIMIT ?`, now, limit).map(cardRow);
  }
  /** Answers that were planned but not yet confirmed by the Host (crash or Host failure between plan and resolve). */
  plannedCards(limit = 50): CardRecord[] {
    return this.rows("SELECT * FROM ledger_cards WHERE status='pending' AND answer_key IS NOT NULL ORDER BY updated_at LIMIT ?", limit).map(cardRow);
  }
  /**
   * Save-before-resolve (ADR 16.1 step 5): record the answer on a pending card before the Host call. The first planned
   * answer wins: `taken` means another key is already planned, `closed` that the card is no longer pending.
   */
  planAnswer(cardId: string, answer: { key: string; result: unknown; by: string | null; surface: CardSurface; summary?: string }, at = Date.now()): "planned" | "same" | "taken" | "closed" {
    const card = this.cardRecord(cardId);
    if (!card || card.status !== "pending") return "closed";
    if (card.answerKey) return card.answerKey === answer.key ? "same" : "taken";
    this.run(`UPDATE ledger_cards SET answer_key=?, result=?, answered_by=?, answer_surface=?, answer_summary=?, updated_at=? WHERE card_id=? AND answer_key IS NULL`,
      answer.key, JSON.stringify(answer.result ?? null), answer.by, answer.surface, answer.summary ?? null, at, cardId);
    return "planned";
  }
  /** Drop a planned answer the Host refused, so the card can be answered again. */
  unplanAnswer(cardId: string, key: string): void {
    this.run("UPDATE ledger_cards SET answer_key=NULL, result=NULL, answered_by=NULL, answer_surface=NULL, answer_summary=NULL WHERE card_id=? AND answer_key=? AND status='pending'", cardId, key);
  }
  cardsForTurn(turnId: string): string[] { return this.rows("SELECT card_id FROM ledger_cards WHERE turn_id=?", turnId).map((row) => row.card_id as string); }
  /** Pending decisions must be discoverable even outside a bounded list of recent conversations. */
  pendingCardSessions(): string[] {
    return this.rows("SELECT session_key FROM ledger_cards WHERE status='pending' GROUP BY session_key ORDER BY MIN(updated_at), session_key")
      .map(row => row.session_key as string);
  }
  pendingCards(sessionKey: string): number {
    return Number(this.row("SELECT COUNT(*) AS n FROM ledger_cards WHERE session_key=? AND status='pending'", sessionKey)!.n);
  }
  /** Record that a work event or an owner request reached its end. The first record stands. */
  settle(kind: SettlementRecord["kind"], eventId: string, at = Date.now()): void {
    if (this.run("INSERT INTO ledger_settlements(kind,event_id,settled_at) SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM ledger_settlements WHERE kind=? AND event_id=?)",
      kind, eventId, at, kind, eventId).changes) this.onChange?.("settlement");
  }
  settledAt(kind: SettlementRecord["kind"], eventId: string): number | undefined {
    const row = this.row("SELECT settled_at FROM ledger_settlements WHERE kind=? AND event_id=?", kind, eventId);
    return row ? Number(row.settled_at) : undefined;
  }
  /** Settlements after a cursor, in the order they were recorded. */
  settlements(after = 0, limit = 100): SettlementRecord[] {
    return this.rows("SELECT * FROM ledger_settlements WHERE seq>? ORDER BY seq LIMIT ?", after, limit).map((row) => ({ seq: Number(row.seq),
      kind: row.kind as SettlementRecord["kind"], eventId: row.event_id as string, settledAt: Number(row.settled_at) }));
  }
  /** Close a pending card and append its `card.update` event. Returns false when the card was already closed. */
  cardStatus(cardId: string, status: Exclude<CardStatus, "pending">, fields: { answeredBy?: string | null | undefined; summary?: string | null | undefined; surface?: CardSurface } = {}, at = Date.now()): boolean {
    const card = this.card(cardId); if (!card || card.status !== "pending") return false;
    const answeredBy = fields.answeredBy ?? (card.answered_by as string | null) ?? null, summary = fields.summary ?? (card.answer_summary as string | null) ?? null;
    this.run("UPDATE ledger_cards SET status=?, answered_by=?, answer_surface=COALESCE(?,answer_surface), answer_summary=?, updated_at=? WHERE card_id=?",
      status, answeredBy, fields.surface ?? null, summary, at, cardId);
    this.append(card.session_key as string, { kind: "card.update", role: "system", senderType: "system", senderId: "router",
      refEventId: card.event_id as string, turnId: (card.turn_id as string) || null, idempotencyKey: `card:${cardId}:${status}`, createdAt: at,
      body: { cardId, status, ...(answeredBy && ["answered", "approved", "rejected"].includes(status) ? { answeredBy } : {}), ...(summary ? { summary } : {}) } });
    this.onChange?.("card");
    if (card.source === "product") this.settle("request", String(card.call_id).slice(REQUEST_CALL_PREFIX.length), at);
    return true;
  }

  /** The execution context of the session's current window (window 1 is the session key itself). */
  contextFor(sessionKey: string): string {
    return (this.row(`SELECT w.context_id FROM ledger_sessions s JOIN ledger_session_windows w ON w.session_key=s.session_key AND w.window=s.window
      WHERE s.session_key=?`, sessionKey)?.context_id as string | undefined) ?? sessionKey;
  }
  /**
   * Turns that still run in the session, and inputs that are not turns yet (reset busy check, ADR 16.3). An input the
   * dispatcher has taken (`starting`) counts: its task may not exist yet, and it must not outlive a reset or purge.
   */
  busy(sessionKey: string): { activeTurns: string[]; queuedInputs: string[] } {
    return { activeTurns: this.rows("SELECT turn_id FROM ledger_turns WHERE session_key=? AND state IN ('queued','running','waiting') ORDER BY created_at", sessionKey).map((row) => row.turn_id as string),
      queuedInputs: this.rows("SELECT input_id FROM ledger_pending_inputs WHERE session_key=? AND state IN ('queued','starting') ORDER BY created_at", sessionKey).map((row) => row.input_id as string) };
  }
  /**
   * Reset (ADR 6.8/16.3): close the window, open `<key>.w<n+1>`, and append the `window` event. Seq continues, so the
   * chat stays one history with a divider. The next turn starts a new Host session through the new context id.
   */
  reset(sessionKey: string, reason: "reset" = "reset", at = Date.now()): { window: number; event: LedgerEvent } {
    const session = this.session(sessionKey); if (!session) throw new Error("ledger_session_not_found");
    const next = session.window + 1;
    this.run("UPDATE ledger_session_windows SET closed_at=?, reason=? WHERE session_key=? AND window=? AND closed_at IS NULL", at, reason, sessionKey, session.window);
    this.run("INSERT INTO ledger_session_windows(session_key,window,context_id,opened_at) VALUES(?,?,?,?)", sessionKey, next, `${sessionKey}.w${next}`, at);
    this.run("UPDATE ledger_sessions SET window=?, updated_at=MAX(updated_at,?) WHERE session_key=?", next, at, sessionKey);
    const event = this.append(sessionKey, { kind: "window", role: "system", senderType: "system", senderId: "router", createdAt: at,
      idempotencyKey: `window:${next}`, body: { window: next, reason } }).event;
    return { window: next, event };
  }
  /**
   * Purge (ADR 16.4): delete the session's transcript and everything bound to its events, tombstone every ingress claim
   * of its conversations (a redelivered channel message does not come back), bump the generation and open a new window.
   * Execution records (runs, archives, Host sessions) are kept.
   */
  purge(sessionKey: string, at = Date.now()): { generation: number; purgedEvents: number; window: number; inputIds: string[]; attachmentIds: string[] } {
    const session = this.session(sessionKey); if (!session) throw new Error("ledger_session_not_found");
    const events = `SELECT event_id FROM ledger_events WHERE session_key=?`;
    const purgedEvents = Number(this.row("SELECT COUNT(*) AS n FROM ledger_events WHERE session_key=?", sessionKey)!.n);
    this.run(`DELETE FROM ledger_platform_messages WHERE event_id IN (${events})`, sessionKey);
    // The caller releases their blob references (ADR 16.4) after the transaction.
    const attachmentIds = this.rows(`SELECT attachment_id FROM ledger_attachments WHERE event_id IN (${events})`, sessionKey).map((row) => row.attachment_id as string);
    this.run(`DELETE FROM ledger_attachments WHERE event_id IN (${events})`, sessionKey);
    // Deliveries lose their event. A settled one also loses what it sent and stays as a receipt (its state can still be
    // read); one that is queued or being sent is still delivered.
    this.run(`UPDATE ledger_deliveries SET event_id=NULL WHERE event_id IN (${events})`, sessionKey);
    this.run(`UPDATE ledger_deliveries SET text='', content=NULL WHERE status NOT IN ('queued','sending') AND conversation_id IN
      (SELECT conversation_id FROM ledger_conversations WHERE session_key=?)`, sessionKey);
    // An owner request that was still open can no longer be answered: it ends here.
    for (const row of this.rows("SELECT call_id FROM ledger_cards WHERE session_key=? AND source='product' AND status='pending'", sessionKey))
      this.settle("request", String(row.call_id).slice(REQUEST_CALL_PREFIX.length), at);
    this.run("DELETE FROM ledger_card_tokens WHERE card_id IN (SELECT card_id FROM ledger_cards WHERE session_key=?)", sessionKey);
    this.run("DELETE FROM ledger_cards WHERE session_key=?", sessionKey);
    this.run(`DELETE FROM ledger_bodies WHERE event_id IN (${events})`, sessionKey);
    this.run("DELETE FROM ledger_events WHERE session_key=?", sessionKey);
    // The received messages lose their content; routing facts stay for replies of turns that are still running.
    this.run(`UPDATE ledger_ingress SET state='tombstone', event_id=NULL, reason='purged', expires_at=?,
      source=json_set(json_remove(source,'$.attachments','$.quoted'),'$.text','') WHERE conversation_id IN
      (SELECT conversation_id FROM ledger_conversations WHERE session_key=?)`, at + TOMBSTONE_MS, sessionKey);
    const inputIds = this.rows("SELECT input_id FROM ledger_pending_inputs WHERE session_key=?", sessionKey).map((row) => row.input_id as string);
    this.run("UPDATE ledger_pending_inputs SET state='dropped', reason='purged', updated_at=? WHERE session_key=? AND state IN ('queued','starting')", at, sessionKey);
    this.run("UPDATE ledger_sessions SET last_seq=0, published_seq=0, generation=generation+1, updated_at=MAX(updated_at,?) WHERE session_key=?", at, sessionKey);
    const { window } = this.reset(sessionKey, "reset", at);
    return { generation: this.session(sessionKey)!.generation, purgedEvents, window, inputIds, attachmentIds };
  }

  addAttachment(input: { eventId: string | null; name: string; contentType: string; size?: number | null; locator: unknown; at?: number }): string {
    const id = `at_${ulid(input.at)}`;
    this.run(`INSERT INTO ledger_attachments(attachment_id,event_id,name,content_type,size,locator,created_at) VALUES(?,?,?,?,?,?,?)`,
      id, input.eventId, input.name, input.contentType, input.size ?? null, JSON.stringify(input.locator), input.at ?? Date.now());
    return id;
  }
  /** Redaction (ADR 16.4): the event's attachment rows lose their `event_id`; returns their ids. */
  detachAttachments(eventId: string): string[] {
    const ids = this.rows("SELECT attachment_id FROM ledger_attachments WHERE event_id=?", eventId).map((row) => row.attachment_id as string);
    if (ids.length) this.run("UPDATE ledger_attachments SET event_id=NULL WHERE event_id=?", eventId);
    return ids;
  }
  attachEvent(attachmentIds: string[], eventId: string): void {
    for (const id of attachmentIds) this.run("UPDATE ledger_attachments SET event_id=? WHERE attachment_id=?", eventId, id);
  }
  counts() {
    const count = (table: string) => Number(this.row(`SELECT COUNT(*) AS n FROM ${table}`)!.n);
    return { sessions: count("ledger_sessions"), events: count("ledger_events"), conversations: count("ledger_conversations"),
      claims: count("ledger_ingress"), turns: count("ledger_turns"), deliveries: count("ledger_deliveries"), cards: count("ledger_cards") };
  }
}
const nullable = (value: SQLInputValue | undefined) => value === null || value === undefined ? null : String(value);
function sessionRow(row: Row): LedgerSession {
  return { sessionKey: row.session_key as string, kind: row.kind as SessionKind, label: row.label as string, roomId: nullable(row.room_id),
    window: Number(row.window), lastSeq: Number(row.last_seq), generation: Number(row.generation), publishedSeq: Number(row.published_seq),
    title: nullable(row.title), archived: Boolean(row.archived), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
}
function eventRow(row: Row): LedgerEvent {
  return { sessionKey: row.session_key as string, seq: Number(row.seq), eventId: row.event_id as string, window: Number(row.window),
    kind: row.kind as string, role: row.role as LedgerEvent["role"], senderType: row.sender_type as LedgerEvent["senderType"],
    senderId: row.sender_id as string, conversationId: nullable(row.conversation_id), turnId: nullable(row.turn_id),
    refEventId: nullable(row.ref_event_id), idempotencyKey: nullable(row.idempotency_key), createdAt: Number(row.created_at),
    body: JSON.parse(row.body as string) as Record<string, unknown> };
}
function claimRow(row: Row): Claim {
  return { connectionId: row.connection_id as string, externalId: row.external_id as string, inputId: row.input_id as string,
    hash: row.hash as string, state: row.state as Claim["state"], reason: nullable(row.reason), eventId: nullable(row.event_id),
    conversationId: nullable(row.conversation_id), receivedAt: Number(row.received_at), expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    source: row.source === null || row.source === undefined ? null : JSON.parse(row.source as string), sessionKey: nullable(row.session_key), forkFrom: nullable(row.fork_from) };
}
function turnRow(row: Row): Turn {
  return { turnId: row.turn_id as string, sessionKey: row.session_key as string, window: Number(row.window), admission: row.admission as Admission,
    originConversationId: nullable(row.origin_conversation_id), originEventId: nullable(row.origin_event_id),
    replyRoute: row.reply_route === null ? null : JSON.parse(row.reply_route as string), state: row.state as TurnState,
    finalEventId: nullable(row.final_event_id), error: nullable(row.error), createdAt: Number(row.created_at),
    startedAt: row.started_at === null ? null : Number(row.started_at), finishedAt: row.finished_at === null ? null : Number(row.finished_at) };
}
function cardRow(row: Row): CardRecord {
  return { cardId: row.card_id as string, callId: row.call_id as string, runId: row.run_id as string, claimId: row.claim_id as string,
    turnId: row.turn_id as string, sessionKey: row.session_key as string, eventId: row.event_id as string, kind: row.kind as CardKind,
    status: row.status as CardStatus, source: (row.source as CardSource | undefined) ?? cardSource(row.call_id as string),
    deadlineAt: row.deadline_at === null ? null : Number(row.deadline_at), answeredBy: nullable(row.answered_by), answerKey: nullable(row.answer_key),
    result: row.result === null || row.result === undefined ? null : JSON.parse(row.result as string), surface: nullable(row.answer_surface) as CardSurface | null,
    summary: nullable(row.answer_summary), updatedAt: Number(row.updated_at),
    route: row.route === null || row.route === undefined ? null : JSON.parse(row.route as string) };
}
function deliveryRow(row: Row): Delivery {
  return { deliveryId: row.delivery_id as string, eventId: nullable(row.event_id), conversationId: row.conversation_id as string,
    connectionId: row.connection_id as string, route: JSON.parse(row.route as string), purpose: row.purpose as DeliveryPurpose,
    status: row.status as DeliveryStatus, attempts: Number(row.attempts), nextAt: Number(row.next_at),
    platformMessageId: nullable(row.platform_message_id), error: nullable(row.error), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    text: String(row.text ?? ""), content: row.content === null || row.content === undefined ? null : JSON.parse(row.content as string),
    turnId: nullable(row.turn_id), originTurnId: nullable(row.origin_turn_id),
    activity: row.activity === null || row.activity === undefined ? null : JSON.parse(row.activity as string) as { key: string; active: boolean } };
}
