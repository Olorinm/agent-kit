import { ChannelHttpError } from "../http.js";
import type { DurableStore } from "../communication/store.js";
import type { HostPort } from "./host.js";
import { OutboundBlockedError } from "./outbound.js";
import { WorkError } from "./work.js";
import { digest } from "./protocol.js";

export type SteerStatus = "accepted" | "unsupported" | "not-running" | "busy" | "not-applied" | "blocked" | "unknown";
type Result = { status: Exclude<SteerStatus, "blocked" | "unknown"> } |
  { status: "blocked"; error: OutboundBlockedError } | { status: "unknown"; error: WorkError };

const refusal = new Map<string, "unsupported" | "not-running" | "busy" | "not-applied">([
  ["host_steer_unsupported", "unsupported"], ["native_steering_unsupported", "unsupported"],
  ["steering_unsupported", "unsupported"], ["turn_not_running", "not-running"],
  ["steer_busy", "busy"], ["steer_not_applied", "not-applied"]]);

/** All injection surfaces share one decision about whether the Host may
 * have received input. The caller owns authorization and transcript format. */
export async function steerRun(store: DurableStore, host: HostPort | undefined, runId: string | undefined,
  text: string, request?: { id: string; hash: string; busy?: boolean; record(): void }): Promise<Result> {
  if (request) {
    const prior = store.get<string>("steer_pending", request.id);
    if (prior && prior !== request.hash) throw new WorkError("idempotency_conflict", 409);
    if (prior) return { status: "unknown", error: new WorkError("steer_outcome_unknown", 503) };
  }
  if (!runId) return { status: "not-running" };
  if (request?.busy) return { status: "busy" };
  if (!host?.steer) return { status: "unsupported" };
  if (request) store.set("steer_pending", request.id, request.hash);
  try { await host.steer(runId, text); }
  catch (error) {
    const http = error instanceof WorkError || error instanceof ChannelHttpError ? error.status : 0;
    const code = error instanceof Error ? error.message : "";
    const status = (!http || http === 409 || http === 400) && refusal.get(code);
    if (!status && !(error instanceof OutboundBlockedError))
      return { status: "unknown", error: new WorkError("steer_failed", http >= 400 && http < 500 ? http : 503) };
    if (request) store.delete("steer_pending", request.id);
    if (error instanceof OutboundBlockedError) return { status: "blocked", error };
    return { status: status || "unsupported" };
  }
  if (request) store.transaction(() => { request.record(); store.delete("steer_pending", request.id); });
  return { status: "accepted" };
}

/** Channel ingress already has a durable input. Its receipt is the record. */
export async function steerChannel(store: DurableStore, host: HostPort, runId: string | undefined, inputId: string, text: string): Promise<Result> {
  const id = "channel:" + inputId, hash = digest(text);
  if (store.get("steer_receipts", id) === hash) return { status: "accepted" };
  return steerRun(store, host, runId, text, { id, hash, record: () => store.set("steer_receipts", id, hash) });
}
