import type { DurableStore } from "../communication/store.js";
import type { RunBinding } from "./host-worker.js";
import { terminalStates } from "./protocol.js";
import type { Work } from "./work.js";

// Keep the partial index and its query identical. INDEXED BY makes predicate drift a prepare error.
const workOpen = "collection='cli_work' AND coalesce(json_extract(value,'$.task.status.state'),0) NOT IN (" + terminalStates.join(",") + ")";
const runs = "collection='communication_runs'";
const runOpen = runs + " AND json_extract(value,'$.phase') IS NOT 'finished'";
const fields = { taskId: "run_task", contextId: "run_context", runId: "run_id" } as const;
const names = Object.keys(fields) as (keyof typeof fields)[];
const extract = (field: keyof typeof fields) => "json_extract(value,'$." + field + "')";
export const executionIndexes = [
  "CREATE INDEX IF NOT EXISTS work_open ON documents(collection) WHERE " + workOpen,
  "CREATE INDEX IF NOT EXISTS run_open ON documents(collection) WHERE " + runOpen,
  ...names.map(field =>
    "CREATE INDEX IF NOT EXISTS " + fields[field] + " ON documents(" + extract(field) + ") WHERE " + runs),
].join(";\n");
const select = "SELECT id,value FROM documents INDEXED BY ";
export const openWorkSql = select + "work_open WHERE " + workOpen + " ORDER BY rowid";
export const openRunsSql = select + "run_open WHERE " + runOpen + " ORDER BY rowid";

export class WorkQueries {
  constructor(private store: DurableStore) {}
  open() { return this.store.documents<Work>("cli_work", "open", openWorkSql); }
}
export class RunQueries {
  constructor(private store: DurableStore) {}
  open() { return this.store.documents<RunBinding>("communication_runs", "open", openRunsSql); }
  active(phases?: readonly string[]) {
    return this.open().some(({ value }) => !phases || phases.includes(value.phase));
  }
  private matching(field: keyof typeof fields, id: string, latest = false) {
    return this.store.documents<RunBinding>("communication_runs", field, select + fields[field] + " WHERE " + runs +
      " AND " + extract(field) + "=? ORDER BY rowid" + (latest ? " DESC LIMIT 1" : ""), id);
  }
  byTask(id: string) { return this.matching("taskId", id); }
  latestForTask(id: string) { return this.matching("taskId", id, true)[0]?.value; }
  byContext(id: string) { return this.matching("contextId", id); }
  byRun(id: string) { return this.matching("runId", id); }
  recent(limit: number) { return this.store.recent<RunBinding>("communication_runs", limit); }
  summaries() {
    return this.store.documents<Pick<RunBinding, "contextId" | "runId" | "taskId" | "phase" | "error">>(
      "communication_runs", "summaries", `SELECT id,json_object(
        'contextId',json_extract(value,'$.contextId'),'taskId',json_extract(value,'$.taskId'),
        'runId',json_extract(value,'$.runId'),'phase',json_extract(value,'$.phase'),
        'error',json_extract(value,'$.error')) value FROM documents WHERE ${runs} ORDER BY rowid`);
  }
}
