import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createNativeRuntime, startAgentHostServer, diagnoseRuntime } from "../dist/service/index.js";
import { AgentHostClient } from "../dist/service/client.js";
import { command, outcome } from "./fixtures/native-turn.mjs";

test("HTTP exposes common interactions/settings/native sessions; rejected settings have no task side effects", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-host-http-common-"));
  const runtime = createNativeRuntime(
    {
      id: "codex",
      kernel: "codex",
      cwd,
      options: command("codex-server"),
      allowedSettings: { effort: { values: ["low", "high"] } },
    },
    cwd,
  );
  const server = await startAgentHostServer({
    stateDirectory: cwd,
    runtimes: [runtime],
    token: "fixture-token-at-least-16",
  });
  t.after(() => server.close());
  const client = new AgentHostClient({
    baseUrl: server.url,
    token: "fixture-token-at-least-16",
  });
  await assert.rejects(
    client.start({
      runtimeId: "codex",
      sessionId: "rejected",
      input: "hello",
      settings: { command: "evil" },
    }),
    /setting_not_allowed/,
  );
  assert.equal((await client.sessions()).length, 0);
  const task = await client.start({
    runtimeId: "codex",
    sessionId: "s",
    input: "approval",
    settings: { effort: "high" },
  });
  const result = await task.wait({
    pollMs: 5,
    onInteraction: async () => ({ choice: "decline" }),
  });
  assert.equal(result.status, "completed");
  assert.match(result.answer, /decline/);
  const sessions = client.nativeSessions("codex");
  assert.ok((await sessions.history("s")).items.length);
  await sessions.fork("s", "f");
  assert.ok((await client.sessions()).some((s) => s.id === "f"));
  await sessions.delete("f");
  await assert.rejects(
    client.start({
      runtimeId: "codex",
      sessionId: "f",
      input: "must not recreate",
    }),
    /native_session_deleted/,
  );
});

test("CLI init is exclusive, doctor is local by default, and run resumes using its printed session ID", async () => {
  const exec = promisify(execFile),
    cwd = await mkdtemp(join(tmpdir(), "agent-host-cli-common-")),
    cli = resolve("dist/service/cli.js"),
    config = join(cwd, "host.json");
  await exec(process.execPath, [
    cli,
    "init",
    "--config",
    config,
    "--cwd",
    cwd,
    "--command",
    process.execPath,
    "--args",
    JSON.stringify([resolve("test/fixtures/codex-server.mjs")]),
  ]);
  await assert.rejects(
    exec(process.execPath, [cli, "init", "--config", config]),
    /EEXIST/,
  );
  const doctor = JSON.parse(
    (await exec(process.execPath, [cli, "doctor", "--config", config])).stdout,
  );
  assert.equal(doctor[0].local.available, true);
  assert.equal(doctor[0].native, undefined);
  const run = await exec(process.execPath, [
    cli,
    "run",
    "--config",
    config,
    "--session",
    "personal",
    "--json",
    "hello",
  ]);
  assert.match(run.stderr, /Session: personal/);
  const events = run.stdout.trim().split("\n").map(JSON.parse);
  assert.equal(outcome(events).status, "completed");
  const resumed = await exec(process.execPath, [
    cli,
    "run",
    "--config",
    config,
    "--session",
    "personal",
    "--json",
    "hello",
  ]);
  assert.equal(
    resumed.stdout
      .trim()
      .split("\n")
      .map(JSON.parse)
      .find((e) => e.type === "session.bound").resumed,
    true,
  );
  let native = 0;
  const report = await diagnoseRuntime({
    id: "fake",
    kernel: "fake",
    cwd,
    configurationKey: "x",
    inspect: async () => ({ available: true }),
    discover: async () => {
      native++;
      return {};
    },
    close() {},
    run() {
      throw Error("must not run");
    },
  });
  assert.equal(native, 0);
  assert.equal(report.local.available, true);
});
