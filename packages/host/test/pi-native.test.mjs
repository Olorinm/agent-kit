import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeRuntime } from "../dist/service/index.js";
import { modelRuntime, fixture, model } from "./fixtures/pi-stream.mjs";
import { base, outcome } from "./fixtures/native-turn.mjs";

test("Pi HTTP native no-op compaction completes with an explicit unchanged receipt", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-host-pi-compact-"));
  const runtime = createNativeRuntime(
    { id: "pi", kernel: "pi", cwd, options: { model, modelRuntime, streamFn: fixture([]) } },
    cwd,
  );
  t.after(() => runtime.close());
  const turn = {
    ...base,
    cwd,
    runId: "pi-compact",
    mode: "turn",
    tools: [],
    signal: new AbortController().signal,
    onRequest: async () => undefined,
  };
  await Array.fromAsync(runtime.run(turn));
  const events = await Array.fromAsync(
    runtime.run({ ...turn, input: "", mode: "compact" }),
  );
  assert.equal(outcome(events).status, "completed");
  assert.deepEqual(events.find((e) => e.type === "control.result").result, {
    ok: true,
    compacted: false,
  });
});

test("Pi SDK extension policy and caller thinking selection reach the native session", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-host-pi-settings-"));
  let models = 0,
    policies = 0,
    before = 0,
    events = 0,
    calls = 0;
  const runtime = createNativeRuntime(
    {
      id: "pi",
      kernel: "pi",
      cwd,
      options: { model, modelRuntime, streamFn: fixture([]) },
      allowedSettings: { thinkingLevel: { values: ["off"] } },
      runOptions: {
        extensions: [pi => {
          pi.on("tool_call", () => {
            policies++;
            return { block: true, reason: "owner policy" };
          });
          pi.on("before_agent_start", () => { models++; });
        }],
        onNativeEvent: () => {
          events++;
        },
        beforeTurn: async () => {
          before++;
        },
      },
    },
    cwd,
  );
  t.after(() => runtime.close());
  const output = await Array.fromAsync(
    runtime.run({
      ...base,
      input: "call edit",
      runId: "hooks",
      mode: "turn",
      signal: new AbortController().signal,
      settings: { thinkingLevel: "off" },
      onRequest: async () => undefined,
      tools: [
        {
          name: "edit",
          description: "Edit",
          inputSchema: { type: "object" },
          execute: async () => {
            calls++;
            return { success: true, contentItems: [] };
          },
        },
      ],
    }),
  );
  assert.equal(outcome(output).status, "completed");
  assert.equal(calls, 0);
  assert.ok(models && policies && before && events);
});
