import { WorkError } from "../execution/work.js";
import { digest } from "../execution/protocol.js";
import type { LedgerEvent } from "./ledger.js";

/**
 * The owner surfaces the ledger serves itself (ADR 0005 phases 3 and 5). Their adapters live in `src/channels/web` and
 * `src/channels/room`; the ledger knows only these names and the ports below, never the adapters.
 */
/** The connection id of the web channel on every agent's channel core. */
export const WEB_CONNECTION = "web";
/** The connection id of the hub room channel on every agent's channel core. */
export const ROOM_CONNECTION = "room";
/** The web channel's account is the owner (ADR 4.1 `account_id`: ownerKey for web). */
export const webAccount = (ownerId: string) => digest(ownerId);
export const webTarget = (personId: string) => `person:${personId}`;
/** Resolve the excerpt from the authorized transcript, never from client-supplied text. */
export function quoteSegment(body: Record<string, unknown> | undefined, id?: string) {
  if (!id) return;
  const item = Array.isArray(body?.segments) && body.segments.find(s => s.id === id);
  if (!item || typeof item.text !== "string" || body?.redacted) throw new WorkError("reply_target_not_found", 422);
  return { id, text: Array.from(item.text).slice(0, 4000).join("") };
}
export interface WebSendInput { replySegment?: { id: string; text: string } | undefined; personId: string; idempotencyKey: string; text: string; replyTo?: string | undefined; attachments?: string[] | undefined }
export interface WebSendResult { duplicate: boolean; event: LedgerEvent; inputState: string | null }
/** What the web API needs from an agent's web channel. */
export interface WebIngress {
  submit(input: WebSendInput): WebSendResult;
  redact(personId: string, sessionKey: string, eventId: string, idempotencyKey: string): { duplicate: boolean; event: LedgerEvent; dropped: boolean };
}
