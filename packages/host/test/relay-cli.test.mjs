import assert from "node:assert/strict";
import { test } from "node:test";
test("native session ID is enough and conflicting identities fail closed", async () => {
  const { relayIdentity, supportsSessionRelay } = await import("@olorinm/agent-host/relay-session");
  for (const [kernel, name] of Object.entries({ codex: "CODEX_THREAD_ID", claude: "CLAUDE_CODE_SESSION_ID", agy: "ANTIGRAVITY_CONVERSATION_ID",
    dsh: "DSH_SESSION_ID", opencode: "OPENCODE_SESSION_ID", pi: "PI_SESSION_ID", kimi: "KIMI_CODE_SESSION_ID", hermes: "HERMES_SESSION_ID" })) {
    assert.equal(supportsSessionRelay(kernel), true);
    assert.deepEqual(relayIdentity({ [name]: "native-42" }), { kernel, threadId: "native-42" });
  }
  assert.equal(supportsSessionRelay("openclaw"), false);
  assert.equal(relayIdentity({}), undefined);
  assert.throws(() => relayIdentity({ DSH_SESSION_ID: "a", CLAUDE_CODE_SESSION_ID: "b" }), /ambiguous_shell_session/);
});


test("relay CLI forwards an arbitrary configured tool from the terminal", async t => {
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  let payload;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    payload = JSON.parse(body);
    response.end(JSON.stringify({ result: { success:true } }));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => server.close());
  const child = spawn(process.execPath,["dist/service/relay-cli.js","custom_action"],{env:{
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PI_SESSION_ID:"unit",
    AGENT_HOST_RELAY_URL:"http://127.0.0.1:"+server.address().port }});
  child.stdin.end('{"test":true}');
  assert.deepEqual(await once(child,"exit"),[0,null]);
  assert.deepEqual(payload,{tool:"custom_action",input:{test:true},kernel:"pi",threadId:"unit"});
});
