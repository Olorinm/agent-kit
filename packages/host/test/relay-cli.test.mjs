import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
const run = promisify(execFile);
const cli = resolve("dist/service/relay-cli.js");

test("relay client forwards a command's arguments, falling back to the write tool only when the connector requires it", async (t) => {
  const seen = [];
  const server = createServer((request, response) => {
    let body = ""; request.on("data", (chunk) => body += chunk); request.on("end", () => {
      const input = JSON.parse(body); seen.push(input);
      const action = input.input;
      const result = action.action === "accounts" ? { status: "completed", accounts: [{ id: "google-gmail", kind: "google" }] }
        : action.name.endsWith("_read") ? { status: "failed", error: "gws_command_requires_write_tool" }
        : { status: "completed", result: { output: "sent" } };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ result: { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close());
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CODEX_THREAD_ID: "thread-1", CODEX_TOOL_CALL_ID: "exec-1", AGENT_HOST_RELAY_URL: `http://127.0.0.1:${server.address().port}` };
  const { stdout } = await run(process.execPath, [cli, "gws", "gmail", "+send", "--to", "a@example.test", "--subject", "Hi", "--body", "x y"], { env });
  assert.equal(stdout, "sent\n");
  assert.deepEqual(seen.map((call) => call.input.name ?? call.input.action), ["accounts", "google_gmail__gws_read", "google_gmail__gws_write"]);
  assert.deepEqual(seen[2].input.arguments.args, ["gmail", "+send", "--to", "a@example.test", "--subject", "Hi", "--body", "x y"]);
  assert.ok(seen.every((call) => call.threadId === "thread-1" && call.callId === "exec-1" && call.tool === "connected_apps"));
  // Outside an Agent shell command there is no identity to relay.
  const { CODEX_THREAD_ID: _t, CODEX_TOOL_CALL_ID: _c, ...outside } = env;
  await assert.rejects(run(process.execPath, [cli, "gws", "gmail", "+triage"], { env: outside }), (error) => error.code === 2 && /Agent's shell/.test(error.stderr));
});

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

test("multi-account mail uses scoped references, exact selectors and a single approval-bound send", async t => {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { input } = JSON.parse(body);
    if (input.name) calls.push(input);
    const result = input.action === "accounts" ? { accounts: [{ id: "mail-a", kind: "mail", email: "a@example.test" },
      { id: "mail-b", kind: "mail" }] } : { status: "completed", result: input.name.endsWith("download_attachment") ? { size:3, data:"YWJj" } : input.name.endsWith("read_message")
        ? { id: "123:7", replyTo: "other@example.test", messageId: "<id@example.test>", references: ["<root@example.test>"], subject: "question" } : { messages: [{ id: "123:7" }] } };
    res.end(JSON.stringify({ result: { success: true, contentItems: [{ text: JSON.stringify(result) }] } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const exec = (...args) => run(process.execPath, [cli, "mau-mail", ...args], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    CLAUDE_CODE_SESSION_ID: "s", AGENT_HOST_RELAY_URL: `http://127.0.0.1:${server.address().port}` } });
  await assert.rejects(exec("search"), /Select one/);
  await assert.rejects(exec("search", "--account", "mail-a"), /before/);
  await assert.rejects(exec("--account", "mail-a", "read", "mail-b:123:7"), /another account/);
  assert.equal(calls.length, 0);
  assert.match((await exec("--account", "a@example.test", "search", "--unread")).stdout, /mail-a:123:7/);
  await exec("reply", "mail-a:123:7", "--text", "answer");
  assert.deepEqual(calls.map(c => c.name), ["mail_a__search_inbox", "mail_a__read_message", "mail_a__send_message"]);
  assert.deepEqual(calls.at(-1).arguments, { to: "other@example.test", subject: "Re: question", text: "answer",
    inReplyTo: "<id@example.test>", references: ["<root@example.test>","<id@example.test>"] });
  await exec("--account","mail-a","folders");
  await exec("--account","mail-a","draft","--to","a@example.test,b@example.test","--cc","c@example.test","--text","body","--subject","Meeting");
  assert.deepEqual(calls.at(-1).arguments.to,["a@example.test","b@example.test"]);
  await exec("move","mail-b:123:7","--destination","Projects");
  await exec("unread","mail-a:123:7");
  await exec("archive","mail-b:123:7");
  const folder = mkdtempSync(resolve(tmpdir(),"relay-download-"));
  t.after(() => rmSync(folder,{recursive:true,force:true}));
  const output = resolve(folder,"saved.bin");
  await exec("download","mail-b:123:7","a".repeat(64),"--out",output);
  assert.equal(readFileSync(output,"utf8"),"abc");
  if (process.platform !== "win32") assert.equal(statSync(output).mode & 0o777,0o600);
  await assert.rejects(exec("download","mail-b:123:7","a".repeat(64),"--out",output),/Cannot create/);
  assert.deepEqual(calls.slice(3,8).map(c => c.name), ["mail_a__list_folders","mail_a__save_draft","mail_b__move_message","mail_a__set_flag","mail_b__archive_message"]);
});
