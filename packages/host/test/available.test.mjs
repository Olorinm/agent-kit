import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

test("lists the kernels this machine can start: a command on PATH, or an adapter that runs none", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-host-available-")), bin = join(root, "bin"), work = join(root, "work");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(bin); await mkdir(work);
  const script = `import { availableKernels } from ${JSON.stringify(resolve("dist/service/index.js"))}; console.log(JSON.stringify(await availableKernels(process.argv[1])));`;
  const available = async (directory = work) =>
    JSON.parse((await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, directory], { env: { PATH: bin } })).stdout);
  // Claude and Pi run inside Host. OpenClaw needs a gateway address and is never listed.
  assert.deepEqual(await available(), ["claude", "pi"]);
  for (const command of ["codex", "agy", "hermes"]) { await writeFile(join(bin, command), "#!/bin/sh\n"); await chmod(join(bin, command), 0o755); }
  await writeFile(join(bin, "kimi"), "not executable");
  assert.deepEqual(await available(), ["codex", "claude", "pi", "agy", "hermes"]);
  // Asking starts no kernel and writes nothing; a directory that does not exist can run none.
  assert.deepEqual(await readdir(work), []);
  assert.deepEqual(await available(join(root, "missing")), []);
});
