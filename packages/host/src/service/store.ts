import { eventBlockSchema, readEventBlocks, sealEvents } from "./event-blocks.js";
import { randomUUID } from "node:crypto";
import type { JsonObject } from "../types.js";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import {
  callSchema,
  runSchema,
  sessionSchema,
  type RunRecord,
  type SessionRecord,
  type PendingCall,
  type ServiceEvent,
  type EventPage,
} from "./protocol.js";

// Codex streaming fragments. Each is superseded by its item's `item/completed`,
// which carries the full text/output, so (as in Codex rollouts) they are live-only.
const supersededMethods = new Set([
  "item/agentMessage/delta",
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/plan/delta",
]);
export function isTransientEvent(event: ServiceEvent): boolean {
  if (event.type === "native.notification")
    return supersededMethods.has(event.notification.method);
  return (event.type === "assistant.delta" || event.type === "reasoning.delta") && event.transient === true;
}

/** One process owns the state directory. SQLite releases its exclusive lock on crash. */
export class TaskStore {
  private readonly db: DatabaseSync;
  readonly recovering: RunRecord[] = [];
  /**
   * `eventLimit` bounds the live window of transient events per run. Durable events
   * (completed items, tool calls, outcomes) are kept until `durableEventLimit`, a
   * safety cap; only losing those makes a run's history incomplete.
   */
  constructor(
    path: string,
    private readonly eventLimit = 2_000,
    private readonly durableEventLimit = 50_000,
    private readonly changes?: import("./changes.js").HostChanges,
    canRecover?: (session: SessionRecord) => boolean,
  ) {
    if (!Number.isInteger(eventLimit) || eventLimit < 1 || !Number.isInteger(durableEventLimit) || durableEventLimit < 1)
      throw new Error("invalid_event_limit");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
      this.db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE;
        PRAGMA synchronous=FULL; BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS steer_receipts (run_id TEXT, dispatch_id TEXT, hash TEXT NOT NULL,
          status TEXT NOT NULL, turn_id TEXT, text_hash TEXT, PRIMARY KEY(run_id, dispatch_id));
        CREATE TABLE IF NOT EXISTS submissions (runtime_id TEXT NOT NULL, request_key TEXT NOT NULL, hash TEXT NOT NULL, run_id TEXT NOT NULL, PRIMARY KEY(runtime_id, request_key));
        CREATE TABLE IF NOT EXISTS events (run_id TEXT NOT NULL, sequence INTEGER NOT NULL, data TEXT NOT NULL, transient INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(run_id, sequence));
        ${eventBlockSchema}
        CREATE TABLE IF NOT EXISTS native_event_bindings (session_id TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, thread_id TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS native_event_threads ON native_event_bindings(runtime_id, thread_id);
        CREATE TABLE IF NOT EXISTS native_event_logs (runtime_id TEXT PRIMARY KEY, epoch TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS native_events (runtime_id TEXT NOT NULL, sequence INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(runtime_id,sequence));
        CREATE INDEX IF NOT EXISTS run_sessions ON runs(session_id);
        CREATE INDEX IF NOT EXISTS call_runs ON calls(run_id);
        CREATE INDEX IF NOT EXISTS event_kinds ON events(run_id, transient, sequence);
        COMMIT;`);
      // An interrupted native operation is never restarted or replayed by the Host.
      for (const run of this.runs())
        if (run.status === "running") {
          for (const call of this.calls(run.id))
            if (call.status === "pending")
              this.saveCall({ ...call, status: "cancelled" });
          const session = this.session(run.sessionId);
          if (session && session.runtimeId === run.runtimeId && !session.nativeDeletedAt && canRecover?.(session)) {
            this.recovering.push(run);
            continue;
          }
          const outcome = {
            status: "failed" as const,
            error: "host_restarted",
            outcomeUnknown: true,
          };
          this.finish(run, outcome);
        }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  steerReceipt(run: string, id: string) {
    return this.db.prepare("SELECT hash,status,turn_id AS turnId,text_hash AS textHash FROM steer_receipts WHERE run_id=? AND dispatch_id=?")
      .get(run, id) as { hash: string; status: string; turnId?: string; textHash?: string } | undefined;
  }
  beginSteer(run: string, id: string, hash: string) {
    this.db.prepare("INSERT INTO steer_receipts(run_id,dispatch_id,hash,status) VALUES(?,?,?,'unknown')").run(run, id, hash);
  }
  bindSteer(run: string, id: string, turn: string, textHash: string) {
    this.db.prepare("UPDATE steer_receipts SET turn_id=?, text_hash=? WHERE run_id=? AND dispatch_id=?").run(turn, textHash, run, id);
  }
  uniqueSteer(run: string, textHash: string) {
    return this.db.prepare("SELECT count(*) AS n FROM steer_receipts WHERE run_id=? AND text_hash=?").get(run, textHash)?.n === 1;
  }
  settleSteer(run: string, id: string, status: "accepted" | "not-applied") {
    this.db.prepare("UPDATE steer_receipts SET status=? WHERE run_id=? AND dispatch_id=?").run(status, run, id);
  }
  close() {
    this.db.close();
  }
  session(id: string): SessionRecord | undefined {
    return this.read("sessions", id, sessionSchema);
  }
  run(id: string): RunRecord | undefined {
    return this.read("runs", id, runSchema);
  }
  call(id: string): PendingCall | undefined {
    return this.read("calls", id, callSchema);
  }
  sessions(): SessionRecord[] {
    return this.all("SELECT data FROM sessions", sessionSchema);
  }
  runs(sessionId?: string): RunRecord[] {
    return sessionId
      ? this.all(
          "SELECT data FROM runs WHERE session_id = ? ORDER BY rowid DESC",
          runSchema,
          sessionId,
        )
      : this.all("SELECT data FROM runs ORDER BY rowid DESC", runSchema);
  }
  calls(runId: string): PendingCall[] {
    return this.all(
      "SELECT data FROM calls WHERE run_id = ? ORDER BY rowid",
      callSchema,
      runId,
    );
  }
  saveSession(session: SessionRecord) {
    this.db
      .prepare(
        "INSERT INTO sessions VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(session.id, JSON.stringify(sessionSchema.parse(session)));
  }
  saveRun(run: RunRecord) {
    this.db
      .prepare(
        "INSERT INTO runs VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(run.id, run.sessionId, JSON.stringify(runSchema.parse(run)));
  }
  submission(runtimeId: string, requestKey: string): { hash: string; run: RunRecord } | undefined {
    const row = this.db.prepare("SELECT hash, run_id FROM submissions WHERE runtime_id = ? AND request_key = ?").get(runtimeId, requestKey);
    if (!row) return undefined;
    const run = this.run(String(row.run_id));
    if (!run) throw new Error("submission_run_missing");
    return { hash: String(row.hash), run };
  }
  createRun(run: RunRecord, session: SessionRecord, submission?: { key: string; hash: string }) {
    this.db.exec("BEGIN");
    try {
      this.saveSession(session);
      this.saveRun(run);
      if (submission) this.db.prepare("INSERT INTO submissions VALUES (?, ?, ?, ?)").run(run.runtimeId, submission.key, submission.hash, run.id);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  saveCall(call: PendingCall) {
    this.db
      .prepare(
        "INSERT INTO calls VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(call.id, call.runId, JSON.stringify(callSchema.parse(call)));
    const run = this.changes && this.run(call.runId);
    if (run) this.changes?.notify(run.runtimeId);
  }
  append(run: RunRecord, event: ServiceEvent) {
    if (run.status !== "running" && event.type !== "turn.finished") throw new Error("run_finished");
    this.db.exec("BEGIN");
    try {
      run.sequence++;
      const transient = isTransientEvent(event) ? 1 : 0;
      this.db
        .prepare("INSERT INTO events (run_id, sequence, data, transient) VALUES (?, ?, ?, ?)")
        .run(run.id, run.sequence, JSON.stringify(event), transient);
      const dropped = this.trim(run.id, transient, transient ? this.eventLimit : this.durableEventLimit);
      if (dropped !== undefined) {
        if (transient) run.liveDroppedThrough = Math.max(run.liveDroppedThrough ?? 0, dropped);
        else run.lostThrough = Math.max(run.lostThrough ?? 0, dropped);
      }
      if (event.type === "turn.finished") {
        // The final items supersede the live stream. Persist the gap and the
        // terminal event together, even if the optional compression fails.
        const superseded = this.trim(run.id, 1, 0);
        if (superseded !== undefined)
          run.liveDroppedThrough = Math.max(run.liveDroppedThrough ?? 0, superseded);
      }
      this.saveRun(run);
      this.db.exec("COMMIT");
      this.changes?.notify(run.runtimeId, event.type !== "turn.finished" && event.type !== "tool.started" && event.type !== "tool.finished");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Drops the oldest events of one kind beyond `keep`; returns the highest dropped sequence. */
  private trim(runId: string, transient: number, keep: number): number | undefined {
    const boundary = this.db
      .prepare("SELECT sequence FROM events WHERE run_id = ? AND transient = ? ORDER BY sequence DESC LIMIT 1 OFFSET ?")
      .get(runId, transient, keep)?.sequence;
    if (typeof boundary !== "number") return undefined;
    this.db.prepare("DELETE FROM events WHERE run_id = ? AND transient = ? AND sequence <= ?").run(runId, transient, boundary);
    return boundary;
  }
  finish(run: RunRecord, outcome: NonNullable<RunRecord["outcome"]>) {
    run.status = outcome.status;
    run.outcome = outcome;
    run.finishedAt = new Date().toISOString();
    this.append(run, { type: "turn.finished", runId: run.id, outcome });
    // Finish is already durable. A crash or compression error leaves the
    // original rows readable through the same cursor and does not fail the run.
    try {
      this.db.exec("BEGIN");
      sealEvents(this.db, run.id);
      this.db.exec("COMMIT");
    } catch {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      process.emitWarning("Finished run retained in uncompressed event storage", { code: "HOST_EVENT_COMPRESSION_FAILED" });
    }
  }
  bindNativeEvents(runtimeId: string, sessionId: string, threadId: string) {
    this.db.prepare("INSERT INTO native_event_bindings VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET runtime_id=excluded.runtime_id, thread_id=excluded.thread_id")
      .run(sessionId, runtimeId, threadId);
  }
  nativeEventSession(runtimeId: string, threadId: string, configurationKey: string) {
    const rows = this.db.prepare(`SELECT b.session_id FROM native_event_bindings b JOIN sessions s ON s.id=b.session_id
      WHERE b.runtime_id=? AND b.thread_id=? AND json_extract(s.data,'$.nativeDeletedAt') IS NULL AND json_extract(s.data,'$.configurationKey')=? LIMIT 2`)
      .all(runtimeId, threadId, configurationKey);
    return rows.length === 1 ? String(rows[0]!.session_id) : undefined;
  }
  appendNativeEvent(runtimeId: string, sessionId: string, threadId: string, method: string, params: JsonObject) {
    const envelope = { type: "session.notification", sessionId, threadId, method };
    let data = JSON.stringify({ ...envelope, params });
    if (Buffer.byteLength(data) > 262144) data = JSON.stringify({ ...envelope, contentTruncated: true });
    this.db.prepare("INSERT INTO native_events SELECT ?, COALESCE(MAX(sequence),0)+1, ? FROM native_events WHERE runtime_id=?")
      .run(runtimeId, data, runtimeId);
    this.db.prepare("DELETE FROM native_events WHERE runtime_id=? AND sequence <= (SELECT MAX(sequence)-? FROM native_events WHERE runtime_id=?)")
      .run(runtimeId, this.eventLimit, runtimeId);
    if (method === "chat" && params.state === "final") this.changes?.notify(runtimeId, true, true);
  }
  nativeEvents(runtimeId: string, after: number, limit: number, expectedEpoch?: string, sessionId?: string) {
    let epoch = this.db.prepare("SELECT epoch FROM native_event_logs WHERE runtime_id=?").get(runtimeId)?.epoch;
    if (!epoch) { epoch = randomUUID(); this.db.prepare("INSERT INTO native_event_logs VALUES (?,?)").run(runtimeId, epoch); }
    if (expectedEpoch && expectedEpoch !== epoch) throw new Error("native_event_epoch_changed");
    const bounds = this.db.prepare("SELECT MIN(sequence) AS first, MAX(sequence) AS last FROM native_events WHERE runtime_id=?").get(runtimeId)!;
    if (!Number.isSafeInteger(after) || after < 0 || after > Number(bounds.last ?? 0) || !Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new Error("invalid_native_event_cursor");
    const events = this.db.prepare("SELECT sequence,data FROM native_events WHERE runtime_id=? AND sequence>? AND (? IS NULL OR json_extract(data,'$.sessionId')=?) ORDER BY sequence LIMIT ?")
      .all(runtimeId, after, sessionId ?? null, sessionId ?? null, limit).map(row => ({ sequence: Number(row.sequence), event: JSON.parse(String(row.data)) }));
    const cursor = events.length === limit ? events.at(-1)!.sequence : Number(bounds.last ?? after);
    return { epoch, events, cursor, hasMore: cursor < Number(bounds.last ?? 0), historyTruncated: after < Number(bounds.first ?? 0) - 1 };
  }
  events(run: RunRecord, after: number, limit: number): EventPage {
    const sealed = run.status !== "running" && after < run.sequence
      ? readEventBlocks(this.db, run.id, after, limit) : undefined;
    const events = sealed ?? this.db
      .prepare("SELECT sequence, data FROM events WHERE run_id=? AND sequence>? ORDER BY sequence LIMIT ?")
      .all(run.id, after, limit)
      .map(row => ({ sequence: Number(row.sequence), event: JSON.parse(String(row.data)) as ServiceEvent }));
    const cursor = events.at(-1)?.sequence ?? after;
    return {
      events,
      cursor,
      hasMore: cursor < run.sequence,
      historyTruncated: after < (run.lostThrough ?? 0),
      liveGap: after < (run.liveDroppedThrough ?? 0),
    };
  }
  private read<T>(
    table: "sessions" | "runs" | "calls",
    id: string,
    schema: z.ZodType<T>,
  ): T | undefined {
    const row = this.db
      .prepare(`SELECT data FROM ${table} WHERE id = ?`)
      .get(id);
    return row ? schema.parse(JSON.parse(String(row.data))) : undefined;
  }
  private all<T>(
    query: string,
    schema: z.ZodType<T>,
    ...params: string[]
  ): T[] {
    return this.db
      .prepare(query)
      .all(...params)
      .map((row) => schema.parse(JSON.parse(String(row.data))));
  }
}
