import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AcpAgentOptions } from "./session.js";

// Antigravity 1.5.28 returns end_turn for both success and executor errors.
// Local evidence belongs to the launched CLI's profile and native session.
function profile(options: AcpAgentOptions, id: string) {
  if (!/^[\w-]+$/.test(id)) return;
  const flags = new Map<string, string>();
  const args = options.args ?? [];
  for (let i = 0; i < args.length; i++) {
    const match = /^--?(gemini[-_]dir|app[-_]data[-_]dir)(?:=(.*))?$/.exec(args[i]!);
    if (match) flags.set(match[1]!.replaceAll("_", "-"), match[2] ?? args[++i] ?? "");
  }
  const home = options.env?.HOME ?? options.env?.USERPROFILE ?? homedir();
  const gemini = flags.get("gemini-dir") ?? join(home, ".gemini");
  const app = flags.get("app-data-dir") ?? "antigravity-cli";
  if (!isAbsolute(gemini) || !app || isAbsolute(app) || app.split(/[\\/]/).includes("..")) return;
  return join(gemini, app);
}

interface Step {
  step_index: number;
  source: string;
  type: string;
  status: string;
  content?: string;
}

// Only the tail of the compact transcript is needed. Never export its contents.
async function readTail(path: string): Promise<Step[]> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return [];
    const start = Math.max(0, stat.size - 128 * 1024);
    const data = Buffer.alloc(stat.size - start);
    const { bytesRead } = await file.read(data, 0, data.length, start);
    const lines = data.toString("utf8", 0, bytesRead).trimEnd().split("\n");
    if (start) lines.shift();
    const rows = lines.filter(Boolean).map(line => JSON.parse(line) as Step);
    return rows.every(row => Number.isSafeInteger(row?.step_index)) ? rows : [];
  } finally {
    await file.close();
  }
}

/** Capture the pre-command boundary. A stale checkpoint or a later turn cannot confirm this command. */
export async function watchAgyCompaction(options: AcpAgentOptions, id: string, command: string) {
  const root = profile(options, id);
  if (!root) return;
  const path = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  const tail = () => readTail(path).catch(() => []);
  const previous = (await tail()).at(-1)?.step_index;
  if (previous === undefined) return;
  return async (signal: AbortSignal) => {
    // The logger can finish flushing after the ACP response.
    for (const ms of [0, 25, 75, 150, 250]) {
      if (ms) await delay(ms, undefined, { signal });
      const rows = (await tail()).filter(row => row.step_index > previous);
      const [input, ...following] = rows;
      if (!input) continue;
      if (input.type !== "USER_INPUT" || input.source !== "USER_EXPLICIT" || input.status !== "DONE" ||
          typeof input.content !== "string" || !input.content.startsWith("<USER_REQUEST>\n" + command + "\n</USER_REQUEST>") ||
          following.some(row => row.type === "USER_INPUT")) return false;
      // On resume the CLI can insert a SYSTEM_MESSAGE before the checkpoint.
      for (const [i, step] of following.entries()) {
        if (step.source !== "SYSTEM" || step.step_index !== input.step_index + i + 1) return false;
        if (step.type === "CHECKPOINT" && step.status === "DONE") return true;
        if (step.type !== "SYSTEM_MESSAGE") break;
      }
    }
    return false;
  };
}

/** Only called for a terminal executor warning. A model can quote that exact warning.
 * Earlier model calls in a failed multi-step turn can also leave nonzero usage. */
export async function agyExecutorFailed(
  options: AcpAgentOptions, id: string, messageId: string, hasUsage: boolean,
) {
  const root = profile(options, id);
  const step = /^step-(\d+)$/.exec(messageId);
  if (root && step) {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(join(root, "conversations", id + ".db"), { readOnly: true });
      try {
        const row = db.prepare("SELECT step_type FROM steps WHERE idx = ?").get(Number(step[1]));
        // 17 = native error step, 15 = ordinary model response in the local CLI.
        if (row) return row.step_type === 17;
      } finally {
        db.close();
      }
    } catch {
      // A remote process may expose only the ACP response.
    }
  }
  return !hasUsage;
}
