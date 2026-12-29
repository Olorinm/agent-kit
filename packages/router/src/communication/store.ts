import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { executionIndexes, RunQueries, WorkQueries } from "../execution/queries.js";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { StoreLease } from "./store-lease.js";

/**
 * Durable identity-scoped state. Network calls never run inside a transaction.
 * Temporary tables, sorts and statement journals stay in memory: the service and its offline tools run in read-only
 * containers with no writable temp directory, where a spill fails with SQLITE_IOERR and SQLite rolls the transaction back.
 */
export class DurableStore {
  readonly runs = new RunQueries(this);
  readonly work = new WorkQueries(this);
  readonly db: DatabaseSync;
  readonly lease: StoreLease;
  constructor(path: string, identity: string, leaseError = "connector_store_already_in_use") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY;
      CREATE TABLE IF NOT EXISTS documents(collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(collection,id));
      CREATE INDEX IF NOT EXISTS document_status ON documents(collection,json_extract(value,'$.status'));`);
    if (path !== ":memory:") chmodSync(path, 0o600);
    const previous = this.get<string>("meta", "identity");
    if (previous && previous !== identity) { this.db.close(); throw new Error("store_identity_mismatch"); }
    if (!previous) this.set("meta", "identity", identity);
    this.db.exec(executionIndexes);
    this.lease = new StoreLease(this.db, path, leaseError);
  }
  private measure<T>(collection: string, operation: string, query: () => T, count: (result: T) => number): T {
    const start = performance.now();
    let rows = 0;
    try {
      const result = query();
      rows = count(result);
      return result;
    } finally {
      const durationMs = Math.round(performance.now() - start);
      if (durationMs >= 50) console.warn(JSON.stringify({ collection, operation, rows, durationMs }));
    }
  }
  get<T>(collection: string, id: string): T | undefined {
    return this.measure(collection, "get", () => {
      const row = this.db.prepare("SELECT value FROM documents WHERE collection=? AND id=?").get(collection, id);
      return row ? JSON.parse(row.value as string) as T : undefined;
    }, value => Number(value !== undefined));
  }
  set(collection: string, id: string, value: unknown): void {
    this.measure(collection, "set", () => this.db.prepare(
      "INSERT INTO documents VALUES(?,?,?) ON CONFLICT(collection,id) DO UPDATE SET value=excluded.value")
      .run(collection, id, JSON.stringify(value)), result => Number(result.changes));
  }
  /** Compare with durable state, including after restart. No write lock for repeated snapshots. */
  setIfChanged(collection: string, id: string, value: unknown): void {
    this.measure(collection, "compare", () => {
      const same = this.db.prepare("SELECT 1 FROM documents WHERE collection=? AND id=? AND value=?")
        .get(collection, id, JSON.stringify(value));
      if (!same) this.set(collection, id, value);
      return same;
    }, row => Number(Boolean(row)));
  }
  insert(collection: string, id: string, value: unknown): boolean {
    return this.measure(collection, "insert", () => this.db.prepare("INSERT OR IGNORE INTO documents VALUES(?,?,?)")
      .run(collection, id, JSON.stringify(value)).changes === 1, Number);
  }
  delete(collection: string, id: string): void {
    this.measure(collection, "delete", () => this.db.prepare("DELETE FROM documents WHERE collection=? AND id=?")
      .run(collection, id), result => Number(result.changes));
  }
  documents<T>(collection: string, operation: string, sql: string, ...args: SQLInputValue[]): Array<{ id: string; value: T }> {
    return this.measure(collection, operation, () => this.db.prepare(sql).all(...args)
      .map(row => ({ id: row.id as string, value: JSON.parse(row.value as string) as T })), rows => rows.length);
  }
  entries<T>(collection: string) {
    return this.documents<T>(collection, "entries", "SELECT id,value FROM documents WHERE collection=? ORDER BY rowid", collection);
  }
  recent<T>(collection: string, limit: number) {
    return this.documents<T>(collection, "recent",
      `SELECT id,value FROM documents WHERE rowid IN
       (SELECT rowid FROM documents WHERE collection=? ORDER BY rowid DESC LIMIT ?) ORDER BY rowid`, collection, limit);
  }
  transaction<T>(work: () => T): T {
    if (this.db.isTransaction) return work();
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = work(); this.db.exec("COMMIT"); return result; }
    // Some errors (SQLITE_IOERR, SQLITE_FULL, ...) already rolled the transaction back; rethrow the cause, not the ROLLBACK error.
    catch (error) { if (this.db.isTransaction) this.db.exec("ROLLBACK"); throw error; }
  }
  /**
   * Take or keep the 30-second lease that keeps a second process off this store. A lease the owner already holds is
   * written again only in its second half, so a heartbeat may ask every few seconds without writing each time.
   */
  acquireLease(owner: string, now = Date.now()): void {
    this.transaction(() => this.lease.acquire(owner, now));
  }
  releaseLease(owner: string): void { this.lease.release(owner); }
  close(): void { this.db.close(); }
}
