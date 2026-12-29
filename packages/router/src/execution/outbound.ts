import type { RunBinding } from "./host-worker.js";
import type { HostPort, HostAdmission } from "./host.js";
import { AgentLedger } from "../ledger/ledger.js";
import { WorkError, type CliWork } from "./work.js";
import { delivered, type WorkSender } from "./delivery.js";
import type { MediaContent } from "../communication/types.js";

export interface OutboundTarget { owner: string; agentId: string; external: boolean; binding?: string }
export type GuardFailure = "policy_block" | "guard_unavailable";
export class OutboundBlockedError extends WorkError {
  constructor(readonly code: GuardFailure, readonly rule?: string) {
    super(code, code === "policy_block" ? 403 : 503);
  }
}
export interface OutboundCheck {
  operation: "agent.message" | "agent.steer" | "agent.resolve";
  phase: "preflight" | "dispatch";
  source: HostAdmission["kind"] | "channel" | "unknown";
  payload: Readonly<Record<string, unknown>>;
}
export type OutboundGuard = (check: OutboundCheck) => Promise<"allow">;
export type GuardFactory = (target: OutboundTarget) => OutboundGuard | undefined;
/** 'sent' means accepted into the queue. Pending is reserved for approval-capable clients. */
export type OutboundReceipt = { status: "sent" } | { status: "blocked"; code: GuardFailure } | { status: "pending"; ticket: string };

export async function checkOutbound(guard: OutboundGuard, check: OutboundCheck) {
  try {
    if (await guard(structuredClone(check)) === "allow") return;
  } catch (error) {
    if (error instanceof OutboundBlockedError) throw error;
  }
  throw new OutboundBlockedError("guard_unavailable");
}

/** Preview only known fields. Never claim work or fabricate a session/request key. */
export function preflightMessage(guard: OutboundGuard, value: {
  input: string; admission: HostAdmission; sender?: WorkSender; json?: true; attachments?: MediaContent[];
}) {
  const { admission, sender, json, attachments } = value;
  const source = { kind: admission.kind, reference: admission.reference, ...(sender ? { sender } : {}) };
  return checkOutbound(guard, { phase: "preflight", operation: "agent.message", source: admission.kind,
    payload: { input: admission.kind === "owner" ? value.input : delivered(admission, value.input, sender, json),
      context: { agentId: admission.agentId, source }, ...(attachments ? { attachments } : {}) } });
}

type Methods = { [K in keyof HostPort]-?: NonNullable<HostPort[K]> extends (...args: any[]) => unknown ? K : never }[keyof HostPort];
// Denied methods only exist on unrestricted Hosts. Those bindings cannot opt into V1.
export const hostOperations = {
  preflightFiles: "check", claimOutputs: "read", online: "read", connect: "control", start: "check", findRun: "read", inspectRuntime: "read",
  discoverRuntime: "deny", nativeSessions: "deny", nativeRequest: "deny", nativeNotification: "deny",
  nativeEvents: "deny", nativeRequests: "deny", resolveNativeRequest: "deny", get: "read", cancel: "control",
  calls: "read", resolve: "check", events: "read", steer: "check", steerReceipt: "read", readFile: "deny", writeFile: "deny",
} satisfies Record<Methods, "read" | "control" | "check" | "deny">;

// All interaction surfaces, including recovery, use the same refusal path.
export async function guardedResolve(work: CliWork, host: HostPort, runId: string, callId: string, result: unknown) {
  try { await host.resolve(runId, callId, result); }
  catch (error) {
    if (error instanceof OutboundBlockedError) {
      const row = work.store.entries<RunBinding>("communication_runs")
        .find(({ value }) => value.runId === runId && value.phase === "running");
      if (row) {
        const ledger = AgentLedger.open(work.store);
        // Cancellation is durable before the planned answer can be retried.
        await work.cancel(row.value.taskId, () => {
          const card = ledger.cardByCall(runId, callId);
          if (card?.answerKey) ledger.unplanAnswer(card.cardId, card.answerKey);
          if (card) ledger.cardStatus(card.cardId, "canceled", { surface: "host" });
          work.store.set("communication_runs", row.id, { ...row.value, error: error.code });
        });
      }
    }
    throw error;
  }
}
