import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { configSchema, createConfiguredRuntimes } from "../dist/service/config.js";
import { createNativeRuntime } from "../dist/service/native-runtimes.js";
import { startOpenClawFixture } from "./fixtures/openclaw-gateway.mjs";

const command = (file) => ({ command: process.execPath, args: [resolve("test/fixtures/" + file + ".mjs")] });

async function setup(t, config) {
  const cwd = await mkdtemp(join(tmpdir(), "native-models-"));
  const runtime = createNativeRuntime({
    id: "test", cwd,
    allowedSettings: { model: { values: ["stale-from-config"] } },
    ...await config(cwd),
  }, cwd);
  t.after(async () => {
    await runtime.close();
    // Windows can retain the child process working directory briefly after close().
    await rm(cwd, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
  });
  return runtime;
}

async function check(runtime, ids) {
  const report = await runtime.discover();
  assert.deepEqual(report.modelCatalog, ids);
  assert.deepEqual(report.allowedSettings.model.values, ids);
  for (const model of ids) await runtime.validateSettings({ model });
  assert.throws(() => runtime.validateSettings({ model: "stale-from-config" }), /setting_not_allowed:model/);
}

/** The reasoning levels a harness states for its models, and what a selection of one is checked against. */
async function levels(runtime, setting, expected) {
  const report = await runtime.discover();
  assert.equal(report.effortSetting, setting);
  assert.deepEqual(Object.fromEntries(report.modelOptions.map(model => [model.id, model.efforts])), expected);
  for (const [model, efforts] of Object.entries(expected)) {
    for (const effort of efforts ?? ["a-level-the-harness-decides"]) await runtime.validateSettings({ model, [setting]: effort });
    if (efforts) await assert.rejects(async () => runtime.validateSettings({ model, [setting]: "not-offered" }), new RegExp("setting_not_allowed:" + setting));
  }
  return report;
}

for (const kernel of ["opencode", "kimi", "dsh", "agy", "hermes"]) {
  test(kernel + " reads the negotiated ACP model selector before the first turn", async (t) => {
    const runtime = await setup(t, () => ({
      kernel, ...(kernel === "hermes" ? { transport: "acp" } : {}),
      options: command(kernel === "agy" ? "agy-acp-server" : "acp-server"),
    }));
    await check(runtime, kernel === "agy" ? ["gemini-4-neon", "gemini-3.8-flash"] : ["opaque-model"]);
    // A harness that answers a selection without restating its options has stated no levels.
    await levels(runtime, kernel === "hermes" ? "reasoningEffort" : "effort", kernel === "agy"
      ? { "gemini-4-neon": ["low", "medium", "high", "xhigh"], "gemini-3.8-flash": ["low", "medium", "high"] }
      : { "opaque-model": undefined });
  });
}

test("Antigravity's levels follow the model, whatever the owner's list says, and a person's limit narrows both", async (t) => {
  const runtime = await setup(t, () => ({
    kernel: "agy", options: command("agy-acp-server"),
    allowedSettings: { effort: { values: ["low"] } },
  }));
  const report = await levels(runtime, "effort", { "gemini-4-neon": ["low", "medium", "high", "xhigh"], "gemini-3.8-flash": ["low", "medium", "high"] });
  assert.deepEqual(report.allowedSettings.effort.values, ["low", "medium", "high", "xhigh"]);
  await assert.rejects(async () => runtime.validateSettings({ model: "gemini-3.8-flash", effort: "xhigh" }), /setting_not_allowed:effort/);
  // Other settings stay with the owner's lists.
  assert.throws(() => runtime.validateSettings({ config: { mode: "auto" } }), /setting_not_allowed:config/);

  const limited = await setup(t, () => ({
    kernel: "agy", options: command("agy-acp-server"),
    limits: { model: ["gemini-4-neon", "not-offered-by-the-harness"], effort: ["high", "xhigh", "ultra"] },
  }));
  const view = await levels(limited, "effort", { "gemini-4-neon": ["high", "xhigh"] });
  assert.deepEqual(view.modelCatalog, ["gemini-4-neon"]);
  await assert.rejects(async () => limited.validateSettings({ model: "gemini-3.8-flash" }), /setting_not_allowed:model/);
  assert.throws(() => limited.validateSettings({ effort: "low" }), /setting_not_allowed:effort/);
});

test("Codex follows native model cursors, keeps selectable model identifiers and discards hidden duplicates", async (t) => {
  const runtime = await setup(t, () => ({ kernel: "codex", options: command("codex-server") }));
  await runtime.validateSettings({ model: "native/second" });
  await check(runtime, ["fixture", "native/second"]);
  const report = await levels(runtime, "effort", { fixture: undefined, "native/second": ["low", "high"] });
  assert.equal(report.modelOptions[1].defaultEffort, "high");
});

for (const failure of ["error", "pending"]) {
  test(`Codex model selection survives ${failure} account metadata`, async (t) => {
    const runtime = await setup(t, () => ({ kernel: "codex", options: {
      ...command("codex-server"), env: { FIXTURE_ACCOUNT_UNAVAILABLE: failure },
    } }));
    const view = await runtime.discover();
    assert.deepEqual(view.modelCatalog, ["fixture", "native/second"]);
    assert.equal(Object.hasOwn(view.native, "authenticated"), false);
    await runtime.validateSettings({ model: "native/second" });
  });
}

test("Claude refreshes its SDK menu and removes a model that disappeared", async (t) => {
  let ids = ["first", "second"];
  const runtime = await setup(t, () => ({ kernel: "claude", options: { query: () => ({
    initializationResult: async () => ({ models: ids.map(value => ({ value, displayName: value })) }),
    close() {},
  }) } }));
  await check(runtime, ids);
  ids = ["second"];
  await check(runtime, ids);
  assert.throws(() => runtime.validateSettings({ model: "first" }), /setting_not_allowed/);
});

test("Claude's levels are the SDK's for each model", async (t) => {
  const models = [
    { value: "deep", displayName: "Deep", supportsEffort: true, supportedEffortLevels: ["low", "high", "max"] },
    { value: "plain", displayName: "Plain", supportsEffort: false },
    { value: "silent", displayName: "Silent" },
  ];
  const runtime = await setup(t, () => ({ kernel: "claude", options: { query: () => ({
    initializationResult: async () => ({ models }), close() {},
  }) } }));
  const report = await levels(runtime, "effort", { deep: ["low", "high", "max"], plain: [], silent: undefined });
  assert.equal(report.modelOptions[0].displayName, "Deep");
});

test("Pi uses the authenticated registry and preserves provider identity", async (t) => {
  const models = ["one", "two", "unconfigured"].map(provider => ({ provider, id: "shared", name: "Shared" }));
  const registry = { refresh: async () => {}, getModels: () => models, getAvailable: async () => models.slice(0, 2) };
  const runtime = await setup(t, () => ({ kernel: "pi", options: { modelRuntime: registry } }));
  await check(runtime, ["one/shared", "two/shared"]);
  assert.throws(() => runtime.validateSettings({ model: "unconfigured/shared" }), /setting_not_allowed/);
});

test("Pi's levels are what its catalog maps for each model", async (t) => {
  const models = [
    { provider: "one", id: "thinker", name: "Thinker", reasoning: true, thinkingLevelMap: { minimal: null, xhigh: "xhigh" } },
    { provider: "one", id: "plain", name: "Plain", reasoning: false },
  ];
  const registry = { refresh: async () => {}, getModels: () => models, getAvailable: async () => models };
  const runtime = await setup(t, () => ({ kernel: "pi", options: { modelRuntime: registry } }));
  await levels(runtime, "thinkingLevel", { "one/thinker": ["off", "low", "medium", "high", "xhigh"], "one/plain": ["off"] });
});

test("Hermes rejects the removed TUI transport", () => {
  assert.throws(() => configSchema.parse({ runtimes: [{ id: "hermes", kernel: "hermes", cwd: ".", transport: "stdio" }] }));
});

test("OpenClaw uses the gateway model menu", async (t) => {
  const gateway = await startOpenClawFixture();
  try {
    const runtime = await setup(t, () => ({ kernel: "openclaw", options: gateway }));
    await check(runtime, ["custom/model"]);
    assert.equal(gateway.calls.filter(call => call.method === "models.list").length, 1);
    const report = await levels(runtime, "thinking", { "custom/model": ["off", "high"] });
    assert.equal(report.modelOptions[0].defaultEffort, "high");
  } finally { await gateway.close(); }
});

async function runWith(runtime, runId, settings) {
  const events = await Array.fromAsync(runtime.run({ sessionId: "same", runId, settings, input: "hello",
    instructions: "", mode: "turn", tools: [], signal: AbortSignal.timeout(15000), onRequest: async () => ({}) }));
  assert.equal(events.at(-1).outcome.status, "completed", JSON.stringify(events.at(-1)));
}
const callsIn = async (path) => (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));

test("Codex switches speed and effort on an existing thread using each turn's settings", async t => {
  let log;
  const runtime = await setup(t, cwd => ({
    kernel: "codex", allowedSettings: { serviceTier: { values: ["default", "priority"] } },
    options: { ...command("codex-server"), env: { CODEX_TEST_SPEED: "1", CODEX_TEST_LOG: log = join(cwd, "log") } },
  }));
  const report = await runtime.discover();
  assert.equal(report.model, "native/second");
  assert.equal(report.speedSetting, "serviceTier");
  assert.equal(JSON.stringify(report).includes("never forward"), false);
  assert.deepEqual(report.modelOptions[1].speeds, ["default", "priority"]);
  assert.equal(report.modelOptions[1].defaultSpeed, "priority");
  assert.throws(() => runtime.validateSettings({ serviceTier: "ultrafast" }), /setting_not_allowed/);
  for (const [id, serviceTier, effort] of [["a","default","low"], ["b","priority","high"], ["c","default","high"]])
    await runWith(runtime, id, { model: "native/second", serviceTier, effort });
  const calls = await callsIn(log);
  const turns = calls.filter(c => c.method === "turn/start").map(c => c.params);
  assert.deepEqual(turns.map(p => [p.serviceTier, p.effort]), [["default","low"], ["priority","high"], ["default","high"]]);
  assert.equal(new Set(turns.map(p => p.threadId)).size, 1);
  assert.equal(calls.filter(c => c.method === "thread/resume").length, 2);
});

test("Claude exposes only SDK-supported speeds and merges fastMode on resume", async t => {
  const { createClaudeQueryFixture } = await import("./fixtures/claude-query.mjs");
  const seen = [], query = createClaudeQueryFixture(seen);
  const runtime = await setup(t, () => ({
    kernel: "claude", allowedSettings: { fastMode: { values: [true, false] } },
    options: { native: { settings: { fastMode: false, alwaysThinkingEnabled: true } }, query: args => ({
      ...query(args), initializationResult: async () => ({ models: [
        { value: "default", supportsFastMode: true }, { value: "plain" }
      ] }),
    }) },
  }));
  const report = await runtime.discover();
  assert.equal(report.speedSetting, "fastMode");
  assert.deepEqual(report.modelOptions.map(row => row.speeds), [[false, true], []]);
  assert.throws(() => runtime.validateSettings({ model: "plain", fastMode: true }), /setting_not_allowed/);
  seen.length = 0;
  await runWith(runtime, "a", { fastMode: true });
  await runWith(runtime, "b", { fastMode: false });
  assert.equal(seen[1].resume, seen[0].sessionId);
  assert.deepEqual(seen.map(o => o.settings), [true, false].map(fastMode => ({ fastMode, alwaysThinkingEnabled: true })));
  assert.ok(seen.every(o => !("fastMode" in o)));
});

test("Hermes intersects per-model ACP service tiers with the owner's list", async t => {
  let log;
  const runtime = await setup(t, cwd => ({
    kernel: "hermes", allowedSettings: { fastMode: { values: ["normal", "fast", "auto"] } },
    options: { ...command("acp-server"), env: { ACP_TEST_SPEED: "1", ACP_TEST_LOG: log = join(cwd, "log") } },
  }));
  const report = await runtime.discover();
  assert.deepEqual(report.modelOptions[0].speeds, ["normal", "fast"]);
  assert.throws(() => runtime.validateSettings({ model: "opaque-model", fastMode: "auto" }), /setting_not_allowed/);
  await runWith(runtime, "a", { model: "opaque-model", fastMode: "fast" });
  assert.ok((await callsIn(log)).some(c => c.method === "session/set_config_option" && c.params.configId === "service_tier" && c.params.value === "fast"));
});

test("OpenClaw keeps the native boolean off and advertises the Gateway's extra tiers", async t => {
  const gateway = await startOpenClawFixture();
  t.after(() => gateway.close());
  const runtime = await setup(t, () => ({
    kernel: "openclaw", allowedSettings: { fastMode: { values: [true, false, "auto", "ultrafast"] } },
    options: { url: gateway.url, token: "fixture" },
  }));
  const report = await runtime.discover();
  assert.deepEqual(report.modelOptions[0].speeds, [false, true, "auto", "ultrafast"]);
  assert.equal(report.modelOptions[0].defaultSpeed, false);
});
