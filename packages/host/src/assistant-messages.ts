import type { AnswerSegment } from "./agent.js";

/** Preserve the first appearance of each native item, including interleaved deltas.
 * Tool events never reclassify text. Only the provider can mark commentary. */
export class AssistantMessages {
  private readonly items = new Map<string, AnswerSegment>();
  private readonly comments = new Set<string>();
  clear() { this.items.clear(); this.comments.clear(); }
  label(id: string, phase: unknown) {
    if (phase === "commentary") {
      this.comments.add(id);
      this.items.delete(id);
    } else if (phase === "final_answer") {
      this.comments.delete(id);
      this.items.set(id, { id, text: this.items.get(id)?.text ?? "", phase });
    }
  }
  set(id: string, text: string) {
    if (!this.comments.has(id)) this.items.set(id, { ...this.items.get(id), id, text });
  }
  append(id: string, text: string) {
    if (this.comments.has(id)) return false;
    this.set(id, (this.items.get(id)?.text ?? "") + text);
    return true;
  }
  get segments() { return [...this.items.values()].filter(item => item.text.trim()); }
  response(runId: string) {
    const segments = this.segments;
    return { type: "model.response" as const, runId, segments, text: segments.map(item => item.text).join("\n\n") };
  }
}
