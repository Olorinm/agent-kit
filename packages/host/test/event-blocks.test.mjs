import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { TaskStore } from "../dist/service/store.js";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "host-blocks-"));
  const path = join(dir, "tasks.sqlite");
  // Windows requires the last SQLite handle to close before directory removal.
  let active;
  function open(Type, ...args) {
    active?.close();
    active = undefined;
    active = new Type(path, ...args);
    return active;
  }
  t.after(async () => {
    active?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const run = { id: "run", sessionId: "session", runtimeId: "native", createdAt: new Date().toISOString(),
    status: "running", answer: "delivered", outputAvailable: true, sequence: 0 };
  return { open, run };
}

test("finished events round trip large values, gaps, non-aligned cursors and restart", async t => {
  const { open, run } = await fixture(t);
  const store = open(TaskStore);
  const durable = [];
  for (const n of [1, 2, 70_000, 3, 800_000, 4]) {
    const event = { type: "native.tool", runId: run.id, phase: "finished", native: { data: "文".repeat(n) } };
    store.append(run, { type: "assistant.delta", runId: run.id, text: "discard me", transient: true });
    store.append(run, event);
    durable.push({ sequence: run.sequence, event });
  }
  assert.equal(store.events(run, 0, 20).events.length, 12);
  store.finish(run, { status: "completed" });
  durable.push({ sequence: run.sequence, event: { type: "turn.finished", runId: run.id, outcome: run.outcome } });
  assert.deepEqual(store.events(run, 2, 3).events, durable.slice(1, 4));
  const db = open(DatabaseSync, { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM events").get().n, 0);
  assert.ok(db.prepare("SELECT COUNT(*) n FROM event_blocks").get().n > 2);
  const restored = open(TaskStore);
  const found = restored.run(run.id);
  assert.deepEqual(found, run);
  for (const after of [0, 2, 3, 6, 10, 12, 13]) {
    const page = restored.events(found, after, 2);
    assert.deepEqual(page.events, durable.filter(x => x.sequence > after).slice(0, 2));
    assert.equal(page.cursor, page.events.at(-1)?.sequence ?? after);
    assert.equal(page.hasMore, page.cursor < run.sequence);
    assert.equal(page.liveGap, after < run.liveDroppedThrough);
    assert.equal(page.historyTruncated, false);
  }
});

test("failed block conversion rolls back every block and keeps terminal rows readable", async t => {
  const { open, run } = await fixture(t);
  open(TaskStore);
  const db = open(DatabaseSync);
  db.exec("CREATE TRIGGER fail_later BEFORE INSERT ON event_blocks WHEN NEW.last_seq > 1 BEGIN SELECT raise(ABORT, 'failed'); END");
  const store = open(TaskStore);
  store.append(run, { type: "model.response", runId: run.id, text: "a".repeat(150_000) });
  store.finish(run, { status: "cancelled" });
  const inspection = open(DatabaseSync);
  assert.equal(inspection.prepare("SELECT COUNT(*) n FROM event_blocks").get().n, 0);
  assert.equal(inspection.prepare("SELECT COUNT(*) n FROM events").get().n, 2);
  inspection.exec("DROP TABLE event_blocks");
  const old = open(TaskStore);
  assert.deepEqual(old.run(run.id), run);
  assert.equal(old.events(run, 0, 2).events[0].event.text.length, 150_000);
  assert.equal(old.events(run, 1, 1).events[0].event.outcome.status, "cancelled");
});

test("interruption recovery seals terminal history while retaining the durable loss boundary", async t => {
  const { open, run } = await fixture(t);
  const store = open(TaskStore, 1, 2);
  for (const text of ["removed", "latest"]) store.append(run, { type: "assistant.delta", runId: run.id, text });
  const recovery = open(TaskStore, 1, 2);
  const closed = recovery.run(run.id);
  assert.equal(closed.outcome.outcomeUnknown, true);
  assert.equal(recovery.events(closed, 0, 1).historyTruncated, true);
  assert.equal(recovery.events(closed, 1, 1).historyTruncated, false);
  assert.equal(recovery.events(closed, 1, 1).events[0].event.text, "latest");
});
