import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiAgent } from "../dist/pi/index.js";
import { SessionManager as PiSessions } from "@earendil-works/pi-coding-agent";
import { model, modelRuntime, fixture } from "./fixtures/pi-stream.mjs";

async function environment(t) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-sdk-host-"));
  const seen = [], options = { cwd, sessionRoot: join(cwd, "sessions"), agentDir: join(cwd, "config"),
    model, modelRuntime, streamFn: fixture(seen, "product_edit") };
  const agents = [];
  const start = () => { const agent = new PiAgent(options); agents.push(agent); return agent; };
  t.after(async () => {
    await Promise.all(agents.map(agent => agent.close()));
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, options, seen, start };
}

test("Host resumes and forks native Pi session files with the same IDs Pi lists", async t => {
  const { cwd, options, seen, start } = await environment(t);
  let executed = 0;
  const tools = [{ name: "product_edit", description: "Edit", inputSchema: { type: "object", properties: {text: {type: "string"}} },
    execute: async () => { executed++; return { success: true, contentItems: [{ type: "inputText", text: "edit receipt" }] }; } }];
  const run = (agent, extra = {}) => Array.fromAsync(agent.run({
    cwd, sessionId: "document", input: "call edit", instructions: "Initial duty", tools, ...extra,
  }));
  const first = start();
  const events = await run(first);
  assert.deepEqual(events.at(-1).outcome, { status: "completed" });
  assert.equal(executed, 1);
  assert.match(events.find(e => e.type === "model.response").text, /edit receipt/);
  const id = events.find(e => e.type === "session.bound").threadId;
  const file = PiSessions.findById(cwd, id, options.sessionRoot);
  assert.equal(PiSessions.open(file).getSessionId(), id);
  await first.close();
  const second = start();
  const resumed = await run(second, { input: "next", instructions: "Changed duty", turnInstructions: "Resume history", context: "Current state" });
  assert.deepEqual(resumed.at(-1).outcome, { status: "completed" });
  assert.equal(resumed.find(e => e.type === "session.bound").threadId, id);
  const system = JSON.stringify(seen.at(-1).messages.filter(m => m.role === "system"));
  assert.match(system, /Changed duty/); assert.match(system, /Resume history/); assert.doesNotMatch(system, /Current state/);
  assert.match(JSON.stringify(seen.at(-1).messages.filter(m => m.role === "user")), /Current state/);
  assert.ok((await second.sessions.history("document")).items.length);
  await second.sessions.rename("document", "My title");
  assert.equal(PiSessions.open(file).getSessionName(), "My title");
  assert.equal((await second.sessions.read("document")).id, id);
  assert.equal((await second.sessions.read("document")).name, "My title");
  const entryId = (await second.sessions.history("document")).items.at(-1).id;
  const cut = await second.sessions.fork("document", "branch-at-entry", { entryId });
  assert.ok(PiSessions.findById(cwd, cut.nativeSessionId, options.sessionRoot));
  const fork = await second.sessions.fork("document", "branch");
  assert.notEqual(fork.nativeSessionId, id);
  assert.equal(PiSessions.open(PiSessions.findById(cwd, fork.nativeSessionId, options.sessionRoot)).getSessionId(), fork.nativeSessionId);
});

test("Pi loads coding tools and skills through the SDK and gives its shell the bound session ID", async t => {
  const { cwd, options } = await environment(t);
  const skill = join(options.agentDir, "skills", "native-test");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "---\nname: native-test\ndescription: Fixture skill\n---\nPrivate instructions\n");
  const observed = [], agent = new PiAgent({ ...options, streamFn: fixture(observed, "bash", { command: "echo \"$PI_SESSION_ID\"" }) });
  t.after(() => agent.close());
  const events = await Array.fromAsync(agent.run({ cwd, sessionId: "shell", input: "call edit", instructions: "" }));
  assert.deepEqual(events.at(-1).outcome, { status: "completed" });
  const id = events.find(e => e.type === "session.bound").threadId;
  assert.ok(events.find(e => e.type === "model.response").text.includes(id));
  const system = JSON.stringify(observed[0].messages.filter(m => m.role === "system"));
  assert.match(system, /native-test/); assert.doesNotMatch(system, /Private instructions/);
  for (const name of ["read", "bash", "edit", "write"]) assert.ok(observed[0].messages.some(m => m.toolsAdded?.some(t => t.name === name)), name);
});

test("Pi extension dialogs use the product's question handler independently of tool approval", async t => {
  const { cwd, start } = await environment(t);
  let values;
  const questions = [];
  const events = await Array.fromAsync(start().run({ sessionId: "dialogs", cwd, input: "hello", instructions: "",
    toolApproval: false,
    extensions: [pi => pi.on("session_start", async (_event, ctx) => {
      values = [await ctx.ui.select("Pick one", ["First", "Second"]), await ctx.ui.confirm("Continue?", "Check the file")];
    })],
    onInteraction: async interaction => {
      questions.push(interaction);
      return { answers: { value: questions.length === 1 ? "Second" : "Yes" } };
    },
  }));
  assert.deepEqual(values, ["Second", true]);
  assert.deepEqual(questions.map(question => question.kind), ["questions", "questions"]);
  assert.equal(questions[0].questions[0].options[1].label, "Second");
  assert.equal(events.at(-1).outcome.status, "completed");
});
