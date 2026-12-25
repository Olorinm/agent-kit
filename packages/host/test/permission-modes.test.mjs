import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { configSchema, createConfiguredRuntimes } from "../dist/service/index.js";

import { permissionOptions, supportedPermissionModes } from "../dist/service/permission-profiles.js";
const profile = (kernel, options = {}) => ({ id: kernel, cwd: ".", kernel, permissionModes: ["ask", "bypass"], ...options });

test("native launch flags stay restricted to supported modes", () => {
  const flag = "--dangerously-skip-permissions";
  const args = ["-c", "exec agy acp --process-per-session " + flag];
  assert.deepEqual(supportedPermissionModes(profile("agy", { command: "sh", args })), ["bypass"]);
  assert.deepEqual(supportedPermissionModes(profile("agy", { command: "sh", args: ["-c", "echo " + flag + "; exec agy acp"] })), []);
});

test("Codex applies native bypass on start and resume without inheriting per-turn permission overrides", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "host-codex-permissions-"));
  const log = join(cwd, "native.jsonl");
  const base = profile("codex", { cwd, command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/codex-server.mjs", import.meta.url))], env: { CODEX_TEST_LOG: log },
    thread: { approvalPolicy: "on-request", permissions: ":read-only", serviceTier: "fast" },
    turn: { sandboxPolicy: { type: "readOnly" }, approvalPolicy: "on-request", effort: "low" } });
  const config = configSchema.parse({ runtimes: [base] });
  assert.deepEqual(config.runtimes[0].thread, base.thread);
  assert.deepEqual(config.runtimes[0].turn, base.turn);
  const runtimes = createConfiguredRuntimes(config, join(cwd, "host.json"));
  try {
    assert.equal(runtimes.length, 1);
    assert.deepEqual(runtimes[0].permissionModes, ["ask", "bypass"]);
    assert.throws(() => runtimes[0].validateSettings({ permissionMode: "auto" }), /permission_mode_unavailable/);
    for (const runId of ["first", "second"]) {
      const request = { runId, sessionId: "sample", input: "hello", tools: [], instructions: "", mode: "turn",
        signal: AbortSignal.timeout(15000), onRequest: async () => ({}) };
      for await (const event of runtimes[0].run({ ...request, settings: { permissionMode: runId === "first" ? "ask" : "bypass" } })) {
        if (event.type === "turn.finished") assert.equal(event.outcome.status, "completed");
      }
    }
    const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const threads = calls.filter(call => ["thread/start", "thread/resume"].includes(call.method));
    assert.deepEqual(threads.map(call => call.method), ["thread/start", "thread/resume"]);
    assert.equal(threads[0].params.approvalPolicy, "on-request");
    for (const { params } of threads.slice(1)) {
      assert.equal(params.approvalPolicy, "never");
      assert.equal(params.sandbox, "danger-full-access");
      assert.equal(params.permissions, undefined);
      assert.equal(params.serviceTier, "fast");
    }
    const turns = calls.filter(call => call.method === "turn/start");
    assert.equal(turns.length, 2);
    for (const { params } of turns) {
      assert.equal(params.effort, "low");
      assert.equal(params.approvalPolicy, undefined);
      assert.equal(params.sandboxPolicy, undefined);
    }
  } finally {
    await Promise.all(runtimes.map(runtime => runtime.close()));
    await rm(cwd, { recursive: true, force: true });
  }
});


test("selects each explicit native approval mode and keeps the base profile intact", () => {
  const options = kernel => supportedPermissionModes(profile(kernel)).map(mode => permissionOptions(profile(kernel), mode));
  const codex = options("codex");
  assert.deepEqual(codex.map(p => [p.thread.approvalPolicy, p.thread.sandbox, p.thread.approvalsReviewer]), [
    ["on-request", "workspace-write", "user"], ["on-request", "workspace-write", "auto_review"], ["never", "danger-full-access", undefined],
  ]);
  assert.deepEqual(options("claude").map(p => p.native.permissionMode), ["default", "auto", "bypassPermissions"]);
  assert.deepEqual(options("kimi").map(p => p.config.mode), ["default", "auto", "yolo"]);
  assert.deepEqual(options("agy").map(p => p.config.mode), ["default", "auto", undefined]);
  assert.deepEqual(options("dsh").map(p => p.env.DSH_PERMISSION_MODE), ["workspace-write", "danger-full-access"]);
  assert.deepEqual(options("hermes").map(p => p.env.HERMES_YOLO_MODE), ["1"]);
  assert.deepEqual(options("pi").map(p => p.toolApproval), [true, false]);
  assert.deepEqual(options("opencode"), []);
});

test("kernel profiles preserve fork constraints and native settings", async () => {
  const { kernelProfile } = await import("../dist/service/permission-profiles.js");
  for (const kernel of ["hermes", "kimi"]) assert.equal(kernelProfile(kernel).independentFork, false);
  assert.equal(kernelProfile("codex").backgroundEvents, true);
  assert.deepEqual(kernelProfile("claude").speedSettings.fastMode.values, [false, true]);
  assert.equal(kernelProfile("other").speedSettings, undefined);
});

test("Codex resumes across wording and permission changes but rejects a structural tool change before dispatch", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "host-tool-change-"));
  let runtime;
  t.after(async () => {
    // On Windows a child process can keep its working directory locked until exit.
    await runtime?.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  const log = join(cwd, "native.jsonl");
  const base = profile("codex", { cwd, command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/codex-server.mjs", import.meta.url))], env: { CODEX_TEST_LOG: log } });
  [runtime] = createConfiguredRuntimes(configSchema.parse({ runtimes: [base] }), join(cwd, "host.json"));
  const tool = { name: "recent", description: "test", inputSchema: { type: "object", properties: {} } };
  const changed = { ...tool, inputSchema: { type: "object", properties: { query: { type: "string" } } } };
  const turns = [[tool], [{ ...tool, description: "new wording" }], [tool], [changed], [], [changed]];
  for (const [i, tools] of turns.entries()) {
    const events = await Array.fromAsync(runtime.run({ runId: "run" + i, sessionId: i === 5 ? "fresh" : "tools", input: "hello", tools,
      settings: { permissionMode: i === 1 ? "bypass" : "ask" }, instructions: "", mode: "turn",
      signal: AbortSignal.timeout(15000), onRequest: async () => ({}) }));
    const outcome = events.at(-1).outcome;
    if (i === 3 || i === 4) {
      assert.equal(outcome.error, "session_storage_changed");
      assert.ok(!outcome.outcomeUnknown);
    } else assert.equal(outcome.status, "completed", outcome.error);
  }
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(calls.filter(c => c.method === "initialize").length, 1);
  const threads = calls.filter(c => ["thread/start", "thread/resume"].includes(c.method));
  assert.deepEqual(threads.map(c => c.params.approvalPolicy), ["on-request", "never", "on-request", "on-request"]);
  assert.deepEqual(threads.map(c => c.method), ["thread/start", "thread/resume", "thread/resume", "thread/start"]);
});

for (const close of [true, false]) test(`AGY shares launch modes and unloads before switching (session/close: ${close})`, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "host-agy-modes-"));
  let runtime;
  t.after(async () => {
    // On Windows a child process can keep its working directory locked until exit.
    await runtime?.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  const log = join(cwd, "native.jsonl");
  const base = profile("agy", { cwd, command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/agy-acp-server.mjs", import.meta.url))], env: { ACP_TEST_LOG: log, ...(close ? {} : { AGY_NO_CLOSE: "1" }) } });
  [runtime] = createConfiguredRuntimes(configSchema.parse({ runtimes: [base] }), join(cwd, "host.json"));
  let n = 0;
  const turn = async (sessionId, permissionMode) => {
    const events = await Array.fromAsync(runtime.run({ runId: "run" + n++, sessionId, input: "hello", tools: [], settings: { permissionMode },
      instructions: "", mode: "turn", signal: AbortSignal.timeout(15000), onRequest: async () => ({}) }));
    assert.equal(events.at(-1).outcome.status, "completed", events.at(-1).outcome.error);
  };
  await Promise.all(["one", "two", "three"].map(id => turn(id)));
  await Promise.all(["four", "five", "six"].map(id => turn(id, "ask")));
  await turn("one", "bypass");
  await turn("one");
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(calls.filter(c => c.method === "initialize").length, close ? 3 : 4);
  assert.deepEqual(calls.filter(c => ["session/close", "session/resume"].includes(c.method)).map(c => c.method),
    close ? ["session/close", "session/resume", "session/close", "session/resume"] : ["session/resume", "session/resume"]);
});

test("only storage-bearing options change session identity", async () => {
  const { storageIdentity } = await import("../dist/storage.js");
  const id = env => storageIdentity(".", { env });
  assert.equal(id({ PATH: "/bin", HTTPS_PROXY: "a", API_KEY: "first" }), id({ PATH: "/other", API_KEY: "second" }));
  for (const key of ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME"]) assert.notEqual(id({ [key]: "a" }), id({ [key]: "b" }));
});
