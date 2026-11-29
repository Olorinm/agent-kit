import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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

test("Hermes TUI preserves the provider and slashes in native model IDs", async (t) => {
  const runtime = await setup(t, cwd => ({ kernel: "hermes", transport: "stdio", options: { ...command("hermes-gateway"), env: { HERMES_HOME: cwd } } }));
  await check(runtime, ["custom:test/native/first", "custom:test/second"]);
  // Hermes takes every word of its own ladder for a model that reasons, and sends the nearest level the provider has.
  await levels(runtime, "reasoningEffort", {
    "custom:test/native/first": ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
    "custom:test/second": [],
  });
});

test("the Hermes file profile preserves its transport and rejects settings its transport cannot apply", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "hermes-profile-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }));
  for (const [transport, unsupported, concurrency] of [["stdio", "config", 1], ["acp", "provider", 16]]) {
    const profile = { id: transport, kernel: "hermes", transport, cwd, env: { HERMES_HOME: cwd }, ...command(transport === "stdio" ? "hermes-gateway" : "acp-agent") };
    const open = profile => createConfiguredRuntimes(configSchema.parse({ runtimes: [profile] }), join(cwd, "host.json"))[0];
    const runtime = open(profile);
    try {
      assert.equal(runtime.maxConcurrentRuns, concurrency);
      assert.throws(() => runtime.validateSettings({ [unsupported]: "x" }), new RegExp("setting_not_supported_by_transport:" + unsupported));
      assert.throws(() => open({ ...profile, allowedSettings: { [unsupported]: { values: ["x"] } } }), new RegExp("setting_not_supported_by_transport:" + unsupported));
      if (transport === "stdio") await check(runtime, ["custom:test/native/first", "custom:test/second"]);
    } finally { await runtime.close(); }
  }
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
