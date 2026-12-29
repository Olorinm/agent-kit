import { TaskState } from "@a2a-js/sdk";
import { expect, it, vi } from "vitest";
import { openRunsSql, openWorkSql } from "../src/execution/queries.js";
import { terminalStates } from "../src/execution/protocol.js";
import { harness, admission } from "./fixtures/work-harness.js";

it("uses both partial indexes before and after ANALYZE, including actual numeric A2A task states", async () => {
  const h = await harness();
  const db = h.store.db;
  try {
    const { taskId } = await h.sessions.submit({ eventId: "admit", input: "go", admission: admission("owner") });
    const stored = () => db.prepare(`SELECT json_extract(value,'$.task.status.state') state,
      json_type(value,'$.task.status.state') type FROM documents WHERE collection='cli_work' AND id=?`).get(taskId);
    expect(stored()).toEqual({ state: TaskState.TASK_STATE_SUBMITTED, type: "integer" });
    expect(h.store.work.open().map(r => r.id)).toEqual([taskId]);
    const check = () => {
      for (const [sql, index] of [[openRunsSql, "run_open"], [openWorkSql, "work_open"]]) {
        const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all().map(r => r.detail).join(" ");
        expect(plan).toContain(index);
        expect(plan).not.toContain("document_status");
      }
      // Exercise the actual bound expression queries as well, on the same schema.
      const reads = vi.spyOn(h.store, "documents");
      try {
        h.store.runs.byTask(taskId);
        h.store.runs.byRun("run-1");
        h.store.runs.byContext("context");
        const indexes = reads.mock.calls.map(([, , sql, ...args]) =>
          db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map(row => row.detail).join(" "));
        expect(indexes).toEqual(["run_task", "run_id", "run_context"].map(name => expect.stringContaining(name)));
      } finally { reads.mockRestore(); }
      for (const sql of [openWorkSql, openRunsSql]) {
        expect(() => db.prepare(sql.replace(/ AND .* ORDER BY/, " ORDER BY"))).toThrow(/no query solution/);
      }
    };
    check();
    await h.round();
    expect(h.store.runs.open()).toHaveLength(1);
    h.host.finish(1, "done");
    await h.round();
    expect(stored()).toEqual({ state: TaskState.TASK_STATE_COMPLETED, type: "integer" });
    expect(h.store.runs.open()).toEqual([]);
    for (const state of terminalStates) h.store.set("cli_work", String(state), { task: { status: { state } } });
    expect(h.store.work.open()).toEqual([]);
    db.exec("ANALYZE");
    check();
  } finally { await h.close(); }
});

it("avoids collection enumeration with 10,000 historical tasks and runs and skips unchanged live snapshots", async () => {
  const h = await harness();
  const { store, worker, sessions, work } = h;
  try {
    const insert = store.db.prepare("INSERT INTO documents VALUES(?,?,?)");
    store.transaction(() => {
      for (let i = 0; i < 10_000; i++) {
        insert.run("cli_work", String(i), JSON.stringify({ task: { id: String(i), status: { state: TaskState.TASK_STATE_COMPLETED } } }));
        insert.run("communication_runs", String(i), JSON.stringify({ taskId: String(i), runId: "old" + i, contextId: "old", phase: "finished" }));
      }
    });
    const entries = vi.spyOn(store, "entries");
    await worker.tick();
    expect(work.claim("instance")).toBeNull();
    expect(work.list()).toEqual([]);
    expect(worker.status().runs).toHaveLength(100);
    const { sessionId, taskId } = await sessions.submit({ eventId: "current", input: "go", admission: admission("owner") });
    await worker.tick();
    expect(sessions.sessionForRun("run-1")).toMatchObject({ sessionId, taskId });
    expect(sessions.hasSession(sessionId)).toBe(true);
    expect(sessions.hasActiveRuns()).toBe(true);
    expect(sessions.list()).toEqual([sessions.getSession(sessionId)]);
    expect(sessions.get("current").taskId).toBe(taskId);
    sessions.settlements();
    expect(entries.mock.calls).toEqual([]);
    const set = vi.spyOn(store, "set");
    const snapshotWrites = () => set.mock.calls.filter(([c]) => ["execution_results", "communication_run_events"].includes(c));
    await worker.tick();
    expect(snapshotWrites()).toEqual([]);
    h.host.runs.get("run-1")!.answer = "changed";
    await worker.tick();
    expect(snapshotWrites().map(([c]) => c)).toEqual(["execution_results", "communication_run_events"]);
    set.mockClear();
    await worker.tick();
    expect(snapshotWrites()).toEqual([]);
    h.host.finish(1, "changed");
    await worker.tick();
    expect(store.get("execution_results", taskId)).toMatchObject({ status: "completed" });
    expect(sessions.hasActiveRuns()).toBe(false);
    expect(sessions.settlements().data).toHaveLength(1);
  } finally { await h.close(); }
});

it("logs only query metadata when a storage read is slow", async () => {
  const h = await harness();
  try {
    h.store.set("private", "SECRET_KEY", { body: "SECRET_CONTENT" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(60);
    try {
      h.store.entries("private");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(warn.mock.calls[0]![0])).toEqual({ collection: "private", operation: "entries", rows: 1, durationMs: 60 });
    } finally { clock.mockRestore(); warn.mockRestore(); }
  } finally { await h.close(); }
});
