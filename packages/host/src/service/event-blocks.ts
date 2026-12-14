import type { DatabaseSync } from "node:sqlite";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { EventPage } from "./protocol.js";

// The primary key also locates the first block containing a sequence after a
// cursor. An individual event larger than the target gets its own block.
const targetBytes = 128 * 1024;
export const eventBlockSchema = `
  CREATE TABLE IF NOT EXISTS event_blocks (
    run_id TEXT NOT NULL, last_seq INTEGER NOT NULL, version INTEGER NOT NULL,
    raw_bytes INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(run_id, last_seq)
  ) WITHOUT ROWID;`;

/** Only terminal runs. Insert all blocks and retire their raw rows in one transaction. */
export function sealEvents(db: DatabaseSync, runId: string) {
  const rows = db.prepare("SELECT sequence, data FROM events WHERE run_id=? ORDER BY sequence");
  const insert = db.prepare("INSERT INTO event_blocks VALUES (?,?,1,?,?)");
  const batch: string[] = [];
  let size = 2, last = 0;
  const flush = () => {
    if (!batch.length) return;
    const raw = Buffer.from("[" + batch.join(",") + "]");
    insert.run(runId, last, raw.length, zstdCompressSync(raw, { params: { [constants.ZSTD_c_checksumFlag]: 1 } }));
    batch.length = 0;
    size = 2;
  };
  for (const row of rows.iterate(runId)) {
    // Preserve the stored JSON verbatim, including the original sequence gaps.
    const item = `{"sequence":${row.sequence},"event":${row.data}}`;
    const length = Buffer.byteLength(item);
    if (size + length + 1 > targetBytes) flush();
    batch.push(item);
    size += length + 1;
    last = Number(row.sequence);
  }
  flush();
  db.prepare("DELETE FROM events WHERE run_id=?").run(runId);
}

/** undefined means a pre-block run or an interrupted conversion. */
export function readEventBlocks(db: DatabaseSync, runId: string, after: number, limit: number) {
  const events: EventPage["events"] = [];
  const rows = db.prepare("SELECT last_seq, version, raw_bytes, data FROM event_blocks WHERE run_id=? AND last_seq>? ORDER BY last_seq");
  for (const row of rows.iterate(runId, after)) {
    if (row.version !== 1 || !(row.data instanceof Uint8Array)) throw new Error("unsupported_event_block");
    const raw = zstdDecompressSync(row.data, { maxOutputLength: Number(row.raw_bytes) });
    if (raw.length !== row.raw_bytes) throw new Error("invalid_event_block");
    const entries = JSON.parse(raw.toString()) as EventPage["events"];
    if (entries.at(-1)?.sequence !== row.last_seq) throw new Error("invalid_event_block");
    for (const item of entries) {
      if (item.event.runId !== runId) throw new Error("invalid_event_block");
      if (item.sequence <= after) continue;
      events.push(item);
      if (events.length === limit) return events;
    }
  }
  return events.length ? events : undefined;
}
