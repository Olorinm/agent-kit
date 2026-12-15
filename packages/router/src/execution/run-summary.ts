import { createHash } from "node:crypto";
type Row = Record<string, unknown>;
const row = (value: unknown): Row => (value && typeof value === "object" ? (value as Row) : {});
export interface RunSummary {
  durationMs?: number;
  plan?: { done: number; total: number };
  status?: "completed" | "failed" | "cancelled" | "running";
  rejected?: boolean;
  externalFailed?: boolean;
}
function signature(name: string, input: unknown) {
  return createHash("sha256")
    .update(
      JSON.stringify([name, input], (_, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, value[key]]),
            )
          : value,
      ),
    )
    .digest("hex");
}
/** Ephemeral per-run identities. Only counts and terminal state go to the ledger. */
export class RunSummaryBuilder {
  private starts = new Set<string>();
  private bridges = new Map<string, string>();
  private products = new Map<string, string>();
  private states = new Map<string, boolean>();
  private thread = "";
  private incomplete = false;
  readonly summary: RunSummary = {};
  observe(event: Row) {
    if (event.type === "session.bound") this.thread = String(event.threadId ?? "");
    if (event.parentCallId || (event.threadId && this.thread && event.threadId !== this.thread)) return;
    if (event.type === "plan" && Array.isArray(event.steps)) {
      this.summary.plan = {
        done: event.steps.filter((s) => row(s).status === "completed").length,
        total: event.steps.length,
      };
      return;
    }
    if (!["tool.started", "native.tool", "tool.finished"].includes(String(event.type))) return;
    const id = event.callId,
      native = row(event.native);
    if (typeof id !== "string" || !id) {
      this.incomplete = true;
      return;
    }
    const name = String(event.tool ?? native.name ?? native.title ?? "");
    if (event.type === "tool.finished" || event.phase === "finished") {
      const failed =
        row(event.result).success === false ||
        native.is_error === true ||
        native.isError === true ||
        native.status === "failed" ||
        event.status === "failed";
      this.states.set(id, failed);
      if (native.status === "declined" || native.status === "rejected") this.summary.rejected = true;
      if (failed && (event.effect === "external" || /^(channel|partners|threads)$/.test(name)))
        this.summary.externalFailed = true;
      return;
    }
    if (event.type !== "tool.started" && event.phase !== "started") return;
    this.starts.add(id);
    if (event.type === "tool.started") this.products.set(id, signature(name, event.input));
    else if (native.sessionUpdate && /^(?:Run )?mcp_agent-host_/.test(name)) {
      const { toolSummary: _, ...args } = row(native.rawInput ?? native.args);
      this.bridges.set(id, signature(name.replace(/^(?:Run )?mcp_agent-host_/, ""), args));
    } else if (name.startsWith("mcp__agent_host__")) {
      if (!native.input) this.incomplete = true;
      else this.bridges.set(id, signature(name.slice("mcp__agent_host__".length), native.input));
    }
  }
  count() {
    if (this.incomplete) return;
    const available = new Map(this.products);
    let total = this.starts.size;
    for (const [id, signature] of this.bridges) {
      if (this.products.has(id)) continue;
      for (const [key, value] of available)
        if (signature === value && this.states.get(id) === this.states.get(key)) {
          available.delete(key);
          total--;
          break;
        }
    }
    return total;
  }
}
