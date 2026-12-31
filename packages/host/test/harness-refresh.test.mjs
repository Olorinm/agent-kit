import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createNativeRuntime,
  startAgentHostServer,
  configSchema,
  createConfiguredRuntimes,
} from "../dist/service/index.js";
import { AgentHostClient } from "../dist/service/client.js";
import { projectProgress } from "../dist/index.js";
import { createAgent } from "../dist/adapters.js";
import { AcpHostToolBridgeServer } from "../dist/acp/index.js";
import { HermesGatewayAgent } from "../dist/hermes/index.js";
import { startOpenClawFixture } from "./fixtures/openclaw-gateway.mjs";

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "agent-host-refresh-"));
  t.after(() =>
    rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  );
  return root;
}

for (const kernel of ["opencode", "kimi", "agy", "hermes"])
  test(`ACP ${kernel} runtime fingerprints exclude live bridge state and retain owner configuration`, async (t) => {
    const cwd = await workspace(t);
    const provider = new AcpHostToolBridgeServer();
    t.after(() => provider.close());
    const config = {
      id: kernel,
      kernel,
      ...(kernel === "hermes" ? { transport: "acp" } : {}),
      cwd,
      model: "model-one",
      configurationRevision: "revision-one",
      options: {
        command: process.execPath,
        args: [resolve("test/fixtures/acp-server.mjs")],
        toolBridgeProvider: provider,
      },
    };
    const keyFor = async (value = config) => {
      const runtime = createNativeRuntime(value, cwd);
      try {
        return runtime.configurationKey;
      } finally {
        await runtime.close();
      }
    };
    const initialKey = await keyFor();
    await provider.prepare({
      scope: "fingerprint-test",
      bridge: {
        descriptors: [],
        async call() {
          throw new Error("unexpected_tool_call");
        },
      },
    });
    assert.equal(await keyFor(), initialKey);

    const cyclicProvider = {
      async prepare() {
        throw new Error("unexpected_bridge_prepare");
      },
      close() {},
    };
    cyclicProvider.self = cyclicProvider;
    assert.equal(
      await keyFor({
        ...config,
        options: { ...config.options, toolBridgeProvider: cyclicProvider },
      }),
      initialKey,
    );
    assert.equal(config.options.toolBridgeProvider, provider);
    for (const changed of [
      { ...config, model: "model-two" },
      { ...config, configurationRevision: "revision-two" },
      { ...config, options: { ...config.options, requestTimeoutMs: 45_000 } },
      {
        ...config,
        options: {
          ...config.options,
          clientInfo: { toolBridgeProvider: "ordinary-native-configuration" },
        },
      },
    ])
      assert.equal(await keyFor(changed), initialKey);
    assert.notEqual(await keyFor({ ...config, cwd: resolve(cwd, "other") }), initialKey);
  });

for (const [kernel, location] of [["kimi", "top"], ["opencode", "nested"]])
  test(`ACP ${kernel} only acknowledges injected steering on the original prompt`, async t => {
    const cwd = await workspace(t);
    const log = join(cwd, "wire.jsonl");
    const runtime = createNativeRuntime({
      id: kernel, kernel, cwd, options: {
        command: process.execPath, args: [resolve("test/fixtures/acp-control-server.mjs")],
        env: { ACP_CONTROL_LOG: log, ACP_STEERING: location },
      },
    }, cwd);
    const token = "acp-steering-test-token";
    const server = await startAgentHostServer({ stateDirectory: cwd, token, runtimes: [runtime] });
    // Close the Host before workspace cleanup. Windows locks the open database and child cwd.
    try {
      const client = new AgentHostClient({ baseUrl: server.url, token });
      assert.equal((await client.discover(kernel)).controls.steer, true);
      const task = await client.start({ runtimeId: kernel, sessionId: "bound", input: "hold" });
      const result = await task.wait({
        signal: AbortSignal.timeout(5000),
        async onEvent({ event }) {
          if (event.type !== "assistant.delta") return;
          await assert.rejects(client.steer(task.runId, "idle", "one"), /steer_not_applied/);
          await client.steer(task.runId, "extra", "two");
          await client.steer(task.runId, "extra", "two");
        },
      });
      assert.equal(result.status, "completed");
      const calls = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
      assert.equal(calls.filter(c => c.method === "session/prompt").length, 1);
      assert.deepEqual(calls.filter(c => c.method === "_session/steering").map(c => c.params),
        ["idle", "extra"].map(text => ({ sessionId: "native-control-session", prompt: [{ type: "text", text }] })));
    } finally {
      await server.close();
    }
  });

test("ACP discovery reports actual history/delete support and preserves the native identity", async (t) => {
  const cwd = await workspace(t);
  for (const [kernel, fixture, expected] of [
    ["opencode", "acp-v2-server", true],
    ["kimi", "acp-control-server", false],
  ]) {
    const runtime = createNativeRuntime(
      {
        id: kernel,
        kernel,
        cwd,
        options: {
          command: process.execPath,
          args: [resolve(`test/fixtures/${fixture}.mjs`)],
        },
      },
      cwd,
    );
    try {
      const discovered = await runtime.discover();
      assert.equal(
        discovered.capabilities.features["sessions.delete"].status,
        expected ? "supported" : "unsupported",
      );
      assert.equal(discovered.capabilities.features["controls.steer"].status, "unsupported");
      if (expected) {
        assert.equal(
          discovered.capabilities.features["sessions.history"].status,
          "supported",
        );
        assert.equal(
          discovered.native.initialization.agentInfo.version,
          "2.0.29",
        );
      }
    } finally {
      await runtime.close();
    }
  }
});

for (const kernel of ["opencode", "kimi", "hermes"])
  test(`ACP ${kernel} discovery respects the configured resume policy after restart`, async (t) => {
    const cwd = await workspace(t);
    for (const resumeSessions of [true, false]) {
      const config = {
        id: `${kernel}-${resumeSessions}`,
        kernel,
        ...(kernel === "hermes" ? { transport: "acp" } : {}),
        cwd,
        options: {
          command: process.execPath,
          args: [resolve("test/fixtures/acp-server.mjs")],
          env: { ACP_TEST_RESOURCE: "1" },
          resumeSessions,
        },
      };
      const request = {
        sessionId: "resume-policy",
        runId: "first",
        input: "hello",
        instructions: "",
        tools: [],
        signal: new AbortController().signal,
        mode: "turn",
        onRequest: async () => undefined,
      };
      let runtime = createNativeRuntime(config, cwd);
      try {
        const discovered = await runtime.discover();
        assert.equal(discovered.native.loadSession, true);
        if (kernel === "kimi") {
          const documents = discovered.capabilities.features["input.documents"];
          assert.equal(documents.status, "supported");
          assert.match(documents.details, /text resources/);
          assert.match(
            documents.details,
            /binary blobs.*rejects them explicitly/,
          );
        }
        const resume = discovered.capabilities.features["sessions.resume"];
        assert.equal(
          resume.status,
          resumeSessions ? "supported" : "unsupported",
        );
        if (!resumeSessions)
          assert.equal(resume.reason, "configuration_required");
        const first = await Array.fromAsync(runtime.run(request));
        assert.equal(first.at(-1).outcome.status, "completed");
        await runtime.close();
        runtime = createNativeRuntime(config, cwd);
        const reopened = await Array.fromAsync(
          runtime.run({ ...request, runId: "reopened" }),
        );
        if (resumeSessions) {
          assert.equal(reopened.at(-1).outcome.status, "completed");
          assert.equal(
            reopened.find((event) => event.type === "session.bound").resumed,
            true,
          );
        } else {
          assert.deepEqual(reopened.at(-1).outcome, {
            status: "failed",
            error: "native_resume_disabled",
          });
        }
      } finally {
        await runtime.close();
      }
    }
  });

test("ACP context occupancy and non-USD costs never become invented token usage or dollars", () => {
  for (const currency of ["USD", "EUR"]) {
    const update = {
      sessionUpdate: "usage_update",
      used: 1400,
      size: 200000,
      cost: { amount: 0.02, currency },
    };
    const native = {
      type: "native.notification",
      runId: "r",
      threadId: "s",
      turnId: "t",
      notification: { method: "session/update", params: { update } },
    };
    const [preserved, usage] = projectProgress(native);
    assert.equal(preserved, native);
    assert.equal(usage.native, update);
    assert.equal(usage.scope, "session");
    assert.equal(usage.inputTokens, undefined);
    assert.equal(usage.outputTokens, undefined);
    assert.equal(usage.costUsd, currency === "USD" ? 0.02 : undefined);
  }
});

test("OpenClaw discovery confirms advertised operations while retaining approval configuration requirements", async (t) => {
  const cwd = await workspace(t);
  const gateway = await startOpenClawFixture({
    features: {
      methods: ["chat.send", "sessions.fork", "exec.approval.resolve"],
      events: ["chat"],
    },
  });
  const runtime = createNativeRuntime(
    { id: "openclaw", kernel: "openclaw", cwd, options: gateway },
    cwd,
  );
  try {
    const { capabilities } = await runtime.discover();
    for (const name of ["controls.steer", "sessions.fork"]) {
      assert.equal(capabilities.features[name].status, "supported");
      assert.equal(capabilities.features[name].reason, undefined);
      assert.ok(capabilities.features[name].details);
    }
    assert.equal(
      capabilities.features["sessions.history"].status,
      "conditional",
    );
    assert.equal(
      capabilities.features["sessions.history"].reason,
      "native_negotiation_required",
    );
    assert.equal(
      capabilities.features["interactions.approval"].status,
      "conditional",
    );
    assert.equal(
      capabilities.features["interactions.approval"].reason,
      "configuration_required",
    );
  } finally {
    await runtime.close();
    await gateway.close();
  }
});

{
  const kernel = "openclaw";
  test(`HTTP ${kernel} fastMode preserves native values and enforces owner-selected choices`, async (t) => {
    const cwd = await workspace(t);
    const gateway =
      await startOpenClawFixture();
    const defaults = true;
    const selected = false;
    const runtime = createNativeRuntime(
      {
        id: kernel,
        kernel,
        cwd,
        fastMode: defaults,
        allowedSettings: { fastMode: { values: [selected, "ultrafast"] } },
        options: { url: gateway.url, token: "fixture" },
      },
      cwd,
    );
    const host = await startAgentHostServer({
      runtimes: [runtime],
      stateDirectory: join(cwd, "host"),
      token: "refresh-test-token",
      port: 0,
    });
    const client = new AgentHostClient({
      baseUrl: host.url,
      token: "refresh-test-token",
    });
    try {
      for (const settings of [
        undefined,
        { fastMode: selected },
        { fastMode: "ultrafast" },
      ]) {
        const run = await client.start({
          runtimeId: kernel,
          sessionId: "native-mode",
          input: "hello",
          settings,
        });
        const result = await run.wait({ pollMs: 10 });
        assert.equal(
          result.status,
          "completed",
          JSON.stringify(result.outcome),
        );
      }
      await assert.rejects(
        client.start({
          runtimeId: kernel,
          sessionId: "native-mode",
          input: "hello",
          settings: { fastMode: "not-authorized" },
        }),
        /setting_not_allowed/,
      );
      const actual = gateway.calls.filter(r => r.method === "sessions.patch" && r.params.fastMode !== undefined).map(r => r.params.fastMode);
      assert.deepEqual(actual, [defaults, selected, "ultrafast"]);
    } finally {
      await host.close();
      await gateway?.close();
    }
  });
}

test("Hermes selects its ACP gateway", async () => {
  const agent = createAgent({ kernel: "hermes" });
  assert.ok(agent instanceof HermesGatewayAgent);
  await agent.close();
});

for (const [kernel, fastMode] of [
  ["hermes", true],
  ["openclaw", "cold"],
])
  test(`${kernel} profile rejects invalid fastMode without unrelated validation failures`, () => {
    const profile = {
      id: kernel,
      kernel,
      cwd: process.cwd(),
      ...(kernel === "hermes"
        ? { command: "hermes", transport: "acp" }
        : { gatewayUrl: "ws://localhost:9999" }),
    };
    assert.equal(configSchema.safeParse({ runtimes: [profile] }).success, true);
    const invalid = configSchema.safeParse({
      runtimes: [{ ...profile, fastMode }],
    });
    assert.equal(invalid.success, false);
    assert.deepEqual(
      invalid.error.issues.map((issue) => issue.path),
      [["runtimes", 0, "fastMode"]],
    );
  });

for (const kernel of ["kimi", "hermes"]) {
  test(kernel + " keeps retry notices out of the answer and preserves ACP usage semantics", async t => {
    const cwd = await workspace(t);
    const agent = createAgent({ kernel, options: {
      cwd, command: process.execPath, args: [resolve("test/fixtures/acp-server.mjs")],
      env: kernel === "hermes" ? { ACP_TEST_HERMES: "1" } : {},
    } });
    try {
      const events = await Array.fromAsync(agent.run({ sessionId: "test", cwd, instructions: "", input: "retry-probe" }));
      assert.equal(events.at(-1).outcome.status, "completed");
      assert.equal(events.find(e => e.type === "model.response").text, "Success");
      assert.ok(events.some(e => e.notification?.params?.update?.sessionUpdate === "notice"));
      const usage = events.find(e => e.type === "usage");
      assert.equal(usage.scope, kernel === "hermes" ? "session" : "turn");
      assert.equal(usage.cachedInputTokens, 4);
      assert.equal(usage.reasoningTokens, 0);
    } finally {
      await agent.close();
    }
  });
}

test("Antigravity advertises audio and fork only on the new handshake", async t => {
  for (const enabled of [true, false]) {
    const cwd = await workspace(t);
    const runtime = createNativeRuntime({ kernel: "agy", id: "agy", cwd,
      options: { command: process.execPath, args: [resolve("test/fixtures/agy-acp-server.mjs")],
        env: enabled ? { AGY_FORK: "1" } : {} },
    }, cwd);
    try {
      const { capabilities } = await runtime.discover();
      for (const key of ["sessions.fork", "input.audio"])
        assert.equal(capabilities.features[key].status, enabled ? "supported" : "unsupported");
      const events = await Array.fromAsync(runtime.run({
        sessionId: "test", runId: "first", input: "hello", instructions: "", tools: [],
        signal: AbortSignal.timeout(10000), mode: "turn",
      }));
      assert.equal(events.at(-1).outcome.status, "completed");
      if (enabled) assert.match((await runtime.sessions.fork("test", "copy")).nativeSessionId, /^fork-/);
      else await assert.rejects(runtime.sessions.fork("test", "copy"), /native_session_fork_unsupported/);
    } finally {
      await runtime.close();
    }
  }
});
