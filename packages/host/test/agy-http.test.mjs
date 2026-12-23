import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AgyHttpBridge } from "../dist/acp/agy-http.js";
import { agyLaunch } from "../dist/acp/agy-launch.js";
import { productToolBridge } from "../dist/product-tool-bridge.js";
import { configSchema, createConfiguredRuntimes } from "../dist/service/config.js";

const spec = { name: "check", description: "check", inputSchema: { type: "object" } };
const bridge = execute => productToolBridge([{ ...spec, execute }],
  { sessionId: "test", runId: "run", signal: new AbortController().signal }, { push() {} });
const result = text => ({ success: true, contentItems: [{ type: "inputText", text }] });
const rpc = (route, method = "tools/call", params = { name: "check" }, extra = {}) =>
  fetch(route.url, { method: "POST", headers: { "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream", "X-Agent-Host-Route": route.headers[0].value, ...extra.headers },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(method.startsWith("notifications/") ? {} : { id: 1 }) }),
    signal: extra.signal });
const call = async (...args) => (await rpc(...args)).json();

test("HTTP authenticates socket, route and tag before dispatch and revokes the entire generation", async t => {
  const host = new AgyHttpBridge(123, async pid => pid === 123);
  t.after(() => host.close());
  let count = 0;
  const a = bridge(async () => { count++; await delay(40); return result("A"); });
  const b = bridge(async () => result("B"));
  const route = await host.prepare({ scope: "a", bridge: a });
  const other = await host.prepare({ scope: "b", bridge: b });
  const r = route.mcpServer;
  assert.deepEqual(r.headers.map(h => h.name), ["X-Agent-Host-Route"]);
  assert.equal((await rpc(r)).status, 409);
  assert.equal((await rpc(r, "notifications/roots/list_changed")).status, 202);
  assert.equal((await call(r, "initialize", { protocolVersion: "2025-03-26", capabilities: {},
    clientInfo: { name: "test", version: "1" } })).result.serverInfo.name, "agent-host");
  assert.deepEqual((await call(r, "tools/list", {})).result.tools, [spec]);
  await route.toolsListed;
  assert.deepEqual((await call(r, "ping", {})).result, {});
  for (const method of ["GET", "DELETE"]) {
    assert.equal((await fetch(r.url, { method, headers: { "X-Agent-Host-Route": r.headers[0].value } })).status, 405);
  }
  route.activate(a);
  other.activate(b);
  for (const headers of [{ "X-Agent-Host-Route": other.mcpServer.headers[0].value }, { Origin: "https://example.org" }]) {
    const response = await rpc(r, undefined, undefined, { headers });
    assert.equal(response.status, 403);
    assert.equal(await response.text(), "");
  }
  assert.equal(count, 0);
  const answers = await Promise.all([call(r), call(r), call(other.mcpServer)]);
  assert.deepEqual(answers.map(x => x.result.content[0].text), ["A", "A", "B"]);
  assert.equal(count, 1);
  assert.match((await call(r, "tools/call", { name: "check", arguments: { x: 1 } })).error.message, /tool_call_id_reused/);
  route.deactivate(a);
  assert.equal((await rpc(r)).status, 409);
  const next = await host.prepare({ scope: "a", bridge: b });
  assert.deepEqual(next.mcpServer, r);
  next.activate(b);
  assert.equal((await call(r)).result.content[0].text, "B");
  host.close();
  await assert.rejects(rpc(r));
  await assert.rejects(host.prepare({ scope: "a", bridge: b }), /closed/);
});

test("replaying both persisted identifiers from a different process is denied", async t => {
  const host = new AgyHttpBridge(process.ppid);
  t.after(() => host.close());
  const route = await host.prepare({ scope: "a", bridge: bridge(async () => result("A")) });
  assert.equal((await rpc(route.mcpServer, "tools/list", {})).status, 403);
});

for (const mode of ["disconnect", "cancel", "shutdown"]) {
  test("HTTP aborts on " + mode + " and waits for uncooperative execution to drain", { timeout: 10000 }, async t => {
    const host = new AgyHttpBridge(1, async () => true);
    t.after(() => host.close());
    const started = Promise.withResolvers(), stopped = Promise.withResolvers(), finish = Promise.withResolvers();
    const a = bridge(async (_, ctx) => {
      ctx.signal.addEventListener("abort", () => stopped.resolve());
      started.resolve();
      await finish.promise;
      return result("A");
    });
    const route = await host.prepare({ scope: "test", bridge: a });
    route.activate(a);
    const controller = new AbortController();
    const response = rpc(route.mcpServer, undefined, undefined, { signal: controller.signal }).catch(() => null);
    await started.promise;
    if (mode === "disconnect") controller.abort();
    if (mode === "shutdown") host.close();
    if (mode === "cancel") assert.equal((await rpc(route.mcpServer, "notifications/cancelled", { requestId: 1 })).status, 202);
    await stopped.promise;
    await response;
    route.deactivate(a);
    assert.throws(() => route.activate(a), /not_idle/);
    finish.resolve();
    await delay(5);
    if (mode !== "shutdown") route.activate(a);
  });
}

test("launch settings only change generated AGY arguments", () => {
  const args = ["acp", "--process-per-session", "--dangerously-skip-permissions=false"];
  const single = { processMode: "single", managedArgs: true };
  assert.deepEqual(agyLaunch(args, single).args, [args[0], args[2]]);
  assert.deepEqual(agyLaunch(args, single).identity, args);
  assert.deepEqual(agyLaunch(args, { ...single, managedArgs: false }).args, args);
  assert.deepEqual(agyLaunch(args, { ...single, processMode: "per-session" }).args, args);
  assert.throws(() => configSchema.parse({ runtimes: [{ kernel: "kimi", id: "kimi", cwd: ".", agyProcessMode: "single" }] }));
});

// Recorded from the unmodified 0.11.0-alpha.39 package. No new hash helper
// participates in the expected values.
test("legacy AGY configuration keys and bindings survive launch policy changes", { skip: process.platform === "win32" }, async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "agy-golden-"));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; fs.rmSync(dir, { recursive: true, force: true }); });
  const expected = {
    agy: ["1da3b66261da0d431dd07f4366a1b2b4239f1fe4eb072746464f8096906d3550",
      "beac925c66d297de36c4027f569c3c632525299d74159407314798388826ce7f"],
    ask: ["89dd498d88967dad3bcd7b66a2a4b7adcc4b5f00e89b9c7248432545d5ca64c8",
      "269fb05c20cac7ff55025109dd60e5ebe6494ab9b18c87856e98c7f6eeac2263"],
    auto: ["f18cf110a01a9e0405e79a20411edbc2012de744e55f238d0061acd9e2b01005",
      "269fb05c20cac7ff55025109dd60e5ebe6494ab9b18c87856e98c7f6eeac2263"],
    bypass: ["8eb4b028e8cc67c85f844ee7f81211cc573ee6378741ed468bf9cd2484375c73",
      "cf3206d6a37cd8b0136dd7b8edefc878ddf7b3e11df6f32f203adc7cbb983731"],
  };
  fs.writeFileSync(join(dir, 'agy'),`#!/usr/bin/env node
const rl=require('node:readline').createInterface({input:process.stdin})
rl.on('line',line=>{const {id,method}=JSON.parse(line);const result=method==='initialize'?{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}},agentInfo:{name:'Antigravity ACP Server'}}:method==='session/prompt'?{stopReason:'end_turn'}:{sessionId:'native-golden'}
if(method==='session/prompt')console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'native-golden',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}}))
console.log(JSON.stringify({jsonrpc:'2.0',id,result}))})`,{mode:0o700})

  process.env.PATH = dir + ":" + path;
  for (const agyProcessMode of ["per-session", "single"]) {
    const cfg = configSchema.parse({ stateDirectory: dir, runtimes: [{ kernel: "agy", id: "agy",
      command: "agy", cwd: "/tmp", permissionRuntimeIds: { ask: "ask", auto: "auto", bypass: "bypass" },
      agyProcessMode, agyToolTransport: "auto" }] });
    for (const rt of createConfiguredRuntimes(cfg, join(dir, "host.json"))) {
      try {
        assert.equal(rt.configurationKey, expected[rt.id][0]);
        let outcome;
        for await (const evt of rt.run({ runId: "run", sessionId: "demo", mode: "turn", input: "hello",
          instructions: "", tools: [], signal: AbortSignal.timeout(10000), onRequest: async () => {} })) {
          if (evt.type === "turn.finished") outcome = evt.outcome;
        }
        assert.equal(outcome.status, "completed", outcome.error);
        const root = join(dir, "runtimes", createHash("sha256").update(rt.id).digest("hex"), "bindings");
        const file = join(root, fs.readdirSync(root)[0]);
        const binding = JSON.parse(fs.readFileSync(file));
        assert.equal(binding.fingerprint, expected[rt.id][1]);
        assert.equal(binding.agyRuntimeId, rt.id);
        // Exercise the old on-disk representation on the next pass.
        delete binding.agyRuntimeId;
        fs.writeFileSync(file, JSON.stringify(binding));
      } finally { await rt.close(); }
    }
  }
});
