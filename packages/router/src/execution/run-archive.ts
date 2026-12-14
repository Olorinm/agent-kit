import type { DurableStore } from "../communication/store.js";
import type { HostCall, HostRun } from "./host.js";

/** Read-only compatibility for runs saved before Host-backed history. These
 * events were compacted and renumbered, so their cursors are archive-local. */
export interface RunArchive {
  runId: string;
  run: HostRun;
  calls: HostCall[];
  events: Array<{ sequence: number; event: Record<string, unknown> }>;
  historyTruncated: boolean;
  contentTruncated: boolean;
}

export function runArchive(store: DurableStore, claimId: string): RunArchive | undefined {
  return store.get("communication_run_archives", claimId);
}

export function archivedEvents(archive: RunArchive, after: number, limit: number) {
  const events = archive.events.filter((item) => item.sequence > after).slice(0, limit);
  const cursor = events.at(-1)?.sequence ?? after;
  return { events, cursor, hasMore: cursor < archive.events.length, liveGap: false,
    historyTruncated: archive.historyTruncated, contentTruncated: archive.contentTruncated, historySource: "archive" as const };
}
