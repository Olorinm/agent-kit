import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { configSchema, createConfiguredRuntimes } from "../dist/service/index.js";

const profile = (kernel, options = {}) => ({ id: kernel, cwd: ".", kernel, permissionRuntimeIds: { bypass: kernel + "-full" }, ...options });
const profiles = (...runtimes) => configSchema.parse({ runtimes }).runtimes;

test("only supported permission variants are offered, with distinct runtime IDs", () => {
  const parsed = profiles(profile("claude", { native: { permissionMode: "plan", maxTurns: 4 } }),
    profile("agy"), profile("pi", { toolApproval: true }), profile("hermes"), profile("opencode"),
    profile("kimi"), profile("dsh"), profile("openclaw", { gatewayUrl: "ws://localhost" }));
  const variants = parsed.filter(p => p.id.endsWith("-full"));
  assert.deepEqual(variants.map(p => p.id), ["claude-full", "agy-full", "pi-full", "hermes-full", "kimi-full", "dsh-full"]);
  assert.deepEqual(variants[0].native, { permissionMode: "bypassPermissions", maxTurns: 4, allowDangerouslySkipPermissions: true });
  assert.deepEqual(variants[1].args, ["acp", "--process-per-session", "--dangerously-skip-permissions"]);
  assert.equal(variants[2].toolApproval, false);
  assert.equal(parsed[0].native.permissionMode, "plan");
  assert.equal(parsed[2].toolApproval, true);
  assert.throws(() => profiles(profile("codex", { permissionRuntimeIds: { bypass: "claude" } }), profile("claude")), /Duplicate runtime ID/);
  assert.throws(() => profiles(profile("codex"), profile("agy", { permissionRuntimeIds: { bypass: "codex-full" } })), /Duplicate runtime ID/);
});

test("Antigravity keeps explicit arguments and only reuses a shell launcher already invoking the native mode", () => {
  const flag = "--dangerously-skip-permissions";
  assert.deepEqual(profiles(profile("agy", { args: ["acp", flag] }))[1].args, ["acp", flag]);
  const args = ["-c", "exec agy acp --process-per-session " + flag];
  assert.deepEqual(profiles(profile("agy", { command: "sh", args }))[1].args, args);
  assert.equal(profiles(profile("agy", { command: "sh", args: ["-c", "echo " + flag + "; exec agy acp"] })).length, 1);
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
    assert.deepEqual(runtimes[1].permissionVariant, { baseId: base.id, mode: "bypass" });
    assert.equal(runtimes[0].permissionVariant, undefined);
    for (const runId of ["first", "second"]) {
      const request = { runId, sessionId: "sample", input: "hello", tools: [], instructions: "", mode: "turn",
        signal: AbortSignal.timeout(15000), onRequest: async () => ({}) };
      for await (const event of runtimes[1].run(request)) {
        if (event.type === "turn.finished") assert.equal(event.outcome.status, "completed");
      }
    }
    const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const threads = calls.filter(call => ["thread/start", "thread/resume"].includes(call.method));
    assert.deepEqual(threads.map(call => call.method), ["thread/start", "thread/resume"]);
    for (const { params } of threads) {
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
  const options = kernel => profiles(profile(kernel, { permissionRuntimeIds: { ask: "ask", auto: "auto", bypass: "bypass" } })).slice(1);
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
