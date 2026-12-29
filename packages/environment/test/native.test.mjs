import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isZombieStat, startTicks } from "../dist/native.js";
import { createNativeProvider, loadConfiguration } from "../dist/index.js";

// The workload: answers on the port it was given with its directory and one variable, and ends when asked to.
const workload = `
const http = require("node:http");
http.createServer((request, response) => {
  response.end(JSON.stringify({ cwd: process.cwd(), greeting: process.env.GREETING, pid: process.pid }));
  if (request.url === "/end") setImmediate(() => { console.error("earlier line"); console.error("configuration_invalid"); process.exit(3); });
}).listen(Number(process.argv[2]), "127.0.0.1");
`;
async function fixture(t, options = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "native-provider-")));
  const script = join(base, "workload.cjs"), root = join(base, "environments");
  await writeFile(script, workload);
  const make = () => createNativeProvider({ id: "native", root, command: [process.execPath, script, "{port}"], stopTimeoutMs: 2000, ...options });
  const provider = make(), made = [];
  t.after(async () => {
    for (const [owner, id] of made) await owner.destroy(id).catch(() => {});
    await rm(base, { recursive: true, force: true });
  });
  const create = async (spec = {}, owner = provider) => {
    const ref = await owner.create({ template: "native", ...spec });
    made.push([owner, ref.id]);
    return ref.id;
  };
  return { base, root, provider, make, create, made };
}
const answer = async (provider, id, path = "/") => {
  const { url } = await provider.httpEndpoint(id, 37420);
  for (let attempt = 0; ; attempt++) {
    try { return await (await fetch(url + path)).json(); }
    catch (error) { if (attempt === 40) throw error; await sleep(50); }
  }
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const linkedProvider = root => createNativeProvider({ id: "linked", root, command: [process.execPath, "-e", "setInterval(() => {}, 1000)"], stopTimeoutMs: 2000 });
const gone = async pid => { for (let i = 0; i < 100 && alive(pid); i++) await sleep(50); return !alive(pid); };
async function output(stream) {
  let stdout = "", stderr = "";
  for await (const chunk of stream) if (chunk.stream === "stdout") stdout += chunk.text; else stderr += chunk.text;
  return { stdout, stderr };
}
const code = async promise => { try { await promise; } catch (error) { return error.code; } return undefined; };

test("an environment is a directory and one workload, started, paused and resumed with it", async t => {
  const { provider, create } = await fixture(t);
  const id = await create({ env: { GREETING: "hello" }, metadata: { owner: "one" } });
  const info = await provider.info(id);
  assert.deepEqual({ ...info, directory: undefined }, { provider: "native", id, state: "running", template: "native", metadata: { owner: "one" }, directory: undefined });
  const first = await answer(provider, id);
  assert.deepEqual({ cwd: first.cwd, greeting: first.greeting }, { cwd: info.directory, greeting: "hello" });
  assert.equal(await code(provider.httpEndpoint(id, 8080)), "port_not_published");
  assert.deepEqual((await provider.list({ owner: "one" })).map(found => found.id), [id]);
  assert.deepEqual(await provider.list({ owner: "two" }), []);

  await provider.pause(id);
  assert.equal((await provider.info(id)).state, "paused");
  assert.equal(await code(provider.readFile(id, join(info.directory, "x"))), "environment_not_running");
  assert.equal(await code(provider.writeFile(id, join(info.directory, "x"), "x")), "environment_not_running");
  assert.equal(await gone(first.pid), true);
  assert.equal(await code(provider.httpEndpoint(id, 37420)), "environment_not_running");
  assert.equal(await code(output(provider.exec(id, ["node", "-e", "0"]))), "environment_not_running");

  assert.equal((await provider.resume(id)).state, "running");
  const second = await answer(provider, id);
  assert.notEqual(second.pid, first.pid);
  assert.equal(second.cwd, info.directory);

  await provider.destroy(id);
  assert.equal((await provider.info(id)).state, "missing");
  assert.equal(await gone(second.pid), true);
  assert.equal(existsSync(info.directory), false);
  await provider.destroy(id);
});

test("a workload that ends by itself is not called running, and a resume starts it again", async t => {
  const { provider, create } = await fixture(t);
  const id = await create();
  const { pid } = await answer(provider, id, "/end");
  assert.equal(await gone(pid), true);
  for (let i = 0; i < 100 && (await provider.info(id)).state === "running"; i++) await sleep(20);
  assert.equal((await provider.info(id)).state, "unknown");
  await assert.rejects(provider.httpEndpoint(id, 37420), { code: "workload_ended", message: "The workload ended by itself: configuration_invalid" });
  assert.equal((await provider.resume(id)).state, "running");
  assert.notEqual((await answer(provider, id)).pid, pid);
});

test("a provider that starts again takes over the environments that were running", async t => {
  const { provider, make, create, made } = await fixture(t);
  const running = await create(), paused = await create();
  await provider.pause(paused);
  const before = await answer(provider, running);
  // Another provider on the same directory stands for the next process: the first one was killed without stopping its workloads.
  const next = make();
  made.push([next, running], [next, paused]);
  assert.equal((await next.info(paused)).state, "paused");
  assert.equal((await next.info(running)).state, "unknown");
  await next.list();
  assert.equal((await answer(provider, running)).pid, before.pid);
  await next.resume(running);
  assert.equal((await next.info(running)).state, "running");
  const after = await answer(next, running);
  assert.notEqual(after.pid, before.pid);
  assert.equal(await gone(before.pid), true);
});

test("a command that cannot be started is the creation's error and leaves nothing", async t => {
  const { root, create } = await fixture(t, { command: [join(tmpdir(), "no-such-workload-command")] });
  assert.equal(await code(create()), "workload_unavailable");
  assert.deepEqual(existsSync(root) ? (await import("node:fs")).readdirSync(root) : [], []);
  for (const options of [{ root: "relative" }, { command: [] }, { ports: [0] }])
    assert.throws(() => createNativeProvider({ id: "native", root: "/tmp/x", command: ["true"], ...options }), { code: "invalid_argument" });
});

test("a root reached through a link is still the environment's directory", async t => {
  const { base, provider, create, made } = await fixture(t);
  // macOS reaches /var through /private/var, and a home can be a link too: the root itself may not be canonical.
  const link = join(base, "linked-root");
  await mkdir(join(base, "environments"), { recursive: true });
  await symlink(join(base, "environments"), link);
  const linked = linkedProvider(link);
  const id = await create({}, linked);
  made.push([linked, id]);
  const { directory } = await linked.info(id);
  await linked.writeFile(id, join(directory, "inside.txt"), "kept");
  assert.equal(Buffer.from(await linked.readFile(id, join(directory, "inside.txt"))).toString(), "kept");
  assert.equal(await code(linked.writeFile(id, join(directory, "..", "environment.json"), "x")), "path_outside_environment");
});

test("file operations stay in the environment's directory", async t => {
  const { base, provider, create } = await fixture(t);
  const id = await create(), { directory } = await provider.info(id);
  await provider.writeFile(id, join(directory, "host", "config.json"), "one");
  await provider.writeFile(id, join(directory, "host", "config.json"), new Uint8Array([116, 119, 111]));
  assert.equal(Buffer.from(await provider.readFile(id, join(directory, "host", "config.json"))).toString(), "two");
  assert.deepEqual((await provider.listFiles(id, directory)).map(file => file.path), [join(directory, "host", "config.json")]);
  assert.deepEqual(await provider.listFiles(id, join(directory, "none"), true), []);
  assert.equal(await code(provider.readFile(id, join(directory, "none"))), "file_not_found");

  // Not the user's files, not the provider's own record, and not through a link the workload made.
  const outside = join(base, "outside.txt");
  await writeFile(outside, "kept");
  await mkdir(join(base, "elsewhere"));
  await symlink(join(base, "elsewhere"), join(directory, "link"));
  await symlink(outside, join(directory, "file-link"));
  for (const path of [outside, join(directory, "..", "environment.json"), join(directory, "link", "new.txt"), "relative.txt"]) {
    assert.match(await code(provider.writeFile(id, path, "x")), /^(path_outside_environment|invalid_path)$/, path);
    assert.match(await code(provider.readFile(id, path)), /^(path_outside_environment|invalid_path)$/, path);
  }
  assert.equal(await code(provider.readFile(id, join(directory, "file-link"))), "file_operation_failed");
  await provider.writeFile(id, join(directory, "file-link"), "replaced");
  assert.equal(await readFile(outside, "utf8"), "kept");
  assert.equal(existsSync(join(base, "elsewhere", "new.txt")), false);

  await provider.removeFile(id, join(directory, "host"));
  assert.equal(existsSync(join(directory, "host")), false);
  assert.equal(await code(provider.removeFile(id, directory)), "invalid_path");
  assert.equal(await code(provider.removeFile(id, outside)), "path_outside_environment");
});

test("commands run on this machine with the provider's Node, in the environment's directory", async t => {
  const { base, provider, create } = await fixture(t);
  const id = await create({ env: { GREETING: "hello" } }), { directory } = await provider.info(id);
  let exit;
  const printed = await output(provider.exec(id, ["node", "-e", "console.log(JSON.stringify([process.cwd(), process.env.GREETING, process.env.EXTRA, process.execPath]))"],
    { env: { EXTRA: "more" }, onExit: result => { exit = result; } }));
  assert.deepEqual(JSON.parse(printed.stdout), [directory, "hello", "more", process.execPath]);
  assert.deepEqual(exit, { exitCode: 0 });
  assert.equal((await output(provider.exec(id, ["node", "-e", "console.log(process.cwd())"], { cwd: base }))).stdout.trim(), base);
  await output(provider.exec(id, ["node", "-e", "process.exit(4)"], { onExit: result => { exit = result; } }));
  assert.deepEqual(exit, { exitCode: 4 });

  assert.equal(provider.hasUncertainExecution(id), false);
  assert.equal(await code(output(provider.exec(id, ["node", "-e", "setTimeout(() => {}, 60000)"], { timeoutSeconds: 0.2 }))), "execution_uncertain");
  assert.equal(provider.hasUncertainExecution(id), true);
  assert.equal(await code(provider.pause(id)), "execution_uncertain");
  provider.resetExecutionUncertainty(id);
  assert.equal(await code(output(provider.exec(id, []))), "invalid_argv");
  assert.equal(await code(output(provider.exec(id, ["node"], { cwd: "relative" }))), "invalid_path");
});

test("a configuration file names the native provider's directory relative to itself", async t => {
  const { base, made } = await fixture(t);
  const file = join(base, "providers.json");
  await writeFile(file, JSON.stringify({ providers: [{ id: "here", kind: "native", root: "native-environments", command: [process.execPath, join(base, "workload.cjs"), "{port}"] }] }));
  const provider = (await loadConfiguration(file)).provider("here");
  const { id } = await provider.create({ template: "native" });
  made.push([provider, id]);
  assert.equal((await provider.info(id)).directory, join(base, "native-environments", id, "files"));
  await writeFile(file, JSON.stringify({ providers: [{ id: "here", kind: "native" }] }));
  await assert.rejects(loadConfiguration(file), { code: "invalid_argument" });
});

test("an asynchronous endpoint lookup cannot restart the workload across a pause", async t => {
  const { provider, create } = await fixture(t);
  const id = await create();
  const lookup = code(provider.httpEndpoint(id, 37420));
  await provider.pause(id);
  assert.equal(await lookup, "environment_not_running");
  assert.equal((await provider.info(id)).state, "paused");
});

test("handoff proves the connected peer before sending a bearer and adopts a legacy health-only Host", {
  skip: !["linux", "darwin"].includes(process.platform),
}, async t => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const f = await fixture(t, { hostVersion: "old" });
  await writeFile(join(f.base, "workload.cjs"), `
    require("node:http").createServer((req, res) => {
      res.end(JSON.stringify({ ok: req.headers.authorization === "Bearer test-handoff", protocolVersion: 1, pid: process.pid }));
    }).listen(Number(process.argv[2]), "127.0.0.1");
  `);
  const id = await f.create();
  const { directory } = await f.provider.info(id);
  await f.provider.writeFile(id, join(directory, "token"), "test-handoff");
  const { pid } = await answer(f.provider, id);
  const path = join(f.root, id, "workload.json");
  const receipt = JSON.parse(await readFile(path, "utf8"));
  await f.provider.closeWorkloads("restart");
  let requests = 0;
  const stranger = createServer((_req, res) => { requests++; res.end("{}"); });
  stranger.listen(0, "127.0.0.1");
  await once(stranger, "listening");
  t.after(() => stranger.close());
  const next = f.make();
  await writeFile(path, JSON.stringify({ ...receipt, port: stranger.address().port }));
  await assert.rejects(next.httpEndpoint(id, 37420), { code: "workload_unavailable" });
  assert.equal(requests, 0);
  assert.equal(alive(pid), true);
  await writeFile(path, JSON.stringify({ ...receipt, version: "older" }));
  assert.equal((await answer(next, id)).pid, pid);
  assert.equal((await next.info(id)).hostUpdatePending, true);
  await next.closeWorkloads("stop");
  assert.equal(await gone(pid), true);
});

const unixHost = { skip: !["linux", "darwin"].includes(process.platform) };
async function survivor(t) {
  const f = await fixture(t, { hostVersion: "v1", stopTimeoutMs: 150 });
  await writeFile(join(f.base, "workload.cjs"), `
    require("node:http").createServer((req, res) => {
      res.end(JSON.stringify({ ok: req.headers.authorization === "Bearer fixture", protocolVersion: 1, pid: process.pid }));
    }).listen(Number(process.argv[2]), "127.0.0.1");
  `);
  const id = await f.create();
  const { directory } = await f.provider.info(id);
  await f.provider.writeFile(id, join(directory, "token"), "fixture");
  const { pid } = await answer(f.provider, id);
  const path = join(f.root, id, "workload.json");
  const receipt = JSON.parse(await readFile(path, "utf8"));
  await f.provider.closeWorkloads("restart");
  const next = f.make();
  t.after(async () => next.closeWorkloads("stop"));
  return { next, id, pid, path, receipt };
}

test("Linux start ticks use field 22 even with parentheses, spaces and newlines in comm", () => {
  const fields = Array.from({ length: 18 }, (_, i) => String(i + 4));
  assert.equal(startTicks(`47 (worker ) (with\nspaces)) S ${fields.join(" ")} 99999999999999999 23`), "99999999999999999");
  assert.throws(() => startTicks("47 (truncated) S 4"), /invalid_process_stat/);
  assert.equal(isZombieStat("47 (node) Z 1 47"), true);
  assert.equal(isZombieStat("47 (node ) (defunct)) Z 1 47"), true);
  assert.equal(isZombieStat("47 (node) X 1 47"), true);
  assert.equal(isZombieStat("47 (node) S 1 47"), false);
});

test("Host birth identity survives time zones and ambiguous receipts require explicit proof", unixHost, async t => {
  const { execFileSync } = await import("node:child_process");
  const tz = process.env.TZ;
  try {
    process.env.TZ = "Asia/Shanghai";
    const { next, pid, id, path, receipt } = await survivor(t);
    process.env.TZ = "America/New_York";
    const start = TZ => execFileSync(existsSync("/bin/ps") ? "/bin/ps" : "ps", ["-p", String(pid), "-o", "lstart="],
      { env: { PATH: process.env.PATH, TZ, LC_ALL: "C" }, encoding: "utf8" }).trim();
    if (process.platform === "linux") {
      const ticks = startTicks(await readFile(`/proc/${pid}/stat`, "utf8"));
      assert.ok(receipt.started.startsWith("linux:") && receipt.started.endsWith(":" + ticks));
    } else assert.equal(receipt.started, start("UTC"));
    try {
      for (const started of [start("Asia/Shanghai"), undefined, "linux:other-boot:1"]) {
        const text = JSON.stringify({ ...receipt, started });
        await writeFile(path, text);
        await assert.rejects(next.httpEndpoint(id, 37420), /Cannot verify/);
        await assert.rejects(next.resume(id, undefined, { repairUnhealthyHost: false }), /Cannot verify/);
        if (started === "linux:other-boot:1") await assert.rejects(next.resume(id), /Cannot verify/);
        assert.equal((await next.list())[0].state, "unknown");
        assert.equal(await readFile(path, "utf8"), text);
        assert.ok(alive(pid));
      }
    } finally { await writeFile(path, JSON.stringify(receipt)); }
    assert.equal((await answer(next, id)).pid, pid);
  } finally { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; }
});

test("a pre-handoff PID/command receipt can be stopped and upgraded without a duplicate Host", unixHost, async t => {
  const { next, pid, id, path, receipt } = await survivor(t);
  await writeFile(path, JSON.stringify({ pid, command: receipt.command }));
  assert.equal((await next.list())[0].state, "unknown");
  await next.resume(id);
  assert.equal(await gone(pid), true);
  const replacement = (await answer(next, id)).pid;
  assert.notEqual(replacement, pid);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.ok(saved.started && saved.port);
  await next.closeWorkloads("restart");
  await writeFile(path, JSON.stringify({ pid: replacement, command: saved.command }));
  await next.closeWorkloads("stop");
  assert.equal(await gone(replacement), true);
});

test("explicit recovery checks the working directory and re-stamps a healthy legacy Host in place", unixHost, async t => {
  const { next, pid, id, path, receipt } = await survivor(t);
  const text = JSON.stringify({ ...receipt, started: "Mon Jan  1 00:00:00 2001" });
  await writeFile(path, text);
  await assert.rejects(next.httpEndpoint(id, 37420), /Cannot verify/);
  assert.equal(await readFile(path, "utf8"), text);
  assert.equal((await next.resume(id)).state, "running");
  assert.equal((await answer(next, id)).pid, pid);
  assert.equal(JSON.parse(await readFile(path, "utf8")).started, receipt.started);
});

test("recovery refuses a matching PID and command rooted in another environment", unixHost, async t => {
  const own = await survivor(t), foreign = await survivor(t);
  const text = JSON.stringify({ ...foreign.receipt, started: undefined });
  await writeFile(own.path, text);
  try {
    await assert.rejects(own.next.resume(own.id), /Cannot verify/);
    await assert.rejects(own.next.pause(own.id), /Cannot verify/);
    assert.equal(await readFile(own.path, "utf8"), text);
    assert.ok(alive(foreign.pid));
  } finally { await writeFile(own.path, JSON.stringify(own.receipt)); }
});

test("a busy Host can accept the original connection after the first peer probe", unixHost, async t => {
  const { next, id, pid } = await survivor(t);
  process.kill(pid, "SIGSTOP");
  const resume = setTimeout(() => process.kill(pid, "SIGCONT"), 300);
  try {
    const endpoint = await next.httpEndpoint(id, 37420);
    assert.equal((await (await fetch(endpoint.url)).json()).pid, pid);
  } finally {
    clearTimeout(resume);
    if (alive(pid)) process.kill(pid, "SIGCONT");
  }
});

test("adoption leaves a hung Host intact and explicit resume replaces only its verified PID", unixHost, async t => {
  const { next, id, pid, path, receipt } = await survivor(t);
  process.kill(pid, "SIGSTOP");
  try {
    await assert.rejects(next.httpEndpoint(id, 37420), { code: "workload_unavailable" });
    assert.ok(alive(pid));
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), receipt);
    // An automatic reconciliation already waiting for this same Host must not swallow
    // the owner's explicit request, or launch a second replacement.
    const automatic = next.resume(id, undefined, { repairUnhealthyHost: false });
    const explicit = next.resume(id);
    assert.deepEqual((await Promise.all([automatic, explicit])).map(info => info.state), ["running", "running"]);
    assert.equal(await gone(pid), true);
    assert.notEqual((await answer(next, id)).pid, pid);
  } finally { if (alive(pid)) process.kill(pid, "SIGCONT"); }
});

test("stop starts every Host shutdown before waiting and reports failures only after draining", async t => {
  const { provider, create } = await fixture(t);
  const ids = await Promise.all([create(), create()]);
  const stopped = [], gate = Promise.withResolvers();
  const stop = provider.stop.bind(provider);
  const stub = t.mock.method(provider, "stop", async id => {
    stopped.push(id);
    if (stopped.length === 1) await gate.promise;
    else throw new Error("host unavailable");
    await stop(id);
  });
  let settled = false;
  const result = assert.rejects(provider.closeWorkloads("stop"), /host unavailable/).finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.deepEqual(stopped.sort(), ids.sort());
    assert.equal(settled, false);
  } finally {
    gate.resolve();
    await result;
    stub.mock.restore();
  }
});
