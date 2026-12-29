import { ChannelHttpError } from "../http.js";
import type { HostPort } from "./host.js";
import { OutboundBlockedError } from "./outbound.js";
import { WorkError } from "./work.js";
import type { FileInput } from "./host.js";

export type SteerStatus = "accepted" | "unsupported" | "not-running" | "busy" | "not-applied" | "blocked" | "unknown";
type Result = { status: Exclude<SteerStatus, "blocked" | "unknown"> } |
  { status: "blocked"; error: OutboundBlockedError } | { status: "unknown"; error: WorkError };

const refusal = new Map<string, "unsupported" | "not-running" | "busy" | "not-applied">([
  ["host_steer_unsupported", "unsupported"], ["native_steering_unsupported", "unsupported"],
  ["steering_unsupported", "unsupported"], ["turn_not_running", "not-running"],
  ["steer_busy", "busy"], ["steer_not_applied", "not-applied"]]);

/** A receipt refers to one ledger event. Text and attachments have a single owner, the ledger. */
export interface Dispatch {
  eventId: string; turnId: string; runId?: string | undefined; hash: string;
  channelInput?: string; status: "sending" | "unknown" | "not-applied";
  receiptFailures?: number;
  fallback?: "not-applied" | "unknown";
  queueFailures?: number;
}

export async function steerRun(host: HostPort | undefined, runId: string | undefined, dispatchId: string,
  text: string, files?: FileInput[]): Promise<Result> {
  if (!runId) return { status: "not-running" };
  if (!host?.steer) return { status: "unsupported" };
  try { await host.steer(runId, text, { dispatchId, ...(files?.length && { files }) }); }
  catch (error) {
    if (error instanceof OutboundBlockedError) return { status: "blocked", error };
    const http = error instanceof WorkError || error instanceof ChannelHttpError ? error.status : 0;
    const status = (!http || http === 409 || http === 400) && refusal.get(error instanceof Error ? error.message : "");
    return status ? { status } : { status: "unknown", error: new WorkError("steer_failed", 503) };
  }
  return { status: "accepted" };
}
