import { resolve } from "node:path";

export const context = {
  sessionId: "s",
  runId: "r",
  threadId: "t",
  turnId: "u",
  signal: new AbortController().signal,
};
export const command = (k) => ({
  command: process.execPath,
  args: [resolve(`test/fixtures/${k}.mjs`)],
});
export const base = {
  sessionId: "s",
  cwd: process.cwd(),
  instructions: "Stable",
  input: "hello",
};
export const outcome = (events) => events.at(-1).outcome;
