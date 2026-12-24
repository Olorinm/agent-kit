import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableStore } from "../src/communication/store.js";
import { AgentRuntime } from "../src/agents/runtime.js";
import type { ManagedAgent } from "../src/service/managed.js";
import { agentChannelConfigSchema, createChannelRuntime } from "../src/service/channels.js";
import type { HostPort } from "../src/execution/host.js";

/**
 * The Host scope fingerprint (`communication_host/scope`) of a fixed agent. A running deployment stores this value in
 * every agent's store and refuses to start when it differs (`host_binding_configuration_changed`), so the inputs
 * (agent id, instance id, runtime id, Host instructions, Host identity, the channel tool definition and its
 * instructions) must not change by accident. The expected value was computed on the release that still had Matrix
 * (0.8.0-alpha.2), with the agent's Matrix adapter off.
 */
const PINNED_SCOPE = "storage:2087ab3de8c842d82cba7658bf8a4a57396e75b70ee219b6d2c276fbef646a96";
const agent: ManagedAgent = { id: "11111111-1111-4111-8111-111111111111", owner: "@alice:example.test", name: "helper",
  address: "alice/helper@example.test", runtimeId: "@_ar_11111111111141118111111111111111:example.test",
  createdAt: "2026-01-01T00:00:00.000Z", status: "active" };
const host: HostPort = { identity: "fixture-host", connect: async () => {}, start: async () => { throw new Error("unused"); },
  get: async () => { throw new Error("unused"); }, cancel: async () => {}, calls: async () => [], resolve: async () => {} };
const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach((close) => close()));

describe("Host scope fingerprint", () => {
  it("is unchanged for a fixture agent", async () => {
    const directory = mkdtempSync(join(tmpdir(), "router-scope-")); cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new DurableStore(":memory:", agent.runtimeId); cleanup.push(() => store.close());
    const runtime = new AgentRuntime(agent.runtimeId, store);
    const config = agentChannelConfigSchema.parse({ agentId: agent.id, connections: [],
      host: { binding: "default", runtimeId: "codex", instanceName: "channel-host", instructions: "You are the fixture agent." } });
    await createChannelRuntime(agent, runtime, config, directory,
      () => ({ id: "22222222-2222-4222-8222-222222222222", validate: () => {} }), host);
    expect(store.get("communication_host", "scope")).toBe(PINNED_SCOPE);
  });
});
