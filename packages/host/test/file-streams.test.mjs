import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, readFile, rm, writeFile, symlink, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { streamInput, verifiedInput, exportFile } from "../dist/service/files.js";

test("streamed workspace inputs verify before publication and never replace existing files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "host-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from([0, 10, 255]);
  const file = {
    name: "../../sample.bin",
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const save = (data) => streamInput(root, "session", file, Readable.from([data]));
  await assert.rejects(save(Buffer.from("x")), /sha256_mismatch/);
  await save(bytes);
  await save(bytes);
  const path = await verifiedInput(root, "session", file);
  // The Windows temp directory can have both short and long path spellings.
  assert.equal(
    await realpath(dirname(path)),
    await realpath(join(root, ".agent-host", "attachments", "session", file.sha256)),
  );
  assert.deepEqual(await readFile(path), bytes);
  await writeFile(path, "bad");
  await assert.rejects(save(bytes), /attachment_content_conflict/);
  assert.equal(await readFile(path, "utf8"), "bad");
  await assert.rejects(exportFile(root, "../sample"), /attachment_name_forbidden/);
  await assert.rejects(exportFile(root, ".env"), /attachment_name_forbidden/);
  if (process.platform !== "win32") {
    await symlink(path, join(root, "alias"));
    await assert.rejects(exportFile(root, "alias"), /workspace_symlink_not_allowed/);
    await link(path, join(root, "hard"));
    await assert.rejects(exportFile(root, "hard"), /attachment_hardlink_forbidden/);
  }
});
