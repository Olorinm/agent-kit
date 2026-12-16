import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { EnvironmentError } from "./errors.js";
import type { ExecOptions, OutputChunk } from "./types.js";

export function validateCommand(argv: string[], options: ExecOptions) {
  if (options.signal?.aborted) throw new EnvironmentError("execution_aborted", "Execution was cancelled before starting.");
  if (!Array.isArray(argv) || !argv.length || argv.some(x => typeof x !== "string" || x.includes("\0")))
    throw new EnvironmentError("invalid_argv", "A command is a nonempty array of strings.");
  const seconds = options.timeoutSeconds ?? 60;
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400) throw new EnvironmentError("invalid_exec_timeout", "Command timeout must be between 0 and 86400 seconds.");
  return seconds;
}

/** Drain both streams before reporting an exit. An abandoned iterator, abort or lost exit is never a success. */
export async function* commandOutput(child: ChildProcessByStdio<null, Readable, Readable>, options: ExecOptions,
  seconds: number, stop: () => void, uncertain: () => void): AsyncIterable<OutputChunk> {
  let observedExit = false, closed: { code: number | null } | undefined, cancelled = false, wake = () => {};
  const queue: OutputChunk[] = [];
  const decoders = {
    stdout: new TextDecoder("utf-8", { ignoreBOM: true }),
    stderr: new TextDecoder("utf-8", { ignoreBOM: true }),
  };
  for (const stream of ["stdout", "stderr"] as const) child[stream].on("data", (bytes: Buffer) => {
    queue.push({ stream, bytes: new Uint8Array(bytes), text: decoders[stream].decode(bytes, { stream: true }) }); wake();
  });
  child.once("error", () => { closed ??= { code: null }; wake(); });
  child.once("close", code => { closed ??= { code }; wake(); });
  const cancel = () => {
    if (cancelled || closed) return;
    cancelled = true;
    stop();
  };
  const timer = seconds ? setTimeout(cancel, seconds * 1000) : undefined;
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  try {
    for (;;) {
      while (queue.length) yield queue.shift()!;
      if (closed) break;
      await new Promise<void>(resolve => { wake = resolve; });
    }
    // A cancelled or timed out command, or a client that died, leaves no exit status to trust.
    if (cancelled || closed.code === null) throw new EnvironmentError("execution_uncertain", "No confirmed command completion; reconcile before retrying.", true);
    for (const stream of ["stdout", "stderr"] as const) {
      const text = decoders[stream].decode();
      if (text) yield { stream, text };
    }
    observedExit = true;
    options.onExit?.({ exitCode: closed.code });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    if (!observedExit) { uncertain(); cancel(); }
  }
}
