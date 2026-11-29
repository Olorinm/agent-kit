import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createNativeRuntime } from "../dist/service/native-runtimes.js";
import { startOpenClawFixture } from "./fixtures/openclaw-gateway.mjs";

const command = (file) => ({ command: process.execPath, args: [resolve("test/fixtures/" + file + ".mjs")] });

async function setup(t, config) {
  const cwd = await mkdtemp(join(tmpdir(), "native-models-"));
  const runtime = createNativeRuntime({
    id: "test", cwd, nativeModels: true,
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

for (const kernel of ["opencode", "kimi", "dsh", "agy", "hermes"]) {
  test(kernel + " reads the negotiated ACP model selector before the first turn", async (t) => {
    const runtime = await setup(t, () => ({
      kernel, ...(kernel === "hermes" ? { transport: "acp" } : {}),
      options: command(kernel === "agy" ? "agy-acp-server" : "acp-server"),
    }));
    await check(runtime, kernel === "agy" ? ["gemini-4-neon", "gemini-3.8-flash"] : ["opaque-model"]);
  });
}

test("Codex follows native model cursors, keeps selectable model identifiers and discards hidden duplicates", async (t) => {
  const runtime = await setup(t, () => ({ kernel: "codex", options: command("codex-server") }));
  await runtime.validateSettings({ model: "native/second" });
  await check(runtime, ["fixture", "native/second"]);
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

test("Pi uses the authenticated registry and preserves provider identity", async (t) => {
  const models = ["one", "two", "unconfigured"].map(provider => ({ provider, id: "shared", name: "Shared" }));
  const registry = { refresh: async () => {}, getModels: () => models, getAvailable: async () => models.slice(0, 2) };
  const runtime = await setup(t, () => ({ kernel: "pi", options: { models: registry } }));
  await check(runtime, ["one/shared", "two/shared"]);
  assert.throws(() => runtime.validateSettings({ model: "unconfigured/shared" }), /setting_not_allowed/);
});

test("Hermes TUI preserves the provider and slashes in native model IDs", async (t) => {
  const runtime = await setup(t, cwd => ({ kernel: "hermes", options: { ...command("hermes-gateway"), env: { HERMES_HOME: cwd } } }));
  await check(runtime, ["custom:test/native/first", "custom:test/second"]);
});

test("OpenClaw uses the gateway model menu", async (t) => {
  const gateway = await startOpenClawFixture();
  try {
    const runtime = await setup(t, () => ({ kernel: "openclaw", options: gateway }));
    await check(runtime, ["custom/model"]);
    assert.equal(gateway.calls.filter(call => call.method === "models.list").length, 1);
  } finally { await gateway.close(); }
});
