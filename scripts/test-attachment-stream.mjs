// Build both packages first. Exercises real HTTP, WebSocket, workspace and ledger paths with disposable runtimes.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, open, stat, link } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { startAgentHostServer } from "../packages/host/dist/service/index.js";
import { createRouter, ServiceHttp, HttpAgentHost } from "../packages/router/dist/server.js";

const root = await mkdtemp(join(tmpdir(), "attachment-stream-"));
const token = randomUUID(),
  owner = "@test:example.test",
  source = join(root, "source.mp4");
const size = Number(process.argv[2] ?? 256) * 1024 ** 2;
const hash = async (body) => {
  const h = createHash("sha256");
  for await (const chunk of body) h.update(chunk);
  return h.digest("hex");
};
const until = async (read) => {
  for (let n = 0; n < 1200; n++) {
    const value = await read();
    if (value) return value;
    await sleep(50);
  }
  throw Error("fixture_timeout");
};
let server, router, remote, local, release, original, saved;
const pending = new Promise((resolve) => {
  release = resolve;
});
const baseline = process.memoryUsage().rss;
let peak = baseline;
const monitor = setInterval(() => {
  peak = Math.max(peak, process.memoryUsage().rss);
}, 20);
const runtime = {
  id: "fixture",
  kernel: "fixture",
  configurationKey: "fixture",
  cwd: root,
  inputs: { attachments: true, images: "workspace" },
  inspect: async () => ({ available: true }),
  close() {},
};
try {
  const file = await open(source, "wx", 0o600);
  await file.truncate(size);
  await file.write(Buffer.from("binary\0\n"), 0, 8, 0);
  await file.close();
  const sha = await hash(createReadStream(source));
  local = await startAgentHostServer({
    stateDirectory: join(root, "local"),
    token,
    workspaceFiles: true,
    runtimes: [
      {
        ...runtime,
        inputItems: true,
        async *run({ runId, workspaceAttachments, toolOutput, input }) {
          if (workspaceAttachments) {
            saved = workspaceAttachments[0].path;
            assert.equal(input, "");
            assert.equal(JSON.parse(toolOutput.output).workspaceAttachments[0].path, saved);
            assert.equal(JSON.parse(toolOutput.output).message, "transfer");
            const id = workspaceAttachments[0].attachmentId;
            await until(() => localWork.get("back").runId === runId);
            const fresh = localWork.shareAttachment(runId, id, remoteWork, "another");
            assert.notEqual(fresh.attachmentId, id);
            assert.equal(fresh.sha256, sha);
            assert.throws(() => localWork.shareAttachment(runId, "bogus", remoteWork, "another"), /attachment_not_found/);
          }
          else {
            original = runId;
            await pending;
          }
          yield { type: "model.response", runId, text: "local" };
          yield { type: "turn.finished", runId, outcome: { status: "completed" } };
        },
      },
    ],
  });
  const localHttp = new ServiceHttp(local.url, token);
  const checks = [];
  router = createRouter(
    { stateDir: join(root, "router"), serverName: "example.test", publicUrl: "https://example.test/_agent-router/v1" },
    {
      hosts: { assertReady() {}, http: () => localHttp, host: () => new HttpAgentHost(localHttp) },
      dependencies: {
        linkFilePolicy: () => ({
          revision: "test",
          send: true,
          receive: true,
          check: async ({ direction, phase, files }) => {
            for (const f of files) assert.equal(await hash(createReadStream(f.path)), sha);
            checks.push([direction, phase]);
            return "allow";
          },
        }),
      },
    },
  );
  server = router.app.listen(0, "127.0.0.1");
  server.on("upgrade", (req, socket, head) => {
    if (!router.upgrade(req, socket, head)) socket.destroy();
  });
  await new Promise((r) => server.once("listening", r));
  const url = "http://127.0.0.1:" + server.address().port;
  const a = await router.service.create(owner, "local"),
    b = await router.service.create(owner, "linked");
  async function configure(agent, binding) {
    await router.connections.edit(owner, agent.id, (config) => {
      config.host = { binding, runtimeId: runtime.id, instanceName: "fixture", instructions: "" };
    });
    return until(async () => (await router.service.runtime(agent.id)).extension?.sessions);
  }
  const device = router.hostLinks.enroll(
    {
      code: router.hostLinks.createCode(owner, b.id).code,
      deviceName: "fixture",
      platform: "linux",
      runtime: { id: runtime.id, kernel: runtime.kernel },
    },
    "local",
  );
  const headers = { authorization: "Bearer " + device.credential };
  const endpoint = (id) => url + "/_agent-router/v1/host-links/files/" + id;
  remote = await startAgentHostServer({
    stateDirectory: join(root, "remote"),
    token: randomUUID(),
    link: { url: url + "/_agent-router/v1", credential: device.credential, runtimeId: runtime.id },
    runtimes: [
      {
        ...runtime,
        linkFileStreams: true,
        async *run({ runId, linkFiles, publishOutputs }) {
          const down = await fetch(endpoint(linkFiles.inputs[0].grantId), { headers });
          assert.equal(down.status, 200);
          assert.equal(await hash(down.body), sha);
          const up = await fetch(endpoint(linkFiles.upload), {
            method: "PUT",
            headers: {
              ...headers,
              "content-length": String(size),
              "content-type": "video/mp4",
              "x-file-name": "return.mp4",
              "x-sha256": sha,
            },
            body: createReadStream(source),
            duplex: "half",
          });
          assert.equal(up.status, 201);
          const result = await up.json();
          assert.equal(result.sha256, sha);
          publishOutputs([up.headers.get("x-attachment-id")]);
          yield { type: "model.response", runId, text: "" };
          yield { type: "turn.finished", runId, outcome: { status: "completed" } };
        },
      },
    ],
  });
  await until(() => router.hostLinks.online(b.id));
  const localWork = await configure(a, "local"),
    remoteWork = await configure(b, "link:" + device.linkId);
  await localWork.submit({
    eventId: "source",
    input: "start",
    admission: { kind: "owner", owner, agentId: a.id, reference: "source" },
  });
  await until(() => original && localWork.get("source").runId === original);
  const stage = (path) => localWork.stageFile(original, path, "video/mp4", remoteWork, "out");
  await assert.rejects(stage("../source.mp4"));
  await link(source, join(root, "alias.mp4"));
  await assert.rejects(stage("source.mp4"), /attachment_hardlink_forbidden/);
  await rm(join(root, "alias.mp4"));
  const input = await stage("source.mp4");
  assert.equal(input.sha256, sha);
  release();
  const submit = (work, agentId, eventId, ids) =>
    work.submit({
      eventId,
      input: "transfer",
      delegatedAttachments: ids,
      admission: { kind: "delegation", owner, agentId, reference: eventId },
    });
  const finished = (work, id) =>
    until(() => {
      const v = work.get(id);
      return ["completed", "unknown", "failed", "canceled"].includes(v.status) && v;
    });
  await submit(remoteWork, b.id, "out", [input.attachmentId]);
  const result = await finished(remoteWork, "out");
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.outputAttachments[0].sha256, sha);
  const copy = remoteWork.shareResult("out", localWork, "back", [result.outputAttachments[0].attachmentId]);
  await submit(
    localWork,
    a.id,
    "back",
    copy.map((f) => f.attachmentId),
  );
  const delivered = await finished(localWork, "back");
  assert.equal(delivered.status, "completed", JSON.stringify(delivered));
  assert.ok(saved.includes(".agent-host/attachments/"));
  assert.equal((await stat(saved)).size, size);
  assert.equal((await stat(saved)).mode & 0o111, 0);
  assert.equal(await hash(createReadStream(saved)), sha);
  assert.deepEqual(checks, [
    ["send", "preflight"],
    ["send", "dispatch"],
    ["receive", "dispatch"],
  ]);
  console.log(
    "PASS",
    size,
    "bytes, SHA-256 verified, peak RSS increase",
    Math.ceil((peak - baseline) / 1024 ** 2),
    "MiB",
  );
} finally {
  clearInterval(monitor);
  release();
  await remote?.close();
  await local?.close();
  server?.closeAllConnections();
  server?.close();
  await router?.close();
  await rm(root, { recursive: true, force: true });
}
