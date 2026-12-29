import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeRuntime } from "../dist/service/index.js";
import { command, base, outcome } from "./fixtures/native-turn.mjs";

test("native media types are passed only through negotiated ACP ports and Codex audio input", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-host-extra-media-"));
  for (const kernel of ["codex", "opencode", "kimi"]) {
    const log = join(cwd, kernel + ".jsonl");
    const options = {
      ...command(kernel === "codex" ? "codex-server" : "acp-server"),
      env: {
        CODEX_TEST_LOG: log,
        ACP_TEST_LOG: log,
        ACP_TEST_AUDIO: "1",
        ACP_TEST_RESOURCE: "1",
      },
    };
    const runtime = createNativeRuntime(
      { id: kernel, kernel, cwd, options },
      join(cwd, kernel),
    );
    t.after(() => runtime.close());
    const attachments = [
      {
        name: "test.wav",
        mediaType: "audio/wav",
        data: "UklGRg==",
        path: join(cwd, "test.wav"),
      },
    ];
    if (kernel === "opencode")
      attachments.push({
        name: "test.pdf",
        mediaType: "application/pdf",
        data: "JVBERg==",
        path: join(cwd, "test.pdf"),
      });
    if (kernel === "kimi")
      attachments.push({
        name: "test.txt",
        mediaType: "text/plain",
        data: Buffer.from("Kimi text resource").toString("base64"),
        path: join(cwd, "test.txt"),
      });
    const events = await Array.fromAsync(
      runtime.run({
        ...base,
        runId: "media",
        mode: "turn",
        tools: [],
        signal: new AbortController().signal,
        onRequest: async () => undefined,
        attachments,
      }),
    );
    assert.equal(outcome(events).status, "completed");
    const calls = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    const input =
      kernel === "codex"
        ? calls.find((c) => c.method === "turn/start").params.input
        : calls.find((c) => c.method === "session/prompt").params.prompt;
    assert.equal(
      input.find((c) => c.type === "audio")[
        kernel === "codex" ? "url" : "data"
      ],
      kernel === "codex" ? "data:audio/wav;base64,UklGRg==" : "UklGRg==",
    );
    if (kernel === "opencode")
      assert.equal(
        input.find((c) => c.type === "resource").resource.blob,
        "JVBERg==",
      );
    if (kernel === "kimi") {
      assert.equal(
        input.find((c) => c.type === "resource").resource.text,
        "Kimi text resource",
      );
      const rejected = await Array.fromAsync(
        runtime.run({
          ...base,
          runId: "binary-media",
          mode: "turn",
          tools: [],
          signal: new AbortController().signal,
          onRequest: async () => undefined,
          attachments: [
            {
              name: "test.pdf",
              mediaType: "application/pdf",
              data: "JVBERg==",
              path: join(cwd, "test.pdf"),
            },
          ],
        }),
      );
      assert.equal(outcome(rejected).status, "failed");
      assert.match(outcome(rejected).error, /native_blob_resource_unsupported/);
    }
  }
});

test("ACP text attachments use lossless UTF-8 resources while binary and other encodings retain their bytes", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-host-text-resources-"));
  const log = join(cwd, "calls.jsonl");
  const runtime = createNativeRuntime(
    {
      id: "opencode",
      kernel: "opencode",
      cwd,
      options: {
        ...command("acp-server"),
        env: { ACP_TEST_LOG: log, ACP_TEST_RESOURCE: "1" },
      },
    },
    join(cwd, "state"),
  );
  t.after(() => runtime.close());
  const text = '\ufeff附件\r\n{"receipt":"orchard-7316"}\n';
  const cases = [
    ["text/plain; charset=utf-8", Buffer.from(text), true],
    ["text/csv", Buffer.from(text), true],
    ["application/json", Buffer.from(text), true],
    ["application/ld+json", Buffer.from(text), true],
    ["text/plain", Buffer.from([0xff, 0xfe, 0x61]), false],
    ["text/plain; charset=iso-8859-1", Buffer.from([0xe9]), false],
    ["application/octet-stream", Buffer.from(text), false],
    ["application/pdf", Buffer.from("%PDF-1.4"), false],
  ];
  const attachments = cases.map(([mediaType, bytes], index) => ({
    name: `资料 ${index}`,
    path: join(cwd, `资料 ${index}`),
    mediaType,
    data: bytes.toString("base64"),
  }));
  const events = await Array.fromAsync(
    runtime.run({
      ...base,
      runId: "text",
      mode: "turn",
      tools: [],
      signal: new AbortController().signal,
      onRequest: async () => undefined,
      attachments,
    }),
  );
  assert.equal(outcome(events).status, "completed");
  const calls = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  const resources = calls
    .find((c) => c.method === "session/prompt")
    .params.prompt.filter((c) => c.type === "resource")
    .map((c) => c.resource);
  assert.equal(resources.length, cases.length);
  cases.forEach(([mimeType, bytes, isText], index) => {
    assert.equal(resources[index].mimeType, mimeType);
    assert.ok(resources[index].uri.startsWith("file:"));
    assert.deepEqual(
      isText
        ? Buffer.from(resources[index].text, "utf8")
        : Buffer.from(resources[index].blob, "base64"),
      bytes,
    );
    assert.equal(
      isText ? resources[index].blob : resources[index].text,
      undefined,
    );
  });
});
